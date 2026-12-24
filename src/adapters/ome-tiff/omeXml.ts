import type { ChannelMetadata } from '../../core/types';

export interface ParsedBioXml {
  formatLabel?: string;
  dimensionOrder?: string;
  sizeC?: number;
  sizeZ?: number;
  sizeT?: number;
  mppX?: number;
  mppY?: number;
  calibrationSource?: string;
  channels: ChannelMetadata[];
  tiffDataFiles?: Array<{ c: number; z: number; t: number; fileName: string }>;
  properties: Record<string, string>;
}

export interface ParsedQpiIfd {
  name?: string;
  biomarker?: string;
  color?: [number, number, number];
  mppX?: number;
  mppY?: number;
  imageType?: string;
  properties: Record<string, string>;
}

const DEFAULT_FLUOR_PALETTE: Array<[number, number, number]> = [
  [0, 140, 255],
  [0, 255, 128],
  [255, 64, 64],
  [255, 220, 0],
  [255, 0, 255],
  [0, 255, 255],
  [255, 128, 0],
  [180, 120, 255],
];

function stripNulls(text: string): string {
  return text.replace(/\0+$/g, '').replace(/\0/g, '').trim();
}

function parseXmlDocument(raw: string): Document | null {
  const cleaned = stripNulls(raw);
  if (!cleaned || !cleaned.startsWith('<')) {
    return null;
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(cleaned, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return null;
  }
  const nsErrors = doc.getElementsByTagNameNS('*', 'parsererror');
  if (nsErrors.length > 0) {
    return null;
  }
  return doc;
}

function findByLocalName(parent: Document | Element, localName: string): Element[] {
  const matches: Element[] = [];
  const all = parent.getElementsByTagNameNS('*', localName);
  for (let i = 0; i < all.length; i++) {
    matches.push(all[i]);
  }
  if (matches.length === 0) {
    const plain = parent.getElementsByTagName(localName);
    for (let i = 0; i < plain.length; i++) {
      matches.push(plain[i]);
    }
  }
  return matches;
}

function firstText(parent: Element, localName: string): string | undefined {
  const els = findByLocalName(parent, localName);
  if (els.length === 0) return undefined;
  const text = els[0].textContent?.trim();
  return text ? text : undefined;
}

function parsePositiveFloat(value?: string | null): number | undefined {
  if (!value) return undefined;
  const num = Number.parseFloat(value);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function parseIntOrUndefined(value?: string | null): number | undefined {
  if (!value) return undefined;
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) ? num : undefined;
}

export function convertLengthToMicrons(value: number, unit?: string | null): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  const normalized = (unit ?? 'µm').trim().toLowerCase();
  if (
    normalized === '' ||
    normalized === 'µm' ||
    normalized === 'μm' ||
    normalized === 'um' ||
    normalized === 'micrometer' ||
    normalized === 'micrometre' ||
    normalized === 'micrometers' ||
    normalized === 'micrometres' ||
    normalized === 'micron' ||
    normalized === 'microns'
  ) {
    return value;
  }
  if (
    normalized === 'nm' ||
    normalized === 'nanometer' ||
    normalized === 'nanometre' ||
    normalized === 'nanometers' ||
    normalized === 'nanometres'
  ) {
    return value / 1000;
  }
  if (
    normalized === 'mm' ||
    normalized === 'millimeter' ||
    normalized === 'millimetre' ||
    normalized === 'millimeters' ||
    normalized === 'millimetres'
  ) {
    return value * 1000;
  }
  if (
    normalized === 'cm' ||
    normalized === 'centimeter' ||
    normalized === 'centimetre' ||
    normalized === 'centimeters' ||
    normalized === 'centimetres'
  ) {
    return value * 10000;
  }
  if (
    normalized === 'm' ||
    normalized === 'meter' ||
    normalized === 'metre' ||
    normalized === 'meters' ||
    normalized === 'metres'
  ) {
    return value * 1e6;
  }
  return undefined;
}

export function omeSignedColorToRgb(omeColor: number): [number, number, number] {
  const unsigned = omeColor >>> 0;
  const r = (unsigned >>> 24) & 0xff;
  const g = (unsigned >>> 16) & 0xff;
  const b = (unsigned >>> 8) & 0xff;
  return [r, g, b];
}

export function parseOmeXml(xml: string): ParsedBioXml | null {
  const cleaned = stripNulls(xml);
  if (!cleaned.includes('OME') && !cleaned.includes('Pixels')) {
    return null;
  }
  const doc = parseXmlDocument(cleaned);
  if (!doc) return null;

  const pixelsEls = findByLocalName(doc, 'Pixels');
  if (pixelsEls.length === 0) return null;

  const pixels = pixelsEls[0];
  const properties: Record<string, string> = {};

  const omeEls = findByLocalName(doc, 'OME');
  const creator = omeEls[0]?.getAttribute('Creator')?.trim();
  if (creator) properties.Creator = creator;

  const imageEls = findByLocalName(doc, 'Image');
  const imageName = imageEls[0]?.getAttribute('Name')?.trim();
  if (imageName) properties.ImageName = imageName;

  const dimensionOrder = pixels.getAttribute('DimensionOrder')?.trim() || undefined;
  if (dimensionOrder) properties.DimensionOrder = dimensionOrder;

  const sizeC = parseIntOrUndefined(pixels.getAttribute('SizeC'));
  const sizeZ = parseIntOrUndefined(pixels.getAttribute('SizeZ'));
  const sizeT = parseIntOrUndefined(pixels.getAttribute('SizeT'));

  const rawPhysX = parsePositiveFloat(pixels.getAttribute('PhysicalSizeX'));
  const rawPhysY = parsePositiveFloat(pixels.getAttribute('PhysicalSizeY'));
  const unitX = pixels.getAttribute('PhysicalSizeXUnit');
  const unitY = pixels.getAttribute('PhysicalSizeYUnit');

  const mppX = rawPhysX !== undefined ? convertLengthToMicrons(rawPhysX, unitX) : undefined;
  const mppY = rawPhysY !== undefined ? convertLengthToMicrons(rawPhysY, unitY) : undefined;
  const calibrationSource = mppX !== undefined || mppY !== undefined ? 'OME-XML' : undefined;

  const channelEls = findByLocalName(pixels, 'Channel');
  const channels: ChannelMetadata[] = channelEls.map((el, idx) => {
    const nameAttr = el.getAttribute('Name')?.trim();
    const fluorAttr = el.getAttribute('Fluor')?.trim();
    const colorAttr = el.getAttribute('Color');
    const emAttr = parsePositiveFloat(el.getAttribute('EmissionWavelength'));
    const emUnit = el.getAttribute('EmissionWavelengthUnit')?.trim().toLowerCase();

    let defaultColor: [number, number, number] =
      DEFAULT_FLUOR_PALETTE[idx % DEFAULT_FLUOR_PALETTE.length];
    if (colorAttr !== null && colorAttr !== '') {
      const parsedColor = Number.parseInt(colorAttr, 10);
      if (Number.isFinite(parsedColor)) {
        defaultColor = omeSignedColorToRgb(parsedColor);
      }
    }

    let wavelengthNm: number | undefined;
    if (emAttr !== undefined) {
      const um = convertLengthToMicrons(emAttr, emUnit || 'nm');
      wavelengthNm = um !== undefined ? Math.round(um * 1000) : emAttr;
    }

    return {
      index: idx,
      name: nameAttr || fluorAttr || `Channel ${idx}`,
      defaultColor,
      wavelengthNm,
    };
  });

  const tiffDataEls = findByLocalName(pixels, 'TiffData');
  const tiffDataFiles: Array<{ c: number; z: number; t: number; fileName: string }> = [];
  for (const td of tiffDataEls) {
    const uuidEls = findByLocalName(td, 'UUID');
    const fileName = uuidEls[0]?.getAttribute('FileName')?.trim();
    if (!fileName) continue;
    const c = parseIntOrUndefined(td.getAttribute('FirstC')) ?? 0;
    const z = parseIntOrUndefined(td.getAttribute('FirstZ')) ?? 0;
    const t = parseIntOrUndefined(td.getAttribute('FirstT')) ?? 0;
    tiffDataFiles.push({ c, z, t, fileName });
  }

  const formatLabel =
    creator && creator.toLowerCase().includes('xenium') ? 'Xenium OME-TIFF' : 'OME-TIFF';

  return {
    formatLabel,
    dimensionOrder,
    sizeC,
    sizeZ,
    sizeT,
    mppX,
    mppY,
    calibrationSource,
    channels,
    tiffDataFiles: tiffDataFiles.length > 0 ? tiffDataFiles : undefined,
    properties,
  };
}

function parseQpiColor(raw?: string): [number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(',').map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  const clamp = (n: number) => Math.max(0, Math.min(255, n));
  return [clamp(parts[0]), clamp(parts[1]), clamp(parts[2])];
}

function parseResolutionToMpp(value: number, unitText?: string): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = (unitText ?? '').trim().toLowerCase();
  if (unit.includes('inch') || unit === 'in') {
    return 25400 / value;
  }
  if (unit.includes('millimeter') || unit === 'mm') {
    return 1000 / value;
  }
  if (unit.includes('micrometer') || unit.includes('micron') || unit === 'um' || unit === 'µm' || unit === 'μm') {
    return 1 / value;
  }
  if (unit === 'meter' || unit === 'metre' || unit === 'm') {
    return 1e6 / value;
  }
  // Akoya QPTIFF default Resolution is pixels per centimeter.
  return 10000 / value;
}

export function parsePerkinElmerQpiXml(xml: string, ifdIndex: number): ParsedQpiIfd | null {
  const cleaned = stripNulls(xml);
  if (!cleaned.includes('PerkinElmer-QPI-ImageDescription')) {
    return null;
  }
  const doc = parseXmlDocument(cleaned);
  if (!doc) return null;

  const roots = findByLocalName(doc, 'PerkinElmer-QPI-ImageDescription');
  const root = roots[0] ?? doc.documentElement;
  if (!root) return null;

  const name = firstText(root, 'Name');
  const biomarker = firstText(root, 'Biomarker');
  const imageType = firstText(root, 'ImageType');
  const color = parseQpiColor(firstText(root, 'Color'));

  const properties: Record<string, string> = { ifdIndex: String(ifdIndex) };
  for (const tag of [
    'ImageType',
    'Name',
    'Biomarker',
    'Objective',
    'ExposureTime',
    'FilterName',
    'SlideID',
    'ScanProfile',
  ]) {
    const val = firstText(root, tag);
    if (val) properties[tag] = val;
  }

  let mppX: number | undefined;
  let mppY: number | undefined;

  const pixelSizeEls = findByLocalName(root, 'PixelSize');
  if (pixelSizeEls.length > 0) {
    const psEl = pixelSizeEls[0];
    const unit = psEl.getAttribute('unit') || psEl.getAttribute('Unit') || 'µm';
    const xVal = parsePositiveFloat(firstText(psEl, 'X'));
    const yVal = parsePositiveFloat(firstText(psEl, 'Y'));
    if (xVal !== undefined || yVal !== undefined) {
      mppX = xVal !== undefined ? convertLengthToMicrons(xVal, unit) : undefined;
      mppY = yVal !== undefined ? convertLengthToMicrons(yVal, unit) : undefined;
    } else {
      const scalar = parsePositiveFloat(psEl.textContent?.trim());
      if (scalar !== undefined) {
        const um = convertLengthToMicrons(scalar, unit);
        mppX = um;
        mppY = um;
      }
    }
  }

  if (mppX === undefined && mppY === undefined) {
    const resEls = findByLocalName(root, 'Resolution');
    const resUnit = firstText(root, 'ResolutionUnit');
    if (resEls.length > 0) {
      const resEl = resEls[0];
      const unit = resEl.getAttribute('unit') || resEl.getAttribute('Unit') || resUnit;
      const xVal = parsePositiveFloat(firstText(resEl, 'X'));
      const yVal = parsePositiveFloat(firstText(resEl, 'Y'));
      if (xVal !== undefined || yVal !== undefined) {
        mppX = xVal !== undefined ? parseResolutionToMpp(xVal, unit) : undefined;
        mppY = yVal !== undefined ? parseResolutionToMpp(yVal, unit) : undefined;
      } else {
        const scalar = parsePositiveFloat(resEl.textContent?.trim());
        if (scalar !== undefined) {
          const um = parseResolutionToMpp(scalar, unit);
          mppX = um;
          mppY = um;
        }
      }
    }
  }

  if (mppX !== undefined && mppY === undefined) mppY = mppX;
  if (mppY !== undefined && mppX === undefined) mppX = mppY;

  return {
    name,
    biomarker,
    color,
    mppX,
    mppY,
    imageType,
    properties,
  };
}

export function parseAperioDescription(
  desc: string
): { mpp?: number; appMag?: string; properties: Record<string, string> } | null {
  const cleaned = stripNulls(desc);
  if (!cleaned || !/aperio/i.test(cleaned)) {
    return null;
  }

  const parts = cleaned.split('|');
  const properties: Record<string, string> = {};
  const header = parts[0]?.trim();
  if (header) {
    properties.Header = header;
  }

  let mpp: number | undefined;
  let appMag: string | undefined;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i].trim();
    const eqIdx = seg.indexOf('=');
    if (eqIdx === -1) continue;
    const key = seg.slice(0, eqIdx).trim();
    const val = seg.slice(eqIdx + 1).trim();
    if (!key) continue;
    properties[key] = val;

    if (key.toLowerCase() === 'mpp') {
      const parsed = parsePositiveFloat(val);
      if (parsed !== undefined) mpp = parsed;
    } else if (key.toLowerCase() === 'appmag') {
      appMag = val;
    }
  }

  return { mpp, appMag, properties };
}
