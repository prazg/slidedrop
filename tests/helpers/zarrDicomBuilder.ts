import { createVirtualDirectoryFromFiles, createVirtualFile } from '../../src/core/vfs';
import type { VirtualDirectory, VirtualFile } from '../../src/core/types';

function encodeJson(obj: unknown): Uint8Array<ArrayBuffer> {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
  copy.set(raw);
  return copy;
}

function makeFile(name: string, relPath: string, bytes: Uint8Array<ArrayBuffer>): VirtualFile {
  const file = new File([bytes], name, { type: 'application/octet-stream' });
  return createVirtualFile(file, relPath);
}

function toUint16ChunkBytes(
  tSize: number,
  cSize: number,
  zSize: number,
  ySize: number,
  xSize: number,
  tIdx: number,
  cIdx: number,
  zIdx: number,
  yStart: number,
  yLen: number,
  xStart: number,
  xLen: number,
  levelIndex: number
): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(yLen * xLen * 2);
  const view = new DataView(buffer);
  let ptr = 0;
  for (let ly = 0; ly < yLen; ly++) {
    const y = yStart + ly;
    for (let lx = 0; lx < xLen; lx++) {
      const x = xStart + lx;
      // Deterministic unique value per (level, t, c, z, y, x)
      const val =
        y < ySize && x < xSize && tIdx < tSize && cIdx < cSize && zIdx < zSize
          ? (levelIndex * 10000 + tIdx * 5000 + cIdx * 1000 + zIdx * 200 + y * 5 + x) & 0xffff
          : 0;
      view.setUint16(ptr, val, true);
      ptr += 2;
    }
  }
  return new Uint8Array(buffer);
}

export interface TestZarrOptions {
  rootName?: string;
  nestedSeries?: string;
  v3?: boolean;
  compressor?: 'none' | 'gzip' | 'zstd';
}

export function buildOmeZarrV04Directory(options: TestZarrOptions = {}): VirtualDirectory {
  const rootName = options.rootName ?? 'sample.ome.zarr';
  const prefix = options.nestedSeries ? `${rootName}/${options.nestedSeries}` : rootName;
  const files: VirtualFile[] = [];

  if (options.nestedSeries) {
    files.push(makeFile('.zgroup', `${rootName}/.zgroup`, encodeJson({ zarr_format: 2 })));
    files.push(
      makeFile('.zattrs', `${rootName}/.zattrs`, encodeJson({ 'bioformats2raw.layout': 3 }))
    );
  }

  const multiscales = [
    {
      version: '0.4',
      name: 'sample',
      axes: [
        { name: 't', type: 'time' },
        { name: 'c', type: 'channel' },
        { name: 'z', type: 'space', unit: 'micrometer' },
        { name: 'y', type: 'space', unit: 'micrometer' },
        { name: 'x', type: 'space', unit: 'micrometer' },
      ],
      datasets: [
        {
          path: '0',
          coordinateTransformations: [{ type: 'scale', scale: [1, 1, 0.5, 0.25, 0.25] }],
        },
        {
          path: '1',
          coordinateTransformations: [{ type: 'scale', scale: [1, 1, 0.5, 0.5, 0.5] }],
        },
      ],
    },
  ];

  const omero = {
    channels: [
      { label: 'DAPI', color: '3B82F6', window: { start: 100, end: 2500, min: 0, max: 65535 } },
      { label: 'FITC', color: '22C55E', window: { start: 200, end: 4000, min: 0, max: 65535 } },
      { label: 'Cy5', color: 'F43F5E', window: { start: 150, end: 5000, min: 0, max: 65535 } },
    ],
  };

  files.push(makeFile('.zgroup', `${prefix}/.zgroup`, encodeJson({ zarr_format: 2 })));
  files.push(makeFile('.zattrs', `${prefix}/.zattrs`, encodeJson({ multiscales, omero })));

  // Level 0: shape [1, 3, 2, 16, 20], chunks [1, 1, 1, 8, 10]
  // Level 1: shape [1, 3, 2, 8, 10], chunks [1, 1, 1, 8, 10]
  const levels = [
    { path: '0', shape: [1, 3, 2, 16, 20], chunks: [1, 1, 1, 8, 10] },
    { path: '1', shape: [1, 3, 2, 8, 10], chunks: [1, 1, 1, 8, 10] },
  ];

  levels.forEach((lvl, levelIndex) => {
    const [tSize, cSize, zSize, ySize, xSize] = lvl.shape;
    const [, , , cy, cx] = lvl.chunks;

    files.push(
      makeFile(
        '.zarray',
        `${prefix}/${lvl.path}/.zarray`,
        encodeJson({
          zarr_format: 2,
          shape: lvl.shape,
          chunks: lvl.chunks,
          dtype: '<u2',
          compressor: null,
          fill_value: 0,
          order: 'C',
          filters: null,
          dimension_separator: '.',
        })
      )
    );

    const yChunks = Math.ceil(ySize / cy);
    const xChunks = Math.ceil(xSize / cx);
    for (let t = 0; t < tSize; t++) {
      for (let c = 0; c < cSize; c++) {
        for (let z = 0; z < zSize; z++) {
          for (let ry = 0; ry < yChunks; ry++) {
            for (let rx = 0; rx < xChunks; rx++) {
              const key = `${t}.${c}.${z}.${ry}.${rx}`;
              const bytes = toUint16ChunkBytes(
                tSize,
                cSize,
                zSize,
                ySize,
                xSize,
                t,
                c,
                z,
                ry * cy,
                cy,
                rx * cx,
                cx,
                levelIndex
              );
              files.push(makeFile(key, `${prefix}/${lvl.path}/${key}`, bytes));
            }
          }
        }
      }
    }
  });

  return createVirtualDirectoryFromFiles(rootName, files);
}

export function buildOmeZarrV05Directory(rootName = 'v05.ome.zarr'): VirtualDirectory {
  const files: VirtualFile[] = [];

  files.push(
    makeFile(
      'zarr.json',
      `${rootName}/zarr.json`,
      encodeJson({
        zarr_format: 3,
        node_type: 'group',
        attributes: {
          ome: {
            version: '0.5',
            multiscales: [
              {
                name: 'v05-sample',
                axes: [
                  { name: 'c', type: 'channel' },
                  { name: 'y', type: 'space', unit: 'nanometer' },
                  { name: 'x', type: 'space', unit: 'nanometer' },
                ],
                datasets: [
                  {
                    path: '0',
                    coordinateTransformations: [{ type: 'scale', scale: [1, 500, 500] }],
                  },
                ],
              },
            ],
            omero: {
              channels: [
                { label: 'Nuclei', color: '00FFFF', window: { start: 0, end: 255 } },
                { label: 'Membrane', color: 'FF00FF', window: { start: 10, end: 200 } },
              ],
            },
          },
        },
      })
    )
  );

  files.push(
    makeFile(
      'zarr.json',
      `${rootName}/0/zarr.json`,
      encodeJson({
        zarr_format: 3,
        node_type: 'array',
        shape: [2, 8, 8],
        dimension_names: ['c', 'y', 'x'],
        data_type: 'uint8',
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 8, 8] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 0,
        attributes: {},
      })
    )
  );

  for (let c = 0; c < 2; c++) {
    const buf = new ArrayBuffer(64);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < 64; i++) {
      bytes[i] = (c * 100 + i) & 0xff;
    }
    files.push(makeFile('0', `${rootName}/0/c/${c}/0/0`, bytes));
  }

  return createVirtualDirectoryFromFiles(rootName, files);
}

/**
 * Helper to write Explicit VR Little Endian DICOM elements.
 */
class DicomWriter {
  private chunks: Uint8Array[] = [];
  private total = 0;

  pushBytes(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.total += bytes.byteLength;
  }

  get length(): number {
    return this.total;
  }

  writeStringElement(group: number, element: number, vr: string, value: string): void {
    const padChar = vr === 'UI' ? '\0' : ' ';
    let str = value;
    if (str.length % 2 !== 0) str += padChar;
    const enc = new TextEncoder().encode(str);
    const isLong = vr === 'OB' || vr === 'OW' || vr === 'SQ' || vr === 'UN' || vr === 'UT';
    const headerLen = isLong ? 12 : 8;
    const buf = new ArrayBuffer(headerLen + enc.byteLength);
    const view = new DataView(buf);
    view.setUint16(0, group, true);
    view.setUint16(2, element, true);
    view.setUint8(4, vr.charCodeAt(0));
    view.setUint8(5, vr.charCodeAt(1));
    if (isLong) {
      view.setUint16(6, 0, true);
      view.setUint32(8, enc.byteLength, true);
    } else {
      view.setUint16(6, enc.byteLength, true);
    }
    new Uint8Array(buf, headerLen).set(enc);
    this.pushBytes(new Uint8Array(buf));
  }

  writeUint16Element(group: number, element: number, value: number): void {
    const buf = new ArrayBuffer(10);
    const view = new DataView(buf);
    view.setUint16(0, group, true);
    view.setUint16(2, element, true);
    view.setUint8(4, 'U'.charCodeAt(0));
    view.setUint8(5, 'S'.charCodeAt(0));
    view.setUint16(6, 2, true);
    view.setUint16(8, value, true);
    this.pushBytes(new Uint8Array(buf));
  }

  writeUint32Element(group: number, element: number, value: number): void {
    const buf = new ArrayBuffer(12);
    const view = new DataView(buf);
    view.setUint16(0, group, true);
    view.setUint16(2, element, true);
    view.setUint8(4, 'U'.charCodeAt(0));
    view.setUint8(5, 'L'.charCodeAt(0));
    view.setUint16(6, 4, true);
    view.setUint32(8, value, true);
    this.pushBytes(new Uint8Array(buf));
  }

  writeRawOBElement(group: number, element: number, payload: Uint8Array): void {
    const paddedLen = payload.byteLength % 2 === 0 ? payload.byteLength : payload.byteLength + 1;
    const buf = new ArrayBuffer(12 + paddedLen);
    const view = new DataView(buf);
    view.setUint16(0, group, true);
    view.setUint16(2, element, true);
    view.setUint8(4, 'O'.charCodeAt(0));
    view.setUint8(5, 'B'.charCodeAt(0));
    view.setUint16(6, 0, true);
    view.setUint32(8, paddedLen, true);
    new Uint8Array(buf, 12).set(payload);
    this.pushBytes(new Uint8Array(buf));
  }

  toBytes(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(this.total));
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}

export interface MinimalDicomWsiOptions {
  totalWidth?: number;
  totalHeight?: number;
  tileWidth?: number;
  tileHeight?: number;
  imageType?: string;
  pixelSpacingMm?: [number, number];
  frameFillFn?: (frameIdx: number, x: number, y: number) => [number, number, number];
}

export function buildMinimalDicomWsiBuffer(
  options: MinimalDicomWsiOptions = {}
): Uint8Array<ArrayBuffer> {
  const tileWidth = options.tileWidth ?? 8;
  const tileHeight = options.tileHeight ?? 8;
  const totalWidth = options.totalWidth ?? 16;
  const totalHeight = options.totalHeight ?? 8;
  const cols = Math.ceil(totalWidth / tileWidth);
  const rows = Math.ceil(totalHeight / tileHeight);
  const numFrames = cols * rows;
  const imageType = options.imageType ?? 'ORIGINAL\\PRIMARY\\VOLUME\\NONE';
  const [rowSp, colSp] = options.pixelSpacingMm ?? [0.0005, 0.00025];

  // Meta information group 0002
  const meta = new DicomWriter();
  meta.writeStringElement(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'); // Explicit VR LE
  const metaBytes = meta.toBytes();

  const file = new DicomWriter();
  // 128-byte preamble + 'DICM'
  const preamble = new Uint8Array(132);
  preamble[128] = 'D'.charCodeAt(0);
  preamble[129] = 'I'.charCodeAt(0);
  preamble[130] = 'C'.charCodeAt(0);
  preamble[131] = 'M'.charCodeAt(0);
  file.pushBytes(preamble);

  file.writeUint32Element(0x0002, 0x0000, metaBytes.byteLength);
  file.pushBytes(metaBytes);

  // Dataset elements (sorted by ascending tag!)
  file.writeStringElement(0x0008, 0x0008, 'CS', imageType);
  file.writeStringElement(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.77.1.6');
  file.writeStringElement(0x0008, 0x0060, 'CS', 'SM');
  file.writeStringElement(0x0020, 0x9311, 'CS', 'TILED_FULL');
  file.writeUint16Element(0x0028, 0x0002, 3); // SamplesPerPixel
  file.writeStringElement(0x0028, 0x0004, 'CS', 'RGB');
  file.writeUint16Element(0x0028, 0x0006, 0); // PlanarConfiguration = interleaved
  file.writeStringElement(0x0028, 0x0008, 'IS', String(numFrames));
  file.writeUint16Element(0x0028, 0x0010, tileHeight); // Rows
  file.writeUint16Element(0x0028, 0x0011, tileWidth); // Columns
  file.writeStringElement(0x0028, 0x0030, 'DS', `${rowSp}\\${colSp}`);
  file.writeUint16Element(0x0028, 0x0100, 8); // BitsAllocated
  file.writeUint16Element(0x0028, 0x0101, 8); // BitsStored
  file.writeUint16Element(0x0028, 0x0102, 7); // HighBit
  file.writeUint16Element(0x0028, 0x0103, 0); // PixelRepresentation
  file.writeUint32Element(0x0048, 0x0006, totalWidth); // TotalPixelMatrixColumns
  file.writeUint32Element(0x0048, 0x0007, totalHeight); // TotalPixelMatrixRows

  const frameByteLen = tileWidth * tileHeight * 3;
  const pixelBytes = new Uint8Array(numFrames * frameByteLen);
  const fill =
    options.frameFillFn ??
    ((frameIdx, x, y) => [frameIdx * 40 + x * 4, y * 10, 120 + frameIdx * 20]);

  for (let f = 0; f < numFrames; f++) {
    let ptr = f * frameByteLen;
    for (let y = 0; y < tileHeight; y++) {
      for (let x = 0; x < tileWidth; x++) {
        const [r, g, b] = fill(f, x, y);
        pixelBytes[ptr++] = r & 0xff;
        pixelBytes[ptr++] = g & 0xff;
        pixelBytes[ptr++] = b & 0xff;
      }
    }
  }

  file.writeRawOBElement(0x7fe0, 0x0010, pixelBytes);
  return file.toBytes();
}
