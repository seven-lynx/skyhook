/**
 * seed-known-urls.test.mjs — the seed path's "what has this install seen" question, and which source
 * answers it.
 *
 * The default `stage` adapter declares `reportsExisting: false`, because the set it would be measured
 * against is the very file a push appends to — so `upsertUrls()` used to print `N new / 0 already
 * exist` on every pass, a diagnostic that could only ever read zero (#73). It now asks the adapter
 * only when the adapter can answer, and otherwise reads the known-URLs index the pull builds, saying
 * in the line which source answered. Both paths run here against a temp directory with liveness, OG
 * fetching and the title gate off, so nothing touches the network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { normaliseUrl, upsertUrls } from "../src/core/seed.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, `.tmp-seed-known-${process.pid}`);
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const A = "https://en.wikipedia.org/wiki/Coffee";
const B = "https://en.wikipedia.org/wiki/Tea";

/** A stage install in a temp directory, with no `pipeline.knownUrlsDb` — the default shape. */
function prepare(name) {
  const dir = join(tmp, name);
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dir, "skyhook.config.json");
  writeFileSync(file, JSON.stringify({
    dataDir,
    stagedDir: join(dir, "staged"),
    logDir: join(dir, "logs"),
    stateDb: join(dataDir, "seeder-state.db"),
    storage: { provider: "stage" },
  }) + "\n");
  loadConfig({ file, reload: true });
  return { dir, dataDir };
}

/** One seed pass with every network path off, plus the log lines it printed. */
async function seed(rows) {
  const lines = [];
  const real = console.log;
  console.log = (...args) => { lines.push(args.join(" ")); };
  try {
    const result = await upsertUrls(rows, {
      fetchOg: false, checkLive: false, requireTitle: false, stageOnly: false,
    });
    return { result, lines };
  } finally {
    console.log = real;
  }
}

test("an install with no known-URLs index is told the provider cannot measure (#73)", async () => {
  prepare("no-index");
  const { result, lines } = await seed([{ url: A }, { url: B }]);

  assert.equal(result.inserted, 2, "both URLs are staged, exactly as before");
  const line = lines.find((l) => /\d+ new/.test(l));
  assert.ok(line, `a diagnostic line was printed — got:\n${lines.join("\n")}`);
  assert.match(line, /cannot report what is already stored/, "the line names the limitation");
  assert.doesNotMatch(line, /0 already exist/, "a count of zero is not presented as a measurement");
});

test("a known-URLs index answers it, and the URL it knows is skipped (#73)", async () => {
  const { dataDir } = prepare("with-index");
  const db = new Database(join(dataDir, "known-urls.db"));
  db.exec("CREATE TABLE known_urls (url TEXT PRIMARY KEY)");
  db.prepare("INSERT INTO known_urls (url) VALUES (?)").run(normaliseUrl(A));
  db.close();

  const { result, lines } = await seed([{ url: A }, { url: B }]);

  assert.equal(result.inserted, 1, "only the URL the index does not know is staged");
  assert.equal(result.skipped, 1, "the known one is reported as skipped");
  const line = lines.find((l) => /already known/.test(l));
  assert.ok(line, `the line names its source — got:\n${lines.join("\n")}`);
  assert.match(line, /known-URLs index/);
});

test("the index is read, never created — a seed pass leaves no database behind (#73)", async () => {
  const { dataDir } = prepare("no-create");
  await seed([{ url: A }]);
  assert.equal(existsSync(join(dataDir, "known-urls.db")), false, "seeding creates no state of its own");
});
