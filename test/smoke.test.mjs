import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { loadCategories } from "../src/adapters/categories/index.js";
import { createStorage, loadSchema } from "../src/adapters/storage/index.js";
import { buildPrompt, tag } from "../src/adapters/tagging/index.js";
import { getConfig } from "../src/config.js";
import { aggregateRows } from "../src/core/analytics.js";
import { mergeRows, filterRows, readStaged, writeStagedSource } from "../src/core/staged.js";
import { pruneStaged, clearDiscovery } from "../src/core/data.js";
import { livenessVerdict, resolveStageOnly } from "../src/core/seed.js";
import { mergeRemoteRows } from "../src/core/sync.js";
import { fetchSiteMeta } from "../src/engine/seeder-engine.js";

const root = process.cwd();

test("categories load: 8 pillars / 98 subcategories", () => {
  const cats = loadCategories(join(root, "config", "categories.json"));
  assert.equal(Object.keys(cats.CATEGORY).length, 8);
  assert.equal(Object.keys(cats.SUBCATEGORY).length, 98);
  assert.equal(cats.CATEGORY.SCIENCE, "SCIENCE");
  assert.equal(cats.SUBCATEGORY.SPACE_ASTRONOMY, "SPACE_ASTRONOMY");
  assert.equal(cats.SUBCATEGORY_BY_CATEGORY.SCIENCE.length, 13);
});

test("stage storage adapter dedupes by URL", async () => {
  const cfg = getConfig();
  cfg.stagedDir = join(root, ".tmp-staged");
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  const storage = await createStorage(cfg);
  const first = await storage.upsert([
    { url: "https://a.com/x", title: "X", source: "test" },
    { url: "https://a.com/y", title: "Y", source: "test" },
  ]);
  const second = await storage.upsert([
    { url: "https://a.com/x", title: "X", source: "test" },
    { url: "https://a.com/z", title: "Z", source: "test" },
  ]);
  assert.deepEqual(first, { inserted: 2, skipped: 0 });
  assert.deepEqual(second, { inserted: 1, skipped: 0 });
  rmSync(cfg.stagedDir, { recursive: true, force: true });
});

test("loadSchema names the file and the fix when the mapping is not valid JSON", () => {
  const dir = join(root, ".tmp-schema");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "schema.json");
  // A trailing comma is the classic hand-edited break.
  writeFileSync(file, '{ "columns": { "url": "link", }, }\n');
  assert.throws(
    () => loadSchema(file),
    (err) => err.message.includes(`schema ${file} is not valid JSON:`)
      && err.message.includes("(check config/schema.json)"),
  );
  // An absent file is not an error — the adapters map the row as-is.
  assert.equal(loadSchema(join(dir, "absent.json")), null);
  assert.equal(loadSchema(null), null);
  rmSync(dir, { recursive: true, force: true });
});

test("tagging prompt placeholders are substituted", () => {
  const prompt = readFileSync(join(root, "config", "tagging-prompt.txt"), "utf8");
  const out = buildPrompt(
    prompt,
    { title: "Hello", description: "Desc", url: "https://a.com" },
    { categories: [{ id: "SCIENCE", label: "Science" }], tags: ["news"] },
  );
  assert.ok(out.includes("Hello"));
  assert.ok(out.includes("SCIENCE (Science)"));
  assert.ok(out.includes("news"));
  assert.ok(!out.includes("{title}"));
});

test("categories externalId maps constants and grouping to external ids", () => {
  const dir = join(root, ".tmp-cat");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "categories.json");
  writeFileSync(file, JSON.stringify({
    categories: [{ id: "SCIENCE", label: "Science", externalId: "uuid-cat-1" }],
    subcategories: [
      { id: "SPACE_ASTRONOMY", category: "SCIENCE", externalId: "uuid-sub-1" },
      { id: "BIOLOGY_EVOLUTION", category: "SCIENCE", externalId: "uuid-sub-2" },
    ],
  }));
  const cats = loadCategories(file);
  assert.equal(cats.CATEGORY.SCIENCE, "uuid-cat-1");
  assert.equal(cats.SUBCATEGORY.SPACE_ASTRONOMY, "uuid-sub-1");
  assert.deepEqual(cats.SUBCATEGORY_BY_CATEGORY["uuid-cat-1"], ["uuid-sub-1", "uuid-sub-2"]);
  rmSync(dir, { recursive: true, force: true });
});

test("aggregateRows counts by source/category/subcategory with percentages", () => {
  const rows = [
    { url: "1", source: "s1", category_id: "SCIENCE", subcategory_id: "SPACE_ASTRONOMY", language: "en" },
    { url: "2", source: "s1", category_id: "SCIENCE", subcategory_id: "BIOLOGY_EVOLUTION", language: "en" },
    { url: "3", source: "s2", category_id: "TECHNOLOGY", subcategory_id: "PROGRAMMING_SOFTWARE", language: "en" },
    { url: "4", source: "s2", category_id: "TECHNOLOGY", subcategory_id: "PROGRAMMING_SOFTWARE", language: "fr" },
  ];
  const stats = aggregateRows(rows);
  assert.equal(stats.total, 4);
  assert.equal(stats.seeders, 2);
  const src = Object.fromEntries(stats.bySource.map((r) => [r.key, r]));
  assert.equal(src.s1.count, 2);
  assert.equal(src.s1.pct, 50);
  const cat = Object.fromEntries(stats.byCategory.map((r) => [r.key, r]));
  assert.equal(cat.SCIENCE.count, 2);
  assert.equal(cat.TECHNOLOGY.count, 2);
});

test("mergeRows dedups by url (first writer wins)", () => {
  const a = [{ url: "https://a.com/x", title: "first" }];
  const b = [{ url: "https://a.com/x", title: "second" }, { url: "https://a.com/y", title: "y" }];
  const merged = mergeRows([a, b]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((r) => r.url === "https://a.com/x").title, "first");
});

test("filterRows selects by source/category/date", () => {
  const rows = [
    { url: "1", source: "a", category_id: "SCIENCE", staged_at: "2026-01-01T00:00:00Z" },
    { url: "2", source: "b", category_id: "TECHNOLOGY", staged_at: "2026-06-01T00:00:00Z" },
  ];
  assert.equal(filterRows(rows, { source: "a" }).length, 1);
  assert.equal(filterRows(rows, { category: "TECHNOLOGY" }).length, 1);
  assert.equal(filterRows(rows, { before: "2026-03-01T00:00:00Z" }).length, 1);
  assert.equal(filterRows(rows, { after: "2026-03-01T00:00:00Z" }).length, 1);
});

test("pruneStaged soft-deletes matching rows and rewrites the source file", () => {
  const cfg = getConfig();
  cfg.stagedDir = join(root, ".tmp-prune-staged");
  cfg.dataDir = join(root, ".tmp-prune-data");
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  rmSync(cfg.dataDir, { recursive: true, force: true });
  writeStagedSource("s1", [
    { url: "https://a.com/old", title: "old", source: "s1", staged_at: "2026-01-01T00:00:00Z" },
    { url: "https://a.com/new", title: "new", source: "s1", staged_at: "2026-01-03T00:00:00Z" },
  ]);
  const r = pruneStaged({ source: "s1", before: "2026-01-02T00:00:00Z" });
  assert.equal(r.deleted, 1);
  assert.equal(r.kept, 1);
  assert.ok(r.archived);
  // #5: the archive is written before the rewrite, and it holds the removed row.
  assert.equal(existsSync(r.archived), true);
  const archivedRows = readFileSync(r.archived, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(archivedRows.map((x) => x.url), ["https://a.com/old"]);
  const remaining = readStaged({ source: "s1" });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].url, "https://a.com/new");
  // ...and the atomic write left no temp file behind.
  assert.equal(existsSync(join(cfg.stagedDir, "s1.jsonl.tmp")), false);
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  rmSync(cfg.dataDir, { recursive: true, force: true });
});

test("writeStagedSource leaves the original file intact when the write fails", () => {
  const cfg = getConfig();
  cfg.stagedDir = join(root, ".tmp-atomic-staged");
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  writeStagedSource("s1", [{ url: "https://a.com/keep", title: "keep", source: "s1" }]);
  const file = join(cfg.stagedDir, "s1.jsonl");
  const before = readFileSync(file, "utf8");

  // A directory where the temp file goes makes the write fail the way a full
  // disk would. The target is only ever replaced by a successful rename, so the
  // staged file must still hold exactly what it held before.
  mkdirSync(`${file}.tmp`, { recursive: true });
  assert.throws(() => writeStagedSource("s1", [{ url: "https://a.com/new", source: "s1" }]));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(readStaged({ source: "s1" }).length, 1);
  rmSync(cfg.stagedDir, { recursive: true, force: true });
});

test("livenessVerdict drops a row only on an answer, never on a refusal", () => {
  for (const s of [200, 204, 304]) assert.equal(livenessVerdict(s), "alive", `${s} answered`);
  // 403/405 refused, 429/5xx overloaded: the row must survive all of them.
  for (const s of [403, 405, 429, 500, 502, 503, 504]) {
    assert.equal(livenessVerdict(s), "unknown", `${s} says nothing about the page`);
  }
  for (const s of [400, 401, 404, 410, 418, 451]) assert.equal(livenessVerdict(s), "dead", `${s} is an answer`);
});

test("resolveStageOnly honours the seeder's own flag and never a host's", () => {
  // `node seeders/seed-x.js --stage-only` is the documented manual invocation.
  assert.equal(resolveStageOnly(["node", "seeders/seed-art.js", "--stage-only"], {}), true);
  assert.equal(resolveStageOnly(["node", "seeders/seed-art.js"], {}), false);
  // A host process has its own argv: its flag must not redirect staging.
  assert.equal(resolveStageOnly(["node", "bin/skyhook.js", "run", "--stage-only"], {}), false);
  assert.equal(resolveStageOnly(["node", "--test", "--stage-only"], {}), false);
  // The env var is the contract the engine sets and the docs describe.
  assert.equal(resolveStageOnly(["node", "bin/skyhook.js"], { SKYHOOK_STAGE_ONLY: "1" }), true);
});

test("mergeRemoteRows merges peer rows with URL dedup", () => {
  const cfg = getConfig();
  cfg.stagedDir = join(root, ".tmp-merge-staged");
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  writeStagedSource("local", [{ url: "https://a.com/x", title: "x", source: "local" }]);
  const r = mergeRemoteRows([
    { url: "https://a.com/x", title: "x2", source: "remote" },
    { url: "https://a.com/y", title: "y", source: "remote" },
  ]);
  assert.equal(r.added, 1);
  assert.equal(r.total, 2);
  rmSync(cfg.stagedDir, { recursive: true, force: true });
});

test("clearDiscovery removes a source's discovery cache", () => {
  const cfg = getConfig();
  cfg.dataDir = join(root, ".tmp-clear-data");
  rmSync(cfg.dataDir, { recursive: true, force: true });
  mkdirSync(cfg.dataDir, { recursive: true });
  writeFileSync(join(cfg.dataDir, "example.json"), "{}");
  assert.equal(clearDiscovery("example").cleared, true);
  assert.equal(existsSync(join(cfg.dataDir, "example.json")), false);
  rmSync(cfg.dataDir, { recursive: true, force: true });
});

// `pg` is an optional dependency: without it the postgres factory refuses to construct at all, so the
// case below skips rather than fails on an install that omitted it.
const pgSkip = await import("pg").then(() => false, () => "optional dependency 'pg' is not installed");

test("postgres registers without touching the database it will write to", { skip: pgSkip }, async () => {
  // Constructing the adapter used to run `CREATE TABLE IF NOT EXISTS` against the target. A pool that
  // is never queried cannot fail, so a dead host is the proof that construction issues no DDL.
  const storage = await createStorage({
    ...getConfig(),
    storage: { provider: "postgres", connectionString: "postgres://localhost:1/nope", schemaFile: null },
  });
  assert.equal(storage.provider, "postgres");
  assert.equal(typeof storage.upsert, "function");
  assert.equal(typeof storage.findExisting, "function");
});

test("an unknown provider is refused, with the roster in the message", async () => {
  await assert.rejects(
    createStorage({ ...getConfig(), storage: { provider: "nosuchdb", schemaFile: null } }),
    /Unknown storage provider "nosuchdb"\. Available: .*stage/,
  );
});

test("tag() returns category/subcategory/tags via a stubbed provider", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '{"category":"TECHNOLOGY","subcategory":"PROGRAMMING_SOFTWARE","tags":["news","how-to"]}' } }] }),
  });
  try {
    const out = await tag(
      [{ url: "https://a.com/x", title: "Hello", description: "Desc" }],
      {
        provider: { provider: "openai", baseUrl: "https://example.invalid/v1", apiKey: null },
        model: "m",
        prompt: "Classify {title}",
        vocab: { categories: [{ id: "TECHNOLOGY", label: "Technology" }], tags: ["news", "how-to"] },
        temperature: 0,
      },
    );
    assert.equal(out[0].category, "TECHNOLOGY");
    assert.equal(out[0].subcategory, "PROGRAMMING_SOFTWARE");
    assert.deepEqual(out[0].tags, ["news", "how-to"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a site title is decoded once, so an escaped entity stays text", async () => {
  // `&amp;lt;` is the HTML for the text `&lt;`. Unescaping `&amp;` first would turn it into
  // `<` — the double-decode `js/double-escaping` reports (#37). One level, never two.
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("<title>A &amp;lt; B &amp; C</title>", { status: 200 });
  try {
    const meta = await fetchSiteMeta("https://example.test/");
    assert.equal(meta.title, "A &lt; B & C", "&amp;lt; decodes one level, not two");
  } finally {
    globalThis.fetch = original;
  }
});
