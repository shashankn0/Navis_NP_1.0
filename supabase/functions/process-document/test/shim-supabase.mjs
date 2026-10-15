// A small in-memory stand-in for the parts of supabase-js that process-document uses.
export function createClient() {
  const db = globalThis.__fakeDb;
  const log = (op, table, extra) => db.ops.push({ op, table, ...extra });
  const builder = (table) => {
    const state = { table, filter: null, action: null, payload: null, single: false };
    const run = () => {
      const rows = db.tables[table] ?? (db.tables[table] = []);
      const match = (r) => !state.filter || r[state.filter[0]] === state.filter[1];
      if (state.action === "select") {
        const found = rows.filter(match);
        if (state.single) return found.length ? { data: found[0], error: null } : { data: null, error: { message: "not found" } };
        return { data: found, error: null };
      }
      if (state.action === "update") { rows.filter(match).forEach((r) => Object.assign(r, state.payload)); log("update", table, { payload: state.payload }); return { error: db.failOn?.(table, "update", state.payload) ?? null }; }
      if (state.action === "delete") { const keep = rows.filter((r) => !match(r)); db.tables[table] = keep; log("delete", table, { filter: state.filter }); return { error: db.failOn?.(table, "delete") ?? null }; }
      if (state.action === "insert") { const err = db.failOn?.(table, "insert", state.payload); if (!err) rows.push(...state.payload.map((r) => ({ ...r }))); log("insert", table, { n: state.payload.length }); return { error: err ?? null }; }
      throw new Error("unsupported action " + state.action);
    };
    const api = {
      select() { state.action = "select"; return api; },
      update(p) { state.action = "update"; state.payload = p; return api; },
      delete() { state.action = "delete"; return api; },
      insert(p) { state.action = "insert"; state.payload = Array.isArray(p) ? p : [p]; return api; },
      eq(col, val) { state.filter = [col, val]; return api; },
      single() { state.single = true; return api; },
      then(resolve, reject) { try { resolve(run()); } catch (e) { reject?.(e); } },
    };
    return api;
  };
  return {
    from: builder,
    auth: { async getUser(token) { const u = db.users[token]; return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: "bad jwt" } }; } },
    storage: { from: (bucket) => ({ async download(path) { const f = db.files[`${bucket}/${path}`]; return f ? { data: new Blob([f]), error: null } : { data: null, error: { message: "Object not found" } }; } }) },
  };
}
