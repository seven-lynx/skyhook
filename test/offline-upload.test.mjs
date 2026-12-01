/**
 * offline-upload.test.mjs - `upload --dry-run` writes nothing.
 *
 * The flag used to gate only the staged-URL insert: the three row uploaders ran
 * regardless, so a dry upload pushed a full copy of the local tag tables into
 * storage and marked them synced (src/core/offline-pipeline.js, uploadOffline).
 * These cases hold each uploader to the promise on a temp database with a fake
 * client, and one guard reads the wiring so a dropped `dryRun` argument fails
 * here rather than in production.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import Database from "better-sqlite3";
import {
  uploadTagRows, uploadAttrRows, uploadQualityRows,
} from "../src/core/offline-pipeline.js";

const root = process.cwd();
const enums = { values: {}, aliases: {}, fallbacks: {}, arrays: ["tone"], booleans: [] };

/** A fake Supabase client: records upserts, answers the tags lookup. */
function fakeClient() {
  const upserts = [];
  return {
    upserts,
    from(table) {
      return {
        select: () => Promise.resolve({ data: [{ id: "tag-1", slug: "cities" }], error: null }),
        upsert: (rows, opts) => {
          upserts.push({ table, rows, opts });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
}

function fixture(name) {
  const dir = join(root, ".tmp-upload-" + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "offline.db"));
  db.exec("CREATE TABLE urls (id TEXT PRIMARY KEY, title TEXT, url TEXT, is_staged INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_tags (url_id TEXT, tag_slug TEXT, confidence REAL, source TEXT, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_attributes (url_id TEXT, audience_level TEXT, content_type TEXT, depth TEXT, tone TEXT, is_news INTEGER, confidence REAL, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE local_url_quality (url_id TEXT, url_type TEXT, quality_score INTEGER, is_parked INTEGER, is_product INTEGER, is_spam INTEGER, is_paywalled INTEGER, is_login_required INTEGER, is_broken INTEGER, is_thin INTEGER, is_clickbait INTEGER, is_english INTEGER, confidence REAL, created_at TEXT, synced INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO urls (id, title, url) VALUES (?, ?, ?)").run("u1", "A page", "https://a.example/x");
  db.prepare("INSERT INTO local_url_tags (url_id, tag_slug, confidence, source) VALUES (?, ?, ?, ?)").run("u1", "cities", 0.9, "llm");
  db.prepare("INSERT INTO local_url_attributes (url_id, audience_level, content_type, depth, tone, is_news, confidence) VALUES (?, ?, ?, ?, ?, ?, ?)").run("u1", "general", "article", "medium", JSON.stringify(["neutral"]), 0, 0.9);
  db.prepare("INSERT INTO local_url_quality (url_id, url_type, quality_score, is_english, confidence) VALUES (?, ?, ?, ?, ?)").run("u1", "article", 7, 1, 0.9);
  return db;
}

test("dry run: tags are counted, not sent, and stay pending", async () => {
  const db = fixture("tags-dry");
  const sb = fakeClient();
  const result = await uploadTagRows(sb, db, { dryRun: true });
  assert.equal(result.uploaded, 1, "the row is counted");
  assert.deepEqual(sb.upserts, [], "nothing reached storage");
  assert.equal(db.prepare("SELECT synced FROM local_url_tags").get().synced, 0, "still pending for the real run");
});

test("a real upload sends tags and marks them synced", async () => {
  const db = fixture("tags-real");
  const sb = fakeClient();
  const result = await uploadTagRows(sb, db, {});
  assert.equal(result.uploaded, 1);
  assert.equal(sb.upserts.length, 1);
  assert.equal(sb.upserts[0].table, "url_tags");
  assert.equal(sb.upserts[0].rows[0].tag_id, "tag-1", "the slug resolves to the target tag id");
  assert.equal(db.prepare("SELECT synced FROM local_url_tags").get().synced, 1);
});

test("dry run: attributes and quality are counted, not sent", async () => {
  const sb = fakeClient();
  const attrs = await uploadAttrRows(sb, fixture("attrs-dry"), { enums, dryRun: true });
  const quality = await uploadQualityRows(sb, fixture("quality-dry"), { enums, dryRun: true });
  assert.equal(attrs.uploaded, 1);
  assert.equal(quality.uploaded, 1);
  assert.deepEqual(sb.upserts, [], "no table received a write");
});

test("a real upload writes attributes and quality", async () => {
  const sb = fakeClient();
  await uploadAttrRows(sb, fixture("attrs-real"), { enums });
  await uploadQualityRows(sb, fixture("quality-real"), { enums });
  assert.deepEqual(sb.upserts.map((u) => u.table), ["url_attributes", "url_quality"]);
});

test("guard: uploadOffline passes dryRun to all three row uploaders", () => {
  const source = readFileSync(join(root, "src", "core", "offline-pipeline.js"), "utf8");
  for (const call of [
    "uploadTagRows(sb, db, { batchSize, uploadSource, dryRun })",
    "uploadAttrRows(sb, db, { batchSize, enums, dropped, dryRun })",
    "uploadQualityRows(sb, db, { batchSize, enums, dropped, dryRun })",
  ]) {
    assert.ok(source.includes(call), "uploadOffline must pass dryRun to " + call);
  }
});
