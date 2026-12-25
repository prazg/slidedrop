import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalBridgeSlideSource } from '../../src/adapters/bridge/LocalBridgeSlideSource';
import {
  BridgeClient,
  parseBridgeHashFragment,
  validateLoopbackUrl,
} from '../../src/bridge/bridgeClient';
import { SlideLoadError } from '../../src/core/errors';
import type { SlideMetadata } from '../../src/core/types';

function makeSampleMetadata(name = 'Demo Slide'): SlideMetadata {
  return {
    name,
    formatLabel: 'Zeiss CZI (Bridge)',
    width: 1024,
    height: 1024,
    levels: [
      {
        level: 0,
        width: 1024,
        height: 1024,
        tileWidth: 256,
        tileHeight: 256,
        downsample: 1,
        cols: 4,
        rows: 4,
      },
    ],
    renderMode: 'fluorescence',
    dtype: 'uint16',
    channels: [{ index: 0, name: 'DAPI', defaultColor: [59, 130, 246] }],
    sizeZ: 1,
    sizeT: 1,
    mppX: 0.25,
    mppY: 0.25,
    associatedImages: [{ name: 'macro', width: 256, height: 256 }],
    properties: {},
  };
}

function makeSdtrBuffer(): ArrayBuffer {
  const buf = new ArrayBuffer(16 + 10);
  const view = new DataView(buf);
  view.setUint8(0, 'S'.charCodeAt(0));
  view.setUint8(1, 'D'.charCodeAt(0));
  view.setUint8(2, 'T'.charCodeAt(0));
  view.setUint8(3, 'R'.charCodeAt(0));
  view.setUint16(4, 1, true);
  view.setUint16(6, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 42, true);
  view.setFloat32(16, 10.5, true);
  view.setFloat32(20, 20.5, true);
  view.setUint16(24, 3, true);
  return buf;
}

function makeSdbdBuffer(): ArrayBuffer {
  const buf = new ArrayBuffer(16 + 8 + 16);
  const view = new DataView(buf);
  view.setUint8(0, 'S'.charCodeAt(0));
  view.setUint8(1, 'D'.charCodeAt(0));
  view.setUint8(2, 'B'.charCodeAt(0));
  view.setUint8(3, 'D'.charCodeAt(0));
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 2, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 2, true);
  view.setFloat32(24, 1, true);
  view.setFloat32(28, 2, true);
  view.setFloat32(32, 3, true);
  view.setFloat32(36, 4, true);
  return buf;
}

function makeSdspBuffer(): ArrayBuffer {
  const buf = new ArrayBuffer(20 + 9);
  const view = new DataView(buf);
  view.setUint8(0, 'S'.charCodeAt(0));
  view.setUint8(1, 'D'.charCodeAt(0));
  view.setUint8(2, 'S'.charCodeAt(0));
  view.setUint8(3, 'P'.charCodeAt(0));
  view.setUint16(4, 1, true);
  view.setUint16(6, 2, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 1, true);
  view.setFloat32(16, 5.25, true);
  view.setFloat32(20, 100, true);
  view.setFloat32(24, 200, true);
  view.setUint8(28, 1);
  return buf;
}

function expectSlideError(err: unknown, code: SlideLoadError['code'], msgSubstr?: string): void {
  expect(err).toBeInstanceOf(SlideLoadError);
  const sle = err as SlideLoadError;
  expect(sle.code).toBe(code);
  if (msgSubstr) {
    expect(sle.userMessage).toContain(msgSubstr);
  }
}

describe('validateLoopbackUrl', () => {
  it('accepts strict loopback http URLs and strips trailing slashes', () => {
    expect(validateLoopbackUrl('http://127.0.0.1:8765')).toBe('http://127.0.0.1:8765');
    expect(validateLoopbackUrl('http://127.0.0.1:8765/')).toBe('http://127.0.0.1:8765');
    expect(validateLoopbackUrl('http://localhost:8765/')).toBe('http://localhost:8765');
    expect(validateLoopbackUrl('http://127.0.0.1')).toBe('http://127.0.0.1');
    expect(validateLoopbackUrl('http://localhost')).toBe('http://localhost');
  });

  it('rejects https, remote hosts, spoofed domains, credentials, paths, queries, and IPv6', () => {
    const rejected = [
      'https://evil.example',
      'https://127.0.0.1:8765',
      'http://192.168.1.5:8765',
      'http://127.0.0.1.evil.com:8765',
      'http://localhost.evil.com:8765',
      'http://user:pass@127.0.0.1:8765',
      'http://127.0.0.1:8765/api',
      'http://127.0.0.1:8765/?foo=bar',
      'http://127.0.0.1:8765/#bridge=1',
      'http://[::1]:8765',
      'http://127.0.0.1:0',
      'not-a-url',
      '',
    ];
    for (const url of rejected) {
      let caught: unknown;
      try {
        validateLoopbackUrl(url);
      } catch (err) {
        caught = err;
      }
      expectSlideError(caught, 'DECODE_FAILED');
    }
  });
});

describe('parseBridgeHashFragment', () => {
  it('parses valid bridge fragments with and without loopback url', () => {
    expect(parseBridgeHashFragment('#bridge=1&token=abc123')).toEqual({ token: 'abc123' });
    expect(parseBridgeHashFragment('bridge=1&token=xyz789')).toEqual({ token: 'xyz789' });
    expect(
      parseBridgeHashFragment('#bridge=1&token=tok&url=http%3A%2F%2F127.0.0.1%3A9000%2F')
    ).toEqual({
      baseUrl: 'http://127.0.0.1:9000',
      token: 'tok',
    });
  });

  it('returns null when bridge=1 or non-empty token is missing', () => {
    expect(parseBridgeHashFragment('')).toBeNull();
    expect(parseBridgeHashFragment('#')).toBeNull();
    expect(parseBridgeHashFragment('#foo=bar')).toBeNull();
    expect(parseBridgeHashFragment('#bridge=0&token=abc')).toBeNull();
    expect(parseBridgeHashFragment('#bridge=1')).toBeNull();
    expect(parseBridgeHashFragment('#bridge=1&token=%20%20')).toBeNull();
  });

  it('rejects non-loopback url inside fragment', () => {
    let caught: unknown;
    try {
      parseBridgeHashFragment('#bridge=1&token=abc&url=https%3A%2F%2Fevil.example');
    } catch (err) {
      caught = err;
    }
    expectSlideError(caught, 'DECODE_FAILED');
  });
});

describe('BridgeClient', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;

  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap;
    vi.restoreAllMocks();
  });

  it('attaches Bearer token header, forwards AbortSignal, and fetches health & datasets', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          status: 'ok',
          version: '0.1.0',
          pid: 1234,
          readers: { tiff: { available: true, backend: 'tifffile' } },
          allowedRootsCount: 1,
          datasetCount: 2,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const controller = new AbortController();
    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765/', token: 'secret-token' },
      fetchMock as typeof fetch
    );
    expect(client.baseUrl).toBe('http://127.0.0.1:8765');

    const health = await client.getHealth(controller.signal);
    expect(health.version).toBe('0.1.0');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:8765/api/health');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret-token');
    expect(init?.signal).toBe(controller.signal);
  });

  it('maps 401 to SlideLoadError(DECODE_FAILED) with authentication message', async () => {
    const fetchMock = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const client = new BridgeClient(
      { baseUrl: 'http://localhost:8765', token: 'bad-token' },
      fetchMock as typeof fetch
    );

    let caught: unknown;
    try {
      await client.listDatasets();
    } catch (err) {
      caught = err;
    }
    expectSlideError(caught, 'DECODE_FAILED', 'Bridge authentication failed');
  });

  it('maps AbortError from fetch to SlideLoadError(ABORTED)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    let caught: unknown;
    try {
      await client.getMetadata('ds-1');
    } catch (err) {
      caught = err;
    }
    expectSlideError(caught, 'ABORTED');
  });

  it('decodes raw uint16 application/octet-stream tiles and validates exact byte length', async () => {
    const pixels = new Uint16Array([10, 200, 3000, 65535]);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(pixels.buffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Tile-Width': '2',
          'X-Tile-Height': '2',
          'X-Tile-Channels': '1',
          'X-Tile-Dtype': 'uint16',
        },
      })
    );
    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    const tile = await client.getTile('slide/1', { level: 1, col: 2, row: 3, channel: 0, z: 2, t: 0 });
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://127.0.0.1:8765/api/datasets/slide%2F1/tile?level=1&col=2&row=3&channel=0&z=2&t=0'
    );
    expect(tile.width).toBe(2);
    expect(tile.height).toBe(2);
    expect(tile.channels).toBe(1);
    expect(tile.dtype).toBe('uint16');
    expect(tile.byteLength).toBe(8);
    expect(tile.data).toBeInstanceOf(Uint16Array);
    expect(Array.from(tile.data as Uint16Array)).toEqual([10, 200, 3000, 65535]);

    fetchMock.mockResolvedValueOnce(
      new Response(new ArrayBuffer(6), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Tile-Width': '2',
          'X-Tile-Height': '2',
          'X-Tile-Channels': '1',
          'X-Tile-Dtype': 'uint16',
        },
      })
    );
    let caught: unknown;
    try {
      await client.getTile('slide/1', { level: 0, col: 0, row: 0 });
    } catch (err) {
      caught = err;
    }
    expectSlideError(caught, 'DECODE_FAILED');
  });

  it('decodes image/* tiles via createImageBitmap into rgba uint8 DecodedTile', async () => {
    const fakeBitmap = { width: 16, height: 12, close: vi.fn() } as unknown as ImageBitmap;
    globalThis.createImageBitmap = vi.fn(async () => fakeBitmap);
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    );
    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    const tile = await client.getTile('ds', { level: 0, col: 0, row: 0 });
    expect(tile).toEqual({
      width: 16,
      height: 12,
      channels: 4,
      dtype: 'uint8',
      data: fakeBitmap,
      byteLength: 16 * 12 * 4,
    });
  });

  it('converts sampleChannelHistogram bins into Uint32Array', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({ bins: [1, 5, 10, 0], min: 100, max: 40000, p01: 200, p998: 39000 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    const hist = await client.sampleChannelHistogram('ds1', 2, 3);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://127.0.0.1:8765/api/datasets/ds1/histogram?channel=2&z=3'
    );
    expect(hist.bins).toBeInstanceOf(Uint32Array);
    expect(Array.from(hist.bins)).toEqual([1, 5, 10, 0]);
    expect(hist.p01).toBe(200);
    expect(hist.p998).toBe(39000);
  });

  it('fetches thumbnail/associated images (404 -> null) and decodes spatial endpoints', async () => {
    const fakeBitmap = { width: 64, height: 64, close: vi.fn() } as unknown as ImageBitmap;
    globalThis.createImageBitmap = vi.fn(async () => fakeBitmap);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/thumbnail')) {
        return new Response(null, { status: 404 });
      }
      if (url.includes('/associated/')) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (url.includes('/spatial/summary')) {
        return new Response(
          JSON.stringify({
            kind: 'xenium',
            available: true,
            hasTranscripts: true,
            hasCellBoundaries: true,
            hasNucleusBoundaries: true,
            hasSpots: false,
            totalTranscripts: 1000,
            totalCells: 50,
            totalSpots: 0,
            genes: [{ id: 0, name: 'EPCAM', count: 500 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/spatial/transcripts')) {
        return new Response(makeSdtrBuffer(), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (url.includes('/spatial/boundaries')) {
        return new Response(makeSdbdBuffer(), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (url.includes('/spatial/spots')) {
        return new Response(makeSdspBuffer(), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (url.includes('/spatial/pick')) {
        return new Response(
          JSON.stringify({ kind: 'cell', id: 'cell-1', x: 50, y: 60, transcriptCount: 12 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    expect(await client.getThumbnail('ds1', 256)).toBeNull();
    expect(await client.getAssociatedImage('ds1', 'macro')).toBe(fakeBitmap);

    const summary = await client.getSpatialSummary('ds1');
    expect(summary.totalTranscripts).toBe(1000);

    const tx = await client.getSpatialTranscripts('ds1', {
      xmin: 0,
      ymin: 0,
      xmax: 100,
      ymax: 100,
      genes: [0, 3],
      minQv: 20,
      maxPoints: 5000,
    });
    expect(tx.returnedCount).toBe(1);
    expect(tx.subsampled).toBe(true);
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes('genes=0%2C3') || String(u).includes('genes=0,3')
      )
    ).toBe(true);

    const bd = await client.getSpatialBoundaries('ds1', {
      kind: 'cell',
      xmin: 0,
      ymin: 0,
      xmax: 100,
      ymax: 100,
      maxCells: 1000,
    });
    expect(bd.polygonCount).toBe(1);

    const sp = await client.getSpatialSpots('ds1', {
      xmin: 0,
      ymin: 0,
      xmax: 100,
      ymax: 100,
      inTissueOnly: true,
      binResolution: 'square_008um',
      maxSpots: 5000,
    });
    expect(sp.isSquareBin).toBe(true);
    expect(sp.spotRadiusPx).toBe(5.25);

    const pick = await client.pickSpatial('ds1', 50, 60, 24, 'square_008um');
    expect(pick.kind).toBe('cell');
    expect(pick.id).toBe('cell-1');
  });
});

describe('LocalBridgeSlideSource', () => {
  it('opens via metadata, serves tiles/histograms, aborts in-flight requests on close(), and rejects post-close calls', async () => {
    let capturedTileSignal: AbortSignal | undefined;
    let rejectTile: ((reason?: unknown) => void) | undefined;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/metadata')) {
        return new Response(JSON.stringify(makeSampleMetadata('Bridge Test')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/tile?')) {
        capturedTileSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          rejectTile = reject;
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url.includes('/histogram?')) {
        return new Response(
          JSON.stringify({ bins: [3, 4], min: 0, max: 65535, p01: 10, p998: 60000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 404 });
    });

    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );

    const source = await LocalBridgeSlideSource.open(client, 'demo-xenium');
    expect(source.engine).toBe('local-bridge');
    expect(source.datasetId).toBe('demo-xenium');
    expect(source.metadata.name).toBe('Bridge Test');

    const hist = await source.sampleChannelHistogram(0, 1);
    expect(Array.from(hist.bins)).toEqual([3, 4]);

    const tilePromise = source.getTile({ level: 0, col: 0, row: 0 });
    await Promise.resolve();
    expect(capturedTileSignal?.aborted).toBe(false);

    await source.close();
    expect(capturedTileSignal?.aborted).toBe(true);
    void rejectTile;

    let inFlightErr: unknown;
    try {
      await tilePromise;
    } catch (err) {
      inFlightErr = err;
    }
    expectSlideError(inFlightErr, 'ABORTED');

    const fetchCountAfterClose = fetchMock.mock.calls.length;
    let postCloseTileErr: unknown;
    try {
      await source.getTile({ level: 0, col: 1, row: 0 });
    } catch (err) {
      postCloseTileErr = err;
    }
    expectSlideError(postCloseTileErr, 'ABORTED');

    let postCloseHistErr: unknown;
    try {
      await source.sampleChannelHistogram(0);
    } catch (err) {
      postCloseHistErr = err;
    }
    expectSlideError(postCloseHistErr, 'ABORTED');

    expect(fetchMock.mock.calls.length).toBe(fetchCountAfterClose);
  });

  it('forwards external AbortSignal without closing the source', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/metadata')) {
        return new Response(JSON.stringify(makeSampleMetadata()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(new Uint8Array([1, 2, 3, 4]).buffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Tile-Width': '2',
          'X-Tile-Height': '2',
          'X-Tile-Channels': '1',
          'X-Tile-Dtype': 'uint8',
        },
      });
    });

    const client = new BridgeClient(
      { baseUrl: 'http://127.0.0.1:8765', token: 'tok' },
      fetchMock as typeof fetch
    );
    const source = await LocalBridgeSlideSource.open(client, 'ds-ext');

    const ext = new AbortController();
    ext.abort();
    let abortedErr: unknown;
    try {
      await source.getTile({ level: 0, col: 0, row: 0 }, ext.signal);
    } catch (err) {
      abortedErr = err;
    }
    expectSlideError(abortedErr, 'ABORTED');

    const nextTile = await source.getTile({ level: 0, col: 0, row: 0 });
    expect(nextTile.byteLength).toBe(4);
    await source.close();
  });
});
