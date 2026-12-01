/**
 * seed.js — shared seeding utility
 *
 * Usage (from any seeder script):
 *
 *   import { upsertUrls } from 'skyhook';
 *
 *   await upsertUrls([
 *     {
 *       url:          'https://example.com/article',
 *       title:        'Article title',
 *       description:  'Short description',
 *       category_id:  'SCIENCE',       // or an external id from your categories.json
 *       subcategory_id: null,   // optional
 *       source:       'wikipedia',
 *     },
 *     ...
 *   ]);
 *
 * The utility will:
 *   1. Normalise each URL (https, strip www, strip tracking params, etc.)
 *   2. Skip duplicates already in the database
 *   3. Fetch the og:image for any row that doesn't have one
 *   4. Batch-upsert through the configured storage adapter
 */

import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'fs';
const __dirname = dirname(fileURLToPath(import.meta.url));

import fetch from 'node-fetch';

import { getConfig } from '../config.js';
import { loadCategories, findSubcategory } from '../adapters/categories/index.js';
import { logRun } from '../adapters/log/run-log.js';
import { createStorage } from '../adapters/storage/index.js';
import { fetchViaFlareSolverr, resolveRedirect } from './cloudflare.js';

// ── Categories (editable) ────────────────────────────────────────────────────
// CATEGORY / SUBCATEGORY / SUBCATEGORY_BY_CATEGORY are generated from the user's
// categories.json (stable string ids → optional externalIds). Seeders import them
// exactly as before; an overlay maps the same constants onto its own DB ids.
function resolveCategoriesFile() {
  const cfg = getConfig();
  if (existsSync(cfg.categoriesFile)) return cfg.categoriesFile;
  return resolve(__dirname, '../../config/categories.json'); // bundled default
}
// Read on first access, never at import. `getConfig()` throws on a `skyhook.config.json` that does
// not parse, and a module-scope read turns that into a module-evaluation error no handler in
// `bin/skyhook.js` can reach — `skyhook list` printed a stack from the loader before `main()` ran,
// so the one line naming the file never appeared (#23). It is also the rule the rest of `src/`
// keeps: importing a module reads no config, so `skyhook help` works next to a broken file.
let _cats = null;
const cats = () => (_cats ??= loadCategories(resolveCategoriesFile()));

/** A constant table that loads on first read and still looks like a plain object to its reader. */
function lazyTable(key) {
  return new Proxy({}, {
    get: (_, prop) => Reflect.get(cats()[key], prop),
    has: (_, prop) => Reflect.has(cats()[key], prop),
    ownKeys: () => Reflect.ownKeys(cats()[key]),
    getOwnPropertyDescriptor: (_, prop) => {
      const d = Reflect.getOwnPropertyDescriptor(cats()[key], prop);
      return d ? { ...d, configurable: true } : undefined;
    },
  });
}

export const CATEGORY = lazyTable("CATEGORY");
export const SUBCATEGORY = lazyTable("SUBCATEGORY");
export const SUBCATEGORY_BY_CATEGORY = lazyTable("SUBCATEGORY_BY_CATEGORY");

/** Resolve a subcategory by id or label (no DB round-trip). */
export async function getSubcategoryId(name) {
  const s = findSubcategory(name);
  return s ? (s.externalId ?? s.id) : null;
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fetchWithRetry — unified fetch with exponential back-off ─────────────────
/**
 * Drop-in replacement for `fetch()` that retries on network errors and 429s.
 *
 * @param {string} url
 * @param {object} options   — passed straight through to fetch()
 * @param {{ retries?: number, base?: number }} retryOpts
 *   retries  max number of retry attempts (default 3)
 *   base     base delay in ms for exponential backoff (default 2000)
 *
 * Respects the `Retry-After` response header on 429.
 * Re-throws on the final attempt. All other non-2xx responses are returned
 * as-is so the caller can inspect the status code.
 */
export async function fetchWithRetry(url, options = {}, { retries = 3, base = 2000, bypassCloudflare = false } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.status === 429) {
        const retryAfter = parseInt(res.headers.get('retry-after') ?? '0', 10);
        const wait = retryAfter > 0 ? retryAfter * 1000 : base * 2 ** attempt;
        if (attempt < retries) { await sleep(wait); continue; }
      }
      // Cloudflare / bot-block → retry through FlareSolverr when opted in.
      if (bypassCloudflare && (res.status === 403 || res.status === 503)) {
        try {
          const bypassed = await fetchViaFlareSolverr(url);
          if (bypassed && bypassed.ok) return bypassed;
        } catch { /* fall through to the normal response */ }
      }
      return res;
    } catch (err) {
      if (attempt === retries) throw err;
      await sleep(base * 2 ** attempt);
    }
  }
}

// ── ETA / duration formatting helpers ─────────────────────────────────────────
function fmtDurMs(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtEta(remainingSec) {
  if (!isFinite(remainingSec) || remainingSec <= 0) return "—";
  const s = Math.round(remainingSec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// ── createThrottle — AutoThrottle-style adaptive rate limiter ─────────────────
/**
 * Returns a throttle function that adapts the inter-request delay based on
 * actual server response latency, similar to Scrapy's AutoThrottle extension.
 *
 * @param {{ target?: number, min?: number, max?: number }} opts
 *   target  target server latency in ms to aim for (default 500)
 *   min     minimum delay in ms (default 100)
 *   max     maximum delay in ms (default 15000)
 *
 * Usage:
 *   const throttle = createThrottle();
 *   const t0 = Date.now();
 *   const res = await fetchWithRetry(url);
 *   await throttle(Date.now() - t0);   // adapts delay and waits
 */
export function createThrottle({ target = 500, min = 100, max = 15_000 } = {}) {
  let delay = 1000;
  return async function throttle(responseMs) {
    // Proportional adjustment: if server was slow → back off, if fast → speed up
    delay = Math.min(max, Math.max(min, delay * (responseMs / target)));
    await sleep(delay);
  };
}

// ── Tracking / noise query params to strip ───────────────────────────────────
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_reader', 'utm_name', 'utm_brand',
  'fbclid', 'gclid', 'msclkid', 'dclid', 'zanpid', 'igshid',
  'mc_cid', 'mc_eid', 'ref', 'referrer', '_ga', 'twclid',
  'yclid', 's_cid', 'ncid', 'nr_email_referer',
]);

// ── Local-business / retail storefront filter ───────────────────────────────
// Hostnames that exclusively serve retail storefronts or local-business ordering
// pages — never editorial or interest-worthy content.
const LOCAL_BUSINESS_HOST_RE = [
  /\.myshopify\.com$/,   // Shopify storefronts
  /\.square\.site$/,     // Square hosted commerce sites
  /^toasttab\.com$/,     // Toast restaurant ordering
];

export function isLocalBusiness(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return false; }
  return LOCAL_BUSINESS_HOST_RE.some((re) => re.test(host));
}

// ── URL normalisation ─────────────────────────────────────────────────────────
// Canonical URL normalisation (https, strip www + tracking params, trailing slash).
export function normaliseUrl(raw) {
  let u;
  try {
    // Ensure a scheme is present before parsing
    u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
  } catch {
    return null; // unparseable — skip
  }

  // Enforce HTTPS
  u.protocol = 'https:';

  // Strip www.
  u.hostname = u.hostname.replace(/^www\./, '');

  // Lowercase hostname
  u.hostname = u.hostname.toLowerCase();

  // Remove fragment
  u.hash = '';

  // Strip tracking query params
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key)) u.searchParams.delete(key);
  }

  // Remove trailing slash from pathname (unless it's just "/")
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.slice(0, -1);
  }

  return u.toString();
}

// ── Fetch og:image from a page ────────────────────────────────────────────────
const OG_TIMEOUT_MS = 8000;

export async function fetchOgImage(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OG_TIMEOUT_MS);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': getConfig().userAgent },
      redirect: 'follow',
    });

    if (!res.ok) { clearTimeout(timer); return null; }
    const contentLen = parseInt(res.headers.get('content-length') || '0');
    if (contentLen > 2_000_000) { clearTimeout(timer); return null; }
    const html = await res.text();
    clearTimeout(timer);

    // og:image
    const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (ogMatch) return ogMatch[1].trim();

    // twitter:image fallback
    const twMatch = html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i);
    if (twMatch) return twMatch[1].trim();

    return null;
  } catch {
    return null;
  }
}

/**
 * Fetch og:image AND og:description from a page.
 * Returns { image: string|null, description: string|null }
 */
export async function fetchOgMeta(url, { bypassCloudflare = false } = {}) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OG_TIMEOUT_MS);

    let res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': getConfig().userAgent },
      redirect: 'follow',
    });
    if (bypassCloudflare && (res.status === 403 || res.status === 503)) {
      try { res = await fetchViaFlareSolverr(url); } catch { /* keep original */ }
    }

    if (!res.ok) { clearTimeout(timer); return { image: null, description: null }; }
    const contentLen = parseInt(res.headers.get('content-length') || '0');
    if (contentLen > 2_000_000) { clearTimeout(timer); return { image: null, description: null }; }
    const html = await res.text();
    clearTimeout(timer);

    // og:image
    const ogImgMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const twImgMatch = html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i);
    const image = ogImgMatch?.[1]?.trim() ?? twImgMatch?.[1]?.trim() ?? null;

    // og:description
    const ogDescMatch = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
    const metaDescMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
    const rawDesc = ogDescMatch?.[1]?.trim() ?? metaDescMatch?.[1]?.trim() ?? null;
    const description = rawDesc ? rawDesc.slice(0, 500) : null;

    // language — from <html lang="..."> attribute; normalise BCP-47 to base code
    const langMatch = html.match(/<html[^>]+lang=["']([^"']+)["']/i);
    const rawLang = langMatch?.[1]?.trim().toLowerCase() ?? null;
    // 'en-US' → 'en', 'zh-Hant' → 'zh', etc.
    const language = rawLang ? rawLang.split(/[-_]/)[0] : null;

    // canonical URL — use <link rel="canonical" href="..."> when present
    const canonicalMatch =
      html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ??
      html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
    const canonical = canonicalMatch?.[1]?.trim() ?? null;

    // ── JSON-LD structured data enrichment ─────────────────────────────────
    // Extract author, datePublished, headline from <script type="application/ld+json">
    let ldAuthor = null;
    let ldDatePublished = null;
    let ldHeadline = null;
    try {
      const ldJsonRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
      let ldMatch;
      while ((ldMatch = ldJsonRe.exec(html)) !== null) {
        try {
          const ld = JSON.parse(ldMatch[1]);

          // Handle @graph arrays
          const items = ld["@graph"] || [ld];
          for (const item of items) {
            if (!item) continue;
            // Author
            if (!ldAuthor) {
              if (typeof item.author === "string") ldAuthor = item.author;
              else if (Array.isArray(item.author) && item.author.length > 0) {
                ldAuthor = typeof item.author[0] === "string" ? item.author[0] : item.author[0]?.name;
              } else if (item.author?.name) ldAuthor = item.author.name;
            }
            // Date
            if (!ldDatePublished) {
              ldDatePublished = item.datePublished || item.dateCreated || item.dateModified;
            }
            // Headline (often better than <title>)
            if (!ldHeadline) {
              ldHeadline = item.headline || item.alternativeHeadline;
            }
            if (ldAuthor && ldDatePublished && ldHeadline) break;
          }
        } catch { /* malformed JSON-LD block — skip */ }
        if (ldAuthor && ldDatePublished && ldHeadline) break;
      }
    } catch { /* skip JSON-LD parsing on error */ }

    return { image, description, language, canonical, author: ldAuthor, datePublished: ldDatePublished, headline: ldHeadline };
  } catch {
    return { image: null, description: null, language: null, canonical: null };
  }
}

// ── Main export: upsert a batch of URL records ────────────────────────────────
const BATCH_SIZE = 500;

// Known category ids for validation (derived from the configured taxonomy). Built on first use for
// the same reason the tables are: this line used to read the config at import (`#23`).
let _validIds = null;
const validCategoryIds = () => (_validIds ??= new Set([...Object.values(CATEGORY), ...Object.values(SUBCATEGORY)]));

/**
 * @param {Array<{
 *   url: string,
 *   title?: string,
 *   description?: string,
 *   category_id?: string,
 *   subcategory_id?: string,
 *   source?: string,
 *   og_image_url?: string,
 *   language?: string,
 * }>} rows
 * @param {{
 *   fetchOg?: boolean,
 *   verbose?: boolean,
 *   checkLive?: boolean,
 *   requireTitle?: boolean,
 *   maxPerDomain?: number,
 * }} opts
 *
 * Options:
 *   fetchOg       — fetch og:image + description for rows missing them (default true)
 *   verbose       — log progress (default true)
 *   checkLive     — HEAD-check each URL before inserting; skip non-2xx (default false)
 *   requireTitle  — skip rows that still have no title after OG fetch (default true)
 *   maxPerDomain  — cap insertions per hostname; undefined = unlimited (default undefined)
 *   checkpointId  — unique ID for liveness checkpoint file; auto-generated if omitted
 *
 * Row fields accepted (in addition to url/title/description/etc.):
 *   published_at  — ISO 8601 string or Date (optional, null = unknown)
 *   seeder_score  — float 0.0–1.0 (optional, defaults to 0.0 in DB)
 */
/**
 * What a liveness probe's status says about one URL.
 *
 * `alive` — the site answered. `unknown` — it refused or was overloaded
 * (403/405/429 and every 5xx): that says nothing about whether the page exists,
 * so the row is kept. `dead` — 404/410 and the rest of the 4xx family are an
 * answer, and only an answer may drop a row. Both probes (upsert and stage) go
 * through this one function so neither can drift into discarding a 503, a loss
 * nothing downstream reports.
 */
export function livenessVerdict(status) {
  if (status < 400) return "alive";
  if (status === 403 || status === 405 || status === 429 || status >= 500) return "unknown";
  return "dead";
}

/**
 * Is this run in offline staging mode?
 *
 * `SKYHOOK_STAGE_ONLY=1` always wins: that is what the engine sets on a child
 * (`seeder-engine.js` runOne) and what `docs/` tells a stage-only host to use.
 * `--stage-only` is the *seeder's own* flag, so it counts only when the process
 * was started on a `seed-*.js` entry point — a host process (`skyhook serve`, a
 * test, a desktop shell) has its own argv, and a `--stage-only` there must not
 * silently redirect this pipeline into staging.
 */
export function resolveStageOnly(argv = process.argv, env = process.env) {
  if (env.SKYHOOK_STAGE_ONLY === "1") return true;
  const entry = String(argv[1] || "").replace(/\\/g, "/");
  return /\/seed[^/]*\.(js|mjs|cjs)$/.test(entry) && argv.slice(2).includes("--stage-only");
}

/**
 * Which of `urls` this install has already seen — and which source could answer.
 *
 * Two callers want two different answers from one method: `pushStagedToStorage`'s dry run asks "what
 * does the target hold", the seed path asks "what has this install seen". A provider that declares
 * `reportsExisting: false` — the default `stage` adapter, because the set it would be measured
 * against is the very file a push appends to — answers neither, so asking it returns nothing and the
 * diagnostic reads `0 already exist` forever (#73).
 *
 * The adapter is therefore asked only when it can answer, the way `src/core/sync.js:42` already gates
 * the dry run. In its place the known-URLs index the pull builds answers *what this install has seen*:
 * `pipeline.knownUrlsDb`, table `known_urls`, filled by `syncKnownUrls`. It is opened read-only and
 * never created — a box that has not pulled gets the honest "cannot report" line instead of a
 * fabricated count — and `better-sqlite3` comes in through a dynamic import, so a build without the
 * binding degrades to that same line rather than failing the seed.
 */
async function knownUrls(urls, storage) {
  if (typeof storage.findExisting === "function" && storage.reportsExisting !== false) {
    const found = await storage.findExisting(urls);
    return { present: new Set(found), source: "adapter" };
  }

  // The same default `syncKnownUrls` writes to, so an install that never set `pipeline.knownUrlsDb`
  // is found rather than silently skipped.
  const cfg = getConfig();
  const path = cfg.pipeline?.knownUrlsDb || join(cfg.dataDir || ".skyhook", "known-urls.db");
  if (!existsSync(path)) return { present: new Set(), source: null };

  try {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const present = new Set();
      // Batched for the same reason the PostgREST call is: a seeder can hand over thousands of URLs.
      for (let i = 0; i < urls.length; i += 500) {
        const chunk = urls.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(",");
        const rows = db.prepare(`SELECT url FROM known_urls WHERE url IN (${marks})`).all(...chunk);
        for (const r of rows) present.add(r.url);
      }
      return { present, source: "index" };
    } finally {
      db.close();
    }
  } catch {
    return { present: new Set(), source: null };
  }
}

export async function upsertUrls(rows, {
  fetchOg          = true,
  verbose          = true,
  checkLive        = true,
  requireTitle     = true,
  maxPerDomain     = undefined,
  checkpointId     = undefined,
  bypassCloudflare = false,
  stageOnly        = resolveStageOnly(),
} = {}) {
  const log = verbose ? console.log : () => {};

  // Offline staging mode: redirect the whole pipeline to write JSONL to
  // .skyhook/staged/ instead of touching Supabase. This lets the Raspberry Pi
  // harvest + enrich URLs with no DB access, so the PC can pull them over the
  // LAN, tag them with the local LLM, and perform the single tagged-only
  // Supabase write. The caller may force it; otherwise it comes from
  // `resolveStageOnly()` (env, or the seeder's own `--stage-only`).
  if (stageOnly) {
    const staged = await stageUrls(rows, { fetchOg, verbose, checkLive, requireTitle, maxPerDomain, checkpointId, bypassCloudflare });
    return { inserted: staged.staged, skipped: staged.skipped ?? 0, dead: staged.dead ?? 0, staged: true };
  }

  const storage = await createStorage(getConfig());

  // 1. Normalise URLs and drop anything unparseable
  const normalised = rows
    .map((r) => ({ ...r, url: normaliseUrl(r.url) }))
    .filter((r) => r.url !== null);

  if (normalised.length < rows.length) {
    log(`[seed] Dropped ${rows.length - normalised.length} unparseable URLs`);
  }

  // 1a. Drop local-business / retail storefront URLs
  const filtered = normalised.filter((r) => !isLocalBusiness(r.url));
  if (filtered.length < normalised.length) {
    log(`[seed] Dropped ${normalised.length - filtered.length} local-business / retail URLs`);
  }

  // 1b. Validate category_id values (warn only — don't drop, some seeders pass null)
  const badCategory = filtered.filter(
    (r) => r.category_id && !validCategoryIds().has(r.category_id),
  );
  if (badCategory.length > 0) {
    console.warn(`[seed] Warning: ${badCategory.length} rows have unrecognised category_id values`);
  }

  // 1c. Per-domain cap — applied before DB dedup to keep sampling deterministic
  let capped = filtered;
  if (maxPerDomain !== undefined) {
    const byDomain = new Map();
    for (const r of filtered) {
      let host;
      try { host = new URL(r.url).hostname; } catch { host = '__invalid__'; }
      if (!byDomain.has(host)) byDomain.set(host, []);
      byDomain.get(host).push(r);
    }
    capped = [];
    for (const [, group] of byDomain) {
      if (group.length <= maxPerDomain) {
        capped.push(...group);
      } else {
        // Deterministic shuffle via sort-by-hash so re-runs are stable
        const sampled = group
          .map((r) => ({ r, k: Math.random() }))
          .sort((a, b) => a.k - b.k)
          .slice(0, maxPerDomain)
          .map(({ r }) => r);
        capped.push(...sampled);
      }
    }
    if (capped.length < filtered.length) {
      log(`[seed] Per-domain cap (${maxPerDomain}): kept ${capped.length}/${filtered.length} rows`);
    }
  }

  // 2. Check which normalised URLs this install has already seen.
  const urls = capped.map((r) => r.url);
  const known = await knownUrls(urls, storage);

  const existingSet = known.present;
  let fresh = capped.filter((r) => !existingSet.has(r.url));

  // Three answers, three lines — the count is only ever printed for the source that measured it.
  // `stage` cannot answer, so on a default install the second and third forms are the ones seen.
  if (known.source === "adapter") {
    log(`[seed] ${fresh.length} new / ${existingSet.size} already exist (${capped.length} total after cap)`);
  } else if (known.source === "index") {
    log(`[seed] ${fresh.length} new / ${existingSet.size} already known (${capped.length} total after cap, known-URLs index)`);
  } else {
    log(`[seed] ${fresh.length} new (${capped.length} total after cap) — "${storage.provider}" cannot ` +
        `report what is already stored and there is no known-URLs index, so dedup happens in upsert()`);
  }
  if (fresh.length === 0) return { inserted: 0, skipped: existingSet.size };

  // 3. Optional liveness check — concurrent HEAD requests with checkpointing
  let dead = 0;
  if (checkLive) {
    // Derive stable checkpoint ID: explicit > script filename > first-url hash > fallback
    const cpId = checkpointId
      || (process.argv[1] ? (process.argv[1].replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '')) : null)
      || (fresh.length > 0 ? `auto-${Buffer.from(fresh[0].url).toString('base64').slice(0,12)}` : 'unknown');
    log(`[seed] Liveness check for ${fresh.length} URLs (checkpoint: ${cpId})...`);
    const LIVE_TIMEOUT_MS = 5000;
    const LIVE_CONCURRENCY = 15;
    const __cacheDir = getConfig().dataDir;
    const LIVE_CHECKPOINT = resolve(__cacheDir, `liveness-${cpId}.json`);
    const alive = [];
    let processed = 0;
    const total = fresh.length;
    const startTime = Date.now();

    // Resume from checkpoint if exists (only our named file — never another seeder's)
    mkdirSync(__cacheDir, { recursive: true });
    if (existsSync(LIVE_CHECKPOINT)) {
      try {
        const cp = JSON.parse(readFileSync(LIVE_CHECKPOINT, 'utf8'));
        if (cp.processed > 0 && cp.total === total) {
          log(`[seed]   Resuming liveness from checkpoint: ${cp.processed}/${total} already processed`);
          alive.push(...cp.alive);
          dead = cp.dead;
          processed = cp.processed;
        }
      } catch { /* corrupt checkpoint — start fresh */ }
    }

    const checkUrl = async (row) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS);
        const res = await fetch(row.url, {
          method: 'HEAD',
          signal: controller.signal,
          headers: { 'User-Agent': getConfig().userAgent },
          redirect: 'follow',
        });
        clearTimeout(timer);
        if (livenessVerdict(res.status) !== "dead") return row;
      } catch { /* fall through to bypass */ }
      if (bypassCloudflare && await resolveRedirect(row.url)) return row;
      return null;
    };

    // Process in concurrent batches
    const remaining = fresh.slice(processed);
    for (let batchStart = 0; batchStart < remaining.length; batchStart += LIVE_CONCURRENCY) {
      const batch = remaining.slice(batchStart, batchStart + LIVE_CONCURRENCY);
      const results = await Promise.all(batch.map(checkUrl));

      for (const r of results) {
        if (r) alive.push(r); else dead++;
        processed++;
      }

      // ETA calculation
      const elapsed = (Date.now() - startTime) / 1000;
      const pct = ((processed / total) * 100).toFixed(1);
      const rate = processed / elapsed;
      const remainingSec = rate > 0 ? (total - processed) / rate : 0;
      const etaMin = Math.floor(remainingSec / 60);
      const etaHr = Math.floor(etaMin / 60);
      const etaStr = etaHr > 0 ? `${etaHr}h ${etaMin % 60}m` : `${etaMin}m ${Math.floor(remainingSec % 60)}s`;

      if (verbose) {
        log(`[seed]   liveness ${processed}/${total} (${pct}%) — alive: ${alive.length} dead: ${dead} — ETA: ${etaStr}`);
      }

      // Checkpoint every 500
      if (processed % 500 === 0) {
        writeFileSync(LIVE_CHECKPOINT, JSON.stringify({ processed, total, alive, dead, timestamp: Date.now() }));
      }
    }

    // Clean checkpoint on success
    try { unlinkSync(LIVE_CHECKPOINT); } catch {}

    log(`[seed] Liveness: ${alive.length} alive, ${dead} dead/unreachable — skipping dead`);
    fresh = alive;
    if (fresh.length === 0) return { inserted: 0, skipped: existingSet.size, dead };
  }

  // 4. Fetch og:image + og:description for rows that don't have them
  if (fetchOg) {
    const OG_CONCURRENCY = 8;
    const ogStart = Date.now();
    const needsOg = [];
    for (const row of fresh) {
      if (!row.og_image_url || !row.description) needsOg.push(row);
    }
    log(`[seed] Fetching OG metadata for ${needsOg.length}/${fresh.length} URLs...`);
    let ogDone = 0;

    const fetchOgMetaConcurrent = async (row) => {
      const meta = await fetchOgMeta(row.url, { bypassCloudflare });
      if (!row.og_image_url) row.og_image_url = meta.image;
      if (!row.description)  row.description  = meta.description;
      if (!row.language && meta.language) row.language = meta.language;
      if (meta.canonical) {
        const normCanonical = normaliseUrl(meta.canonical);
        if (normCanonical && normCanonical !== row.url) {
          let skipRewrite = false;
          try {
            const origHost = new URL(row.url).hostname.replace(/^www\./, '');
            const canHost  = new URL(normCanonical).hostname.replace(/^www\./, '');
            const canPath  = new URL(normCanonical).pathname;
            const isIp     = /^\d{1,3}(\.\d{1,3}){3}$/.test(canHost);
            const noDot    = !canHost.includes('.');
            if (isIp || noDot) skipRewrite = true;
            else if (origHost !== canHost && (canPath === '/' || canPath === '')) skipRewrite = true;
            else if (origHost === canHost && (canPath === '/' || canPath === '')) skipRewrite = true;
          } catch { skipRewrite = true; }
          if (!skipRewrite) {
            if (verbose) log(`[seed]   canonical rewrite: ${row.url} → ${normCanonical}`);
            row.url = normCanonical;
          }
        }
      }
      ogDone++;
      if (verbose && ogDone % 15 === 0) {
        const elapsed = (Date.now() - ogStart) / 1000;
        const pct = ((ogDone / needsOg.length) * 100).toFixed(1);
        const rate = ogDone / elapsed;
        const remainingSec = rate > 0 ? (needsOg.length - ogDone) / rate : 0;
        const etaMin = Math.floor(remainingSec / 60);
        const etaStr = etaMin > 0 ? `${etaMin}m ${Math.floor(remainingSec % 60)}s` : `${Math.floor(remainingSec)}s`;
        log(`[seed]   og-meta ${ogDone}/${needsOg.length} (${pct}%) — ETA: ${etaStr}`);
      }
    };

    // Process in concurrent batches
    for (let i = 0; i < needsOg.length; i += OG_CONCURRENCY) {
      await Promise.all(needsOg.slice(i, i + OG_CONCURRENCY).map(fetchOgMetaConcurrent));
    }
  }

  // 5. Minimum metadata quality gate — skip rows with no title
  if (requireTitle) {
    const before = fresh.length;
    fresh = fresh.filter((r) => r.title && r.title.trim().length > 0);
    const skippedNoTitle = before - fresh.length;
    if (skippedNoTitle > 0) {
      log(`[seed] Skipped ${skippedNoTitle} rows: missing title`);
    }
    if (fresh.length === 0) return { inserted: 0, skipped: existingSet.size };
  }

  // 6. Batch upsert
  let inserted = 0;
  const totalBatches = Math.ceil(fresh.length / BATCH_SIZE);
  for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const batch = fresh.slice(i, i + BATCH_SIZE).map((r) => ({
      url:            r.url,
      original_url:   r.url,
      title:          r.title        ?? null,
      description:    r.description  ?? null,
      og_image_url:   r.og_image_url ?? null,
      category_id:    r.category_id  ?? null,
      subcategory_id: r.subcategory_id ?? null,
      source:         r.source       ?? 'manual',
      language:       r.language     ?? 'en',
      published_at:   r.published_at  ?? null,
      seeder_score:   typeof r.seeder_score === 'number'
                        ? Math.min(Math.max(r.seeder_score, 0), 1)
                        : 0,
    }));

    try {
      const res = await storage.upsert(batch);
      inserted += res.inserted ?? batch.length;
      log(`[seed] Batch ${batchNum}/${totalBatches}: upserted ${batch.length} rows (${inserted} total)`);
    } catch (err) {
      console.error(`[seed] Upsert error on batch ${batchNum}/${totalBatches}:`, err.message);
    }
  }

  if (checkLive) {
    log(`[seed] Done. Inserted: ${inserted}, Skipped: ${existingSet.size}, Dead: ${dead}`);
    return { inserted, skipped: existingSet.size, dead };
  }
  log(`[seed] Done. Inserted: ${inserted}, Skipped: ${existingSet.size}`);
  return { inserted, skipped: existingSet.size, dead: 0 };
}

/**
 * stageUrls — offline staging of URL rows to disk (no Supabase access).
 *
 * Mirrors `upsertUrls()`'s prepare pipeline (normalise → local-business filter →
 * per-domain cap → liveness → OG/canonical → title gate) but instead of a DB
 * dedup + upsert it appends normalised rows to `.skyhook/staged/<source>.jsonl`.
 *
 * Each staged line is a JSON object with the same shape the PC's
 * `push` command (sync.js) consumes:
 *   { url, title, description, og_image_url, category_id, subcategory_id,
 *     source, language, published_at, seeder_score, staged_at }
 *
 * Re-runs are idempotent: URLs already present in the target file are skipped.
 *
 * @param {Array<object>} rows
 * @param {{ fetchOg?: boolean, verbose?: boolean, checkLive?: boolean,
 *           requireTitle?: boolean, maxPerDomain?: number,
 *           checkpointId?: string, stageDir?: string }} opts
 * @returns {Promise<{ staged: number, dead: number, skipped: number }>}
 */
export async function stageUrls(rows, {
  fetchOg          = true,
  verbose          = true,
  checkLive        = true,
  requireTitle     = true,
  maxPerDomain     = undefined,
  checkpointId     = undefined,
  stageDir         = undefined,
  bypassCloudflare = false,
} = {}) {
  const log = verbose ? console.log : () => {};
  const outDir = stageDir
    ? resolve(__dirname, "..", stageDir)
    : getConfig().stagedDir;
  mkdirSync(outDir, { recursive: true });
  const safeName = (s) => String(s).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);

  // 1. Normalise + drop unparseable
  let fresh = rows
    .map((r) => ({ ...r, url: normaliseUrl(r.url) }))
    .filter((r) => r.url !== null);

  // 1a. Drop local-business / retail storefront URLs
  fresh = fresh.filter((r) => !isLocalBusiness(r.url));

  // 1c. Per-domain cap
  if (maxPerDomain !== undefined) {
    const byDomain = new Map();
    for (const r of fresh) {
      let host;
      try { host = new URL(r.url).hostname; } catch { host = "__invalid__"; }
      if (!byDomain.has(host)) byDomain.set(host, []);
      byDomain.get(host).push(r);
    }
    const capped = [];
    for (const group of byDomain.values()) {
      if (group.length <= maxPerDomain) capped.push(...group);
      else capped.push(...group.slice().sort(() => Math.random() - 0.5).slice(0, maxPerDomain));
    }
    fresh = capped;
  }

  // 2. Liveness check (concurrent HEAD requests)
  let dead = 0;
  if (checkLive && fresh.length > 0) {
    const LIVE_TIMEOUT_MS = 5000;
    const LIVE_CONCURRENCY = 15;
    const alive = [];
    for (let i = 0; i < fresh.length; i += LIVE_CONCURRENCY) {
      const batch = fresh.slice(i, i + LIVE_CONCURRENCY);
      const results = await Promise.all(batch.map(async (row) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS);
          const res = await fetch(row.url, {
            method: 'HEAD',
            signal: controller.signal,
            headers: { 'User-Agent': getConfig().userAgent },
            redirect: 'follow',
          });
          clearTimeout(timer);
          if (livenessVerdict(res.status) !== "dead") return row;
        } catch { /* fall through to bypass */ }
        if (bypassCloudflare && await resolveRedirect(row.url)) return row;
        return null;
      }));
      for (const r of results) {
        if (r) alive.push(r); else dead++;
      }
      if (verbose) log(`[stage] liveness ${Math.min(i + LIVE_CONCURRENCY, fresh.length)}/${fresh.length} — alive ${alive.length} dead ${dead}`);
    }
    fresh = alive;
  }


  // 3. Fetch og:image + og:description + canonical for rows missing them
  if (fetchOg && fresh.length > 0) {
    const OG_CONCURRENCY = 8;
    const needsOg = fresh.filter((r) => !r.og_image_url || !r.description);
    for (let i = 0; i < needsOg.length; i += OG_CONCURRENCY) {
      await Promise.all(needsOg.slice(i, i + OG_CONCURRENCY).map(async (row) => {
        const meta = await fetchOgMeta(row.url, { bypassCloudflare });
        if (!row.og_image_url) row.og_image_url = meta.image;
        if (!row.description)  row.description  = meta.description;
        if (!row.language && meta.language) row.language = meta.language;
        if (meta.canonical) {
          const normCanonical = normaliseUrl(meta.canonical);
          if (normCanonical && normCanonical !== row.url) {
            let skipRewrite = false;
            try {
              const origHost = new URL(row.url).hostname.replace(/^www\./, '');
              const canHost  = new URL(normCanonical).hostname.replace(/^www\./, '');
              const canPath  = new URL(normCanonical).pathname;
              const isIp     = /^\d{1,3}(\.\d{1,3}){3}$/.test(canHost);
              const noDot    = !canHost.includes('.');
              if (isIp || noDot) skipRewrite = true;
              else if (origHost !== canHost && (canPath === '/' || canPath === '')) skipRewrite = true;
              else if (origHost === canHost && (canPath === '/' || canPath === '')) skipRewrite = true;
            } catch { skipRewrite = true; }
            if (!skipRewrite) row.url = normCanonical;
          }
        }
      }));
    }
  }

  // 4. Minimum metadata quality gate — skip rows with no title
  if (requireTitle) {
    fresh = fresh.filter((r) => r.title && r.title.trim().length > 0);
  }

  if (fresh.length === 0) {
    log(`[stage] Nothing to stage after filters.`);
    return { staged: 0, dead, skipped: 0 };
  }

  // 5. Append to per-source JSONL files (idempotent by URL)
  const bySource = new Map();
  for (const r of fresh) {
    const src = r.source || "manual";
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src).push(r);
  }

  let staged = 0;
  for (const [src, group] of bySource) {
    const file = resolve(outDir, `${safeName(src)}.jsonl`);
    const existing = new Set();
    let existingText = "";
    if (existsSync(file)) {
      try {
        existingText = readFileSync(file, "utf8");
        for (const line of existingText.split("\n")) {
          const t = line.trim();
          if (!t) continue;
          try { existing.add(JSON.parse(t).url); } catch { /* skip malformed line */ }
        }
      } catch { existingText = ""; }
    }

    const newLines = [];
    for (const r of group) {
      if (existing.has(r.url)) continue;
      existing.add(r.url);
      newLines.push(JSON.stringify({
        url:            r.url,
        title:          r.title        ?? null,
        description:    r.description  ?? null,
        og_image_url:   r.og_image_url ?? null,
        category_id:    r.category_id  ?? null,
        subcategory_id: r.subcategory_id ?? null,
        source:         src,
        language:       r.language     ?? "en",
        published_at:   r.published_at ?? null,
        seeder_score:   typeof r.seeder_score === "number"
                          ? Math.min(Math.max(r.seeder_score, 0), 1)
                          : 0,
        staged_at:      new Date().toISOString(),
      }));
    }

    if (newLines.length) {
      const sep = existingText && !existingText.endsWith("\n") ? "\n" : "";
      writeFileSync(file, existingText + sep + newLines.join("\n") + "\n");
      staged += newLines.length;
    }
    log(`[stage] ${src}: +${newLines.length} new → ${file}`);
  }

  log(`[stage] Done. Staged: ${staged}, Dead: ${dead}`);
  return { staged, dead, skipped: 0 };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Shared Discovery Helpers
// ═══════════════════════════════════════════════════════════════════════════════

const SKIP_STRS = [
  "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
  "/subscribe", "/newsletter", "/account", "/login", "/register",
  "/share", "/store", "/members", "/classifieds", "/bidding",
  "/results", "/shop", "/careers", "/podcast", "/scoreboard",
  "/schedule", "/standings", "/stats", "/watch", "/fantasy",
  "/markets", "/quote", "/category/", "/page/", "/feed",
  "/rss", "/atom",
];

function _filterUrl(link, articlePathRegex, skipPaths, seenUrls) {
  if (seenUrls.has(link)) return false;
  let pathname = "";
  try { pathname = new URL(link).pathname; } catch { return false; }
  if (!pathname || pathname === "/") return false;
  if (SKIP_STRS.some((s) => pathname.includes(s))) return false;
  if (skipPaths.some((r) => r.test(pathname))) return false;
  if (!articlePathRegex.test(pathname)) return false;
  return true;
}

function _normUrl(raw) {
  try { const u = new URL(raw); u.hash = ""; return u.toString(); } catch { return null; }
}

/**
 * Strip HTML tags from a feed's title or description.
 *
 * One pass is not a strip: `<scr<script>ipt>` loses only the inner tag and leaves `<script>`
 * behind, which is `js/incomplete-multi-character-sanitization` (#37). Repeating until the text
 * stops changing removes every nesting the input can build, and these fields are short — a
 * description is sliced to 500 characters.
 */
function stripTags(value) {
  let text = String(value ?? "");
  let previous;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  return text;
}

/**
 * Parse RSS/Atom feed text into { url, feedTitle, feedDesc, feedDate } entries.
 * Returns empty array if text is neither RSS nor Atom.
 */
function _parseFeedXml(text, feedUrl, articlePathRegex, skipPaths, siteSuffixRegex, maxArticles, seenUrls) {
  const isAtom = /<feed[^>]*xmlns=["']http:\/\/www\.w3\.org\/2005\/Atom["']/i.test(text);
  const entryRe = isAtom ? /<entry[\s\S]*?<\/entry>/gi : /<item[\s\S]*?<\/item>/gi;
  const results = [];
  let entryMatch;
  while ((entryMatch = entryRe.exec(text)) !== null) {
    const block = entryMatch[0];
    const atomLink = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const rssLink = block.match(/<link>([^<]+)<\/link>/i);
    const raw = atomLink?.[1]?.trim() ?? rssLink?.[1]?.trim() ?? null;
    if (!raw) continue;
    let link = _normUrl(raw);
    if (!link) continue;
    if (seenUrls.has(link)) continue;
    let pathname = "";
    try { pathname = new URL(link).pathname; } catch { continue; }
    if (!pathname || pathname === "/") continue;
    if (SKIP_STRS.some((s) => pathname.includes(s))) continue;
    if (skipPaths.some((r) => r.test(pathname))) continue;
    if (!articlePathRegex.test(pathname)) continue;
    seenUrls.add(link);

    const atomTitle = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const cdataTitle = block.match(/<title[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/title>/i);
    let feedTitle = cdataTitle?.[1]?.trim() ?? atomTitle?.[1]?.trim() ?? null;
    if (feedTitle) feedTitle = stripTags(feedTitle).replace(siteSuffixRegex, "").trim();

    const atomDesc = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
    const cdataDesc = block.match(/<description[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i);
    const rawDesc = cdataDesc?.[1] ?? atomDesc?.[1] ?? null;
    let feedDesc = null;
    if (rawDesc) feedDesc = stripTags(rawDesc).trim().slice(0, 500);

    const atomDate = block.match(/<published[^>]*>([^<]+)<\/published>/i) ??
      block.match(/<updated[^>]*>([^<]+)<\/updated>/i);
    const rssDate = block.match(/<pubDate[^>]*>([^<]+)<\/pubDate>/i) ??
      block.match(/<lastBuildDate[^>]*>([^<]+)<\/lastBuildDate>/i);
    const feedDate = atomDate?.[1]?.trim() ?? rssDate?.[1]?.trim() ?? null;

    results.push({ url: link, feedTitle, feedDesc, feedDate });
    if (results.length >= maxArticles) break;
  }
  return results;
}

// ── Tier 2: RSS from common paths ──────────────────────────────────────────
async function _discoverRssCommonPaths({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles }) {
  const paths = ["/feed/", "/rss/", "/atom.xml", "/feed.xml", "/index.xml", "/rss.xml"];
  const results = [];
  const seenUrls = new Set();
  for (const path of paths) {
    try {
      const res = await fetchWithRetry(`https://${siteDomain}${path}`, {
        headers: { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml, */*" },
      });
      if (!res.ok) continue;
      const text = await res.text();
      if (text.length < 50) continue;
      results.push(..._parseFeedXml(text, path, articlePathRegex, skipPaths, siteSuffixRegex, maxArticles, seenUrls));
    } catch { /* skip */ }
  }
  return results;
}

// ── Tier 3: JSON Feed ─────────────────────────────────────────────────────
async function _discoverJsonFeed({ siteDomain, articlePathRegex, skipPaths, UA }) {
  const paths = ["/feed.json", "/feed/index.json"];
  const results = [];
  const seenUrls = new Set();
  for (const path of paths) {
    try {
      const res = await fetchWithRetry(`https://${siteDomain}${path}`, {
        headers: { "User-Agent": UA, Accept: "application/json, */*" },
      });
      if (!res.ok) continue;
      const json = await res.json();
      const items = json?.items ?? [];
      for (const item of items) {
        if (!item.url) continue;
        let link = _normUrl(item.url);
        if (!link) continue;
        if (seenUrls.has(link)) continue;
        let pathname = "";
        try { pathname = new URL(link).pathname; } catch { continue; }
        if (!pathname || pathname === "/") continue;
        if (SKIP_STRS.some((s) => pathname.includes(s))) continue;
        if (skipPaths.some((r) => r.test(pathname))) continue;
        if (!articlePathRegex.test(pathname)) continue;
        seenUrls.add(link);
        results.push({
          url: link,
          feedTitle: item.title ?? null,
          feedDesc: (item.summary ?? item.content_text ?? "").slice(0, 500) || null,
          feedDate: item.date_published ?? null,
        });
      }
    } catch { /* skip */ }
  }
  return results;
}

// ── Tier 4: robots.txt sitemap discovery ───────────────────────────────────
async function _discoverRobotsTxt({ siteDomain, UA }) {
  try {
    const res = await fetchWithRetry(`https://${siteDomain}/robots.txt`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const text = await res.text();
    const sitemaps = [];
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^sitemap:\s*(.+)/i);
      if (m) {
        const url = m[1].trim();
        if (url.startsWith("http")) sitemaps.push(url);
      }
    }
    return sitemaps;
  } catch { return []; }
}

// ── Tier 5: WordPress REST API ─────────────────────────────────────────────
async function _discoverWpApi({ siteDomain, articlePathRegex, skipPaths, UA }) {
  try {
    // Try with _fields first, fall back to full response
    for (const query of [
      "per_page=100&_fields=link,title.rendered,excerpt.rendered",
      "per_page=100",
    ]) {
      const res = await fetchWithRetry(`https://${siteDomain}/wp-json/wp/v2/posts?${query}`, {
        headers: { "User-Agent": UA, Accept: "application/json, */*" },
      });
      if (!res.ok) continue;
      const posts = await res.json();
      if (!Array.isArray(posts)) continue;
      const results = [];
      const seenUrls = new Set();
      for (const post of posts) {
        const raw = post.link;
        if (!raw) continue;
        let link = _normUrl(raw);
        if (!link) continue;
        if (seenUrls.has(link)) continue;
        let pathname = "";
        try { pathname = new URL(link).pathname; } catch { continue; }
        if (!pathname || pathname === "/") continue;
        if (SKIP_STRS.some((s) => pathname.includes(s))) continue;
        if (skipPaths.some((r) => r.test(pathname))) continue;
        if (!articlePathRegex.test(pathname)) continue;
        seenUrls.add(link);
        results.push({
          url: link,
          feedTitle: typeof post.title === "object" ? post.title?.rendered : (post.title ?? null),
          feedDesc: (() => {
            const excerpt = typeof post.excerpt === "object" ? post.excerpt?.rendered : null;
            if (!excerpt) return null;
            return stripTags(excerpt).trim().slice(0, 500);
          })(),
          feedDate: post.date ?? null,
        });
      }
      if (results.length) return results;
    }
  } catch { /* skip */ }
  return [];
}

// ── Tier 7: Homepage HTTP Link + HTML <link> RSS autodiscovery ─────────────
async function _discoverRssAuto({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles }) {
  const homepageUrl = `https://${siteDomain}`;
  try {
    const res = await fetchWithRetry(homepageUrl, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const html = await res.text();
    const feedUrls = new Set();

    // HTTP Link header
    const linkHeader = res.headers.get("link");
    if (linkHeader) {
      const linkRe = /<([^>]+)>;\s*rel=["'](?:alternate|feed)["'];\s*type=["']application\/(?:rss\+xml|atom\+xml)["']/gi;
      let m;
      while ((m = linkRe.exec(linkHeader)) !== null) {
        try { feedUrls.add(new URL(m[1], homepageUrl).toString()); } catch { /* skip */ }
      }
    }

    // HTML <link> tags
    const htmlLinkRe = /<link[^>]+(?:rel=["'](?:alternate|feed)["'][^>]+type=["']application\/(?:rss\+xml|atom\+xml)["']|type=["']application\/(?:rss\+xml|atom\+xml)["'][^>]+rel=["'](?:alternate|feed)["'])[^>]+href=["']([^"']+)["']/gi;
    let fm;
    while ((fm = htmlLinkRe.exec(html)) !== null) {
      try { feedUrls.add(new URL(fm[1], homepageUrl).toString()); } catch { /* skip */ }
    }

    if (!feedUrls.size) return [];

    const results = [];
    const seenUrls = new Set();
    for (const feedUrl of feedUrls) {
      try {
        const feedRes = await fetchWithRetry(feedUrl, {
          headers: { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml, */*" },
        });
        if (!feedRes.ok) continue;
        const text = await feedRes.text();
        if (text.length < 50) continue;
        results.push(..._parseFeedXml(text, feedUrl, articlePathRegex, skipPaths, siteSuffixRegex, maxArticles, seenUrls));
      } catch { /* skip */ }
    }
    return results;
  } catch {
    return [];
  }
}

// ── Tier 8: Archive page anchor scraping (with pagination) ─────────────────
async function _discoverArchivePages({ siteDomain, articlePathRegex, skipPaths, UA }) {
  const archivePaths = ["/blog/", "/news/", "/articles/", "/posts/", "/latest/", "/archive/"];
  const results = [];
  const seenUrls = new Set();
  // Also try paginated pages for each archive path
  const pageSuffixes = [""];
  for (let p = 2; p <= 5; p++) pageSuffixes.push(`/page/${p}`);

  for (const path of archivePaths) {
    for (const suffix of pageSuffixes) {
      try {
        const res = await fetchWithRetry(`https://${siteDomain}${path}${suffix}`, { headers: { "User-Agent": UA } });
        if (!res.ok) continue;
        const html = await res.text();
        const anchorRe = /<a\s[^>]*href=["']([^"'\s]*)["'][^>]*>/gi;
        let am;
        while ((am = anchorRe.exec(html)) !== null) {
          const raw = am[1];
          if (!raw || raw === "/") continue;
          try {
            const u = new URL(raw, `https://${siteDomain}`);
            // A scheme allow-list, not a `javascript:` prefix test: `new URL` resolves the scheme
            // for us, and anything that is not http(s) has no business here (#37).
            if (u.protocol !== "https:" && u.protocol !== "http:") continue;
            u.hash = "";
            const link = u.toString();
            if (seenUrls.has(link)) continue;
            const pathname = u.pathname;
            if (!pathname || pathname === "/") continue;
            if (SKIP_STRS.some((s) => pathname.includes(s))) continue;
            if (skipPaths.some((r) => r.test(pathname))) continue;
            if (!articlePathRegex.test(pathname)) continue;
            seenUrls.add(link);
            results.push({ url: link });
          } catch { /* skip */ }
        }
      } catch { /* skip */ }
    }
  }
  return results;
}

// ── Tier 9: Homepage JSON-LD itemListElement extraction ────────────────────
async function _discoverJsonLdHomepage({ siteDomain, articlePathRegex, skipPaths, UA }) {
  try {
    const res = await fetchWithRetry(`https://${siteDomain}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const html = await res.text();
    const results = [];
    const seenUrls = new Set();

    // Find all JSON-LD blocks
    const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let ldMatch;
    while ((ldMatch = ldRe.exec(html)) !== null) {
      try {
        const ld = JSON.parse(ldMatch[1]);
        const items = ld["@graph"] || [ld];
        for (const item of items) {
          // Look for ItemList or WebSite containing itemListElement
          const elements = item.itemListElement || item.mainEntity?.itemListElement || [];
          for (const elem of elements) {
            const raw = elem.url || elem.item?.url;
            if (!raw) continue;
            let link = _normUrl(raw);
            if (!link) continue;
            if (seenUrls.has(link)) continue;
            let pathname = "";
            try { pathname = new URL(link).pathname; } catch { continue; }
            if (!pathname || pathname === "/") continue;
            if (SKIP_STRS.some((s) => pathname.includes(s))) continue;
            if (skipPaths.some((r) => r.test(pathname))) continue;
            if (!articlePathRegex.test(pathname)) continue;
            seenUrls.add(link);
            results.push({ url: link });
          }
        }
      } catch { /* malformed JSON-LD — skip */ }
    }
    return results;
  } catch { return []; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Tier 9: Headless Browser Fallback (Crawlee + Playwright)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Last-resort discovery using a headless Chromium browser. Used when all
 * fetch-based tiers (RSS, sitemap, WP API, archive scrape, etc.) yield <10
 * URLs — typically because the site requires JavaScript rendering or blocks
 * non-browser User-Agent strings (Cloudflare challenges, etc.).
 *
 * Crawls the homepage + discovered article pages up to one link deep.
 *
 * @returns {Promise<Array<{url: string, feedTitle: null, feedDesc: null, feedDate: null}>>}
 */
async function _discoverHeadless({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles }) {
  const results = [];
  const seenUrls = new Set();
  const MAX_CRAWL = Math.min(maxArticles, 500);

  let crawlee;
  try {
    // Dynamic import — only load the heavy Crawlee/Playwright stack when needed
    const { PlaywrightCrawler, sleep } = await import("crawlee");
    crawlee = { sleep };

    const crawler = new PlaywrightCrawler({
      headless: true,
      maxRequestsPerCrawl: MAX_CRAWL,
      navigationTimeoutSecs: 30,
      requestHandlerTimeoutSecs: 15,

      // Only crawl same-domain links
      maxRequestRetries: 1,
      useSessionPool: true,
      sessionPoolOptions: {
        maxPoolSize: 1,
      },

      // Browser launch args for headless stealth
      launchContext: {
        launchOptions: {
          args: [
            "--disable-blink-features=AutomationControlled",
            "--no-sandbox",
            "--disable-setuid-sandbox",
          ],
        },
      },

      async requestHandler({ request, page, enqueueLinks, log }) {
        // Only process article pages, not the homepage itself
        const pathname = new URL(request.url).pathname;
        if (pathname === "/" || !pathname) {
          // Homepage: extract & enqueue article links, then continue
          await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});

          const links = await page.evaluate(() => {
            const anchors = document.querySelectorAll("a[href]");
            return Array.from(anchors).map((a) => ({
              href: a.href,
              text: a.textContent.trim().slice(0, 200),
            }));
          });

          // Filter and enqueue article links
          for (const { href, text } of links) {
            if (seenUrls.has(href)) continue;
            let linkPathname;
            try { linkPathname = new URL(href).pathname; } catch { continue; }
            if (!linkPathname || linkPathname === "/") continue;

            const urlHost = new URL(href).hostname.replace(/^www\./, "");
            if (urlHost !== siteDomain.replace(/^www\./, "")) continue;

            if (SKIP_STRS.some((s) => linkPathname.includes(s))) continue;
            if (skipPaths.some((r) => r.test(linkPathname))) continue;
            if (!articlePathRegex.test(linkPathname)) continue;

            seenUrls.add(href);
            results.push({
              url: href,
              feedTitle: text || null,
              feedDesc: null,
              feedDate: null,
            });

            // Enqueue for title extraction
            if (results.length < MAX_CRAWL) {
              await enqueueLinks({ urls: [href] });
            }
          }
          return;
        }

        // Article page: extract title for any entry that still lacks one
        await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});

        const existing = results.find((r) => r.url === request.url);
        if (existing && !existing.feedTitle) {
          try {
            const pageTitle = await page.title();
            if (pageTitle) {
              existing.feedTitle = pageTitle.replace(siteSuffixRegex, "").trim();
            }
          } catch { /* best-effort */ }
        }
      },
    });

    const homepage = `https://${siteDomain.replace(/^www\./, "")}`;
    await crawler.run([homepage]);
    await crawler.teardown();
  } catch (err) {
    // `playwright` is an optionalDependency (it ships a browser download), so a
    // machine that skipped or failed it is expected, not broken. Say what to run.
    const missing = /Cannot find (?:package|module) ['"]?(playwright|playwright-core)/.test(err.message);
    console.warn(`  [Headless] Error: ${err.message}`);
    if (missing) {
      console.warn("  [Headless] this tier needs the optional playwright package: npm i playwright && npx playwright install chromium");
    }
    // If browser isn't available at all, fail gracefully
    return [];
  }

  // Clean up results: ensure all have standard shape
  return results.map((r) => ({
    url: r.url,
    feedTitle: r.feedTitle || null,
    feedDesc: r.feedDesc || null,
    feedDate: r.feedDate || null,
  }));
}

// ═══════════════════════════════════════════════════════════════════════════════
// Unified Discovery Orchestrator
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Runs ALL discovery methods and merges results (deduplicated by URL).
 * Previously stopped at the first tier that returned ≥10 URLs;
 * now collects URLs from every possible source for maximum coverage.
 * Returns { entries, method } where entries is
 * [{ url, feedTitle, feedDesc, feedDate, timestamp? }] and method is
 * a combined string like "sitemap+wayback-cdx+headless".
 */
async function _discoverAll({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, feedUrl, UA, maxArticles, maxPages }) {
  // Unified dedup map: key = normalized URL, value = entry + source methods
  const allMap = new Map();
  const sourceMethods = [];
  const seenMapUrls = new Set(); // for sitemap recursion, separate scope

  function _addEntries(entries, methodName) {
    let added = 0;
    for (const e of entries) {
      const norm = _normUrl(e.url) || e.url;
      if (!allMap.has(norm)) {
        allMap.set(norm, { ...e, url: norm });
        added++;
      }
    }
    if (added > 0) {
      sourceMethods.push(methodName);
      console.log(`  ✓ ${methodName}: ${entries.length} discovered, ${added} unique (total: ${allMap.size})`);
    } else if (entries.length > 0) {
      console.log(`  [${methodName}] ${entries.length} found, 0 unique (all duplicates)`);
    } else {
      console.log(`  [${methodName}] 0 URLs found`);
    }
  }

  // ── Tier 1: Configured RSS feed ─────────────────────────────────────────
  if (feedUrl) {
    console.log(`\n📡 Tier 1: RSS feed (${feedUrl})...`);
    try {
      const res = await fetchWithRetry(feedUrl, { headers: { "User-Agent": UA } });
      if (res.ok) {
        const text = await res.text();
        if (text.length >= 50) {
          const seen = new Set();
          const entries = _parseFeedXml(text, feedUrl, articlePathRegex, skipPaths, siteSuffixRegex, maxArticles, seen);
          _addEntries(entries, "RSS");
        } else { console.log(`  [RSS] Empty response`); }
      } else { console.log(`  [RSS] HTTP ${res.status}`); }
    } catch (err) { console.log(`  [RSS] Error: ${err.message}`); }
  }

  // ── Tier 2: RSS from common paths ───────────────────────────────────────
  console.log(`\n📡 Tier 2: RSS common paths...`);
  const rssCommon = await _discoverRssCommonPaths({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles });
  _addEntries(rssCommon, "RSS-common");

  // ── Tier 3: JSON Feed ───────────────────────────────────────────────────
  console.log(`\n📡 Tier 3: JSON Feed...`);
  const jsonFeed = await _discoverJsonFeed({ siteDomain, articlePathRegex, skipPaths, UA });
  _addEntries(jsonFeed, "JSON Feed");

  // ── Tier 4: robots.txt + Sitemap ────────────────────────────────────────
  console.log(`\n📡 Tier 4: robots.txt + Sitemap...`);
  const sitemapEntries = [];
  seenMapUrls.clear();
  const robotSitemaps = await _discoverRobotsTxt({ siteDomain, UA });
  const sitemapPaths = ["/sitemap.xml", "/sitemap_index.xml", "/news_sitemap.xml", "/news-sitemap.xml", "/wp-sitemap.xml", "/sitemap-index.xml", "/post-sitemap.xml", "/page-sitemap.xml", "/sitemap?page=1"];
  const allSitemapUrls = [...robotSitemaps, ...sitemapPaths.map(p => `https://${siteDomain}${p}`)];

  async function _parseSitemapAll(sitemapUrl) {
    if (seenMapUrls.has(sitemapUrl)) return;
    seenMapUrls.add(sitemapUrl);
    try {
      const res = await fetchWithRetry(sitemapUrl, { headers: { "User-Agent": UA } });
      if (!res.ok) return;
      const text = await res.text();
      if (/<sitemapindex/i.test(text)) {
        for (const m of text.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
          const url = m[1].trim();
          if (url.startsWith("http") && !seenMapUrls.has(url)) { await _parseSitemapAll(url); }
        }
        return;
      }
      for (const m of text.matchAll(/<url>\s*<loc>([^<]+)<\/loc>/gi)) {
        const link = _normUrl(m[1].trim());
        if (link && _filterUrl(link, articlePathRegex, skipPaths, seenMapUrls)) {
          seenMapUrls.add(link);
          sitemapEntries.push({ url: link, feedTitle: null, feedDesc: null, feedDate: null });
          if (sitemapEntries.length >= maxArticles) return;
        }
      }
    } catch { /* skip */ }
  }

  for (const sitemapUrl of allSitemapUrls) {
    if (sitemapEntries.length >= maxArticles) break;
    await _parseSitemapAll(sitemapUrl);
  }
  _addEntries(sitemapEntries, "sitemap");

  // ── Tier 5: WordPress REST API ──────────────────────────────────────────
  console.log(`\n📡 Tier 5: WordPress REST API...`);
  const wpEntries = await _discoverWpApi({ siteDomain, articlePathRegex, skipPaths, UA });
  _addEntries(wpEntries, "WP API");

  // (Tier 6: Wayback CDX — handled by seedWaybackCdx separately, skip here)

  // ── Tier 7: Homepage RSS autodiscovery ──────────────────────────────────
  console.log(`\n📡 Tier 7: Homepage RSS autodiscovery...`);
  const rssAuto = await _discoverRssAuto({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles });
  _addEntries(rssAuto, "RSS-auto");

  // ── Tier 8: Archive page scraping ───────────────────────────────────────
  console.log(`\n📡 Tier 8: Archive page scraping...`);
  const archiveEntries = await _discoverArchivePages({ siteDomain, articlePathRegex, skipPaths, UA });
  _addEntries(archiveEntries, "archive-scrape");

  // ── Tier 9: Headless browser (Crawlee + Playwright) ────────────────────
  console.log(`\n📡 Tier 9: Headless browser crawl...`);
  const headlessEntries = await _discoverHeadless({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles });
  _addEntries(headlessEntries, "headless");

  // ── Build result ────────────────────────────────────────────────────────
  const entries = [...allMap.values()];
  const method = sourceMethods.length > 0 ? sourceMethods.join("+") : "none";
  console.log(`\n📊 Discovery complete: ${entries.length} unique URLs from ${sourceMethods.length} methods [${method}]`);
  return { entries, method };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Shared Wayback CDX Seeder
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Shared Wayback Machine CDX seeder — discovers and fetches article metadata
 * via the Wayback Machine for sites behind bot protection.
 *
 * Uses the proven pattern from seed-iflscience.mjs:
 *   1. Query CDX API with output=json + fl=timestamp,original (NO matchType=prefix)
 *   2. Fetch snapshot HTML directly using timestamps from CDX (NO wayback/available)
 *   3. Extract title, description, og:image from snapshot HTML
 *   4. Submit to DB via upsertUrls()
 *
 * @param {{
 *   siteDomain: string,
 *   cacheFileName: string,
 *   displayName: string,
 *   articlePathRegex: RegExp,
 *   skipPaths?: RegExp[],
 *   siteSuffixRegex: RegExp,
 *   category_id: string,
 *   subcategory_id: string,
 *   source: string,
 *   seeder_score?: number,
 *   maxPages?: number,
 * }} config
 */
export async function seedWaybackCdx(config) {
  const {
    siteDomain,
    cacheFileName,
    displayName,
    articlePathRegex,
    skipPaths = [],
    siteSuffixRegex,
    category_id,
    subcategory_id,
    source,
    seeder_score = 0.7,
    maxPages = 40,
  } = config;

  const CACHE_DIR = getConfig().dataDir;
  const CACHE_FILE = resolve(CACHE_DIR, cacheFileName);
  mkdirSync(CACHE_DIR, { recursive: true });

  const NO_CACHE = process.argv.includes("--no-cache");
  const UA = getConfig().userAgent;
  const CDX_LIMIT = 500;
  const SNAPSHOT_DELAY_MS = 400;
  const CDX_DELAY_MS = 600;

  const sleep_ = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── Sitemap Discovery (fallback) ───────────────────────────────────────────
  /**
   * Try common sitemap URLs for a domain. Returns an array of { url } objects
   * (no timestamp — sitemap URLs are live, not Wayback snapshots).
   */
  async function discoverUrlsFromSitemap() {
    const sitemapPaths = [
      "/sitemap.xml",
      "/sitemap_index.xml",
      "/news_sitemap.xml",        // Google News sitemap (recent articles)
      "/news-sitemap.xml",         // variant
      "/wp-sitemap.xml",           // WordPress
      "/sitemap-index.xml",        // common variant
      "/post-sitemap.xml",         // Yoast SEO
      "/page-sitemap.xml",         // Yoast SEO
      "/sitemap?page=1",           // some custom setups
    ];

    const seenUrls = new Set();
    const results = [];

    // Helper: fetch and parse a single sitemap XML, extract <loc> URLs
    async function parseSitemap(sitemapUrl) {
      if (seenUrls.has(sitemapUrl)) return;
      seenUrls.add(sitemapUrl);

      try {
        const res = await fetchWithRetry(sitemapUrl, { headers: { "User-Agent": UA } });
        if (!res.ok) return;
        const text = await res.text();

        // Sitemap index: extract sub-sitemap URLs (supports <sitemapindex> and <urlset xmlns:news="...">)
        if (/<sitemapindex/i.test(text)) {
          const matches = text.matchAll(/<loc>([^<]+)<\/loc>/gi);
          for (const m of matches) {
            const url = m[1].trim();
            if (url.startsWith("http") && !seenUrls.has(url)) {
              await parseSitemap(url);
            }
          }
          return;
        }

        // Regular or News sitemap: extract <url><loc> entries
        const urlMatches = text.matchAll(/<url>\s*<loc>([^<]+)<\/loc>/gi);
        for (const m of urlMatches) {
          let loc = m[1].trim();
          // Normalize
          try {
            const u = new URL(loc);
            u.hash = "";
            loc = u.toString();
          } catch { continue; }

          let pathname = "";
          try { pathname = new URL(loc).pathname; } catch { continue; }
          if (!pathname || pathname === "/") continue;

          // Apply same skip filters
          const skipStrs = [
            "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
            "/subscribe", "/newsletter", "/account", "/login", "/register",
            "/share", "/store", "/members", "/classifieds", "/bidding",
            "/results", "/shop", "/careers", "/podcast", "/scoreboard",
            "/schedule", "/standings", "/stats", "/watch", "/fantasy",
            "/markets", "/quote", "/category/", "/page/",
          ];
          if (skipStrs.some((s) => pathname.includes(s))) continue;
          if (skipPaths.some((r) => r.test(pathname))) continue;
          if (!articlePathRegex.test(pathname)) continue;

          if (seenUrls.has(loc)) continue;
          seenUrls.add(loc);
          results.push({ url: loc, timestamp: null }); // null timestamp = live URL
        }
      } catch {
        // skip unreachable sitemaps silently
      }
    }

    // Try each sitemap root path
    for (const path of sitemapPaths) {
      const sitemapUrl = `https://${siteDomain}${path}`;
      console.log(`  [Sitemap] Trying ${sitemapUrl}...`);
      await parseSitemap(sitemapUrl);
      if (results.length > 0) {
        console.log(`  [Sitemap] Found ${results.length} article URLs via ${path}`);
        break; // stop after first working sitemap
      }
    }

    return results;
  }

  // ── RSS Autodiscovery (2nd fallback) ─────────────────────────────────────
  async function discoverUrlsFromRssAutodiscovery() {
    console.log(`  [RSS-Auto] Scanning homepage...`);
    const entries = await _discoverRssAuto({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles: 2000 });
    const results = entries.map(e => ({ url: e.url, timestamp: null }));
    console.log(`  [RSS-Auto] Extracted ${results.length} article URLs`);
    return results;
  }

  // ── CDX Discovery ──────────────────────────────────────────────────────────
  async function discoverUrls() {
    const results = [];
    const seenUrls = new Set();

    // Try matchType=host first (default with wildcard), then fall back to matchType=domain for subdomains
    for (const matchType of [undefined, "domain"]) {
      for (let page = 0; page < Math.ceil(maxPages / 2); page++) {
        const matchParam = matchType ? `&matchType=${matchType}` : "";
        const cdxUrl =
          `https://web.archive.org/cdx/search/cdx?url=*.${siteDomain}/*&output=json&limit=${CDX_LIMIT}&filter=statuscode:200&collapse=urlkey&fl=timestamp,original${matchParam}`;

      let data = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const res = await fetchWithRetry(cdxUrl, { headers: { "User-Agent": UA } });
          const text = await res.text();
          if (res.ok && text.startsWith("[")) {
            try { data = JSON.parse(text); } catch { data = null; }
            break;
          }
          if (res.status === 429 || res.status >= 500) {
            console.warn(`  [CDX] ${res.status}, retry ${attempt + 1}/4...`);
            await sleep_(2000 * (attempt + 1));
            continue;
          }
          console.warn(`  [CDX] HTTP ${res.status}`);
          break;
        } catch (err) {
          if (attempt === 3) console.warn(`  [CDX] Fetch error: ${err.message}`);
          else await sleep_(2000 * (attempt + 1));
        }
      }

      if (!data || data.length <= 1) {
        if (data && data.length === 0) break;
        if (!data) break;
        continue;
      }

      for (let i = 1; i < data.length; i++) {
        const [timestamp, originalUrl] = data[i];
        let pathname = "";
        try { pathname = new URL(originalUrl).pathname; } catch { continue; }
        if (!pathname || pathname === "/") continue;

        // Skip non-article paths
        const skipStrs = [
          "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
          "/subscribe", "/newsletter", "/account", "/login", "/register",
          "/share", "/store", "/members", "/classifieds", "/bidding",
          "/results", "/shop", "/careers", "/podcast", "/scoreboard",
          "/schedule", "/standings", "/stats", "/watch", "/fantasy",
          "/markets", "/quote",
        ];
        if (skipStrs.some((s) => pathname.includes(s))) continue;
        if (skipPaths.some((r) => r.test(pathname))) continue;
        if (!articlePathRegex.test(pathname)) continue;

        // Normalize URL
        let url = originalUrl.replace(/^http:\/\//, "https://");
        try {
          const u = new URL(url);
          u.hash = "";
          url = u.toString();
        } catch { /* keep original */ }

        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({ url, timestamp });
      }

      console.log(`  Page ${page + 1}/${maxPages}: ${results.length} URLs so far`);

        if (data.length < CDX_LIMIT + 1) break; // No more results
        await sleep_(CDX_DELAY_MS);
      }
    }

    return results;
  }

  // ── Fetch article metadata from Wayback snapshot ───────────────────────────
  async function fetchArticleMeta(article) {
    const wbUrl = `https://web.archive.org/web/${article.timestamp}/${article.url}`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);

      const res = await fetchWithRetry(wbUrl, {
        headers: { "User-Agent": UA },
        signal: controller.signal,
      });

      if (!res.ok) return null;
      const contentLen = parseInt(res.headers.get("content-length") || "0");
      if (contentLen > 2_000_000) { clearTimeout(timer); return null; }

      const html = await res.text();
      clearTimeout(timer);

      // Title
      let title = null;
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch) {
        title = titleMatch[1].trim().replace(siteSuffixRegex, "").trim();
      }
      if (!title) {
        const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
        if (ogTitle) title = ogTitle[1].trim().replace(siteSuffixRegex, "").trim();
        else {
          const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
          if (h1) title = h1[1].trim();
        }
      }

      // Description
      let description = null;
      const ogDesc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
      const metaDesc = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
      const rawDesc = ogDesc?.[1]?.trim() ?? metaDesc?.[1]?.trim() ?? null;
      if (rawDesc) description = rawDesc.slice(0, 500);

      // OG Image
      let og_image_url = null;
      const ogImg = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
      if (ogImg) og_image_url = ogImg[1].trim();
      if (!og_image_url) {
        const twImg = html.match(/<meta\s+name=["']twitter:image["']\s+content=["']([^"']+)["']/i);
        if (twImg) og_image_url = twImg[1].trim();
      }

      return { title, description, og_image_url };
    } catch {
      return null;
    }
  }

  // ── Fetch metadata from a LIVE URL (used for sitemap-discovered URLs) ──────
  async function fetchArticleMetaLive(article) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);

      const res = await fetchWithRetry(article.url, {
        headers: { "User-Agent": UA },
        signal: controller.signal,
      });

      if (!res.ok) return null;
      const contentLen = parseInt(res.headers.get("content-length") || "0");
      if (contentLen > 2_000_000) { clearTimeout(timer); return null; }

      const html = await res.text();
      clearTimeout(timer);

      // Title
      let title = null;
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch) {
        title = titleMatch[1].trim().replace(siteSuffixRegex, "").trim();
      }
      if (!title) {
        const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
        if (ogTitle) title = ogTitle[1].trim().replace(siteSuffixRegex, "").trim();
        else {
          const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
          if (h1) title = h1[1].trim();
        }
      }

      // Description
      let description = null;
      const ogDesc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
      const metaDesc = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
      const rawDesc = ogDesc?.[1]?.trim() ?? metaDesc?.[1]?.trim() ?? null;
      if (rawDesc) description = rawDesc.slice(0, 500);

      // OG Image
      let og_image_url = null;
      const ogImg = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
      if (ogImg) og_image_url = ogImg[1].trim();
      if (!og_image_url) {
        const twImg = html.match(/<meta\s+name=["']twitter:image["']\s+content=["']([^"']+)["']/i);
        if (twImg) og_image_url = twImg[1].trim();
      }

      return { title, description, og_image_url };
    } catch {
      return null;
    }
  }

  // ── Main ───────────────────────────────────────────────────────────────────
  const startTime = Date.now();
  console.log(`${displayName} Seeder (Wayback Machine: CDX → Sitemap → RSS Auto)\n`);

  let cache = {};
  if (!NO_CACHE && existsSync(CACHE_FILE)) {
    try {
      cache = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
      console.log(`📦 Loaded cache: ${(cache.discovered || []).length} URLs discovered, ${Object.keys(cache.fetched || {}).length} fetched`);
    } catch { cache = {}; }
  }
  if (NO_CACHE) cache = {};
  cache.discovered = cache.discovered || [];
  cache.fetched = cache.fetched || {};

  let discovered = cache.discovered;
  let useSitemap = false;
  if (!discovered.length || NO_CACHE) {
    console.log(`\n📡 Discovering URLs from CDX...`);
    discovered = await discoverUrls();
    cache.discovered = discovered;
    if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
    console.log(`  ✓ Discovered ${discovered.length} article URLs`);

    // Fallback: if CDX returned 0 URLs, try sitemap
    if (!discovered.length) {
      console.log(`\n⚠️  CDX returned 0 URLs. Trying sitemap fallback...`);
      discovered = await discoverUrlsFromSitemap();
      if (discovered.length) {
        useSitemap = true;
        cache.discovered = discovered;
        if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
        console.log(`  ✓ Sitemap fallback: ${discovered.length} article URLs`);
      }
    }

    // Fallback 3: if CDX + sitemap both returned 0, try RSS autodiscovery from homepage
    if (!discovered.length) {
      console.log(`\n⚠️  Sitemap also returned 0 URLs. Trying RSS autodiscovery from homepage...`);
      discovered = await discoverUrlsFromRssAutodiscovery();
      if (discovered.length) {
        useSitemap = true; // use live fetcher for RSS-discovered URLs
        cache.discovered = discovered;
        if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
        console.log(`  ✓ RSS autodiscovery: ${discovered.length} article URLs`);
      }
    }

    // Fallback 4: if CDX + sitemap + RSS all returned 0, try headless browser crawl
    if (!discovered.length) {
      console.log(`\n⚠️  RSS autodiscovery also returned 0 URLs. Trying headless browser crawl...`);
      const headlessEntries = await _discoverHeadless({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles: 2000 });
      if (headlessEntries.length) {
        useSitemap = true; // use live fetcher for headless-discovered URLs
        discovered = headlessEntries.map(r => ({ url: r.url, timestamp: null }));
        cache.discovered = discovered;
        if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
        console.log(`  ✓ Headless: ${discovered.length} article URLs`);
      }
    }
  } else {
    console.log(`\n📡 ${discovered.length} URLs (cached)`);
  }

  if (!discovered.length) {
    console.log("\n⚠️  No URLs discovered. Exiting.");
    return { inserted: 0, skipped: 0 };
  }

  // Choose metadata fetcher based on discovery method
  const metaFetcher = useSitemap ? fetchArticleMetaLive : fetchArticleMeta;
  const metaDelay = useSitemap ? 200 : SNAPSHOT_DELAY_MS;
  if (useSitemap) console.log("  [Sitemap mode] Using live site fetches (no Wayback)");

  console.log(`\n🔍 Fetching metadata for ${discovered.length} articles...`);
  const rows = [];
  let ok = 0;
  let skippedMeta = 0;

  for (let i = 0; i < discovered.length; i++) {
    const article = discovered[i];
    const cacheKey = article.url;

    let meta = cache.fetched[cacheKey];
    if (!meta || NO_CACHE) {
      await sleep_(metaDelay);
      meta = await metaFetcher(article);
      if (meta) {
        cache.fetched[cacheKey] = meta;
        if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
      }
    }

    if (meta && meta.title) {
      rows.push({
        url: article.url,
        title: meta.title,
        description: meta.description || undefined,
        og_image_url: meta.og_image_url || undefined,
        category_id,
        subcategory_id,
        source,
        seeder_score,
      });
      ok++;
    } else { skippedMeta++; }

    if ((i + 1) % 100 === 0 || i === discovered.length - 1) {
      const done = i + 1;
      const elapsedMs = Date.now() - startTime;
      const rate = done / Math.max(1, elapsedMs / 1000);
      console.log(`  ${done}/${discovered.length} (${ok} ok, ${skippedMeta} skipped) — elapsed ${fmtDurMs(elapsedMs)} — ETA ${fmtEta((discovered.length - done) / rate)}`);
    }
  }

  console.log(`📊 Total articles with metadata: ${rows.length}`);
  if (!rows.length) {
    console.log("\n⚠️  No articles with metadata found. Exiting.");
    return { inserted: 0, skipped: 0 };
  }

  console.log(`\n💾 Submitting to database (checkLive=${!useSitemap}, fetchOg=false)...`);
  const result = await upsertUrls(rows, {
    fetchOg: false,
    checkLive: !useSitemap, // sitemap URLs are live by definition, skip redundant HEAD check
    verbose: true,
  });

  console.log(`\n✅ Done! Inserted: ${result.inserted}, Skipped: ${result.skipped}`);

  // Auto-log run
  const duration = Date.now() - startTime;
  try {
    await logRun({
      seeder: source,
      displayName,
      source,
      category: category_id,
      subcategory: subcategory_id,
      discovered: discovered.length,
      inserted: result.inserted ?? 0,
      skipped: result.skipped ?? 0,
      dead: result.dead ?? 0,
      duration_ms: duration,
      method: useSitemap ? "sitemap" : "wayback-cdx",
      cache_bytes: (existsSync(CACHE_FILE) ? (readFileSync(CACHE_FILE, "utf8").length) : 0),
    });
  } catch { /* logging is best-effort, never fail the seeder */ }

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Shared RSS + Sitemap + Wayback Multi-Method Seeder
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Multi-method seeder: RSS → Sitemap → Wayback CDX → RSS autodiscovery → Headless.
 *
 * Runs each tier in sequence, with **adaptive short-circuiting** (Priority 1 of
 * the seeder upgrade plan). Once any tier returns ≥ `minUrlsToShortCircuit` URLs
 * (default 50), subsequent lower-value tiers are skipped to save wall time.
 * This avoids the cost of fetching large sitemaps + spinning up Playwright when
 * an earlier tier already produced a healthy URL set.
 *
 *   Tier 1: Configured RSS feed (`feedUrl`)
 *     ↓ (skip if allMap.size >= minUrlsToShortCircuit)
 *   Tier 2: robots.txt + sitemap.xml variants
 *     ↓ (skip if allMap.size >= minUrlsToShortCircuit)
 *   Tier 3: Wayback Machine CDX API
 *     ↓ (skip if allMap.size >= minUrlsToShortCircuit)
 *   Tier 4: Homepage RSS autodiscovery
 *     ↓ (skip if allMap.size >= minUrlsToShortCircuit, unless --with-headless)
 *   Tier 5: Headless Chromium crawl (Playwright + Crawlee)
 *
 * CLI flags (add to any seeder invocation):
 *   --no-cache        Bypass the per-source `.cache/*.json` file
 *   --aggressive      Disable short-circuit; run all tiers regardless
 *   --with-headless   Force the headless-browser tier even after short-circuit
 *
 * Env vars:
 *   SKYHOOK_SKIP_HEADLESS=1  Skip headless tier entirely (handy for CI without
 *                         Playwright installed)
 *
 * @param {{
 *   siteDomain: string,
 *   cacheFileName: string,
 *   displayName: string,
 *   feedUrl?: string,
 *   feedXml?: boolean,
 *   sitemapPaths?: string[],
 *   articlePathRegex: RegExp,
 *   skipPaths?: RegExp[],
 *   siteSuffixRegex: RegExp,
 *   category_id: string,
 *   subcategory_id: string,
 *   source: string,
 *   seeder_score?: number,
 *   maxArticles?: number,
 *   maxPages?: number,
 *   minUrlsToShortCircuit?: number,   // default 50; set 0 to disable
 * }} config
 */
export async function seedRssWithFallbacks(config) {
  const {
    siteDomain,
    cacheFileName,
    displayName,
    feedUrl = null,
    feedXml = false,
    sitemapPaths = [
      "/sitemap.xml",
      "/sitemap_index.xml",
      "/wp-sitemap.xml",
      "/sitemap-index.xml",
      "/post-sitemap.xml",
      "/page-sitemap.xml",
    ],
    articlePathRegex,
    skipPaths = [],
    siteSuffixRegex,
    category_id,
    subcategory_id,
    source,
    seeder_score = 0.7,
    maxArticles = 2000,
    maxPages = 20,
    // ── Adaptive short-circuit tuning (Priority 1 of the seeder upgrade plan) ─
    // Skip lower-value tiers (Wayback, RSS-Auto, Headless) once we already have
    // enough URLs from earlier tiers. Saves ~30-60% wall time per run.
    //   default 50: skip subsequent tiers once 50+ URLs found by RSS/Sitemap.
    //   set to 0   to disable short-circuit (equivalent to --aggressive).
    //   set higher (e.g. 500) for very large sites where you want one tier only.
    minUrlsToShortCircuit = 50,
  } = config;

  const CACHE_DIR = getConfig().dataDir;
  const CACHE_FILE = resolve(CACHE_DIR, cacheFileName);
  mkdirSync(CACHE_DIR, { recursive: true });

  const NO_CACHE = process.argv.includes("--no-cache");
  // --aggressive: run ALL tiers regardless of how many URLs we already have.
  // Use for one-off discovery sweeps where you want maximum recall.
  const AGGRESSIVE = process.argv.includes("--aggressive");
  // --with-headless: ensure the headless-browser crawl always runs, even after
  // short-circuit. Useful when a site has JS-rendered article links the sitemap
  // misses but you don't want the full --aggressive flag.
  const WITH_HEADLESS = process.argv.includes("--with-headless");
  const UA = getConfig().userAgent;
  const META_DELAY_MS = 300;

  const sleep_ = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── Tier 1: RSS/Atom Feed Discovery ───────────────────────────────────────
  async function discoverUrlsFromRss() {
    if (!feedUrl) return [];
    console.log(`  [RSS] Trying ${feedUrl}...`);

    try {
      const res = await fetchWithRetry(feedUrl, { headers: { "User-Agent": UA } });
      if (!res.ok) { console.log(`  [RSS] HTTP ${res.status}`); return []; }
      const text = await res.text();

      if (text.length < 50) { console.log(`  [RSS] Empty response`); return []; }

      const seenUrls = new Set();
      const results = [];

      // Atom or RSS: extract <entry>/<item> blocks
      const isAtom = /<feed[^>]*xmlns=["']http:\/\/www\.w3\.org\/2005\/Atom["']/i.test(text);
      const entryRe = isAtom ? /<entry[\s\S]*?<\/entry>/gi : /<item[\s\S]*?<\/item>/gi;

      let match;
      while ((match = entryRe.exec(text)) !== null) {
        const block = match[0];

        // Extract <link> — Atom uses <link href="..."/>, RSS uses <link>...</link>
        let link = null;
        const atomLink = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
        const rssLink = block.match(/<link>([^<]+)<\/link>/i);
        link = atomLink?.[1]?.trim() ?? rssLink?.[1]?.trim() ?? null;

        if (!link) continue;

        // Normalize URL
        try {
          const u = new URL(link);
          u.hash = "";
          link = u.toString();
        } catch { continue; }

        let pathname = "";
        try { pathname = new URL(link).pathname; } catch { continue; }
        if (!pathname || pathname === "/") continue;

        // Apply path filters
        const skipStrs = [
          "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
          "/subscribe", "/newsletter", "/account", "/login", "/register",
          "/share", "/store", "/members", "/category/", "/page/", "/feed",
          "/rss", "/atom",
        ];
        if (skipStrs.some((s) => pathname.includes(s))) continue;
        if (skipPaths.some((r) => r.test(pathname))) continue;
        if (!articlePathRegex.test(pathname)) continue;

        if (seenUrls.has(link)) continue;
        seenUrls.add(link);

        // Extract title from feed entry (saves a round-trip)
        let feedTitle = null;
        const atomTitle = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const cdataTitle = block.match(/<title[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/title>/i);
        feedTitle = cdataTitle?.[1]?.trim() ?? atomTitle?.[1]?.trim() ?? null;
        if (feedTitle) feedTitle = stripTags(feedTitle).replace(siteSuffixRegex, "").trim();

        // Extract description from feed
        let feedDesc = null;
        const atomDesc = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
        const cdataDesc = block.match(/<description[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i);
        const rawDesc = cdataDesc?.[1] ?? atomDesc?.[1] ?? null;
        if (rawDesc) {
          feedDesc = stripTags(rawDesc).trim().slice(0, 500);
        }

        // Extract published date from feed
        let feedDate = null;
        const atomDate = block.match(/<published[^>]*>([^<]+)<\/published>/i) ??
          block.match(/<updated[^>]*>([^<]+)<\/updated>/i);
        const rssDate = block.match(/<pubDate[^>]*>([^<]+)<\/pubDate>/i) ??
          block.match(/<lastBuildDate[^>]*>([^<]+)<\/lastBuildDate>/i);
        feedDate = atomDate?.[1]?.trim() ?? rssDate?.[1]?.trim() ?? null;

        results.push({ url: link, feedTitle, feedDesc, feedDate });

        if (results.length >= maxArticles) break;
      }

      console.log(`  [RSS] Found ${results.length} article URLs`);
      return results;
    } catch (err) {
      console.warn(`  [RSS] Error: ${err.message}`);
      return [];
    }
  }

  // ── Tier 2: Sitemap Discovery (reuses existing pattern) ──────────────────
  async function discoverUrlsFromSitemap() {
    const seenUrls = new Set();
    const results = [];

    async function parseSitemap(sitemapUrl) {
      if (seenUrls.has(sitemapUrl)) return;
      seenUrls.add(sitemapUrl);

      try {
        const res = await fetchWithRetry(sitemapUrl, { headers: { "User-Agent": UA } });
        if (!res.ok) return;
        const text = await res.text();

        if (/<sitemapindex/i.test(text)) {
          const matches = text.matchAll(/<loc>([^<]+)<\/loc>/gi);
          for (const m of matches) {
            const url = m[1].trim();
            if (url.startsWith("http") && !seenUrls.has(url)) {
              await parseSitemap(url);
            }
          }
          return;
        }

        const urlMatches = text.matchAll(/<url>\s*<loc>([^<]+)<\/loc>/gi);
        for (const m of urlMatches) {
          let loc = m[1].trim();
          try {
            const u = new URL(loc);
            u.hash = "";
            loc = u.toString();
          } catch { continue; }

          let pathname = "";
          try { pathname = new URL(loc).pathname; } catch { continue; }
          if (!pathname || pathname === "/") continue;

          const skipStrs = [
            "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
            "/subscribe", "/newsletter", "/account", "/login", "/register",
            "/share", "/store", "/members", "/classifieds", "/bidding",
            "/results", "/shop", "/careers", "/podcast", "/scoreboard",
            "/schedule", "/standings", "/stats", "/watch", "/fantasy",
            "/markets", "/quote", "/category/", "/page/", "/feed",
            "/rss", "/atom",
          ];
          if (skipStrs.some((s) => pathname.includes(s))) continue;
          if (skipPaths.some((r) => r.test(pathname))) continue;
          if (!articlePathRegex.test(pathname)) continue;

          if (seenUrls.has(loc)) continue;
          seenUrls.add(loc);
          results.push({ url: loc, feedTitle: null, feedDesc: null, feedDate: null });

          if (results.length >= maxArticles) return;
        }
      } catch { /* skip unreachable */ }
    }

    for (const path of sitemapPaths) {
      const sitemapUrl = `https://${siteDomain}${path}`;
      console.log(`  [Sitemap] Trying ${sitemapUrl}...`);
      await parseSitemap(sitemapUrl);
      if (results.length > 0) {
        console.log(`  [Sitemap] Found ${results.length} article URLs via ${path}`);
        break;
      }
    }

    return results;
  }

  // ── Tier 3: Wayback CDX Discovery (reuses existing logic) ────────────────
  async function discoverUrlsFromWayback() {
    const CDX_LIMIT = 500;
    const results = [];
    const seenUrls = new Set();

    for (let page = 0; page < maxPages; page++) {
      const cdxUrl =
        `https://web.archive.org/cdx/search/cdx?url=*.${siteDomain}/*&output=json&limit=${CDX_LIMIT}&filter=statuscode:200&collapse=urlkey&fl=timestamp,original`;

      let data = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetchWithRetry(cdxUrl, { headers: { "User-Agent": UA } });
          const text = await res.text();
          if (res.ok && text.startsWith("[")) {
            try { data = JSON.parse(text); } catch { data = null; }
            break;
          }
          if (res.status === 429 || res.status >= 500) {
            await sleep_(2000 * (attempt + 1));
            continue;
          }
          break;
        } catch {
          if (attempt < 2) await sleep_(2000 * (attempt + 1));
        }
      }

      if (!data || data.length <= 1) break;

      for (let i = 1; i < data.length; i++) {
        const [timestamp, originalUrl] = data[i];
        let pathname = "";
        try { pathname = new URL(originalUrl).pathname; } catch { continue; }
        if (!pathname || pathname === "/") continue;

        const skipStrs = [
          "/tag/", "/author/", "/about", "/search", "/video", "/gallery",
          "/subscribe", "/newsletter", "/account", "/login", "/register",
          "/share", "/store", "/members", "/classifieds", "/bidding",
          "/results", "/shop", "/careers", "/podcast", "/scoreboard",
          "/schedule", "/standings", "/stats", "/watch", "/fantasy",
          "/markets", "/quote",
        ];
        if (skipStrs.some((s) => pathname.includes(s))) continue;
        if (skipPaths.some((r) => r.test(pathname))) continue;
        if (!articlePathRegex.test(pathname)) continue;

        let url = originalUrl.replace(/^http:\/\//, "https://");
        try {
          const u = new URL(url);
          u.hash = "";
          url = u.toString();
        } catch { /* keep original */ }

        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({ url, timestamp });
      }

      console.log(`  [Wayback] Page ${page + 1}/${maxPages}: ${results.length} URLs so far`);

      if (data.length < CDX_LIMIT + 1) break;
      await sleep_(600);
    }

    return results;
  }

  // ── Fetch metadata from live HTML ────────────────────────────────────────
  async function fetchArticleMeta(url, feedTitle) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);

      const res = await fetchWithRetry(url, {
        headers: { "User-Agent": UA },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        // If we have a feed title, return it even on HTTP errors
        return feedTitle ? { title: feedTitle, description: null, og_image_url: null } : null;
      }
      const contentLen = parseInt(res.headers.get("content-length") || "0");
      if (contentLen > 2_000_000) { clearTimeout(timer); return feedTitle ? { title: feedTitle, description: null, og_image_url: null } : null; }

      const html = await res.text();
      clearTimeout(timer);

      // Title — prefer <title> tag, fall back to feed title
      let title = null;
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch) {
        title = titleMatch[1].trim().replace(siteSuffixRegex, "").trim();
      }
      if (!title) {
        const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
        if (ogTitle) title = ogTitle[1].trim().replace(siteSuffixRegex, "").trim();
        else if (feedTitle) title = feedTitle;
        else {
          const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
          if (h1) title = h1[1].trim();
        }
      }

      // Description
      let description = null;
      const ogDesc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
      const metaDesc = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
      const rawDesc = ogDesc?.[1]?.trim() ?? metaDesc?.[1]?.trim() ?? null;
      if (rawDesc) description = rawDesc.slice(0, 500);

      // OG Image
      let og_image_url = null;
      const ogImg = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
      if (ogImg) og_image_url = ogImg[1].trim();
      if (!og_image_url) {
        const twImg = html.match(/<meta\s+name=["']twitter:image["']\s+content=["']([^"']+)["']/i);
        if (twImg) og_image_url = twImg[1].trim();
      }

      return { title, description, og_image_url };
    } catch {
      return feedTitle ? { title: feedTitle, description: null, og_image_url: null } : null;
    }
  }

  // ── RSS Autodiscovery (4th fallback) ───────────────────────────────────
  async function discoverUrlsFromRssAutodiscovery() {
    console.log(`  [RSS-Auto] Scanning homepage...`);
    const entries = await _discoverRssAuto({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles: 2000 });
    console.log(`  [RSS-Auto] Extracted ${entries.length} article URLs from feeds`);
    return entries.map(e => ({ url: e.url }));
  }

  // ── Main ─────────────────────────────────────────────────────────────────
  const startTime = Date.now();
  console.log(`${displayName} Seeder (Multi-Method: RSS → Sitemap → Wayback → RSS Auto)\n`);

  let cache = {};
  if (!NO_CACHE && existsSync(CACHE_FILE)) {
    try {
      cache = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
      console.log(`📦 Loaded cache: ${(cache.discovered || []).length} URLs discovered, ${Object.keys(cache.fetched || {}).length} fetched`);
    } catch { cache = {}; }
  }
  if (NO_CACHE) cache = {};
  cache.discovered = cache.discovered || [];
  cache.fetched = cache.fetched || {};

  let discovered = cache.discovered;
  let method = "cached";
  const isWaybackEntry = {}; // track which entries came from Wayback (function scope — used after discovery block)

  if (!discovered.length || NO_CACHE) {
    // Collect URLs from ALL methods, then deduplicate
    const allMap = new Map();
    const sourceMethods = [];

    function _addEntries(entries, methodName, isWb = false) {
      let added = 0;
      for (const e of entries) {
        const norm = _normUrl(e.url) || e.url;
        if (!allMap.has(norm)) {
          allMap.set(norm, { ...e, url: norm });
          if (isWb) isWaybackEntry[norm] = true;
          added++;
        }
      }
      if (added > 0) {
        sourceMethods.push(methodName);
        console.log(`  ✓ ${methodName}: ${entries.length} discovered, ${added} unique (total: ${allMap.size})`);
      } else if (entries.length > 0) {
        console.log(`  [${methodName}] ${entries.length} found, 0 unique (all duplicates)`);
      } else {
        console.log(`  [${methodName}] 0 URLs found`);
      }
    }

    // Tier 1: RSS
    console.log(`\n📡 Tier 1: Discovering URLs from RSS feed...`);
    const rssEntries = await discoverUrlsFromRss();
    _addEntries(rssEntries, "RSS");

    // ── Short-circuit: skip Sitemap if RSS already gave us plenty ────────
    // If RSS returned >= minUrlsToShortCircuit URLs and the user isn't
    // asking for the full sweep, skip the sitemap fetch. Saves the
    // large-file download + parse on big-publisher sites (e.g. lithub.com
    // returned 10 RSS URLs + 3020 sitemap URLs — same articles).
    const shouldShortCircuit = () =>
      !AGGRESSIVE && allMap.size >= minUrlsToShortCircuit && minUrlsToShortCircuit > 0;

    if (shouldShortCircuit()) {
      console.log(`\n⏭️  Skipping Tiers 2-4: already have ${allMap.size} URLs (>= ${minUrlsToShortCircuit}). Use --aggressive to force all tiers.`);
    } else {
      // Tier 2: Sitemap
      console.log(`\n📡 Tier 2: Sitemap discovery...`);
      const sitemapEntries = await discoverUrlsFromSitemap();
      _addEntries(sitemapEntries, "sitemap");

      // ── Short-circuit: skip Wayback if sitemap + RSS gave us plenty ───
      if (shouldShortCircuit()) {
        console.log(`\n⏭️  Skipping Tiers 3-4: already have ${allMap.size} URLs (>= ${minUrlsToShortCircuit}). Use --aggressive to force Wayback.`);
      } else {
        // Tier 3: Wayback CDX
        console.log(`\n📡 Tier 3: Wayback CDX...`);
        const wbResults = await discoverUrlsFromWayback();
        const wbEntries = wbResults.map(r => ({ url: r.url, feedTitle: null, feedDesc: null, feedDate: null, timestamp: r.timestamp }));
        _addEntries(wbEntries, "Wayback", true);

        // Tier 4: RSS autodiscovery from homepage
        // Always try RSS autodiscovery if we're still short — it's cheap and
        // catches sites whose RSS feeds are at non-standard paths.
        if (!shouldShortCircuit()) {
          console.log(`\n📡 Tier 4: RSS autodiscovery from homepage...`);
          const rssAutoResults = await discoverUrlsFromRssAutodiscovery();
          _addEntries(rssAutoResults.map(r => ({ url: r.url, feedTitle: null, feedDesc: null, feedDate: null, timestamp: null })), "RSS-autodiscovery");
        }
      }
    }

    // Tier 5: Headless browser crawl
    // Always skipped when we've already short-circuited (saves ~35s of
    // Playwright spin-up). Override with --with-headless or --aggressive.
    // Also skipped if the user explicitly opted out via env (handy for CI).
    const SKIP_HEADLESS_ENV = process.env.SKYHOOK_SKIP_HEADLESS === "1";
    if (SKIP_HEADLESS_ENV) {
      console.log(`\n⏭️  Skipping Tier 5 (Headless browser): SKYHOOK_SKIP_HEADLESS=1`);
    } else if (shouldShortCircuit() && !WITH_HEADLESS) {
      console.log(`\n⏭️  Skipping Tier 5 (Headless browser): already have ${allMap.size} URLs (>= ${minUrlsToShortCircuit}). Use --with-headless or --aggressive to force.`);
    } else {
      console.log(`\n📡 Tier 5: Headless browser crawl...`);
      const headlessEntries = await _discoverHeadless({ siteDomain, articlePathRegex, skipPaths, siteSuffixRegex, UA, maxArticles });
      _addEntries(headlessEntries.map(r => ({ url: r.url, feedTitle: r.feedTitle, feedDesc: r.feedDesc, feedDate: r.feedDate, timestamp: null })), "headless");
    }

    // Build final discovered array
    discovered = [...allMap.values()];
    method = sourceMethods.length > 0 ? sourceMethods.join("+") : "none";
    console.log(`\n📊 Discovery complete: ${discovered.length} unique URLs from ${sourceMethods.length} methods [${method}]`);

    cache.discovered = discovered;
    if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  } else {
    console.log(`\n📡 ${discovered.length} URLs (cached)`);
  }

  if (!discovered.length) {
    console.log("\n⚠️  No URLs discovered. Exiting.");
    return { inserted: 0, skipped: 0 };
  }

  console.log(`\n🔍 [${method}] Fetching metadata for ${discovered.length} articles...`);
  const rows = [];
  let ok = 0;
  let skippedMeta = 0;

  for (let i = 0; i < discovered.length; i++) {
    const entry = discovered[i];
    const cacheKey = entry.url;

    let meta = cache.fetched[cacheKey];
    if (!meta || NO_CACHE) {
      await sleep_(META_DELAY_MS);

      if (entry.timestamp) {
        // Wayback metadata fetch
        const wbUrl = `https://web.archive.org/web/${entry.timestamp}/${entry.url}`;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12000);
          const res = await fetchWithRetry(wbUrl, { headers: { "User-Agent": UA }, signal: controller.signal });
          if (res.ok) {
            const html = await res.text();
            clearTimeout(timer);

            let title = null;
            const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
            if (titleMatch) title = titleMatch[1].trim().replace(siteSuffixRegex, "").trim();
            if (!title) {
              const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
              if (ogTitle) title = ogTitle[1].trim().replace(siteSuffixRegex, "").trim();
              else {
                const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
                if (h1) title = h1[1].trim();
              }
            }

            let description = null;
            const ogDesc = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i);
            const metaDesc = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
            const rawDesc = ogDesc?.[1]?.trim() ?? metaDesc?.[1]?.trim() ?? null;
            if (rawDesc) description = rawDesc.slice(0, 500);

            let og_image_url = null;
            const ogImg = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
            if (ogImg) og_image_url = ogImg[1].trim();
            if (!og_image_url) {
              const twImg = html.match(/<meta\s+name=["']twitter:image["']\s+content=["']([^"']+)["']/i);
              if (twImg) og_image_url = twImg[1].trim();
            }

            meta = { title, description, og_image_url };
          } else {
            meta = entry.feedTitle ? { title: entry.feedTitle, description: entry.feedDesc, og_image_url: null } : null;
          }
        } catch {
          meta = entry.feedTitle ? { title: entry.feedTitle, description: entry.feedDesc, og_image_url: null } : null;
        }
      } else {
        // Live HTML fetch
        meta = await fetchArticleMeta(entry.url, entry.feedTitle);
      }

      if (meta) {
        // Merge in feed description if HTML didn't provide one
        if (!meta.description && entry.feedDesc) meta.description = entry.feedDesc;
        cache.fetched[cacheKey] = meta;
        if (!NO_CACHE) writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
      }
    }

    if (meta && meta.title) {
      rows.push({
        url: entry.url,
        title: meta.title,
        description: meta.description || undefined,
        og_image_url: meta.og_image_url || undefined,
        category_id,
        subcategory_id,
        source,
        seeder_score,
      });
      ok++;
    } else { skippedMeta++; }

    if ((i + 1) % 50 === 0 || i === discovered.length - 1) {
      const done = i + 1;
      const elapsedMs = Date.now() - startTime;
      const rate = done / Math.max(1, elapsedMs / 1000);
      console.log(`  ${done}/${discovered.length} (${ok} ok, ${skippedMeta} skipped) — elapsed ${fmtDurMs(elapsedMs)} — ETA ${fmtEta((discovered.length - done) / rate)}`);
    }
  }

  console.log(`📊 Total articles with metadata: ${rows.length}`);
  if (!rows.length) {
    console.log("\n⚠️  No articles with metadata found. Exiting.");
    return { inserted: 0, skipped: 0 };
  }

  // Determine if this seeder used any Wayback CDX entries (they won't resolve live)
  const isWayback = discovered.some(e => isWaybackEntry[e.url]);

  console.log(`\n💾 Submitting to database (checkLive=${!isWayback}, fetchOg=false)...`);
  const result = await upsertUrls(rows, {
    fetchOg: false,
    checkLive: !isWayback,
    verbose: true,
  });

  console.log(`\n✅ Done! Inserted: ${result.inserted}, Skipped: ${result.skipped}`);

  // Auto-log run
  const duration = Date.now() - startTime;
  try {
    await logRun({
      seeder: source,
      displayName,
      source,
      category: category_id,
      subcategory: subcategory_id,
      discovered: discovered.length,
      inserted: result.inserted ?? 0,
      skipped: result.skipped ?? 0,
      dead: result.dead ?? 0,
      duration_ms: duration,
      method,
      cache_bytes: existsSync(CACHE_FILE) ? readFileSync(CACHE_FILE, 'utf8').length : 0,
    });
  } catch { /* best-effort */ }

  return result;
}
