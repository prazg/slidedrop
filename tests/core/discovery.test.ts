import { describe, expect, it, vi } from 'vitest';
import { discoverDatasets } from '../../src/core/discovery';
import { createVirtualDirectoryFromHandle, createVirtualFile } from '../../src/core/vfs';
import type { VirtualDirectory, VirtualFile } from '../../src/core/types';

const encoder = new TextEncoder();

function makeTextFile(path: string, content: string): VirtualFile {
  const bytes: Uint8Array<ArrayBuffer> = encoder.encode(content) as Uint8Array<ArrayBuffer>;
  const name = path.split('/').pop() ?? path;
  const file = new File([bytes], name, { type: 'application/octet-stream' });
  return createVirtualFile(file, path);
}

function makeBinaryFile(path: string, size = 16): VirtualFile {
  const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(size);
  const name = path.split('/').pop() ?? path;
  const file = new File([bytes], name, { type: 'application/octet-stream' });
  return createVirtualFile(file, path);
}

function makeGuardedReadFile(path: string, label: string): VirtualFile {
  const name = path.split('/').pop() ?? path;
  return {
    name,
    path,
    size: 1024,
    slice: vi.fn(async () => {
      throw new Error(`Must NEVER read contents of ${label}: ${path}`);
    }),
    getFile: vi.fn(async () => {
      throw new Error(`Must NEVER call getFile on ${label}: ${path}`);
    }),
  };
}

function makeLazyDir(
  name: string,
  fileMap: Record<string, string>
): { dir: VirtualDirectory; listFilesSpy: ReturnType<typeof vi.fn>; getFileSpy: ReturnType<typeof vi.fn> } {
  const valuesSpy = vi.fn(() => {
    throw new Error(`listFiles()/values() must NEVER be called on lazy OME-Zarr handle "${name}"`);
  });

  const makeSubDir = (prefix: string): FileSystemDirectoryHandle =>
    ({
      kind: 'directory',
      name: prefix.split('/').pop() || name,
      values: valuesSpy,
      entries: valuesSpy,
      getDirectoryHandle: async (child: string) => {
        const nextPrefix = prefix ? `${prefix}/${child}` : child;
        const hasAny = Object.keys(fileMap).some((k) => k.startsWith(`${nextPrefix}/`));
        if (!hasAny) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        return makeSubDir(nextPrefix);
      },
      getFileHandle: async (child: string) => {
        const fullKey = prefix ? `${prefix}/${child}` : child;
        if (!(fullKey in fileMap)) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        const bytes: Uint8Array<ArrayBuffer> = encoder.encode(
          fileMap[fullKey]
        ) as Uint8Array<ArrayBuffer>;
        const f = new File([bytes], child);
        return {
          kind: 'file',
          name: child,
          getFile: async () => f,
        } as unknown as FileSystemFileHandle;
      },
    }) as unknown as FileSystemDirectoryHandle;

  const baseDir = createVirtualDirectoryFromHandle(makeSubDir(''), name);
  const listFilesSpy = vi.fn(() => baseDir.listFiles());
  const getFileSpy = vi.fn((relPath: string) => baseDir.getFileByRelativePath(relPath));

  const dir: VirtualDirectory = {
    name: baseDir.name,
    path: baseDir.path,
    isLazyHandle: true,
    listFiles: listFilesSpy,
    getFileByRelativePath: getFileSpy,
  };

  return { dir, listFilesSpy, getFileSpy };
}

describe('discoverDatasets', () => {
  it('discovers Xenium run folders, sorts morphology_focus numerically, parses experiment.xenium, and never reads matrices', async () => {
    const expJson = JSON.stringify({
      pixel_size: 0.2125,
      run_name: 'Breast_Cancer_Rep1',
      panel_name: 'Xenium Human Breast Gene Expression',
    });

    const transcripts = makeGuardedReadFile('xenium_out/transcripts.parquet', 'parquet');
    const matrixH5 = makeGuardedReadFile('xenium_out/cell_feature_matrix.h5', 'h5');
    const zarrZip = makeGuardedReadFile('xenium_out/cell_feature_matrix.zarr.zip', 'zarr.zip');
    const cellsCsv = makeGuardedReadFile('xenium_out/cells.csv', 'csv');

    const result = await discoverDatasets({
      files: [
        makeTextFile('xenium_out/experiment.xenium', expJson),
        makeBinaryFile('xenium_out/morphology_focus/morphology_focus_0003.ome.tif'),
        makeBinaryFile('xenium_out/morphology_focus/morphology_focus_0000.ome.tif'),
        makeBinaryFile('xenium_out/morphology_focus/morphology_focus_0002.ome.tif'),
        makeBinaryFile('xenium_out/morphology_focus/morphology_focus_0001.ome.tif'),
        makeBinaryFile('xenium_out/morphology.ome.tif'),
        makeBinaryFile('xenium_out/he_aligned.ome.tif'),
        transcripts,
        matrixH5,
        zarrZip,
        cellsCsv,
      ],
      directories: [],
    });

    expect(result.unsupported).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.datasets.map((d) => [d.kind, d.priority])).toEqual([
      ['xenium-morphology-focus', 100],
      ['xenium-run', 90],
      ['single-slide', 75],
    ]);

    const focus = result.datasets[0];
    expect(focus.files.map((f) => f.name)).toEqual([
      'morphology_focus_0000.ome.tif',
      'morphology_focus_0001.ome.tif',
      'morphology_focus_0002.ome.tif',
      'morphology_focus_0003.ome.tif',
    ]);
    expect(focus.extraMetadata?.pixelSize).toBe('0.2125');
    expect(focus.extraMetadata?.run_name).toBe('Breast_Cancer_Rep1');
    expect(focus.extraMetadata?.panel_name).toBe('Xenium Human Breast Gene Expression');
    expect(focus.group).toBe('Breast_Cancer_Rep1');

    expect(result.datasets[1].primaryFile?.name).toBe('morphology.ome.tif');
    expect(result.datasets[2].primaryFile?.name).toBe('he_aligned.ome.tif');
    expect(result.datasets[2].group).toBe('Breast_Cancer_Rep1');

    expect(transcripts.slice).not.toHaveBeenCalled();
    expect(matrixH5.slice).not.toHaveBeenCalled();
    expect(zarrZip.slice).not.toHaveBeenCalled();
    expect(cellsCsv.slice).not.toHaveBeenCalled();
  });

  it('discovers Xenium folder via morphology.ome.tif + morphology_focus/ even without experiment.xenium', async () => {
    const result = await discoverDatasets({
      files: [
        makeBinaryFile('run2/morphology.ome.tif'),
        makeBinaryFile('run2/morphology_focus/morphology_focus_0001.ome.tiff'),
        makeBinaryFile('run2/morphology_focus/morphology_focus_0000.ome.tiff'),
        makeBinaryFile('run2/companion.svs'),
      ],
      directories: [],
    });

    expect(result.datasets.map((d) => [d.kind, d.priority])).toEqual([
      ['xenium-morphology-focus', 100],
      ['xenium-run', 90],
      ['single-slide', 75],
    ]);
    expect(result.datasets[0].files.map((f) => f.name)).toEqual([
      'morphology_focus_0000.ome.tiff',
      'morphology_focus_0001.ome.tiff',
    ]);
    expect(result.datasets[2].group).toBe('run2');
  });

  it('stitches standalone morphology_focus/ folder with index gaps and emits a non-fatal warning (Review Focus #4)', async () => {
    const result = await discoverDatasets({
      files: [
        makeBinaryFile('morphology_focus/morphology_focus_0002.ome.tif'),
        makeBinaryFile('morphology_focus/morphology_focus_0000.ome.tif'),
      ],
      directories: [],
    });

    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].kind).toBe('xenium-morphology-focus');
    expect(result.datasets[0].priority).toBe(100);
    expect(result.datasets[0].files.map((f) => f.name)).toEqual([
      'morphology_focus_0000.ome.tif',
      'morphology_focus_0002.ome.tif',
    ]);
    expect(result.warnings.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings.join(' ')).toMatch(/0001/);
  });

  it('discovers Visium / Visium HD folders and orders full-res, hires, and lowres with scalefactors', async () => {
    const scalefactors = JSON.stringify({
      tissue_hires_scalef: 0.08,
      tissue_lowres_scalef: 0.02,
      spot_diameter_fullres: 145.5,
      fiducial_diameter_fullres: 234.2,
    });

    const result = await discoverDatasets({
      files: [
        makeTextFile('visium_run/spatial/scalefactors_json.json', scalefactors),
        makeBinaryFile('visium_run/spatial/tissue_lowres_image.png'),
        makeBinaryFile('visium_run/spatial/tissue_hires_image.png'),
        makeBinaryFile('visium_run/CytAssist_FFPE_fullres.btf'),
        makeBinaryFile('visium_run/spatial/tissue_positions.parquet'),
      ],
      directories: [],
    });

    expect(result.datasets.map((d) => [d.kind, d.priority, d.primaryFile?.name])).toEqual([
      ['visium-run', 85, 'CytAssist_FFPE_fullres.btf'],
      ['visium-run', 70, 'tissue_hires_image.png'],
      ['visium-run', 60, 'tissue_lowres_image.png'],
    ]);

    for (const d of result.datasets) {
      expect(d.extraMetadata?.tissue_hires_scalef).toBe('0.08');
      expect(d.extraMetadata?.tissue_lowres_scalef).toBe('0.02');
      expect(d.extraMetadata?.spot_diameter_fullres).toBe('145.5');
      expect(d.extraMetadata?.fiducial_diameter_fullres).toBe('234.2');
      expect(d.extraMetadata?.calibrationSource).toBe('Visium scalefactors');
    }

    const expectedFullMpp = 55 / 145.5;
    expect(Number(result.datasets[0].extraMetadata?.mppX)).toBeCloseTo(expectedFullMpp, 6);
    expect(Number(result.datasets[0].extraMetadata?.mppY)).toBeCloseTo(expectedFullMpp, 6);
    expect(Number(result.datasets[1].extraMetadata?.mppX)).toBeCloseTo(expectedFullMpp / 0.08, 6);
    expect(Number(result.datasets[2].extraMetadata?.mppX)).toBeCloseTo(expectedFullMpp / 0.02, 6);
  });

  it('derives Visium HD mppX/mppY from microns_per_pixel and does not apply 55um spot rule when bin_size_um is set', async () => {
    const hdScalefactors = JSON.stringify({
      microns_per_pixel: 0.2738,
      bin_size_um: 8,
      spot_diameter_fullres: 29.2,
      tissue_hires_scalef: 0.1,
      tissue_lowres_scalef: 0.025,
    });

    const hdResult = await discoverDatasets({
      files: [
        makeTextFile('visium_hd/spatial/scalefactors_json.json', hdScalefactors),
        makeBinaryFile('visium_hd/spatial/tissue_lowres_image.png'),
        makeBinaryFile('visium_hd/spatial/tissue_hires_image.png'),
        makeBinaryFile('visium_hd/CytAssist_HD.btf'),
      ],
      directories: [],
    });

    expect(Number(hdResult.datasets[0].extraMetadata?.mppX)).toBeCloseTo(0.2738, 6);
    expect(Number(hdResult.datasets[0].extraMetadata?.mppY)).toBeCloseTo(0.2738, 6);
    expect(hdResult.datasets[0].extraMetadata?.calibrationSource).toBe('Visium scalefactors');
    expect(Number(hdResult.datasets[1].extraMetadata?.mppX)).toBeCloseTo(0.2738 / 0.1, 6);
    expect(Number(hdResult.datasets[2].extraMetadata?.mppX)).toBeCloseTo(0.2738 / 0.025, 6);

    const binOnlyScalefactors = JSON.stringify({
      bin_size_um: 8,
      spot_diameter_fullres: 29.2,
      tissue_hires_scalef: 0.1,
    });
    const binOnlyResult = await discoverDatasets({
      files: [
        makeTextFile('visium_bin/spatial/scalefactors_json.json', binOnlyScalefactors),
        makeBinaryFile('visium_bin/CytAssist_HD.btf'),
      ],
      directories: [],
    });
    expect(binOnlyResult.datasets[0].extraMetadata?.mppX).toBeUndefined();
  });

  it('warns on missing leading 0000 and handles huge focus index gaps without looping millions of times', async () => {
    const leadingMissing = await discoverDatasets({
      files: [
        makeBinaryFile('morphology_focus/morphology_focus_0002.ome.tif'),
        makeBinaryFile('morphology_focus/morphology_focus_0003.ome.tif'),
      ],
      directories: [],
    });
    expect(leadingMissing.warnings).toHaveLength(1);
    expect(leadingMissing.warnings[0]).toContain('0000');
    expect(leadingMissing.warnings[0]).toContain('0001');

    const hugeGap = await discoverDatasets({
      files: [
        makeBinaryFile('morphology_focus/morphology_focus_0000.ome.tif'),
        makeBinaryFile('morphology_focus/morphology_focus_9999999.ome.tif'),
      ],
      directories: [],
    });
    expect(hugeGap.warnings).toHaveLength(1);
    expect(hugeGap.warnings[0]).toMatch(/0000001–9999998/);
  });

  it('identifies lazy OME-Zarr v0.4 (.zattrs) handle without calling listFiles()', async () => {
    const { dir, listFilesSpy, getFileSpy } = makeLazyDir('sample.ome.zarr', {
      '.zattrs': JSON.stringify({ multiscales: [{ version: '0.4', datasets: [] }] }),
    });

    const result = await discoverDatasets({ files: [], directories: [dir] });

    expect(listFilesSpy).not.toHaveBeenCalled();
    expect(getFileSpy).toHaveBeenCalledWith('.zattrs');
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].kind).toBe('ome-zarr');
    expect(result.datasets[0].priority).toBe(95);
    expect(result.datasets[0].directory).toBe(dir);
  });

  it('identifies lazy Zarr v3 / NGFF v0.5 (zarr.json) handle without calling listFiles()', async () => {
    const { dir, listFilesSpy } = makeLazyDir('ngff_v5.zarr', {
      'zarr.json': JSON.stringify({
        zarr_format: 3,
        attributes: { ome: { multiscales: [{ version: '0.5', datasets: [] }] } },
      }),
    });

    const result = await discoverDatasets({ files: [], directories: [dir] });

    expect(listFilesSpy).not.toHaveBeenCalled();
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].kind).toBe('ome-zarr');
    expect(result.datasets[0].priority).toBe(95);
    expect(result.datasets[0].directory).toBe(dir);
  });

  it('identifies lazy bioformats2raw handle (OME/METADATA.ome.xml + 0/.zattrs) without calling listFiles()', async () => {
    const { dir, listFilesSpy } = makeLazyDir('converted.zarr', {
      'OME/METADATA.ome.xml': '<OME></OME>',
      '0/.zattrs': JSON.stringify({ multiscales: [{ version: '0.4', datasets: [] }] }),
    });

    const result = await discoverDatasets({ files: [], directories: [dir] });

    expect(listFilesSpy).not.toHaveBeenCalled();
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].kind).toBe('ome-zarr');
    expect(result.datasets[0].priority).toBe(95);
    expect(result.datasets[0].directory).toBe(dir);
  });

  it('warns when a non-lazy FileList OME-Zarr directory has more than 5,000 files', async () => {
    const files: VirtualFile[] = [
      makeTextFile(
        'big.ome.zarr/.zattrs',
        JSON.stringify({ multiscales: [{ version: '0.4', datasets: [] }] })
      ),
    ];
    for (let i = 0; i < 5000; i++) {
      files.push(makeBinaryFile(`big.ome.zarr/0/0/${i}`, 1));
    }

    const result = await discoverDatasets({ files, directories: [] });

    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0].kind).toBe('ome-zarr');
    expect(result.datasets[0].priority).toBe(95);
    expect(result.datasets[0].files).toHaveLength(5001);
    expect(result.warnings.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings.join(' ')).toMatch(/5,?000|FileList|Firefox|Safari/i);
  });

  it('groups MIRAX (.mrxs + sibling Slidedat.ini/Data*.dat), Hamamatsu VMS/VMU, and DICOM WSI folders', async () => {
    const result = await discoverDatasets({
      files: [
        makeBinaryFile('slides/case1.mrxs'),
        makeTextFile('slides/case1/Slidedat.ini', '[GENERAL]\n'),
        makeBinaryFile('slides/case1/Data0000.dat'),
        makeBinaryFile('hamamatsu/tumor.vms'),
        makeBinaryFile('hamamatsu/tumor_macro.jpg'),
        makeBinaryFile('hamamatsu/tumor.opt'),
        makeBinaryFile('dicom_case/img0001.dcm'),
        makeBinaryFile('dicom_case/img0002.dcm'),
      ],
      directories: [],
    });

    const mirax = result.datasets.find((d) => d.kind === 'mirax');
    expect(mirax).toBeDefined();
    expect(mirax?.priority).toBe(80);
    expect(mirax?.primaryFile?.name).toBe('case1.mrxs');
    expect(mirax?.files).toHaveLength(3);

    const vms = result.datasets.find((d) => d.kind === 'hamamatsu-vms');
    expect(vms).toBeDefined();
    expect(vms?.priority).toBe(80);
    expect(vms?.primaryFile?.name).toBe('tumor.vms');
    expect(vms?.files).toHaveLength(3);

    const dicom = result.datasets.find((d) => d.kind === 'dicom-wsi');
    expect(dicom).toBeDefined();
    expect(dicom?.priority).toBe(75);
    expect(dicom?.files).toHaveLength(2);
  });

  it('classifies single supported slides and reports unsupported vendor files without throwing', async () => {
    const result = await discoverDatasets({
      files: [
        makeBinaryFile('a.svs'),
        makeBinaryFile('b.ndpi'),
        makeBinaryFile('c.ome.tiff'),
        makeBinaryFile('d.qptiff'),
        makeBinaryFile('e.scn'),
        makeBinaryFile('f.bif'),
        makeBinaryFile('g.webp'),
        makeBinaryFile('vendor/scan.czi'),
        makeBinaryFile('vendor/philips.isyntax'),
        makeBinaryFile('vendor/olympus.vsi'),
        makeBinaryFile('vendor/leica.lif'),
        makeBinaryFile('vendor/nikon.nd2'),
        makeTextFile('notes.md', '# hello'),
        makeTextFile('meta.txt', 'ok'),
        makeBinaryFile('.DS_Store'),
        makeTextFile('table.tsv', 'a\tb'),
      ],
      directories: [],
    });

    expect(result.datasets.every((d) => d.kind === 'single-slide')).toBe(true);
    expect(result.datasets).toHaveLength(7);

    expect(result.unsupported.map((u) => u.extension).sort()).toEqual([
      '.czi',
      '.isyntax',
      '.lif',
      '.nd2',
      '.vsi',
    ]);
    for (const u of result.unsupported) {
      expect(u.formatName.length).toBeGreaterThan(0);
      expect(u.reason.length).toBeGreaterThan(0);
      expect(u.conversionHint.length).toBeGreaterThan(0);
    }
  });

  it('resolves .zattrs and chunk paths via getFileByRelativePath on nested non-lazy OME-Zarr drops', async () => {
    const zattrsFile = makeTextFile(
      'parent/sample.ome.zarr/.zattrs',
      JSON.stringify({ multiscales: [{ version: '0.4', datasets: [] }] })
    );
    const chunkFile = makeBinaryFile('parent/sample.ome.zarr/0/0/0', 8);

    const result = await discoverDatasets({
      files: [zattrsFile, chunkFile],
      directories: [],
    });

    expect(result.datasets).toHaveLength(1);
    const ds = result.datasets[0];
    expect(ds.kind).toBe('ome-zarr');
    expect(ds.directory).toBeDefined();
    expect(ds.directory?.name).toBe('sample.ome.zarr');
    expect(ds.directory?.path).toBe('parent/sample.ome.zarr');
    expect(await ds.directory?.getFileByRelativePath('.zattrs')).toBe(zattrsFile);
    expect(await ds.directory?.getFileByRelativePath('0/0/0')).toBe(chunkFile);
    expect(await ds.directory?.getFileByRelativePath('/0\\0/0')).toBe(chunkFile);
    expect(await ds.directory?.getFileByRelativePath('parent/sample.ome.zarr/.zattrs')).toBe(
      zattrsFile
    );
    expect(await ds.directory?.getFileByRelativePath('missing/chunk')).toBeUndefined();
  });

  it('does not steal nested Visium PNGs, Hamamatsu JPEGs, or QC plot PNGs during Xenium discovery', async () => {
    const result = await discoverDatasets({
      files: [
        makeTextFile(
          'bundle/experiment.xenium',
          JSON.stringify({ run_name: 'Xenium_Bundle', pixel_size: 0.2125 })
        ),
        makeBinaryFile('bundle/morphology.ome.tif'),
        makeBinaryFile('bundle/he_direct.ome.tif'),
        makeBinaryFile('bundle/qc_plots/summary_qc.png'),
        makeTextFile(
          'bundle/sub/spatial/scalefactors_json.json',
          JSON.stringify({ tissue_hires_scalef: 0.1 })
        ),
        makeBinaryFile('bundle/sub/spatial/tissue_hires_image.png'),
        makeBinaryFile('bundle/sub/spatial/tissue_lowres_image.png'),
        makeBinaryFile('bundle/hamamatsu/tumor.vms'),
        makeBinaryFile('bundle/hamamatsu/tumor_macro.jpg'),
      ],
      directories: [],
    });

    const directSlide = result.datasets.find((d) => d.primaryFile?.name === 'he_direct.ome.tif');
    expect(directSlide).toMatchObject({ kind: 'single-slide', priority: 75, group: 'Xenium_Bundle' });

    const visiumHires = result.datasets.find(
      (d) => d.primaryFile?.name === 'tissue_hires_image.png'
    );
    expect(visiumHires).toMatchObject({ kind: 'visium-run', priority: 70 });

    const visiumLowres = result.datasets.find(
      (d) => d.primaryFile?.name === 'tissue_lowres_image.png'
    );
    expect(visiumLowres).toMatchObject({ kind: 'visium-run', priority: 60 });

    const vms = result.datasets.find((d) => d.kind === 'hamamatsu-vms');
    expect(vms).toBeDefined();
    expect(vms?.files.map((f) => f.name).sort()).toEqual(['tumor.vms', 'tumor_macro.jpg']);

    const qcPlot = result.datasets.find((d) => d.primaryFile?.name === 'summary_qc.png');
    expect(qcPlot).toMatchObject({ kind: 'single-slide', priority: 50 });
    expect(qcPlot?.group).toBeUndefined();
  });
});
