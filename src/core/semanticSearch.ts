import { analyzePageExamFeatures, analyzeQueryIntent } from './examClassifier';
import { normalizeQueryFragment } from './textNormalize';
import type { PageExamFeatures, PageIndexRecord, QueryIntent } from './types';

/**
 * 面向工科/通信/无线传输/通用大学课程的本地同义词与概念联想词典（100% 离线）。
 * 同一组内的词语在语义检索时互相扩展，并赋予可调节的相关度权重。
 */
const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  // 无线传播与路径损耗
  [
    '自由空间',
    'friis',
    '弗里斯',
    '路径损耗',
    '路损',
    '传播损耗',
    '传输损耗',
    'pathloss',
    'path loss',
  ],
  ['衰落', 'fading', '多径', 'multipath', '多径效应', '多径传播', '多径衰落'],
  ['大尺度衰落', '阴影衰落', '阴影效应', '慢衰落', 'shadowing', '对数正态'],
  [
    '小尺度衰落',
    '快衰落',
    '瑞利衰落',
    '瑞利',
    'rayleigh',
    '莱斯衰落',
    '莱斯',
    'rician',
    '平衰落',
    '频率选择性衰落',
  ],
  ['时延扩展', '多径时延', '相干带宽', 'delay spread', 'coherence bandwidth', '均方根时延'],
  ['多普勒', 'doppler', '多普勒频移', '多普勒扩展', '相干时间', 'coherence time', '时间选择性'],
  ['okumura', 'hata', 'cost231', '奥村', '哈塔', '经验模型', '传播模型', '双径模型', '两径模型'],
  ['反射', '绕射', '衍射', '散射', '菲涅尔', 'fresnel', '视距', 'los', 'nlos', '非视距'],

  // 链路预算、功率与信噪比
  ['信噪比', 'snr', 's/n', 'eb/n0', 'eb/no', '载噪比', 'cnr', 'c/n', 'sinr', '信干噪比'],
  [
    '发射功率',
    '接收功率',
    '链路预算',
    'link budget',
    'dbm',
    'dbw',
    '分贝',
    '增益',
    '天线增益',
    '噪声系数',
    '噪声温度',
  ],
  ['误码率', '误比特率', 'ber', '误符号率', 'ser', '差错率', '错码率', '中断概率', 'outage'],
  ['热噪声', '高斯白噪声', 'awgn', '噪声功率', '噪声谱密度', 'n0', 'ktb'],

  // 信道容量与信息论
  ['信道容量', '香农', 'shannon', '香农公式', '香农限', '频谱效率', '吞吐量', '传输速率', '比特率'],
  ['奈奎斯特', 'nyquist', '采样定理', '符号速率', '波特率', '滚降系数', '升余弦', '无码间串扰'],

  // 调制与解调
  [
    '调制',
    'modulation',
    '解调',
    'demodulation',
    '星座图',
    'constellation',
    '相干解调',
    '非相干解调',
  ],
  ['bpsk', 'qpsk', 'oqpsk', 'dqpsk', 'psk', '相移键控', '相位调制', '四相相移键控'],
  [
    'qam',
    '16qam',
    '64qam',
    '256qam',
    '正交幅度调制',
    '幅度调制',
    'ask',
    'fsk',
    'msk',
    'gmsk',
    '最小频移键控',
  ],
  ['匹配滤波器', 'matched filter', '相关接收机', '最大似然', 'ml', '最佳接收机'],

  // OFDM 与多载波
  [
    'ofdm',
    '正交频分复用',
    '多载波',
    '子载波',
    '循环前缀',
    'cp',
    '保护间隔',
    'fft',
    'ifft',
    'papr',
    '峰均比',
  ],
  [
    '码间串扰',
    '码间干扰',
    '符号间干扰',
    'isi',
    '载波间干扰',
    'ici',
    '均衡',
    '均衡器',
    'equalizer',
    'zf',
    'mmse',
  ],

  // 天线、分集与 MIMO
  [
    '分集',
    'diversity',
    '空间分集',
    '时间分集',
    '频率分集',
    '极化分集',
    '分集合并',
    'mrc',
    '最大比合并',
    '等增益合并',
    '选择合并',
  ],
  [
    'mimo',
    '多输入多输出',
    '空间复用',
    '空间分集',
    '空时编码',
    'alamouti',
    '波束赋形',
    'beamforming',
    '阵列天线',
    '智能天线',
    '奇异值分解',
    'svd',
  ],
  [
    '天线',
    'antenna',
    '方向图',
    '半波偶极子',
    '全向天线',
    '定向天线',
    '有效面积',
    '极化',
    '波导',
    '矩形波导',
  ],

  // 多址、扩频与蜂窝
  [
    '多址',
    'fdma',
    'tdma',
    'cdma',
    'ofdma',
    'noma',
    '频分多址',
    '时分多址',
    '码分多址',
    '正交频分多址',
  ],
  [
    '扩频',
    'spread spectrum',
    'dsss',
    '直接序列扩频',
    'fhss',
    '跳频',
    '处理增益',
    '扩频增益',
    '伪随机码',
    'pn码',
    'walsh',
    'rake',
    '瑞克接收机',
  ],
  [
    '蜂窝',
    'cellular',
    '频率复用',
    '复用因子',
    '同频干扰',
    'cci',
    '邻频干扰',
    'aci',
    '越区切换',
    '切换',
    'handover',
    'handoff',
    '爱尔兰',
    'erlang',
    '呼损',
    '中继',
  ],
  ['功率控制', '远近效应', 'near-far', '开环功控', '闭环功控'],

  // 信道编码与差错控制
  [
    '信道编码',
    '纠错码',
    '卷积码',
    '维特比',
    'viterbi',
    'turbo',
    'ldpc',
    'polar',
    '极化码',
    '汉明码',
    '汉明距离',
    '循环码',
    'crc',
    '交织',
    'interleaving',
  ],
  ['arq', 'harq', '自动重传', '混合自动重传', '停等', '选择重传', '回退n帧'],

  // 通用电磁/数学/仿真
  ['有限元', 'fem', 'finite element', '边界条件', '麦克斯韦', 'maxwell', '亥姆霍兹', '波动方程'],
  ['傅里叶', 'fourier', 'dft', 'fft', '频谱', '功率谱密度', 'psd', '自相关', '卷积'],

  // 考试题型语义
  ['例题', '习题', '计算题', '求解', '已知', '解答', '公式', '推导', '证明'],
  ['简答', '简述', '概念', '定义', '原理', '特点', '优缺点', '区别', '比较', '原因', '措施'],
];

const STOP_CHAR_SET = new Set(
  Array.from(
    '的了是在和与及或有为对中上下来去到把被让给由按以于之而但并很都也就要会可能这那其各每某种些',
  ),
);

const STOP_WORD_SET = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'are',
  'was',
  'were',
  'have',
  'has',
  'into',
  'what',
  'how',
  'why',
  'when',
  'where',
  'which',
  'can',
  'not',
]);

/** 建立 词 -> 同义词数组 映射表与专业词典集合 */
const SYNONYM_MAP = new Map<string, string[]>();
const DOMAIN_PHRASES: string[] = [];

for (const group of CONCEPT_GROUPS) {
  const normGroup = group.map((g) => normalizeQueryFragment(g)).filter(Boolean);
  for (const term of normGroup) {
    if (term.length >= 2) {
      DOMAIN_PHRASES.push(term);
    }
    const existing = SYNONYM_MAP.get(term) ?? [];
    for (const peer of normGroup) {
      if (peer !== term && !existing.includes(peer)) {
        existing.push(peer);
      }
    }
    SYNONYM_MAP.set(term, existing);
  }
}

// 按长度降序排列，优先匹配更长的专业术语
DOMAIN_PHRASES.sort((a, b) => b.length - a.length);

const CJK_SEQ_REGEX = /[\u3400-\u9FFF]+/g;
const LATIN_TOKEN_REGEX = /[a-z][a-z0-9/_-]{1,20}|[a-z0-9]+(?:\/[a-z0-9]+)+/gi;

/**
 * 将文本切分为用于语义检索的 token 集合（专业术语 + 英文/公式符号 + 中文 2-gram）。
 */
export function tokenizeForSemantic(normText: string): string[] {
  if (!normText) {
    return [];
  }

  const tokens: string[] = [];

  // 1. 提取英文、缩写与带斜杠的技术符号（如 eb/n0, s/n, 16qam, ofdm）
  const latinMatches = normText.match(LATIN_TOKEN_REGEX);
  if (latinMatches) {
    for (const raw of latinMatches) {
      const tok = raw.toLowerCase();
      if (tok.length >= 2 && !STOP_WORD_SET.has(tok)) {
        tokens.push(tok);
      }
    }
  }

  // 2. 提取命中的中文/混合专业术语（长词优先，大幅提升语义精准度）
  for (const phrase of DOMAIN_PHRASES) {
    if (phrase.length >= 2 && normText.includes(phrase)) {
      tokens.push(phrase);
    }
  }

  // 3. 对中文连续片段提取重叠 2-gram（并保留 2~4 字短词）
  const cjkRuns = normText.match(CJK_SEQ_REGEX);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        if (!STOP_CHAR_SET.has(run)) {
          tokens.push(run);
        }
        continue;
      }
      if (run.length <= 4) {
        tokens.push(run);
      }
      for (let i = 0; i < run.length - 1; i += 1) {
        const bg = run.slice(i, i + 2);
        const c0 = bg[0] ?? '';
        const c1 = bg[1] ?? '';
        if (STOP_CHAR_SET.has(c0) && STOP_CHAR_SET.has(c1)) {
          continue;
        }
        tokens.push(bg);
      }
    }
  }

  return tokens;
}

export interface SemanticQueryExpansion {
  intent: QueryIntent;
  isLongQuestionStem: boolean;
  /** 提取出的核心概念词（用于展示和权重 1.0 检索） */
  coreConcepts: string[];
  /** 语义扩展出的关联同义词（权重 0.62） */
  expandedTerms: string[];
  /** 带权重的语义查询向量 */
  weightedTerms: Map<string, number>;
}

/**
 * 将自然语言问题或关键词扩展为带权重的语义概念向量。
 */
export function buildSemanticQuery(rawQuery: string): SemanticQueryExpansion {
  const analyzed = analyzeQueryIntent(rawQuery);
  const coreText = analyzed.cleanCoreText;
  const weightedTerms = new Map<string, number>();
  const coreConceptSet = new Set<string>();
  const expandedSet = new Set<string>();

  const addWeight = (term: string, weight: number): void => {
    const prev = weightedTerms.get(term) ?? 0;
    if (weight > prev) {
      weightedTerms.set(term, weight);
    }
  };

  // 先提取明确匹配的领域术语（最高权重）
  for (const phrase of DOMAIN_PHRASES) {
    if (coreText.includes(phrase)) {
      coreConceptSet.add(phrase);
      addWeight(phrase, 1.35);
      const peers = SYNONYM_MAP.get(phrase);
      if (peers) {
        for (const peer of peers) {
          if (!coreText.includes(peer)) {
            expandedSet.add(peer);
            addWeight(peer, 0.72);
          }
        }
      }
    }
  }

  // 再提取空格切分的查询词片段
  const pieces = coreText.split(/\s+/).filter(Boolean);
  for (const piece of pieces) {
    if (piece.length >= 2 && !STOP_WORD_SET.has(piece)) {
      if (piece.length <= 8) {
        coreConceptSet.add(piece);
        addWeight(piece, 1.15);
      }
      const peers = SYNONYM_MAP.get(piece);
      if (peers) {
        for (const peer of peers) {
          if (!coreText.includes(peer)) {
            expandedSet.add(peer);
            addWeight(peer, 0.68);
          }
        }
      }
    }
  }

  // 对剩余中文长句提取 2-gram 与英文 token
  const tokens = tokenizeForSemantic(coreText);
  for (const tok of tokens) {
    const isCjk2 = tok.length === 2 && /[\u3400-\u9FFF]{2}/.test(tok);
    const weight = isCjk2 ? 0.85 : 1.0;
    addWeight(tok, weight);
    if (tok.length >= 2 && !coreConceptSet.has(tok) && coreConceptSet.size < 10) {
      if (!isCjk2 || coreText.length <= 12) {
        coreConceptSet.add(tok);
      }
    }
    const peers = SYNONYM_MAP.get(tok);
    if (peers) {
      for (const peer of peers) {
        if (!coreText.includes(peer)) {
          expandedSet.add(peer);
          addWeight(peer, 0.62);
        }
      }
    }
  }

  return {
    intent: analyzed.intent,
    isLongQuestionStem: analyzed.isLongQuestionStem,
    coreConcepts: Array.from(coreConceptSet).slice(0, 10),
    expandedTerms: Array.from(expandedSet).slice(0, 14),
    weightedTerms,
  };
}

interface IndexedPageVector {
  page: PageIndexRecord;
  examFeatures: PageExamFeatures;
  tf: Map<string, number>;
  length: number;
}

/**
 * 内存语义索引（BM25 + 概念扩展 + 考题特征缓存）。
 */
export class LocalSemanticIndex {
  private readonly pageVectors = new Map<string, IndexedPageVector>();
  private readonly df = new Map<string, number>();
  private avgDocLen = 1;
  private totalDocs = 0;

  constructor(pages: readonly PageIndexRecord[]) {
    let sumLen = 0;
    for (const page of pages) {
      if (page.textSource === 'none' || !page.normText) {
        continue;
      }
      const tokens = tokenizeForSemantic(page.normText);
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        this.df.set(uniqueTok, (this.df.get(uniqueTok) ?? 0) + 1);
      }
      const examFeatures =
        page.examFeatures ?? analyzePageExamFeatures(page.displayText, page.normText);
      const len = Math.max(1, tokens.length);
      this.pageVectors.set(page.key, {
        page,
        examFeatures,
        tf,
        length: len,
      });
      sumLen += len;
      this.totalDocs += 1;
    }
    this.avgDocLen = this.totalDocs > 0 ? sumLen / this.totalDocs : 1;
  }

  getExamFeatures(page: PageIndexRecord): PageExamFeatures {
    const cached = this.pageVectors.get(page.key);
    if (cached) {
      return cached.examFeatures;
    }
    return page.examFeatures ?? analyzePageExamFeatures(page.displayText, page.normText);
  }

  /**
   * 计算某页面相对于语义查询的 BM25 相似度与命中的语义概念词。
   */
  scorePage(
    pageKey: string,
    semanticQuery: SemanticQueryExpansion,
  ): {
    rawBm25: number;
    normalizedScore: number;
    matchedTerms: string[];
    matchedCoreCount: number;
  } {
    const vec = this.pageVectors.get(pageKey);
    if (!vec || semanticQuery.weightedTerms.size === 0) {
      return { rawBm25: 0, normalizedScore: 0, matchedTerms: [], matchedCoreCount: 0 };
    }

    const k1 = 1.4;
    const b = 0.65;
    const N = Math.max(1, this.totalDocs);

    let score = 0;
    let maxPossible = 0;
    const matchedTerms: string[] = [];
    let matchedCoreCount = 0;

    for (const [term, qWeight] of semanticQuery.weightedTerms.entries()) {
      const docFreq = this.df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const idealTermScore = qWeight * idf * (k1 + 1) * 0.45;
      if (qWeight >= 0.85) {
        maxPossible += idealTermScore;
      }

      let freq = vec.tf.get(term) ?? 0;
      // 对不在 token 表的连续子串做兜底检查（如 3~5 字专业词）
      if (freq === 0 && term.length >= 2 && vec.page.normText.includes(term)) {
        freq = 1;
      }

      if (freq > 0) {
        const tfNorm =
          (freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * vec.length) / this.avgDocLen));
        score += qWeight * idf * tfNorm;
        matchedTerms.push(term);
        if (qWeight >= 0.85) {
          matchedCoreCount += 1;
        }
      }
    }

    const denom = Math.max(2.2, maxPossible);
    const normalizedScore = Math.min(0.99, Math.max(0, score / denom));

    // 按长度降序，优先把更长的概念词放在前面便于高亮与展示
    matchedTerms.sort((a, bLen) => bLen.length - a.length);

    return {
      rawBm25: score,
      normalizedScore,
      matchedTerms: matchedTerms.slice(0, 12),
      matchedCoreCount,
    };
  }
}

/** 缓存最近一次构建的语义索引，避免每次按键重建 */
let cachedPagesRef: readonly PageIndexRecord[] | null = null;
let cachedPagesLen = -1;
let cachedSemanticIndex: LocalSemanticIndex | null = null;

export function getOrBuildSemanticIndex(pages: readonly PageIndexRecord[]): LocalSemanticIndex {
  if (cachedSemanticIndex && cachedPagesRef === pages && cachedPagesLen === pages.length) {
    return cachedSemanticIndex;
  }
  cachedPagesRef = pages;
  cachedPagesLen = pages.length;
  cachedSemanticIndex = new LocalSemanticIndex(pages);
  return cachedSemanticIndex;
}

export function invalidateSemanticIndexCache(): void {
  cachedPagesRef = null;
  cachedPagesLen = -1;
  cachedSemanticIndex = null;
}

/**
 * 查找与给定页面内容最相似的其他页面（例如从概念页快速跳转到对应例题页）。
 */
export function findSimilarPages(
  sourcePage: PageIndexRecord,
  candidatePages: readonly PageIndexRecord[],
  limit = 6,
): Array<{ page: PageIndexRecord; score: number; sharedTerms: string[] }> {
  const index = getOrBuildSemanticIndex(candidatePages);
  const tokens = tokenizeForSemantic(sourcePage.normText);
  if (tokens.length === 0) {
    return [];
  }

  // 取本页最高频的前 14 个非重复术语构造查询
  const freqMap = new Map<string, number>();
  for (const t of tokens) {
    if (t.length >= 2) {
      freqMap.set(t, (freqMap.get(t) ?? 0) + 1);
    }
  }
  const topTerms = Array.from(freqMap.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 14);

  const weightedTerms = new Map<string, number>();
  for (const [term, count] of topTerms) {
    weightedTerms.set(term, Math.min(1.4, 0.8 + count * 0.15));
  }

  const pseudoQuery: SemanticQueryExpansion = {
    intent: 'general',
    isLongQuestionStem: false,
    coreConcepts: topTerms.map(([t]) => t),
    expandedTerms: [],
    weightedTerms,
  };

  const results: Array<{ page: PageIndexRecord; score: number; sharedTerms: string[] }> = [];
  for (const page of candidatePages) {
    if (page.key === sourcePage.key || page.textSource === 'none' || !page.normText) {
      continue;
    }
    const scored = index.scorePage(page.key, pseudoQuery);
    if (scored.normalizedScore >= 0.18 && scored.matchedTerms.length >= 2) {
      results.push({
        page,
        score: scored.normalizedScore,
        sharedTerms: scored.matchedTerms.slice(0, 5),
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}
