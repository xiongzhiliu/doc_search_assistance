import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildChatPayloadMessages } from '../../src/ai/aiService';
import {
  createRagToolkit,
  decomposeRagSubQueries,
  extractFocusedPassage,
  retrieveRagContext,
} from '../../src/ai/ragEngine';
import { LibraryManager } from '../../src/app/libraryManager';
import {
  clearAllLocalData,
  DEFAULT_AI_CONFIG,
  resetDbConnectionForTests,
} from '../../src/storage/db';

describe('本地全库 RAG 检索引擎与 Agentic 知识库工具箱', () => {
  beforeEach(async () => {
    resetDbConnectionForTests();
    await clearAllLocalData();
  });

  it('能够拆解对比类复杂问题并从长页面中精准截取高密度段落', () => {
    const subQueries = decomposeRagSubQueries('对比 OFDM 和 CDMA 的抗多径原理，分别在哪一页？');
    expect(subQueries.length).toBeGreaterThanOrEqual(3);
    expect(subQueries.some((q) => q.toLowerCase().includes('ofdm'))).toBe(true);
    expect(subQueries.some((q) => q.toLowerCase().includes('cdma'))).toBe(true);

    const longFiller = '通信系统概论与历史发展背景介绍。'.repeat(120);
    const tailFormula = '关键结论：香农信道容量公式 C = B log2(1 + S/N) 决定了最大无差错传输速率。';
    const focused = extractFocusedPassage(
      `${longFiller}\n${tailFormula}`,
      ['香农', '信道容量'],
      300,
    );
    expect(focused).toContain('香农信道容量公式');
  });

  it('支持全库目录注入、跨文档多路召回、例题相邻续页自动扩展以及模型自主查库工具调用', async () => {
    const manager = new LibraryManager();
    await manager.restoreFromStorage();

    await manager.createCustomImageDocument({
      name: '第2章_无线传播与链路预算.pdf',
      libraryId: manager.activeLibraryId,
      runOcrImmediately: false,
      items: [
        {
          name: 'p1.jpg',
          dataUrl: 'data:image/jpeg;base64,A',
          aspectRatio: 1.33,
          manualNote:
            '例题 2.1：自由空间路径损耗计算。已知发射功率 Pt=10W，距离 d=5km，载频 f=1800MHz，求接收功率 Pr。公式 Lfs = 32.44 + 20lg(d) + 20lg(f)。',
        },
        {
          name: 'p2.jpg',
          dataUrl: 'data:image/jpeg;base64,B',
          aspectRatio: 1.33,
          manualNote:
            '解：首先将发射功率换算为 dBm：10lg(10000mW)=40dBm；代入自由空间路损公式得 Lfs = 32.44 + 13.98 + 65.11 = 111.53dB，因此接收功率 Pr = -71.53dBm。',
        },
      ],
    });

    await manager.createCustomImageDocument({
      name: '第5章_OFDM与多载波.pptx',
      libraryId: manager.activeLibraryId,
      runOcrImmediately: false,
      items: [
        {
          name: 's1.jpg',
          dataUrl: 'data:image/jpeg;base64,C',
          aspectRatio: 1.77,
          manualNote:
            'OFDM 正交频分复用通过循环前缀 CP 消除多径时延扩展引起的符号间干扰 ISI 与载波间干扰 ICI。',
        },
      ],
    });

    // 1. 测试全库 RAG 检索：命中有例题的第 1 页时，自动扩展第 2 页解答！
    const rag = retrieveRagContext(manager, {
      prompt: '自由空间路径损耗的例题在哪一页？怎么算出最终接收功率？',
      scope: 'active',
      maxPages: 6,
      includeCurrentPage: false,
    });

    expect(rag.totalDocsInScope).toBe(2);
    expect(rag.catalogSummary).toContain('第2章_无线传播与链路预算.pdf');
    expect(rag.catalogSummary).toContain('第5章_OFDM与多载波.pptx');
    expect(rag.contextPages.some((p) => p.pageNumber === 1 && p.docName.includes('第2章'))).toBe(
      true,
    );
    expect(
      rag.contextPages.some(
        (p) => p.pageNumber === 2 && p.docName.includes('第2章') && p.text.includes('-71.53dBm'),
      ),
    ).toBe(true);

    // 2. 测试 Agentic RAG 工具箱（模型主动浏览目录、检索全库、精读连续页）
    const toolkit = createRagToolkit(manager, 'active');

    const listRes = toolkit.executeToolCall(
      'list_library_documents',
      JSON.stringify({ keyword: 'OFDM' }),
    );
    expect(listRes.content).toContain('第5章_OFDM与多载波.pptx');

    const searchRes = toolkit.executeToolCall(
      'search_knowledge_base',
      JSON.stringify({ query: '循环前缀 ISI', mode: 'hybrid', limit: 3 }),
    );
    expect(searchRes.content).toContain('第5章_OFDM与多载波.pptx 第1页');
    expect(searchRes.addedSources.length).toBeGreaterThanOrEqual(1);

    const readRes = toolkit.executeToolCall(
      'read_document_pages',
      JSON.stringify({ doc_name: '第2章_无线传播', start_page: 1, end_page: 2 }),
    );
    expect(readRes.content).toContain('例题 2.1');
    expect(readRes.content).toContain('-71.53dBm');
    expect(readRes.addedSources).toHaveLength(2);

    // 3. 测试带全库目录与 RAG 工具提示的 System Prompt 组装
    const payload = buildChatPayloadMessages({
      config: { ...DEFAULT_AI_CONFIG, selectedModel: 'qwen2.5:14b' },
      userPrompt: '自由空间路损例题在哪？',
      history: [],
      contextPages: rag.contextPages,
      catalogSummary: rag.catalogSummary,
      enableRagTools: true,
    });
    expect(typeof payload[0]?.content).toBe('string');
    if (typeof payload[0]?.content === 'string') {
      expect(payload[0].content).toContain('本地资料库 RAG 先验知识规范');
      expect(payload[0].content).toContain('search_knowledge_base');
      expect(payload[0].content).toContain('第2章_无线传播与链路预算.pdf');
    }
  });
});
