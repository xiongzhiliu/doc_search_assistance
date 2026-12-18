import { describe, expect, it } from 'vitest';
import {
  extractNormalizedPageText,
  normalizeQueryFragment,
  resolveMatchRects,
  type RawPdfTextItem,
  type ViewportMetrics,
} from '../../src/core/textNormalize';

const A4_VIEWPORT: ViewportMetrics = {
  width: 600,
  height: 800,
  // 标准 PDF scale=1 视口变换矩阵（Y 轴翻转）
  transform: [1, 0, 0, -1, 0, 800],
};

describe('textNormalize 中文规范化与坐标映射', () => {
  it('能拼接跨行的中文词并保留两行各自的高亮矩形', () => {
    const items: RawPdfTextItem[] = [
      {
        str: '矩形波导的有限',
        transform: [20, 0, 0, 20, 60, 740],
        width: 140,
        height: 20,
        hasEOL: true,
      },
      {
        str: '元法 FEM',
        transform: [20, 0, 0, 20, 60, 700],
        width: 90,
        height: 20,
        hasEOL: true,
      },
    ];

    const res = extractNormalizedPageText(items, A4_VIEWPORT);
    expect(res.displayText).toBe('矩形波导的有限元法 FEM');
    expect(res.normText).toBe('矩形波导的有限元法 fem');
    expect(res.normText.length).toBe(res.displayText.length);

    const idx = res.normText.indexOf('有限元');
    expect(idx).toBe(5);

    const rects = resolveMatchRects(res.segments, res.normText, idx, idx + 3);
    // 跨行词“有限”在第一行，“元”在第二行，因此必须返回 2 个独立矩形框
    expect(rects).toHaveLength(2);
    expect(rects[0]!.y).toBeLessThan(rects[1]!.y);
    expect(rects[0]!.w).toBeGreaterThan(0);
    expect(rects[1]!.w).toBeGreaterThan(0);
  });

  it('能消除中文之间的排版空格并保持精准映射', () => {
    const items: RawPdfTextItem[] = [
      {
        str: '有 限   元 法',
        transform: [18, 0, 0, 18, 60, 700],
        width: 160,
        height: 18,
      },
    ];

    const res = extractNormalizedPageText(items, A4_VIEWPORT);
    expect(res.normText).toBe('有限元法');
    const rects = resolveMatchRects(res.segments, res.normText, 0, 3);
    expect(rects.length).toBeGreaterThanOrEqual(1);
  });

  it('英文跨行时保留空格，不将英文单词黏连', () => {
    const items: RawPdfTextItem[] = [
      {
        str: 'Finite',
        transform: [14, 0, 0, 14, 60, 720],
        width: 45,
        height: 14,
        hasEOL: true,
      },
      {
        str: 'Element',
        transform: [14, 0, 0, 14, 60, 700],
        width: 55,
        height: 14,
      },
    ];

    const res = extractNormalizedPageText(items, A4_VIEWPORT);
    expect(res.normText).toBe('finite element');
    expect(res.displayText).toBe('Finite Element');
  });

  it('查询词规范化支持全角转半角、大小写折叠与中文去空格', () => {
    expect(normalizeQueryFragment('ＦＥＭ')).toBe('fem');
    expect(normalizeQueryFragment('有 限 元')).toBe('有限元');
    expect(normalizeQueryFragment('  OFDM   MIMO  ')).toBe('ofdm mimo');
  });
});
