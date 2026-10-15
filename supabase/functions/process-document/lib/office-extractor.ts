// Text extraction for DOCX and PPTX files.
//
// Both formats are ZIP archives of XML. To keep the edge function free of third-party
// dependencies, this file contains a minimal ZIP reader (central directory + DEFLATE via the
// standard DecompressionStream) and a small XML-to-text scanner. It runs unchanged in Deno
// (Supabase Edge Functions) and Node 18+, which is how the tests exercise it.
//
// The archives are user uploads, so everything here assumes hostile input: bounded
// decompression, linear-time parsing, and no characters the database cannot store.

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/**
 * Zip-bomb guard: the most XML we will inflate for one file, summed over ALL parts. A cap per
 * part is not enough: DEFLATE reaches ~1000:1, so a small PPTX with thousands of slide parts
 * could otherwise expand to many GB. Real documents are far below this (the indexer rejects
 * anything that yields more than ~1.5 MB of text, which is 10-30x less than the XML behind it).
 */
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 40 * 1024 * 1024;

const TOO_MUCH_DATA = "the file expands to too much data to process";

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readZipDirectory(buf: Uint8Array): ZipEntry[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // The End Of Central Directory record sits within the last 64KB + 22 bytes.
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error("not a ZIP archive (end of central directory not found)");
  }

  const totalEntries = view.getUint16(eocd + 10, true);
  const dirOffset = view.getUint32(eocd + 16, true);
  if (totalEntries === 0xffff || dirOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported");
  }

  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder("utf-8");
  let pos = dirOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (pos + 46 > buf.length || view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw new Error("corrupt ZIP central directory");
    }
    const flags = view.getUint16(pos + 8, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (flags & 0x1) {
      throw new Error("the file is encrypted or password protected");
    }
    entries.push({
      name: decoder.decode(buf.subarray(pos + 46, pos + 46 + nameLen)),
      method: view.getUint16(pos + 10, true),
      compressedSize: view.getUint32(pos + 20, true),
      uncompressedSize: view.getUint32(pos + 24, true),
      localHeaderOffset: view.getUint32(pos + 42, true),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Inflate one entry, refusing to produce more than `limit` bytes (declared sizes can lie). */
async function readZipEntry(buf: Uint8Array, entry: ZipEntry, limit: number): Promise<Uint8Array> {
  if (entry.uncompressedSize > limit) {
    throw new Error(TOO_MUCH_DATA);
  }

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buf.length || view.getUint32(lh, true) !== SIG_LOCAL) {
    throw new Error("corrupt ZIP local header");
  }
  // Sizes come from the central directory (the local header may defer them to a data descriptor).
  const dataStart = lh + 30 + view.getUint16(lh + 26, true) + view.getUint16(lh + 28, true);
  const data = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === 0) {
    if (data.length > limit) throw new Error(TOO_MUCH_DATA);
    return data;
  }
  if (entry.method !== 8) {
    throw new Error(`unsupported ZIP compression method ${entry.method}`);
  }

  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw new Error(TOO_MUCH_DATA);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function readTextEntries(
  buf: Uint8Array,
  wanted: (name: string) => boolean
): Promise<Map<string, string>> {
  const entries = readZipDirectory(buf).filter((e) => wanted(e.name));
  const decoder = new TextDecoder("utf-8");
  const result = new Map<string, string>();
  let budget = MAX_TOTAL_UNCOMPRESSED_BYTES;
  for (const entry of entries) {
    const bytes = await readZipEntry(buf, entry, budget);
    budget -= bytes.length;
    result.set(entry.name, decoder.decode(bytes));
  }
  return result;
}

/**
 * XML 1.0 forbids most control characters, and a NUL or lone surrogate in extracted text would
 * make the later database insert fail. Anything outside the XML 1.0 character range is dropped.
 */
function isStorableCodePoint(code: number): boolean {
  return (
    code === 0x9 || code === 0xa || code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function stripInvalidXmlChars(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
}

function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    switch (ent) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
    }
    const code = ent[1] === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    return isStorableCodePoint(code) ? String.fromCodePoint(code) : "";
  });
}

function isTagNameEnd(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "/";
}

/**
 * Text of each paragraph in a WordprocessingML (`w:`) or DrawingML (`a:`) fragment.
 *
 * One left-to-right pass over the tags, locating each `<` and `>` once, so the cost is linear in
 * the size of the XML. This deliberately avoids regexes that scan ahead for a closing tag
 * (`<w:p>[\s\S]*?</w:p>`): on crafted input with many unclosed tags those are quadratic, and a few
 * MB of XML would hang the function.
 */
function paragraphsFromXml(xml: string, ns: "w" | "a"): string[] {
  const P = `${ns}:p`;
  const T = `${ns}:t`;
  const BREAKS = ns === "w" ? ["w:br", "w:cr"] : ["a:br"];

  const paragraphs: string[] = [];
  const open: string[] = []; // text of each enclosing paragraph (text boxes nest paragraphs)
  let skipDepth = 0; // inside <a:fld>: slide numbers and dates

  const append = (text: string) => {
    if (open.length > 0 && skipDepth === 0) open[open.length - 1] += text;
  };

  let i = 0;
  while (true) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;
    const gt = xml.indexOf(">", lt + 1);
    if (gt === -1) break;
    i = gt + 1;

    const tag = xml.slice(lt + 1, gt);
    const closing = tag.charAt(0) === "/";
    const selfClosing = tag.charAt(tag.length - 1) === "/";
    const nameStart = closing ? 1 : 0;
    let nameEnd = nameStart;
    while (nameEnd < tag.length && !isTagNameEnd(tag.charAt(nameEnd))) nameEnd++;
    const name = tag.slice(nameStart, nameEnd);

    if (closing) {
      if (name === P && open.length > 0) {
        const text = open.pop()!.trim();
        if (text) paragraphs.push(text);
      } else if (name === "a:fld" && skipDepth > 0) {
        skipDepth--;
      }
    } else if (name === P) {
      if (!selfClosing) open.push("");
    } else if (name === T) {
      if (selfClosing) continue;
      // The run's text is everything up to the next tag (its </w:t>).
      const end = xml.indexOf("<", i);
      const stop = end === -1 ? xml.length : end;
      append(stripInvalidXmlChars(decodeXmlEntities(xml.slice(i, stop))));
      i = stop;
    } else if (ns === "w" && name === "w:tab") {
      // <w:tab/> is a tab character; <w:tab w:val=".." w:pos=".."/> (inside <w:tabs>) is a tab stop.
      if (tag.replace(/\s+/g, "") === "w:tab/") append("\t");
    } else if (BREAKS.includes(name)) {
      append("\n");
    } else if (ns === "a" && name === "a:fld" && !selfClosing) {
      skipDepth++;
    }
  }

  return paragraphs;
}

/** Plain text of a Word `word/document.xml` part. Paragraphs are separated by blank lines. */
export function docxXmlToText(xml: string): string {
  return paragraphsFromXml(xml, "w").join("\n\n");
}

/** Plain text of a PowerPoint slide or notes part. Paragraphs are separated by newlines. */
export function pptxXmlToText(xml: string): string {
  return paragraphsFromXml(xml, "a").join("\n");
}

export async function extractDocxText(fileBuffer: Uint8Array): Promise<string> {
  let parts: Map<string, string>;
  try {
    parts = await readTextEntries(fileBuffer, (n) => n === "word/document.xml");
  } catch (error) {
    throw new Error(`Could not read DOCX file: ${error instanceof Error ? error.message : String(error)}`);
  }
  const xml = parts.get("word/document.xml");
  if (xml === undefined) {
    throw new Error("Could not read DOCX file: word/document.xml is missing (is this a real .docx?)");
  }
  return docxXmlToText(xml);
}

export async function extractPptxText(fileBuffer: Uint8Array): Promise<string> {
  let parts: Map<string, string>;
  try {
    parts = await readTextEntries(fileBuffer, (n) =>
      /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n)
    );
  } catch (error) {
    throw new Error(`Could not read PPTX file: ${error instanceof Error ? error.message : String(error)}`);
  }

  const numberOf = (name: string) => parseInt(name.match(/(\d+)\.xml$/)![1], 10);
  const slideNames = [...parts.keys()]
    .filter((n) => n.startsWith("ppt/slides/"))
    .sort((a, b) => numberOf(a) - numberOf(b));
  if (slideNames.length === 0) {
    throw new Error("Could not read PPTX file: no slides found (is this a real .pptx?)");
  }

  const sections: string[] = [];
  for (const name of slideNames) {
    const n = numberOf(name);
    const lines = [`Slide ${n}`];
    const slideText = pptxXmlToText(parts.get(name)!);
    if (slideText) lines.push(slideText);
    const notesText = pptxXmlToText(parts.get(`ppt/notesSlides/notesSlide${n}.xml`) ?? "");
    if (notesText) lines.push(`Speaker notes: ${notesText}`);
    if (lines.length > 1) sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}
