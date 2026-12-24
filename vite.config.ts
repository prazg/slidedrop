import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const CROSS_ORIGIN_ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  base: process.env.VITE_BASE_PATH || './',
  plugins: [
    react(),
    tailwindcss(),
    viteStaticCopy({
      targets: [
        {
          src: [
            'node_modules/@cornerstonejs/codec-openjpeg/dist/openjpegwasm_decode.wasm',
            'node_modules/@cornerstonejs/codec-openjpeg/dist/openjpegwasm_decode.js',
            'node_modules/@cornerstonejs/codec-openjpeg/dist/openjpegwasm.wasm',
            'node_modules/@cornerstonejs/codec-openjpeg/dist/openjpegwasm.js',
          ],
          dest: 'assets/wasm',
          rename: { stripBase: true },
        },
        {
          src: [
            'node_modules/@computationalpathologygroup/openslide-js/dist/esm/worker.js',
            'node_modules/@computationalpathologygroup/openslide-js/dist/esm/wasm/openslide.js',
            'node_modules/@computationalpathologygroup/openslide-js/dist/esm/wasm/openslide.wasm',
            'node_modules/@computationalpathologygroup/openslide-js/NOTICE',
          ],
          dest: 'assets/openslide',
          rename: { stripBase: true },
        },
        {
          src: ['LICENSE', 'LICENSE.LGPL-2.1', 'THIRD_PARTY_LICENSES.md'],
          dest: '.',
          rename: { stripBase: true },
        },
      ],
    }),
  ],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@cornerstonejs/codec-openjpeg', '@computationalpathologygroup/openslide-js'],
  },
  server: {
    headers: CROSS_ORIGIN_ISOLATION_HEADERS,
  },
  preview: {
    headers: CROSS_ORIGIN_ISOLATION_HEADERS,
  },
});
