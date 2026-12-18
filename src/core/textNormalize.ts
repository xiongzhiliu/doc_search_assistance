import type { CompactSegments, NormalizedRect } from './types';

/**
 * 供 textNormalize 消费的最小 PDF 文本项接口（兼容 pdfjs-dist TextItem，方便单元测试）。
 */
export interface RawPdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

export interface ViewportMetrics {
  width: number;
  height: number;
  /** PDF.js viewport.transform 6 元素仿射变换矩阵 */
  transform: number[];
}

export interface NormalizedPageText {
  normText: string;
  displayText: string;
  segments: CompactSegments;
}

const CJK_REGEX =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\u3040-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF]/;

export function isCjkChar(ch: string): boolean {
  return ch.length > 0 && CJK_REGEX.test(ch);
}

export function isWhitespace(ch: string): boolean {
  return /\s/.test(ch) || ch === '\u3000' || ch === '\u00A0' || ch === '\u200B';
}

/**
 * 将全角 ASCII 字符转为半角字符，保持 1-to-1 字符长度不变。
 */
export function normalizeSingleCharForDisplay(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0);
  }
  if (code === 0x3000 || code === 0x00a0) {
    return ' ';
  }
  return ch;
}

/**
 * 将单字符转为小写规范化字符，保持严格 1-to-1 映射。
 */
export function normalizeSingleCharForSearch(displayChar: string): string {
  const lower = displayChar.toLowerCase();
  return lower.length === 1 ? lower : displayChar;
}

/**
 * 规范化查询词（与页面文本规范化规则保持完全一致）：
 * - 全角转半角
 * - 去除中文字符之间的排版空格或换行
 * - 英文忽略大小写
 * - 连续空白折叠为单空格
 */
export function normalizeQueryFragment(input: string): string {
  const rawChars = Array.from(input);
  let result = '';
  let lastNonSpace = '';
  let pendingSpace = false;

  for (const rawCh of rawChars) {
    const ch = normalizeSingleCharForDisplay(rawCh);
    if (isWhitespace(ch)) {
      if (result.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      if (!isCjkChar(lastNonSpace) || !isCjkChar(ch)) {
        result += ' ';
      }
      pendingSpace = false;
    }

    result += normalizeSingleCharForSearch(ch);
    lastNonSpace = ch;
  }

  return result.trim();
}

/**
 * 2D 仿射矩阵乘法（与 pdfjs-dist Util.transform 完全等价，不强依赖 DOM/pdfjs 运行时）。
 */
export function multiplyTransform(m1: number[], m2: number[]): number[] {
  const a1 = m1[0] ?? 1;
  const b1 = m1[1] ?? 0;
  const c1 = m1[2] ?? 0;
  const d1 = m1[3] ?? 1;
  const e1 = m1[4] ?? 0;
  const f1 = m1[5] ?? 0;

  const a2 = m2[0] ?? 1;
  const b2 = m2[1] ?? 0;
  const c2 = m2[2] ?? 0;
  const d2 = m2[3] ?? 1;
  const e2 = m2[4] ?? 0;
  const f2 = m2[5] ?? 0;

  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) {
    return 0;
  }
  return Math.max(0, Math.min(1, v));
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * 估算单字符在等宽比例中的视觉宽度权重（用于把段级矩形精确切分到命中的子串）。
 */
function charVisualWeight(ch: string): number {
  if (isWhitespace(ch)) {
    return 0.45;
  }
  if (isCjkChar(ch)) {
    return 1.0;
  }
  if (/[ilI1.,;:'|!]/.test(ch)) {
    return 0.35;
  }
  if (/[mwMW]/.test(ch)) {
    return 0.8;
  }
  return 0.56;
}

/**
 * 计算单个 PDF TextItem 在归一化视口中的外接矩形。
 */
export function computeItemNormalizedRect(
  item: RawPdfTextItem,
  viewport: ViewportMetrics,
): NormalizedRect {
  const tx = multiplyTransform(viewport.transform, item.transform);
  const scaleX = Math.hypot(tx[0] ?? 0, tx[1] ?? 0);
  const scaleY = Math.hypot(tx[2] ?? 0, tx[3] ?? 0);
  const fontHeight = scaleY > 0 ? scaleY : item.height > 0 ? item.height : scaleX || 12;

  const vw = viewport.width > 0 ? viewport.width : 1;
  const vh = viewport.height > 0 ? viewport.height : 1;

  // 计算文字宽度：优先使用 PDF 提供的 item.width，按视口比例缩放
  const viewportScale = Math.hypot(viewport.transform[0] ?? 1, viewport.transform[1] ?? 0) || 1;
  let boxW = item.width > 0 ? item.width * viewportScale : 0;
  if (boxW <= 0) {
    let totalW = 0;
    for (const ch of item.str) {
      totalW += charVisualWeight(ch);
    }
    boxW = Math.max(fontHeight * 0.5, totalW * fontHeight);
  }

  const angle = Math.atan2(tx[1] ?? 0, tx[0] ?? 1);
  const boxH = fontHeight * 1.15;
  const ascent = fontHeight * 0.9;
  const descent = fontHeight * 0.25;

  const baseX = tx[4] ?? 0;
  const baseY = tx[5] ?? 0;

  if (Math.abs(angle) < 0.02) {
    const x = clamp01(baseX / vw);
    const y = clamp01((baseY - ascent) / vh);
    const right = clamp01((baseX + boxW) / vw);
    const bottom = clamp01((baseY + descent) / vh);
    return {
      x: round4(x),
      y: round4(y),
      w: round4(Math.max(0.002, right - x)),
      h: round4(Math.max(0.002, bottom - y)),
    };
  }

  // 旋转文本（竖排或倾斜标注）：计算四角点并取轴对齐外接框
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const corners: [number, number][] = [
    [baseX + ascent * sin, baseY - ascent * cos],
    [baseX + boxW * cos + ascent * sin, baseY + boxW * sin - ascent * cos],
    [baseX + boxW * cos - descent * sin, baseY + boxW * sin + descent * cos],
    [baseX - descent * sin, baseY + descent * cos],
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [cx, cy] of corners) {
    minX = Math.min(minX, cx);
    maxX = Math.max(maxX, cx);
    minY = Math.min(minY, cy);
    maxY = Math.max(maxY, cy);
  }

  const x = clamp01(minX / vw);
  const y = clamp01(minY / vh);
  const right = clamp01(maxX / vw);
  const bottom = clamp01(Math.max(maxY, minY + boxH * 0.3) / vh);
  return {
    x: round4(x),
    y: round4(y),
    w: round4(Math.max(0.002, right - x)),
    h: round4(Math.max(0.002, bottom - y)),
  };
}

/**
 * 找到下一个非空白字符，用于判断空白是否夹在两个中文字符之间。
 */
function findNextNonSpaceChar(items: RawPdfTextItem[], itemIdx: number, charIdx: number): string {
  for (let i = itemIdx; i < items.length; i += 1) {
    const str = items[i]?.str ?? '';
    const start = i === itemIdx ? charIdx : 0;
    for (let j = start; j < str.length; j += 1) {
      const ch = normalizeSingleCharForDisplay(str[j] ?? '');
      if (!isWhitespace(ch)) {
        return ch;
      }
    }
  }
  return '';
}

/**
 * 提取并规范化单页 PDF 文本，同时建立规范化索引 -> 视口归一化坐标的精确映射。
 * 核心处理：
 * - 中文被换行或排版空格拆开（如“有限\n元”、“有 限 元”）时自动无缝拼接，同时保留每一段的真实坐标。
 * - 英文/数字跨行或分段时自动补充空格并统一小写，避免英文单词黏连。
 * - 保留 displayText 与 normText 严格等长。
 */
export function extractNormalizedPageText(
  items: RawPdfTextItem[],
  viewport: ViewportMetrics,
): NormalizedPageText {
  const displayChars: string[] = [];
  const normChars: string[] = [];
  const segments: CompactSegments = [];

  let lastEmittedChar = '';
  let lastItemRect: NormalizedRect | null = null;
  let pendingBreak = false;

  for (let itemIdx = 0; itemIdx < items.length; itemIdx += 1) {
    const item = items[itemIdx];
    if (!item || item.str.length === 0) {
      if (item?.hasEOL && displayChars.length > 0) {
        pendingBreak = true;
      }
      continue;
    }

    const itemRect = computeItemNormalizedRect(item, viewport);
    const rawChars = Array.from(item.str);
    const weights = rawChars.map((ch) => charVisualWeight(ch));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

    // 检查是否因为物理间距（不同行或水平较大空隙）需要在当前项之前补空格
    if (lastItemRect && displayChars.length > 0 && !pendingBreak) {
      const sameLine =
        Math.abs(itemRect.y - lastItemRect.y) < Math.max(itemRect.h, lastItemRect.h) * 0.6;
      if (!sameLine) {
        pendingBreak = true;
      } else {
        const horizGap = itemRect.x - (lastItemRect.x + lastItemRect.w);
        const avgCharW = itemRect.w / Math.max(1, rawChars.length);
        if (horizGap > Math.max(avgCharW * 0.45, 0.006)) {
          pendingBreak = true;
        }
      }
    }

    let accWeight = 0;
    let segStartNorm = -1;
    let segStartWeight = 0;
    let segEndWeight = 0;

    const flushSubSegment = (): void => {
      if (segStartNorm < 0) {
        return;
      }
      const endNorm = normChars.length;
      if (endNorm > segStartNorm) {
        const ratioStart = segStartWeight / totalWeight;
        const ratioEnd = Math.min(1, segEndWeight / totalWeight);
        const subX = round4(itemRect.x + itemRect.w * ratioStart);
        const subW = round4(Math.max(0.002, itemRect.w * Math.max(0.05, ratioEnd - ratioStart)));
        segments.push(segStartNorm, endNorm, subX, itemRect.y, subW, itemRect.h);
      }
      segStartNorm = -1;
    };

    for (let charIdx = 0; charIdx < rawChars.length; charIdx += 1) {
      const rawCh = rawChars[charIdx] ?? '';
      const ch = normalizeSingleCharForDisplay(rawCh);
      const w = weights[charIdx] ?? 0.5;

      if (isWhitespace(ch)) {
        flushSubSegment();
        if (displayChars.length > 0) {
          pendingBreak = true;
        }
        accWeight += w;
        continue;
      }

      if (pendingBreak && displayChars.length > 0) {
        const nextChar = ch;
        // 仅当两侧不都是中文字符时保留空格（中文跨行/排版空格直接拼接）
        if (!isCjkChar(lastEmittedChar) || !isCjkChar(nextChar)) {
          if (lastEmittedChar !== ' ') {
            displayChars.push(' ');
            normChars.push(' ');
            lastEmittedChar = ' ';
          }
        }
        pendingBreak = false;
      }

      if (segStartNorm < 0) {
        segStartNorm = normChars.length;
        segStartWeight = accWeight;
      }

      displayChars.push(ch);
      normChars.push(normalizeSingleCharForSearch(ch));
      lastEmittedChar = ch;
      accWeight += w;
      segEndWeight = accWeight;

      // 如果下一个字符是空白且再之后是中文，提前结束当前子段避免坐标跨空格漂移
      const nextRaw = rawChars[charIdx + 1];
      if (nextRaw !== undefined && isWhitespace(normalizeSingleCharForDisplay(nextRaw))) {
        const lookahead = findNextNonSpaceChar(items, itemIdx, charIdx + 1);
        if (isCjkChar(ch) && isCjkChar(lookahead)) {
          flushSubSegment();
        }
      }
    }

    flushSubSegment();
    lastItemRect = itemRect;
    if (item.hasEOL && displayChars.length > 0) {
      pendingBreak = true;
    }
  }

  return {
    normText: normChars.join(''),
    displayText: displayChars.join(''),
    segments,
  };
}

/**
 * 将规范化文本中的命中区间 [matchStart, matchEnd) 还原为页面上的一个或多个归一化高亮矩形。
 * 当命中词跨行或跨多个 TextItem 时，会自动返回所有覆盖段的矩形并合并同行相邻框。
 */
export function resolveMatchRects(
  segments: CompactSegments,
  normText: string,
  matchStart: number,
  matchEnd: number,
): NormalizedRect[] {
  const rawRects: NormalizedRect[] = [];

  for (let i = 0; i + 5 < segments.length; i += 6) {
    const segStart = segments[i] ?? 0;
    const segEnd = segments[i + 1] ?? 0;
    if (segEnd <= matchStart) {
      continue;
    }
    if (segStart >= matchEnd) {
      break;
    }

    const overlapStart = Math.max(segStart, matchStart);
    const overlapEnd = Math.min(segEnd, matchEnd);
    const sx = segments[i + 2] ?? 0;
    const sy = segments[i + 3] ?? 0;
    const sw = segments[i + 4] ?? 0;
    const sh = segments[i + 5] ?? 0;

    if (overlapStart === segStart && overlapEnd === segEnd) {
      rawRects.push({ x: sx, y: sy, w: sw, h: sh });
      continue;
    }

    // 按字符视觉宽度比例精密切分段内子区域
    const segStr = normText.slice(segStart, segEnd);
    let totalW = 0;
    let beforeW = 0;
    let matchW = 0;
    for (let k = 0; k < segStr.length; k += 1) {
      const cw = charVisualWeight(segStr[k] ?? 'a');
      const absIdx = segStart + k;
      if (absIdx < overlapStart) {
        beforeW += cw;
      } else if (absIdx < overlapEnd) {
        matchW += cw;
      }
      totalW += cw;
    }

    const safeTotal = totalW || 1;
    const rx = round4(sx + (sw * beforeW) / safeTotal);
    const rw = round4(Math.max(0.003, (sw * matchW) / safeTotal));
    rawRects.push({ x: rx, y: sy, w: rw, h: sh });
  }

  return mergeAdjacentLineRects(rawRects);
}

/**
 * 合并同一行紧邻的高亮框（例如逐字 PDF 拆分的多个连续字符），跨行矩形保持独立完整。
 */
function mergeAdjacentLineRects(rects: NormalizedRect[]): NormalizedRect[] {
  if (rects.length <= 1) {
    return rects;
  }
  const merged: NormalizedRect[] = [];
  for (const r of rects) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const sameLine = Math.abs(prev.y - r.y) < Math.max(prev.h, r.h) * 0.45;
      const horizontalGap = r.x - (prev.x + prev.w);
      if (sameLine && horizontalGap >= -0.01 && horizontalGap <= 0.02) {
        const newRight = Math.max(prev.x + prev.w, r.x + r.w);
        const newBottom = Math.max(prev.y + prev.h, r.y + r.h);
        prev.x = round4(Math.min(prev.x, r.x));
        prev.y = round4(Math.min(prev.y, r.y));
        prev.w = round4(newRight - prev.x);
        prev.h = round4(newBottom - prev.y);
        continue;
      }
    }
    merged.push({ ...r });
  }
  return merged;
}
