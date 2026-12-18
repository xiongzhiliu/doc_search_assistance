import { normalizeQueryFragment } from './textNormalize';
import type { PageExamFeatures, PageExamTag, QueryIntent } from './types';

const EXAMPLE_STRONG_REGEX =
  /(?:例\s*[0-9一二三四五六七八九十]|例题|典型例题|习题|练习题|思考题|作业题|计算题|真题|试题|模拟题|example\s*\d|problem\s*\d|exercise\s*\d)/gi;

const SOLUTION_MARKER_REGEX =
  /(?:解\s*[:：]|解答|参考答案|求解过程|解得|代入得|由公式得|证明\s*[:：]|solution\s*[:：]?|answer\s*[:：]?)/gi;

const PROBLEM_SETUP_REGEX =
  /(?:已知|试求|求\s*[:：]|试计算|计算其|求该|求此|设某|假设某|若已知|请问|试分析)/gi;

const FORMULA_OP_REGEX =
  /(?:[=≈≤≥≠×÷±∑∫√]|(?:10|20)\s*(?:lg|log)|log\s*2|log\s*10|\blg\b|\bln\b|\bexp\b|\bsin\b|\bcos\b|\btan\b|[αβγδλμρσηωπθφ])/gi;

const NUMERIC_UNIT_REGEX =
  /\d+(?:\.\d+)?\s*(?:dbm|dbi|dbw|db|ghz|mhz|khz|hz|gbps|mbps|kbps|bps|km|cm|mm|ms|us|μs|ns|mw|kw|w|v|mv|ma|ω|%)/gi;

const EQUATION_ASSIGN_REGEX = /(?:^|[\s(（,，;；])[a-zα-ωλ][a-z0-9_]{0,6}\s*[=≈≤≥]/gi;

const SHORT_ANSWER_STRONG_REGEX =
  /(?:定义|概念|含义|基本原理|工作原理|基本思想|核心思想|主要特点|特点|特征|优点|缺点|优缺点|局限性|不足之处|区别|差异|异同|比较|对比|产生原因|原因|机理|影响|危害|作用|意义|目的|解决方法|克服方法|抑制方法|抗衰落|措施|方法|步骤|流程|分类|类型|组成|结构|简答|简述|试述|论述|为什么)/gi;

const ENUMERATION_REGEX =
  /(?:[①②③④⑤⑥]|(?:\(\s*[1-6]\s*\))|(?:（\s*[1-6]\s*）)|(?:^|\s)[1-6][、.．]\s*)/g;

function countMatches(text: string, regex: RegExp): number {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

/**
 * 分析单页文本的考题特征：识别例题、计算题、公式页与简答题/概念要点页。
 */
export function analyzePageExamFeatures(
  displayText: string,
  normText: string = displayText.toLowerCase(),
): PageExamFeatures {
  if (!normText.trim()) {
    return {
      isExample: false,
      isCalculation: false,
      isShortAnswer: false,
      hasFormulas: false,
      exampleScore: 0,
      calculationScore: 0,
      shortAnswerScore: 0,
      formulaScore: 0,
      tags: [],
    };
  }

  const exampleStrong = countMatches(normText, EXAMPLE_STRONG_REGEX);
  const solutionMarkers = countMatches(normText, SOLUTION_MARKER_REGEX);
  const setupMarkers = countMatches(normText, PROBLEM_SETUP_REGEX);

  const formulaOps = countMatches(normText, FORMULA_OP_REGEX);
  const numericUnits = countMatches(normText, NUMERIC_UNIT_REGEX);
  const equationAssigns = countMatches(normText, EQUATION_ASSIGN_REGEX);

  const shortAnswerHits = countMatches(normText, SHORT_ANSWER_STRONG_REGEX);
  const enumHits = countMatches(displayText, ENUMERATION_REGEX);

  const exampleScore = exampleStrong * 3 + solutionMarkers * 2 + setupMarkers * 1.5;
  const formulaScore = formulaOps * 0.8 + equationAssigns * 1.5 + numericUnits * 0.9;
  const calculationScore =
    numericUnits * 1.6 +
    solutionMarkers * 1.5 +
    setupMarkers * 1.5 +
    equationAssigns * 1.2 +
    Math.min(formulaOps, 8) * 0.6;
  const shortAnswerScore = shortAnswerHits * 1.6 + Math.min(enumHits, 6) * 0.8;

  const isExample =
    exampleStrong >= 1 || (solutionMarkers >= 1 && (setupMarkers >= 1 || numericUnits >= 1));
  const hasFormulas = formulaScore >= 2.4 || equationAssigns >= 2;
  const isCalculation =
    calculationScore >= 4.0 ||
    (isExample && (numericUnits >= 1 || formulaScore >= 2.0)) ||
    (numericUnits >= 2 && formulaScore >= 2.0);
  const isShortAnswer = shortAnswerScore >= 3.2 || (shortAnswerHits >= 2 && enumHits >= 2);

  const tags: PageExamTag[] = [];
  if (isExample) {
    tags.push('example');
  }
  if (isCalculation) {
    tags.push('calculation');
  }
  if (isShortAnswer) {
    tags.push('short-answer');
  }
  if (hasFormulas && !isCalculation) {
    tags.push('formula');
  }

  return {
    isExample,
    isCalculation,
    isShortAnswer,
    hasFormulas,
    exampleScore: Math.round(exampleScore * 10) / 10,
    calculationScore: Math.round(calculationScore * 10) / 10,
    shortAnswerScore: Math.round(shortAnswerScore * 10) / 10,
    formulaScore: Math.round(formulaScore * 10) / 10,
    tags,
  };
}

const QUERY_CALC_INTENT_REGEX =
  /(?:已知|试求|求其|求该|计算|怎么算|如何计算|公式|推导|例题|习题|数值|多大|多少|增益|损耗|接收功率|发射功率|信道容量|误码率|相干带宽|相干时间|多普勒频移|路径损耗|自由空间|\d+(?:\.\d+)?\s*(?:dbm|dbi|dbw|db|ghz|mhz|khz|hz|mbps|kbps|bps|km|ms|μs|ns|mw|kw|w))/gi;

const QUERY_SHORT_INTENT_REGEX =
  /(?:简述|试述|简答|简析|论述|什么是|什么叫|何为|为什么|为何|区别|异同|比较|对比|优缺点|优点|缺点|特点|原理|基本思想|定义|概念|原因|作用|影响|措施|方法|如何克服|怎么解决|怎么消除|分类|组成|有哪些)/gi;

const QUESTION_FLUFF_PHRASES = [
  '请简述',
  '试简述',
  '请说明',
  '试说明',
  '请解释',
  '试解释',
  '请分析',
  '试分析',
  '试计算',
  '请计算',
  '简述一下',
  '介绍一下',
  '什么是',
  '什么叫',
  '为什么会',
  '为什么',
  '怎么算',
  '如何计算',
  '怎么计算',
  '如何理解',
  '如何解决',
  '如何克服',
  '有哪些',
  '是多少',
  '有多大',
  '分别是',
  '的区别',
  '的异同',
  '以及',
  '及其',
  '并且',
  '或者',
  '还是',
  '已知某',
  '假设某',
  '设某',
  '已知',
  '试求',
  '求该',
  '求此',
  '简述',
  '试述',
  '简答',
  '论述',
  '请问',
  '题目',
  '问题',
  '主要',
  '基本',
];

const STANDALONE_NUM_WITH_UNIT =
  /\b\d+(?:\.\d+)?\s*(?:dbm|dbi|dbw|db|ghz|mhz|khz|hz|gbps|mbps|kbps|bps|km|cm|mm|m|ms|us|μs|ns|s|mw|kw|w|v|mv|a|ma|ω|%|度|个|倍|次|路|阶|位)\b/gi;

const PURE_NUMBER_REGEX =
  /(?:^|[\s,，。;；:：()（）=])[-+]?\d+(?:\.\d+)?(?=$|[\s,，。;；:：()（）=])/g;

export interface AnalyzedQueryIntent {
  intent: QueryIntent;
  /** 去除题干客套词与具体代入数值后的核心语义文本 */
  cleanCoreText: string;
  /** 是否看起来像粘贴了一整段考题题干 */
  isLongQuestionStem: boolean;
}

/**
 * 识别用户搜索意图（计算/例题 vs 简答/概念 vs 通用），
 * 并对整段粘贴的考试题干剥离客套词与具体代入数字，提取核心专业语义。
 */
export function analyzeQueryIntent(rawQuery: string): AnalyzedQueryIntent {
  const normalized = normalizeQueryFragment(rawQuery);
  const calcHits = countMatches(normalized, QUERY_CALC_INTENT_REGEX);
  const shortHits = countMatches(normalized, QUERY_SHORT_INTENT_REGEX);

  let intent: QueryIntent = 'general';
  if (calcHits > 0 && calcHits >= shortHits) {
    intent = 'calculation';
  } else if (shortHits > 0) {
    intent = 'short-answer';
  }

  const isLongQuestionStem =
    normalized.length >= 14 || /[？?，,。；;：:]/.test(rawQuery) || calcHits >= 2 || shortHits >= 1;

  let cleaned = normalized;
  // 若像完整题干，剥离代入数值与量纲（保留核心物理量名称，如“发射功率”“自由空间”“接收功率”）
  if (isLongQuestionStem) {
    cleaned = cleaned.replace(STANDALONE_NUM_WITH_UNIT, ' ');
    cleaned = cleaned.replace(PURE_NUMBER_REGEX, ' ');
  }

  for (const phrase of QUESTION_FLUFF_PHRASES) {
    if (cleaned.includes(phrase)) {
      cleaned = cleaned.split(phrase).join(' ');
    }
  }

  // 清除中文/英文标点符号
  cleaned = cleaned
    .replace(/[？?！!，,。；;：:、（）()【】[\]《》<>“”"''`~·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 如果清理后太短，回退到原始规范化文本
  if (cleaned.length < 2) {
    cleaned = normalized
      .replace(/[？?！!，,。；;：:、（）()【】[\]《》<>“”"''`~·]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  return {
    intent,
    cleanCoreText: cleaned,
    isLongQuestionStem,
  };
}
