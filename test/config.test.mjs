/**
 * config.test.mjs — a BOM in a hand-written JSON file is tolerated, not fatal.
 *
 * `skyhook.config.json` is the owner's to hand-edit and `.skyhook/settings.json`
 * is written by the GUI, so a leading U+FEFF — PowerShell 5.1's
 * `Set-Content -Encoding utf8`, VS Code's "UTF-8 with BOM" — is an artefact of
 * the editor, not a mistake in the file. `JSON.parse` refuses it, so before this
 * file existed a BOM aborted every command that read the config, and a BOM'd
 * settings file discarded every runtime toggle behind a silent `{}` (#21).
 *
 * The fixtures live under `.tmp-config-*` and the config is repointed at them,
 * so the repo's own `.skyhook/` is never read or written. The **root** is removed by
 * one `after()` hook, not by each test's own `rmSync`: a test that fails before its
 * cleanup line leaves the directory behind, which is how 76 `.tmp-config-*` roots
 * accumulated in this checkout (#22).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { loadConfig } from "../src/config.js";
import { allowRemote, loadSettings } from "../src/core/settings.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-config-${process.pid}`);
const BOM = "\uFEFF";

// Recommended shape from `test/desktop-sidecar.test.mjs:31`: the root outlives every test and one
// hook removes it, so a red test cannot leak a fixture either.
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

test("loadConfig parses a skyhook.config.json that starts with a BOM", () => {
  const dir = join(tmp, "config");
  mkdirSync(dir, { recursive: true });
  const dataDir = join(dir, "data");
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, BOM + JSON.stringify({ dataDir, userAgent: "BOM/1.0" }) + "\n");

  const cfg = loadConfig({ file, reload: true });
  assert.equal(cfg.dataDir, dataDir, "the file's value survives the BOM");
  assert.equal(cfg.userAgent, "BOM/1.0", "the file is read, not discarded");
  assert.equal(cfg.storage.provider, "stage", "keys the file omits still come from the defaults");
});

test("loadSettings keeps a BOM'd settings.json instead of degrading to {}", () => {
  const dir = join(tmp, "settings");
  mkdirSync(dir, { recursive: true });
  const settingsFile = join(dir, "settings.json");
  writeFileSync(settingsFile, BOM + JSON.stringify({ allowRemote: true }) + "\n");
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({ dataDir: dir, settingsFile }) + "\n");
  loadConfig({ file, reload: true });

  assert.deepEqual(loadSettings(), { allowRemote: true });
  assert.equal(allowRemote(), true, "a runtime toggle in a BOM'd file still wins");
});

test(".env.example lists the keys and carries no value", () => {
  const file = join(process.cwd(), ".env.example");
  assert.ok(existsSync(file), ".env.example is the tracked list of the keys .env may set");
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const keys = [];
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(text);
    assert.ok(match, `.env.example:${i + 1} is neither a comment nor KEY=value: ${text}`);
    assert.equal(match[2], "", `.env.example:${i + 1} must carry no value — ${match[1]} would ship a secret`);
    keys.push(match[1]);
  }
  // The four surfaces the config rules name, plus the two credentials a
  // database provider needs. A key that is read by src/ but missing here is a
  // reader who cannot find it.
  for (const key of [
    "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "POSTGRES_URL", "DATABASE_URL",
    "SKYHOOK_REMOTE_TOKEN", "FLARESOLVERR_ENABLED", "FLARESOLVERR_URL",
    "FLARESOLVERR_EXE", "FLARESOLVERR_PORT",
  ]) {
    assert.ok(keys.includes(key), `.env.example documents ${key}`);
  }
});

// #23: an invalid `skyhook.config.json` used to reach the top of `bin/skyhook.js` as an unhandled
// rejection — a stack, a `UnhandledPromiseRejection` banner and exit 1 — so the one line that says
// what is wrong was buried in nine. The child is spawned with `SKYHOOK_DEBUG` cleared, because a
// developer's own environment must not decide what this test sees.
test("the CLI answers a broken config with one line and exit 1", () => {
  const dir = join(tmp, "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "skyhook.config.json"), "{ this is not json\n");

  const res = spawnSync(process.execPath, [join(root, "bin", "skyhook.js"), "list"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, SKYHOOK_DEBUG: "" },
  });

  assert.equal(res.status, 1, `a failed command exits 1 (stderr: ${res.stderr})`);
  const lines = res.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `one line, not a stack — got:\n${res.stderr}`);
  assert.match(lines[0], /^Invalid config .*skyhook\.config\.json/);
  assert.equal(res.stdout, "", "nothing is written to stdout");
});

// #74: `.env` is the only source for the service-role key. A `skyhook.config.json` is a file the
// project it points at may track, so a key inside it is one `git add` from publication — which is
// why the connect wizard writes neither value to the file. The merge stopped reading it and says so
// on stderr instead of honouring a file key silently. `url` is not a secret and keeps config-first.
test("the service-role key comes from .env only, never from the config file (#74)", () => {
  const dir = join(tmp, "service-role-key");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({
    storage: {
      provider: "supabase",
      url: "https://config.supabase.co",
      serviceRoleKey: "sb_secret_from_file",
    },
  }) + "\n");

  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_from_env";
    const withEnv = loadConfig({ file, reload: true });
    assert.equal(withEnv.storage.serviceRoleKey, "sb_secret_from_env", "the env var is the only source");
    assert.equal(withEnv.storage.url, "https://config.supabase.co", "a url is not a secret and keeps config-first");

    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const withoutEnv = loadConfig({ file, reload: true });
    assert.equal(withoutEnv.storage.serviceRoleKey, null, "the file's key is ignored, not merged");
  } finally {
    if (saved === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
  }
});

test("an ignored config-file key is named on stderr instead of vanishing (#74)", () => {
  const dir = join(tmp, "service-role-key-notice");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "skyhook.config.json"),
    JSON.stringify({ storage: { serviceRoleKey: "sb_secret_from_file" } }) + "\n",
  );

  // A child process: the notice is written when a load happens, and the module caches the first one.
  // `SUPABASE_SERVICE_ROLE_KEY` is set empty so a developer's own `.env` cannot decide what this test
  // sees — dotenv leaves an existing key alone, empty or not.
  const entry = pathToFileURL(join(root, "src", "config.js")).href;
  const res = spawnSync(process.execPath, ["-e",
    `import(${JSON.stringify(entry)}).then((m) => { m.loadConfig(); console.log("key=" + m.getConfig().storage.serviceRoleKey); });`,
  ], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, SUPABASE_SERVICE_ROLE_KEY: "" },
  });

  assert.equal(res.status, 0, `the load succeeded (stderr: ${res.stderr})`);
  assert.match(res.stdout, /^key=null$/m, "the config-file key did not reach the config");
  assert.match(
    res.stderr,
    /ignoring storage\.serviceRoleKey in .*skyhook\.config\.json/,
    "the notice names the key and the file it came from",
  );
});
