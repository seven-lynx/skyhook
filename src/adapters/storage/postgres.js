/**
 * storage/postgres.js — PostgreSQL adapter (node-postgres).
 *
 * Works against any Postgres database. Table + column names come from the
 * user's `schema.json`; the connection comes from `storage.connectionString`
 * (or POSTGRES_URL / DATABASE_URL) — otherwise node-postgres reads the standard
 * PG* environment variables (PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD).
 */
import { registerStorage, registerInspector, loadSchema, mapRow, CANONICAL_FIELDS } from "./index.js";

registerStorage("postgres", async (config) => {
  let Pool;
  try {
    const mod = await import("pg");
    Pool = mod.Pool ?? mod.default?.Pool;
  } catch {
    throw new Error("Postgres storage requires 'pg'. Install it: npm i pg");
  }
  if (!Pool) throw new Error("Could not load 'pg' Pool.");

  const connectionString =
    config.storage?.connectionString || process.env.POSTGRES_URL || process.env.DATABASE_URL || null;

  const schema = loadSchema(config.storage?.schemaFile) || {};
  const table = schema.table || "links";
  const urlCol = schema.columns?.url || "url";
  const columns = schema.columns
    ? Object.values(schema.columns)
    : CANONICAL_FIELDS.filter((f) => f !== "tags" && f !== "original_url");

  const q = (id) => `"${String(id).replace(/"/g, '""')}"`;
  const colList = columns.map(q).join(", ");
  const urlQ = q(urlCol);
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");

  // No DDL here. A factory that ran `CREATE TABLE IF NOT EXISTS` turned a typo in `schema.json`, or a
  // `schemaFile` that did not resolve, into a junk table in a real database — and made a read-only
  // probe impossible without opening its own pool. The table is the user's to create: `skyhook connect`
  // and `storage test` print the statement, and a missing one is the driver's error at the first write.
  const pool = connectionString ? new Pool({ connectionString }) : new Pool();

  return {
    provider: "postgres",
    async findExisting(urls) {
      const existing = new Set();
      for (let i = 0; i < urls.length; i += 500) {
        const chunk = urls.slice(i, i + 500);
        const res = await pool.query(`SELECT ${urlQ} FROM ${q(table)} WHERE ${urlQ} = ANY($1::text[])`, [chunk]);
        for (const r of res.rows) existing.add(r[urlCol]);
      }
      return existing;
    },
    async upsert(rows) {
      let inserted = 0;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const r of rows) {
          const mapped = mapRow(r, schema);
          const values = columns.map((c) => mapped[c] ?? null);
          const res = await client.query(
            `INSERT INTO ${q(table)} (${colList}) VALUES (${placeholders}) ON CONFLICT (${urlQ}) DO NOTHING`,
            values,
          );
          inserted += res.rowCount ?? 0;
        }
        await client.query("COMMIT");
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch {}
        throw e;
      } finally {
        client.release();
      }
      return { inserted, skipped: rows.length - inserted };
    },
    async close() {
      await pool.end();
    },
  };
});

/**
 * The host a connection string points at, without the password — a probe prints the target, never
 * the credential inside it. Returns null for `PG*`-environment configurations, which have no string.
 */
function hostOf(connectionString) {
  if (!connectionString) return null;
  try {
    return new URL(connectionString).host;
  } catch {
    return "(unparseable connection string)";
  }
}

/**
 * Postgres's inspector — `information_schema`, over its own pool.
 *
 * It opens its own pool rather than calling the adapter factory above: the factory's handle is a write
 * handle, and a probe has to answer while the table it is asked about may not exist yet.
 */
registerInspector("postgres", async (config, { table } = {}) => {
  let Pool;
  try {
    const mod = await import("pg");
    Pool = mod.Pool ?? mod.default?.Pool;
  } catch {
    return { ok: false, reason: "Postgres storage requires 'pg'. Install it: npm i pg" };
  }
  if (!Pool) return { ok: false, reason: "could not load the 'pg' Pool" };

  const connectionString =
    config.storage?.connectionString || process.env.POSTGRES_URL || process.env.DATABASE_URL || null;
  const pool = connectionString
    ? new Pool({ connectionString, connectionTimeoutMillis: 5000, max: 1 })
    : new Pool({ connectionTimeoutMillis: 5000, max: 1 });

  try {
    const res = await pool.query(
      "select table_name, column_name from information_schema.columns " +
        "where table_schema = current_schema() order by table_name, ordinal_position",
    );
    const tables = {};
    for (const row of res.rows) (tables[row.table_name] ??= []).push(row.column_name);

    const chosen = table && tables[table] ? table : null;
    let count = null;
    if (chosen) {
      const quoted = `"${chosen.replace(/"/g, '""')}"`;
      const counted = await pool.query(`select count(*)::int as n from ${quoted}`);
      count = counted.rows[0]?.n ?? null;
    }

    return {
      ok: true,
      target: hostOf(connectionString) ?? "PG* environment",
      tables,
      tablesList: Object.keys(tables).sort(),
      table: chosen,
      columns: chosen ? tables[chosen] : null,
      count,
    };
  } finally {
    await pool.end().catch(() => {}); // a probe that throws must still release its pool
  }
});
