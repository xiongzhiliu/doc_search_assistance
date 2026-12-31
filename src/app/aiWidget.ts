import {
  captureCanvasToAttachment,
  compressImageFileToAttachment,
  renderAiMarkdownToSafeHtml,
  streamAiChat,
  type AiContextPage,
} from '../ai/aiService';
import { createRagToolkit, retrieveRagContext } from '../ai/ragEngine';
import type {
  AiChatMessage,
  AiCitation,
  AiImageAttachment,
  AiPageAttachment,
  RagScope,
} from '../core/types';
import type { LibraryManager } from './libraryManager';
import { renderAgentPagePickerModal } from './pagePickerModal';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface AiWidgetHost {
  getContextPagesForPrompt: (prompt: string) => AiContextPage[];
  getCurrentQuery: () => string;
  getCurrentOpenPageInfo: () => { docId: string; docName: string; pageNumber: number } | null;
  getCurrentPdfCanvas: () => { canvas: HTMLCanvasElement; label: string } | null;
  onJumpToCitation: (docId: string, pageNumber: number) => void;
  onOpenAiSettings: () => void;
  onToast: (msg: string) => void;
}

/**
 * 右下角可配置、可展开的 AI 助教浮窗：
 * - 支持直接切换已拉取的模型、调整是否挂载检索/当前页上下文
 * - 内置简答题得分点 / 计算题分步推导 / 总结当前页快捷按钮
 * - 支持流式回复、停止生成、一键复制与可点击页码引用跳转
 * - 对话记录自动持久化至 IndexedDB
 */
export class AiCornerWidget {
  private container: HTMLElement | null = null;
  private isOpen = false;
  private isWide = false;
  private customWidth: number | null = null;
  private customHeight: number | null = null;
  private isStreaming = false;
  private abortController: AbortController | null = null;
  private streamingMsgId: string | null = null;
  private outsideClickBound = false;
  private pendingImages: AiImageAttachment[] = [];
  private pendingPages: AiPageAttachment[] = [];
  private draftText = '';

  constructor(
    private readonly library: LibraryManager,
    private readonly host: AiWidgetHost,
  ) {}

  mount(container: HTMLElement): void {
    this.container = container;
    this.isOpen = this.library.sessionState.aiPanelOpen;
    this.isWide = this.library.sessionState.aiPanelWide;
    this.customWidth = this.library.sessionState.aiPanelWidth ?? null;
    this.customHeight = this.library.sessionState.aiPanelHeight ?? null;
    this.bindOutsideClickCollapse();
    this.render();
  }

  isDrawerOpen(): boolean {
    return this.isOpen;
  }

  private bindOutsideClickCollapse(): void {
    if (this.outsideClickBound) {
      return;
    }
    this.outsideClickBound = true;
    document.addEventListener('pointerdown', (e) => {
      if (!this.isOpen || !this.container) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (!target) {
        return;
      }
      // 点击面板内部不收起
      if (this.container.contains(target)) {
        return;
      }
      // 正在操作设置弹窗时不收起
      const modalRoot = document.getElementById('modal-root');
      if (modalRoot && modalRoot.contains(target)) {
        return;
      }
      // 点击“解析此页”、“附加课件页”或阅读器划词弹窗触发按钮时交给按钮自身打开逻辑，不提前收起
      if (
        target.closest(
          '[data-act="ask-ai-page"], [data-act="attach-page-ai"], .hit-ai-btn, .hit-attach-btn, #reader-selection-popover',
        )
      ) {
        return;
      }
      this.toggleOpen(false);
    });
  }

  syncFromState(): void {
    if (!this.container) {
      return;
    }
    if (!this.isStreaming) {
      this.render();
    } else {
      this.updateHeaderModelSelect();
    }
  }

  openAndAsk(prompt: string, autoSend = true): void {
    this.isOpen = true;
    void this.library.updateSessionState({ aiPanelOpen: true });
    this.render();
    const input = this.container?.querySelector<HTMLTextAreaElement>('#ai-chat-input');
    if (input) {
      input.value = prompt;
      input.focus();
    }
    if (autoSend) {
      void this.handleSend(prompt);
    }
  }

  attachPageAndOpen(att: AiPageAttachment): void {
    this.isOpen = true;
    void this.library.updateSessionState({ aiPanelOpen: true });
    this.addPendingPages([att]);
    this.render();
    const input = this.container?.querySelector<HTMLTextAreaElement>('#ai-chat-input');
    input?.focus();
  }

  private addPendingPages(attachments: readonly AiPageAttachment[]): void {
    const maxPages = 6;
    let added = 0;
    for (const att of attachments) {
      const existingIdx = this.pendingPages.findIndex(
        (p) => p.docId === att.docId && p.pageNumber === att.pageNumber,
      );
      if (existingIdx >= 0) {
        this.pendingPages[existingIdx] = att;
        added += 1;
        continue;
      }
      if (this.pendingPages.length >= maxPages) {
        this.host.onToast(`单条消息最多附加 ${maxPages} 个课件页面。`);
        break;
      }
      this.pendingPages.push(att);
      added += 1;
    }
    if (added > 0) {
      this.renderPendingPages();
    }
  }

  toggleOpen(force?: boolean): void {
    this.isOpen = force ?? !this.isOpen;
    void this.library.updateSessionState({ aiPanelOpen: this.isOpen });
    this.render();
  }

  private render(): void {
    const container = this.container;
    if (!container) {
      return;
    }
    const ai = this.library.settings.ai;
    const isConfigured = Boolean(ai.apiBaseUrl.trim() && ai.selectedModel.trim());

    if (!this.isOpen) {
      container.innerHTML = `
        <button
          id="ai-fab-btn"
          class="ai-fab-icon-btn ${isConfigured ? 'configured' : ''}"
          type="button"
          aria-label="展开辅助面板"
          title="${isConfigured ? `展开面板（${escapeHtml(ai.selectedModel)}）` : '展开面板'}"
        >
          <svg class="ai-fab-svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"></path>
            <path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"></path>
          </svg>
        </button>
      `;
      container.querySelector('#ai-fab-btn')?.addEventListener('click', () => {
        this.toggleOpen(true);
      });
      return;
    }

    const profiles = this.library.settings.aiProfiles;
    const profileSelectHtml =
      profiles.length > 1
        ? `<select id="ai-inline-profile" class="ai-profile-select" title="切换已保存的配置方案">
            ${profiles
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}" ${p.id === this.library.settings.activeAiProfileId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`,
              )
              .join('')}
          </select>`
        : '';

    const modelList = Array.from(
      new Set([...ai.availableModels, ...(ai.selectedModel ? [ai.selectedModel] : [])]),
    );
    const modelSelectHtml =
      modelList.length > 0
        ? `<select id="ai-inline-model" class="ai-model-select" title="快速切换已拉取的模型">
            ${modelList
              .map(
                (m) =>
                  `<option value="${escapeHtml(m)}" ${m === ai.selectedModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
              )
              .join('')}
          </select>`
        : '<button id="ai-go-config-inline" class="btn btn-sm btn-primary" type="button">配置路由与模型</button>';

    const openPage = this.host.getCurrentOpenPageInfo();
    const activeLib = this.library.getActiveLibrary();
    const activeLibDocCount = this.library
      .getDocsInLibrary(activeLib.id)
      .filter((d) => d.status !== 'error').length;
    const totalDocCount = this.library.docs.filter((d) => d.status !== 'error').length;
    const effectiveRagScope: RagScope = ai.ragScope ?? (ai.useLibraryContext ? 'active' : 'off');
    const agenticOn = ai.ragAgenticMode !== false;

    const drawerStyleParts: string[] = [];
    if (this.customWidth) {
      drawerStyleParts.push(`width: ${Math.round(this.customWidth)}px`);
    }
    if (this.customHeight) {
      drawerStyleParts.push(`height: ${Math.round(this.customHeight)}px`);
    }
    const drawerStyleAttr =
      drawerStyleParts.length > 0 ? `style="${drawerStyleParts.join('; ')}"` : '';

    container.innerHTML = `
      <aside id="ai-drawer-el" class="ai-drawer ${this.isWide && !this.customWidth ? 'wide' : ''}" ${drawerStyleAttr} aria-label="AI 助教回复面板">
        <div class="ai-resize-handle ai-resize-left" data-ai-resize="w" title="拖动调节 AI 面板宽度（双击重置）"></div>
        <div class="ai-resize-handle ai-resize-top" data-ai-resize="h" title="拖动调节 AI 面板高度（双击重置）"></div>
        <div class="ai-resize-handle ai-resize-corner" data-ai-resize="wh" title="拖动同时调节 AI 面板宽高（双击重置）"></div>
        <div class="ai-drawer-header">
          <div class="ai-drawer-title-group">
            <svg class="ai-header-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"></path>
            </svg>
            ${profileSelectHtml}
            ${modelSelectHtml}
          </div>
          <div class="ai-drawer-actions">
            <button id="ai-btn-wide" class="btn btn-sm btn-ghost" type="button" title="${this.isWide ? '恢复默认宽度' : '加宽显示'}">${this.isWide ? '窄屏' : '加宽'}</button>
            <button id="ai-btn-clear" class="btn btn-sm btn-ghost" type="button" title="清空记录">清空</button>
            <button id="ai-btn-settings" class="btn btn-sm btn-ghost" type="button" title="配置路由与模型">⚙️</button>
            <button id="ai-btn-collapse" class="btn btn-sm btn-ghost" type="button" title="收起（点击外部也可自动收起）">—</button>
          </div>
        </div>

        <div class="ai-context-bar">
          <div class="ai-rag-bar-group">
            <select id="ai-rag-scope" class="ai-rag-select" title="将整个资料库作为 RAG 知识库供模型检索与作答">
              <option value="active" ${effectiveRagScope === 'active' ? 'selected' : ''}>📚 RAG: ${escapeHtml(activeLib.name)} (${activeLibDocCount}份)</option>
              <option value="all" ${effectiveRagScope === 'all' ? 'selected' : ''}>🌐 RAG: 全部资料库 (${totalDocCount}份)</option>
              <option value="off" ${effectiveRagScope === 'off' ? 'selected' : ''}>🚫 关闭 RAG</option>
            </select>
            ${
              effectiveRagScope !== 'off'
                ? `<label class="checkbox-label" title="开启后模型可主动多轮搜索全库文档、精读连续页并精准定位出处（不支持工具调用的模型自动回退为快速 RAG）">
                    <input id="ai-rag-agentic" type="checkbox" ${agenticOn ? 'checked' : ''} />
                    <span>🧠 深度查库</span>
                  </label>`
                : ''
            }
          </div>
          <label class="checkbox-label">
            <input id="ai-ctx-page" type="checkbox" ${ai.includeCurrentPage ? 'checked' : ''} />
            <span>${openPage ? `当前页: P${openPage.pageNumber}` : '当前阅读页'}</span>
          </label>
        </div>

        <div class="ai-quick-prompts">
          <button type="button" class="ai-quick-chip" data-qprompt="locate" title="先在全库定位目标知识点在哪些文档第几页，再结合原文解答">📍 定位出处并解答</button>
          <button type="button" class="ai-quick-chip" data-qprompt="short">📝 简答题得分点</button>
          <button type="button" class="ai-quick-chip" data-qprompt="calc">🧮 计算题分步推导</button>
          <button type="button" class="ai-quick-chip" data-qprompt="page">📖 总结当前页</button>
        </div>

        <div id="ai-messages-box" class="ai-messages-box"></div>

        <form id="ai-chat-form" class="ai-input-area">
          <input
            id="ai-img-file-input"
            class="sr-only"
            type="file"
            accept="image/*"
            multiple
          />
          <div id="ai-pending-pages" class="ai-pending-pages ${this.pendingPages.length > 0 ? '' : 'hidden'}"></div>
          <div id="ai-pending-images" class="ai-pending-images ${this.pendingImages.length > 0 ? '' : 'hidden'}"></div>
          <textarea
            id="ai-chat-input"
            class="ai-chat-input"
            rows="2"
            placeholder="${isConfigured ? '输入问题、Ctrl+V 粘贴截图，或点下方 📎 附加某页 PPT/PDF/文档直接提问…' : '请先点击右上角 ⚙️ 配置模型路由并拉取模型…'}"
          >${escapeHtml(this.draftText)}</textarea>
          <div class="ai-input-footer">
            <div class="ai-input-tools">
              <button id="ai-btn-pick-page" class="btn btn-sm btn-ghost" type="button" title="直接把资料库中的某页 PPT/PDF/DOCX/照片或本地文件作为输入发给模型">📎 课件页/文件</button>
              <button id="ai-btn-pick-img" class="btn btn-sm btn-ghost" type="button" title="上传图片（支持多模态视觉模型，最多 4 张）">🖼️ 图片</button>
              <button id="ai-btn-capture-pdf" class="btn btn-sm btn-ghost" type="button" title="截取当前阅读器 PDF 页面作为图片发给模型">📸 截当前页</button>
            </div>
            ${
              this.isStreaming
                ? '<button id="ai-btn-stop" class="btn btn-sm btn-danger" type="button">⏹ 停止</button>'
                : '<button id="ai-btn-send" class="btn btn-sm btn-primary" type="submit">发送</button>'
            }
          </div>
        </form>
      </aside>
    `;

    this.renderPendingPages();
    this.renderPendingImages();
    this.renderMessages();
    this.bindDrawerEvents();
  }

  private renderPendingPages(): void {
    const strip = this.container?.querySelector<HTMLElement>('#ai-pending-pages');
    if (!strip) {
      return;
    }
    if (this.pendingPages.length === 0) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }
    strip.classList.remove('hidden');
    strip.innerHTML = this.pendingPages
      .map((att) => {
        const modeBtn = att.imageDataUrl
          ? `<button type="button" class="ai-page-chip-mode ${att.includeImage ? 'img-on' : ''}" data-toggle-page-img="${escapeHtml(att.id)}" title="${att.includeImage ? '当前同时发送文字+页面截图（点击切换为纯文字）' : '当前仅发送提取文字（点击切换为图文模式）'}">${att.includeImage ? '🖼️ 图文' : '📝 纯文'}</button>`
          : '<span class="ai-page-chip-mode">📝 文字</span>';
        return `
          <div class="ai-page-chip" title="${escapeHtml(`${att.docName} 第${att.pageNumber}页${att.pageTitle ? ` · ${att.pageTitle}` : ''}`)}">
            <span class="ai-page-chip-label">📎 ${escapeHtml(att.docName)} · P${att.pageNumber}</span>
            ${modeBtn}
            <button type="button" class="ai-page-chip-rm" data-rm-page="${escapeHtml(att.id)}" aria-label="移除课件页">×</button>
          </div>
        `;
      })
      .join('');

    strip.querySelectorAll<HTMLButtonElement>('[data-toggle-page-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.togglePageImg;
        const target = this.pendingPages.find((p) => p.id === id);
        if (target && target.imageDataUrl) {
          target.includeImage = !target.includeImage;
          this.renderPendingPages();
        }
      });
    });

    strip.querySelectorAll<HTMLButtonElement>('[data-rm-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.rmPage;
        this.pendingPages = this.pendingPages.filter((p) => p.id !== id);
        this.renderPendingPages();
      });
    });
  }

  private renderPendingImages(): void {
    const strip = this.container?.querySelector<HTMLElement>('#ai-pending-images');
    if (!strip) {
      return;
    }
    if (this.pendingImages.length === 0) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }
    strip.classList.remove('hidden');
    strip.innerHTML = this.pendingImages
      .map(
        (img) => `
        <div class="ai-pending-thumb" title="${escapeHtml(img.name)}">
          <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
          <button type="button" class="ai-thumb-remove" data-rm-img="${escapeHtml(img.id)}" aria-label="移除图片">×</button>
        </div>
      `,
      )
      .join('');

    strip.querySelectorAll<HTMLButtonElement>('[data-rm-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.rmImg;
        this.pendingImages = this.pendingImages.filter((im) => im.id !== id);
        this.renderPendingImages();
      });
    });
  }

  private async addImageFiles(files: readonly File[]): Promise<void> {
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imageFiles.length === 0) {
      return;
    }
    const maxCount = 4;
    let added = 0;
    for (const file of imageFiles) {
      if (this.pendingImages.length >= maxCount) {
        this.host.onToast(`单条消息最多附带 ${maxCount} 张图片。`);
        break;
      }
      try {
        const att = await compressImageFileToAttachment(file);
        this.pendingImages.push(att);
        added += 1;
      } catch {
        this.host.onToast(`图片 ${file.name} 读取失败。`);
      }
    }
    if (added > 0) {
      this.renderPendingImages();
    }
  }

  private updateHeaderModelSelect(): void {
    const sel = this.container?.querySelector<HTMLSelectElement>('#ai-inline-model');
    if (sel) {
      sel.value = this.library.settings.ai.selectedModel;
    }
  }

  private renderMessages(): void {
    const box = this.container?.querySelector<HTMLElement>('#ai-messages-box');
    if (!box) {
      return;
    }

    if (this.library.aiMessages.length === 0) {
      const configured = Boolean(
        this.library.settings.ai.apiBaseUrl.trim() && this.library.settings.ai.selectedModel.trim(),
      );
      box.innerHTML = `
        <div class="ai-empty">
          <p><strong>全库 RAG 知识库与多模态辅助已就绪</strong></p>
          <p>已将整个资料库作为模型的先验知识：可直接提问「<strong>某内容在哪个文档第几页并帮我解答</strong>」，模型支持自主检索全库、精读例题续页并附可点击出处；也支持点 <strong>📎 课件页/文件</strong> 或 <strong>Ctrl+V</strong> 贴图提问。</p>
          ${!configured ? '<button id="ai-empty-config-btn" class="btn btn-primary btn-sm" type="button">⚙️ 配置 API 路由并拉取模型</button>' : ''}
        </div>
      `;
      box.querySelector('#ai-empty-config-btn')?.addEventListener('click', () => {
        this.host.onOpenAiSettings();
      });
      return;
    }

    box.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const msg of this.library.aiMessages) {
      frag.appendChild(this.createMessageEl(msg));
    }
    box.appendChild(frag);
    box.scrollTop = box.scrollHeight;
  }

  private createMessageEl(msg: AiChatMessage): HTMLElement {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${msg.role} ${msg.error ? 'ai-msg-error' : ''}`;
    el.dataset.msgId = msg.id;

    if (msg.role === 'user') {
      const pagesHtml =
        msg.attachedPages && msg.attachedPages.length > 0
          ? `<div class="ai-msg-attached-pages">${msg.attachedPages
              .map((p) => {
                const isTemp = p.docId.startsWith('temp-attach::');
                const label = `📎 ${escapeHtml(p.docName)} · P${p.pageNumber}${p.hasImage ? ' · 图文' : ''}`;
                if (isTemp) {
                  return `<span class="ai-msg-page-pill">${label}</span>`;
                }
                return `<button type="button" class="ai-msg-page-pill clickable" data-ai-doc="${escapeHtml(p.docId)}" data-ai-page="${p.pageNumber}" title="点击跳转至资料库原页">${label}</button>`;
              })
              .join('')}</div>`
          : '';
      const imgsHtml =
        msg.images && msg.images.length > 0
          ? `<div class="ai-msg-images">${msg.images
              .map(
                (im) =>
                  `<img class="ai-msg-img" src="${im.dataUrl}" alt="${escapeHtml(im.name)}" title="点击查看大图" />`,
              )
              .join('')}</div>`
          : '';
      const textHtml = msg.content.trim()
        ? `<div class="ai-msg-text">${escapeHtml(msg.content).replace(/\n/g, '<br />')}</div>`
        : '';
      el.innerHTML = `<div class="ai-msg-bubble">${pagesHtml}${imgsHtml}${textHtml}</div>`;
      el.querySelectorAll<HTMLImageElement>('.ai-msg-img').forEach((imgEl) => {
        imgEl.addEventListener('click', () => {
          this.openImagePreview(imgEl.src, imgEl.alt);
        });
      });
      el.querySelectorAll<HTMLButtonElement>('[data-ai-doc]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const docId = btn.dataset.aiDoc;
          const page = Number(btn.dataset.aiPage);
          if (docId && Number.isFinite(page)) {
            this.host.onJumpToCitation(docId, page);
          }
        });
      });
      return el;
    }

    const citations = msg.citations ?? [];
    const citationsHtml = this.buildCitationsBarHtml(citations);

    const isCurrentStreaming = this.isStreaming && msg.id === this.streamingMsgId;
    const ragPanelHtml = this.buildRagPanelHtml(msg, isCurrentStreaming && !msg.content);

    el.innerHTML = `
      <div class="ai-msg-meta">
        <span>${escapeHtml(msg.model ?? 'AI')}${isCurrentStreaming ? (msg.content ? ' · 生成中…' : ' · 正在检索知识库…') : ''}</span>
        <button type="button" class="btn btn-sm btn-ghost ai-copy-btn">复制</button>
      </div>
      <div class="ai-rag-slot">${ragPanelHtml}</div>
      <div class="ai-msg-body">${
        msg.content
          ? renderAiMarkdownToSafeHtml(msg.content, citations)
          : '<span class="ai-thinking">正在检索资料库并综合思考…</span>'
      }</div>
      <div class="ai-citations-slot">${citationsHtml}</div>
    `;

    el.querySelector('.ai-copy-btn')?.addEventListener('click', () => {
      void navigator.clipboard.writeText(msg.content).then(() => {
        this.host.onToast('已复制 AI 回复内容。');
      });
    });

    this.bindCitationButtons(el);

    return el;
  }

  private buildRagPanelHtml(msg: AiChatMessage, defaultOpen: boolean): string {
    const trace = msg.ragTrace ?? [];
    const sources = msg.ragSources ?? [];
    if (trace.length === 0 && sources.length === 0) {
      return '';
    }
    const stepIcon = (t: string): string => {
      if (t === 'catalog') {
        return '📚';
      }
      if (t === 'read') {
        return '📖';
      }
      if (t === 'expand') {
        return '🔗';
      }
      return '🔍';
    };

    const traceHtml = trace
      .map(
        (s) => `
        <div class="ai-rag-step">
          <span class="ai-rag-step-icon">${stepIcon(s.type)}</span>
          <span class="ai-rag-step-label">${escapeHtml(s.label)}</span>
          ${s.detail ? `<span class="ai-rag-step-detail">${escapeHtml(s.detail)}</span>` : ''}
        </div>
      `,
      )
      .join('');

    const sourcesHtml =
      sources.length > 0
        ? `<div class="ai-rag-sources">
            ${sources
              .map(
                (src) => `
              <button type="button" class="ai-rag-source-item" data-ai-doc="${escapeHtml(src.docId)}" data-ai-page="${src.pageNumber}" title="点击跳转至原页">
                <div class="ai-rag-source-top">
                  <strong>${escapeHtml(src.docName)} · 第 ${src.pageNumber} 页</strong>
                  <span class="ai-rag-source-tag">${escapeHtml(src.sourceLabel)}${src.score !== undefined ? ` · ${src.score}分` : ''}</span>
                </div>
                <div class="ai-rag-source-excerpt">${escapeHtml(src.excerpt)}</div>
              </button>
            `,
              )
              .join('')}
          </div>`
        : '';

    return `
      <details class="ai-rag-panel" ${defaultOpen ? 'open' : ''}>
        <summary class="ai-rag-summary">
          <span>📚 RAG 知识库检索溯源：参考 <strong>${sources.length}</strong> 页 · ${trace.length} 步检索</span>
        </summary>
        <div class="ai-rag-content">
          ${traceHtml}
          ${sourcesHtml}
        </div>
      </details>
    `;
  }

  private buildCitationsBarHtml(citations: readonly AiCitation[]): string {
    if (citations.length === 0) {
      return '';
    }
    const maxVisible = 3;
    const renderBtn = (c: AiCitation): string => {
      const shortDoc = c.docName.replace(/\.(pdf|pptx?|docx?|txt|md)$/i, '');
      return `<button type="button" class="ai-cite-btn ai-cite-footer-btn" data-ai-doc="${escapeHtml(c.docId)}" data-ai-page="${c.pageNumber}" title="${escapeHtml(`${c.docName} · 第 ${c.pageNumber} 页`)}"><span class="ai-cite-docname">${escapeHtml(shortDoc)}</span><span class="ai-cite-pnum">P${c.pageNumber}</span></button>`;
    };

    const visibleHtml = citations.slice(0, maxVisible).map(renderBtn).join('');
    const hiddenItems = citations.slice(maxVisible);
    if (hiddenItems.length === 0) {
      return `<div class="ai-msg-citations"><span class="ai-cite-label">参考页：</span>${visibleHtml}</div>`;
    }

    const extraHtml = hiddenItems.map(renderBtn).join('');
    return `
      <div class="ai-msg-citations">
        <span class="ai-cite-label">参考页 (${citations.length})：</span>
        ${visibleHtml}
        <button type="button" class="ai-cite-toggle-btn" data-toggle-more-cites="1" data-extra-count="${hiddenItems.length}">+ 其余 ${hiddenItems.length} 页 ▾</button>
        <div class="ai-cite-extra hidden">${extraHtml}</div>
      </div>
    `;
  }

  private bindCitationButtons(root: HTMLElement): void {
    root.querySelectorAll<HTMLButtonElement>('[data-ai-doc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const docId = btn.dataset.aiDoc;
        const page = Number(btn.dataset.aiPage);
        if (docId && Number.isFinite(page)) {
          this.host.onJumpToCitation(docId, page);
        }
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-toggle-more-cites]').forEach((toggleBtn) => {
      toggleBtn.addEventListener('click', () => {
        const wrap = toggleBtn.closest('.ai-msg-citations');
        const extra = wrap?.querySelector<HTMLElement>('.ai-cite-extra');
        if (!extra) {
          return;
        }
        const willShow = extra.classList.contains('hidden');
        extra.classList.toggle('hidden', !willShow);
        const cnt = toggleBtn.dataset.extraCount ?? '';
        toggleBtn.textContent = willShow ? '收起其余参考页 ▴' : `+ 其余 ${cnt} 页 ▾`;
      });
    });
  }

  private bindDrawerEvents(): void {
    const container = this.container;
    if (!container) {
      return;
    }
    container.querySelector('#ai-btn-collapse')?.addEventListener('click', () => {
      this.toggleOpen(false);
    });

    container.querySelector('#ai-btn-wide')?.addEventListener('click', () => {
      this.isWide = !this.isWide;
      this.customWidth = null;
      void this.library.updateSessionState({
        aiPanelWide: this.isWide,
        aiPanelWidth: undefined,
      });
      this.render();
    });

    this.bindDrawerResizeHandles(container);

    container.querySelector('#ai-btn-settings')?.addEventListener('click', () => {
      this.host.onOpenAiSettings();
    });

    container.querySelector('#ai-go-config-inline')?.addEventListener('click', () => {
      this.host.onOpenAiSettings();
    });

    container.querySelector('#ai-btn-clear')?.addEventListener('click', () => {
      if (this.isStreaming) {
        this.abortController?.abort();
      }
      void this.library.clearAiChat().then(() => {
        this.renderMessages();
      });
    });

    const inlineProfile = container.querySelector<HTMLSelectElement>('#ai-inline-profile');
    inlineProfile?.addEventListener('change', () => {
      if (inlineProfile.value) {
        void this.library.switchAiProfile(inlineProfile.value);
      }
    });

    const inlineModel = container.querySelector<HTMLSelectElement>('#ai-inline-model');
    inlineModel?.addEventListener('change', () => {
      if (inlineModel.value) {
        void this.library.updateAiConfig({ selectedModel: inlineModel.value });
      }
    });

    container.querySelector<HTMLSelectElement>('#ai-rag-scope')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value as RagScope;
      void this.library
        .updateAiConfig({
          ragScope: val,
          useLibraryContext: val !== 'off',
        })
        .then(() => {
          this.render();
        });
    });

    container
      .querySelector<HTMLInputElement>('#ai-rag-agentic')
      ?.addEventListener('change', (e) => {
        const checked = (e.target as HTMLInputElement).checked;
        void this.library.updateAiConfig({ ragAgenticMode: checked });
      });

    container.querySelector<HTMLInputElement>('#ai-ctx-page')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.library.updateAiConfig({ includeCurrentPage: checked });
    });

    // 快捷考试指令
    container.querySelectorAll<HTMLButtonElement>('[data-qprompt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.qprompt;
        const q = this.host.getCurrentQuery().trim();
        const openPage = this.host.getCurrentOpenPageInfo();
        let prompt = '';
        if (kind === 'locate') {
          prompt = q
            ? `请先在整个资料库中帮我定位关于「${q}」的内容分别位于哪几份文档的第几页（用 [文档名 第X页] 列出清单），再结合原文内容详细解答我的问题。`
            : '请结合当前资料库目录，帮我梳理各份课件/文档分别涵盖的核心章节与重点例题位置，并列出 [文档名 第X页] 导航。';
        } else if (kind === 'short') {
          prompt = q
            ? `请结合课程资料，按简答题标准得分点精炼回答：「${q}」（分条列出定义、原理、特点/优缺点并标注页码出处）。`
            : openPage
              ? `请将当前打开的「${openPage.docName} 第${openPage.pageNumber}页」提炼为简答题高分答题要点（分点列出）。`
              : '请结合当前资料库，提炼核心简答题概念要点。';
        } else if (kind === 'calc') {
          prompt = q
            ? `请结合课程资料中的例题与公式，分步推导并解答以下计算问题：「${q}」（列出已知量、单位换算、选用公式及页码出处、计算步骤）。`
            : openPage
              ? `请详细拆解当前打开的「${openPage.docName} 第${openPage.pageNumber}页」中的公式含义、适用条件与计算解题步骤。`
              : '请结合资料库梳理主要计算题公式与解题套路。';
        } else if (kind === 'page') {
          if (!openPage) {
            this.host.onToast('请先在右侧阅读器中打开一个 PDF 页面。');
            return;
          }
          prompt = `请简明总结当前阅读页「${openPage.docName} 第${openPage.pageNumber}页」的核心概念、关键公式与可能考查的简答/计算考点。`;
        }
        if (prompt) {
          void this.handleSend(prompt);
        }
      });
    });

    const form = container.querySelector<HTMLFormElement>('#ai-chat-form');
    const input = container.querySelector<HTMLTextAreaElement>('#ai-chat-input');
    const imgFileInput = container.querySelector<HTMLInputElement>('#ai-img-file-input');

    input?.addEventListener('input', () => {
      this.draftText = input.value;
    });

    // 支持 Ctrl+V 直接粘贴截图
    input?.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) {
        return;
      }
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            files.push(f);
          }
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void this.addImageFiles(files);
      }
    });

    // 支持拖拽图片到输入区
    form?.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      form.classList.add('drag-over-img');
    });
    form?.addEventListener('dragleave', (e) => {
      e.stopPropagation();
      form.classList.remove('drag-over-img');
    });
    form?.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      form.classList.remove('drag-over-img');
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        const imgs = Array.from(files).filter((f) => f.type.startsWith('image/'));
        if (imgs.length > 0) {
          void this.addImageFiles(imgs);
        }
      }
    });

    container.querySelector('#ai-btn-pick-page')?.addEventListener('click', () => {
      const modalRoot = document.getElementById('modal-root');
      if (!modalRoot) {
        return;
      }
      const openPage = this.host.getCurrentOpenPageInfo();
      renderAgentPagePickerModal(
        modalRoot,
        this.library,
        openPage?.docId ?? null,
        openPage?.pageNumber ?? 1,
        {
          onClose: () => {
            modalRoot.innerHTML = '';
          },
          onAttachPages: (atts) => {
            modalRoot.innerHTML = '';
            this.addPendingPages(atts);
            this.host.onToast(
              atts.length === 1
                ? `已附加「${atts[0]?.docName ?? ''} 第${atts[0]?.pageNumber ?? 1}页」作为模型输入。`
                : `已附加 ${atts.length} 个课件页面作为模型输入。`,
            );
            input?.focus();
          },
        },
      );
    });

    container.querySelector('#ai-btn-pick-img')?.addEventListener('click', () => {
      if (imgFileInput) {
        imgFileInput.value = '';
        imgFileInput.click();
      }
    });

    imgFileInput?.addEventListener('change', () => {
      if (imgFileInput.files && imgFileInput.files.length > 0) {
        void this.addImageFiles(Array.from(imgFileInput.files));
      }
      imgFileInput.value = '';
    });

    container.querySelector('#ai-btn-capture-pdf')?.addEventListener('click', () => {
      if (this.pendingImages.length >= 4) {
        this.host.onToast('单条消息最多附带 4 张图片。');
        return;
      }
      const cap = this.host.getCurrentPdfCanvas();
      if (!cap) {
        this.host.onToast(
          '当前非 PDF 画布，可点击「📎 课件页/文件」直接附加当前 PPT/照片/文档页。',
        );
        return;
      }
      const att = captureCanvasToAttachment(cap.canvas, cap.label);
      if (!att) {
        this.host.onToast('当前页面尚未渲染完成，请稍后再试。');
        return;
      }
      this.pendingImages.push(att);
      this.renderPendingImages();
      this.host.onToast(`已截取「${cap.label}」作为图片附件。`);
    });

    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input?.value.trim() ?? '';
      if (
        (text || this.pendingImages.length > 0 || this.pendingPages.length > 0) &&
        !this.isStreaming
      ) {
        this.draftText = '';
        if (input) {
          input.value = '';
        }
        void this.handleSend(text);
      }
    });

    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const text = input.value.trim();
        if (
          (text || this.pendingImages.length > 0 || this.pendingPages.length > 0) &&
          !this.isStreaming
        ) {
          this.draftText = '';
          input.value = '';
          void this.handleSend(text);
        }
      }
    });

    container.querySelector('#ai-btn-stop')?.addEventListener('click', () => {
      this.abortController?.abort();
    });
  }

  private bindDrawerResizeHandles(container: HTMLElement): void {
    const drawer = container.querySelector<HTMLElement>('#ai-drawer-el');
    if (!drawer) {
      return;
    }

    container.querySelectorAll<HTMLElement>('[data-ai-resize]').forEach((handle) => {
      const mode = handle.dataset.aiResize;
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let startW = 0;
      let startH = 0;

      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) {
          return;
        }
        e.preventDefault();
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        const rect = drawer.getBoundingClientRect();
        startW = rect.width;
        startH = rect.height;
        handle.setPointerCapture(e.pointerId);
        drawer.classList.add('resizing');
        document.body.classList.add(
          mode === 'h' ? 'is-resizing-row' : mode === 'wh' ? 'is-resizing-nwse' : 'is-resizing-col',
        );
      });

      handle.addEventListener('pointermove', (e) => {
        if (!dragging) {
          return;
        }
        if (mode === 'w' || mode === 'wh') {
          const maxW = Math.max(360, window.innerWidth - 36);
          const nextW = Math.max(320, Math.min(maxW, Math.round(startW + (startX - e.clientX))));
          this.customWidth = nextW;
          drawer.style.width = `${nextW}px`;
        }
        if (mode === 'h' || mode === 'wh') {
          const maxH = Math.max(360, window.innerHeight - 64);
          const nextH = Math.max(320, Math.min(maxH, Math.round(startH + (startY - e.clientY))));
          this.customHeight = nextH;
          drawer.style.height = `${nextH}px`;
        }
      });

      const finish = (e: PointerEvent): void => {
        if (!dragging) {
          return;
        }
        dragging = false;
        if (handle.hasPointerCapture(e.pointerId)) {
          handle.releasePointerCapture(e.pointerId);
        }
        drawer.classList.remove('resizing');
        document.body.classList.remove('is-resizing-col', 'is-resizing-row', 'is-resizing-nwse');
        void this.library.updateSessionState({
          aiPanelWidth: this.customWidth ?? undefined,
          aiPanelHeight: this.customHeight ?? undefined,
        });
      };

      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
      handle.addEventListener('dblclick', () => {
        this.customWidth = null;
        this.customHeight = null;
        void this.library.updateSessionState({
          aiPanelWidth: undefined,
          aiPanelHeight: undefined,
        });
        this.render();
      });
    });
  }

  private openImagePreview(src: string, alt: string): void {
    const modalRoot = document.getElementById('modal-root');
    if (!modalRoot) {
      return;
    }
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="img-preview-backdrop">
        <div class="modal-card modal-card-wide" style="text-align: center;">
          <div class="modal-header">
            <h2 class="modal-title">${escapeHtml(alt || '图片预览')}</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>
          <img src="${src}" alt="${escapeHtml(alt)}" style="max-width: 100%; max-height: 72vh; border-radius: 6px; border: 1px solid var(--border-color);" />
        </div>
      </div>
    `;
    const close = (): void => {
      modalRoot.innerHTML = '';
    };
    modalRoot.querySelector('#modal-close')?.addEventListener('click', close);
    modalRoot.querySelector('#img-preview-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        close();
      }
    });
  }

  private async handleSend(userText: string): Promise<void> {
    if (this.isStreaming) {
      return;
    }

    const ai = this.library.settings.ai;
    if (!ai.apiBaseUrl.trim() || !ai.selectedModel.trim()) {
      this.host.onToast('请先在设置中配置模型 API 路由并选择模型。');
      this.host.onOpenAiSettings();
      return;
    }

    const attachedImages = [...this.pendingImages];
    const attachedPages = [...this.pendingPages];
    this.pendingImages = [];
    this.pendingPages = [];
    this.draftText = '';

    const displayPrompt =
      userText.trim() ||
      (attachedPages.length > 0
        ? '请结合附加的课件页面内容进行详细解析与答题要点总结。'
        : attachedImages.length > 0
          ? '请结合图片中的题目/公式进行解析。'
          : '');
    if (!displayPrompt && attachedImages.length === 0 && attachedPages.length === 0) {
      return;
    }

    const now = Date.now();
    const userMsg: AiChatMessage = {
      id: `u-${now}`,
      role: 'user',
      content: displayPrompt,
      createdAt: now,
      images: attachedImages.length > 0 ? attachedImages : undefined,
      attachedPages:
        attachedPages.length > 0
          ? attachedPages.map((p) => ({
              docId: p.docId,
              docName: p.docName,
              pageNumber: p.pageNumber,
              hasImage: Boolean(p.includeImage && p.imageDataUrl),
            }))
          : undefined,
    };

    const historySnapshot = [...this.library.aiMessages];
    await this.library.appendAiMessage(userMsg);

    const openPage = this.host.getCurrentOpenPageInfo();
    const effectiveRagScope: RagScope = ai.ragScope ?? (ai.useLibraryContext ? 'active' : 'off');

    const ragResult = retrieveRagContext(this.library, {
      prompt: displayPrompt,
      scope: effectiveRagScope,
      maxPages: Math.max(4, ai.maxContextPages),
      includeCurrentPage: ai.includeCurrentPage,
      currentPage: openPage ? { docId: openPage.docId, pageNumber: openPage.pageNumber } : null,
    });
    const ragToolkit =
      effectiveRagScope !== 'off' ? createRagToolkit(this.library, effectiveRagScope) : undefined;

    const citationMap = new Map<string, AiCitation>();
    const addCitation = (docId: string, docName: string, pageNumber: number): void => {
      if (docId.startsWith('temp-attach::')) {
        return;
      }
      const k = `${docId}#${pageNumber}`;
      if (!citationMap.has(k)) {
        citationMap.set(k, { docId, docName, pageNumber });
      }
    };

    for (const p of attachedPages) {
      addCitation(p.docId, p.docName, p.pageNumber);
    }
    for (const p of ragResult.contextPages) {
      addCitation(p.docId, p.docName, p.pageNumber);
    }

    const assistantId = `a-${now + 1}`;
    const assistantMsg: AiChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      createdAt: now + 1,
      model: ai.selectedModel,
      citations: Array.from(citationMap.values()),
      ragTrace: [...ragResult.traceSteps],
      ragSources: [...ragResult.sources],
    };
    await this.library.appendAiMessage(assistantMsg);

    this.isStreaming = true;
    this.streamingMsgId = assistantId;
    this.abortController = new AbortController();
    this.render();

    try {
      const finalText = await streamAiChat({
        config: ai,
        userPrompt: displayPrompt,
        images: attachedImages,
        attachedPages,
        history: historySnapshot,
        contextPages: ragResult.contextPages,
        catalogSummary: ragResult.catalogSummary,
        ragToolkit,
        onRagStep: (step, addedSources) => {
          assistantMsg.ragTrace = [...(assistantMsg.ragTrace ?? []), step];
          const existingSrcKeys = new Set(
            (assistantMsg.ragSources ?? []).map((s) => `${s.docId}#${s.pageNumber}`),
          );
          const nextSources = [...(assistantMsg.ragSources ?? [])];
          for (const src of addedSources) {
            addCitation(src.docId, src.docName, src.pageNumber);
            const k = `${src.docId}#${src.pageNumber}`;
            if (!existingSrcKeys.has(k)) {
              existingSrcKeys.add(k);
              nextSources.push(src);
            }
          }
          assistantMsg.ragSources = nextSources;
          assistantMsg.citations = Array.from(citationMap.values());
          this.updateStreamingMessageDom(assistantMsg);
        },
        signal: this.abortController.signal,
        onToken: (partial) => {
          assistantMsg.content = partial;
          this.updateStreamingMessageDom(assistantMsg);
        },
      });
      assistantMsg.content = finalText;
      await this.library.appendAiMessage(assistantMsg);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        assistantMsg.content = assistantMsg.content
          ? `${assistantMsg.content}\n\n（已手动停止生成）`
          : '（已手动停止生成）';
      } else {
        assistantMsg.error = true;
        assistantMsg.content = `请求失败：${err instanceof Error ? err.message : String(err)}`;
      }
      await this.library.appendAiMessage(assistantMsg);
    } finally {
      this.isStreaming = false;
      this.streamingMsgId = null;
      this.abortController = null;
      this.render();
    }
  }

  private updateStreamingMessageDom(msg: AiChatMessage): void {
    const box = this.container?.querySelector<HTMLElement>('#ai-messages-box');
    const msgEl = box?.querySelector<HTMLElement>(`[data-msg-id="${msg.id}"]`);
    if (!msgEl) {
      return;
    }

    const ragSlot = msgEl.querySelector<HTMLElement>('.ai-rag-slot');
    if (ragSlot) {
      ragSlot.innerHTML = this.buildRagPanelHtml(msg, !msg.content);
      this.bindCitationButtons(ragSlot);
    }

    const body = msgEl.querySelector<HTMLElement>('.ai-msg-body');
    if (body) {
      body.innerHTML = msg.content
        ? renderAiMarkdownToSafeHtml(msg.content, msg.citations ?? [])
        : '<span class="ai-thinking">正在检索资料库并综合思考…</span>';
      this.bindCitationButtons(body);
    }

    const citations = msg.citations ?? [];
    const citeSlot = msgEl.querySelector<HTMLElement>('.ai-citations-slot');
    if (citeSlot && citations.length > 0) {
      citeSlot.innerHTML = this.buildCitationsBarHtml(citations);
      this.bindCitationButtons(citeSlot);
    }

    if (box) {
      box.scrollTop = box.scrollHeight;
    }
  }
}
