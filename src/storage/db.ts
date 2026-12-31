import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_LIBRARY_ID,
  type AiChatMessage,
  type AiConfig,
  type AiProviderProfile,
  type AppSettings,
  type BookmarkRecord,
  type DocumentRecord,
  type ImageEnhanceConfig,
  type LibraryRecord,
  type PageIndexRecord,
  type SearchHistoryRecord,
  type WorkspaceSessionState,
} from '../core/types';

export interface StoredFileHandle {
  docId: string;
  handle: FileSystemFileHandle;
}

export interface StoredFileBlob {
  docId: string;
  data: ArrayBuffer;
  byteLength: number;
}

interface OfflinePdfDbSchema extends DBSchema {
  libraries: {
    key: string;
    value: LibraryRecord;
  };
  documents: {
    key: string;
    value: DocumentRecord;
  };
  pages: {
    key: string;
    value: PageIndexRecord;
    indexes: { byDocId: string };
  };
  handles: {
    key: string;
    value: StoredFileHandle;
  };
  blobs: {
    key: string;
    value: StoredFileBlob;
  };
  bookmarks: {
    key: string;
    value: BookmarkRecord;
    indexes: { byDocId: string };
  };
  history: {
    key: string;
    value: SearchHistoryRecord;
  };
  aiMessages: {
    key: string;
    value: AiChatMessage;
  };
  meta: {
    key: string;
    value: { key: string; value: unknown };
  };
}

const DB_NAME = 'offline-pdf-exam-search-v1';
const DB_VERSION = 2;

export const LIBRARY_COLORS = [
  '#1d5fd6',
  '#0f8a5f',
  '#b45309',
  '#7c3aed',
  '#be123c',
  '#0e7490',
] as const;

export function createDefaultLibraryRecord(): LibraryRecord {
  const now = Date.now();
  return {
    id: DEFAULT_LIBRARY_ID,
    name: '默认资料库',
    description: '默认课程课件与复习资料库',
    color: LIBRARY_COLORS[0],
    createdAt: now,
    updatedAt: now,
  };
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  apiBaseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  selectedModel: '',
  availableModels: [],
  temperature: 0.3,
  maxContextPages: 8,
  useLibraryContext: true,
  ragScope: 'active',
  ragAgenticMode: true,
  includeCurrentPage: true,
  presetMode: 'balanced',
  customSystemPrompt: '',
};

export function createDefaultAiProfile(ai: AiConfig = DEFAULT_AI_CONFIG): AiProviderProfile {
  return {
    id: 'profile-default',
    name: '默认模型配置',
    apiBaseUrl: ai.apiBaseUrl,
    apiKey: ai.apiKey,
    selectedModel: ai.selectedModel,
    availableModels: [...ai.availableModels],
    temperature: ai.temperature,
    presetMode: ai.presetMode,
    customSystemPrompt: ai.customSystemPrompt,
    updatedAt: Date.now(),
  };
}

export const DEFAULT_IMAGE_ENHANCE_CONFIG: ImageEnhanceConfig = {
  enabled: false,
  perspectiveAndDeskew: true,
  deblur: true,
  illuminationAndContrast: true,
  preset: 'natural',
  autoApplyOnPhotoImport: true,
  autoApplyInReader: true,
};

export const DEFAULT_SETTINGS: AppSettings = {
  ocrEnabled: false,
  cacheBlobsForOfflineRestart: true,
  theme: 'light',
  defaultSearchMode: 'hybrid',
  imageEnhance: { ...DEFAULT_IMAGE_ENHANCE_CONFIG },
  ai: { ...DEFAULT_AI_CONFIG },
  aiProfiles: [createDefaultAiProfile(DEFAULT_AI_CONFIG)],
  activeAiProfileId: 'profile-default',
};

export const DEFAULT_SESSION_STATE: WorkspaceSessionState = {
  activeLibraryId: DEFAULT_LIBRARY_ID,
  searchTargetLibraryId: 'active',
  searchMode: 'hybrid',
  examFilter: 'all',
  sortMode: 'relevance',
  lastQuery: '',
  primaryDocId: null,
  primaryPageNumber: 1,
  aiPanelOpen: false,
  aiPanelWide: false,
  leftPaneWidth: 270,
  leftPaneCollapsed: false,
  middlePaneWidth: 360,
  dualPaneRatio: 50,
  resultViewMode: 'thumb',
  readerScrollMode: 'continuous',
};

/** 单个 PDF 写入本地持久化存储的上限（128 MB） */
export const MAX_CACHED_BLOB_BYTES = 128 * 1024 * 1024;
/** 全部离线原文本地持久化总上限（1024 MB / 1 GB），关闭重开后直接可用 */
export const MAX_TOTAL_BLOB_CACHE_BYTES = 1024 * 1024 * 1024;

let dbPromise: Promise<IDBPDatabase<OfflinePdfDbSchema>> | null = null;

export function getDb(): Promise<IDBPDatabase<OfflinePdfDbSchema>> {
  dbPromise ??= openDB<OfflinePdfDbSchema>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('libraries')) {
        db.createObjectStore('libraries', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('documents')) {
        db.createObjectStore('documents', { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains('pages')) {
        const pageStore = db.createObjectStore('pages', { keyPath: 'key' });
        pageStore.createIndex('byDocId', 'docId');
      }
      if (!db.objectStoreNames.contains('handles')) {
        db.createObjectStore('handles', { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs', { keyPath: 'docId' });
      }
      if (!db.objectStoreNames.contains('bookmarks')) {
        const bmStore = db.createObjectStore('bookmarks', { keyPath: 'id' });
        bmStore.createIndex('byDocId', 'docId');
      }
      if (!db.objectStoreNames.contains('history')) {
        db.createObjectStore('history', { keyPath: 'query' });
      }
      if (!db.objectStoreNames.contains('aiMessages')) {
        db.createObjectStore('aiMessages', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    },
  });
  return dbPromise;
}

/** 仅用于单元测试重置连接 */
export function resetDbConnectionForTests(): void {
  dbPromise = null;
}

/** 请求浏览器授予持久化存储权限，防止关闭后被浏览器自动清理 IndexedDB */
export async function requestPersistentStorage(): Promise<{
  persisted: boolean;
  supported: boolean;
}> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storage || typeof storage.persist !== 'function') {
    return { persisted: false, supported: false };
  }
  try {
    const already = typeof storage.persisted === 'function' ? await storage.persisted() : false;
    if (already) {
      return { persisted: true, supported: true };
    }
    const granted = await storage.persist();
    return { persisted: granted, supported: true };
  } catch {
    return { persisted: false, supported: true };
  }
}

export async function getStorageQuotaEstimate(): Promise<{
  usageBytes: number;
  quotaBytes: number;
  persisted: boolean;
}> {
  let usageBytes = 0;
  let quotaBytes = 0;
  let persisted = false;
  try {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (storage) {
      if (typeof storage.estimate === 'function') {
        const est = await storage.estimate();
        usageBytes = est.usage ?? 0;
        quotaBytes = est.quota ?? 0;
      }
      if (typeof storage.persisted === 'function') {
        persisted = await storage.persisted();
      }
    }
  } catch {
    // 忽略不支持 estimate 的环境
  }
  return { usageBytes, quotaBytes, persisted };
}

/* ==================== 资料库 CRUD ==================== */

export async function getAllLibraries(): Promise<LibraryRecord[]> {
  const db = await getDb();
  const list = await db.getAll('libraries');
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveLibrary(lib: LibraryRecord): Promise<void> {
  const db = await getDb();
  await db.put('libraries', lib);
}

export async function deleteLibraryRecord(libraryId: string): Promise<void> {
  const db = await getDb();
  await db.delete('libraries', libraryId);
}

/* ==================== 文档与页面 CRUD ==================== */

export async function saveDocument(doc: DocumentRecord): Promise<void> {
  const db = await getDb();
  await db.put('documents', { ...doc, libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID });
}

export async function getAllDocuments(): Promise<DocumentRecord[]> {
  const db = await getDb();
  const docs = await db.getAll('documents');
  return docs.map((d) => ({ ...d, libraryId: d.libraryId ?? DEFAULT_LIBRARY_ID }));
}

export async function savePagesBatch(pages: PageIndexRecord[]): Promise<void> {
  if (pages.length === 0) {
    return;
  }
  const db = await getDb();
  const tx = db.transaction('pages', 'readwrite');
  for (const page of pages) {
    await tx.store.put(page);
  }
  await tx.done;
}

export async function getAllPages(): Promise<PageIndexRecord[]> {
  const db = await getDb();
  return db.getAll('pages');
}

export async function saveFileHandle(docId: string, handle: FileSystemFileHandle): Promise<void> {
  const db = await getDb();
  await db.put('handles', { docId, handle });
}

export async function getFileHandle(docId: string): Promise<FileSystemFileHandle | null> {
  const db = await getDb();
  const entry = await db.get('handles', docId);
  return entry?.handle ?? null;
}

export async function getAllFileHandles(): Promise<Map<string, FileSystemFileHandle>> {
  const db = await getDb();
  const list = await db.getAll('handles');
  const map = new Map<string, FileSystemFileHandle>();
  for (const item of list) {
    map.set(item.docId, item.handle);
  }
  return map;
}

export async function getTotalCachedBlobBytes(): Promise<number> {
  const db = await getDb();
  const all = await db.getAll('blobs');
  return all.reduce((sum, b) => sum + b.byteLength, 0);
}

export async function saveFileBlobIfAllowed(docId: string, buffer: ArrayBuffer): Promise<boolean> {
  if (buffer.byteLength > MAX_CACHED_BLOB_BYTES) {
    return false;
  }
  try {
    const db = await getDb();
    const existing = await db.get('blobs', docId);
    const currentBytes = await getTotalCachedBlobBytes();
    const delta = buffer.byteLength - (existing?.byteLength ?? 0);
    if (currentBytes + delta > MAX_TOTAL_BLOB_CACHE_BYTES) {
      return false;
    }
    // 存入独立副本，避免调用方将原 buffer 转移给 Web Worker 后被 detach
    const copy = buffer.slice(0);
    await db.put('blobs', { docId, data: copy, byteLength: copy.byteLength });
    return true;
  } catch {
    return false;
  }
}

export async function getFileBlob(docId: string): Promise<ArrayBuffer | null> {
  const db = await getDb();
  const entry = await db.get('blobs', docId);
  return entry?.data ?? null;
}

export async function deleteDocumentAndRelated(docId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['documents', 'pages', 'handles', 'blobs', 'bookmarks'], 'readwrite');
  await tx.objectStore('documents').delete(docId);
  await tx.objectStore('handles').delete(docId);
  await tx.objectStore('blobs').delete(docId);

  const pageIndex = tx.objectStore('pages').index('byDocId');
  let pageCursor = await pageIndex.openCursor(docId);
  while (pageCursor) {
    await pageCursor.delete();
    pageCursor = await pageCursor.continue();
  }

  const bmIndex = tx.objectStore('bookmarks').index('byDocId');
  let bmCursor = await bmIndex.openCursor(docId);
  while (bmCursor) {
    await bmCursor.delete();
    bmCursor = await bmCursor.continue();
  }

  await tx.done;
}

/* ==================== 收藏与搜索历史 ==================== */

export async function saveBookmark(bookmark: BookmarkRecord): Promise<void> {
  const db = await getDb();
  await db.put('bookmarks', bookmark);
}

export async function deleteBookmark(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('bookmarks', id);
}

export async function getAllBookmarks(): Promise<BookmarkRecord[]> {
  const db = await getDb();
  const list = await db.getAll('bookmarks');
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveSearchHistory(entry: SearchHistoryRecord): Promise<void> {
  const db = await getDb();
  await db.put('history', entry);
  // 最多保留最近 30 条记录
  const all = await db.getAll('history');
  if (all.length > 30) {
    all.sort((a, b) => b.timestamp - a.timestamp);
    const toRemove = all.slice(30);
    const tx = db.transaction('history', 'readwrite');
    for (const item of toRemove) {
      await tx.store.delete(item.query);
    }
    await tx.done;
  }
}

export async function getSearchHistory(): Promise<SearchHistoryRecord[]> {
  const db = await getDb();
  const all = await db.getAll('history');
  return all.sort((a, b) => b.timestamp - a.timestamp);
}

export async function clearSearchHistory(): Promise<void> {
  const db = await getDb();
  await db.clear('history');
}

/* ==================== AI 聊天记录持久化 ==================== */

export async function getAllAiMessages(): Promise<AiChatMessage[]> {
  const db = await getDb();
  const list = await db.getAll('aiMessages');
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveAiMessage(msg: AiChatMessage): Promise<void> {
  const db = await getDb();
  await db.put('aiMessages', msg);
  // 最多保留最近 80 条消息
  const all = await db.getAll('aiMessages');
  if (all.length > 80) {
    all.sort((a, b) => b.createdAt - a.createdAt);
    const toRemove = all.slice(80);
    const tx = db.transaction('aiMessages', 'readwrite');
    for (const item of toRemove) {
      await tx.store.delete(item.id);
    }
    await tx.done;
  }
}

export async function clearAiMessages(): Promise<void> {
  const db = await getDb();
  await db.clear('aiMessages');
}

/* ==================== 设置与工作区会话状态 ==================== */

const SETTINGS_BACKUP_KEY = 'offline-pdf-search-settings-backup-v2';

function normalizeLoadedSettings(stored: Partial<AppSettings>): AppSettings {
  const ai: AiConfig = {
    ...DEFAULT_AI_CONFIG,
    ...(stored.ai ?? {}),
  };
  let profiles = Array.isArray(stored.aiProfiles)
    ? stored.aiProfiles.filter((p) => typeof p.id === 'string' && Boolean(p.name))
    : [];
  if (profiles.length === 0) {
    profiles = [createDefaultAiProfile(ai)];
  }
  const activeId =
    stored.activeAiProfileId && profiles.some((p) => p.id === stored.activeAiProfileId)
      ? stored.activeAiProfileId
      : (profiles[0]?.id ?? 'profile-default');

  const imageEnhance: ImageEnhanceConfig = {
    ...DEFAULT_IMAGE_ENHANCE_CONFIG,
    ...(stored.imageEnhance ?? {}),
  };

  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    imageEnhance,
    ai,
    aiProfiles: profiles,
    activeAiProfileId: activeId,
  };
}

export async function loadSettings(): Promise<AppSettings> {
  const db = await getDb();
  const entry = await db.get('meta', 'settings');
  if (entry && typeof entry.value === 'object' && entry.value !== null) {
    return normalizeLoadedSettings(entry.value);
  }
  // IndexedDB 无记录时自动从 localStorage 冗余备份恢复（保障模型配置不丢失）
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(SETTINGS_BACKUP_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AppSettings>;
        const restored = normalizeLoadedSettings(parsed);
        await db.put('meta', { key: 'settings', value: restored });
        return restored;
      }
    }
  } catch {
    // 忽略无 localStorage 环境
  }
  return normalizeLoadedSettings({});
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  const db = await getDb();
  await db.put('meta', { key: 'settings', value: settings });
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SETTINGS_BACKUP_KEY, JSON.stringify(settings));
    }
  } catch {
    // 忽略配额或非浏览器环境
  }
}

export async function loadSessionState(): Promise<WorkspaceSessionState> {
  const db = await getDb();
  const entry = await db.get('meta', 'sessionState');
  if (entry && typeof entry.value === 'object' && entry.value !== null) {
    return {
      ...DEFAULT_SESSION_STATE,
      ...(entry.value as Partial<WorkspaceSessionState>),
    };
  }
  return { ...DEFAULT_SESSION_STATE };
}

export async function saveSessionState(state: WorkspaceSessionState): Promise<void> {
  const db = await getDb();
  await db.put('meta', { key: 'sessionState', value: state });
}

/**
 * 彻底清空全部本地索引、资料库、句柄、缓存与历史记录（原 PDF 文件完全只读且不受任何影响）。
 */
export async function clearAllLocalData(): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(
    [
      'libraries',
      'documents',
      'pages',
      'handles',
      'blobs',
      'bookmarks',
      'history',
      'aiMessages',
      'meta',
    ],
    'readwrite',
  );
  await Promise.all([
    tx.objectStore('libraries').clear(),
    tx.objectStore('documents').clear(),
    tx.objectStore('pages').clear(),
    tx.objectStore('handles').clear(),
    tx.objectStore('blobs').clear(),
    tx.objectStore('bookmarks').clear(),
    tx.objectStore('history').clear(),
    tx.objectStore('aiMessages').clear(),
    tx.objectStore('meta').clear(),
  ]);
  await tx.done;
}

/**
 * 验证 IndexedDB 可读写，用于考前断网自检。
 */
export async function testStorageReadWrite(): Promise<boolean> {
  try {
    const db = await getDb();
    const probeKey = '__self_check_probe__';
    await db.put('meta', { key: probeKey, value: Date.now() });
    const back = await db.get('meta', probeKey);
    await db.delete('meta', probeKey);
    return back !== undefined;
  } catch {
    return false;
  }
}
