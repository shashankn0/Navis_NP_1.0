#!/usr/bin/env node
// Re-index documents: re-extract, re-chunk and re-embed them by calling the deployed
// `process-document` edge function once per document.
//
// Run this after deploying the real embedding model (and after any chunking change). Chunks
// embedded with the old hash-based mock are meaningless, so search will not work until every
// document has been reprocessed.
//
// Dry run by default. Nothing is changed unless you pass --yes.
//
//   SUPABASE_URL=https://<ref>.supabase.co \
//   SUPABASE_SERVICE_ROLE_KEY=<service role key> \
//   node Backend/scripts/reprocess-documents.mjs [--yes] [--only <documentId>] [--chunk-size N] [--chunk-overlap N]
//
// The service-role key is a server-side secret: run this from your machine or CI, never ship it
// to the browser, and do not commit it.

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

if (flag("--help") || flag("-h")) {
  console.log(
    "Usage: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node reprocess-documents.mjs " +
      "[--yes] [--only <documentId>] [--chunk-size N] [--chunk-overlap N]\n" +
      "Without --yes this only lists the documents that would be reprocessed."
  );
  process.exit(0);
}

const supabaseUrl = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!supabaseUrl || !serviceKey) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see --help).");
  process.exit(2);
}

const apply = flag("--yes");
const onlyId = option("--only");
const toNumber = (name) => {
  const raw = option(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name} must be a positive number`);
    process.exit(2);
  }
  return n;
};
const chunkSize = toNumber("--chunk-size");
const chunkOverlap = toNumber("--chunk-overlap");

const authHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
const PAGE = 500;

async function listDocuments() {
  const docs = [];
  for (let from = 0; ; from += PAGE) {
    const filter = onlyId ? `&id=eq.${encodeURIComponent(onlyId)}` : "";
    const res = await fetch(
      `${supabaseUrl}/rest/v1/documents?select=id,uploaded_by,file_name,processing_status&order=created_at.asc${filter}`,
      { headers: { ...authHeaders, Range: `${from}-${from + PAGE - 1}`, "Range-Unit": "items" } }
    );
    if (!res.ok) throw new Error(`Listing documents failed: HTTP ${res.status} ${await res.text()}`);
    const page = await res.json();
    docs.push(...page);
    if (page.length < PAGE) return docs;
  }
}

async function reprocess(doc) {
  const body = {
    documentId: doc.id,
    // process-document requires a userId; with the service-role key it is not checked against a session.
    userId: doc.uploaded_by ?? "service-role",
  };
  if (chunkSize !== undefined) body.chunkSize = chunkSize;
  if (chunkOverlap !== undefined) body.chunkOverlap = chunkOverlap;

  const res = await fetch(`${supabaseUrl}/functions/v1/process-document`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok || !json?.success) {
    const message = json?.error?.message ?? json?.message ?? text.slice(0, 200);
    throw new Error(`HTTP ${res.status}: ${message}`);
  }
  return json;
}

// Returns the process exit code. Never call process.exit() once fetch has been used: on Windows it can
// crash Node (exit code 0xC0000409) while keep-alive connections are still closing.
async function main() {
  let documents;
  try {
    documents = await listDocuments();
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (documents.length === 0) {
    console.log(onlyId ? `No document with id ${onlyId}.` : "No documents found.");
    return 0;
  }

  console.log(`${documents.length} document(s) to reprocess:`);
  for (const d of documents) console.log(`  ${d.id}  ${d.processing_status ?? "?"}  ${d.file_name ?? ""}`);

  if (!apply) {
    console.log("\nDry run: nothing was changed. Re-run with --yes to reprocess these documents.");
    return 0;
  }

  // One at a time: embedding runs on the function's CPU, so parallel calls mostly cause timeouts.
  let ok = 0;
  const failures = [];
  for (const [i, doc] of documents.entries()) {
    const label = `[${i + 1}/${documents.length}] ${doc.file_name ?? doc.id}`;
    try {
      const result = await reprocess(doc);
      ok++;
      console.log(`${label}: ${result.chunksCreated} chunks in ${result.processingTime} ms`);
    } catch (error) {
      failures.push({ doc, message: error.message });
      console.error(`${label}: FAILED - ${error.message}`);
    }
  }

  console.log(`\nDone: ${ok} succeeded, ${failures.length} failed.`);
  if (failures.length > 0) {
    console.log("Failed documents (if embedding failed, their previous chunks were left in place):");
    for (const f of failures) console.log(`  ${f.doc.id}  ${f.doc.file_name ?? ""}  ${f.message}`);
    return 1;
  }
  return 0;
}

process.exitCode = await main();
