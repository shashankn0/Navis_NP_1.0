// Document processor for text extraction and chunking

import { extractDocxText, extractPptxText } from "./office-extractor.ts";

/**
 * Chunking defaults. ~900 characters is roughly 200 tokens: small enough that a retrieved chunk
 * is a focused passage an agent can read mid-call, large enough to hold a complete policy step
 * or FAQ answer. These are starting points; tune them against a retrieval eval set.
 */
export const DEFAULT_CHUNK_SIZE = 900;
export const DEFAULT_CHUNK_OVERLAP = 100;

const MIN_CHUNK_SIZE = 100; // chunkSize values below this are raised to it
const MIN_CHUNK_PROGRESS = 50; // a chunk is never ended less than this many chars after its start
const FORWARD_TOLERANCE = 50; // a chunk may run this far past chunkSize to reach a clean boundary
const TAIL_ABSORB_RATIO = 0.15; // a remainder this small (x chunkSize) is merged into the last chunk
const MIN_OVERLAP_RATIO = 0.3; // a sentence/paragraph-aligned overlap must be at least this much of chunkOverlap
const MAX_OVERLAP_STRETCH = 1.5; // ...and may be up to this much of chunkOverlap, to reach a sentence/paragraph start

export interface Chunk {
  content: string;
  index: number;
  startIndex: number;
  endIndex: number;
}

export class DocumentProcessor {
  /**
   * Extract text from a file buffer based on file type
   */
  static async extractText(
    fileBuffer: Uint8Array,
    fileType: string,
    fileName: string
  ): Promise<string> {
    const extension = fileName.split(".").pop()?.toLowerCase() || "";
    const mimeType = fileType.toLowerCase();

    // Handle text files
    if (mimeType.includes("text/plain") || extension === "txt") {
      return new TextDecoder("utf-8").decode(fileBuffer);
    }

    // Handle PDF files
    if (mimeType.includes("pdf") || extension === "pdf") {
      try {
        // Use pdf.js-dist for PDF extraction in Deno Edge Functions
        // Import from CDN with proper worker configuration
        const pdfjsLib = await import("https://esm.sh/pdfjs-dist@3.11.174");
        
        // Set up worker (required for pdf.js)
        if (typeof globalThis !== "undefined" && !globalThis.pdfjsWorker) {
          // For Deno, we need to handle worker differently
          // Use the build without worker for edge functions
          const pdfjs = pdfjsLib;
          
          // Load the PDF document
          const loadingTask = pdfjs.getDocument({
            data: fileBuffer,
            useSystemFonts: true,
            verbosity: 0, // Suppress warnings
          });
          
          const pdfDocument = await loadingTask.promise;
          let fullText = "";

          // Extract text from each page
          for (let pageNum = 1; pageNum <= pdfDocument.numPages; pageNum++) {
            const page = await pdfDocument.getPage(pageNum);
            const textContent = await page.getTextContent();
            
            // Combine text items from the page, preserving some structure
            const pageText = textContent.items
              .map((item: any) => {
                // Handle text items with proper spacing
                if (item.hasEOL) {
                  return item.str + "\n";
                }
                return item.str + " ";
              })
              .join("")
              .replace(/\s+/g, " ") // Normalize spaces
              .trim();
            
            if (pageText.length > 0) {
              fullText += pageText + "\n\n";
            }
          }

          if (!fullText || fullText.trim().length === 0) {
            throw new Error("No text could be extracted from PDF. The PDF may be image-based or encrypted.");
          }

          return fullText.trim();
        } else {
          throw new Error("PDF.js worker not available in this environment");
        }
      } catch (error) {
        // Fallback: try to extract text from PDF as plain text (works for some PDFs)
        try {
          const textDecoder = new TextDecoder("utf-8", { fatal: false });
          const decoded = textDecoder.decode(fileBuffer);
          
          // Look for readable text patterns in the PDF
          // PDFs often have text in streams or as plain text
          const textPatterns = [
            /\(([^)]+)\)/g, // Text in parentheses (common in PDFs)
            /\/Text\s*\(([^)]+)\)/g, // Text objects
            /BT\s*\(([^)]+)\)\s*ET/g, // Text blocks
          ];
          
          let extractedText = "";
          for (const pattern of textPatterns) {
            const matches = decoded.matchAll(pattern);
            for (const match of matches) {
              if (match[1] && match[1].length > 3) {
                extractedText += match[1] + " ";
              }
            }
          }
          
          if (extractedText.trim().length > 50) {
            return extractedText.trim();
          }
          
          throw new Error(`PDF extraction failed: ${error instanceof Error ? error.message : "Unknown error"}. Please ensure the PDF contains extractable text or convert to TXT format.`);
        } catch (fallbackError) {
          throw new Error(`PDF extraction failed: ${error instanceof Error ? error.message : "Unknown error"}. Please convert PDF to TXT format or use a PDF with extractable text.`);
        }
      }
    }

    // Handle DOCX files
    if (
      mimeType.includes(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      ) ||
      extension === "docx"
    ) {
      return await extractDocxText(fileBuffer);
    }

    // Handle PPTX files
    if (
      mimeType.includes(
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      ) ||
      extension === "pptx"
    ) {
      return await extractPptxText(fileBuffer);
    }

    throw new Error(`Unsupported file type: ${fileType}`);
  }

  /**
   * Split text into overlapping chunks for embedding.
   *
   * Break priority when a chunk is full: paragraph -> sentence -> line -> whitespace -> hard cut.
   * Each chunk after the first repeats about `chunkOverlap` characters of the previous chunk's
   * tail, starting at a paragraph or sentence boundary when one is close enough (the overlap may
   * stretch to 1.5x for that), otherwise at a word boundary.
   *
   * Guarantees (covered by document-processor.test.ts):
   * - `content === cleanedText.slice(startIndex, endIndex)`; offsets index into `cleanText(text)`,
   *   which is what process-document stores in `documents.content_text`.
   * - `index` is sequential from 0; chunk starts are strictly increasing.
   * - No gaps: every character of the cleaned text lands in at least one chunk.
   * - Chunks are trimmed (no leading/trailing whitespace) and never split a surrogate pair.
   * - `chunkSize` is a soft limit. A chunk may run long by the break-point tolerance
   *   (FORWARD_TOLERANCE) and by up to TAIL_ABSORB_RATIO of `chunkSize` when a short tail is
   *   absorbed instead of emitting a near-duplicate final chunk.
   */
  static chunkText(
    text: string,
    chunkSize: number = DEFAULT_CHUNK_SIZE,
    chunkOverlap: number = DEFAULT_CHUNK_OVERLAP
  ): Chunk[] {
    if (!text || text.trim().length === 0) {
      return [];
    }

    const size = Number.isFinite(chunkSize) ? Math.max(MIN_CHUNK_SIZE, Math.floor(chunkSize)) : DEFAULT_CHUNK_SIZE;
    const requestedOverlap = Number.isFinite(chunkOverlap) ? Math.floor(chunkOverlap) : DEFAULT_CHUNK_OVERLAP;
    // Overlap above half the chunk size would make chunks mostly duplicates.
    const overlap = Math.min(Math.max(0, requestedOverlap), Math.floor(size / 2));

    return this.chunkByBoundaries(this.cleanText(text), size, overlap);
  }

  private static chunkByBoundaries(text: string, maxChars: number, overlapChars: number): Chunk[] {
    const chunks: Chunk[] = [];
    const tailAbsorbChars = Math.floor(maxChars * TAIL_ABSORB_RATIO);
    let start = this.skipWhitespace(text, 0);

    while (start < text.length) {
      let end = Math.min(start + maxChars, text.length);

      if (end < text.length) {
        end = this.findBestBreakPoint(text, start, end, maxChars);
        // A tiny remainder would become a final chunk that is almost entirely overlap; absorb it.
        if (text.length - end <= tailAbsorbChars) {
          end = text.length;
        }
      }

      const reachedEnd = end >= text.length;
      end = this.trimEndWhitespace(text, start, end);

      chunks.push({
        content: text.slice(start, end),
        index: chunks.length,
        startIndex: start,
        endIndex: end,
      });

      if (reachedEnd) {
        break;
      }

      let next = this.skipWhitespace(text, this.findOverlapStart(text, start, end, overlapChars, maxChars));
      if (next <= start) {
        // Defensive: always move forward.
        next = this.skipWhitespace(text, end);
      }
      start = next;
    }

    return chunks;
  }

  /**
   * Choose where a chunk ends. `target` is `start + maxChars`; we search backwards from it
   * (and a little past it) for the best natural boundary.
   * Returns an exclusive end offset in (start, target + FORWARD_TOLERANCE].
   */
  private static findBestBreakPoint(
    text: string,
    start: number,
    target: number,
    maxChars: number
  ): number {
    const winStart = Math.max(start, target - Math.floor(maxChars * 0.4));
    const winEnd = Math.min(text.length, target + FORWARD_TOLERANCE);
    const window = text.slice(winStart, winEnd);
    // Paragraph / sentence / line breaks are only used if they leave a reasonably full chunk.
    const minEnd = start + Math.floor(maxChars * 0.5);

    // 1) Paragraph break.
    const paraIdx = window.lastIndexOf("\n\n");
    if (paraIdx !== -1) {
      const abs = winStart + paraIdx + 2;
      if (abs >= minEnd) return this.avoidSplittingSurrogate(text, abs);
    }

    // 2) Sentence end: . ! ? (plus closing quotes/brackets) followed by whitespace.
    const sentenceRe = /[.!?]["')\]]*\s+/g;
    let lastSentenceEnd = -1;
    let match: RegExpExecArray | null;
    while ((match = sentenceRe.exec(window)) !== null) {
      lastSentenceEnd = winStart + match.index + match[0].length;
    }
    if (lastSentenceEnd >= minEnd) return this.avoidSplittingSurrogate(text, lastSentenceEnd);

    // 3) Line break (bullet lists, FAQs without terminal punctuation).
    const lineIdx = window.lastIndexOf("\n");
    if (lineIdx !== -1) {
      const abs = winStart + lineIdx + 1;
      if (abs >= minEnd) return this.avoidSplittingSurrogate(text, abs);
    }

    // 4) Any whitespace at or before the target.
    for (let i = Math.min(target, text.length) - 1; i >= winStart && i > start + MIN_CHUNK_PROGRESS; i--) {
      if (this.isWhitespace(text.charAt(i))) {
        return i + 1;
      }
    }

    // 5) Hard cut (no whitespace nearby, e.g. a very long URL). Never split a surrogate pair.
    return this.avoidSplittingSurrogate(text, Math.max(target, start + MIN_CHUNK_PROGRESS));
  }

  /**
   * Choose where the next chunk starts so it repeats the tail of the previous chunk.
   *
   * Preference order: a paragraph start, then a sentence start (whichever lies closest to
   * `overlap` characters before `end`, within [MIN_OVERLAP_RATIO, MAX_OVERLAP_STRETCH] x overlap),
   * then a word start at most `overlap` characters back, then a plain cut for unbreakable text.
   * Returns an offset in (start, end].
   */
  private static findOverlapStart(
    text: string,
    start: number,
    end: number,
    overlap: number,
    maxChars: number
  ): number {
    if (overlap <= 0) return end;

    const ideal = end - overlap;
    const farthest = Math.max(
      start + 1,
      end - Math.min(Math.floor(overlap * MAX_OVERLAP_STRETCH), Math.floor(maxChars / 2))
    );
    const nearest = end - Math.ceil(overlap * MIN_OVERLAP_RATIO);

    if (farthest <= nearest) {
      // Scan a few characters before the window so a terminator just outside it still counts.
      const scanFrom = Math.max(start, farthest - 4);
      const window = text.slice(scanFrom, nearest + 1);

      const closest = (positions: number[]): number => {
        let best = -1;
        for (const pos of positions) {
          if (pos < farthest || pos > nearest) continue;
          if (best === -1 || Math.abs(pos - ideal) < Math.abs(best - ideal)) best = pos;
        }
        return best;
      };
      const collect = (re: RegExp): number[] => {
        const positions: number[] = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(window)) !== null) positions.push(scanFrom + m.index + m[0].length);
        return positions;
      };

      const paragraphStart = closest(collect(/\n\s*\n/g));
      if (paragraphStart !== -1) return paragraphStart;
      const sentenceStart = closest(collect(/[.!?]["')\]]*\s+/g));
      if (sentenceStart !== -1) return sentenceStart;
    }

    const lo = Math.max(start + 1, ideal);
    if (lo >= end) return end;
    return this.avoidSplittingSurrogateStart(text, this.snapStartForward(text, lo, end - 1));
  }

  /**
   * If `idx` is not preceded by whitespace, move forward (up to 80 chars, never past `limit`)
   * to the next word start. If there is none (e.g. a long URL), keep `idx` rather than
   * skipping text.
   */
  private static snapStartForward(text: string, idx: number, limit: number): number {
    if (idx <= 0) return 0;
    if (this.isWhitespace(text.charAt(idx - 1))) return idx;
    const max = Math.min(limit, idx + 80);
    for (let i = idx + 1; i <= max; i++) {
      if (this.isWhitespace(text.charAt(i - 1))) return i;
    }
    return idx;
  }

  private static skipWhitespace(text: string, idx: number): number {
    let i = idx;
    while (i < text.length && this.isWhitespace(text.charAt(i))) i++;
    return i;
  }

  private static trimEndWhitespace(text: string, start: number, end: number): number {
    let i = end;
    while (i > start + 1 && this.isWhitespace(text.charAt(i - 1))) i--;
    return i;
  }

  private static isWhitespace(ch: string): boolean {
    return /\s/.test(ch);
  }

  /** An end offset must not fall between the two halves of a surrogate pair. */
  private static avoidSplittingSurrogate(text: string, end: number): number {
    if (end > 0 && end < text.length) {
      const prev = text.charCodeAt(end - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) return end - 1;
    }
    return end;
  }

  /** A start offset must not point at the low half of a surrogate pair. */
  private static avoidSplittingSurrogateStart(text: string, start: number): number {
    if (start > 0 && start < text.length) {
      const cur = text.charCodeAt(start);
      if (cur >= 0xdc00 && cur <= 0xdfff) return start - 1;
    }
    return start;
  }

  /**
   * Clean and normalize text while preserving paragraph structure
   */
  static cleanText(text: string): string {
    return text
      .replace(/\r\n/g, "\n") // Normalize line endings
      .replace(/\r/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n") // Limit excessive newlines but preserve paragraph breaks
      .replace(/[ \t]{2,}/g, " ") // Normalize multiple spaces to single space
      .replace(/[ \t]+\n/g, "\n") // Remove trailing spaces before newlines
      .replace(/\n[ \t]+/g, "\n") // Remove leading spaces after newlines
      .trim();
  }
}
