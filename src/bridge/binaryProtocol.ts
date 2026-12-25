import { SlideLoadError } from '../core/errors';
import type {
  DecodedBoundaries,
  DecodedSpots,
  DecodedTranscripts,
} from '../core/types';

export const MAGIC_SDTR = 'SDTR';
export const MAGIC_SDBD = 'SDBD';
export const MAGIC_SDSP = 'SDSP';

const WIRE_VERSION = 1;

const SDTR_HEADER_BYTES = 16;
const SDBD_HEADER_BYTES = 16;
const SDSP_HEADER_BYTES = 20;

const SDTR_FLAG_SUBSAMPLED = 1 << 0;
const SDBD_FLAG_TRUNCATED = 1 << 0;
const SDSP_FLAG_SUBSAMPLED = 1 << 0;
const SDSP_FLAG_SQUARE_BIN = 1 << 1;

const IS_LITTLE_ENDIAN = (() => {
  const probe = new Uint8Array(2);
  new Uint16Array(probe.buffer)[0] = 0x0102;
  return probe[0] === 0x02;
})();

function readMagic(view: DataView): string {
  return String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
}

function readFloat32ArrayLE(
  buffer: ArrayBuffer,
  view: DataView,
  byteOffset: number,
  count: number
): Float32Array {
  if (count === 0) {
    return new Float32Array(0);
  }
  if (IS_LITTLE_ENDIAN && byteOffset % 4 === 0) {
    return new Float32Array(buffer, byteOffset, count);
  }
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(byteOffset + i * 4, true);
  }
  return out;
}

function readUint16ArrayLE(
  buffer: ArrayBuffer,
  view: DataView,
  byteOffset: number,
  count: number
): Uint16Array {
  if (count === 0) {
    return new Uint16Array(0);
  }
  if (IS_LITTLE_ENDIAN && byteOffset % 2 === 0) {
    return new Uint16Array(buffer, byteOffset, count);
  }
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getUint16(byteOffset + i * 2, true);
  }
  return out;
}

function readUint32ArrayLE(
  buffer: ArrayBuffer,
  view: DataView,
  byteOffset: number,
  count: number
): Uint32Array {
  if (count === 0) {
    return new Uint32Array(0);
  }
  if (IS_LITTLE_ENDIAN && byteOffset % 4 === 0) {
    return new Uint32Array(buffer, byteOffset, count);
  }
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getUint32(byteOffset + i * 4, true);
  }
  return out;
}

export function decodeTranscriptsBinary(buffer: ArrayBuffer): DecodedTranscripts {
  if (buffer.byteLength < SDTR_HEADER_BYTES) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDTR buffer: shorter than ${SDTR_HEADER_BYTES}-byte header.`
    );
  }

  const view = new DataView(buffer);
  const magic = readMagic(view);
  if (magic !== MAGIC_SDTR) {
    throw new SlideLoadError('DECODE_FAILED', `Invalid SDTR magic: "${magic}".`);
  }

  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION) {
    throw new SlideLoadError('DECODE_FAILED', `Unsupported SDTR version: ${version}.`);
  }

  const flags = view.getUint16(6, true);
  const returnedCount = view.getUint32(8, true);
  const totalInViewport = view.getUint32(12, true);

  if (totalInViewport < returnedCount) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDTR header: totalInViewport (${totalInViewport}) < returnedCount (${returnedCount}).`
    );
  }

  const expectedSize = SDTR_HEADER_BYTES + returnedCount * 10;
  if (buffer.byteLength !== expectedSize) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDTR payload size: expected ${expectedSize} bytes, got ${buffer.byteLength}.`
    );
  }

  let offset = SDTR_HEADER_BYTES;
  const x = readFloat32ArrayLE(buffer, view, offset, returnedCount);
  offset += returnedCount * 4;
  const y = readFloat32ArrayLE(buffer, view, offset, returnedCount);
  offset += returnedCount * 4;
  const geneIdx = readUint16ArrayLE(buffer, view, offset, returnedCount);

  return {
    returnedCount,
    totalInViewport,
    subsampled: (flags & SDTR_FLAG_SUBSAMPLED) !== 0,
    x,
    y,
    geneIdx,
  };
}

export function decodeBoundariesBinary(buffer: ArrayBuffer): DecodedBoundaries {
  if (buffer.byteLength < SDBD_HEADER_BYTES) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDBD buffer: shorter than ${SDBD_HEADER_BYTES}-byte header.`
    );
  }

  const view = new DataView(buffer);
  const magic = readMagic(view);
  if (magic !== MAGIC_SDBD) {
    throw new SlideLoadError('DECODE_FAILED', `Invalid SDBD magic: "${magic}".`);
  }

  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION) {
    throw new SlideLoadError('DECODE_FAILED', `Unsupported SDBD version: ${version}.`);
  }

  const flags = view.getUint16(6, true);
  const polygonCount = view.getUint32(8, true);
  const vertexCount = view.getUint32(12, true);

  const offsetsLength = polygonCount + 1;
  const expectedSize = SDBD_HEADER_BYTES + offsetsLength * 4 + vertexCount * 8;
  if (buffer.byteLength !== expectedSize) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDBD payload size: expected ${expectedSize} bytes, got ${buffer.byteLength}.`
    );
  }

  let offset = SDBD_HEADER_BYTES;
  const offsets = readUint32ArrayLE(buffer, view, offset, offsetsLength);
  offset += offsetsLength * 4;
  const xy = readFloat32ArrayLE(buffer, view, offset, vertexCount * 2);

  if (offsets[0] !== 0) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDBD offsets: expected offsets[0] === 0, got ${offsets[0]}.`
    );
  }
  for (let i = 1; i < offsetsLength; i++) {
    if (offsets[i] < offsets[i - 1]) {
      throw new SlideLoadError(
        'DECODE_FAILED',
        `Invalid SDBD offsets: non-monotonic at index ${i} (${offsets[i]} < ${offsets[i - 1]}).`
      );
    }
  }
  if (offsets[polygonCount] !== vertexCount) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDBD offsets: expected offsets[${polygonCount}] === ${vertexCount}, got ${offsets[polygonCount]}.`
    );
  }

  return {
    polygonCount,
    vertexCount,
    truncated: (flags & SDBD_FLAG_TRUNCATED) !== 0,
    offsets,
    xy,
  };
}

export function decodeSpotsBinary(buffer: ArrayBuffer): DecodedSpots {
  if (buffer.byteLength < SDSP_HEADER_BYTES) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDSP buffer: shorter than ${SDSP_HEADER_BYTES}-byte header.`
    );
  }

  const view = new DataView(buffer);
  const magic = readMagic(view);
  if (magic !== MAGIC_SDSP) {
    throw new SlideLoadError('DECODE_FAILED', `Invalid SDSP magic: "${magic}".`);
  }

  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION) {
    throw new SlideLoadError('DECODE_FAILED', `Unsupported SDSP version: ${version}.`);
  }

  const flags = view.getUint16(6, true);
  const returnedCount = view.getUint32(8, true);
  const totalInViewport = view.getUint32(12, true);
  const spotRadiusPx = view.getFloat32(16, true);

  if (totalInViewport < returnedCount) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDSP header: totalInViewport (${totalInViewport}) < returnedCount (${returnedCount}).`
    );
  }
  if (!Number.isFinite(spotRadiusPx) || spotRadiusPx < 0) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDSP spotRadiusPx: ${spotRadiusPx}.`
    );
  }

  const expectedSize = SDSP_HEADER_BYTES + returnedCount * 9;
  if (buffer.byteLength !== expectedSize) {
    throw new SlideLoadError(
      'DECODE_FAILED',
      `Invalid SDSP payload size: expected ${expectedSize} bytes, got ${buffer.byteLength}.`
    );
  }

  let offset = SDSP_HEADER_BYTES;
  const x = readFloat32ArrayLE(buffer, view, offset, returnedCount);
  offset += returnedCount * 4;
  const y = readFloat32ArrayLE(buffer, view, offset, returnedCount);
  offset += returnedCount * 4;
  const inTissue = returnedCount === 0 ? new Uint8Array(0) : new Uint8Array(buffer, offset, returnedCount);

  return {
    returnedCount,
    totalInViewport,
    subsampled: (flags & SDSP_FLAG_SUBSAMPLED) !== 0,
    isSquareBin: (flags & SDSP_FLAG_SQUARE_BIN) !== 0,
    spotRadiusPx,
    x,
    y,
    inTissue,
  };
}
