import { parseSearchQuery } from './queryParser';
import { buildSemanticQuery, getOrBuildSemanticIndex } from './semanticSearch';
import { resolveMatchRects } from './textNormalize';
import {
  DEFAULT_LIBRARY_ID,
  type DocumentRecord,
  type DocumentSearchGroup,
  type ExamFilterMode,
  type MatchOccurrence,
  type PageExamFeatures,
  type PageIndexRecord,
  type PageSearchHit,
  type ParsedQuery,
  type SearchMode,
  type SearchResultSummary,
  type SearchSortMode,
  type SnippetPart,
} from './types';

export interface SearchOptions {
  /** 限定搜索的文档 ID 集合；为空或未传表示默认全库搜索 */
  scopedDocIds?: ReadonlySet<string> | null;
  /** 目标资料库 ID；传 null / undefined / 'all' 表示不按资料库过滤 */
  targetLibraryId?: string | null;
  /** 是否包含 OCR 识别页面（关闭 OCR 时不检索 textSource==='ocr' 的页面） */
  includeOcrPages: boolean;
  /** 每页最多返回的上下文片段数 */
  maxSnippetsPerPage?: number;
  /** 检索模式：默认 exact 以保持精确语法兼容；UI 默认使用 hybrid（精确+语义混合） */
  mode?: SearchMode;
  /** 考题类型筛选 */
  examFilter?: ExamFilterMode;
  /** 结果排序方式 */
  sortMode?: SearchSortMode;
}

function matchesExamFilter(features: PageExamFeatures, filter: ExamFilterMode): boolean {
  if (filter === 'all') {
    return true;
  }
  if (filter === 'example-calc') {
    return features.isExample || features.isCalculation;
  }
  if (filter === 'short-answer') {
    return features.isShortAnswer;
  }
  return features.hasFormulas || features.isCalculation;
}

function computeExamBoost(
  features: PageExamFeatures,
  filter: ExamFilterMode,
  intent: 'general' | 'calculation' | 'short-answer',
): number {
  let boost = 0;
  if (filter === 'example-calc' || intent === 'calculation') {
    if (features.isExample) {
      boost += 16;
    }
    if (features.isCalculation) {
      boost += 14;
    }
    if (features.hasFormulas) {
      boost += 6;
    }
  } else if (filter === 'short-answer' || intent === 'short-answer') {
    if (features.isShortAnswer) {
      boost += 18;
    }
  } else if (filter === 'formula') {
    if (features.hasFormulas) {
      boost += 16;
    }
    if (features.isCalculation) {
      boost += 8;
    }
  }
  return boost;
}

/**
 * 在内存中执行高速全库/多库/限定文件检索。
 * 支持：
 * - 精确模式：中文连续子串、英文忽略大小写、多词同页 AND、精确短语、OR 及排除词。
 * - 语义/混合模式：自然语言题干解析、专业同义词概念扩展、BM25 语义打分、简答题与计算例题定向增强。
 */
export function executeSearch(
  rawQuery: string,
  docs: readonly DocumentRecord[],
  pages: readonly PageIndexRecord[],
  options: SearchOptions,
): SearchResultSummary {
  const startTime = performance.now();
  const parsed = parseSearchQuery(rawQuery);
  const mode: SearchMode = options.mode ?? 'exact';
  const examFilter: ExamFilterMode = options.examFilter ?? 'all';
  const sortMode: SearchSortMode =
    options.sortMode ?? (mode === 'exact' ? 'doc-order' : 'relevance');

  const isFilterBrowseOnly =
    (parsed.isEmpty || parsed.orGroups.length === 0) && examFilter !== 'all';

  if ((parsed.isEmpty || parsed.orGroups.length === 0) && !isFilterBrowseOnly) {
    return {
      query: parsed,
      totalMatchedPages: 0,
      totalMatchedDocs: 0,
      totalOccurrences: 0,
      elapsedMs: Math.round((performance.now() - startTime) * 100) / 100,
      groups: [],
      mode,
      examFilter,
      detectedIntent: 'general',
      extractedConcepts: [],
      expandedTerms: [],
    };
  }

  const targetLib =
    options.targetLibraryId && options.targetLibraryId !== 'all' ? options.targetLibraryId : null;

  const docMap = new Map<string, DocumentRecord>();
  const nameCounts = new Map<string, number>();
  for (const doc of docs) {
    const docLibId = doc.libraryId ?? DEFAULT_LIBRARY_ID;
    if (targetLib && docLibId !== targetLib) {
      continue;
    }
    docMap.set(doc.docId, doc);
    nameCounts.set(doc.name, (nameCounts.get(doc.name) ?? 0) + 1);
  }

  const scope = options.scopedDocIds && options.scopedDocIds.size > 0 ? options.scopedDocIds : null;
  const maxSnippets = options.maxSnippetsPerPage ?? 3;

  const useSemantic = !isFilterBrowseOnly && (mode === 'hybrid' || mode === 'semantic');
  const semanticIndex = getOrBuildSemanticIndex(pages);
  const semanticQuery = useSemantic ? buildSemanticQuery(rawQuery) : null;
  const detectedIntent = semanticQuery?.intent ?? 'general';

  // 若用户使用了显式高级语法（OR / 引号 / 排除词），仅排除词在语义模式下仍强制生效
  const hasExplicitBooleanSyntax =
    parsed.orGroups.length > 1 || parsed.orGroups.some((g) => g.some((t) => t.exact));

  const groupMap = new Map<string, DocumentSearchGroup>();
  let totalMatchedPages = 0;
  let totalOccurrences = 0;

  for (const page of pages) {
    if (scope && !scope.has(page.docId)) {
      continue;
    }
    if (page.textSource === 'none') {
      continue;
    }
    if (page.textSource === 'ocr' && !options.includeOcrPages) {
      continue;
    }
    if (!page.normText) {
      continue;
    }

    const doc = docMap.get(page.docId);
    if (!doc) {
      continue;
    }

    const examFeatures = semanticIndex.getExamFeatures(page);
    if (!matchesExamFilter(examFeatures, examFilter)) {
      continue;
    }

    // 排除词在所有模式下均生效
    if (parsed.excludes.some((ex) => page.normText.includes(ex))) {
      continue;
    }

    // 1. 纯考题类型浏览模式（未输入关键词，仅点选“例题/计算题”或“简答题”）
    if (isFilterBrowseOnly) {
      const previewText = page.displayText.slice(0, 120);
      const snippets: SnippetPart[][] = [
        [{ text: previewText + (page.displayText.length > 120 ? '…' : ''), highlighted: false }],
      ];
      const examScore = Math.min(
        99,
        Math.round(
          45 +
            examFeatures.exampleScore * 4 +
            examFeatures.calculationScore * 3 +
            examFeatures.shortAnswerScore * 3 +
            examFeatures.formulaScore * 2,
        ),
      );
      const hit: PageSearchHit = {
        docId: doc.docId,
        libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID,
        docName: doc.name,
        relativePath: doc.relativePath,
        pageNumber: page.pageNumber,
        textSource: page.textSource,
        matchCount: 1,
        snippets,
        occurrences: [],
        aspectRatio: page.aspectRatio,
        score: examScore,
        matchType: 'semantic',
        examTags: examFeatures.tags,
      };
      addHitToGroup(groupMap, doc, nameCounts, hit);
      totalMatchedPages += 1;
      continue;
    }

    const isExactMatch = matchesParsedQuery(page.normText, parsed);

    if (mode === 'exact') {
      if (!isExactMatch) {
        continue;
      }
      const occurrences = findAllOccurrences(page, parsed.highlightTerms);
      if (occurrences.length === 0) {
        continue;
      }
      const snippets = buildSnippets(page.displayText, occurrences, maxSnippets);
      const examBoost = computeExamBoost(examFeatures, examFilter, detectedIntent);
      const score = Math.min(
        100,
        Math.round(70 + Math.min(20, occurrences.length * 4) + examBoost * 0.5),
      );
      const hit: PageSearchHit = {
        docId: doc.docId,
        libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID,
        docName: doc.name,
        relativePath: doc.relativePath,
        pageNumber: page.pageNumber,
        textSource: page.textSource,
        matchCount: occurrences.length,
        snippets,
        occurrences,
        aspectRatio: page.aspectRatio,
        score,
        matchType: 'exact',
        examTags: examFeatures.tags,
      };
      addHitToGroup(groupMap, doc, nameCounts, hit);
      totalMatchedPages += 1;
      totalOccurrences += occurrences.length;
      continue;
    }

    // 2. 语义 / 混合模式
    const sem = semanticQuery
      ? semanticIndex.scorePage(page.key, semanticQuery)
      : { rawBm25: 0, normalizedScore: 0, matchedTerms: [], matchedCoreCount: 0 };

    // 混合模式下：精确命中一定保留；非精确命中需达到语义阈值
    const minSemanticThreshold =
      semanticQuery && semanticQuery.isLongQuestionStem
        ? 0.22
        : mode === 'semantic'
          ? 0.24
          : hasExplicitBooleanSyntax
            ? 0.36
            : 0.28;

    const minMatchedTerms = semanticQuery && semanticQuery.weightedTerms.size >= 3 ? 2 : 1;

    const passesSemantic =
      sem.normalizedScore >= minSemanticThreshold &&
      sem.matchedTerms.length >= minMatchedTerms &&
      (sem.matchedCoreCount >= 1 || sem.matchedTerms.length >= 2);

    if (mode === 'hybrid' && !isExactMatch && !passesSemantic) {
      continue;
    }
    if (mode === 'semantic' && !passesSemantic && !isExactMatch) {
      continue;
    }

    // 合并精确高亮词与语义命中概念词
    const combinedHighlightTerms = Array.from(
      new Set([...parsed.highlightTerms, ...sem.matchedTerms.filter((t) => t.length >= 2)]),
    ).sort((a, b) => b.length - a.length);

    const occurrences = findAllOccurrences(page, combinedHighlightTerms);
    if (occurrences.length === 0 && !isExactMatch) {
      continue;
    }

    const snippets =
      occurrences.length > 0
        ? buildSnippets(page.displayText, occurrences, maxSnippets)
        : [
            [
              {
                text: page.displayText.slice(0, 110) + (page.displayText.length > 110 ? '…' : ''),
                highlighted: false,
              },
            ],
          ];

    const examBoost = computeExamBoost(examFeatures, examFilter, detectedIntent);
    const baseScore = isExactMatch
      ? 68 + sem.normalizedScore * 24 + Math.min(8, occurrences.length * 1.5)
      : sem.normalizedScore * 78 + Math.min(8, sem.matchedTerms.length * 1.8);
    const finalScore = Math.min(99, Math.max(15, Math.round(baseScore + examBoost * 0.65)));

    const matchType: 'exact' | 'hybrid' | 'semantic' = isExactMatch
      ? sem.matchedTerms.some((t) => !parsed.highlightTerms.includes(t))
        ? 'hybrid'
        : 'exact'
      : 'semantic';

    const hit: PageSearchHit = {
      docId: doc.docId,
      libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID,
      docName: doc.name,
      relativePath: doc.relativePath,
      pageNumber: page.pageNumber,
      textSource: page.textSource,
      matchCount: Math.max(1, occurrences.length),
      snippets,
      occurrences,
      aspectRatio: page.aspectRatio,
      score: finalScore,
      semanticScore: Math.round(sem.normalizedScore * 100) / 100,
      matchType,
      examTags: examFeatures.tags,
      matchedSemanticTerms: sem.matchedTerms.slice(0, 5),
    };

    addHitToGroup(groupMap, doc, nameCounts, hit);
    totalMatchedPages += 1;
    totalOccurrences += occurrences.length;
  }

  // 对每组内页面和各文档分组排序
  const groups = Array.from(groupMap.values());
  for (const group of groups) {
    if (sortMode === 'doc-order') {
      group.hits.sort((a, b) => a.pageNumber - b.pageNumber);
    } else if (sortMode === 'exam-first') {
      group.hits.sort((a, b) => {
        const aExam =
          (a.examTags?.includes('example') ? 2 : 0) + (a.examTags?.includes('calculation') ? 1 : 0);
        const bExam =
          (b.examTags?.includes('example') ? 2 : 0) + (b.examTags?.includes('calculation') ? 1 : 0);
        if (bExam !== aExam) {
          return bExam - aExam;
        }
        return (b.score ?? 0) - (a.score ?? 0) || a.pageNumber - b.pageNumber;
      });
    } else {
      group.hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.pageNumber - b.pageNumber);
    }
    group.maxScore = group.hits.reduce((mx, h) => Math.max(mx, h.score ?? 0), 0);
    group.examPageCount = group.hits.filter(
      (h) =>
        (h.examTags?.includes('example') ?? false) ||
        (h.examTags?.includes('calculation') ?? false),
    ).length;
  }

  if (sortMode === 'doc-order') {
    groups.sort((a, b) => {
      const docA = docMap.get(a.docId);
      const docB = docMap.get(b.docId);
      const ordA = typeof docA?.sortOrder === 'number' ? docA.sortOrder : Number.POSITIVE_INFINITY;
      const ordB = typeof docB?.sortOrder === 'number' ? docB.sortOrder : Number.POSITIVE_INFINITY;
      if (ordA !== ordB) {
        return ordA - ordB;
      }
      return a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true });
    });
  } else if (sortMode === 'exam-first') {
    groups.sort(
      (a, b) =>
        (b.examPageCount ?? 0) - (a.examPageCount ?? 0) ||
        (b.maxScore ?? 0) - (a.maxScore ?? 0) ||
        a.relativePath.localeCompare(b.relativePath, 'zh-CN'),
    );
  } else {
    groups.sort(
      (a, b) =>
        (b.maxScore ?? 0) - (a.maxScore ?? 0) ||
        b.hitCount - a.hitCount ||
        a.relativePath.localeCompare(b.relativePath, 'zh-CN'),
    );
  }

  return {
    query: parsed,
    totalMatchedPages,
    totalMatchedDocs: groups.length,
    totalOccurrences,
    elapsedMs: Math.round((performance.now() - startTime) * 100) / 100,
    groups,
    mode,
    examFilter,
    detectedIntent,
    extractedConcepts: semanticQuery?.coreConcepts ?? [],
    expandedTerms: semanticQuery?.expandedTerms ?? [],
  };
}

function addHitToGroup(
  groupMap: Map<string, DocumentSearchGroup>,
  doc: DocumentRecord,
  nameCounts: Map<string, number>,
  hit: PageSearchHit,
): void {
  let group = groupMap.get(doc.docId);
  if (!group) {
    group = {
      docId: doc.docId,
      libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID,
      docName: doc.name,
      relativePath: doc.relativePath,
      hasDuplicateName: (nameCounts.get(doc.name) ?? 0) > 1,
      hitCount: 0,
      hits: [],
    };
    groupMap.set(doc.docId, group);
  }
  group.hits.push(hit);
  group.hitCount += 1;
}

export function matchesParsedQuery(normText: string, parsed: ParsedQuery): boolean {
  for (const ex of parsed.excludes) {
    if (normText.includes(ex)) {
      return false;
    }
  }

  return parsed.orGroups.some((andTerms) =>
    andTerms.every((term) => normText.includes(term.normalized)),
  );
}

/**
 * 找出单页内所有命中区间（按出现位置排序并消除完全重叠的重复项），同时解析对应 PDF 坐标。
 */
export function findAllOccurrences(
  page: PageIndexRecord,
  highlightTerms: readonly string[],
): MatchOccurrence[] {
  const rawSpans: Array<{ term: string; start: number; end: number }> = [];
  const text = page.normText;

  for (const term of highlightTerms) {
    if (!term) {
      continue;
    }
    let pos = text.indexOf(term, 0);
    while (pos !== -1) {
      rawSpans.push({ term, start: pos, end: pos + term.length });
      pos = text.indexOf(term, pos + Math.max(1, term.length));
    }
  }

  rawSpans.sort((a, b) => a.start - b.start || b.end - a.end);

  // 去重重叠区间：保留较长/先出现的命中，确保"上一处/下一处"跳转直观不重复
  const filtered: Array<{ term: string; start: number; end: number }> = [];
  for (const span of rawSpans) {
    const last = filtered[filtered.length - 1];
    if (last && span.start < last.end) {
      continue;
    }
    filtered.push(span);
  }

  return filtered.map((span) => ({
    term: span.term,
    start: span.start,
    end: span.end,
    rects: resolveMatchRects(page.segments, page.normText, span.start, span.end),
  }));
}

/**
 * 构建带有上下文与高亮标记的摘要片段。
 */
function buildSnippets(
  displayText: string,
  occurrences: readonly MatchOccurrence[],
  maxSnippets: number,
): SnippetPart[][] {
  const radius = 32;
  const windows: Array<{ start: number; end: number; occs: MatchOccurrence[] }> = [];

  for (const occ of occurrences) {
    const winStart = Math.max(0, occ.start - radius);
    const winEnd = Math.min(displayText.length, occ.end + radius);
    const last = windows[windows.length - 1];

    if (last && winStart <= last.end + 8) {
      last.end = Math.max(last.end, winEnd);
      last.occs.push(occ);
    } else if (windows.length < maxSnippets) {
      windows.push({ start: winStart, end: winEnd, occs: [occ] });
    } else {
      break;
    }
  }

  return windows.map((win) => {
    const parts: SnippetPart[] = [];
    if (win.start > 0) {
      parts.push({ text: '…', highlighted: false });
    }

    let cursor = win.start;
    for (const occ of win.occs) {
      if (occ.start > cursor) {
        parts.push({ text: displayText.slice(cursor, occ.start), highlighted: false });
      }
      parts.push({ text: displayText.slice(occ.start, occ.end), highlighted: true });
      cursor = occ.end;
    }

    if (cursor < win.end) {
      parts.push({ text: displayText.slice(cursor, win.end), highlighted: false });
    }
    if (win.end < displayText.length) {
      parts.push({ text: '…', highlighted: false });
    }
    return parts;
  });
}
