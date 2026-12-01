/**
 * tagging-ollama.test.mjs — Ollama is the provider Skyhook starts and preloads.
 *
 * The rules under test: `/api/ps` decides what is "loaded" (not a hard-coded
 * false), a downloaded model is preloaded with `keep_alive` and **no prompt**
 * (that loads, it does not generate), a model that is not pulled is refused
 * with the `ollama pull` command, an Ollama that cannot be reached is the
 * first completion's failure to report rather than a refusal, and an eject is
 * `keep_alive: 0` with no prompt. Stubbed `fetch`, no listener, and
 * `autoStart` off wherever a spawn could otherwise happen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectModels, ejectModels, ensureModelLoaded, maybeEjectAfterTask, resolveTaggingModel } from "../src/adapters/tagging/index.js";
import { isLocalUrl, resolveOllamaExe } from "../src/adapters/tagging/ollama.js";
import { getConfig } from "../src/config.js";

const provider = { id: "ollama", baseUrl: "http://127.0.0.1:11434", apiKey: null };
const MODEL = "qwen2.5:7b";
const original = globalThis.fetch;

function json(obj) {
  return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** A stubbed Ollama: downloads, an in-memory `ps`, and a load that 404s when unpulled. */
function stub({ tags = [MODEL], loaded = [] } = {}) {
  const calls = [];
  const state = { loaded: [...loaded] };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (target.endsWith("/api/version")) return json({ version: "0.12.1" });
    if (target.endsWith("/api/tags")) return json({ models: tags.map((name) => ({ name })) });
    if (target.endsWith("/api/ps")) return json({ models: state.loaded.map((name) => ({ name })) });
    if (target.endsWith("/api/generate")) {
      const body = JSON.parse(init.body);
      if (body.keep_alive === 0) {
        // An unload: the model leaves memory, and nothing is generated.
        state.loaded = state.loaded.filter((n) => n !== body.model);
        return json({ model: body.model, done: true });
      }
      if (!tags.includes(body.model)) {
        return new Response(JSON.stringify({ error: `model '${body.model}' not found` }), { status: 404 });
      }
      state.loaded = [body.model];
      return json({ model: body.model, done: true, load_duration: 2_500_000_000 });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, state };
}

// The box's own `skyhook.config.json` must not decide what these assert.
const cfg = getConfig();
const savedOllama = { ...cfg.tagging.ollama };
cfg.tagging.ollama.autoStart = true;
cfg.tagging.ollama.keepAlive = -1;

test("a model in /api/ps is reported as loaded", async () => {
  stub({ loaded: [MODEL] });
  try {
    const { models } = await detectModels([provider]);
    assert.equal(models.length, 1);
    assert.equal(models[0].isLoaded, true, "/api/tags lists downloads; /api/ps says what is in memory");
  } finally { globalThis.fetch = original; }
});


test("an unloaded model is preloaded with keep_alive and no prompt", async () => {
  const { calls, state } = stub();
  try {
    const result = await ensureModelLoaded(provider, MODEL);
    assert.equal(result.error, undefined);
    assert.equal(result.loaded, true);
    const loads = calls.filter((c) => c.url.endsWith("/api/generate"));
    assert.equal(loads.length, 1, "one load, not one per batch");
    assert.equal(loads[0].body.model, MODEL);
    assert.equal(loads[0].body.keep_alive, -1, "the preload keeps the model in memory");
    assert.ok(!("prompt" in loads[0].body), "no prompt: this loads the model, it does not generate");
    assert.deepEqual(state.loaded, [MODEL]);
  } finally { globalThis.fetch = original; }
});

test("a model already in /api/ps is not loaded again", async () => {
  const { calls } = stub({ loaded: [MODEL] });
  try {
    const result = await ensureModelLoaded(provider, MODEL);
    assert.equal(result.alreadyLoaded, true);
    assert.equal(calls.filter((c) => c.url.endsWith("/api/generate")).length, 0);
  } finally { globalThis.fetch = original; }
});

test("resolve preloads a downloaded model before the pass", async () => {
  const { calls } = stub();
  try {
    const result = await resolveTaggingModel(provider, MODEL);
    assert.equal(result.ok, true);
    assert.equal(result.loaded, true);
    assert.equal(calls.filter((c) => c.url.endsWith("/api/generate")).length, 1);
  } finally { globalThis.fetch = original; }
});

test("a configured bare id resolves against the tag Ollama created it with", async () => {
  // `ollama create <name>` is listed as `<name>:latest`, while a config names the
  // bare model (or carries an `@quantisation` suffix): without a canonical match
  // every freshly created model is refused as "not listed".
  stub({ tags: ["qwen2.5-7b-instruct-1m:latest"] });
  try {
    const bare = await resolveTaggingModel(provider, "qwen2.5-7b-instruct-1m");
    assert.equal(bare.ok, true, "the bare name matches the :latest tag");
    const suffixed = await resolveTaggingModel(provider, "qwen2.5-7b-instruct-1m@q4_k_m");
    assert.equal(suffixed.ok, true, "the suffix is stripped, then matched canonically");
    const missing = await resolveTaggingModel(provider, "qwen3:32b");
    assert.equal(missing.ok, false);
    assert.match(missing.error, /not listed/);
  } finally { globalThis.fetch = original; }
});

test("a model that is not pulled is refused with the pull command", async () => {
  stub({ tags: ["other-model:1b"] });
  try {
    const result = await ensureModelLoaded(provider, MODEL);
    assert.ok(result.error, "an unpulled model is a refusal, not a download");
    assert.match(result.error, /ollama pull qwen2\.5:7b/);
  } finally { globalThis.fetch = original; }
});

test("an unreachable Ollama with autoStart off warns instead of refusing", async () => {
  globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
  cfg.tagging.ollama.autoStart = false;
  try {
    const result = await resolveTaggingModel(provider, MODEL);
    assert.equal(result.ok, true, "unreachable is the first completion's failure to report");
    assert.match(result.warning, /autoStart is off|unreachable/i);
  } finally {
    cfg.tagging.ollama.autoStart = savedOllama.autoStart;
    cfg.tagging.ollama.keepAlive = savedOllama.keepAlive;
    globalThis.fetch = original;
  }
});


test("only a loopback Ollama is ever started", () => {
  assert.equal(isLocalUrl("http://127.0.0.1:11434"), true);
  assert.equal(isLocalUrl("http://localhost:11434"), true);
  assert.equal(isLocalUrl("http://192.168.1.20:11434"), false, "a peer's server cannot be started here");
});

test("an eject unloads with keep_alive 0 and no prompt", async () => {
  const { calls, state } = stub({ loaded: [MODEL] });
  try {
    const result = await ejectModels(provider, MODEL);
    assert.equal(result.ok, true);
    assert.deepEqual(result.unloaded, [MODEL]);
    const ejects = calls.filter((c) => c.url.endsWith("/api/generate"));
    assert.equal(ejects.length, 1, "one release, and no load");
    assert.equal(ejects[0].body.keep_alive, 0, "0 unloads now; -1 is what pinned it");
    assert.ok(!("prompt" in ejects[0].body), "no prompt: this releases, it does not generate");
    assert.deepEqual(state.loaded, []);
  } finally { globalThis.fetch = original; }
});

test("ejecting a model that is not loaded sends nothing", async () => {
  const { calls } = stub();
  try {
    const result = await ejectModels(provider, MODEL);
    assert.equal(result.ok, true);
    assert.equal(result.alreadyUnloaded, true, "it was not there: the outcome the button wanted");
    assert.equal(calls.filter((c) => c.url.endsWith("/api/generate")).length, 0);
  } finally { globalThis.fetch = original; }
});

test("an eject with no model releases everything /api/ps lists", async () => {
  const { state } = stub({ loaded: [MODEL, "other:1b"] });
  try {
    const result = await ejectModels(provider);
    assert.equal(result.ok, true);
    assert.deepEqual([...result.unloaded].sort(), ["other:1b", MODEL].sort());
    assert.deepEqual(state.loaded, []);
  } finally { globalThis.fetch = original; }
});

test("an unreachable Ollama is an eject error, not a silent success", async () => {
  globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
  try {
    const result = await ejectModels(provider, MODEL);
    assert.equal(result.ok, false);
    assert.match(result.error, /unreachable/i);
  } finally { globalThis.fetch = original; }
});

test("the after-task switch ejects only when the config asks", async () => {
  const { state } = stub({ loaded: [MODEL] });
  cfg.tagging.ollama.ejectAfterTask = false;
  try {
    assert.equal(await maybeEjectAfterTask(provider, MODEL), null, "off by default");
    cfg.tagging.ollama.ejectAfterTask = true;
    const result = await maybeEjectAfterTask(provider, MODEL);
    assert.equal(result.ejected, true);
    assert.deepEqual(state.loaded, [], "the pass left no model pinned");
    assert.equal(
      await maybeEjectAfterTask({ id: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" }, MODEL),
      null,
      "the key is Ollama's",
    );
  } finally {
    cfg.tagging.ollama.ejectAfterTask = savedOllama.ejectAfterTask;
    globalThis.fetch = original;
  }
});

test("an explicitly configured executable is used, and a missing one is not searched for", () => {
  const dir = mkdtempSync(join(tmpdir(), "skyhook-ollama-"));
  const fake = join(dir, "ollama.exe");
  writeFileSync(fake, "");
  try {
    assert.equal(resolveOllamaExe(fake), fake);
    assert.equal(resolveOllamaExe(join(dir, "not-there.exe")), null, "an explicit path is not a search order");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
