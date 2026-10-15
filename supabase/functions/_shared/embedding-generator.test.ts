// Tests for the embedding wrapper, using a fake `Supabase.ai.Session`. Run from this folder:
//   node --test embedding-generator.test.ts      (Node 22.18+ / 24)
//   deno test embedding-generator.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMBEDDING_DIMENSIONS,
  EmbeddingGenerator,
  resetEmbeddingSessionForTests,
} from "./embedding-generator.ts";

const g = globalThis as { Supabase?: unknown };

/** A fake model: a unit vector pointing along axis (text length % dims). */
function installFakeSession(opts: { dims?: number; value?: number } = {}) {
  resetEmbeddingSessionForTests();
  const calls: Array<{ input: string; options: unknown }> = [];
  g.Supabase = {
    ai: {
      Session: class {
        constructor(model: string) {
          assert.equal(model, "gte-small");
        }
        async run(input: string, options: unknown) {
          calls.push({ input, options });
          const v = new Float32Array(opts.dims ?? EMBEDDING_DIMENSIONS);
          v[input.length % v.length] = opts.value ?? 1;
          return v;
        }
      },
    },
  };
  return calls;
}

test("fails with a clear message outside the Supabase Edge Runtime (no silent mock)", async () => {
  resetEmbeddingSessionForTests();
  delete g.Supabase;
  await assert.rejects(EmbeddingGenerator.generateEmbedding("hello"), /Supabase\.ai is not available/);
});

test("requests mean-pooled, normalised embeddings and returns a plain number[]", async () => {
  const calls = installFakeSession();
  const embedding = await EmbeddingGenerator.generateEmbedding("refund policy");
  assert.ok(Array.isArray(embedding));
  assert.equal(embedding.length, EMBEDDING_DIMENSIONS);
  assert.deepEqual(calls[0].options, { mean_pool: true, normalize: true });
});

test("rejects empty text rather than embedding it", async () => {
  installFakeSession();
  await assert.rejects(EmbeddingGenerator.generateEmbedding("   "), /empty text/);
});

test("batch preserves order", async () => {
  installFakeSession();
  const texts = ["a", "bb", "ccc"];
  const out = await EmbeddingGenerator.generateEmbeddingsBatch(texts);
  assert.equal(out.length, 3);
  out.forEach((v, i) => assert.equal(v[texts[i].length], 1));
});

test("meanEmbedding averages and re-normalises", () => {
  const e1 = new Array(EMBEDDING_DIMENSIONS).fill(0);
  const e2 = new Array(EMBEDDING_DIMENSIONS).fill(0);
  e1[0] = 1;
  e2[1] = 1;
  const mean = EmbeddingGenerator.meanEmbedding([e1, e2]);
  assert.equal(mean.length, EMBEDDING_DIMENSIONS);
  assert.ok(Math.abs(mean[0] - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(mean[1] - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(mean.reduce((s, v) => s + v * v, 0) - 1) < 1e-9);
  assert.throws(() => EmbeddingGenerator.meanEmbedding([]), /zero embeddings/);
});

test("rejects a model that returns the wrong number of dimensions", async () => {
  installFakeSession({ dims: 768 });
  await assert.rejects(EmbeddingGenerator.generateEmbedding("hello"), /dimension mismatch.*768.*384/);
});

test("rejects non-finite values", async () => {
  installFakeSession({ value: NaN });
  await assert.rejects(EmbeddingGenerator.generateEmbedding("hello"), /non-finite/);
});
