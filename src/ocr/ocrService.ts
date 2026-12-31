import {
  isCjkChar,
  isWhitespace,
  normalizeSingleCharForDisplay,
  normalizeSingleCharForSearch,
} from '../core/textNormalize';
import type { CompactSegments } from '../core/types';

export interface OfflineOcrAvailability {
  available: boolean;
  reason: string;
}

export interface OcrPageOutput {
  normText: string;
  displayText: string;
  segments: CompactSegments;
  confidence: number;
  source: 'ocr';
}

interface OcrBbox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface OcrLineLike {
  text: string;
  bbox: OcrBbox;
}

interface TesseractWorkerLike {
  recognize: (
    image: HTMLCanvasElement,
    options?: Record<string, unknown>,
    output?: Record<string, boolean>,
  ) => Promise<{
    data: {
      text: string;
      confidence: number;
      blocks?: Array<{
        paragraphs?: Array<{
          lines?: Array<{ text: string; bbox: OcrBbox }>;
        }>;
      }> | null;
    };
  }>;
  terminate: () => Promise<unknown>;
}

let ocrWorkerPromise: Promise<TesseractWorkerLike> | null = null;

function getLocalOcrAssetPaths(): { workerPath: string; corePath: string; langPath: string } {
  const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:18923/';
  return {
    workerPath: new URL('./vendor/ocr/worker.min.js', baseHref).toString(),
    corePath: new URL('./vendor/ocr/core/', baseHref).toString(),
    langPath: new URL('./vendor/ocr/lang', baseHref).toString(),
  };
}

/**
 * 探测本地内置离线 OCR 引擎（Tesseract WASM + chi_sim + eng）是否就绪。
 */
export async function checkOfflineOcrPack(): Promise<OfflineOcrAvailability> {
  if (typeof window === 'undefined') {
    return { available: false, reason: '非浏览器运行环境' };
  }
  try {
    const paths = getLocalOcrAssetPaths();
    const [workerRes, chiRes] = await Promise.all([
      fetch(paths.workerPath, { method: 'HEAD', cache: 'no-store' }),
      fetch(`${paths.langPath}/chi_sim.traineddata.gz`, { method: 'HEAD', cache: 'no-store' }),
    ]);
    if (workerRes.ok && chiRes.ok) {
      return {
        available: true,
        reason:
          '已内置 100% 本地离线中英文 OCR 模型（Tesseract WASM + chi_sim + eng），断网可直接识别扫描页。',
      };
    }
  } catch {
    // 忽略探测异常
  }
  return {
    available: false,
    reason: '未检测到本地 OCR 模型文件（public/vendor/ocr）。普通 PDF 文字检索不受影响。',
  };
}

async function getOrCreateOfflineWorker(): Promise<TesseractWorkerLike> {
  ocrWorkerPromise ??= (async () => {
    const { createWorker } = await import('tesseract.js');
    const paths = getLocalOcrAssetPaths();
    const worker = await createWorker(['chi_sim', 'eng'], 1, {
      workerPath: paths.workerPath,
      corePath: paths.corePath,
      langPath: paths.langPath,
      cacheMethod: 'none',
      gzip: true,
    });
    return worker as unknown as TesseractWorkerLike;
  })().catch((err: unknown) => {
    ocrWorkerPromise = null;
    throw err;
  });
  return ocrWorkerPromise;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * 将 OCR 按行识别出的文本与像素坐标转换为与 PDF 文字层一致的规范化文本及归一化高亮段。
 */
function normalizeOcrLines(
  lines: readonly OcrLineLike[],
  canvasW: number,
  canvasH: number,
): { normText: string; displayText: string; segments: CompactSegments } {
  const displayChars: string[] = [];
  const normChars: string[] = [];
  const segments: CompactSegments = [];
  const safeW = Math.max(1, canvasW);
  const safeH = Math.max(1, canvasH);

  let lastEmitted = '';

  for (const line of lines) {
    const rawLine = line.text.trim();
    if (!rawLine) {
      continue;
    }

    if (displayChars.length > 0) {
      const firstCh = normalizeSingleCharForDisplay(rawLine[0] ?? '');
      if (!isCjkChar(lastEmitted) || !isCjkChar(firstCh)) {
        if (lastEmitted !== ' ') {
          displayChars.push(' ');
          normChars.push(' ');
          lastEmitted = ' ';
        }
      }
    }

    const segStart = normChars.length;
    let pendingSpace = false;

    for (const rawCh of Array.from(rawLine)) {
      const ch = normalizeSingleCharForDisplay(rawCh);
      if (isWhitespace(ch)) {
        if (normChars.length > segStart) {
          pendingSpace = true;
        }
        continue;
      }
      if (pendingSpace) {
        if (!isCjkChar(lastEmitted) || !isCjkChar(ch)) {
          displayChars.push(' ');
          normChars.push(' ');
          lastEmitted = ' ';
        }
        pendingSpace = false;
      }
      displayChars.push(ch);
      normChars.push(normalizeSingleCharForSearch(ch));
      lastEmitted = ch;
    }

    const segEnd = normChars.length;
    if (segEnd > segStart) {
      const x = round4(clamp01(line.bbox.x0 / safeW));
      const y = round4(clamp01(line.bbox.y0 / safeH));
      const right = round4(clamp01(line.bbox.x1 / safeW));
      const bottom = round4(clamp01(line.bbox.y1 / safeH));
      segments.push(
        segStart,
        segEnd,
        x,
        y,
        round4(Math.max(0.01, right - x)),
        round4(Math.max(0.01, bottom - y)),
      );
    }
  }

  return {
    normText: normChars.join(''),
    displayText: displayChars.join(''),
    segments,
  };
}

/**
 * 对单页渲染画布执行 100% 本地离线中英文 OCR 识别。
 */
export async function recognizeCanvasOffline(canvas: HTMLCanvasElement): Promise<OcrPageOutput> {
  const worker = await getOrCreateOfflineWorker();
  const res = await worker.recognize(canvas, {}, { blocks: true });

  const lines: OcrLineLike[] = [];
  if (Array.isArray(res.data.blocks)) {
    for (const block of res.data.blocks) {
      if (!Array.isArray(block.paragraphs)) {
        continue;
      }
      for (const para of block.paragraphs) {
        if (!Array.isArray(para.lines)) {
          continue;
        }
        for (const line of para.lines) {
          if (line.text.trim()) {
            lines.push({ text: line.text, bbox: line.bbox });
          }
        }
      }
    }
  }

  if (lines.length === 0 && res.data.text.trim()) {
    lines.push({
      text: res.data.text,
      bbox: { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height },
    });
  }

  const normalized = normalizeOcrLines(lines, canvas.width, canvas.height);
  return {
    normText: normalized.normText,
    displayText: normalized.displayText,
    segments: normalized.segments,
    confidence: Math.round(res.data.confidence || 0),
    source: 'ocr',
  };
}

/**
 * 将图片 DataURL 加载到离屏 Canvas，供自定义照片文档执行离线 OCR 识别。
 */
export async function renderImageDataUrlToCanvas(
  dataUrl: string,
  maxDimension = 1800,
): Promise<HTMLCanvasElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        resolve(null);
        return;
      }
      const scale = Math.min(1, maxDimension / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas);
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export async function terminateOfflineOcrWorker(): Promise<void> {
  if (!ocrWorkerPromise) {
    return;
  }
  const pending = ocrWorkerPromise;
  ocrWorkerPromise = null;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // 忽略终止异常
  }
}
