// Supabase Edge Function: process-document
// Extracts text from an uploaded document, splits it into chunks, embeds them, and replaces the
// document's stored chunks. Safe to run again on the same document (re-index): old chunks are
// replaced only after every new chunk has been embedded.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.94.1";
import {
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  DocumentProcessor,
} from "./lib/document-processor.ts";
import { EMBEDDING_MODEL, EmbeddingGenerator } from "../_shared/embedding-generator.ts";
import { ErrorHandler, ERROR_CODES } from "./lib/error-handler.ts";
import { Logger } from "./lib/logger.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// Embedding runs on the function's CPU, so cap the work per invocation. A document that would
// exceed the function's time limit would otherwise be left stuck in "processing".
const MAX_CHUNKS_PER_DOCUMENT = 1500;
const EMBED_LOG_EVERY = 5; // chunks between progress log lines
const INSERT_BATCH_SIZE = 50;

// The storage bucket is configuration, never request input: the function reads files with the
// service-role key, so a caller-chosen bucket would let any signed-in user read any bucket.
const documentsBucket = () => Deno.env.get("DOCUMENTS_BUCKET") || "documents";

// Besides the uploader, these profile roles may (re)process any document.
const ADMIN_ROLES = ["admin", "manager", "supervisor"];

interface ProcessRequest {
  documentId: string;
  userId: string;
  /** Optional overrides. Omit them to use DEFAULT_CHUNK_SIZE / DEFAULT_CHUNK_OVERLAP. */
  chunkSize?: number;
  chunkOverlap?: number;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * The storage path comes from a database column. Refuse anything that is not a plain relative
 * object key, so a tampered row cannot point the service-role download somewhere unexpected.
 */
function isSafeStoragePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 1024) return false;
  if (path.startsWith("/") || path.includes("\\") || /[\u0000-\u001F]/.test(path)) return false;
  return !path.split("/").some((segment) => segment === ".." || segment === "." || segment === "");
}

/** Compare secrets without leaking, through timing, how many leading characters matched. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hasAdminRole(
  supabase: ReturnType<typeof createClient>,
  userId: string
): Promise<boolean> {
  const { data } = await supabase.from("profiles").select("role").eq("id", userId).single();
  return !!data && ADMIN_ROLES.includes(String((data as { role: unknown }).role));
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const logger = new Logger("process-document");
  const startTime = Date.now();

  try {
    // Get authorization header
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json(401, {
        success: false,
        error: ErrorHandler.createError(ERROR_CODES.INVALID_PARAMS, "Missing authorization header"),
      });
    }

    // Parse request body
    const body: ProcessRequest = await req.json();
    const { documentId, userId } = body;
    const chunkSize = typeof body.chunkSize === "number" ? body.chunkSize : DEFAULT_CHUNK_SIZE;
    const chunkOverlap = typeof body.chunkOverlap === "number" ? body.chunkOverlap : DEFAULT_CHUNK_OVERLAP;

    if (!documentId || !userId) {
      return json(400, {
        success: false,
        error: ErrorHandler.createError(
          ERROR_CODES.INVALID_PARAMS,
          "Missing required parameters: documentId and userId"
        ),
      });
    }

    logger.info("Processing document", { documentId, userId, chunkSize, chunkOverlap });

    // Initialize Supabase client
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return json(500, {
        success: false,
        error: ErrorHandler.createError(ERROR_CODES.UNKNOWN_ERROR, "Missing Supabase configuration"),
      });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Authenticate: either a signed-in user processing their own request, or a trusted
    // server-side caller holding the service-role key (used by scripts/reprocess-documents.mjs).
    const token = authHeader.replace(/^Bearer\s+/i, "");
    const isServiceRole = timingSafeEqual(token, supabaseServiceKey);
    let callerId = "";
    if (!isServiceRole) {
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser(token);

      if (authError || !user || user.id !== userId) {
        return json(401, {
          success: false,
          error: ErrorHandler.createError(ERROR_CODES.INVALID_PARAMS, "Unauthorized"),
        });
      }
      callerId = user.id;
    }

    const failDocument = async (message: string) => {
      await supabase
        .from("documents")
        .update({
          processing_status: "failed",
          error_message: message,
          updated_at: new Date().toISOString(),
        })
        .eq("id", documentId);
    };

    // Fetch document metadata. This happens before anything is modified: the caller must be
    // allowed to touch this specific document, not merely be signed in.
    const { data: document, error: docError } = await supabase
      .from("documents")
      .select("*")
      .eq("id", documentId)
      .single();

    if (docError || !document) {
      logger.error("Document not found", { documentId, error: docError });
      return json(404, {
        success: false,
        error: ErrorHandler.createError(ERROR_CODES.DOCUMENT_NOT_FOUND, "Document not found"),
      });
    }

    if (!isServiceRole && document.uploaded_by !== callerId && !(await hasAdminRole(supabase, callerId))) {
      logger.warn("Forbidden: caller does not own this document", { documentId, callerId });
      return json(403, {
        success: false,
        error: ErrorHandler.createError(
          ERROR_CODES.FORBIDDEN,
          "You do not have permission to process this document"
        ),
      });
    }

    const storagePath = document.storage_path || document.file_name;
    if (!isSafeStoragePath(storagePath)) {
      logger.warn("Rejected unsafe storage path", { documentId });
      await failDocument("Invalid storage path");
      return json(400, {
        success: false,
        error: ErrorHandler.createError(ERROR_CODES.INVALID_PARAMS, "Invalid storage path"),
      });
    }

    logger.info("Document metadata retrieved", { fileName: document.file_name });

    // Update document status to processing
    await supabase
      .from("documents")
      .update({
        processing_status: "processing",
        updated_at: new Date().toISOString(),
      })
      .eq("id", documentId);

    // Download file from storage
    const { data: fileData, error: downloadError } = await supabase.storage
      .from(documentsBucket())
      .download(storagePath);

    if (downloadError || !fileData) {
      logger.error("Storage download failed", { error: downloadError });
      await failDocument(`Storage download failed: ${downloadError?.message}`);
      return json(500, {
        success: false,
        error: ErrorHandler.createError(
          ERROR_CODES.STORAGE_DOWNLOAD_FAILED,
          `Failed to download file: ${downloadError?.message}`
        ),
      });
    }

    logger.info("File downloaded from storage");

    // Convert file to buffer
    const fileBuffer = new Uint8Array(await fileData.arrayBuffer());

    // Extract text from file
    let extractedText: string;
    try {
      extractedText = await DocumentProcessor.extractText(
        fileBuffer,
        document.file_type || "",
        document.file_name || document.original_name || ""
      );
      extractedText = DocumentProcessor.cleanText(extractedText);
    } catch (error) {
      logger.error("Text extraction failed", { error });
      await failDocument(
        `Text extraction failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
      return json(500, { success: false, error: ErrorHandler.handleError(error) });
    }

    if (!extractedText || extractedText.trim().length === 0) {
      logger.warn("No text extracted from document");
      await failDocument("No text could be extracted from the document");
      return json(400, {
        success: false,
        error: ErrorHandler.createError(
          ERROR_CODES.NO_TEXT_EXTRACTED,
          "No text could be extracted from the document"
        ),
      });
    }

    // Lightweight validation & logging (text-only focus):
    // - Log length + preview to catch decoding issues
    // - Fail fast if content looks binary/corrupted (common cause of nonsensical chunks)
    const preview = extractedText.slice(0, 200).replace(/\s+/g, " ").trim();
    const nulCount = (extractedText.match(/\u0000/g) || []).length;
    const nonPrintable = (extractedText.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g) || []).length;
    const nonPrintableRatio = extractedText.length > 0 ? nonPrintable / extractedText.length : 0;

    logger.info("Text extracted", {
      textLength: extractedText.length,
      preview,
      nulCount,
      nonPrintableRatio: Number(nonPrintableRatio.toFixed(4)),
    });

    const isPlainText = (document.file_type || "").toLowerCase().includes("text/plain") ||
      (document.file_extension || "").toLowerCase() === "txt" ||
      (document.file_name || "").toLowerCase().endsWith(".txt") ||
      (document.original_name || "").toLowerCase().endsWith(".txt");

    if (isPlainText) {
      // Heuristics tuned for TXT: allow some control chars/newlines, but reject clearly binary content.
      if (extractedText.length < 20) {
        const msg = "Extracted text too short for indexing (TXT).";
        await failDocument(msg);
        return json(400, {
          success: false,
          error: ErrorHandler.createError(ERROR_CODES.NO_TEXT_EXTRACTED, msg),
        });
      }

      if (nulCount > 0 || nonPrintableRatio > 0.08) {
        const msg = "Extracted text appears binary/corrupted (TXT decode).";
        await failDocument(`${msg} nulCount=${nulCount} nonPrintableRatio=${nonPrintableRatio.toFixed(4)}`);
        return json(400, {
          success: false,
          error: ErrorHandler.createError(ERROR_CODES.TEXT_EXTRACTION_FAILED, msg, {
            nulCount,
            nonPrintableRatio,
          }),
        });
      }
    }

    // Update document with extracted text
    await supabase
      .from("documents")
      .update({
        content_text: extractedText,
        updated_at: new Date().toISOString(),
      })
      .eq("id", documentId);

    // Chunk the text
    logger.info("Chunking text", { textLength: extractedText.length, chunkSize, chunkOverlap });
    const chunks = DocumentProcessor.chunkText(extractedText, chunkSize, chunkOverlap);
    logger.info("Text chunked", {
      chunkCount: chunks.length,
      averageChunkSize: chunks.length > 0 ? Math.round(chunks.reduce((sum, c) => sum + c.content.length, 0) / chunks.length) : 0,
    });

    if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) {
      const msg = `Document is too large to index in one pass (${chunks.length} chunks; the limit is ${MAX_CHUNKS_PER_DOCUMENT}). Split it into smaller files.`;
      await failDocument(msg);
      return json(400, {
        success: false,
        error: ErrorHandler.createError(ERROR_CODES.INVALID_PARAMS, msg),
      });
    }

    // Embed every chunk BEFORE touching the stored index, so a failure here leaves the
    // document's existing chunks (from a previous run) intact.
    const embeddings: number[][] = [];
    try {
      for (let i = 0; i < chunks.length; i += EMBED_LOG_EVERY) {
        const batch = chunks.slice(i, i + EMBED_LOG_EVERY);
        embeddings.push(...(await EmbeddingGenerator.generateEmbeddingsBatch(batch.map((c) => c.content))));
        logger.info("Chunks embedded", { embedded: embeddings.length, total: chunks.length });
      }
    } catch (error) {
      logger.error("Embedding generation failed", { error });
      await failDocument(
        `Embedding generation failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
      return json(500, { success: false, error: ErrorHandler.handleError(error) });
    }

    // Replace the document's chunks (idempotent: re-processing never duplicates them).
    try {
      const { error: deleteError } = await supabase
        .from("document_chunks")
        .delete()
        .eq("document_id", documentId);
      if (deleteError) throw deleteError;

      const now = new Date().toISOString();
      for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
        const rows = chunks.slice(i, i + INSERT_BATCH_SIZE).map((chunk, j) => ({
          document_id: documentId,
          chunk_index: chunk.index,
          content: chunk.content,
          content_length: chunk.content.length,
          embedding: embeddings[i + j],
          metadata: {
            start_index: chunk.startIndex,
            end_index: chunk.endIndex,
            // Compatibility keys (some callers/UI may expect startChar/endChar)
            startChar: chunk.startIndex,
            endChar: chunk.endIndex,
            // Provenance, so a future re-embed or re-chunk can find stale rows.
            embedding_model: EMBEDDING_MODEL,
            chunk_size: chunkSize,
            chunk_overlap: chunkOverlap,
          },
          created_at: now,
          updated_at: now,
        }));

        const { error: insertError } = await supabase.from("document_chunks").insert(rows);
        if (insertError) throw insertError;
      }
      logger.info("Chunks stored", { total: chunks.length });
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : (error as { message?: string })?.message ?? "Unknown error";
      logger.error("Failed to store chunks", { error: message });
      await failDocument(`Failed to store chunks: ${message}`);
      return json(500, { success: false, error: ErrorHandler.handleError(new Error(message)) });
    }

    // Mark the document complete.
    await supabase
      .from("documents")
      .update({
        chunk_count: chunks.length,
        processing_status: "completed",
        error_message: null,
        isindexed: true,
        processed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", documentId);

    // Document-level embedding = the mean of its chunk embeddings. Non-fatal if it fails:
    // chunk search (the main path) does not depend on it.
    if (embeddings.length > 0) {
      const { error: docEmbeddingError } = await supabase
        .from("documents")
        .update({ embedding: EmbeddingGenerator.meanEmbedding(embeddings) })
        .eq("id", documentId);
      if (docEmbeddingError) {
        logger.warn("Document embedding update failed, but chunks were created", {
          error: docEmbeddingError.message,
        });
      }
    }

    const processingTime = Date.now() - startTime;
    logger.info("Document processing completed", {
      documentId,
      chunksCreated: chunks.length,
      processingTime,
    });

    return json(200, {
      success: true,
      documentId,
      chunksCreated: chunks.length,
      processingTime,
      embeddingModel: EMBEDDING_MODEL,
    });
  } catch (error) {
    logger.error("Unexpected error", { error });
    return json(500, { success: false, error: ErrorHandler.handleError(error) });
  }
});
