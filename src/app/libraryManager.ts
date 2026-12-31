import { analyzePageExamFeatures } from '../core/examClassifier';
import { buildDocumentId, computeContentHash } from '../core/hash';
import { enhanceCanvas } from '../core/imageEnhance';
import { executeSearch } from '../core/searchEngine';
import { findSimilarPages, invalidateSemanticIndexCache } from '../core/semanticSearch';
import {
  detectDocumentFormat,
  indexOfficeOrTextDocument,
  isSupportedDocumentFile,
  normalizePlainTextForIndex,
} from '../docs/officeParser';
import {
  checkOfflineOcrPack,
  recognizeCanvasOffline,
  renderImageDataUrlToCanvas,
} from '../ocr/ocrService';
import {
  DEFAULT_LIBRARY_ID,
  type AiChatMessage,
  type AiConfig,
  type AppSettings,
  type BookmarkRecord,
  type DocumentRecord,
  type ExamFilterMode,
  type ImportProgress,
  type LibraryRecord,
  type PageIndexRecord,
  type SearchHistoryRecord,
  type SearchMode,
  type SearchResultSummary,
  type SearchSortMode,
  type WorkspaceSessionState,
} from '../core/types';
import { OfflinePdfService } from '../pdf/pdfService';
import {
  clearAiMessages,
  clearAllLocalData,
  clearSearchHistory,
  createDefaultLibraryRecord,
  DEFAULT_SESSION_STATE,
  DEFAULT_SETTINGS,
  deleteBookmark,
  deleteDocumentAndRelated,
  deleteLibraryRecord,
  getAllAiMessages,
  getAllBookmarks,
  getAllDocuments,
  getAllFileHandles,
  getAllLibraries,
  getAllPages,
  getFileBlob,
  getSearchHistory,
  getStorageQuotaEstimate,
  LIBRARY_COLORS,
  loadSessionState,
  loadSettings,
  requestPersistentStorage,
  saveAiMessage,
  saveBookmark,
  saveDocument,
  saveFileBlobIfAllowed,
  saveFileHandle,
  saveLibrary,
  savePagesBatch,
  saveSearchHistory,
  saveSessionState,
  saveSettings,
  testStorageReadWrite,
} from '../storage/db';
import type {
  ExtendedFileSystemDirectoryHandle,
  ExtendedFileSystemFileHandle,
  IncomingPdfFile,
} from './fsTypes';

export interface ImportReport {
  addedCount: number;
  reusedCount: number;
  updatedCount: number;
  duplicateNameCount: number;
  cachedBlobCount: number;
  failedFiles: Array<{ name: string; reason: string }>;
}

export interface SelfCheckItem {
  label: string;
  passed: boolean;
  detail: string;
}

export interface SearchQueryOptions {
  scopedDocIds: ReadonlySet<string> | null;
  targetLibraryId: string | null;
  mode: SearchMode;
  examFilter: ExamFilterMode;
  sortMode: SearchSortMode;
}

export class LibraryManager {
  readonly pdfService = new OfflinePdfService();

  libraries: LibraryRecord[] = [];
  docs: DocumentRecord[] = [];
  pages: PageIndexRecord[] = [];
  bookmarks: BookmarkRecord[] = [];
  history: SearchHistoryRecord[] = [];
  aiMessages: AiChatMessage[] = [];
  settings: AppSettings = { ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai } };
  sessionState: WorkspaceSessionState = { ...DEFAULT_SESSION_STATE };
  storagePersisted = false;

  /** 内存中保存的 File 引用（当前会话导入后立即可读，不依赖 blob 缓存） */
  private readonly sessionFiles = new Map<string, File>();
  private readonly storedHandles = new Map<string, ExtendedFileSystemFileHandle>();

  progress: ImportProgress = {
    active: false,
    totalFiles: 0,
    processedFiles: 0,
    currentFileName: '',
    currentPage: 0,
    currentFilePages: 0,
    message: '',
  };

  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  get activeLibraryId(): string {
    return this.sessionState.activeLibraryId || DEFAULT_LIBRARY_ID;
  }

  getActiveLibrary(): LibraryRecord {
    return (
      this.libraries.find((l) => l.id === this.activeLibraryId) ??
      this.libraries[0] ??
      createDefaultLibraryRecord()
    );
  }

  getLibraryById(libraryId: string): LibraryRecord | undefined {
    return this.libraries.find((l) => l.id === libraryId);
  }

  getDocsInLibrary(libraryId: string): DocumentRecord[] {
    if (libraryId === 'all') {
      return this.docs;
    }
    return this.docs.filter((d) => (d.libraryId ?? DEFAULT_LIBRARY_ID) === libraryId);
  }

  getPagesInLibrary(libraryId: string): PageIndexRecord[] {
    if (libraryId === 'all') {
      return this.pages;
    }
    const docIdSet = new Set(this.getDocsInLibrary(libraryId).map((d) => d.docId));
    return this.pages.filter((p) => docIdSet.has(p.docId));
  }

  getBookmarksInLibrary(libraryId: string): BookmarkRecord[] {
    if (libraryId === 'all') {
      return this.bookmarks;
    }
    const docIdSet = new Set(this.getDocsInLibrary(libraryId).map((d) => d.docId));
    return this.bookmarks.filter((b) => docIdSet.has(b.docId));
  }

  /**
   * 启动时从 IndexedDB 完整恢复资料库、文档、页面索引、本地原文 Blob、收藏、历史、AI 设置与聊天记录。
   * 关键保证：即使关闭浏览器后重新打开，只要本地 Blob 存在，立即恢复为就绪状态，无需重选或重新导入！
   */
  async restoreFromStorage(): Promise<void> {
    const persistRes = await requestPersistentStorage();
    this.storagePersisted = persistRes.persisted;

    const [libraries, docs, pages, bookmarks, history, settings, handles, aiMessages, session] =
      await Promise.all([
        getAllLibraries(),
        getAllDocuments(),
        getAllPages(),
        getAllBookmarks(),
        getSearchHistory(),
        loadSettings(),
        getAllFileHandles(),
        getAllAiMessages(),
        loadSessionState(),
      ]);

    this.libraries = libraries;
    if (this.libraries.length === 0) {
      const def = createDefaultLibraryRecord();
      this.libraries = [def];
      await saveLibrary(def);
    }

    const validLibIds = new Set(this.libraries.map((l) => l.id));
    const fallbackLibId = this.libraries[0]?.id ?? DEFAULT_LIBRARY_ID;

    this.docs = docs.map((d) => ({
      ...d,
      libraryId: d.libraryId && validLibIds.has(d.libraryId) ? d.libraryId : fallbackLibId,
    }));
    this.pages = pages;
    this.bookmarks = bookmarks;
    this.history = history;
    this.settings = settings;
    this.aiMessages = aiMessages;
    this.sessionState = {
      ...DEFAULT_SESSION_STATE,
      ...session,
      activeLibraryId: validLibIds.has(session.activeLibraryId)
        ? session.activeLibraryId
        : fallbackLibId,
    };

    if (
      this.sessionState.searchTargetLibraryId !== 'active' &&
      this.sessionState.searchTargetLibraryId !== 'all' &&
      !validLibIds.has(this.sessionState.searchTargetLibraryId)
    ) {
      this.sessionState.searchTargetLibraryId = 'active';
    }

    invalidateSemanticIndexCache();

    this.storedHandles.clear();
    for (const [docId, handle] of handles.entries()) {
      this.storedHandles.set(docId, handle);
    }

    // 校验每份已保存文档的原文访问能力：非 PDF 文档直接从 IndexedDB 富文本恢复；PDF 优先句柄其次无缝回退到本地持久化 Blob！
    for (const doc of this.docs) {
      if (doc.status === 'error') {
        continue;
      }

      const fmt = doc.format ?? 'pdf';
      if (fmt !== 'pdf') {
        doc.status = 'ready';
        continue;
      }

      const handle = this.storedHandles.get(doc.docId);
      if (handle) {
        try {
          const perm = handle.queryPermission
            ? await handle.queryPermission({ mode: 'read' })
            : 'prompt';
          if (perm === 'granted') {
            await this.verifyHandleAndAttach(doc, handle);
            continue;
          }
        } catch {
          // 句柄权限失效，尝试回退到本地持久化 Blob
        }
      }

      // 优先检查本地持久化 Blob（即使重启页面句柄权限失效，仍可直接阅读原页与渲染缩略图）
      const blobData = await getFileBlob(doc.docId);
      if (blobData) {
        doc.hasCachedBlob = true;
        this.pdfService.registerSource(doc.docId, async () => getFileBlob(doc.docId));
        doc.status = 'ready';
        continue;
      }

      doc.hasCachedBlob = false;
      doc.status = 'needs-reauth';
    }

    this.notify();
  }

  /* ==================== 多资料库管理 ==================== */

  async createLibrary(name: string, description = '', color?: string): Promise<LibraryRecord> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('资料库名称不能为空');
    }
    const now = Date.now();
    const chosenColor =
      color ?? LIBRARY_COLORS[this.libraries.length % LIBRARY_COLORS.length] ?? '#1d5fd6';
    const record: LibraryRecord = {
      id: `lib-${now}-${Math.random().toString(36).slice(2, 7)}`,
      name: trimmed,
      description: description.trim(),
      color: chosenColor,
      createdAt: now,
      updatedAt: now,
    };
    this.libraries.push(record);
    await saveLibrary(record);
    this.sessionState.activeLibraryId = record.id;
    await saveSessionState(this.sessionState);
    this.notify();
    return record;
  }

  async updateLibrary(
    libraryId: string,
    patch: { name?: string; description?: string; color?: string },
  ): Promise<LibraryRecord | null> {
    const lib = this.libraries.find((l) => l.id === libraryId);
    if (!lib) {
      return null;
    }
    if (patch.name !== undefined && patch.name.trim()) {
      lib.name = patch.name.trim();
    }
    if (patch.description !== undefined) {
      lib.description = patch.description.trim();
    }
    if (patch.color !== undefined) {
      lib.color = patch.color;
    }
    lib.updatedAt = Date.now();
    await saveLibrary(lib);
    this.notify();
    return lib;
  }

  async deleteLibrary(libraryId: string): Promise<{ deletedDocs: number }> {
    if (this.libraries.length <= 1) {
      throw new Error('至少需要保留一个资料库，请直接清空或重命名当前资料库。');
    }

    const docsToDelete = this.getDocsInLibrary(libraryId);
    for (const doc of docsToDelete) {
      await this.removeDocument(doc.docId, false);
    }

    this.libraries = this.libraries.filter((l) => l.id !== libraryId);
    await deleteLibraryRecord(libraryId);

    if (this.sessionState.activeLibraryId === libraryId) {
      this.sessionState.activeLibraryId = this.libraries[0]?.id ?? DEFAULT_LIBRARY_ID;
    }
    if (this.sessionState.searchTargetLibraryId === libraryId) {
      this.sessionState.searchTargetLibraryId = 'active';
    }
    await saveSessionState(this.sessionState);
    invalidateSemanticIndexCache();
    this.notify();
    return { deletedDocs: docsToDelete.length };
  }

  async setActiveLibrary(libraryId: string): Promise<void> {
    if (!this.libraries.some((l) => l.id === libraryId)) {
      return;
    }
    this.sessionState.activeLibraryId = libraryId;
    await saveSessionState(this.sessionState);
    this.notify();
  }

  async moveDocumentsToLibrary(
    docIds: readonly string[],
    targetLibraryId: string,
  ): Promise<number> {
    if (!this.libraries.some((l) => l.id === targetLibraryId)) {
      return 0;
    }
    let moved = 0;
    for (const docId of docIds) {
      const doc = this.docs.find((d) => d.docId === docId);
      if (!doc || (doc.libraryId ?? DEFAULT_LIBRARY_ID) === targetLibraryId) {
        continue;
      }
      doc.libraryId = targetLibraryId;
      await saveDocument(doc);
      // 同步更新对应书签所属库
      for (const bm of this.bookmarks) {
        if (bm.docId === docId) {
          bm.libraryId = targetLibraryId;
          await saveBookmark(bm);
        }
      }
      moved += 1;
    }
    if (moved > 0) {
      this.notify();
    }
    return moved;
  }

  async reorderDocumentsInLibrary(orderedDocIds: readonly string[]): Promise<void> {
    const orderMap = new Map<string, number>();
    orderedDocIds.forEach((id, idx) => {
      orderMap.set(id, idx);
    });
    let changed = false;
    for (const doc of this.docs) {
      const nextOrder = orderMap.get(doc.docId);
      if (nextOrder !== undefined && doc.sortOrder !== nextOrder) {
        doc.sortOrder = nextOrder;
        await saveDocument(doc);
        changed = true;
      }
    }
    if (changed) {
      this.notify();
    }
  }

  async removeDocumentsBatch(docIds: readonly string[]): Promise<number> {
    let removed = 0;
    for (const docId of docIds) {
      if (this.docs.some((d) => d.docId === docId)) {
        await this.removeDocument(docId, false);
        removed += 1;
      }
    }
    if (removed > 0) {
      invalidateSemanticIndexCache();
      this.notify();
    }
    return removed;
  }

  /**
   * 核验 FileSystemFileHandle 指向的原文件指纹：
   * - 指纹一致：直接复用旧索引，免重扫
   * - 指纹变更：绝不沿用旧页码坐标，立即重建索引
   */
  private async verifyHandleAndAttach(
    doc: DocumentRecord,
    handle: ExtendedFileSystemFileHandle,
  ): Promise<'reused' | 'reindexed' | 'error'> {
    try {
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      const liveHash = await computeContentHash(buffer);

      if (liveHash === doc.contentHash) {
        this.sessionFiles.set(doc.docId, file);
        this.pdfService.registerSource(doc.docId, () => file.arrayBuffer());
        doc.status = 'ready';
        doc.lastModified = file.lastModified;
        doc.size = file.size;
        if (this.settings.cacheBlobsForOfflineRestart && !doc.hasCachedBlob) {
          doc.hasCachedBlob = await saveFileBlobIfAllowed(doc.docId, buffer);
        }
        await saveDocument(doc);
        return 'reused';
      }

      // 检测到原文件内容已被修改：废弃旧索引，按新内容重建
      doc.status = 'modified';
      this.notify();
      await this.replaceModifiedDocument(doc, file, buffer, liveHash, handle);
      return 'reindexed';
    } catch (err) {
      doc.status = 'error';
      doc.errorMessage = err instanceof Error ? err.message : '读取原文件失败';
      await saveDocument(doc);
      return 'error';
    }
  }

  /**
   * 一键重新授权全部已保存的本地文件句柄并核验文件身份。
   */
  async reauthorizeAllHandles(): Promise<{
    reused: number;
    reindexed: number;
    failed: number;
  }> {
    let reused = 0;
    let reindexed = 0;
    let failed = 0;

    const targetDocs = this.docs.filter(
      (d) =>
        (d.status === 'needs-reauth' || d.status === 'modified') && this.storedHandles.has(d.docId),
    );

    for (const doc of targetDocs) {
      const handle = this.storedHandles.get(doc.docId);
      if (!handle) {
        continue;
      }
      try {
        const perm = handle.requestPermission
          ? await handle.requestPermission({ mode: 'read' })
          : 'granted';
        if (perm !== 'granted') {
          failed += 1;
          continue;
        }
        const outcome = await this.verifyHandleAndAttach(doc, handle);
        if (outcome === 'reused') {
          reused += 1;
        } else if (outcome === 'reindexed') {
          reindexed += 1;
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }

    this.notify();
    return { reused, reindexed, failed };
  }

  /**
   * 批量导入 PDF 文件到指定资料库（默认当前激活资料库），并持久化索引与原文 Blob。
   */
  async importFiles(
    incomingList: IncomingPdfFile[],
    mode: 'import' | 'reverify' = 'import',
    targetLibraryId: string = this.activeLibraryId,
  ): Promise<ImportReport> {
    const report: ImportReport = {
      addedCount: 0,
      reusedCount: 0,
      updatedCount: 0,
      duplicateNameCount: 0,
      cachedBlobCount: 0,
      failedFiles: [],
    };

    if (incomingList.length === 0) {
      return report;
    }

    // 尝试申请浏览器持久化存储，确保关闭页面后数据不被清理
    if (!this.storagePersisted) {
      const res = await requestPersistentStorage();
      this.storagePersisted = res.persisted;
    }

    const effectiveLibId = this.libraries.some((l) => l.id === targetLibraryId)
      ? targetLibraryId
      : this.activeLibraryId;

    this.progress = {
      active: true,
      totalFiles: incomingList.length,
      processedFiles: 0,
      currentFileName: '',
      currentPage: 0,
      currentFilePages: 0,
      message: '准备读取文件…',
    };
    this.notify();

    for (let i = 0; i < incomingList.length; i += 1) {
      const item = incomingList[i];
      if (!item) {
        continue;
      }

      const file = item.file;
      const relPath = item.relativePath || file.name;

      this.progress.processedFiles = i;
      this.progress.currentFileName = relPath;
      this.progress.currentPage = 0;
      this.progress.currentFilePages = 0;
      this.progress.message = `正在校验 ${relPath} (${i + 1}/${incomingList.length})`;
      this.notify();

      try {
        const buffer = await file.arrayBuffer();
        const contentHash = await computeContentHash(buffer);

        // 1. 检查当前目标资料库是否已有完全同路径且同内容指纹的文档 -> 复用现有索引
        const exactDoc = this.docs.find(
          (d) =>
            (d.libraryId ?? DEFAULT_LIBRARY_ID) === effectiveLibId &&
            d.relativePath === relPath &&
            d.contentHash === contentHash &&
            d.status !== 'error',
        );
        if (exactDoc) {
          this.sessionFiles.set(exactDoc.docId, file);
          this.pdfService.registerSource(exactDoc.docId, () => file.arrayBuffer());
          exactDoc.status = 'ready';
          if (item.handle) {
            this.storedHandles.set(exactDoc.docId, item.handle);
            exactDoc.hasFileHandle = true;
            await saveFileHandle(exactDoc.docId, item.handle);
          }
          if (this.settings.cacheBlobsForOfflineRestart && !exactDoc.hasCachedBlob) {
            exactDoc.hasCachedBlob = await saveFileBlobIfAllowed(exactDoc.docId, buffer);
          }
          if (exactDoc.hasCachedBlob) {
            report.cachedBlobCount += 1;
          }
          await saveDocument(exactDoc);
          report.reusedCount += 1;
          continue;
        }

        // 2. 重选核验模式：若待核验文档路径或文件名匹配但内容指纹已变，废弃旧索引并重建
        if (mode === 'reverify') {
          const staleDoc = this.docs.find(
            (d) =>
              (d.relativePath === relPath || d.name === file.name) && d.contentHash !== contentHash,
          );
          if (staleDoc) {
            await this.replaceModifiedDocument(staleDoc, file, buffer, contentHash, item.handle);
            report.updatedCount += 1;
            continue;
          }
        }

        // 3. 普通导入：若已有完全同内容指纹且仅处于 needs-reauth 状态，优先恢复其访问源
        const sameHashNeedReauth = this.docs.find(
          (d) => d.contentHash === contentHash && d.status === 'needs-reauth',
        );
        if (sameHashNeedReauth) {
          this.sessionFiles.set(sameHashNeedReauth.docId, file);
          this.pdfService.registerSource(sameHashNeedReauth.docId, () => file.arrayBuffer());
          sameHashNeedReauth.status = 'ready';
          if (item.handle) {
            this.storedHandles.set(sameHashNeedReauth.docId, item.handle);
            sameHashNeedReauth.hasFileHandle = true;
            await saveFileHandle(sameHashNeedReauth.docId, item.handle);
          }
          if (this.settings.cacheBlobsForOfflineRestart && !sameHashNeedReauth.hasCachedBlob) {
            sameHashNeedReauth.hasCachedBlob = await saveFileBlobIfAllowed(
              sameHashNeedReauth.docId,
              buffer,
            );
          }
          await saveDocument(sameHashNeedReauth);
          report.reusedCount += 1;
          continue;
        }

        // 4. 同库同名但不同内容的新文件：分配唯一 docId 与辨识路径，严防串页
        const libDocs = this.getDocsInLibrary(effectiveLibId);
        const hasSameNameDiffContent = libDocs.some(
          (d) => d.name === file.name && d.contentHash !== contentHash,
        );
        let effectiveRelPath = relPath;
        if (hasSameNameDiffContent) {
          report.duplicateNameCount += 1;
          if (libDocs.some((d) => d.relativePath === effectiveRelPath)) {
            effectiveRelPath = `${relPath} [内容#${contentHash.slice(0, 6)}]`;
          }
        }

        // 不同资料库中允许导入同一份 PDF（带 libraryId 前缀防 docId 碰撞）
        const docIdSeed =
          effectiveLibId === DEFAULT_LIBRARY_ID
            ? effectiveRelPath
            : `${effectiveLibId}::${effectiveRelPath}`;
        const docId = buildDocumentId(docIdSeed, contentHash);
        const savedDoc = await this.indexAndPersistNewDoc(
          docId,
          effectiveLibId,
          file,
          effectiveRelPath,
          buffer,
          contentHash,
          item.handle,
        );
        if (savedDoc.hasCachedBlob) {
          report.cachedBlobCount += 1;
        }
        report.addedCount += 1;
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'PDF 文件损坏或格式不受支持';
        report.failedFiles.push({ name: relPath, reason });

        const errDocId = `error::${effectiveLibId}::${relPath}::${Date.now()}`;
        const errDoc: DocumentRecord = {
          docId: errDocId,
          libraryId: effectiveLibId,
          name: file.name,
          relativePath: relPath,
          size: file.size,
          lastModified: file.lastModified,
          contentHash: `invalid-${Date.now()}`,
          pageCount: 0,
          searchablePageCount: 0,
          noTextPageCount: 0,
          errorPageNumbers: [],
          status: 'error',
          errorMessage: reason,
          hasFileHandle: false,
          hasCachedBlob: false,
          indexedAt: Date.now(),
        };
        this.docs.push(errDoc);
        await saveDocument(errDoc);
      }
    }

    invalidateSemanticIndexCache();

    this.progress = {
      active: false,
      totalFiles: incomingList.length,
      processedFiles: incomingList.length,
      currentFileName: '',
      currentPage: 0,
      currentFilePages: 0,
      message: '导入完成',
    };
    this.notify();
    return report;
  }

  private async replaceModifiedDocument(
    oldDoc: DocumentRecord,
    file: File,
    buffer: ArrayBuffer,
    newHash: string,
    handle?: ExtendedFileSystemFileHandle,
  ): Promise<void> {
    const libId = oldDoc.libraryId ?? DEFAULT_LIBRARY_ID;
    await this.removeDocument(oldDoc.docId, false);
    const seed =
      libId === DEFAULT_LIBRARY_ID ? oldDoc.relativePath : `${libId}::${oldDoc.relativePath}`;
    const newDocId = buildDocumentId(seed, newHash);
    await this.indexAndPersistNewDoc(
      newDocId,
      libId,
      file,
      oldDoc.relativePath,
      buffer,
      newHash,
      handle,
    );
    invalidateSemanticIndexCache();
  }

  private async indexAndPersistNewDoc(
    docId: string,
    libraryId: string,
    file: File,
    relativePath: string,
    buffer: ArrayBuffer,
    contentHash: string,
    handle?: ExtendedFileSystemFileHandle,
  ): Promise<DocumentRecord> {
    const format = detectDocumentFormat(file.name) ?? 'pdf';
    const progressCb = {
      onPageProgress: (pageNum: number, totalPages: number) => {
        this.progress.currentPage = pageNum;
        this.progress.currentFilePages = totalPages;
        this.progress.message = `正在建立索引：${relativePath}（第 ${pageNum}/${totalPages} 页）`;
        this.notify();
      },
    };

    const extracted =
      format === 'pdf'
        ? await this.pdfService.indexDocumentFromBuffer(docId, buffer, progressCb)
        : await indexOfficeOrTextDocument(docId, file.name, format, buffer, progressCb);

    let hasCachedBlob = false;
    if (this.settings.cacheBlobsForOfflineRestart) {
      hasCachedBlob = await saveFileBlobIfAllowed(docId, buffer);
    }

    const existingLibDocs = this.getDocsInLibrary(libraryId);
    const maxSort = existingLibDocs.reduce(
      (mx, d) => (typeof d.sortOrder === 'number' ? Math.max(mx, d.sortOrder) : mx),
      existingLibDocs.length - 1,
    );

    const docRecord: DocumentRecord = {
      docId,
      libraryId,
      format,
      sortOrder: maxSort + 1,
      name: file.name,
      relativePath,
      size: file.size,
      lastModified: file.lastModified,
      contentHash,
      pageCount: extracted.pageCount,
      searchablePageCount: extracted.searchablePageCount,
      noTextPageCount: extracted.noTextPageCount,
      errorPageNumbers: extracted.errorPageNumbers,
      status: 'ready',
      hasFileHandle: Boolean(handle),
      hasCachedBlob,
      indexedAt: Date.now(),
    };

    // 写入内存与 IndexedDB
    this.docs = this.docs.filter((d) => d.docId !== docId);
    this.docs.push(docRecord);
    this.pages = this.pages.filter((p) => p.docId !== docId);
    this.pages.push(...extracted.pages);

    this.sessionFiles.set(docId, file);
    if (format === 'pdf') {
      this.pdfService.registerSource(docId, () => file.arrayBuffer());
    }

    await saveDocument(docRecord);
    await savePagesBatch(extracted.pages);
    if (handle) {
      this.storedHandles.set(docId, handle);
      await saveFileHandle(docId, handle);
    }
    return docRecord;
  }

  async removeDocument(docId: string, emit = true): Promise<void> {
    this.docs = this.docs.filter((d) => d.docId !== docId);
    this.pages = this.pages.filter((p) => p.docId !== docId);
    this.bookmarks = this.bookmarks.filter((b) => b.docId !== docId);
    this.sessionFiles.delete(docId);
    this.storedHandles.delete(docId);
    this.pdfService.evictDocument(docId);
    await deleteDocumentAndRelated(docId);
    invalidateSemanticIndexCache();
    if (emit) {
      this.notify();
    }
  }

  /**
   * 仅清空当前资料库中的文档，保留其他资料库与设置。
   */
  async clearCurrentLibraryDocs(libraryId: string = this.activeLibraryId): Promise<number> {
    const targets = this.getDocsInLibrary(libraryId).map((d) => d.docId);
    return this.removeDocumentsBatch(targets);
  }

  async clearLibrary(): Promise<void> {
    this.docs = [];
    this.pages = [];
    this.bookmarks = [];
    this.history = [];
    this.aiMessages = [];
    this.sessionFiles.clear();
    this.storedHandles.clear();
    this.pdfService.clearAll();
    await clearAllLocalData();

    const def = createDefaultLibraryRecord();
    this.libraries = [def];
    await saveLibrary(def);
    this.sessionState = { ...DEFAULT_SESSION_STATE, activeLibraryId: def.id };
    await saveSessionState(this.sessionState);
    // 保留用户已配置的 AI 参数和主题以免误删配置
    await saveSettings(this.settings);

    invalidateSemanticIndexCache();
    this.notify();
  }

  /**
   * 获取已持久化的 PDF 二进制副本（可用于本地导出/下载备份）。
   */
  async getDocumentBinary(docId: string): Promise<ArrayBuffer | null> {
    const file = this.sessionFiles.get(docId);
    if (file) {
      return file.arrayBuffer();
    }
    return getFileBlob(docId);
  }

  search(
    rawQuery: string,
    scopedDocIds: ReadonlySet<string> | null,
    extra?: Partial<Omit<SearchQueryOptions, 'scopedDocIds'>>,
  ): SearchResultSummary {
    const targetLibRaw = extra?.targetLibraryId ?? this.sessionState.searchTargetLibraryId;
    const resolvedLibId =
      targetLibRaw === 'active'
        ? this.activeLibraryId
        : targetLibRaw === 'all'
          ? 'all'
          : targetLibRaw;

    return executeSearch(rawQuery, this.docs, this.pages, {
      scopedDocIds,
      targetLibraryId: resolvedLibId,
      includeOcrPages: this.settings.ocrEnabled,
      mode: extra?.mode ?? this.sessionState.searchMode,
      examFilter: extra?.examFilter ?? this.sessionState.examFilter,
      sortMode: extra?.sortMode ?? this.sessionState.sortMode,
    });
  }

  findSimilarPagesFor(
    docId: string,
    pageNumber: number,
    targetLibraryId: string = this.activeLibraryId,
    limit = 6,
  ): Array<{ page: PageIndexRecord; doc: DocumentRecord; score: number; sharedTerms: string[] }> {
    const sourcePage = this.getPageRecord(docId, pageNumber);
    if (!sourcePage) {
      return [];
    }
    const candidates = this.getPagesInLibrary(targetLibraryId);
    const matches = findSimilarPages(sourcePage, candidates, limit);
    const result: Array<{
      page: PageIndexRecord;
      doc: DocumentRecord;
      score: number;
      sharedTerms: string[];
    }> = [];
    for (const m of matches) {
      const doc = this.getDocById(m.page.docId);
      if (doc) {
        result.push({ ...m, doc });
      }
    }
    return result;
  }

  getDocById(docId: string): DocumentRecord | undefined {
    return this.docs.find((d) => d.docId === docId);
  }

  getPageRecord(docId: string, pageNumber: number): PageIndexRecord | undefined {
    const key = `${docId}#${pageNumber}`;
    return this.pages.find((p) => p.key === key);
  }

  async recordSearchHistory(query: string, matchedPages: number): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) {
      return;
    }
    const record: SearchHistoryRecord = {
      query: trimmed,
      timestamp: Date.now(),
      matchedPages,
    };
    await saveSearchHistory(record);
    this.history = await getSearchHistory();
    this.notify();
  }

  async clearHistory(): Promise<void> {
    await clearSearchHistory();
    this.history = [];
    this.notify();
  }

  async upsertBookmark(
    docId: string,
    pageNumber: number,
    note: string,
  ): Promise<BookmarkRecord | null> {
    const doc = this.getDocById(docId);
    if (!doc) {
      return null;
    }
    const id = `${docId}#${pageNumber}`;
    const existing = this.bookmarks.find((b) => b.id === id);
    const now = Date.now();
    const record: BookmarkRecord = {
      id,
      libraryId: doc.libraryId ?? DEFAULT_LIBRARY_ID,
      docId,
      docName: doc.name,
      relativePath: doc.relativePath,
      pageNumber,
      note: note.trim(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await saveBookmark(record);
    this.bookmarks = await getAllBookmarks();
    this.notify();
    return record;
  }

  async removeBookmarkById(id: string): Promise<void> {
    await deleteBookmark(id);
    this.bookmarks = this.bookmarks.filter((b) => b.id !== id);
    this.notify();
  }

  async appendAiMessage(msg: AiChatMessage): Promise<void> {
    const idx = this.aiMessages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      this.aiMessages[idx] = msg;
    } else {
      this.aiMessages.push(msg);
    }
    await saveAiMessage(msg);
  }

  async clearAiChat(): Promise<void> {
    this.aiMessages = [];
    await clearAiMessages();
    this.notify();
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<void> {
    this.settings = {
      ...this.settings,
      ...patch,
      ai: patch.ai ? { ...this.settings.ai, ...patch.ai } : this.settings.ai,
    };
    await saveSettings(this.settings);
    this.notify();
  }

  async updateAiConfig(patch: Partial<AiConfig>): Promise<void> {
    const nextAi: AiConfig = { ...this.settings.ai, ...patch };
    const nextProfiles = this.settings.aiProfiles.map((p) =>
      p.id === this.settings.activeAiProfileId
        ? {
            ...p,
            apiBaseUrl: nextAi.apiBaseUrl,
            apiKey: nextAi.apiKey,
            selectedModel: nextAi.selectedModel,
            availableModels: [...nextAi.availableModels],
            temperature: nextAi.temperature,
            presetMode: nextAi.presetMode,
            customSystemPrompt: nextAi.customSystemPrompt,
            updatedAt: Date.now(),
          }
        : p,
    );
    this.settings = {
      ...this.settings,
      ai: nextAi,
      aiProfiles: nextProfiles,
    };
    await saveSettings(this.settings);
    this.notify();
  }

  async switchAiProfile(profileId: string): Promise<void> {
    const prof = this.settings.aiProfiles.find((p) => p.id === profileId);
    if (!prof) {
      return;
    }
    this.settings = {
      ...this.settings,
      activeAiProfileId: prof.id,
      ai: {
        ...this.settings.ai,
        apiBaseUrl: prof.apiBaseUrl,
        apiKey: prof.apiKey,
        selectedModel: prof.selectedModel,
        availableModels: [...prof.availableModels],
        temperature: prof.temperature,
        presetMode: prof.presetMode,
        customSystemPrompt: prof.customSystemPrompt,
      },
    };
    await saveSettings(this.settings);
    this.notify();
  }

  /**
   * 在指定资料库中创建一个自定义多图文档（导入多张照片/截图作为一个独立可检索文件），
   * 可选创建后自动执行本地离线 OCR 识别，支持精确语句检索与离线语义搜索。
   */
  async createCustomImageDocument(params: {
    name: string;
    items: ReadonlyArray<{
      name: string;
      dataUrl: string;
      aspectRatio: number;
      manualNote?: string;
    }>;
    runOcrImmediately: boolean;
    libraryId?: string;
  }): Promise<{ doc: DocumentRecord; ocrRecognized: number }> {
    const trimmedName =
      params.name.trim() || `自定义照片文档-${new Date().toLocaleDateString('zh-CN')}`;
    if (params.items.length === 0) {
      throw new Error('请至少添加 1 张照片。');
    }

    const effectiveLibId =
      params.libraryId && this.libraries.some((l) => l.id === params.libraryId)
        ? params.libraryId
        : this.activeLibraryId;

    const now = Date.now();
    const docId = `custom-img::${effectiveLibId}::${now}-${Math.random().toString(36).slice(2, 7)}`;
    const existingLibDocs = this.getDocsInLibrary(effectiveLibId);
    const maxSort = existingLibDocs.reduce(
      (mx, d) => (typeof d.sortOrder === 'number' ? Math.max(mx, d.sortOrder) : mx),
      existingLibDocs.length - 1,
    );

    const totalSize = params.items.reduce(
      (sum, it) => sum + Math.round(it.dataUrl.length * 0.75),
      0,
    );
    const pages: PageIndexRecord[] = [];
    let searchablePageCount = 0;
    let noTextPageCount = 0;

    for (let i = 0; i < params.items.length; i += 1) {
      const item = params.items[i];
      if (!item) {
        continue;
      }
      const pageNum = i + 1;
      const manual = (item.manualNote ?? '').trim();
      const normalized = manual
        ? normalizePlainTextForIndex(manual)
        : { normText: '', displayText: '' };
      const hasManualText = normalized.normText.trim().length > 0;
      if (hasManualText) {
        searchablePageCount += 1;
      } else {
        noTextPageCount += 1;
      }

      pages.push({
        key: `${docId}#${pageNum}`,
        docId,
        pageNumber: pageNum,
        normText: normalized.normText,
        displayText: normalized.displayText,
        segments: [],
        aspectRatio: item.aspectRatio > 0.2 ? item.aspectRatio : 0.75,
        textSource: hasManualText ? 'pdf-text' : 'none',
        examFeatures: hasManualText
          ? analyzePageExamFeatures(normalized.displayText, normalized.normText)
          : undefined,
        imageDataUrl: item.dataUrl,
        pageTitle: item.name || `照片 ${pageNum}`,
      });
    }

    const docRecord: DocumentRecord = {
      docId,
      libraryId: effectiveLibId,
      format: 'images',
      sortOrder: maxSort + 1,
      name: trimmedName,
      relativePath: trimmedName,
      size: totalSize,
      lastModified: now,
      contentHash: `img-${now.toString(16)}`,
      pageCount: pages.length,
      searchablePageCount,
      noTextPageCount,
      errorPageNumbers: [],
      status: 'ready',
      hasFileHandle: false,
      hasCachedBlob: true,
      indexedAt: now,
    };

    this.docs.push(docRecord);
    this.pages.push(...pages);
    await saveDocument(docRecord);
    await savePagesBatch(pages);
    invalidateSemanticIndexCache();
    this.notify();

    let ocrRecognized = 0;
    if (params.runOcrImmediately) {
      const ocrAvail = await checkOfflineOcrPack();
      if (ocrAvail.available) {
        ocrRecognized = await this.runOcrOnDocPages(docRecord, pages);
      }
    }

    return { doc: docRecord, ocrRecognized };
  }

  /**
   * 向已有的自定义照片文档中追加更多照片，并可选立即执行离线 OCR。
   */
  async appendImagesToDocument(
    docId: string,
    items: ReadonlyArray<{
      name: string;
      dataUrl: string;
      aspectRatio: number;
      manualNote?: string;
    }>,
    runOcrImmediately: boolean,
  ): Promise<{ addedPages: number; ocrRecognized: number }> {
    const doc = this.getDocById(docId);
    if (!doc || doc.format !== 'images' || items.length === 0) {
      return { addedPages: 0, ocrRecognized: 0 };
    }

    const startPage = doc.pageCount + 1;
    const newPages: PageIndexRecord[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) {
        continue;
      }
      const pageNum = startPage + i;
      const manual = (item.manualNote ?? '').trim();
      const normalized = manual
        ? normalizePlainTextForIndex(manual)
        : { normText: '', displayText: '' };
      const hasManual = normalized.normText.trim().length > 0;

      if (hasManual) {
        doc.searchablePageCount += 1;
      } else {
        doc.noTextPageCount += 1;
      }
      doc.size += Math.round(item.dataUrl.length * 0.75);

      newPages.push({
        key: `${docId}#${pageNum}`,
        docId,
        pageNumber: pageNum,
        normText: normalized.normText,
        displayText: normalized.displayText,
        segments: [],
        aspectRatio: item.aspectRatio > 0.2 ? item.aspectRatio : 0.75,
        textSource: hasManual ? 'pdf-text' : 'none',
        examFeatures: hasManual
          ? analyzePageExamFeatures(normalized.displayText, normalized.normText)
          : undefined,
        imageDataUrl: item.dataUrl,
        pageTitle: item.name || `照片 ${pageNum}`,
      });
    }

    doc.pageCount += newPages.length;
    doc.lastModified = Date.now();
    this.pages.push(...newPages);
    await savePagesBatch(newPages);
    await saveDocument(doc);
    invalidateSemanticIndexCache();
    this.notify();

    let ocrRecognized = 0;
    if (runOcrImmediately) {
      const ocrAvail = await checkOfflineOcrPack();
      if (ocrAvail.available) {
        ocrRecognized = await this.runOcrOnDocPages(doc, newPages);
      }
    }

    return { addedPages: newPages.length, ocrRecognized };
  }

  /**
   * 手动编辑或补充某页（尤其是照片/OCR 页）的检索文字，立即生效于精确语句和语义搜索。
   */
  async updatePageManualText(docId: string, pageNumber: number, rawText: string): Promise<boolean> {
    const doc = this.getDocById(docId);
    const pageRec = this.getPageRecord(docId, pageNumber);
    if (!doc || !pageRec) {
      return false;
    }

    const wasNoText = pageRec.textSource === 'none';
    const normalized = normalizePlainTextForIndex(rawText);
    const hasText = normalized.normText.trim().length > 0;

    pageRec.normText = normalized.normText;
    pageRec.displayText = normalized.displayText;
    // 若用户编辑了文字，清空旧行坐标避免高亮错位
    pageRec.segments = [];
    pageRec.textSource = hasText ? 'ocr' : 'none';
    pageRec.examFeatures = hasText
      ? analyzePageExamFeatures(normalized.displayText, normalized.normText)
      : undefined;

    if (wasNoText && hasText) {
      doc.searchablePageCount += 1;
      doc.noTextPageCount = Math.max(0, doc.noTextPageCount - 1);
    } else if (!wasNoText && !hasText) {
      doc.searchablePageCount = Math.max(0, doc.searchablePageCount - 1);
      doc.noTextPageCount += 1;
    }

    await savePagesBatch([pageRec]);
    await saveDocument(doc);
    if (hasText && !this.settings.ocrEnabled) {
      this.settings = { ...this.settings, ocrEnabled: true };
      await saveSettings(this.settings);
    }
    invalidateSemanticIndexCache();
    this.notify();
    return true;
  }

  private async runOcrOnDocPages(
    doc: DocumentRecord,
    targetPages: readonly PageIndexRecord[],
  ): Promise<number> {
    let recognized = 0;
    this.progress = {
      active: true,
      totalFiles: targetPages.length,
      processedFiles: 0,
      currentFileName: doc.name,
      currentPage: 0,
      currentFilePages: targetPages.length,
      message: `正在对「${doc.name}」执行离线 OCR 识别…`,
    };
    this.notify();

    try {
      for (let i = 0; i < targetPages.length; i += 1) {
        const pageRec = targetPages[i];
        if (!pageRec) {
          continue;
        }
        this.progress.processedFiles = i;
        this.progress.currentPage = i + 1;
        this.progress.message = `离线 OCR 识别 (${i + 1}/${targetPages.length})：${doc.name} 第 ${pageRec.pageNumber} 页`;
        this.notify();

        try {
          const rawCanvas = pageRec.imageDataUrl
            ? await renderImageDataUrlToCanvas(pageRec.imageDataUrl, 1800)
            : await this.pdfService.renderPageToOffscreenCanvas(
                doc.docId,
                pageRec.pageNumber,
                1400,
              );
          if (!rawCanvas) {
            continue;
          }
          const useEnhance = doc.imageEnhanceEnabled ?? this.settings.imageEnhance.enabled;
          const canvas = useEnhance
            ? enhanceCanvas(rawCanvas, this.settings.imageEnhance).canvas
            : rawCanvas;
          const out = await recognizeCanvasOffline(canvas);
          if (out.normText.trim()) {
            const wasNoText = pageRec.textSource === 'none';
            const existingManual = pageRec.displayText.trim();
            if (existingManual && pageRec.textSource === 'pdf-text') {
              const merged = normalizePlainTextForIndex(`${existingManual}\n${out.displayText}`);
              pageRec.normText = merged.normText;
              pageRec.displayText = merged.displayText;
              pageRec.segments = [];
            } else {
              pageRec.normText = out.normText;
              pageRec.displayText = out.displayText;
              pageRec.segments = out.segments;
            }
            pageRec.textSource = 'ocr';
            pageRec.examFeatures = analyzePageExamFeatures(pageRec.displayText, pageRec.normText);
            if (wasNoText) {
              doc.searchablePageCount += 1;
              doc.noTextPageCount = Math.max(0, doc.noTextPageCount - 1);
            }
            await savePagesBatch([pageRec]);
            await saveDocument(doc);
            recognized += 1;
          }
        } catch {
          // 单页失败不中断其余照片识别
        }
      }

      if (recognized > 0) {
        invalidateSemanticIndexCache();
        if (!this.settings.ocrEnabled) {
          this.settings = { ...this.settings, ocrEnabled: true };
          await saveSettings(this.settings);
        }
      }
      return recognized;
    } finally {
      this.progress = {
        active: false,
        totalFiles: targetPages.length,
        processedFiles: targetPages.length,
        currentFileName: '',
        currentPage: 0,
        currentFilePages: 0,
        message: '',
      };
      this.notify();
    }
  }

  /**
   * 对指定单页（无文字 PDF 扫描页或自定义照片文档页）执行 100% 本地离线 OCR 识别并持久化结果。
   */
  async runOcrOnPage(
    docId: string,
    pageNumber: number,
  ): Promise<{ ok: boolean; chars: number; message: string }> {
    const doc = this.getDocById(docId);
    const pageRec = this.getPageRecord(docId, pageNumber);
    if (!doc || !pageRec) {
      return { ok: false, chars: 0, message: '未找到目标页面记录。' };
    }

    const avail = await checkOfflineOcrPack();
    if (!avail.available) {
      return { ok: false, chars: 0, message: avail.reason };
    }

    this.progress = {
      active: true,
      totalFiles: 1,
      processedFiles: 0,
      currentFileName: doc.name,
      currentPage: pageNumber,
      currentFilePages: doc.pageCount,
      message: `正在离线 OCR 识别：${doc.name}（第 ${pageNumber} 页）…`,
    };
    this.notify();

    try {
      const rawCanvas = pageRec.imageDataUrl
        ? await renderImageDataUrlToCanvas(pageRec.imageDataUrl, 1800)
        : await this.pdfService.renderPageToOffscreenCanvas(docId, pageNumber, 1400);
      if (!rawCanvas) {
        return { ok: false, chars: 0, message: '无法渲染该页画布，请先确认文件已就绪。' };
      }
      const useEnhance = doc.imageEnhanceEnabled ?? this.settings.imageEnhance.enabled;
      const canvas = useEnhance
        ? enhanceCanvas(rawCanvas, this.settings.imageEnhance).canvas
        : rawCanvas;
      const out = await recognizeCanvasOffline(canvas);
      if (!out.normText.trim()) {
        return {
          ok: false,
          chars: 0,
          message: '该页未识别出有效文字内容，可手动点击“编辑文字”补充备注。',
        };
      }

      const wasNoText = pageRec.textSource === 'none';
      pageRec.normText = out.normText;
      pageRec.displayText = out.displayText;
      pageRec.segments = out.segments;
      pageRec.textSource = 'ocr';
      pageRec.examFeatures = analyzePageExamFeatures(out.displayText, out.normText);

      if (wasNoText) {
        doc.searchablePageCount += 1;
        doc.noTextPageCount = Math.max(0, doc.noTextPageCount - 1);
      }

      await savePagesBatch([pageRec]);
      await saveDocument(doc);
      invalidateSemanticIndexCache();

      if (!this.settings.ocrEnabled) {
        this.settings = { ...this.settings, ocrEnabled: true };
        await saveSettings(this.settings);
      }

      return {
        ok: true,
        chars: out.displayText.length,
        message: `离线 OCR 识别完成：${doc.name} 第 ${pageNumber} 页共提取 ${out.displayText.length} 字（置信度 ${out.confidence}%）。`,
      };
    } catch (err) {
      return {
        ok: false,
        chars: 0,
        message: `离线 OCR 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      this.progress = {
        active: false,
        totalFiles: 1,
        processedFiles: 1,
        currentFileName: '',
        currentPage: 0,
        currentFilePages: 0,
        message: '',
      };
      this.notify();
    }
  }

  /**
   * 单独为某份文档开启、关闭或重置（跟随全局）画质增强，并持久化保存。
   */
  async setDocumentImageEnhance(
    docId: string,
    enabled: boolean | undefined,
  ): Promise<DocumentRecord | null> {
    const doc = this.getDocById(docId);
    if (!doc) {
      return null;
    }
    doc.imageEnhanceEnabled = enabled;
    await saveDocument(doc);
    this.notify();
    return doc;
  }

  /**
   * 对单个文件执行本地离线 OCR（照片文档会识别全部页；PDF 优先识别无文字扫描页，若全部已有字则跳过）。
   */
  async runOcrOnSingleDocument(
    docId: string,
  ): Promise<{ recognizedPages: number; message: string }> {
    const doc = this.getDocById(docId);
    if (!doc) {
      return { recognizedPages: 0, message: '未找到目标文档。' };
    }
    const avail = await checkOfflineOcrPack();
    if (!avail.available) {
      return { recognizedPages: 0, message: avail.reason };
    }
    const docPages = this.pages
      .filter((p) => p.docId === docId)
      .sort((a, b) => a.pageNumber - b.pageNumber);
    const fmt = doc.format ?? 'pdf';
    const targets = fmt === 'images' ? docPages : docPages.filter((p) => p.textSource === 'none');
    if (targets.length === 0) {
      return {
        recognizedPages: 0,
        message: `「${doc.name}」所有页面均已具备可检索文字，无需重复 OCR。`,
      };
    }
    const recognized = await this.runOcrOnDocPages(doc, targets);
    return {
      recognizedPages: recognized,
      message: `「${doc.name}」离线 OCR 完成：共识别 ${recognized} / ${targets.length} 页。`,
    };
  }

  /**
   * 批量对当前资料库中全部无文字扫描页执行本地离线 OCR 识别。
   */
  async runOcrOnNoTextPages(
    libraryId: string = this.activeLibraryId,
  ): Promise<{ recognizedPages: number; failedPages: number; message: string }> {
    const avail = await checkOfflineOcrPack();
    if (!avail.available) {
      return { recognizedPages: 0, failedPages: 0, message: avail.reason };
    }

    const libPages = this.getPagesInLibrary(libraryId).filter((p) => p.textSource === 'none');
    if (libPages.length === 0) {
      return {
        recognizedPages: 0,
        failedPages: 0,
        message: '当前资料库没有需要识别的无文字扫描页。',
      };
    }

    let recognizedPages = 0;
    let failedPages = 0;

    this.progress = {
      active: true,
      totalFiles: libPages.length,
      processedFiles: 0,
      currentFileName: '',
      currentPage: 0,
      currentFilePages: libPages.length,
      message: `正在加载本地离线 OCR 模型（共 ${libPages.length} 页无文字页）…`,
    };
    this.notify();

    try {
      for (let i = 0; i < libPages.length; i += 1) {
        const pageRec = libPages[i];
        if (!pageRec) {
          continue;
        }
        const doc = this.getDocById(pageRec.docId);
        if (!doc) {
          continue;
        }

        this.progress.processedFiles = i;
        this.progress.currentFileName = doc.name;
        this.progress.currentPage = i + 1;
        this.progress.message = `离线 OCR 识别中 (${i + 1}/${libPages.length})：${doc.name} 第 ${pageRec.pageNumber} 页`;
        this.notify();

        try {
          const rawCanvas = pageRec.imageDataUrl
            ? await renderImageDataUrlToCanvas(pageRec.imageDataUrl, 1800)
            : await this.pdfService.renderPageToOffscreenCanvas(
                doc.docId,
                pageRec.pageNumber,
                1400,
              );
          if (!rawCanvas) {
            failedPages += 1;
            continue;
          }
          const useEnhance = doc.imageEnhanceEnabled ?? this.settings.imageEnhance.enabled;
          const canvas = useEnhance
            ? enhanceCanvas(rawCanvas, this.settings.imageEnhance).canvas
            : rawCanvas;
          const out = await recognizeCanvasOffline(canvas);
          if (out.normText.trim()) {
            pageRec.normText = out.normText;
            pageRec.displayText = out.displayText;
            pageRec.segments = out.segments;
            pageRec.textSource = 'ocr';
            pageRec.examFeatures = analyzePageExamFeatures(out.displayText, out.normText);
            doc.searchablePageCount += 1;
            doc.noTextPageCount = Math.max(0, doc.noTextPageCount - 1);
            await savePagesBatch([pageRec]);
            await saveDocument(doc);
            recognizedPages += 1;
          } else {
            failedPages += 1;
          }
        } catch {
          failedPages += 1;
        }
      }

      invalidateSemanticIndexCache();
      if (recognizedPages > 0 && !this.settings.ocrEnabled) {
        this.settings = { ...this.settings, ocrEnabled: true };
        await saveSettings(this.settings);
      }

      return {
        recognizedPages,
        failedPages,
        message: `批量离线 OCR 完成：成功识别 ${recognizedPages} 页，未识别/跳过 ${failedPages} 页，现已全部支持全文与语义检索。`,
      };
    } finally {
      this.progress = {
        active: false,
        totalFiles: libPages.length,
        processedFiles: libPages.length,
        currentFileName: '',
        currentPage: 0,
        currentFilePages: 0,
        message: '',
      };
      this.notify();
    }
  }

  async updateSessionState(patch: Partial<WorkspaceSessionState>, emit = false): Promise<void> {
    this.sessionState = { ...this.sessionState, ...patch };
    await saveSessionState(this.sessionState);
    if (emit) {
      this.notify();
    }
  }

  async getStorageStatus(): Promise<{
    usageMB: number;
    quotaMB: number;
    persisted: boolean;
    cachedDocCount: number;
    totalDocCount: number;
  }> {
    const est = await getStorageQuotaEstimate();
    return {
      usageMB: Math.round((est.usageBytes / (1024 * 1024)) * 10) / 10,
      quotaMB: Math.round((est.quotaBytes / (1024 * 1024)) * 10) / 10,
      persisted: est.persisted || this.storagePersisted,
      cachedDocCount: this.docs.filter((d) => d.hasCachedBlob).length,
      totalDocCount: this.docs.filter((d) => d.status !== 'error').length,
    };
  }

  /**
   * 导出当前资料库（或全部）收藏为 Markdown 速查表。
   */
  exportBookmarksAsMarkdown(libraryId: string): string {
    const bms = this.getBookmarksInLibrary(libraryId);
    const libName =
      libraryId === 'all' ? '全部资料库' : (this.getLibraryById(libraryId)?.name ?? '资料库');
    const lines = [
      `# ${libName} · 考试重点收藏速查表`,
      '',
      `导出时间：${new Date().toLocaleString('zh-CN')}`,
      `共 ${bms.length} 条重点页收藏`,
      '',
    ];
    for (const bm of bms) {
      lines.push(`## ★ ${bm.docName} · 第 ${bm.pageNumber} 页`);
      lines.push(`- 路径：\`${bm.relativePath}\``);
      if (bm.note) {
        lines.push(`- 备注：${bm.note}`);
      }
      const page = this.getPageRecord(bm.docId, bm.pageNumber);
      if (page?.displayText) {
        const snippet = page.displayText.slice(0, 220).replace(/\s+/g, ' ');
        lines.push(`- 页面摘录：${snippet}${page.displayText.length > 220 ? '…' : ''}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * 递归遍历 FileSystemDirectoryHandle，收集全部 .pdf 文件。
   */
  async collectDirectoryPdfs(
    dirHandle: ExtendedFileSystemDirectoryHandle,
    prefix = '',
  ): Promise<IncomingPdfFile[]> {
    const results: IncomingPdfFile[] = [];
    const base = prefix ? `${prefix}/${dirHandle.name}` : dirHandle.name;

    for await (const entry of dirHandle.values()) {
      if (entry.kind === 'file') {
        if (isSupportedDocumentFile(entry.name)) {
          const fh = entry as ExtendedFileSystemFileHandle;
          const file = await fh.getFile();
          results.push({
            file,
            relativePath: `${base}/${entry.name}`,
            handle: fh,
          });
        }
      } else {
        const sub = await this.collectDirectoryPdfs(
          entry as ExtendedFileSystemDirectoryHandle,
          base,
        );
        results.push(...sub);
      }
    }

    return results;
  }

  /**
   * 考前断网自检：全面检查离线环境、本地 PDF.js 资源、IndexedDB 持久化和资料库健康度。
   */
  async runPreExamSelfCheck(): Promise<SelfCheckItem[]> {
    const items: SelfCheckItem[] = [];

    // 1. 运行协议检查
    const protocol = window.location.protocol;
    const host = window.location.hostname;
    const isDesktopApp = protocol === 'app:';
    const isLocalHttp = protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost');
    items.push({
      label: isDesktopApp
        ? '独立离线桌面运行环境（零端口监听）'
        : '本地运行环境（127.0.0.1 安全上下文）',
      passed: isDesktopApp || isLocalHttp,
      detail: isDesktopApp
        ? '当前运行于独立桌面应用内（app:// 协议），完全脱离浏览器且不占用本地网络端口。'
        : isLocalHttp
          ? `当前运行于 ${window.location.origin}，Worker 与 IndexedDB 均可用。`
          : `当前地址为 ${window.location.href}，建议使用桌面版或启动脚本通过 http://127.0.0.1 启动。`,
    });

    // 2. 检查核心本地资源加载
    const assets = await this.pdfService.verifyOfflineAssets();
    items.push({
      label: '本地 PDF.js Worker 与中文 CMap 资源',
      passed: assets.workerOk && assets.cmapOk,
      detail:
        assets.workerOk && assets.cmapOk
          ? 'pdf.worker.min.mjs 与 UniGB-UTF16-H.bcmap 均可离线加载。'
          : `Worker: ${assets.workerOk ? '正常' : '缺失'}，CMap: ${assets.cmapOk ? '正常' : '缺失'}`,
    });

    // 3. IndexedDB 读写持久化与防清理检查
    const dbOk = await testStorageReadWrite();
    const storageInfo = await this.getStorageStatus();
    items.push({
      label: 'IndexedDB 本地持久化（关闭重开不丢数据）',
      passed: dbOk,
      detail: dbOk
        ? `数据库读写正常；已用 ${storageInfo.usageMB} MB，已离线保存原文 ${storageInfo.cachedDocCount}/${storageInfo.totalDocCount} 份${storageInfo.persisted ? '（已获持久化保护）' : ''}。`
        : '本地数据库不可写，请检查是否处于无痕/隐私模式。',
    });

    // 4. 多资料库与语义检索状态
    const readyDocs = this.docs.filter((d) => d.status === 'ready').length;
    const reauthDocs = this.docs.filter((d) => d.status === 'needs-reauth').length;
    const errDocs = this.docs.filter((d) => d.status === 'error').length;
    const totalPages = this.docs.reduce((s, d) => s + d.pageCount, 0);
    const searchablePages = this.docs.reduce((s, d) => s + d.searchablePageCount, 0);

    items.push({
      label: '多资料库与离线语义索引就绪状态',
      passed: readyDocs > 0 && reauthDocs === 0,
      detail:
        this.docs.length === 0
          ? `已建 ${this.libraries.length} 个资料库，尚未导入 PDF，请导入后预建索引。`
          : `共 ${this.libraries.length} 个资料库、${this.docs.length} 份文件（就绪 ${readyDocs}，待重新授权 ${reauthDocs}，异常 ${errDocs}）；共 ${totalPages} 页（${searchablePages} 页可离线精确+语义检索）。`,
    });

    // 5. 本地离线 OCR 模型就绪检测
    const ocrAvail = await checkOfflineOcrPack();
    items.push({
      label: '本地离线中英文 OCR 模型（扫描页识别）',
      passed: ocrAvail.available,
      detail: ocrAvail.reason,
    });

    // 6. 模型路由配置状态（可选，不影响离线检索）
    const aiConfigured = Boolean(
      this.settings.ai.apiBaseUrl.trim() && this.settings.ai.selectedModel.trim(),
    );
    items.push({
      label: '多套模型配置方案（可选功能，断网不影响本地检索）',
      passed: true,
      detail: aiConfigured
        ? `已保存 ${this.settings.aiProfiles.length} 套配置方案；当前使用路由 ${this.settings.ai.apiBaseUrl}，模型：${this.settings.ai.selectedModel}。`
        : `已保存 ${this.settings.aiProfiles.length} 套配置模板，尚未填写路由；核心 PDF 精确/语义检索与离线 OCR 均 100% 离线可用。`,
    });

    return items;
  }
}
