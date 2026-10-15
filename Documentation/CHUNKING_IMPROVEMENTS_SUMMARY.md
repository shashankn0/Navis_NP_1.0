# Document chunking and indexing

How an uploaded file becomes searchable, as the code works today. (This replaces an earlier version of this page that described "2-3 chunks per document"; the code never did that.)

## Pipeline

```
upload-document            stores the file, creates the documents row (uploaded_by = the user)
   │  auto-runs for .txt .pdf .docx .pptx
   ▼
process-document           1. fetch the row, check the caller may process it (uploader, admin/manager/supervisor, or service role)
                           2. download from the configured bucket
                           3. extract text            DocumentProcessor.extractText
                           4. normalise + chunk       DocumentProcessor.cleanText / chunkText
                           5. embed every chunk       gte-small, 384 dims
                           6. replace the document's chunks, then store a document-level embedding (mean of chunk vectors)
   ▼
retrieve-similar-chunks    embeds the query with the same model, calls search_document_chunks (cosine similarity)
```

Step 6 only happens after step 5 succeeded for every chunk, so re-processing a document is safe: it replaces the old chunks, never duplicates them, and a failed run leaves the previous index in place.

## Chunking

Defaults live in `supabase/functions/process-document/lib/document-processor.ts`:

| Setting | Default | Notes |
|---|---|---|
| `chunkSize` | 900 characters (about 200 tokens) | A soft limit, see below. Values under 100 are raised to 100. |
| `chunkOverlap` | 100 characters | Capped at half of `chunkSize`. |

Both can be sent in the `process-document` request body to override the defaults. They are recorded in each chunk's `metadata` (`chunk_size`, `chunk_overlap`, `embedding_model`) so stale rows can be found later.

**Where a chunk ends**, in priority order, searching back from `chunkSize`: a paragraph break, a sentence end (`. ! ?` plus closing quotes/brackets), a line break, any whitespace, and only then a hard cut (for example inside a very long URL). Paragraph, sentence and line breaks are used only if they leave a chunk at least half full.

**Where the next chunk starts:** it repeats about `chunkOverlap` characters of the previous chunk, beginning at a paragraph or sentence start when one is close enough (the overlap may stretch to 1.5x for that), otherwise at a word boundary. This is why chunks no longer open mid-sentence in normal prose.

**Soft limit:** a chunk can run past `chunkSize` by up to 50 characters (to finish a sentence) and by up to 15% more when the remaining tail is tiny and is absorbed instead of becoming a near-duplicate final chunk. At the defaults that is at most about 1,085 characters.

Guarantees, enforced by tests (`document-processor.test.ts`): offsets always satisfy `content === text.slice(start, end)`; no characters are skipped between chunks; chunks are trimmed; a UTF-16 surrogate pair is never split; the algorithm always makes forward progress, whatever parameters it is given.

## Supported formats

| Format | How | Notes |
|---|---|---|
| `.txt` | UTF-8 decode | Rejected if it looks binary. |
| `.docx` | Built-in ZIP + XML reader (`office-extractor.ts`) | Paragraphs separated by blank lines. Tables come out one cell per paragraph. Headers, footers and footnotes are not read. |
| `.pptx` | Same | Each slide is `Slide N` plus its text, then `Speaker notes: ...` if present. |
| `.pdf` | pdf.js from esm.sh, with a regex fallback | **Not verified.** It has not been tested on real PDFs, in this repo or here. Scanned (image-only) PDFs have no text layer and will fail; there is no OCR. |
| `.doc`, `.ppt`, `.xls*`, others | not supported | The upload succeeds and processing reports `Unsupported file type`. |

The Office reader treats files as hostile: at most 40 MB of XML is inflated per file (summed over every part), parsing is linear-time, and characters Postgres cannot store are dropped.

## Limits

- 1,500 chunks per document (about 1.3 MB of text at the defaults). Larger documents fail with a message instead of timing out; split them.
- 50 MB per upload (`upload-document`).
- Embedding runs on the function's CPU, one chunk at a time, and `upload-document` waits for it. Very large files can make the upload request slow.

## Embeddings

`supabase/functions/_shared/embedding-generator.ts` uses the `gte-small` model built into the Supabase Edge Runtime: 384 dimensions, no API key, no per-token cost, and it matches the `vector(384)` columns. It **only runs on the Supabase Edge Runtime** (v1.36.0 or newer: deployed functions, or `supabase functions serve` with a current CLI); anywhere else it throws rather than quietly producing fake vectors, which is what the old mock did.

Stored chunks and queries must come from the same model. After changing the model, the dimensions, or chunking settings, re-index everything:

```powershell
$env:SUPABASE_URL = "https://<ref>.supabase.co"
$env:SUPABASE_SERVICE_ROLE_KEY = "<service role key>"   # server-side secret; do not commit
node Backend/scripts/reprocess-documents.mjs            # dry run: lists what it would do
node Backend/scripts/reprocess-documents.mjs --yes      # reprocess every document, one at a time
```

## Tests

No install step; Node 22.18+ runs TypeScript directly.

```powershell
node --test supabase/functions/process-document/lib/document-processor.test.ts
node --test supabase/functions/process-document/lib/office-extractor.test.ts
node --test supabase/functions/_shared/embedding-generator.test.ts

# the real process-document handler against an in-memory fake Supabase (run from that folder)
cd supabase/functions/process-document/test
node --import ./register.mjs --test handler.test.mts
```

`deno test <file>` works too. These cover the chunker, the DOCX/PPTX reader (including zip-bomb and crafted-XML cases) and the embedding wrapper (against a fake model). `handler.test.mts` drives the real `process-document` handler (authentication, per-document authorization, idempotent re-indexing, failure safety, storage hardening, DOCX/PPTX end to end) against an in-memory fake Supabase. Row-level security, the storage API and the real model are faked, so it does not replace a deploy to a staging project.

## Known gaps

- The search `similarity_threshold` defaults to 0.7. That number was picked for the old mock and has **not** been calibrated for `gte-small`, whose cosine scores tend to sit high. Measure it on real questions before trusting it.
- There is no retrieval evaluation set yet, so the 900/100 defaults are reasonable starting points, not tuned values.
- Chunking ignores headings and tables. A heading can end up at the bottom of one chunk and its section at the top of the next.
- The knowledge base is shared by every signed-in user (there is no organisation or tenant column).
