import type { ImageEnhanceConfig, ImageEnhancePreset } from './types';

export interface Point2D {
  x: number;
  y: number;
}

export interface RgbaImageBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface ImageEnhanceStats {
  appliedPerspective: boolean;
  deskewAngleDeg: number;
  appliedIllumination: boolean;
  appliedDeblur: boolean;
  isDarkBackground: boolean;
}

export interface EnhancedImageResult {
  buffer: RgbaImageBuffer;
  stats: ImageEnhanceStats;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * 求解 8 参数 3×3 单应性矩阵 H（将目标矩形坐标 (u,v) 映射到源图像四边形坐标 (x,y)）。
 */
export function solveHomography(
  dstPts: readonly [Point2D, Point2D, Point2D, Point2D],
  srcPts: readonly [Point2D, Point2D, Point2D, Point2D],
): number[] | null {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i += 1) {
    const d = dstPts[i];
    const s = srcPts[i];
    if (!d || !s) {
      return null;
    }
    A.push([d.x, d.y, 1, 0, 0, 0, -s.x * d.x, -s.x * d.y]);
    b.push(s.x);
    A.push([0, 0, 0, d.x, d.y, 1, -s.y * d.x, -s.y * d.y]);
    b.push(s.y);
  }

  // 列主元高斯消元求解 8x8 线性方程组
  const n = 8;
  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(A[col]?.[col] ?? 0);
    for (let r = col + 1; r < n; r += 1) {
      const val = Math.abs(A[r]?.[col] ?? 0);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-9) {
      return null;
    }
    if (pivotRow !== col) {
      const tmpRow = A[col];
      const targetRow = A[pivotRow];
      if (tmpRow && targetRow) {
        A[col] = targetRow;
        A[pivotRow] = tmpRow;
      }
      const tmpB = b[col] ?? 0;
      b[col] = b[pivotRow] ?? 0;
      b[pivotRow] = tmpB;
    }

    const diag = A[col]?.[col] ?? 1;
    for (let r = col + 1; r < n; r += 1) {
      const factor = (A[r]?.[col] ?? 0) / diag;
      for (let c = col; c < n; c += 1) {
        const rowR = A[r];
        const rowCol = A[col];
        if (rowR && rowCol) {
          rowR[c] = (rowR[c] ?? 0) - factor * (rowCol[c] ?? 0);
        }
      }
      b[r] = (b[r] ?? 0) - factor * (b[col] ?? 0);
    }
  }

  const h = new Array<number>(9).fill(0);
  h[8] = 1;
  for (let r = n - 1; r >= 0; r -= 1) {
    let sum = b[r] ?? 0;
    const rowR = A[r];
    if (!rowR) {
      return null;
    }
    for (let c = r + 1; c < n; c += 1) {
      sum -= (rowR[c] ?? 0) * (h[c] ?? 0);
    }
    h[r] = sum / (rowR[r] ?? 1);
  }
  return h;
}

function sampleBilinear(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  x: number,
  y: number,
  bgR: number,
  bgG: number,
  bgB: number,
  out: Uint8ClampedArray,
  outOffset: number,
): void {
  if (x < 0 || y < 0 || x >= srcW - 1 || y >= srcH - 1) {
    out[outOffset] = bgR;
    out[outOffset + 1] = bgG;
    out[outOffset + 2] = bgB;
    out[outOffset + 3] = 255;
    return;
  }

  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const dx = x - x0;
  const dy = y - y0;
  const invX = 1 - dx;
  const invY = 1 - dy;

  const w00 = invX * invY;
  const w10 = dx * invY;
  const w01 = invX * dy;
  const w11 = dx * dy;

  const i00 = (y0 * srcW + x0) * 4;
  const i10 = i00 + 4;
  const i01 = i00 + srcW * 4;
  const i11 = i01 + 4;

  out[outOffset] = clampByte(
    (src[i00] ?? 0) * w00 + (src[i10] ?? 0) * w10 + (src[i01] ?? 0) * w01 + (src[i11] ?? 0) * w11,
  );
  out[outOffset + 1] = clampByte(
    (src[i00 + 1] ?? 0) * w00 +
      (src[i10 + 1] ?? 0) * w10 +
      (src[i01 + 1] ?? 0) * w01 +
      (src[i11 + 1] ?? 0) * w11,
  );
  out[outOffset + 2] = clampByte(
    (src[i00 + 2] ?? 0) * w00 +
      (src[i10 + 2] ?? 0) * w10 +
      (src[i01 + 2] ?? 0) * w01 +
      (src[i11 + 2] ?? 0) * w11,
  );
  out[outOffset + 3] = 255;
}

/**
 * 将源图像中的任意四边形区域透视拉正为端正矩形（双线性插值，零锯齿）。
 */
export function warpPerspectiveQuad(
  src: RgbaImageBuffer,
  quad: readonly [Point2D, Point2D, Point2D, Point2D],
): RgbaImageBuffer | null {
  const [tl, tr, br, bl] = quad;
  const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botW = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightH = Math.hypot(br.x - tr.x, br.y - tr.y);

  const dstW = Math.max(64, Math.min(2400, Math.round(Math.max(topW, botW))));
  const dstH = Math.max(64, Math.min(2400, Math.round(Math.max(leftH, rightH))));

  const H = solveHomography(
    [
      { x: 0, y: 0 },
      { x: dstW - 1, y: 0 },
      { x: dstW - 1, y: dstH - 1 },
      { x: 0, y: dstH - 1 },
    ],
    quad,
  );
  if (!H) {
    return null;
  }

  const outData = new Uint8ClampedArray(dstW * dstH * 4);
  const h0 = H[0] ?? 1;
  const h1 = H[1] ?? 0;
  const h2 = H[2] ?? 0;
  const h3 = H[3] ?? 0;
  const h4 = H[4] ?? 1;
  const h5 = H[5] ?? 0;
  const h6 = H[6] ?? 0;
  const h7 = H[7] ?? 0;

  for (let y = 0; y < dstH; y += 1) {
    for (let x = 0; x < dstW; x += 1) {
      const denom = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / denom;
      const sy = (h3 * x + h4 * y + h5) / denom;
      sampleBilinear(
        src.data,
        src.width,
        src.height,
        sx,
        sy,
        255,
        255,
        255,
        outData,
        (y * dstW + x) * 4,
      );
    }
  }

  return { data: outData, width: dstW, height: dstH };
}

function computeQuadArea(quad: readonly [Point2D, Point2D, Point2D, Point2D]): number {
  let area = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    if (a && b) {
      area += a.x * b.y - b.x * a.y;
    }
  }
  return Math.abs(area) * 0.5;
}

/**
 * 自动检测“暗背景上的亮纸张/屏幕”文档四角（透视畸变检测）：
 * 仅在检测到清晰的高对比纸张边界、面积在 24%~94% 且确实存在明显梯形/倾斜畸变时返回四角坐标，
 * 避免对满幅截图或近景照片产生误裁剪。
 */
export function detectDocumentQuad(
  buf: RgbaImageBuffer,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const { data, width, height } = buf;
  if (width < 80 || height < 80) {
    return null;
  }

  // 下采样到长边 <= 220px 做快速连通区域与极值角点分析
  const scale = Math.min(1, 220 / Math.max(width, height));
  const sw = Math.max(24, Math.round(width * scale));
  const sh = Math.max(24, Math.round(height * scale));
  const lum = new Uint8Array(sw * sh);

  for (let y = 0; y < sh; y += 1) {
    const sy = Math.min(height - 1, Math.round(y / scale));
    for (let x = 0; x < sw; x += 1) {
      const sx = Math.min(width - 1, Math.round(x / scale));
      const idx = (sy * width + sx) * 4;
      lum[y * sw + x] = Math.round(
        0.299 * (data[idx] ?? 0) + 0.587 * (data[idx + 1] ?? 0) + 0.114 * (data[idx + 2] ?? 0),
      );
    }
  }

  // 采样四周边缘平均亮度与中心区域平均亮度，判断是否存在明显“暗桌面 + 亮文档页”
  let borderSum = 0;
  let borderCnt = 0;
  const bMargin = Math.max(2, Math.round(Math.min(sw, sh) * 0.04));
  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      if (x < bMargin || x >= sw - bMargin || y < bMargin || y >= sh - bMargin) {
        borderSum += lum[y * sw + x] ?? 0;
        borderCnt += 1;
      }
    }
  }
  let centerSum = 0;
  let centerCnt = 0;
  const cx0 = Math.floor(sw * 0.25);
  const cx1 = Math.ceil(sw * 0.75);
  const cy0 = Math.floor(sh * 0.25);
  const cy1 = Math.ceil(sh * 0.75);
  for (let y = cy0; y < cy1; y += 1) {
    for (let x = cx0; x < cx1; x += 1) {
      centerSum += lum[y * sw + x] ?? 0;
      centerCnt += 1;
    }
  }

  const borderAvg = borderSum / Math.max(1, borderCnt);
  const centerAvg = centerSum / Math.max(1, centerCnt);
  if (centerAvg - borderAvg < 38) {
    return null;
  }

  // 自适应阈值分割亮纸张前景
  const thresh = borderAvg + (centerAvg - borderAvg) * 0.48;
  const mask = new Uint8Array(sw * sh);
  for (let i = 0; i < lum.length; i += 1) {
    mask[i] = (lum[i] ?? 0) >= thresh ? 1 : 0;
  }

  // 简单 3x3 腐蚀去散点噪声
  const clean = new Uint8Array(sw * sh);
  for (let y = 1; y < sh - 1; y += 1) {
    for (let x = 1; x < sw - 1; x += 1) {
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          neighbors += mask[(y + dy) * sw + (x + dx)] ?? 0;
        }
      }
      clean[y * sw + x] = neighbors >= 6 ? 1 : 0;
    }
  }

  // 从中心点做 BFS 提取最大主文档连通块，杜绝边缘杂物干扰
  const visited = new Uint8Array(sw * sh);
  const queue = new Int32Array(sw * sh);
  let qHead = 0;
  let qTail = 0;
  const midX = Math.floor(sw / 2);
  const midY = Math.floor(sh / 2);
  let seed = -1;
  for (let r = 0; r < Math.min(sw, sh) / 4 && seed < 0; r += 2) {
    for (let dy = -r; dy <= r && seed < 0; dy += 2) {
      for (let dx = -r; dx <= r && seed < 0; dx += 2) {
        const px = midX + dx;
        const py = midY + dy;
        if (px >= 1 && px < sw - 1 && py >= 1 && py < sh - 1 && clean[py * sw + px] === 1) {
          seed = py * sw + px;
        }
      }
    }
  }
  if (seed < 0) {
    return null;
  }

  visited[seed] = 1;
  queue[qTail++] = seed;

  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let tl: Point2D = { x: 0, y: 0 };
  let br: Point2D = { x: sw - 1, y: sh - 1 };
  let tr: Point2D = { x: sw - 1, y: 0 };
  let bl: Point2D = { x: 0, y: sh - 1 };
  let compPixels = 0;

  while (qHead < qTail) {
    const cur = queue[qHead++] ?? 0;
    const x = cur % sw;
    const y = Math.floor(cur / sw);
    compPixels += 1;

    const sum = x + y;
    const diff = x - y;
    if (sum < minSum) {
      minSum = sum;
      tl = { x, y };
    }
    if (sum > maxSum) {
      maxSum = sum;
      br = { x, y };
    }
    if (diff > maxDiff) {
      maxDiff = diff;
      tr = { x, y };
    }
    if (diff < minDiff) {
      minDiff = diff;
      bl = { x, y };
    }

    const dirs = [cur - 1, cur + 1, cur - sw, cur + sw];
    for (const nxt of dirs) {
      if (nxt >= 0 && nxt < sw * sh && !visited[nxt] && clean[nxt] === 1) {
        const nx = nxt % sw;
        if (Math.abs(nx - x) <= 1) {
          visited[nxt] = 1;
          queue[qTail++] = nxt;
        }
      }
    }
  }

  const totalPixels = sw * sh;
  const quad: [Point2D, Point2D, Point2D, Point2D] = [tl, tr, br, bl];
  const quadArea = computeQuadArea(quad);
  const areaRatio = quadArea / totalPixels;
  const fillRatio = compPixels / Math.max(1, quadArea);

  // 严格合理性检查：面积 24%~94%，矩形填充度 >= 0.78，确保确实是一整张四边形文档
  if (areaRatio < 0.24 || areaRatio > 0.94 || fillRatio < 0.78) {
    return null;
  }

  // 检查是否真的存在明显透视/梯形/裁剪价值（避免对已端正满幅图无意义重采样）
  const topWidth = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botWidth = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftHeight = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightHeight = Math.hypot(br.x - tr.x, br.y - tr.y);
  if (
    topWidth < sw * 0.3 ||
    botWidth < sw * 0.3 ||
    leftHeight < sh * 0.3 ||
    rightHeight < sh * 0.3
  ) {
    return null;
  }

  const widthSkew = Math.abs(topWidth - botWidth) / Math.max(topWidth, botWidth);
  const heightSkew = Math.abs(leftHeight - rightHeight) / Math.max(leftHeight, rightHeight);
  const topSlope = Math.abs(tr.y - tl.y) / Math.max(1, topWidth);
  const leftSlope = Math.abs(bl.x - tl.x) / Math.max(1, leftHeight);

  if (
    widthSkew < 0.02 &&
    heightSkew < 0.02 &&
    topSlope < 0.018 &&
    leftSlope < 0.018 &&
    areaRatio > 0.88
  ) {
    return null;
  }

  // 还原到原图坐标（稍微外扩 2px 防止紧贴字边缘被裁）
  const pad = 2 / scale;
  const mapPt = (p: Point2D, dx: number, dy: number): Point2D => ({
    x: Math.max(0, Math.min(width - 1, p.x / scale + dx * pad)),
    y: Math.max(0, Math.min(height - 1, p.y / scale + dy * pad)),
  });

  return [mapPt(tl, -1, -1), mapPt(tr, 1, -1), mapPt(br, 1, 1), mapPt(bl, -1, 1)];
}

/**
 * 基于水平文字行投影方差最大化估算文档倾斜角度（Deskew，范围 -7° ~ +7°）。
 * 适用于歪斜拍摄的扫描件或近景板书照片。
 */
export function estimateSkewAngleDeg(buf: RgbaImageBuffer): number {
  const { data, width, height } = buf;
  if (width < 80 || height < 80) {
    return 0;
  }

  const scale = Math.min(1, 240 / Math.max(width, height));
  const sw = Math.max(32, Math.round(width * scale));
  const sh = Math.max(32, Math.round(height * scale));
  const lum = new Uint8Array(sw * sh);

  for (let y = 0; y < sh; y += 1) {
    const sy = Math.min(height - 1, Math.round(y / scale));
    for (let x = 0; x < sw; x += 1) {
      const sx = Math.min(width - 1, Math.round(x / scale));
      const idx = (sy * width + sx) * 4;
      lum[y * sw + x] = Math.round(
        0.299 * (data[idx] ?? 0) + 0.587 * (data[idx + 1] ?? 0) + 0.114 * (data[idx + 2] ?? 0),
      );
    }
  }

  // 提取水平笔画梯度点作为文字特征点（不依赖亮底或暗底，黑板与白纸均有效）
  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const cx = sw / 2;
  const cy = sh / 2;
  for (let y = 2; y < sh - 2; y += 1) {
    for (let x = 2; x < sw - 2; x += 1) {
      const gradV = Math.abs((lum[(y + 1) * sw + x] ?? 0) - (lum[(y - 1) * sw + x] ?? 0));
      const gradH = Math.abs((lum[y * sw + x + 1] ?? 0) - (lum[y * sw + x - 1] ?? 0));
      if (gradV >= 26 || gradH >= 26) {
        ptsX.push(x - cx);
        ptsY.push(y - cy);
      }
    }
  }

  if (ptsX.length < 120) {
    return 0;
  }

  const scoreAngle = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    const bins = new Int32Array(sh + 20);
    const offset = Math.floor(sh / 2) + 10;
    for (let i = 0; i < ptsX.length; i += 1) {
      const ry = Math.round((ptsX[i] ?? 0) * sinA + (ptsY[i] ?? 0) * cosA + offset);
      if (ry >= 0 && ry < bins.length) {
        bins[ry] = (bins[ry] ?? 0) + 1;
      }
    }
    // 投影直方图平方和越大，说明文字行越水平对齐
    let energy = 0;
    for (let i = 0; i < bins.length; i += 1) {
      const v = bins[i] ?? 0;
      energy += v * v;
    }
    return energy;
  };

  const zeroEnergy = scoreAngle(0);
  let bestDeg = 0;
  let bestEnergy = zeroEnergy;

  // 粗搜：-7° ~ +7°，步长 1°
  for (let deg = -7; deg <= 7; deg += 1) {
    const e = scoreAngle(deg);
    if (e > bestEnergy) {
      bestEnergy = e;
      bestDeg = deg;
    }
  }

  // 精搜：在最优角度 ±1° 内以 0.25° 细搜
  const coarseBest = bestDeg;
  for (let d = coarseBest - 1; d <= coarseBest + 1; d += 0.25) {
    const e = scoreAngle(d);
    if (e > bestEnergy) {
      bestEnergy = e;
      bestDeg = d;
    }
  }

  // 只有倾角 >= 0.6° 且水平对齐能量显著提升 (>= 8%) 时才旋转纠偏
  if (Math.abs(bestDeg) < 0.6 || bestEnergy < zeroEnergy * 1.08) {
    return 0;
  }
  return Math.round(bestDeg * 100) / 100;
}

/**
 * 旋转纠偏（双线性插值 + 智能边缘背景色填充）。
 */
export function rotateImageDeskew(src: RgbaImageBuffer, angleDeg: number): RgbaImageBuffer {
  const { data, width, height } = src;
  const rad = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;

  // 采样四角平均色作为旋转边界填充色
  const corners = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    ((height - 1) * width + (width - 1)) * 4,
  ];
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  for (const c of corners) {
    bgR += data[c] ?? 255;
    bgG += data[c + 1] ?? 255;
    bgB += data[c + 2] ?? 255;
  }
  bgR = Math.round(bgR / 4);
  bgG = Math.round(bgG / 4);
  bgB = Math.round(bgB / 4);

  const outData = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const dy = y - cy;
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx;
      const sx = dx * cosA + dy * sinA + cx;
      const sy = -dx * sinA + dy * cosA + cy;
      sampleBilinear(data, width, height, sx, sy, bgR, bgG, bgB, outData, (y * width + x) * 4);
    }
  }
  return { data: outData, width, height };
}

/**
 * 基于 O(W*H) 积分图局部光照估计的去阴影与文档对比度增强：
 * - 自动区分浅底纸张/白板与深底黑板/深色PPT
 * - 浅底图：消除手机投影/暗角阴影，白底更净、黑字更清晰，并保留红蓝批注色彩
 * - 深底图：保留深底不误漂白，拉升浅色粉笔/白字对比度
 */
export function applyIlluminationAndContrast(
  buf: RgbaImageBuffer,
  preset: ImageEnhancePreset,
): { isDarkBackground: boolean } {
  const { data, width, height } = buf;
  const total = width * height;
  const lum = new Float32Array(total);
  const hist = new Uint32Array(256);

  for (let i = 0; i < total; i += 1) {
    const o = i * 4;
    const y = 0.299 * (data[o] ?? 0) + 0.587 * (data[o + 1] ?? 0) + 0.114 * (data[o + 2] ?? 0);
    lum[i] = y;
    const bin = clampByte(y);
    hist[bin] = (hist[bin] ?? 0) + 1;
  }

  // 计算 50% 中位亮度以判断浅底文档 vs 深底黑板
  let acc = 0;
  let medianLum = 128;
  const half = total * 0.5;
  for (let b = 0; b < 256; b += 1) {
    acc += hist[b] ?? 0;
    if (acc >= half) {
      medianLum = b;
      break;
    }
  }
  const isDarkBackground = medianLum < 96;

  // 构建 2D 积分图做大窗口局部背景光照估计
  const iw = width + 1;
  const integral = new Float64Array(iw * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    const rowOff = (y + 1) * iw;
    const prevOff = y * iw;
    for (let x = 0; x < width; x += 1) {
      rowSum += lum[y * width + x] ?? 0;
      integral[rowOff + x + 1] = (integral[prevOff + x + 1] ?? 0) + rowSum;
    }
  }

  const radius = Math.max(12, Math.min(48, Math.round(Math.min(width, height) * 0.045)));
  const isScanWhite = preset === 'scan-white';
  const blend = isScanWhite ? 0.88 : 0.48;

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const r0 = y0 * iw;
    const r1 = (y1 + 1) * iw;
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const localMean =
        ((integral[r1 + x1 + 1] ?? 0) -
          (integral[r0 + x1 + 1] ?? 0) -
          (integral[r1 + x0] ?? 0) +
          (integral[r0 + x0] ?? 0)) /
        area;

      const idx = y * width + x;
      const yOrig = lum[idx] ?? 0;
      let yNext = yOrig;

      if (!isDarkBackground) {
        // 浅底文档：按局部光照做白底归一化，消除阴影暗角
        const bgRef = Math.max(92, localMean * 1.04);
        const normalized = Math.min(255, (yOrig / bgRef) * 248);
        yNext = yOrig * (1 - blend) + normalized * blend;
        if (isScanWhite) {
          // 扫描件白底漂白 + 黑字加浓曲线
          if (yNext > 224) {
            yNext = 252;
          } else if (yNext < 168) {
            yNext = Math.max(0, yNext * 0.82 - 8);
          }
        } else {
          // 自然模式轻微对比度增强
          yNext = (yNext - 128) * 1.12 + 132;
        }
      } else {
        // 深底黑板/深色课件：按局部背景提亮前景粉笔/浅色字
        const delta = yOrig - localMean;
        yNext = yOrig + delta * (isScanWhite ? 0.55 : 0.35);
      }

      const o = idx * 4;
      const r = data[o] ?? 0;
      const g = data[o + 1] ?? 0;
      const b = data[o + 2] ?? 0;

      if (yOrig > 4) {
        const gain = Math.max(0.2, Math.min(2.4, yNext / yOrig));
        data[o] = clampByte(r * gain);
        data[o + 1] = clampByte(g * gain);
        data[o + 2] = clampByte(b * gain);
      } else {
        const shift = yNext - yOrig;
        data[o] = clampByte(r + shift);
        data[o + 1] = clampByte(g + shift);
        data[o + 2] = clampByte(b + shift);
      }
    }
  }

  return { isDarkBackground };
}

/**
 * 可分离快速高斯卷积（5-tap [1, 4, 6, 4, 1]/16，支持多轮迭代模拟不同模糊尺度）。
 */
function blurLuminanceSeparable(
  src: Float32Array,
  width: number,
  height: number,
  passes: number,
): Float32Array {
  let curr = new Float32Array(src);
  let tmp = new Float32Array(src.length);

  for (let p = 0; p < passes; p += 1) {
    // 水平方向
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        const x0 = Math.max(0, x - 2);
        const x1 = Math.max(0, x - 1);
        const x3 = Math.min(width - 1, x + 1);
        const x4 = Math.min(width - 1, x + 2);
        tmp[row + x] =
          ((curr[row + x0] ?? 0) +
            4 * (curr[row + x1] ?? 0) +
            6 * (curr[row + x] ?? 0) +
            4 * (curr[row + x3] ?? 0) +
            (curr[row + x4] ?? 0)) *
          0.0625;
      }
    }
    // 垂直方向
    const next = new Float32Array(src.length);
    for (let y = 0; y < height; y += 1) {
      const y0 = Math.max(0, y - 2) * width;
      const y1 = Math.max(0, y - 1) * width;
      const y2 = y * width;
      const y3 = Math.min(height - 1, y + 1) * width;
      const y4 = Math.min(height - 1, y + 2) * width;
      for (let x = 0; x < width; x += 1) {
        next[y2 + x] =
          ((tmp[y0 + x] ?? 0) +
            4 * (tmp[y1 + x] ?? 0) +
            6 * (tmp[y2 + x] ?? 0) +
            4 * (tmp[y3 + x] ?? 0) +
            (tmp[y4 + x] ?? 0)) *
          0.0625;
      }
    }
    curr = next;
    tmp = new Float32Array(src.length);
  }

  return curr;
}

/**
 * 多尺度反锐化掩膜去模糊（Deblur）：
 * 仅在亮度通道增强真实笔画边缘（带软噪声门限与防振铃限幅），保护原图色彩且不放大背景噪点。
 */
export function applyDeblurUnsharpMask(buf: RgbaImageBuffer, preset: ImageEnhancePreset): void {
  const { data, width, height } = buf;
  const total = width * height;
  const lum = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const o = i * 4;
    lum[i] = 0.299 * (data[o] ?? 0) + 0.587 * (data[o + 1] ?? 0) + 0.114 * (data[o + 2] ?? 0);
  }

  const blurFine = blurLuminanceSeparable(lum, width, height, 1);
  const blurMedium = blurLuminanceSeparable(blurFine, width, height, 2);

  const fineAmount = preset === 'strong-deblur' ? 1.85 : preset === 'scan-white' ? 1.45 : 1.15;
  const medAmount = preset === 'strong-deblur' ? 0.65 : 0.35;
  const noiseThreshold = preset === 'strong-deblur' ? 3.0 : 4.2;
  const maxBoost = preset === 'strong-deblur' ? 78 : 58;

  for (let i = 0; i < total; i += 1) {
    const yOrig = lum[i] ?? 0;
    const fineDiff = yOrig - (blurFine[i] ?? yOrig);
    const medDiff = yOrig - (blurMedium[i] ?? yOrig);

    let delta = 0;
    if (Math.abs(fineDiff) > noiseThreshold) {
      delta += fineDiff * fineAmount;
    }
    if (Math.abs(medDiff) > noiseThreshold * 1.2) {
      delta += medDiff * medAmount;
    }
    if (delta === 0) {
      continue;
    }
    delta = Math.max(-maxBoost, Math.min(maxBoost, delta));
    const o = i * 4;
    data[o] = clampByte((data[o] ?? 0) + delta);
    data[o + 1] = clampByte((data[o + 1] ?? 0) + delta);
    data[o + 2] = clampByte((data[o + 2] ?? 0) + delta);
  }
}

/**
 * 完整画质增强流水线（纯像素，支持 Node 单元测试与浏览器 Canvas）：
 * 1. 畸变纠正（优先自动四点透视拉正；若无明显纸张外框，则执行自动倾角 Deskew 拉直）
 * 2. 去阴影与局部光照均衡
 * 3. 多尺度去模糊锐化
 */
export function enhanceRgbaBuffer(
  input: RgbaImageBuffer,
  config: Pick<
    ImageEnhanceConfig,
    'perspectiveAndDeskew' | 'deblur' | 'illuminationAndContrast' | 'preset'
  >,
): EnhancedImageResult {
  let curr: RgbaImageBuffer = {
    data: new Uint8ClampedArray(input.data),
    width: input.width,
    height: input.height,
  };
  let appliedPerspective = false;
  let deskewAngleDeg = 0;
  let appliedIllumination = false;
  let appliedDeblur = false;
  let isDarkBackground = false;

  if (config.perspectiveAndDeskew) {
    const quad = detectDocumentQuad(curr);
    if (quad) {
      const warped = warpPerspectiveQuad(curr, quad);
      if (warped) {
        curr = warped;
        appliedPerspective = true;
      }
    }
    // 透视变换后再做一次微小倾角检查（或未检测到外框时直接纠偏）
    const skew = estimateSkewAngleDeg(curr);
    if (Math.abs(skew) >= 0.6) {
      curr = rotateImageDeskew(curr, -skew);
      deskewAngleDeg = skew;
    }
  }

  if (config.illuminationAndContrast) {
    const res = applyIlluminationAndContrast(curr, config.preset);
    isDarkBackground = res.isDarkBackground;
    appliedIllumination = true;
  }

  if (config.deblur) {
    applyDeblurUnsharpMask(curr, config.preset);
    appliedDeblur = true;
  }

  return {
    buffer: curr,
    stats: {
      appliedPerspective,
      deskewAngleDeg,
      appliedIllumination,
      appliedDeblur,
      isDarkBackground,
    },
  };
}

/**
 * 浏览器端对 Canvas 直接执行画质增强（可原地更新尺寸与像素，适用于扫描 PDF 页面增强）。
 */
export function enhanceCanvas(
  sourceCanvas: HTMLCanvasElement,
  config: Pick<
    ImageEnhanceConfig,
    'perspectiveAndDeskew' | 'deblur' | 'illuminationAndContrast' | 'preset'
  >,
): { canvas: HTMLCanvasElement; stats: ImageEnhanceStats } {
  const ctx = sourceCanvas.getContext('2d');
  if (!ctx || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return {
      canvas: sourceCanvas,
      stats: {
        appliedPerspective: false,
        deskewAngleDeg: 0,
        appliedIllumination: false,
        appliedDeblur: false,
        isDarkBackground: false,
      },
    };
  }
  const imgData = ctx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
  const enhanced = enhanceRgbaBuffer(
    { data: imgData.data, width: imgData.width, height: imgData.height },
    config,
  );

  const outCanvas = document.createElement('canvas');
  outCanvas.width = enhanced.buffer.width;
  outCanvas.height = enhanced.buffer.height;
  const outCtx = outCanvas.getContext('2d');
  if (outCtx) {
    const outImgData = outCtx.createImageData(enhanced.buffer.width, enhanced.buffer.height);
    outImgData.data.set(enhanced.buffer.data);
    outCtx.putImageData(outImgData, 0, 0);
  }
  return { canvas: outCanvas, stats: enhanced.stats };
}

/**
 * 浏览器端对图片 DataURL 执行离线画质增强，返回增强后的高清 JPEG DataURL、宽高比与统计信息。
 */
export async function enhanceImageDataUrl(
  dataUrl: string,
  config: Pick<
    ImageEnhanceConfig,
    'perspectiveAndDeskew' | 'deblur' | 'illuminationAndContrast' | 'preset'
  >,
  maxDimension = 1800,
): Promise<{ dataUrl: string; aspectRatio: number; stats: ImageEnhanceStats }> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片加载失败'));
    el.src = dataUrl;
  });

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const scale = Math.min(1, maxDimension / Math.max(1, srcW, srcH));
  const targetW = Math.max(1, Math.round(srcW * scale));
  const targetH = Math.max(1, Math.round(srcH * scale));

  const workCanvas = document.createElement('canvas');
  workCanvas.width = targetW;
  workCanvas.height = targetH;
  const ctx = workCanvas.getContext('2d');
  if (!ctx) {
    return {
      dataUrl,
      aspectRatio: srcW / Math.max(1, srcH),
      stats: {
        appliedPerspective: false,
        deskewAngleDeg: 0,
        appliedIllumination: false,
        appliedDeblur: false,
        isDarkBackground: false,
      },
    };
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const { canvas: outCanvas, stats } = enhanceCanvas(workCanvas, config);
  return {
    dataUrl: outCanvas.toDataURL('image/jpeg', 0.9),
    aspectRatio: Math.round((outCanvas.width / Math.max(1, outCanvas.height)) * 1000) / 1000,
    stats,
  };
}

export function formatEnhanceStatsLabel(stats: ImageEnhanceStats): string {
  const tags: string[] = [];
  if (stats.appliedPerspective) {
    tags.push('透视拉正');
  }
  if (Math.abs(stats.deskewAngleDeg) >= 0.6) {
    tags.push(`纠偏 ${stats.deskewAngleDeg > 0 ? '+' : ''}${stats.deskewAngleDeg.toFixed(1)}°`);
  }
  if (stats.appliedIllumination) {
    tags.push(stats.isDarkBackground ? '深底对比度增强' : '去阴影提亮');
  }
  if (stats.appliedDeblur) {
    tags.push('去模糊锐化');
  }
  return tags.length > 0 ? tags.join(' + ') : '已处理';
}
