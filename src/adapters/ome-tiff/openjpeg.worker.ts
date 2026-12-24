interface OpenJpegFrameInfo {
  width: number;
  height: number;
  bitsPerSample: number;
  componentCount: number;
  isSigned: boolean;
}

interface OpenJpegDecoderInstance {
  getEncodedBuffer(size: number): Uint8Array;
  decode(): void;
  getFrameInfo(): OpenJpegFrameInfo;
  getDecodedBuffer(): Uint8Array;
  delete(): void;
}

interface OpenJpegModule {
  J2KDecoder: new () => OpenJpegDecoderInstance;
}

type OpenJpegFactory = (opts: {
  wasmBinary?: ArrayBuffer;
  locateFile?: (path: string) => string;
}) => Promise<OpenJpegModule>;

interface WorkerDecodeRequest {
  id: number;
  type: 'decode';
  buffer: ArrayBuffer;
  baseUrl: string;
}

interface WorkerDecodeSuccess {
  id: number;
  ok: true;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  componentCount: number;
  bitsPerSample: number;
}

interface WorkerDecodeError {
  id: number;
  ok: false;
  error: string;
}

interface WorkerGlobalLike {
  onmessage: ((event: MessageEvent<WorkerDecodeRequest>) => void) | null;
  postMessage: (message: WorkerDecodeSuccess | WorkerDecodeError, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerGlobalLike;

const modulePromises = new Map<string, Promise<OpenJpegModule>>();

function resolveWasmDir(baseUrl: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return new URL('./assets/wasm/', normalizedBase).href;
}

async function loadOpenJpegModule(baseUrl: string): Promise<OpenJpegModule> {
  const wasmDir = resolveWasmDir(baseUrl);
  const existing = modulePromises.get(wasmDir);
  if (existing) return existing;

  const promise = (async () => {
    const jsUrl = new URL('openjpegwasm_decode.js', wasmDir).href;
    const wasmUrl = new URL('openjpegwasm_decode.wasm', wasmDir).href;

    const [jsRes, wasmRes] = await Promise.all([fetch(jsUrl), fetch(wasmUrl)]);
    if (!jsRes.ok) {
      throw new Error(`Failed to fetch OpenJPEG JS wrapper (${jsRes.status}): ${jsUrl}`);
    }
    if (!wasmRes.ok) {
      throw new Error(`Failed to fetch OpenJPEG WASM binary (${wasmRes.status}): ${wasmUrl}`);
    }

    const [jsCode, wasmBinary] = await Promise.all([jsRes.text(), wasmRes.arrayBuffer()]);
    const esmBlob = new Blob([`${jsCode}\nexport default OpenJPEGWASM;\n`], {
      type: 'text/javascript',
    });
    const blobUrl = URL.createObjectURL(esmBlob);

    try {
      const modNs = (await import(/* @vite-ignore */ blobUrl)) as { default: OpenJpegFactory };
      const factory = modNs.default;
      if (typeof factory !== 'function') {
        throw new Error('OpenJPEG WASM wrapper did not export a factory function.');
      }
      return await factory({
        wasmBinary,
        locateFile: (file: string) => new URL(file, wasmDir).href,
      });
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  })().catch((err) => {
    modulePromises.delete(wasmDir);
    throw err;
  });

  modulePromises.set(wasmDir, promise);
  return promise;
}

workerScope.onmessage = async (event: MessageEvent<WorkerDecodeRequest>) => {
  const msg = event.data;
  if (!msg || msg.type !== 'decode') return;

  try {
    const mod = await loadOpenJpegModule(msg.baseUrl);
    const decoder = new mod.J2KDecoder();
    try {
      const input = new Uint8Array(msg.buffer);
      const encodedBuf = decoder.getEncodedBuffer(input.byteLength);
      encodedBuf.set(input);
      decoder.decode();

      const frameInfo = decoder.getFrameInfo();
      const decodedView = decoder.getDecodedBuffer();
      const output = new Uint8Array(decodedView.byteLength);
      output.set(decodedView);

      workerScope.postMessage(
        {
          id: msg.id,
          ok: true,
          buffer: output.buffer,
          width: frameInfo.width,
          height: frameInfo.height,
          componentCount: frameInfo.componentCount,
          bitsPerSample: frameInfo.bitsPerSample,
        },
        [output.buffer]
      );
    } finally {
      decoder.delete();
    }
  } catch (err) {
    workerScope.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
