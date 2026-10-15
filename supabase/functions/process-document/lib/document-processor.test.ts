// Tests for DocumentProcessor.chunkText.
//
// Run from this folder with either runtime (no install step, no network):
//   node --test document-processor.test.ts          (Node 22.18+ / 24)
//   deno test document-processor.test.ts            (Deno, as used by Supabase Edge Functions)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type Chunk,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  DocumentProcessor,
} from "./document-processor.ts";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Deterministic PRNG so failures are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Invariants that must hold for every input and every parameter combination. */
function assertInvariants(rawText: string, chunks: Chunk[], size: number, label: string) {
  const text = DocumentProcessor.cleanText(rawText);
  if (text.length === 0) {
    assert.equal(chunks.length, 0, `${label}: empty text -> no chunks`);
    return;
  }
  assert.ok(chunks.length > 0, `${label}: non-empty text -> at least one chunk`);

  // Soft maximum: forward tolerance (50) plus an absorbed tail (15% of size).
  const softMax = Math.ceil(size * 1.15) + 50;

  chunks.forEach((c, i) => {
    assert.equal(c.index, i, `${label}: sequential index`);
    assert.equal(text.slice(c.startIndex, c.endIndex), c.content, `${label}: content matches offsets (chunk ${i})`);
    assert.ok(c.content.length > 0, `${label}: chunk ${i} is non-empty`);
    assert.ok(c.content.length <= softMax, `${label}: chunk ${i} length ${c.content.length} exceeds soft max ${softMax}`);
    assert.equal(c.content, c.content.trim(), `${label}: chunk ${i} is trimmed`);
    assert.ok(!LONE_SURROGATE.test(c.content), `${label}: chunk ${i} has a lone surrogate`);
    if (i > 0) {
      const prev = chunks[i - 1];
      assert.ok(c.startIndex > prev.startIndex, `${label}: starts strictly increase (chunk ${i})`);
      assert.ok(c.endIndex > prev.endIndex, `${label}: ends strictly increase (chunk ${i})`);
      if (c.startIndex > prev.endIndex) {
        // Only whitespace may be skipped between chunks; never content.
        assert.equal(
          text.slice(prev.endIndex, c.startIndex).trim(),
          "",
          `${label}: text lost between chunk ${i - 1} and ${i}`
        );
      }
    }
  });

  assert.equal(chunks[0].startIndex, text.length - text.trimStart().length, `${label}: first chunk starts at first character`);
  assert.equal(chunks[chunks.length - 1].endIndex, text.length, `${label}: last chunk reaches the end`);
}

const POLICY_PARAGRAPH = (n: number) =>
  `Section ${n}. Our refund policy allows returns within 30 days of purchase. Customers must provide an order number and the original payment method. Items must be unused and in original packaging. Electronics have a shorter 14 day window. If the customer is outside the window, escalate to a supervisor who can approve exceptions for loyalty members.`;
const POLICY_DOC = Array.from({ length: 14 }, (_, i) => POLICY_PARAGRAPH(i + 1)).join("\n\n");

test("defaults are 900 / 100", () => {
  assert.equal(DEFAULT_CHUNK_SIZE, 900);
  assert.equal(DEFAULT_CHUNK_OVERLAP, 100);
});

test("empty and whitespace-only input produce no chunks", () => {
  assert.deepEqual(DocumentProcessor.chunkText(""), []);
  assert.deepEqual(DocumentProcessor.chunkText("   \n\n\t  "), []);
});

test("a short document is a single trimmed chunk", () => {
  const chunks = DocumentProcessor.chunkText("  \n  Hello there.  How can I help?  \n ");
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].content, "Hello there. How can I help?");
  assert.equal(chunks[0].startIndex, 0);
});

test("invalid parameters fall back to safe values instead of looping or throwing", () => {
  for (const [size, overlap] of [[NaN, NaN], [-5, -5], [0, 0], [50, 500], [100, 100], [Infinity, 10]] as const) {
    const chunks = DocumentProcessor.chunkText(POLICY_DOC, size, overlap);
    assert.ok(chunks.length > 0);
    assertInvariants(POLICY_DOC, chunks, Number.isFinite(size) ? Math.max(100, Math.floor(size)) : 900, `size=${size} overlap=${overlap}`);
  }
});

test("invariants hold across documents and parameters", () => {
  const hardWrapped = POLICY_DOC.replace(/\n\n/g, "\n").replace(/(.{70}) /g, "$1\n");
  const bullets = Array.from({ length: 60 }, (_, i) => `- Step ${i + 1}: verify the account before making changes`).join("\n");
  const docs: Record<string, string> = {
    policy: POLICY_DOC,
    hardWrapped,
    bullets,
    singleHugeParagraph: POLICY_DOC.replace(/\n\n/g, " "),
    crlf: POLICY_DOC.replace(/\n/g, "\r\n"),
    longUrl: "See https://example.com/" + "a".repeat(2500) + " for details.",
    emojiNoSpaces: "😀".repeat(1500),
    cjkNoSpaces: "退款政策允许在购买后三十天内退货".repeat(120),
    shortTail: "word ".repeat(180).trim() + ". End.",
  };
  const params: Array<[number, number]> = [[220, 60], [500, 50], [900, 100], [900, 0], [1500, 300], [100, 50]];

  for (const [name, text] of Object.entries(docs)) {
    for (const [size, overlap] of params) {
      const chunks = DocumentProcessor.chunkText(text, size, overlap);
      assertInvariants(text, chunks, size, `${name} @ ${size}/${overlap}`);
    }
  }
});

test("fuzz: 300 random documents and parameter sets", () => {
  const rand = mulberry32(20260214);
  const words = ["refund", "order", "customer", "policy", "the", "a", "within", "days", "escalate", "supervisor", "account", "verify", "e.g.", "Dr.", "No.", "3.5", "https://x.io/p?q=1"];
  const seps = [" ", " ", " ", " ", ". ", "! ", "? ", ", ", "\n", "\n\n", "  ", "\t", "\n\n\n\n"];
  for (let t = 0; t < 300; t++) {
    let text = "";
    const target = Math.floor(rand() * 6000);
    while (text.length < target) {
      const r = rand();
      if (r < 0.01) text += "x".repeat(Math.floor(rand() * 400)); // unbreakable run
      else if (r < 0.02) text += "😀🎉";
      else text += words[Math.floor(rand() * words.length)] + seps[Math.floor(rand() * seps.length)];
    }
    const size = 100 + Math.floor(rand() * 1500);
    const overlap = Math.floor(rand() * 400);
    const chunks = DocumentProcessor.chunkText(text, size, overlap);
    assertInvariants(text, chunks, size, `fuzz #${t} (len=${text.length}, ${size}/${overlap})`);
  }
});

test("no text is dropped from unbreakable input (regression: 220/60 used to lose 20 chars per chunk)", () => {
  const text = "https://example.com/" + "a".repeat(2500);
  const chunks = DocumentProcessor.chunkText(text, 220, 60);
  assertInvariants(text, chunks, 220, "long url");
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].startIndex <= chunks[i - 1].endIndex, `gap before chunk ${i}`);
  }
});

test("consecutive chunks overlap when the text is breakable", () => {
  const chunks = DocumentProcessor.chunkText(POLICY_DOC);
  assert.ok(chunks.length > 3);
  for (let i = 1; i < chunks.length; i++) {
    const overlap = chunks[i - 1].endIndex - chunks[i].startIndex;
    assert.ok(overlap > 0, `chunk ${i} should overlap the previous chunk`);
    assert.ok(overlap <= Math.floor(DEFAULT_CHUNK_OVERLAP * 1.5), `overlap ${overlap} should stay within 1.5x the setting`);
  }
});

test("overlap starts at a sentence boundary when one is close", () => {
  const text = DocumentProcessor.cleanText(POLICY_DOC);
  const chunks = DocumentProcessor.chunkText(POLICY_DOC);
  const sentenceStarts = chunks.slice(1).filter((c) => /[.!?]["')\]]*\s+$/.test(text.slice(0, c.startIndex)));
  assert.equal(sentenceStarts.length, chunks.length - 1, "every overlap should open at a sentence start");
});

test("chunks end on paragraph boundaries when paragraphs fit", () => {
  const paragraph = (n: number) => `Paragraph ${n}. ` + "This sentence is filler for the test. ".repeat(8).trim();
  const text = Array.from({ length: 8 }, (_, i) => paragraph(i + 1)).join("\n\n");
  const cleaned = DocumentProcessor.cleanText(text);
  const chunks = DocumentProcessor.chunkText(text, 900, 0);
  assert.ok(chunks.length > 1);
  for (const c of chunks.slice(0, -1)) {
    assert.ok(cleaned.slice(c.endIndex).startsWith("\n\n"), `chunk ${c.index} should end right before a paragraph break`);
  }
});

test("a short remainder is absorbed rather than emitted as a near-duplicate chunk", () => {
  const size = 900;
  const minNewText = Math.floor(size * 0.15);
  let multiChunkDocs = 0;
  // Sweep the document length (24 chars per repeat) across several full chunk steps so the
  // remainder after the second-to-last chunk takes every size from 0 to a full chunk.
  for (let repeats = 40; repeats <= 160; repeats++) {
    const text = "alpha beta gamma delta. ".repeat(repeats).trim();
    const chunks = DocumentProcessor.chunkText(text, size, 100);
    if (chunks.length < 2) continue;
    multiChunkDocs++;
    const last = chunks[chunks.length - 1];
    const prev = chunks[chunks.length - 2];
    assert.ok(
      last.endIndex - prev.endIndex > minNewText,
      `repeats=${repeats}: final chunk adds only ${last.endIndex - prev.endIndex} new chars`
    );
  }
  assert.ok(multiChunkDocs > 50, "the sweep should cover many multi-chunk documents");
});

test("output is deterministic", () => {
  assert.deepEqual(DocumentProcessor.chunkText(POLICY_DOC), DocumentProcessor.chunkText(POLICY_DOC));
});

test("typical documents produce sensible chunk counts at the defaults", () => {
  // ~4.9k chars of policy text: expect roughly 7 chunks of ~800 chars, not the ~28 tiny ones of the old 220/60 setting.
  const chunks = DocumentProcessor.chunkText(POLICY_DOC);
  assert.ok(chunks.length >= 5 && chunks.length <= 9, `got ${chunks.length} chunks`);
  const avg = chunks.reduce((n, c) => n + c.content.length, 0) / chunks.length;
  assert.ok(avg > 600 && avg < 1000, `average chunk length ${avg}`);
});
