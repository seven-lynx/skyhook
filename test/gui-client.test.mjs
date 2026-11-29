/**
 * gui-client.test.mjs — the first test of the browser's own request path.
 *
 * The GUI had no test at all, which is why #70 was found by reading instead of by
 * running: `api()` capped every request at 15 s while the server allows a model load
 * 180 s, so the browser gave up on a load that then finished, and **Run task** —
 * which awaits the load — never started. The request seam now lives in
 * `src/gui/api-client.js`, a plain ES module the page loads the same way it loads
 * `app.js`, so the ceiling and its message are observable here with a stubbed
 * `fetch` and Node's fake clock.
 *
 * What this file cannot see: a real browser, a real model server, or whether
 * `app.js` still parses. The wiring at the load call site is asserted as text for
 * that reason, and each text assertion is written to be able to fail.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

import {
  DEFAULT_TIMEOUT_MS,
  MODEL_LOAD_TIMEOUT_MS,
  fmtTimeout,
  request,
} from "../src/gui/api-client.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const guiApp = join(root, "src", "gui", "app.js");
const guiClient = join(root, "src", "gui", "api-client.js");

/** A `fetch` that never answers and rejects the moment its signal aborts. */
function hanging(_url, opts) {
  return new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      reject(err);
    });
  });
}

test("the default ceiling aborts a hanging request and names the wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = request({ method: "GET", url: "http://gui.test/api/health", fetchImpl: hanging });
  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await assert.rejects(pending, /Request timed out \(15s\)/);
});

test("a model load outlives the default ceiling, and still ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = request({
    method: "POST",
    url: "http://gui.test/api/tagging/models/load",
    body: { model: "llama3" },
    timeoutMs: MODEL_LOAD_TIMEOUT_MS,
    fetchImpl: hanging,
  });
  let settled = null;
  pending.catch((err) => { settled = err.message; });

  t.mock.timers.tick(DEFAULT_TIMEOUT_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, null, "a load must not abort at the 15 s every other route gets");

  t.mock.timers.tick(MODEL_LOAD_TIMEOUT_MS - DEFAULT_TIMEOUT_MS);
  await assert.rejects(pending, /Request timed out \(180s\)/);
});

test("the ceiling in the message is the ceiling that was used", () => {
  assert.equal(fmtTimeout(15000), "15s");
  assert.equal(fmtTimeout(180000), "180s");
  assert.equal(fmtTimeout(250), "250ms");
  assert.equal(DEFAULT_TIMEOUT_MS, 15000);
  assert.ok(MODEL_LOAD_TIMEOUT_MS > DEFAULT_TIMEOUT_MS);
});

test("the GUI's load ceiling is never below the server's own", () => {
  const ollama = readFileSync(join(root, "src", "adapters", "tagging", "ollama.js"), "utf8");
  const index = readFileSync(join(root, "src", "adapters", "tagging", "index.js"), "utf8");

  const ollamaLoad = Number((ollama.match(/LOAD_TIMEOUT_MS\s*=\s*(\d+)/) || [])[1]);
  assert.ok(ollamaLoad > 0, "ollama.js still declares LOAD_TIMEOUT_MS");
  const lmStudioLoad = Number(
    (index.match(/const loadRes = await fetchTimeout\([\s\S]{0,400}?\}, (\d+)\)/) || [])[1],
  );
  assert.ok(lmStudioLoad > 0, "index.js still passes a ceiling to the LM Studio load");

  assert.ok(MODEL_LOAD_TIMEOUT_MS >= ollamaLoad,
    `the GUI would abort before Ollama's ${ollamaLoad} ms load finishes`);
  assert.ok(MODEL_LOAD_TIMEOUT_MS >= lmStudioLoad,
    `the GUI would abort before LM Studio's ${lmStudioLoad} ms load finishes`);
});

test("the load call is the one route that raises the ceiling", () => {
  const app = readFileSync(guiApp, "utf8");

  const loadCalls = [...app.matchAll(/post\("\/api\/tagging\/models\/load"[\s\S]{0,160}?\)/g)];
  assert.equal(loadCalls.length, 1, "loadSelectedModel must be the only load caller");
  assert.ok(loadCalls[0][0].includes("MODEL_LOAD_TIMEOUT_MS"),
    "the load call must pass the model ceiling, or the 15 s default applies again");
  assert.equal(app.includes("REQUEST_TIMEOUT_MS"), false,
    "the cap belongs to api-client.js now; a second one here would drift");

  // Run task awaits the load, so it inherits the raised ceiling — the half of #70
  // that made the task never start.
  assert.match(app, /async function runTask\(\)[\s\S]{0,900}?await loadSelectedModel\(\)/,
    "runTask must still go through loadSelectedModel rather than posting the run itself");
});

test("the request module holds no DOM, so the test can import it", () => {
  const code = readFileSync(guiClient, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  assert.equal(/\b(document|window)\b/.test(code), false,
    "api-client.js must not touch document or window — that is what makes it importable");
});

test("a POST carries the desktop token and an HTTP error keeps the server's words", async () => {
  const seen = [];
  const reply = (status, payload) => (_url, opts) => {
    seen.push(opts);
    return Promise.resolve({
      ok: status < 400,
      status,
      statusText: status === 200 ? "OK" : "Forbidden",
      text: async () => JSON.stringify(payload),
    });
  };

  const ok = await request({
    method: "POST", url: "http://gui.test/api/x", body: { a: 1 }, token: "t0k",
    fetchImpl: reply(200, { ok: true }),
  });
  assert.deepEqual(ok, { ok: true });
  assert.equal(seen[0].headers.Authorization, "Bearer t0k");

  const read = await request({
    method: "GET", url: "http://gui.test/api/x", token: "t0k",
    fetchImpl: reply(200, { models: [] }),
  });
  assert.deepEqual(read, { models: [] });
  assert.equal(seen[1].headers, undefined, "a GET sends no header at all");

  await assert.rejects(
    request({
      method: "POST", url: "http://gui.test/api/x", body: {},
      fetchImpl: reply(403, { error: "bad token" }),
    }),
    /bad token/,
    "a refused request reports the server's reason, not the status line",
  );
});
