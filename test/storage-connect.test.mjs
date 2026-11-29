/**
 * storage-connect.test.mjs — the connect wizard's judgement, its write guards and the dry run.
 *
 * Nothing here touches the network or a database: `globalThis.fetch` is stubbed per test and
 * restored in `finally`, every file lives under one `.tmp-connect-*` root removed by `after()`,
 * and the two CLI cases run a real child against a temp working directory.
 *
 * The point of the file is the part a wizard is most likely to get wrong: a suggestion that names
 * a column the table does not have, a credential written somewhere committable, and a "dry run"
 * that writes.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import {
  CANONICAL_FIELDS, inspectStorage, suggestMapping, validateMapping,
} from "../src/adapters/storage/index.js";
import {
  buildSchema, envIsIgnored, isSourceCheckout, resolveSchemaTarget, runConnectWizard,
  writeEnvKeys, writeSchema, writeStorageConfig,
} from "../src/interfaces/connect-wizard.js";
import { pushStagedToStorage } from "../src/core/sync.js";
import { writeStagedSource } from "../src/core/staged.js";
import { getConfig } from "../src/config.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-connect-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

test("suggestMapping prefers the canonical column, then a documented alias", () => {
  const both = suggestMapping(["url", "og_image_url", "image_url"]);
  assert.equal(both.og_image_url, "og_image_url", "an exact column wins over the template's alias");

  const aliased = suggestMapping(["id", "url", "headline", "summary", "image_url", "published_date", "score"]);
  assert.equal(aliased.url, "url");
  assert.equal(aliased.title, "headline");
  assert.equal(aliased.description, "summary");
  assert.equal(aliased.og_image_url, "image_url");
  assert.equal(aliased.published_at, "published_date");
  assert.equal(aliased.seeder_score, "score");
  assert.equal(aliased.category_id, undefined, "a field with no column stays unmapped");
});

test("suggestMapping only ever names a column the table has", () => {
  const mapping = suggestMapping(["url", "title"]);
  for (const [field, column] of Object.entries(mapping)) {
    assert.ok(["url", "title"].includes(column), `${field} → ${column} must exist`);
  }
  assert.ok(CANONICAL_FIELDS.includes("tags"), "the canonical list still carries tags");
});

test("validateMapping names a column the table does not have, and an extra it lacks", () => {
  const schema = {
    table: "urls",
    conflictKey: "url",
    columns: { url: "url", og_image_url: "image_url" },
    extra: { approved: true },
  };
  const verdict = validateMapping(schema, { urls: ["url", "og_image_url", "title"] });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.missing, ["image_url"]);
  assert.deepEqual(verdict.extraMissing, ["approved"]);
  assert.equal(verdict.verified, true);
});

test("validateMapping passes a mapping the table accepts", () => {
  const schema = { table: "urls", conflictKey: "url", columns: { url: "url", title: "title" }, extra: { approved: true } };
  const verdict = validateMapping(schema, { urls: ["url", "title", "approved"] });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.reason, null);
});

test("validateMapping separates 'no table', 'no column list' and 'bad conflict key'", () => {
  const schema = { table: "urls", conflictKey: "url", columns: { url: "link" } };
  assert.equal(validateMapping(schema, { links: ["url"] }).ok, false, "the table is not visible");
  assert.equal(validateMapping(schema, null).verified, false, "nothing to verify against");
  assert.equal(validateMapping(schema, null).ok, true, "unverified is not a failure");
  const bad = validateMapping(schema, { urls: ["link"] });
  assert.equal(bad.conflictKeyOk, false);
  assert.match(bad.reason, /conflictKey/);
  assert.equal(bad.ok, false);
});


test("buildSchema omits an empty extra and keeps a real one", () => {
  const bare = buildSchema({ table: "t", columns: { url: "url" }, extra: {} });
  assert.equal("extra" in bare, false);
  const withExtra = buildSchema({ table: "t", columns: { url: "url" }, extra: { approved: true } });
  assert.deepEqual(withExtra.extra, { approved: true });
});

test("the supabase inspector reads the OpenAPI document and counts the table", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET" });
    if (opts.method === "HEAD") {
      return { ok: true, status: 200, json: async () => ({}), headers: { get: () => "0-0/42" } };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        swagger: "2.0",
        definitions: {
          urls: { properties: { url: {}, title: {}, image_url: {} } },
          tags: { properties: { id: {}, label: {} } },
        },
      }),
    };
  };
  try {
    const r = await inspectStorage(
      { storage: { provider: "supabase", url: "https://demo.supabase.co/", serviceRoleKey: "sb_secret_x" } },
      { table: "urls" },
    );
    assert.equal(r.ok, true);
    assert.equal(r.target, "https://demo.supabase.co", "a trailing slash is normalised away");
    assert.deepEqual(r.tables.urls, ["url", "title", "image_url"]);
    assert.deepEqual(r.tablesList, ["tags", "urls"]);
    assert.equal(r.count, 42, "the count comes from Content-Range");
    assert.equal(calls[0].url, "https://demo.supabase.co/rest/v1/");
    assert.equal(calls[0].method, "GET");
  } finally {
    globalThis.fetch = original;
  }
});

test("the supabase inspector turns a refused key into a sentence, not a stack", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
  try {
    const r = await inspectStorage({ storage: { provider: "supabase", url: "https://x.supabase.co", serviceRoleKey: "k" } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /refused/);
    assert.match(r.reason, /service_role/, "the message names the key that works");
  } finally {
    globalThis.fetch = original;
  }
});

test("the supabase inspector separates 'no host' from 'no document'", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("getaddrinfo ENOTFOUND");
  };
  try {
    const down = await inspectStorage({ storage: { provider: "supabase", url: "https://nope.supabase.co", serviceRoleKey: "k" } });
    assert.equal(down.ok, false);
    assert.match(down.reason, /could not reach/);
  } finally {
    globalThis.fetch = original;
  }

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ paths: {} }), headers: { get: () => null } });
  try {
    const bare = await inspectStorage({ storage: { provider: "supabase", url: "https://x.supabase.co", serviceRoleKey: "k" } });
    assert.equal(bare.ok, true, "a document we do not recognise is not a failure");
    assert.equal(bare.tables, null);
    assert.match(bare.note, /map the columns by hand/);
  } finally {
    globalThis.fetch = original;
  }
});

test("the supabase inspector asks for a credential before it asks the network", async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return { ok: true, status: 200, json: async () => ({}) };
  };
  try {
    const r = await inspectStorage({ storage: { provider: "supabase" } });
    assert.equal(r.ok, false);
    assert.equal(called, false, "no request without a key");
  } finally {
    globalThis.fetch = original;
  }
});

test("the stage inspector answers with a sentence instead of a table list", async () => {
  const r = await inspectStorage({ storage: { provider: "stage" }, dataDir: tmp, stagedDir: join(tmp, "staged") });
  assert.equal(r.ok, true);
  assert.equal(r.tables, null);
  assert.match(r.note, /JSONL/);
});

test("writeEnvKeys keeps comments, replaces in place and never duplicates a key", () => {
  const dir = join(tmp, "env");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ".env");
  writeFileSync(file, "# keep me\nOTHER=1\n\nSUPABASE_URL=https://old.supabase.co\n");

  const first = writeEnvKeys(file, { SUPABASE_URL: "https://new.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "secret" });
  assert.deepEqual(first.keys, ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]);
  const text = readFileSync(file, "utf8");
  assert.match(text, /# keep me/);
  assert.match(text, /OTHER=1/);
  assert.match(text, /https:\/\/new\.supabase\.co/);
  assert.match(text, /SUPABASE_SERVICE_ROLE_KEY=secret/);

  writeEnvKeys(file, { SUPABASE_URL: "https://third.supabase.co" });
  const again = readFileSync(file, "utf8");
  assert.equal(again.split(/\r?\n/).filter((l) => l.startsWith("SUPABASE_URL=")).length, 1);
  assert.match(again, /third\.supabase\.co/);
});

test("writeEnvKeys with write:false creates nothing", () => {
  const file = join(tmp, "env-dry", ".env");
  writeEnvKeys(file, { SUPABASE_URL: "https://x.supabase.co" }, { write: false });
  assert.equal(existsSync(file), false);
});

test("writeStorageConfig merges into an existing config, and a null drops a key", () => {
  const dir = join(tmp, "config");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({ name: "mine", storage: { provider: "stage", url: "https://keep.me" } }));

  writeStorageConfig(file, { provider: "supabase", schemaFile: "config/schema.json" });
  const merged = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(merged.name, "mine", "unrelated keys survive");
  assert.equal(merged.storage.provider, "supabase");
  assert.equal(merged.storage.url, "https://keep.me");

  writeStorageConfig(file, { url: null });
  assert.equal("url" in JSON.parse(readFileSync(file, "utf8")).storage, false);
});

test("the guards refuse a committable .env and the template schema.json", () => {
  const repoDir = join(tmp, "guarded-repo");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  assert.equal(envIsIgnored(repoDir).ok, false, "no .gitignore in a repo means .env is commit-able");
  writeFileSync(join(repoDir, ".gitignore"), "# local\n.env\n");
  assert.equal(envIsIgnored(repoDir).ok, true);

  const plain = join(tmp, "plain");
  mkdirSync(plain, { recursive: true });
  assert.equal(envIsIgnored(plain).ok, true, "outside a repository there is nothing to leak into");

  assert.equal(isSourceCheckout(root), true, "this suite runs in the source checkout");
  assert.throws(() => resolveSchemaTarget(root), /source checkout/);
  assert.equal(resolveSchemaTarget(root, ".skyhook/schema.json"), join(root, ".skyhook", "schema.json"));
  assert.equal(isSourceCheckout(plain), false);
  assert.equal(resolveSchemaTarget(plain), join(plain, "config", "schema.json"));
});

test("push --dry-run on the stage provider says it cannot compare instead of calling every row new", async () => {
  const cfg = getConfig();
  const before = { stagedDir: cfg.stagedDir, provider: cfg.storage.provider };
  cfg.stagedDir = join(root, ".tmp-connect-push");
  cfg.storage.provider = "stage";
  rmSync(cfg.stagedDir, { recursive: true, force: true });
  writeStagedSource("t", [{ url: "https://a.com/1", source: "t" }]);
  const file = join(cfg.stagedDir, "t.jsonl");
  const bytes = readFileSync(file, "utf8");
  try {
    const r = await pushStagedToStorage({ dryRun: true });
    assert.equal(r.dryRun, true);
    assert.equal(r.total, 1);
    assert.equal(r.present, null, "the stage adapter cannot answer, so it must not answer 0");
    assert.equal(r.new, null, "and no count is invented from the gap");
    assert.match(r.note, /cannot report what is already stored/);
    assert.equal(readFileSync(file, "utf8"), bytes, "a dry run writes nothing");
  } finally {
    cfg.stagedDir = before.stagedDir;
    cfg.storage.provider = before.provider;
    rmSync(join(root, ".tmp-connect-push"), { recursive: true, force: true });
  }
});

test("push --dry-run with nothing staged explains the empty set, and a real push stays a no-op", async () => {
  const cfg = getConfig();
  const before = { stagedDir: cfg.stagedDir, provider: cfg.storage.provider };
  cfg.stagedDir = join(tmp, "nothing-staged", "staged");
  cfg.storage.provider = "stage";
  rmSync(join(tmp, "nothing-staged"), { recursive: true, force: true });
  try {
    const r = await pushStagedToStorage({ dryRun: true });
    assert.equal(r.total, 0);
    assert.equal(r.present, null, "there is no set to measure, so no count is reported");
    assert.match(r.note, /nothing staged to push/, "the CLI has a sentence to print");
    assert.doesNotMatch(r.note, /undefined/);

    const pushed = await pushStagedToStorage();
    assert.equal(pushed.pushed, 0, "a real push of an empty set is still a no-op");
  } finally {
    cfg.stagedDir = before.stagedDir;
    cfg.storage.provider = before.provider;
    rmSync(join(tmp, "nothing-staged"), { recursive: true, force: true });
  }
});

test("push --dry-run measures the set --source and --limit narrow, and leaves the JSONL byte-identical", async () => {
  const cfg = getConfig();
  const before = { stagedDir: cfg.stagedDir, provider: cfg.storage.provider };
  cfg.stagedDir = join(tmp, "narrowed", "staged");
  cfg.storage.provider = "stage";
  rmSync(join(tmp, "narrowed"), { recursive: true, force: true });
  writeStagedSource("s1", [
    { url: "https://n.example/1", source: "s1" },
    { url: "https://n.example/2", source: "s1" },
    { url: "https://n.example/2", source: "s1" }, // a duplicate URL is merged away
  ]);
  writeStagedSource("s2", [{ url: "https://n.example/3", source: "s2" }]);
  const files = ["s1.jsonl", "s2.jsonl"].map((f) => join(cfg.stagedDir, f));
  const bytes = files.map((f) => readFileSync(f, "utf8"));
  try {
    const all = await pushStagedToStorage({ dryRun: true });
    assert.equal(all.total, 3, "both sources, deduped by URL");

    const one = await pushStagedToStorage({ dryRun: true, source: "s2" });
    assert.equal(one.total, 1, "--source pushes one seeder's rows");
    assert.equal(one.present, null, "the stage adapter still cannot compare them");

    const capped = await pushStagedToStorage({ dryRun: true, source: "s1", limit: 1 });
    assert.equal(capped.total, 1, "--limit caps after the dedupe, not before");

    const none = await pushStagedToStorage({ dryRun: true, source: "nope" });
    assert.equal(none.total, 0, "a source with no staged rows is an empty set, not an error");
    assert.match(none.note, /nothing staged to push/);

    assert.deepEqual(files.map((f) => readFileSync(f, "utf8")), bytes, "no dry run touched either file");
  } finally {
    cfg.stagedDir = before.stagedDir;
    cfg.storage.provider = before.provider;
    rmSync(join(tmp, "narrowed"), { recursive: true, force: true });
  }
});

test("writeStorageConfig writes once and then reports nothing to change", () => {
  const dir = join(tmp, "idempotent-config");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "skyhook.config.json");

  const first = writeStorageConfig(file, { provider: "supabase", schemaFile: "config/schema.json" });
  assert.equal(first.wrote, true);
  const text = readFileSync(file, "utf8");

  const again = writeStorageConfig(file, { provider: "supabase", schemaFile: "config/schema.json" });
  assert.equal(again.changed, false, "the merge produces the same file");
  assert.equal(again.wrote, false, "so nothing is written");
  assert.equal(readFileSync(file, "utf8"), text);
});

test("a matching .env is not rewritten, line endings included", () => {
  const file = join(tmp, "env-crlf", ".env");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "OTHER=1\r\nSUPABASE_URL=https://x.supabase.co\r\n");
  const before = readFileSync(file, "utf8");

  const r = writeEnvKeys(file, { SUPABASE_URL: "https://x.supabase.co" });
  assert.equal(r.changed, false);
  assert.equal(r.wrote, false);
  assert.equal(readFileSync(file, "utf8"), before, "a no-op run leaves the CRLF file untouched");

  const changed = writeEnvKeys(file, { SUPABASE_URL: "https://y.supabase.co" });
  assert.equal(changed.wrote, true);
  assert.match(readFileSync(file, "utf8"), /https:\/\/y\.supabase\.co/);
  assert.match(readFileSync(file, "utf8"), /OTHER=1/, "unrelated keys survive the rewrite");
});

test("writeSchema leaves an identical mapping file byte-identical", () => {
  const file = join(tmp, "schema-idempotent", "schema.json");
  mkdirSync(dirname(file), { recursive: true });
  const schema = buildSchema({ table: "urls", columns: { url: "url" }, extra: { approved: true } });
  assert.equal(writeSchema(file, schema).wrote, true);
  const text = readFileSync(file, "utf8");
  const again = writeSchema(file, schema);
  assert.equal(again.changed, false);
  assert.equal(again.wrote, false);
  assert.equal(readFileSync(file, "utf8"), text);
});

test("re-running connect preserves conflictKey, custom columns and extra", async () => {
  const dir = join(tmp, "preserve");
  mkdirSync(join(dir, "config"), { recursive: true });
  const schemaFile = join(dir, "config", "schema.json");
  const original = {
    table: "urls",
    conflictKey: "url",
    columns: { url: "url", title: "headline", category_id: "cat_uuid" },
    extra: { approved: true, wilson_score: 0 },
  };
  writeFileSync(schemaFile, JSON.stringify(original, null, 2) + "\n");
  const envText = "SUPABASE_URL=https://x.supabase.co\r\nSUPABASE_SERVICE_ROLE_KEY=secret\r\n";
  writeFileSync(join(dir, ".env"), envText);

  const columns = [
    "url", "headline", "cat_uuid", "title", "description", "og_image_url",
    "category_id", "subcategory_id", "source", "language", "published_at", "seeder_score",
    "approved", "wilson_score",
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts = {}) => {
    if (opts.method === "HEAD") {
      return { ok: true, status: 200, json: async () => ({}), headers: { get: () => "0-0/42" } };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        swagger: "2.0",
        definitions: {
          urls: { properties: Object.fromEntries(columns.map((c) => [c, {}])) },
        },
      }),
    };
  };
  const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.SUPABASE_URL = "https://x.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "secret";
  try {
    const opts = { yes: true, provider: "supabase", table: "urls", schemaFile: "config/schema.json" };
    const first = await runConnectWizard({ cwd: dir, opts });
    assert.equal(first.rows, 42, "the chosen table is counted, not left null");
    assert.deepEqual(first.dropped, []);
    const afterFirst = JSON.parse(readFileSync(schemaFile, "utf8"));
    assert.deepEqual(afterFirst.extra, original.extra, "extra survives the pass");
    assert.equal(afterFirst.conflictKey, "url", "the conflict key is not reset");
    assert.equal(afterFirst.columns.title, "headline", "a custom column stays mapped");
    assert.equal(afterFirst.columns.category_id, "cat_uuid", "so does a non-canonical id column");

    const afterFirstText = readFileSync(schemaFile, "utf8");
    const second = await runConnectWizard({ cwd: dir, opts });
    assert.deepEqual(second.wouldWrite, [], "a second pass writes nothing");
    assert.equal(readFileSync(schemaFile, "utf8"), afterFirstText,
      "the mapping file is byte-identical after a re-run");
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), envText, "and so is .env");
  } finally {
    globalThis.fetch = originalFetch;
    if (saved.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.key;
  }
});

test("--extra and --conflict-key shape the schema a re-run writes", async () => {
  const dir = join(tmp, "flags");
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, ".env"), "SUPABASE_URL=https://x.supabase.co\r\nSUPABASE_SERVICE_ROLE_KEY=secret\r\n");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts = {}) => {
    if (opts.method === "HEAD") {
      return { ok: true, status: 200, json: async () => ({}), headers: { get: () => "0-0/7" } };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        definitions: { urls: { properties: { link: {}, approved: {}, title: {} } } },
      }),
    };
  };
  const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.SUPABASE_URL = "https://x.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "secret";
  try {
    const r = await runConnectWizard({
      cwd: dir,
      opts: {
        yes: true, provider: "supabase", table: "urls", schemaFile: "config/schema.json",
        extra: "approved=true", conflictKey: "link",
      },
    });
    assert.deepEqual(r.schema.extra, { approved: true });
    assert.equal(r.schema.conflictKey, "link");
    assert.equal(r.schema.columns.url, "link", "the suggestion follows the alias");
    assert.equal(r.rows, 7);
  } finally {
    globalThis.fetch = originalFetch;
    if (saved.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.key;
  }
});

test("the CLI's connect --yes --dry-run plans the write and touches nothing", () => {
  const dir = join(tmp, "cli-connect");
  mkdirSync(dir, { recursive: true });
  const res = spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "connect", "--yes", "--dry-run", "--provider", "stage"],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry run/);
  assert.match(res.stdout, /skyhook\.config\.json/);
  assert.equal(existsSync(join(dir, "skyhook.config.json")), false, "a dry run writes no config");
});

test("the CLI names the missing credential instead of guessing one", () => {
  const dir = join(tmp, "cli-supabase");
  mkdirSync(dir, { recursive: true });
  const res = spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "connect", "--yes", "--provider", "supabase"],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" },
    },
  );
  assert.equal(res.status, 1);
  assert.match(res.stderr, /no Supabase project URL/);
  assert.equal(existsSync(join(dir, "skyhook.config.json")), false);
});

test("storage test runs offline and says the stage provider has nothing to verify", () => {
  const res = spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "storage", "test"],
    { cwd: root, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /JSONL/);
  assert.match(res.stdout, /unverified/);
});

/**
 * A temp project with a real SQLite table and a `schema.json`, so `storage test` meets an actual
 * column list instead of a stub. The file is the user's database; nothing here is the repo's own.
 */
function sqliteProject(name, statements, schema) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "links.db"));
  for (const sql of statements) db.exec(sql);
  db.close();
  writeFileSync(join(dir, "skyhook.config.json"), JSON.stringify({
    storage: { provider: "sqlite", dbFile: "links.db", schemaFile: "schema.json" },
  }));
  writeFileSync(join(dir, "schema.json"), JSON.stringify(schema));
  return dir;
}

function runStorageTest(dir, ...args) {
  return spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "storage", "test", ...args],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
}

test("storage test names a column the live table does not have", () => {
  const dir = sqliteProject(
    "cli-wrong-mapping",
    ['CREATE TABLE "links" ("url" TEXT UNIQUE, "title" TEXT)'],
    { table: "links", conflictKey: "url", columns: { url: "url", title: "title", og_image_url: "image_url" } },
  );
  const res = runStorageTest(dir);
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /columns the table does not have: image_url/);
});

test("storage test passes the mapping a real table accepts, and counts its rows", () => {
  const dir = sqliteProject(
    "cli-good-mapping",
    [
      'CREATE TABLE "links" ("url" TEXT UNIQUE, "title" TEXT)',
      `INSERT INTO "links" ("url", "title") VALUES ('https://a.example/', 'A')`,
    ],
    { table: "links", conflictKey: "url", columns: { url: "url", title: "title" } },
  );
  const res = runStorageTest(dir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /every mapped column exists in the table/);
  assert.match(res.stdout, /\(1 rows\)/);
});

test("storage test --table checks the table it names, not schema.table", () => {
  const dir = sqliteProject(
    "cli-table-override",
    [
      'CREATE TABLE "links" ("url" TEXT UNIQUE, "title" TEXT)',
      'CREATE TABLE "archive" ("url" TEXT UNIQUE, "title" TEXT, "image_url" TEXT)',
    ],
    { table: "links", conflictKey: "url", columns: { url: "url", title: "title", og_image_url: "image_url" } },
  );
  const wrong = runStorageTest(dir);
  assert.equal(wrong.status, 1, "schema.table is the table the mapping is written for");

  const res = runStorageTest(dir, "--table", "archive");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /table     archive/);
  assert.match(res.stdout, /candidate archive/);
  assert.match(res.stdout, /every mapped column exists in the table/);
});

test("the CLI's dry run names what the table already holds and writes neither side", () => {
  const dir = sqliteProject(
    "cli-push-dry-run",
    [
      'CREATE TABLE "links" ("url" TEXT UNIQUE, "title" TEXT)',
      `INSERT INTO "links" ("url", "title") VALUES ('https://p.example/1', 'P1')`,
      `INSERT INTO "links" ("url", "title") VALUES ('https://p.example/2', 'P2')`,
    ],
    { table: "links", conflictKey: "url", columns: { url: "url", title: "title" } },
  );
  const stagedFile = join(dir, ".skyhook", "staged", "s1.jsonl");
  mkdirSync(dirname(stagedFile), { recursive: true });
  const rows = ["https://p.example/1", "https://p.example/2", "https://p.example/3"]
    .map((url) => JSON.stringify({ url, source: "s1", title: url }));
  writeFileSync(stagedFile, rows.join("\n") + "\n", "utf8");
  const bytes = readFileSync(stagedFile, "utf8");

  const res = runPush(dir, "--dry-run");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /3 staged row\(s\)/);
  assert.match(res.stdout, /1 new, 2 already present/, "the count is the table's own answer");
  assert.match(res.stdout, /Nothing was written/);
  assert.equal(readFileSync(stagedFile, "utf8"), bytes, "the staged JSONL is untouched");

  const db = new Database(join(dir, "links.db"), { readonly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM "links"').get().n, 2, "and so is the table");
  } finally {
    db.close();
  }
});

test("the CLI's dry run on an empty project prints a sentence, never undefined", () => {
  const dir = join(tmp, "cli-push-empty");
  mkdirSync(dir, { recursive: true });
  const res = runPush(dir, "--dry-run");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /0 staged row\(s\)/);
  assert.match(res.stdout, /nothing staged to push/);
  assert.doesNotMatch(res.stdout, /undefined/);
});

function runPush(dir, ...args) {
  return spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "push", ...args],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
}



