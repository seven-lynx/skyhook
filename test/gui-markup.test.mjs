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
  // Every occurrence, because a longer selector can come first (`#seederBody tr:focus-visible`
  // before `#seederBody tr`) and only one of them is the rule being asked for.
  let at = sheet.indexOf(selector);
  while (at !== -1) {
    const open = sheet.indexOf("{", at + selector.length);
    if (open !== -1 && sheet.slice(at + selector.length, open).trim() === "") {
      const close = sheet.indexOf("}", open + 1);
      return close === -1 ? null : sheet.slice(open + 1, close);
    }
    at = sheet.indexOf(selector, at + 1);
  }
  return null;
}

/** The body of one function, from its signature to the first closing brace at column 0. */
function functionBody(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) return null;
  const end = source.indexOf("\n}", start);
  return end === -1 ? null : source.slice(start, end);
}

/** The `init()` body — the one place the window's kind has to be known before anything renders. */
const initBody = (source) => functionBody(source, "async function init() {");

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

/** Every `<button ...>` tag in a source file, with the line it opens on. */
function buttonTags(text) {
  const out = [];
  const re = /<button\b/g;
  let m;
  while ((m = re.exec(text))) {
    const end = text.indexOf(">", m.index);
    if (end === -1) continue;
    out.push({ line: text.slice(0, m.index).split("\n").length, tag: text.slice(m.index, end + 1) });
  }
  return out;
}

/** A tag with no attribute at all is prose — the navigator's comment writes `<button>` as a word. */
const isMarkup = (tag) => /\b(class|type|data-|role|aria-|id=)/.test(tag);
const untipped = (text) => buttonTags(text).filter((b) => isMarkup(b.tag) && !/\btitle=/.test(b.tag));

test("the Settings select names the product, not the provider id", async (t) => {
  const settings = functionBody(app, "async function renderSettings() {");
  assert.ok(settings, "app.js has no `renderSettings()` body to read");

  await t.test("both shipped providers have a name", () => {
    assert.match(app, /const PLATFORM_LABELS = \{[^}]*ollama: "Ollama"/, "ollama lost its label");
    assert.match(app, /const PLATFORM_LABELS = \{[^}]*lmstudio: "LM Studio"/, "lmstudio lost its label");
  });

  await t.test("the option text goes through the label", () => {
    assert.match(settings, /esc\(platformLabel\(p\.id\)\)/, "the option prints the raw id again");
    assert.doesNotMatch(settings, /esc\(p\.id\)\s*\+\s*' \('/, "an option is labelled with the id");
  });

  await t.test("the label map is what the case above depends on", () => {
    const without = app.replace(/const PLATFORM_LABELS = \{[^}]*\};/, "");
    assert.notEqual(without, app, "the map was not there to strip");
    assert.doesNotMatch(without, /const PLATFORM_LABELS/);
  });

  await t.test("a pinned platform is named against the shipped default", () => {
    assert.match(settings, /platforms\[0\]\.id/, "the hint does not compare against the shipped order");
    assert.match(settings, /Pinned in the runtime settings/, "the hint never says the word");
    assert.match(settings, /pinnedNote\s*\+/, "the hint is computed but never rendered");
  });
});

test("every button can say what it does on hover", async (t) => {
  await t.test("the markup has buttons, so a passing scan means something", () => {
    assert.ok(buttonTags(html).length >= 20, "fewer buttons than expected in index.html");
  });

  await t.test("no static button is untipped", () => {
    const missing = untipped(html);
    assert.equal(missing.length, 0, "untipped: " + missing.map((b) => "index.html:" + b.line).join(", "));
  });

  await t.test("a stripped title is caught", () => {
    const stripped = html.replace(/(id="refreshBtn"[\s\S]{0,160}?)\s*title="[^"]*"/, "$1");
    assert.notEqual(stripped, html, "the title was not there to strip");
    assert.equal(untipped(stripped).length, 1);
  });

  await t.test("no generated button is untipped", () => {
    const missing = untipped(app);
    assert.equal(missing.length, 0, "untipped: " + missing.map((b) => "app.js:" + b.line).join(", "));
  });

  await t.test("mkBtn gives every modal button the title it was handed", () => {
    assert.match(app, /function mkBtn\(label, cls, title\)/, "mkBtn takes no title");
    assert.match(app, /b\.title = title \|\| label;/, "mkBtn never assigns it");
  });
});

test("the status bar reports an estimate and admits when it has none", async (t) => {
  await t.test("the bar has somewhere to put it", () => {
    assert.match(html, /id="statusEta"/, "the status bar has no ETA segment");
    assert.match(html, /id="statusEtaSep"[^>]*hidden/, "the segment's separator is not initially hidden");
  });

  await t.test("it is drawn from the runs and hidden when there are none", () => {
    const body = functionBody(app, "function renderStatusEta() {");
    assert.ok(body, "app.js has no `renderStatusEta()`");
    assert.match(body, /item\.hidden = !show/, "the segment never hides");
    assert.match(body, /sep\.hidden = !show/, "the separator is left behind");
    assert.match(body, /r\.etaMs != null/, "a missing estimate is not treated as missing");
    assert.match(body, /known\.length \? fmtEta\(longest\) : "—"/, "no dash for an unknown estimate");
    assert.match(app, /renderStatusEta\(\);/, "renderStatus() never calls it");
  });

  await t.test("a running row shows its own figure", () => {
    assert.match(app, /r\.etaMs != null/, "the running list ignores the estimate");
    assert.match(app, /· ETA ' \+ esc\(fmtEta\(r\.etaMs\)\)/, "the row does not print it");
  });
});

test("a gap card opens the task that closes it", async (t) => {
  await t.test("the card is a button that carries its gap", () => {
    assert.match(app, /<button class="stat" type="button" data-gap="/, "the card is still an inert div");
    assert.match(app, /data-gap="' \+ k \+ '"/, "the card does not name its gap");
    assert.match(app, /zero \? " disabled" : ""/, "an empty gap is left clickable");
  });

  await t.test("the click opens a confirmation naming the task", () => {
    assert.match(app, /e\.target\.closest\("\[data-gap\]"\)/, "nothing listens for a card click");
    assert.match(app, /openGapTask\(card\.dataset\.gap\)/, "the click opens nothing");
    assert.match(app, /async function openGapTask\(gap\)/, "there is no dialog to open");
    assert.match(app, /title: "Confirm — " \+ task\.label/, "the dialog does not name the task");
    assert.match(app, /task\.description \|\|/, "the dialog drops the task's own sentence");
    assert.match(app, /task\.minTags != null/, "the count is offered to every task, not only those that take one");
  });

  await t.test("the dialog and the toolbar share one request path", () => {
    const mentions = (app.match(/startTaggingTask\(/g) || []).length;
    assert.equal(mentions, 3, "expected one definition and two callers");
    assert.match(app, /async function runTask[\s\S]{0,1200}await startTaggingTask\(/, "the toolbar kept its own path");
    assert.match(app, /post\("\/api\/tagging\/run", body, model \? MODEL_LOAD_TIMEOUT_MS : undefined\)/,
      "a model load inside the request would hit the 15 s ceiling (#70)");
  });
});

test("a seeder can be inspected from every surface that lists one", async (t) => {
  await t.test("the table row and the card both offer the verb", () => {
    const inspect = (app.match(/data-action="inspect"/g) || []).length;
    assert.equal(inspect, 2, "expected one Inspect button in the table and one on the card");
    assert.match(app, /aria-label="Inspect ' \+ esc\(s\.source\)/, "the table's Inspect has no accessible name");
    assert.match(app, /title="Show this seeder in the inspector"/, "the Inspect buttons carry no tip");
  });

  await t.test("the handler picks instead of opening the log", () => {
    assert.match(app, /action === "inspect"\) setFocus\(source\)/, "the action does not set the pick");
  });

  await t.test("the palette names the verb, from any section", () => {
    assert.match(app, /label: "Inspect: " \+ s\.source/, "the palette has no Inspect row");
    assert.match(app, /function inspectSource\(source\)/, "no off-section path exists");
    assert.match(app, /pendingFocus = state\.route\.name === "seeders" \? null : source/,
      "a palette pick cannot survive the section change");
    assert.match(app, /if \(pendingFocus\) \{\r?\n\s+const next = pendingFocus;/, "the route never consumes it");
  });

  await t.test("the empty inspector says how to pick", () => {
    assert.match(app, /Inspect: &lt;source&gt;/, "the empty state does not name the palette row");
    const rowRule = ruleBody(css, "#seederBody tr");
    assert.ok(rowRule && /cursor:\s*pointer/.test(rowRule), "the row does not look clickable");
    const cardRule = ruleBody(css, ".seeder-card");
    assert.ok(cardRule && /cursor:\s*pointer/.test(cardRule), "the card does not look clickable");
  });
});

/* Copy is the one control whose job is to get text out of a `<pre>` that cannot be selected by a
 * drag in the desktop shell — the reason it exists. Both hosts are asserted because the dock is
 * the desktop's only log and the surface is the phone's. */
test("the open log can be copied from the dock and from the surface", async (t) => {
  await t.test("both hosts carry the control, with a tip", () => {
    assert.match(html, /id="logCopyBtn"[^>]*aria-label="Copy this log"[\s\S]{0,80}?title="Copy this log to the clipboard"/,
      "the log surface has no Copy control");
    assert.match(html, /id="dockCopyBtn"[\s\S]{0,80}?title="Copy the open log to the clipboard"/,
      "the dock has no Copy control");
  });

  await t.test("one handler copies the tab that is showing", () => {
    const body = functionBody(app, "async function copyOpenLog() {");
    assert.ok(body, "app.js has no copyOpenLog");
    assert.match(body, /logPageState\.active \|\| logPageState\.source/, "it copies something other than the open tab");
    assert.match(body, /toast\(/, "a copy that fails says nothing");
  });

  await t.test("the text comes from the file, and the clipboard has a fallback", () => {
    const read = functionBody(app, "async function logText(source) {");
    assert.ok(read, "app.js has no logText");
    assert.match(read, /\/api\/logs\/.*\?tail=/, "the clipboard is filled from something other than the log file");
    const copy = functionBody(app, "async function copyText(text) {");
    assert.ok(copy, "app.js has no copyText");
    assert.match(copy, /navigator\.clipboard[\s\S]*execCommand\("copy"\)/,
      "a shell without navigator.clipboard cannot copy");
  });

  await t.test("both buttons reach that handler", () => {
    assert.match(app, /for \(const id of \["logCopyBtn", "dockCopyBtn"\]\)/, "one of the two buttons is unwired");
  });
});
