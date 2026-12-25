import { describe, expect, it } from 'vitest';
import {
  MAGIC_SDBD,
  MAGIC_SDSP,
  MAGIC_SDTR,
  decodeBoundariesBinary,
  decodeSpotsBinary,
  decodeTranscriptsBinary,
} from '../../src/bridge/binaryProtocol';
import { SlideLoadError } from '../../src/core/errors';

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function buildSdtr(opts: {
  magic?: string;
  version?: number;
  flags?: number;
  returnedCount?: number;
  totalInViewport: number;
  x: number[];
  y: number[];
  geneIdx: number[];
}): ArrayBuffer {
  const n = opts.x.length;
  const buf = new ArrayBuffer(16 + n * 10);
  const view = new DataView(buf);
  writeAscii(view, 0, opts.magic ?? MAGIC_SDTR);
  view.setUint16(4, opts.version ?? 1, true);
  view.setUint16(6, opts.flags ?? 0, true);
  view.setUint32(8, opts.returnedCount ?? n, true);
  view.setUint32(12, opts.totalInViewport, true);

  let off = 16;
  for (let i = 0; i < n; i++) {
    view.setFloat32(off + i * 4, opts.x[i], true);
  }
  off += n * 4;
  for (let i = 0; i < n; i++) {
    view.setFloat32(off + i * 4, opts.y[i], true);
  }
  off += n * 4;
  for (let i = 0; i < n; i++) {
    view.setUint16(off + i * 2, opts.geneIdx[i], true);
  }
  return buf;
}

function buildSdbd(opts: {
  magic?: string;
  version?: number;
  flags?: number;
  polygonCount?: number;
  vertexCount?: number;
  offsets: number[];
  xy: number[];
}): ArrayBuffer {
  const polygonCount = opts.polygonCount ?? opts.offsets.length - 1;
  const vertexCount = opts.vertexCount ?? opts.xy.length / 2;
  const buf = new ArrayBuffer(16 + opts.offsets.length * 4 + opts.xy.length * 4);
  const view = new DataView(buf);
  writeAscii(view, 0, opts.magic ?? MAGIC_SDBD);
  view.setUint16(4, opts.version ?? 1, true);
  view.setUint16(6, opts.flags ?? 0, true);
  view.setUint32(8, polygonCount, true);
  view.setUint32(12, vertexCount, true);

  let off = 16;
  for (let i = 0; i < opts.offsets.length; i++) {
    view.setUint32(off + i * 4, opts.offsets[i], true);
  }
  off += opts.offsets.length * 4;
  for (let i = 0; i < opts.xy.length; i++) {
    view.setFloat32(off + i * 4, opts.xy[i], true);
  }
  return buf;
}

function buildSdsp(opts: {
  magic?: string;
  version?: number;
  flags?: number;
  returnedCount?: number;
  totalInViewport: number;
  spotRadiusPx: number;
  x: number[];
  y: number[];
  inTissue: number[];
}): ArrayBuffer {
  const n = opts.x.length;
  const buf = new ArrayBuffer(20 + n * 9);
  const view = new DataView(buf);
  writeAscii(view, 0, opts.magic ?? MAGIC_SDSP);
  view.setUint16(4, opts.version ?? 1, true);
  view.setUint16(6, opts.flags ?? 0, true);
  view.setUint32(8, opts.returnedCount ?? n, true);
  view.setUint32(12, opts.totalInViewport, true);
  view.setFloat32(16, opts.spotRadiusPx, true);

  let off = 20;
  for (let i = 0; i < n; i++) {
    view.setFloat32(off + i * 4, opts.x[i], true);
  }
  off += n * 4;
  for (let i = 0; i < n; i++) {
    view.setFloat32(off + i * 4, opts.y[i], true);
  }
  off += n * 4;
  for (let i = 0; i < n; i++) {
    view.setUint8(off + i, opts.inTissue[i]);
  }
  return buf;
}

function expectDecodeFailed(fn: () => unknown): void {
  try {
    fn();
    expect.unreachable('Expected SlideLoadError(DECODE_FAILED)');
  } catch (err) {
    expect(err).toBeInstanceOf(SlideLoadError);
    expect((err as SlideLoadError).code).toBe('DECODE_FAILED');
  }
}

describe('binaryProtocol', () => {
  describe('SDTR (transcripts)', () => {
    it('decodes a valid little-endian SDTR buffer with subsampled flag', () => {
      const buf = buildSdtr({
        flags: 1,
        totalInViewport: 12000,
        x: [12.5, 250.25, 1024.0],
        y: [33.75, 500.5, 2048.125],
        geneIdx: [0, 300, 65535],
      });

      const decoded = decodeTranscriptsBinary(buf);
      expect(decoded.returnedCount).toBe(3);
      expect(decoded.totalInViewport).toBe(12000);
      expect(decoded.subsampled).toBe(true);
      expect(decoded.x).toBeInstanceOf(Float32Array);
      expect(decoded.y).toBeInstanceOf(Float32Array);
      expect(decoded.geneIdx).toBeInstanceOf(Uint16Array);
      expect(Array.from(decoded.x)).toEqual([12.5, 250.25, 1024.0]);
      expect(Array.from(decoded.y)).toEqual([33.75, 500.5, 2048.125]);
      expect(Array.from(decoded.geneIdx)).toEqual([0, 300, 65535]);
    });

    it('decodes an empty 0-element SDTR buffer cleanly', () => {
      const buf = buildSdtr({
        flags: 0,
        totalInViewport: 0,
        x: [],
        y: [],
        geneIdx: [],
      });
      expect(buf.byteLength).toBe(16);

      const decoded = decodeTranscriptsBinary(buf);
      expect(decoded.returnedCount).toBe(0);
      expect(decoded.totalInViewport).toBe(0);
      expect(decoded.subsampled).toBe(false);
      expect(decoded.x.length).toBe(0);
      expect(decoded.y.length).toBe(0);
      expect(decoded.geneIdx.length).toBe(0);
    });

    it('rejects short header, bad magic, wrong version, total < returned, and truncated/extra payload', () => {
      expectDecodeFailed(() => decodeTranscriptsBinary(new ArrayBuffer(12)));
      expectDecodeFailed(() =>
        decodeTranscriptsBinary(
          buildSdtr({ magic: 'NOPE', totalInViewport: 1, x: [1], y: [2], geneIdx: [3] })
        )
      );
      expectDecodeFailed(() =>
        decodeTranscriptsBinary(
          buildSdtr({ version: 2, totalInViewport: 1, x: [1], y: [2], geneIdx: [3] })
        )
      );
      expectDecodeFailed(() =>
        decodeTranscriptsBinary(
          buildSdtr({ totalInViewport: 0, x: [1], y: [2], geneIdx: [3] })
        )
      );
      const valid = buildSdtr({ totalInViewport: 2, x: [1, 2], y: [3, 4], geneIdx: [0, 1] });
      expectDecodeFailed(() => decodeTranscriptsBinary(valid.slice(0, valid.byteLength - 1)));
      const extended = new Uint8Array(valid.byteLength + 1);
      extended.set(new Uint8Array(valid), 0);
      expectDecodeFailed(() => decodeTranscriptsBinary(extended.buffer));
    });
  });

  describe('SDBD (boundaries)', () => {
    it('decodes multi-polygon SDBD buffers with truncated flag', () => {
      const buf = buildSdbd({
        flags: 1,
        offsets: [0, 3, 7],
        xy: [
          1, 2, 3, 4, 5, 6,
          10, 20, 30, 40, 50, 60, 70, 80,
        ],
      });

      const decoded = decodeBoundariesBinary(buf);
      expect(decoded.polygonCount).toBe(2);
      expect(decoded.vertexCount).toBe(7);
      expect(decoded.truncated).toBe(true);
      expect(decoded.offsets).toBeInstanceOf(Uint32Array);
      expect(decoded.xy).toBeInstanceOf(Float32Array);
      expect(Array.from(decoded.offsets)).toEqual([0, 3, 7]);
      expect(Array.from(decoded.xy)).toEqual([1, 2, 3, 4, 5, 6, 10, 20, 30, 40, 50, 60, 70, 80]);
    });

    it('decodes empty 0-polygon SDBD buffer cleanly', () => {
      const buf = buildSdbd({
        flags: 0,
        offsets: [0],
        xy: [],
      });
      expect(buf.byteLength).toBe(20);

      const decoded = decodeBoundariesBinary(buf);
      expect(decoded.polygonCount).toBe(0);
      expect(decoded.vertexCount).toBe(0);
      expect(decoded.truncated).toBe(false);
      expect(Array.from(decoded.offsets)).toEqual([0]);
      expect(decoded.xy.length).toBe(0);
    });

    it('rejects bad magic, wrong version, truncated bytes, bad offsets[0], bad offsets[P], and non-monotonic offsets', () => {
      expectDecodeFailed(() => decodeBoundariesBinary(new ArrayBuffer(15)));
      expectDecodeFailed(() =>
        decodeBoundariesBinary(buildSdbd({ magic: 'SDTR', offsets: [0], xy: [] }))
      );
      expectDecodeFailed(() =>
        decodeBoundariesBinary(buildSdbd({ version: 0, offsets: [0], xy: [] }))
      );
      const valid = buildSdbd({ offsets: [0, 2], xy: [1, 2, 3, 4] });
      expectDecodeFailed(() => decodeBoundariesBinary(valid.slice(0, valid.byteLength - 4)));
      expectDecodeFailed(() =>
        decodeBoundariesBinary(
          buildSdbd({ polygonCount: 1, vertexCount: 2, offsets: [1, 2], xy: [1, 2, 3, 4] })
        )
      );
      expectDecodeFailed(() =>
        decodeBoundariesBinary(
          buildSdbd({ polygonCount: 1, vertexCount: 2, offsets: [0, 1], xy: [1, 2, 3, 4] })
        )
      );
      expectDecodeFailed(() =>
        decodeBoundariesBinary(
          buildSdbd({
            polygonCount: 3,
            vertexCount: 5,
            offsets: [0, 4, 3, 5],
            xy: [0, 0, 1, 0, 1, 1, 0, 1, 2, 2],
          })
        )
      );
    });
  });

  describe('SDSP (spots)', () => {
    it('decodes Visium HD square-bin SDSP buffer with subsampled and isSquareBin flags', () => {
      const buf = buildSdsp({
        flags: 0b11,
        totalInViewport: 50000,
        spotRadiusPx: 8.5,
        x: [100.0, 200.5, 300.25],
        y: [400.0, 500.5, 600.75],
        inTissue: [1, 0, 1],
      });

      const decoded = decodeSpotsBinary(buf);
      expect(decoded.returnedCount).toBe(3);
      expect(decoded.totalInViewport).toBe(50000);
      expect(decoded.subsampled).toBe(true);
      expect(decoded.isSquareBin).toBe(true);
      expect(decoded.spotRadiusPx).toBe(8.5);
      expect(decoded.x).toBeInstanceOf(Float32Array);
      expect(decoded.y).toBeInstanceOf(Float32Array);
      expect(decoded.inTissue).toBeInstanceOf(Uint8Array);
      expect(Array.from(decoded.x)).toEqual([100.0, 200.5, 300.25]);
      expect(Array.from(decoded.y)).toEqual([400.0, 500.5, 600.75]);
      expect(Array.from(decoded.inTissue)).toEqual([1, 0, 1]);
    });

    it('decodes empty 0-element SDSP buffer cleanly with spotRadiusPx = 0', () => {
      const buf = buildSdsp({
        flags: 0b10,
        totalInViewport: 0,
        spotRadiusPx: 0,
        x: [],
        y: [],
        inTissue: [],
      });
      expect(buf.byteLength).toBe(20);

      const decoded = decodeSpotsBinary(buf);
      expect(decoded.returnedCount).toBe(0);
      expect(decoded.totalInViewport).toBe(0);
      expect(decoded.subsampled).toBe(false);
      expect(decoded.isSquareBin).toBe(true);
      expect(decoded.spotRadiusPx).toBe(0);
      expect(decoded.x.length).toBe(0);
      expect(decoded.y.length).toBe(0);
      expect(decoded.inTissue.length).toBe(0);
    });

    it('rejects short header, bad magic, wrong version, invalid radius, total < returned, and wrong byte length', () => {
      expectDecodeFailed(() => decodeSpotsBinary(new ArrayBuffer(19)));
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ magic: 'XXXX', totalInViewport: 0, spotRadiusPx: 0, x: [], y: [], inTissue: [] })
        )
      );
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ version: 3, totalInViewport: 0, spotRadiusPx: 0, x: [], y: [], inTissue: [] })
        )
      );
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ totalInViewport: 1, spotRadiusPx: -1, x: [1], y: [2], inTissue: [1] })
        )
      );
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ totalInViewport: 1, spotRadiusPx: Number.NaN, x: [1], y: [2], inTissue: [1] })
        )
      );
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ totalInViewport: 1, spotRadiusPx: Number.POSITIVE_INFINITY, x: [1], y: [2], inTissue: [1] })
        )
      );
      expectDecodeFailed(() =>
        decodeSpotsBinary(
          buildSdsp({ totalInViewport: 0, spotRadiusPx: 4, x: [1], y: [2], inTissue: [1] })
        )
      );
      const valid = buildSdsp({
        totalInViewport: 1,
        spotRadiusPx: 4,
        x: [1],
        y: [2],
        inTissue: [1],
      });
      expectDecodeFailed(() => decodeSpotsBinary(valid.slice(0, valid.byteLength - 1)));
    });
  });
});
