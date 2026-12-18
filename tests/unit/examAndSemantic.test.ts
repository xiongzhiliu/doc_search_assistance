import { describe, expect, it } from 'vitest';
import { analyzePageExamFeatures, analyzeQueryIntent } from '../../src/core/examClassifier';
import { executeSearch } from '../../src/core/searchEngine';
import { findSimilarPages, invalidateSemanticIndexCache } from '../../src/core/semanticSearch';
import type { DocumentRecord, PageIndexRecord } from '../../src/core/types';

function makeDoc(id: string, name: string, libraryId = 'default'): DocumentRecord {
  return {
    docId: id,
    libraryId,
    name,
    relativePath: name,
    size: 2048,
    lastModified: 1700000000000,
    contentHash: `hash-${id}`,
    pageCount: 3,
    searchablePageCount: 3,
    noTextPageCount: 0,
    errorPageNumbers: [],
    status: 'ready',
    hasFileHandle: false,
    hasCachedBlob: true,
    indexedAt: 1700000000000,
  };
}

function makePage(docId: string, pageNumber: number, displayText: string): PageIndexRecord {
  const normText = displayText.toLowerCase();
  return {
    key: `${docId}#${pageNumber}`,
    docId,
    pageNumber,
    normText,
    displayText,
    segments: [0, normText.length, 0.1, 0.1, 0.7, 0.06],
    aspectRatio: 1.33,
    textSource: 'pdf-text',
  };
}

describe('考题分类、语义检索与多资料库切换检索', () => {
  const docWireless = makeDoc('doc-w', '第2章-无线传播.pdf', 'lib-wireless');
  const docOfdm = makeDoc('doc-o', '第5章-OFDM系统.pdf', 'lib-wireless');
  const docMath = makeDoc('doc-m', '信号与系统真题.pdf', 'lib-signal');

  const docs = [docWireless, docOfdm, docMath];
  const pages: PageIndexRecord[] = [
    makePage(
      'doc-w',
      1,
      '例2.1 已知发射功率 Pt = 10W，载波频率 f = 900MHz，收发距离 d = 5km，天线增益 Gt = Gr = 1。试求自由空间路径损耗和接收功率 Pr。解：由 Friis 公式得 L = 32.45 + 20lg(900) + 20lg(5) = 105.5 dB。',
    ),
    makePage(
      'doc-w',
      2,
      '多径衰落的基本概念与产生原因：(1) 反射、绕射和散射导致信号经多条路径到达接收端；(2) 主要特点是产生瑞利衰落和时延扩展；(3) 抗衰落措施包括分集接收、均衡和扩频。',
    ),
    makePage(
      'doc-o',
      1,
      'OFDM 正交频分复用的基本原理与优缺点比较：1. 优点：频谱效率高、通过循环前缀 CP 有效抗码间串扰 ISI；2. 缺点：峰均比 PAPR 较高、对频偏敏感。',
    ),
    makePage(
      'doc-m',
      1,
      '习题3.2 已知线性时不变系统的单位冲激响应 h(t) = exp(-2t)u(t)，求系统的频率响应 H(jω)。解：利用傅里叶变换公式 H(jω) = 1/(2+jω)。',
    ),
  ];

  it('能准确识别例题/计算题页与简答/概念要点页', () => {
    const calcFeat = analyzePageExamFeatures(pages[0]!.displayText);
    expect(calcFeat.isExample).toBe(true);
    expect(calcFeat.isCalculation).toBe(true);
    expect(calcFeat.tags).toContain('example');
    expect(calcFeat.tags).toContain('calculation');

    const shortFeat = analyzePageExamFeatures(pages[2]!.displayText);
    expect(shortFeat.isShortAnswer).toBe(true);
    expect(shortFeat.tags).toContain('short-answer');
  });

  it('粘贴带不同具体数值的完整计算题干也能语义命中课件中的同类例题', () => {
    invalidateSemanticIndexCache();
    const intent = analyzeQueryIntent(
      '已知某基站发射功率为20W，工作频率1800MHz，距离3km，求自由空间路径损耗和接收功率是多少？',
    );
    expect(intent.intent).toBe('calculation');
    expect(intent.cleanCoreText).not.toContain('1800mhz');

    const res = executeSearch(
      '已知某基站发射功率为20W，工作频率1800MHz，距离3km，求自由空间路径损耗和接收功率是多少？',
      docs,
      pages,
      {
        includeOcrPages: false,
        mode: 'hybrid',
        targetLibraryId: 'lib-wireless',
      },
    );
    expect(res.detectedIntent).toBe('calculation');
    expect(res.totalMatchedPages).toBeGreaterThanOrEqual(1);
    expect(res.groups[0]?.docId).toBe('doc-w');
    expect(res.groups[0]?.hits[0]?.pageNumber).toBe(1);
  });

  it('通过同义词语义联想（如搜“码间干扰 优缺点”）命中包含“码间串扰 ISI”的页面', () => {
    invalidateSemanticIndexCache();
    const res = executeSearch('简述正交频分复用抗码间干扰的优缺点', docs, pages, {
      includeOcrPages: false,
      mode: 'hybrid',
      targetLibraryId: 'lib-wireless',
    });
    expect(res.detectedIntent).toBe('short-answer');
    const hitDocs = res.groups.map((g) => g.docId);
    expect(hitDocs).toContain('doc-o');
  });

  it('支持在多个资料库之间独立切换目标搜索与跨库搜索', () => {
    invalidateSemanticIndexCache();
    // 仅搜无线资料库，不应命中信号与系统库
    const resWireless = executeSearch('公式', docs, pages, {
      includeOcrPages: false,
      mode: 'hybrid',
      targetLibraryId: 'lib-wireless',
    });
    expect(resWireless.groups.every((g) => g.libraryId === 'lib-wireless')).toBe(true);

    // 仅搜信号与系统资料库
    const resSignal = executeSearch('傅里叶变换', docs, pages, {
      includeOcrPages: false,
      mode: 'hybrid',
      targetLibraryId: 'lib-signal',
    });
    expect(resSignal.groups).toHaveLength(1);
    expect(resSignal.groups[0]?.docId).toBe('doc-m');

    // 跨库搜索（all）同时命中两个资料库的例题页
    const resAllExamples = executeSearch('', docs, pages, {
      includeOcrPages: false,
      mode: 'hybrid',
      examFilter: 'example-calc',
      targetLibraryId: 'all',
    });
    const matchedDocIds = resAllExamples.groups.map((g) => g.docId);
    expect(matchedDocIds).toContain('doc-w');
    expect(matchedDocIds).toContain('doc-m');
  });

  it('能够基于当前页面推荐相似知识点页面', () => {
    const extraPages = [
      ...pages,
      makePage('doc-o', 2, 'OFDM 循环前缀 CP 长度选择与多径时延扩展关系推导，防止符号间干扰 ISI。'),
    ];
    invalidateSemanticIndexCache();
    const similar = findSimilarPages(extraPages[2]!, extraPages, 3);
    expect(similar.length).toBeGreaterThanOrEqual(1);
    expect(similar[0]?.page.key).toBe('doc-o#2');
  });
});
