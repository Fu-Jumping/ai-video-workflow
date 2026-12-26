# Third-Party Notices and License Attributions

**CraneFilm** itself is licensed under the **MIT License** (see [`LICENSE`](LICENSE)).

When building or distributing **CraneFilm** (`apps/desktop`) and the documentation site (`docs/`), the software incorporates or ships alongside third-party open-source components and fonts that retain their own respective licenses. Full license texts and build notices bundled inside the Windows desktop installer are maintained in [`apps/desktop/resources/LICENSES/`](apps/desktop/resources/LICENSES/) (and installed to `resources/LICENSES/` in every packaged distribution).

> **FFmpeg LGPL Notice:** This software uses libraries from the FFmpeg project under the **LGPLv2.1**.

---

## 1. Media Transcoding & Subtitle Rendering Stack (Bundled in Desktop Installers)

The Windows x64 Desktop release bundles a pure-LGPL shared-library build of FFmpeg produced cleanly in CI by [`.github/workflows/build-ffmpeg-lgpl.yml`](.github/workflows/build-ffmpeg-lgpl.yml) (`--disable-gpl --disable-nonfree --enable-shared --disable-static`). Each release archives the exact matching `ffmpeg-7.1.1.tar.xz` source tarball and `SHA256SUMS.txt` alongside the installer in compliance with LGPL-2.1 Section 6.

| Component | Version | Purpose | License | Bundled Notice / Full Text |
| --- | --- | --- | --- | --- |
| **FFmpeg** (shared LGPL build) | `7.1.1` | Video/audio decoding, filtering, ASS subtitle burn-in, MP4 muxing | **LGPL-2.1-or-later** | `apps/desktop/resources/LICENSES/LGPL-2.1.txt`<br>`apps/desktop/resources/LICENSES/FFMPEG-SOURCES-AND-BUILD.md` |
| **Cisco OpenH264** (official precompiled binary) | `2.6.0` | Software fallback H.264 encoder (`libopenh264`) | **BSD-2-Clause** + Cisco Binary License | `apps/desktop/resources/LICENSES/OpenH264-BSD-2-Clause.txt` |
| **Noto Sans CJK SC** (`NotoSansCJKsc-Regular.otf`) | Upstream pinned SHA-256 | Bundled Simplified Chinese & Latin subtitle rendering font | **SIL Open Font License 1.1 (OFL-1.1)** | `apps/desktop/resources/LICENSES/SIL-OFL-1.1.txt` |
| **FreeType** | MSYS2 MINGW64 | Font rasterization for subtitle rendering | **FreeType License (FTL)** | `apps/desktop/resources/LICENSES/FreeType-FTL.txt` |
| **libass** | MSYS2 MINGW64 | ASS/SSA subtitle parsing and rendering | **ISC License** | `apps/desktop/resources/LICENSES/libass-ISC.txt` |
| **HarfBuzz** | MSYS2 MINGW64 | Complex CJK & Latin text shaping | **Old MIT License** | `apps/desktop/resources/LICENSES/HarfBuzz-MIT.txt` |
| **FriBidi** | MSYS2 MINGW64 | Unicode bidirectional text layout | **LGPL-2.1-or-later** | `apps/desktop/resources/LICENSES/LGPL-2.1.txt` |
| **libxml2** | MSYS2 MINGW64 | XML parsing for fontconfig / `libass` | **MIT License** | `apps/desktop/resources/LICENSES/libxml2-MIT.txt` |
| **MinGW-w64 Runtime** (`libwinpthread-1.dll`, `libgcc_s_seh-1.dll`, `libstdc++-6.dll`) | MSYS2 MINGW64 | Windows shared GCC/C++ runtime DLLs | **ZPL-2.1** / Public Domain / **GCC Runtime Library Exception** | `apps/desktop/resources/LICENSES/THIRD_PARTY_NOTICES.md` |

### Required Upstream Attributions

- **FreeType**: Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved.
- **Cisco OpenH264**: The `openh264-2.6.0-win64.dll` binary is fetched precompiled from Cisco (`https://ciscobinary.openh264.org/`) with strict SHA-256 verification and is never rebuilt from source, preserving Cisco's MPEG LA patent indemnification.
- **FFmpeg LGPL Relinking & Source Availability**: Because FFmpeg and FriBidi are dynamically linked as `.dll` shared libraries inside `resources/ffmpeg/win32-x64/bin/`, users can inspect or replace those shared libraries in accordance with LGPL-2.1. Exact build flags and source archive instructions are documented in [`apps/desktop/resources/LICENSES/FFMPEG-SOURCES-AND-BUILD.md`](apps/desktop/resources/LICENSES/FFMPEG-SOURCES-AND-BUILD.md).

---

## 2. Core Application Frameworks, Icons, Fonts & Documentation Tooling

Key direct open-source dependencies declared in `package.json`, `apps/cli/package.json`, and `apps/desktop/package.json`:

| Component | Purpose | License |
| --- | --- | --- |
| **Electron** (includes Chromium & Node.js) | Desktop application shell (`LICENSES.chromium.html` ships inside every packaged build) | **MIT** (Chromium components under BSD/MIT/LGPL as listed in `LICENSES.chromium.html`) |
| **React** & **React DOM** | Desktop workbench UI rendering | **MIT** |
| **Lucide** (`lucide-react`) | Desktop UI icon library | **ISC** |
| **VitePress** | Bilingual static documentation site generator | **MIT** |
| **Model Context Protocol TypeScript SDK** (`@modelcontextprotocol/sdk`) | Local STDIO MCP server implementation | **MIT** |
| **Commander** (`commander`) & **@inquirer/prompts** | CLI command routing and interactive prompts | **MIT** |
| **Zod** (`zod`) & **yaml** | Schema validation and YAML parsing | **MIT** / **ISC** |
| **Tailwind CSS** (`tailwindcss`, `@tailwindcss/vite`) & **diff** | Styling utilities and structured field-level diff computation | **MIT** / **BSD-3-Clause** |
| **Class Variance Authority** (`class-variance-authority` `0.7.1`) | Component variant styling helper | **Apache-2.0** |
| **clsx** (`clsx` `2.1.1`) & **tailwind-merge** (`tailwind-merge` `3.7.0`) | Conditional class composition and Tailwind class merging | **MIT** |
| **react-markdown** (`react-markdown` `10.1.0`) & **remark-gfm** (`remark-gfm` `4.0.1`) | Markdown and GitHub Flavored Markdown rendering in Desktop workbench | **MIT** |
| **fs-extra** (`fs-extra` `11.3.5`) | Cross-platform filesystem utilities for CLI | **MIT** |
| **Geist Sans** (`@fontsource/geist-sans`) & **JetBrains Mono** (`@fontsource-variable/jetbrains-mono`) | Bundled UI and monospace code fonts | **SIL Open Font License 1.1 (OFL-1.1)** |
| **TypeScript**, **Vitest**, **tsup**, **electron-vite**, **electron-builder** | Build, bundling, and automated test toolchain | **Apache-2.0** / **MIT** |

---

## 3. Project-Authored Visual Assets

All visual artwork tracked in this repository is authored specifically for **CraneFilm**, registered in `scripts/audit-public-release.mjs` (`REGISTERED_ASSETS`), and released under the repository's [MIT License](LICENSE):

- `.github/assets/banner.png` — English repository README hero banner
- `.github/assets/banner-zh.png` — Simplified Chinese repository README hero banner
- `.github/assets/logo.png` — Repository emblem and social preview logo
- `apps/desktop/build/icon.png` — CraneFilm Desktop application window and installer icon
- `apps/desktop/build/icon.ico` — CraneFilm Desktop Windows application and NSIS installer icon
- `apps/desktop/src/ui/assets/logo.svg` — CraneFilm Desktop vector brand emblem
- `apps/desktop/src/ui/assets/all-references-fan.png` — Desktop workbench reference fan illustration
- `apps/desktop/src/ui/assets/empty-reference-frame.png` — Desktop workbench empty reference frame illustration
- `docs/public/logo.svg` — VitePress documentation site vector logo
- `docs/en/contributors/assets/cranefilm-detailed-process.svg` — Public English contributor documentation workflow diagram
- `docs/zh/contributors/assets/cranefilm-detailed-process.svg` — Public Simplified Chinese contributor documentation workflow diagram

---

## 4. Detailed Packaged License Bundle

For complete verbatim license texts shipped with CraneFilm installers, refer directly to [`apps/desktop/resources/LICENSES/THIRD_PARTY_NOTICES.md`](apps/desktop/resources/LICENSES/THIRD_PARTY_NOTICES.md) and the accompanying license text files in [`apps/desktop/resources/LICENSES/`](apps/desktop/resources/LICENSES/).
