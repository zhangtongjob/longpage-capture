// 生成 16/48/128 图标：渐变圆角底 + 白纸文本线 + 右侧长页滚动条意象
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'icons');
mkdirSync(OUT, { recursive: true });

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const png = (size, rgba) => {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowLen = size * 4 + 1;
  const raw = Buffer.alloc(size * rowLen);
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * rowLen + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
};

const sdRound = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
};
const cov = (d) => Math.max(0, Math.min(1, 0.5 - d));

function draw(size) {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;
      const v = cy / size;
      const bg = cov(sdRound(cx, cy, size / 2, size / 2, size / 2 - size * 0.02, size / 2 - size * 0.02, size * 0.22));
      const r1 = Math.round(79 + (14 - 79) * v);
      const g1 = Math.round(70 + (165 - 70) * v);
      const b1 = Math.round(229 + (233 - 229) * v);
      const paper = cov(sdRound(cx, cy, size * 0.42, size * 0.5, size * 0.24, size * 0.34, size * 0.05));
      let line = 0;
      const lines = [
        [0.3, 0.34, 0.16],
        [0.3, 0.46, 0.22],
        [0.3, 0.58, 0.12],
      ];
      for (const [lx, ly, lw] of lines) {
        const d = sdRound(cx, cy, size * (lx + lw / 2), size * ly, (size * lw) / 2, size * 0.022, size * 0.022);
        line = Math.max(line, cov(d));
      }
      const track = cov(sdRound(cx, cy, size * 0.78, size * 0.5, size * 0.035, size * 0.3, size * 0.035));
      const pill = cov(sdRound(cx, cy, size * 0.78, size * 0.32, size * 0.05, size * 0.1, size * 0.05));
      let R = 0, G = 0, B = 0, A = 0;
      const blend = (cr, cg, cb, ca) => {
        if (ca <= 0) return;
        const na = ca + A * (1 - ca);
        R = (cr * ca + R * A * (1 - ca)) / na;
        G = (cg * ca + G * A * (1 - ca)) / na;
        B = (cb * ca + B * A * (1 - ca)) / na;
        A = na;
      };
      blend(r1, g1, b1, bg);
      blend(255, 255, 255, paper);
      blend(148, 163, 184, line * paper * 0.9);
      blend(255, 255, 255, track * 0.4);
      blend(255, 255, 255, pill);
      const i = (y * size + x) * 4;
      buf[i] = Math.round(R);
      buf[i + 1] = Math.round(G);
      buf[i + 2] = Math.round(B);
      buf[i + 3] = Math.round(A * 255);
    }
  }
  return buf;
}

for (const s of [16, 48, 128]) {
  writeFileSync(path.join(OUT, `icon${s}.png`), png(s, draw(s)));
  console.log('icons/icon' + s + '.png');
}
