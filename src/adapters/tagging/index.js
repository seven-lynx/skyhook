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
import {
  ensureOllamaRunning, isOllamaProvider, loadOllamaModel, ollamaLoadedModels,
  ollamaStatus, sameOllamaModel,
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

  // Unload any currently loaded model(s).
  for (const m of models) {
    if (Array.isArray(m.loaded_instances)) {
      for (const inst of m.loaded_instances) {
        const unloadUrl = `${root}/api/v1/models/unload`;
        try {
          await fetch(unloadUrl, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ instance_id: inst.id }),
          });
        } catch { /* best effort */ }
      }
    }
  }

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
  const base = wanted.replace(/@.*$/, "");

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
    || models.find((m) => String(m.id).startsWith(`${base}@`));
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
