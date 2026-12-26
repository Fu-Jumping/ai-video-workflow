# Third-Party Notices and Asset Attributions

This software uses libraries from the FFmpeg project under the LGPLv2.1.

## 1. Media Transcoding & Subtitle Rendering Stack (Bundled External Resources)

| Component | Purpose | License | Notice / Full Text File | Bundled Location |
| :--- | :--- | :--- | :--- | :--- |
| **FFmpeg** (`7.1.1`, shared LGPL build) | Video/audio decoding, filtering, MP4 muxing | LGPL-2.1-or-later | `LICENSES/LGPL-2.1.txt`, `LICENSES/FFMPEG-SOURCES-AND-BUILD.md` | `ffmpeg/win32-x64/bin/` |
| **FreeType** | Font rasterization for subtitle rendering | FreeType License (FTL) | `LICENSES/FreeType-FTL.txt` | `ffmpeg/win32-x64/bin/` |
| **libass** | ASS/SSA subtitle parsing and rendering | ISC License | `LICENSES/libass-ISC.txt` | `ffmpeg/win32-x64/bin/` |
| **HarfBuzz** | Complex text shaping (CJK & Latin) | Old MIT License | `LICENSES/HarfBuzz-MIT.txt` | `ffmpeg/win32-x64/bin/` |
| **FriBidi** | Unicode bidirectional text support | LGPL-2.1-or-later | `LICENSES/LGPL-2.1.txt` | `ffmpeg/win32-x64/bin/` |
| **OpenH264** (Cisco precompiled binary) | Fallback H.264 encoder (`libopenh264`) | BSD-2-Clause + Cisco Binary License | `LICENSES/OpenH264-BSD-2-Clause.txt` | `ffmpeg/win32-x64/bin/` |
| **libxml2** | XML parsing for `libass` / subtitle fontconfig bindings | MIT License | `LICENSES/libxml2-MIT.txt` | `ffmpeg/win32-x64/bin/` |
| **MinGW-w64 Runtime** (`libwinpthread-1.dll`, `libgcc_s_seh-1.dll`, `libstdc++-6.dll`) | Windows GCC/C++ shared runtime DLLs | ZPL-2.1 / Public Domain / GCC Runtime Library Exception | Bundled toolchain runtime notices | `ffmpeg/win32-x64/bin/` |
| **Noto Sans CJK SC** (`NotoSansCJKsc-Regular.otf`) | Bundled Chinese/Latin subtitle font | SIL Open Font License 1.1 | `LICENSES/SIL-OFL-1.1.txt` | `ffmpeg/win32-x64/fonts/` |

### FreeType Required Attribution

Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved.

### OpenH264 Binary Notice

The `openh264-*.dll` binary is downloaded precompiled from Cisco (`https://ciscobinary.openh264.org/`) with checksum verification rather than compiled from source so Cisco's MPEG LA patent indemnity continues to apply.

## 2. Project-Authored Visual Assets

All project-authored visual artwork registered in `scripts/audit-public-release.mjs` (`REGISTERED_ASSETS`) is created specifically for CraneFilm and distributed under the root repository MIT license (`LICENSE`):

### Desktop-Bundled Icons & UI Artwork

- `apps/desktop/build/icon.png` — CraneFilm Desktop application window and installer icon
- `apps/desktop/build/icon.ico` — CraneFilm Desktop Windows application and NSIS installer icon
- `apps/desktop/src/ui/assets/logo.svg` — CraneFilm Desktop vector brand emblem
- `apps/desktop/src/ui/assets/all-references-fan.png` — Desktop workbench reference fan illustration
- `apps/desktop/src/ui/assets/empty-reference-frame.png` — Desktop workbench empty reference frame illustration

### Repository & Documentation Artwork

- `.github/assets/banner.png` — English repository README hero banner
- `.github/assets/banner-zh.png` — Simplified Chinese repository README hero banner
- `.github/assets/logo.png` — Repository emblem and social preview logo
- `docs/public/logo.svg` — VitePress documentation site vector logo
- `docs/en/contributors/assets/cranefilm-detailed-process.svg` — Public English contributor documentation workflow diagram
- `docs/zh/contributors/assets/cranefilm-detailed-process.svg` — Public Simplified Chinese contributor documentation workflow diagram

## 3. Application Shell & Node Dependencies

- CraneFilm is built on Electron / Chromium / Node.js and direct npm packages declared in `package.json`, `apps/cli/package.json`, and `apps/desktop/package.json` (including Apache-2.0 `class-variance-authority` and MIT/ISC packages such as `react`, `react-dom`, `lucide-react`, `react-markdown`, `remark-gfm`, `clsx`, `tailwind-merge`, `fs-extra`, `zod`, `yaml`, `commander`, and `diff`). Chromium/Electron third-party licenses ship alongside the Electron distribution (`LICENSES.chromium.html`).
- Root application source code is licensed under the MIT License (`LICENSE`).
