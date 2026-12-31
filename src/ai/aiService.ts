import katex from 'katex';
import type {
  AiChatMessage,
  AiCitation,
  AiConfig,
  AiImageAttachment,
  AiPageAttachment,
  AiPresetMode,
  RagRetrievedSource,
  RagTraceStep,
} from '../core/types';
import type { RagToolkit } from './ragEngine';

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

export interface AiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface AiOutboundMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | AiMessageContentPart[] | null;
  tool_calls?: AiToolCall[];
  tool_call_id?: string;
}

export const RAG_TOOL_DEFINITIONS = [
  {
    type: 'function' as const,
    function: {
      name: 'search_knowledge_base',
      description:
        '在用户的本地离线资料库（PDF / PPTX / DOCX / 照片 OCR / TXT）中检索与关键词或问题最相关的页面，返回文档名、页码与原文片段。用于定位某知识点在哪份文件第几页，或补充更多证据。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              '检索关键词或简短概念短语（中英文均可，例如“自由空间路径损耗 例题”或“OFDM 循环前缀”）',
          },
          mode: {
            type: 'string',
            enum: ['hybrid', 'exact', 'semantic'],
            description: 'hybrid（默认，混合语义与精确）、exact（精确子串）、semantic（语义联想）',
          },
          exam_filter: {
            type: 'string',
            enum: ['all', 'example-calc', 'short-answer', 'formula'],
            description:
              '可按考题类型筛选：all 全部、example-calc 例题计算页、short-answer 简答要点页、formula 含公式页',
          },
          limit: {
            type: 'integer',
            description: '返回最多几页（1-8，默认 5）',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'read_document_pages',
      description:
        '精读本地资料库中某份文档的指定连续页完整正文（每次最多 3 页），适用于查看完整例题步骤、跨页推导或详细定义。',
      parameters: {
        type: 'object',
        properties: {
          doc_name: {
            type: 'string',
            description: '文档文件名或其关键词片段（如“第3章”或完整文件名）',
          },
          start_page: {
            type: 'integer',
            description: '起始页码（从 1 开始）',
          },
          end_page: {
            type: 'integer',
            description: '结束页码（可选，默认等于 start_page，最多连续读 3 页）',
          },
        },
        required: ['doc_name', 'start_page'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_library_documents',
      description:
        '列出当前资料库中的全部文档清单（或按文件名关键词筛选），用于快速判断哪份文件包含目标章节。',
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '可选：按文件名关键词筛选',
          },
        },
      },
    },
  },
] as const;

export interface StreamChatParams {
  config: AiConfig;
  userPrompt: string;
  images?: readonly AiImageAttachment[];
  attachedPages?: readonly AiPageAttachment[];
  history: readonly AiChatMessage[];
  contextPages: readonly AiContextPage[];
  catalogSummary?: string;
  ragToolkit?: RagToolkit;
  onRagStep?: (step: RagTraceStep, addedSources: readonly RagRetrievedSource[]) => void;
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
  catalogSummary?: string;
  enableRagTools?: boolean;
}): AiOutboundMessage[] {
  const {
    config,
    userPrompt,
    images,
    attachedPages,
    history,
    contextPages,
    catalogSummary,
    enableRagTools,
  } = params;
  const baseSystemPrompt = getPresetSystemPrompt(config.presetMode, config.customSystemPrompt);
  const ragInstructions: string[] = [baseSystemPrompt];

  if (catalogSummary) {
    ragInstructions.push(
      [
        '【本地资料库 RAG 先验知识规范】',
        '- 你已接入用户的本地课程资料库（包含 PDF、PPTX、DOCX、照片 OCR 与文本笔记）。',
        '- 回答问题时，请同时做到：(1) 明确指出目标知识点/公式/例题位于哪份文档的哪一页，严格使用 [文档名 第X页] 格式以便用户一键跳转；(2) 结合检索到的原文内容完整、准确地解答问题，不编造资料中不存在的页码。',
        enableRagTools
          ? '- 如果首轮预检索的片段不够完整、需要对比其他章节、查找某例题的下一页解答，或用户询问“某内容在哪个文件/第几页”，请主动调用 search_knowledge_base / read_document_pages / list_library_documents 工具深入查阅后再作答；若已有片段足够完整，可直接作答。'
          : '- 请充分综合下方的知识库目录与已检索片段作答；若资料库中确实未提及，请如实说明再补充学科通用解释。',
      ].join('\n'),
      catalogSummary,
    );
  }

  const systemPrompt = ragInstructions.join('\n\n');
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

async function executeStreamRequest(params: {
  endpoint: string;
  headers: Record<string, string>;
  model: string;
  temperature: number;
  messages: readonly AiOutboundMessage[];
  hasImages: boolean;
  signal?: AbortSignal;
  onToken: (partialText: string) => void;
}): Promise<string> {
  const { endpoint, headers, model, temperature, messages, hasImages, signal, onToken } = params;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      temperature,
      stream: true,
      messages,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const visionHint =
      hasImages && /(?:image|vision|multimodal|content|array|unsupported)/i.test(errBody)
        ? '\n提示：当前所选模型可能不支持图片输入，请在顶部切换视觉/多模态模型，或取消勾选附件页的“附带截图”后重试。'
        : '';
    throw new Error(
      `模型接口返回 HTTP ${res.status}${errBody ? `：${errBody.slice(0, 240)}` : ''}${visionHint}`,
    );
  }

  const contentType = res.headers.get('content-type') ?? '';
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
      if (!line || line.startsWith(':') || !line.startsWith('data:')) {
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

/**
 * 调用用户配置的 OpenAI 兼容 /chat/completions 接口：
 * - 支持本地资料库 RAG（全库目录 + 多路语义召回 + 相邻例题续页扩展）
 * - 支持 Agentic RAG 自主多轮检索（模型可主动调用本地查库/精读页工具，最多 3 轮；若所选模型不支持 tools 参数则无缝降级为标准流式 RAG）
 * - 支持多模态图片输入、流式输出与非流式自动降级
 */
export async function streamAiChat(params: StreamChatParams): Promise<string> {
  const {
    config,
    userPrompt,
    images,
    attachedPages,
    history,
    contextPages,
    catalogSummary,
    ragToolkit,
    onRagStep,
    signal,
    onToken,
  } = params;
  const base = normalizeApiBaseUrl(config.apiBaseUrl);
  if (!base) {
    throw new Error('尚未配置模型 API 路由，请点击右上角齿轮图标打开设置。');
  }
  if (!config.selectedModel.trim()) {
    throw new Error('尚未选择模型，请在设置中拉取或填写模型名称。');
  }

  const endpoint = `${base}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(config.apiKey),
  };
  const hasImages =
    Boolean(images && images.length > 0) ||
    Boolean(attachedPages?.some((p) => p.includeImage && p.imageDataUrl));
  const useAgenticTools = Boolean(ragToolkit && config.ragAgenticMode !== false);

  const messages = buildChatPayloadMessages({
    config,
    userPrompt,
    images,
    attachedPages,
    history,
    contextPages,
    catalogSummary: catalogSummary ?? ragToolkit?.catalogSummary,
    enableRagTools: useAgenticTools,
  });

  // Agentic RAG：允许模型自主发起最多 3 轮本地资料库搜索与精读，不支持 tools 的模型自动平滑回退到直接流式 RAG
  if (useAgenticTools && ragToolkit) {
    const workingMessages: AiOutboundMessage[] = [...messages];
    const maxToolRounds = 3;
    let toolsSupported = true;
    let invokedAnyTool = false;

    for (let round = 0; round < maxToolRounds; round += 1) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: config.selectedModel.trim(),
          temperature: config.temperature,
          stream: false,
          messages: workingMessages,
          tools: RAG_TOOL_DEFINITIONS,
          tool_choice: 'auto',
        }),
      });

      if (!res.ok) {
        if (
          !invokedAnyTool &&
          (res.status === 400 || res.status === 404 || res.status === 422 || res.status === 501)
        ) {
          toolsSupported = false;
          break;
        }
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `模型接口返回 HTTP ${res.status}${errBody ? `：${errBody.slice(0, 240)}` : ''}`,
        );
      }

      const data = (await res.json()) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: AiToolCall[];
          };
        }>;
        message?: { content?: string | null; tool_calls?: AiToolCall[] };
      };
      const assistantMessage = data.choices?.[0]?.message ?? data.message;
      const toolCalls = assistantMessage?.tool_calls;

      if (!toolCalls || toolCalls.length === 0) {
        const directContent = assistantMessage?.content ?? '';
        if (directContent.trim()) {
          onToken(directContent);
          return directContent;
        }
        break;
      }

      invokedAnyTool = true;
      workingMessages.push({
        role: 'assistant',
        content: assistantMessage.content ?? null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls.slice(0, 4)) {
        const execResult = ragToolkit.executeToolCall(tc.function.name, tc.function.arguments);
        onRagStep?.(execResult.traceStep, execResult.addedSources);
        workingMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: execResult.content,
        });
      }
    }

    if (toolsSupported && invokedAnyTool) {
      // 模型已完成多轮主动查库，最后一步流式输出综合解答
      return executeStreamRequest({
        endpoint,
        headers,
        model: config.selectedModel.trim(),
        temperature: config.temperature,
        messages: workingMessages,
        hasImages,
        signal,
        onToken,
      });
    }
  }

  // 标准快速 RAG 流式输出（或模型不支持 tools 时的无感平滑降级）
  const fallbackMessages = useAgenticTools
    ? buildChatPayloadMessages({
        config,
        userPrompt,
        images,
        attachedPages,
        history,
        contextPages,
        catalogSummary: catalogSummary ?? ragToolkit?.catalogSummary,
        enableRagTools: false,
      })
    : messages;

  return executeStreamRequest({
    endpoint,
    headers,
    model: config.selectedModel.trim(),
    temperature: config.temperature,
    messages: fallbackMessages,
    hasImages,
    signal,
    onToken,
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderLatexSafe(expr: string, displayMode: boolean): string {
  const trimmed = expr.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const rendered = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    return displayMode
      ? `<div class="ai-math-block">${rendered}</div>`
      : `<span class="ai-math-inline">${rendered}</span>`;
  } catch {
    const safe = escapeHtml(trimmed);
    return displayMode
      ? `<div class="ai-math-block"><code>${safe}</code></div>`
      : `<code class="ai-inline-code">${safe}</code>`;
  }
}

function formatCompactCitationLabel(
  docName: string,
  pageNumber: number,
  uniqueDocCount: number,
): string {
  if (uniqueDocCount <= 1) {
    return `P${pageNumber}`;
  }
  const base = docName.replace(/\.(pdf|pptx?|docx?|txt|md)$/i, '').trim();
  if (base.length <= 10) {
    return `${base}·P${pageNumber}`;
  }
  // 优先取最后一个分段（例如 "无线传输技术与网络-4-OFDM" -> "4-OFDM"）
  const segments = base.split(/[-_—\s]+/).filter(Boolean);
  const tail = segments.length >= 2 ? segments.slice(-2).join('-') : base.slice(0, 8);
  const shortName = tail.length <= 11 ? tail : `${base.slice(0, 8)}…`;
  return `${shortName}·P${pageNumber}`;
}

function splitMarkdownTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) {
    s = s.slice(1);
  }
  if (s.endsWith('|')) {
    s = s.slice(0, -1);
  }
  return s.split('|').map((cell) => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) {
    return false;
  }
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isMarkdownTableLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) {
    return false;
  }
  return splitMarkdownTableRow(trimmed).length >= 2;
}

/**
 * 将 AI 回复的 Markdown + LaTeX（块级 $$...$$ / \[...\] 与行内 $...$ / \(...\)）+ 表格 + 列表安全渲染为易读 HTML，
 * 并将引用标记 [文档名 第X页] 转为紧凑可点击角标按钮。
 */
export function renderAiMarkdownToSafeHtml(
  markdown: string,
  citations: readonly AiCitation[] = [],
): string {
  const blockPlaceholders: string[] = [];
  const inlinePlaceholders: string[] = [];

  const putBlock = (html: string): string => {
    const idx = blockPlaceholders.length;
    blockPlaceholders.push(html);
    return `\n@@AIBLOCK_${idx}@@\n`;
  };
  const putInline = (html: string): string => {
    const idx = inlinePlaceholders.length;
    inlinePlaceholders.push(html);
    return `@@AIINLINE_${idx}@@`;
  };

  // 1. 提取代码块（防内部公式/Markdown 误解析）
  let work = markdown.replace(/\r\n?/g, '\n');
  work = work.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, _lang: string, code: string) =>
    putBlock(`<pre class="ai-code-block"><code>${escapeHtml(code.trimEnd())}</code></pre>`),
  );

  // 2. 提取行内代码
  work = work.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    putInline(`<code class="ai-inline-code">${escapeHtml(code)}</code>`),
  );

  // 3. 提取块级 LaTeX：$$...$$ 与 \[...\]
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) =>
    putBlock(renderLatexSafe(expr, true)),
  );
  work = work.replace(/\\\[([\s\S]+?)\\\]/g, (_m, expr: string) =>
    putBlock(renderLatexSafe(expr, true)),
  );

  // 4. 提取行内 LaTeX：\(...\) 与 $...$（避开纯货币金额如 $100）
  work = work.replace(/\\\(([\s\S]+?)\\\)/g, (_m, expr: string) =>
    putInline(renderLatexSafe(expr, false)),
  );
  work = work.replace(
    /(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)/g,
    (full, pre: string, expr: string) => {
      if (/^\d+(?:[.,]\d+)?$/.test(expr.trim())) {
        return full;
      }
      return `${pre}${putInline(renderLatexSafe(expr, false))}`;
    },
  );

  // 5. 转义剩余普通文本 HTML（防 XSS）
  const escaped = escapeHtml(work);

  const uniqueDocCount = new Set(citations.map((c) => c.docId)).size;

  const formatInline = (text: string): string => {
    let s = text;
    // 粗体与斜体
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    // 将 [文件名 第X页] 转为紧凑可点击角标按钮
    s = s.replace(/\[([^\]]+?)\s+第\s*(\d+)\s*页\]/g, (full, rawName: string, pageStr: string) => {
      const pageNum = Number(pageStr);
      const matched = citations.find(
        (c) =>
          c.pageNumber === pageNum &&
          (c.docName === rawName ||
            c.docName.includes(rawName) ||
            rawName.includes(c.docName.replace(/\.(pdf|pptx?|docx?|txt|md)$/i, ''))),
      );
      if (!matched) {
        return `<span class="ai-cite-static" title="${full}">P${pageNum}</span>`;
      }
      const compactLabel = formatCompactCitationLabel(
        matched.docName,
        matched.pageNumber,
        uniqueDocCount,
      );
      return `<button type="button" class="ai-cite-btn ai-cite-inline" data-ai-doc="${escapeHtml(matched.docId)}" data-ai-page="${matched.pageNumber}" title="点击跳转至：${escapeHtml(matched.docName)} 第${matched.pageNumber}页">${escapeHtml(compactLabel)}</button>`;
    });
    return s;
  };

  // 6. 逐行解析块级 Markdown（表格、标题、列表、引用、分割线、段落）
  const lines = escaped.split('\n');
  const outBlocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 独立块级占位符（代码块或块级公式）
    if (/^@@AIBLOCK_\d+@@$/.test(trimmed)) {
      outBlocks.push(trimmed);
      i += 1;
      continue;
    }

    // 分割线
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      outBlocks.push('<hr class="ai-md-hr" />');
      i += 1;
      continue;
    }

    // 标题 # ~ ####
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 3;
      const headingText = headingMatch[2] ?? '';
      const tag = level <= 2 ? 'h3' : 'h4';
      const cls = level <= 2 ? 'ai-md-h3' : 'ai-md-h4';
      outBlocks.push(`<${tag} class="${cls}">${formatInline(headingText)}</${tag}>`);
      i += 1;
      continue;
    }

    // Markdown 表格（支持标准带分隔行表格，以及流式场景连续 | 行）
    const nextLine = lines[i + 1] ?? '';
    if (isMarkdownTableLine(trimmed) && isMarkdownTableSeparator(nextLine)) {
      const headerCells = splitMarkdownTableRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && isMarkdownTableLine((lines[i] ?? '').trim())) {
        bodyRows.push(splitMarkdownTableRow(lines[i] ?? ''));
        i += 1;
      }
      const thead = `<thead><tr>${headerCells.map((c) => `<th>${formatInline(c)}</th>`).join('')}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headerCells
                    .map((_h, ci) => `<td>${formatInline(row[ci] ?? '')}</td>`)
                    .join('')}</tr>`,
              )
              .join('')}</tbody>`
          : '';
      outBlocks.push(
        `<div class="ai-table-wrap"><table class="ai-md-table">${thead}${tbody}</table></div>`,
      );
      continue;
    }

    // 引用块 >
    if (/^&gt;\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^&gt;\s?/.test((lines[i] ?? '').trim())) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^&gt;\s?/, ''));
        i += 1;
      }
      outBlocks.push(
        `<blockquote class="ai-md-quote">${quoteLines.map((ql) => formatInline(ql)).join('<br />')}</blockquote>`,
      );
      continue;
    }

    // 无序列表 - / * / •
    if (/^[-*•]\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test((lines[i] ?? '').trim())) {
        listItems.push((lines[i] ?? '').trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      outBlocks.push(
        `<ul class="ai-md-list">${listItems.map((li) => `<li>${formatInline(li)}</li>`).join('')}</ul>`,
      );
      continue;
    }

    // 有序列表 1. / 2.
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        listItems.push((lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      outBlocks.push(
        `<ol class="ai-md-list">${listItems.map((li) => `<li>${formatInline(li)}</li>`).join('')}</ol>`,
      );
      continue;
    }

    // 普通段落（合并到下一个空行或块级语法起始前）
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? '').trim();
      if (
        !cur ||
        /^@@AIBLOCK_\d+@@$/.test(cur) ||
        /^#{1,4}\s+/.test(cur) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        /^&gt;\s?/.test(cur) ||
        /^[-*•]\s+/.test(cur) ||
        /^\d+[.)]\s+/.test(cur) ||
        (isMarkdownTableLine(cur) && isMarkdownTableSeparator(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(formatInline(cur));
      i += 1;
    }
    if (paraLines.length > 0) {
      outBlocks.push(`<p class="ai-md-p">${paraLines.join('<br />')}</p>`);
    }
  }

  let html = outBlocks.join('');

  // 7. 还原行内与块级占位符
  html = html.replace(/@@AIINLINE_(\d+)@@/g, (_m, idxStr: string) => {
    return inlinePlaceholders[Number(idxStr)] ?? '';
  });
  html = html.replace(/@@AIBLOCK_(\d+)@@/g, (_m, idxStr: string) => {
    return blockPlaceholders[Number(idxStr)] ?? '';
  });

  return html;
}
