# FFmpeg Sources, Build Configuration, and Shared Library Replacement Guide

This software uses libraries from the FFmpeg project under the LGPLv2.1.

## 1. Exact Matching Source Code & Build Configuration

- **Component**: FFmpeg (`win32-x64` shared build)
- **Pinned Upstream Version**: `7.1.1`
- **Upstream Source Archive**: `https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.xz`
- **Upstream Source SHA-256**: `733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1`
- **Archived Build Configuration**: `resources/ffmpeg/win32-x64/BUILD_CONFIG.txt` (relative to application `resources/` directory)
- **CI Source Bundle**: Produced and uploaded alongside every Windows release build by `.github/workflows/build-ffmpeg-lgpl.yml` (contains exact source archive, `BUILD_CONFIG.txt`, and built shared DLL artifacts).

## 2. Pure LGPL Shared Library Configure Parameters

CraneFilm configures FFmpeg strictly under LGPL v2.1+ with shared libraries and zero GPL or nonfree components:

```sh
./configure \
  --arch=x86_64 \
  --target-os=mingw64 \
  --disable-gpl \
  --disable-nonfree \
  --enable-shared \
  --disable-static \
  --disable-programs \
  --enable-ffmpeg \
  --disable-doc \
  --disable-debug \
  --disable-everything \
  --enable-mediafoundation \
  --enable-protocol=file,concat \
  --enable-indev=lavfi \
  --enable-decoder=png,mjpeg,webp,gif,bmp,h264,hevc,vp8,vp9,aac,mp3,opus,vorbis,flac,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,pcm_u8,rawvideo,wrapped_avframe \
  --enable-demuxer=mov,matroska,ogg,image2,concat,wav,mp3,aac,flac,gif \
  --enable-parser=h264,hevc,vp8,vp9,aac,mpegaudio,opus \
  --enable-encoder=aac,h264_mf,libopenh264,png,mjpeg \
  --enable-muxer=mp4,mov,wav \
  --enable-bsf=aac_adtstoasc,h264_mp4toannexb \
  --enable-filter=scale,crop,pad,fps,setsar,setdar,format,concat,subtitles,ass,apad,amix,aresample,aformat,null,anull,anullsrc,color,volume,atrim,asetpts,afade,adelay,alimiter,tpad,aloop \
  --enable-libopenh264 \
  --enable-libass \
  --enable-libfreetype \
  --enable-libfribidi \
  --enable-libharfbuzz \
  --enable-libxml2
```

Notes:
- Subtitle rendering relies on `libass` paired with `FreeType`, `FriBidi`, `HarfBuzz`, Windows DirectWrite font provider, and the bundled SIL OFL 1.1 font `NotoSansCJKsc-Regular.otf`.
- H.264 video output uses Windows Media Foundation (`h264_mf`) or Cisco's precompiled `libopenh264` binary module (covered by Cisco's OpenH264 Binary License).

## 3. User Rights Under LGPL v2.1 (Modification, Replacement, and Debugging)

Under Section 6 of the GNU Lesser General Public License version 2.1 (`LGPL-2.1.txt`):

1. You have full freedom to modify, rebuild, replace, or update any LGPL-licensed FFmpeg shared library (`avcodec-*.dll`, `avformat-*.dll`, `avutil-*.dll`, `avfilter-*.dll`, `swscale-*.dll`, `swresample-*.dll`, and dependency DLLs) bundled with CraneFilm.
2. Modification and reverse-engineering of CraneFilm binaries solely for debugging your modifications and maintaining compatibility with modified LGPL libraries are expressly permitted.

## 4. Step-by-Step Windows Shared Library Replacement Instructions

1. Close CraneFilm completely.
2. Locate the bundled FFmpeg directory inside your CraneFilm installation folder:
   `<install-dir>\resources\ffmpeg\win32-x64\bin\`
3. Build or obtain ABI-compatible LGPL FFmpeg shared DLLs (`x86_64`, MinGW-w64) keeping the original FFmpeg DLL naming layout (`avcodec-*.dll`, `avformat-*.dll`, `avutil-*.dll`, `avfilter-*.dll`, `swscale-*.dll`, `swresample-*.dll`, plus supporting runtime DLLs).
4. Back up the existing DLL files and copy your replacement DLL files (or replacement `ffmpeg.exe` + DLL set) into `<install-dir>\resources\ffmpeg\win32-x64\bin\`.
5. Alternatively, without modifying the installation folder, open **CraneFilm → 设置 → 关于与诊断 → 本地 FFmpeg 视频合成工具（高级可选）** and select your custom `ffmpeg.exe`, then click **检测版本** to verify it before exporting.
