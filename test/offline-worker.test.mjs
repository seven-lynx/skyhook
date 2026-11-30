/**
 * offline-worker.test.mjs — what a requeue costs and when it stops.
 *
 * The one behaviour worth a test is the queue's post-condition: `tag` marks
 * what the model answered, and a URL the model answered with no surviving tag
 * is *recorded as such*. Without that record a requeue re-selects it every
 * pass, so the tail never reaches zero (#19) — the failure this file exists to
 * keep out. The model is a stubbed `fetch`; the DB is a temp directory.
 *
 * The failure side is the other half: a retry has to find the failures *any*
 * pass recorded (`task:<key>:failed` from a gap task, not only `llm:failed`),
 * and the reported count is the outstanding markers rather than a tally that
 * can only grow (#86, #87). The lock is the third: a worker that was stopped
 * hard leaves `.tagger.lock` behind, and whether the next run is refused is
 * decided by that file's owner, not only by its age (#88).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import Database from "better-sqlite3";
import { runOfflineTagWorker } from "../src/adapters/tagging/offline-worker.js";

const root = process.cwd();
const SOURCE = "llm";

function fixture(name) {
  const dir = join(root, `.tmp-worker-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "offline.db");
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE urls (
    id TEXT PRIMARY KEY, title TEXT, description TEXT, url TEXT,
    approved INTEGER, inactive INTEGER, category_id TEXT, subcategory_id TEXT)`);
  const insert = db.prepare(
    "INSERT INTO urls (id, title, description, url, approved, inactive) VALUES (?, ?, ?, ?, 1, 0)",
  );
  insert.run("u1", "A page the model can tag", null, "https://a.example/x");
  insert.run("u2", "A page it answers with nothing", null, "https://b.example/y");
  db.close();
  return { dir, dbPath };
}

/** Answers the first batch by index, and every later one with no tags. */
function stubModel() {
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const user = body.messages.map((m) => m.content).join("\n");
    calls.push(user);
    const count = [...user.matchAll(/\[URL \d+\]/g)].length;
    const first = calls.length === 1;
    const results = Array.from({ length: count }, (_, i) => ({
      url_index: i,
      tags: first && i === 0 ? [{ slug: "technology", confidence: 0.9 }] : [],
      attributes: { audience_level: "general", content_type: "other", depth: "medium", tone: "neutral", is_news: false },
      quality: { url_type: "other", quality_score: 5, flags: {} },
    }));
    const content = JSON.stringify({ results });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return calls;
}

const opts = (dbPath) => ({
  dbPath,
  provider: { id: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" },
  model: "test-model",
  prompt: "Tag the URLs.",
  validTags: ["technology"],
  modelSource: SOURCE,
  batchSize: 25,
});

function markers(dbPath) {
  const db = new Database(dbPath);
  try {
    return Object.fromEntries(["u1", "u2"].map((id) => [
      id,
      db.prepare("SELECT model_source FROM local_url_tagged_by WHERE url_id = ? ORDER BY model_source")
        .all(id).map((r) => r.model_source),
    ]));
  } finally { db.close(); }
}

function tagCount(dbPath, id) {
  const db = new Database(dbPath);
  try {
    return db.prepare("SELECT COUNT(*) AS c FROM local_url_tags WHERE url_id = ?").get(id).c;
  } finally { db.close(); }
}

/** Plant the markers a pass wrote before this run, as the catch block writes
 *  them: `<source>:failed`, where a gap task's source is `task:<key>`. */
function seedMarkers(dbPath, pairs) {
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_url_tagged_by (
      url_id TEXT NOT NULL, model_source TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (url_id, model_source))`);
    const insert = db.prepare("INSERT OR IGNORE INTO local_url_tagged_by (url_id, model_source) VALUES (?, ?)");
    for (const [id, source] of pairs) insert.run(id, source);
  } finally { db.close(); }
}

/** Fails at once. A TimeoutError is the one case `callLLM` does not retry with
 *  exponential backoff, so a test does not spend 30 s asleep. */
function failingModel() {
  globalThis.fetch = async () => {
    const err = new Error("timed out waiting for the model");
    err.name = "TimeoutError";
    throw err;
  };
}

function checkpointFailed(dbPath) {
  const db = new Database(dbPath);
  try {
    return db.prepare("SELECT total_failed FROM local_tagging_progress WHERE id = 1").get().total_failed;
  } finally { db.close(); }
}

const original = globalThis.fetch;

test("an answered URL with no tag is recorded, not left for the next pass", async () => {
  const { dir, dbPath } = fixture("notags");
  const calls = stubModel();
  try {
    const result = await runOfflineTagWorker(opts(dbPath));
    assert.equal(result.processed, 2, "both URLs were answered");
    assert.equal(calls.length, 1);
    assert.deepEqual(markers(dbPath), {
      u1: [SOURCE],
      u2: [SOURCE, `${SOURCE}:no-tags`],
    });
    assert.equal(tagCount(dbPath, "u1"), 1, "the tagged URL keeps its tag");
    assert.equal(tagCount(dbPath, "u2"), 0, "no tag was invented for it");

    // A requeue now finds nothing to ask: the tail converged, which is the
    // whole point of the marker.
    const requeue = await runOfflineTagWorker({ ...opts(dbPath), requeueUntagged: true });
    assert.equal(calls.length, 1, "the requeue spent no model call");
    assert.equal(requeue.processed, 2, "and processed nothing new");

    // The way back is explicit, and it selects exactly the given-up rows.
    await runOfflineTagWorker({ ...opts(dbPath), reaskNoTags: true });
    assert.equal(calls.length, 2);
    assert.match(calls[1], /b\.example\/y/);
    assert.doesNotMatch(calls[1], /a\.example\/x/, "a tagged URL is not re-asked");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #50: `--max` is a run budget. It was compared against `totalProcessed`, which is seeded from the
// persisted checkpoint, so on a DB that had been tagged before, `--max 1` exited immediately and
// `--max N` processed `N - checkpoint` URLs — the only way to run a bounded probe was to read
// `total_processed` out of `skyhook status` and ask for `checkpoint + n`.
test("--max bounds this run, not the lifetime checkpoint", async () => {
  const { dir, dbPath } = fixture("max");
  const calls = stubModel();
  try {
    const seeded = new Database(dbPath);
    seeded.prepare("INSERT INTO urls (id, title, description, url, approved, inactive) VALUES (?, ?, ?, ?, 1, 0)")
      .run("u3", "A third page", null, "https://c.example/z");
    seeded.close();

    // One full pass creates and fills the checkpoint table.
    const first = await runOfflineTagWorker(opts(dbPath));
    assert.equal(first.processed, 3, "the whole fixture was tagged");

    // ...then give the DB the history the issue measured, and queue one more URL.
    const history = new Database(dbPath);
    history.prepare("UPDATE local_tagging_progress SET total_processed = 1000 WHERE id = 1").run();
    history.prepare("INSERT INTO urls (id, title, description, url, approved, inactive) VALUES (?, ?, ?, ?, 1, 0)")
      .run("u4", "A bounded probe", null, "https://d.example/w");
    history.close();

    const before = calls.length;
    const bounded = await runOfflineTagWorker({ ...opts(dbPath), max: 1 });

    assert.equal(bounded.processedThisRun, 1, "--max counts this run, not the lifetime total");
    assert.equal(bounded.processed, 1001, "the checkpoint still advances by what the run did");
    assert.equal(calls.length, before + 1, "exactly one model call");
    assert.match(calls[calls.length - 1], /d\.example\/w/, "the run took the queued URL, not the checkpoint");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #86: the Retry card runs `tag --retry-failed` with no `--task`, and its select
// matched only `llm:failed`. A gap task records `task:<key>:failed`, so the card
// selected zero rows and the job exited 0 having done nothing — the failure the
// button promised to retry sat there while the count stayed up.
test("--retry-failed selects a gap task's failures, not only the base pass's", async () => {
  const { dir, dbPath } = fixture("gapretry");
  const calls = stubModel();
  try {
    seedMarkers(dbPath, [["u1", "task:fill-category:failed"], ["u2", `${SOURCE}:failed`]]);
    const run = await runOfflineTagWorker({ ...opts(dbPath), retryFailed: true });

    assert.equal(calls.length, 1, "one batch carrying both failed rows");
    assert.match(calls[0], /a\.example\/x/, "the gap task's failure is retried");
    assert.match(calls[0], /b\.example\/y/, "and so is the base pass's");
    assert.equal(run.processedThisRun, 2);
    assert.deepEqual(markers(dbPath), {
      u1: [SOURCE],
      u2: [SOURCE, `${SOURCE}:no-tags`],
    }, "a successful answer clears the marker, whichever source wrote it");
    assert.equal(run.failed, 0, "nothing is still owed");
    assert.equal(checkpointFailed(dbPath), 0, "and the checkpoint agrees, so the card can clear");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #87: the count was `totalFailed += urls.length` over a value seeded from the
// checkpoint. A requeue re-offers the rows a batch just failed on, so a dead
// endpoint made the loop charge five failed attempts over two URLs to a count of
// ten markers that numbered two — and a retry that succeeded could not lower it.
test("the failed count is the outstanding failures, not a running tally", async () => {
  const { dir, dbPath } = fixture("failcount");
  try {
    failingModel();
    const failed = await runOfflineTagWorker({ ...opts(dbPath), requeueUntagged: true });
    assert.equal(failed.failed, 2, "two URLs failed, however often the batch was retried");
    assert.equal(checkpointFailed(dbPath), 2, "the checkpoint carries that same number");

    stubModel();
    const retried = await runOfflineTagWorker({ ...opts(dbPath), retryFailed: true });
    assert.equal(retried.processedThisRun, 2, "the retry took both failures");
    assert.equal(retried.failed, 0, "a successful retry clears the count");
    assert.equal(checkpointFailed(dbPath), 0);
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});


// #88: a stop that runs no handler — the GUI's `taskkill /F`, a crash, a closed
// terminal — leaves `.tagger.lock` behind, and the next `tag` refused for fifteen
// minutes because staleness was the file's *age* and nothing else. The pid in the
// file is the fact that decides it.
test("a lock naming a worker that is gone is reclaimed at once", async () => {
  const { dir, dbPath } = fixture("deadlock");
  const lockPath = join(dir, ".tagger.lock");
  const calls = stubModel();
  try {
    // A real process that has already exited, so the probe is the real one:
    // `spawnSync` reaps it, and its pid is gone by the time this returns.
    const gone = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" });
    assert.equal(gone.status, 0, "the fixture process ran");
    writeFileSync(lockPath, JSON.stringify({ pid: gone.pid, startedAt: new Date().toISOString() }));

    const result = await runOfflineTagWorker(opts(dbPath));
    assert.equal(result.processed, 2, "the run proceeded past the dead worker's lock");
    assert.equal(calls.length, 1, "and spent its model call on the queue");
    assert.equal(existsSync(lockPath), false, "the lock it took is released on the way out");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock naming a live worker is still refused", async () => {
  const { dir, dbPath } = fixture("livelock");
  const lockPath = join(dir, ".tagger.lock");
  const calls = stubModel();
  const held = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  try {
    writeFileSync(lockPath, held);
    await assert.rejects(() => runOfflineTagWorker(opts(dbPath)), /lock file is fresh/);
    assert.equal(calls.length, 0, "no model call was spent");
    assert.equal(readFileSync(lockPath, "utf8"), held, "the live worker's lock is left alone");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

// A payload no pid can be read out of keeps the age rule: a truncated write or a
// hand-made file is not evidence that the worker holding it is gone.
test("a lock holding no pid keeps the age rule", async () => {
  const { dir, dbPath } = fixture("garbagelock");
  const lockPath = join(dir, ".tagger.lock");
  const calls = stubModel();
  try {
    writeFileSync(lockPath, "not a pid");
    await assert.rejects(() => runOfflineTagWorker(opts(dbPath)), /lock file is fresh/);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(lockPath), true, "the unreadable lock is kept, not deleted");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

