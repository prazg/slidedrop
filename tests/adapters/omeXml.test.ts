import { describe, expect, it } from 'vitest';
import {
  convertLengthToMicrons,
  omeSignedColorToRgb,
  parseAperioDescription,
  parseOmeXml,
  parsePerkinElmerQpiXml,
} from '../../src/adapters/ome-tiff/omeXml';

describe('convertLengthToMicrons', () => {
  it('converts supported physical length units to micrometers', () => {
    expect(convertLengthToMicrons(0.25, 'µm')).toBeCloseTo(0.25);
    expect(convertLengthToMicrons(0.25, 'μm')).toBeCloseTo(0.25);
    expect(convertLengthToMicrons(0.25, 'um')).toBeCloseTo(0.25);
    expect(convertLengthToMicrons(0.5, 'micrometer')).toBeCloseTo(0.5);
    expect(convertLengthToMicrons(250, 'nm')).toBeCloseTo(0.25);
    expect(convertLengthToMicrons(0.002, 'mm')).toBeCloseTo(2);
    expect(convertLengthToMicrons(0.0001, 'cm')).toBeCloseTo(1);
    expect(convertLengthToMicrons(0.000001, 'm')).toBeCloseTo(1);
    expect(convertLengthToMicrons(0.325, undefined)).toBeCloseTo(0.325);
    expect(convertLengthToMicrons(10, 'parsecs')).toBeUndefined();
    expect(convertLengthToMicrons(Number.NaN, 'um')).toBeUndefined();
  });
});

describe('omeSignedColorToRgb', () => {
  it('unpacks signed 32-bit OME RGBA ints into [r, g, b]', () => {
    expect(omeSignedColorToRgb(-1)).toEqual([255, 255, 255]); // 0xFFFFFFFF
    expect(omeSignedColorToRgb(65535)).toEqual([0, 0, 255]); // 0x0000FFFF
    expect(omeSignedColorToRgb(16711935)).toEqual([0, 255, 0]); // 0x00FF00FF
    expect(omeSignedColorToRgb(-16776961)).toEqual([255, 0, 0]); // 0xFF0000FF
    expect(omeSignedColorToRgb(-65281)).toEqual([255, 255, 0]); // 0xFFFF00FF
  });
});

describe('parseOmeXml', () => {
  it('parses Pixels, Channels, TiffData, units, and handles trailing null bytes', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="Xenium 2.1">
  <Image ID="Image:0" Name="focus">
    <Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16" SizeC="2" SizeZ="3" SizeT="1"
            PhysicalSizeX="212.5" PhysicalSizeXUnit="nm" PhysicalSizeY="0.2125" PhysicalSizeYUnit="µm">
      <Channel ID="Channel:0:0" Name="DAPI" Fluor="DAPI" Color="65535" EmissionWavelength="461"/>
      <Channel ID="Channel:0:1" Fluor="GFP" Color="16711935" EmissionWavelength="0.509" EmissionWavelengthUnit="µm"/>
      <TiffData FirstC="0" FirstZ="0" FirstT="0"><UUID FileName="morphology_focus_0000.ome.tif">u0</UUID></TiffData>
      <TiffData FirstC="1" FirstZ="0" FirstT="0"><UUID FileName="morphology_focus_0001.ome.tif">u1</UUID></TiffData>
    </Pixels>
  </Image>
</OME>\0\0`;

    const parsed = parseOmeXml(xml);
    expect(parsed).not.toBeNull();
    expect(parsed!.dimensionOrder).toBe('XYCZT');
    expect(parsed!.sizeC).toBe(2);
    expect(parsed!.sizeZ).toBe(3);
    expect(parsed!.sizeT).toBe(1);
    expect(parsed!.mppX).toBeCloseTo(0.2125);
    expect(parsed!.mppY).toBeCloseTo(0.2125);
    expect(parsed!.calibrationSource).toBe('OME-XML');
    expect(parsed!.channels).toHaveLength(2);
    expect(parsed!.channels[0]).toMatchObject({
      index: 0,
      name: 'DAPI',
      defaultColor: [0, 0, 255],
      wavelengthNm: 461,
    });
    expect(parsed!.channels[1]).toMatchObject({
      index: 1,
      name: 'GFP',
      defaultColor: [0, 255, 0],
      wavelengthNm: 509,
    });
    expect(parsed!.tiffDataFiles).toEqual([
      { c: 0, z: 0, t: 0, fileName: 'morphology_focus_0000.ome.tif' },
      { c: 1, z: 0, t: 0, fileName: 'morphology_focus_0001.ome.tif' },
    ]);
  });

  it('returns null for non-OME or malformed XML', () => {
    expect(parseOmeXml('Aperio Image|MPP = 0.5')).toBeNull();
    expect(parseOmeXml('<broken><xml')).toBeNull();
  });
});

describe('parsePerkinElmerQpiXml', () => {
  it('extracts biomarker, color, imageType, and pixels/cm resolution', () => {
    const qpi = `<PerkinElmer-QPI-ImageDescription>
  <ImageType>FullResolution</ImageType>
  <Name>DAPI (DAPI)</Name>
  <Biomarker>DAPI</Biomarker>
  <Color>0,128,255</Color>
  <ResolutionUnit>Centimeter</ResolutionUnit>
  <Resolution>20000</Resolution>
</PerkinElmer-QPI-ImageDescription>\0`;

    const parsed = parsePerkinElmerQpiXml(qpi, 0);
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe('DAPI (DAPI)');
    expect(parsed!.biomarker).toBe('DAPI');
    expect(parsed!.color).toEqual([0, 128, 255]);
    expect(parsed!.imageType).toBe('FullResolution');
    expect(parsed!.mppX).toBeCloseTo(0.5);
    expect(parsed!.mppY).toBeCloseTo(0.5);
  });

  it('handles direct PixelSize in micrometers', () => {
    const qpi = `<PerkinElmer-QPI-ImageDescription>
  <ImageType>FullResolution</ImageType>
  <Biomarker>CD3</Biomarker>
  <Color>255,0,0</Color>
  <PixelSize>0.498</PixelSize>
</PerkinElmer-QPI-ImageDescription>`;
    const parsed = parsePerkinElmerQpiXml(qpi, 4);
    expect(parsed).not.toBeNull();
    expect(parsed!.biomarker).toBe('CD3');
    expect(parsed!.mppX).toBeCloseTo(0.498);
    expect(parsed!.mppY).toBeCloseTo(0.498);
  });

  it('returns null when PerkinElmer QPI marker is absent', () => {
    expect(parsePerkinElmerQpiXml('<OME/>', 0)).toBeNull();
  });
});

describe('parseAperioDescription', () => {
  it('parses MPP, AppMag, and pipe-delimited key=value properties', () => {
    const desc =
      'Aperio Image Library v12.0.0\r\n1000x800 [256x256]|AppMag = 40|MPP = 0.2525|ScanScope ID = SS1234|Filename = biopsy\0';
    const parsed = parseAperioDescription(desc);
    expect(parsed).not.toBeNull();
    expect(parsed!.mpp).toBeCloseTo(0.2525);
    expect(parsed!.appMag).toBe('40');
    expect(parsed!.properties['ScanScope ID']).toBe('SS1234');
    expect(parsed!.properties['Filename']).toBe('biopsy');
  });

  it('returns null for non-Aperio descriptions', () => {
    expect(parseAperioDescription('just a plain note')).toBeNull();
  });
});
