import type { AiContextPage } from '../ai/aiService';
import { buildFileTree, type TreeNode } from '../core/fileTree';
import { enhanceCanvas, enhanceImageDataUrl } from '../core/imageEnhance';
import { findAllOccurrences } from '../core/searchEngine';
import {
  DEFAULT_LIBRARY_ID,
  type DocumentFormat,
  type DocumentRecord,
  type ExamFilterMode,
  type MatchOccurrence,
  type PageExamTag,
  type PageIndexRecord,
  type PageSearchHit,
  type ResultViewMode,
  type SearchMode,
  type SearchResultSummary,
  type SearchSortMode,
} from '../core/types';
import {
  highlightTermsInRichContainer,
  isSupportedDocumentFile,
  SUPPORTED_FILE_ACCEPT,
} from '../docs/officeParser';
import { checkOfflineOcrPack } from '../ocr/ocrService';
import { AiCornerWidget } from './aiWidget';
import { renderCustomPhotoDocModal } from './customDocModal';
import type { FilePickerWindow, IncomingPdfFile } from './fsTypes';
import type { LibraryManager, SelfCheckItem } from './libraryManager';
import { renderLibraryFormModal, renderMoveDocsModal } from './libraryModal';
import { buildLibraryPageAttachment } from './pagePickerModal';
import { renderSettingsModal } from './settingsModal';

interface ReaderState {
  docId: string | null;
  pageNumber: number;
  zoom: number;
  fitMode: 'manual' | 'fit-width';
  occurrences: MatchOccurrence[];
  activeMatchIndex: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderFormatBadge(format: DocumentFormat | undefined): string {
  const fmt = format ?? 'pdf';
  if (fmt === 'images') {
    return '<span class="badge badge-fmt-img">照片集</span>';
  }
  if (fmt === 'pptx' || fmt === 'ppt') {
    return `<span class="badge badge-fmt-ppt">${fmt.toUpperCase()}</span>`;
  }
  if (fmt === 'docx' || fmt === 'doc') {
    return `<span class="badge badge-fmt-doc">${fmt.toUpperCase()}</span>`;
  }
  if (fmt === 'text') {
    return '<span class="badge badge-fmt-txt">TXT/MD</span>';
  }
  return '<span class="badge badge-fmt-pdf">PDF</span>';
}

function renderExamTagBadge(tag: PageExamTag): string {
  if (tag === 'example') {
    return '<span class="badge badge-example">📐 例题</span>';
  }
  if (tag === 'calculation') {
    return '<span class="badge badge-calc">🧮 计算</span>';
  }
  if (tag === 'short-answer') {
    return '<span class="badge badge-short">📝 简答要点</span>';
  }
  return '<span class="badge badge-formula">∑ 公式</span>';
}

export class UiController {
  private leftTab: 'tree' | 'bookmarks' = 'tree';
  private scopedDocIds = new Set<string>();
  private collapsedFolders = new Set<string>();
  private collapsedResultGroups = new Set<string>();

  private currentQuery = '';
  private searchMode: SearchMode = 'hybrid';
  private examFilter: ExamFilterMode = 'all';
  private sortMode: SearchSortMode = 'relevance';
  private searchTargetLibraryId = 'active';

  private lastSearchResult: SearchResultSummary | null = null;
  private savedResultsScrollTop = 0;

  private dualPaneEnabled = false;
  private leftPaneWidth = 270;
  private leftPaneCollapsed = false;
  private middlePaneWidth = 360;
  private dualPaneRatio = 50;
  private resultViewMode: ResultViewMode = 'thumb';
  private readerScrollMode: 'continuous' | 'single' = 'continuous';
  private draggedDocId: string | null = null;
  private hoverPreviewTimer: number | null = null;
  private hoverPreviewKey = '';
  private pageObserverPrimary: IntersectionObserver | null = null;
  private pageObserverSecondary: IntersectionObserver | null = null;
  private renderedStageMeta: Record<
    'primary' | 'secondary',
    { docId: string | null; mode: 'continuous' | 'single'; zoomKey: string }
  > = {
    primary: { docId: null, mode: 'continuous', zoomKey: '' },
    secondary: { docId: null, mode: 'continuous', zoomKey: '' },
  };

  private primaryReader: ReaderState = {
    docId: null,
    pageNumber: 1,
    zoom: 1.25,
    fitMode: 'fit-width',
    occurrences: [],
    activeMatchIndex: 0,
  };

  private secondaryReader: ReaderState = {
    docId: null,
    pageNumber: 1,
    zoom: 1.1,
    fitMode: 'fit-width',
    occurrences: [],
    activeMatchIndex: 0,
  };

  private toastMessage = '';
  private toastTimer: number | null = null;
  private thumbObserver: IntersectionObserver | null = null;
  private renderSeqPrimary = 0;
  private renderSeqSecondary = 0;
  private enhancedPhotoCache = new Map<string, string>();

  private root!: HTMLElement;
  private aiWidget!: AiCornerWidget;

  constructor(private readonly library: LibraryManager) {}

  async mount(container: HTMLElement): Promise<void> {
    this.root = container;
    this.renderShell();
    this.bindGlobalEvents();

    this.aiWidget = new AiCornerWidget(this.library, {
      getContextPagesForPrompt: (prompt) => this.collectAiContextPages(prompt),
      getCurrentQuery: () => this.currentQuery,
      getCurrentOpenPageInfo: () => {
        if (!this.primaryReader.docId) {
          return null;
        }
        const doc = this.library.getDocById(this.primaryReader.docId);
        if (!doc) {
          return null;
        }
        return {
          docId: doc.docId,
          docName: doc.name,
          pageNumber: this.primaryReader.pageNumber,
        };
      },
      getCurrentPdfCanvas: () => {
        if (!this.primaryReader.docId) {
          return null;
        }
        const doc = this.library.getDocById(this.primaryReader.docId);
        if (!doc || (doc.format ?? 'pdf') !== 'pdf') {
          return null;
        }
        const exactCanvas = this.root.querySelector<HTMLCanvasElement>(
          `[data-canvas="primary"][data-page="${this.primaryReader.pageNumber}"]`,
        );
        const fallbackCanvas =
          this.root.querySelector<HTMLCanvasElement>('[data-canvas="primary"]');
        const canvas = exactCanvas ?? fallbackCanvas;
        if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
          return null;
        }
        return {
          canvas,
          label: `${doc.name.replace(/\.pdf$/i, '')}-P${this.primaryReader.pageNumber}`,
        };
      },
      onJumpToCitation: (docId, pageNumber) => {
        this.openPageInReader('primary', docId, pageNumber);
        this.setMobilePane('reader');
      },
      onOpenAiSettings: () => {
        void this.openSettingsModal('ai');
      },
      onToast: (msg) => {
        this.showToast(msg);
      },
    });

    this.library.subscribe(() => {
      this.syncProgressBar();
      this.syncTheme();
      this.renderLibraryControls();
      this.renderLeftPane();
      this.renderStatusBanners();
      this.renderHistoryChips();
      this.syncOcrToggle();
      this.aiWidget.syncFromState();
      if (this.currentQuery.trim() || this.examFilter !== 'all') {
        this.runSearch(this.currentQuery, false);
      } else {
        this.renderResultsPane();
      }
    });

    await this.library.restoreFromStorage();

    // 恢复上次关闭前的工作区会话状态
    const s = this.library.sessionState;
    this.searchMode = s.searchMode;
    this.examFilter = s.examFilter;
    this.sortMode = s.sortMode;
    this.searchTargetLibraryId = s.searchTargetLibraryId || 'active';
    this.currentQuery = s.lastQuery || '';
    this.leftPaneWidth = s.leftPaneWidth ?? 270;
    this.leftPaneCollapsed = s.leftPaneCollapsed ?? false;
    this.middlePaneWidth = s.middlePaneWidth ?? 360;
    this.dualPaneRatio = s.dualPaneRatio ?? 50;
    this.resultViewMode = s.resultViewMode ?? 'thumb';
    this.readerScrollMode = s.readerScrollMode ?? 'continuous';
    this.applyPaneLayoutSizes();

    this.syncTheme();
    this.syncSearchControlsUi();
    this.renderLibraryControls();
    this.renderStatusBanners();
    this.renderLeftPane();
    this.renderHistoryChips();

    const searchInput = this.qs<HTMLInputElement>('#search-input');
    searchInput.value = this.currentQuery;

    if (this.currentQuery.trim() || this.examFilter !== 'all') {
      this.runSearch(this.currentQuery, false);
    } else {
      this.renderResultsPane();
    }

    // 自动恢复上次打开的文档页（若存在且就绪）
    if (s.primaryDocId && this.library.getDocById(s.primaryDocId)) {
      this.openPageInReader('primary', s.primaryDocId, s.primaryPageNumber || 1);
    } else {
      this.renderReaderPane('primary');
    }

    this.aiWidget.mount(this.qs<HTMLElement>('#ai-widget-root'));
  }

  private renderShell(): void {
    const isFileProtocol = window.location.protocol === 'file:';
    const isDesktopApp = window.location.protocol === 'app:';

    this.root.innerHTML = `
      <header class="topbar">
        <div class="brand-group">
          <button
            id="btn-toggle-left-pane"
            class="btn btn-sm"
            type="button"
            title="收起或展开左侧资料库面板 (Ctrl+B)"
          >◧ 收起资料库</button>
          <h1 class="brand-title">中文离线 PDF 检索工具</h1>
          <span id="offline-badge" class="offline-badge ${isFileProtocol ? 'warn' : ''}">
            ${
              isFileProtocol
                ? 'file:// 受限模式'
                : isDesktopApp
                  ? '离线桌面版 · 数据本地持久保存'
                  : '本地持久化 · 关闭不丢数据'
            }
          </span>
        </div>
        <div class="topbar-actions">
          <button id="btn-import-files" class="btn btn-primary" type="button" title="支持 PDF / PPTX / DOCX / PPT / DOC / MD / TXT">导入文档</button>
          <button id="btn-import-folder" class="btn" type="button">导入文件夹</button>
          <button id="btn-new-photo-doc" class="btn" type="button" title="在当前资料库中导入多张照片新建文档，自动离线 OCR 并支持语句与语义搜索">📷 照片建文档</button>
          <button id="btn-dual-pane" class="btn" type="button" title="开启或关闭双栏对照阅读">双栏对照</button>
          <button id="btn-self-check" class="btn" type="button">考前自检</button>
          <button id="btn-settings" class="btn" type="button" title="配置 AI 路由/模型与本地存储">⚙️ 设置</button>
          <button id="btn-shortcuts" class="btn" type="button" title="快捷键帮助 (?)">快捷键</button>
          <button id="btn-theme" class="btn" type="button">切换深色</button>
        </div>
      </header>

      <input id="file-input" class="sr-only" type="file" multiple accept="${SUPPORTED_FILE_ACCEPT}" />
      <input id="folder-input" class="sr-only" type="file" webkitdirectory multiple />
      <input id="reverify-input" class="sr-only" type="file" multiple accept="${SUPPORTED_FILE_ACCEPT}" />

      <div id="file-protocol-banner" class="banner banner-danger ${isFileProtocol ? '' : 'hidden'}">
        <span>
          <strong>检测到通过 file:// 直接打开：</strong>浏览器会阻止 PDF.js Worker、中文 CMap 加载与 IndexedDB 持久化。请关闭此页并双击发行包中的 <code>启动离线检索.bat</code>（Windows）或运行 <code>./start.sh</code>（Linux/macOS）。
        </span>
      </div>

      <div id="reauth-banner" class="banner banner-warning hidden">
        <span id="reauth-banner-text"></span>
        <div class="banner-actions">
          <button id="btn-reauth-handles" class="btn btn-sm btn-primary" type="button">一键重新授权原文件</button>
          <button id="btn-reverify-files" class="btn btn-sm" type="button">重选原文件核验并恢复</button>
        </div>
      </div>

      <div id="toast-banner" class="banner banner-info hidden">
        <span id="toast-text"></span>
        <button id="btn-close-toast" class="btn btn-sm btn-ghost" type="button">关闭</button>
      </div>

      <div id="progress-bar-wrap" class="progress-bar-wrap hidden">
        <span id="progress-text">正在建立索引…</span>
        <div class="progress-track">
          <div id="progress-fill" class="progress-fill" style="width: 0%"></div>
        </div>
        <span id="progress-percent">0%</span>
      </div>

      <nav id="mobile-nav" class="banner hidden" aria-label="移动端视图切换">
        <div class="tab-bar">
          <button class="tab-btn" data-mobile-pane="tree" type="button">资料库</button>
          <button class="tab-btn active" data-mobile-pane="results" type="button">检索结果</button>
          <button class="tab-btn" data-mobile-pane="reader" type="button">原页阅读</button>
        </div>
      </nav>

      <main class="workspace">
        <!-- 左栏：多资料库切换、文件树与收藏 -->
        <aside id="pane-tree" class="pane">
          <div class="library-switcher-box">
            <div class="library-switcher-top">
              <span id="active-lib-dot" class="lib-color-dot"></span>
              <select id="active-library-select" class="library-select" aria-label="切换当前资料库"></select>
              <button
                id="btn-collapse-left-inline"
                class="btn btn-sm btn-ghost"
                type="button"
                title="收起左侧资料库 (Ctrl+B)"
              >«</button>
            </div>
            <div class="library-switcher-actions">
              <button id="btn-new-library" class="btn btn-sm" type="button">+ 新建资料库</button>
              <button id="btn-manage-library" class="btn btn-sm btn-ghost" type="button">管理本库</button>
              <button id="btn-clear-library" class="btn btn-sm btn-ghost btn-danger-text" type="button" title="清空全部本地数据">清空全部</button>
            </div>
          </div>

          <div class="pane-header">
            <div class="tab-bar" role="tablist">
              <button id="tab-tree" class="tab-btn active" type="button">文件树</button>
              <button id="tab-bookmarks" class="tab-btn" type="button">收藏 (0)</button>
            </div>
            <button id="btn-reverify-inline" class="btn btn-sm btn-ghost" type="button" title="重选文件核验是否更改">核验更新</button>
          </div>
          <div id="library-stats" class="library-stats"></div>
          <div id="scope-bar" class="scope-bar">
            <span id="scope-label">搜索范围：本库全部</span>
            <div id="scope-actions" class="scope-actions">
              <button id="btn-scope-all" class="btn btn-sm btn-ghost" type="button">取消勾选</button>
            </div>
          </div>
          <div id="left-content" class="tree-scroll"></div>
          <div id="error-report-box" class="error-report-box hidden"></div>
        </aside>

        <div
          id="resizer-left"
          class="pane-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调节左栏宽度"
          title="拖动调节资料库宽度（双击恢复默认）"
        ></div>

        <!-- 中栏：多库目标搜索、语义/例题检索与可折叠分组结果 -->
        <section id="pane-results" class="pane mobile-active">
          <div class="search-box-area">
            <div class="search-target-row">
              <label class="search-target-label" for="search-target-select">目标库：</label>
              <select id="search-target-select" class="search-target-select" aria-label="选择目标搜索资料库"></select>
              <div class="mode-pills" role="group" aria-label="搜索模式">
                <button type="button" class="mode-pill active" data-search-mode="hybrid" title="结合精确匹配与本地语义联想">语义混合</button>
                <button type="button" class="mode-pill" data-search-mode="exact" title="严格精确子串、AND/OR/排除语法">精确语法</button>
                <button type="button" class="mode-pill" data-search-mode="semantic" title="适合整段粘贴简答/计算题干">语义联想</button>
              </div>
            </div>

            <form id="search-form" class="search-input-row">
              <input
                id="search-input"
                class="search-input"
                type="search"
                autocomplete="off"
                placeholder="搜关键词，或直接粘贴简答题/计算题题干（如：自由空间路径损耗怎么算）"
                aria-label="关键词与语义检索"
              />
              <button id="btn-search-submit" class="btn btn-primary" type="submit">搜索</button>
              <button id="btn-search-clear" class="btn" type="button" title="清空关键词恢复浏览">清空</button>
            </form>

            <div class="exam-filter-row" role="group" aria-label="题型定向筛选">
              <button type="button" class="filter-chip active" data-exam-filter="all">全部页面</button>
              <button type="button" class="filter-chip" data-exam-filter="example-calc" title="强化检索含例题、已知/求/解及数值计算的页面">📐 例题/计算题</button>
              <button type="button" class="filter-chip" data-exam-filter="short-answer" title="强化检索概念定义、原理、优缺点、比较等简答要点页">📝 简答/概念</button>
              <button type="button" class="filter-chip" data-exam-filter="formula" title="筛选含公式推导与数学表达式页面">∑ 含公式</button>
            </div>

            <div id="semantic-insight-bar" class="semantic-insight-bar hidden"></div>

            <div class="search-options-row">
              <span id="active-scope-pill">范围：本库全部</span>
              <div style="display: inline-flex; align-items: center; gap: 6px;">
                <label class="checkbox-label" title="开启后检索结果包含离线 OCR 识别的扫描页">
                  <input id="toggle-ocr" type="checkbox" />
                  <span>离线 OCR</span>
                </label>
                <button
                  id="btn-run-batch-ocr"
                  class="btn btn-sm btn-ghost"
                  type="button"
                  title="使用内置离线中英文模型识别当前库中的无文字扫描页"
                >识别扫描页</button>
              </div>
            </div>
            <div id="history-row" class="history-row hidden"></div>
          </div>

          <div id="results-summary" class="results-summary">
            <span id="results-summary-text">导入 PDF 后即可检索</span>
            <div id="results-toolbar" class="results-toolbar hidden">
              <select id="results-view-select" class="sort-select" aria-label="卡片视图" title="切换结果卡片预览样式">
                <option value="thumb">缩略图</option>
                <option value="large">大图预览</option>
                <option value="compact">纯文字</option>
              </select>
              <select id="results-sort-select" class="sort-select" aria-label="结果排序">
                <option value="relevance">相关度优先</option>
                <option value="exam-first">例题/计算优先</option>
                <option value="doc-order">按文档页码</option>
              </select>
              <button id="btn-expand-all-groups" class="btn btn-sm btn-ghost" type="button" title="展开全部文档分组">全展开</button>
              <button id="btn-collapse-all-groups" class="btn btn-sm btn-ghost" type="button" title="折叠全部文档分组">全折叠</button>
            </div>
          </div>

          <div id="results-list" class="results-scroll"></div>
        </section>

        <div
          id="resizer-middle"
          class="pane-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调节检索结果栏宽度"
          title="拖动调节结果栏宽度（双击恢复默认）"
        ></div>

        <!-- 右栏：原页阅读器（支持双栏对照） -->
        <section id="pane-reader" class="pane">
          <div id="reader-panes-grid" class="reader-panes-grid">
            <div id="reader-col-primary" class="reader-column"></div>
            <div
              id="resizer-dual"
              class="pane-resizer pane-resizer-dual hidden"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调节双栏阅读比例"
              title="拖动调节双栏比例（双击恢复 50/50）"
            ></div>
            <div id="reader-col-secondary" class="reader-column hidden"></div>
          </div>
        </section>
      </main>

      <div id="thumb-hover-preview" class="thumb-hover-preview hidden"></div>
      <div id="reader-selection-popover" class="reader-selection-popover hidden"></div>
      <div id="doc-context-menu" class="doc-context-menu hidden" role="menu"></div>
      <div id="ai-widget-root" class="ai-widget-root"></div>
      <div id="modal-root"></div>
      <div id="drop-overlay" class="drop-overlay hidden">松开鼠标导入文档（支持 PDF / PPTX / DOCX / TXT / MD）</div>
    `;

    this.setupThumbnailObserver();
  }

  private setupThumbnailObserver(): void {
    const resultsScroll = this.qs<HTMLElement>('#results-list');
    this.thumbObserver?.disconnect();
    this.thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }
          const box = entry.target as HTMLElement;
          if (box.dataset.loaded === '1') {
            continue;
          }
          box.dataset.loaded = '1';
          this.thumbObserver?.unobserve(box);

          const docId = box.dataset.docId;
          const pageNum = Number(box.dataset.page);
          if (docId && Number.isFinite(pageNum) && pageNum >= 1) {
            void this.loadThumbnailIntoBox(box, docId, pageNum);
          }
        }
      },
      { root: resultsScroll, rootMargin: '160px' },
    );
  }

  private async loadThumbnailIntoBox(
    box: HTMLElement,
    docId: string,
    pageNum: number,
  ): Promise<void> {
    const doc = this.library.getDocById(docId);
    const fmt = doc?.format ?? 'pdf';
    if (fmt === 'images') {
      const pageRec = this.library.getPageRecord(docId, pageNum);
      if (pageRec?.imageDataUrl) {
        box.innerHTML = '';
        const img = document.createElement('img');
        img.src = pageRec.imageDataUrl;
        img.alt = `第 ${pageNum} 页照片缩略图`;
        box.appendChild(img);
      } else {
        box.textContent = '无图片';
      }
      return;
    }

    if (fmt !== 'pdf') {
      const pageRec = this.library.getPageRecord(docId, pageNum);
      const titleText = pageRec?.pageTitle ?? `第 ${pageNum} 页`;
      const excerpt = (pageRec?.displayText ?? '').slice(0, 72);
      box.classList.add('thumb-box-office');
      box.innerHTML = `
        <div class="thumb-office-head">${renderFormatBadge(fmt)} <span>P${pageNum}</span></div>
        <div class="thumb-office-title">${escapeHtml(titleText)}</div>
        <div class="thumb-office-excerpt">${escapeHtml(excerpt)}</div>
      `;
      return;
    }

    try {
      const targetW = box.classList.contains('thumb-box-large') ? 560 : 320;
      const dataUrl = await this.library.pdfService.renderThumbnailDataUrl(docId, pageNum, targetW);
      if (!dataUrl) {
        box.textContent = '需重新授权';
        return;
      }
      box.innerHTML = '';
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = `第 ${pageNum} 页缩略图`;
      box.appendChild(img);
    } catch {
      box.textContent = '缩略图失败';
    }
  }

  private scheduleThumbHoverPreview(
    anchorEl: HTMLElement,
    docId: string,
    docName: string,
    pageNum: number,
  ): void {
    this.cancelThumbHoverPreview();
    const key = `${docId}#${pageNum}`;
    this.hoverPreviewKey = key;
    this.hoverPreviewTimer = window.setTimeout(() => {
      void this.showThumbHoverPreview(anchorEl, docId, docName, pageNum, key);
    }, 220);
  }

  private async showThumbHoverPreview(
    anchorEl: HTMLElement,
    docId: string,
    docName: string,
    pageNum: number,
    key: string,
  ): Promise<void> {
    const popup = this.qs<HTMLElement>('#thumb-hover-preview');
    const doc = this.library.getDocById(docId);
    const fmt = doc?.format ?? 'pdf';
    if (fmt === 'images') {
      const pageRec = this.library.getPageRecord(docId, pageNum);
      if (!pageRec?.imageDataUrl) {
        return;
      }
      const rect = anchorEl.getBoundingClientRect();
      const popupW = Math.min(480, Math.max(320, window.innerWidth * 0.36));
      let left = rect.right + 14;
      if (left + popupW > window.innerWidth - 12) {
        left = Math.max(12, rect.left - popupW - 14);
      }
      const top = Math.max(54, Math.min(window.innerHeight - 360, rect.top - 24));
      popup.style.width = `${Math.round(popupW)}px`;
      popup.style.left = `${Math.round(left)}px`;
      popup.style.top = `${Math.round(top)}px`;
      popup.innerHTML = `
        <div class="thumb-hover-header">${escapeHtml(docName)} · 第 ${pageNum} 页（照片高清预览）</div>
        <img class="thumb-hover-img" src="${pageRec.imageDataUrl}" alt="${escapeHtml(docName)} 第 ${pageNum} 页" />
      `;
      popup.classList.remove('hidden');
      return;
    }

    if (fmt !== 'pdf') {
      const pageRec = this.library.getPageRecord(docId, pageNum);
      if (!pageRec) {
        return;
      }
      const rect = anchorEl.getBoundingClientRect();
      const popupW = Math.min(460, Math.max(320, window.innerWidth * 0.34));
      let left = rect.right + 14;
      if (left + popupW > window.innerWidth - 12) {
        left = Math.max(12, rect.left - popupW - 14);
      }
      const top = Math.max(54, Math.min(window.innerHeight - 360, rect.top - 24));
      popup.style.width = `${Math.round(popupW)}px`;
      popup.style.left = `${Math.round(left)}px`;
      popup.style.top = `${Math.round(top)}px`;
      popup.innerHTML = `
        <div class="thumb-hover-header">${escapeHtml(docName)} · 第 ${pageNum} 页（内容预览）</div>
        <div class="thumb-hover-rich">${pageRec.richHtml ?? escapeHtml(pageRec.displayText.slice(0, 600))}</div>
      `;
      popup.classList.remove('hidden');
      return;
    }

    const rect = anchorEl.getBoundingClientRect();
    const popupW = Math.min(480, Math.max(320, window.innerWidth * 0.36));
    let left = rect.right + 14;
    if (left + popupW > window.innerWidth - 12) {
      left = Math.max(12, rect.left - popupW - 14);
    }
    const top = Math.max(54, Math.min(window.innerHeight - 360, rect.top - 24));

    popup.style.width = `${Math.round(popupW)}px`;
    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;
    popup.innerHTML = `
      <div class="thumb-hover-header">${escapeHtml(docName)} · 第 ${pageNum} 页（高清预览）</div>
      <div class="thumb-hover-loading">正在渲染高清预览…</div>
    `;
    popup.classList.remove('hidden');

    const dataUrl = await this.library.pdfService.renderThumbnailDataUrl(docId, pageNum, 720);
    if (this.hoverPreviewKey !== key) {
      return;
    }
    if (!dataUrl) {
      popup.classList.add('hidden');
      return;
    }
    popup.innerHTML = `
      <div class="thumb-hover-header">${escapeHtml(docName)} · 第 ${pageNum} 页（点击卡片跳转原页）</div>
      <img class="thumb-hover-img" src="${dataUrl}" alt="${escapeHtml(docName)} 第 ${pageNum} 页高清预览" />
    `;
  }

  private cancelThumbHoverPreview(): void {
    if (this.hoverPreviewTimer !== null) {
      window.clearTimeout(this.hoverPreviewTimer);
      this.hoverPreviewTimer = null;
    }
    this.hoverPreviewKey = '';
    const popup = this.root.querySelector<HTMLElement>('#thumb-hover-preview');
    popup?.classList.add('hidden');
  }

  private bindGlobalEvents(): void {
    const fileInput = this.qs<HTMLInputElement>('#file-input');
    const folderInput = this.qs<HTMLInputElement>('#folder-input');
    const reverifyInput = this.qs<HTMLInputElement>('#reverify-input');

    this.qs('#btn-toggle-left-pane').addEventListener('click', () => {
      this.toggleLeftPane();
    });

    this.qs('#btn-collapse-left-inline').addEventListener('click', () => {
      this.toggleLeftPane(true);
    });

    this.qs('#btn-import-files').addEventListener('click', () => {
      void this.handlePickFiles();
    });

    this.qs('#btn-import-folder').addEventListener('click', () => {
      void this.handlePickFolder();
    });

    this.qs('#btn-new-photo-doc').addEventListener('click', () => {
      void renderCustomPhotoDocModal(this.qs('#modal-root'), this.library, null, {
        onClose: () => this.closeModal(),
        onCreated: (doc, msg) => {
          this.closeModal();
          this.showToast(msg);
          this.openPageInReader('primary', doc.docId, 1, []);
          this.setMobilePane('reader');
        },
      });
    });

    this.qs('#btn-reverify-files').addEventListener('click', () => {
      reverifyInput.value = '';
      reverifyInput.click();
    });

    this.qs('#btn-reverify-inline').addEventListener('click', () => {
      reverifyInput.value = '';
      reverifyInput.click();
    });

    this.qs('#btn-reauth-handles').addEventListener('click', () => {
      void this.handleReauthorizeHandles();
    });

    fileInput.addEventListener('change', () => {
      const files = fileInput.files;
      if (files && files.length > 0) {
        void this.importFromFileList(files, 'import');
      }
      fileInput.value = '';
    });

    folderInput.addEventListener('change', () => {
      const files = folderInput.files;
      if (files && files.length > 0) {
        void this.importFromFileList(files, 'import');
      }
      folderInput.value = '';
    });

    reverifyInput.addEventListener('change', () => {
      const files = reverifyInput.files;
      if (files && files.length > 0) {
        void this.importFromFileList(files, 'reverify');
      }
      reverifyInput.value = '';
    });

    this.qs('#btn-dual-pane').addEventListener('click', () => {
      this.toggleDualPane();
    });

    this.qs('#btn-self-check').addEventListener('click', () => {
      void this.openSelfCheckModal();
    });

    this.qs('#btn-settings').addEventListener('click', () => {
      void this.openSettingsModal('ai');
    });

    this.qs('#btn-shortcuts').addEventListener('click', () => {
      this.openShortcutsModal();
    });

    this.qs('#btn-theme').addEventListener('click', () => {
      const next = this.library.settings.theme === 'dark' ? 'light' : 'dark';
      void this.library.updateSettings({ theme: next });
    });

    this.qs('#btn-clear-library').addEventListener('click', () => {
      this.openClearConfirmModal();
    });

    this.qs('#btn-close-toast').addEventListener('click', () => {
      this.hideToast();
    });

    // 多资料库切换与管理
    this.qs<HTMLSelectElement>('#active-library-select').addEventListener('change', (e) => {
      const targetId = (e.target as HTMLSelectElement).value;
      if (targetId) {
        this.scopedDocIds.clear();
        void this.library.setActiveLibrary(targetId);
      }
    });

    this.qs('#btn-new-library').addEventListener('click', () => {
      renderLibraryFormModal(this.qs('#modal-root'), this.library, null, {
        onClose: () => this.closeModal(),
        onChanged: (msg) => {
          this.scopedDocIds.clear();
          this.showToast(msg);
        },
      });
    });

    this.qs('#btn-manage-library').addEventListener('click', () => {
      renderLibraryFormModal(
        this.qs('#modal-root'),
        this.library,
        this.library.getActiveLibrary(),
        {
          onClose: () => this.closeModal(),
          onChanged: (msg) => {
            this.scopedDocIds.clear();
            this.showToast(msg);
          },
        },
      );
    });

    // 目标搜索资料库切换
    this.qs<HTMLSelectElement>('#search-target-select').addEventListener('change', (e) => {
      this.searchTargetLibraryId = (e.target as HTMLSelectElement).value || 'active';
      void this.library.updateSessionState({ searchTargetLibraryId: this.searchTargetLibraryId });
      this.updateScopeLabels();
      if (this.currentQuery.trim() || this.examFilter !== 'all') {
        this.runSearch(this.currentQuery, false);
      }
    });

    // 搜索模式切换（语义混合 / 精确语法 / 语义联想）
    this.root.querySelectorAll<HTMLButtonElement>('[data-search-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.searchMode as SearchMode | undefined;
        if (!mode || mode === this.searchMode) {
          return;
        }
        this.searchMode = mode;
        void this.library.updateSessionState({ searchMode: mode });
        this.syncSearchControlsUi();
        if (this.currentQuery.trim() || this.examFilter !== 'all') {
          this.runSearch(this.currentQuery, false);
        }
      });
    });

    // 考题类型筛选（全部 / 例题计算题 / 简答概念 / 含公式）
    this.root.querySelectorAll<HTMLButtonElement>('[data-exam-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const filter = btn.dataset.examFilter as ExamFilterMode | undefined;
        if (!filter || filter === this.examFilter) {
          return;
        }
        this.examFilter = filter;
        void this.library.updateSessionState({ examFilter: filter });
        this.syncSearchControlsUi();
        this.runSearch(this.currentQuery, false);
      });
    });

    // 结果视图模式（缩略图 / 大图预览 / 纯文字）与排序
    this.qs<HTMLSelectElement>('#results-view-select').addEventListener('change', (e) => {
      const view = (e.target as HTMLSelectElement).value as ResultViewMode;
      this.resultViewMode = view;
      void this.library.updateSessionState({ resultViewMode: view });
      this.cancelThumbHoverPreview();
      this.renderResultsPane();
    });

    // 结果排序与一键折叠/展开
    this.qs<HTMLSelectElement>('#results-sort-select').addEventListener('change', (e) => {
      const sort = (e.target as HTMLSelectElement).value as SearchSortMode;
      this.sortMode = sort;
      void this.library.updateSessionState({ sortMode: sort });
      if (this.currentQuery.trim() || this.examFilter !== 'all') {
        this.runSearch(this.currentQuery, false);
      }
    });

    this.qs('#btn-expand-all-groups').addEventListener('click', () => {
      this.collapsedResultGroups.clear();
      this.renderResultsPane();
    });

    this.qs('#btn-collapse-all-groups').addEventListener('click', () => {
      if (this.lastSearchResult) {
        for (const g of this.lastSearchResult.groups) {
          this.collapsedResultGroups.add(g.docId);
        }
        this.renderResultsPane();
      }
    });

    this.qs('#tab-tree').addEventListener('click', () => {
      this.leftTab = 'tree';
      this.renderLeftPane();
    });

    this.qs('#tab-bookmarks').addEventListener('click', () => {
      this.leftTab = 'bookmarks';
      this.renderLeftPane();
    });

    this.qs('#btn-scope-all').addEventListener('click', () => {
      this.scopedDocIds.clear();
      this.renderLeftPane();
      if (this.currentQuery.trim() || this.examFilter !== 'all') {
        this.runSearch(this.currentQuery, false);
      } else {
        this.updateScopeLabels();
      }
    });

    // 搜索表单
    const searchForm = this.qs<HTMLFormElement>('#search-form');
    const searchInput = this.qs<HTMLInputElement>('#search-input');

    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.runSearch(searchInput.value, true);
    });

    let debounceId: number | null = null;
    searchInput.addEventListener('input', () => {
      if (debounceId !== null) {
        window.clearTimeout(debounceId);
      }
      debounceId = window.setTimeout(() => {
        this.runSearch(searchInput.value, false);
      }, 150);
    });

    this.qs('#btn-search-clear').addEventListener('click', () => {
      this.clearSearch();
    });

    // OCR 开关与批量离线 OCR 识别
    const ocrToggle = this.qs<HTMLInputElement>('#toggle-ocr');
    ocrToggle.addEventListener('change', () => {
      void this.handleToggleOcr(ocrToggle.checked);
    });

    this.qs('#btn-run-batch-ocr').addEventListener('click', () => {
      void this.handleRunBatchOcr();
    });

    // 记录结果列表滚动位置以便返回后恢复
    const resultsList = this.qs<HTMLElement>('#results-list');
    resultsList.addEventListener('scroll', () => {
      this.savedResultsScrollTop = resultsList.scrollTop;
      this.cancelThumbHoverPreview();
    });

    // 移动端导航切换
    this.root.querySelectorAll<HTMLButtonElement>('[data-mobile-pane]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.mobilePane as 'tree' | 'results' | 'reader' | undefined;
        if (target) {
          this.setMobilePane(target);
        }
      });
    });

    // 窗口拖拽导入 PDF（若拖到右下角辅助面板则留给面板接收图片）
    let dragCounter = 0;
    const dropOverlay = this.qs<HTMLElement>('#drop-overlay');
    const isInsideAiWidget = (target: EventTarget | null): boolean =>
      target instanceof Node && this.qs('#ai-widget-root').contains(target);
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      if (this.draggedDocId || isInsideAiWidget(e.target)) {
        return;
      }
      dragCounter += 1;
      dropOverlay.classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) {
        dropOverlay.classList.add('hidden');
      }
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      dropOverlay.classList.add('hidden');
      if (this.draggedDocId || isInsideAiWidget(e.target)) {
        return;
      }
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        void this.importFromFileList(files, 'import');
      }
    });

    // 快捷键绑定
    window.addEventListener('keydown', (e) => {
      this.handleKeydown(e);
    });

    // 响应式移动端工具条可见性
    const syncMobileBar = (): void => {
      const mobileNav = this.qs<HTMLElement>('#mobile-nav');
      if (window.innerWidth <= 860) {
        mobileNav.classList.remove('hidden');
      } else {
        mobileNav.classList.add('hidden');
      }
    };
    syncMobileBar();
    window.addEventListener('resize', () => {
      syncMobileBar();
      this.applyPaneLayoutSizes();
    });

    this.setupPaneResizers();
    this.setupReaderTextSelectionPopover();
    this.setupDocContextMenuDismiss();
  }

  private setupDocContextMenuDismiss(): void {
    document.addEventListener('pointerdown', (e) => {
      const menu = this.root.querySelector<HTMLElement>('#doc-context-menu');
      if (!menu || menu.classList.contains('hidden')) {
        return;
      }
      const target = e.target as Node | null;
      if (target && menu.contains(target)) {
        return;
      }
      this.closeDocContextMenu();
    });
    window.addEventListener('resize', () => this.closeDocContextMenu());
    document.addEventListener(
      'scroll',
      () => {
        const menu = this.root.querySelector<HTMLElement>('#doc-context-menu');
        if (menu && !menu.classList.contains('hidden')) {
          this.closeDocContextMenu();
        }
      },
      true,
    );
  }

  private closeDocContextMenu(): void {
    const menu = this.root.querySelector<HTMLElement>('#doc-context-menu');
    if (menu) {
      menu.classList.add('hidden');
      menu.innerHTML = '';
    }
  }

  private openDocContextMenu(doc: DocumentRecord, clientX: number, clientY: number): void {
    const menu = this.qs<HTMLElement>('#doc-context-menu');
    const fmt = doc.format ?? 'pdf';
    const supportsEnhance = (fmt === 'pdf' || fmt === 'images') && doc.status !== 'error';
    const enhActive = this.isDocEnhanceEnabled(doc);
    const hasCustomOverride = doc.imageEnhanceEnabled !== undefined;
    const targetPageForAi =
      this.primaryReader.docId === doc.docId ? this.primaryReader.pageNumber : 1;

    const items: string[] = [
      `<div class="ctx-menu-header" title="${escapeHtml(doc.relativePath)}">${escapeHtml(doc.name)}</div>`,
    ];

    if (doc.status !== 'error') {
      items.push(
        `<button type="button" class="ctx-menu-item" data-ctx="open-primary">📖 在主阅读器打开</button>`,
        `<button type="button" class="ctx-menu-item" data-ctx="open-secondary">◫ 在右侧对照栏打开</button>`,
      );
    }

    if (supportsEnhance) {
      items.push('<div class="ctx-menu-sep"></div>');
      items.push(
        `<button type="button" class="ctx-menu-item ctx-menu-accent" data-ctx="toggle-enhance">${
          enhActive ? '↩ 关闭本文件画质增强' : '✨ 开启本文件画质增强（畸变纠正/去模糊）'
        }</button>`,
      );
      if (hasCustomOverride) {
        items.push(
          `<button type="button" class="ctx-menu-item" data-ctx="reset-enhance">🔄 恢复跟随全局画质设置</button>`,
        );
      }
      items.push(
        `<button type="button" class="ctx-menu-item" data-ctx="cfg-enhance">⚙️ 配置画质增强参数…</button>`,
        `<button type="button" class="ctx-menu-item" data-ctx="ocr-doc">🔍 对本文件执行离线 OCR 识别</button>`,
      );
    }

    if (fmt === 'images' && doc.status !== 'error') {
      items.push(
        `<button type="button" class="ctx-menu-item" data-ctx="append-photos">📷 向本文件追加照片…</button>`,
      );
    }

    if (doc.status !== 'error') {
      items.push(
        '<div class="ctx-menu-sep"></div>',
        `<button type="button" class="ctx-menu-item" data-ctx="attach-ai">📎 附加第 ${targetPageForAi} 页给右下角助教</button>`,
      );
    }

    items.push(
      '<div class="ctx-menu-sep"></div>',
      `<button type="button" class="ctx-menu-item" data-ctx="move-lib">📦 移动到其他资料库…</button>`,
    );
    if (doc.hasCachedBlob && doc.status !== 'error') {
      items.push(
        `<button type="button" class="ctx-menu-item" data-ctx="download">↓ 导出本地保存的副本</button>`,
      );
    }
    items.push(
      `<button type="button" class="ctx-menu-item ctx-menu-danger" data-ctx="delete">🗑 从资料库删除</button>`,
    );

    menu.innerHTML = items.join('');
    menu.classList.remove('hidden');

    const menuW = Math.max(220, menu.offsetWidth || 240);
    const menuH = Math.max(120, menu.offsetHeight || 260);
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, clientX));
    const top = Math.max(8, Math.min(window.innerHeight - menuH - 8, clientY));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    const act = (name: string): HTMLElement | null =>
      menu.querySelector<HTMLElement>(`[data-ctx="${name}"]`);

    act('open-primary')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      this.openPageInReader('primary', doc.docId, 1, []);
      this.setMobilePane('reader');
    });
    act('open-secondary')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      if (!this.dualPaneEnabled) {
        this.toggleDualPane();
      }
      this.openPageInReader('secondary', doc.docId, 1, []);
    });
    act('toggle-enhance')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      this.toggleDocImageEnhance(doc.docId);
    });
    act('reset-enhance')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      this.setDocImageEnhanceOverride(doc.docId, undefined);
    });
    act('cfg-enhance')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void this.openSettingsModal('enhance');
    });
    act('ocr-doc')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void this.library.runOcrOnSingleDocument(doc.docId).then((res) => {
        this.showToast(res.message);
        if (this.primaryReader.docId === doc.docId) {
          this.renderedStageMeta.primary = {
            docId: null,
            mode: this.readerScrollMode,
            zoomKey: '',
          };
          this.renderReaderPane('primary');
        }
      });
    });
    act('append-photos')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void renderCustomPhotoDocModal(this.qs('#modal-root'), this.library, doc, {
        onClose: () => this.closeModal(),
        onCreated: (updatedDoc, msg) => {
          this.closeModal();
          this.showToast(msg);
          this.renderedStageMeta.primary = {
            docId: null,
            mode: this.readerScrollMode,
            zoomKey: '',
          };
          this.openPageInReader('primary', updatedDoc.docId, updatedDoc.pageCount, []);
        },
      });
    });
    act('attach-ai')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void buildLibraryPageAttachment(this.library, doc.docId, targetPageForAi, true).then(
        (att) => {
          if (!att) {
            this.showToast('未能生成该页附件。');
            return;
          }
          this.aiWidget.attachPageAndOpen(att);
          this.showToast(`已将「${doc.name} 第${targetPageForAi}页」附加给右下角助教。`);
        },
      );
    });
    act('move-lib')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      renderMoveDocsModal(this.qs('#modal-root'), this.library, [doc.docId], {
        onClose: () => this.closeModal(),
        onChanged: (msg) => {
          this.scopedDocIds.delete(doc.docId);
          this.showToast(msg);
        },
      });
    });
    act('download')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void this.handleDownloadSavedDoc(doc);
    });
    act('delete')?.addEventListener('click', () => {
      this.closeDocContextMenu();
      void this.handleRemoveDoc(doc);
    });
  }

  /**
   * 监听右侧阅读器（PDF 文字层 / OCR 照片文字层 / PPTX & DOCX 富文本）的鼠标划词选择，
   * 弹出轻量快捷操作条：复制 / 检索选中词 / 问助教。
   */
  private setupReaderTextSelectionPopover(): void {
    const popover = this.qs<HTMLElement>('#reader-selection-popover');
    const readerPane = this.qs<HTMLElement>('#pane-reader');

    const hidePopover = (): void => {
      popover.classList.add('hidden');
      popover.innerHTML = '';
    };

    const showPopoverForSelection = (): void => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        hidePopover();
        return;
      }
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text) {
        hidePopover();
        return;
      }
      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      if (
        !anchorNode ||
        !focusNode ||
        !readerPane.contains(anchorNode) ||
        !readerPane.contains(focusNode)
      ) {
        hidePopover();
        return;
      }

      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        hidePopover();
        return;
      }

      const shortPreview = text.length > 16 ? `${text.slice(0, 16)}…` : text;
      popover.innerHTML = `
        <button type="button" class="sel-pop-btn" data-sel-act="copy" title="复制选中文字 (Ctrl+C)">📋 复制</button>
        <button type="button" class="sel-pop-btn" data-sel-act="search" title="用选中内容检索资料库：${escapeHtml(shortPreview)}">🔍 检索</button>
        <button type="button" class="sel-pop-btn sel-pop-accent" data-sel-act="ask" title="发送选中内容向右下角助教提问">✦ 问助教</button>
      `;

      popover.classList.remove('hidden');
      const popW = Math.max(210, popover.offsetWidth || 220);
      const popH = popover.offsetHeight || 34;
      const centerX = rect.left + rect.width / 2;
      const left = Math.max(10, Math.min(window.innerWidth - popW - 10, centerX - popW / 2));
      const top = rect.top > popH + 56 ? rect.top - popH - 8 : rect.bottom + 8;
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;

      popover.querySelector('[data-sel-act="copy"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => {
          this.showToast(`已复制选中文字（${text.length} 字）。`);
        });
        hidePopover();
      });

      popover.querySelector('[data-sel-act="search"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const input = this.qs<HTMLInputElement>('#search-input');
        input.value = text;
        this.runSearch(text, true);
        this.setMobilePane('results');
        hidePopover();
      });

      popover.querySelector('[data-sel-act="ask"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const doc = this.primaryReader.docId
          ? this.library.getDocById(this.primaryReader.docId)
          : undefined;
        const loc = doc ? `（来自《${doc.name}》第 ${this.primaryReader.pageNumber} 页）` : '';
        this.aiWidget.openAndAsk(
          `请结合资料库详细解释以下选中内容${loc}，并说明其在考试中的核心要点或公式用法：\n「${text}」`,
          true,
        );
        hidePopover();
      });
    };

    readerPane.addEventListener('mouseup', () => {
      window.setTimeout(showPopoverForSelection, 10);
    });

    document.addEventListener('pointerdown', (e) => {
      const target = e.target as Node | null;
      if (target && popover.contains(target)) {
        return;
      }
      hidePopover();
    });

    document.addEventListener(
      'scroll',
      () => {
        if (!popover.classList.contains('hidden')) {
          hidePopover();
        }
      },
      true,
    );
  }

  /**
   * 为 OCR 识别后的照片页或扫描 PDF 页构建透明可选中文字层（按 OCR 坐标精确定位）。
   */
  private renderOcrSelectableLayer(
    container: HTMLElement,
    pageRec: PageIndexRecord | undefined,
    widthPx: number,
    heightPx: number,
  ): void {
    container.innerHTML = '';
    if (!pageRec || !pageRec.normText || pageRec.segments.length < 6) {
      return;
    }
    const frag = document.createDocumentFragment();
    for (let i = 0; i + 5 < pageRec.segments.length; i += 6) {
      const start = pageRec.segments[i] ?? 0;
      const end = pageRec.segments[i + 1] ?? 0;
      const x = pageRec.segments[i + 2] ?? 0;
      const y = pageRec.segments[i + 3] ?? 0;
      const w = pageRec.segments[i + 4] ?? 0;
      const h = pageRec.segments[i + 5] ?? 0;
      const slice = pageRec.normText.slice(start, end);
      if (!slice.trim() || w <= 0 || h <= 0) {
        continue;
      }
      const span = document.createElement('span');
      span.className = 'ocr-text-span';
      span.textContent = `${slice} `;
      span.style.left = `${x * 100}%`;
      span.style.top = `${y * 100}%`;
      span.style.width = `${w * 100}%`;
      span.style.height = `${h * 100}%`;
      const fontPx = Math.max(9, Math.min(48, Math.round(h * heightPx * 0.86)));
      span.style.fontSize = `${fontPx}px`;
      span.style.lineHeight = `${Math.max(10, Math.round(h * heightPx))}px`;
      void widthPx;
      frag.appendChild(span);
    }
    container.appendChild(frag);
  }

  private toggleLeftPane(forceCollapsed?: boolean): void {
    this.leftPaneCollapsed = forceCollapsed ?? !this.leftPaneCollapsed;
    void this.library.updateSessionState({ leftPaneCollapsed: this.leftPaneCollapsed });
    this.applyPaneLayoutSizes();
    this.refitReadersAfterResize();
  }

  private applyPaneLayoutSizes(): void {
    const workspace = this.qs<HTMLElement>('.workspace');
    const leftPane = this.qs<HTMLElement>('#pane-tree');
    const leftResizer = this.qs<HTMLElement>('#resizer-left');
    const toggleBtn = this.qs<HTMLButtonElement>('#btn-toggle-left-pane');

    workspace.classList.toggle('left-collapsed', this.leftPaneCollapsed);
    leftPane.classList.toggle('desktop-collapsed', this.leftPaneCollapsed);
    leftResizer.classList.toggle('hidden', this.leftPaneCollapsed);
    toggleBtn.textContent = this.leftPaneCollapsed ? '◧ 展开资料库' : '◧ 收起资料库';
    toggleBtn.classList.toggle('btn-active', this.leftPaneCollapsed);

    const totalW = workspace.clientWidth || window.innerWidth;

    const minLeft = 175;
    const minMid = 240;
    const minRight = 280;
    const effectiveLeft = this.leftPaneCollapsed ? 0 : this.leftPaneWidth;
    const maxLeft = Math.max(minLeft, Math.min(520, totalW - minMid - minRight));
    const clampedLeft = Math.max(minLeft, Math.min(maxLeft, this.leftPaneWidth));
    const maxMid = Math.max(
      minMid,
      Math.min(760, totalW - (this.leftPaneCollapsed ? 0 : clampedLeft) - minRight),
    );
    const clampedMid = Math.max(minMid, Math.min(maxMid, this.middlePaneWidth));

    workspace.style.setProperty('--left-pane-w', `${Math.round(clampedLeft)}px`);
    workspace.style.setProperty('--mid-pane-w', `${Math.round(clampedMid)}px`);
    void effectiveLeft;

    const readerGrid = this.qs<HTMLElement>('#reader-panes-grid');
    const clampedDual = Math.max(22, Math.min(78, this.dualPaneRatio));
    readerGrid.style.setProperty('--dual-split-pct', `${clampedDual.toFixed(2)}%`);
  }

  private refitReadersAfterResize(): void {
    if (this.primaryReader.fitMode === 'fit-width' && this.primaryReader.docId) {
      void this.renderPdfCanvas('primary');
    }
    if (
      this.dualPaneEnabled &&
      this.secondaryReader.fitMode === 'fit-width' &&
      this.secondaryReader.docId
    ) {
      void this.renderPdfCanvas('secondary');
    }
  }

  private setupPaneResizers(): void {
    const workspace = this.qs<HTMLElement>('.workspace');
    const leftResizer = this.qs<HTMLElement>('#resizer-left');
    const midResizer = this.qs<HTMLElement>('#resizer-middle');
    const dualResizer = this.qs<HTMLElement>('#resizer-dual');

    const attachHorizontalDrag = (
      handle: HTMLElement,
      onMove: (clientX: number, startX: number) => void,
      onEnd: () => void,
      onReset: () => void,
    ): void => {
      let dragging = false;
      let startX = 0;

      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) {
          return;
        }
        e.preventDefault();
        dragging = true;
        startX = e.clientX;
        handle.setPointerCapture(e.pointerId);
        handle.classList.add('dragging');
        document.body.classList.add('is-resizing-col');
      });

      handle.addEventListener('pointermove', (e) => {
        if (!dragging) {
          return;
        }
        onMove(e.clientX, startX);
      });

      const finish = (e: PointerEvent): void => {
        if (!dragging) {
          return;
        }
        dragging = false;
        if (handle.hasPointerCapture(e.pointerId)) {
          handle.releasePointerCapture(e.pointerId);
        }
        handle.classList.remove('dragging');
        document.body.classList.remove('is-resizing-col');
        onEnd();
        this.refitReadersAfterResize();
      };

      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
      handle.addEventListener('dblclick', () => {
        onReset();
        this.applyPaneLayoutSizes();
        this.refitReadersAfterResize();
      });
    };

    // 1. 左栏与中栏分隔条
    let leftStart = this.leftPaneWidth;
    leftResizer.addEventListener('pointerdown', () => {
      leftStart = this.qs<HTMLElement>('#pane-tree').getBoundingClientRect().width;
    });
    attachHorizontalDrag(
      leftResizer,
      (clientX, startX) => {
        const totalW = workspace.clientWidth || window.innerWidth;
        const maxLeft = Math.max(175, Math.min(520, totalW - this.middlePaneWidth - 292));
        this.leftPaneWidth = Math.max(
          175,
          Math.min(maxLeft, Math.round(leftStart + (clientX - startX))),
        );
        this.applyPaneLayoutSizes();
      },
      () => {
        void this.library.updateSessionState({ leftPaneWidth: this.leftPaneWidth });
      },
      () => {
        this.leftPaneWidth = 270;
        void this.library.updateSessionState({ leftPaneWidth: 270 });
      },
    );

    // 2. 中栏与右栏分隔条
    let midStart = this.middlePaneWidth;
    midResizer.addEventListener('pointerdown', () => {
      midStart = this.qs<HTMLElement>('#pane-results').getBoundingClientRect().width;
    });
    attachHorizontalDrag(
      midResizer,
      (clientX, startX) => {
        const totalW = workspace.clientWidth || window.innerWidth;
        const maxMid = Math.max(240, Math.min(720, totalW - this.leftPaneWidth - 292));
        this.middlePaneWidth = Math.max(
          240,
          Math.min(maxMid, Math.round(midStart + (clientX - startX))),
        );
        this.applyPaneLayoutSizes();
      },
      () => {
        void this.library.updateSessionState({ middlePaneWidth: this.middlePaneWidth });
      },
      () => {
        this.middlePaneWidth = 360;
        void this.library.updateSessionState({ middlePaneWidth: 360 });
      },
    );

    // 3. 右栏双栏阅读分隔条
    attachHorizontalDrag(
      dualResizer,
      (clientX) => {
        const gridRect = this.qs<HTMLElement>('#reader-panes-grid').getBoundingClientRect();
        if (gridRect.width <= 0) {
          return;
        }
        const pct = ((clientX - gridRect.left) / gridRect.width) * 100;
        this.dualPaneRatio = Math.max(22, Math.min(78, Math.round(pct * 10) / 10));
        this.applyPaneLayoutSizes();
      },
      () => {
        void this.library.updateSessionState({ dualPaneRatio: this.dualPaneRatio });
      },
      () => {
        this.dualPaneRatio = 50;
        void this.library.updateSessionState({ dualPaneRatio: 50 });
      },
    );
  }

  private syncSearchControlsUi(): void {
    this.root.querySelectorAll<HTMLButtonElement>('[data-search-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.searchMode === this.searchMode);
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-exam-filter]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.examFilter === this.examFilter);
    });
    const sortSel = this.qs<HTMLSelectElement>('#results-sort-select');
    sortSel.value = this.sortMode;
    const viewSel = this.qs<HTMLSelectElement>('#results-view-select');
    viewSel.value = this.resultViewMode;
  }

  private renderLibraryControls(): void {
    const activeLib = this.library.getActiveLibrary();
    const dot = this.qs<HTMLElement>('#active-lib-dot');
    dot.style.background = activeLib.color;

    // 左栏激活资料库下拉框
    const activeSel = this.qs<HTMLSelectElement>('#active-library-select');
    activeSel.innerHTML = this.library.libraries
      .map((lib) => {
        const count = this.library
          .getDocsInLibrary(lib.id)
          .filter((d) => d.status !== 'error').length;
        return `<option value="${escapeHtml(lib.id)}" ${lib.id === activeLib.id ? 'selected' : ''}>${escapeHtml(lib.name)} (${count}份)</option>`;
      })
      .join('');

    // 中栏目标搜索库下拉框
    const targetSel = this.qs<HTMLSelectElement>('#search-target-select');
    const totalDocs = this.library.docs.filter((d) => d.status !== 'error').length;
    const activeCount = this.library
      .getDocsInLibrary(activeLib.id)
      .filter((d) => d.status !== 'error').length;
    const options: string[] = [
      `<option value="active" ${this.searchTargetLibraryId === 'active' ? 'selected' : ''}>当前库：${escapeHtml(activeLib.name)} (${activeCount}份)</option>`,
      `<option value="all" ${this.searchTargetLibraryId === 'all' ? 'selected' : ''}>全部资料库 (${this.library.libraries.length}库 / ${totalDocs}份)</option>`,
    ];
    for (const lib of this.library.libraries) {
      const cnt = this.library.getDocsInLibrary(lib.id).filter((d) => d.status !== 'error').length;
      options.push(
        `<option value="${escapeHtml(lib.id)}" ${this.searchTargetLibraryId === lib.id ? 'selected' : ''}>指定库：${escapeHtml(lib.name)} (${cnt}份)</option>`,
      );
    }
    targetSel.innerHTML = options.join('');
  }

  private handleKeydown(e: KeyboardEvent): void {
    const active = document.activeElement;
    const isTyping =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const input = this.qs<HTMLInputElement>('#search-input');
      input.focus();
      input.select();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      this.toggleLeftPane();
      return;
    }

    if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      this.stepSearchHit(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    if (e.key === 'Escape') {
      const ctxMenu = this.root.querySelector<HTMLElement>('#doc-context-menu');
      if (ctxMenu && !ctxMenu.classList.contains('hidden')) {
        this.closeDocContextMenu();
        return;
      }
      const modalRoot = this.qs<HTMLElement>('#modal-root');
      if (modalRoot.innerHTML.trim()) {
        this.closeModal();
        return;
      }
      if (this.aiWidget.isDrawerOpen()) {
        this.aiWidget.toggleOpen(false);
        return;
      }
      this.returnToResults();
      return;
    }

    if (e.key === 'F3') {
      e.preventDefault();
      if (e.shiftKey) {
        this.stepMatch('primary', -1);
      } else {
        this.stepMatch('primary', 1);
      }
      return;
    }

    if (isTyping) {
      return;
    }

    if (e.key === '/') {
      e.preventDefault();
      const input = this.qs<HTMLInputElement>('#search-input');
      input.focus();
      input.select();
    } else if (e.key === '?') {
      e.preventDefault();
      this.openShortcutsModal();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.stepPage('primary', -1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.stepPage('primary', 1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      this.adjustZoom('primary', 0.2);
    } else if (e.key === '-') {
      e.preventDefault();
      this.adjustZoom('primary', -0.2);
    } else if (e.key === '0') {
      e.preventDefault();
      this.setZoom('primary', 1.0, 'manual');
    }
  }

  private stepSearchHit(delta: number): void {
    if (!this.lastSearchResult || this.lastSearchResult.groups.length === 0) {
      return;
    }
    const allHits = this.lastSearchResult.groups.flatMap((g) => g.hits);
    if (allHits.length === 0) {
      return;
    }
    const currIdx = allHits.findIndex(
      (h) => h.docId === this.primaryReader.docId && h.pageNumber === this.primaryReader.pageNumber,
    );
    const nextIdx = currIdx < 0 ? 0 : (currIdx + delta + allHits.length) % allHits.length;
    const hit = allHits[nextIdx];
    if (hit) {
      this.openPageInReader('primary', hit.docId, hit.pageNumber, hit.occurrences);
      this.updateActiveHitCard(hit.docId, hit.pageNumber);
    }
  }

  private async handlePickFiles(): Promise<void> {
    const win = window as FilePickerWindow;
    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const handles = await win.showOpenFilePicker({
          multiple: true,
          types: [
            {
              description: '课程文档 (PDF / PPTX / DOCX / TXT / MD)',
              accept: {
                'application/pdf': ['.pdf'],
                'application/vnd.openxmlformats-officedocument.presentationml.presentation': [
                  '.pptx',
                ],
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
                  '.docx',
                ],
                'application/vnd.ms-powerpoint': ['.ppt'],
                'application/msword': ['.doc'],
                'text/plain': ['.txt', '.md'],
              },
            },
          ],
        });
        const incoming: IncomingPdfFile[] = [];
        for (const handle of handles) {
          const file = await handle.getFile();
          incoming.push({ file, relativePath: file.name, handle });
        }
        await this.executeImport(incoming, 'import');
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }
    }
    this.qs<HTMLInputElement>('#file-input').click();
  }

  private async handlePickFolder(): Promise<void> {
    const win = window as FilePickerWindow;
    if (typeof win.showDirectoryPicker === 'function') {
      try {
        const dirHandle = await win.showDirectoryPicker({ mode: 'read' });
        const incoming = await this.library.collectDirectoryPdfs(dirHandle);
        if (incoming.length === 0) {
          this.showToast('所选文件夹中未发现 .pdf 文件。');
          return;
        }
        await this.executeImport(incoming, 'import');
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }
    }
    this.qs<HTMLInputElement>('#folder-input').click();
  }

  private async importFromFileList(fileList: FileList, mode: 'import' | 'reverify'): Promise<void> {
    const incoming: IncomingPdfFile[] = [];
    for (const file of Array.from(fileList)) {
      if (isSupportedDocumentFile(file.name) || file.type === 'application/pdf') {
        const rel = file.webkitRelativePath ? file.webkitRelativePath : file.name;
        incoming.push({ file, relativePath: rel });
      }
    }
    if (incoming.length === 0) {
      this.showToast('未检测到支持的文档格式（支持 PDF / PPTX / DOCX / PPT / DOC / MD / TXT）。');
      return;
    }
    await this.executeImport(incoming, mode);
  }

  private async executeImport(
    incoming: IncomingPdfFile[],
    mode: 'import' | 'reverify',
  ): Promise<void> {
    const activeLib = this.library.getActiveLibrary();
    const report = await this.library.importFiles(incoming, mode, activeLib.id);
    const parts: string[] = [];
    if (report.addedCount > 0) {
      parts.push(`已导入「${activeLib.name}」${report.addedCount} 份`);
    }
    if (report.cachedBlobCount > 0) {
      parts.push(`其中 ${report.cachedBlobCount} 份已本地持久保存（关闭重开不丢失）`);
    }
    if (report.reusedCount > 0) {
      parts.push(`复用已有索引 ${report.reusedCount} 份`);
    }
    if (report.updatedCount > 0) {
      parts.push(`检测到文件变更并重建 ${report.updatedCount} 份`);
    }
    if (report.duplicateNameCount > 0) {
      parts.push(`识别同名异内容文件 ${report.duplicateNameCount} 份`);
    }
    if (report.failedFiles.length > 0) {
      parts.push(`失败 ${report.failedFiles.length} 份（已单独列出）`);
    }

    this.showToast(parts.length > 0 ? parts.join('；') : '导入操作已结束。');

    if (!this.primaryReader.docId) {
      const firstReady = this.library
        .getDocsInLibrary(activeLib.id)
        .find((d) => d.status === 'ready');
      if (firstReady) {
        this.openPageInReader('primary', firstReady.docId, 1, []);
      }
    } else if (this.primaryReader.docId) {
      this.renderReaderPane('primary');
    }
  }

  private async handleReauthorizeHandles(): Promise<void> {
    const res = await this.library.reauthorizeAllHandles();
    this.showToast(
      `授权核验完成：复用索引 ${res.reused} 份，检测到内容变更并重建 ${res.reindexed} 份，未授权/失败 ${res.failed} 份。`,
    );
    if (this.primaryReader.docId) {
      this.renderReaderPane('primary');
    }
  }

  private async handleToggleOcr(enabled: boolean): Promise<void> {
    if (enabled) {
      const avail = await checkOfflineOcrPack();
      this.showToast(
        avail.available
          ? '已开启离线 OCR 检索：现已包含识别出的扫描页结果。如需识别新扫描页，请点右侧「识别扫描页」。'
          : `离线 OCR 说明：${avail.reason}`,
      );
    }
    await this.library.updateSettings({ ocrEnabled: enabled });
    if (this.currentQuery.trim() || this.examFilter !== 'all') {
      this.runSearch(this.currentQuery, false);
    }
  }

  private async handleRunBatchOcr(): Promise<void> {
    const res = await this.library.runOcrOnNoTextPages(this.library.activeLibraryId);
    this.showToast(res.message);
    if (this.primaryReader.docId) {
      this.renderReaderPane('primary');
    }
  }

  private syncTheme(): void {
    const theme = this.library.settings.theme;
    document.documentElement.dataset.theme = theme;
    const btn = this.qs<HTMLButtonElement>('#btn-theme');
    btn.textContent = theme === 'dark' ? '切换浅色' : '切换深色';
  }

  private syncOcrToggle(): void {
    const toggle = this.qs<HTMLInputElement>('#toggle-ocr');
    toggle.checked = this.library.settings.ocrEnabled;
  }

  private syncProgressBar(): void {
    const wrap = this.qs<HTMLElement>('#progress-bar-wrap');
    const prog = this.library.progress;
    if (!prog.active) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const total = Math.max(1, prog.totalFiles);
    const fileFrac = prog.currentFilePages > 0 ? prog.currentPage / prog.currentFilePages : 0;
    const pct = Math.min(100, Math.round(((prog.processedFiles + fileFrac) / total) * 100));
    this.qs('#progress-text').textContent = prog.message;
    this.qs<HTMLElement>('#progress-fill').style.width = `${pct}%`;
    this.qs('#progress-percent').textContent = `${pct}%`;
  }

  private renderStatusBanners(): void {
    const banner = this.qs<HTMLElement>('#reauth-banner');
    const needReauth = this.library.docs.filter(
      (d) => d.status === 'needs-reauth' || d.status === 'modified',
    );
    if (needReauth.length === 0) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    const hasHandles = needReauth.some((d) => d.hasFileHandle);
    this.qs('#reauth-banner-text').textContent =
      `有 ${needReauth.length} 份超大文档未缓存完整原文（当前仍可直接全文搜索），重新授权或重选原文件后即可渲染原页。`;
    this.qs('#btn-reauth-handles').classList.toggle('hidden', !hasHandles);
  }

  private renderLeftPane(): void {
    const activeLibId = this.library.activeLibraryId;
    const libDocs = this.library.getDocsInLibrary(activeLibId);
    const libBookmarks = this.library.getBookmarksInLibrary(activeLibId);

    const tabTree = this.qs<HTMLButtonElement>('#tab-tree');
    const tabBm = this.qs<HTMLButtonElement>('#tab-bookmarks');
    tabTree.classList.toggle('active', this.leftTab === 'tree');
    tabBm.classList.toggle('active', this.leftTab === 'bookmarks');
    tabBm.textContent = `收藏 (${libBookmarks.length})`;

    // 统计摘要（针对当前激活资料库）
    const validDocs = libDocs.filter((d) => d.status !== 'error');
    const errDocs = libDocs.filter((d) => d.status === 'error');
    const totalPages = validDocs.reduce((s, d) => s + d.pageCount, 0);
    const cachedCount = validDocs.filter((d) => d.hasCachedBlob).length;

    this.qs('#library-stats').innerHTML = `
      <div class="stat-chip">
        <span class="stat-label">本库文档 / 总页数</span>
        <span class="stat-val">${validDocs.length} 份 · ${totalPages} 页</span>
      </div>
      <div class="stat-chip">
        <span class="stat-label">本地持久保存</span>
        <span class="stat-val">${cachedCount}/${validDocs.length} 份</span>
      </div>
    `;

    // 清理已不存在于当前库的限定集合
    const validIdSet = new Set(libDocs.map((d) => d.docId));
    for (const id of Array.from(this.scopedDocIds)) {
      if (!validIdSet.has(id)) {
        this.scopedDocIds.delete(id);
      }
    }
    this.updateScopeLabels();

    const content = this.qs<HTMLElement>('#left-content');
    if (this.leftTab === 'bookmarks') {
      this.renderBookmarksList(content, libBookmarks);
    } else {
      this.renderFileTree(content, libDocs);
    }

    // 异常文件与页码报告
    const errorBox = this.qs<HTMLElement>('#error-report-box');
    const docsWithPageErrs = validDocs.filter((d) => d.errorPageNumbers.length > 0);
    if (errDocs.length === 0 && docsWithPageErrs.length === 0) {
      errorBox.classList.add('hidden');
      errorBox.innerHTML = '';
    } else {
      errorBox.classList.remove('hidden');
      const itemsHtml: string[] = [];
      for (const d of errDocs) {
        itemsHtml.push(
          `<div class="error-report-item">• <strong>${escapeHtml(d.relativePath)}</strong>：${escapeHtml(d.errorMessage ?? '解析失败')}</div>`,
        );
      }
      for (const d of docsWithPageErrs) {
        itemsHtml.push(
          `<div class="error-report-item">• <strong>${escapeHtml(d.relativePath)}</strong>：第 ${d.errorPageNumbers.join(', ')} 页提取异常</div>`,
        );
      }
      errorBox.innerHTML = `
        <div class="error-report-title">异常文件与页码（其余资料可正常检索）</div>
        ${itemsHtml.join('')}
      `;
    }
  }

  private renderFileTree(container: HTMLElement, libDocs: readonly DocumentRecord[]): void {
    const activeLib = this.library.getActiveLibrary();
    if (libDocs.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>「${escapeHtml(activeLib.name)}」为空</h3>
          <p>点击上方“导入 PDF 文件”或“导入文件夹”，或直接拖拽 PDF 到窗口中。导入后自动持久保存，关闭页面重新打开依然存在。</p>
        </div>
      `;
      return;
    }

    const tree = buildFileTree(libDocs);
    container.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const node of tree) {
      frag.appendChild(this.createTreeNodeEl(node));
    }
    container.appendChild(frag);
  }

  private createTreeNodeEl(node: TreeNode): HTMLElement {
    if (node.type === 'folder') {
      const wrap = document.createElement('div');
      wrap.className = 'tree-folder';
      const isCollapsed = this.collapsedFolders.has(node.path);
      const allChecked =
        node.docIds.length > 0 && node.docIds.every((id) => this.scopedDocIds.has(id));

      const row = document.createElement('div');
      row.className = 'tree-folder-row';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = allChecked;
      cb.title = '勾选此文件夹用于限定检索或批量移动/删除';
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) {
          for (const id of node.docIds) {
            this.scopedDocIds.add(id);
          }
        } else {
          for (const id of node.docIds) {
            this.scopedDocIds.delete(id);
          }
        }
        this.onScopeChanged();
      });

      const label = document.createElement('span');
      label.textContent = `${isCollapsed ? '▸' : '▾'} 📁 ${node.name} (${node.docIds.length})`;
      label.style.fontWeight = '600';
      label.style.fontSize = '13px';

      row.append(cb, label);
      row.addEventListener('click', () => {
        if (this.collapsedFolders.has(node.path)) {
          this.collapsedFolders.delete(node.path);
        } else {
          this.collapsedFolders.add(node.path);
        }
        this.renderLeftPane();
      });

      wrap.appendChild(row);
      if (!isCollapsed) {
        const childrenBox = document.createElement('div');
        childrenBox.className = 'tree-children';
        for (const child of node.children) {
          childrenBox.appendChild(this.createTreeNodeEl(child));
        }
        wrap.appendChild(childrenBox);
      }
      return wrap;
    }

    const doc = node.doc;
    const row = document.createElement('div');
    row.className = `tree-file-row ${this.primaryReader.docId === doc.docId ? 'selected-doc' : ''}`;
    row.dataset.docId = doc.docId;
    row.draggable = true;

    const dragHandle = document.createElement('span');
    dragHandle.className = 'tree-drag-handle';
    dragHandle.textContent = '⋮⋮';
    dragHandle.title = '拖动调整文档排列顺序';

    row.addEventListener('dragstart', (e) => {
      this.draggedDocId = doc.docId;
      row.classList.add('dragging-doc');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', doc.docId);
      }
    });
    row.addEventListener('dragend', () => {
      this.draggedDocId = null;
      row.classList.remove('dragging-doc');
      this.root.querySelectorAll('.tree-file-row').forEach((el) => {
        el.classList.remove('drag-over-top', 'drag-over-bottom');
      });
    });
    row.addEventListener('dragover', (e) => {
      if (!this.draggedDocId || this.draggedDocId === doc.docId) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const rect = row.getBoundingClientRect();
      const isUpper = e.clientY < rect.top + rect.height / 2;
      row.classList.toggle('drag-over-top', isUpper);
      row.classList.toggle('drag-over-bottom', !isUpper);
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over-top', 'drag-over-bottom');
    });
    row.addEventListener('drop', (e) => {
      if (!this.draggedDocId || this.draggedDocId === doc.docId) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const rect = row.getBoundingClientRect();
      const insertBefore = e.clientY < rect.top + rect.height / 2;
      const draggedId = this.draggedDocId;
      this.draggedDocId = null;
      row.classList.remove('drag-over-top', 'drag-over-bottom');
      void this.handleReorderTreeDocs(draggedId, doc.docId, insertBefore);
    });

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = this.scopedDocIds.has(doc.docId);
    cb.title = '勾选后可限定检索范围、批量移动库或批量删除';
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) {
        this.scopedDocIds.add(doc.docId);
      } else {
        this.scopedDocIds.delete(doc.docId);
      }
      this.onScopeChanged();
    });

    const main = document.createElement('div');
    main.className = 'tree-file-main';

    const title = document.createElement('div');
    title.className = 'tree-file-name';
    title.title = `${doc.relativePath}\nSHA-256: ${doc.contentHash.slice(0, 12)}\n提示：右键点击可单独开启画质增强、执行 OCR 或管理`;
    title.textContent = node.isDuplicateName ? doc.relativePath : doc.name;

    const meta = document.createElement('div');
    meta.className = 'tree-file-meta';

    if (doc.status === 'error') {
      meta.innerHTML = `<span class="badge badge-danger">解析失败</span> <span>${escapeHtml(doc.errorMessage ?? '')}</span>`;
    } else {
      const badges: string[] = [];
      badges.push(renderFormatBadge(doc.format));
      badges.push(`<span>${doc.pageCount} 页</span>`);
      if (doc.imageEnhanceEnabled === true) {
        badges.push(
          '<span class="badge badge-enh-doc" title="已对该文件单独开启离线画质增强（右键可关闭）">✨ 画质增强</span>',
        );
      }
      if (doc.hasCachedBlob) {
        badges.push(
          '<span class="badge badge-ok" title="已持久化在浏览器本地，关闭重开无需重导">已保存</span>',
        );
      }
      if (doc.noTextPageCount > 0) {
        badges.push(`<span class="badge badge-warn">${doc.noTextPageCount} 无字</span>`);
      }
      if (node.isDuplicateName) {
        badges.push(`<span class="badge badge-info">同名#${doc.contentHash.slice(0, 6)}</span>`);
      }
      if (doc.status === 'needs-reauth') {
        badges.push('<span class="badge badge-warn">待授权</span>');
      } else if (doc.status === 'modified') {
        badges.push('<span class="badge badge-danger">已变更</span>');
      }
      meta.innerHTML = badges.join(' ');
    }

    main.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'tree-file-actions';

    if (doc.hasCachedBlob && doc.status !== 'error') {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-sm btn-ghost tree-icon-btn';
      dlBtn.title = '导出下载本地保存的 PDF 副本';
      dlBtn.textContent = '↓';
      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.handleDownloadSavedDoc(doc);
      });
      actions.appendChild(dlBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-ghost tree-icon-btn';
    delBtn.title = '从资料库删除（不影响硬盘原文件）';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.handleRemoveDoc(doc);
    });
    actions.appendChild(delBtn);

    row.append(dragHandle, cb, main, actions);
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openDocContextMenu(doc, e.clientX, e.clientY);
    });
    row.addEventListener('click', () => {
      if (doc.status !== 'error') {
        this.openPageInReader('primary', doc.docId, 1, []);
        this.setMobilePane('reader');
      }
    });

    return row;
  }

  private async handleReorderTreeDocs(
    draggedId: string,
    targetId: string,
    insertBefore: boolean,
  ): Promise<void> {
    const rows = Array.from(
      this.root.querySelectorAll<HTMLElement>('#left-content .tree-file-row'),
    );
    const currentOrder = rows.map((r) => r.dataset.docId).filter((id): id is string => Boolean(id));
    const withoutDragged = currentOrder.filter((id) => id !== draggedId);
    const targetIdx = withoutDragged.indexOf(targetId);
    if (targetIdx < 0) {
      return;
    }
    const insertIdx = insertBefore ? targetIdx : targetIdx + 1;
    withoutDragged.splice(insertIdx, 0, draggedId);
    await this.library.reorderDocumentsInLibrary(withoutDragged);
  }

  private async handleDownloadSavedDoc(doc: DocumentRecord): Promise<void> {
    const buffer = await this.library.getDocumentBinary(doc.docId);
    if (!buffer) {
      this.showToast('未找到本地缓存副本，请确认原文件状态。');
      return;
    }
    const blob = new Blob([buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = doc.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    this.showToast(`已导出 PDF 副本：${doc.name}`);
  }

  private async handleRemoveDoc(doc: DocumentRecord): Promise<void> {
    this.scopedDocIds.delete(doc.docId);
    if (this.primaryReader.docId === doc.docId) {
      this.primaryReader.docId = null;
      this.primaryReader.occurrences = [];
      this.renderReaderPane('primary');
    }
    if (this.secondaryReader.docId === doc.docId) {
      this.secondaryReader.docId = null;
      this.secondaryReader.occurrences = [];
      this.renderReaderPane('secondary');
    }
    await this.library.removeDocument(doc.docId);
    this.showToast(`已删除资料 ${doc.relativePath}（硬盘原文件未受影响）。`);
  }

  private renderBookmarksList(
    container: HTMLElement,
    bookmarks: readonly {
      id: string;
      docId: string;
      docName: string;
      pageNumber: number;
      note: string;
    }[],
  ): void {
    if (bookmarks.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>本库暂无页面收藏</h3>
          <p>在右侧阅读器中点击“收藏”，即可添加公式/例题备注，考场上快速回跳并支持一键导出速查表。</p>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="bookmarks-toolbar">
        <button id="btn-export-bm-inline" class="btn btn-sm" type="button">导出本库收藏速查表 (.md)</button>
      </div>
    `;
    container.querySelector('#btn-export-bm-inline')?.addEventListener('click', () => {
      this.exportBookmarksFile();
    });

    for (const bm of bookmarks) {
      const card = document.createElement('div');
      card.className = 'bookmark-card';
      card.innerHTML = `
        <div class="bookmark-header">
          <span>★ ${escapeHtml(bm.docName)} · 第 ${bm.pageNumber} 页</span>
          <button class="btn btn-sm btn-ghost" data-del-bm="${escapeHtml(bm.id)}" type="button">删除</button>
        </div>
        <div class="bookmark-note">${escapeHtml(bm.note || '（无备注）')}</div>
      `;
      card.querySelector('[data-del-bm]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.library.removeBookmarkById(bm.id);
      });
      card.addEventListener('click', () => {
        this.openPageInReader('primary', bm.docId, bm.pageNumber, []);
        this.setMobilePane('reader');
      });
      container.appendChild(card);
    }
  }

  private exportBookmarksFile(): void {
    const md = this.library.exportBookmarksAsMarkdown(this.library.activeLibraryId);
    const activeLib = this.library.getActiveLibrary();
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLib.name}-重点收藏速查表.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    this.showToast(`已导出「${activeLib.name}」收藏速查表。`);
  }

  private onScopeChanged(): void {
    this.renderLeftPane();
    if (this.currentQuery.trim() || this.examFilter !== 'all') {
      this.runSearch(this.currentQuery, false);
    }
  }

  private updateScopeLabels(): void {
    const count = this.scopedDocIds.size;
    const labelText = count === 0 ? '已选：本库全部' : `已勾选 ${count} 份资料`;
    this.qs('#scope-label').textContent = labelText;

    const scopeActions = this.qs('#scope-actions');
    if (count === 0) {
      scopeActions.innerHTML = '';
    } else {
      scopeActions.innerHTML = `
        <button id="btn-batch-move" class="btn btn-sm btn-ghost" type="button" title="将勾选的资料移动到其他资料库">移动</button>
        <button id="btn-batch-del" class="btn btn-sm btn-ghost btn-danger-text" type="button" title="批量删除勾选的资料">删除</button>
        <button id="btn-scope-reset" class="btn btn-sm btn-ghost" type="button">取消</button>
      `;
      scopeActions.querySelector('#btn-batch-move')?.addEventListener('click', () => {
        const ids = Array.from(this.scopedDocIds);
        renderMoveDocsModal(this.qs('#modal-root'), this.library, ids, {
          onClose: () => this.closeModal(),
          onChanged: (msg) => {
            this.scopedDocIds.clear();
            this.showToast(msg);
          },
        });
      });
      scopeActions.querySelector('#btn-batch-del')?.addEventListener('click', () => {
        const ids = Array.from(this.scopedDocIds);
        void this.library.removeDocumentsBatch(ids).then((n) => {
          this.scopedDocIds.clear();
          if (this.primaryReader.docId && ids.includes(this.primaryReader.docId)) {
            this.primaryReader.docId = null;
            this.renderReaderPane('primary');
          }
          this.showToast(`已批量删除 ${n} 份资料（硬盘原文件完好）。`);
        });
      });
      scopeActions.querySelector('#btn-scope-reset')?.addEventListener('click', () => {
        this.scopedDocIds.clear();
        this.onScopeChanged();
      });
    }

    const pill = this.qs('#active-scope-pill');
    const targetName = this.getResolvedTargetLibraryLabel();
    if (count === 0) {
      pill.textContent = `范围：${targetName}`;
    } else {
      pill.innerHTML = `范围：已限定 ${count} 份文件 <button id="btn-clear-scope-inline" class="btn btn-sm btn-ghost" type="button">恢复全库</button>`;
      pill.querySelector('#btn-clear-scope-inline')?.addEventListener('click', () => {
        this.scopedDocIds.clear();
        this.onScopeChanged();
      });
    }
  }

  private getResolvedTargetLibraryLabel(): string {
    if (this.searchTargetLibraryId === 'all') {
      return `全部资料库 (${this.library.libraries.length}库)`;
    }
    if (this.searchTargetLibraryId === 'active') {
      return this.library.getActiveLibrary().name;
    }
    return this.library.getLibraryById(this.searchTargetLibraryId)?.name ?? '当前资料库';
  }

  private renderHistoryChips(): void {
    const row = this.qs<HTMLElement>('#history-row');
    if (this.library.history.length === 0) {
      row.classList.add('hidden');
      row.innerHTML = '';
      return;
    }

    row.classList.remove('hidden');
    row.innerHTML = '<span style="font-size: 11px; color: var(--text-muted);">历史：</span>';
    for (const item of this.library.history.slice(0, 7)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'history-chip';
      chip.textContent = item.query;
      chip.title = `${item.query}（上次命中 ${item.matchedPages} 页）`;
      chip.addEventListener('click', () => {
        const input = this.qs<HTMLInputElement>('#search-input');
        input.value = item.query;
        this.runSearch(item.query, true);
      });
      row.appendChild(chip);
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn btn-sm btn-ghost';
    clearBtn.textContent = '清除历史';
    clearBtn.addEventListener('click', () => {
      void this.library.clearHistory();
    });
    row.appendChild(clearBtn);
  }

  runSearch(rawQuery: string, saveToHistory: boolean): void {
    this.currentQuery = rawQuery;
    void this.library.updateSessionState({ lastQuery: rawQuery });

    const trimmed = rawQuery.trim();
    if (!trimmed && this.examFilter === 'all') {
      this.lastSearchResult = null;
      this.renderSemanticInsightBar(null);
      this.renderResultsPane();
      this.primaryReader.occurrences = [];
      this.primaryReader.activeMatchIndex = 0;
      this.renderHighlightLayer('primary');
      return;
    }

    const result = this.library.search(
      trimmed,
      this.scopedDocIds.size > 0 ? this.scopedDocIds : null,
      {
        targetLibraryId: this.searchTargetLibraryId,
        mode: this.searchMode,
        examFilter: this.examFilter,
        sortMode: this.sortMode,
      },
    );
    this.lastSearchResult = result;
    this.savedResultsScrollTop = 0;
    this.renderSemanticInsightBar(result);
    this.renderResultsPane();

    if (saveToHistory && trimmed) {
      void this.library.recordSearchHistory(trimmed, result.totalMatchedPages);
    }

    // 如果当前阅读页面也在新查询中命中，实时更新页内高亮
    if (this.primaryReader.docId) {
      const pageRec = this.library.getPageRecord(
        this.primaryReader.docId,
        this.primaryReader.pageNumber,
      );
      const termsToHl = Array.from(
        new Set([...result.query.highlightTerms, ...(result.extractedConcepts ?? [])]),
      );
      if (pageRec && termsToHl.length > 0) {
        this.primaryReader.occurrences = findAllOccurrences(pageRec, termsToHl);
        this.primaryReader.activeMatchIndex = 0;
      } else {
        this.primaryReader.occurrences = [];
        this.primaryReader.activeMatchIndex = 0;
      }
      this.renderReaderToolbar('primary');
      this.renderHighlightLayer('primary');
    }
  }

  private renderSemanticInsightBar(res: SearchResultSummary | null): void {
    const bar = this.qs<HTMLElement>('#semantic-insight-bar');
    if (
      !res ||
      res.mode === 'exact' ||
      ((!res.extractedConcepts || res.extractedConcepts.length === 0) &&
        res.detectedIntent === 'general')
    ) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }

    const intentBadge =
      res.detectedIntent === 'calculation'
        ? '<span class="badge badge-calc">已识别为计算/例题提问 · 已优先提升例题与公式页权重</span>'
        : res.detectedIntent === 'short-answer'
          ? '<span class="badge badge-short">已识别为简答/概念提问 · 已优先提升概念要点页权重</span>'
          : '';

    const conceptsHtml = (res.extractedConcepts ?? [])
      .slice(0, 6)
      .map(
        (c) =>
          `<button type="button" class="concept-chip" data-concept="${escapeHtml(c)}" title="点击以此核心词精确检索">${escapeHtml(c)}</button>`,
      )
      .join('');

    const expandedHtml =
      res.expandedTerms && res.expandedTerms.length > 0
        ? `<span class="insight-expanded">语义联想：${escapeHtml(res.expandedTerms.slice(0, 6).join(' · '))}</span>`
        : '';

    bar.classList.remove('hidden');
    bar.innerHTML = `
      <div class="insight-line">${intentBadge}</div>
      ${conceptsHtml ? `<div class="insight-line"><span class="insight-label">提取概念：</span>${conceptsHtml}</div>` : ''}
      ${expandedHtml ? `<div class="insight-line">${expandedHtml}</div>` : ''}
    `;

    bar.querySelectorAll<HTMLButtonElement>('[data-concept]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const term = btn.dataset.concept;
        if (term) {
          const input = this.qs<HTMLInputElement>('#search-input');
          input.value = term;
          this.runSearch(term, true);
        }
      });
    });
  }

  private clearSearch(): void {
    const input = this.qs<HTMLInputElement>('#search-input');
    input.value = '';
    this.currentQuery = '';
    this.examFilter = 'all';
    this.lastSearchResult = null;
    this.savedResultsScrollTop = 0;
    void this.library.updateSessionState({ lastQuery: '', examFilter: 'all' });
    this.syncSearchControlsUi();
    this.renderSemanticInsightBar(null);
    this.renderResultsPane();

    this.primaryReader.occurrences = [];
    this.primaryReader.activeMatchIndex = 0;
    this.renderReaderToolbar('primary');
    this.renderHighlightLayer('primary');
    input.focus();
  }

  private renderResultsPane(): void {
    const summaryTextEl = this.qs<HTMLElement>('#results-summary-text');
    const toolbarEl = this.qs<HTMLElement>('#results-toolbar');
    const listEl = this.qs<HTMLElement>('#results-list');
    this.thumbObserver?.disconnect();
    this.setupThumbnailObserver();

    if (this.library.docs.length === 0) {
      summaryTextEl.textContent = '请先导入课程 PDF 文件或文件夹';
      toolbarEl.classList.add('hidden');
      listEl.innerHTML = `
        <div class="empty-state">
          <h3>多库管理 · 离线语义 + 考题强化检索</h3>
          <p>支持创建多个课程资料库、自然语言语义搜索、简答题/计算题例题定向筛选、按文档折叠结果，并可随时展开右下角 AI 助教分步解题。</p>
        </div>
      `;
      return;
    }

    const res = this.lastSearchResult;
    if (!res) {
      toolbarEl.classList.add('hidden');
      const targetLibId =
        this.searchTargetLibraryId === 'active'
          ? this.library.activeLibraryId
          : this.searchTargetLibraryId;
      const targetDocs = this.library
        .getDocsInLibrary(targetLibId)
        .filter((d) => d.status !== 'error');
      const totalPages = targetDocs.reduce((s, d) => s + d.pageCount, 0);
      const searchable = targetDocs.reduce((s, d) => s + d.searchablePageCount, 0);
      summaryTextEl.textContent = `目标库「${this.getResolvedTargetLibraryLabel()}」已就绪 ${targetDocs.length} 份 · ${totalPages} 页（${searchable} 可查）`;
      listEl.innerHTML = `
        <div class="empty-state">
          <h3>输入关键词，或直接粘贴简答/计算题干</h3>
          <p>试试点选上方 <strong>📐 例题/计算题</strong> 或 <strong>📝 简答/概念</strong> 直接浏览全库例题与考点页，或输入问题体验离线语义联想。</p>
        </div>
      `;
      return;
    }

    summaryTextEl.innerHTML = `
      命中 <strong>${res.totalMatchedDocs}</strong> 份文档 / <strong>${res.totalMatchedPages}</strong> 页 · ${res.elapsedMs} ms
    `;
    toolbarEl.classList.toggle('hidden', res.groups.length === 0);

    if (res.totalMatchedPages === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          <h3>未找到匹配页面</h3>
          <p>在「${escapeHtml(this.getResolvedTargetLibraryLabel())}」中未命中“<strong>${escapeHtml(res.query.raw || '当前筛选')}</strong>”。可尝试切换为<strong>语义联想</strong>模式、切换目标资料库，或取消题型筛选。</p>
          <div style="display: flex; gap: 8px; flex-wrap: wrap; justify-content: center;">
            ${this.searchMode === 'exact' ? '<button id="btn-try-semantic" class="btn btn-primary" type="button">切换语义联想重试</button>' : ''}
            <button id="btn-empty-reset" class="btn" type="button">清空条件</button>
          </div>
        </div>
      `;
      listEl.querySelector('#btn-try-semantic')?.addEventListener('click', () => {
        this.searchMode = 'semantic';
        this.syncSearchControlsUi();
        this.runSearch(this.currentQuery, false);
      });
      listEl.querySelector('#btn-empty-reset')?.addEventListener('click', () => {
        this.clearSearch();
      });
      return;
    }

    listEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    const showLibBadge = this.searchTargetLibraryId === 'all';

    for (const group of res.groups) {
      const isCollapsed = this.collapsedResultGroups.has(group.docId);
      const groupEl = document.createElement('div');
      groupEl.className = `result-group ${isCollapsed ? 'collapsed' : ''}`;
      groupEl.dataset.groupDocId = group.docId;

      const header = document.createElement('button');
      header.type = 'button';
      header.className = 'result-group-header';
      header.setAttribute('aria-expanded', String(!isCollapsed));
      const titleText = group.hasDuplicateName ? group.relativePath : group.docName;
      const lib = this.library.getLibraryById(group.libraryId ?? DEFAULT_LIBRARY_ID);
      const libTagHtml =
        showLibBadge && lib
          ? `<span class="lib-mini-tag" style="border-color: ${lib.color}; color: ${lib.color};">${escapeHtml(lib.name)}</span>`
          : '';
      const examTagHtml =
        (group.examPageCount ?? 0) > 0
          ? `<span class="badge badge-example" title="包含例题或计算页">📐 ${group.examPageCount}</span>`
          : '';

      header.innerHTML = `
        <span class="result-group-left">
          <span class="group-chevron">${isCollapsed ? '▸' : '▾'}</span>
          <span class="result-group-title" title="${escapeHtml(group.relativePath)}">📄 ${escapeHtml(titleText)}</span>
          ${libTagHtml}
        </span>
        <span class="result-group-badges">
          ${examTagHtml}
          <span class="badge badge-info">${group.hitCount} 页</span>
        </span>
      `;

      header.addEventListener('click', () => {
        if (this.collapsedResultGroups.has(group.docId)) {
          this.collapsedResultGroups.delete(group.docId);
        } else {
          this.collapsedResultGroups.add(group.docId);
        }
        this.savedResultsScrollTop = listEl.scrollTop;
        this.renderResultsPane();
      });

      groupEl.appendChild(header);

      if (!isCollapsed) {
        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'result-group-body';
        for (const hit of group.hits) {
          bodyWrap.appendChild(this.createHitCardEl(hit));
        }
        groupEl.appendChild(bodyWrap);
      }

      frag.appendChild(groupEl);
    }

    listEl.appendChild(frag);
    listEl.scrollTop = this.savedResultsScrollTop;
  }

  private createHitCardEl(hit: PageSearchHit): HTMLElement {
    const isActive =
      this.primaryReader.docId === hit.docId && this.primaryReader.pageNumber === hit.pageNumber;
    const viewMode = this.resultViewMode;

    const card = document.createElement('article');
    card.className = `hit-card hit-card-${viewMode} ${isActive ? 'active' : ''}`;
    card.dataset.docId = hit.docId;
    card.dataset.page = String(hit.pageNumber);

    let thumbBox: HTMLElement | null = null;
    if (viewMode !== 'compact') {
      thumbBox = document.createElement('div');
      thumbBox.className = viewMode === 'large' ? 'thumb-box thumb-box-large' : 'thumb-box';
      thumbBox.dataset.docId = hit.docId;
      thumbBox.dataset.page = String(hit.pageNumber);
      thumbBox.style.aspectRatio = String(Math.max(0.55, Math.min(1.85, hit.aspectRatio)));
      thumbBox.textContent = '加载预览…';
      this.thumbObserver?.observe(thumbBox);

      if (viewMode === 'thumb') {
        thumbBox.title = '悬停查看高清大图，点击跳转原页';
        thumbBox.addEventListener('mouseenter', () => {
          this.scheduleThumbHoverPreview(thumbBox!, hit.docId, hit.docName, hit.pageNumber);
        });
        thumbBox.addEventListener('mouseleave', () => {
          this.cancelThumbHoverPreview();
        });
      }
    }

    const body = document.createElement('div');
    body.className = 'hit-body';

    const meta = document.createElement('div');
    meta.className = 'hit-meta';
    const ocrBadge = hit.textSource === 'ocr' ? '<span class="badge badge-warn">OCR</span>' : '';
    const scoreBadge =
      hit.score !== undefined
        ? hit.matchType === 'semantic'
          ? `<span class="badge badge-semantic" title="离线语义相关度">语义 ${hit.score}%</span>`
          : `<span class="badge badge-ok">${hit.matchCount} 处 · ${hit.score}分</span>`
        : `<span class="badge badge-ok">${hit.matchCount} 处</span>`;

    meta.innerHTML = `
      <span class="hit-page-label">第 ${hit.pageNumber} 页</span>
      <span class="hit-meta-right">${ocrBadge} ${scoreBadge}</span>
    `;
    body.appendChild(meta);

    if (hit.examTags && hit.examTags.length > 0) {
      const tagsRow = document.createElement('div');
      tagsRow.className = 'hit-tags-row';
      tagsRow.innerHTML = hit.examTags.map((t) => renderExamTagBadge(t)).join('');
      body.appendChild(tagsRow);
    }

    for (const parts of hit.snippets) {
      const p = document.createElement('div');
      p.className = 'hit-snippet';
      p.innerHTML = parts
        .map((part) =>
          part.highlighted ? `<mark>${escapeHtml(part.text)}</mark>` : escapeHtml(part.text),
        )
        .join('');
      body.appendChild(p);
    }

    const cardFooter = document.createElement('div');
    cardFooter.className = 'hit-card-footer';

    const attachBtn = document.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'btn btn-sm btn-ghost hit-attach-btn';
    attachBtn.textContent = '📎 附加';
    attachBtn.title = '把此页（文字+截图）直接作为模型输入附加到右下角面板';
    attachBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void buildLibraryPageAttachment(this.library, hit.docId, hit.pageNumber, true).then((att) => {
        if (!att) {
          this.showToast('未能生成该页附件。');
          return;
        }
        this.aiWidget.attachPageAndOpen(att);
        this.showToast(
          `已将「${hit.docName} 第${hit.pageNumber}页」附加给模型（${att.includeImage ? '图文模式' : '文字模式'}）。`,
        );
      });
    });

    const askAiBtn = document.createElement('button');
    askAiBtn.type = 'button';
    askAiBtn.className = 'btn btn-sm btn-ghost hit-ai-btn';
    askAiBtn.textContent = '✦ 解析';
    askAiBtn.title = '在辅助面板中解析此页';
    askAiBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openPageInReader('primary', hit.docId, hit.pageNumber, hit.occurrences);
      const q = this.currentQuery.trim();
      const prompt = q
        ? `请结合「${hit.docName} 第${hit.pageNumber}页」的课件内容，详细解答：「${q}」。`
        : `请结合「${hit.docName} 第${hit.pageNumber}页」提炼核心概念、公式与例题解题要点。`;
      this.aiWidget.openAndAsk(prompt, true);
    });
    cardFooter.append(attachBtn, askAiBtn);
    body.appendChild(cardFooter);

    if (thumbBox) {
      card.append(thumbBox, body);
    } else {
      card.append(body);
    }
    card.addEventListener('click', () => {
      this.cancelThumbHoverPreview();
      this.savedResultsScrollTop = this.qs<HTMLElement>('#results-list').scrollTop;
      this.openPageInReader('primary', hit.docId, hit.pageNumber, hit.occurrences);
      this.updateActiveHitCard(hit.docId, hit.pageNumber);
      this.setMobilePane('reader');
    });

    return card;
  }

  private collectAiContextPages(prompt: string): AiContextPage[] {
    const ai = this.library.settings.ai;
    const pages: AiContextPage[] = [];
    const seen = new Set<string>();

    // 1. 优先附带当前打开的 PDF 页
    if (ai.includeCurrentPage && this.primaryReader.docId) {
      const doc = this.library.getDocById(this.primaryReader.docId);
      const pageRec = this.library.getPageRecord(
        this.primaryReader.docId,
        this.primaryReader.pageNumber,
      );
      if (doc && pageRec && pageRec.displayText.trim()) {
        seen.add(pageRec.key);
        pages.push({
          docId: doc.docId,
          docName: doc.name,
          relativePath: doc.relativePath,
          pageNumber: pageRec.pageNumber,
          text: pageRec.displayText,
          sourceLabel: '当前阅读页',
        });
      }
    }

    // 2. 用用户提问在目标资料库自动执行一次语义检索，挂载最相关页面
    if (ai.useLibraryContext) {
      const limit = Math.max(1, ai.maxContextPages);
      const queryText = prompt.trim() || this.currentQuery.trim();
      if (queryText) {
        const res = this.library.search(queryText, null, {
          targetLibraryId: this.searchTargetLibraryId,
          mode: 'hybrid',
          examFilter: 'all',
          sortMode: 'relevance',
        });
        const rankedHits = res.groups
          .flatMap((g) => g.hits)
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        for (const hit of rankedHits) {
          if (pages.length >= limit) {
            break;
          }
          const key = `${hit.docId}#${hit.pageNumber}`;
          if (seen.has(key)) {
            continue;
          }
          const pageRec = this.library.getPageRecord(hit.docId, hit.pageNumber);
          if (pageRec && pageRec.displayText.trim()) {
            seen.add(key);
            pages.push({
              docId: hit.docId,
              docName: hit.docName,
              relativePath: hit.relativePath,
              pageNumber: hit.pageNumber,
              text: pageRec.displayText,
              sourceLabel: hit.examTags?.includes('example') ? '相关例题页' : '语义检索命中',
            });
          }
        }
      }
    }

    return pages;
  }

  private updateActiveHitCard(docId: string, pageNumber: number): void {
    this.root.querySelectorAll<HTMLElement>('.hit-card').forEach((card) => {
      const match = card.dataset.docId === docId && Number(card.dataset.page) === pageNumber;
      card.classList.toggle('active', match);
    });
  }

  private returnToResults(): void {
    this.setMobilePane('results');
    const resultsList = this.qs<HTMLElement>('#results-list');
    resultsList.scrollTop = this.savedResultsScrollTop;
    const activeCard = resultsList.querySelector<HTMLElement>('.hit-card.active');
    if (activeCard) {
      activeCard.scrollIntoView({ block: 'nearest' });
    }
    this.showToast('已返回检索结果列表，当前查询词与浏览位置均已保留。');
  }

  private setMobilePane(pane: 'tree' | 'results' | 'reader'): void {
    this.qs('#pane-tree').classList.toggle('mobile-active', pane === 'tree');
    this.qs('#pane-results').classList.toggle('mobile-active', pane === 'results');
    this.qs('#pane-reader').classList.toggle('mobile-active', pane === 'reader');
    this.root.querySelectorAll<HTMLButtonElement>('[data-mobile-pane]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mobilePane === pane);
    });
  }

  private toggleDualPane(): void {
    this.dualPaneEnabled = !this.dualPaneEnabled;
    this.qs('#btn-dual-pane').classList.toggle('btn-active', this.dualPaneEnabled);
    const grid = this.qs<HTMLElement>('#reader-panes-grid');
    const secCol = this.qs<HTMLElement>('#reader-col-secondary');
    const dualResizer = this.qs<HTMLElement>('#resizer-dual');
    grid.classList.toggle('dual', this.dualPaneEnabled);
    secCol.classList.toggle('hidden', !this.dualPaneEnabled);
    dualResizer.classList.toggle('hidden', !this.dualPaneEnabled);
    this.applyPaneLayoutSizes();

    if (this.dualPaneEnabled) {
      if (!this.secondaryReader.docId && this.primaryReader.docId) {
        this.secondaryReader.docId = this.primaryReader.docId;
        this.secondaryReader.pageNumber = this.primaryReader.pageNumber;
        this.secondaryReader.occurrences = [];
      }
      this.renderReaderPane('secondary');
    }
    if (this.primaryReader.fitMode === 'fit-width' && this.primaryReader.docId) {
      void this.renderPdfCanvas('primary');
    }
  }

  private getReaderState(slot: 'primary' | 'secondary'): ReaderState {
    return slot === 'primary' ? this.primaryReader : this.secondaryReader;
  }

  private openPageInReader(
    slot: 'primary' | 'secondary',
    docId: string,
    pageNumber: number,
    explicitOccurrences?: MatchOccurrence[],
  ): void {
    const doc = this.library.getDocById(docId);
    if (!doc || doc.status === 'error') {
      return;
    }

    const clampedPage = Math.max(1, Math.min(Math.max(1, doc.pageCount), pageNumber));
    const state = this.getReaderState(slot);
    const sameDocAlreadyMounted =
      this.readerScrollMode === 'continuous' &&
      this.renderedStageMeta[slot].docId === docId &&
      this.renderedStageMeta[slot].mode === 'continuous';

    state.docId = docId;
    state.pageNumber = clampedPage;

    if (slot === 'primary') {
      void this.library.updateSessionState({
        primaryDocId: docId,
        primaryPageNumber: clampedPage,
      });
    }

    if (explicitOccurrences !== undefined) {
      state.occurrences = explicitOccurrences;
    } else if (this.lastSearchResult) {
      const terms = this.getActiveHighlightTerms();
      const pageRec = this.library.getPageRecord(docId, clampedPage);
      state.occurrences = pageRec && terms.length > 0 ? findAllOccurrences(pageRec, terms) : [];
    } else {
      state.occurrences = [];
    }
    state.activeMatchIndex = 0;

    this.renderLeftPane();
    if (sameDocAlreadyMounted) {
      this.renderReaderToolbar(slot);
      this.updateReaderPageNotice(slot, doc, clampedPage);
      this.scrollContinuousReaderToPage(slot, clampedPage, true);
      this.renderHighlightLayer(slot, true);
    } else {
      this.renderReaderPane(slot);
    }
    this.aiWidget.syncFromState();
  }

  private getActiveHighlightTerms(): string[] {
    if (!this.lastSearchResult) {
      return [];
    }
    return Array.from(
      new Set([
        ...this.lastSearchResult.query.highlightTerms,
        ...(this.lastSearchResult.extractedConcepts ?? []),
      ]),
    );
  }

  private renderReaderPane(slot: 'primary' | 'secondary'): void {
    const col = this.qs<HTMLElement>(
      slot === 'primary' ? '#reader-col-primary' : '#reader-col-secondary',
    );
    const state = this.getReaderState(slot);
    const doc = state.docId ? this.library.getDocById(state.docId) : undefined;

    if (slot === 'primary') {
      this.pageObserverPrimary?.disconnect();
      this.pageObserverPrimary = null;
    } else {
      this.pageObserverSecondary?.disconnect();
      this.pageObserverSecondary = null;
    }

    if (!doc) {
      this.renderedStageMeta[slot] = { docId: null, mode: this.readerScrollMode, zoomKey: '' };
      col.innerHTML = `
        <div class="empty-state" style="margin: auto;">
          <h3>${slot === 'primary' ? '原页连续阅读器' : '双栏对照区'}</h3>
          <p>${
            slot === 'primary'
              ? '支持 PDF / PPTX / DOCX / TXT / MD 连续滚动阅读与精准高亮（支持 Ctrl+滚轮缩放）。'
              : '可在主阅读器工具栏点击“对照”，同时对比公式页与例题页。'
          }</p>
        </div>
      `;
      return;
    }

    col.innerHTML = `
      <div class="reader-toolbar" data-toolbar="${slot}"></div>
      <div class="reader-notice hidden" data-notice="${slot}"></div>
      <div class="reader-stage ${this.readerScrollMode === 'continuous' ? 'continuous' : ''}" data-stage="${slot}"></div>
    `;

    // 支持 Ctrl + 鼠标滚轮平滑缩放原页
    const stage = col.querySelector<HTMLElement>(`[data-stage="${slot}"]`);
    stage?.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          this.adjustZoom(slot, e.deltaY < 0 ? 0.15 : -0.15);
        }
      },
      { passive: false },
    );

    this.renderReaderToolbar(slot);
    void this.renderPdfCanvas(slot);
  }

  private renderReaderToolbar(slot: 'primary' | 'secondary'): void {
    const toolbar = this.root.querySelector<HTMLElement>(`[data-toolbar="${slot}"]`);
    if (!toolbar) {
      return;
    }
    const state = this.getReaderState(slot);
    const doc = state.docId ? this.library.getDocById(state.docId) : undefined;
    if (!doc) {
      return;
    }

    const matchTotal = state.occurrences.length;
    const isBookmarked = this.library.bookmarks.some(
      (b) => b.id === `${doc.docId}#${state.pageNumber}`,
    );

    toolbar.innerHTML = `
      <div class="reader-toolbar-group">
        ${
          slot === 'primary'
            ? '<button class="btn btn-sm" data-act="back-results" type="button">← 结果</button>'
            : '<span class="badge badge-info">对照栏</span>'
        }
        <strong style="max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(doc.relativePath)}">
          ${escapeHtml(doc.name)}
        </strong>
      </div>

      <div class="reader-toolbar-group">
        ${
          matchTotal > 0
            ? `
              <button class="btn btn-sm" data-act="prev-match" type="button">上一处</button>
              <span style="font-size: 12px; font-weight: 600;" data-match-indicator="${slot}">
                ${state.activeMatchIndex + 1}/${matchTotal}
              </span>
              <button class="btn btn-sm" data-act="next-match" type="button">下一处</button>
            `
            : ''
        }

        <button class="btn btn-sm" data-act="prev-page" type="button" ${state.pageNumber <= 1 ? 'disabled' : ''}>上页</button>
        <input
          class="page-jump-input"
          data-act="page-jump"
          type="number"
          min="1"
          max="${doc.pageCount}"
          value="${state.pageNumber}"
          aria-label="页码跳转"
        />
        <span style="font-size: 12px; color: var(--text-muted);">/${doc.pageCount}</span>
        <button class="btn btn-sm" data-act="next-page" type="button" ${state.pageNumber >= doc.pageCount ? 'disabled' : ''}>下页</button>

        <button
          class="btn btn-sm ${this.readerScrollMode === 'continuous' ? 'btn-active' : ''}"
          data-act="toggle-scroll-mode"
          type="button"
          title="切换连续垂直滚动或单页翻页模式"
        >${this.readerScrollMode === 'continuous' ? '连续' : '单页'}</button>

        <button class="btn btn-sm" data-act="zoom-out" type="button" title="缩小">-</button>
        <select class="zoom-select" data-act="zoom-select" aria-label="缩放比例">
          <option value="fit-width" ${state.fitMode === 'fit-width' ? 'selected' : ''}>适应宽</option>
          <option value="0.75" ${state.fitMode === 'manual' && Math.abs(state.zoom - 0.75) < 0.05 ? 'selected' : ''}>75%</option>
          <option value="1" ${state.fitMode === 'manual' && Math.abs(state.zoom - 1) < 0.05 ? 'selected' : ''}>100%</option>
          <option value="1.25" ${state.fitMode === 'manual' && Math.abs(state.zoom - 1.25) < 0.05 ? 'selected' : ''}>125%</option>
          <option value="1.5" ${state.fitMode === 'manual' && Math.abs(state.zoom - 1.5) < 0.05 ? 'selected' : ''}>150%</option>
          <option value="2" ${state.fitMode === 'manual' && Math.abs(state.zoom - 2) < 0.05 ? 'selected' : ''}>200%</option>
          <option value="2.5" ${state.fitMode === 'manual' && Math.abs(state.zoom - 2.5) < 0.05 ? 'selected' : ''}>250%</option>
        </select>
        <button class="btn btn-sm" data-act="zoom-in" type="button" title="放大">+</button>

        <button class="btn btn-sm" data-act="copy-text" type="button" title="复制本页提取文字">📋 复制</button>
        <button class="btn btn-sm" data-act="similar-pages" type="button" title="查找与本页知识点相关的其他例题或课件页">🔗 相似页</button>
        <button class="btn btn-sm ${isBookmarked ? 'btn-active' : ''}" data-act="bookmark" type="button">
          ${isBookmarked ? '★ 已藏' : '☆ 收藏'}
        </button>

        ${
          doc.format === 'images'
            ? '<button class="btn btn-sm" data-act="append-photos" type="button" title="向当前照片文档继续追加照片并自动 OCR">+ 照片</button>'
            : ''
        }

        ${
          slot === 'primary'
            ? '<button class="btn btn-sm" data-act="send-secondary" type="button" title="发送到右侧对照栏">对照</button><button class="btn btn-sm" data-act="attach-page-ai" type="button" title="把当前这一页（PPT/PDF/照片/文档）作为文件输入附加给右下角模型">📎 附加此页</button><button class="btn btn-sm" data-act="ask-ai-page" type="button" title="在辅助面板中讲解本页公式与考点">✦</button>'
            : ''
        }
      </div>
    `;

    toolbar.querySelector('[data-act="back-results"]')?.addEventListener('click', () => {
      this.returnToResults();
    });
    toolbar.querySelector('[data-act="prev-match"]')?.addEventListener('click', () => {
      this.stepMatch(slot, -1);
    });
    toolbar.querySelector('[data-act="next-match"]')?.addEventListener('click', () => {
      this.stepMatch(slot, 1);
    });
    toolbar.querySelector('[data-act="prev-page"]')?.addEventListener('click', () => {
      this.stepPage(slot, -1);
    });
    toolbar.querySelector('[data-act="next-page"]')?.addEventListener('click', () => {
      this.stepPage(slot, 1);
    });
    toolbar.querySelector('[data-act="toggle-scroll-mode"]')?.addEventListener('click', () => {
      this.readerScrollMode = this.readerScrollMode === 'continuous' ? 'single' : 'continuous';
      void this.library.updateSessionState({ readerScrollMode: this.readerScrollMode });
      this.renderReaderPane('primary');
      if (this.dualPaneEnabled && this.secondaryReader.docId) {
        this.renderReaderPane('secondary');
      }
    });
    toolbar.querySelector('[data-act="zoom-out"]')?.addEventListener('click', () => {
      this.adjustZoom(slot, -0.2);
    });
    toolbar.querySelector('[data-act="zoom-in"]')?.addEventListener('click', () => {
      this.adjustZoom(slot, 0.2);
    });
    toolbar.querySelector('[data-act="copy-text"]')?.addEventListener('click', () => {
      const rec = this.library.getPageRecord(doc.docId, state.pageNumber);
      if (!rec?.displayText.trim()) {
        this.showToast('本页暂无可复制的提取文本（可能是纯图扫描页）。');
        return;
      }
      void navigator.clipboard.writeText(rec.displayText).then(() => {
        this.showToast(
          `已复制「${doc.name} 第 ${state.pageNumber} 页」文字（${rec.displayText.length} 字）。`,
        );
      });
    });
    toolbar.querySelector('[data-act="similar-pages"]')?.addEventListener('click', () => {
      this.openSimilarPagesModal(doc.docId, state.pageNumber);
    });
    toolbar.querySelector('[data-act="bookmark"]')?.addEventListener('click', () => {
      this.openBookmarkModal(doc.docId, state.pageNumber);
    });
    toolbar.querySelector('[data-act="append-photos"]')?.addEventListener('click', () => {
      void renderCustomPhotoDocModal(this.qs('#modal-root'), this.library, doc, {
        onClose: () => this.closeModal(),
        onCreated: (updatedDoc, msg) => {
          this.closeModal();
          this.showToast(msg);
          this.renderedStageMeta[slot] = { docId: null, mode: this.readerScrollMode, zoomKey: '' };
          this.openPageInReader(slot, updatedDoc.docId, updatedDoc.pageCount, []);
        },
      });
    });
    toolbar.querySelector('[data-act="send-secondary"]')?.addEventListener('click', () => {
      if (!this.dualPaneEnabled) {
        this.toggleDualPane();
      }
      this.openPageInReader('secondary', doc.docId, state.pageNumber, state.occurrences);
    });
    toolbar.querySelector('[data-act="attach-page-ai"]')?.addEventListener('click', () => {
      void buildLibraryPageAttachment(this.library, doc.docId, state.pageNumber, true).then(
        (att) => {
          if (!att) {
            this.showToast('未能生成当前页面附件。');
            return;
          }
          this.aiWidget.attachPageAndOpen(att);
          this.showToast(
            `已附加「${doc.name} 第${state.pageNumber}页」给模型（${att.includeImage ? '文字+图片' : '纯文字'}），请输入你的问题。`,
          );
        },
      );
    });
    toolbar.querySelector('[data-act="ask-ai-page"]')?.addEventListener('click', () => {
      this.aiWidget.openAndAsk(
        `请详细讲解当前阅读页「${doc.name} 第${state.pageNumber}页」的核心概念、公式含义，以及适合简答题/计算题的记忆与解题要点。`,
        true,
      );
    });

    const pageJump = toolbar.querySelector<HTMLInputElement>('[data-act="page-jump"]');
    pageJump?.addEventListener('change', () => {
      const target = Number(pageJump.value);
      if (Number.isFinite(target)) {
        this.openPageInReader(slot, doc.docId, Math.round(target));
      }
    });

    const zoomSelect = toolbar.querySelector<HTMLSelectElement>('[data-act="zoom-select"]');
    zoomSelect?.addEventListener('change', () => {
      if (zoomSelect.value === 'fit-width') {
        this.setZoom(slot, state.zoom, 'fit-width');
      } else {
        this.setZoom(slot, Number(zoomSelect.value) || 1.25, 'manual');
      }
    });
  }

  private openSimilarPagesModal(docId: string, pageNumber: number): void {
    const doc = this.library.getDocById(docId);
    if (!doc) {
      return;
    }
    const targetLibId = this.searchTargetLibraryId === 'all' ? 'all' : this.library.activeLibraryId;
    const similar = this.library.findSimilarPagesFor(docId, pageNumber, targetLibId, 8);
    const modalRoot = this.qs<HTMLElement>('#modal-root');

    const itemsHtml =
      similar.length === 0
        ? '<p style="font-size: 13px; color: var(--text-muted);">当前资料库中暂未找到与本页高关联的其他页面。</p>'
        : `<ul class="check-list">
            ${similar
              .map(
                (s) => `
              <li class="check-item similar-item" data-sim-doc="${escapeHtml(s.doc.docId)}" data-sim-page="${s.page.pageNumber}">
                <div>
                  <strong>📄 ${escapeHtml(s.doc.name)} · 第 ${s.page.pageNumber} 页</strong>
                  <div style="font-size: 12px; color: var(--text-secondary); margin-top: 2px;">
                    共同概念：${escapeHtml(s.sharedTerms.join(' · '))}
                  </div>
                  <div style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">
                    ${escapeHtml(s.page.displayText.slice(0, 90))}${s.page.displayText.length > 90 ? '…' : ''}
                  </div>
                </div>
                <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 4px;">
                  <span class="badge badge-semantic">关联 ${Math.round(s.score * 100)}%</span>
                  <button type="button" class="btn btn-sm" data-sim-dual="${escapeHtml(s.doc.docId)}" data-sim-dual-page="${s.page.pageNumber}">对照栏打开</button>
                </div>
              </li>
            `,
              )
              .join('')}
          </ul>`;

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="sim-backdrop">
        <div class="modal-card modal-card-wide">
          <div class="modal-header">
            <h2 class="modal-title">🔗 关联页与相似例题推荐</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <p style="margin-top: 0; font-size: 13px; color: var(--text-secondary);">
            基于「${escapeHtml(doc.name)} · 第 ${pageNumber} 页」自动匹配同知识点课件与例题页：
          </p>
          ${itemsHtml}
          <div class="modal-footer">
            <button id="modal-ok" class="btn btn-primary" type="button">关闭</button>
          </div>
        </div>
      </div>
    `;

    modalRoot.querySelector('#modal-close')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#modal-ok')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#sim-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.closeModal();
      }
    });

    modalRoot.querySelectorAll<HTMLElement>('[data-sim-doc]').forEach((li) => {
      li.addEventListener('click', () => {
        const dId = li.dataset.simDoc;
        const pNum = Number(li.dataset.simPage);
        if (dId && Number.isFinite(pNum)) {
          this.openPageInReader('primary', dId, pNum, []);
          this.closeModal();
        }
      });
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-sim-dual]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const dId = btn.dataset.simDual;
        const pNum = Number(btn.dataset.simDualPage);
        if (dId && Number.isFinite(pNum)) {
          if (!this.dualPaneEnabled) {
            this.toggleDualPane();
          }
          this.openPageInReader('secondary', dId, pNum, []);
          this.closeModal();
        }
      });
    });
  }

  private isDocEnhanceEnabled(doc: DocumentRecord | undefined): boolean {
    if (!doc) {
      return false;
    }
    if (doc.imageEnhanceEnabled !== undefined) {
      return doc.imageEnhanceEnabled;
    }
    const enh = this.library.settings.imageEnhance;
    return Boolean(enh.enabled && enh.autoApplyInReader);
  }

  private getEnhanceConfigFingerprint(): string {
    const e = this.library.settings.imageEnhance;
    return `${e.perspectiveAndDeskew ? 1 : 0}${e.deblur ? 1 : 0}${e.illuminationAndContrast ? 1 : 0}-${e.preset}`;
  }

  private setDocImageEnhanceOverride(docId: string, enabled: boolean | undefined): void {
    const doc = this.library.getDocById(docId);
    if (!doc) {
      return;
    }
    void this.library.setDocumentImageEnhance(docId, enabled).then(() => {
      if (this.primaryReader.docId === docId) {
        this.renderedStageMeta.primary = { docId: null, mode: this.readerScrollMode, zoomKey: '' };
        this.renderReaderPane('primary');
      }
      if (this.dualPaneEnabled && this.secondaryReader.docId === docId) {
        this.renderedStageMeta.secondary = {
          docId: null,
          mode: this.readerScrollMode,
          zoomKey: '',
        };
        this.renderReaderPane('secondary');
      }
      if (enabled === true) {
        this.showToast(`已对「${doc.name}」单独开启离线画质增强（畸变纠正 + 去模糊）。`);
      } else if (enabled === false) {
        this.showToast(`已对「${doc.name}」关闭画质增强，恢复原始画面。`);
      } else {
        this.showToast(`「${doc.name}」已恢复跟随全局画质增强设置。`);
      }
    });
  }

  private toggleDocImageEnhance(docId: string): void {
    const doc = this.library.getDocById(docId);
    if (!doc) {
      return;
    }
    const nextEnabled = !this.isDocEnhanceEnabled(doc);
    this.setDocImageEnhanceOverride(docId, nextEnabled);
  }

  private applyEnhanceToScannedPdfCanvas(
    canvas: HTMLCanvasElement,
    docId: string,
    pageNumber: number,
  ): void {
    const doc = this.library.getDocById(docId);
    if (!doc || !this.isDocEnhanceEnabled(doc)) {
      return;
    }
    // 若用户通过右键对该文件显式开启画质增强，则对所有页生效（兼容双层扫描 PDF）；
    // 否则仅对无文字/OCR 扫描页生效，避免干扰普通电子版 PPT/PDF
    if (doc.imageEnhanceEnabled !== true) {
      const rec = this.library.getPageRecord(docId, pageNumber);
      if (!rec || (rec.textSource !== 'none' && rec.textSource !== 'ocr')) {
        return;
      }
    }
    try {
      const { canvas: outCanvas } = enhanceCanvas(canvas, this.library.settings.imageEnhance);
      const ctx = canvas.getContext('2d');
      if (ctx && outCanvas.width > 0 && outCanvas.height > 0) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(outCanvas, 0, 0, canvas.width, canvas.height);
        ctx.restore();
      }
    } catch {
      // 忽略异常以保留原始渲染画面
    }
  }

  private updateReaderPageNotice(
    slot: 'primary' | 'secondary',
    doc: DocumentRecord,
    pageNumber: number,
  ): void {
    const noticeEl = this.root.querySelector<HTMLElement>(`[data-notice="${slot}"]`);
    if (!noticeEl) {
      return;
    }
    const fmt = doc.format ?? 'pdf';
    const pageRec = this.library.getPageRecord(doc.docId, pageNumber);
    const enhOn = this.isDocEnhanceEnabled(doc);
    const enhBtnsHtml = `
      <button class="btn btn-sm ${enhOn ? 'btn-active' : ''}" data-toggle-reader-enhance="1" type="button" title="针对当前文件单独开关画质增强（畸变纠正 + 去模糊）">${enhOn ? '✨ 本文件增强：开' : '✨ 增强本文件'}</button>
      <button class="btn btn-sm btn-ghost" data-open-enhance-cfg="1" type="button" title="在设置中微调畸变纠正、去模糊与风格预设">⚙️ 调画质</button>
    `;

    const bindEnhanceNoticeBtns = (): void => {
      noticeEl.querySelector('[data-toggle-reader-enhance]')?.addEventListener('click', () => {
        this.toggleDocImageEnhance(doc.docId);
      });
      noticeEl.querySelector('[data-open-enhance-cfg]')?.addEventListener('click', () => {
        void this.openSettingsModal('enhance');
      });
    };

    if (fmt === 'images') {
      noticeEl.classList.remove('hidden');
      const statusText =
        pageRec?.textSource === 'ocr'
          ? `第 ${pageNumber} 页照片 · 已离线 OCR 识别（${pageRec.displayText.length} 字，支持精确与语义检索）`
          : pageRec?.textSource === 'pdf-text'
            ? `第 ${pageNumber} 页照片 · 已填写检索文字（${pageRec.displayText.length} 字）`
            : `第 ${pageNumber} 页照片 · 尚未识别文字，可点右侧离线 OCR 或手动补充检索文字`;
      noticeEl.innerHTML = `
        <span>${escapeHtml(statusText)}</span>
        <span style="display: inline-flex; gap: 6px; flex-wrap: wrap;">
          ${enhBtnsHtml}
          <button class="btn btn-sm btn-primary" data-inline-ocr="1" type="button">🔍 离线 OCR 识别本页</button>
          <button class="btn btn-sm" data-edit-page-text="1" type="button">✏️ 编辑检索文字</button>
        </span>
      `;
      bindEnhanceNoticeBtns();
      noticeEl.querySelector('[data-inline-ocr]')?.addEventListener('click', () => {
        void this.library.runOcrOnPage(doc.docId, pageNumber).then((res) => {
          this.showToast(res.message);
          if (res.ok) {
            this.renderedStageMeta[slot] = {
              docId: null,
              mode: this.readerScrollMode,
              zoomKey: '',
            };
            this.openPageInReader(slot, doc.docId, pageNumber);
          }
        });
      });
      noticeEl.querySelector('[data-edit-page-text]')?.addEventListener('click', () => {
        this.openEditPageTextModal(slot, doc.docId, pageNumber);
      });
      return;
    }

    if (fmt !== 'pdf') {
      noticeEl.classList.add('hidden');
      return;
    }

    if (pageRec && pageRec.textSource === 'none') {
      noticeEl.classList.remove('hidden');
      noticeEl.innerHTML = `
        <span>第 ${pageNumber} 页无内嵌文字层（扫描/纯图页），可开启画质增强或执行离线 OCR 识别。</span>
        <span style="display: inline-flex; gap: 6px; flex-wrap: wrap;">
          ${enhBtnsHtml}
          <button class="btn btn-sm btn-primary" data-inline-ocr="1" type="button">🔍 离线 OCR 识别本页</button>
        </span>
      `;
      bindEnhanceNoticeBtns();
      noticeEl.querySelector('[data-inline-ocr]')?.addEventListener('click', () => {
        void this.library.runOcrOnPage(doc.docId, pageNumber).then((res) => {
          this.showToast(res.message);
          if (res.ok) {
            this.openPageInReader(slot, doc.docId, pageNumber);
          }
        });
      });
    } else if (pageRec && pageRec.textSource === 'ocr') {
      noticeEl.classList.remove('hidden');
      noticeEl.innerHTML = `
        <span>提示：第 ${pageNumber} 页为扫描/OCR 识别页（支持搜索、高亮与划词选中）。</span>
        <span style="display: inline-flex; gap: 6px; flex-wrap: wrap;">
          ${enhBtnsHtml}
        </span>
      `;
      bindEnhanceNoticeBtns();
    } else if (doc.imageEnhanceEnabled === true) {
      noticeEl.classList.remove('hidden');
      noticeEl.innerHTML = `
        <span>已对本 PDF 单独开启离线画质增强（畸变纠正 + 去模糊 + 去阴影）。</span>
        <span style="display: inline-flex; gap: 6px; flex-wrap: wrap;">
          ${enhBtnsHtml}
        </span>
      `;
      bindEnhanceNoticeBtns();
    } else {
      noticeEl.classList.add('hidden');
    }
  }

  private openEditPageTextModal(
    slot: 'primary' | 'secondary',
    docId: string,
    pageNumber: number,
  ): void {
    const doc = this.library.getDocById(docId);
    const pageRec = this.library.getPageRecord(docId, pageNumber);
    if (!doc || !pageRec) {
      return;
    }
    const modalRoot = this.qs<HTMLElement>('#modal-root');
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="edit-text-backdrop">
        <div class="modal-card modal-card-wide">
          <div class="modal-header">
            <h2 class="modal-title">✏️ 编辑照片页检索文字（${escapeHtml(doc.name)} · 第 ${pageNumber} 页）</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <p style="margin-top: 0; font-size: 12px; color: var(--text-secondary);">
            可修正离线 OCR 识别的公式或手写字，或补充自定义关键词；保存后立即支持精确语句搜索与语义检索。
          </p>
          <textarea id="edit-page-textarea" class="note-textarea" style="min-height: 200px;">${escapeHtml(pageRec.displayText)}</textarea>
          <div class="modal-footer">
            <button id="modal-cancel" class="btn" type="button">取消</button>
            <button id="modal-save-page-text" class="btn btn-primary" type="button">保存并更新索引</button>
          </div>
        </div>
      </div>
    `;
    const close = (): void => this.closeModal();
    modalRoot.querySelector('#modal-close')?.addEventListener('click', close);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', close);
    modalRoot.querySelector('#edit-text-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        close();
      }
    });
    modalRoot.querySelector('#modal-save-page-text')?.addEventListener('click', () => {
      const nextText = (modalRoot.querySelector('#edit-page-textarea') as HTMLTextAreaElement)
        .value;
      void this.library.updatePageManualText(docId, pageNumber, nextText).then(() => {
        close();
        this.showToast(`已更新「${doc.name} 第 ${pageNumber} 页」检索文字。`);
        this.updateReaderPageNotice(slot, doc, pageNumber);
        if (this.currentQuery.trim() || this.examFilter !== 'all') {
          this.runSearch(this.currentQuery, false);
        }
      });
    });
  }

  private scrollContinuousReaderToPage(
    slot: 'primary' | 'secondary',
    pageNumber: number,
    smooth = false,
  ): void {
    const stageEl = this.root.querySelector<HTMLElement>(`[data-stage="${slot}"]`);
    const slotEl = stageEl?.querySelector<HTMLElement>(`[data-page-slot="${pageNumber}"]`);
    if (slotEl) {
      slotEl.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  private attachContinuousScrollTracker(
    slot: 'primary' | 'secondary',
    stageEl: HTMLElement,
    doc: DocumentRecord,
  ): void {
    let rafId: number | null = null;
    stageEl.addEventListener('scroll', () => {
      if (rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const stageRect = stageEl.getBoundingClientRect();
        const anchorY = stageRect.top + stageRect.height * 0.25;
        const slots = stageEl.querySelectorAll<HTMLElement>('[data-page-slot]');
        let bestPage = this.getReaderState(slot).pageNumber;
        let bestDist = Infinity;

        slots.forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.bottom < stageRect.top || r.top > stageRect.bottom) {
            return;
          }
          const dist = Math.abs(r.top - anchorY);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = Number(el.dataset.pageSlot) || bestPage;
          }
        });

        const state = this.getReaderState(slot);
        if (bestPage !== state.pageNumber) {
          state.pageNumber = bestPage;
          if (slot === 'primary') {
            void this.library.updateSessionState({ primaryPageNumber: bestPage });
          }
          const terms = this.getActiveHighlightTerms();
          const rec = this.library.getPageRecord(doc.docId, bestPage);
          state.occurrences = rec && terms.length > 0 ? findAllOccurrences(rec, terms) : [];
          state.activeMatchIndex = 0;
          this.renderReaderToolbar(slot);
          this.updateReaderPageNotice(slot, doc, bestPage);
          this.aiWidget.syncFromState();
        }
      });
    });
  }

  private renderRichDocumentStage(
    slot: 'primary' | 'secondary',
    stageEl: HTMLElement,
    doc: DocumentRecord,
  ): void {
    const state = this.getReaderState(slot);
    const fmt = doc.format ?? 'text';
    const isContinuous = this.readerScrollMode === 'continuous';
    const terms = this.getActiveHighlightTerms();
    const fontScale = Math.max(0.75, Math.min(1.9, state.fitMode === 'fit-width' ? 1 : state.zoom));

    const targetPages: number[] = isContinuous
      ? Array.from({ length: doc.pageCount }, (_, i) => i + 1)
      : [state.pageNumber];

    stageEl.innerHTML = '';
    const stack = document.createElement('div');
    stack.className = 'rich-continuous-stack';
    stack.style.fontSize = `${Math.round(14 * fontScale)}px`;

    for (const pageNum of targetPages) {
      const pageRec = this.library.getPageRecord(doc.docId, pageNum);
      const card = document.createElement('section');
      card.className = `rich-page-card ${fmt === 'pptx' || fmt === 'ppt' ? 'rich-slide-card' : ''}`;
      card.dataset.pageSlot = String(pageNum);

      const head = document.createElement('div');
      head.className = 'rich-page-header';
      head.innerHTML = `
        <span>${renderFormatBadge(fmt)} <strong>第 ${pageNum} / ${doc.pageCount} 页</strong>${pageRec?.pageTitle ? ` · ${escapeHtml(pageRec.pageTitle)}` : ''}</span>
      `;

      const body = document.createElement('div');
      body.className = 'rich-page-body';
      body.dataset.richBodyPage = String(pageNum);
      body.innerHTML =
        pageRec?.richHtml ??
        `<div class="rich-doc-content"><p class="rich-p">${escapeHtml(pageRec?.displayText ?? '（无内容）')}</p></div>`;

      if (terms.length > 0) {
        const activeIdx = pageNum === state.pageNumber ? state.activeMatchIndex : -1;
        highlightTermsInRichContainer(body, terms, activeIdx >= 0 ? activeIdx : 0);
        if (activeIdx < 0) {
          body
            .querySelectorAll('.rich-hl-mark.active')
            .forEach((m) => m.classList.remove('active'));
        }
      }

      card.append(head, body);
      stack.appendChild(card);
    }

    stageEl.appendChild(stack);
    this.renderedStageMeta[slot] = {
      docId: doc.docId,
      mode: this.readerScrollMode,
      zoomKey: `${state.fitMode}:${state.zoom}`,
    };

    if (isContinuous) {
      this.attachContinuousScrollTracker(slot, stageEl, doc);
      this.scrollContinuousReaderToPage(slot, state.pageNumber, false);
    }

    const activeMark = stageEl.querySelector<HTMLElement>(
      `[data-page-slot="${state.pageNumber}"] .rich-hl-mark.active`,
    );
    if (activeMark) {
      activeMark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  private renderPhotoAlbumStage(
    slot: 'primary' | 'secondary',
    stageEl: HTMLElement,
    doc: DocumentRecord,
  ): void {
    const state = this.getReaderState(slot);
    const isContinuous = this.readerScrollMode === 'continuous';
    const availWidth = Math.max(280, stageEl.clientWidth - 44);
    const targetWidthPx =
      state.fitMode === 'fit-width'
        ? availWidth
        : Math.max(240, Math.round(availWidth * Math.max(0.5, Math.min(2.6, state.zoom)) * 0.85));

    const targetPages: number[] = isContinuous
      ? Array.from({ length: doc.pageCount }, (_, i) => i + 1)
      : [state.pageNumber];

    stageEl.innerHTML = '';
    const stack = document.createElement('div');
    stack.className = 'pdf-continuous-stack';

    for (const p of targetPages) {
      const rec = this.library.getPageRecord(doc.docId, p);
      const ratio = rec?.aspectRatio && rec.aspectRatio > 0.2 ? rec.aspectRatio : 0.75;
      const estH = Math.max(120, Math.round(targetWidthPx / ratio));

      const pageShell = document.createElement('div');
      pageShell.className = 'pdf-continuous-item';
      pageShell.dataset.pageSlot = String(p);

      const pageBadge = document.createElement('div');
      pageBadge.className = 'pdf-page-divider-label';
      pageBadge.textContent = `第 ${p} / ${doc.pageCount} 页${rec?.pageTitle ? ` · ${rec.pageTitle}` : ''}`;

      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page-wrapper';
      wrapper.dataset.wrapper = slot;
      wrapper.dataset.wrapperPage = String(p);
      wrapper.style.width = `${targetWidthPx}px`;
      wrapper.style.height = `${estH}px`;

      const hl = document.createElement('div');
      hl.className = 'highlight-layer';
      hl.dataset.hl = slot;
      hl.dataset.hlPage = String(p);

      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer ocr-text-layer';
      textLayer.dataset.textLayer = slot;
      textLayer.dataset.textPage = String(p);

      if (rec?.imageDataUrl) {
        const img = document.createElement('img');
        img.className = 'photo-page-img';
        const cacheKey = `${doc.docId}#${p}@${this.getEnhanceConfigFingerprint()}`;
        const wantEnhance = this.isDocEnhanceEnabled(doc);
        const cachedEnhanced = wantEnhance ? this.enhancedPhotoCache.get(cacheKey) : undefined;
        img.src = cachedEnhanced ?? rec.imageDataUrl;
        img.alt = `${doc.name} 第 ${p} 页`;
        img.onload = () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const realH = Math.round((targetWidthPx * img.naturalHeight) / img.naturalWidth);
            wrapper.style.height = `${realH}px`;
            this.renderOcrSelectableLayer(textLayer, rec, targetWidthPx, realH);
          }
        };
        wrapper.appendChild(img);

        if (wantEnhance && !cachedEnhanced) {
          const origUrl = rec.imageDataUrl;
          void enhanceImageDataUrl(origUrl, this.library.settings.imageEnhance, 1800)
            .then((res) => {
              if (this.enhancedPhotoCache.size > 40) {
                const firstKey = this.enhancedPhotoCache.keys().next().value;
                if (firstKey) {
                  this.enhancedPhotoCache.delete(firstKey);
                }
              }
              this.enhancedPhotoCache.set(cacheKey, res.dataUrl);
              if (this.isDocEnhanceEnabled(this.library.getDocById(doc.docId)) && img.isConnected) {
                img.src = res.dataUrl;
              }
            })
            .catch(() => {
              // 忽略增强失败，保留原图
            });
        }
      }

      this.renderOcrSelectableLayer(textLayer, rec, targetWidthPx, estH);
      wrapper.append(hl, textLayer);
      pageShell.append(pageBadge, wrapper);
      stack.appendChild(pageShell);
    }

    stageEl.appendChild(stack);
    this.renderedStageMeta[slot] = {
      docId: doc.docId,
      mode: this.readerScrollMode,
      zoomKey: `${state.fitMode}:${state.zoom}`,
    };

    if (isContinuous) {
      this.attachContinuousScrollTracker(slot, stageEl, doc);
      this.scrollContinuousReaderToPage(slot, state.pageNumber, false);
    }

    for (const p of targetPages) {
      this.renderHighlightForPage(slot, doc.docId, p, p === state.pageNumber);
    }
  }

  private async renderPdfCanvas(slot: 'primary' | 'secondary'): Promise<void> {
    const state = this.getReaderState(slot);
    if (!state.docId) {
      return;
    }
    const doc = this.library.getDocById(state.docId);
    if (!doc) {
      return;
    }

    const seq = slot === 'primary' ? (this.renderSeqPrimary += 1) : (this.renderSeqSecondary += 1);
    const noticeEl = this.root.querySelector<HTMLElement>(`[data-notice="${slot}"]`);
    const stageEl = this.root.querySelector<HTMLElement>(`[data-stage="${slot}"]`);
    if (!noticeEl || !stageEl) {
      return;
    }

    // 1. 照片集文档（format === 'images'）：连续/单页照片堆栈 + OCR 高亮层
    const fmt = doc.format ?? 'pdf';
    if (fmt === 'images') {
      this.updateReaderPageNotice(slot, doc, state.pageNumber);
      this.renderPhotoAlbumStage(slot, stageEl, doc);
      return;
    }

    // 2. 非 PDF 文档（PPTX / DOCX / DOC / PPT / MD / TXT）：富文本连续/单页阅读器
    if (fmt !== 'pdf') {
      noticeEl.classList.add('hidden');
      this.renderRichDocumentStage(slot, stageEl, doc);
      return;
    }

    // 2. PDF 原文件授权状态检查
    if (doc.status === 'needs-reauth' || !this.library.pdfService.hasSource(doc.docId)) {
      noticeEl.classList.remove('hidden');
      noticeEl.innerHTML = `
        <span>索引已恢复，但当前会话尚未获得此 PDF 原文件的读取授权。</span>
        <button class="btn btn-sm btn-primary" data-inline-reauth="1" type="button">重新授权 / 重选文件</button>
      `;
      noticeEl.querySelector('[data-inline-reauth]')?.addEventListener('click', () => {
        if (doc.hasFileHandle) {
          void this.handleReauthorizeHandles();
        } else {
          this.qs<HTMLInputElement>('#reverify-input').click();
        }
      });
      stageEl.innerHTML = '';
      return;
    }

    this.updateReaderPageNotice(slot, doc, state.pageNumber);

    let scale = state.zoom;
    const baseDims = await this.library.pdfService.getPageBaseDimensions(
      doc.docId,
      state.pageNumber,
    );
    const latestSeqAfterDims = slot === 'primary' ? this.renderSeqPrimary : this.renderSeqSecondary;
    if (seq !== latestSeqAfterDims) {
      return;
    }

    const baseWidth = baseDims?.width && baseDims.width > 0 ? baseDims.width : 595;
    if (state.fitMode === 'fit-width') {
      const availWidth = Math.max(280, stageEl.clientWidth - 44);
      scale = Math.max(0.5, Math.min(2.6, availWidth / baseWidth));
      state.zoom = Math.round(scale * 100) / 100;
    }

    const targetWidthPx = Math.floor(baseWidth * scale);

    // 3. 单页模式
    if (this.readerScrollMode === 'single') {
      stageEl.innerHTML = `
        <div class="pdf-page-wrapper" data-wrapper="${slot}" data-page-slot="${state.pageNumber}">
          <canvas class="pdf-canvas" data-canvas="${slot}" data-page="${state.pageNumber}"></canvas>
          <div class="highlight-layer" data-hl="${slot}" data-hl-page="${state.pageNumber}"></div>
          <div class="textLayer pdf-text-layer" data-text-layer="${slot}" data-text-page="${state.pageNumber}"></div>
        </div>
      `;
      const wrapperEl = stageEl.querySelector<HTMLElement>(`[data-wrapper="${slot}"]`);
      const canvas = stageEl.querySelector<HTMLCanvasElement>(`[data-canvas="${slot}"]`);
      const textLayerEl = stageEl.querySelector<HTMLElement>(`[data-text-layer="${slot}"]`);
      if (!wrapperEl || !canvas) {
        return;
      }
      const rendered = await this.library.pdfService.renderPageToCanvas(
        doc.docId,
        state.pageNumber,
        canvas,
        scale,
      );
      const latestSeq = slot === 'primary' ? this.renderSeqPrimary : this.renderSeqSecondary;
      if (!rendered || seq !== latestSeq) {
        return;
      }
      this.applyEnhanceToScannedPdfCanvas(canvas, doc.docId, state.pageNumber);
      wrapperEl.style.width = `${rendered.cssWidth}px`;
      wrapperEl.style.height = `${rendered.cssHeight}px`;
      wrapperEl.style.setProperty('--scale-factor', String(scale));
      this.renderedStageMeta[slot] = {
        docId: doc.docId,
        mode: 'single',
        zoomKey: `${state.fitMode}:${scale}`,
      };
      this.renderHighlightLayer(slot, true);
      if (textLayerEl) {
        void this.library.pdfService
          .renderPageTextLayer(doc.docId, state.pageNumber, textLayerEl, scale)
          .then((hasNativeText) => {
            if (!hasNativeText) {
              const rec = this.library.getPageRecord(doc.docId, state.pageNumber);
              this.renderOcrSelectableLayer(
                textLayerEl,
                rec,
                rendered.cssWidth,
                rendered.cssHeight,
              );
            }
          });
      }
      return;
    }

    // 4. 连续滚动模式：按真实宽高比预建全部页占位，IntersectionObserver 懒加载可视页±2
    stageEl.innerHTML = '';
    const stack = document.createElement('div');
    stack.className = 'pdf-continuous-stack';

    for (let p = 1; p <= doc.pageCount; p += 1) {
      const rec = this.library.getPageRecord(doc.docId, p);
      const ratio = rec?.aspectRatio && rec.aspectRatio > 0.2 ? rec.aspectRatio : 0.707;
      const estH = Math.max(120, Math.round(targetWidthPx / ratio));

      const pageShell = document.createElement('div');
      pageShell.className = 'pdf-continuous-item';
      pageShell.dataset.pageSlot = String(p);

      const pageBadge = document.createElement('div');
      pageBadge.className = 'pdf-page-divider-label';
      pageBadge.textContent = `第 ${p} / ${doc.pageCount} 页`;

      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page-wrapper';
      wrapper.dataset.wrapper = slot;
      wrapper.dataset.wrapperPage = String(p);
      wrapper.style.width = `${targetWidthPx}px`;
      wrapper.style.height = `${estH}px`;

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.dataset.canvas = slot;
      canvas.dataset.page = String(p);

      const hl = document.createElement('div');
      hl.className = 'highlight-layer';
      hl.dataset.hl = slot;
      hl.dataset.hlPage = String(p);

      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer pdf-text-layer';
      textLayer.dataset.textLayer = slot;
      textLayer.dataset.textPage = String(p);

      wrapper.append(canvas, hl, textLayer);
      pageShell.append(pageBadge, wrapper);
      stack.appendChild(pageShell);
    }

    stageEl.appendChild(stack);
    this.renderedStageMeta[slot] = {
      docId: doc.docId,
      mode: 'continuous',
      zoomKey: `${state.fitMode}:${scale}`,
    };

    const renderVisiblePage = async (pageNum: number): Promise<void> => {
      const latest = slot === 'primary' ? this.renderSeqPrimary : this.renderSeqSecondary;
      if (seq !== latest) {
        return;
      }
      const wrapperEl = stack.querySelector<HTMLElement>(`[data-wrapper-page="${pageNum}"]`);
      const canvasEl = stack.querySelector<HTMLCanvasElement>(
        `[data-canvas="${slot}"][data-page="${pageNum}"]`,
      );
      const textLayerEl = stack.querySelector<HTMLElement>(
        `[data-text-layer="${slot}"][data-text-page="${pageNum}"]`,
      );
      if (!wrapperEl || !canvasEl || canvasEl.dataset.rendered === '1') {
        return;
      }
      canvasEl.dataset.rendered = '1';
      try {
        const rendered = await this.library.pdfService.renderPageToCanvas(
          doc.docId,
          pageNum,
          canvasEl,
          scale,
        );
        const currSeq = slot === 'primary' ? this.renderSeqPrimary : this.renderSeqSecondary;
        if (!rendered || seq !== currSeq) {
          return;
        }
        this.applyEnhanceToScannedPdfCanvas(canvasEl, doc.docId, pageNum);
        wrapperEl.style.width = `${rendered.cssWidth}px`;
        wrapperEl.style.height = `${rendered.cssHeight}px`;
        wrapperEl.style.setProperty('--scale-factor', String(scale));
        this.renderHighlightForPage(slot, doc.docId, pageNum, pageNum === state.pageNumber);
        if (textLayerEl) {
          void this.library.pdfService
            .renderPageTextLayer(doc.docId, pageNum, textLayerEl, scale)
            .then((hasNativeText) => {
              const checkSeq = slot === 'primary' ? this.renderSeqPrimary : this.renderSeqSecondary;
              if (!hasNativeText && seq === checkSeq) {
                const rec = this.library.getPageRecord(doc.docId, pageNum);
                this.renderOcrSelectableLayer(
                  textLayerEl,
                  rec,
                  rendered.cssWidth,
                  rendered.cssHeight,
                );
              }
            });
        }
      } catch {
        canvasEl.dataset.rendered = '0';
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }
          const pageNum = Number((entry.target as HTMLElement).dataset.pageSlot);
          if (Number.isFinite(pageNum) && pageNum >= 1) {
            void renderVisiblePage(pageNum);
          }
        }
      },
      { root: stageEl, rootMargin: '520px 0px' },
    );

    stack.querySelectorAll<HTMLElement>('[data-page-slot]').forEach((el) => {
      observer.observe(el);
    });

    if (slot === 'primary') {
      this.pageObserverPrimary?.disconnect();
      this.pageObserverPrimary = observer;
    } else {
      this.pageObserverSecondary?.disconnect();
      this.pageObserverSecondary = observer;
    }

    this.attachContinuousScrollTracker(slot, stageEl, doc);
    this.scrollContinuousReaderToPage(slot, state.pageNumber, false);

    // 优先立即渲染当前页及其前后相邻页，保证首次打开零延迟
    const priorityPages = [state.pageNumber, state.pageNumber + 1, state.pageNumber - 1].filter(
      (p) => p >= 1 && p <= doc.pageCount,
    );
    for (const p of priorityPages) {
      void renderVisiblePage(p);
    }
  }

  private renderHighlightForPage(
    slot: 'primary' | 'secondary',
    docId: string,
    pageNum: number,
    scrollToActive = false,
  ): void {
    const hlLayer = this.root.querySelector<HTMLElement>(
      `[data-hl="${slot}"][data-hl-page="${pageNum}"]`,
    );
    if (!hlLayer) {
      return;
    }
    const state = this.getReaderState(slot);
    let occurrences: MatchOccurrence[];
    if (pageNum === state.pageNumber && state.occurrences.length > 0) {
      occurrences = state.occurrences;
    } else {
      const terms = this.getActiveHighlightTerms();
      const rec = this.library.getPageRecord(docId, pageNum);
      occurrences = rec && terms.length > 0 ? findAllOccurrences(rec, terms) : [];
    }

    hlLayer.innerHTML = '';
    let firstActiveEl: HTMLElement | null = null;
    for (let occIdx = 0; occIdx < occurrences.length; occIdx += 1) {
      const occ = occurrences[occIdx];
      if (!occ) {
        continue;
      }
      const isActive = pageNum === state.pageNumber && occIdx === state.activeMatchIndex;
      for (const rect of occ.rects) {
        const box = document.createElement('div');
        box.className = `hl-box ${isActive ? 'active' : ''}`;
        box.style.left = `${rect.x * 100}%`;
        box.style.top = `${rect.y * 100}%`;
        box.style.width = `${rect.w * 100}%`;
        box.style.height = `${rect.h * 100}%`;
        box.dataset.occIndex = String(occIdx);
        hlLayer.appendChild(box);
        if (isActive && !firstActiveEl) {
          firstActiveEl = box;
        }
      }
    }

    if (scrollToActive && firstActiveEl) {
      firstActiveEl.scrollIntoView({
        block: 'center',
        inline: 'center',
        behavior: 'smooth',
      });
    }
  }

  private renderHighlightLayer(slot: 'primary' | 'secondary', scrollToActive = false): void {
    const state = this.getReaderState(slot);
    if (!state.docId) {
      return;
    }
    const doc = this.library.getDocById(state.docId);
    if (!doc) {
      return;
    }

    const fmt = doc.format ?? 'pdf';
    if (fmt !== 'pdf' && fmt !== 'images') {
      const stageEl = this.root.querySelector<HTMLElement>(`[data-stage="${slot}"]`);
      if (stageEl) {
        this.renderRichDocumentStage(slot, stageEl, doc);
      }
      return;
    }

    // 刷新全部已挂载的高亮层
    const layers = this.root.querySelectorAll<HTMLElement>(`[data-hl="${slot}"]`);
    layers.forEach((layer) => {
      const p = Number(layer.dataset.hlPage) || state.pageNumber;
      this.renderHighlightForPage(slot, doc.docId, p, scrollToActive && p === state.pageNumber);
    });
  }

  private stepMatch(slot: 'primary' | 'secondary', delta: number): void {
    const state = this.getReaderState(slot);
    const total = state.occurrences.length;
    if (total === 0) {
      return;
    }
    state.activeMatchIndex = (state.activeMatchIndex + delta + total) % total;
    this.renderReaderToolbar(slot);
    this.renderHighlightLayer(slot, true);
  }

  private stepPage(slot: 'primary' | 'secondary', delta: number): void {
    const state = this.getReaderState(slot);
    if (!state.docId) {
      return;
    }
    const doc = this.library.getDocById(state.docId);
    if (!doc) {
      return;
    }
    const next = Math.max(1, Math.min(doc.pageCount, state.pageNumber + delta));
    if (next !== state.pageNumber) {
      this.openPageInReader(slot, doc.docId, next);
    }
  }

  private adjustZoom(slot: 'primary' | 'secondary', delta: number): void {
    const state = this.getReaderState(slot);
    const next = Math.max(0.5, Math.min(3.0, Math.round((state.zoom + delta) * 100) / 100));
    this.setZoom(slot, next, 'manual');
  }

  private setZoom(slot: 'primary' | 'secondary', zoom: number, mode: 'manual' | 'fit-width'): void {
    const state = this.getReaderState(slot);
    state.zoom = zoom;
    state.fitMode = mode;
    this.renderReaderToolbar(slot);
    void this.renderPdfCanvas(slot);
  }

  private async openSettingsModal(initialTab: 'ai' | 'enhance' | 'general' = 'ai'): Promise<void> {
    const prevEnhanceKey = `${this.library.settings.imageEnhance.enabled}-${this.library.settings.imageEnhance.autoApplyInReader}-${this.getEnhanceConfigFingerprint()}`;
    await renderSettingsModal(
      this.qs<HTMLElement>('#modal-root'),
      this.library,
      {
        onClose: () => this.closeModal(),
        onSaved: (msg) => {
          this.showToast(msg);
          this.aiWidget.syncFromState();
          const nextEnhanceKey = `${this.library.settings.imageEnhance.enabled}-${this.library.settings.imageEnhance.autoApplyInReader}-${this.getEnhanceConfigFingerprint()}`;
          if (nextEnhanceKey !== prevEnhanceKey) {
            this.renderedStageMeta.primary = {
              docId: null,
              mode: this.readerScrollMode,
              zoomKey: '',
            };
            this.renderedStageMeta.secondary = {
              docId: null,
              mode: this.readerScrollMode,
              zoomKey: '',
            };
            if (this.primaryReader.docId) {
              this.renderReaderPane('primary');
            }
            if (this.dualPaneEnabled && this.secondaryReader.docId) {
              this.renderReaderPane('secondary');
            }
          }
        },
        onExportBookmarks: () => {
          this.exportBookmarksFile();
        },
      },
      initialTab,
    );
  }

  private openBookmarkModal(docId: string, pageNumber: number): void {
    const doc = this.library.getDocById(docId);
    if (!doc) {
      return;
    }
    const existing = this.library.bookmarks.find((b) => b.id === `${docId}#${pageNumber}`);
    const modalRoot = this.qs<HTMLElement>('#modal-root');
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-card">
          <div class="modal-header">
            <h2 class="modal-title">收藏页面与备注</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <p style="margin-top: 0; font-size: 13px; color: var(--text-secondary);">
            ${escapeHtml(doc.relativePath)} · 第 ${pageNumber} 页
          </p>
          <textarea id="bookmark-note-input" class="note-textarea" placeholder="记录公式要点、例题编号或简答题得分点…">${escapeHtml(existing?.note ?? '')}</textarea>
          <div class="modal-footer">
            ${existing ? '<button id="modal-delete-bm" class="btn btn-danger" type="button">取消收藏</button>' : ''}
            <button id="modal-cancel" class="btn" type="button">取消</button>
            <button id="modal-save-bm" class="btn btn-primary" type="button">保存收藏</button>
          </div>
        </div>
      </div>
    `;

    const close = (): void => this.closeModal();
    modalRoot.querySelector('#modal-close')?.addEventListener('click', close);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', close);
    modalRoot.querySelector('#modal-delete-bm')?.addEventListener('click', () => {
      if (existing) {
        void this.library.removeBookmarkById(existing.id).then(() => {
          this.renderReaderToolbar('primary');
          close();
        });
      }
    });
    modalRoot.querySelector('#modal-save-bm')?.addEventListener('click', () => {
      const note = (modalRoot.querySelector('#bookmark-note-input') as HTMLTextAreaElement).value;
      void this.library.upsertBookmark(docId, pageNumber, note).then(() => {
        this.renderReaderToolbar('primary');
        this.showToast(`已收藏 ${doc.name} 第 ${pageNumber} 页。`);
        close();
      });
    });
  }

  private async openSelfCheckModal(): Promise<void> {
    const items = await this.library.runPreExamSelfCheck();
    const allPass = items.every((it) => it.passed);
    const listHtml = items
      .map(
        (it: SelfCheckItem) => `
        <li class="check-item">
          <div>
            <strong>${escapeHtml(it.label)}</strong>
            <div style="font-size: 12px; color: var(--text-secondary); margin-top: 2px;">${escapeHtml(it.detail)}</div>
          </div>
          <span class="badge ${it.passed ? 'badge-ok' : 'badge-warn'}">${it.passed ? '通过' : '需关注'}</span>
        </li>
      `,
      )
      .join('');

    const modalRoot = this.qs<HTMLElement>('#modal-root');
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-card">
          <div class="modal-header">
            <h2 class="modal-title">考前自检与持久化报告</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <p style="margin-top: 0; font-size: 13px;">
            总体结论：<strong style="color: ${allPass ? 'var(--success)' : 'var(--warning)'};">
              ${allPass ? '核心离线检索与本地持久化均已就绪！' : '部分项目需关注，请按提示完成准备。'}
            </strong>
          </p>
          <ul class="check-list">${listHtml}</ul>
          <div class="modal-footer">
            <button id="modal-ok" class="btn btn-primary" type="button">知道了</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#modal-close')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#modal-ok')?.addEventListener('click', () => this.closeModal());
  }

  private openShortcutsModal(): void {
    const modalRoot = this.qs<HTMLElement>('#modal-root');
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-card">
          <div class="modal-header">
            <h2 class="modal-title">快捷键与检索技巧</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <ul class="check-list">
            <li class="check-item"><span>聚焦搜索框</span><span><kbd class="kbd">/</kbd> 或 <kbd class="kbd">Ctrl+K</kbd></span></li>
            <li class="check-item"><span>收起 / 展开左侧资料库</span><span><kbd class="kbd">Ctrl+B</kbd></span></li>
            <li class="check-item"><span>跳转下一处 / 上一处页内高亮</span><span><kbd class="kbd">F3</kbd> / <kbd class="kbd">Shift+F3</kbd></span></li>
            <li class="check-item"><span>切换上一条 / 下一条命中页</span><span><kbd class="kbd">Alt+↑</kbd> / <kbd class="kbd">Alt+↓</kbd></span></li>
            <li class="check-item"><span>原页上一页 / 下一页</span><span><kbd class="kbd">←</kbd> / <kbd class="kbd">→</kbd></span></li>
            <li class="check-item"><span>放大 / 缩小 / 100%</span><span><kbd class="kbd">+</kbd> / <kbd class="kbd">-</kbd> / <kbd class="kbd">0</kbd> 或 <kbd class="kbd">Ctrl+滚轮</kbd></span></li>
            <li class="check-item"><span>返回结果列表 / 关闭弹窗</span><span><kbd class="kbd">Esc</kbd></span></li>
            <li class="check-item"><span>语义与题型技巧</span><span>直接粘贴简答题/计算题完整题干，系统自动剥离代入数字并优先匹配例题与公式页</span></li>
            <li class="check-item"><span>精确语法模式</span><span><code>有限元 波导</code> · <code>"精确短语"</code> · <code>OFDM OR MIMO</code> · <code>-排除词</code></span></li>
          </ul>
          <div class="modal-footer">
            <button id="modal-ok" class="btn btn-primary" type="button">关闭</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#modal-close')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#modal-ok')?.addEventListener('click', () => this.closeModal());
  }

  private openClearConfirmModal(): void {
    const modalRoot = this.qs<HTMLElement>('#modal-root');
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-card">
          <div class="modal-header">
            <h2 class="modal-title">确认清空全部本地资料库？</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <p style="font-size: 13px; color: var(--text-secondary);">
            此操作将清除所有资料库、本地 PDF 缓存、索引、收藏备注、搜索历史与 AI 对话记录（AI 路由配置会保留）。
            <strong>硬盘上的原始 PDF 文件完全只读，不会被修改或删除。</strong>
          </p>
          <div class="modal-footer">
            <button id="modal-cancel" class="btn" type="button">取消</button>
            <button id="modal-confirm-clear" class="btn btn-danger" type="button">确认清空全部</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#modal-close')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', () => this.closeModal());
    modalRoot.querySelector('#modal-confirm-clear')?.addEventListener('click', () => {
      void this.library.clearLibrary().then(() => {
        this.scopedDocIds.clear();
        this.collapsedResultGroups.clear();
        this.currentQuery = '';
        this.examFilter = 'all';
        this.lastSearchResult = null;
        this.qs<HTMLInputElement>('#search-input').value = '';
        this.primaryReader.docId = null;
        this.primaryReader.occurrences = [];
        this.secondaryReader.docId = null;
        this.secondaryReader.occurrences = [];
        this.syncSearchControlsUi();
        this.renderSemanticInsightBar(null);
        this.renderReaderPane('primary');
        this.renderReaderPane('secondary');
        this.renderResultsPane();
        this.aiWidget.syncFromState();
        this.closeModal();
        this.showToast('已清空全部本地资料库与缓存，原始 PDF 文件完好无损。');
      });
    });
  }

  private closeModal(): void {
    this.qs<HTMLElement>('#modal-root').innerHTML = '';
  }

  private showToast(msg: string): void {
    this.toastMessage = msg;
    const banner = this.qs<HTMLElement>('#toast-banner');
    this.qs('#toast-text').textContent = this.toastMessage;
    banner.classList.remove('hidden');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.hideToast();
    }, 6500);
  }

  private hideToast(): void {
    this.qs<HTMLElement>('#toast-banner').classList.add('hidden');
  }

  private qs<T extends Element = HTMLElement>(selector: string): T {
    const el = this.root.querySelector<T>(selector);
    if (!el) {
      throw new Error(`Missing DOM element: ${selector}`);
    }
    return el;
  }
}
