/**
 * File System Access API 补充类型声明（部分 Chromium 扩展方法未包含在标准 lib.dom.d.ts 中）。
 */
export type FileSystemPermissionMode = 'read' | 'readwrite';
export type FileSystemPermissionState = 'granted' | 'denied' | 'prompt';

export interface ExtendedFileSystemFileHandle extends FileSystemFileHandle {
  queryPermission?: (descriptor: {
    mode: FileSystemPermissionMode;
  }) => Promise<FileSystemPermissionState>;
  requestPermission?: (descriptor: {
    mode: FileSystemPermissionMode;
  }) => Promise<FileSystemPermissionState>;
}

export interface ExtendedFileSystemDirectoryHandle extends FileSystemDirectoryHandle {
  values(): AsyncIterableIterator<FileSystemHandle>;
}

export interface FilePickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<ExtendedFileSystemFileHandle[]>;
  showDirectoryPicker?: (options?: {
    mode?: FileSystemPermissionMode;
  }) => Promise<ExtendedFileSystemDirectoryHandle>;
}

export interface IncomingPdfFile {
  file: File;
  relativePath: string;
  handle?: ExtendedFileSystemFileHandle;
}
