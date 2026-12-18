import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = resolve(rootDir, 'build');
mkdirSync(buildDir, { recursive: true });

// CRC32 表用于生成标准 PNG 块
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 绘制简洁专业的桌面图标：深蓝圆角矩形背景 + 白色文档页 + 放大镜检索图形。
 */
function drawIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);

  const blend = (x, y, r, g, b, a) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= size || iy >= size || a <= 0) {
      return;
    }
    const idx = (iy * size + ix) * 4;
    const srcA = Math.min(1, Math.max(0, a));
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) {
      return;
    }
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  };

  const s = size;
  const radius = s * 0.21;

  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const nx = x + 0.5;
      const ny = y + 0.5;

      // 1. 圆角渐变背景
      const qx = Math.max(0, Math.abs(nx - s / 2) - (s / 2 - radius));
      const qy = Math.max(0, Math.abs(ny - s / 2) - (s / 2 - radius));
      const dist = Math.hypot(qx, qy) - radius;
      if (dist <= 0.8) {
        const aa = Math.min(1, Math.max(0, 0.8 - dist));
        const t = (nx * 0.35 + ny * 0.65) / s;
        const r = Math.round(24 + (16 - 24) * t);
        const g = Math.round(98 + (62 - 98) * t);
        const b = Math.round(218 + (162 - 218) * t);
        blend(x, y, r, g, b, aa);
      }

      // 2. 白色纸张主体（左侧略偏上）
      const docL = s * 0.22;
      const docR = s * 0.68;
      const docT = s * 0.16;
      const docB = s * 0.82;
      const fold = s * 0.13;
      if (nx >= docL && nx <= docR && ny >= docT && ny <= docB) {
        const inCutCorner =
          nx > docR - fold && ny < docT + fold && nx - (docR - fold) + (docT + fold - ny) > fold;
        if (!inCutCorner) {
          blend(x, y, 250, 252, 255, 0.98);
        }
        // 折角阴影
        if (nx >= docR - fold && nx <= docR && ny >= docT && ny <= docT + fold && !inCutCorner) {
          blend(x, y, 200, 218, 245, 1);
        }
      }

      // 3. 文档横线（浅灰+高亮黄条）
      const lineL = s * 0.29;
      const lineR = s * 0.59;
      const lines = [
        { y: s * 0.33, r: s * 0.52, color: [148, 168, 196] },
        { y: s * 0.44, r: lineR, color: [255, 206, 56] },
        { y: s * 0.55, r: s * 0.55, color: [148, 168, 196] },
        { y: s * 0.66, r: s * 0.48, color: [148, 168, 196] },
      ];
      for (const ln of lines) {
        if (nx >= lineL && nx <= ln.r && Math.abs(ny - ln.y) <= s * 0.025) {
          blend(x, y, ln.color[0], ln.color[1], ln.color[2], 1);
        }
      }

      // 4. 右下角放大镜（镜框 + 手柄）
      const cx = s * 0.64;
      const cy = s * 0.63;
      const lensR = s * 0.155;
      const ringW = s * 0.042;
      const dLens = Math.hypot(nx - cx, ny - cy);
      if (dLens < lensR) {
        blend(x, y, 232, 244, 255, 0.88);
      }
      if (Math.abs(dLens - lensR) <= ringW / 2 + 0.6) {
        const aa = Math.min(1, Math.max(0, ringW / 2 + 0.6 - Math.abs(dLens - lensR)));
        blend(x, y, 16, 48, 118, aa);
      }

      // 放大镜手柄（45度向右下延伸）
      const hx1 = cx + lensR * 0.72;
      const hy1 = cy + lensR * 0.72;
      const hx2 = s * 0.86;
      const hy2 = s * 0.85;
      const vx = hx2 - hx1;
      const vy = hy2 - hy1;
      const segLen2 = vx * vx + vy * vy;
      const proj = Math.max(0, Math.min(1, ((nx - hx1) * vx + (ny - hy1) * vy) / segLen2));
      const px = hx1 + proj * vx;
      const py = hy1 + proj * vy;
      const dHandle = Math.hypot(nx - px, ny - py);
      const handleR = s * 0.036;
      if (dHandle <= handleR + 0.6) {
        const aa = Math.min(1, Math.max(0, handleR + 0.6 - dHandle));
        blend(x, y, 16, 48, 118, aa);
      }
    }
  }

  return buf;
}

function buildIcoFromPngs(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const sizes = [256, 64, 48, 32, 16];
const pngEntries = sizes.map((size) => ({
  size,
  png: encodePng(size, size, drawIconRgba(size)),
}));

writeFileSync(resolve(buildDir, 'icon.png'), pngEntries[0].png);
writeFileSync(resolve(buildDir, 'icon.ico'), buildIcoFromPngs(pngEntries));
console.log('Generated desktop icons: build/icon.png & build/icon.ico');
