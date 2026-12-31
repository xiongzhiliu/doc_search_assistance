import { extractFirstImageDataUrlFromHtml } from '../ai/aiService';
import type { AiPageAttachment, DocumentRecord } from '../core/types';
import {
  detectDocumentFormat,
  indexOfficeOrTextDocument,
  SUPPORTED_FILE_ACCEPT,
} from '../docs/officeParser';
import type { LibraryManager } from './libraryManager';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface PageAttachmentBuilder {
  buildAttachmentForLibraryPage: (
    docId: string,
    pageNumber: number,
    includeImage: boolean,
  ) => Promise<AiPageAttachment | null>;
}

/**
 * 将资料库中的任意一页（PDF / PPTX / DOCX / 照片文档 / TXT）打包为可发给模型的页面附件（文字 + 可选高清截图/嵌入图）。
 */
export async function buildLibraryPageAttachment(
  library: LibraryManager,
  docId: string,
  pageNumber: number,
  includeImage = true,
): Promise<AiPageAttachment | null> {
  const doc = library.getDocById(docId);
  const pageRec = library.getPageRecord(docId, pageNumber);
  if (!doc || !pageRec) {
    return null;
  }

  const fmt = doc.format ?? 'pdf';
  let imageDataUrl: string | undefined;

  if (includeImage) {
    if (fmt === 'images' && pageRec.imageDataUrl) {
      imageDataUrl = pageRec.imageDataUrl;
    } else if (fmt === 'pdf') {
      const rendered = await library.pdfService.renderThumbnailDataUrl(docId, pageNumber, 1280);
      if (rendered) {
        imageDataUrl = rendered;
      }
    } else if (pageRec.richHtml) {
      imageDataUrl = extractFirstImageDataUrlFromHtml(pageRec.richHtml);
    }
  }

  return {
    id: `att-${docId}#${pageNumber}-${Date.now()}`,
    docId,
    docName: doc.name,
    pageNumber,
    pageTitle: pageRec.pageTitle,
    format: fmt,
    text: pageRec.displayText,
    imageDataUrl,
    includeImage: Boolean(includeImage && imageDataUrl),
  };
}

export interface PagePickerCallbacks {
  onClose: () => void;
  onAttachPages: (attachments: AiPageAttachment[]) => void;
}

/**
 * 弹窗：让用户直接挑选资料库中的某页 PPT/PDF/DOCX/照片，或直接上传本机文件作为模型参考输入。
 */
export function renderAgentPagePickerModal(
  modalRoot: HTMLElement,
  library: LibraryManager,
  defaultDocId: string | null,
  defaultPageNum: number,
  callbacks: PagePickerCallbacks,
): void {
  let tab: 'library' | 'local' = 'library';
  const validDocs = library.docs.filter((d) => d.status !== 'error');

  let selectedDocId =
    (defaultDocId && validDocs.some((d) => d.docId === defaultDocId) ? defaultDocId : null) ??
    library.getDocsInLibrary(library.activeLibraryId).find((d) => d.status !== 'error')?.docId ??
    validDocs[0]?.docId ??
    '';
  let selectedPage = defaultDocId === selectedDocId ? defaultPageNum : 1;
  let includeImage = true;
  let docFilter = '';
  let localStatus =
    '选择一个本地文档（PDF / PPTX / DOCX / MD / TXT），系统会离线提取页面内容直接作为模型输入，无需导入资料库。';
  let isBusy = false;

  const getFilteredDocs = (): DocumentRecord[] => {
    const q = docFilter.trim().toLowerCase();
    if (!q) {
      return validDocs;
    }
    return validDocs.filter(
      (d) => d.name.toLowerCase().includes(q) || d.relativePath.toLowerCase().includes(q),
    );
  };

  const render = (): void => {
    const docs = getFilteredDocs();
    const activeDoc =
      docs.find((d) => d.docId === selectedDocId) ??
      validDocs.find((d) => d.docId === selectedDocId) ??
      docs[0];
    if (activeDoc && activeDoc.docId !== selectedDocId) {
      selectedDocId = activeDoc.docId;
      selectedPage = 1;
    }

    const maxPage = activeDoc ? Math.max(1, activeDoc.pageCount) : 1;
    selectedPage = Math.max(1, Math.min(maxPage, selectedPage));
    const pageRec = activeDoc ? library.getPageRecord(activeDoc.docId, selectedPage) : undefined;
    const previewSnippet = pageRec?.displayText
      ? `${pageRec.displayText.slice(0, 260)}${pageRec.displayText.length > 260 ? '…' : ''}`
      : '（本页为纯图像或暂无文字，勾选下方“附带页面截图”即可让视觉模型直接看图解题）';

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="picker-backdrop">
        <div class="modal-card modal-card-wide">
          <div class="modal-header">
            <h2 class="modal-title">📎 附加课件页或文档文件给模型</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>

          <div class="settings-tabs">
            <button type="button" class="tab-btn ${tab === 'library' ? 'active' : ''}" data-ptab="library">📚 从资料库挑选某页（PPT / PDF / 照片）</button>
            <button type="button" class="tab-btn ${tab === 'local' ? 'active' : ''}" data-ptab="local">📄 直接附加本机文件</button>
          </div>

          <div class="${tab === 'library' ? '' : 'hidden'}">
            ${
              validDocs.length === 0
                ? '<div class="empty-state"><p>当前资料库还没有文档，可先导入文档或切换到“直接附加本机文件”。</p></div>'
                : `
                <div class="form-field">
                  <label class="form-label" for="picker-doc-filter">筛选文档</label>
                  <input id="picker-doc-filter" class="form-input" type="search" value="${escapeHtml(docFilter)}" placeholder="输入课件/文档名关键词快速筛选…" />
                </div>

                <div class="form-grid-2">
                  <div class="form-field">
                    <label class="form-label" for="picker-doc-select">选择文档</label>
                    <select id="picker-doc-select" class="form-input">
                      ${docs
                        .map((d) => {
                          const libName =
                            library.getLibraryById(d.libraryId ?? 'default')?.name ?? '';
                          return `<option value="${escapeHtml(d.docId)}" ${d.docId === activeDoc?.docId ? 'selected' : ''}>[${(d.format ?? 'pdf').toUpperCase()}] ${escapeHtml(d.name)} (${d.pageCount}页${libName ? ` · ${escapeHtml(libName)}` : ''})</option>`;
                        })
                        .join('')}
                    </select>
                  </div>
                  <div class="form-field">
                    <label class="form-label" for="picker-page-num">页码 / 幻灯片编号 (1–${maxPage})</label>
                    <div class="input-with-action">
                      <button id="picker-page-prev" class="btn btn-sm" type="button" ${selectedPage <= 1 ? 'disabled' : ''}>上页</button>
                      <input id="picker-page-num" class="form-input" type="number" min="1" max="${maxPage}" value="${selectedPage}" style="text-align: center;" />
                      <button id="picker-page-next" class="btn btn-sm" type="button" ${selectedPage >= maxPage ? 'disabled' : ''}>下页</button>
                    </div>
                  </div>
                </div>

                <div class="picker-preview-box">
                  <div class="picker-preview-head">
                    <strong>${escapeHtml(activeDoc?.name ?? '')} · 第 ${selectedPage} 页${pageRec?.pageTitle ? `（${escapeHtml(pageRec.pageTitle)}）` : ''}</strong>
                  </div>
                  <div class="picker-preview-text">${escapeHtml(previewSnippet)}</div>
                </div>

                <div class="form-field" style="margin-top: 10px;">
                  <label class="checkbox-label">
                    <input id="picker-include-img" type="checkbox" ${includeImage ? 'checked' : ''} />
                    <span>同时附带该页渲染截图 / 嵌入图片（推荐给支持视觉的多模态模型，直接识别复杂公式与图表）</span>
                  </label>
                </div>
              `
            }
          </div>

          <div class="${tab === 'local' ? '' : 'hidden'}">
            <div class="storage-card">
              <input id="picker-local-file" class="sr-only" type="file" accept="${SUPPORTED_FILE_ACCEPT}" />
              <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                <button id="btn-picker-local" class="btn btn-primary" type="button" ${isBusy ? 'disabled' : ''}>
                  ${isBusy ? '正在解析文件…' : '选择本地文档 (PDF / PPTX / DOCX / TXT / MD)'}
                </button>
                <label class="checkbox-label">
                  <input id="picker-local-img" type="checkbox" ${includeImage ? 'checked' : ''} />
                  <span>PDF 同步附带前 2 页高清截图</span>
                </label>
              </div>
              <div class="form-hint">${escapeHtml(localStatus)}</div>
            </div>
          </div>

          <div class="modal-footer">
            <button id="modal-cancel" class="btn" type="button">取消</button>
            ${
              tab === 'library' && activeDoc
                ? `<button id="modal-confirm-attach" class="btn btn-primary" type="button" ${isBusy ? 'disabled' : ''}>${isBusy ? '正在生成页面附件…' : `📎 附加第 ${selectedPage} 页`}</button>`
                : ''
            }
          </div>
        </div>
      </div>
    `;

    bindEvents();
  };

  const bindEvents = (): void => {
    modalRoot.querySelector('#modal-close')?.addEventListener('click', callbacks.onClose);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', callbacks.onClose);
    modalRoot.querySelector('#picker-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !isBusy) {
        callbacks.onClose();
      }
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-ptab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.ptab as 'library' | 'local' | undefined;
        if (next && next !== tab) {
          tab = next;
          render();
        }
      });
    });

    const filterInput = modalRoot.querySelector<HTMLInputElement>('#picker-doc-filter');
    filterInput?.addEventListener('input', () => {
      docFilter = filterInput.value;
      render();
      const restored = modalRoot.querySelector<HTMLInputElement>('#picker-doc-filter');
      if (restored) {
        restored.focus();
        restored.setSelectionRange(docFilter.length, docFilter.length);
      }
    });

    const docSel = modalRoot.querySelector<HTMLSelectElement>('#picker-doc-select');
    docSel?.addEventListener('change', () => {
      selectedDocId = docSel.value;
      selectedPage = 1;
      render();
    });

    const pageInput = modalRoot.querySelector<HTMLInputElement>('#picker-page-num');
    pageInput?.addEventListener('change', () => {
      const val = Number(pageInput.value);
      if (Number.isFinite(val)) {
        selectedPage = Math.round(val);
        render();
      }
    });

    modalRoot.querySelector('#picker-page-prev')?.addEventListener('click', () => {
      selectedPage = Math.max(1, selectedPage - 1);
      render();
    });
    modalRoot.querySelector('#picker-page-next')?.addEventListener('click', () => {
      selectedPage += 1;
      render();
    });

    modalRoot
      .querySelector<HTMLInputElement>('#picker-include-img')
      ?.addEventListener('change', (e) => {
        includeImage = (e.target as HTMLInputElement).checked;
      });
    modalRoot
      .querySelector<HTMLInputElement>('#picker-local-img')
      ?.addEventListener('change', (e) => {
        includeImage = (e.target as HTMLInputElement).checked;
      });

    modalRoot.querySelector('#modal-confirm-attach')?.addEventListener('click', () => {
      if (!selectedDocId || isBusy) {
        return;
      }
      isBusy = true;
      render();
      void buildLibraryPageAttachment(library, selectedDocId, selectedPage, includeImage)
        .then((att) => {
          if (att) {
            callbacks.onAttachPages([att]);
            callbacks.onClose();
          } else {
            isBusy = false;
            render();
          }
        })
        .catch(() => {
          isBusy = false;
          render();
        });
    });

    const localInput = modalRoot.querySelector<HTMLInputElement>('#picker-local-file');
    modalRoot.querySelector('#btn-picker-local')?.addEventListener('click', () => {
      if (localInput) {
        localInput.value = '';
        localInput.click();
      }
    });

    localInput?.addEventListener('change', () => {
      const file = localInput.files?.[0];
      if (!file) {
        return;
      }
      const fmt = detectDocumentFormat(file.name);
      if (!fmt) {
        localStatus = '不支持的文件格式，请选择 PDF / PPTX / DOCX / PPT / DOC / MD / TXT。';
        render();
        return;
      }
      isBusy = true;
      localStatus = `正在离线解析「${file.name}」…`;
      render();

      void (async () => {
        try {
          const buf = await file.arrayBuffer();
          const tempDocId = `temp-attach::${Date.now()}`;
          const extracted =
            fmt === 'pdf'
              ? await library.pdfService.indexDocumentFromBuffer(tempDocId, buf)
              : await indexOfficeOrTextDocument(tempDocId, file.name, fmt, buf);

          const maxAttachPages = Math.min(4, extracted.pages.length);
          const attachments: AiPageAttachment[] = [];

          if (fmt === 'pdf' && includeImage) {
            library.pdfService.registerSource(tempDocId, () => Promise.resolve(buf.slice(0)));
          }

          for (let i = 0; i < maxAttachPages; i += 1) {
            const p = extracted.pages[i];
            if (!p) {
              continue;
            }
            let imageDataUrl: string | undefined;
            if (includeImage && fmt === 'pdf' && i < 2) {
              imageDataUrl =
                (await library.pdfService.renderThumbnailDataUrl(tempDocId, p.pageNumber, 1280)) ??
                undefined;
            } else if (includeImage && p.richHtml) {
              imageDataUrl = extractFirstImageDataUrlFromHtml(p.richHtml);
            }
            attachments.push({
              id: `local-${Date.now()}-${i}`,
              docId: tempDocId,
              docName: file.name,
              pageNumber: p.pageNumber,
              pageTitle: p.pageTitle,
              format: fmt,
              text: p.displayText,
              imageDataUrl,
              includeImage: Boolean(includeImage && imageDataUrl),
            });
          }

          if (fmt === 'pdf') {
            library.pdfService.evictDocument(tempDocId);
          }

          callbacks.onAttachPages(attachments);
          callbacks.onClose();
        } catch (err) {
          isBusy = false;
          localStatus = `解析失败：${err instanceof Error ? err.message : String(err)}`;
          render();
        }
      })();
    });
  };

  render();
}
