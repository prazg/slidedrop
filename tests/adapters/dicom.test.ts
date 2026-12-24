import { describe, expect, it, vi } from 'vitest';
import {
  DICOM_WSI_SOP_CLASS,
  DicomWsiAdapter,
  DicomWsiSlideSource,
  MAX_JS_DICOM_BYTES,
} from '../../src/adapters/dicom/DicomWsiSlideSource';
import { SlideLoadError } from '../../src/core/errors';
import { createVirtualFile } from '../../src/core/vfs';
import type { DatasetEntry, VirtualFile } from '../../src/core/types';
import { buildMinimalDicomWsiBuffer } from '../helpers/zarrDicomBuilder';

describe('DicomWsiAdapter', () => {
  it('exports expected constants and adapter metadata', () => {
    expect(MAX_JS_DICOM_BYTES).toBe(256 * 1024 * 1024);
    expect(DICOM_WSI_SOP_CLASS).toBe('1.2.840.10008.5.1.4.1.1.77.1.6');
    expect(DicomWsiAdapter.engine).toBe('dicom-wsi');
    expect(DicomWsiAdapter.priority).toBe(50);
  });

  it('Review Focus #2: rejects a 400 MB DICOM file after peeking <= 65536 bytes without calling getFile()', async () => {
    const header = new Uint8Array(65536);
    header[128] = 'D'.charCodeAt(0);
    header[129] = 'I'.charCodeAt(0);
    header[130] = 'C'.charCodeAt(0);
    header[131] = 'M'.charCodeAt(0);

    const sliceRanges: Array<[number, number]> = [];
    const sliceSpy = vi.fn(async (start: number, end: number) => {
      sliceRanges.push([start, end]);
      if (end > 65536) {
        throw new Error(`Must NOT read beyond 65536 bytes; attempted [${start}, ${end})`);
      }
      return header.slice(start, end).buffer;
    });
    const getFileSpy = vi.fn(async () => {
      throw new Error('getFile() must NEVER be called for oversized DICOM files');
    });

    const hugeFile: VirtualFile = {
      name: 'huge_slide.dcm',
      path: 'huge_slide.dcm',
      size: 400 * 1024 * 1024,
      slice: sliceSpy,
      getFile: getFileSpy,
    };

    const entry: DatasetEntry = {
      id: 'huge-dcm',
      label: 'huge_slide.dcm',
      kind: 'dicom-wsi',
      primaryFile: hugeFile,
      files: [hugeFile],
      priority: 50,
    };

    expect(await DicomWsiAdapter.canOpen(entry)).toBe(true);

    let caught: unknown;
    try {
      await DicomWsiAdapter.open(entry);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SlideLoadError);
    const slideErr = caught as SlideLoadError;
    expect(slideErr.code).toBe('COI_REQUIRED_FOR_LARGE_DICOM');
    expect(slideErr.hint).toMatch(/COOP\/COEP|OpenSlide/i);
    expect(getFileSpy).not.toHaveBeenCalled();
    expect(sliceRanges.length).toBeGreaterThan(0);
    for (const [, end] of sliceRanges) {
      expect(end).toBeLessThanOrEqual(65536);
    }
  });

  it('parses small multi-level + label DICOM WSI files, extracts MPP, and decodes RGB frames', async () => {
    const lvl0Bytes = buildMinimalDicomWsiBuffer({
      totalWidth: 16,
      totalHeight: 8,
      tileWidth: 8,
      tileHeight: 8,
      imageType: 'ORIGINAL\\PRIMARY\\VOLUME\\NONE',
      pixelSpacingMm: [0.0005, 0.00025],
    });
    const lvl1Bytes = buildMinimalDicomWsiBuffer({
      totalWidth: 8,
      totalHeight: 8,
      tileWidth: 8,
      tileHeight: 8,
      imageType: 'DERIVED\\PRIMARY\\VOLUME\\RESAMPLED',
      pixelSpacingMm: [0.001, 0.0005],
      frameFillFn: () => [10, 200, 30],
    });
    const labelBytes = buildMinimalDicomWsiBuffer({
      totalWidth: 8,
      totalHeight: 8,
      tileWidth: 8,
      tileHeight: 8,
      imageType: 'ORIGINAL\\PRIMARY\\LABEL\\NONE',
    });

    const vf0 = createVirtualFile(new File([lvl0Bytes], 'level0.dcm'), 'wsi/level0.dcm');
    const vf1 = createVirtualFile(new File([lvl1Bytes], 'level1.dcm'), 'wsi/level1.dcm');
    const vfLabel = createVirtualFile(new File([labelBytes], 'label.dcm'), 'wsi/label.dcm');

    const entry: DatasetEntry = {
      id: 'small-dcm',
      label: 'wsi',
      kind: 'dicom-wsi',
      primaryFile: vf0,
      files: [vf0, vf1, vfLabel],
      priority: 50,
    };

    expect(await DicomWsiAdapter.canOpen(entry)).toBe(true);
    const source = await DicomWsiAdapter.open(entry);
    expect(source).toBeInstanceOf(DicomWsiSlideSource);
    expect(source.metadata.width).toBe(16);
    expect(source.metadata.height).toBe(8);
    expect(source.metadata.levels).toHaveLength(2);
    expect(source.metadata.levels[0].width).toBe(16);
    expect(source.metadata.levels[1].width).toBe(8);
    expect(source.metadata.mppY).toBeCloseTo(0.5, 5);
    expect(source.metadata.mppX).toBeCloseTo(0.25, 5);
    expect(source.metadata.associatedImages.map((a) => a.name)).toContain('label');

    // Frame 1 at level 0 (col=1, row=0) -> RGB [40 + x*4, y*10, 140]
    const tile0 = await source.getTile({ level: 0, col: 1, row: 0 });
    expect(tile0.width).toBe(8);
    expect(tile0.height).toBe(8);
    expect(tile0.channels).toBe(3);
    expect(tile0.dtype).toBe('uint8');
    const d0 = tile0.data as Uint8Array;
    expect(Array.from(d0.slice(0, 3))).toEqual([40, 0, 140]);

    // Level 1 frame 0 -> [10, 200, 30]
    const tile1 = await source.getTile({ level: 1, col: 0, row: 0 });
    expect(Array.from((tile1.data as Uint8Array).slice(0, 3))).toEqual([10, 200, 30]);

    const thumb = await source.getThumbnail(16);
    expect(thumb).not.toBeNull();

    await source.close();
    // close() releases internal DICOM level/associated buffers cleanly
    expect(await source.getThumbnail(16)).toBeNull();
    expect(await source.getAssociatedImage!('label')).toBeNull();
    expect((source as unknown as { levels: unknown[] }).levels).toHaveLength(0);
    expect((source as unknown as { associated: Map<string, unknown> }).associated.size).toBe(0);
  });

  it('composites full extent in getThumbnail() when lowest DICOM pyramid level has multiple tiles', async () => {
    const bytes = buildMinimalDicomWsiBuffer({
      totalWidth: 16,
      totalHeight: 8,
      tileWidth: 8,
      tileHeight: 8,
      imageType: 'ORIGINAL\\PRIMARY\\VOLUME\\NONE',
      frameFillFn: (frameIdx) => (frameIdx === 0 ? [10, 20, 30] : [200, 100, 50]),
    });
    const vf = createVirtualFile(new File([bytes], 'tiled.dcm'), 'tiled.dcm');
    const source = await DicomWsiAdapter.open({
      id: 'multi-tile-dcm',
      label: 'tiled.dcm',
      kind: 'dicom-wsi',
      primaryFile: vf,
      files: [vf],
      priority: 50,
    });

    const thumb = await source.getThumbnail(16);
    expect(thumb).not.toBeNull();
    const t = thumb as { width: number; height: number; channels: number; data: Uint8Array };
    expect(t.width).toBe(16);
    expect(t.height).toBe(8);
    // Left half comes from tile (0,0) -> [10, 20, 30]
    expect(Array.from(t.data.slice(0, 3))).toEqual([10, 20, 30]);
    // Right half comes from tile (1,0) -> [200, 100, 50]
    const rightIdx = (0 * 16 + 12) * 3;
    expect(Array.from(t.data.slice(rightIdx, rightIdx + 3))).toEqual([200, 100, 50]);

    await source.close();
  });

  it('throws typed SlideLoadError DECODE_FAILED for non-JPEG encapsulated DICOM transfer syntax (JP2K)', async () => {
    const bytes = buildMinimalDicomWsiBuffer({
      totalWidth: 8,
      totalHeight: 8,
      tileWidth: 8,
      tileHeight: 8,
      transferSyntaxUid: '1.2.840.10008.1.2.4.90', // JPEG 2000 Lossless
      encapsulatedFrameBytes: new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]),
    });
    const vf = createVirtualFile(new File([bytes], 'jp2k.dcm'), 'jp2k.dcm');
    const source = await DicomWsiAdapter.open({
      id: 'jp2k-dcm',
      label: 'jp2k.dcm',
      kind: 'dicom-wsi',
      primaryFile: vf,
      files: [vf],
      priority: 50,
    });

    let caught: unknown;
    try {
      await source.getTile({ level: 0, col: 0, row: 0 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SlideLoadError);
    const slideErr = caught as SlideLoadError;
    expect(slideErr.code).toBe('DECODE_FAILED');
    expect(slideErr.message).toMatch(/JPEG 2000|1\.2\.840\.10008\.1\.2\.4\.90/);
    expect(slideErr.hint).toMatch(/COOP\/COEP|OpenSlide/i);

    await source.close();
  });

  it('detects DICM magic bytes even without .dcm extension', async () => {
    const bytes = buildMinimalDicomWsiBuffer();
    const vf = createVirtualFile(new File([bytes], 'IM0001'), 'IM0001');
    const entry: DatasetEntry = {
      id: 'magic-dcm',
      label: 'IM0001',
      kind: 'single-slide',
      primaryFile: vf,
      files: [vf],
      priority: 10,
    };
    expect(await DicomWsiAdapter.canOpen(entry)).toBe(true);
  });
});
