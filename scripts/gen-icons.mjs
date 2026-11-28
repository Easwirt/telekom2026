// Generates the PWA icons (task 06): plain Node, no image dependencies.
// Draws the Evvy "E" mark on the Telekom-magenta accent color and writes
// PNGs via a minimal hand-rolled encoder (RGBA, filter 0, zlib).
// Run once: node scripts/gen-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const OUT_DIR = fileURLToPath(new URL('../public/icons/', import.meta.url));
const BG = Buffer.from([226, 0, 116, 255]); // --accent #E20074
const FG = Buffer.from([255, 255, 255, 255]);

let crcTable;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0; // filter: none
    pixels.copy(raw, row + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Fills `pixels` (size x size RGBA) with the accent background and a white
// "E" mark scaled so its largest side covers `scale` of the canvas — the
// maskable variant uses a smaller scale to stay inside the safe zone.
function drawE(size, scale) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) BG.copy(pixels, i * 4);

  const s = size * scale;
  const bar = Math.max(2, Math.round(s * 0.16)); // stroke thickness
  const height = Math.round(s * 0.78);
  const width = Math.round(s * 0.6);
  const left = Math.round((size - width) / 2);
  const top = Math.round((size - height) / 2);
  const midY = Math.round(top + height / 2 - bar / 2);

  const rect = (x0, y0, w, h) => {
    for (let y = Math.max(0, y0); y < Math.min(size, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(size, x0 + w); x++) {
        FG.copy(pixels, (y * size + x) * 4);
      }
    }
  };
  // Spine + three arms.
  rect(left, top, bar, height);
  rect(left, top, width, bar);
  rect(left, midY, width * 0.82, bar);
  rect(left, top + height - bar, width, bar);
  return pixels;
}

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, size, scale] of [
  ['icon-192.png', 192, 0.52],
  ['icon-512.png', 512, 0.52],
  ['maskable-512.png', 512, 0.4],
]) {
  writeFileSync(join(OUT_DIR, name), png(size, drawE(size, scale)));
  console.log(`[icons] wrote public/icons/${name} (${size}x${size})`);
}
