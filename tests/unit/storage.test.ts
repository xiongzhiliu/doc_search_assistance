import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildDocumentId, computeContentHash } from '../../src/core/hash';
import type { DocumentRecord, LibraryRecord, PageIndexRecord } from '../../src/core/types';
import {
  clearAllLocalData,
  getAllAiMessages,
  getAllBookmarks,
  getAllDocuments,
  getAllLibraries,
  getAllPages,
  getFileBlob,
  getSearchHistory,
  loadSessionState,
  loadSettings,
  resetDbConnectionForTests,
  saveAiMessage,
  saveBookmark,
  saveDocument,
  saveFileBlobIfAllowed,
  saveLibrary,
  savePagesBatch,
  saveSearchHistory,
  saveSessionState,
  saveSettings,
  testStorageReadWrite,
} from '../../src/storage/db';

describe('IndexedDB 多资料库、原文 Blob、AI 配置与会话持久化测试', () => {
  beforeEach(async () => {
    resetDbConnectionForTests();
    await clearAllLocalData();
  });

  it('能够持久化多资料库、文档、原文 Blob、页面索引、收藏、AI 配置与聊天记录，并在模拟重开后完整恢复', async () => {
    const lib1: LibraryRecord = {
      id: 'lib-wireless',
      name: '无线传输技术',
      description: '课程课件与例题',
      color: '#1d5fd6',
      createdAt: 100,
      updatedAt: 100,
    };
    const lib2: LibraryRecord = {
      id: 'lib-exams',
      name: '历年真题库',
      description: '简答与计算真题',
      color: '#0f8a5f',
      createdAt: 200,
      updatedAt: 200,
    };
    await saveLibrary(lib1);
    await saveLibrary(lib2);

    const bufA = new TextEncoder().encode('pdf-bytes-v1').buffer;
    const bufB = new TextEncoder().encode('pdf-bytes-v2').buffer;
    const hashA = await computeContentHash(bufA);
    const hashB = await computeContentHash(bufB);
    expect(hashA).not.toBe(hashB);

    const docId = buildDocumentId('A.pdf', hashA);
    const cached = await saveFileBlobIfAllowed(docId, bufA);
    expect(cached).toBe(true);

    const doc: DocumentRecord = {
      docId,
      libraryId: lib1.id,
      name: 'A.pdf',
      relativePath: 'A.pdf',
      size: 12,
      lastModified: Date.now(),
      contentHash: hashA,
      pageCount: 1,
      searchablePageCount: 1,
      noTextPageCount: 0,
      errorPageNumbers: [],
      status: 'ready',
      hasFileHandle: false,
      hasCachedBlob: cached,
      indexedAt: Date.now(),
    };
    const page: PageIndexRecord = {
      key: `${docId}#1`,
      docId,
      pageNumber: 1,
      normText: '有限元法入门',
      displayText: '有限元法入门',
      segments: [0, 6, 0.1, 0.1, 0.4, 0.05],
      aspectRatio: 0.707,
      textSource: 'pdf-text',
    };

    await saveDocument(doc);
    await savePagesBatch([page]);
    await saveBookmark({
      id: `${docId}#1`,
      libraryId: lib1.id,
      docId,
      docName: 'A.pdf',
      relativePath: 'A.pdf',
      pageNumber: 1,
      note: '重要公式',
      createdAt: 1,
      updatedAt: 1,
    });
    await saveSearchHistory({ query: '有限元', timestamp: 1, matchedPages: 1 });
    await saveAiMessage({
      id: 'm1',
      role: 'user',
      content: '简述自由空间路径损耗',
      createdAt: 10,
    });

    const settings = await loadSettings();
    settings.ai.apiBaseUrl = 'http://127.0.0.1:11434/v1';
    settings.ai.selectedModel = 'qwen2.5:7b';
    settings.ai.availableModels = ['qwen2.5:7b', 'deepseek-r1:8b'];
    settings.aiProfiles = [
      {
        id: 'p-ollama',
        name: '本地 Ollama',
        apiBaseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        selectedModel: 'qwen2.5:7b',
        availableModels: ['qwen2.5:7b', 'deepseek-r1:8b'],
        temperature: 0.3,
        presetMode: 'balanced',
        customSystemPrompt: '',
        updatedAt: 100,
      },
      {
        id: 'p-vision',
        name: '视觉多模态',
        apiBaseUrl: 'http://127.0.0.1:8000/v1',
        apiKey: 'sk-test',
        selectedModel: 'gpt-4o',
        availableModels: ['gpt-4o'],
        temperature: 0.2,
        presetMode: 'calculation',
        customSystemPrompt: '',
        updatedAt: 200,
      },
    ];
    settings.activeAiProfileId = 'p-vision';
    await saveSettings(settings);

    await saveSessionState({
      activeLibraryId: lib1.id,
      searchTargetLibraryId: 'all',
      searchMode: 'hybrid',
      examFilter: 'example-calc',
      sortMode: 'relevance',
      lastQuery: '路径损耗',
      primaryDocId: docId,
      primaryPageNumber: 1,
      aiPanelOpen: true,
      aiPanelWide: false,
      leftPaneCollapsed: true,
      resultViewMode: 'large',
    });

    // 模拟关闭页面后重新打开（重置数据库连接）
    resetDbConnectionForTests();

    expect(await testStorageReadWrite()).toBe(true);
    expect(await getAllLibraries()).toHaveLength(2);
    expect(await getAllDocuments()).toHaveLength(1);
    expect((await getAllDocuments())[0]?.libraryId).toBe(lib1.id);
    expect(await getFileBlob(docId)).not.toBeNull();
    expect(await getAllPages()).toHaveLength(1);
    expect(await getAllBookmarks()).toHaveLength(1);
    expect(await getSearchHistory()).toHaveLength(1);
    expect(await getAllAiMessages()).toHaveLength(1);

    const restoredSettings = await loadSettings();
    expect(restoredSettings.ai.selectedModel).toBe('qwen2.5:7b');
    expect(restoredSettings.ai.availableModels).toEqual(['qwen2.5:7b', 'deepseek-r1:8b']);
    expect(restoredSettings.aiProfiles).toHaveLength(2);
    expect(restoredSettings.activeAiProfileId).toBe('p-vision');

    const restoredSession = await loadSessionState();
    expect(restoredSession.activeLibraryId).toBe(lib1.id);
    expect(restoredSession.searchTargetLibraryId).toBe('all');
    expect(restoredSession.examFilter).toBe('example-calc');
    expect(restoredSession.aiPanelOpen).toBe(true);
    expect(restoredSession.leftPaneCollapsed).toBe(true);
    expect(restoredSession.resultViewMode).toBe('large');

    await clearAllLocalData();
    expect(await getAllLibraries()).toHaveLength(0);
    expect(await getAllDocuments()).toHaveLength(0);
    expect(await getAllPages()).toHaveLength(0);
    expect(await getAllBookmarks()).toHaveLength(0);
    expect(await getSearchHistory()).toHaveLength(0);
    expect(await getAllAiMessages()).toHaveLength(0);
  });
});
