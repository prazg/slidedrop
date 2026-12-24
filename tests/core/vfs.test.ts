import { describe, expect, it, vi } from 'vitest';
import {
  SlideLoadError,
  UNSUPPORTED_VENDOR_FORMATS,
  type SlideErrorCode,
} from '../../src/core/errors';
import {
  createVirtualDirectoryFromFiles,
  createVirtualDirectoryFromHandle,
  createVirtualFile,
  ingestDataTransfer,
  ingestFileList,
  normalizePath,
  readMagicBytes,
} from '../../src/core/vfs';
import {
  DEFAULT_CPU_CACHE_BYTES,
  DEFAULT_GPU_CACHE_BYTES,
  MAX_INITIAL_ACTIVE_CHANNELS,
} from '../../src/core/types';

function makeMockFile(
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  webkitRelativePath = ''
): { file: File; arrayBufferSpy: ReturnType<typeof vi.fn>; sliceSpy: ReturnType<typeof vi.fn> } {
  const file = new File([bytes], name, { type: 'application/octet-stream' });
  if (webkitRelativePath) {
    Object.defineProperty(file, 'webkitRelativePath', {
      value: webkitRelativePath,
      configurable: true,
    });
  }

  const origSlice = file.slice.bind(file);
  const sliceSpy = vi.fn((start?: number, end?: number, contentType?: string) =>
    origSlice(start, end, contentType)
  );
  const arrayBufferSpy = vi.fn(async () => {
    throw new Error('file.arrayBuffer() must NEVER be called for lazy VirtualFile reads');
  });

  Object.defineProperty(file, 'slice', { value: sliceSpy, configurable: true });
  Object.defineProperty(file, 'arrayBuffer', { value: arrayBufferSpy, configurable: true });

  return { file, arrayBufferSpy, sliceSpy };
}

describe('core constants', () => {
  it('exports expected cache and channel defaults', () => {
    expect(MAX_INITIAL_ACTIVE_CHANNELS).toBe(6);
    expect(DEFAULT_CPU_CACHE_BYTES).toBe(256 * 1024 * 1024);
    expect(DEFAULT_GPU_CACHE_BYTES).toBe(256 * 1024 * 1024);
  });
});

describe('normalizePath', () => {
  it('converts backslashes, strips leading ./ and /, and collapses duplicate slashes', () => {
    expect(normalizePath('C\\folder\\\\sub\\file.tif')).toBe('C/folder/sub/file.tif');
    expect(normalizePath('./run/morphology_focus//morphology_focus_0000.ome.tif')).toBe(
      'run/morphology_focus/morphology_focus_0000.ome.tif'
    );
    expect(normalizePath('/leading/slash/slide.svs')).toBe('leading/slash/slide.svs');
    expect(normalizePath('///a//b\\c/')).toBe('a/b/c');
  });
});

describe('createVirtualFile & readMagicBytes', () => {
  it('reads byte ranges lazily via file.slice() without ever calling file.arrayBuffer()', async () => {
    const payload = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const { file, arrayBufferSpy, sliceSpy } = makeMockFile('slide.ome.tif', payload);

    const vf = createVirtualFile(file, '.\\run\\\\slides\\slide.ome.tif');
    expect(vf.name).toBe('slide.ome.tif');
    expect(vf.path).toBe('run/slides/slide.ome.tif');
    expect(vf.size).toBe(payload.byteLength);

    const buf = await vf.slice(8, 12);
    expect(new Uint8Array(buf)).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(sliceSpy).toHaveBeenCalledWith(8, 12);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const magic = await readMagicBytes(vf, 4);
    expect(magic).toEqual(new Uint8Array([0x49, 0x49, 0x2b, 0x00]));
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const defaultMagic = await readMagicBytes(vf);
    expect(defaultMagic).toEqual(payload);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    expect(await vf.getFile()).toBe(file);
  });
});

describe('createVirtualDirectoryFromFiles', () => {
  it('resolves normalized paths including leading slashes and nested paths, returning undefined when missing', async () => {
    const a = createVirtualFile(new File([new Uint8Array([1])], 'zattrs.json'), 'run/.zattrs');
    const b = createVirtualFile(
      new File([new Uint8Array([2, 3])], '0.ome.tif'),
      'run/morphology_focus/morphology_focus_0000.ome.tif'
    );
    const dir = createVirtualDirectoryFromFiles('run', [a, b]);

    expect(dir.name).toBe('run');
    expect(dir.isLazyHandle).toBe(false);
    expect(await dir.listFiles()).toHaveLength(2);

    expect(await dir.getFileByRelativePath('/run/.zattrs')).toBe(a);
    expect(
      await dir.getFileByRelativePath('./run\\morphology_focus//morphology_focus_0000.ome.tif')
    ).toBe(b);
    expect(await dir.getFileByRelativePath('run/missing.bin')).toBeUndefined();
  });
});

describe('createVirtualDirectoryFromHandle', () => {
  it('traverses nested handles lazily without calling values() or entries()', async () => {
    const targetBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const { file: targetFile, arrayBufferSpy } = makeMockFile('0', targetBytes);

    const fileHandle = {
      kind: 'file',
      name: '0',
      getFile: vi.fn(async () => targetFile),
    } as unknown as FileSystemFileHandle;

    const leafValuesSpy = vi.fn(() => {
      throw new Error('values() must NOT be called during lazy getFileByRelativePath');
    });
    const leafEntriesSpy = vi.fn(() => {
      throw new Error('entries() must NOT be called during lazy getFileByRelativePath');
    });
    const leafDirHandle = {
      kind: 'directory',
      name: '0',
      getDirectoryHandle: vi.fn(async () => {
        throw new DOMException('Not found', 'NotFoundError');
      }),
      getFileHandle: vi.fn(async (name: string) => {
        if (name === '0') return fileHandle;
        throw new DOMException('Not found', 'NotFoundError');
      }),
      values: leafValuesSpy,
      entries: leafEntriesSpy,
    } as unknown as FileSystemDirectoryHandle;

    const rootValuesSpy = vi.fn(() => {
      throw new Error('values() must NOT be called during lazy getFileByRelativePath');
    });
    const rootEntriesSpy = vi.fn(() => {
      throw new Error('entries() must NOT be called during lazy getFileByRelativePath');
    });
    const rootDirHandle = {
      kind: 'directory',
      name: 'dataset.zarr',
      getDirectoryHandle: vi.fn(async (name: string) => {
        if (name === '0') return leafDirHandle;
        throw new DOMException('Not found', 'NotFoundError');
      }),
      getFileHandle: vi.fn(async () => {
        throw new DOMException('Not found', 'NotFoundError');
      }),
      values: rootValuesSpy,
      entries: rootEntriesSpy,
    } as unknown as FileSystemDirectoryHandle;

    const dir = createVirtualDirectoryFromHandle(rootDirHandle);
    expect(dir.name).toBe('dataset.zarr');
    expect(dir.isLazyHandle).toBe(true);

    const found = await dir.getFileByRelativePath('/0\\0');
    expect(found).toBeDefined();
    expect(found?.path).toBe('dataset.zarr/0/0');
    expect(new Uint8Array(await found!.slice(0, 4))).toEqual(targetBytes);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const missing = await dir.getFileByRelativePath('nope/missing.json');
    expect(missing).toBeUndefined();

    expect(rootValuesSpy).not.toHaveBeenCalled();
    expect(rootEntriesSpy).not.toHaveBeenCalled();
    expect(leafValuesSpy).not.toHaveBeenCalled();
    expect(leafEntriesSpy).not.toHaveBeenCalled();
  });
});

describe('ingestFileList', () => {
  it('normalizes webkitRelativePath for dropped or selected files', () => {
    const { file: f1 } = makeMockFile(
      'morphology.ome.tif',
      new Uint8Array([1, 2]),
      '.\\xenium_run\\morphology.ome.tif'
    );
    const { file: f2 } = makeMockFile('slide.svs', new Uint8Array([3, 4]));

    const result = ingestFileList([f1, f2]);
    expect(result).toHaveLength(2);
    expect(result[0].path).toBe('xenium_run/morphology.ome.tif');
    expect(result[0].name).toBe('morphology.ome.tif');
    expect(result[1].path).toBe('slide.svs');
    expect(result[1].name).toBe('slide.svs');
  });
});

describe('ingestDataTransfer', () => {
  it('falls back to synchronously snapshotted webkitGetAsEntry when getAsFileSystemHandle resolves null and DataTransfer neuters', async () => {
    const { file } = makeMockFile('fallback.ome.tif', new Uint8Array([1, 2, 3, 4]));
    let neutered = false;

    const entry = {
      isFile: true,
      isDirectory: false,
      name: 'fallback.ome.tif',
      file: (success: (f: File) => void) => success(file),
    };

    const item = {
      kind: 'file',
      getAsFileSystemHandle: vi.fn(async () => null),
      webkitGetAsEntry: vi.fn(() => (neutered ? null : entry)),
    };

    const dt = {
      get items() {
        return neutered ? [] : [item];
      },
      get files() {
        return neutered ? [] : [file];
      },
    } as unknown as DataTransfer;

    queueMicrotask(() => {
      neutered = true;
    });

    const result = await ingestDataTransfer(dt);
    expect(result.directories).toHaveLength(0);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].name).toBe('fallback.ome.tif');
    expect(result.files[0].path).toBe('fallback.ome.tif');
    expect(new Uint8Array(await result.files[0].slice(0, 4))).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('falls back to synchronously snapshotted dataTransfer.files when getAsFileSystemHandle rejects and DataTransfer neuters', async () => {
    const { file } = makeMockFile('snapshot.svs', new Uint8Array([9, 8, 7]));
    let neutered = false;

    const item = {
      kind: 'file',
      getAsFileSystemHandle: vi.fn(async () => {
        throw new Error('handle unavailable');
      }),
    };

    const dt = {
      get items() {
        return neutered ? [] : [item];
      },
      get files() {
        return neutered ? [] : [file];
      },
    } as unknown as DataTransfer;

    queueMicrotask(() => {
      neutered = true;
    });

    const result = await ingestDataTransfer(dt);
    expect(result.directories).toHaveLength(0);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].name).toBe('snapshot.svs');
    expect(new Uint8Array(await result.files[0].slice(0, 3))).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('skips rejected getAsFileSystemHandle items and returns fulfilled handles', async () => {
    const { file } = makeMockFile('ok.ome.tif', new Uint8Array([5, 6]));
    const goodHandle = {
      kind: 'file',
      name: 'ok.ome.tif',
      getFile: vi.fn(async () => file),
    } as unknown as FileSystemFileHandle;

    const badItem = {
      kind: 'file',
      getAsFileSystemHandle: vi.fn(async () => {
        throw new Error('permission denied');
      }),
    };
    const goodItem = {
      kind: 'file',
      getAsFileSystemHandle: vi.fn(async () => goodHandle),
    };

    const dt = {
      items: [badItem, goodItem],
      files: [],
    } as unknown as DataTransfer;

    const result = await ingestDataTransfer(dt);
    expect(result.directories).toHaveLength(0);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].name).toBe('ok.ome.tif');
  });
});

describe('errors & UNSUPPORTED_VENDOR_FORMATS', () => {
  it('provides actionable conversion hints for proprietary formats', () => {
    expect(Object.keys(UNSUPPORTED_VENDOR_FORMATS).sort()).toEqual([
      '.czi',
      '.isyntax',
      '.lif',
      '.nd2',
      '.vsi',
    ]);
    expect(UNSUPPORTED_VENDOR_FORMATS['.czi'].conversionHint).toContain('bioformats2raw');
    expect(UNSUPPORTED_VENDOR_FORMATS['.isyntax'].conversionHint).toContain('OME-TIFF');
  });

  it('constructs SlideLoadError with code, userMessage, hint, and cause', () => {
    const rootCause = new Error('bad header');
    const code: SlideErrorCode = 'CORRUPT_HEADER';
    const err = new SlideLoadError(code, 'Could not parse TIFF header', {
      hint: 'Check that the file is not truncated.',
      cause: rootCause,
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SlideLoadError);
    expect(err.name).toBe('SlideLoadError');
    expect(err.code).toBe('CORRUPT_HEADER');
    expect(err.userMessage).toBe('Could not parse TIFF header');
    expect(err.message).toBe('Could not parse TIFF header');
    expect(err.hint).toBe('Check that the file is not truncated.');
    expect(err.cause).toBe(rootCause);
  });
});
