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
import {
  CANONICAL_FIELDS, inspectStorage, suggestMapping, validateMapping,
} from "../src/adapters/storage/index.js";
import {
  buildSchema, envIsIgnored, isSourceCheckout, resolveSchemaTarget, writeEnvKeys, writeStorageConfig,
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

test("push --dry-run measures the set and leaves the staged file byte-identical", async () => {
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
    assert.equal(r.present, 0, "the stage adapter knows of nothing already stored");
    assert.equal(readFileSync(file, "utf8"), bytes, "a dry run writes nothing");
  } finally {
    cfg.stagedDir = before.stagedDir;
    cfg.storage.provider = before.provider;
    rmSync(join(root, ".tmp-connect-push"), { recursive: true, force: true });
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



