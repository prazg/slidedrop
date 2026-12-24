import type { VirtualDirectory, VirtualFile } from './types';

interface DataTransferItemWithHandle extends DataTransferItem {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
}

interface WebkitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface WebkitFileSystemFileEntry extends WebkitFileSystemEntry {
  readonly isFile: true;
  file(success: (file: File) => void, error?: (err: DOMException) => void): void;
}

interface WebkitFileSystemDirectoryReader {
  readEntries(
    success: (entries: WebkitFileSystemEntry[]) => void,
    error?: (err: DOMException) => void
  ): void;
}

interface WebkitFileSystemDirectoryEntry extends WebkitFileSystemEntry {
  readonly isDirectory: true;
  createReader(): WebkitFileSystemDirectoryReader;
}

interface FileWithRelativePath extends File {
  readonly webkitRelativePath: string;
}

/**
 * Normalizes a relative file or directory path to POSIX forward slashes,
 * removing leading `./`, leading `/`, duplicate slashes, and trailing slashes.
 */
export function normalizePath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
}

/**
 * Wraps a browser `File` in a lazy `VirtualFile` that only ever reads requested
 * byte ranges via `file.slice(start, end).arrayBuffer()`.
 */
export function createVirtualFile(file: File, relativePath?: string): VirtualFile {
  const fileWithRel = file as FileWithRelativePath;
  const rawPath = relativePath ?? (fileWithRel.webkitRelativePath || file.name);
  const normalized = normalizePath(rawPath) || normalizePath(file.name) || file.name;

  return {
    name: file.name,
    path: normalized,
    size: file.size,
    async slice(start: number, end: number): Promise<ArrayBuffer> {
      return file.slice(start, end).arrayBuffer();
    },
    async getFile(): Promise<File> {
      return file;
    },
  };
}

/**
 * Wraps a `FileSystemFileHandle` in a lazy `VirtualFile`. Calling `getFile()`
 * obtains a browser `File` reference without loading file contents into memory.
 */
export async function createVirtualFileFromHandle(
  handle: FileSystemFileHandle,
  relativePath: string
): Promise<VirtualFile> {
  const file = await handle.getFile();
  return createVirtualFile(file, relativePath);
}

function isNotFoundHandleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

async function listHandleFilesRecursive(
  handle: FileSystemDirectoryHandle,
  currentPath: string,
  out: VirtualFile[]
): Promise<void> {
  for await (const entry of handle.values()) {
    const childPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
    if (entry.kind === 'file') {
      out.push(await createVirtualFileFromHandle(entry, childPath));
    } else if (entry.kind === 'directory') {
      await listHandleFilesRecursive(entry, childPath, out);
    }
  }
}

/**
 * Creates a lazy `VirtualDirectory` backed by a `FileSystemDirectoryHandle`.
 * `getFileByRelativePath` walks `getDirectoryHandle` / `getFileHandle` directly
 * without calling `values()` or `entries()`.
 */
export function createVirtualDirectoryFromHandle(
  handle: FileSystemDirectoryHandle,
  basePath?: string
): VirtualDirectory {
  const dirPath = normalizePath(basePath ?? handle.name);

  return {
    name: handle.name,
    path: dirPath,
    isLazyHandle: true,
    async listFiles(): Promise<VirtualFile[]> {
      const files: VirtualFile[] = [];
      await listHandleFilesRecursive(handle, dirPath, files);
      return files;
    },
    async getFileByRelativePath(relPath: string): Promise<VirtualFile | undefined> {
      const normalized = normalizePath(relPath);
      if (!normalized) return undefined;

      const segments = normalized.split('/');
      let currentDir: FileSystemDirectoryHandle = handle;

      try {
        for (let i = 0; i < segments.length - 1; i++) {
          currentDir = await currentDir.getDirectoryHandle(segments[i]);
        }
        const fileHandle = await currentDir.getFileHandle(segments[segments.length - 1]);
        const fullPath = dirPath ? `${dirPath}/${normalized}` : normalized;
        return await createVirtualFileFromHandle(fileHandle, fullPath);
      } catch (err) {
        if (isNotFoundHandleError(err)) {
          return undefined;
        }
        throw err;
      }
    },
  };
}

/**
 * Creates an in-memory indexed `VirtualDirectory` from an array of `VirtualFile`s.
 */
export function createVirtualDirectoryFromFiles(
  name: string,
  files: VirtualFile[]
): VirtualDirectory {
  const dirPath = normalizePath(name);
  const index = new Map<string, VirtualFile>();
  for (const file of files) {
    index.set(normalizePath(file.path), file);
  }

  return {
    name,
    path: dirPath,
    isLazyHandle: false,
    async listFiles(): Promise<VirtualFile[]> {
      return [...files];
    },
    async getFileByRelativePath(relPath: string): Promise<VirtualFile | undefined> {
      const normalized = normalizePath(relPath);
      if (!normalized) return undefined;

      const direct = index.get(normalized);
      if (direct) return direct;

      if (dirPath) {
        return index.get(`${dirPath}/${normalized}`);
      }
      return undefined;
    },
  };
}

/**
 * Converts a `FileList` or `File[]` into normalized lazy `VirtualFile`s.
 */
export function ingestFileList(files: FileList | File[]): VirtualFile[] {
  const arr = Array.from(files);
  return arr.map((file) => {
    const fileWithRel = file as FileWithRelativePath;
    const rel = fileWithRel.webkitRelativePath || file.name;
    return createVirtualFile(file, rel);
  });
}

function readEntryAsFile(entry: WebkitFileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

function readAllDirectoryEntries(
  reader: WebkitFileSystemDirectoryReader
): Promise<WebkitFileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const entries: WebkitFileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(entries);
            return;
          }
          entries.push(...batch);
          readBatch();
        },
        (err) => reject(err)
      );
    };
    readBatch();
  });
}

async function traverseWebkitEntry(
  entry: WebkitFileSystemEntry,
  parentPath: string,
  out: VirtualFile[]
): Promise<void> {
  const currentPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await readEntryAsFile(entry as WebkitFileSystemFileEntry);
    out.push(createVirtualFile(file, currentPath));
  } else if (entry.isDirectory) {
    const reader = (entry as WebkitFileSystemDirectoryEntry).createReader();
    const children = await readAllDirectoryEntries(reader);
    for (const child of children) {
      await traverseWebkitEntry(child, currentPath, out);
    }
  }
}

/**
 * Ingests dropped items from a `DataTransfer`.
 * Prefers `getAsFileSystemHandle()` (lazy directory handles), falls back to
 * `webkitGetAsEntry()` recursive traversal, then `dataTransfer.files`.
 */
export async function ingestDataTransfer(
  dataTransfer: DataTransfer
): Promise<{ files: VirtualFile[]; directories: VirtualDirectory[] }> {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];

  const supportsHandles =
    items.length > 0 &&
    items.some((item) => typeof (item as DataTransferItemWithHandle).getAsFileSystemHandle === 'function');

  if (supportsHandles) {
    // Call getAsFileSystemHandle() synchronously before any await so DataTransfer stays live.
    const handlePromises: Array<Promise<FileSystemHandle | null>> = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const fn = (item as DataTransferItemWithHandle).getAsFileSystemHandle;
      if (typeof fn === 'function') {
        handlePromises.push(fn.call(item));
      }
    }

    if (handlePromises.length > 0) {
      const handles = await Promise.all(handlePromises);
      const files: VirtualFile[] = [];
      const directories: VirtualDirectory[] = [];

      for (const handle of handles) {
        if (!handle) continue;
        if (handle.kind === 'file') {
          files.push(
            await createVirtualFileFromHandle(handle as FileSystemFileHandle, handle.name)
          );
        } else if (handle.kind === 'directory') {
          directories.push(
            createVirtualDirectoryFromHandle(handle as FileSystemDirectoryHandle, handle.name)
          );
        }
      }

      if (files.length > 0 || directories.length > 0) {
        return { files, directories };
      }
    }
  }

  const supportsWebkitEntry =
    items.length > 0 &&
    items.some((item) => typeof item.webkitGetAsEntry === 'function');

  if (supportsWebkitEntry) {
    // Capture entries synchronously before awaiting traversal.
    const entries: WebkitFileSystemEntry[] = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry?.() as unknown as WebkitFileSystemEntry | null;
      if (entry) entries.push(entry);
    }

    if (entries.length > 0) {
      const files: VirtualFile[] = [];
      const directories: VirtualDirectory[] = [];

      for (const entry of entries) {
        if (entry.isFile) {
          const file = await readEntryAsFile(entry as WebkitFileSystemFileEntry);
          files.push(createVirtualFile(file, entry.name));
        } else if (entry.isDirectory) {
          const dirFiles: VirtualFile[] = [];
          await traverseWebkitEntry(entry, '', dirFiles);
          directories.push(createVirtualDirectoryFromFiles(entry.name, dirFiles));
        }
      }

      return { files, directories };
    }
  }

  const files = dataTransfer.files ? ingestFileList(dataTransfer.files) : [];
  return { files, directories: [] };
}

/**
 * Reads the leading magic bytes of a `VirtualFile` using a lazy range slice.
 */
export async function readMagicBytes(file: VirtualFile, length = 16): Promise<Uint8Array> {
  const end = Math.min(Math.max(0, length), file.size);
  if (end === 0) {
    return new Uint8Array(0);
  }
  const buffer = await file.slice(0, end);
  return new Uint8Array(buffer);
}
