import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import { analyzePageExamFeatures } from '../core/examClassifier';
import {
  extractNormalizedPageText,
  type RawPdfTextItem,
  type ViewportMetrics,
} from '../core/textNormalize';
import type { PageIndexRecord } from '../core/types';

export interface PdfAssetPaths {
  workerSrc: string;
  cMapUrl: string;
  standardFontDataUrl: string;
}

let assetsInitialized = false;

export function getLocalPdfAssetPaths(): PdfAssetPaths {
  const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:18923/';
  return {
    workerSrc: new URL('./vendor/pdfjs/pdf.worker.min.mjs', baseHref).toString(),
    cMapUrl: new URL('./vendor/pdfjs/cmaps/', baseHref).toString(),
    standardFontDataUrl: new URL('./vendor/pdfjs/standard_fonts/', baseHref).toString(),
  };
}

export function ensurePdfJsConfigured(): PdfAssetPaths {
  const paths = getLocalPdfAssetPaths();
  if (!assetsInitialized) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = paths.workerSrc;
    assetsInitialized = true;
  }
  return paths;
}

/**
 * 简单的有界 LRU 缓存，控制内存中打开的 PDF 实例与缩略图数量，避免长考程内存泄漏。
 */
class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(
    private readonly maxSize: number,
    private readonly onEvict?: (key: K, value: V) => void,
  ) {}

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) {
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestVal = this.map.get(oldestKey);
        this.map.delete(oldestKey);
        if (oldestVal !== undefined) {
          this.onEvict?.(oldestKey, oldestVal);
        }
      }
    }
    this.map.set(key, value);
  }

  delete(key: K): void {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.onEvict?.(key, val);
    }
  }

  clear(): void {
    for (const [k, v] of this.map.entries()) {
      this.onEvict?.(k, v);
    }
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export interface IndexingPageCallbacks {
  onPageProgress?: (pageNum: number, totalPages: number) => void;
}

export interface ExtractedDocumentResult {
  pageCount: number;
  searchablePageCount: number;
  noTextPageCount: number;
  errorPageNumbers: number[];
  pages: PageIndexRecord[];
}

export class OfflinePdfService {
  /** 内存中的原始二进制数据来源（支持随时惰性重新打开 PDFDocumentProxy） */
  private readonly bufferSources = new Map<string, () => Promise<ArrayBuffer | null>>();

  /** 已打开的 PDFDocumentProxy LRU 缓存（最多同时保持 10 份文档句柄） */
  private readonly openDocs = new LruCache<string, PDFDocumentProxy>(10, (_k, doc) => {
    void doc.destroy();
  });

  /** 正在打开中的并发去重 Promise */
  private readonly openingPromises = new Map<string, Promise<PDFDocumentProxy | null>>();

  /** 缩略图 DataURL LRU 缓存（最多保留 140 张，超出自动释放） */
  private readonly thumbnailCache = new LruCache<string, string>(140);

  /** 按渲染目标 canvas 记录当前进行中的 RenderTask，防止快速缩放/翻页冲突 */
  private readonly activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();

  /** 按文字层容器记录当前进行中的 PDF.js TextLayer，防止快速缩放/滚动冲突 */
  private readonly activeTextLayers = new WeakMap<HTMLElement, pdfjsLib.TextLayer>();

  registerSource(docId: string, loader: () => Promise<ArrayBuffer | null>): void {
    this.bufferSources.set(docId, loader);
  }

  hasSource(docId: string): boolean {
    return this.bufferSources.has(docId);
  }

  evictDocument(docId: string): void {
    this.bufferSources.delete(docId);
    this.openDocs.delete(docId);
    this.openingPromises.delete(docId);
    // 清理该文档的缩略图缓存
    this.thumbnailCache.clear();
  }

  clearAll(): void {
    this.bufferSources.clear();
    this.openDocs.clear();
    this.openingPromises.clear();
    this.thumbnailCache.clear();
  }

  getThumbnailCacheCount(): number {
    return this.thumbnailCache.size;
  }

  async openPdfFromBuffer(buffer: ArrayBuffer): Promise<PDFDocumentProxy> {
    const paths = ensurePdfJsConfigured();
    // 传入 Uint8Array 独立副本，防止 worker transfer 破坏调用方的原 ArrayBuffer
    const data = new Uint8Array(buffer.slice(0));
    const loadingTask = pdfjsLib.getDocument({
      data,
      cMapUrl: paths.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: paths.standardFontDataUrl,
      isEvalSupported: false,
      useSystemFonts: true,
    });
    return loadingTask.promise;
  }

  async getDocument(docId: string): Promise<PDFDocumentProxy | null> {
    const cached = this.openDocs.get(docId);
    if (cached) {
      return cached;
    }

    const inflight = this.openingPromises.get(docId);
    if (inflight) {
      return inflight;
    }

    const loader = this.bufferSources.get(docId);
    if (!loader) {
      return null;
    }

    const promise = (async () => {
      try {
        const buffer = await loader();
        if (!buffer) {
          return null;
        }
        const doc = await this.openPdfFromBuffer(buffer);
        this.openDocs.set(docId, doc);
        return doc;
      } finally {
        this.openingPromises.delete(docId);
      }
    })();

    this.openingPromises.set(docId, promise);
    return promise;
  }

  /**
   * 逐页提取 PDF 文本并生成归一化索引记录。
   * 每处理若干页主动让出事件循环，保持 UI 响应流畅。
   */
  async indexDocumentFromBuffer(
    docId: string,
    buffer: ArrayBuffer,
    callbacks?: IndexingPageCallbacks,
  ): Promise<ExtractedDocumentResult> {
    const pdfDoc = await this.openPdfFromBuffer(buffer);
    const pageCount = pdfDoc.numPages;
    const pages: PageIndexRecord[] = [];
    const errorPageNumbers: number[] = [];
    let searchablePageCount = 0;
    let noTextPageCount = 0;

    try {
      for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
        callbacks?.onPageProgress?.(pageNum, pageCount);
        try {
          const page = await pdfDoc.getPage(pageNum);
          const viewport = page.getViewport({ scale: 1.0 });
          const textContent = await page.getTextContent();

          const rawItems: RawPdfTextItem[] = [];
          for (const raw of textContent.items) {
            if ('str' in raw) {
              rawItems.push({
                str: raw.str,
                transform: raw.transform as number[],
                width: raw.width,
                height: raw.height,
                hasEOL: raw.hasEOL,
              });
            }
          }

          const metrics: ViewportMetrics = {
            width: viewport.width,
            height: viewport.height,
            transform: viewport.transform,
          };

          const extracted = extractNormalizedPageText(rawItems, metrics);
          const hasText = extracted.normText.trim().length > 0;
          if (hasText) {
            searchablePageCount += 1;
          } else {
            noTextPageCount += 1;
          }

          pages.push({
            key: `${docId}#${pageNum}`,
            docId,
            pageNumber: pageNum,
            normText: extracted.normText,
            displayText: extracted.displayText,
            segments: extracted.segments,
            aspectRatio: viewport.height > 0 ? viewport.width / viewport.height : 0.707,
            textSource: hasText ? 'pdf-text' : 'none',
            examFeatures: hasText
              ? analyzePageExamFeatures(extracted.displayText, extracted.normText)
              : undefined,
          });
          page.cleanup();
        } catch (err) {
          errorPageNumbers.push(pageNum);
          noTextPageCount += 1;
          pages.push({
            key: `${docId}#${pageNum}`,
            docId,
            pageNumber: pageNum,
            normText: '',
            displayText: '',
            segments: [],
            aspectRatio: 0.707,
            textSource: 'none',
            error: err instanceof Error ? err.message : '页面提取失败',
          });
        }

        // 每 6 页让出一次主线程帧，避免大文件索引期间卡顿界面
        if (pageNum % 6 === 0) {
          await yieldToMain();
        }
      }
    } finally {
      await pdfDoc.destroy();
    }

    return {
      pageCount,
      searchablePageCount,
      noTextPageCount,
      errorPageNumbers,
      pages,
    };
  }

  /**
   * 将指定 PDF 物理页码渲染到目标 canvas（支持高分屏 DPR 与缩放，自动取消过期渲染）。
   */
  async renderPageToCanvas(
    docId: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    scale: number,
  ): Promise<{ cssWidth: number; cssHeight: number } | null> {
    const prevTask = this.activeRenders.get(canvas);
    if (prevTask) {
      prevTask.cancel();
      this.activeRenders.delete(canvas);
    }

    const pdfDoc = await this.getDocument(docId);
    if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return null;
    }

    const page = await pdfDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const renderTask = page.render({
      canvasContext: ctx,
      viewport,
    });
    this.activeRenders.set(canvas, renderTask);

    try {
      await renderTask.promise;
      return {
        cssWidth: Math.floor(viewport.width),
        cssHeight: Math.floor(viewport.height),
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'RenderingCancelledException') {
        return null;
      }
      throw err;
    } finally {
      if (this.activeRenders.get(canvas) === renderTask) {
        this.activeRenders.delete(canvas);
      }
      page.cleanup();
    }
  }

  /**
   * 为已渲染的 PDF 页面叠加透明可选中文字层（PDF.js TextLayer），
   * 支持直接在右侧预览图上鼠标拖选、复制、检索或向助教提问。
   * 返回 false 表示该页无原生文字（例如纯图扫描页，可回退到 OCR 文字层）。
   */
  async renderPageTextLayer(
    docId: string,
    pageNumber: number,
    container: HTMLElement,
    scale: number,
  ): Promise<boolean> {
    const prevLayer = this.activeTextLayers.get(container);
    if (prevLayer) {
      prevLayer.cancel();
      this.activeTextLayers.delete(container);
    }

    container.innerHTML = '';
    container.style.setProperty('--scale-factor', String(scale));

    const pdfDoc = await this.getDocument(docId);
    if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return false;
    }

    const page = await pdfDoc.getPage(pageNumber);
    try {
      const viewport = page.getViewport({ scale });
      const textContent = await page.getTextContent();
      if (textContent.items.length === 0) {
        return false;
      }

      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: textContent,
        container,
        viewport,
      });
      this.activeTextLayers.set(container, textLayer);
      await textLayer.render();
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortException') {
        return false;
      }
      return false;
    } finally {
      page.cleanup();
    }
  }

  /**
   * 按需懒加载单页缩略图/高清悬浮预览图（带 LRU 缓存）。
   */
  async renderThumbnailDataUrl(
    docId: string,
    pageNumber: number,
    targetWidth = 300,
  ): Promise<string | null> {
    const cacheKey = `${docId}#${pageNumber}@${targetWidth}`;
    const cached = this.thumbnailCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const pdfDoc = await this.getDocument(docId);
    if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return null;
    }

    const page = await pdfDoc.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const scale = targetWidth / Math.max(1, baseViewport.width);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      page.cleanup();
      return null;
    }

    await page.render({ canvasContext: ctx, viewport }).promise;
    page.cleanup();

    const quality = targetWidth >= 480 ? 0.88 : 0.82;
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    this.thumbnailCache.set(cacheKey, dataUrl);
    return dataUrl;
  }

  /**
   * 离屏高分辨率渲染指定页到 Canvas（供本地离线 OCR 识别使用）。
   */
  async renderPageToOffscreenCanvas(
    docId: string,
    pageNumber: number,
    targetWidth = 1400,
  ): Promise<HTMLCanvasElement | null> {
    const pdfDoc = await this.getDocument(docId);
    if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return null;
    }

    const page = await pdfDoc.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const scale = Math.max(1.2, Math.min(2.5, targetWidth / Math.max(1, baseViewport.width)));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      page.cleanup();
      return null;
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    page.cleanup();
    return canvas;
  }

  /**
   * 获取指定页面的原始 scale=1 宽度（用于计算“适应宽度”缩放比例）。
   */
  async getPageBaseDimensions(
    docId: string,
    pageNumber: number,
  ): Promise<{ width: number; height: number } | null> {
    const pdfDoc = await this.getDocument(docId);
    if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return null;
    }
    const page = await pdfDoc.getPage(pageNumber);
    const vp = page.getViewport({ scale: 1.0 });
    page.cleanup();
    return { width: vp.width, height: vp.height };
  }

  /**
   * 考前断网自检：确认本地 PDF.js worker 与 CMap 文件均可从本地源正常获取。
   */
  async verifyOfflineAssets(): Promise<{ workerOk: boolean; cmapOk: boolean }> {
    const paths = ensurePdfJsConfigured();
    const checkLocalUrl = async (url: string): Promise<boolean> => {
      try {
        const res = await fetch(url, { method: 'GET', cache: 'no-store' });
        return res.ok;
      } catch {
        return false;
      }
    };

    const [workerOk, cmapOk] = await Promise.all([
      checkLocalUrl(paths.workerSrc),
      checkLocalUrl(`${paths.cMapUrl}UniGB-UTF16-H.bcmap`),
    ]);
    return { workerOk, cmapOk };
  }
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
