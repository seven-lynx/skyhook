/**
 * storage/index.js — StorageAdapter contract, registry, and schema mapping.
 *
 * A StorageAdapter is the single seam between Skyhook and a user's database.
 * The engine produces rows in *canonical* field names; each adapter maps those
 * canonical fields onto the user's actual table/columns via `schema.json`, then
 * writes them. Adapters self-register via `registerStorage`.
 */
import { readFileSync, readdirSync, existsSync } from "fs";
import { fileURLToPath } from "url";

/** Canonical fields a seeder may produce on a row. */
export const CANONICAL_FIELDS = [
  "url", "original_url", "title", "description", "og_image_url",
  "category_id", "subcategory_id", "source", "language", "published_at",
  "seeder_score", "tags",
];

/**
 * Load a schema.json mapping file, or return null when absent.
 *
 * `config/schema.json` is hand-edited, so a trailing comma is a real
 * possibility. A bare `JSON.parse` surfaces as `Unexpected token } in JSON at
 * position N` with no file name, after staging already succeeded — the user
 * concludes the pipeline is broken rather than their config. Name the file.
 */
export function loadSchema(file) {
  if (!file || !existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`schema ${file} is not valid JSON: ${err.message} (check config/schema.json)`);
  }
}

/** Map a canonical row onto the user's schema (columns + extra defaults). */
export function mapRow(row, schema) {
  if (!schema?.columns) return { ...row };
  const out = {};
  for (const [canonical, column] of Object.entries(schema.columns)) {
    if (row[canonical] !== undefined) out[column] = row[canonical];
  }
  if (schema.extra) Object.assign(out, schema.extra);
  return out;
}

/**
 * Column names an adapter may suggest for a canonical field, in preference order.
 *
 * The order is the judgement: the canonical name first, then the name the shipped template uses
 * (`og_image_url` → `image_url`), then a common synonym. A suggestion is only ever *offered* for
 * a column the table actually has — `suggestMapping` checks — so a synonym can never turn into a
 * mapping the target rejects.
 */
export const FIELD_ALIASES = {
  url: ["url", "link", "href"],
  original_url: ["original_url", "orig_url", "source_url"],
  title: ["title", "headline", "name"],
  description: ["description", "summary", "excerpt"],
  og_image_url: ["og_image_url", "og_image", "image_url", "image", "thumbnail_url"],
  category_id: ["category_id", "category"],
  subcategory_id: ["subcategory_id", "subcategory"],
  source: ["source", "seeder", "feed"],
  language: ["language", "lang"],
  published_at: ["published_at", "published", "published_date", "pubdate", "date"],
  seeder_score: ["seeder_score", "score"],
  tags: ["tags", "tag"],
};

/**
 * Suggest a `schema.columns` mapping for a table's real column names.
 *
 * Only calls that resolve to a column in `columns` are returned, so the suggestion is safe to
 * write as-is; an unmapped field is dropped by `mapRow`, which is the honest outcome.
 */
export function suggestMapping(columns = []) {
  const byLower = new Map(columns.map((c) => [String(c).toLowerCase(), c]));
  const out = {};
  for (const field of CANONICAL_FIELDS) {
    const candidates = FIELD_ALIASES[field] ?? [field];
    const hit = candidates.find((c) => columns.includes(c))
      ?? candidates.map((c) => byLower.get(c.toLowerCase())).find(Boolean);
    if (hit) out[field] = hit;
  }
  return out;
}

/**
 * Check a mapping against the columns the target actually has.
 *
 * `tables` is `inspectStorage()`'s `tables` map, or null when the provider could not report its
 * columns — in which case the answer is `verified: false` rather than a pass nobody can back.
 * The three failures that reach a user as a rejected write are named directly: a mapped column
 * that does not exist, a conflict key that is not one of the mapped columns, and an `extra` key
 * the table does not have (`mapRow` merges `extra` into every row unconditionally).
 */
export function validateMapping(schema, tables) {
  const mapped = schema?.columns;
  if (!mapped || !Object.keys(mapped).length) {
    return { ok: false, verified: false, reason: "schema.json has no columns to map" };
  }
  const table = schema.table || "links";
  const conflictKey = schema.conflictKey || "url";
  const values = [...new Set(Object.values(mapped))];
  const unmapped = CANONICAL_FIELDS.filter((f) => mapped[f] === undefined);
  const conflictKeyOk = values.includes(conflictKey);
  const extraMissing = [];
  const base = { table, conflictKey, conflictKeyOk, missing: [], unmapped, extraMissing };

  if (!tables || typeof tables !== "object") {
    return {
      ...base,
      ok: true,
      verified: false,
      reason: "no column list was available, so the mapping is unverified",
    };
  }

  const columns = tables[table];
  if (!columns) {
    return {
      ...base,
      ok: false,
      verified: true,
      reason: `table "${table}" is not among the tables this credential can read`,
    };
  }

  const missing = values.filter((c) => !columns.includes(c));
  for (const key of Object.keys(schema.extra ?? {})) {
    if (!columns.includes(key)) extraMissing.push(key);
  }
  return {
    ...base,
    ok: missing.length === 0 && conflictKeyOk && extraMissing.length === 0,
    verified: true,
    missing,
    reason: conflictKeyOk
      ? null
      : `conflictKey "${conflictKey}" is not one of the columns the mapping writes`,
  };
}

const adapters = Object.create(null);

export function registerStorage(id, factory) {
  adapters[id] = factory;
}

const PROVIDER_DIR = fileURLToPath(new URL("./", import.meta.url));

/**
 * The storage providers this install ships — one list, read by `skyhook init`, the connect wizard and
 * every refusal message, instead of three hand-kept copies that could disagree in silence.
 *
 * It is derived from the modules beside this file (each `*.js` but this one), because the directory is
 * the only place a provider has to appear in order to exist: a fifth provider is one file and no
 * second edit. `test/storage-providers.test.mjs` imports every id here and fails unless it registers
 * itself, so a helper module dropped in the directory is a red suite rather than a database `init`
 * offers and cannot open.
 */
export function listStorageProviders() {
  try {
    return readdirSync(PROVIDER_DIR)
      .filter((file) => file.endsWith(".js") && file !== "index.js")
      .map((file) => file.slice(0, -3))
      .sort();
  } catch {
    // A tree that cannot be read still answers with what has already registered in this process.
    return registeredStorageProviders();
  }
}

/** The ids whose modules have registered themselves here — the registry as it actually stands. */
export function registeredStorageProviders() {
  return Object.keys(adapters).sort();
}

/**
 * Load a provider's module so it can self-register, and return whatever it registered.
 *
 * A module registers an adapter and, optionally, an inspector. `createStorage` and
 * `inspectStorage` both need the same import, and neither may import a vendor SDK at module
 * scope — so the one lazy `import()` lives here.
 */
async function loadProvider(provider) {
  if (adapters[provider]) return adapters[provider];
  try {
    await import(`./${provider}.js`);
  } catch {
    /* the caller names the provider that is missing; a stack here says nothing useful */
  }
  return adapters[provider];
}

export async function createStorage(config) {
  const provider = config?.storage?.provider || "stage";
  const factory = await loadProvider(provider);
  if (!factory) {
    throw new Error(
      `Unknown storage provider "${provider}". Available: ${listStorageProviders().join(", ") || "(none)"}`,
    );
  }
  return factory(config);
}

/** Inspectors self-register the same way adapters do: `registerInspector(id, fn)`. */
const inspectors = Object.create(null);

export function registerInspector(id, fn) {
  inspectors[id] = fn;
}

/**
 * Ask a provider what it can see, without writing anything.
 *
 * An inspector answers one question — "is this credential pointed at a table I can map onto?" —
 * and it answers it *read-only*: no upsert, no `CREATE TABLE`, no dependency on the adapter
 * factory (the postgres factory creates its table, which is exactly what a probe must not do).
 *
 * The result is one shape for every provider:
 *   { ok, provider, target, tables: { name: [column…] } | null, table, columns, count, reason }
 *
 * `ok: false` with a `reason` is a normal outcome (a refused key, a host that does not answer,
 * an optional package that is not installed), not an exception — a wizard has to print it.
 */
export async function inspectStorage(config, opts = {}) {
  const provider = config?.storage?.provider || "stage";
  await loadProvider(provider);
  const inspect = inspectors[provider];
  if (!inspect) {
    return { ok: false, provider, reason: `"${provider}" cannot report its tables` };
  }
  try {
    return { provider, ...(await inspect(config, opts)) };
  } catch (err) {
    // The inspector's own message is the useful part; a stack out of a wizard is not.
    return { ok: false, provider, reason: err?.message ?? String(err) };
  }
}

