#!/usr/bin/env node
/**
 * build-icons.js — generate PWA icons from the master skyhook logo.
 *
 * Inputs:  ./skyhook-logo.svg  (the mark; vector, transparent, tracked as the one source)
 * Outputs: src/gui/icons/icon-192.png
 *          src/gui/icons/icon-512.png
 *          src/gui/icons/maskable-512.png  (PWA splash — logo with safe-area padding)
 *          src/gui/icons/logo-96.png       (the header logo — the only derivative that keeps alpha)
 *          docs/skyhook-logo-512.png       (copy of the 512 variant for the README)
 *          skyhook-logo.png                (a 2000 px render of the SVG, for anything wanting raster)
 *
 * The master is drawn on nothing, so a backdrop is a per-derivative decision: the app icons are
 * composited on the console's own `--bg` (a taskbar tile and a maskable icon need a plate), and
 * `logo-96` keeps its alpha so the mark sits on the command bar rather than on a coloured tile.
 * `iconPlan()` is that decision as data, and a test reads it without sharp.
 *
 * The backdrop is **not** a literal here: it is `--bg` read out of `src/gui/styles.css`, which is
 * also what `manifest.webmanifest` and `index.html` carry. The palette used to live in two places —
 * a navy `#0f1d3a` in this file against a near-black console — so the header logo was a navy tile
 * on a #090a0c bar (#26). `test/icons.test.mjs` fails if the three files disagree again.
 *
 * Uses sharp (no ffmpeg dependency, no C++ toolchain). Run with:
 *
 *   npx --no-install sharp || npm i -D sharp
 *   node scripts/build-icons.js
 */
import { existsSync, mkdirSync, copyFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SRC = join(ROOT, "skyhook-logo.svg");
const SRC_PNG = join(ROOT, "skyhook-logo.png");
const ICON_DIR = join(ROOT, "src", "gui", "icons");
const STYLE = join(ROOT, "src", "gui", "styles.css");

/**
 * Every derivative this script writes, as data.
 *
 * Pure and exported for the same reason `backdropFrom` is: the transparency of the header logo is
 * a decision a test can read, not a side effect of an `if` inside a build. `transparent` means the
 * derivative keeps the master's alpha; `false` means the mark is composited on the console's own
 * `--bg`, which is what a taskbar tile and a maskable icon need (a maskable icon must fill its safe
 * zone, and a light-theme tile with no plate is a mark floating on nothing).
 */
export function iconPlan() {
  return [
    { name: "icon-192.png", canvas: 192, pad: 14, transparent: false },
    { name: "icon-512.png", canvas: 512, pad: 36, transparent: false },
    { name: "maskable-512.png", canvas: 512, pad: 102, transparent: false },
    { name: "logo-96.png", canvas: 96, pad: 7, transparent: true },
  ];
}

/**
 * The GUI's own backdrop, as sharp wants it, read out of the stylesheet that paints it.
 *
 * Pure and exported so a test can prove the tokens and the manifest agree without sharp, and without
 * writing an icon: the point is that there is one source, not that this script got it right once.
 */
export function backdropFrom(css) {
  const match = /--bg:\s*#([0-9a-fA-F]{6})\b/.exec(css);
  if (!match) throw new Error("styles.css has no `--bg: #rrggbb` token");
  const hex = match[1];
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
    alpha: 1,
  };
}

async function build() {
  if (!existsSync(SRC)) {
    console.error(`✘ master logo not found: ${SRC}`);
    console.error("  Place skyhook-logo.svg at the repo root before running this script.");
    process.exit(1);
  }
  mkdirSync(ICON_DIR, { recursive: true });

  // sharp is a devDependency for this script. The project README warns that the runtime must avoid
  // native modules that need a C++ toolchain — sharp is only used here, never at runtime.
  const sharp = (await import("sharp")).default;
  const BACKDROP = backdropFrom(readFileSync(STYLE, "utf8"));
  const label = "#" + [BACKDROP.r, BACKDROP.g, BACKDROP.b].map((n) => n.toString(16).padStart(2, "0")).join("");
  const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };
  // The master is vector, so it is rasterised once at a density that covers every output and then
  // downscaled: librsvg at the default 72 dpi would give a 96 px source and every icon would be an
  // upscale.
  const load = (density) => sharp(SRC, { density });

  /**
   * Composite the master on a square canvas, centered, with a uniform border.
   * @param {{ name: string, canvas: number, pad: number, transparent: boolean }} spec
   */
  async function makeIcon(spec) {
    const { name, canvas, pad, transparent } = spec;
    const logoSize = canvas - pad * 2;
    const background = transparent ? CLEAR : BACKDROP;
    const resized = await load(1500)
      .resize(logoSize, logoSize, { fit: "contain", background })
      .png()
      .toBuffer();
    await sharp({ create: { width: canvas, height: canvas, channels: 4, background } })
      .composite([{ input: resized, gravity: "center" }])
      .png({ compressionLevel: 9 })
      .toFile(join(ICON_DIR, name));
    console.log(`✓ ${name} (${canvas}×${canvas}, ${transparent ? "alpha" : label} border=${pad}px)`);
  }

  // The tracked PNG is a render of the tracked SVG, not a second source: anything that wants a
  // raster (a forum post, a favicon generator) gets one that matches the build.
  await load(1500).resize(2000, 2000, { fit: "contain", background: CLEAR })
    .png({ compressionLevel: 9 }).toFile(SRC_PNG);
  console.log("✓ skyhook-logo.png (2000×2000, alpha)");

  // Regular PWA icons: 7% padding on each side — logo covers the canvas with a small frame, so a
  // splash screen never flashes white. Maskable takes 20%, the safe area OS crops respect.
  for (const spec of iconPlan()) await makeIcon(spec);

  // Also keep a copy at the repo root for the README / docs.
  copyFileSync(join(ICON_DIR, "icon-512.png"), join(ROOT, "docs", "skyhook-logo-512.png"));
  console.log("✓ docs/skyhook-logo-512.png");

  console.log("\nAll icons generated. Commit src/gui/icons/, docs/skyhook-logo-512.png and skyhook-logo.png.");
}

// An importer (the test) gets `backdropFrom`; only a direct run writes files.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build().catch((err) => {
    console.error(`✘ ${err.message}`);
    process.exit(1);
  });
}

