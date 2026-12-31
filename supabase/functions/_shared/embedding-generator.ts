// Supabase gte-small runs on the function CPU and matches the vector(384) columns
// Re-embed stored documents after a model change so queries use compatible vectors
// Update the vector column types if the dimensions change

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

/** Reset the cached session so tests can swap models */
export function resetEmbeddingSessionForTests(): void {
  session = null;
}

export class EmbeddingGenerator {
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

  /** Embed sequentially: the model runs on the function CPU */
  static async generateEmbeddingsBatch(texts: string[]): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (const text of texts) {
      embeddings.push(await EmbeddingGenerator.generateEmbedding(text));
    }
    return embeddings;
  }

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
