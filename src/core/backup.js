/**
 * backup.js — a copy of Skyhook's local state that a crash cannot corrupt.
 *
 * The files worth keeping are not documents: three SQLite databases (seeder state, the offline
 * tagging DB and the known-URL dedup index) that the tagger and the scheduler write while this
 * runs. Copying them with `copyFileSync` is wrong — a WAL database mid-write copies as a torn file
 * plus a separate `-wal` the reader never sees — so each one goes through SQLite's own online
 * backup API (`db.backup()`), which is safe against a concurrent writer and produces one file.
 *
 * The small JSON files (settings, the schedule manifest, the descriptions map) are plain copies:
 * they are written atomically by `writeFileSync`, so a copy is a state that existed.
 *
 * Everything lands in `<dataDir>/backups/<stamp>/`, with a `manifest.json` naming what was copied
 * and how big it was, and `--keep` prunes the oldest directories. Nothing here talks to a network
 * or to a user's database: a backup is local state, and it belongs beside the rest of it.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, join } from "path";
import Database from "better-sqlite3";
import { getConfig } from "../config.js";

/** `20260101-093000` — sortable, and readable without a decoder. */
export function stampOf(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** Where a run writes: `<dataDir>/backups`. */
export function backupRoot(config = getConfig()) {
  return join(config.dataDir, "backups");
}

/** The SQLite files this install actually has, as `[key, path]`. */
export function databaseFiles(config = getConfig()) {
  return [
    ["state", config.stateDb],
    ["offline", config.pipeline?.offlineDb],
    ["known-urls", config.pipeline?.knownUrlsDb],
  ].filter(([, file]) => file && existsSync(file));
}

/** The JSON files that make up the rest of the local state, as `[key, path]`. */
export function stateFiles(config = getConfig()) {
  return [
    ["settings", config.settingsFile],
    ["manifest", config.manifestFile],
    ["descriptions", config.descriptionsFile],
  ].filter(([, file]) => file && existsSync(file));
}

/**
 * Keep at most `keep` timestamped directories, newest first.
 *
 * Only names in the stamp shape are candidates, so a hand-made folder in `backups/` is never
 * deleted by a retention policy it did not ask for.
 */
export function pruneBackups(root, keep) {
  if (!(keep > 0) || !existsSync(root)) return [];
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{8}-\d{6}$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
  const doomed = dirs.slice(keep);
  for (const name of doomed) rmSync(join(root, name), { recursive: true, force: true });
  return doomed;
}

/**
 * Back up every configured database and state file.
 *
 * `dryRun` reports exactly what a real run would copy and creates nothing - the same list, from the
 * same probe, so the two cannot drift. `now` is injectable because two runs inside one second would
 * otherwise share a stamp, and the retention test needs two distinct directories.
 */
export async function backupLocalState({
  dir = null, keep = 2, dryRun = false, includeStaged = false, now = new Date(),
} = {}) {
  const config = getConfig();
  const root = dir ? join(dir) : backupRoot(config);
  const stamp = stampOf(now);
  const target = join(root, stamp);

  const databases = databaseFiles(config);
  const state = stateFiles(config);
  const stagedDir = config.stagedDir;
  const staged = includeStaged && stagedDir && existsSync(stagedDir)
    ? readdirSync(stagedDir).filter((f) => f.endsWith(".jsonl"))
    : [];

  const files = [];
  if (!dryRun) mkdirSync(target, { recursive: true });

  for (const [key, source] of databases) {
    const name = basename(source);
    if (!dryRun) {
      // `readonly` still serves the backup API: SQLite reads, the destination is written.
      const db = new Database(source, { readonly: true });
      try {
        await db.backup(join(target, name));
      } finally {
        db.close();
      }
    }
    files.push({ key, name, source, kind: "sqlite", bytes: statSync(source).size });
  }

  for (const [key, source] of state) {
    const name = basename(source);
    if (!dryRun) copyFileSync(source, join(target, name));
    files.push({ key, name, source, kind: "json", bytes: statSync(source).size });
  }

  if (staged.length) {
    if (!dryRun) mkdirSync(join(target, "staged"), { recursive: true });
    for (const file of staged) {
      const source = join(stagedDir, file);
      if (!dryRun) copyFileSync(source, join(target, "staged", file));
      files.push({ key: "staged", name: join("staged", file), source, kind: "jsonl", bytes: statSync(source).size });
    }
  }

  const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
  if (!dryRun) {
    writeFileSync(join(target, "manifest.json"), JSON.stringify({
      createdAt: now.toISOString(),
      files: files.map(({ key, name, kind, bytes }) => ({ key, name, kind, bytes })),
      totalBytes,
    }, null, 2) + "\n", "utf8");
  }

  // Pruning after the copy, so a failed run never costs the previous good backup.
  const pruned = dryRun ? [] : pruneBackups(root, keep);
  return { root, target, stamp, files, totalBytes, pruned, dryRun };
}
