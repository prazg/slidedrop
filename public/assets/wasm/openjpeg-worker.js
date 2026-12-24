/* Classic same-origin Web Worker for OpenJPEG WASM JPEG 2000 tile decoding.
 * Loaded from assets/wasm/openjpeg-worker.js alongside openjpegwasm_decode.{js,wasm}
 * so script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob: is strictly honored
 * with zero blob: dynamic imports and zero unsafe-eval.
 */
'use strict';

let modulePromise = null;

function getOpenJpegModule() {
  if (modulePromise) return modulePromise;

  modulePromise = Promise.resolve()
    .then(() => {
      if (typeof OpenJPEGWASM !== 'function') {
        importScripts('./openjpegwasm_decode.js');
      }
      if (typeof OpenJPEGWASM !== 'function') {
        throw new Error('OpenJPEGWASM factory was not defined by ./openjpegwasm_decode.js');
      }
      return OpenJPEGWASM({
        locateFile: (path) => './' + path,
      });
    })
    .catch((err) => {
      modulePromise = null;
      throw err;
    });

  return modulePromise;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'decode') return;

  try {
    const mod = await getOpenJpegModule();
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

      self.postMessage(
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
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
