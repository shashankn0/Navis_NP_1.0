// End-to-end tests of the real process-document handler (index.ts) against an in-memory fake
// Supabase (shim-supabase.mjs). Covers authentication, per-document authorization, idempotent
// re-indexing, failure safety, storage hardening, and DOCX/PPTX through the whole pipeline.
//
// Run from this folder (Node 22.18+, no install):
//   node --import ./register.mjs --test handler.test.mts
//
// This exercises our logic, not Supabase itself: row-level security, the storage API and the real
// gte-small model are faked, so a deploy to a staging project is still needed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeZip } from "../lib/test-helpers.ts";

const SERVICE_KEY = "service-role-key-for-tests-0123456789";
const ENV: Record<string, string> = { SUPABASE_URL: "http://fake", SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY };
(globalThis as any).Deno = { env: { get: (k: string) => ENV[k] } };

let embedCalls = 0;
let failEmbedAfter = Infinity;
(globalThis as any).Supabase = {
  ai: {
    Session: class {
      constructor(_m: string) {}
      async run(input: string) {
        embedCalls++;
        if (embedCalls > failEmbedAfter) throw new Error("model crashed");
        const v = new Float32Array(384);
        for (let i = 0; i < input.length; i++) v[(input.charCodeAt(i) * 7 + i) % 384] += 1;
        const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
        return v.map((x) => x / n);
      }
    },
  },
};

await import(new URL("../index.ts", import.meta.url).href);
const handler = (globalThis as any).__handler as (req: Request) => Promise<Response>;

const POLICY = Array.from({ length: 12 }, (_, i) =>
  `Section ${i + 1}. Our refund policy allows returns within 30 days of purchase. Customers must provide an order number and the original payment method. Items must be unused and in original packaging. Electronics have a shorter 14 day window. If the customer is outside the window, escalate to a supervisor who can approve exceptions.`
).join("\n\n");

function freshDb(files: Record<string, Uint8Array | string> = {}) {
  const enc = new TextEncoder();
  const f: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) f[k] = typeof v === "string" ? enc.encode(v) : v;
  (globalThis as any).__fakeDb = {
    ops: [] as any[],
    users: { "user-token-1": { id: "u1" }, "user-token-2": { id: "u2" }, "admin-token": { id: "u3" }, "manager-token": { id: "u4" } },
    files: f,
    tables: {
      profiles: [{ id: "u1", role: "agent" }, { id: "u2", role: "agent" }, { id: "u3", role: "admin" }, { id: "u4", role: "manager" }],
      documents: [{ id: "d1", uploaded_by: "u1", file_name: "policy.txt", original_name: "policy.txt", file_type: "text/plain", file_extension: "txt", storage_path: "u1/policy.txt", processing_status: "pending" }],
      document_chunks: [],
    },
    failOn: undefined as undefined | ((t: string, op: string, p?: any) => any),
  };
  return (globalThis as any).__fakeDb;
}

const call = async (body: unknown, token: string | null = "user-token-1") => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await handler(new Request("http://x/process-document", { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() as any };
};

beforeEach(() => { embedCalls = 0; failEmbedAfter = Infinity; });

test("auth: missing header, bad token, and user/userId mismatch are all 401", async () => {
  freshDb({ "documents/u1/policy.txt": POLICY });
  assert.equal((await call({ documentId: "d1", userId: "u1" }, null)).status, 401);
  assert.equal((await call({ documentId: "d1", userId: "u1" }, "nope")).status, 401);
  assert.equal((await call({ documentId: "d1", userId: "u1" }, "user-token-2")).status, 401);
  assert.equal((await call({ userId: "u1" })).status, 400);
});

test("happy path: chunks, embeddings, metadata and document status", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  const { status, json } = await call({ documentId: "d1", userId: "u1" });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.success, true);
  assert.equal(json.embeddingModel, "gte-small");
  const chunks = db.tables.document_chunks;
  assert.equal(json.chunksCreated, chunks.length);
  assert.ok(chunks.length >= 5 && chunks.length <= 12, `chunks=${chunks.length}`);
  chunks.forEach((c: any, i: number) => {
    assert.equal(c.chunk_index, i);
    assert.equal(c.document_id, "d1");
    assert.equal(c.embedding.length, 384);
    assert.equal(c.content_length, c.content.length);
    assert.equal(c.metadata.embedding_model, "gte-small");
    assert.equal(c.metadata.chunk_size, 900);
    assert.equal(c.metadata.chunk_overlap, 100);
    assert.equal(c.metadata.startChar, c.metadata.start_index);
  });
  const doc = db.tables.documents[0];
  assert.equal(doc.processing_status, "completed");
  assert.equal(doc.chunk_count, chunks.length);
  assert.equal(doc.isindexed, true);
  assert.equal(doc.error_message, null);
  assert.equal(doc.embedding.length, 384);
  assert.ok(Math.abs(doc.embedding.reduce((s: number, x: number) => s + x * x, 0) - 1) < 1e-6, "document embedding is unit length");
  assert.ok(doc.content_text.startsWith("Section 1."));
});

test("idempotent: processing the same document twice does not duplicate chunks", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  const first = await call({ documentId: "d1", userId: "u1" });
  const n = db.tables.document_chunks.length;
  const second = await call({ documentId: "d1", userId: "u1" });
  assert.equal(second.status, 200);
  assert.equal(db.tables.document_chunks.length, n, "same number of chunks after reprocessing");
  assert.equal(second.json.chunksCreated, first.json.chunksCreated);
  const idx = db.tables.document_chunks.map((c: any) => c.chunk_index);
  assert.deepEqual(idx, [...Array(n).keys()], "chunk indexes are 0..n-1 with no repeats");
  const delIdx = db.ops.map((o: any, i: number) => (o.op === "delete" && o.table === "document_chunks" ? i : -1)).filter((i: number) => i >= 0);
  assert.equal(delIdx.length, 2, "one delete per run");
});

test("service-role caller may process on behalf of any user (reprocess script)", async () => {
  freshDb({ "documents/u1/policy.txt": POLICY });
  const r = await call({ documentId: "d1", userId: "u1" }, SERVICE_KEY);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // a near-miss key must not work
  const wrong = await call({ documentId: "d1", userId: "u1" }, SERVICE_KEY.slice(0, -1) + "X");
  assert.equal(wrong.status, 401);
});

test("embedding failure on a re-index leaves the existing chunks untouched", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  await call({ documentId: "d1", userId: "u1" });
  const before = JSON.stringify(db.tables.document_chunks);
  failEmbedAfter = embedCalls + 3; // fail partway through the second run
  const r = await call({ documentId: "d1", userId: "u1" });
  assert.equal(r.status, 500);
  assert.equal(JSON.stringify(db.tables.document_chunks), before, "old chunks must still be there");
  assert.equal(db.tables.documents[0].processing_status, "failed");
  assert.match(db.tables.documents[0].error_message, /Embedding generation failed: model crashed/);
});

test("a database error while storing chunks marks the document failed", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  db.failOn = (t: string, op: string) => (t === "document_chunks" && op === "insert" ? { message: "disk full" } : null);
  const r = await call({ documentId: "d1", userId: "u1" });
  assert.equal(r.status, 500);
  assert.equal(db.tables.documents[0].processing_status, "failed");
  assert.match(db.tables.documents[0].error_message, /Failed to store chunks: disk full/);
});

test("chunkSize / chunkOverlap in the request are honoured and recorded", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  const small = await call({ documentId: "d1", userId: "u1", chunkSize: 300, chunkOverlap: 40 });
  assert.ok(small.json.chunksCreated > 12);
  assert.equal(db.tables.document_chunks[0].metadata.chunk_size, 300);
  assert.equal(db.tables.document_chunks[0].metadata.chunk_overlap, 40);
});

test("a document that would need too many chunks is rejected, not left 'processing'", async () => {
  const db = freshDb({ "documents/u1/policy.txt": "word ".repeat(400_000) }); // ~2 MB -> >1500 chunks
  const r = await call({ documentId: "d1", userId: "u1" });
  assert.equal(r.status, 400);
  assert.equal(db.tables.documents[0].processing_status, "failed");
  assert.match(db.tables.documents[0].error_message, /too large to index/);
  assert.equal(embedCalls, 0, "must not start embedding");
});

test("binary 'txt' content, missing documents and missing files are rejected cleanly", async () => {
  let db = freshDb({ "documents/u1/policy.txt": "abc\u0000def ".repeat(20) });
  assert.equal((await call({ documentId: "d1", userId: "u1" })).status, 400);
  assert.equal(db.tables.documents[0].processing_status, "failed");

  db = freshDb({ "documents/u1/policy.txt": POLICY });
  assert.equal((await call({ documentId: "missing", userId: "u1" })).status, 404);

  db = freshDb({}); // row exists, storage object does not
  const r = await call({ documentId: "d1", userId: "u1" });
  assert.equal(r.status, 500);
  assert.equal(r.json.error.code, "STORAGE_DOWNLOAD_FAILED");
});

test("DOCX and PPTX documents flow through the whole pipeline", async () => {
  const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const docx = await makeZip([{
    name: "word/document.xml",
    content: `<w:document xmlns:w="w"><w:body>${para("Refund Policy")}${para("Customers may return items within 30 days of purchase with a receipt.")}</w:body></w:document>`,
  }]);
  const slide = (t: string) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  const pptx = await makeZip([
    { name: "ppt/slides/slide1.xml", content: slide("Onboarding checklist for new agents") },
    { name: "ppt/notesSlides/notesSlide1.xml", content: slide("Greet the customer by name") },
  ]);
  const cases: Array<[string, Uint8Array, string, string]> = [
    ["policy.docx", docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Refund Policy"],
    ["deck.pptx", pptx, "application/vnd.openxmlformats-officedocument.presentationml.presentation", "Slide 1"],
  ];
  for (const [name, bytes, mime, expectedStart] of cases) {
    const db = freshDb({ [`documents/u1/${name}`]: bytes });
    Object.assign(db.tables.documents[0], { file_name: name, original_name: name, file_type: mime, file_extension: name.split(".")[1], storage_path: `u1/${name}` });
    const r = await call({ documentId: "d1", userId: "u1" });
    assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.json)}`);
    assert.ok(db.tables.document_chunks.length >= 1);
    assert.equal(db.tables.documents[0].processing_status, "completed");
    assert.ok(db.tables.documents[0].content_text.startsWith(expectedStart), `${name} text: ${db.tables.documents[0].content_text.slice(0, 40)}`);
  }
});

test("unsupported types fail with a readable message", async () => {
  const db = freshDb({ "documents/u1/x.xyz": "hello world this is text" });
  Object.assign(db.tables.documents[0], { file_name: "x.xyz", original_name: "x.xyz", file_type: "application/octet-stream", file_extension: "xyz", storage_path: "u1/x.xyz" });
  const r = await call({ documentId: "d1", userId: "u1" });
  assert.equal(r.status, 500);
  assert.match(db.tables.documents[0].error_message, /Unsupported file type/);
});

test("authorization: a signed-in user cannot process (or touch) someone else's document", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY });
  const r = await call({ documentId: "d1", userId: "u2" }, "user-token-2");
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(r.json.error.code, "FORBIDDEN");
  assert.equal(db.ops.length, 0, "no write of any kind may happen before the permission check");
  assert.equal(db.tables.documents[0].processing_status, "pending");
  assert.equal(db.tables.document_chunks.length, 0);
  assert.equal(embedCalls, 0, "no embedding work for a forbidden request");
});

test("authorization: the owner, admins and managers may process; plain agents may not", async () => {
  for (const [token, userId, expected] of [["user-token-1", "u1", 200], ["admin-token", "u3", 200], ["manager-token", "u4", 200], ["user-token-2", "u2", 403]] as const) {
    freshDb({ "documents/u1/policy.txt": POLICY });
    const r = await call({ documentId: "d1", userId }, token);
    assert.equal(r.status, expected, `${token}: ${JSON.stringify(r.json)}`);
  }
});

test("authorization: an orphaned document (no uploader) is limited to admins and the service role", async () => {
  for (const [token, userId, expected] of [["user-token-1", "u1", 403], ["admin-token", "u3", 200], [SERVICE_KEY, "anyone", 200]] as const) {
    const db = freshDb({ "documents/u1/policy.txt": POLICY });
    db.tables.documents[0].uploaded_by = null;
    const r = await call({ documentId: "d1", userId }, token);
    assert.equal(r.status, expected, `${token}: ${JSON.stringify(r.json)}`);
  }
});

test("authorization: a request for a document that does not exist is 404, not 403", async () => {
  freshDb({ "documents/u1/policy.txt": POLICY });
  assert.equal((await call({ documentId: "nope", userId: "u2" }, "user-token-2")).status, 404);
});

test("storage: a caller-supplied bucketName is ignored (service-role reads must not be steerable)", async () => {
  const db = freshDb({ "documents/u1/policy.txt": POLICY, "private-bucket/u1/policy.txt": "TOP SECRET payroll data that must never be indexed here." });
  const r = await call({ documentId: "d1", userId: "u1", bucketName: "private-bucket" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(db.tables.documents[0].content_text.startsWith("Section 1."), "indexed the configured bucket's file");
  assert.ok(!db.tables.documents[0].content_text.includes("TOP SECRET"));
});

test("storage: the bucket comes from DOCUMENTS_BUCKET when configured", async () => {
  ENV.DOCUMENTS_BUCKET = "kb-prod";
  try {
    const db = freshDb({ "kb-prod/u1/policy.txt": POLICY });
    assert.equal((await call({ documentId: "d1", userId: "u1" })).status, 200);
    assert.equal(db.tables.documents[0].processing_status, "completed");
    const db2 = freshDb({ "documents/u1/policy.txt": POLICY }); // file only in the default bucket
    const r = await call({ documentId: "d1", userId: "u1" });
    assert.equal(r.status, 500);
    assert.equal(r.json.error.code, "STORAGE_DOWNLOAD_FAILED");
    assert.equal(db2.tables.documents[0].processing_status, "failed");
  } finally {
    delete ENV.DOCUMENTS_BUCKET;
  }
});

test("storage: tampered storage paths are rejected before any download, for every caller", async () => {
  const bad = ["../secrets.txt", "/etc/passwd", "a/../b.txt", "a//b.txt", "a\b.txt", "./x.txt", "x\u0000.txt", "", "a/", "x".repeat(1100)];
  for (const storage_path of bad) {
    for (const token of ["user-token-1", SERVICE_KEY]) {
      const db = freshDb({ "documents/u1/policy.txt": POLICY, "documents/../secrets.txt": "secret", "documents//etc/passwd": "root:x" });
      db.tables.documents[0].storage_path = storage_path;
      db.tables.documents[0].file_name = ""; // no fallback to a safe file_name
      const r = await call({ documentId: "d1", userId: "u1" }, token);
      assert.equal(r.status, 400, `${JSON.stringify(storage_path.slice(0, 20))} as ${token.slice(0, 8)}: ${JSON.stringify(r.json)}`);
      assert.equal(db.tables.documents[0].error_message, "Invalid storage path");
      assert.equal(db.tables.document_chunks.length, 0);
      assert.equal(embedCalls, 0);
    }
  }
});

test("storage: ordinary nested and timestamped paths still work", async () => {
  for (const path of ["u1/policy.txt", "1700000000000_policy.txt", "team a/Q3 policy (final).txt"]) {
    const db = freshDb({ [`documents/${path}`]: POLICY });
    db.tables.documents[0].storage_path = path;
    const r = await call({ documentId: "d1", userId: "u1" });
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
  }
});
