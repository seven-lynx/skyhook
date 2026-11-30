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
    assert.ok(spec.radius >= 0 && spec.radius <= 0.5, `${spec.name}'s plate radius is not a fraction`);
    if (spec.transparent) assert.equal(spec.radius, 0, `${spec.name} keeps its alpha and has no plate`);
  }
  // A maskable icon is cropped by the OS to its own shape: a transparent corner there is a white
  // corner, which is the whole reason radius is a per-derivative number and not a constant.
  assert.equal(plan.find((p) => p.name === "maskable-512.png").radius, 0, "the maskable plate must stay square");
  // The numbers live in the plan; a `makeIcon(192, 14, …)` back in the build would be a second copy.
  const script = readFileSync(join(root, "scripts", "build-icons.js"), "utf8");
  assert.match(script, /for \(const spec of iconPlan\(\)\)/, "the build does not read the plan");
  assert.doesNotMatch(script, /makeIcon\(\s*\d+\s*,/, "an icon is written outside the plan");
});

test("the served favicon is the master, not a second copy", () => {
  const master = readFileSync(join(root, "skyhook-logo.svg"), "utf8");
  assert.equal(readFileSync(join(guiDir, "icons", "logo.svg"), "utf8"), master,
    "icons/logo.svg has drifted from skyhook-logo.svg — re-run scripts/build-icons.js");
  assert.match(readFileSync(join(guiDir, "index.html"), "utf8"),
    /rel="icon" type="image\/svg\+xml" href="\/icons\/logo\.svg"/,
    "the document does not point at the vector mark");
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
  // The plate is a rounded rect with real alpha in the corners: a taskbar tile with painted white
  // corners is the bug this shape exists to stop, and it is invisible from the plan alone.
  for (const [x, y] of [[0, 0], [app.size - 1, 0], [0, app.size - 1], [app.size - 1, app.size - 1]]) {
    assert.equal(app.px(x, y)[3], 0, `the plate's corner is painted at (${x},${y})`);
  }
  const edge = app.px(app.size >> 1, 2);
  assert.equal(edge[3], 255, "the plate does not reach the edge of its canvas");
  assert.deepEqual(edge.slice(0, 3), [backdrop.r, backdrop.g, backdrop.b], "the plate is not --bg");
  assert.ok(app.ink > app.area * 0.9, "the app icon is not covering its canvas");

  // A maskable icon is cropped by the OS, so its plate has to fill the canvas corner to corner.
  const maskable = await read("maskable-512.png");
  for (const [x, y] of [[0, 0], [maskable.size - 1, maskable.size - 1]]) {
    assert.equal(maskable.px(x, y)[3], 255, "a maskable icon with a see-through corner shows white");
  }
});

/**
 * The exe's icon, read as bytes. No sharp: a DIB entry is a header and rows, and the point of the
 * test is that the *structure* is right — one 256 px PNG entry is what Windows then rescales for the
 * 16 px title bar and the 24 px taskbar button, which is how a plate loses its corners to a scaler.
 */
test("the ICO carries every size the shell asks for, each with an AND mask", () => {
  const ico = readFileSync(join(root, "src-tauri", "icons", "icon.ico"));
  assert.equal(ico.readUInt16LE(0), 0, "reserved is not zero");
  assert.equal(ico.readUInt16LE(2), 1, "the resource type is not icon");
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 5, `a single-entry ICO is the bug; got ${count} entries`);

  const sizes = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    const width = ico.readUInt8(at) || 256; // a zero dimension means 256
    assert.equal(ico.readUInt8(at + 1) || 256, width, "an entry is not square");
    assert.equal(ico.readUInt16LE(at + 6), 32, "an entry is not 32 bits per pixel");
    const length = ico.readUInt32LE(at + 8);
    const offset = ico.readUInt32LE(at + 12);
    assert.ok(offset + length <= ico.length, "an entry points past the end of the file");
    sizes.push(width);
    if (width === 256) continue; // the largest entry is a PNG, which carries its own alpha

    const body = ico.subarray(offset, offset + length);
    const header = body.readUInt32LE(0);
    assert.equal(body.readInt32LE(4), width, "the DIB width disagrees with the directory");
    assert.equal(body.readInt32LE(8), width * 2, "the DIB has no room for its mask rows");
    const maskRow = ((width + 31) >> 5) << 2; // 1 bit per pixel, padded to 4 bytes
    assert.equal(length, header + width * width * 4 + maskRow * width,
      `the ${width}px entry has no AND mask`);
  }
  for (const size of [16, 24, 32, 48, 256]) {
    assert.ok(sizes.includes(size), `no ${size}px entry — Windows will rescale something else`);
  }
});