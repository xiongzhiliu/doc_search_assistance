import { enhanceImageDataUrl, formatEnhanceStatsLabel } from '../core/imageEnhance';
import type { DocumentRecord } from '../core/types';
import { checkOfflineOcrPack } from '../ocr/ocrService';
import type { LibraryManager } from './libraryManager';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const naturalNameCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

interface DraftPhotoItem {
  id: string;
  name: string;
  originalDataUrl: string;
  originalAspectRatio: number;
  enhancedDataUrl?: string;
  enhancedAspectRatio?: number;
  enhanceSummary?: string;
  useEnhanced: boolean;
  manualNote: string;
}

function getItemActiveDataUrl(it: DraftPhotoItem): string {
  return it.useEnhanced && it.enhancedDataUrl ? it.enhancedDataUrl : it.originalDataUrl;
}

function getItemActiveAspectRatio(it: DraftPhotoItem): number {
  return it.useEnhanced && it.enhancedAspectRatio ? it.enhancedAspectRatio : it.originalAspectRatio;
}

type PhotoPreviewMode = 'grid' | 'large' | 'list';

async function compressPhotoForLibrary(
  file: File,
  maxDimension = 1800,
): Promise<{ dataUrl: string; aspectRatio: number }> {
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

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        resolve({ dataUrl: rawDataUrl, aspectRatio: 0.75 });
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
        resolve({ dataUrl: rawDataUrl, aspectRatio: w / h });
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);
      resolve({
        dataUrl: canvas.toDataURL('image/jpeg', 0.88),
        aspectRatio: Math.round((targetW / targetH) * 1000) / 1000,
      });
    };
    img.onerror = () => resolve({ dataUrl: rawDataUrl, aspectRatio: 0.75 });
    img.src = rawDataUrl;
  });
}

export interface CustomDocModalCallbacks {
  onClose: () => void;
  onCreated: (doc: DocumentRecord, toastMsg: string) => void;
}

/**
 * 在当前资料库中自定义新建一个多照片文件（或向已有照片文档追加照片）：
 * - 默认宽屏大卡片清晰预览（完整无裁剪），支持一键切换「大卡片 / 超大单列 / 紧凑列表」
 * - 点击任意照片直接打开全屏高清灯箱预览（支持 ← / → 方向键翻看、灯箱内直接前移/后移/删除）
 * - 支持鼠标直接拖拽卡片排序、按文件名自然排序、一键反转顺序与输入目标页码直达重排
 * - 支持创建后自动执行本地离线中英文 OCR，立即可进行精确语句与语义搜索
 */
export async function renderCustomPhotoDocModal(
  modalRoot: HTMLElement,
  library: LibraryManager,
  appendTargetDoc: DocumentRecord | null,
  callbacks: CustomDocModalCallbacks,
): Promise<void> {
  const ocrAvail = await checkOfflineOcrPack();
  const activeLib = library.getActiveLibrary();
  const isAppend = Boolean(appendTargetDoc);

  let draftName = appendTargetDoc?.name ?? '';
  let runOcr = ocrAvail.available;
  let autoEnhance =
    library.settings.imageEnhance.enabled && library.settings.imageEnhance.autoApplyOnPhotoImport;
  let previewMode: PhotoPreviewMode = 'grid';
  let items: DraftPhotoItem[] = [];
  let isSaving = false;
  let isEnhancing = false;
  let draggedPhotoId: string | null = null;
  let lightboxIndex: number | null = null;

  const enhanceSingleItem = async (item: DraftPhotoItem): Promise<void> => {
    const cfg = library.settings.imageEnhance;
    const activeCfg = {
      perspectiveAndDeskew: cfg.perspectiveAndDeskew,
      deblur: cfg.deblur,
      illuminationAndContrast: cfg.illuminationAndContrast,
      preset: cfg.preset,
    };
    const res = await enhanceImageDataUrl(item.originalDataUrl, activeCfg, 1800);
    item.enhancedDataUrl = res.dataUrl;
    item.enhancedAspectRatio = res.aspectRatio;
    item.enhanceSummary = formatEnhanceStatsLabel(res.stats);
    item.useEnhanced = true;
  };

  const moveItemToIndex = (fromIdx: number, toIdx: number): void => {
    if (
      fromIdx < 0 ||
      fromIdx >= items.length ||
      toIdx < 0 ||
      toIdx >= items.length ||
      fromIdx === toIdx
    ) {
      return;
    }
    const [moved] = items.splice(fromIdx, 1);
    if (moved) {
      items.splice(toIdx, 0, moved);
    }
  };

  const addFiles = async (files: readonly File[]): Promise<void> => {
    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imgFiles.length === 0) {
      return;
    }
    // 批量选择时先按文件名自然数字序排列，避免系统乱序返回
    const sorted = [...imgFiles].sort((a, b) => naturalNameCollator.compare(a.name, b.name));
    for (const file of sorted) {
      try {
        const res = await compressPhotoForLibrary(file);
        const draft: DraftPhotoItem = {
          id: `ph-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || `照片 ${items.length + 1}`,
          originalDataUrl: res.dataUrl,
          originalAspectRatio: res.aspectRatio,
          useEnhanced: false,
          manualNote: '',
        };
        if (autoEnhance) {
          try {
            await enhanceSingleItem(draft);
          } catch {
            draft.useEnhanced = false;
          }
        }
        items.push(draft);
      } catch {
        // 跳过损坏图片
      }
    }
    render();
  };

  const handlePaste = (e: ClipboardEvent): void => {
    const clipItems = e.clipboardData?.items;
    if (!clipItems) {
      return;
    }
    const files: File[] = [];
    for (const ci of Array.from(clipItems)) {
      if (ci.kind === 'file' && ci.type.startsWith('image/')) {
        const f = ci.getAsFile();
        if (f) {
          files.push(f);
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const handleKeydown = (e: KeyboardEvent): void => {
    if (lightboxIndex === null) {
      return;
    }
    const activeEl = document.activeElement;
    const isTyping =
      activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      lightboxIndex = null;
      renderLightbox();
      return;
    }
    if (isTyping) {
      return;
    }
    if (e.key === 'ArrowLeft' && lightboxIndex > 0) {
      e.preventDefault();
      lightboxIndex -= 1;
      renderLightbox();
    } else if (e.key === 'ArrowRight' && lightboxIndex < items.length - 1) {
      e.preventDefault();
      lightboxIndex += 1;
      renderLightbox();
    }
  };

  const cleanupAndClose = (): void => {
    window.removeEventListener('paste', handlePaste);
    window.removeEventListener('keydown', handleKeydown, true);
    callbacks.onClose();
  };

  window.addEventListener('paste', handlePaste);
  window.addEventListener('keydown', handleKeydown, true);

  const renderLightbox = (): void => {
    const host = modalRoot.querySelector<HTMLElement>('#photo-lightbox-host');
    if (!host) {
      return;
    }
    if (lightboxIndex === null || lightboxIndex < 0 || lightboxIndex >= items.length) {
      lightboxIndex = null;
      host.innerHTML = '';
      host.classList.add('hidden');
      return;
    }

    const idx = lightboxIndex;
    const item = items[idx];
    if (!item) {
      lightboxIndex = null;
      host.innerHTML = '';
      host.classList.add('hidden');
      return;
    }

    host.classList.remove('hidden');
    const lbImgUrl = getItemActiveDataUrl(item);
    host.innerHTML = `
      <div class="photo-lightbox-backdrop" id="photo-lightbox-bg">
        <div class="photo-lightbox-dialog">
          <div class="photo-lightbox-header">
            <div class="photo-lightbox-title">
              <span class="badge badge-info">第 ${idx + 1} / ${items.length} 页</span>
              <strong>${escapeHtml(item.name)}</strong>
              ${item.useEnhanced && item.enhanceSummary ? `<span class="badge badge-ok">✨ ${escapeHtml(item.enhanceSummary)}</span>` : ''}
            </div>
            <div class="photo-lightbox-actions">
              <button type="button" class="btn btn-sm ${item.useEnhanced ? 'btn-active' : ''}" id="lb-toggle-enhance" ${isEnhancing ? 'disabled' : ''} title="一键对比画质增强（畸变纠正 + 去模糊）与原图">
                ${isEnhancing ? '增强中…' : item.useEnhanced ? '↩ 对比原图' : '✨ 画质增强'}
              </button>
              <button type="button" class="btn btn-sm" id="lb-prev" ${idx === 0 ? 'disabled' : ''} title="快捷键 ←">← 上一张</button>
              <button type="button" class="btn btn-sm" id="lb-next" ${idx >= items.length - 1 ? 'disabled' : ''} title="快捷键 →">下一张 →</button>
              <button type="button" class="btn btn-sm" id="lb-move-left" ${idx === 0 ? 'disabled' : ''} title="将当前照片往前排一页">⬅️ 页序前移</button>
              <button type="button" class="btn btn-sm" id="lb-move-right" ${idx >= items.length - 1 ? 'disabled' : ''} title="将当前照片往后排一页">页序后移 ➡️</button>
              <button type="button" class="btn btn-sm btn-danger" id="lb-delete">删除本页</button>
              <button type="button" class="btn btn-sm btn-primary" id="lb-close">关闭预览 (Esc)</button>
            </div>
          </div>

          <div class="photo-lightbox-stage">
            <img class="photo-lightbox-img" src="${lbImgUrl}" alt="${escapeHtml(item.name)}" />
          </div>

          <div class="photo-lightbox-footer">
            <label class="form-label" for="lb-note-input" style="margin: 0; white-space: nowrap;">本页备注/关键词：</label>
            <input
              id="lb-note-input"
              class="form-input"
              type="text"
              value="${escapeHtml(item.manualNote)}"
              placeholder="可在此直接补充本页的手写公式或关键词…"
            />
          </div>
        </div>
      </div>
    `;

    host.querySelector('#lb-close')?.addEventListener('click', () => {
      lightboxIndex = null;
      renderLightbox();
    });
    host.querySelector('#photo-lightbox-bg')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        lightboxIndex = null;
        renderLightbox();
      }
    });
    host.querySelector('#lb-toggle-enhance')?.addEventListener('click', () => {
      if (isEnhancing) {
        return;
      }
      if (item.useEnhanced) {
        item.useEnhanced = false;
        render();
      } else if (item.enhancedDataUrl) {
        item.useEnhanced = true;
        render();
      } else {
        isEnhancing = true;
        renderLightbox();
        void enhanceSingleItem(item).finally(() => {
          isEnhancing = false;
          render();
        });
      }
    });
    host.querySelector('#lb-prev')?.addEventListener('click', () => {
      if (lightboxIndex !== null && lightboxIndex > 0) {
        lightboxIndex -= 1;
        renderLightbox();
      }
    });
    host.querySelector('#lb-next')?.addEventListener('click', () => {
      if (lightboxIndex !== null && lightboxIndex < items.length - 1) {
        lightboxIndex += 1;
        renderLightbox();
      }
    });
    host.querySelector('#lb-move-left')?.addEventListener('click', () => {
      if (lightboxIndex !== null && lightboxIndex > 0) {
        moveItemToIndex(lightboxIndex, lightboxIndex - 1);
        lightboxIndex -= 1;
        render();
      }
    });
    host.querySelector('#lb-move-right')?.addEventListener('click', () => {
      if (lightboxIndex !== null && lightboxIndex < items.length - 1) {
        moveItemToIndex(lightboxIndex, lightboxIndex + 1);
        lightboxIndex += 1;
        render();
      }
    });
    host.querySelector('#lb-delete')?.addEventListener('click', () => {
      if (lightboxIndex !== null) {
        items.splice(lightboxIndex, 1);
        if (items.length === 0) {
          lightboxIndex = null;
        } else if (lightboxIndex >= items.length) {
          lightboxIndex = items.length - 1;
        }
        render();
      }
    });
    const noteInp = host.querySelector<HTMLInputElement>('#lb-note-input');
    noteInp?.addEventListener('input', () => {
      item.manualNote = noteInp.value;
      const cardNote = modalRoot.querySelector<HTMLInputElement>(
        `[data-note-id="${CSS.escape(item.id)}"]`,
      );
      if (cardNote) {
        cardNote.value = noteInp.value;
      }
    });
  };

  const render = (): void => {
    const prevScroll = modalRoot.querySelector<HTMLElement>('.photo-draft-scroll')?.scrollTop ?? 0;

    const listHtml =
      items.length === 0
        ? '<div class="photo-draft-empty">还没有添加照片。可点击上方按钮多选、直接拖入多张照片，或按 <strong>Ctrl + V</strong> 粘贴截图。<br />导入后支持<strong>大图清晰预览、点击全屏高清核对（←/→ 翻页）、鼠标直接拖拽卡片排序</strong>。</div>'
        : `<div class="photo-draft-scroll photo-draft-${previewMode}">
            ${items
              .map(
                (it, idx) => `
              <article class="photo-card photo-card-${previewMode}" draggable="true" data-photo-id="${escapeHtml(it.id)}" data-photo-idx="${idx}">
                <div class="photo-card-head">
                  <span class="photo-card-drag" title="按住此处拖动卡片调整顺序">⋮⋮</span>
                  <label class="photo-order-wrap" title="可直接输入目标页码回车快速移动">
                    <span>第</span>
                    <input
                      type="number"
                      class="photo-order-input"
                      min="1"
                      max="${items.length}"
                      value="${idx + 1}"
                      data-jump-idx="${idx}"
                    />
                    <span>页</span>
                  </label>
                  <span class="photo-card-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
                  <div class="photo-card-ops">
                    <button type="button" class="btn btn-sm btn-ghost ${it.useEnhanced ? 'btn-active' : ''}" data-toggle-enh-idx="${idx}" title="${it.useEnhanced ? `已增强（${escapeHtml(it.enhanceSummary ?? '')}），点击还原原图` : '对该照片执行画质增强（畸变纠正 + 去模糊）'}">${it.useEnhanced ? '✨' : '🪄'}</button>
                    <button type="button" class="btn btn-sm btn-ghost" data-zoom-idx="${idx}" title="全屏高清大图预览">🔍</button>
                    <button type="button" class="btn btn-sm btn-ghost" data-move-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="前移一页">${previewMode === 'grid' ? '←' : '↑'}</button>
                    <button type="button" class="btn btn-sm btn-ghost" data-move-down="${idx}" ${idx === items.length - 1 ? 'disabled' : ''} title="后移一页">${previewMode === 'grid' ? '→' : '↓'}</button>
                    <button type="button" class="btn btn-sm btn-ghost btn-danger-text" data-rm-photo="${escapeHtml(it.id)}" title="移除此照片">×</button>
                  </div>
                </div>
                <div class="photo-card-body">
                  <div class="photo-card-img-wrap" data-zoom-idx="${idx}" title="点击全屏高清查看（支持 ← / → 键切换、对比原图并排序）">
                    <img class="photo-card-img" src="${getItemActiveDataUrl(it)}" alt="${escapeHtml(it.name)}" />
                    ${it.useEnhanced && it.enhanceSummary ? `<span class="photo-enh-badge">✨ ${escapeHtml(it.enhanceSummary)}</span>` : ''}
                    <span class="photo-zoom-hint">点击放大查看</span>
                  </div>
                  <input
                    class="form-input photo-note-input"
                    type="text"
                    data-note-id="${escapeHtml(it.id)}"
                    value="${escapeHtml(it.manualNote)}"
                    placeholder="可选：补充本页手写公式/例题关键词（助检索直达）"
                  />
                </div>
              </article>
            `,
              )
              .join('')}
          </div>`;

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="custom-doc-backdrop">
        <div class="modal-card modal-card-xl" id="custom-doc-card">
          <div class="modal-header">
            <h2 class="modal-title">${isAppend ? `📸 追加照片到「${escapeHtml(appendTargetDoc?.name ?? '')}」` : `📸 新建自定义照片文档（归属：${escapeHtml(activeLib.name)}）`}</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>

          <div class="photo-top-controls">
            ${
              !isAppend
                ? `
                <div class="photo-name-field">
                  <label class="form-label" for="custom-doc-name" style="margin: 0; white-space: nowrap;">文档名称</label>
                  <input
                    id="custom-doc-name"
                    class="form-input"
                    type="text"
                    maxlength="60"
                    value="${escapeHtml(draftName)}"
                    placeholder="例如：考前手写公式集、板书例题汇总、计算真题拍照"
                  />
                </div>
              `
                : ''
            }
            <div class="photo-upload-bar" id="photo-drop-zone">
              <input id="custom-photo-input" class="sr-only" type="file" accept="image/*" multiple />
              <button id="btn-pick-photos" class="btn btn-primary btn-sm" type="button">+ 添加照片 / 截图</button>
              <span class="photo-upload-hint">已添加 <strong>${items.length}</strong> 张 · 支持拖拽图片到窗口或 <code>Ctrl+V</code> 粘贴 · 拖动卡片或点击照片可放大核对顺序</span>
              ${
                items.length > 0
                  ? `
                  <div class="photo-toolbar-right">
                    <button id="btn-enhance-all" class="btn btn-sm" type="button" ${isEnhancing ? 'disabled' : ''} title="对全部照片执行畸变纠正 + 去模糊 + 去阴影画质增强（可随时还原原图）">${isEnhancing ? '✨ 增强处理中…' : '✨ 增强全部'}</button>
                    ${items.some((x) => x.useEnhanced) ? '<button id="btn-restore-all" class="btn btn-sm btn-ghost" type="button" title="还原全部照片为原始拍摄图">↩ 还原原图</button>' : ''}
                    <button id="btn-sort-natural" class="btn btn-sm" type="button" title="按文件名中的数字自然顺序排列（如 2 在 10 前面）">🔤 按文件名排序</button>
                    <button id="btn-sort-reverse" class="btn btn-sm" type="button" title="一键首尾倒置全部照片顺序">⇅ 反转顺序</button>
                    <div class="mode-pills" role="group" aria-label="预览尺寸">
                      <button type="button" class="mode-pill ${previewMode === 'grid' ? 'active' : ''}" data-pview="grid">大卡片</button>
                      <button type="button" class="mode-pill ${previewMode === 'large' ? 'active' : ''}" data-pview="large">超大单列</button>
                      <button type="button" class="mode-pill ${previewMode === 'list' ? 'active' : ''}" data-pview="list">紧凑列表</button>
                    </div>
                  </div>
                `
                  : ''
              }
            </div>
          </div>

          <div class="photo-draft-area">
            ${listHtml}
          </div>

          <div class="photo-modal-bottom">
            <div style="display: flex; flex-direction: column; gap: 4px;">
              <label class="checkbox-label">
                <input id="custom-doc-enhance" type="checkbox" ${autoEnhance ? 'checked' : ''} />
                <span>导入时自动画质增强（畸变纠正 + 去模糊，可在设置中调整风格）</span>
              </label>
              <label class="checkbox-label">
                <input id="custom-doc-ocr" type="checkbox" ${runOcr ? 'checked' : ''} ${ocrAvail.available ? '' : 'disabled'} />
                <span>${
                  ocrAvail.available
                    ? '保存后自动执行本地离线中英文 OCR 识别（立即可进行精确语句与语义检索）'
                    : '未检测到本地 OCR 模型（仍可手动填写每页关键词/备注进行检索）'
                }</span>
              </label>
            </div>
            <div class="modal-footer" style="margin-top: 0;">
              <button id="modal-cancel" class="btn" type="button" ${isSaving ? 'disabled' : ''}>取消</button>
              <button id="modal-create-custom-doc" class="btn btn-primary" type="button" ${items.length === 0 || isSaving ? 'disabled' : ''}>
                ${isSaving ? '保存与 OCR 识别中…' : isAppend ? `确认追加 (${items.length} 页)` : `创建文件 (${items.length} 页)`}
              </button>
            </div>
          </div>
        </div>
        <div id="photo-lightbox-host" class="hidden"></div>
      </div>
    `;

    const scrollBox = modalRoot.querySelector<HTMLElement>('.photo-draft-scroll');
    if (scrollBox && prevScroll > 0) {
      scrollBox.scrollTop = prevScroll;
    }

    bindEvents();
    if (lightboxIndex !== null) {
      renderLightbox();
    }
  };

  const bindEvents = (): void => {
    modalRoot.querySelector('#modal-close')?.addEventListener('click', cleanupAndClose);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', cleanupAndClose);
    modalRoot.querySelector('#custom-doc-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !isSaving && lightboxIndex === null) {
        cleanupAndClose();
      }
    });

    const nameInput = modalRoot.querySelector<HTMLInputElement>('#custom-doc-name');
    nameInput?.addEventListener('input', () => {
      draftName = nameInput.value;
    });

    const ocrCb = modalRoot.querySelector<HTMLInputElement>('#custom-doc-ocr');
    ocrCb?.addEventListener('change', () => {
      runOcr = ocrCb.checked;
    });

    const enhCb = modalRoot.querySelector<HTMLInputElement>('#custom-doc-enhance');
    enhCb?.addEventListener('change', () => {
      autoEnhance = enhCb.checked;
    });

    modalRoot.querySelector('#btn-enhance-all')?.addEventListener('click', () => {
      if (isEnhancing || items.length === 0) {
        return;
      }
      isEnhancing = true;
      render();
      void (async () => {
        for (const it of items) {
          if (!it.enhancedDataUrl) {
            try {
              await enhanceSingleItem(it);
            } catch {
              // 忽略单张失败
            }
          } else {
            it.useEnhanced = true;
          }
        }
      })().finally(() => {
        isEnhancing = false;
        render();
      });
    });

    modalRoot.querySelector('#btn-restore-all')?.addEventListener('click', () => {
      for (const it of items) {
        it.useEnhanced = false;
      }
      render();
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-toggle-enh-idx]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isEnhancing) {
          return;
        }
        const idx = Number(btn.dataset.toggleEnhIdx);
        const target = items[idx];
        if (!target) {
          return;
        }
        if (target.useEnhanced) {
          target.useEnhanced = false;
          render();
        } else if (target.enhancedDataUrl) {
          target.useEnhanced = true;
          render();
        } else {
          isEnhancing = true;
          render();
          void enhanceSingleItem(target).finally(() => {
            isEnhancing = false;
            render();
          });
        }
      });
    });

    const fileInput = modalRoot.querySelector<HTMLInputElement>('#custom-photo-input');
    modalRoot.querySelector('#btn-pick-photos')?.addEventListener('click', () => {
      if (fileInput) {
        fileInput.value = '';
        fileInput.click();
      }
    });
    fileInput?.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void addFiles(Array.from(fileInput.files));
      }
    });

    // 整个弹窗卡片都支持拖入新照片文件（不影响内部卡片拖拽排序）
    const modalCard = modalRoot.querySelector<HTMLElement>('#custom-doc-card');
    const dropZone = modalRoot.querySelector<HTMLElement>('#photo-drop-zone');
    modalCard?.addEventListener('dragover', (e) => {
      if (draggedPhotoId) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      dropZone?.classList.add('drag-over-img');
    });
    modalCard?.addEventListener('dragleave', () => {
      dropZone?.classList.remove('drag-over-img');
    });
    modalCard?.addEventListener('drop', (e) => {
      if (draggedPhotoId) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      dropZone?.classList.remove('drag-over-img');
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void addFiles(Array.from(e.dataTransfer.files));
      }
    });

    modalRoot.querySelector('#btn-sort-natural')?.addEventListener('click', () => {
      items.sort((a, b) => naturalNameCollator.compare(a.name, b.name));
      render();
    });

    modalRoot.querySelector('#btn-sort-reverse')?.addEventListener('click', () => {
      items.reverse();
      render();
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-pview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.pview as PhotoPreviewMode | undefined;
        if (next && next !== previewMode) {
          previewMode = next;
          render();
        }
      });
    });

    // 卡片拖拽排序
    modalRoot.querySelectorAll<HTMLElement>('.photo-card').forEach((card) => {
      const photoId = card.dataset.photoId;
      if (!photoId) {
        return;
      }
      card.addEventListener('dragstart', (e) => {
        // 如果用户在输入框内选中文字，不触发拖拽
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
          e.preventDefault();
          return;
        }
        draggedPhotoId = photoId;
        card.classList.add('dragging-photo');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', photoId);
        }
      });
      card.addEventListener('dragend', () => {
        draggedPhotoId = null;
        card.classList.remove('dragging-photo');
        modalRoot.querySelectorAll('.photo-card').forEach((el) => {
          el.classList.remove('drag-over-before', 'drag-over-after');
        });
      });
      card.addEventListener('dragover', (e) => {
        if (!draggedPhotoId || draggedPhotoId === photoId) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const rect = card.getBoundingClientRect();
        const isBefore =
          previewMode === 'grid'
            ? e.clientX < rect.left + rect.width / 2
            : e.clientY < rect.top + rect.height / 2;
        card.classList.toggle('drag-over-before', isBefore);
        card.classList.toggle('drag-over-after', !isBefore);
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('drag-over-before', 'drag-over-after');
      });
      card.addEventListener('drop', (e) => {
        if (!draggedPhotoId || draggedPhotoId === photoId) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const rect = card.getBoundingClientRect();
        const isBefore =
          previewMode === 'grid'
            ? e.clientX < rect.left + rect.width / 2
            : e.clientY < rect.top + rect.height / 2;
        const fromIdx = items.findIndex((x) => x.id === draggedPhotoId);
        const targetIdx = items.findIndex((x) => x.id === photoId);
        draggedPhotoId = null;
        card.classList.remove('drag-over-before', 'drag-over-after');
        if (fromIdx >= 0 && targetIdx >= 0 && fromIdx !== targetIdx) {
          const [moved] = items.splice(fromIdx, 1);
          if (moved) {
            const newTargetIdx = items.findIndex((x) => x.id === photoId);
            const insertAt = isBefore ? newTargetIdx : newTargetIdx + 1;
            items.splice(Math.max(0, insertAt), 0, moved);
            render();
          }
        }
      });
    });

    // 直接输入页码重排
    modalRoot.querySelectorAll<HTMLInputElement>('[data-jump-idx]').forEach((inp) => {
      const commitJump = (): void => {
        const fromIdx = Number(inp.dataset.jumpIdx);
        const raw = Math.round(Number(inp.value));
        if (!Number.isFinite(raw)) {
          inp.value = String(fromIdx + 1);
          return;
        }
        const toIdx = Math.max(0, Math.min(items.length - 1, raw - 1));
        if (toIdx !== fromIdx) {
          moveItemToIndex(fromIdx, toIdx);
          render();
        } else {
          inp.value = String(fromIdx + 1);
        }
      };
      inp.addEventListener('change', commitJump);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitJump();
        }
      });
    });

    // 点击照片或 🔍 按钮打开全屏高清灯箱
    modalRoot.querySelectorAll<HTMLElement>('[data-zoom-idx]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(el.dataset.zoomIdx);
        if (Number.isFinite(idx) && idx >= 0 && idx < items.length) {
          lightboxIndex = idx;
          renderLightbox();
        }
      });
    });

    modalRoot.querySelectorAll<HTMLInputElement>('[data-note-id]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const target = items.find((x) => x.id === inp.dataset.noteId);
        if (target) {
          target.manualNote = inp.value;
        }
      });
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-move-up]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.moveUp);
        if (idx > 0 && idx < items.length) {
          moveItemToIndex(idx, idx - 1);
          render();
        }
      });
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-move-down]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.moveDown);
        if (idx >= 0 && idx < items.length - 1) {
          moveItemToIndex(idx, idx + 1);
          render();
        }
      });
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-rm-photo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.rmPhoto;
        items = items.filter((x) => x.id !== id);
        render();
      });
    });

    modalRoot.querySelector('#modal-create-custom-doc')?.addEventListener('click', () => {
      if (items.length === 0 || isSaving) {
        return;
      }
      isSaving = true;
      render();

      const payload = items.map((it) => ({
        name: it.name,
        dataUrl: getItemActiveDataUrl(it),
        aspectRatio: getItemActiveAspectRatio(it),
        manualNote: it.manualNote,
      }));

      if (appendTargetDoc) {
        void library
          .appendImagesToDocument(appendTargetDoc.docId, payload, runOcr)
          .then((res) => {
            cleanupAndClose();
            callbacks.onCreated(
              appendTargetDoc,
              `已向「${appendTargetDoc.name}」追加 ${res.addedPages} 页照片${runOcr ? `（离线 OCR 已识别 ${res.ocrRecognized} 页）` : ''}。`,
            );
          })
          .catch(() => {
            isSaving = false;
            render();
          });
      } else {
        const finalName = draftName.trim() || `照片资料-${new Date().toLocaleTimeString('zh-CN')}`;
        void library
          .createCustomImageDocument({
            name: finalName,
            items: payload,
            runOcrImmediately: runOcr,
            libraryId: activeLib.id,
          })
          .then((res) => {
            cleanupAndClose();
            callbacks.onCreated(
              res.doc,
              `已创建照片文档「${res.doc.name}」（共 ${res.doc.pageCount} 页${runOcr ? `，离线 OCR 已识别 ${res.ocrRecognized} 页` : ''}），现已支持精确语句与语义检索。`,
            );
          })
          .catch(() => {
            isSaving = false;
            render();
          });
      }
    });
  };

  render();
}
