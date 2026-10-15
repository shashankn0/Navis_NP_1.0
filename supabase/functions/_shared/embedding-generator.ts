// Text embeddings for document search.
//
// Uses the `gte-small` model that ships with the Supabase Edge Runtime (`Supabase.ai`). It runs
// on the function's own CPU: no API key, no per-token cost, 384 dimensions, which matches the
// `vector(384)` columns on documents / document_chunks.
//
// Chunks stored and queries searched MUST come from the same model. If you change
// EMBEDDING_MODEL / EMBEDDING_DIMENSIONS, change the column type and re-embed every document
// (Backend/scripts/reprocess-documents.mjs).

export const EMBEDDING_MODEL = "gte-small";
export const EMBEDDING_DIMENSIONS = 384;

interface EmbeddingSession {
  run(input: string, options: { mean_pool: boolean; normalize: boolean }): Promise<ArrayLike<number>>;
}
type EmbeddingSessionConstructor = new (model: string) => EmbeddingSession;

let session: EmbeddingSession | null = null;

function getSession(): EmbeddingSession {
  if (session) return session;
  const SessionClass = (globalThis as { Supabase?: { ai?: { Session?: EmbeddingSessionConstructor } } })
    .Supabase?.ai?.Session;
  if (!SessionClass) {
    throw new Error(
      "Supabase.ai is not available in this runtime. Embeddings only run on the Supabase Edge Runtime " +
        "(deployed functions or `supabase functions serve`)."
    );
  }
  session = new SessionClass(EMBEDDING_MODEL);
  return session;
}

/** Test hook: drop the cached model session so a test can install a different one. */
export function resetEmbeddingSessionForTests(): void {
  session = null;
}

export class EmbeddingGenerator {
  /** Embed one piece of text as a unit-length vector of EMBEDDING_DIMENSIONS numbers. */
  static async generateEmbedding(text: string): Promise<number[]> {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error("Cannot embed empty text");
    }

    const output = await getSession().run(text, { mean_pool: true, normalize: true });
    const embedding = Array.from(output);

    if (embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding dimension mismatch: ${EMBEDDING_MODEL} returned ${embedding.length}, expected ${EMBEDDING_DIMENSIONS}`
      );
    }
    if (!embedding.every(Number.isFinite)) {
      throw new Error(`${EMBEDDING_MODEL} returned a non-finite value`);
    }
    return embedding;
  }

  /** Embed several texts, one at a time (the model runs on the function's CPU). */
  static async generateEmbeddingsBatch(texts: string[]): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (const text of texts) {
      embeddings.push(await EmbeddingGenerator.generateEmbedding(text));
    }
    return embeddings;
  }

  /** Average several embeddings into one unit-length vector (e.g. a whole-document embedding). */
  static meanEmbedding(embeddings: number[][]): number[] {
    if (embeddings.length === 0) {
      throw new Error("Cannot average zero embeddings");
    }
    const mean = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    for (const embedding of embeddings) {
      for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) mean[i] += embedding[i];
    }
    const norm = Math.sqrt(mean.reduce((sum, v) => sum + v * v, 0));
    return norm === 0 ? mean : mean.map((v) => v / norm);
  }
}
