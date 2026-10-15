// Tests for the DOCX / PPTX extractor. Run from this folder:
//   node --test office-extractor.test.ts      (Node 22.18+ / 24)
//   deno test office-extractor.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  docxXmlToText,
  extractDocxText,
  extractPptxText,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  pptxXmlToText,
} from "./office-extractor.ts";
import { DocumentProcessor } from "./document-processor.ts";

// ---- a tiny ZIP writer, just enough to build fixtures in memory --------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface FixtureFile {
  name: string;
  content: string;
  stored?: boolean; // true = method 0 (no compression)
}

async function makeZip(
  files: FixtureFile[],
  opts: { encrypt?: boolean; declaredUncompressedSize?: number } = {}
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const raw = enc.encode(f.content);
    const method = f.stored ? 0 : 8;
    const data = f.stored ? raw : await deflateRaw(raw);
    const name = enc.encode(f.name);
    const flags = opts.encrypt ? 1 : 0;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc32(raw), true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, opts.declaredUncompressedSize ?? raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);

    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc32(raw), true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, opts.declaredUncompressedSize ?? raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cen.set(name, 46);

    chunks.push(local, data);
    central.push(cen);
    offset += local.length + data.length;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const all = [...chunks, ...central, eocd];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const part of all) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

// ---- XML helpers -------------------------------------------------------------------------

const W_DOC = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
const wp = (...runs: string[]) => `<w:p><w:pPr><w:pStyle w:val="Normal"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>${runs.join("")}</w:p>`;
const wr = (text: string) => `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;

const A_SLIDE = (...paragraphs: string[]) =>
  `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>${paragraphs.map((p) => `<p:sp><p:txBody>${p}</p:txBody></p:sp>`).join("")}</p:spTree></p:cSld></p:sld>`;
const ap = (...runs: string[]) => `<a:p>${runs.map((r) => `<a:r><a:rPr lang="en-US"/><a:t>${r}</a:t></a:r>`).join("")}</a:p>`;

// ---- tests -------------------------------------------------------------------------------

test("docxXmlToText: paragraphs, runs, tabs, breaks and entities", () => {
  const xml = W_DOC(
    wp(wr("Refund "), wr("Policy")) +
      wp(wr("Tom &amp; Jerry &lt;3 &#233;&#x1F600;")) +
      wp("<w:r><w:t>Col A</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Col B</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>next line</w:t></w:r>") +
      "<w:p/>" + // empty paragraph
      wp("<w:r><w:delText>deleted text</w:delText></w:r>") + // tracked deletion: ignored
      wp(wr("   ")) // whitespace only: dropped
  );
  assert.equal(docxXmlToText(xml), "Refund Policy\n\nTom & Jerry <3 é😀\n\nCol A\tCol B\nnext line");
});

test("pptxXmlToText: paragraphs, breaks, and fields are handled", () => {
  const xml = A_SLIDE(
    ap("Welcome to ", "Navis") + ap("Agenda") + `<a:p><a:r><a:t>Line one</a:t></a:r><a:br/><a:r><a:t>Line two</a:t></a:r></a:p>`,
    `<a:p><a:fld id="{1}" type="slidenum"><a:rPr/><a:t>7</a:t></a:fld></a:p>`
  );
  assert.equal(pptxXmlToText(xml), "Welcome to Navis\nAgenda\nLine one\nLine two");
});

test("extractDocxText reads a deflated and a stored document.xml", async () => {
  const xml = W_DOC(wp(wr("Hello")) + wp(wr("World")));
  for (const stored of [false, true]) {
    const zip = await makeZip([
      { name: "[Content_Types].xml", content: "<Types/>" },
      { name: "word/document.xml", content: xml, stored },
    ]);
    assert.equal(await extractDocxText(zip), "Hello\n\nWorld");
  }
});

test("extractDocxText handles large, repetitive content", async () => {
  const body = Array.from({ length: 2000 }, (_, i) => wp(wr(`Paragraph number ${i}`))).join("");
  const zip = await makeZip([{ name: "word/document.xml", content: W_DOC(body) }]);
  const text = await extractDocxText(zip);
  assert.ok(text.startsWith("Paragraph number 0\n\nParagraph number 1"));
  assert.ok(text.endsWith("Paragraph number 1999"));
});

test("extractPptxText orders slides numerically, and appends speaker notes", async () => {
  const zip = await makeZip([
    { name: "ppt/slides/slide10.xml", content: A_SLIDE(ap("Tenth")) },
    { name: "ppt/slides/slide2.xml", content: A_SLIDE(ap("Second"), ap("More")) },
    { name: "ppt/slides/slide1.xml", content: A_SLIDE(ap("First")) },
    { name: "ppt/notesSlides/notesSlide2.xml", content: A_SLIDE(ap("Mention the refund window")) },
    { name: "ppt/slides/_rels/slide1.xml.rels", content: "<Relationships/>" }, // must be ignored
  ]);
  assert.equal(
    await extractPptxText(zip),
    "Slide 1\nFirst\n\nSlide 2\nSecond\nMore\nSpeaker notes: Mention the refund window\n\nSlide 10\nTenth"
  );
});

test("extractPptxText skips slides with no text", async () => {
  const zip = await makeZip([
    { name: "ppt/slides/slide1.xml", content: A_SLIDE("") },
    { name: "ppt/slides/slide2.xml", content: A_SLIDE(ap("Only text")) },
  ]);
  assert.equal(await extractPptxText(zip), "Slide 2\nOnly text");
});

test("clear errors for files that are not what they claim to be", async () => {
  const notZip = new TextEncoder().encode("this is plain text, not a zip file");
  await assert.rejects(extractDocxText(notZip), /Could not read DOCX file: not a ZIP archive/);
  await assert.rejects(extractPptxText(notZip), /Could not read PPTX file: not a ZIP archive/);

  const emptyZip = await makeZip([{ name: "readme.txt", content: "hi" }]);
  await assert.rejects(extractDocxText(emptyZip), /word\/document\.xml is missing/);
  await assert.rejects(extractPptxText(emptyZip), /no slides found/);

  const encrypted = await makeZip([{ name: "word/document.xml", content: W_DOC(wp(wr("x"))) }], { encrypt: true });
  await assert.rejects(extractDocxText(encrypted), /encrypted or password protected/);
});

test("a corrupt archive fails cleanly instead of hanging or throwing a low-level error", async () => {
  const good = await makeZip([{ name: "word/document.xml", content: W_DOC(wp(wr("Hello"))) }]);
  const truncated = good.subarray(0, good.length - 30);
  await assert.rejects(extractDocxText(truncated), /Could not read DOCX file/);
  const garbled = good.slice();
  garbled.fill(0xff, 40, 60); // damage the deflate stream
  await assert.rejects(extractDocxText(garbled), /Could not read DOCX file/);
});

test("DocumentProcessor.extractText routes .docx and .pptx by extension and MIME type", async () => {
  const docx = await makeZip([{ name: "word/document.xml", content: W_DOC(wp(wr("From Word"))) }]);
  const pptx = await makeZip([{ name: "ppt/slides/slide1.xml", content: A_SLIDE(ap("From PowerPoint")) }]);

  assert.equal(await DocumentProcessor.extractText(docx, "", "policy.docx"), "From Word");
  assert.equal(
    await DocumentProcessor.extractText(docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "noext"),
    "From Word"
  );
  assert.equal(await DocumentProcessor.extractText(pptx, "", "deck.pptx"), "Slide 1\nFrom PowerPoint");
  await assert.rejects(DocumentProcessor.extractText(docx, "application/msword", "legacy.doc"), /Unsupported file type/);
});

// ---- hostile input -----------------------------------------------------------------------

function timeMs(fn: () => unknown): number {
  const t = performance.now();
  fn();
  return performance.now() - t;
}

test("XML parsing is linear: crafted input with thousands of unclosed tags stays fast", () => {
  // The earlier regex implementation took ~250 ms for 100 KB of this and grew with the SQUARE of
  // the input size (minutes for a few MB). 2 MB of each must now finish in well under 1.5 s.
  const n = 400_000;
  assert.ok(timeMs(() => docxXmlToText("<w:p>".repeat(n))) < 1500, "unclosed <w:p>");
  assert.ok(timeMs(() => pptxXmlToText("<a:p>" + "<a:fld>".repeat(n))) < 1500, "unclosed <a:fld>");
  assert.ok(timeMs(() => docxXmlToText("<w:p>" + "<w:t ".repeat(n))) < 1500, "tag with no closing >");
  assert.ok(timeMs(() => docxXmlToText("<w:p><w:t>".repeat(n))) < 1500, "unclosed <w:t>");
});

test("zip bomb: parts that are each under the cap but together exceed it are rejected", async () => {
  const part = "A".repeat(Math.floor(MAX_TOTAL_UNCOMPRESSED_BYTES * 0.6)); // compresses to a few KB
  const zip = await makeZip([
    { name: "ppt/slides/slide1.xml", content: part },
    { name: "ppt/slides/slide2.xml", content: part },
  ]);
  assert.ok(zip.length < 200_000, `fixture should be tiny (got ${zip.length} bytes)`);
  await assert.rejects(extractPptxText(zip), /Could not read PPTX file: .*too much data/);
});

test("zip bomb: a single part over the cap is rejected", async () => {
  const zip = await makeZip([{ name: "word/document.xml", content: "A".repeat(MAX_TOTAL_UNCOMPRESSED_BYTES + 1024) }]);
  await assert.rejects(extractDocxText(zip), /Could not read DOCX file: .*too much data/);
});

test("zip bomb: an archive that lies about its uncompressed size is still stopped while inflating", async () => {
  const zip = await makeZip(
    [{ name: "word/document.xml", content: "A".repeat(MAX_TOTAL_UNCOMPRESSED_BYTES + 1024) }],
    { declaredUncompressedSize: 100 }
  );
  await assert.rejects(extractDocxText(zip), /Could not read DOCX file: .*too much data/);
});

test("a normal multi-part presentation stays well inside the budget", async () => {
  const slides: FixtureFile[] = Array.from({ length: 300 }, (_, i) => ({
    name: `ppt/slides/slide${i + 1}.xml`,
    content: A_SLIDE(ap(`Slide body ${i + 1} `.repeat(40))),
  }));
  const text = await extractPptxText(await makeZip(slides));
  assert.ok(text.startsWith("Slide 1\nSlide body 1"));
  assert.ok(text.includes("Slide 300\n"));
});

test("characters the database cannot store are dropped, not passed through", () => {
  const xml = W_DOC(
    wp("<w:r><w:t>nul&#0;byte &#1;ctl &#xD800;lone &#xFFFE;nc ok&#9;tab &#x1F600;</w:t></w:r>") +
      wp("<w:r><w:t>raw\u0000nul and \u0007bell</w:t></w:r>")
  );
  const text = docxXmlToText(xml);
  assert.equal(text, "nulbyte ctl lone nc ok\ttab \u{1F600}\n\nrawnul and bell");
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text));
});

test("text inside nested paragraphs (text boxes) is kept, inner paragraph first", () => {
  const xml = W_DOC(
    "<w:p><w:r><w:t>Outer start </w:t></w:r><w:r><w:txbxContent><w:p><w:r><w:t>Inside box</w:t></w:r></w:p></w:txbxContent></w:r><w:r><w:t>outer end</w:t></w:r></w:p>"
  );
  assert.equal(docxXmlToText(xml), "Inside box\n\nOuter start outer end");
});
