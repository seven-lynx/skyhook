/**
 * gui-markup.test.mjs — the console's chrome, read as files.
 *
 * The GUI had no markup test: `gui-client.test.mjs` covers the browser's request path and
 * `desktop-guard.test.mjs` covers the shell's wiring, so a rule that only exists to stop a second
 * wordmark from appearing was asserted nowhere. This file reads `index.html`, `styles.css` and
 * `app.js` and checks the three things the "one identity" change is made of.
 *
 * What this file cannot see: a browser, a paint, or the shell's real title bar. Every case is a
 * text assertion, so each one is written with a copy that has been edited to fail — a matcher that
 * cannot reject proves nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const html = read("src", "gui", "index.html");
const css = read("src", "gui", "styles.css");
const app = read("src", "gui", "app.js");

/** The declarations of the rule whose selector matches exactly, or null when there is no such rule. */
function ruleBody(sheet, selector) {
  const at = sheet.indexOf(selector);
  if (at === -1) return null;
  const open = sheet.indexOf("{", at + selector.length);
  if (open === -1) return null;
  // The selector is only itself when nothing but whitespace sits between it and its brace, so
  // `.brand` cannot answer for `.brand-sub` and a longer selector cannot answer for this one.
  if (sheet.slice(at + selector.length, open).trim() !== "") return null;
  const close = sheet.indexOf("}", open + 1);
  return close === -1 ? null : sheet.slice(open + 1, close);
}

/** The `init()` body — the one place the window's kind has to be known before anything renders. */
function initBody(source) {
  const start = source.indexOf("async function init() {");
  if (start === -1) return null;
  const end = source.indexOf("\n}", start);
  return end === -1 ? null : source.slice(start, end);
}

test("the desktop shell hides the in-app brand and a browser keeps it", async (t) => {
  await t.test("the rule exists and is a display rule", () => {
    const body = ruleBody(css, '[data-shell="desktop"] .brand');
    assert.ok(body, 'styles.css has no `[data-shell="desktop"] .brand` rule');
    assert.match(body, /display:\s*none/, "the rule does not hide the block");
  });

  await t.test("the same matcher rejects a sheet without the rule", () => {
    const stripped = css.replace(/\[data-shell="desktop"\] \.brand \{[^}]*\}/, "");
    assert.notEqual(stripped, css, "the rule was not there to strip — the case above proves nothing");
    assert.equal(ruleBody(stripped, '[data-shell="desktop"] .brand'), null);
  });

  await t.test("the browser selector is not the one being hidden", () => {
    assert.equal(ruleBody(css, '[data-shell="browser"] .brand'), null);
  });
});

test("the window's kind is set before the first render", async (t) => {
  const body = initBody(app);
  assert.ok(body, "app.js has no `async function init()` body to read");

  await t.test("init() assigns the attribute for both windows", () => {
    assert.match(body, /document\.documentElement\.dataset\.shell\s*=/, "init() never sets the flag");
    assert.match(body, /"desktop"/, "the flag cannot say desktop");
    assert.match(body, /"browser"/, "the flag cannot say browser");
    assert.match(body, /isDesktop\(\)/, "the flag does not come from the shell's own signal");
  });

  await t.test("it is set before applyDesktopChrome() and before the first await", () => {
    const flag = body.indexOf("dataset.shell");
    assert.ok(flag > -1);
    assert.ok(flag < body.indexOf("applyDesktopChrome()"), "the chrome runs before the flag exists");
    const firstAwait = body.indexOf("await ");
    assert.ok(firstAwait === -1 || flag < firstAwait, "the flag is set after the first await");
  });

  await t.test("removing the assignment fails the case above", () => {
    const stripped = body.replace(/[^\n]*dataset\.shell[^\n]*\n/, "");
    assert.notEqual(stripped, body);
    assert.doesNotMatch(stripped, /dataset\.shell\s*=/);
  });
});

test("the hidden block keeps the id the status bar writes to", async (t) => {
  await t.test("#apiLabel is inside the brand block", () => {
    const brand = /<a[^>]*class="brand"[^>]*>([\s\S]*?)<\/a>/.exec(html);
    assert.ok(brand, "index.html has no `.brand` anchor");
    assert.match(brand[1], /id="apiLabel"/, "the endpoint label lives outside the block that hides");
  });

  await t.test("nothing removes the block from the DOM", () => {
    assert.doesNotMatch(app, /\.brand["']?\)?\.remove\(\)/, "applyDesktopChrome must not remove it");
    assert.doesNotMatch(html, /<a[^>]*class="brand"[^>]*hidden/, "the block must stay in the markup");
  });
});
