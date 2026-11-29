/**
 * storage-providers.test.mjs — one roster, and every id in it registers itself.
 *
 * The registry derives the roster from the files beside it, so the failure this file guards is not a
 * list going stale: it is a module landing in `src/adapters/storage/` that is not a provider — a
 * helper, a shared factory — and being offered by `skyhook init` as a database. Every id the roster
 * reports is imported here and must register; one that does not fails the suite.
 *
 * Nothing connects: the adapters are never constructed and `init` runs as a child process in a temp
 * directory.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  listStorageProviders, registeredStorageProviders,
} from "../src/adapters/storage/index.js";
import { DEFAULT_PROVIDER, PROVIDERS } from "../src/interfaces/connect-wizard.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-providers-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

test("the roster is the directory, ordered, and every id registers itself", async () => {
  const roster = listStorageProviders();
  assert.ok(roster.length > 0, "an install ships at least one storage provider");
  assert.deepEqual(roster, [...roster].sort(), "ordered, so the same refusal reads the same twice");
  assert.ok(roster.includes("stage"), "the default provider is in the roster");
  assert.ok(!roster.includes("index"), "the registry is not a provider");

  for (const id of roster) await import(`../src/adapters/storage/${id}.js`);
  assert.deepEqual(
    registeredStorageProviders(), roster,
    "a roster id that never registers is not a provider — move that module out of the directory",
  );
});

test("the wizard reads the same roster, and still preselects a provider it ships", () => {
  assert.deepEqual([...PROVIDERS], listStorageProviders(), "no second copy in connect-wizard.js");
  assert.ok(PROVIDERS.includes(DEFAULT_PROVIDER), "the preselected provider is one the install has");
});

test("init accepts every roster id and refuses anything else, naming all of it", () => {
  mkdirSync(tmp, { recursive: true });
  const run = (provider) => spawnSync(
    process.execPath,
    [join(root, "bin", "skyhook.js"), "init", "--provider", provider],
    { cwd: tmp, encoding: "utf8" },
  );

  const bogus = run("nosuchdb");
  assert.equal(bogus.status, 1, "an unknown provider is a refusal");
  assert.match(bogus.stderr, /Unknown provider "nosuchdb"/);
  for (const id of listStorageProviders()) {
    assert.ok(bogus.stderr.includes(id), `the refusal names ${id}`);
  }
  assert.equal(existsSync(join(tmp, "skyhook.config.json")), false, "a refusal writes nothing");

  const accepted = run("stage");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(existsSync(join(tmp, "skyhook.config.json")), "a roster id is accepted and scaffolds");
});
