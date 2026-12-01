// Every documented way to install Skyhook as a dependency names a tag, and a tag is what a release
// publishes. Nothing compared those pins to the manifest until #93: v0.6.0 shipped with three of them
// reading v0.5.1, v0.5.1 and v0.3.7, so a reader who followed the README installed 0.5.1 while the
// README's Status paragraph, the tag and the installer all said 0.6.0.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = join(root, "package.json");

// The docs that show a consumer how to depend on Skyhook. deployment.md carries two: the snippet in
// "Releasing to a consumer" and the fresh-machine proof that follows it.
const PINNING_DOCS = ["README.md", join("docs", "quickstart.md"), join("docs", "deployment.md")];

function manifestVersion() {
  return JSON.parse(readFileSync(manifest, "utf8")).version;
}

// `seven-lynx/skyhook#vX.Y.Z` and nothing else: a branch, a bare tag and a semver range all read as
// no pin here, which is what unpinnedDocs() is for.
function pins(source) {
  return [...source.matchAll(/seven-lynx\/skyhook#(v\d+\.\d+\.\d+)/g)].map((match) => ({
    tag: match[1],
    line: source.slice(0, match.index).split("\n").length,
  }));
}

function stalePins(sources, version) {
  const want = `v${version}`;
  const stale = [];
  for (const { file, text } of sources) {
    for (const { tag, line } of pins(text)) {
      if (tag !== want) stale.push(`${file}:${line} pins ${tag}, the manifest says ${want}`);
    }
  }
  return stale;
}

function unpinnedDocs(sources) {
  return sources.filter(({ text }) => pins(text).length === 0).map(({ file }) => file);
}

test("docs: every install pin names the version in package.json", () => {
  const version = manifestVersion();
  const sources = PINNING_DOCS.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
  assert.deepEqual(stalePins(sources, version), [], `the install pins in ${PINNING_DOCS.join(", ")} name v${version}`);
});

test("docs: every doc that shows an install still shows one", () => {
  const sources = PINNING_DOCS.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
  assert.deepEqual(unpinnedDocs(sources), [], "each of the three docs still carries a pinned install line");
});

test("docs: the pin rule refuses a doc a bump left behind", () => {
  const stale = stalePins([{ file: "README.md", text: "add `github:seven-lynx/skyhook#v0.5.1` as a dependency" }], "0.6.0");
  assert.deepEqual(stale, ["README.md:1 pins v0.5.1, the manifest says v0.6.0"]);
  assert.deepEqual(stalePins([{ file: "README.md", text: "github:seven-lynx/skyhook#v0.6.0" }], "0.6.0"), [], "the current pin passes");
});

test("docs: the pin rule refuses a snippet that stopped naming a tag", () => {
  const source = { file: "docs/quickstart.md", text: "npm install github:seven-lynx/skyhook" };
  assert.deepEqual(stalePins([source], "0.6.0"), [], "a bare install names no version to compare");
  assert.deepEqual(unpinnedDocs([source]), ["docs/quickstart.md"]);
});
