import type {
  AiChatMessage,
  AiCitation,
  AiConfig,
  AiImageAttachment,
  AiPageAttachment,
  AiPresetMode,
} from '../core/types';

export interface AiContextPage {
  docId: string;
  docName: string;
  relativePath: string;
  pageNumber: number;
  text: string;
  sourceLabel?: string;
}

export interface FetchModelsResult {
  models: string[];
  endpointUsed: string;
}

/**
 * 规范化用户输入的模型 API 路由基地址：
 * - 去除首尾空白与末尾斜杠
 * - 若用户输入了完整 /chat/completions 或 /models 路径，自动还原为基础路由
 */
export function normalizeApiBaseUrl(rawUrl: string): string {
  let url = rawUrl.trim();
  if (!url) {
    return '';
  }
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  url = url.replace(/\/completions$/i, '');
  url = url.replace(/\/models$/i, '');
  return url.replace(/\/+$/, '');
}

function buildAuthHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const trimmedKey = apiKey.trim();
  if (trimmedKey) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }
  return headers;
}

function parseModelsPayload(payload: unknown): string[] {
  const ids = new Set<string>();

  const collectFromList = (list: unknown[]): void => {
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        ids.add(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const candidate = rec.id ?? rec.name ?? rec.model;
        if (typeof candidate === 'string' && candidate.trim()) {
          ids.add(candidate.trim());
        }
      }
    }
  };

  if (Array.isArray(payload)) {
    collectFromList(payload);
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      collectFromList(obj.data);
    }
    if (Array.isArray(obj.models)) {
      collectFromList(obj.models);
    }
  }

  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

/**
 * 根据用户配置的 API 路由动态拉取可选模型列表。
 * 依次兼容标准 OpenAI `/models`、补全 `/v1/models` 以及 Ollama 原生 `/api/tags`。
 */
export async function fetchAvailableModels(
  rawBaseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<FetchModelsResult> {
  const base = normalizeApiBaseUrl(rawBaseUrl);
  if (!base) {
    throw new Error('请先填写模型 API 路由地址（例如本地或兼容 OpenAI 的 /v1 接口）。');
  }

  const candidateUrls: string[] = [`${base}/models`];
  if (!/\/v\d+$/i.test(base)) {
    candidateUrls.push(`${base}/v1/models`);
  }
  const ollamaRoot = base.replace(/\/v1$/i, '');
  if (ollamaRoot && ollamaRoot !== base) {
    candidateUrls.push(`${ollamaRoot}/api/tags`);
  } else if (ollamaRoot) {
    candidateUrls.push(`${ollamaRoot}/api/tags`);
  }

  const headers = buildAuthHeaders(apiKey);
  const errors: string[] = [];

  for (const endpoint of candidateUrls) {
    try {
      const res = await fetch(endpoint, {
        method: 'GET',
        headers,
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        errors.push(`${endpoint} -> HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`);
        continue;
      }
      const json: unknown = await res.json();
      const models = parseModelsPayload(json);
      if (models.length > 0) {
        return { models, endpointUsed: endpoint };
      }
      errors.push(`${endpoint} -> 返回成功但模型列表为空`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${endpoint} -> ${msg}`);
    }
  }

  throw new Error(
    `拉取模型列表失败。请检查路由地址、API Key 或接口跨域（CORS）设置。\n详情：${errors[0] ?? '未知错误'}`,
  );
}

export function getPresetSystemPrompt(preset: AiPresetMode, customPrompt: string): string {
  if (preset === 'custom' && customPrompt.trim()) {
    return customPrompt.trim();
  }
  if (preset === 'short-answer') {
    return [
      '你是一名高校工科课程的开卷复习与答题助教，专精【简答题/概念辨析题】。',
      '请严格依据提供的课程 PDF 资料片段作答，用清晰的分点结构（1. 2. 3.）提炼得分点：',
      '- 先给出一句话核心定义/结论；',
      '- 再分点列出原理、特点、优缺点或对比差异；',
      '- 引用课件内容时请用 [文档名 第X页] 格式标注出处；',
      '- 若参考片段不足以覆盖问题，明确说明并补充通用学科知识。',
    ].join('\n');
  }
  if (preset === 'calculation') {
    return [
      '你是一名高校工科课程的开卷复习与答题助教，专精【计算题/例题推导】。',
      '请优先参照提供的课程 PPT 例题与公式，按规范解题步骤输出：',
      '1. 【已知条件与单位换算】列出已知量并统一单位（如 dB / dBm / Hz / m）；',
      '2. 【选用公式】写出核心公式并注明课件出处 [文档名 第X页]；',
      '3. 【分步代入计算】逐步展示中间计算过程；',
      '4. 【最终结果与核对】给出带单位的最终答案与物理合理性检验。',
    ].join('\n');
  }
  return [
    '你是一名高效的中文课程学习与开卷考试检索助教。',
    '回答时请优先依据提供的课程 PDF 检索片段与当前阅读页内容，并在关键结论或公式处用 [文档名 第X页] 标注出处。',
    '遇到简答题请按得分点分条精炼作答；遇到计算题请明确列出公式、已知量、单位换算与分步计算过程。',
  ].join('\n');
}

function buildContextBlock(contextPages: readonly AiContextPage[]): string {
  if (contextPages.length === 0) {
    return '';
  }
  const sections = contextPages.map((p, idx) => {
    const trimmedText = p.text.length > 1400 ? `${p.text.slice(0, 1400)}…` : p.text;
    const tag = p.sourceLabel ? `（${p.sourceLabel}）` : '';
    return `【资料 ${idx + 1}】[${p.docName} 第${p.pageNumber}页]${tag}\n${trimmedText}`;
  });
  return `以下是从用户当前资料库中检索到的相关课件页面内容，请结合这些资料回答问题：\n\n${sections.join('\n\n')}`;
}

export type AiMessageContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface AiOutboundMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | AiMessageContentPart[];
}

export interface StreamChatParams {
  config: AiConfig;
  userPrompt: string;
  images?: readonly AiImageAttachment[];
  attachedPages?: readonly AiPageAttachment[];
  history: readonly AiChatMessage[];
  contextPages: readonly AiContextPage[];
  signal?: AbortSignal;
  onToken: (partialText: string) => void;
}

/**
 * 从 PPTX / DOCX 的富文本 HTML 中提取首张嵌入式图片 DataURL（便于多模态模型同时看图与文字）。
 */
export function extractFirstImageDataUrlFromHtml(richHtml?: string): string | undefined {
  if (!richHtml) {
    return undefined;
  }
  const m = /src=["'](data:image\/[^"']+)["']/i.exec(richHtml);
  return m?.[1];
}

function buildAttachedPagesBlock(attachedPages?: readonly AiPageAttachment[]): string {
  if (!attachedPages || attachedPages.length === 0) {
    return '';
  }
  const sections = attachedPages.map((p, idx) => {
    const titlePart = p.pageTitle ? ` · ${p.pageTitle}` : '';
    const trimmedText = p.text.length > 3000 ? `${p.text.slice(0, 3000)}…` : p.text;
    const body = trimmedText.trim()
      ? trimmedText
      : '（本页以图像/公式为主，请直接结合附带的页面截图识别作答）';
    return `【用户指定参考文档页 ${idx + 1}】[${p.docName} 第${p.pageNumber}页]（${p.format.toUpperCase()}${titlePart}）\n${body}`;
  });
  return `用户主动附加了以下指定课件/文档页面作为核心参考文件，请重点依据这些页面内容解答：\n\n${sections.join('\n\n')}`;
}

function buildUserContent(
  text: string,
  images?: readonly AiImageAttachment[],
  attachedPages?: readonly AiPageAttachment[],
): string | AiMessageContentPart[] {
  const imageUrls: string[] = [];
  if (attachedPages) {
    for (const p of attachedPages) {
      if (p.includeImage && p.imageDataUrl) {
        imageUrls.push(p.imageDataUrl);
      }
    }
  }
  if (images) {
    for (const img of images) {
      if (img.dataUrl) {
        imageUrls.push(img.dataUrl);
      }
    }
  }

  if (imageUrls.length === 0) {
    return text;
  }
  const parts: AiMessageContentPart[] = [{ type: 'text', text }];
  for (const url of imageUrls) {
    parts.push({
      type: 'image_url',
      image_url: { url },
    });
  }
  return parts;
}

/**
 * 构建兼容 OpenAI 多模态与纯文本模型的 messages 载荷：
 * - 无图片时保持纯字符串 content，兼容所有纯文本模型；
 * - 含图片或带截图的课件页附件时使用标准 content 数组（text + image_url），兼容视觉/多模态模型。
 */
export function buildChatPayloadMessages(params: {
  config: AiConfig;
  userPrompt: string;
  images?: readonly AiImageAttachment[];
  attachedPages?: readonly AiPageAttachment[];
  history: readonly AiChatMessage[];
  contextPages: readonly AiContextPage[];
}): AiOutboundMessage[] {
  const { config, userPrompt, images, attachedPages, history, contextPages } = params;
  const systemPrompt = getPresetSystemPrompt(config.presetMode, config.customSystemPrompt);
  const attachedBlock = buildAttachedPagesBlock(attachedPages);
  const contextBlock = buildContextBlock(contextPages);

  const messages: AiOutboundMessage[] = [{ role: 'system', content: systemPrompt }];

  // 附带最近 6 条正常历史消息以支持多轮追问（仅最近一条带图历史附带原图以控制请求体积）
  const recentHistory = history
    .filter((m) => !m.error && (m.content.trim() || (m.images && m.images.length > 0)))
    .slice(-6);

  recentHistory.forEach((msg, idx) => {
    const keepImages =
      msg.role === 'user' && msg.images && msg.images.length > 0 && idx >= recentHistory.length - 2;
    messages.push({
      role: msg.role,
      content: keepImages ? buildUserContent(msg.content || '请查看图片', msg.images) : msg.content,
    });
  });

  const effectivePrompt =
    userPrompt.trim() || '请仔细阅读附带的课件页面/图片中的题目、图表或公式，给出清晰准确的解答。';

  const prefixBlocks = [attachedBlock, contextBlock].filter(Boolean);
  const finalUserText =
    prefixBlocks.length > 0
      ? `${prefixBlocks.join('\n\n')}\n\n---\n用户问题：${effectivePrompt}`
      : effectivePrompt;

  messages.push({
    role: 'user',
    content: buildUserContent(finalUserText, images, attachedPages),
  });

  return messages;
}

/**
 * 将用户上传或粘贴的图片文件压缩缩放为适合多模态模型的 JPEG DataURL。
 */
export async function compressImageFileToAttachment(
  file: File,
  maxDimension = 1600,
): Promise<AiImageAttachment> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('读取图片失败'));
      }
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  const finalDataUrl = await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        resolve(rawDataUrl);
        return;
      }
      const scale = Math.min(1, maxDimension / Math.max(w, h));
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);
      resolve(canvas.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });

  return {
    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name || '粘贴图片.jpg',
    dataUrl: finalDataUrl,
  };
}

/**
 * 从当前渲染好的 PDF 画布截取清晰图片附件（用于扫描页/复杂公式/图表提问）。
 */
export function captureCanvasToAttachment(
  sourceCanvas: HTMLCanvasElement,
  label: string,
  maxDimension = 1600,
): AiImageAttachment | null {
  if (sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return null;
  }
  const scale = Math.min(1, maxDimension / Math.max(sourceCanvas.width, sourceCanvas.height));
  const targetW = Math.max(1, Math.round(sourceCanvas.width * scale));
  const targetH = Math.max(1, Math.round(sourceCanvas.height * scale));
  const outCanvas = document.createElement('canvas');
  outCanvas.width = targetW;
  outCanvas.height = targetH;
  const ctx = outCanvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(sourceCanvas, 0, 0, targetW, targetH);
  return {
    id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: `${label}.jpg`,
    dataUrl: outCanvas.toDataURL('image/jpeg', 0.88),
  };
}

/**
 * 调用用户配置的 OpenAI 兼容 /chat/completions 接口，支持多模态图片输入、流式输出与非流式自动降级。
 */
export async function streamAiChat(params: StreamChatParams): Promise<string> {
  const { config, userPrompt, images, attachedPages, history, contextPages, signal, onToken } =
    params;
  const base = normalizeApiBaseUrl(config.apiBaseUrl);
  if (!base) {
    throw new Error('尚未配置模型 API 路由，请点击右上角齿轮图标打开设置。');
  }
  if (!config.selectedModel.trim()) {
    throw new Error('尚未选择模型，请在设置中拉取或填写模型名称。');
  }

  const endpoint = `${base}/chat/completions`;
  const messages = buildChatPayloadMessages({
    config,
    userPrompt,
    images,
    attachedPages,
    history,
    contextPages,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(config.apiKey),
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: config.selectedModel.trim(),
      temperature: config.temperature,
      stream: true,
      messages,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const hasImages =
      Boolean(images && images.length > 0) ||
      Boolean(attachedPages?.some((p) => p.includeImage && p.imageDataUrl));
    const visionHint =
      hasImages && /(?:image|vision|multimodal|content|array|unsupported)/i.test(errBody)
        ? '\n提示：当前所选模型可能不支持图片输入，请在顶部切换视觉/多模态模型，或取消勾选附件页的“附带截图”后重试。'
        : '';
    throw new Error(
      `模型接口返回 HTTP ${res.status}${errBody ? `：${errBody.slice(0, 240)}` : ''}${visionHint}`,
    );
  }

  const contentType = res.headers.get('content-type') ?? '';
  // 非流式 JSON 响应兜底
  if (contentType.includes('application/json') || !res.body) {
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      message?: { content?: string };
    };
    const text = data.choices?.[0]?.message?.content ?? data.message?.content ?? '';
    if (text) {
      onToken(text);
    }
    return text || '（模型返回内容为空）';
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let accumulated = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) {
        continue;
      }
      if (!line.startsWith('data:')) {
        continue;
      }
      const dataStr = line.slice(5).trim();
      if (dataStr === '[DONE]') {
        return accumulated;
      }
      try {
        const parsed = JSON.parse(dataStr) as {
          choices?: Array<{
            delta?: { content?: string | null };
            message?: { content?: string | null };
          }>;
        };
        const delta =
          parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? '';
        if (delta) {
          accumulated += delta;
          onToken(accumulated);
        }
      } catch {
        // 忽略不完整的 SSE 分片
      }
    }
  }

  return accumulated || '（模型未返回文本内容）';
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
 * 将 AI 回复的轻量 Markdown 安全渲染为 HTML，并将引用标记 [文档名 第X页] 转为可点击跳转按钮。
 */
export function renderAiMarkdownToSafeHtml(
  markdown: string,
  citations: readonly AiCitation[] = [],
): string {
  const escaped = escapeHtml(markdown);

  // 提取代码块占位，避免内部被行内规则破坏
  const codeBlocks: string[] = [];
  let html = escaped.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, _lang: string, code: string) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="ai-code-block"><code>${code.trimEnd()}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  // 行内代码
  html = html.replace(/`([^`\n]+)`/g, '<code class="ai-inline-code">$1</code>');
  // 标题
  html = html.replace(/^###\s+(.+)$/gm, '<h4 class="ai-md-h4">$1</h4>');
  html = html.replace(/^##\s+(.+)$/gm, '<h3 class="ai-md-h3">$1</h3>');
  // 粗体
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  // 将 [文件名 第X页] 转为可点击引用按钮（匹配已知 citations）
  html = html.replace(
    /\[([^\]]+?)\s+第\s*(\d+)\s*页\]/g,
    (full, rawName: string, pageStr: string) => {
      const pageNum = Number(pageStr);
      const matched = citations.find(
        (c) =>
          c.pageNumber === pageNum &&
          (c.docName === rawName ||
            c.docName.includes(rawName) ||
            rawName.includes(c.docName.replace(/\.pdf$/i, ''))),
      );
      if (!matched) {
        return `<span class="ai-cite-static">${full}</span>`;
      }
      return `<button type="button" class="ai-cite-btn" data-ai-doc="${escapeHtml(matched.docId)}" data-ai-page="${matched.pageNumber}" title="点击跳转至原页">${escapeHtml(matched.docName)} · 第${matched.pageNumber}页</button>`;
    },
  );

  // 段落与换行
  const blocks = html.split(/\n{2,}/);
  html = blocks
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) {
        return '';
      }
      if (
        trimmed.startsWith('<h3') ||
        trimmed.startsWith('<h4') ||
        trimmed.startsWith('@@CODEBLOCK_')
      ) {
        return trimmed;
      }
      return `<p class="ai-md-p">${trimmed.replace(/\n/g, '<br />')}</p>`;
    })
    .join('');

  // 还原代码块
  html = html.replace(/@@CODEBLOCK_(\d+)@@/g, (_m, idxStr: string) => {
    return codeBlocks[Number(idxStr)] ?? '';
  });

  return html;
}
