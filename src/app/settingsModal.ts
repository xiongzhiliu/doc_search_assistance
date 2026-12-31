import { fetchAvailableModels, normalizeApiBaseUrl } from '../ai/aiService';
import type {
  AiPresetMode,
  AiProviderProfile,
  ImageEnhancePreset,
  SearchMode,
} from '../core/types';
import { requestPersistentStorage } from '../storage/db';
import type { LibraryManager } from './libraryManager';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface DesktopBridgeApi {
  isDesktop?: boolean;
  getStorageInfo?: () => Promise<{
    userDataPath: string;
    isPortable: boolean;
    migratedFrom: string | null;
  }>;
  openDataFolder?: () => Promise<{ ok: boolean }>;
  importLegacyData?: () => Promise<{ ok: boolean; canceled?: boolean; message?: string }>;
}

function getDesktopBridge(): DesktopBridgeApi | undefined {
  return (window as Window & { desktopBridge?: DesktopBridgeApi }).desktopBridge;
}

export interface SettingsModalCallbacks {
  onClose: () => void;
  onSaved: (message: string) => void;
  onExportBookmarks: () => void;
}

/**
 * 综合设置弹窗：
 * - 支持保存、切换、重命名、删除多套模型配置方案（例如本地 Ollama / DeepSeek / 自定义中转站）
 * - 支持根据路由一键动态拉取可用模型并自动持久保存
 * - 支持本地持久化配额查看、收藏导出与默认检索模式设置
 */
export async function renderSettingsModal(
  modalRoot: HTMLElement,
  library: LibraryManager,
  callbacks: SettingsModalCallbacks,
  initialTab: 'ai' | 'enhance' | 'general' = 'ai',
): Promise<void> {
  const storageInfo = await library.getStorageStatus();
  const desktopBridge = getDesktopBridge();
  const desktopStorage = desktopBridge?.getStorageInfo
    ? await desktopBridge.getStorageInfo().catch(() => null)
    : null;
  let currentTab: 'ai' | 'enhance' | 'general' = initialTab;

  // 本地草稿副本，支持在弹窗内自由切换/新增/保存多套配置方案
  let profiles: AiProviderProfile[] = library.settings.aiProfiles.map((p) => ({
    ...p,
    availableModels: [...p.availableModels],
  }));
  let activeProfileId = library.settings.activeAiProfileId;

  const getActiveProfile = (): AiProviderProfile => {
    const found = profiles.find((p) => p.id === activeProfileId) ?? profiles[0];
    if (found) {
      activeProfileId = found.id;
      return found;
    }
    const fallback: AiProviderProfile = {
      id: 'profile-default',
      name: '默认模型配置',
      apiBaseUrl: library.settings.ai.apiBaseUrl,
      apiKey: library.settings.ai.apiKey,
      selectedModel: library.settings.ai.selectedModel,
      availableModels: [...library.settings.ai.availableModels],
      temperature: library.settings.ai.temperature,
      presetMode: library.settings.ai.presetMode,
      customSystemPrompt: library.settings.ai.customSystemPrompt,
      updatedAt: Date.now(),
    };
    profiles = [fallback];
    activeProfileId = fallback.id;
    return fallback;
  };

  const syncFormIntoDraft = (): AiProviderProfile => {
    const prof = getActiveProfile();
    const nameInput = modalRoot.querySelector<HTMLInputElement>('#ai-profile-name');
    const baseInput = modalRoot.querySelector<HTMLInputElement>('#ai-base-url');
    const keyInput = modalRoot.querySelector<HTMLInputElement>('#ai-api-key');
    const manualInput = modalRoot.querySelector<HTMLInputElement>('#ai-model-manual');
    const selectInput = modalRoot.querySelector<HTMLSelectElement>('#ai-model-select');
    const presetInput = modalRoot.querySelector<HTMLSelectElement>('#ai-preset-mode');
    const tempInput = modalRoot.querySelector<HTMLInputElement>('#ai-temperature');
    const customPromptInput = modalRoot.querySelector<HTMLTextAreaElement>('#ai-custom-prompt');

    if (nameInput && nameInput.value.trim()) {
      prof.name = nameInput.value.trim();
    }
    if (baseInput) {
      prof.apiBaseUrl = normalizeApiBaseUrl(baseInput.value);
    }
    if (keyInput) {
      prof.apiKey = keyInput.value.trim();
    }
    const manualModel = manualInput?.value.trim() ?? '';
    const selectModel = selectInput?.value ?? '';
    prof.selectedModel = manualModel || selectModel;
    if (prof.selectedModel && !prof.availableModels.includes(prof.selectedModel)) {
      prof.availableModels = Array.from(new Set([...prof.availableModels, prof.selectedModel]));
    }
    if (presetInput) {
      prof.presetMode = presetInput.value as AiPresetMode;
    }
    if (tempInput) {
      const t = Number(tempInput.value);
      prof.temperature = Number.isFinite(t) ? Math.max(0, Math.min(1.5, t)) : 0.3;
    }
    if (customPromptInput) {
      prof.customSystemPrompt = customPromptInput.value;
    }
    prof.updatedAt = Date.now();
    return prof;
  };

  const persistAllSettings = async (toastMsg: string, closeAfter: boolean): Promise<void> => {
    const prof = syncFormIntoDraft();
    const maxContextPages = Math.max(
      1,
      Math.min(
        10,
        Math.round(
          Number(modalRoot.querySelector<HTMLInputElement>('#ai-context-pages')?.value ?? 5) || 5,
        ),
      ),
    );
    const useLibraryContext =
      modalRoot.querySelector<HTMLInputElement>('#ai-use-context')?.checked ??
      library.settings.ai.useLibraryContext;
    const includeCurrentPage =
      modalRoot.querySelector<HTMLInputElement>('#ai-include-page')?.checked ??
      library.settings.ai.includeCurrentPage;
    const cacheBlobsForOfflineRestart =
      modalRoot.querySelector<HTMLInputElement>('#set-cache-blobs')?.checked ??
      library.settings.cacheBlobsForOfflineRestart;
    const defaultSearchMode = (modalRoot.querySelector<HTMLSelectElement>('#set-default-mode')
      ?.value ?? library.settings.defaultSearchMode) as SearchMode;

    const enh = library.settings.imageEnhance;
    const nextImageEnhance = {
      enabled: modalRoot.querySelector<HTMLInputElement>('#enh-enabled')?.checked ?? enh.enabled,
      perspectiveAndDeskew:
        modalRoot.querySelector<HTMLInputElement>('#enh-perspective')?.checked ??
        enh.perspectiveAndDeskew,
      deblur: modalRoot.querySelector<HTMLInputElement>('#enh-deblur')?.checked ?? enh.deblur,
      illuminationAndContrast:
        modalRoot.querySelector<HTMLInputElement>('#enh-illum')?.checked ??
        enh.illuminationAndContrast,
      preset: (modalRoot.querySelector<HTMLSelectElement>('#enh-preset')?.value ??
        enh.preset) as ImageEnhancePreset,
      autoApplyOnPhotoImport:
        modalRoot.querySelector<HTMLInputElement>('#enh-auto-import')?.checked ??
        enh.autoApplyOnPhotoImport,
      autoApplyInReader:
        modalRoot.querySelector<HTMLInputElement>('#enh-auto-reader')?.checked ??
        enh.autoApplyInReader,
    };

    await library.updateSettings({
      cacheBlobsForOfflineRestart,
      defaultSearchMode,
      imageEnhance: nextImageEnhance,
      aiProfiles: profiles.map((p) => ({ ...p, availableModels: [...p.availableModels] })),
      activeAiProfileId: prof.id,
      ai: {
        ...library.settings.ai,
        apiBaseUrl: prof.apiBaseUrl,
        apiKey: prof.apiKey,
        selectedModel: prof.selectedModel,
        availableModels: [...prof.availableModels],
        temperature: prof.temperature,
        maxContextPages,
        useLibraryContext,
        includeCurrentPage,
        presetMode: prof.presetMode,
        customSystemPrompt: prof.customSystemPrompt,
      },
    });

    if (closeAfter) {
      callbacks.onClose();
    }
    callbacks.onSaved(toastMsg);
  };

  const render = (): void => {
    const prof = getActiveProfile();
    const ai = library.settings.ai;

    const profileOptionsHtml = profiles
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${p.id === prof.id ? 'selected' : ''}>${escapeHtml(p.name)}${p.selectedModel ? ` (${escapeHtml(p.selectedModel)})` : ''}</option>`,
      )
      .join('');

    const modelOptionsHtml = (() => {
      const merged = new Set<string>(prof.availableModels);
      if (prof.selectedModel.trim()) {
        merged.add(prof.selectedModel.trim());
      }
      const list = Array.from(merged);
      if (list.length === 0) {
        return '<option value="">（尚未拉取模型，点击右侧按钮拉取或下方手动填写）</option>';
      }
      return list
        .map(
          (m) =>
            `<option value="${escapeHtml(m)}" ${m === prof.selectedModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
        )
        .join('');
    })();

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="settings-backdrop">
        <div class="modal-card modal-card-wide">
          <div class="modal-header">
            <h2 class="modal-title">⚙️ 系统与模型配置</h2>
            <button id="modal-close" class="btn btn-sm btn-ghost" type="button">关闭</button>
          </div>

          <div class="settings-tabs">
            <button type="button" class="tab-btn ${currentTab === 'ai' ? 'active' : ''}" data-stab="ai">🤖 模型路由与保存方案</button>
            <button type="button" class="tab-btn ${currentTab === 'enhance' ? 'active' : ''}" data-stab="enhance">✨ 照片/扫描画质增强</button>
            <button type="button" class="tab-btn ${currentTab === 'general' ? 'active' : ''}" data-stab="general">💾 本地数据与检索设置</button>
          </div>

          <div class="${currentTab === 'ai' ? '' : 'hidden'}" id="settings-pane-ai">
            <div class="profile-bar-card">
              <div class="profile-bar-top">
                <label class="form-label" for="ai-profile-select" style="margin: 0;">已保存的模型配置方案（共 ${profiles.length} 套）</label>
                <div class="profile-bar-actions">
                  <button id="btn-new-profile" class="btn btn-sm" type="button">+ 新建方案</button>
                  <button id="btn-del-profile" class="btn btn-sm btn-danger" type="button" ${profiles.length <= 1 ? 'disabled' : ''}>删除当前方案</button>
                </div>
              </div>
              <div class="input-with-action">
                <select id="ai-profile-select" class="form-input">${profileOptionsHtml}</select>
                <button id="btn-quick-save-profile" class="btn btn-sm btn-primary" type="button">💾 保存方案</button>
              </div>
              <div class="form-hint">可保存多套不同服务商/本地模型配置（如 DeepSeek、视觉模型、本地 Ollama），关闭重开永久保留并可随时一键切换。</div>
            </div>

            <div class="form-field">
              <label class="form-label" for="ai-profile-name">配置方案名称</label>
              <input
                id="ai-profile-name"
                class="form-input"
                type="text"
                maxlength="40"
                value="${escapeHtml(prof.name)}"
                placeholder="例如：DeepSeek 推理 / 视觉多模态 / 本地 Ollama"
              />
            </div>

            <div class="form-field">
              <label class="form-label" for="ai-base-url">模型 API 路由地址（OpenAI 兼容 / 本地 Ollama）</label>
              <input
                id="ai-base-url"
                class="form-input"
                type="url"
                value="${escapeHtml(prof.apiBaseUrl)}"
                placeholder="例如：http://127.0.0.1:11434/v1 或自定义中转/官方路由 .../v1"
              />
              <div class="form-hint">支持任意 OpenAI 兼容路由（自动拼接 <code>/models</code> 与 <code>/chat/completions</code>）及 Ollama 本地服务。</div>
            </div>

            <div class="form-field">
              <label class="form-label" for="ai-api-key">API Key（本地模型可留空）</label>
              <div class="input-with-action">
                <input
                  id="ai-api-key"
                  class="form-input"
                  type="password"
                  autocomplete="off"
                  value="${escapeHtml(prof.apiKey)}"
                  placeholder="sk-..."
                />
                <button id="btn-toggle-key" class="btn btn-sm" type="button">显示</button>
              </div>
            </div>

            <div class="form-field">
              <label class="form-label" for="ai-model-select">选择模型（可直接按路由拉取并自动保存列表）</label>
              <div class="input-with-action">
                <select id="ai-model-select" class="form-input">
                  ${modelOptionsHtml}
                </select>
                <button id="btn-fetch-models" class="btn btn-primary btn-sm" type="button">🔄 拉取可用模型</button>
              </div>
              <div id="ai-fetch-status" class="form-hint">
                ${prof.availableModels.length > 0 ? `当前方案已保存 ${prof.availableModels.length} 个可选模型。` : '填写路由与 Key 后点击“拉取可用模型”，拉取成功会自动缓存保存。'}
              </div>
            </div>

            <div class="form-field">
              <label class="form-label" for="ai-model-manual">或手动输入模型 ID（覆盖下拉框）</label>
              <input
                id="ai-model-manual"
                class="form-input"
                type="text"
                value="${escapeHtml(prof.selectedModel)}"
                placeholder="例如：gpt-4o-mini / deepseek-chat / qwen2.5-vl:7b"
              />
            </div>

            <div class="form-grid-2">
              <div class="form-field">
                <label class="form-label" for="ai-preset-mode">默认答题风格</label>
                <select id="ai-preset-mode" class="form-input">
                  <option value="balanced" ${prof.presetMode === 'balanced' ? 'selected' : ''}>全能模式（简答+计算均衡）</option>
                  <option value="short-answer" ${prof.presetMode === 'short-answer' ? 'selected' : ''}>简答题模式（得分点精炼）</option>
                  <option value="calculation" ${prof.presetMode === 'calculation' ? 'selected' : ''}>计算题模式（公式+分步代入）</option>
                  <option value="custom" ${prof.presetMode === 'custom' ? 'selected' : ''}>自定义系统提示词</option>
                </select>
              </div>

              <div class="form-field">
                <label class="form-label" for="ai-context-pages">附带参考课件页数 (1–10)</label>
                <input
                  id="ai-context-pages"
                  class="form-input"
                  type="number"
                  min="1"
                  max="10"
                  value="${ai.maxContextPages}"
                />
              </div>
            </div>

            <div class="form-grid-2">
              <div class="form-field">
                <label class="form-label" for="ai-temperature">温度 Temperature (0.0–1.5)</label>
                <input
                  id="ai-temperature"
                  class="form-input"
                  type="number"
                  step="0.1"
                  min="0"
                  max="1.5"
                  value="${prof.temperature}"
                />
              </div>
              <div class="form-field form-checkbox-stack">
                <label class="checkbox-label">
                  <input id="ai-use-context" type="checkbox" ${ai.useLibraryContext ? 'checked' : ''} />
                  <span>自动结合资料库检索结果回答</span>
                </label>
                <label class="checkbox-label">
                  <input id="ai-include-page" type="checkbox" ${ai.includeCurrentPage ? 'checked' : ''} />
                  <span>附带当前阅读器打开的页面</span>
                </label>
              </div>
            </div>

            <div class="form-field ${prof.presetMode === 'custom' ? '' : 'hidden'}" id="custom-prompt-wrap">
              <label class="form-label" for="ai-custom-prompt">自定义系统提示词</label>
              <textarea
                id="ai-custom-prompt"
                class="note-textarea"
                placeholder="输入你希望模型遵守的回答格式与学科要求…"
              >${escapeHtml(prof.customSystemPrompt)}</textarea>
            </div>
          </div>

          <div class="${currentTab === 'enhance' ? '' : 'hidden'}" id="settings-pane-enhance">
            <div class="storage-card">
              <div class="storage-card-row">
                <strong>照片与扫描文档离线画质增强引擎</strong>
                <span class="badge ${library.settings.imageEnhance.enabled ? 'badge-ok' : 'badge-info'}">
                  ${library.settings.imageEnhance.enabled ? '已开启' : '未开启'}
                </span>
              </div>
              <div class="storage-card-meta">
                100% 本机离线像素算法，无需联网。可自动对手机拍摄的讲义/板书/错题照片或倾斜模糊的扫描 PDF 页面执行<strong>畸变纠正（透视拉正 + 倾角拉直）、去模糊锐化与去阴影提亮</strong>，同时显著提升离线 OCR 识别准确率。
              </div>
              <div class="form-field" style="margin: 6px 0 0;">
                <label class="checkbox-label">
                  <input id="enh-enabled" type="checkbox" ${library.settings.imageEnhance.enabled ? 'checked' : ''} />
                  <span><strong>启用画质增强总开关</strong></span>
                </label>
              </div>
            </div>

            <div class="form-field">
              <span class="form-label">增强能力细项</span>
              <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 4px;">
                <label class="checkbox-label">
                  <input id="enh-perspective" type="checkbox" ${library.settings.imageEnhance.perspectiveAndDeskew ? 'checked' : ''} />
                  <span><strong>📐 畸变纠正</strong>：自动检测纸张/屏幕四边形边缘执行透视拉正，并对歪斜文字行执行 ±7° 倾角纠偏</span>
                </label>
                <label class="checkbox-label">
                  <input id="enh-deblur" type="checkbox" ${library.settings.imageEnhance.deblur ? 'checked' : ''} />
                  <span><strong>✨ 去模糊锐化</strong>：多尺度反锐化掩膜（仅锐化真实笔画边缘，保留原图色彩且抑制纸纹噪点）</span>
                </label>
                <label class="checkbox-label">
                  <input id="enh-illum" type="checkbox" ${library.settings.imageEnhance.illuminationAndContrast ? 'checked' : ''} />
                  <span><strong>💡 去阴影与光照均衡</strong>：消除拍照暗角/手机阴影，智能区分浅色纸张与深色黑板提升对比度</span>
                </label>
              </div>
            </div>

            <div class="form-field">
              <label class="form-label" for="enh-preset">增强风格预设</label>
              <select id="enh-preset" class="form-input">
                <option value="natural" ${library.settings.imageEnhance.preset === 'natural' ? 'selected' : ''}>自然清晰（推荐：保留彩色课件与黑板原貌，不误漂白）</option>
                <option value="scan-white" ${library.settings.imageEnhance.preset === 'scan-white' ? 'selected' : ''}>白底文档扫描件（强力去阴影漂白白底 + 黑字加浓，适合拍纸质试卷/课本）</option>
                <option value="strong-deblur" ${library.settings.imageEnhance.preset === 'strong-deblur' ? 'selected' : ''}>强力去模糊（适合明显手抖、对焦发虚或远距拍摄的照片）</option>
              </select>
            </div>

            <div class="form-field">
              <span class="form-label">自动生效场景</span>
              <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 4px;">
                <label class="checkbox-label">
                  <input id="enh-auto-import" type="checkbox" ${library.settings.imageEnhance.autoApplyOnPhotoImport ? 'checked' : ''} />
                  <span>在「📷 照片建文档」导入照片时，默认自动应用画质增强（可随时预览对比或还原原图）</span>
                </label>
                <label class="checkbox-label">
                  <input id="enh-auto-reader" type="checkbox" ${library.settings.imageEnhance.autoApplyInReader ? 'checked' : ''} />
                  <span>在右侧阅读器查看无文字扫描 PDF 页与照片页时，自动开启画质增强显示（并优先用增强图执行离线 OCR）</span>
                </label>
              </div>
            </div>
          </div>

          <div class="${currentTab === 'general' ? '' : 'hidden'}" id="settings-pane-general">
            <div class="storage-card">
              <div class="storage-card-row">
                <strong>本地持久化状态（关闭重开保留数据）</strong>
                <span class="badge ${storageInfo.persisted ? 'badge-ok' : 'badge-info'}">
                  ${storageInfo.persisted ? '已开启防清理保护' : 'IndexedDB 本地持久保存'}
                </span>
              </div>
              <div class="storage-card-meta">
                已保存文档原文：<strong>${storageInfo.cachedDocCount} / ${storageInfo.totalDocCount}</strong> 份 ·
                已占用本地存储：<strong>${storageInfo.usageMB} MB</strong>
                ${storageInfo.quotaMB > 0 ? ` / ${storageInfo.quotaMB} MB` : ''}
              </div>
              <div class="storage-card-actions">
                <button id="btn-request-persist" class="btn btn-sm" type="button">申请浏览器持久化保护</button>
                <button id="btn-export-bookmarks" class="btn btn-sm" type="button">导出收藏速查表 (.md)</button>
              </div>
            </div>

            ${
              desktopStorage
                ? `
                <div class="storage-card">
                  <div class="storage-card-row">
                    <strong>桌面版跨版本共享数据目录</strong>
                    <span class="badge ${desktopStorage.isPortable ? 'badge-info' : 'badge-ok'}">
                      ${desktopStorage.isPortable ? '便携模式 (portable.flag)' : '跨版本自动继承'}
                    </span>
                  </div>
                  <div class="storage-card-meta">
                    当前数据位置：<code>${escapeHtml(desktopStorage.userDataPath)}</code>
                  </div>
                  <div class="storage-card-meta">
                    以后升级任意新版本 .exe 都会自动读取该目录，<strong>无需重新导入资料或重配模型</strong>。如需切换或恢复其他旧版本文件夹的数据，可点下方按钮一键导入（会自动备份当前数据）。
                  </div>
                  ${
                    desktopStorage.migratedFrom
                      ? `<div class="storage-card-meta">已自动从旧版迁移：<code>${escapeHtml(desktopStorage.migratedFrom)}</code></div>`
                      : ''
                  }
                  <div class="storage-card-actions">
                    <button id="btn-open-data-dir" class="btn btn-sm" type="button">📁 打开数据目录</button>
                    <button id="btn-import-legacy-data" class="btn btn-sm btn-primary" type="button">🔄 从旧版本目录导入/切换数据…</button>
                  </div>
                </div>
              `
                : ''
            }

            <div class="form-field">
              <label class="checkbox-label">
                <input id="set-cache-blobs" type="checkbox" ${library.settings.cacheBlobsForOfflineRestart ? 'checked' : ''} />
                <span>导入 PDF 时完整保存原文到本地 IndexedDB（关闭页面重新打开后免重选、直接阅读）</span>
              </label>
            </div>

            <div class="form-field">
              <label class="form-label" for="set-default-mode">默认检索模式</label>
              <select id="set-default-mode" class="form-input">
                <option value="hybrid" ${library.settings.defaultSearchMode === 'hybrid' ? 'selected' : ''}>语义混合（推荐：精确关键词 + 语义联想 + 题型增强）</option>
                <option value="exact" ${library.settings.defaultSearchMode === 'exact' ? 'selected' : ''}>精确语法（严格子串与布尔逻辑）</option>
                <option value="semantic" ${library.settings.defaultSearchMode === 'semantic' ? 'selected' : ''}>语义联想（适合整段粘贴简答/计算题干）</option>
              </select>
            </div>
          </div>

          <div class="modal-footer">
            <button id="modal-cancel" class="btn" type="button">取消</button>
            <button id="modal-save" class="btn btn-primary" type="button">保存并应用</button>
          </div>
        </div>
      </div>
    `;

    bindEvents();
  };

  const bindEvents = (): void => {
    modalRoot.querySelector('#modal-close')?.addEventListener('click', callbacks.onClose);
    modalRoot.querySelector('#modal-cancel')?.addEventListener('click', callbacks.onClose);
    modalRoot.querySelector('#settings-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        callbacks.onClose();
      }
    });

    modalRoot.querySelectorAll<HTMLButtonElement>('[data-stab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.stab as 'ai' | 'enhance' | 'general' | undefined;
        if (next && next !== currentTab) {
          currentTab = next;
          modalRoot.querySelectorAll('[data-stab]').forEach((b) => {
            b.classList.toggle('active', (b as HTMLElement).dataset.stab === currentTab);
          });
          modalRoot
            .querySelector('#settings-pane-ai')
            ?.classList.toggle('hidden', currentTab !== 'ai');
          modalRoot
            .querySelector('#settings-pane-enhance')
            ?.classList.toggle('hidden', currentTab !== 'enhance');
          modalRoot
            .querySelector('#settings-pane-general')
            ?.classList.toggle('hidden', currentTab !== 'general');
        }
      });
    });

    // 切换已保存的配置方案
    const profileSelect = modalRoot.querySelector<HTMLSelectElement>('#ai-profile-select');
    profileSelect?.addEventListener('change', () => {
      syncFormIntoDraft();
      if (profileSelect.value) {
        activeProfileId = profileSelect.value;
        render();
      }
    });

    // 新建配置方案
    modalRoot.querySelector('#btn-new-profile')?.addEventListener('click', () => {
      syncFormIntoDraft();
      const newId = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newProf: AiProviderProfile = {
        id: newId,
        name: `模型配置 ${profiles.length + 1}`,
        apiBaseUrl: '',
        apiKey: '',
        selectedModel: '',
        availableModels: [],
        temperature: 0.3,
        presetMode: 'balanced',
        customSystemPrompt: '',
        updatedAt: Date.now(),
      };
      profiles.push(newProf);
      activeProfileId = newId;
      render();
      modalRoot.querySelector<HTMLInputElement>('#ai-profile-name')?.focus();
    });

    // 删除当前方案
    modalRoot.querySelector('#btn-del-profile')?.addEventListener('click', () => {
      if (profiles.length <= 1) {
        return;
      }
      profiles = profiles.filter((p) => p.id !== activeProfileId);
      activeProfileId = profiles[0]?.id ?? 'profile-default';
      render();
      void persistAllSettings('已删除该模型配置方案。', false);
    });

    // 立即保存当前方案（不关闭弹窗，方便继续配置其他方案）
    modalRoot.querySelector('#btn-quick-save-profile')?.addEventListener('click', () => {
      const prof = syncFormIntoDraft();
      void persistAllSettings(`已保存模型配置「${prof.name}」。`, false).then(() => {
        render();
      });
    });

    const keyInput = modalRoot.querySelector<HTMLInputElement>('#ai-api-key');
    const toggleKeyBtn = modalRoot.querySelector<HTMLButtonElement>('#btn-toggle-key');
    toggleKeyBtn?.addEventListener('click', () => {
      if (!keyInput) {
        return;
      }
      const hidden = keyInput.type === 'password';
      keyInput.type = hidden ? 'text' : 'password';
      toggleKeyBtn.textContent = hidden ? '隐藏' : '显示';
    });

    const modelSelect = modalRoot.querySelector<HTMLSelectElement>('#ai-model-select');
    const modelManual = modalRoot.querySelector<HTMLInputElement>('#ai-model-manual');
    modelSelect?.addEventListener('change', () => {
      if (modelManual && modelSelect.value) {
        modelManual.value = modelSelect.value;
      }
    });

    const presetSelect = modalRoot.querySelector<HTMLSelectElement>('#ai-preset-mode');
    const customWrap = modalRoot.querySelector<HTMLElement>('#custom-prompt-wrap');
    presetSelect?.addEventListener('change', () => {
      customWrap?.classList.toggle('hidden', presetSelect.value !== 'custom');
    });

    const fetchBtn = modalRoot.querySelector<HTMLButtonElement>('#btn-fetch-models');
    const fetchStatus = modalRoot.querySelector<HTMLElement>('#ai-fetch-status');
    fetchBtn?.addEventListener('click', () => {
      const baseUrlInput = modalRoot.querySelector<HTMLInputElement>('#ai-base-url');
      const rawUrl = baseUrlInput?.value ?? '';
      const rawKey = keyInput?.value ?? '';
      if (!rawUrl.trim()) {
        if (fetchStatus) {
          fetchStatus.textContent = '请先填写 API 路由地址。';
          fetchStatus.className = 'form-hint text-danger';
        }
        return;
      }

      fetchBtn.disabled = true;
      fetchBtn.textContent = '拉取中…';
      if (fetchStatus) {
        fetchStatus.textContent = `正在请求 ${normalizeApiBaseUrl(rawUrl)}/models …`;
        fetchStatus.className = 'form-hint';
      }

      void fetchAvailableModels(rawUrl, rawKey)
        .then(async (res) => {
          const prof = syncFormIntoDraft();
          prof.availableModels = res.models;
          const currentManual = modelManual?.value.trim() ?? '';
          const preferred = res.models.includes(currentManual)
            ? currentManual
            : (res.models[0] ?? '');
          prof.selectedModel = preferred;

          if (modelSelect) {
            modelSelect.innerHTML = res.models
              .map(
                (m) =>
                  `<option value="${escapeHtml(m)}" ${m === preferred ? 'selected' : ''}>${escapeHtml(m)}</option>`,
              )
              .join('');
          }
          if (modelManual && preferred) {
            modelManual.value = preferred;
          }
          if (fetchStatus) {
            fetchStatus.textContent = `拉取成功并已自动保存！从 ${res.endpointUsed} 获取到 ${res.models.length} 个可用模型。`;
            fetchStatus.className = 'form-hint text-success';
          }
          // 拉取成功后自动持久化保存，避免忘记点击保存而丢失
          await persistAllSettings(`已自动保存 ${res.models.length} 个可用模型。`, false);
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (fetchStatus) {
            fetchStatus.textContent = msg;
            fetchStatus.className = 'form-hint text-danger';
          }
        })
        .finally(() => {
          fetchBtn.disabled = false;
          fetchBtn.textContent = '🔄 拉取可用模型';
        });
    });

    modalRoot.querySelector('#btn-request-persist')?.addEventListener('click', () => {
      void requestPersistentStorage().then((res) => {
        callbacks.onSaved(
          res.persisted
            ? '浏览器已授予持久化存储保护，关闭页面后数据将长期安全保留。'
            : '本地存储数据默认不会在关闭窗口时清除。',
        );
      });
    });

    modalRoot.querySelector('#btn-export-bookmarks')?.addEventListener('click', () => {
      callbacks.onExportBookmarks();
    });

    modalRoot.querySelector('#btn-open-data-dir')?.addEventListener('click', () => {
      void desktopBridge?.openDataFolder?.();
    });

    modalRoot.querySelector('#btn-import-legacy-data')?.addEventListener('click', () => {
      void desktopBridge?.importLegacyData?.();
    });

    modalRoot.querySelector('#modal-save')?.addEventListener('click', () => {
      const prof = syncFormIntoDraft();
      void persistAllSettings(`配置方案「${prof.name}」已保存并生效。`, true);
    });
  };

  render();
}
