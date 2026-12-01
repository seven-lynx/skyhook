/**
 * offline-pull.test.mjs - `pull --skip-index` skips the dedup rescan.
 *
 * The index sync walks every URL by primary key on each pull (urls.id is a random UUID,
 * so a cursor would miss inserts) and costs minutes on a large table. The flag exists
 * for the pulls that do not need it. The promises: the scan does not run when asked, it
 * still runs when it is not, and a pull that skips it still imports staged JSONL - that
 * import reads `known_urls`, which until the flag only the scan created.
 *
 * One stub owns `fetch` for the whole file, so no case can reach the network and none
 * depends on another's teardown; `script()` is what a case tells the stub to answer. The
 * cases are subtests of one parent, which keeps them in order on every Node line.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import Database from "better-sqlite3";
import { pullOffline } from "../src/core/offline-pipeline.js";

const root = process.cwd();

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** The page this case's first `urls` read sees; every later page is empty, so paging ends. */
let firstPage = [];
let reads = 0;
const original = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (!String(url).includes("/rest/v1/urls")) return json([]);
  reads++;
  return json(reads === 1 ? firstPage : []);
};
after(() => { globalThis.fetch = original; });

function script(rows) { firstPage = rows; reads = 0; }

function fixture(name) {
  const dir = join(root, ".tmp-pull-" + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "offline.db");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, url TEXT, title TEXT, description TEXT, og_image_url TEXT, category_id TEXT, subcategory_id TEXT, source TEXT, language TEXT, published_at TEXT, seeder_score REAL, approved INTEGER, inactive INTEGER, wilson_score REAL, created_at TEXT, domain TEXT)");
  // The one local table `pullUrls` reads when it decides what is already tagged; a real
  // install gets it from the tag worker's `ensureTables`.
  db.exec("CREATE TABLE local_url_tags (url_id TEXT NOT NULL, tag_slug TEXT NOT NULL, confidence REAL NOT NULL, source TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))");
  db.close();
  return { dbPath, dir };
}

const config = (dbPath, dir) => ({
  storage: { url: "http://127.0.0.1:9/stub", serviceRoleKey: "stub-key" },
  pipeline: { offlineDb: dbPath },
  dataDir: dir,
});

const ONE_URL = { id: "u1", url: "https://a.example/x", title: "A page", approved: true, inactive: false };

test("pull --skip-index", async (t) => {
  await t.test("does not scan the dedup index", async () => {
    const { dbPath, dir } = fixture("skip");
    script([ONE_URL]);
    const result = await pullOffline({ config: config(dbPath, dir), skipIndex: true, max: 1 });
    assert.equal(result.known.scanned, 0, "no index scan happened");
    assert.equal(result.pulled.inserted, 1, "the URL pull still ran");
  });

  await t.test("still scans the index without the flag", async () => {
    const { dbPath, dir } = fixture("full");
    script([ONE_URL]);
    const result = await pullOffline({ config: config(dbPath, dir), max: 1 });
    assert.equal(result.known.scanned, 1, "the index was scanned");
    assert.equal(result.known.inserted, 1, "the row was indexed");
  });

  await t.test("still imports staged JSONL", async () => {
    const { dbPath, dir } = fixture("staged");
    // No known-urls.db yet: the index scan is what used to create it, and the staged
    // import is its only reader - the fresh-data-directory hole the flag opens.
    mkdirSync(join(dir, "staged"), { recursive: true });
    writeFileSync(join(dir, "staged", "seed-gap.jsonl"),
      JSON.stringify({ url: "https://staged.example/y", title: "Staged page" }) + "\n");
    script([]);
    await pullOffline({ config: config(dbPath, dir), skipIndex: true });
    const db = new Database(dbPath);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM urls WHERE is_staged = 1").get().c, 1, "the staged row landed");
    } finally { db.close(); }
    assert.ok(existsSync(join(dir, "staged", "consumed", "seed-gap.jsonl")), "the file moved to consumed/");
    assert.ok(existsSync(join(dir, "known-urls.db")), "the import created the index file it reads");
  });
});
