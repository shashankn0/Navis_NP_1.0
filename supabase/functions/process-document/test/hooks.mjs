// Node module-resolution hooks that let the real process-document/index.ts run under Node:
// it imports `serve` from deno.land and `createClient` from an npm: specifier, neither of which
// Node can load. Both are redirected to small local stand-ins (see shim-*.mjs). Matching is by
// prefix so bumping the pinned versions in index.ts does not break the tests.
const here = new URL(".", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("https://deno.land/std") && specifier.endsWith("/http/server.ts")) {
    return { url: here + "shim-serve.mjs", shortCircuit: true };
  }
  if (specifier.startsWith("npm:@supabase/supabase-js")) {
    return { url: here + "shim-supabase.mjs", shortCircuit: true };
  }
  return next(specifier, context);
}
