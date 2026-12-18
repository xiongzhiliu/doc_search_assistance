import type { DocumentRecord } from './types';

export interface FolderTreeNode {
  type: 'folder';
  name: string;
  path: string;
  children: TreeNode[];
  docIds: string[];
}

export interface FileTreeNode {
  type: 'file';
  doc: DocumentRecord;
  isDuplicateName: boolean;
}

export type TreeNode = FolderTreeNode | FileTreeNode;

/**
 * 将平铺的文档列表组织为左栏展示的目录树结构，同时标注同名异内容文件。
 */
export function buildFileTree(docs: readonly DocumentRecord[]): TreeNode[] {
  const nameCounts = new Map<string, number>();
  for (const doc of docs) {
    nameCounts.set(doc.name, (nameCounts.get(doc.name) ?? 0) + 1);
  }

  const rootChildren: TreeNode[] = [];
  const folderMap = new Map<string, FolderTreeNode>();

  const sortedDocs = [...docs].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, 'zh-CN'),
  );

  for (const doc of sortedDocs) {
    const normalizedPath = doc.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalizedPath.split('/').filter(Boolean);
    const fileNode: FileTreeNode = {
      type: 'file',
      doc,
      isDuplicateName: (nameCounts.get(doc.name) ?? 0) > 1,
    };

    if (parts.length <= 1) {
      rootChildren.push(fileNode);
      continue;
    }

    let currentChildren = rootChildren;
    let accumPath = '';

    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i] ?? '';
      accumPath = accumPath ? `${accumPath}/${seg}` : seg;
      let folder = folderMap.get(accumPath);
      if (!folder) {
        folder = {
          type: 'folder',
          name: seg,
          path: accumPath,
          children: [],
          docIds: [],
        };
        folderMap.set(accumPath, folder);
        currentChildren.push(folder);
      }
      folder.docIds.push(doc.docId);
      currentChildren = folder.children;
    }

    currentChildren.push(fileNode);
  }

  sortTreeNodes(rootChildren);
  return rootChildren;
}

function compareDocumentsOrder(a: DocumentRecord, b: DocumentRecord): number {
  const orderA = typeof a.sortOrder === 'number' ? a.sortOrder : Number.POSITIVE_INFINITY;
  const orderB = typeof b.sortOrder === 'number' ? b.sortOrder : Number.POSITIVE_INFINITY;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true });
}

function sortTreeNodes(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'folder' ? -1 : 1;
    }
    if (a.type === 'file' && b.type === 'file') {
      return compareDocumentsOrder(a.doc, b.doc);
    }
    const nameA = a.type === 'folder' ? a.name : a.doc.name;
    const nameB = b.type === 'folder' ? b.name : b.doc.name;
    return nameA.localeCompare(nameB, 'zh-CN', { numeric: true });
  });

  for (const node of nodes) {
    if (node.type === 'folder') {
      sortTreeNodes(node.children);
    }
  }
}
