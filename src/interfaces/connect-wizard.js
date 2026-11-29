/**
 * connect-wizard.js — `skyhook connect`: from a credential to a mapping the target accepts.
 *
 * Skyhook's storage seam is two hand-edited pieces: a provider credential and `schema.json` (the
 * canonical field → the user's column). Both fail late. A key in the wrong file is a 401 at the
 * first push; a column that does not exist is a rejected write after the rows are already staged.
 * This module asks the provider what it can actually see, suggests a mapping from those real
 * columns, and writes only what the target will accept.
 *
 * Three rules are enforced here rather than merely documented:
 *   - a credential goes to `.env` only; `skyhook.config.json` may well be tracked by its owner;
 *   - the wizard never rewrites `config/schema.json` in the Skyhook source checkout, because that
 *     file is the template every install copies — it asks for `--schema` instead;
 *   - it never runs DDL. When the table is missing, it prints the `create table` it would need.
 *
 * Every write is exported on its own so the suite can exercise it without a TTY, and `--dry-run`
 * runs exactly the same path with `write: false`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { confirm, input, password, select } from "@inquirer/prompts";
import {
  CANONICAL_FIELDS, inspectStorage, listStorageProviders, suggestMapping, validateMapping,
} from "../adapters/storage/index.js";

/** The wizard's first choice. `DEFAULTS.storage.provider` stays `stage` — a default is not a nudge. */
export const DEFAULT_PROVIDER = "supabase";
/** The roster the registry reports, so a fifth provider is one file and no second edit here. */
export const PROVIDERS = listStorageProviders();

/** Read a JSON config, tolerating the BOM an editor or PowerShell 5.1 writes. */
export function readJsonConfig(file) {
  if (!file || !existsSync(file)) return {};
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
}

/**
 * Is this the Skyhook source checkout?
 *
 * Its `config/` is the template `init` copies into every new project, so a wizard run here would
 * ship one user's column mapping to everybody. `package.json` alone is not enough — a consumer can
 * be named anything — so the presence of the storage module is the second half of the test.
 */
export function isSourceCheckout(cwd) {
  const pkg = join(cwd, "package.json");
  if (!existsSync(pkg)) return false;
  if (!existsSync(join(cwd, "src", "adapters", "storage", "index.js"))) return false;
  try {
    return JSON.parse(readFileSync(pkg, "utf8").replace(/^\uFEFF/, "")).name === "skyhook";
  } catch {
    return false;
  }
}

/**
 * Will a `.env` written here stay out of version control?
 *
 * The check is deliberately a `.gitignore` read rather than `git check-ignore`: it needs no
 * subprocess, and the answer it gives ("this line is missing") is the one the user can act on.
 * Outside a repository there is nothing to leak into, so the answer is yes.
 */
export function envIsIgnored(cwd) {
  if (!existsSync(join(cwd, ".git"))) return { ok: true, reason: "not a git repository" };
  const file = join(cwd, ".gitignore");
  if (!existsSync(file)) {
    return { ok: false, reason: "this is a git repository with no .gitignore, so .env would be commit-able" };
  }
  const lines = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const ignored = lines.some((l) => [".env", "/.env", ".env*", "*.env", "*"].includes(l));
  return ignored
    ? { ok: true }
    : { ok: false, reason: ".gitignore does not list .env, so the credential would be commit-able" };
}

/** Where `schema.json` goes, refusing the one path that would leak into the template. */
export function resolveSchemaTarget(cwd, requested) {
  if (requested) return isAbsolute(requested) ? requested : resolve(cwd, requested);
  if (isSourceCheckout(cwd)) {
    throw new Error(
      "this is the Skyhook source checkout: config/schema.json is the template every install copies, so the wizard will not overwrite it. Pass --schema <path> (for example --schema .skyhook/schema.json).",
    );
  }
  return join(cwd, "config", "schema.json");
}

/**
 * Does the file already hold this value?
 *
 * Content, not bytes: a `schema.json` written by hand with different indentation (or CRLF line
 * endings, which is what PowerShell 5.1 and most Windows editors produce) is the same mapping, and
 * rewriting it for formatting alone is exactly the churn idempotency is meant to remove.
 */
function holdsValue(file, value) {
  if (!existsSync(file)) return false;
  try {
    return JSON.stringify(readJsonConfig(file)) === JSON.stringify(value);
  } catch {
    return false; // unreadable or not JSON: the caller's write repairs it
  }
}

/**
 * Merge a `storage` patch into `skyhook.config.json`, leaving every other key alone.
 *
 * `wrote` is false when the merge would not change the file: re-running the wizard must be a
 * no-op, which is what CONN §2 promises a user who re-checks a working profile. `changed` says
 * whether the value differs, so a caller can distinguish "nothing to do" from "dry run".
 */
export function writeStorageConfig(file, patch, { write = true } = {}) {
  const config = readJsonConfig(file);
  const before = config.storage ?? null;
  const storage = { ...(config.storage ?? {}), ...patch };
  for (const [key, value] of Object.entries(storage)) {
    if (value === undefined || value === null) delete storage[key];
  }
  config.storage = storage;
  const changed = !holdsValue(file, config);
  if (write && changed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
  }
  return { file, before, after: storage, wrote: write && changed, changed };
}

/**
 * Set keys in `.env` without disturbing anything else.
 *
 * An existing key is replaced in place, a new one is appended, and every comment, blank line and
 * unrelated key keeps its position. The values are never returned or printed — only their names.
 * A file that already holds the same text is not rewritten (line endings included), so a repeat
 * run leaves a user's `.env` byte-identical.
 */
export function writeEnvKeys(file, values, { write = true } = {}) {
  const keys = Object.keys(values).filter((k) => values[k] != null && values[k] !== "");
  const current = existsSync(file) ? readFileSync(file, "utf8").replace(/^\uFEFF/, "") : null;
  const existing = current === null ? [] : current.split(/\r?\n/);
  const lines = [...existing];
  for (const key of keys) {
    const at = lines.findIndex((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
    const line = `${key}=${values[key]}`;
    if (at >= 0) {
      lines[at] = line;
    } else {
      if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
      lines.push(line);
    }
  }
  let text = lines.join("\n");
  if (text !== "" && !text.endsWith("\n")) text += "\n";
  // "Nothing to change" means every target key already sits on its own line with exactly this
  // value - not that the file's bytes match what a rewrite would produce. That keeps a CRLF
  // `.env` (the normal shape on Windows) from being normalised by a run that changed nothing.
  const present = keys.every((key) => {
    const line = existing.find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    return line !== undefined && line.trim() === `${key}=${values[key]}`;
  });
  const changed = keys.length > 0 && !present;
  if (write && changed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  return { file, keys, wrote: write && changed, changed };
}

/** Build the `schema.json` body for a table and a mapping. `extra` is included only when asked for. */
export function buildSchema({ table, columns, conflictKey = "url", extra = null }) {
  const schema = { table, conflictKey, columns };
  const clean = Object.fromEntries(Object.entries(extra ?? {}).filter(([, v]) => v !== undefined));
  if (Object.keys(clean).length) schema.extra = clean;
  return schema;
}

export function writeSchema(file, schema, { write = true } = {}) {
  const changed = !holdsValue(file, schema);
  if (write && changed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(schema, null, 2) + "\n", "utf8");
  }
  return { file, wrote: write && changed, changed, text: JSON.stringify(schema, null, 2) + "\n" };
}

/**
 * The `create table` a missing target needs.
 *
 * Printed, never executed (D4): Skyhook's adapters do not own a user's DDL, and a wizard that ran
 * one would be one typo away from a junk table in somebody's production database.
 */
export function createTableSql(schema) {
  const columns = [...new Set(Object.values(schema.columns ?? {}))];
  const lines = columns.map((c) => `  "${c}" text`);
  lines.push(`  unique ("${schema.conflictKey || "url"}")`);
  return `create table if not exists "${schema.table}" (\n${lines.join(",\n")}\n);`;
}

/** One sentence a person can act on, for a `validateMapping` verdict that is not ok. */
export function describeVerdict(verdict) {
  const parts = [];
  if (verdict.reason) parts.push(verdict.reason);
  if (verdict.missing?.length) parts.push(`columns the table does not have: ${verdict.missing.join(", ")}`);
  if (verdict.extraMissing?.length) parts.push(`extras the table does not have: ${verdict.extraMissing.join(", ")}`);
  return parts.join("; ") || "the mapping was rejected";
}

function askTable(tables, preferred) {
  return select({
    message: "Table to write to",
    default: preferred ?? undefined,
    choices: Object.keys(tables).sort().map((name) => ({ name: `${name} (${tables[name].length} columns)`, value: name })),
  });
}

async function editMapping(mapping, columns) {
  const next = { ...mapping };
  for (;;) {
    const field = await select({
      message: "Field to change",
      choices: [
        ...CANONICAL_FIELDS.map((f) => ({ name: `${f} → ${next[f] ?? "(not mapped)"}`, value: f })),
        { name: "done", value: "" },
      ],
    });
    if (!field) return next;
    const value = await input({
      message: `${field} column (blank to leave it out)`,
      default: next[field] ?? "",
      validate: (v) => (v.trim() === "" || columns.includes(v.trim()) ? true : `"${v.trim()}" is not a column of this table`),
    });
    if (value.trim()) next[field] = value.trim();
    else delete next[field];
  }
}

/** `approved=true, wilson_score=0` → `{ approved: true, wilson_score: 0 }` — typed, not all strings. */
function parseExtra(raw) {
  const out = {};
  for (const pair of String(raw).split(",")) {
    const at = pair.indexOf("=");
    if (at < 1) continue;
    const key = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (!key) continue;
    out[key] = value === "true" ? true
      : value === "false" ? false
      : /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  }
  return out;
}

/**
 * Run the wizard.
 *
 * `opts.yes` (or a non-TTY) makes every prompt non-interactive: credentials come from the
 * environment, the table from `--table` or an unambiguous default, the columns from `--columns`
 * when the provider cannot report them. Nothing is written when `opts.dryRun` is set.
 */
export async function runConnectWizard({ cwd = process.cwd(), opts = {} } = {}) {
  const interactive = !opts.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const provider = opts.provider
    ?? (interactive
      ? await select({
        message: "Storage provider",
        default: DEFAULT_PROVIDER,
        choices: PROVIDERS.map((p) => ({ name: p, value: p })),
      })
      : DEFAULT_PROVIDER);
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`unknown provider "${provider}" (use ${PROVIDERS.join(" | ")})`);
  }

  const storage = { provider };
  const envKeys = {};
  if (provider === "supabase") {
    storage.url = opts.url || process.env.SUPABASE_URL
      || (interactive
        ? await input({
          message: "Supabase project URL",
          validate: (v) => (/^https?:\/\/[^\s/]+/.test(v.trim()) ? true : "the https:// URL of the project"),
        })
        : null);
    if (!storage.url) throw new Error("no Supabase project URL: set SUPABASE_URL, pass --url, or run this on a terminal");
    storage.serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
      || (interactive ? await password({ message: "Service-role key (input is hidden)", mask: "*" }) : null);
    if (!storage.serviceRoleKey) {
      throw new Error("no Supabase service-role key: set SUPABASE_SERVICE_ROLE_KEY, or run this on a terminal");
    }
    envKeys.SUPABASE_URL = storage.url;
    envKeys.SUPABASE_SERVICE_ROLE_KEY = storage.serviceRoleKey;
  } else if (provider === "postgres") {
    storage.connectionString = process.env.POSTGRES_URL || process.env.DATABASE_URL
      || (interactive
        ? await input({
          message: "Postgres connection string",
          validate: (v) => (/^postgres(ql)?:\/\//.test(v.trim()) ? true : "postgres://user:pass@host:5432/db expected"),
        })
        : null);
    if (!storage.connectionString) throw new Error("no connection string: set POSTGRES_URL, or run this on a terminal");
    envKeys.POSTGRES_URL = storage.connectionString;
  } else if (provider === "sqlite") {
    const raw = opts.dbFile || (interactive
      ? await input({ message: "SQLite database file", default: join(".skyhook", "skyhook.db") })
      : join(".skyhook", "skyhook.db"));
    storage.dbFile = isAbsolute(raw) ? raw : resolve(cwd, raw);
  }

  const probe = provider === "stage"
    ? {
      ok: true,
      target: join(cwd, ".skyhook", "staged"),
      tables: null,
      note: "the stage provider writes JSONL files; there is no database to inspect",
    }
    : await inspectStorage({ storage });
  if (!probe.ok) throw new Error(probe.reason ?? `${provider} could not be reached`);
  if (probe.note) console.log(`\n  note: ${probe.note}`);

  const tables = probe.tables;
  const names = tables ? Object.keys(tables).sort() : [];
  let table = opts.table ?? null;
  if (table && tables && !tables[table]) {
    throw new Error(`table "${table}" is not visible to this credential. Visible: ${names.slice(0, 20).join(", ") || "(none)"}`);
  }
  if (!table && names.length) {
    if (interactive) {
      const preferred = names.includes("urls") ? "urls" : names.includes("links") ? "links" : undefined;
      table = await askTable(tables, preferred);
    } else if (names.length === 1 || names.includes("urls")) {
      table = names.length === 1 ? names[0] : "urls";
    } else if (names.includes("links")) {
      table = "links";
    } else {
      throw new Error(`no --table given and ${names.length} tables are visible: ${names.slice(0, 20).join(", ")}`);
    }
  }

  let columnList = table && tables ? tables[table] : null;
  if (!columnList && opts.columns) {
    columnList = String(opts.columns).split(",").map((c) => c.trim()).filter(Boolean);
  }
  if (!columnList && interactive) {
    if (!table) table = await input({ message: "Table name", default: "urls" });
    const raw = await input({ message: `Columns in "${table}" (comma-separated)` });
    columnList = raw.split(",").map((c) => c.trim()).filter(Boolean);
  }

  const configFile = join(cwd, "skyhook.config.json");
  const schemaFile = table ? resolveSchemaTarget(cwd, opts.schemaFile) : null;
  const previous = schemaFile ? readJsonConfig(schemaFile) : {};
  const priorColumns = previous.columns && typeof previous.columns === "object" ? previous.columns : {};

  // The mapping is a merge, not a rebuild. A column the user already mapped stays mapped (the
  // suggestion cannot rediscover a custom choice), a canonical field with no mapping is filled
  // from the table's real columns, and a column the table no longer has is dropped and named.
  let mapping = columnList ? suggestMapping(columnList) : {};
  const kept = [];
  const dropped = [];
  if (columnList) {
    for (const [field, column] of Object.entries(priorColumns)) {
      if (columnList.includes(column)) {
        if (mapping[field] !== column) kept.push(field);
        mapping[field] = column;
      } else {
        dropped.push(`${field} (${column})`);
      }
    }
  }
  if (columnList && interactive) {
    console.log("\nSuggested mapping (canonical field → your column):");
    for (const field of CANONICAL_FIELDS) console.log(`  ${field.padEnd(16)} ${mapping[field] ?? "— not mapped"}`);
    if (!(await confirm({ message: "Use this mapping?", default: true }))) {
      mapping = await editMapping(mapping, columnList);
    }
  }

  let extra = previous.extra ?? null;
  if (opts.extra !== undefined) extra = opts.extra === "" ? null : parseExtra(opts.extra);
  if (opts.noExtra) extra = null;
  if (interactive && table) {
    const had = extra && Object.keys(extra).length
      ? Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(",")
      : "";
    if (await confirm({ message: "Set fixed values on every row (schema.extra)?", default: Boolean(had) })) {
      extra = parseExtra(await input({ message: "key=value, comma-separated (e.g. approved=true)", default: had }));
    } else {
      extra = null;
    }
  }
  if (kept.length) console.log(`  kept from the existing mapping: ${kept.join(", ")}`);
  if (dropped.length) console.log(`  dropped (column not in this table): ${dropped.join(", ")}`);

  const conflictKey = opts.conflictKey ?? previous.conflictKey ?? "url";
  const schema = table && Object.keys(mapping).length
    ? buildSchema({ table, columns: mapping, conflictKey, extra })
    : null;
  if (schema) {
    const verdict = validateMapping(schema, tables);
    if (!verdict.ok) throw new Error(`the mapping would be rejected: ${describeVerdict(verdict)}`);
  }

  if (Object.keys(envKeys).length) {
    const ignored = envIsIgnored(cwd);
    if (!ignored.ok && !opts.force) throw new Error(`${ignored.reason}. Add ".env" to .gitignore, or pass --force.`);
  }

  // The count the CLI prints: the first probe ran before a table was chosen, so a provider that
  // counts only when asked (Supabase) needs the table handed to it.
  let rows = probe.count ?? null;
  if (tables && table && rows == null) {
    const withTable = await inspectStorage({ storage }, { table });
    rows = withTable.count ?? null;
  }

  // Say so when a push cannot work yet, instead of failing at the first upsert.
  let sdk = true;
  if (provider === "supabase") {
    try {
      await import("@supabase/supabase-js");
    } catch {
      sdk = false;
    }
  }

  const portable = (abs) => {
    const rel = relative(cwd, abs);
    return toPosix(rel && !rel.startsWith("..") ? rel : abs);
  };

  const patch = { provider };
  if (provider === "sqlite") patch.dbFile = portable(storage.dbFile);
  if (schemaFile) patch.schemaFile = portable(schemaFile);

  const result = {
    ok: true,
    provider,
    target: probe.target,
    table,
    rows,
    schema,
    schemaFile,
    envKeys: Object.keys(envKeys),
    preserved: kept.length,
    dropped,
    sdk,
    dryRun: Boolean(opts.dryRun),
    written: [],
    wouldWrite: [],
    unchanged: [],
  };

  const write = !opts.dryRun;
  const note = (r, file) => (r.changed ? result.wouldWrite.push(file) : result.unchanged.push(file));
  note(writeStorageConfig(configFile, patch, { write }), configFile);
  if (schema && schemaFile) note(writeSchema(schemaFile, schema, { write }), schemaFile);
  if (Object.keys(envKeys).length) note(writeEnvKeys(join(cwd, ".env"), envKeys, { write }), join(cwd, ".env"));
  result.written = write ? [...result.wouldWrite] : [];
  return result;
}

const toPosix = (p) => String(p).split("\\").join("/");




