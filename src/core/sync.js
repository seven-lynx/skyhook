/**
 * sync.js — merge Pi ⇄ PC staged results with URL dedup, and push to storage.
 *
 * The controller/worker model keeps the PC as the canonical owner of the DB;
 * the Pi (worker) stages locally and ships results back. `pullPeer()` merges a
 * peer's staged rows into the local set (first-writer-wins by URL), and
 * `pushStagedToStorage()` replays the merged set into the configured storage
 * adapter (which dedups again via its conflict key).
 */
import { readStaged, writeStagedSource, mergeRows, groupBySource } from "./staged.js";
import { createStorage } from "../adapters/storage/index.js";
import { getConfig } from "../config.js";
import { pullStaged } from "./remote.js";

export function mergedRows({ key = "url" } = {}) {
  return mergeRows([readStaged()], key);
}

/**
 * Push the merged staged set into the configured storage.
 *
 * `dryRun` answers "what would change" through the adapter's own `findExisting()` and writes
 * nothing; `source` and `limit` narrow the set so one seeder, or one batch, can be pushed
 * deliberately. A provider that cannot answer — no `findExisting`, or one that declares
 * `reportsExisting: false` because the rows it is measured against are the file it appends to —
 * says so in `note` rather than reporting a made-up count.
 */
export async function pushStagedToStorage({ key = "url", dryRun = false, source = null, limit = null } = {}) {
  const storage = await createStorage(getConfig());
  try {
    let rows = mergedRows({ key });
    if (source) rows = rows.filter((r) => r.source === source);
    if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);

    if (!rows.length) {
      return dryRun
        ? { dryRun: true, total: 0, present: null, new: null, note: "there is nothing staged to push" }
        : { pushed: 0, skipped: 0, total: 0 };
    }

    if (dryRun) {
      if (typeof storage.findExisting !== "function" || storage.reportsExisting === false) {
        return {
          dryRun: true,
          total: rows.length,
          present: null,
          new: null,
          note: `the "${storage.provider}" adapter cannot report what is already stored`,
        };
      }
      const existing = await storage.findExisting(rows.map((r) => r.url));
      const present = rows.filter((r) => existing.has(r.url)).length;
      return { dryRun: true, total: rows.length, present, new: rows.length - present };
    }

    const result = await storage.upsert(rows);
    return { pushed: result.inserted ?? 0, skipped: result.skipped ?? 0, total: rows.length };
  } finally {
    await storage.close?.();
  }
}

/** Merge a peer's staged rows into local staged files (dedup by URL). */
export function mergeRemoteRows(remoteRows, { key = "url" } = {}) {
  const before = readStaged();
  const merged = mergeRows([before, remoteRows], key);
  let written = 0;
  for (const [src, rows] of groupBySource(merged)) written += writeStagedSource(src, rows);
  return { total: merged.length, added: merged.length - before.length, sources: groupBySource(merged).size, written };
}

/** Pull a peer's staged rows and merge them locally. */
export async function pullPeer(peer) {
  const data = await pullStaged(peer);
  const remoteRows = Array.isArray(data.rows) ? data.rows : (Array.isArray(data) ? data : []);
  return mergeRemoteRows(remoteRows);
}
