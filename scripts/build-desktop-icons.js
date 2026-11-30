#!/usr/bin/env node
/**
 * build-desktop-icons.js — derive the Tauri icon set from the committed PWA icons.
 *
 * `src-tauri/tauri.conf.json` needs an `.ico` for the Windows bundle and a few
 * PNG sizes for the window and the installer. The source of truth is already in
 * the repo (`src/gui/icons/icon-512.png`, made by `build-icons.js`), so this
 * script only resizes and re-containers: the master logo is not required, and
 * the only dependency is the `sharp` devDependency the other icon script
 * already uses — never a runtime one.
 *
 * The ICO is written by hand rather than converted, and it carries **seven**
 * entries, not one. A single 256 px PNG entry is legal, which is what this
 * script used to write, and Windows then rescales it for the 16 px title bar,
 * the 24 px taskbar button and the 48 px Alt-Tab tile — three sizes drawn by
 * three different scalers. `tauri icon` would emit the same single-entry file
 * and also wants the Rust toolchain, so it is not on this path either.
 *
 * Every entry below 256 is a 32-bpp DIB with a 1-bit **AND mask** built from the
 * master's alpha. That mask is the promise the plate's rounded corners depend
 * on: a shell that ignores the alpha channel still reads the mask, so a corner
 * outside the plate stays a corner instead of being painted white.
 *
 *   node scripts/build-desktop-icons.js
 */
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src", "gui", "icons", "icon-512.png");
const OUT = join(ROOT, "src-tauri", "icons");

const sharp = (await import("sharp")).default;
mkdirSync(OUT, { recursive: true });

/** One square PNG of `size`, keeping the source's alpha and framing. */
async function png(size) {
  return sharp(SRC).resize(size, size, { fit: "contain" }).png({ compressionLevel: 9 }).toBuffer();
}

for (const [size, name] of [[32, "32x32.png"], [128, "128x128.png"], [256, "128x128@2x.png"], [512, "icon.png"]]) {
  writeFileSync(join(OUT, name), await png(size));
  console.log(`✓ ${name} (${size}×${size})`);
}

/**
 * The sizes Windows actually asks an app for: title bar and small list views (16), the taskbar
 * (24 at 100% DPI, 32 at 125-150%), Alt-Tab (48), large tiles (64/128) and Explorer's extra-large
 * view (256, which stays a PNG entry because that is what the format reserves for it).
 */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * One 32-bpp DIB entry: a BITMAPINFOHEADER, the pixel rows **bottom-up** in BGRA, then the 1-bit AND
 * mask — one bit per pixel, set where the pixel is see-through, padded to a 4-byte boundary per row.
 */
async function bmpEntry(size) {
  const { data, info } = await sharp(SRC)
    .resize(size, size, { fit: "contain" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const pixelBytes = size * size * 4;
  const xor = Buffer.alloc(pixelBytes);
  const maskRowBytes = (((size + 31) >> 5) << 2);
  const and = Buffer.alloc(maskRowBytes * size);
  for (let y = 0; y < size; y++) {
    const row = (size - 1 - y) * size * channels; // DIB rows run bottom-up
    for (let x = 0; x < size; x++) {
      const from = row + x * channels;
      const to = (y * size + x) * 4;
      xor[to] = data[from + 2]; // B
      xor[to + 1] = data[from + 1]; // G
      xor[to + 2] = data[from]; // R
      xor[to + 3] = data[from + 3]; // A
      if (data[from + 3] < 128) and[y * maskRowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight: colour rows plus the mask rows
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression: BI_RGB
  header.writeUInt32LE(pixelBytes + and.length, 20); // biSizeImage
  return Buffer.concat([header, xor, and]);
}

const entries = [];
for (const size of ICO_SIZES) {
  entries.push({ size, data: size === 256 ? await png(256) : await bmpEntry(size) });
}

// ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per image, then the payloads back to back.
const directory = Buffer.alloc(6 + 16 * entries.length);
directory.writeUInt16LE(0, 0); // reserved
directory.writeUInt16LE(1, 2); // resource type: icon
directory.writeUInt16LE(entries.length, 4);
let offset = directory.length;
entries.forEach((entry, index) => {
  const at = 6 + index * 16;
  // A zero dimension means 256, which is why the largest entry encodes as 0 and not as its size.
  directory.writeUInt8(entry.size === 256 ? 0 : entry.size, at);
  directory.writeUInt8(entry.size === 256 ? 0 : entry.size, at + 1);
  directory.writeUInt8(0, at + 2); // palette colours: none
  directory.writeUInt8(0, at + 3); // reserved
  directory.writeUInt16LE(1, at + 4); // colour planes
  directory.writeUInt16LE(32, at + 6); // bits per pixel
  directory.writeUInt32LE(entry.data.length, at + 8);
  directory.writeUInt32LE(offset, at + 12);
  offset += entry.data.length;
});

const ico = Buffer.concat([directory, ...entries.map((entry) => entry.data)]);
writeFileSync(join(OUT, "icon.ico"), ico);
const sizes = entries.map((entry) => entry.size).join("/");
console.log(`✓ icon.ico (${entries.length} entries: ${sizes}, ${ico.length} bytes)`);

console.log("\nCommit src-tauri/icons/. Re-run after src/gui/icons/icon-512.png changes.");
