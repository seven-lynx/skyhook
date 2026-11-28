/**
 * storage/supabase.js — generic Supabase adapter.
 *
 * Works against any Supabase project. Table + column names come from the
 * user's `schema.json`; credentials come from config (or SUPABASE_URL /
 * SUPABASE_SERVICE_ROLE_KEY in .env). Uses the service-role key (bypasses RLS).
 */
import { registerStorage, registerInspector, loadSchema, mapRow } from "./index.js";

async function loadClient() {
  try {
    return (await import("@supabase/supabase-js")).createClient;
  } catch {
    throw new Error(
      "Supabase storage requires '@supabase/supabase-js'. Install it: npm i @supabase/supabase-js",
    );
  }
}

registerStorage("supabase", async (config) => {
  const { url, serviceRoleKey } = config.storage || {};
  if (!url || !serviceRoleKey) {
    throw new Error("Supabase storage needs storage.url and storage.serviceRoleKey (or SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env).");
  }
  const createClient = await loadClient();
  const client = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const schema = loadSchema(config.storage?.schemaFile) || {};
  const table = schema.table || "links";
  const urlCol = schema.columns?.url || "url";
  const conflictKey = schema.conflictKey || "url";

  return {
    provider: "supabase",
    async findExisting(urls) {
      const existing = new Set();
      for (let i = 0; i < urls.length; i += 500) {
        const chunk = urls.slice(i, i + 500);
        const { data } = await client.from(table).select(urlCol).in(urlCol, chunk);
        if (data) for (const r of data) existing.add(r[urlCol]);
      }
      return existing;
    },
    async upsert(rows) {
      let inserted = 0;
      let skipped = 0;
      for (let i = 0; i < rows.length; i += 500) {
        const batch = rows.slice(i, i + 500).map((r) => mapRow(r, schema));
        const { error, count } = await client
          .from(table)
          .upsert(batch, { onConflict: conflictKey, ignoreDuplicates: true })
          .select("id", { count: "exact", head: true });
        if (error) throw error;
        inserted += count ?? batch.length;
        skipped += Math.max(0, batch.length - (count ?? batch.length));
      }
      return { inserted, skipped };
    },
  };
});

/**
 * Read a PostgREST OpenAPI document into `{ table: [column…] }`.
 *
 * PostgREST serves this on its root path; Supabase mounts it at `/rest/v1/`. It lists what the
 * *role* may see, so a service-role key sees every exposed table. Returns null when the document
 * is not the shape we expect — a newer PostgREST, a proxy, a captured error page — because the
 * wizard's answer to that is to ask for the columns, not to throw.
 */
function openApiTables(doc) {
  const defs = doc?.definitions;
  if (!defs || typeof defs !== "object") return null;
  const out = {};
  for (const [name, def] of Object.entries(defs)) {
    const props = def?.properties;
    if (props && typeof props === "object") out[name] = Object.keys(props);
  }
  return Object.keys(out).length ? out : null;
}

/** An exact row count for one table, read-only: `HEAD` + `Prefer: count=exact`. */
async function countRows(base, headers, table) {
  const res = await fetch(`${base}/rest/v1/${encodeURIComponent(table)}?limit=1`, {
    method: "HEAD",
    headers: { ...headers, Prefer: "count=exact" },
  });
  if (!res.ok) return null;
  const total = Number((res.headers.get("content-range") || "").split("/").pop());
  return Number.isFinite(total) ? total : null;
}

/**
 * Supabase's inspector — what the credential can reach, and how many rows the chosen table holds.
 *
 * It uses `fetch`, not the SDK, on purpose: a wizard has to be able to check a credential *before*
 * the optional `@supabase/supabase-js` package is installed, and the probe is one GET.
 */
registerInspector("supabase", async (config, { table } = {}) => {
  const { url, serviceRoleKey } = config.storage || {};
  if (!url || !serviceRoleKey) {
    return {
      ok: false,
      reason: "storage.url and storage.serviceRoleKey are not set (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env)",
    };
  }
  const base = String(url).replace(/\/+$/, "");
  const headers = { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` };

  let res;
  try {
    res = await fetch(`${base}/rest/v1/`, { headers });
  } catch (err) {
    return { ok: false, target: base, reason: `could not reach ${base}: ${err.message}` };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      target: base,
      reason: `the credential was refused (HTTP ${res.status}) — use the service_role key, not the anon key`,
    };
  }
  if (!res.ok) {
    return { ok: false, target: base, reason: `${base}/rest/v1/ answered HTTP ${res.status}` };
  }

  let doc = null;
  try {
    doc = await res.json();
  } catch {
    doc = null; // a proxy's HTML page is not a document; the note below says what to do
  }
  const tables = openApiTables(doc);
  if (!tables) {
    return {
      ok: true,
      target: base,
      tables: null,
      note: "the Data API returned no OpenAPI document; map the columns by hand",
    };
  }

  const chosen = table && tables[table] ? table : null;
  let count = null;
  if (chosen) {
    try {
      count = await countRows(base, headers, chosen);
    } catch {
      count = null; // the count is a nicety; a refused HEAD must not fail the probe
    }
  }
  return {
    ok: true,
    target: base,
    tables,
    tablesList: Object.keys(tables).sort(),
    table: chosen,
    columns: chosen ? tables[chosen] : null,
    count,
  };
});
