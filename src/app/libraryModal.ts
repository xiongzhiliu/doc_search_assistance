import type { LibraryRecord } from '../core/types';
import { LIBRARY_COLORS } from '../storage/db';
import type { LibraryManager } from './libraryManager';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface LibraryModalCallbacks {
  onClose: () => void;
  onChanged: (toastMsg: string) => void;
}

/**
 * 新建或编辑资料库弹窗。
 */
export function renderLibraryFormModal(
  modalRoot: HTMLElement,
  library: LibraryManager,
  editingLib: LibraryRecord | null,
  callbacks: LibraryModalCallbacks,
): void {
  const isEdit = Boolean(editingLib);
  let selectedColor =
    editingLib?.color ??
    LIBRARY_COLORS[library.libraries.length % LIBRARY_COLORS.length] ??
    '#1d5fd6';

  const docCount = editingLib ? library.getDocsInLibrary(editingLib.id).length : 0;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="lib-modal-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h2 class="modal-title">${isEdit ? '管理资料库' : '新建独立资料库'}</h2>
          <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
        </div>

        <div class="form-field">
          <label class="form-label" for="lib-name-input">资料库名称</label>
          <input
            id="lib-name-input"
            class="form-input"
            type="text"
            maxlength="40"
            value="${escapeHtml(editingLib?.name ?? '')}"
            placeholder="例如：无线传输技术、历年真题库、信号与系统"
          />
        </div>

        <div class="form-field">
          <label class="form-label" for="lib-desc-input">备注说明（可选）</label>
          <input
            id="lib-desc-input"
            class="form-input"
            type="text"
            maxlength="80"
            value="${escapeHtml(editingLib?.description ?? '')}"
            placeholder="记录课程名称、考试范围或章节说明…"
          />
        </div>

        <div class="form-field">
          <span class="form-label">主题标识色</span>
          <div class="color-swatch-row">
            ${LIBRARY_COLORS.map(
              (c) => `
              <button
                type="button"
                class="color-swatch ${c === selectedColor ? 'active' : ''}"
                data-color="${c}"
                style="background: ${c}"
                aria-label="颜色 ${c}"
              ></button>
            `,
            ).join('')}
          </div>
        </div>

        ${
          isEdit && editingLib
            ? `
            <div class="danger-zone-box">
              <div class="danger-zone-info">
                当前资料库包含 <strong>${docCount}</strong> 份已导入 PDF 资料（仅清除本工具本地索引与缓存，硬盘原文件不受影响）。
              </div>
              <div class="danger-zone-actions">
                <button id="btn-clear-this-lib" class="btn btn-sm btn-danger" type="button" ${docCount === 0 ? 'disabled' : ''}>清空本库资料</button>
                <button
                  id="btn-delete-this-lib"
                  class="btn btn-sm btn-danger"
                  type="button"
                  ${library.libraries.length <= 1 ? 'disabled title="至少保留一个资料库"' : ''}
                >删除此资料库</button>
              </div>
            </div>
          `
            : ''
        }

        <div class="modal-footer">
          <button id="modal-cancel" class="btn" type="button">取消</button>
          <button id="modal-save-lib" class="btn btn-primary" type="button">${isEdit ? '保存修改' : '创建并切换'}</button>
        </div>
      </div>
    </div>
  `;

  modalRoot.querySelector('#modal-close')?.addEventListener('click', callbacks.onClose);
  modalRoot.querySelector('#modal-cancel')?.addEventListener('click', callbacks.onClose);
  modalRoot.querySelector('#lib-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      callbacks.onClose();
    }
  });

  modalRoot.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedColor = btn.dataset.color ?? selectedColor;
      modalRoot.querySelectorAll('[data-color]').forEach((b) => {
        b.classList.toggle('active', (b as HTMLElement).dataset.color === selectedColor);
      });
    });
  });

  modalRoot.querySelector('#btn-clear-this-lib')?.addEventListener('click', () => {
    if (!editingLib) {
      return;
    }
    void library.clearCurrentLibraryDocs(editingLib.id).then((removed) => {
      callbacks.onClose();
      callbacks.onChanged(`已清空资料库「${editingLib.name}」中的 ${removed} 份资料。`);
    });
  });

  modalRoot.querySelector('#btn-delete-this-lib')?.addEventListener('click', () => {
    if (!editingLib) {
      return;
    }
    void library
      .deleteLibrary(editingLib.id)
      .then((res) => {
        callbacks.onClose();
        callbacks.onChanged(
          `已删除资料库「${editingLib.name}」（同步移除 ${res.deletedDocs} 份索引，硬盘原文件完好）。`,
        );
      })
      .catch((err: unknown) => {
        callbacks.onChanged(err instanceof Error ? err.message : '删除失败');
      });
  });

  const nameInput = modalRoot.querySelector<HTMLInputElement>('#lib-name-input');
  nameInput?.focus();
  nameInput?.select();

  modalRoot.querySelector('#modal-save-lib')?.addEventListener('click', () => {
    const name = nameInput?.value.trim() ?? '';
    const desc = (modalRoot.querySelector<HTMLInputElement>('#lib-desc-input')?.value ?? '').trim();
    if (!name) {
      nameInput?.focus();
      return;
    }

    if (editingLib) {
      void library
        .updateLibrary(editingLib.id, { name, description: desc, color: selectedColor })
        .then(() => {
          callbacks.onClose();
          callbacks.onChanged(`资料库「${name}」已更新。`);
        });
    } else {
      void library.createLibrary(name, desc, selectedColor).then(() => {
        callbacks.onClose();
        callbacks.onChanged(`已创建并切换到新资料库「${name}」。`);
      });
    }
  });
}

/**
 * 批量移动已选文档到目标资料库弹窗。
 */
export function renderMoveDocsModal(
  modalRoot: HTMLElement,
  library: LibraryManager,
  docIds: readonly string[],
  callbacks: LibraryModalCallbacks,
): void {
  const otherLibs = library.libraries.filter((l) => l.id !== library.activeLibraryId);
  if (otherLibs.length === 0) {
    callbacks.onChanged('暂无其他资料库，请先点击“+ 新建库”创建一个资料库。');
    return;
  }

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="move-modal-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h2 class="modal-title">移动 ${docIds.length} 份资料至其他资料库</h2>
          <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
        </div>
        <div class="form-field">
          <label class="form-label" for="move-target-lib">选择目标资料库</label>
          <select id="move-target-lib" class="form-input">
            ${otherLibs
              .map(
                (l) =>
                  `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}（当前 ${library.getDocsInLibrary(l.id).length} 份）</option>`,
              )
              .join('')}
          </select>
        </div>
        <div class="modal-footer">
          <button id="modal-cancel" class="btn" type="button">取消</button>
          <button id="modal-confirm-move" class="btn btn-primary" type="button">确认移动</button>
        </div>
      </div>
    </div>
  `;

  modalRoot.querySelector('#modal-close')?.addEventListener('click', callbacks.onClose);
  modalRoot.querySelector('#modal-cancel')?.addEventListener('click', callbacks.onClose);
  modalRoot.querySelector('#move-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      callbacks.onClose();
    }
  });

  modalRoot.querySelector('#modal-confirm-move')?.addEventListener('click', () => {
    const targetId =
      modalRoot.querySelector<HTMLSelectElement>('#move-target-lib')?.value ?? otherLibs[0]?.id;
    if (!targetId) {
      return;
    }
    const targetName = library.getLibraryById(targetId)?.name ?? '目标库';
    void library.moveDocumentsToLibrary(docIds, targetId).then((moved) => {
      callbacks.onClose();
      callbacks.onChanged(`已将 ${moved} 份资料移动到「${targetName}」。`);
    });
  });
}
