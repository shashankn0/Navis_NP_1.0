# Document chunking checklist

Status of the chunking and indexing work. How the pipeline behaves is described in [CHUNKING_IMPROVEMENTS_SUMMARY.md](CHUNKING_IMPROVEMENTS_SUMMARY.md).

An earlier version of this checklist aimed for "2-3 chunks per document". Nothing implemented that target (the request options for it were never read), and for documents of any real length it would give chunks far larger than a useful search result, so it was dropped.

## Done

- [x] Chunks end at paragraph, sentence or line boundaries; hard cuts only for unbreakable text
- [x] Overlap starts at a sentence or paragraph boundary instead of mid-sentence
- [x] No text lost between chunks (at the old 220 / 60 settings, text with no spaces, such as a long URL, lost characters between chunks)
- [x] Chunks are trimmed; a tiny tail is absorbed rather than emitted as a near-duplicate chunk
- [x] One source of truth for chunking defaults (900 / 100); `upload-document` no longer overrides them with 220 / 60
- [x] Invalid `chunkSize` / `chunkOverlap` values are sanitised
- [x] Dead chunking code and the unused `targetChunks` / `chunkOverlapPercent` options removed
- [x] DOCX and PPTX extraction
- [x] PDF, DOCX and PPTX uploads are processed automatically (previously only `.txt`)
- [x] Real embeddings (`gte-small`) replace the hash-based mock
- [x] Re-processing a document replaces its chunks instead of duplicating them
- [x] Automated tests for the chunker, the Office reader and the embedding wrapper

## Still to do

- [ ] Test PDF extraction on real files (text PDFs, multi-column, scanned) in the deployed Supabase environment
- [ ] Re-index existing documents after deploying: `node Backend/scripts/reprocess-documents.mjs --yes`
- [ ] Build a retrieval evaluation set (about 30 real agent questions, each with the passage that answers it) and measure hit-rate at 1, 3 and 5
- [ ] Use that set to calibrate `similarity_threshold` for `gte-small`, then compare chunk sizes (for example 600 / 900 / 1,200)
- [ ] Heading-aware chunking (keep a heading with the section under it)
- [ ] Table handling for DOCX and PPTX
- [ ] OCR for scanned PDFs, or a clear message in the UI
- [ ] Run processing in the background after upload instead of inside the upload request
