# FFmpeg Windows x64 Bundled Runtime Directory (`win32-x64`)

This directory stages the **pure LGPL v2.1+ shared-library build of FFmpeg** for AVW Desktop on Windows x64:

- `BUILD_CONFIG.txt`: Pinned upstream version, SHA-256 metadata, and pure LGPL configure flags (`--disable-gpl --disable-nonfree --enable-shared --disable-static`).
- `bin/` *(Git-ignored, staged by `.github/workflows/build-ffmpeg-lgpl.yml` before installer packaging)*:
  - `ffmpeg.exe`
  - Shared FFmpeg DLLs keeping upstream names (`avcodec-*.dll`, `avformat-*.dll`, `avutil-*.dll`, `avfilter-*.dll`, `swscale-*.dll`, `swresample-*.dll`)
  - Shared dependency DLLs (`libass-*.dll`, `libfreetype-*.dll`, `libfribidi-*.dll`, `libharfbuzz-*.dll`, `openh264-*.dll` prebuilt Cisco binary, MinGW runtime DLLs)
- `fonts/` *(Git-ignored, staged by CI)*:
  - `NotoSansCJKsc-Regular.otf` (SIL Open Font License 1.1)

## Compliance & Replacement

- All `.exe`, `.dll`, `.otf`, and `.ttf` binaries are excluded from Git tracking via `apps/desktop/.gitignore`.
- See `../../LICENSES/FFMPEG-SOURCES-AND-BUILD.md` for source download details and step-by-step instructions for replacing shared LGPL DLLs on Windows.
- During local development without `bin/` populated, AVW Desktop falls back to system `PATH` or an explicitly configured external `ffmpeg.exe` in **设置 → 关于与诊断**.
