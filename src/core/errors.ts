export type SlideErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'FLAT_TIFF_TOO_LARGE'
  | 'COI_REQUIRED_FOR_OPENSLIDE'
  | 'COI_REQUIRED_FOR_LARGE_DICOM'
  | 'FALLBACK_TO_OPENSLIDE'
  | 'CORRUPT_HEADER'
  | 'DECODE_FAILED'
  | 'ABORTED';

export interface SlideLoadErrorOptions {
  hint?: string;
  cause?: unknown;
}

export class SlideLoadError extends Error {
  readonly code: SlideErrorCode;
  readonly userMessage: string;
  readonly hint?: string;
  override readonly cause?: unknown;

  constructor(code: SlideErrorCode, userMessage: string, options?: SlideLoadErrorOptions) {
    super(userMessage);
    this.name = 'SlideLoadError';
    this.code = code;
    this.userMessage = userMessage;
    this.hint = options?.hint;
    this.cause = options?.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface UnsupportedVendorFormatInfo {
  formatName: string;
  conversionHint: string;
}

export const UNSUPPORTED_VENDOR_FORMATS: Record<string, UnsupportedVendorFormatInfo> = {
  '.czi': {
    formatName: 'Zeiss CZI',
    conversionHint:
      'Convert locally to OME-Zarr or OME-TIFF using bioformats2raw (`bioformats2raw input.czi output.zarr`), bfconvert (`bfconvert -tilex 512 -tiley 512 -pyramid-resolutions 6 -pyramid-scale 2 input.czi output.ome.tif`), or QuPath (File -> Export Images -> OME-TIFF).',
  },
  '.isyntax': {
    formatName: 'Philips iSyntax',
    conversionHint:
      'Convert locally to OME-TIFF using Philips/Open-source tools such as pyisyntax/isyntax2raw + raw2ometiff, or export as tiled pyramidal OME-TIFF / OME-Zarr via QuPath or vendor software.',
  },
  '.vsi': {
    formatName: 'Olympus / Evident VSI',
    conversionHint:
      'Convert locally (including its companion `_folder_` directory) using bioformats2raw (`bioformats2raw input.vsi output.zarr`), bfconvert (`bfconvert -tilex 512 -tiley 512 input.vsi output.ome.tif`), or QuPath -> Export OME-TIFF.',
  },
  '.lif': {
    formatName: 'Leica LIF',
    conversionHint:
      'Convert locally using bioformats2raw (`bioformats2raw input.lif output.zarr`), bfconvert (`bfconvert input.lif series_%s.ome.tif`), or QuPath -> Export OME-TIFF.',
  },
  '.nd2': {
    formatName: 'Nikon ND2',
    conversionHint:
      'Convert locally using bioformats2raw (`bioformats2raw input.nd2 output.zarr`), bfconvert (`bfconvert -tilex 512 -tiley 512 input.nd2 output.ome.tif`), or QuPath -> Export OME-TIFF.',
  },
};
