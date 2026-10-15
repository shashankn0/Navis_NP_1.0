// Text extraction for DOCX and PPTX files.
//
// Both formats are ZIP archives of XML. To keep the edge function free of third-party
// dependencies, this file contains a minimal ZIP reader (central directory + DEFLATE via the
// standard DecompressionStream) and small XML-to-text routines. It runs unchanged in Deno
// (Supabase Edge Functions) and Node 18+, which is how the tests exercise it.

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/** Guard against zip bombs: the largest single XML part we are willing to inflate. */
const MAX_ENTRY_BYTES = 50 * 1024 * 1024;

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

async function readZipEntry(buf: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
    throw new Error(`"${entry.name}" is too large to process`);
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
    if (total > MAX_ENTRY_BYTES) {
      await reader.cancel();
      throw new Error(`"${entry.name}" is too large to process`);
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
  for (const entry of entries) {
    result.set(entry.name, decoder.decode(await readZipEntry(buf, entry)));
  }
  return result;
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
    try {
      return String.fromCodePoint(code);
    } catch {
      return "";
    }
  });
}

/** Text of each paragraph in a WordprocessingML (`w:`) or DrawingML (`a:`) fragment. */
function paragraphsFromXml(xml: string, ns: "w" | "a"): string[] {
  const paragraphRe = new RegExp(`<${ns}:p(?:\\s[^>]*)?>[\\s\\S]*?</${ns}:p>`, "g");
  // Text run, tab, or line break.
  const tokenRe =
    ns === "w"
      ? /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|(<w:tab\s*\/>)|(<w:(?:br|cr)\b[^>]*\/>)/g
      : /<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|()(<a:br\b[^>]*\/>)/g;

  const paragraphs: string[] = [];
  for (const p of xml.match(paragraphRe) ?? []) {
    let text = "";
    tokenRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(p)) !== null) {
      if (m[1] !== undefined) text += decodeXmlEntities(m[1]);
      else if (m[2]) text += "\t";
      else if (m[3]) text += "\n";
    }
    text = text.trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

/** Plain text of a Word `word/document.xml` part. Paragraphs are separated by blank lines. */
export function docxXmlToText(xml: string): string {
  return paragraphsFromXml(xml, "w").join("\n\n");
}

/** Plain text of a PowerPoint slide or notes part. Paragraphs are separated by newlines. */
export function pptxXmlToText(xml: string): string {
  // Drop fields (slide numbers, dates) so they don't show up as stray digits.
  return paragraphsFromXml(xml.replace(/<a:fld\b[\s\S]*?<\/a:fld>/g, ""), "a").join("\n");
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
