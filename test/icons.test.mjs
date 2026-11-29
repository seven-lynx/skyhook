/**
 * icons.test.mjs — one palette across three files, and a script that reads it rather than repeating.
 *
 * #26: `build-icons.js` composited every icon on a literal navy while `styles.css`, the manifest and
 * `index.html` had moved to the console's `#090a0c`, so the header tile was navy on a near-black bar
 * — and `logo-96` carried no backdrop at all, so it showed the master's baked-in white. This test is
 * the tie the fix creates: the three declarations must name the same colour, and `backdropFrom()`
 * must return exactly that colour.
 *
 * It asserts the constant chain, not the bytes of a PNG. Reading a pixel needs `sharp`, which is a
 * devDependency: a test that fails on an `--omit=dev` install fails for a reason that has nothing to
 * do with the palette. The regenerated files are checked by eye, and their corner pixels were read
 * once when the fix landed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

import { backdropFrom, iconPlan } from "../scripts/build-icons.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const guiDir = join(root, "src", "gui");
const css = readFileSync(join(guiDir, "styles.css"), "utf8");
const token = /--bg:\s*#([0-9a-fA-F]{6})\b/.exec(css);

test("the GUI's backdrop is one colour in three files", () => {
  assert.ok(token, "styles.css declares `--bg: #rrggbb`");
  const hex = token[1].toLowerCase();

  const manifest = JSON.parse(readFileSync(join(guiDir, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.background_color.toLowerCase(), `#${hex}`, "the splash background matches --bg");
  assert.equal(manifest.theme_color.toLowerCase(), `#${hex}`, "the manifest theme colour matches --bg");

  const html = readFileSync(join(guiDir, "index.html"), "utf8");
  assert.match(
    html,
    new RegExp(`<meta name="theme-color" content="#${hex}"`, "i"),
    "the document's theme colour matches --bg",
  );
});

test("build-icons reads --bg instead of carrying a second colour", () => {
  const expected = {
    r: parseInt(token[1].slice(0, 2), 16),
    g: parseInt(token[1].slice(2, 4), 16),
    b: parseInt(token[1].slice(4, 6), 16),
    alpha: 1,
  };
  assert.deepEqual(backdropFrom(css), expected, "backdropFrom returns the token as sharp wants it");

  // The literal is what drifted; a constant named NAVY coming back would restart the problem even
  // if its value happened to match today's token.
  const script = readFileSync(join(root, "scripts", "build-icons.js"), "utf8");
  assert.doesNotMatch(script, /const NAVY/, "the hardcoded palette is gone");
  assert.match(script, /readFileSync\(STYLE/, "the script reads the stylesheet");
});

test("backdropFrom refuses a stylesheet with no --bg token", () => {
  assert.throws(() => backdropFrom(":root { --bg-elevated: #101215; }"), /no `--bg: #rrggbb` token/);
});

test("the icon plan is the transparency decision, as data", () => {
  const plan = iconPlan();
  assert.equal(plan.length, 4, "four derivatives per build");
  assert.deepEqual(
    plan.filter((p) => p.transparent).map((p) => p.name),
    ["logo-96.png"],
    "the header logo is the one derivative that keeps its alpha",
  );
  for (const spec of plan) {
    assert.match(spec.name, /\.png$/, `${spec.name} is not a png`);
    assert.ok(spec.canvas - spec.pad * 2 > 0, `${spec.name}'s border is wider than its canvas`);
  }
  // The numbers live in the plan; a `makeIcon(192, 14, …)` back in the build would be a second copy.
  const script = readFileSync(join(root, "scripts", "build-icons.js"), "utf8");
  assert.match(script, /for \(const spec of iconPlan\(\)\)/, "the build does not read the plan");
  assert.doesNotMatch(script, /makeIcon\(\s*\d+\s*,/, "an icon is written outside the plan");
});

/**
 * The bytes, not the plan. `sharp` is a devDependency, so a `--omit=dev` install skips this rather
 * than failing for a reason that has nothing to do with the logo — the same reasoning the header of
 * this file records for `backdropFrom`.
 */
let sharp = null;
try {
  sharp = (await import("sharp")).default;
} catch {
  sharp = null;
}

test("logo-96 keeps its alpha and the app icons keep their plate", {
  skip: sharp ? false : "needs the sharp devDependency (install without --omit=dev)",
}, async () => {
  const read = async (name) => {
    const { data, info } = await sharp(readFileSync(join(guiDir, "icons", name)))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const px = (x, y) => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    };
    let ink = 0;
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) if (px(x, y)[3] > 128) ink++;
    }
    return { px, size: info.width, ink, area: info.width * info.height };
  };

  const logo = await read("logo-96.png");
  for (const [x, y] of [[0, 0], [logo.size - 1, 0], [0, logo.size - 1], [logo.size - 1, logo.size - 1]]) {
    assert.equal(logo.px(x, y)[3], 0, `logo-96 has ink at its corner (${x},${y})`);
  }
  assert.ok(logo.ink > 200, "logo-96 is blank");
  assert.ok(logo.ink < logo.area * 0.6, "logo-96 is a solid block, not a mark on nothing");

  const backdrop = backdropFrom(css);
  const app = await read("icon-512.png");
  for (const [x, y] of [[0, 0], [app.size - 1, app.size - 1]]) {
    const corner = app.px(x, y);
    assert.equal(corner[3], 255, "the app icon lost its plate");
    assert.deepEqual(corner.slice(0, 3), [backdrop.r, backdrop.g, backdrop.b],
      "the app icon's plate is not --bg");
  }
  assert.ok(app.ink > app.area * 0.9, "the app icon is not covering its canvas");
});