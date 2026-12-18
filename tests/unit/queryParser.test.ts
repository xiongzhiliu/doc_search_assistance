import { describe, expect, it } from 'vitest';
import { parseSearchQuery } from '../../src/core/queryParser';

describe('queryParser 查询解析器（P0 + P1）', () => {
  it('支持单个短词与中文连续词', () => {
    const q1 = parseSearchQuery('波');
    expect(q1.isEmpty).toBe(false);
    expect(q1.orGroups).toHaveLength(1);
    expect(q1.orGroups[0]?.map((t) => t.normalized)).toEqual(['波']);

    const q2 = parseSearchQuery('有限元');
    expect(q2.orGroups[0]?.map((t) => t.normalized)).toEqual(['有限元']);
  });

  it('支持空格分词 AND 与英文大小写折叠', () => {
    const q = parseSearchQuery('有限元 波导 FEM');
    expect(q.orGroups).toHaveLength(1);
    expect(q.orGroups[0]?.map((t) => t.normalized)).toEqual(['有限元', '波导', 'fem']);
  });

  it('支持 P1 精确短语、OR 与排除词', () => {
    const q = parseSearchQuery('"矩形波导" OFDM OR MIMO -扫描');
    expect(q.orGroups).toHaveLength(2);
    expect(q.orGroups[0]?.map((t) => t.normalized)).toEqual(['矩形波导', 'ofdm']);
    expect(q.orGroups[0]?.[0]?.exact).toBe(true);
    expect(q.orGroups[1]?.map((t) => t.normalized)).toEqual(['mimo']);
    expect(q.excludes).toEqual(['扫描']);
    expect(q.highlightTerms).toContain('矩形波导');
    expect(q.highlightTerms).toContain('ofdm');
    expect(q.highlightTerms).toContain('mimo');
  });

  it('空白输入返回空查询', () => {
    expect(parseSearchQuery('   ').isEmpty).toBe(true);
  });
});
