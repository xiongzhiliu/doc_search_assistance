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

interface DraftPhotoItem {
  id: string;
  name: string;
  dataUrl: string;
  aspectRatio: number;
  manualNote: string;
}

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
 * - 支持多选照片、拖拽图片、Ctrl+V 直接粘贴截图
 * - 支持调整照片顺序、为单张照片填写备注/关键词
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
  let items: DraftPhotoItem[] = [];
  let isSaving = false;

  const addFiles = async (files: readonly File[]): Promise<void> => {
    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imgFiles.length === 0) {
      return;
    }
    for (const file of imgFiles) {
      try {
        const res = await compressPhotoForLibrary(file);
        items.push({
          id: `ph-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || `照片 ${items.length + 1}`,
          dataUrl: res.dataUrl,
          aspectRatio: res.aspectRatio,
          manualNote: '',
        });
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

  const cleanupAndClose = (): void => {
    window.removeEventListener('paste', handlePaste);
    callbacks.onClose();
  };

  window.addEventListener('paste', handlePaste);

  const render = (): void => {
    const listHtml =
      items.length === 0
        ? '<div class="photo-drop-empty">还没有添加照片。可点击下方按钮多选、拖拽照片进来，或直接 <strong>Ctrl + V</strong> 粘贴截图。</div>'
        : `<div class="photo-draft-list">
            ${items
              .map(
                (it, idx) => `
              <div class="photo-draft-row" data-photo-id="${escapeHtml(it.id)}">
                <img class="photo-draft-thumb" src="${it.dataUrl}" alt="${escapeHtml(it.name)}" />
                <div class="photo-draft-info">
                  <div class="photo-draft-title">第 ${idx + 1} 页 · ${escapeHtml(it.name)}</div>
                  <input
                    class="form-input photo-note-input"
                    type="text"
                    data-note-id="${escapeHtml(it.id)}"
                    value="${escapeHtml(it.manualNote)}"
                    placeholder="可选：补充手写公式关键字/例题标题（帮助语义与语句直达）"
                  />
                </div>
                <div class="photo-draft-btns">
                  <button type="button" class="btn btn-sm btn-ghost" data-move-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-move-down="${idx}" ${idx === items.length - 1 ? 'disabled' : ''} title="下移">↓</button>
                  <button type="button" class="btn btn-sm btn-ghost btn-danger-text" data-rm-photo="${escapeHtml(it.id)}" title="移除">×</button>
                </div>
              </div>
            `,
              )
              .join('')}
          </div>`;

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="custom-doc-backdrop">
        <div class="modal-card modal-card-wide">
          <div class="modal-header">
            <h2 class="modal-title">${isAppend ? `📸 追加照片到「${escapeHtml(appendTargetDoc?.name ?? '')}」` : `📸 新建自定义照片文档（归属：${escapeHtml(activeLib.name)}）`}</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>

          ${
            !isAppend
              ? `
              <div class="form-field">
                <label class="form-label" for="custom-doc-name">自定义文件名称</label>
                <input
                  id="custom-doc-name"
                  class="form-input"
                  type="text"
                  maxlength="60"
                  value="${escapeHtml(draftName)}"
                  placeholder="例如：考前手写公式集、板书例题汇总、历年计算真题拍照"
                />
              </div>
            `
              : ''
          }

          <div class="form-field">
            <div class="photo-upload-bar" id="photo-drop-zone">
              <input id="custom-photo-input" class="sr-only" type="file" accept="image/*" multiple />
              <button id="btn-pick-photos" class="btn btn-primary btn-sm" type="button">+ 选择多张照片 / 截图</button>
              <span class="form-hint" style="margin: 0;">支持 JPG / PNG / WebP，可拖拽多图到此处或直接 Ctrl+V 粘贴（已添加 ${items.length} 张）</span>
            </div>
            ${listHtml}
          </div>

          <div class="form-field">
            <label class="checkbox-label">
              <input id="custom-doc-ocr" type="checkbox" ${runOcr ? 'checked' : ''} ${ocrAvail.available ? '' : 'disabled'} />
              <span>${
                ocrAvail.available
                  ? '保存后自动执行本地离线中英文 OCR 识别（立即可进行精确语句与语义检索）'
                  : '未检测到本地 OCR 模型（仍可手动填写每页关键词/备注进行检索）'
              }</span>
            </label>
          </div>

          <div class="modal-footer">
            <button id="modal-cancel" class="btn" type="button" ${isSaving ? 'disabled' : ''}>取消</button>
            <button id="modal-create-custom-doc" class="btn btn-primary" type="button" ${items.length === 0 || isSaving ? 'disabled' : ''}>
              ${isSaving ? '保存与 OCR 识别中…' : isAppend ? `确认追加 (${items.length} 页)` : `创建文件 (${items.length} 页)`}
            </button>
          </div>
        </div>
      </div>
    `;

    bindEvents();
  };

  const bindEvents = (): void => {
    modalRoot.querySelector('#modal-close')?.addEventListener('click', cleanupAndClose);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', cleanupAndClose);
    modalRoot.querySelector('#custom-doc-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !isSaving) {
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

    const dropZone = modalRoot.querySelector<HTMLElement>('#photo-drop-zone');
    dropZone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('drag-over');
    });
    dropZone?.addEventListener('dragleave', () => {
      dropZone.classList.remove('drag-over');
    });
    dropZone?.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('drag-over');
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void addFiles(Array.from(e.dataTransfer.files));
      }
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
          const prev = items[idx - 1];
          const curr = items[idx];
          if (prev && curr) {
            items[idx - 1] = curr;
            items[idx] = prev;
            render();
          }
        }
      });
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-move-down]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.moveDown);
        if (idx >= 0 && idx < items.length - 1) {
          const curr = items[idx];
          const next = items[idx + 1];
          if (curr && next) {
            items[idx] = next;
            items[idx + 1] = curr;
            render();
          }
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
        dataUrl: it.dataUrl,
        aspectRatio: it.aspectRatio,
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
