/**
 * storage/sqlite.js — local SQLite adapter (no external service required).
 *
 * Proves Skyhook is fully self-contained: point it at a local .db file and the
 * engine writes there with zero external dependencies. The table is created
 * from `schema.json` columns (all TEXT; the conflict key column is UNIQUE).
 */
import { mkdirSync, existsSync } from "fs";
import { dirname, join } from "path";
import { registerStorage, registerInspector, loadSchema, mapRow, CANONICAL_FIELDS } from "./index.js";

registerStorage("sqlite", async (config) => {
  const { default: Database } = await import("better-sqlite3");
  const dbFile = config.storage?.dbFile || join(config.dataDir, "skyhook.db");
  mkdirSync(dirname(dbFile), { recursive: true });

  const db = new Database(dbFile);
  const schema = loadSchema(config.storage?.schemaFile) || {};
  const table = schema.table || "links";
  const conflictKey = schema.conflictKey || "url";

  const columns = schema.columns
    ? Object.values(schema.columns)
    : CANONICAL_FIELDS.filter((f) => f !== "tags" && f !== "original_url");

  const defs = columns.map((c) => `"${c}" TEXT`).join(", ");
  const uniqueCol = schema.columns?.url || "url";
  db.exec(`CREATE TABLE IF NOT EXISTS "${table}" (${defs}, UNIQUE("${uniqueCol}"))`);

  const insertSql =
    `INSERT OR IGNORE INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) ` +
    `VALUES (${columns.map(() => "?").join(", ")})`;

  return {
    provider: "sqlite",
    async findExisting(urls) {
      const existing = new Set();
      const urlCol = schema.columns?.url || "url";
      const stmt = db.prepare(`SELECT "${urlCol}" FROM "${table}" WHERE "${urlCol}" = ?`);
      for (const u of urls) {
        if (stmt.get(u)) existing.add(u);
      }
      return existing;
    },
    async upsert(rows) {
      const stmt = db.prepare(insertSql);
      let inserted = 0;
      const tx = db.transaction((batch) => {
        for (const r of batch) {
          const mapped = mapRow(r, schema);
          const values = columns.map((c) => mapped[c] ?? null);
          inserted += stmt.run(...values).changes;
        }
      });
      for (let i = 0; i < rows.length; i += 500) tx(rows.slice(i, i + 500));
      return { inserted, skipped: rows.length - inserted };
    },
  };
});

/**
 * SQLite's inspector — a read-only handle, opened only if the file exists.
 *
 * The factory above creates the file and the table; a probe reports what is already there, so a
 * missing file is `note` rather than an error (the first write is what creates it).
 */
registerInspector("sqlite", async (config, { table } = {}) => {
  const file = config.storage?.dbFile || join(config.dataDir, "skyhook.db");
  if (!existsSync(file)) {
    return {
      ok: true,
      target: file,
      tables: {},
      tablesList: [],
      note: "the database file does not exist yet — the first write creates it from schema.json",
    };
  }

  const { default: Database } = await import("better-sqlite3");
  const db = new Database(file, { readonly: true });
  try {
    const tables = {};
    const names = db
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
      .all();
    for (const { name } of names) tables[name] = db.pragma(`table_info("${name.replace(/"/g, '""')}")`).map((c) => c.name);

    const chosen = table && tables[table] ? table : null;
    let count = null;
    if (chosen) {
      const quoted = `"${chosen.replace(/"/g, '""')}"`;
      count = db.prepare(`select count(*) as n from ${quoted}`).get()?.n ?? null;
    }
    return {
      ok: true,
      target: file,
      tables,
      tablesList: Object.keys(tables),
      table: chosen,
      columns: chosen ? tables[chosen] : null,
      count,
    };
  } finally {
    db.close();
  }
});
