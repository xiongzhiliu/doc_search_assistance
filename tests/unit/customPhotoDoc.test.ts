import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { LibraryManager } from '../../src/app/libraryManager';
import { clearAllLocalData, resetDbConnectionForTests } from '../../src/storage/db';

describe('自定义多照片文档创建、追加、文字更新与精确/语义搜索', () => {
  beforeEach(async () => {
    resetDbConnectionForTests();
    await clearAllLocalData();
  });

  it('支持新建照片文档、追加照片、编辑检索文字，并同时支持精确语句搜索与离线语义搜索', async () => {
    const manager = new LibraryManager();
    await manager.restoreFromStorage();

    const { doc } = await manager.createCustomImageDocument({
      name: '无线传输课堂板书笔记',
      libraryId: manager.activeLibraryId,
      runOcrImmediately: false,
      items: [
        {
          name: 'board_01.jpg',
          dataUrl: 'data:image/jpeg;base64,PHOTO_ONE',
          aspectRatio: 1.33,
          manualNote:
            '例题1：自由空间路径损耗公式 Lfs = 32.44 + 20lg(d) + 20lg(f)，已知距离 d=2km，载频 f=2.4GHz，求接收功率。',
        },
        {
          name: 'board_02.jpg',
          dataUrl: 'data:image/jpeg;base64,PHOTO_TWO',
          aspectRatio: 1.33,
          manualNote:
            '简答要点：多径衰落会导致码间串扰（ISI），OFDM 通过正交子载波和循环前缀 CP 抵抗多径时延扩展。',
        },
      ],
    });

    expect(doc.format).toBe('images');
    expect(doc.pageCount).toBe(2);
    expect(doc.searchablePageCount).toBe(2);

    // 1. 精确语句搜索
    const exactRes = manager.search('"循环前缀 CP"', null, {
      mode: 'exact',
      examFilter: 'all',
      sortMode: 'relevance',
    });
    expect(exactRes.totalMatchedPages).toBe(1);
    expect(exactRes.groups[0]?.docId).toBe(doc.docId);
    expect(exactRes.groups[0]?.hits[0]?.pageNumber).toBe(2);

    // 2. 离线语义搜索（自然语言问法）
    const semanticRes = manager.search('自由空间路径损耗怎么计算接收功率', null, {
      mode: 'hybrid',
      examFilter: 'all',
      sortMode: 'relevance',
    });
    expect(semanticRes.totalMatchedPages).toBeGreaterThanOrEqual(1);
    expect(semanticRes.groups[0]?.hits[0]?.pageNumber).toBe(1);

    // 3. 追加第 3 张照片并手动补充文字
    const appended = await manager.appendImagesToDocument(
      doc.docId,
      [
        {
          name: 'board_03.jpg',
          dataUrl: 'data:image/jpeg;base64,PHOTO_THREE',
          aspectRatio: 0.75,
        },
      ],
      false,
    );
    expect(appended.addedPages).toBe(1);
    expect(manager.getDocById(doc.docId)?.pageCount).toBe(3);

    const updated = await manager.updatePageManualText(
      doc.docId,
      3,
      '香农信道容量定理 C = B log2(1 + S/N)，带宽与信噪比互换关系。',
    );
    expect(updated).toBe(true);

    const shannonRes = manager.search('香农信道容量', null, {
      mode: 'hybrid',
      examFilter: 'all',
      sortMode: 'relevance',
    });
    expect(shannonRes.totalMatchedPages).toBe(1);
    expect(shannonRes.groups[0]?.hits[0]?.pageNumber).toBe(3);

    // 4. 单文档级画质增强状态持久化（右键对单个文件开启画质增强）
    await manager.setDocumentImageEnhance(doc.docId, true);
    expect(manager.getDocById(doc.docId)?.imageEnhanceEnabled).toBe(true);

    // 5. 模拟关闭重开后，照片原图、检索索引与单文档画质增强状态完整恢复
    resetDbConnectionForTests();
    const reopened = new LibraryManager();
    await reopened.restoreFromStorage();
    const restoredDoc = reopened.getDocById(doc.docId);
    expect(restoredDoc?.format).toBe('images');
    expect(restoredDoc?.pageCount).toBe(3);
    expect(restoredDoc?.imageEnhanceEnabled).toBe(true);
    const restoredPage3 = reopened.getPageRecord(doc.docId, 3);
    expect(restoredPage3?.imageDataUrl).toBe('data:image/jpeg;base64,PHOTO_THREE');
    expect(restoredPage3?.displayText).toContain('香农信道容量');
  });
});
