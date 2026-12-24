const encoder = new TextEncoder();

export interface TiffIfdSpec {
  width: number;
  height: number;
  bitsPerSample?: number | number[];
  samplesPerPixel?: number;
  sampleFormat?: number | number[];
  photometric?: number;
  compression?: number;
  planarConfiguration?: number;
  newSubfileType?: number;
  imageDescription?: string;
  xResolution?: [number, number];
  yResolution?: [number, number];
  resolutionUnit?: number;
  tileWidth?: number;
  tileHeight?: number;
  tiles?: Uint8Array[];
  rowsPerStrip?: number;
  strips?: Uint8Array[];
  /** Explicit override for StripByteCounts (useful for header-only huge flat TIFF tests). */
  stripByteCountsOverride?: number[];
  /** Explicit override for StripOffsets (useful for header-only huge flat TIFF tests). */
  stripOffsetsOverride?: number[];
  subIfds?: TiffIfdSpec[];
}

interface RawEntry {
  tag: number;
  type: number; // TIFF field type
  count: number;
  valueBytes: Uint8Array;
}

const TIFF_ASCII = 2;
const TIFF_SHORT = 3;
const TIFF_LONG = 4;
const TIFF_RATIONAL = 5;
const TIFF_IFD = 13;

function u16Bytes(values: number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 2);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setUint16(i * 2, v, true));
  return new Uint8Array(buf);
}

function u32Bytes(values: number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setUint32(i * 4, v, true));
  return new Uint8Array(buf);
}

function rationalBytes(num: number, den: number): Uint8Array {
  return u32Bytes([num, den]);
}

function asciiBytes(text: string): Uint8Array {
  const encoded = encoder.encode(text);
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded, 0);
  out[encoded.length] = 0;
  return out;
}

class BinaryWriter {
  private chunks: Uint8Array[] = [];
  private offset = 0;

  get position(): number {
    return this.offset;
  }

  align2(): void {
    if (this.offset % 2 !== 0) {
      this.write(new Uint8Array([0]));
    }
  }

  align4(): void {
    const rem = this.offset % 4;
    if (rem !== 0) {
      this.write(new Uint8Array(4 - rem));
    }
  }

  reserve(byteLength: number): number {
    const pos = this.offset;
    this.chunks.push(new Uint8Array(byteLength));
    this.offset += byteLength;
    return pos;
  }

  write(data: Uint8Array): number {
    const pos = this.offset;
    this.chunks.push(data);
    this.offset += data.byteLength;
    return pos;
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    const buf = new ArrayBuffer(this.offset);
    const out = new Uint8Array(buf);
    let cursor = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return out;
  }
}

interface Patch {
  fileOffset: number;
  value: number;
}

/**
 * Builds a valid Little-Endian classic TIFF (`II*\0`) binary with sorted IFDs,
 * optional nested `SubIFDs`, tiled or stripped layouts, and ASCII metadata tags.
 */
export function buildTiff(topIfds: TiffIfdSpec[]): Uint8Array<ArrayBuffer> {
  const writer = new BinaryWriter();
  const patches: Patch[] = [];

  // 8-byte TIFF header: 'II', 42, firstIFDOffset (patched below)
  const header = new Uint8Array(8);
  header[0] = 0x49;
  header[1] = 0x49;
  header[2] = 0x2a;
  header[3] = 0x00;
  writer.write(header);

  const writeIfdChain = (ifds: TiffIfdSpec[], headPtrFileOffset: number): void => {
    let prevNextIfdPtrOffset = headPtrFileOffset;

    for (const spec of ifds) {
      writer.align4();
      const ifdStart = writer.position;
      patches.push({ fileOffset: prevNextIfdPtrOffset, value: ifdStart });

      const samplesPerPixel = spec.samplesPerPixel ?? 1;
      const bpsArr: number[] = Array.isArray(spec.bitsPerSample)
        ? spec.bitsPerSample
        : Array.from({ length: samplesPerPixel }, () =>
            typeof spec.bitsPerSample === 'number' ? spec.bitsPerSample : 8
          );
      const sampleFormatArr: number[] | undefined = Array.isArray(spec.sampleFormat)
        ? spec.sampleFormat
        : spec.sampleFormat !== undefined
          ? Array.from({ length: samplesPerPixel }, () => spec.sampleFormat as number)
          : undefined;

      const entries: RawEntry[] = [];

      if (spec.newSubfileType !== undefined) {
        entries.push({ tag: 254, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([spec.newSubfileType]) });
      }
      entries.push({ tag: 256, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([spec.width]) });
      entries.push({ tag: 257, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([spec.height]) });
      entries.push({ tag: 258, type: TIFF_SHORT, count: bpsArr.length, valueBytes: u16Bytes(bpsArr) });
      entries.push({ tag: 259, type: TIFF_SHORT, count: 1, valueBytes: u16Bytes([spec.compression ?? 1]) });
      entries.push({ tag: 262, type: TIFF_SHORT, count: 1, valueBytes: u16Bytes([spec.photometric ?? (samplesPerPixel >= 3 ? 2 : 1)]) });

      if (spec.imageDescription !== undefined) {
        const descBytes = asciiBytes(spec.imageDescription);
        entries.push({ tag: 270, type: TIFF_ASCII, count: descBytes.length, valueBytes: descBytes });
      }

      entries.push({ tag: 277, type: TIFF_SHORT, count: 1, valueBytes: u16Bytes([samplesPerPixel]) });
      entries.push({ tag: 284, type: TIFF_SHORT, count: 1, valueBytes: u16Bytes([spec.planarConfiguration ?? 1]) });

      if (spec.xResolution) {
        entries.push({ tag: 282, type: TIFF_RATIONAL, count: 1, valueBytes: rationalBytes(spec.xResolution[0], spec.xResolution[1]) });
      }
      if (spec.yResolution) {
        entries.push({ tag: 283, type: TIFF_RATIONAL, count: 1, valueBytes: rationalBytes(spec.yResolution[0], spec.yResolution[1]) });
      }
      if (spec.resolutionUnit !== undefined) {
        entries.push({ tag: 296, type: TIFF_SHORT, count: 1, valueBytes: u16Bytes([spec.resolutionUnit]) });
      }
      if (sampleFormatArr) {
        entries.push({ tag: 339, type: TIFF_SHORT, count: sampleFormatArr.length, valueBytes: u16Bytes(sampleFormatArr) });
      }

      // Reserve placeholder entries for tile/strip offsets & byte counts (data written after IFD)
      let payloadChunks: Uint8Array[] = [];
      let stripOrTileOffsetEntry: RawEntry | undefined;
      let stripOrTileCountEntry: RawEntry | undefined;
      let subIfdOffsetsEntry: RawEntry | undefined;

      if (spec.tileWidth !== undefined && spec.tileHeight !== undefined) {
        const tiles = spec.tiles ?? [];
        entries.push({ tag: 322, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([spec.tileWidth]) });
        entries.push({ tag: 323, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([spec.tileHeight]) });
        stripOrTileOffsetEntry = {
          tag: 324,
          type: TIFF_LONG,
          count: tiles.length,
          valueBytes: new Uint8Array(tiles.length * 4),
        };
        stripOrTileCountEntry = {
          tag: 325,
          type: TIFF_LONG,
          count: tiles.length,
          valueBytes: u32Bytes(tiles.map((t) => t.byteLength)),
        };
        entries.push(stripOrTileOffsetEntry, stripOrTileCountEntry);
        payloadChunks = tiles;
      } else {
        const rowsPerStrip = spec.rowsPerStrip ?? spec.height;
        const strips = spec.strips ?? [];
        const offsets = spec.stripOffsetsOverride ?? new Array(strips.length).fill(0);
        const counts = spec.stripByteCountsOverride ?? strips.map((s) => s.byteLength);

        entries.push({ tag: 278, type: TIFF_LONG, count: 1, valueBytes: u32Bytes([rowsPerStrip]) });
        stripOrTileOffsetEntry = {
          tag: 273,
          type: TIFF_LONG,
          count: offsets.length,
          valueBytes: u32Bytes(offsets),
        };
        stripOrTileCountEntry = {
          tag: 279,
          type: TIFF_LONG,
          count: counts.length,
          valueBytes: u32Bytes(counts),
        };
        entries.push(stripOrTileOffsetEntry, stripOrTileCountEntry);
        payloadChunks = spec.stripOffsetsOverride ? [] : strips;
      }

      if (spec.subIfds && spec.subIfds.length > 0) {
        subIfdOffsetsEntry = {
          tag: 330,
          type: TIFF_IFD,
          count: spec.subIfds.length,
          valueBytes: new Uint8Array(spec.subIfds.length * 4),
        };
        entries.push(subIfdOffsetsEntry);
      }

      // TIFF 6.0 requires entries strictly sorted by ascending tag ID.
      entries.sort((a, b) => a.tag - b.tag);

      // Reserve IFD bytes: 2-byte count + 12*N entries + 4-byte nextIFDOffset
      const ifdSize = 2 + entries.length * 12 + 4;
      const ifdFilePos = writer.reserve(ifdSize);
      const nextIfdPtrFileOffset = ifdFilePos + 2 + entries.length * 12;

      const entryCountBuf = u16Bytes([entries.length]);
      const entryRecords = new Uint8Array(ifdSize);
      entryRecords.set(entryCountBuf, 0);

      let stripOrTileOffsetArrayFilePos = 0;
      let subIfdOffsetArrayFilePos = 0;

      entries.forEach((entry, idx) => {
        const recOff = 2 + idx * 12;
        const dv = new DataView(entryRecords.buffer, recOff, 12);
        dv.setUint16(0, entry.tag, true);
        dv.setUint16(2, entry.type, true);
        dv.setUint32(4, entry.count, true);

        if (entry.valueBytes.byteLength <= 4) {
          entryRecords.set(entry.valueBytes, recOff + 8);
          if (entry === stripOrTileOffsetEntry) {
            stripOrTileOffsetArrayFilePos = ifdFilePos + recOff + 8;
          }
          if (entry === subIfdOffsetsEntry) {
            subIfdOffsetArrayFilePos = ifdFilePos + recOff + 8;
          }
        } else {
          writer.align2();
          const dataPos = writer.write(entry.valueBytes);
          dv.setUint32(8, dataPos, true);
          if (entry === stripOrTileOffsetEntry) {
            stripOrTileOffsetArrayFilePos = dataPos;
          }
          if (entry === subIfdOffsetsEntry) {
            subIfdOffsetArrayFilePos = dataPos;
          }
        }
      });

      // Defer copying entryRecords into patches via post-write patch array
      patches.push({ fileOffset: ifdFilePos, value: -1 });
      deferredCopies.push({ fileOffset: ifdFilePos, data: entryRecords });

      // Write tile/strip payloads and record their offsets
      if (!spec.stripOffsetsOverride && payloadChunks.length > 0 && stripOrTileOffsetEntry) {
        payloadChunks.forEach((chunk, i) => {
          writer.align2();
          const chunkPos = writer.write(chunk);
          patches.push({ fileOffset: stripOrTileOffsetArrayFilePos + i * 4, value: chunkPos });
        });
      }

      // Recursively write SubIFDs (each as standalone single IFD chain entry for OME-TIFF v6 compatibility)
      if (spec.subIfds && spec.subIfds.length > 0 && subIfdOffsetsEntry) {
        spec.subIfds.forEach((sub, i) => {
          writeIfdChain([sub], subIfdOffsetArrayFilePos + i * 4);
        });
      }

      prevNextIfdPtrOffset = nextIfdPtrFileOffset;
    }
  };

  const deferredCopies: Array<{ fileOffset: number; data: Uint8Array }> = [];
  writeIfdChain(topIfds, 4);

  const out = writer.toUint8Array();
  for (const copy of deferredCopies) {
    out.set(copy.data, copy.fileOffset);
  }
  const view = new DataView(out.buffer);
  for (const patch of patches) {
    if (patch.value >= 0) {
      view.setUint32(patch.fileOffset, patch.value, true);
    }
  }
  return out;
}

function makeTiledRgbPayloads(
  width: number,
  height: number,
  tileW: number,
  tileH: number,
  fillFn: (x: number, y: number, c: number) => number
): Uint8Array[] {
  const cols = Math.ceil(width / tileW);
  const rows = Math.ceil(height / tileH);
  const tiles: Uint8Array[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tile = new Uint8Array(tileW * tileH * 3);
      for (let ty = 0; ty < tileH; ty++) {
        const y = r * tileH + ty;
        for (let tx = 0; tx < tileW; tx++) {
          const x = c * tileW + tx;
          const idx = (ty * tileW + tx) * 3;
          tile[idx] = x < width && y < height ? fillFn(x, y, 0) : 0;
          tile[idx + 1] = x < width && y < height ? fillFn(x, y, 1) : 0;
          tile[idx + 2] = x < width && y < height ? fillFn(x, y, 2) : 0;
        }
      }
      tiles.push(tile);
    }
  }
  return tiles;
}

function makeTiledUint16Payloads(
  width: number,
  height: number,
  tileW: number,
  tileH: number,
  fillFn: (x: number, y: number) => number
): Uint8Array[] {
  const cols = Math.ceil(width / tileW);
  const rows = Math.ceil(height / tileH);
  const tiles: Uint8Array[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const buf = new ArrayBuffer(tileW * tileH * 2);
      const view = new DataView(buf);
      for (let ty = 0; ty < tileH; ty++) {
        const y = r * tileH + ty;
        for (let tx = 0; tx < tileW; tx++) {
          const x = c * tileW + tx;
          const val = x < width && y < height ? fillFn(x, y) : 0;
          view.setUint16((ty * tileW + tx) * 2, val, true);
        }
      }
      tiles.push(new Uint8Array(buf));
    }
  }
  return tiles;
}

export interface CreateRgbPyramidOptions {
  width?: number;
  height?: number;
  tileSize?: number;
  levels?: number;
  aperioDescription?: string;
  includeMacroAndLabel?: boolean;
  compression?: number;
}

export function createTiledRgbPyramidalTiff(
  opts: CreateRgbPyramidOptions = {}
): Uint8Array<ArrayBuffer> {
  const baseW = opts.width ?? 128;
  const baseH = opts.height ?? 128;
  const tileSize = opts.tileSize ?? 64;
  const levels = opts.levels ?? 3;
  const compression = opts.compression ?? 1;

  const ifds: TiffIfdSpec[] = [];
  for (let l = 0; l < levels; l++) {
    const w = Math.max(1, Math.floor(baseW / 2 ** l));
    const h = Math.max(1, Math.floor(baseH / 2 ** l));
    const desc =
      l === 0
        ? (opts.aperioDescription ??
          `Aperio Image Library v12.0.0\r\n${baseW}x${baseH} [${tileSize}x${tileSize}] -> ${w}x${h}|AppMag = 40|MPP = 0.2525|ScanScope ID = SS01`)
        : `Reduced level ${l}`;
    ifds.push({
      width: w,
      height: h,
      bitsPerSample: [8, 8, 8],
      samplesPerPixel: 3,
      photometric: 2,
      compression,
      newSubfileType: l === 0 ? 0 : 1,
      imageDescription: desc,
      tileWidth: tileSize,
      tileHeight: tileSize,
      tiles: makeTiledRgbPayloads(w, h, tileSize, tileSize, (x, y, c) => {
        if (c === 0) return (x * 2 + l * 30) & 0xff;
        if (c === 1) return (y * 2 + l * 10) & 0xff;
        return (120 + l * 20) & 0xff;
      }),
    });
  }

  if (opts.includeMacroAndLabel) {
    const makeSmallRgb = (w: number, h: number, r: number, g: number, b: number) => {
      const strip = new Uint8Array(w * h * 3);
      for (let i = 0; i < strip.length; i += 3) {
        strip[i] = r;
        strip[i + 1] = g;
        strip[i + 2] = b;
      }
      return [strip];
    };
    ifds.push({
      width: 32,
      height: 16,
      bitsPerSample: [8, 8, 8],
      samplesPerPixel: 3,
      photometric: 2,
      newSubfileType: 0,
      imageDescription: 'Aperio Image\nlabel 32x16',
      rowsPerStrip: 16,
      strips: makeSmallRgb(32, 16, 230, 230, 220),
    });
    ifds.push({
      width: 48,
      height: 24,
      bitsPerSample: [8, 8, 8],
      samplesPerPixel: 3,
      photometric: 2,
      newSubfileType: 0,
      imageDescription: 'Aperio Image\nmacro 48x24',
      rowsPerStrip: 24,
      strips: makeSmallRgb(48, 24, 210, 180, 190),
    });
  }

  return buildTiff(ifds);
}

export interface CreateOmeTiffOptions {
  width?: number;
  height?: number;
  tileSize?: number;
  levels?: number;
  channels?: Array<{ name: string; color: number; wavelengthNm?: number }>;
  sizeZ?: number;
  useSubIfds?: boolean;
  mppX?: number;
  mppY?: number;
  physicalSizeUnit?: string;
}

export function createOmeTiffUint16(opts: CreateOmeTiffOptions = {}): Uint8Array<ArrayBuffer> {
  const baseW = opts.width ?? 128;
  const baseH = opts.height ?? 128;
  const tileSize = opts.tileSize ?? 64;
  const levels = opts.levels ?? 3;
  const sizeZ = opts.sizeZ ?? 1;
  const useSubIfds = opts.useSubIfds ?? true;
  const channels = opts.channels ?? [
    { name: 'DAPI', color: 65535, wavelengthNm: 461 },
    { name: 'GFP', color: 16711935, wavelengthNm: 509 },
  ];
  const mppX = opts.mppX ?? 0.325;
  const mppY = opts.mppY ?? 0.325;
  const unit = opts.physicalSizeUnit ?? 'µm';

  const channelXml = channels
    .map(
      (ch, idx) =>
        `<Channel ID="Channel:0:${idx}" Name="${ch.name}" Color="${ch.color}"${
          ch.wavelengthNm ? ` EmissionWavelength="${ch.wavelengthNm}"` : ''
        } SamplesPerPixel="1"/>`
    )
    .join('');

  const omeXml = `<?xml version="1.0" encoding="UTF-8"?>
<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="SlideDrop Test Builder">
  <Image ID="Image:0" Name="multichannel.ome.tif">
    <Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16" SizeX="${baseW}" SizeY="${baseH}" SizeC="${channels.length}" SizeZ="${sizeZ}" SizeT="1" PhysicalSizeX="${mppX}" PhysicalSizeXUnit="${unit}" PhysicalSizeY="${mppY}" PhysicalSizeYUnit="${unit}">
      ${channelXml}
    </Pixels>
  </Image>
</OME>`;

  const pixelFill = (c: number, z: number, l: number) => (x: number, y: number) => {
    const grad = Math.floor(((x + y) / Math.max(1, Math.floor(baseW / 2 ** l) * 2)) * 40000);
    return Math.min(65535, 100 + c * 5000 + z * 1000 + grad);
  };

  if (useSubIfds) {
    const topIfds: TiffIfdSpec[] = [];
    for (let z = 0; z < sizeZ; z++) {
      for (let c = 0; c < channels.length; c++) {
        const subIfds: TiffIfdSpec[] = [];
        for (let l = 1; l < levels; l++) {
          const w = Math.max(1, Math.floor(baseW / 2 ** l));
          const h = Math.max(1, Math.floor(baseH / 2 ** l));
          subIfds.push({
            width: w,
            height: h,
            bitsPerSample: 16,
            samplesPerPixel: 1,
            sampleFormat: 1,
            photometric: 1,
            newSubfileType: 1,
            tileWidth: tileSize,
            tileHeight: tileSize,
            tiles: makeTiledUint16Payloads(w, h, tileSize, tileSize, pixelFill(c, z, l)),
          });
        }
        topIfds.push({
          width: baseW,
          height: baseH,
          bitsPerSample: 16,
          samplesPerPixel: 1,
          sampleFormat: 1,
          photometric: 1,
          newSubfileType: 0,
          imageDescription: c === 0 && z === 0 ? omeXml : undefined,
          tileWidth: tileSize,
          tileHeight: tileSize,
          tiles: makeTiledUint16Payloads(baseW, baseH, tileSize, tileSize, pixelFill(c, z, 0)),
          subIfds,
        });
      }
    }
    return buildTiff(topIfds);
  }

  // Legacy trailing reduced-resolution IFDs
  const topIfds: TiffIfdSpec[] = [];
  for (let l = 0; l < levels; l++) {
    const w = Math.max(1, Math.floor(baseW / 2 ** l));
    const h = Math.max(1, Math.floor(baseH / 2 ** l));
    for (let z = 0; z < sizeZ; z++) {
      for (let c = 0; c < channels.length; c++) {
        topIfds.push({
          width: w,
          height: h,
          bitsPerSample: 16,
          samplesPerPixel: 1,
          sampleFormat: 1,
          photometric: 1,
          newSubfileType: l === 0 ? 0 : 1,
          imageDescription: l === 0 && c === 0 && z === 0 ? omeXml : undefined,
          tileWidth: tileSize,
          tileHeight: tileSize,
          tiles: makeTiledUint16Payloads(w, h, tileSize, tileSize, pixelFill(c, z, l)),
        });
      }
    }
  }
  return buildTiff(topIfds);
}

/**
 * Generates a partial 2-file subset (`0000` and `0002`) whose OME-XML `<TiffData>`
 * declares 4 sibling files (`0000`, `0001`, `0002`, `0003`), matching Xenium morphology_focus.
 */
export function createXeniumMorphologyFocusFiles(omitPhysicalSize = false): {
  file0000: Uint8Array<ArrayBuffer>;
  file0002: Uint8Array<ArrayBuffer>;
} {
  const baseW = 64;
  const baseH = 64;
  const tileSize = 32;
  const physicalAttrs = omitPhysicalSize
    ? ''
    : ' PhysicalSizeX="0.2125" PhysicalSizeXUnit="µm" PhysicalSizeY="0.2125" PhysicalSizeYUnit="µm"';

  const omeXml = `<?xml version="1.0" encoding="UTF-8"?>
<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="Xenium 2.0">
  <Image ID="Image:0" Name="morphology_focus">
    <Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16" SizeX="${baseW}" SizeY="${baseH}" SizeC="4" SizeZ="1" SizeT="1"${physicalAttrs}>
      <Channel ID="Channel:0:0" Name="DAPI" Color="65535" SamplesPerPixel="1"/>
      <Channel ID="Channel:0:1" Name="Boundary Stain" Color="16711935" SamplesPerPixel="1"/>
      <Channel ID="Channel:0:2" Name="Interior - RNA" Color="-16776961" SamplesPerPixel="1"/>
      <Channel ID="Channel:0:3" Name="Interior - Protein" Color="-65281" SamplesPerPixel="1"/>
      <TiffData FirstC="0" FirstZ="0" FirstT="0" IFD="0"><UUID FileName="morphology_focus_0000.ome.tif">urn:uuid:0000</UUID></TiffData>
      <TiffData FirstC="1" FirstZ="0" FirstT="0" IFD="0"><UUID FileName="morphology_focus_0001.ome.tif">urn:uuid:0001</UUID></TiffData>
      <TiffData FirstC="2" FirstZ="0" FirstT="0" IFD="0"><UUID FileName="morphology_focus_0002.ome.tif">urn:uuid:0002</UUID></TiffData>
      <TiffData FirstC="3" FirstZ="0" FirstT="0" IFD="0"><UUID FileName="morphology_focus_0003.ome.tif">urn:uuid:0003</UUID></TiffData>
    </Pixels>
  </Image>
</OME>`;

  const makeSingleChannelFile = (markerVal: number) =>
    buildTiff([
      {
        width: baseW,
        height: baseH,
        bitsPerSample: 16,
        samplesPerPixel: 1,
        sampleFormat: 1,
        photometric: 1,
        newSubfileType: 0,
        imageDescription: omeXml,
        tileWidth: tileSize,
        tileHeight: tileSize,
        tiles: makeTiledUint16Payloads(baseW, baseH, tileSize, tileSize, () => markerVal),
        subIfds: [
          {
            width: 32,
            height: 32,
            bitsPerSample: 16,
            samplesPerPixel: 1,
            sampleFormat: 1,
            photometric: 1,
            newSubfileType: 1,
            tileWidth: tileSize,
            tileHeight: tileSize,
            tiles: makeTiledUint16Payloads(32, 32, tileSize, tileSize, () => markerVal),
          },
        ],
      },
    ]);

  return {
    file0000: makeSingleChannelFile(1111),
    file0002: makeSingleChannelFile(3333),
  };
}

export interface CreateQptiffOptions {
  channels?: number;
  width?: number;
  height?: number;
  tileSize?: number;
  reducedLevels?: number;
}

/**
 * Generates an Akoya `.qptiff` with `<PerkinElmer-QPI-ImageDescription>` tags:
 * N FullResolution biomarker IFDs + Overview + Thumbnail + Label + reduced pyramid IFDs.
 * Default creates 60 IFDs total (28 channels × 2 levels + 1 channel? Let's make 19×3 + 3 = 60 IFDs!).
 */
export function createAkoyaQptiff(opts: CreateQptiffOptions = {}): Uint8Array<ArrayBuffer> {
  const numChannels = opts.channels ?? 19;
  const baseW = opts.width ?? 64;
  const baseH = opts.height ?? 64;
  const tileSize = opts.tileSize ?? 32;
  const reducedLevels = opts.reducedLevels ?? 2; // total 3 res tiers × 19 + 3 assoc = 60 IFDs

  const palette: Array<[number, number, number]> = [
    [0, 128, 255],
    [0, 255, 0],
    [255, 0, 0],
    [255, 255, 0],
    [255, 0, 255],
    [0, 255, 255],
  ];

  const ifds: TiffIfdSpec[] = [];

  for (let c = 0; c < numChannels; c++) {
    const [r, g, b] = palette[c % palette.length];
    const biomarker = c === 0 ? 'DAPI' : `Marker_${c}`;
    const qpiXml = `<PerkinElmer-QPI-ImageDescription>
  <ImageType>FullResolution</ImageType>
  <Name>${biomarker}</Name>
  <Biomarker>${biomarker}</Biomarker>
  <Color>${r},${g},${b}</Color>
  <ResolutionUnit>Centimeter</ResolutionUnit>
  <Resolution>20000</Resolution>
</PerkinElmer-QPI-ImageDescription>`;

    ifds.push({
      width: baseW,
      height: baseH,
      bitsPerSample: 8,
      samplesPerPixel: 1,
      photometric: 1,
      newSubfileType: 0,
      imageDescription: qpiXml,
      tileWidth: tileSize,
      tileHeight: tileSize,
      tiles: makeTiledUint16Payloads(baseW, baseH, tileSize, tileSize, () => c + 1).map((u16) => {
        const u8 = new Uint8Array(tileSize * tileSize);
        const dv = new DataView(u16.buffer);
        for (let i = 0; i < u8.length; i++) u8[i] = dv.getUint16(i * 2, true) & 0xff;
        return u8;
      }),
    });
  }

  // Associated images: Overview, Thumbnail, Label
  const makeAssoc = (imageType: string, w: number, h: number): TiffIfdSpec => ({
    width: w,
    height: h,
    bitsPerSample: [8, 8, 8],
    samplesPerPixel: 3,
    photometric: 2,
    newSubfileType: 0,
    imageDescription: `<PerkinElmer-QPI-ImageDescription><ImageType>${imageType}</ImageType><Name>${imageType}</Name></PerkinElmer-QPI-ImageDescription>`,
    rowsPerStrip: h,
    strips: [new Uint8Array(w * h * 3).fill(180)],
  });

  ifds.push(makeAssoc('Overview', 32, 16));
  ifds.push(makeAssoc('Thumbnail', 24, 24));
  ifds.push(makeAssoc('Label', 24, 12));

  // Reduced-resolution pyramid tiers
  for (let l = 1; l <= reducedLevels; l++) {
    const w = Math.max(1, Math.floor(baseW / 2 ** l));
    const h = Math.max(1, Math.floor(baseH / 2 ** l));
    for (let c = 0; c < numChannels; c++) {
      const biomarker = c === 0 ? 'DAPI' : `Marker_${c}`;
      const qpiXml = `<PerkinElmer-QPI-ImageDescription>
  <ImageType>ReducedResolution</ImageType>
  <Biomarker>${biomarker}</Biomarker>
</PerkinElmer-QPI-ImageDescription>`;
      ifds.push({
        width: w,
        height: h,
        bitsPerSample: 8,
        samplesPerPixel: 1,
        photometric: 1,
        newSubfileType: 1,
        imageDescription: qpiXml,
        tileWidth: tileSize,
        tileHeight: tileSize,
        tiles: [new Uint8Array(tileSize * tileSize).fill(c + 1)],
      });
    }
  }

  return buildTiff(ifds);
}

/**
 * Generates a compact, standards-compliant single-strip untiled flat TIFF header
 * claiming large dimensions (e.g. 10,000 × 10,000) without allocating pixel data.
 */
export function createFlatHugeTiffHeader(
  width = 10000,
  height = 10000,
  rowsPerStrip?: number
): Uint8Array<ArrayBuffer> {
  return buildTiff([
    {
      width,
      height,
      bitsPerSample: 8,
      samplesPerPixel: 1,
      photometric: 1,
      compression: 1,
      newSubfileType: 0,
      rowsPerStrip: rowsPerStrip ?? height,
      stripOffsetsOverride: [256],
      stripByteCountsOverride: [width * height],
    },
  ]);
}
