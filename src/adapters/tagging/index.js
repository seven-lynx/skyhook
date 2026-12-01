/**
 * tagging/index.js — optional LLM tagging stage.
 *
 * Two concerns:
 *   1. `detectModels(providers)` — probe the configured providers and return the
 *      union of available models (one dropdown in the GUI/TUI).
 *   2. `tag(items, opts)` — run each item through the chosen model using an
 *      editable prompt + controlled vocabulary, returning category/subcategory/
 *      tags.
 *
 * Providers are OpenAI-compatible endpoints, plus Ollama's native API (started
 * on demand and preloaded by `ollama.js`) and LM Studio's native REST API (for
 * full model management: list all downloaded models, load/unload a model
 * before tagging).
 */
import { readFileSync, existsSync } from "fs";
import { getConfig } from "../../config.js";
import {
  ensureOllamaRunning, isOllamaProvider, loadOllamaModel, ollamaLoadedModels,
  ollamaStatus, sameOllamaModel, unloadAllOllamaModels, unloadOllamaModel,
} from "./ollama.js";

const DETECT_TIMEOUT_MS = 10000;

/** Fetch with timeout. Returns null on timeout/failure so the caller can accumulate errors. */
async function fetchTimeout(url, opts = {}, timeoutMs = DETECT_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Probe a single provider and return { models, error }.
 * - ollama: GET /api/tags → { models: [{ name }] }, with `/api/ps` supplying
 *   which of them is actually loaded into memory right now.
 * - lmstudio (or any non-ollama with a localhost baseUrl): use native REST API
 *   GET /api/v1/models → { models: [{ key, display_name, loaded_instances }] }
 *   This lists ALL downloaded models, not just the loaded one.
 * - generic OpenAI: GET /v1/models → { data: [{ id }] }
 */
async function probeProvider(p) {
  if (p.id === "ollama") {
    const res = await fetchTimeout(`${p.baseUrl}/api/tags`);
    if (!res || !res.ok) return { models: [], error: `Ollama unreachable at ${p.baseUrl}` };
    try {
      const data = await res.json();
      // `/api/tags` is what is downloaded; `/api/ps` is what is in memory. A
      // failed `/api/ps` leaves the flag false — it does not fail the probe.
      const loaded = (await ollamaLoadedModels(p.baseUrl)) ?? [];
      const models = (data.models || []).map((m) => ({
        id: m.name, label: m.name, provider: p.id, baseUrl: p.baseUrl,
        apiKey: p.apiKey ?? null,
        isLoaded: loaded.some((n) => sameOllamaModel(n, m.name)),
        instanceId: null,
      }));
      return { models, error: null };
    } catch (e) {
      return { models: [], error: `Ollama response parse error: ${e.message}` };
    }
  }

  // LM Studio native API — strip trailing /v1 from baseUrl to hit native REST.
  const root = p.baseUrl.replace(/\/v1\/?$/, "");
  const nativeUrl = `${root}/api/v1/models`;
  const headers = {};
  if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;

  const res = await fetchTimeout(nativeUrl, { headers });
  if (res && res.ok) {
    try {
      const data = await res.json();
      const models = (data.models || []).map((m) => {
        const id = m.selected_variant || m.key;
        return {
          id, label: m.display_name || id, provider: p.id,
          baseUrl: p.baseUrl, apiKey: p.apiKey ?? null,
          isLoaded: Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0,
          instanceId: (Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0)
            ? m.loaded_instances[0].id : null,
        };
      });
      return { models, error: null };
    } catch (e) {
      return { models: [], error: `LM Studio response parse error: ${e.message}` };
    }
  }

  // Fallback to OpenAI-compatible /v1/models (currently loaded model only).
  const oaHeaders = {};
  if (p.apiKey) oaHeaders.Authorization = `Bearer ${p.apiKey}`;
  const oaRes = await fetchTimeout(`${p.baseUrl}/models`, { headers: oaHeaders });
  if (oaRes && oaRes.ok) {
    try {
      const data = await oaRes.json();
      const models = (data.data || []).map((m) => ({
        id: m.id, label: m.id, provider: p.id, baseUrl: p.baseUrl,
        apiKey: p.apiKey ?? null, isLoaded: true, instanceId: null,
      }));
      return { models, error: null };
    } catch (e) {
      return { models: [], error: `OpenAI response parse error: ${e.message}` };
    }
  }

  return { models: [], error: `Provider "${p.id}" unreachable at ${p.baseUrl}` };
}

export async function detectModels(providers = []) {
  const all = [];
  const errors = [];
  for (const p of providers) {
    if (!p?.baseUrl) continue;
    const { models, error } = await probeProvider(p);
    all.push(...models);
    if (error) errors.push(error);
  }
  return { models: all, errors: errors.length ? errors : null };
}

/**
 * `model@q4_k_m` → `model`: the base id is what a provider lists and what a
 * preload or an unload names. `indexOf`/`slice`, not `/@.*$/` — a `.*` replace on
 * a caller-supplied string is a polynomial-regex alert (the same reason
 * `src/core/remote.js:66-71` loops instead of matching).
 */
function baseModelId(model) {
  const id = String(model ?? "").trim();
  const at = id.indexOf("@");
  return at === -1 ? id : id.slice(0, at);
}

/**
 * LM Studio's native model list, or why it could not be read.
 *
 * `unsupported` separates "there is no native API here" (a plain OpenAI-compatible
 * endpoint, which loads and releases on its own) from "the server is not answering".
 */
async function lmStudioModels(provider) {
  const root = provider.baseUrl.replace(/\/v1\/?$/, "");
  const headers = {};
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  const res = await fetchTimeout(`${root}/api/v1/models`, { headers });
  if (!res) return { root, error: `Could not reach "${provider.id}" at ${root}` };
  if (!res.ok) {
    return {
      root,
      unsupported: true,
      error: `"${provider.id}" has no model-unload API — it releases models on its own`,
    };
  }
  let data;
  try { data = await res.json(); } catch (e) {
    return { root, error: `LM Studio response parse error: ${e.message}` };
  }
  return { root, headers, models: data.models || [] };
}

/**
 * Unload LM Studio instances through `POST /api/v1/models/unload`.
 *
 * `modelId` limits it to one model's instances; omitted, every loaded instance
 * goes (the eject path). The load path treats this as best effort — it never
 * checks the result — while eject reports what refused and why.
 *
 * @returns {{ unloaded: string[], error?: string }} the instance ids that went away
 */
async function unloadLmStudioModels(root, headers, models, modelId = null) {
  const unloaded = [];
  const errors = [];
  const wanted = modelId === null ? null : baseModelId(modelId);
  for (const m of models) {
    // A configured id may carry a quantisation suffix (`model@q4_k_m`) while the
    // provider lists the base key, so the suffix is ignored on both sides.
    const isTarget = modelId === null || m.key === modelId || m.selected_variant === modelId
      || baseModelId(m.key) === wanted;
    if (!isTarget || !Array.isArray(m.loaded_instances)) continue;
    for (const inst of m.loaded_instances) {
      try {
        const res = await fetch(`${root}/api/v1/models/unload`, {
          method: "POST",
          headers,
          body: JSON.stringify({ instance_id: inst.id }),
        });
        if (res && res.ok) unloaded.push(inst.id);
        else if (modelId !== null) errors.push(`LM Studio refused to unload ${inst.id}${res ? ` (HTTP ${res.status})` : ""}`);
      } catch { /* best effort: the load path has always ignored this */ }
    }
  }
  return { unloaded, error: errors.length ? errors.join("; ") : null };
}

/**
 * Where the active provider stands: whether it answers, its version, and which
 * models are loaded right now. This is what the GUI's status indicator reads.
 *
 * Never starts or loads anything — a status poll must not spawn a server.
 * `probed` lets a caller that already ran `detectModels` avoid a second probe.
 *
 * @returns {{ provider, baseUrl, reachable, version, loaded: string[], error }}
 */
export async function taggingStatus(provider, probed = null) {
  if (!provider?.baseUrl) {
    return {
      provider: provider?.id ?? null, baseUrl: null, reachable: false,
      version: null, loaded: [], error: "no tagging provider configured",
    };
  }
  if (isOllamaProvider(provider)) return ollamaStatus(provider);

  const { models, errors } = probed ?? await detectModels([provider]);
  return {
    provider: provider.id ?? null,
    baseUrl: provider.baseUrl ?? null,
    // Answering is not the same as having models: an empty list is a provider
    // that is up with nothing downloaded, which the GUI words differently.
    reachable: !(errors && errors.length),
    version: null,
    loaded: models.filter((m) => m.isLoaded).map((m) => m.id),
    error: (errors && errors[0]) || null,
  };
}

/**
 * Ensure a specific model is loaded and ready to tag.
 *
 * Ollama: start a local `ollama serve` when it is down (`ensureOllamaRunning`),
 * then preload the model with `keep_alive` and no prompt. A model that is not
 * pulled is refused with the `ollama pull` command.
 *
 * LM Studio (any provider with the native REST API):
 *   1. Check current state via GET /api/v1/models
 *   2. If the requested model is already loaded → no-op
 *   3. If a different model is loaded → unload it first
 *   4. Load the requested model via POST /api/v1/models/load
 *
 * A plain OpenAI-compatible endpoint loads on demand, so this is a no-op there.
 *
 * @returns {{ alreadyLoaded, loaded, loadTimeSeconds?, error? }}
 */
export async function ensureModelLoaded(provider, modelId) {
  if (!provider?.baseUrl || !modelId) {
    return { error: "provider and modelId are required" };
  }
  if (isOllamaProvider(provider)) {
    const server = await ensureOllamaRunning(provider);
    if (server.error) return { error: server.error };
    return loadOllamaModel(provider, modelId);
  }
  const root = provider.baseUrl.replace(/\/v1\/?$/, "");
  const authHeaders = { "Content-Type": "application/json" };
  if (provider.apiKey) authHeaders.Authorization = `Bearer ${provider.apiKey}`;

  // Only LM Studio native API supports model load/unload at runtime.
  const listUrl = `${root}/api/v1/models`;
  const listHeaders = {};
  if (provider.apiKey) listHeaders.Authorization = `Bearer ${provider.apiKey}`;
  const res = await fetchTimeout(listUrl, { headers: listHeaders });
  if (!res || !res.ok) {
    return { error: `Cannot reach LM Studio at ${root}` };
  }

  let data;
  try { data = await res.json(); } catch (e) {
    return { error: `LM Studio response parse error: ${e.message}` };
  }

  const models = data.models || [];
  const match = models.find((m) => m.key === modelId || m.selected_variant === modelId);

  if (match && Array.isArray(match.loaded_instances) && match.loaded_instances.length > 0) {
    // Already loaded — nothing to do.
    return { alreadyLoaded: true, instanceId: match.loaded_instances[0].id };
  }

  // Unload any currently loaded model(s) — the same helper the eject path uses,
  // so a load and an eject can never disagree about what an instance id is.
  await unloadLmStudioModels(root, authHeaders, models);

  // Load the requested model.
  const loadUrl = `${root}/api/v1/models/load`;
  const loadRes = await fetchTimeout(loadUrl + "?_=" + Date.now(), {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ model: modelId }),
  }, 120000); // model loading can take a while
  if (!loadRes || !loadRes.ok) {
    const body = loadRes ? await loadRes.text().catch(() => "") : "";
    return { error: `Failed to load model "${modelId}": ${loadRes ? loadRes.status : "timeout"} ${body.slice(0, 200)}` };
  }
  try {
    const loadData = await loadRes.json();
    return { loaded: true, instanceId: loadData.instance_id, loadTimeSeconds: loadData.load_time_seconds };
  } catch (e) {
    return { loaded: true, error: `Load succeeded but response parse failed: ${e.message}` };
  }
}

/**
 * Resolve the id a tag pass is about to send against what the provider lists,
 * load it when the provider can (LM Studio's native REST and Ollama both do; a
 * plain OpenAI endpoint loads on demand), and refuse — naming the ids it does
 * list — when the model is simply not there.
 *
 * A local Ollama that is not running is started first: `resolveTaggingModel` is
 * what every user-started tag path goes through, so this is where "start it if
 * it isn't running" belongs. A remote base URL is never started.
 *
 * A configured id may carry a quantisation suffix (`model@q4_k_m`): the base id
 * is what the provider lists, the suffix is what the inference server wants.
 *
 * @returns {{ ok: true, model: string, loaded?: boolean, warning?: string }
 *         | { ok: false, error: string, listed: string[] }}
 */
export async function resolveTaggingModel(provider, modelId) {
  const wanted = String(modelId ?? "").trim();
  if (!wanted) return { ok: false, error: "no tagging model is configured (tagging.model)", listed: [] };
  const base = baseModelId(wanted);

  let startError = null;
  if (isOllamaProvider(provider)) {
    const server = await ensureOllamaRunning(provider);
    if (!server.reachable) startError = server.error;
  }

  const { models, errors } = await detectModels([provider]);
  const listed = models.map((m) => m.id);
  // Nothing to resolve against: an unreachable endpoint is the first
  // completion's failure to report, not a refusal here.
  if (listed.length === 0) {
    return {
      ok: true,
      model: wanted,
      warning: startError || (errors && errors[0]) || `provider "${provider?.id}" lists no models`,
    };
  }

  const hit = models.find((m) => m.id === base)
    || models.find((m) => m.id === wanted)
    || models.find((m) => String(m.id).startsWith(`${base}@`))
    // Ollama lists the tag a model was created with (`name:latest`) while a config
    // names the bare model, so compare canonically — the same rule the preload and
    // unload paths already use (sameOllamaModel).
    || (isOllamaProvider(provider) ? models.find((m) => sameOllamaModel(m.id, base)) : undefined);
  if (!hit) {
    return {
      ok: false,
      error: `model "${wanted}" is not listed by "${provider?.id}"; it has: ${listed.join(", ")}`,
      listed,
    };
  }
  if (hit.isLoaded) return { ok: true, model: wanted, loaded: true };

  const load = await ensureModelLoaded(provider, hit.id);
  if (load?.error) {
    // Being listed is enough for a provider that loads on demand, so this is a
    // warning: the pass proceeds and the first completion says what broke.
    return { ok: true, model: wanted, warning: `could not preload "${hit.id}": ${load.error}` };
  }
  return { ok: true, model: wanted, loaded: true, loadTimeSeconds: load?.loadTimeSeconds };
}

/**
 * Release one model from memory — the counterpart to `ensureModelLoaded`.
 *
 * Ollama: `keep_alive: 0` with no prompt (`unloadOllamaModel`). LM Studio: every
 * loaded instance of that model through the native REST API. A plain
 * OpenAI-compatible endpoint releases on its own, so it answers `unsupported`.
 *
 * A model that is not loaded is `alreadyUnloaded`, not an error: an eject is
 * something a person clicks, and "it was not there" is the outcome they wanted.
 *
 * @returns {{ alreadyUnloaded?, unloaded?, model?, instances?, unsupported?, error? }}
 */
export async function unloadModel(provider, modelId) {
  if (!provider?.baseUrl) return { error: "provider is required" };
  if (isOllamaProvider(provider)) {
    const want = baseModelId(modelId);
    if (!want) return { error: "no model to unload" };
    return unloadOllamaModel(provider, want);
  }

  const state = await lmStudioModels(provider);
  if (state.error) return { error: state.error, unsupported: state.unsupported };
  const match = state.models.find((m) => m.key === modelId || m.selected_variant === modelId
    || baseModelId(m.key) === baseModelId(modelId));
  if (!Array.isArray(match?.loaded_instances) || match.loaded_instances.length === 0) {
    return { alreadyUnloaded: true, model: modelId };
  }
  const { unloaded, error } = await unloadLmStudioModels(state.root, state.headers, state.models, modelId);
  if (error) return { error, unloaded };
  return { unloaded: unloaded.length > 0, model: modelId, instances: unloaded };
}

/**
 * Eject: release a specific model, or everything the provider has loaded when no
 * model is named. This is what `POST /api/tagging/models/unload` and the GUI's
 * **Eject** button call.
 *
 * @returns {{ ok: boolean, provider, model, unloaded: string[],
 *             alreadyUnloaded?: boolean, unsupported?: boolean, error?: string }}
 */
export async function ejectModels(provider, modelId = null) {
  const wanted = String(modelId ?? "").trim() || null;
  if (!provider?.baseUrl) {
    return { ok: false, provider: null, model: wanted, unloaded: [], error: "no tagging provider is configured" };
  }

  if (isOllamaProvider(provider)) {
    const result = wanted
      ? await unloadOllamaModel(provider, baseModelId(wanted))
      : await unloadAllOllamaModels(provider);
    if (result.error) {
      return { ok: false, provider: provider.id, model: wanted, unloaded: [], error: result.error };
    }
    // A single unload answers a boolean, the sweep answers the names it released.
    const names = Array.isArray(result.unloaded)
      ? result.unloaded
      : (result.unloaded && wanted ? [wanted] : []);
    return {
      ok: true, provider: provider.id, model: wanted,
      unloaded: names, alreadyUnloaded: !!result.alreadyUnloaded,
    };
  }

  const state = await lmStudioModels(provider);
  if (state.error) {
    return {
      ok: false, provider: provider.id, model: wanted, unloaded: [],
      error: state.error, unsupported: !!state.unsupported,
    };
  }
  const { unloaded, error } = await unloadLmStudioModels(state.root, state.headers, state.models, wanted);
  if (error) return { ok: false, provider: provider.id, model: wanted, unloaded, error };
  return {
    ok: true, provider: provider.id, model: wanted,
    unloaded, alreadyUnloaded: unloaded.length === 0,
  };
}

/**
 * The `tagging.ollama.ejectAfterTask` switch: release the model a pass just used
 * so a `keepAlive: -1` preload does not pin it until the next reboot.
 *
 * Ollama only, read at call time. The key sits under `tagging.ollama` because
 * that is the provider Skyhook asks to hold a model; an LM Studio user unloads
 * from LM Studio or owns the model deliberately.
 *
 * @returns {Promise<null | { ejected: true, unloaded: string[], alreadyUnloaded?: boolean }
 *          | { error: string }>} null when the switch is off or the provider is not Ollama
 */
export async function maybeEjectAfterTask(provider, model = null) {
  if (!isOllamaProvider(provider)) return null;
  const cfg = getConfig().tagging?.ollama ?? {};
  if (cfg.ejectAfterTask !== true) return null;
  const result = await ejectModels(provider, model);
  if (!result.ok) return { error: result.error };
  return { ejected: true, unloaded: result.unloaded, alreadyUnloaded: !!result.alreadyUnloaded };
}

export function loadText(file) {
  if (!file || !existsSync(file)) return null;
  return readFileSync(file, "utf8");
}

export function buildPrompt(template, item, vocab = {}) {
  const categories = (vocab.categories ?? [])
    .map((c) => (c.label ? `${c.id} (${c.label})` : c.id))
    .join(", ");
  const tags = (vocab.tags ?? []).join(", ");
  return String(template)
    .replaceAll("{title}", item.title ?? "")
    .replaceAll("{description}", item.description ?? "")
    .replaceAll("{url}", item.url ?? "")
    .replaceAll("{categories}", categories)
    .replaceAll("{tags}", tags);
}

function extractJson(text) {
  const t = String(text ?? "").trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : t;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON object in model output");
  return body.slice(start, end + 1);
}

/**
 * @param {Array<object>} items  canonical rows (url/title/description/…)
 * @param {{ provider, model, prompt, vocab, temperature }} opts
 * @returns {Promise<Array<object>>} items with category/subcategory/tags attached
 */
export async function tag(items, { provider, model, prompt, vocab = {}, temperature = 0 }) {
  if (!provider?.baseUrl || !model) throw new Error("tag() needs a provider.baseUrl and a model");
  const isOllama = provider.id === "ollama" || provider.provider === "ollama";
  const chatUrl = isOllama
    ? `${provider.baseUrl}/api/chat`
    : `${provider.baseUrl}/chat/completions`;

  const out = [];
  for (const item of items) {
    const content = buildPrompt(prompt, item, vocab);
    try {
      const headers = { "Content-Type": "application/json" };
      if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
      const payload = isOllama
        ? { model, messages: [{ role: "user", content }], stream: false, format: "json", options: { temperature } }
        : { model, messages: [{ role: "user", content }], temperature };
      const res = await fetch(chatUrl, { method: "POST", headers, body: JSON.stringify(payload) });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const data = await res.json();
      const text = isOllama ? data?.message?.content : data?.choices?.[0]?.message?.content;
      const parsed = JSON.parse(extractJson(text));
      out.push({
        ...item,
        category: parsed.category ?? null,
        subcategory: parsed.subcategory ?? null,
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      });
    } catch (e) {
      out.push({ ...item, category: null, subcategory: null, tags: [], _tagError: e.message });
    }
  }
  return out;
}
