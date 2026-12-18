import { normalizeQueryFragment } from './textNormalize';
import type { ParsedQuery, QueryTerm } from './types';

interface RawToken {
  type: 'term' | 'or' | 'exclude';
  value: string;
  exact: boolean;
}

/**
 * 解析查询表达式：
 * - P0 基础：空格分词后同页 AND 命中；支持单个短词、中文连续子串、英文大小写不敏感。
 * - P1 增强：
 *   - 精确短语："矩形波导" 或 “矩形波导”
 *   - 逻辑或：OFDM OR MIMO 或 OFDM | MIMO
 *   - 排除词：-概述 或 -"扫描件"
 */
export function parseSearchQuery(rawInput: string): ParsedQuery {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      raw: rawInput,
      orGroups: [],
      excludes: [],
      highlightTerms: [],
      isEmpty: true,
    };
  }

  const tokens = tokenizeQuery(trimmed);
  const orGroups: QueryTerm[][] = [[]];
  const excludes: string[] = [];
  const highlightSet = new Set<string>();

  for (const token of tokens) {
    if (token.type === 'or') {
      const current = orGroups[orGroups.length - 1];
      if (current && current.length > 0) {
        orGroups.push([]);
      }
      continue;
    }

    const normalized = normalizeQueryFragment(token.value);
    if (!normalized) {
      continue;
    }

    if (token.type === 'exclude') {
      if (!excludes.includes(normalized)) {
        excludes.push(normalized);
      }
      continue;
    }

    const currentGroup = orGroups[orGroups.length - 1];
    if (currentGroup) {
      currentGroup.push({
        raw: token.value,
        normalized,
        exact: token.exact,
      });
      highlightSet.add(normalized);
    }
  }

  const cleanedGroups = orGroups.filter((group) => group.length > 0);
  const isEmpty = cleanedGroups.length === 0 && excludes.length === 0;

  return {
    raw: rawInput,
    orGroups: cleanedGroups,
    excludes,
    highlightTerms: Array.from(highlightSet).sort((a, b) => b.length - a.length),
    isEmpty,
  };
}

function tokenizeQuery(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i] ?? '')) {
      i += 1;
    }
    if (i >= input.length) {
      break;
    }

    const ch = input[i] ?? '';

    if (ch === '|') {
      tokens.push({ type: 'or', value: '|', exact: false });
      i += 1;
      continue;
    }

    let isExclude = false;
    if (ch === '-' && i + 1 < input.length && !/\s/.test(input[i + 1] ?? '')) {
      isExclude = true;
      i += 1;
    }

    const curr = input[i] ?? '';
    if (curr === '"' || curr === '“') {
      const closeChar = curr === '“' ? '”' : '"';
      i += 1;
      const start = i;
      while (i < input.length && input[i] !== closeChar && input[i] !== '"') {
        i += 1;
      }
      const value = input.slice(start, i);
      if (i < input.length) {
        i += 1;
      }
      if (value.trim()) {
        tokens.push({
          type: isExclude ? 'exclude' : 'term',
          value,
          exact: true,
        });
      }
      continue;
    }

    const start = i;
    while (i < input.length && !/\s/.test(input[i] ?? '') && input[i] !== '|') {
      i += 1;
    }
    const word = input.slice(start, i);
    if (!isExclude && word.toUpperCase() === 'OR') {
      tokens.push({ type: 'or', value: 'OR', exact: false });
    } else if (word) {
      tokens.push({
        type: isExclude ? 'exclude' : 'term',
        value: word,
        exact: false,
      });
    }
  }

  return tokens;
}
