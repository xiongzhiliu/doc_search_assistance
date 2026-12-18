import { describe, expect, it } from 'vitest';
import { executeSearch } from '../../src/core/searchEngine';
import type { DocumentRecord, PageIndexRecord } from '../../src/core/types';

function makeDoc(id: string, name: string, relPath = name): DocumentRecord {
  return {
    docId: id,
    name,
    relativePath: relPath,
    size: 1024,
    lastModified: 1700000000000,
    contentHash: `hash-${id}`,
    pageCount: 2,
    searchablePageCount: 2,
    noTextPageCount: 0,
    errorPageNumbers: [],
    status: 'ready',
    hasFileHandle: false,
    hasCachedBlob: false,
    indexedAt: 1700000000000,
  };
}

function makePage(
  docId: string,
  pageNumber: number,
  displayText: string,
  textSource: 'pdf-text' | 'ocr' | 'none' = 'pdf-text',
): PageIndexRecord {
  const normText = displayText.toLowerCase();
  return {
    key: `${docId}#${pageNumber}`,
    docId,
    pageNumber,
    normText,
    displayText,
    segments: normText.length > 0 ? [0, normText.length, 0.1, 0.1, 0.6, 0.05] : [],
    aspectRatio: 0.707,
    textSource,
  };
}

describe('searchEngine 检索与 03_TESTS.md 核心用例逻辑', () => {
  const docA = makeDoc('docA', 'A.pdf', 'basic/A.pdf');
  const docB = makeDoc('docB', 'B.pdf', 'basic/B.pdf');
  const docDupA = makeDoc('docDupA', 'A.pdf', 'extra/A.pdf');
  const docs = [docA, docB, docDupA];

  const pages: PageIndexRecord[] = [
    makePage('docA', 1, '有限元法入门'),
    makePage('docA', 2, '矩形波导的有限元法 FEM'),
    makePage('docA', 3, '', 'none'),
    makePage('docB', 1, '波导边界条件'),
    makePage('docB', 2, '有限元法 FEM'),
    makePage('docDupA', 1, '麦克斯韦方程组'),
  ];

  it('关闭 OCR 搜“有限元”命中 A 第 1、2 页及 B 第 2 页，共 3 页', () => {
    const res = executeSearch('有限元', docs, pages, { includeOcrPages: false });
    expect(res.totalMatchedPages).toBe(3);
    const hitKeys = res.groups.flatMap((g) => g.hits.map((h) => `${g.docId}#${h.pageNumber}`));
    expect(hitKeys).toEqual(['docA#1', 'docA#2', 'docB#2']);
  });

  it('搜“有限元 波导”仅命中 A 第 2 页', () => {
    const res = executeSearch('有限元 波导', docs, pages, { includeOcrPages: false });
    expect(res.totalMatchedPages).toBe(1);
    expect(res.groups[0]?.docId).toBe('docA');
    expect(res.groups[0]?.hits[0]?.pageNumber).toBe(2);
  });

  it('搜“fem”忽略大小写命中 A 和 B 的第 2 页', () => {
    const res = executeSearch('fem', docs, pages, { includeOcrPages: false });
    expect(res.totalMatchedPages).toBe(2);
    const hitKeys = res.groups.flatMap((g) => g.hits.map((h) => `${g.docId}#${h.pageNumber}`));
    expect(hitKeys).toEqual(['docA#2', 'docB#2']);
  });

  it('限定 B 搜“波导”仅命中 B 第 1 页', () => {
    const res = executeSearch('波导', docs, pages, {
      scopedDocIds: new Set(['docB']),
      includeOcrPages: false,
    });
    expect(res.totalMatchedPages).toBe(1);
    expect(res.groups[0]?.docId).toBe('docB');
    expect(res.groups[0]?.hits[0]?.pageNumber).toBe(1);
  });

  it('同名异内容文件 A.pdf 互不串页且标注 hasDuplicateName', () => {
    const res = executeSearch('麦克斯韦', docs, pages, { includeOcrPages: false });
    expect(res.totalMatchedPages).toBe(1);
    expect(res.groups[0]?.docId).toBe('docDupA');
    expect(res.groups[0]?.hasDuplicateName).toBe(true);
  });

  it('支持 OR 和排除词过滤', () => {
    const res = executeSearch('波导 OR 麦克斯韦 -矩形', docs, pages, {
      includeOcrPages: false,
    });
    const hitKeys = res.groups.flatMap((g) => g.hits.map((h) => `${g.docId}#${h.pageNumber}`));
    expect(hitKeys).toEqual(['docB#1', 'docDupA#1']);
  });
});
