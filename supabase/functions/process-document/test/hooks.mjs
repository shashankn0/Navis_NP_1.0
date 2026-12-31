// Redirect Deno imports to local stubs so Node can run the real handler
// Match prefixes so updating pinned versions does not break tests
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
