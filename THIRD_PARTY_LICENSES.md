# Third-Party Licenses

SlideDrop application code is licensed under the MIT License (see `LICENSE`).

Third-party components distributed with SlideDrop remain under their respective licenses below.

## GNU LGPL-2.1 Runtime Component (Un-inlined & Replaceable)

### OpenSlide 4 / `@computationalpathologygroup/openslide-js` (`1.0.0-beta.4`)
- **License:** LGPL-2.1-only (see `LICENSE.LGPL-2.1` and `assets/openslide/NOTICE`)
- **Bundled runtime files (kept un-inlined for replacement):**
  - `assets/openslide/worker.js`
  - `assets/openslide/openslide.js`
  - `assets/openslide/openslide.wasm`
- **Upstream sources:**
  - `openslide-js` (including Emscripten build pipeline & patches): https://github.com/computationalpathologygroup/openslide-js
  - OpenSlide 4 (`v4.0.0`): https://openslide.org / https://github.com/openslide/openslide
- **Statically linked libraries inside `openslide.wasm`:**
  GLib (LGPL-2.1-or-later), Cairo (LGPL-2.1-only OR MPL-1.1), gdk-pixbuf (LGPL-2.1-or-later),
  fontconfig (MIT), pixman (MIT), FreeType (FTL OR GPL-2.0-or-later), libtiff (BSD-style),
  libjpeg-turbo (IJG / BSD-3-Clause / Zlib), OpenJPEG (BSD-2-Clause), libpng (libpng-2.0),
  libxml2 (MIT), Expat (MIT), zlib (Zlib), zstd (BSD-3-Clause OR GPL-2.0-only), libffi (MIT),
  SQLite (public-domain dedication). Full pinned versions and patch details are in
  `assets/openslide/NOTICE`.
- **LGPL-2.1 relinking / replacement:** Users may replace the un-inlined files under
  `assets/openslide/` with an interface-compatible modified build of `openslide-js` / OpenSlide.

## Permissively Licensed Runtime Components

### OpenJPEG / `@cornerstonejs/codec-openjpeg` (`1.3.6`)
- **OpenJPEG upstream license:** BSD-2-Clause — https://www.openjpeg.org / https://github.com/uclouvain/openjpeg
- **JS/WASM wrapper license:** MIT — https://github.com/cornerstonejs/codecs
- **Bundled WASM assets:**
  - `assets/wasm/openjpegwasm_decode.wasm` / `assets/wasm/openjpegwasm_decode.js`
  - `assets/wasm/openjpegwasm.wasm` / `assets/wasm/openjpegwasm.js`

### `geotiff` (`3.0.5`)
- **License:** MIT
- **Upstream:** https://github.com/geotiffjs/geotiff.js

### `zarrita` (`0.7.7`)
- **License:** MIT
- **Upstream:** https://github.com/manzt/zarrita.js

### `numcodecs` (`0.3.2`)
- **License:** MIT
- **Upstream:** https://github.com/manzt/numcodecs.js

### `fzstd` (`0.1.1`)
- **License:** MIT
- **Upstream:** https://github.com/101arrowz/fzstd

### `dicom-parser` (`1.8.21`)
- **License:** MIT
- **Upstream:** https://github.com/cornerstonejs/dicomParser

### `react` (`18.3.1`) & `react-dom` (`18.3.1`)
- **License:** MIT
- **Upstream:** https://github.com/facebook/react

### `lucide-react` (`1.96.0`)
- **License:** ISC
- **Upstream:** https://lucide.dev
