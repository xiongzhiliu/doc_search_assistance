/**
 * 归一化坐标矩形（以页面 scale=1 视口左上角为原点，值域 [0, 1]）。
 * 缩放时直接乘以当前画布尺寸即可保持高亮与原图精确对齐。
 */
export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 文本来源类型：
 * - pdf-text: PDF 内嵌文字层提取
 * - ocr: 可选离线 OCR 识别
 * - none: 扫描页/纯图页，无可用文本层（仍可阅读原页）
 */
export type PageTextSource = 'pdf-text' | 'ocr' | 'none';

/**
 * 文档状态：
 * - indexing: 正在解析建索引
 * - ready: 索引完成且可读
 * - needs-reauth: 索引已恢复，需重新授权或重选原文件才能渲染原页
 * - modified: 检测到原文件内容指纹已变更，需重建索引
 * - error: 文件损坏或无法解析
 */
export type DocumentStatus = 'indexing' | 'ready' | 'needs-reauth' | 'modified' | 'error';

/**
 * 紧凑段映射数组格式：每 6 个数字表示一个文本段：
 * [startNormIdx, endNormIdx, x, y, w, h]
 */
export type CompactSegments = number[];

export const DEFAULT_LIBRARY_ID = 'default';

/**
 * 独立资料库（如“无线传输技术”、“历年真题库”、“通信原理”）
 */
export interface LibraryRecord {
  id: string;
  name: string;
  description: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}

export type PageExamTag = 'example' | 'calculation' | 'short-answer' | 'formula';

export interface PageExamFeatures {
  isExample: boolean;
  isCalculation: boolean;
  isShortAnswer: boolean;
  hasFormulas: boolean;
  exampleScore: number;
  calculationScore: number;
  shortAnswerScore: number;
  formulaScore: number;
  tags: PageExamTag[];
}

export type DocumentFormat = 'pdf' | 'pptx' | 'docx' | 'doc' | 'ppt' | 'text' | 'images';

export interface PageIndexRecord {
  /** 主键：`${docId}#${pageNumber}` */
  key: string;
  docId: string;
  /** 从 1 开始的物理页码/幻灯片编号/章节页码 */
  pageNumber: number;
  /** 规范化检索文本（小写、CJK 跨行/排版空格已合并） */
  normText: string;
  /** 与 normText 等长的展示文本（保留英文原大小写） */
  displayText: string;
  /** 每 6 项一组：[start, end, x, y, w, h] */
  segments: CompactSegments;
  /** 页面宽高比（width / height），用于懒加载缩略图与连续滚动占位 */
  aspectRatio: number;
  textSource: PageTextSource;
  /** 本页提取异常信息（若有） */
  error?: string;
  /** 可选：预提取的考题特征标签（兼容旧索引，缺失时运行时自动分析） */
  examFeatures?: PageExamFeatures;
  /** 可选：非 PDF 文档（PPTX / DOCX / MD / TXT）的富文本 HTML 内容 */
  richHtml?: string;
  /** 可选：自定义照片文档（format==='images'）的单页高清图片 DataURL */
  imageDataUrl?: string;
  /** 可选：页面/幻灯片标题 */
  pageTitle?: string;
}

export interface DocumentRecord {
  docId: string;
  /** 所属资料库 ID（缺失时默认归属 DEFAULT_LIBRARY_ID） */
  libraryId?: string;
  /** 文档格式（缺失时默认为 'pdf'） */
  format?: DocumentFormat;
  /** 用户在库内自定义拖拽排序权重（越小越靠前） */
  sortOrder?: number;
  /** 文件名（如 A.pdf / 课件.pptx / 笔记.docx） */
  name: string;
  /** 相对路径（文件夹导入时如 文件夹2/A.pdf，用于区分同名异内容文件） */
  relativePath: string;
  size: number;
  lastModified: number;
  /** SHA-256 文件内容指纹，用于核验身份、区分同名文件和检测变更 */
  contentHash: string;
  pageCount: number;
  searchablePageCount: number;
  noTextPageCount: number;
  errorPageNumbers: number[];
  status: DocumentStatus;
  errorMessage?: string;
  /** 是否保留了 FileSystemFileHandle（用于重启后重新授权） */
  hasFileHandle: boolean;
  /** 是否在本地缓存了原文 Blob（供离线/关闭重开后免重选直接阅读） */
  hasCachedBlob: boolean;
  /** 单文档级画质增强覆盖：true 强制开启 / false 强制关闭 / undefined 跟随全局设置 */
  imageEnhanceEnabled?: boolean;
  indexedAt: number;
}

export interface ParsedQuery {
  raw: string;
  /**
   * 析取范式子句组（每个子句为 OR 关系，子句内部各项为 AND 关系）。
   * 例如：`有限元 波导` -> [[{text: '有限元', exact: false}, {text: '波导', exact: false}]]
   * 例如：`OFDM OR MIMO -概述` -> [[{text: 'ofdm'}], [{text: 'mimo'}]], excludes: ['概述']
   */
  orGroups: QueryTerm[][];
  excludes: string[];
  /** 所有用于高亮的规范化正向检索词 */
  highlightTerms: string[];
  isEmpty: boolean;
}

export interface QueryTerm {
  raw: string;
  normalized: string;
  exact: boolean;
}

export type SearchMode = 'hybrid' | 'exact' | 'semantic';
export type ExamFilterMode = 'all' | 'example-calc' | 'short-answer' | 'formula';
export type SearchSortMode = 'relevance' | 'doc-order' | 'exam-first';
export type QueryIntent = 'general' | 'calculation' | 'short-answer';

export interface MatchOccurrence {
  term: string;
  start: number;
  end: number;
  rects: NormalizedRect[];
}

export interface SnippetPart {
  text: string;
  highlighted: boolean;
}

export interface PageSearchHit {
  docId: string;
  libraryId?: string;
  docName: string;
  relativePath: string;
  pageNumber: number;
  textSource: PageTextSource;
  matchCount: number;
  snippets: SnippetPart[][];
  occurrences: MatchOccurrence[];
  aspectRatio: number;
  /** 综合相关性得分（0-100 展示参考分） */
  score?: number;
  /** 语义相关度（0-1） */
  semanticScore?: number;
  /** 命中类型：精确命中 / 混合命中 / 语义联想 */
  matchType?: 'exact' | 'hybrid' | 'semantic';
  /** 页面考题类型标注 */
  examTags?: PageExamTag[];
  /** 语义扩展命中的关联概念词 */
  matchedSemanticTerms?: string[];
}

export interface DocumentSearchGroup {
  docId: string;
  libraryId?: string;
  docName: string;
  relativePath: string;
  hasDuplicateName: boolean;
  hitCount: number;
  hits: PageSearchHit[];
  maxScore?: number;
  examPageCount?: number;
}

export interface SearchResultSummary {
  query: ParsedQuery;
  totalMatchedPages: number;
  totalMatchedDocs: number;
  totalOccurrences: number;
  elapsedMs: number;
  groups: DocumentSearchGroup[];
  mode?: SearchMode;
  examFilter?: ExamFilterMode;
  detectedIntent?: QueryIntent;
  extractedConcepts?: string[];
  expandedTerms?: string[];
}

export interface BookmarkRecord {
  id: string;
  libraryId?: string;
  docId: string;
  docName: string;
  relativePath: string;
  pageNumber: number;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface SearchHistoryRecord {
  query: string;
  timestamp: number;
  matchedPages: number;
}

export interface ImportProgress {
  active: boolean;
  totalFiles: number;
  processedFiles: number;
  currentFileName: string;
  currentPage: number;
  currentFilePages: number;
  message: string;
}

export type AiPresetMode = 'balanced' | 'short-answer' | 'calculation' | 'custom';
export type RagScope = 'active' | 'all' | 'off';

export interface RagTraceStep {
  type: 'catalog' | 'search' | 'read' | 'expand';
  label: string;
  detail?: string;
}

export interface RagRetrievedSource {
  docId: string;
  docName: string;
  pageNumber: number;
  score?: number;
  sourceLabel: string;
  excerpt: string;
  examTags?: PageExamTag[];
}

export interface AiProviderProfile {
  id: string;
  name: string;
  apiBaseUrl: string;
  apiKey: string;
  selectedModel: string;
  availableModels: string[];
  temperature: number;
  presetMode: AiPresetMode;
  customSystemPrompt: string;
  updatedAt: number;
}

export interface AiConfig {
  /** OpenAI 兼容路由基地址（如 http://127.0.0.1:11434/v1 或自定义 API 路由） */
  apiBaseUrl: string;
  /** API Key（本地模型可留空） */
  apiKey: string;
  /** 当前选择的模型 ID */
  selectedModel: string;
  /** 根据路由动态拉取到的可选模型列表 */
  availableModels: string[];
  /** 采样温度 */
  temperature: number;
  /** 附带给 AI 的最大参考页数 */
  maxContextPages: number;
  /** 自动结合资料库检索结果回答 */
  useLibraryContext: boolean;
  /** RAG 知识库范围：'active' 当前资料库 / 'all' 全部资料库 / 'off' 关闭 */
  ragScope?: RagScope;
  /** 启用模型自主多轮检索（Agentic RAG：模型可主动搜索全库与精读指定页，不支持工具调用的模型自动平滑降级） */
  ragAgenticMode?: boolean;
  /** 附带当前正在阅读的页面文本 */
  includeCurrentPage: boolean;
  /** 回答风格预设 */
  presetMode: AiPresetMode;
  /** 自定义系统提示词 */
  customSystemPrompt: string;
}

export interface AiCitation {
  docId: string;
  docName: string;
  pageNumber: number;
}

export interface AiImageAttachment {
  id: string;
  name: string;
  dataUrl: string;
}

export interface AiPageAttachment {
  id: string;
  docId: string;
  docName: string;
  pageNumber: number;
  pageTitle?: string;
  format: DocumentFormat;
  text: string;
  /** 可选：该页渲染截图或内嵌图片（供支持视觉/多模态的模型直接看图） */
  imageDataUrl?: string;
  /** 是否在发送时一并附带该页图片（默认开启；纯文本模型可勾选关闭） */
  includeImage: boolean;
}

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  model?: string;
  citations?: AiCitation[];
  /** RAG 知识库检索轨迹与召回来源（用于前端可折叠展示检索溯源） */
  ragTrace?: RagTraceStep[];
  ragSources?: RagRetrievedSource[];
  images?: AiImageAttachment[];
  attachedPages?: Array<{
    docId: string;
    docName: string;
    pageNumber: number;
    hasImage?: boolean;
  }>;
  error?: boolean;
}

export type ResultViewMode = 'thumb' | 'large' | 'compact';

export interface WorkspaceSessionState {
  activeLibraryId: string;
  /** 'active' 表示当前资料库，'all' 表示全部资料库，或具体 libraryId */
  searchTargetLibraryId: string;
  searchMode: SearchMode;
  examFilter: ExamFilterMode;
  sortMode: SearchSortMode;
  lastQuery: string;
  primaryDocId: string | null;
  primaryPageNumber: number;
  aiPanelOpen: boolean;
  aiPanelWide: boolean;
  /** 可拖拽分栏持久化尺寸与折叠状态 */
  leftPaneWidth?: number;
  leftPaneCollapsed?: boolean;
  middlePaneWidth?: number;
  dualPaneRatio?: number;
  resultViewMode?: ResultViewMode;
  readerScrollMode?: 'continuous' | 'single';
  aiPanelWidth?: number;
  aiPanelHeight?: number;
}

export type ImageEnhancePreset = 'natural' | 'scan-white' | 'strong-deblur';

export interface ImageEnhanceConfig {
  /** 总开关：是否启用照片与扫描件画质增强 */
  enabled: boolean;
  /** 畸变纠正：自动透视梯形校正 + 微小倾角拉直 */
  perspectiveAndDeskew: boolean;
  /** 去模糊：多尺度边缘反锐化掩膜与防噪文字清晰化 */
  deblur: boolean;
  /** 去阴影与对比度均衡（消除暗角/光照不均） */
  illuminationAndContrast: boolean;
  /** 增强风格预设 */
  preset: ImageEnhancePreset;
  /** 导入照片新建文档时默认自动应用增强 */
  autoApplyOnPhotoImport: boolean;
  /** 在右侧阅读器浏览扫描 PDF 页 / 照片页时自动应用画质增强显示 */
  autoApplyInReader: boolean;
}

export interface AppSettings {
  ocrEnabled: boolean;
  cacheBlobsForOfflineRestart: boolean;
  theme: 'light' | 'dark';
  defaultSearchMode: SearchMode;
  imageEnhance: ImageEnhanceConfig;
  ai: AiConfig;
  /** 多套已保存的模型路由与 API 配置方案 */
  aiProfiles: AiProviderProfile[];
  /** 当前激活的模型配置方案 ID */
  activeAiProfileId: string;
}
