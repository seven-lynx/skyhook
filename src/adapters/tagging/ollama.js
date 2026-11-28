/**
 * ollama.js — the Ollama provider's lifecycle.
 *
 * Ollama is the default local provider, and it is NOT assumed to be running.
 * `ensureOllamaRunning` starts `ollama serve` when a user-started LLM task finds
 * it down, waits for `GET /api/version` to answer, and leaves the server up:
 * unlike FlareSolverr (`core/cloudflare.js`), the model server outlives the run.
 *
 * Only a **loopback** base URL is ever started. A Pi pointed at the PC's Ollama
 * (`docs/multi-node.md`) must never spawn a local one — the URL may be remote,
 * and the `tagging.ollama` block is the switch (`autoStart: false`).
 *
 * The model itself is preloaded through `POST /api/generate` with `keep_alive`
 * and no prompt, which loads it without generating, and a model that is not
 * pulled is refused with the `ollama pull` command rather than downloaded here.
 *
 * Nothing here loads a model on its own: a probe is a GET, and the only requests
 * that touch memory are `loadOllamaModel` and `unloadOllamaModel`, both of which
 * a user action has to reach first.
 */
import { spawn, spawnSync } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import { getConfig } from "../../config.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const PROBE_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 20000;
const LOAD_TIMEOUT_MS = 180000;
const UNLOAD_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 750;

let _starting = null; // in-flight server start, deduped like `cloudflare.js:72`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch with timeout. Returns null on timeout/failure so the caller can report it. */
async function fetchTimeout(url, opts = {}, timeoutMs = PROBE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** The `tagging.ollama` block from config (read at call time, never cached here). */
function ollamaConfig() {
  return getConfig().tagging?.ollama ?? {};
}

/** A provider object, a detected model (`provider: "ollama"`), or a bare base URL. */
function baseUrlOf(provider) {
  const raw = typeof provider === "string" ? provider : provider?.baseUrl;
  // A loop, not `/\/+$/`: a `+` replace on a caller-supplied string is a
  // polynomial-regex alert (the shape `src/core/remote.js:66-71` uses).
  let trimmed = String(raw || DEFAULT_BASE_URL).trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  return trimmed || DEFAULT_BASE_URL;
}

/** True for a provider whose id is ollama, or a detected model that carries it. */
export function isOllamaProvider(provider) {
  if (!provider) return false;
  return (provider.id ?? provider.provider) === "ollama";
}

/** Loopback only: a peer's server cannot be started from here. */
export function isLocalUrl(url) {
  try {
    const host = new URL(String(url)).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Where the `ollama` executable is: the configured path, a known install
 * location, then PATH through an explicit `where.exe`/`which` — never a shell.
 */
export function resolveOllamaExe(configured = null) {
  const candidates = [];
  if (configured) {
    candidates.push(configured);
  } else {
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"));
    }
    if (process.platform === "darwin") {
      candidates.push("/Applications/Ollama.app/Contents/Resources/ollama");
    }
    candidates.push("/usr/local/bin/ollama", "/opt/homebrew/bin/ollama", "/usr/bin/ollama");
  }
  for (const c of candidates) if (existsSync(c)) return c;
  if (configured) return null; // an explicit path that is not there is not a search order

  try {
    const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["ollama"], {
      encoding: "utf8", windowsHide: true, timeout: PROBE_TIMEOUT_MS,
    });
    const first = String(probe.stdout ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  } catch { /* the PATH probe is best effort */ }
  return null;
}

/** `GET /api/version` → the server's version, or null when it is not answering. */
export async function ollamaVersion(provider) {
  const res = await fetchTimeout(`${baseUrlOf(provider)}/api/version`);
  if (!res || !res.ok) return null;
  try {
    const data = await res.json();
    return data?.version ?? "unknown";
  } catch {
    return null;
  }
}

/** `GET /api/ps` → the names loaded now, or null when the server is not answering. */
export async function ollamaLoadedModels(provider) {
  const res = await fetchTimeout(`${baseUrlOf(provider)}/api/ps`);
  if (!res || !res.ok) return null;
  try {
    const data = await res.json();
    return (data?.models ?? []).map((m) => m?.name ?? m?.model).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * What is answering, and what it has loaded — the status indicator's source.
 * Never starts anything: a GET or a status poll must not spawn a server.
 */
export async function ollamaStatus(provider) {
  const baseUrl = baseUrlOf(provider);
  const [version, loaded] = await Promise.all([ollamaVersion(baseUrl), ollamaLoadedModels(baseUrl)]);
  return {
    provider: "ollama",
    baseUrl,
    reachable: version !== null,
    version,
    loaded: loaded ?? [],
    error: version === null ? `Ollama unreachable at ${baseUrl}` : null,
  };
}


/**
 * Ensure a local Ollama is answering, starting `ollama serve` when it is not.
 *
 * Returns `{ started, reachable, version, error }`. The spawned server is
 * detached and never killed by Skyhook: it is the user's model server, and the
 * next run reuses it.
 */
export async function ensureOllamaRunning(provider, opts = {}) {
  const baseUrl = baseUrlOf(provider);
  const current = await ollamaVersion(baseUrl);
  if (current) return { started: false, reachable: true, version: current, error: null };

  const cfg = ollamaConfig();
  if (cfg.autoStart === false) {
    return {
      started: false, reachable: false, version: null,
      error: `Ollama unreachable at ${baseUrl} (tagging.ollama.autoStart is off)`,
    };
  }
  if (!isLocalUrl(baseUrl)) {
    return {
      started: false, reachable: false, version: null,
      error: `Ollama unreachable at ${baseUrl} (only a local server is started for you)`,
    };
  }

  if (_starting) return _starting;
  _starting = (async () => {
    const exe = resolveOllamaExe(cfg.exePath ?? null);
    if (!exe) {
      return {
        started: false, reachable: false, version: null,
        error: "Ollama is not installed or not on PATH — set tagging.ollama.exePath, or start it yourself",
      };
    }
    try {
      const child = spawn(exe, ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => {}); // a spawn failure surfaces as the readiness timeout below
      child.unref();               // the server outlives this process on purpose
    } catch (err) {
      return {
        started: false, reachable: false, version: null,
        error: `could not start Ollama (${exe}): ${err.message}`,
      };
    }

    const timeoutMs = Math.max(1000, Number(opts.timeoutMs ?? cfg.startTimeoutMs) || START_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      const version = await ollamaVersion(baseUrl);
      if (version) return { started: true, reachable: true, version, error: null };
    }
    return {
      started: false, reachable: false, version: null,
      error: `Ollama did not answer at ${baseUrl} within ${Math.round(timeoutMs / 1000)}s of starting ${exe}`,
    };
  })();
  try {
    return await _starting;
  } finally {
    _starting = null;
  }
}

/** `llama3.1` and `llama3.1:latest` are the same model to Ollama. */
function canonicalName(name) {
  const s = String(name ?? "").trim();
  return s.includes(":") ? s : `${s}:latest`;
}

export function sameOllamaModel(a, b) {
  return canonicalName(a) === canonicalName(b);
}

/**
 * Load a model into memory without generating: `POST /api/generate` with
 * `keep_alive` and no `prompt`. Already-loaded is a no-op.
 *
 * A model that is not pulled is refused with the `ollama pull` command — never
 * downloaded from a request a browser is waiting on.
 *
 * @returns {{ alreadyLoaded?: true, loaded?: true, loadTimeSeconds?: number, error?: string }}
 */
export async function loadOllamaModel(provider, model, opts = {}) {
  const baseUrl = baseUrlOf(provider);
  const want = String(model ?? "").trim();
  if (!want) return { error: "no model to load" };

  const listed = await ollamaLoadedModels(baseUrl);
  if (listed === null) return { error: `Ollama unreachable at ${baseUrl}` };
  if (listed.some((n) => sameOllamaModel(n, want))) {
    return { alreadyLoaded: true, loadedModels: listed };
  }

  const cfg = ollamaConfig();
  const keepAlive = opts.keepAlive ?? cfg.keepAlive ?? -1;
  const startedAt = Date.now();
  const res = await fetchTimeout(`${baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: want, keep_alive: keepAlive, stream: false }),
  }, Math.max(1000, Number(opts.timeoutMs) || LOAD_TIMEOUT_MS));

  if (!res) {
    return { error: `Ollama at ${baseUrl} did not answer the load request in time` };
  }
  if (res.status === 404) {
    const body = await res.text().catch(() => "");
    const detail = body ? ` (${body.slice(0, 120)})` : "";
    return { error: `model "${want}" is not available in Ollama — pull it first: ollama pull ${want}${detail}` };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { error: `failed to load "${want}" in Ollama: HTTP ${res.status} ${body.slice(0, 200)}` };
  }

  let data = null;
  try { data = await res.json(); } catch { /* the load still happened */ }
  const confirmed = await ollamaLoadedModels(baseUrl);
  const fromServer = Number(data?.load_duration) > 0
    ? Math.round((Number(data.load_duration) / 1e9) * 10) / 10
    : null;
  return {
    loaded: true,
    model: want,
    loadTimeSeconds: fromServer ?? Math.round((Date.now() - startedAt) / 100) / 10,
    loadedModels: confirmed ?? null,
  };
}

/**
 * Release a model: `POST /api/generate` with `keep_alive: 0` and no `prompt`,
 * which unloads instead of generating. A model that is not in `/api/ps` is
 * already unloaded, so this answers without a request.
 *
 * This is the counterpart to `loadOllamaModel` and the fix for a preload that
 * asked for `keep_alive: -1`: the model stays resident until something says
 * otherwise, and this is that something.
 *
 * @returns {{ alreadyUnloaded?: true, unloaded?: true, loadedModels?: string[],
 *             stillLoaded?: string[], error?: string }}
 */
export async function unloadOllamaModel(provider, model, opts = {}) {
  const baseUrl = baseUrlOf(provider);
  const want = String(model ?? "").trim();
  if (!want) return { error: "no model to unload" };

  const listed = await ollamaLoadedModels(baseUrl);
  if (listed === null) return { error: `Ollama unreachable at ${baseUrl}` };
  if (!listed.some((n) => sameOllamaModel(n, want))) {
    return { alreadyUnloaded: true, loadedModels: listed };
  }

  const res = await fetchTimeout(`${baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: want, keep_alive: 0, stream: false }),
  }, Math.max(1000, Number(opts.timeoutMs) || UNLOAD_TIMEOUT_MS));

  if (!res) {
    return { error: `Ollama at ${baseUrl} did not answer the unload request in time` };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { error: `failed to unload "${want}" in Ollama: HTTP ${res.status} ${body.slice(0, 200)}` };
  }

  // `/api/ps` is the confirmation, not the request's status: the unload is
  // asynchronous inside Ollama, so read back what is actually in memory.
  const confirmed = await ollamaLoadedModels(baseUrl);
  const stillLoaded = confirmed ? confirmed.filter((n) => sameOllamaModel(n, want)) : [];
  return {
    unloaded: stillLoaded.length === 0,
    model: want,
    loadedModels: confirmed ?? null,
    stillLoaded,
  };
}

/**
 * Release every model `/api/ps` lists — what the GUI's **Eject** button does
 * when no particular model is selected.
 *
 * One model failing does not stop the rest: the errors are collected so the
 * caller can report them, and `unloaded` only names the ones that went away.
 */
export async function unloadAllOllamaModels(provider) {
  const baseUrl = baseUrlOf(provider);
  const listed = await ollamaLoadedModels(baseUrl);
  if (listed === null) return { unloaded: [], error: `Ollama unreachable at ${baseUrl}` };
  if (listed.length === 0) return { unloaded: [], alreadyUnloaded: true, loadedModels: [] };

  const unloaded = [];
  const errors = [];
  for (const name of listed) {
    const result = await unloadOllamaModel(provider, name);
    if (result.error) errors.push(result.error);
    else if (result.unloaded) unloaded.push(name);
  }
  const confirmed = await ollamaLoadedModels(baseUrl);
  return {
    unloaded,
    loadedModels: confirmed ?? null,
    error: errors.length ? errors.join("; ") : null,
  };
}
