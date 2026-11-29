/**
 * desktop-stage.test.mjs — the installed tree carries what its buttons run.
 *
 * Nothing tied `scripts/stage-desktop-app.mjs` to `src/interfaces/pipeline.js`, and the gap
 * shipped: the 0.6.0 installer's `app/` held `config/ desktop/ src/ node_modules` and no
 * `bin/`, so every built-in pipeline card spawned `<app>/bin/skyhook.js`, died on
 * `MODULE_NOT_FOUND` and left the page unchanged. Both halves of that are a list and a path,
 * which is exactly what this file can read.
 *
 * What it cannot see: an installer, a Tauri build, or a spawn. Every case is a text or path
 * assertion over the source that ships, and each one is written to reject the tree that
 * failed — a matcher that cannot reject proves nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig } from "../src/config.js";
import { APP_TREES } from "../scripts/stage-desktop-app.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stageSource = readFileSync(join(root, "scripts", "stage-desktop-app.mjs"), "utf8");

test("the staged tree carries the CLI a pipeline job spawns", async (t) => {
  await t.test("bin is one of the trees the installer copies", () => {
    assert.ok(
      APP_TREES.includes("bin"),
      "APP_TREES is missing bin: " + APP_TREES.join(", "),
    );
  });

  await t.test("the entry point exists in the repository that is copied", () => {
    const cli = join(root, "bin", "skyhook.js");
    assert.ok(existsSync(cli), relative(root, cli) + " is not in the repository");
  });

  await t.test("the shipped tree is the one that is copied", () => {
    assert.match(
      stageSource,
      /APP_TREES = \["bin",/,
      "bin is not part of the staged tree list",
    );
    assert.match(
      stageSource,
      /for \(const name of APP_TREES\)/,
      "the copy loop no longer reads APP_TREES, so the list can drift from the copy",
    );
  });

  await t.test("the copy is read back before the build goes on", () => {
    assert.match(
      stageSource,
      /if \(!existsSync\(cli\)\) \{[\s\S]*?staging left [\s\S]*?out of the app tree/,
      "staging does not verify bin/skyhook.js after copying",
    );
  });
});

test("every built-in pipeline job spawns a path the installer ships", async () => {
  const { jobSpec } = await import("../src/interfaces/pipeline.js");
  const cfg = getConfig();
  const before = cfg.pipeline.jobs;
  // The question is what a consumer gets before configuring anything, so the block is empty.
  cfg.pipeline.jobs = {};
  try {
    for (const kind of ["tag-retry-failed", "tag-untagged"]) {
      const spec = jobSpec(kind);
      assert.ok(spec, kind + " must resolve without a jobs block");
      const rel = relative(root, spec.command[0]);
      assert.equal(
        rel,
        join("bin", "skyhook.js"),
        kind + " spawns " + rel + ", and the pipeline resolves <package>/bin/skyhook.js",
      );
      // The same string the staging list is made of: a tree renamed on one side only would
      // pass the assert above and still install nothing.
      assert.ok(
        APP_TREES.includes(rel.split(/[\\/]/)[0]),
        kind + " spawns a tree the installer does not stage",
      );
    }
  } finally {
    cfg.pipeline.jobs = before;
  }
});
