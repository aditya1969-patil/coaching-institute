// Generates indigo/gold PNG icons with a pure-JS PNG encoder (node:zlib only, no deps).
// Draws a gold "A" (two diagonals + crossbar) on a royal-indigo rounded square.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x / size, y / size);
      const o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const INDIGO = [67, 56, 202, 255];
const DEEP = [30, 27, 75, 255];
const GOLD = [251, 191, 36, 255];
const distToSegment = (px, py, x1, y1, x2, y2) => {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
};

function makeIcon(maskable) {
  return (x, y) => {
    const pad = maskable ? 0 : 0.06;
    const r = 0.2;
    // rounded-square background (full-bleed for maskable)
    const inX = x > pad && x < 1 - pad, inY = y > pad && y < 1 - pad;
    const cx = Math.max(pad + r, Math.min(1 - pad - r, x));
    const cy = Math.max(pad + r, Math.min(1 - pad - r, y));
    const inside = maskable || (inX && inY && Math.hypot(x - cx, y - cy) <= r + 0.001 || (x > pad + r && x < 1 - pad - r) || (y > pad + r && y < 1 - pad - r)) && inX && inY;
    if (!inside) return [0, 0, 0, 0];
    const t = (x + y) / 2;
    const bg = INDIGO.map((v, i) => Math.round(v + (DEEP[i] - v) * t));
    // gold "A": apex top-center, legs down-left/down-right, crossbar
    const s = maskable ? 0.78 : 1; // shrink glyph inside maskable safe zone
    const gx = 0.5 + (x - 0.5) / s, gy = 0.5 + (y - 0.5) / s;
    const w = 0.055;
    const onA =
      distToSegment(gx, gy, 0.5, 0.24, 0.3, 0.76) < w ||
      distToSegment(gx, gy, 0.5, 0.24, 0.7, 0.76) < w ||
      distToSegment(gx, gy, 0.385, 0.58, 0.615, 0.58) < w * 0.8;
    return onA ? GOLD : bg;
  };
}

for (const [name, size, maskable] of [["icon-192.png", 192, false], ["icon-512.png", 512, false], ["icon-maskable-512.png", 512, true]]) {
  const png = encodePng(size, makeIcon(maskable));
  writeFileSync(join(outDir, name), png);
  console.log(name, png.length, "bytes");
}
writeFileSync(join(outDir, "icon.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="4" y="4" width="92" height="92" rx="20" fill="#4338CA"/><path d="M50 22 L28 78 M50 22 L72 78 M38 58 L62 58" stroke="#FBBF24" stroke-width="9" stroke-linecap="round" fill="none"/></svg>\n`);
console.log("icon.svg written");
