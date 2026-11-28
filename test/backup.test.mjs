/**
 * backup.test.mjs — the local-state backup: SQLite online copies, retention, and a dry run.
 *
 * Every file lives under one `.tmp-backup-*` root removed by `after()`, and each test points the
 * loader at its own home, so nothing here reads or writes a real `.skyhook/`.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import { getConfig } from "../src/config.js";
import { backupLocalState, pruneBackups, stampOf } from "../src/core/backup.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-backup-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** A minimal home: one real SQLite DB, two JSON files, one staged JSONL. */
function makeHome(name) {
  const home = join(tmp, name);
  const dataDir = join(home, ".skyhook");
  mkdirSync(join(dataDir, "staged"), { recursive: true });
  const dbFile = join(dataDir, "offline.db");
  const db = new Database(dbFile);
  db.exec("CREATE TABLE urls (url TEXT PRIMARY KEY, title TEXT)");
  db.prepare("INSERT INTO urls (url, title) VALUES (?, ?)").run("https://a.example/", "A");
  db.close();
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ live: true }));
  writeFileSync(join(dataDir, "seeders-manifest.json"), JSON.stringify({ seeders: [] }));
  writeFileSync(join(dataDir, "staged", "demo.jsonl"), '{"url":"https://a.example/"}\n');
  return { home, dataDir, dbFile };
}

/** Point the config at a temp home and hand back the undo. */
function useHome(h) {
  const cfg = getConfig();
  const saved = {
    dataDir: cfg.dataDir, stateDb: cfg.stateDb, settingsFile: cfg.settingsFile,
    manifestFile: cfg.manifestFile, descriptionsFile: cfg.descriptionsFile,
    stagedDir: cfg.stagedDir, pipeline: cfg.pipeline,
  };
  cfg.dataDir = h.dataDir;
  cfg.stateDb = join(h.dataDir, "seeder-state.db"); // absent on purpose
  cfg.settingsFile = join(h.dataDir, "settings.json");
  cfg.manifestFile = join(h.dataDir, "seeders-manifest.json");
  cfg.descriptionsFile = join(h.dataDir, "descriptions.json");
  cfg.stagedDir = join(h.dataDir, "staged");
  cfg.pipeline = { ...(cfg.pipeline || {}), offlineDb: h.dbFile, knownUrlsDb: null };
  return () => Object.assign(cfg, saved);
}

test("stampOf is sortable and local", () => {
  assert.equal(stampOf(new Date(2026, 0, 2, 3, 4, 5)), "20260102-030405");
});

test("a backup copies the databases through SQLite and records a manifest", async () => {
  const h = makeHome("basic");
  const restore = useHome(h);
  try {
    const r = await backupLocalState({ keep: 2, now: new Date(2026, 0, 1, 9, 30, 0) });
    assert.equal(r.stamp, "20260101-093000");
    const names = r.files.map((f) => f.name);
    assert.ok(names.includes("offline.db"), "the offline DB is copied");
    assert.ok(names.includes("settings.json"), "the JSON state is copied");
    assert.ok(!names.includes("seeder-state.db"), "a DB that does not exist is skipped, not an error");

    const copy = join(r.target, "offline.db");
    assert.ok(existsSync(copy));
    const db = new Database(copy, { readonly: true });
    try {
      assert.equal(db.prepare("select count(*) c from urls").get().c, 1, "the copy is a real database");
    } finally {
      db.close();
    }
    const manifest = JSON.parse(readFileSync(join(r.target, "manifest.json"), "utf8"));
    assert.ok(manifest.totalBytes > 0);
    assert.equal(manifest.files.length, r.files.length);
  } finally {
    restore();
  }
});

test("retention keeps the newest N and never touches a folder it did not make", async () => {
  const h = makeHome("keep");
  const restore = useHome(h);
  try {
    const home = join(h.dataDir, "backups");
    await backupLocalState({ keep: 2, now: new Date(2026, 0, 1, 9, 0, 0) });
    mkdirSync(join(home, "hand-made"), { recursive: true });
    await backupLocalState({ keep: 2, now: new Date(2026, 0, 1, 10, 0, 0) });
    const third = await backupLocalState({ keep: 2, now: new Date(2026, 0, 1, 11, 0, 0) });

    assert.deepEqual(third.pruned, ["20260101-090000"]);
    assert.deepEqual(readdirSync(home).sort(), ["20260101-100000", "20260101-110000", "hand-made"]);
    assert.deepEqual(pruneBackups(home, 1), ["20260101-100000"], "only timestamped dirs are candidates");
    assert.ok(existsSync(join(home, "hand-made")), "a hand-made folder survives retention");
  } finally {
    restore();
  }
});

test("a dry run names what it would copy and creates nothing", async () => {
  const h = makeHome("dry");
  const restore = useHome(h);
  try {
    const r = await backupLocalState({ dryRun: true, now: new Date(2026, 0, 1, 12, 0, 0) });
    assert.equal(r.dryRun, true);
    assert.ok(r.files.length >= 2);
    assert.ok(!existsSync(r.target), "no directory is created");
    assert.deepEqual(r.pruned, []);
  } finally {
    restore();
  }
});

test("--include-staged carries the JSONL files, and only those", async () => {
  const h = makeHome("staged");
  const restore = useHome(h);
  try {
    const plain = await backupLocalState({ now: new Date(2026, 0, 1, 13, 0, 0) });
    assert.ok(!plain.files.some((f) => f.kind === "jsonl"), "staged files are opt-in");

    const r = await backupLocalState({ includeStaged: true, now: new Date(2026, 0, 1, 14, 0, 0) });
    const jsonl = r.files.filter((f) => f.kind === "jsonl");
    assert.equal(jsonl.length, 1);
    assert.ok(existsSync(join(r.target, "staged", "demo.jsonl")));
  } finally {
    restore();
  }
});
