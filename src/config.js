/**
 * config.js — single config loader for Skyhook.
 *
 * Reads a `skyhook.config.json` (from the working directory or an explicit
 * path) and merges it over built-in defaults. Relative paths are resolved
 * against the working directory. `.env` is loaded for storage credentials and
 * content API keys.
 */
import { readFileSync, existsSync } from "fs";
import { dirname, resolve, join, isAbsolute } from "path";
import { fileURLToPath } from "url";
import { config as dotenvConfig } from "dotenv";

const __dirname = dirname(fileURLToPath(import.meta.url));

dotenvConfig({ quiet: true }); // cwd/.env
dotenvConfig({ path: resolve(__dirname, "../.env"), quiet: true }); // package .env (fallback)

const DEFAULTS = {
  name: "skyhook",
  userAgent: "Skyhook/1.0 (+https://github.com/seven-lynx/skyhook)",
  dataDir: ".skyhook",
  seedersDir: "seeders",
  categoriesFile: "config/categories.json",
  manifestFile: ".skyhook/seeders-manifest.json",
  descriptionsFile: ".skyhook/seeders-descriptions.json",
  stateDb: ".skyhook/seeder-state.db",
  logDir: ".skyhook/logs",
  stagedDir: ".skyhook/staged",
  settingsFile: ".skyhook/settings.json",
  node: { id: "local", allowRemote: false },
  remote: { token: null, peers: [] },
  flaresolverr: {
    enabled: false,
    exePath: null,   // absolute path to the FlareSolverr executable (spawned on demand)
    url: null,       // optional override; default http://127.0.0.1:{port}
    port: 8191,
    maxTimeout: 60000,
  },
  storage: {
    provider: "stage",
    schemaFile: "config/schema.json",
    url: null,
    serviceRoleKey: null,
    dbFile: null,
    connectionString: null,
  },
  tagging: {
    enabled: false,
    // The order is the default: the first provider is the active platform until
    // `.skyhook/settings.json` says otherwise, and Ollama is the one Skyhook can
    // start and preload for you. A user's list replaces this one wholesale
    // (`deepMerge`), so a config naming only LM Studio keeps only LM Studio.
    providers: [
      { id: "ollama", baseUrl: "http://127.0.0.1:11434" },
      { id: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" },
    ],
    model: null,
    // Ollama's lifecycle: `autoStart` brings a local `ollama serve` up when a
    // user starts an LLM task, `keepAlive` (-1 = until unloaded) is what the
    // preload asks the server to keep the model loaded for. `exePath` is only
    // needed when the executable is neither on PATH nor in a known location.
    // `ejectAfterTask` releases the model when a pass finishes, so a preload
    // that asked for -1 does not pin it; off by default, and the GUI's Eject
    // button (or `skyhook tag --eject`) is the manual equivalent.
    ollama: {
      autoStart: true,
      exePath: null,
      startTimeoutMs: 20000,
      keepAlive: -1,
      ejectAfterTask: false,
    },
    promptFile: "config/tagging-prompt.txt",
    vocabFile: "config/tags.json",
    temperature: 0,
    uploadSource: "llm", // what `url_tags.source` receives; per-model provenance stays local
    worker: {
      batchSize: 25,
      modelSource: "llm",
    },
    // The one table of values the tagger may emit. `upload` maps every value
    // through it (src/adapters/tagging/enums.js) and the task prompts quote it,
    // so a column's vocabulary is defined once. A narrower target database is a
    // narrower list here — nothing else has to change.
    enums: {
      values: {
        audience_level: ["beginner", "intermediate", "advanced", "expert", "general"],
        content_type: [
          "explainer", "research", "opinion", "how-to", "narrative", "news", "review",
          "interview", "longform", "tutorial", "infographic", "podcast", "video",
          "interactive", "faq", "data-journalism", "article", "reference", "gallery", "other",
        ],
        depth: ["quick-read", "medium", "deep-dive", "reference"],
        tone: [
          "academic", "playful", "serious", "technical", "accessible", "inspirational",
          "critical", "neutral", "journalistic", "humorous", "conversational", "sensational",
        ],
        url_type: [
          "article", "reference", "interactive", "gallery", "product-page", "landing-page",
          "domain-parking", "login-wall", "error-page", "spam", "thin-content", "other",
        ],
      },
      // Applied only when the raw value is not already accepted, so a target that
      // accepts both `advanced` and `expert` never rewrites anything.
      aliases: {
        audience_level: { advanced: "expert", expert: "advanced" },
        content_type: { howto: "how-to", guide: "tutorial", "how-to-guide": "tutorial", "long-read": "longform", "long-form": "longform" },
        depth: { short: "quick-read", long: "deep-dive" },
        tone: {
          formal: "serious", persuasive: "critical", funny: "humorous",
          newsy: "journalistic", factual: "neutral", informative: "neutral",
        },
      },
      fallbacks: {
        audience_level: "general",
        content_type: "other",
        depth: "medium",
        tone: ["neutral"],
        url_type: "other",
      },
      arrays: ["tone"],
      booleans: [
        "is_news", "is_parked", "is_product", "is_spam", "is_paywalled",
        "is_login_required", "is_broken", "is_thin", "is_clickbait", "is_english",
      ],
    },
  },
  pipeline: {
    status: null,   // optional script that prints the pipeline status JSON
    offlineDb: null, // local SQLite DB for the offline tagging pipeline
    knownUrlsDb: null, // local SQLite dedup index of production URLs
    jobs: {},       // { key: { label, command: [script, ...args], danger? } }
  },
};

let _config = null;
let _source = null; // { file, found } — what the last `loadConfig` looked for

function deepMerge(base, over) {
  if (Array.isArray(over)) return over.slice();
  if (over && typeof over === "object" && !Array.isArray(base)) {
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = deepMerge(base?.[k], over[k]);
    return out;
  }
  return over;
}

const PATH_KEYS = [
  "dataDir", "seedersDir", "categoriesFile", "manifestFile",
  "descriptionsFile", "stateDb", "logDir", "stagedDir", "settingsFile",
];

export function loadConfig(opts = {}) {
  if (_config && !opts.reload) return _config;
  const cwd = opts.cwd || process.cwd();
  const file = opts.file || join(cwd, "skyhook.config.json");
  let user = {};
  const found = existsSync(file);
  if (found) {
    try {
      // A leading U+FEFF is an editor artefact (PowerShell 5.1 `Set-Content -Encoding utf8`,
      // VS Code "UTF-8 with BOM"), not user error: `JSON.parse` refuses it, so drop it first.
      user = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      throw new Error(`Invalid config ${file}: ${e.message}`);
    }
  }

  const merged = deepMerge(DEFAULTS, user);

  for (const key of PATH_KEYS) {
    if (merged[key] && !isAbsolute(merged[key])) merged[key] = resolve(cwd, merged[key]);
  }
  if (merged.storage?.schemaFile && !isAbsolute(merged.storage.schemaFile)) {
    merged.storage.schemaFile = resolve(cwd, merged.storage.schemaFile);
  }
  if (merged.storage?.dbFile && !isAbsolute(merged.storage.dbFile)) {
    merged.storage.dbFile = resolve(cwd, merged.storage.dbFile);
  }
  if (merged.tagging?.promptFile && !isAbsolute(merged.tagging.promptFile)) {
    merged.tagging.promptFile = resolve(cwd, merged.tagging.promptFile);
  }
  if (merged.tagging?.vocabFile && !isAbsolute(merged.tagging.vocabFile)) {
    merged.tagging.vocabFile = resolve(cwd, merged.tagging.vocabFile);
  }
  if (merged.pipeline?.status && !isAbsolute(merged.pipeline.status)) {
    merged.pipeline.status = resolve(cwd, merged.pipeline.status);
  }
  if (merged.pipeline?.offlineDb && !isAbsolute(merged.pipeline.offlineDb)) {
    merged.pipeline.offlineDb = resolve(cwd, merged.pipeline.offlineDb);
  }
  if (merged.pipeline?.knownUrlsDb && !isAbsolute(merged.pipeline.knownUrlsDb)) {
    merged.pipeline.knownUrlsDb = resolve(cwd, merged.pipeline.knownUrlsDb);
  }

  // FlareSolverr Cloudflare-bypass (optional). Runtime settings override config.
  if (process.env.FLARESOLVERR_ENABLED === "1") merged.flaresolverr.enabled = true;
  if (process.env.FLARESOLVERR_EXE) merged.flaresolverr.exePath = process.env.FLARESOLVERR_EXE;
  if (process.env.FLARESOLVERR_URL) merged.flaresolverr.url = process.env.FLARESOLVERR_URL;
  if (process.env.FLARESOLVERR_PORT) merged.flaresolverr.port = parseInt(process.env.FLARESOLVERR_PORT, 10) || 8191;

  // Credentials: a config value wins for the target, because a URL is not a secret (#74).
  merged.storage.url = merged.storage.url || process.env.SUPABASE_URL || null;
  merged.storage.connectionString =
    merged.storage.connectionString || process.env.POSTGRES_URL || process.env.DATABASE_URL || null;

  // The service-role key is the exception: `.env` only, never the config file. A config file is often
  // tracked by the repository that owns the database, so one `git add` would publish a key that
  // bypasses RLS. `skyhook connect` writes both credentials to `.env` alone, so a key in the file was
  // hand-written — it is named once here instead of being honoured silently (#74).
  if (merged.storage.serviceRoleKey) {
    process.stderr.write(
      `[skyhook] ignoring storage.serviceRoleKey in ${file} — the service-role key is read from ` +
      `SUPABASE_SERVICE_ROLE_KEY in .env only\n`
    );
  }
  merged.storage.serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || null;

  _config = merged;
  _source = { file, found };
  return _config;
}

/**
 * Where the last `loadConfig` looked, and whether it found anything.
 *
 * `_config` alone cannot answer this: a missing file is legal (the defaults are the product), so
 * the merged object looks the same either way. A caller that presents the config — `serve`'s
 * banner — needs to be able to say "these are defaults, and here is the file I did not find"
 * instead of answering with a half-built deck and no diagnostic (#49).
 */
export function configSource() {
  return _source;
}

export function getConfig() {
  return _config ?? loadConfig();
}

/** This machine's node id (used to route seeders between PC/Pi). */
export function nodeId() {
  return getConfig().node?.id ?? "local";
}
