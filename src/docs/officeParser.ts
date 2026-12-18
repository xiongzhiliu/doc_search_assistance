import JSZip from 'jszip';
import mammoth from 'mammoth';
import { analyzePageExamFeatures } from '../core/examClassifier';
import {
  isCjkChar,
  isWhitespace,
  normalizeSingleCharForDisplay,
  normalizeSingleCharForSearch,
} from '../core/textNormalize';
import type { DocumentFormat, PageIndexRecord } from '../core/types';
import type { ExtractedDocumentResult, IndexingPageCallbacks } from '../pdf/pdfService';

export const SUPPORTED_DOC_EXTENSIONS = [
  '.pdf',
  '.pptx',
  '.docx',
  '.ppt',
  '.doc',
  '.md',
  '.txt',
] as const;

export const SUPPORTED_FILE_ACCEPT =
  '.pdf,.pptx,.docx,.ppt,.doc,.md,.txt,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword,application/vnd.ms-powerpoint,text/plain,text/markdown';

export function detectDocumentFormat(fileName: string): DocumentFormat | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) {
    return 'pdf';
  }
  if (lower.endsWith('.pptx')) {
    return 'pptx';
  }
  if (lower.endsWith('.docx')) {
    return 'docx';
  }
  if (lower.endsWith('.ppt')) {
    return 'ppt';
  }
  if (lower.endsWith('.doc')) {
    return 'doc';
  }
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
    return 'text';
  }
  return null;
}

export function isSupportedDocumentFile(fileName: string): boolean {
  return detectDocumentFormat(fileName) !== null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 规范化非 PDF 文本（保持与 PDF 检索引擎完全一致的规范化规则：全角转半角、中文去排版空格、英文小写）。
 */
export function normalizePlainTextForIndex(rawText: string): {
  normText: string;
  displayText: string;
} {
  const displayChars: string[] = [];
  const normChars: string[] = [];
  let lastEmitted = '';
  let pendingSpace = false;

  for (const rawCh of Array.from(rawText)) {
    const ch = normalizeSingleCharForDisplay(rawCh);
    if (isWhitespace(ch)) {
      if (displayChars.length > 0) {
        pendingSpace = true;
      }
      continue;
    }
    if (pendingSpace) {
      if (!isCjkChar(lastEmitted) || !isCjkChar(ch)) {
        if (lastEmitted !== ' ') {
          displayChars.push(' ');
          normChars.push(' ');
          lastEmitted = ' ';
        }
      }
      pendingSpace = false;
    }
    displayChars.push(ch);
    normChars.push(normalizeSingleCharForSearch(ch));
    lastEmitted = ch;
  }

  return {
    normText: normChars.join(''),
    displayText: displayChars.join(''),
  };
}

function makePageRecord(
  docId: string,
  pageNumber: number,
  rawText: string,
  richHtml: string,
  aspectRatio: number,
  pageTitle?: string,
): PageIndexRecord {
  const { normText, displayText } = normalizePlainTextForIndex(rawText);
  const hasText = normText.trim().length > 0;
  return {
    key: `${docId}#${pageNumber}`,
    docId,
    pageNumber,
    normText,
    displayText,
    segments: [],
    aspectRatio,
    textSource: hasText ? 'pdf-text' : 'none',
    examFeatures: hasText ? analyzePageExamFeatures(displayText, normText) : undefined,
    richHtml,
    pageTitle,
  };
}

function getElementsByLocalName(parent: Document | Element, localName: string): Element[] {
  const all = parent.getElementsByTagName('*');
  const out: Element[] = [];
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (el && el.localName === localName) {
      out.push(el);
    }
  }
  return out;
}

function extractParagraphText(pEl: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    if (el.localName === 't') {
      parts.push(el.textContent ?? '');
      return;
    }
    if (el.localName === 'br') {
      parts.push('\n');
      return;
    }
    if (el.localName === 'tab') {
      parts.push(' ');
      return;
    }
    for (let i = 0; i < el.childNodes.length; i += 1) {
      const child = el.childNodes[i];
      if (child) {
        walk(child);
      }
    }
  };
  walk(pEl);
  return parts.join('').trim();
}

function getImageMimeByPath(pathStr: string): string | null {
  const lower = pathStr.toLowerCase();
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lower.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lower.endsWith('.svg')) {
    return 'image/svg+xml';
  }
  return null;
}

/**
 * 解析 .pptx（PowerPoint OpenXML）：按幻灯片逐页提取标题、正文要点、表格、嵌入式图片与演讲者备注。
 */
async function parsePptxBuffer(
  docId: string,
  buffer: ArrayBuffer,
  callbacks?: IndexingPageCallbacks,
): Promise<ExtractedDocumentResult> {
  const zip = await JSZip.loadAsync(buffer);
  const slideEntries: Array<{ num: number; path: string }> = [];

  for (const filePath of Object.keys(zip.files)) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(filePath);
    if (m) {
      slideEntries.push({ num: Number(m[1]), path: filePath });
    }
  }
  slideEntries.sort((a, b) => a.num - b.num);

  if (slideEntries.length === 0) {
    throw new Error('未在 PPTX 文件中找到有效幻灯片内容');
  }

  const parser = new DOMParser();
  const pages: PageIndexRecord[] = [];
  let searchablePageCount = 0;
  let noTextPageCount = 0;

  for (let i = 0; i < slideEntries.length; i += 1) {
    const entry = slideEntries[i];
    if (!entry) {
      continue;
    }
    const pageNum = i + 1;
    callbacks?.onPageProgress?.(pageNum, slideEntries.length);

    const slideFile = zip.file(entry.path);
    const xmlStr = slideFile ? await slideFile.async('string') : '';
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');

    const htmlParts: string[] = [];
    const plainParts: string[] = [];
    let slideTitle = '';

    // 1. 提取表格内容
    const tableEls = getElementsByLocalName(xmlDoc, 'tbl');
    const tableNodeSet = new Set<Element>(tableEls);

    // 2. 提取非表格文本框段落
    const spEls = getElementsByLocalName(xmlDoc, 'sp');
    for (const sp of spEls) {
      const phEls = getElementsByLocalName(sp, 'ph');
      const phType = phEls[0]?.getAttribute('type') ?? '';
      const isTitleBox = phType === 'title' || phType === 'ctrTitle';

      const pEls = getElementsByLocalName(sp, 'p');
      const lines: string[] = [];
      for (const p of pEls) {
        const txt = extractParagraphText(p);
        if (txt) {
          lines.push(txt);
        }
      }
      if (lines.length === 0) {
        continue;
      }

      if (isTitleBox && !slideTitle) {
        slideTitle = lines.join(' ');
        htmlParts.push(`<h3 class="rich-slide-title">${escapeHtml(slideTitle)}</h3>`);
        plainParts.push(slideTitle);
      } else {
        if (!slideTitle && lines[0] && lines[0].length <= 60) {
          slideTitle = lines[0];
        }
        const itemsHtml = lines
          .map((ln) => `<p class="rich-p">${escapeHtml(ln).replace(/\n/g, '<br />')}</p>`)
          .join('');
        htmlParts.push(`<div class="rich-text-block">${itemsHtml}</div>`);
        plainParts.push(lines.join('\n'));
      }
    }

    // 3. 渲染提取到的表格
    for (const tbl of tableNodeSet) {
      const rows = getElementsByLocalName(tbl, 'tr');
      if (rows.length === 0) {
        continue;
      }
      const rowsHtml: string[] = [];
      for (const tr of rows) {
        const cells = getElementsByLocalName(tr, 'tc');
        const cellsHtml: string[] = [];
        for (const tc of cells) {
          const pEls = getElementsByLocalName(tc, 'p');
          const cellText = pEls
            .map((p) => extractParagraphText(p))
            .filter(Boolean)
            .join(' ');
          cellsHtml.push(`<td>${escapeHtml(cellText)}</td>`);
          if (cellText) {
            plainParts.push(cellText);
          }
        }
        rowsHtml.push(`<tr>${cellsHtml.join('')}</tr>`);
      }
      htmlParts.push(
        `<div class="rich-table-wrap"><table class="rich-table">${rowsHtml.join('')}</table></div>`,
      );
    }

    // 4. 提取本页嵌入图片（从 slideN.xml.rels 解析 ppt/media/*）
    const relsPath = `ppt/slides/_rels/slide${entry.num}.xml.rels`;
    const relsFile = zip.file(relsPath);
    if (relsFile) {
      const relsXml = await relsFile.async('string');
      const relsDoc = parser.parseFromString(relsXml, 'application/xml');
      const relEls = getElementsByLocalName(relsDoc, 'Relationship');
      const imgTags: string[] = [];
      for (const rel of relEls) {
        const target = rel.getAttribute('Target') ?? '';
        const type = rel.getAttribute('Type') ?? '';
        if (!type.includes('/image') && !target.includes('media/')) {
          continue;
        }
        const resolvedMedia = target.replace(/^(\.\.\/)+/, 'ppt/').replace(/^\/+/, '');
        const mime = getImageMimeByPath(resolvedMedia);
        if (!mime) {
          continue;
        }
        const mediaFile = zip.file(resolvedMedia);
        if (!mediaFile) {
          continue;
        }
        const b64 = await mediaFile.async('base64');
        // 控制单张图片不超过 ~2.5MB，避免极端 PPT 撑爆内存
        if (b64.length < 3_400_000) {
          imgTags.push(
            `<img class="rich-media-img" src="data:${mime};base64,${b64}" alt="第 ${pageNum} 页插图" />`,
          );
        }
      }
      if (imgTags.length > 0) {
        htmlParts.push(`<div class="rich-media-grid">${imgTags.join('')}</div>`);
      }
    }

    // 5. 提取演讲者备注（notesSlide）
    const noteFile = zip.file(`ppt/notesSlides/notesSlide${entry.num}.xml`);
    if (noteFile) {
      const noteXml = await noteFile.async('string');
      const noteDoc = parser.parseFromString(noteXml, 'application/xml');
      const noteParas = getElementsByLocalName(noteDoc, 'p')
        .map((p) => extractParagraphText(p))
        .filter((t) => t && !/^\d+$/.test(t));
      if (noteParas.length > 0) {
        const noteText = noteParas.join('\n');
        plainParts.push(`备注：${noteText}`);
        htmlParts.push(
          `<div class="rich-slide-notes"><strong>备注：</strong>${escapeHtml(noteText).replace(/\n/g, '<br />')}</div>`,
        );
      }
    }

    const richHtml =
      htmlParts.length > 0
        ? `<div class="rich-slide-content">${htmlParts.join('')}</div>`
        : '<div class="rich-empty-note">（本页无文本内容）</div>';

    const rec = makePageRecord(
      docId,
      pageNum,
      plainParts.join('\n'),
      richHtml,
      16 / 9,
      slideTitle || `幻灯片 ${pageNum}`,
    );
    if (rec.textSource !== 'none') {
      searchablePageCount += 1;
    } else {
      noTextPageCount += 1;
    }
    pages.push(rec);
  }

  return {
    pageCount: pages.length,
    searchablePageCount,
    noTextPageCount,
    errorPageNumbers: [],
    pages,
  };
}

/**
 * 将长篇 HTML（来自 DOCX）按标题或字符长度切分为适合连续滚动与精准搜索定位的逻辑页。
 */
function splitRichHtmlIntoLogicalPages(
  html: string,
  targetCharsPerPage = 1350,
): Array<{ html: string; text: string; title: string }> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) {
    return [
      { html: '<div class="rich-empty-note">（文档为空）</div>', text: '', title: '第 1 节' },
    ];
  }

  const children = Array.from(root.children);
  if (children.length === 0) {
    const txt = (root.textContent ?? '').trim();
    return [
      {
        html: txt
          ? `<p class="rich-p">${escapeHtml(txt)}</p>`
          : '<div class="rich-empty-note">（文档为空）</div>',
        text: txt,
        title: '第 1 节',
      },
    ];
  }

  const pages: Array<{ html: string; text: string; title: string }> = [];
  let curHtml: string[] = [];
  let curText: string[] = [];
  let curChars = 0;
  let curTitle = '';

  const flush = (): void => {
    if (curHtml.length === 0) {
      return;
    }
    pages.push({
      html: `<div class="rich-doc-content">${curHtml.join('')}</div>`,
      text: curText.join('\n'),
      title: curTitle || `第 ${pages.length + 1} 节`,
    });
    curHtml = [];
    curText = [];
    curChars = 0;
    curTitle = '';
  };

  for (const el of children) {
    const tag = el.tagName.toUpperCase();
    const isMajorHeading = tag === 'H1' || tag === 'H2';
    const text = (el.textContent ?? '').trim();

    if (isMajorHeading && curChars >= 280) {
      flush();
    }
    if (!curTitle && text) {
      curTitle = text.slice(0, 48);
    }

    curHtml.push(el.outerHTML);
    if (text) {
      curText.push(text);
      curChars += text.length;
    }

    if (curChars >= targetCharsPerPage) {
      flush();
    }
  }
  flush();

  return pages.length > 0
    ? pages
    : [{ html: '<div class="rich-empty-note">（文档为空）</div>', text: '', title: '第 1 节' }];
}

/**
 * 解析 .docx（Word OpenXML）：使用 mammoth 完整转换标题、段落、表格、列表和嵌入式图片。
 */
async function parseDocxBuffer(
  docId: string,
  buffer: ArrayBuffer,
  callbacks?: IndexingPageCallbacks,
): Promise<ExtractedDocumentResult> {
  callbacks?.onPageProgress?.(1, 2);
  const converted = await mammoth.convertToHtml({ arrayBuffer: buffer });
  const sections = splitRichHtmlIntoLogicalPages(converted.value, 1350);

  const pages: PageIndexRecord[] = [];
  let searchablePageCount = 0;
  let noTextPageCount = 0;

  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    if (!sec) {
      continue;
    }
    const pageNum = i + 1;
    callbacks?.onPageProgress?.(pageNum, sections.length);
    const rec = makePageRecord(docId, pageNum, sec.text, sec.html, 0.72, sec.title);
    if (rec.textSource !== 'none') {
      searchablePageCount += 1;
    } else {
      noTextPageCount += 1;
    }
    pages.push(rec);
  }

  return {
    pageCount: pages.length,
    searchablePageCount,
    noTextPageCount,
    errorPageNumbers: [],
    pages,
  };
}

function decodeTextBufferSmart(buffer: ArrayBuffer): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const replacementCount = (utf8.match(/\uFFFD/g) ?? []).length;
  if (replacementCount > 2 && replacementCount / Math.max(1, utf8.length) > 0.01) {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buffer);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

/**
 * 解析 .md / .txt 文档：按标题或段落切分逻辑页并安全渲染。
 */
function parsePlainTextBuffer(
  docId: string,
  buffer: ArrayBuffer,
  isMarkdown: boolean,
  callbacks?: IndexingPageCallbacks,
): ExtractedDocumentResult {
  const fullText = decodeTextBufferSmart(buffer).replace(/\r\n/g, '\n');
  const lines = fullText.split('\n');

  const chunks: Array<{ title: string; lines: string[] }> = [];
  let curLines: string[] = [];
  let curChars = 0;
  let curTitle = '';

  const flush = (): void => {
    if (curLines.length === 0) {
      return;
    }
    chunks.push({
      title: curTitle || `第 ${chunks.length + 1} 节`,
      lines: curLines,
    });
    curLines = [];
    curChars = 0;
    curTitle = '';
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const isHeading = isMarkdown && /^#{1,3}\s+/.test(trimmed);
    if (isHeading && curChars >= 240) {
      flush();
    }
    if (!curTitle && trimmed) {
      curTitle = trimmed.replace(/^#+\s+/, '').slice(0, 48);
    }
    curLines.push(line);
    curChars += line.length + 1;
    if (curChars >= 1400 && trimmed === '') {
      flush();
    }
  }
  flush();

  const pages: PageIndexRecord[] = [];
  let searchablePageCount = 0;
  let noTextPageCount = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const ch = chunks[i];
    if (!ch) {
      continue;
    }
    const pageNum = i + 1;
    callbacks?.onPageProgress?.(pageNum, chunks.length);
    const raw = ch.lines.join('\n');
    const htmlLines = ch.lines.map((ln) => {
      const t = ln.trim();
      if (!t) {
        return '<div class="rich-spacer"></div>';
      }
      if (isMarkdown && /^###\s+/.test(t)) {
        return `<h4 class="rich-h4">${escapeHtml(t.slice(4))}</h4>`;
      }
      if (isMarkdown && /^##\s+/.test(t)) {
        return `<h3 class="rich-h3">${escapeHtml(t.slice(3))}</h3>`;
      }
      if (isMarkdown && /^#\s+/.test(t)) {
        return `<h2 class="rich-h2">${escapeHtml(t.slice(2))}</h2>`;
      }
      return `<p class="rich-p">${escapeHtml(ln)}</p>`;
    });
    const rec = makePageRecord(
      docId,
      pageNum,
      raw,
      `<div class="rich-doc-content">${htmlLines.join('')}</div>`,
      0.75,
      ch.title,
    );
    if (rec.textSource !== 'none') {
      searchablePageCount += 1;
    } else {
      noTextPageCount += 1;
    }
    pages.push(rec);
  }

  if (pages.length === 0) {
    pages.push(
      makePageRecord(
        docId,
        1,
        '',
        '<div class="rich-empty-note">（空文件）</div>',
        0.75,
        '第 1 页',
      ),
    );
    noTextPageCount = 1;
  }

  return {
    pageCount: pages.length,
    searchablePageCount,
    noTextPageCount,
    errorPageNumbers: [],
    pages,
  };
}

/**
 * 兼容旧版二进制 .doc / .ppt（Office 97-2003）的纯本地文本流提取：
 * 扫描 UTF-16LE 与 ASCII 可读文本段落，支持全文/语义检索与阅读，并附带转换建议提示。
 */
function parseLegacyOfficeBinaryBuffer(
  docId: string,
  buffer: ArrayBuffer,
  format: 'doc' | 'ppt',
  callbacks?: IndexingPageCallbacks,
): ExtractedDocumentResult {
  callbacks?.onPageProgress?.(1, 2);
  const u8 = new Uint8Array(buffer);
  const extractedRuns: string[] = [];

  // 扫描 UTF-16LE 连续可读中英文文本段（Word/PPT 97-2003 正文多为 UTF-16LE 存储）
  let current: string[] = [];
  const flushRun = (): void => {
    if (current.length >= 4) {
      const text = current.join('').replace(/\s+/g, ' ').trim();
      const hasCjk = /[\u4E00-\u9FFF]/.test(text);
      const hasMeaningfulWord = /[A-Za-z0-9]{3,}/.test(text);
      const isOleNoise =
        /^(?:Root Entry|WordDocument|PowerPoint Document|Current User|SummaryInformation|DocumentSummaryInformation|1Table|0Table|Data|ObjectPool|CompObj|Times New Roman|Microsoft|Calibri|SimSun|Arial)/i.test(
          text,
        );
      if ((hasCjk || (hasMeaningfulWord && text.length >= 8)) && !isOleNoise) {
        extractedRuns.push(text);
      }
    }
    current = [];
  };

  for (let i = 0; i + 1 < u8.length; i += 2) {
    const code = (u8[i] ?? 0) | ((u8[i + 1] ?? 0) << 8);
    const isReadable =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff01 && code <= 0xff5e) ||
      (code >= 0x20 && code <= 0x7e) ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d;

    if (isReadable) {
      current.push(code === 0x0d ? '\n' : String.fromCharCode(code));
    } else {
      flushRun();
    }
  }
  flushRun();

  // 去重相邻重复段并切分为逻辑页
  const deduped: string[] = [];
  for (const run of extractedRuns) {
    if (deduped[deduped.length - 1] !== run) {
      deduped.push(run);
    }
  }

  const tipBanner = `<div class="rich-legacy-tip">提示：当前为旧版二进制 <code>.${format}</code> 格式，已离线提取正文用于检索与阅读；如需完整保留公式与复杂排版，建议在 WPS / Office 中另存为 <code>.${format}x</code> 或 <code>.pdf</code>。</div>`;

  const fullText = deduped.join('\n');
  if (!fullText.trim()) {
    throw new Error(
      `无法从旧版 .${format} 文件提取可读正文，请另存为 .${format}x 或 .pdf 后导入。`,
    );
  }

  const chunked = parsePlainTextBuffer(
    docId,
    new TextEncoder().encode(fullText).buffer,
    false,
    callbacks,
  );
  if (chunked.pages[0]) {
    chunked.pages[0].richHtml = `${tipBanner}${chunked.pages[0].richHtml ?? ''}`;
  }
  return chunked;
}

/**
 * 统一解析非 PDF 办公与文本文档入口（.pptx / .docx / .doc / .ppt / .md / .txt）。
 */
export async function indexOfficeOrTextDocument(
  docId: string,
  fileName: string,
  format: Exclude<DocumentFormat, 'pdf'>,
  buffer: ArrayBuffer,
  callbacks?: IndexingPageCallbacks,
): Promise<ExtractedDocumentResult> {
  if (format === 'pptx') {
    return parsePptxBuffer(docId, buffer, callbacks);
  }
  if (format === 'docx') {
    return parseDocxBuffer(docId, buffer, callbacks);
  }
  if (format === 'doc' || format === 'ppt') {
    return parseLegacyOfficeBinaryBuffer(docId, buffer, format, callbacks);
  }
  const isMd =
    fileName.toLowerCase().endsWith('.md') || fileName.toLowerCase().endsWith('.markdown');
  return parsePlainTextBuffer(docId, buffer, isMd, callbacks);
}

/**
 * 在非 PDF 富文本容器 DOM 中安全高亮命中的所有搜索词（仅处理文本节点，绝不破坏 HTML 结构与图片）。
 */
export function highlightTermsInRichContainer(
  container: HTMLElement,
  terms: readonly string[],
  activeIndex = 0,
): HTMLElement[] {
  const validTerms = Array.from(
    new Set(terms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 1)),
  ).sort((a, b) => b.length - a.length);

  if (validTerms.length === 0) {
    return [];
  }

  const escapedRegex = validTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const matcher = new RegExp(escapedRegex, 'gi');

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (
      parent &&
      parent.tagName !== 'SCRIPT' &&
      parent.tagName !== 'STYLE' &&
      parent.tagName !== 'MARK' &&
      (node.textContent ?? '').trim().length > 0
    ) {
      textNodes.push(node as Text);
    }
    node = walker.nextNode();
  }

  const markEls: HTMLElement[] = [];

  for (const textNode of textNodes) {
    const raw = textNode.textContent ?? '';
    matcher.lastIndex = 0;
    if (!matcher.test(raw)) {
      continue;
    }
    matcher.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let m = matcher.exec(raw);
    while (m) {
      if (m.index > lastIdx) {
        frag.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
      }
      const mark = document.createElement('mark');
      mark.className = 'rich-hl-mark';
      mark.textContent = m[0];
      markEls.push(mark);
      frag.appendChild(mark);
      lastIdx = m.index + m[0].length;
      if (m[0].length === 0) {
        matcher.lastIndex += 1;
      }
      m = matcher.exec(raw);
    }
    if (lastIdx < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(lastIdx)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }

  if (markEls.length > 0) {
    const safeIdx = ((activeIndex % markEls.length) + markEls.length) % markEls.length;
    markEls[safeIdx]?.classList.add('active');
  }

  return markEls;
}
