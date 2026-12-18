import { describe, expect, it } from 'vitest';
import { buildFileTree } from '../../src/core/fileTree';
import type { DocumentRecord } from '../../src/core/types';
import {
  detectDocumentFormat,
  indexOfficeOrTextDocument,
  isSupportedDocumentFile,
  normalizePlainTextForIndex,
} from '../../src/docs/officeParser';

function makeDoc(id: string, name: string, sortOrder?: number): DocumentRecord {
  return {
    docId: id,
    libraryId: 'default',
    format: detectDocumentFormat(name) ?? 'pdf',
    sortOrder,
    name,
    relativePath: name,
    size: 100,
    lastModified: 1,
    contentHash: `h-${id}`,
    pageCount: 1,
    searchablePageCount: 1,
    noTextPageCount: 0,
    errorPageNumbers: [],
    status: 'ready',
    hasFileHandle: false,
    hasCachedBlob: true,
    indexedAt: 1,
  };
}

describe('多格式文档解析（PPTX / DOCX / DOC / PPT / MD / TXT）与自定义排序', () => {
  it('能正确识别全部支持的文档扩展名', () => {
    expect(detectDocumentFormat('第1章.pdf')).toBe('pdf');
    expect(detectDocumentFormat('无线传输.pptx')).toBe('pptx');
    expect(detectDocumentFormat('复习提纲.docx')).toBe('docx');
    expect(detectDocumentFormat('旧课件.ppt')).toBe('ppt');
    expect(detectDocumentFormat('实验报告.doc')).toBe('doc');
    expect(detectDocumentFormat('笔记.md')).toBe('text');
    expect(detectDocumentFormat('公式.txt')).toBe('text');
    expect(isSupportedDocumentFile('photo.png')).toBe(false);
  });

  it('能解析 Markdown 文档并按标题切分逻辑页与识别考题特征', async () => {
    const md = [
      '# 第一章 自由空间传播',
      '例1.1 已知发射功率 Pt = 10W，频率 f = 900MHz，距离 d = 5km，求自由空间路径损耗。解：L = 32.45 + 20lg(900) + 20lg(5) = 105.5 dB。',
      '',
      '这是一个足够长的补充说明段落，确保下一节标题会触发合理分页。'.repeat(14),
      '',
      '# 第二章 OFDM 优缺点',
      '简述 OFDM 正交频分复用的基本原理与优缺点：(1) 优点：频谱效率高、抗码间串扰 ISI；(2) 缺点：峰均比 PAPR 高。',
    ].join('\n');

    const buf = new TextEncoder().encode(md).buffer;
    const res = await indexOfficeOrTextDocument('doc-md', '复习笔记.md', 'text', buf);
    expect(res.pageCount).toBeGreaterThanOrEqual(2);
    expect(res.searchablePageCount).toBe(res.pageCount);
    expect(res.pages[0]?.examFeatures?.isExample).toBe(true);
    expect(res.pages[0]?.richHtml).toContain('<h2');
    expect(normalizePlainTextForIndex('自 由 空 间 FEM').normText).toBe('自由空间 fem');
  });

  it('能从旧版二进制 .doc UTF-16LE 流中离线提取可读中文正文', async () => {
    const sample = '无线传输技术简答题：简述多径衰落产生的原因与抗衰落措施';
    const bytes = new Uint8Array(sample.length * 2 + 8);
    bytes[0] = 0xd0;
    bytes[1] = 0xcf;
    for (let i = 0; i < sample.length; i += 1) {
      const code = sample.charCodeAt(i);
      bytes[4 + i * 2] = code & 0xff;
      bytes[4 + i * 2 + 1] = (code >> 8) & 0xff;
    }
    const res = await indexOfficeOrTextDocument('doc-old', '旧题库.doc', 'doc', bytes.buffer);
    expect(res.pageCount).toBeGreaterThanOrEqual(1);
    expect(res.pages[0]?.normText).toContain('多径衰落');
    expect(res.pages[0]?.richHtml).toContain('rich-legacy-tip');
  });

  it('文件树支持自然数字排序（第2章先于第10章）并优先尊重自定义拖拽 sortOrder', () => {
    const naturalTree = buildFileTree([
      makeDoc('d10', '第10章.pdf'),
      makeDoc('d2', '第2章.pptx'),
      makeDoc('d1', '第1章.docx'),
    ]);
    expect(naturalTree.map((n) => (n.type === 'file' ? n.doc.name : n.name))).toEqual([
      '第1章.docx',
      '第2章.pptx',
      '第10章.pdf',
    ]);

    const customTree = buildFileTree([
      makeDoc('d1', '第1章.docx', 2),
      makeDoc('d2', '公式速查.pdf', 0),
      makeDoc('d3', '第2章.pptx', 1),
    ]);
    expect(customTree.map((n) => (n.type === 'file' ? n.doc.name : n.name))).toEqual([
      '公式速查.pdf',
      '第2章.pptx',
      '第1章.docx',
    ]);
  });
});
