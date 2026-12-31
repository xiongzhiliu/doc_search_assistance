import type { LibraryManager } from '../app/libraryManager';
import { buildSemanticQuery } from '../core/semanticSearch';
import type {
  DocumentRecord,
  ExamFilterMode,
  PageExamTag,
  RagRetrievedSource,
  RagScope,
  RagTraceStep,
  SearchMode,
} from '../core/types';
import type { AiContextPage } from './aiService';

export interface RagRetrievalResult {
  contextPages: AiContextPage[];
  sources: RagRetrievedSource[];
  traceSteps: RagTraceStep[];
  catalogSummary: string;
  totalDocsInScope: number;
  totalPagesInScope: number;
  subQueries: string[];
}

export interface RagToolExecutionResult {
  content: string;
  addedSources: RagRetrievedSource[];
  traceStep: RagTraceStep;
}

export interface RagToolkit {
  scopeLabel: string;
  catalogSummary: string;
  executeToolCall: (name: string, rawArgs: string) => RagToolExecutionResult;
}

/**
 * 将复杂自然语言问题拆解为多条聚焦子查询：
 * - 支持对比类/多问句问题（如“比较 OFDM 和 CDMA 的原理，并告诉我分别在哪一页”）拆为多个独立概念检索
 * - 自动保留原始完整问题 + 语义核心概念短语，提高全库召回率
 */
export function decomposeRagSubQueries(rawPrompt: string): string[] {
  const trimmed = rawPrompt.trim();
  if (!trimmed) {
    return [];
  }

  const queries: string[] = [trimmed];
  const seen = new Set<string>([trimmed.toLowerCase()]);

  const pushUnique = (q: string): void => {
    const clean = q
      .replace(
        /^(请问|帮我|请|告诉我|我想知道|查一下|找一下|总结一下|分析一下|比较一下|对比一下)/,
        '',
      )
      .replace(
        /(在哪一页|在哪个文件|在哪份文档|在哪里|是什么|有哪些|怎么算|如何计算|的原理|的区别|优缺点|？|\?)+$/g,
        '',
      )
      .trim();
    if (clean.length < 2) {
      return;
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      queries.push(clean);
    }
  };

  // 1. 按对比/并列连接词与标点分句
  const clauseParts = trimmed
    .split(/[？?！!；;。\n]+/)
    .flatMap((seg) => seg.split(/\s*(?:对比|比较|以及|并且|还有|或者|与|和|vs\.?|VS)\s*/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 40);

  for (const part of clauseParts) {
    pushUnique(part);
    if (queries.length >= 4) {
      break;
    }
  }

  // 2. 用本地语义引擎提取核心术语作为聚焦子查询
  const sem = buildSemanticQuery(trimmed);
  if (sem.coreConcepts.length >= 2) {
    pushUnique(sem.coreConcepts.slice(0, 4).join(' '));
  }
  for (const concept of sem.coreConcepts.slice(0, 3)) {
    if (queries.length >= 5) {
      break;
    }
    pushUnique(concept);
  }

  return queries.slice(0, 5);
}

/**
 * 从长页面中智能截取与目标词最相关的连续文本段落（滑动窗口高密度召回），
 * 避免直接截断前 1400 字而漏掉页面后半部分的公式、例题或结论。
 */
export function extractFocusedPassage(
  text: string,
  focusTerms: readonly string[],
  maxChars = 1500,
): string {
  const clean = text.trim();
  if (clean.length <= maxChars) {
    return clean;
  }

  const lower = clean.toLowerCase();
  const terms = focusTerms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2);

  if (terms.length === 0) {
    return `${clean.slice(0, maxChars)}…`;
  }

  // 以 240 字为步长计算每个候选窗口内的关键词命中密度
  const step = 240;
  let bestStart = 0;
  let bestHits = -1;

  for (let start = 0; start < clean.length; start += step) {
    const end = Math.min(clean.length, start + maxChars);
    const windowSlice = lower.slice(start, end);
    let hits = 0;
    for (const term of terms) {
      let idx = windowSlice.indexOf(term);
      let count = 0;
      while (idx >= 0 && count < 4) {
        hits += term.length >= 3 ? 2 : 1;
        count += 1;
        idx = windowSlice.indexOf(term, idx + term.length);
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestStart = start;
    }
    if (end >= clean.length) {
      break;
    }
  }

  const prefix = bestStart > 0 ? '…' : '';
  const suffix = bestStart + maxChars < clean.length ? '…' : '';
  return `${prefix}${clean.slice(bestStart, bestStart + maxChars)}${suffix}`;
}

function getDocsForRagScope(library: LibraryManager, scope: RagScope): DocumentRecord[] {
  if (scope === 'off') {
    return [];
  }
  const targetLibId = scope === 'all' ? 'all' : library.activeLibraryId;
  return library.getDocsInLibrary(targetLibId).filter((d) => d.status !== 'error');
}

/**
 * 构建整个资料库的紧凑知识目录（Catalog），让模型拥有全局文档视野：
 * 不仅能回答“内容是什么”，还能回答“某知识点/某章节在哪个 PDF/PPT 里”。
 */
export function buildLibraryCatalogSummary(
  library: LibraryManager,
  scope: RagScope,
  maxDocs = 35,
): { summary: string; totalDocs: number; totalPages: number } {
  const docs = getDocsForRagScope(library, scope);
  const totalPages = docs.reduce((sum, d) => sum + d.pageCount, 0);
  if (docs.length === 0) {
    return { summary: '', totalDocs: 0, totalPages: 0 };
  }

  const scopeTitle =
    scope === 'all'
      ? `全部资料库（共 ${library.libraries.length} 个库，${docs.length} 份文档，${totalPages} 页）`
      : `当前资料库「${library.getActiveLibrary().name}」（共 ${docs.length} 份文档，${totalPages} 页）`;

  const lines: string[] = [`【当前可检索知识库目录 · ${scopeTitle}】`];
  const shown = docs.slice(0, maxDocs);

  for (let i = 0; i < shown.length; i += 1) {
    const doc = shown[i];
    if (!doc) {
      continue;
    }
    const fmt = (doc.format ?? 'pdf').toUpperCase();
    const libName =
      scope === 'all'
        ? ` · 所属库:${library.getLibraryById(doc.libraryId ?? 'default')?.name ?? ''}`
        : '';
    // 抓取第 1 页和第 2 页的标题/前 45 字作为主题提示
    const p1 = library.getPageRecord(doc.docId, 1);
    const titleStr = p1?.pageTitle?.trim() ?? '';
    const snippetStr = p1?.displayText.replace(/\s+/g, ' ').slice(0, 48).trim() ?? '';
    const topicHint = titleStr !== '' ? titleStr : snippetStr;
    lines.push(
      `${i + 1}. 《${doc.name}》[${fmt}, 共${doc.pageCount}页, ${doc.searchablePageCount}页可查${libName}]${topicHint ? ` — 概览：${topicHint}` : ''}`,
    );
  }

  if (docs.length > maxDocs) {
    lines.push(`…另有 ${docs.length - maxDocs} 份文档（可用检索工具按关键词查询）。`);
  }

  return { summary: lines.join('\n'), totalDocs: docs.length, totalPages };
}

/**
 * 执行本地多路混合 RAG 召回：
 * 1. 构建全库目录摘要（让模型知道有哪些课件/文档）
 * 2. 问题拆解多路检索（精确 + BM25 语义 + 同义词扩展）
 * 3. 跨文档多样性重排（避免单一文档独占全部 Top-K 名额）
 * 4. 例题/公式相邻页自动扩展（若命中例题页，自动补充下一页的完整推导/解答）
 * 5. 智能高密度片段截取
 */
export function retrieveRagContext(
  library: LibraryManager,
  options: {
    prompt: string;
    scope: RagScope;
    maxPages: number;
    includeCurrentPage: boolean;
    currentPage?: { docId: string; pageNumber: number } | null;
  },
): RagRetrievalResult {
  const { prompt, scope, maxPages, includeCurrentPage, currentPage } = options;
  const traceSteps: RagTraceStep[] = [];
  const sources: RagRetrievedSource[] = [];
  const contextPages: AiContextPage[] = [];
  const seenKeys = new Set<string>();

  if (scope === 'off') {
    return {
      contextPages: [],
      sources: [],
      traceSteps: [],
      catalogSummary: '',
      totalDocsInScope: 0,
      totalPagesInScope: 0,
      subQueries: [],
    };
  }

  const catalog = buildLibraryCatalogSummary(library, scope);
  if (catalog.totalDocs > 0) {
    traceSteps.push({
      type: 'catalog',
      label: `已接入${scope === 'all' ? '全部资料库' : `「${library.getActiveLibrary().name}」`}知识库`,
      detail: `${catalog.totalDocs} 份文档 · 共 ${catalog.totalPages} 页`,
    });
  }

  const focusTerms = buildSemanticQuery(prompt).coreConcepts;
  const targetLibId = scope === 'all' ? 'all' : 'active';
  const budget = Math.max(2, Math.min(12, maxPages));

  const pushPage = (
    doc: DocumentRecord,
    pageNumber: number,
    sourceLabel: string,
    score?: number,
    examTags?: PageExamTag[],
    termsForFocus: readonly string[] = focusTerms,
  ): boolean => {
    const key = `${doc.docId}#${pageNumber}`;
    if (seenKeys.has(key)) {
      return false;
    }
    const rec = library.getPageRecord(doc.docId, pageNumber);
    if (!rec || !rec.displayText.trim()) {
      return false;
    }
    seenKeys.add(key);
    const focused = extractFocusedPassage(rec.displayText, termsForFocus, 1500);
    contextPages.push({
      docId: doc.docId,
      docName: doc.name,
      relativePath: doc.relativePath,
      pageNumber,
      text: focused,
      sourceLabel,
    });
    sources.push({
      docId: doc.docId,
      docName: doc.name,
      pageNumber,
      score,
      sourceLabel,
      excerpt: focused.replace(/\s+/g, ' ').slice(0, 120),
      examTags,
    });
    return true;
  };

  // 1. 若用户开启“附带当前阅读页”，优先纳入
  if (includeCurrentPage && currentPage) {
    const currDoc = library.getDocById(currentPage.docId);
    if (currDoc) {
      pushPage(currDoc, currentPage.pageNumber, '当前阅读页');
    }
  }

  // 2. 多路子查询混合检索 + 跨文档融合评分
  const subQueries = decomposeRagSubQueries(prompt);
  interface CandidateHit {
    doc: DocumentRecord;
    pageNumber: number;
    score: number;
    hitCount: number;
    examTags?: PageExamTag[];
    matchType?: 'exact' | 'hybrid' | 'semantic';
  }
  const candidateMap = new Map<string, CandidateHit>();

  for (let qi = 0; qi < subQueries.length; qi += 1) {
    const subQ = subQueries[qi];
    if (!subQ) {
      continue;
    }
    const res = library.search(subQ, null, {
      targetLibraryId: targetLibId,
      mode: 'hybrid',
      examFilter: 'all',
      sortMode: 'relevance',
    });
    const weight = qi === 0 ? 1.0 : 0.82;
    for (const group of res.groups) {
      const doc = library.getDocById(group.docId);
      if (!doc) {
        continue;
      }
      for (const hit of group.hits.slice(0, 5)) {
        const key = `${hit.docId}#${hit.pageNumber}`;
        const rawScore = (hit.score ?? 50) * weight;
        const prev = candidateMap.get(key);
        if (prev) {
          // 被多条子查询共同命中的页面，给予交叉覆盖加成
          prev.score = Math.min(100, Math.max(prev.score, rawScore) + 8);
          prev.hitCount += 1;
        } else {
          candidateMap.set(key, {
            doc,
            pageNumber: hit.pageNumber,
            score: Math.round(rawScore),
            hitCount: 1,
            examTags: hit.examTags,
            matchType: hit.matchType,
          });
        }
      }
    }
  }

  const ranked = Array.from(candidateMap.values()).sort(
    (a, b) => b.score - a.score || b.hitCount - a.hitCount,
  );

  if (subQueries.length > 0) {
    traceSteps.push({
      type: 'search',
      label: `全库混合语义召回（${subQueries.length} 路查询）`,
      detail: `候选命中 ${ranked.length} 页 · 核心词：${(focusTerms.length > 0 ? focusTerms : subQueries).slice(0, 4).join(' / ')}`,
    });
  }

  // 3. 跨文档多样性重排：防止单份文档挤占全部名额
  const perDocCount = new Map<string, number>();
  const maxPerDoc = Math.max(2, Math.ceil(budget / 2));
  const selectedTop: CandidateHit[] = [];

  for (const cand of ranked) {
    if (contextPages.length >= budget) {
      break;
    }
    const used = perDocCount.get(cand.doc.docId) ?? 0;
    if (used >= maxPerDoc && ranked.length > budget) {
      continue;
    }
    const tagLabel = cand.examTags?.includes('example')
      ? 'RAG 命中·例题页'
      : cand.examTags?.includes('calculation')
        ? 'RAG 命中·公式/计算页'
        : cand.matchType === 'semantic'
          ? 'RAG 语义召回'
          : 'RAG 精准召回';
    if (pushPage(cand.doc, cand.pageNumber, tagLabel, cand.score, cand.examTags)) {
      perDocCount.set(cand.doc.docId, used + 1);
      selectedTop.push(cand);
    }
  }

  // 4. 智能相邻页扩展：若高分命中例题/计算页，自动检查下一页是否含推导/解答续页
  let expandedCount = 0;
  for (const cand of selectedTop.slice(0, 2)) {
    if (contextPages.length >= budget + 2) {
      break;
    }
    const tags = cand.examTags ?? [];
    const isExampleOrCalc = tags.includes('example') || tags.includes('calculation');
    if (!isExampleOrCalc) {
      continue;
    }
    const nextNum = cand.pageNumber + 1;
    if (nextNum <= cand.doc.pageCount) {
      const nextRec = library.getPageRecord(cand.doc.docId, nextNum);
      if (
        nextRec &&
        nextRec.displayText.trim().length > 20 &&
        /解|答|推导|代入|结果|结论|证明|因此|所以|续|solution|proof|=/i.test(nextRec.displayText)
      ) {
        if (pushPage(cand.doc, nextNum, '相邻解答/推导续页', Math.max(50, cand.score - 6))) {
          expandedCount += 1;
        }
      }
    }
  }

  if (expandedCount > 0) {
    traceSteps.push({
      type: 'expand',
      label: `自动关联相邻续页`,
      detail: `为命中的例题/公式页补充了 ${expandedCount} 页后续推导与解答`,
    });
  }

  return {
    contextPages,
    sources,
    traceSteps,
    catalogSummary: catalog.summary,
    totalDocsInScope: catalog.totalDocs,
    totalPagesInScope: catalog.totalPages,
    subQueries,
  };
}

/**
 * 构建可供 LLM 主动调用的本地知识库工具箱（Agentic RAG）：
 * - search_knowledge_base: 主动检索资料库中的目标文档与页码
 * - read_document_pages: 精读某份 PDF/PPT/DOCX/照片文档的指定连续页全文
 * - list_library_documents: 按关键词浏览全库文档目录
 */
export function createRagToolkit(library: LibraryManager, scope: RagScope): RagToolkit {
  const catalog = buildLibraryCatalogSummary(library, scope);
  const scopeLabel =
    scope === 'all' ? '全部资料库' : `资料库「${library.getActiveLibrary().name}」`;
  const targetLibId = scope === 'all' ? 'all' : 'active';

  const findDocByNameOrId = (ref: string): DocumentRecord | undefined => {
    const clean = ref.trim().toLowerCase();
    if (!clean) {
      return undefined;
    }
    const docs = getDocsForRagScope(library, scope);
    return (
      docs.find((d) => d.docId === ref.trim()) ??
      docs.find((d) => d.name.toLowerCase() === clean) ??
      docs.find((d) => d.name.toLowerCase().includes(clean)) ??
      docs.find((d) => d.relativePath.toLowerCase().includes(clean))
    );
  };

  const executeToolCall = (name: string, rawArgs: string): RagToolExecutionResult => {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      if (parsed && typeof parsed === 'object') {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }

    if (name === 'list_library_documents') {
      const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase() : '';
      const docs = getDocsForRagScope(library, scope);
      const filtered = keyword
        ? docs.filter(
            (d) =>
              d.name.toLowerCase().includes(keyword) ||
              d.relativePath.toLowerCase().includes(keyword),
          )
        : docs;
      const lines = filtered.slice(0, 40).map((d, i) => {
        const p1 = library.getPageRecord(d.docId, 1);
        const titleStr = p1?.pageTitle?.trim() ?? '';
        const snippetStr = p1?.displayText.replace(/\s+/g, ' ').slice(0, 50).trim() ?? '';
        const hint = titleStr !== '' ? titleStr : snippetStr;
        return `${i + 1}. ${d.name} (${(d.format ?? 'pdf').toUpperCase()}, 共${d.pageCount}页)${hint ? ` - ${hint}` : ''}`;
      });
      return {
        content:
          lines.length > 0
            ? `在${scopeLabel}中找到 ${filtered.length} 份文档：\n${lines.join('\n')}`
            : `在${scopeLabel}中未找到匹配「${keyword}」的文档名。`,
        addedSources: [],
        traceStep: {
          type: 'catalog',
          label: keyword ? `模型查看目录：筛选“${keyword}”` : '模型浏览全库文档目录',
          detail: `匹配 ${filtered.length} 份文档`,
        },
      };
    }

    if (name === 'read_document_pages') {
      const docRef =
        typeof args.doc_name === 'string'
          ? args.doc_name
          : typeof args.docName === 'string'
            ? args.docName
            : '';
      const startPage = Math.max(
        1,
        Math.round(Number(args.start_page ?? args.startPage ?? 1) || 1),
      );
      const rawEnd = Math.round(Number(args.end_page ?? args.endPage ?? startPage) || startPage);
      const doc = findDocByNameOrId(docRef);
      if (!doc) {
        return {
          content: `未在${scopeLabel}中找到名称包含「${docRef}」的文档。请先调用 list_library_documents 查看准确文件名。`,
          addedSources: [],
          traceStep: {
            type: 'read',
            label: `模型尝试精读「${docRef}」`,
            detail: '未找到该文件名',
          },
        };
      }
      const clampedStart = Math.min(doc.pageCount, startPage);
      const clampedEnd = Math.min(
        doc.pageCount,
        Math.max(clampedStart, Math.min(clampedStart + 2, rawEnd)),
      );
      const chunks: string[] = [];
      const addedSources: RagRetrievedSource[] = [];

      for (let p = clampedStart; p <= clampedEnd; p += 1) {
        const rec = library.getPageRecord(doc.docId, p);
        const text = rec?.displayText.trim() ?? '';
        const trimmed = text.length > 2600 ? `${text.slice(0, 2600)}…` : text;
        chunks.push(
          `[${doc.name} 第${p}页]${rec?.pageTitle ? `（${rec.pageTitle}）` : ''}\n${trimmed || '（本页为纯图页，暂无提取文字）'}`,
        );
        addedSources.push({
          docId: doc.docId,
          docName: doc.name,
          pageNumber: p,
          sourceLabel: '模型主动精读',
          excerpt: (text || '纯图页').replace(/\s+/g, ' ').slice(0, 120),
        });
      }

      return {
        content: chunks.join('\n\n---\n\n'),
        addedSources,
        traceStep: {
          type: 'read',
          label: `模型精读《${doc.name}》第 ${clampedStart}${clampedEnd > clampedStart ? `–${clampedEnd}` : ''} 页`,
          detail: `读取 ${clampedEnd - clampedStart + 1} 页全文`,
        },
      };
    }

    // 默认执行 search_knowledge_base
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const modeRaw = typeof args.mode === 'string' ? args.mode : 'hybrid';
    const mode: SearchMode = modeRaw === 'exact' || modeRaw === 'semantic' ? modeRaw : 'hybrid';
    const filterRaw = typeof args.exam_filter === 'string' ? args.exam_filter : 'all';
    const examFilter: ExamFilterMode =
      filterRaw === 'example-calc' || filterRaw === 'short-answer' || filterRaw === 'formula'
        ? filterRaw
        : 'all';
    const limit = Math.max(1, Math.min(8, Math.round(Number(args.limit ?? 5) || 5)));

    const res = library.search(query, null, {
      targetLibraryId: targetLibId,
      mode,
      examFilter,
      sortMode: 'relevance',
    });

    const rankedHits = res.groups
      .flatMap((g) => g.hits)
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);

    const addedSources: RagRetrievedSource[] = [];
    const lines: string[] = [];

    for (let i = 0; i < rankedHits.length; i += 1) {
      const hit = rankedHits[i];
      if (!hit) {
        continue;
      }
      const rec = library.getPageRecord(hit.docId, hit.pageNumber);
      const passage = rec
        ? extractFocusedPassage(rec.displayText, [query, ...(res.extractedConcepts ?? [])], 1000)
        : '';
      const tagStr = hit.examTags && hit.examTags.length > 0 ? ` [${hit.examTags.join(',')}]` : '';
      lines.push(
        `${i + 1}. [${hit.docName} 第${hit.pageNumber}页]（相关度 ${hit.score ?? 70}分${tagStr}）\n${passage}`,
      );
      addedSources.push({
        docId: hit.docId,
        docName: hit.docName,
        pageNumber: hit.pageNumber,
        score: hit.score,
        sourceLabel: `模型检索“${query.slice(0, 14)}”`,
        excerpt: passage.replace(/\s+/g, ' ').slice(0, 120),
        examTags: hit.examTags,
      });
    }

    return {
      content:
        lines.length > 0
          ? `检索「${query}」共命中 ${res.totalMatchedDocs} 份文档 / ${res.totalMatchedPages} 页，以下为最相关的前 ${lines.length} 页：\n\n${lines.join('\n\n')}`
          : `在${scopeLabel}中未找到与「${query}」直接匹配的页面，建议换用同义词、英文缩写或调用 list_library_documents 查看目录。`,
      addedSources,
      traceStep: {
        type: 'search',
        label: `模型主动检索：“${query}”`,
        detail: `命中 ${res.totalMatchedDocs} 份文档 / ${res.totalMatchedPages} 页`,
      },
    };
  };

  return {
    scopeLabel,
    catalogSummary: catalog.summary,
    executeToolCall,
  };
}
