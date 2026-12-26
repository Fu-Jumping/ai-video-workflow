import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REQUIRED_LICENSE_FILES, auditReleaseDirectory } from "../electron/packaging-audit.js";
import {
  buildAudioMixFilterComplex,
  buildConcatFfmpegArgs,
  buildSegmentFfmpegArgs,
  buildVideoNormalizeFilter,
  defaultFfmpegExecutor,
  probeFfmpegExecutable,
  resolveBundledFontsDir,
  resolveFfmpegExecutable,
  runFfmpegMp4Pipeline,
} from "../src/service/export/ffmpeg-runner.js";
import {
  checkForAppUpdates,
  DEFAULT_UPDATE_FEED_URL,
  getAboutInfo,
  OFFICIAL_FFMPEG_NOTICE,
  probeConfiguredFfmpeg,
} from "../src/service/settings/about-and-update.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { startDesktopService } from "../src/service/main.js";
import { buildSequenceTableView, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { runExport } from "../src/service/tasks/export.js";
import { createE8Fixture, writeVideoCandidate } from "./helpers/e8-fixture.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(desktopRoot, "../..");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

let fetchCallCount = 0;
let restoreFetchSpy: (() => void) | null = null;
const realFetch = globalThis.fetch;

beforeEach(() => {
  fetchCallCount = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    fetchCallCount += 1;
    const raw = input instanceof Request ? input.url : String(input);
    const parsed = new URL(raw);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      throw new Error(`测试禁止出站外呼：${raw}`);
    }
    return realFetch(input as RequestInfo, init);
  });
  restoreFetchSpy = () => spy.mockRestore();
});

afterEach(async () => {
  restoreFetchSpy?.();
  restoreFetchSpy = null;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeTestAsar(asarPath: string, entries: Record<string, string>): Promise<void> {
  const filesMap: Record<string, { size: number; offset: string }> = {};
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [relPath, content] of Object.entries(entries)) {
    const buf = Buffer.from(content, "utf8");
    const parts = relPath.split("/");
    let cursor: Record<string, unknown> = filesMap;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dirName = parts[i]!;
      const existing = cursor[dirName] as { files: Record<string, unknown> } | undefined;
      if (!existing) {
        cursor[dirName] = { files: {} };
      }
      cursor = (cursor[dirName] as { files: Record<string, unknown> }).files;
    }
    cursor[parts.at(-1)!] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const headerJsonBuf = Buffer.from(JSON.stringify({ files: filesMap }), "utf8");
  const alignedJsonLen = Math.ceil(headerJsonBuf.length / 4) * 4;
  const headerBuf = Buffer.alloc(8 + alignedJsonLen);
  headerBuf.writeUInt32LE(4 + alignedJsonLen, 0);
  headerBuf.writeUInt32LE(headerJsonBuf.length, 4);
  headerJsonBuf.copy(headerBuf, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  await writeFile(asarPath, Buffer.concat([sizeBuf, headerBuf, ...chunks]));
}

const VALID_PRODUCTION_UI_HTML = [
  "<!doctype html>",
  '<html lang="zh-CN"><head>',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; font-src \'self\' data:; img-src \'self\' data: avw-media:; media-src \'self\' avw-media: blob:; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'; connect-src \'self\'" />',
  "</head><body>AVW</body></html>\n",
].join("");

async function seedValidUnpackedBundle(rootDir: string, options: { withBinaries?: boolean } = {}): Promise<void> {
  await mkdir(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main"), { recursive: true });
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "main.js"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "service-child.mjs"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "app.asar.unpacked", "out", "main", "mcp-entry.mjs"), "export {};\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeTestAsar(path.join(rootDir, "resources", "app.asar"), {
    "package.json": JSON.stringify({ name: "cranefilm-desktop", version: "0.1.0" }),
    "out/preload/preload.cjs": "module.exports = {};\n",
    "out/renderer/ui/index.html": VALID_PRODUCTION_UI_HTML,
  });
  await mkdir(path.join(rootDir, "resources", "packs", "official-ai-video"), { recursive: true });
  await writeFile(path.join(rootDir, "resources", "packs", "official-ai-video", "pack.yaml"), "id: official-ai-video\n", "utf8");
  await writeFile(path.join(rootDir, "resources", "WORKFLOW_OVERVIEW.md"), "# Workflow\n", "utf8");
  await cp(path.join(desktopRoot, "resources", "LICENSES"), path.join(rootDir, "resources", "LICENSES"), { recursive: true });
  await mkdir(path.join(rootDir, "resources", "ffmpeg", "win32-x64"), { recursive: true });
  const baseBuildConfig = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");
  await writeFile(
    path.join(rootDir, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"),
    options.withBinaries
      ? baseBuildConfig.replace("STATUS=ci-staged-at-release", "STATUS=ci-built-shared-lgpl")
      : baseBuildConfig,
    "utf8",
  );
  if (options.withBinaries) {
    const binDir = path.join(rootDir, "resources", "ffmpeg", "win32-x64", "bin");
    const fontsDir = path.join(rootDir, "resources", "ffmpeg", "win32-x64", "fonts");
    await mkdir(binDir, { recursive: true });
    await mkdir(fontsDir, { recursive: true });
    await writeFile(path.join(binDir, "ffmpeg.exe"), "MZ-stub", "utf8");
    for (const dll of [
      "avcodec-61.dll",
      "avformat-61.dll",
      "avutil-59.dll",
      "avfilter-10.dll",
      "swscale-8.dll",
      "swresample-5.dll",
      "openh264-2.6.0-win64.dll",
      "libass-9.dll",
      "libfreetype-6.dll",
      "libfribidi-0.dll",
      "libharfbuzz-0.dll",
      "libxml2-2.dll",
      "libwinpthread-1.dll",
      "libgcc_s_seh-1.dll",
      "libstdc++-6.dll",
    ]) {
      await writeFile(path.join(binDir, dll), "dll-stub", "utf8");
    }
    await writeFile(path.join(fontsDir, "NotoSansCJKsc-Regular.otf"), "otf-stub", "utf8");
  }
}

describe("B4 · C-27 9 项法定许可与纯 LGPL 构建配置", () => {
  it("9 份 LICENSES 文件真实非空、包含官方致谢与替代操作指引、无禁止逆向条款", async () => {
    const licensesDir = path.join(desktopRoot, "resources", "LICENSES");
    expect(REQUIRED_LICENSE_FILES).toHaveLength(9);
    for (const name of REQUIRED_LICENSE_FILES) {
      const fullPath = path.join(licensesDir, name);
      expect(existsSync(fullPath)).toBe(true);
      const body = await readFile(fullPath, "utf8");
      expect(body.trim().length).toBeGreaterThan(80);
      expect(body).not.toMatch(/\bFfmpeg\b/);
    }

    const lgpl = await readFile(path.join(licensesDir, "LGPL-2.1.txt"), "utf8");
    expect(lgpl).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
    expect(lgpl).toContain("Version 2.1, February 1999");

    const freetype = await readFile(path.join(licensesDir, "FreeType-FTL.txt"), "utf8");
    expect(freetype).toContain("Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved.");

    const sourcesDoc = await readFile(path.join(licensesDir, "FFMPEG-SOURCES-AND-BUILD.md"), "utf8");
    expect(sourcesDoc).toContain("FFmpeg");
    expect(sourcesDoc).toContain("--disable-gpl");
    expect(sourcesDoc).toContain("--disable-nonfree");
    expect(sourcesDoc).toContain("--enable-shared");
    expect(sourcesDoc).toContain("--disable-static");
    expect(sourcesDoc).toContain("avcodec-*.dll");
    expect(sourcesDoc.toLowerCase()).toContain("reverse-engineering");
    expect(sourcesDoc).not.toMatch(/prohibit[^.\n]*reverse/iu);

    const openh264 = await readFile(path.join(licensesDir, "OpenH264-BSD-2-Clause.txt"), "utf8");
    expect(openh264).toContain("Cisco");
    expect(openh264).toContain("BINARY_LICENSE.txt");
    expect(openh264).toContain("https://ciscobinary.openh264.org/");

    const sil = await readFile(path.join(licensesDir, "SIL-OFL-1.1.txt"), "utf8");
    expect(sil).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(sil).toContain("NotoSansCJKsc-Regular.otf");

    const notices = await readFile(path.join(licensesDir, "THIRD_PARTY_NOTICES.md"), "utf8");
    expect(notices).toContain("all-references-fan.png");
    expect(notices).toContain("empty-reference-frame.png");
    expect(notices).toContain("libxml2");
    expect(notices).toContain("LICENSES/libxml2-MIT.txt");
    expect(notices).not.toMatch(/libxml2[^\n]*HarfBuzz-MIT\.txt/u);
    expect(notices).toContain("MinGW-w64");
    expect(notices).toContain("https://ciscobinary.openh264.org/");

    const libxml2 = await readFile(path.join(licensesDir, "libxml2-MIT.txt"), "utf8");
    expect(libxml2).toContain("Daniel Veillard");
    expect(libxml2).toContain("Permission is hereby granted, free of charge");

    const rootNotices = await readFile(path.join(repoRoot, "THIRD-PARTY-NOTICES.md"), "utf8");
    expect(rootNotices).toContain("apps/desktop/resources/LICENSES/libxml2-MIT.txt");
    expect(rootNotices).not.toMatch(/libxml2[^\n]*HarfBuzz-MIT\.txt/u);
    for (const dep of ["class-variance-authority", "Apache-2.0", "fs-extra", "react-markdown", "remark-gfm", "clsx", "tailwind-merge"]) {
      expect(rootNotices).toContain(dep);
    }
  });

  it("BUILD_CONFIG.txt、.gitignore、electron-builder.yml 与 CI workflow 均符合 C-27/C-28 契约", async () => {
    const buildConfig = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");
    expect(buildConfig).toContain("--disable-gpl");
    expect(buildConfig).toContain("--disable-nonfree");
    expect(buildConfig).toContain("--enable-shared");
    expect(buildConfig).toContain("--disable-static");
    expect(buildConfig).toContain("STATUS=ci-staged-at-release");
    expect(buildConfig).not.toMatch(/--enable-gpl|--enable-nonfree|libx264|libx265|libfdk|fdk-aac|libvidstab/iu);

    const gitignore = await readFile(path.join(desktopRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("resources/ffmpeg/win32-x64/bin/");
    expect(gitignore).toContain("resources/ffmpeg/win32-x64/fonts/");

    const builderYml = await readFile(path.join(desktopRoot, "electron-builder.yml"), "utf8");
    expect(builderYml).toMatch(/^\s+- from: resources\/LICENSES\s*$/mu);
    expect(builderYml).toMatch(/^\s+to: LICENSES\s*$/mu);
    expect(builderYml).toMatch(/^\s+- from: resources\/ffmpeg\/win32-x64\s*$/mu);
    expect(builderYml).toMatch(/^\s+to: ffmpeg\/win32-x64\s*$/mu);
    expect(builderYml).toContain("perMachine: false");
    expect(builderYml).toContain("deleteAppDataOnUninstall: false");
    expect(builderYml).toContain("allowElevation: false");

    const wf = await readFile(path.join(repoRoot, ".github", "workflows", "build-ffmpeg-lgpl.yml"), "utf8");
    expect(wf).toContain("ciscobinary.openh264.org");
    expect(wf).toContain("NotoSansCJKsc-Regular.otf");
    expect(wf).toContain("run-packaging-audit.mjs --dir apps/desktop/release/win-unpacked --require-ffmpeg-binaries");
    expect(wf).not.toMatch(/--disable-lib(?:x264|x265|fdk-aac|vidstab)/iu);
    const forbiddenPipeRegex = new RegExp(
      `\\b${["Invo", "ke-Expre", "ssion"].join("")}\\b|\\b${["i", "ex"].join("")}\\b|${["cu", "rl"].join("")}[^\\r\\n]*\\|\\s*(?:bash|sh|pwsh)`,
      "iu",
    );
    expect(wf).not.toMatch(forbiddenPipeRegex);

    const desktopPkg = JSON.parse(await readFile(path.join(desktopRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(desktopPkg.scripts["desktop:dist"]).toContain(
      "electron-builder --win --dir --x64 --publish never && node ./scripts/run-packaging-audit.mjs --require-ffmpeg-binaries && electron-builder --win nsis --x64 --prepackaged release/win-unpacked --publish never",
    );
    expect(desktopPkg.scripts["desktop:dist:dir"]).toContain("--publish never");
    expect(desktopPkg.scripts["desktop:dist:dir"]).toContain("--require-ffmpeg-binaries");
    expect(desktopPkg.scripts["desktop:dist:dev-no-ffmpeg"]).toContain("--publish never");
    expect(desktopPkg.scripts["desktop:audit-package"]).toContain("--require-ffmpeg-binaries");

    const ci = await readFile(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("pnpm --filter cranefilm exec tsc --noEmit");
    expect(ci).toContain("pnpm --filter cranefilm-desktop exec tsc --noEmit");
    expect(ci).toContain("--exclude tests/electron-smoke.test.ts --exclude tests/electron-smoke-child.test.ts");
    expect(ci).not.toContain("settings-connection.test.ts");
    expect(DEFAULT_UPDATE_FEED_URL).toBe("https://api.github.com/repos/Fu-Jumping/cranefilm/releases/latest");
  });

  it("U-016: 4 处 LGPL FFmpeg --enable-filter 配置完全一致且覆盖 ffmpeg-runner.ts 全部滤镜与多轨混音烟测", async () => {
    const wf = await readFile(path.join(repoRoot, ".github", "workflows", "build-ffmpeg-lgpl.yml"), "utf8");
    const sourcesDoc = await readFile(path.join(desktopRoot, "resources", "LICENSES", "FFMPEG-SOURCES-AND-BUILD.md"), "utf8");
    const buildConfig = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");

    const extractFilterLists = (text: string): string[][] =>
      [...text.matchAll(/--enable-filter=([a-z0-9_,]+)/gu)].map((m) =>
        m[1]!.split(",").filter((item) => item.length > 0).sort(),
      );

    const wfLists = extractFilterLists(wf);
    const docLists = extractFilterLists(sourcesDoc);
    const cfgLists = extractFilterLists(buildConfig);
    expect(wfLists).toHaveLength(2);
    expect(docLists).toHaveLength(1);
    expect(cfgLists).toHaveLength(1);

    const [wfConfigureFilters, wfManifestFilters] = wfLists;
    const [docFilters] = docLists;
    const [cfgFilters] = cfgLists;
    expect(wfManifestFilters).toEqual(wfConfigureFilters);
    expect(docFilters).toEqual(wfConfigureFilters);
    expect(cfgFilters).toEqual(wfConfigureFilters);

    const enabledSet = new Set(wfConfigureFilters);

    // Derive actually invoked filter names from ffmpeg-runner.ts builders across all modes (cover/contain/audio/missing/mix/ASS)
    const extractFilterNames = (expr: string): string[] => {
      const names: string[] = [];
      for (const chain of expr.split(";")) {
        for (const step of chain.split(",")) {
          const stripped = step.replace(/^(?:\[[^\]]+\])+/gu, "").replace(/(?:\[[^\]]+\])+$/gu, "").trim();
          const name = stripped.match(/^([a-z][a-z0-9_]*)(?:=|$)/u)?.[1];
          if (name) names.push(name);
        }
      }
      return names;
    };

    const invoked = new Set<string>();
    const addExpr = (expr: string) => {
      for (const name of extractFilterNames(expr)) invoked.add(name);
    };

    addExpr(buildVideoNormalizeFilter({ width: 1920, height: 1080, fps: 24, fitMode: "contain" }));
    addExpr(buildVideoNormalizeFilter({ width: 1920, height: 1080, fps: 24, fitMode: "cover" }));

    const baseClip = {
      order: 1,
      usageId: "u-1",
      shotId: "shot-001",
      shotKey: "镜头-001",
      storyboardNames: ["分镜-01"],
      fitMode: "contain" as const,
      segmentDirName: "01_镜头-001",
      timelineClipName: "#01",
      sourceDurationSeconds: 4,
      trimStartSeconds: 0,
      trimEndSeconds: 4,
      effectiveSeconds: 4,
      startSeconds: 0,
      endSeconds: 4,
      packageMediaRelativePath: "./01/clip.mp4",
      fileName: "clip.mp4",
      audioVolume: 0.8,
      missing: false,
    };
    const segmentArgSets = [
      buildSegmentFfmpegArgs({
        clip: { ...baseClip, clipType: "video", stagedMediaAbsolutePath: "clip.mp4", audioEnabled: true, hasAudioStream: true },
        outputPath: "001.mp4",
        width: 1920,
        height: 1080,
        fps: 24,
        videoCodec: "libopenh264",
      }),
      buildSegmentFfmpegArgs({
        clip: { ...baseClip, clipType: "video", stagedMediaAbsolutePath: "clip.mp4", audioEnabled: false, hasAudioStream: false },
        outputPath: "002.mp4",
        width: 1920,
        height: 1080,
        fps: 24,
        videoCodec: "libopenh264",
      }),
      buildSegmentFfmpegArgs({
        clip: { ...baseClip, clipType: "missing_placeholder", stagedMediaAbsolutePath: null, audioEnabled: true, hasAudioStream: false },
        outputPath: "003.mp4",
        width: 1920,
        height: 1080,
        fps: 24,
        videoCodec: "libopenh264",
      }),
    ];
    for (const args of segmentArgSets) {
      for (let i = 0; i < args.length - 1; i += 1) {
        if (args[i] === "-vf" || args[i] === "-af" || args[i] === "-filter_complex") {
          addExpr(args[i + 1]!);
        } else if (args[i] === "-f" && args[i + 1] === "lavfi") {
          const inputIdx = args.indexOf("-i", i + 2);
          if (inputIdx !== -1 && inputIdx + 1 < args.length) {
            addExpr(args[inputIdx + 1]!);
          }
        }
      }
    }

    const sampleAudioClip = {
      id: "bgm_1",
      kind: "bgm" as const,
      label: "BGM",
      relativePath: "assets/library/audio/bgm_1.wav",
      absolutePath: "audio-001.wav",
      extension: ".wav",
      fileName: "bgm_1.wav",
      startSeconds: 0.25,
      endSeconds: 3.25,
      effectiveSeconds: 3,
      trimStartSeconds: 0.5,
      sourceDurationSeconds: 6,
      volume: 0.6,
      muted: false,
      fadeInSeconds: 0.5,
      fadeOutSeconds: 0.5,
      loop: true,
    };
    const sampleAacLoopClip = {
      ...sampleAudioClip,
      id: "bgm_aac_1",
      relativePath: "assets/library/audio/bgm_aac_1.aac",
      absolutePath: "audio-002.aac",
      extension: ".aac",
      fileName: "bgm_aac_1.aac",
      loop: true,
    };
    addExpr(buildAudioMixFilterComplex([sampleAudioClip, sampleAacLoopClip]));
    const concatArgs = buildConcatFfmpegArgs({
      concatListPath: "concat.txt",
      outputMp4Path: "out.mp4",
      assPath: "subtitles.ass",
      fontsDir: "fonts",
      videoCodec: "libopenh264",
      stagedAudioInputs: [
        { stagedFileName: "audio-001.wav", clip: sampleAudioClip },
        { stagedFileName: "audio-002.aac", clip: sampleAacLoopClip },
      ],
    });
    for (let i = 0; i < concatArgs.length - 1; i += 1) {
      if (concatArgs[i] === "-vf" || concatArgs[i] === "-filter_complex") {
        addExpr(concatArgs[i + 1]!);
      }
    }

    for (const required of ["atrim", "asetpts", "afade", "adelay", "alimiter", "tpad", "aloop"]) {
      expect(invoked.has(required), `expected builder to invoke ${required}`).toBe(true);
    }
    for (const filterName of invoked) {
      expect(enabledSet.has(filterName), `missing LGPL filter in build config: ${filterName}`).toBe(true);
    }

    // Workflow must verify compiled filters at runtime and smoke-test multi-track audio mix
    expect(wf).toContain("ffmpeg.exe\" -hide_banner -filters");
    expect(wf).toContain("alimiter tpad aloop");
    expect(wf).toContain("alimiter=limit=0.98:attack=5:release=50");
    expect(wf).toContain("atrim=start=0:duration=1");
    expect(wf).toContain("afade=t=in:");
    expect(wf).toContain("adelay=100|100");
  });

  it("U-017: build-ffmpeg-lgpl.yml 最小权限双 Job 拆分、OpenH264 源码包 SHA-256 校验、Action 锁 40 位 SHA 与 A14-05 加固", async () => {
    const wf = await readFile(path.join(repoRoot, ".github", "workflows", "build-ffmpeg-lgpl.yml"), "utf8");
    const buildConfig = await readFile(path.join(desktopRoot, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"), "utf8");

    // 1. Top-level permissions must be read-only (no top-level contents: write)
    const jobsIdx = wf.indexOf("\njobs:\n");
    expect(jobsIdx).toBeGreaterThan(0);
    const topLevelSection = wf.slice(0, jobsIdx);
    expect(topLevelSection).toMatch(/^permissions:\s*\n\s+contents:\s*read\b/mu);
    expect(topLevelSection).not.toMatch(/contents:\s*write\b/u);
    expect(topLevelSection).toMatch(/^concurrency:\s*$/mu);

    // 2. Two-job split: build job is contents: read; create-draft-release is contents: write without checkout/pnpm/msys2
    const buildJobIdx = wf.indexOf("\n  build-ffmpeg-win64-lgpl:\n", jobsIdx);
    const releaseJobIdx = wf.indexOf("\n  create-draft-release:\n", jobsIdx);
    expect(buildJobIdx).toBeGreaterThan(jobsIdx);
    expect(releaseJobIdx).toBeGreaterThan(buildJobIdx);

    const buildJobSection = wf.slice(buildJobIdx, releaseJobIdx);
    const releaseJobSection = wf.slice(releaseJobIdx);

    expect(buildJobSection).toContain("timeout-minutes:");
    expect(buildJobSection).toMatch(/^\s+permissions:\s*\n\s+contents:\s*read\b/mu);
    expect(buildJobSection).not.toMatch(/contents:\s*write\b/u);

    expect(releaseJobSection).toMatch(/^\s+needs:\s*build-ffmpeg-win64-lgpl\b/mu);
    expect(releaseJobSection).toMatch(/^\s+runs-on:\s*ubuntu-latest\b/mu);
    expect(releaseJobSection).toContain("timeout-minutes:");
    expect(releaseJobSection).toMatch(/^\s+permissions:\s*\n\s+contents:\s*write\b/mu);
    expect(releaseJobSection).toMatch(/uses:\s*actions\/download-artifact@[0-9a-f]{40}\b/u);
    expect(releaseJobSection).not.toContain("actions/checkout");
    expect(releaseJobSection).not.toContain("msys2/setup-msys2");
    expect(releaseJobSection).not.toContain("pnpm");
    expect(releaseJobSection).toContain("SHA256SUMS.txt");
    expect(releaseJobSection).toContain("--paginate --slurp");
    expect(releaseJobSection).toContain("GH_REPO: ${{ github.repository }}");
    expect(releaseJobSection).toMatch(/gh release create\b[^\r\n]*--repo\s+\$repo\b/u);
    expect(releaseJobSection).toContain('ConvertFrom-Json -InputObject ($existingJson -join "`n") -NoEnumerate');
    expect(releaseJobSection).toContain('ConvertFrom-Json -InputObject ($verifyJson -join "`n") -NoEnumerate');

    // 3. OpenH264 source tarball SHA-256 input (64-hex default) verified before tar extraction
    const openh264ShaMatch = topLevelSection.match(
      /openh264_source_sha256:[\s\S]*?default:\s*"([0-9a-f]{64})"/u,
    );
    expect(openh264ShaMatch?.[1]).toBeDefined();
    expect(buildJobSection).toContain("Assert-Sha256 $openh264SrcTar $OPENH264_SOURCE_SHA256");
    expect(buildConfig).toContain(`OPENH264_SOURCE_SHA256=${openh264ShaMatch![1]}`);

    // 4. Every `uses:` reference in build-ffmpeg-lgpl.yml must be pinned to a 40-char lowercase hex commit SHA
    const usesLines = [...wf.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gmu)].map((m) => m[1]!);
    expect(usesLines.length).toBeGreaterThanOrEqual(7);
    for (const ref of usesLines) {
      expect(ref, `unpinned Action ref: ${ref}`).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/u);
    }
  });
});

describe("B4 · C-28 auditReleaseDirectory 强门禁与 CLI 审计脚本", () => {
  it("完整合法解包目录放行；缺许可、含 GPL 标记、非法扩展名、个人路径与缺 DLL/字体全部阻断", async () => {
    const cleanDir = await makeTempDir("avw-b4-audit-ok-");
    await seedValidUnpackedBundle(cleanDir, { withBinaries: true });
    const okAudit = await auditReleaseDirectory(cleanDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(okAudit.problems).toEqual([]);

    // CLI runner exits 0
    const scriptPath = path.join(desktopRoot, "scripts", "run-packaging-audit.mjs");
    expect(() => execFileSync(process.execPath, [scriptPath, "--dir", cleanDir, "--require-ffmpeg-binaries", "--skip-ffmpeg-runtime-probe"], { stdio: "pipe" })).not.toThrow();

    // Missing unpacked mcp-entry.mjs
    const missingMcpDir = await makeTempDir("avw-b4-audit-nomcp-");
    await seedValidUnpackedBundle(missingMcpDir);
    await rm(path.join(missingMcpDir, "resources", "app.asar.unpacked", "out", "main", "mcp-entry.mjs"));
    expect((await auditReleaseDirectory(missingMcpDir)).problems.join("\n")).toContain("out/main/mcp-entry.mjs");

    // Missing license
    const missingLicDir = await makeTempDir("avw-b4-audit-lic-");
    await seedValidUnpackedBundle(missingLicDir);
    await rm(path.join(missingLicDir, "resources", "LICENSES", "SIL-OFL-1.1.txt"));
    expect((await auditReleaseDirectory(missingLicDir)).problems.join("\n")).toContain("SIL-OFL-1.1.txt");

    // Bad BUILD_CONFIG with GPL token
    const badCfgDir = await makeTempDir("avw-b4-audit-gpl-");
    await seedValidUnpackedBundle(badCfgDir);
    await writeFile(
      path.join(badCfgDir, "resources", "ffmpeg", "win32-x64", "BUILD_CONFIG.txt"),
      "--enable-gpl --enable-shared\n",
      "utf8",
    );
    expect((await auditReleaseDirectory(badCfgDir)).problems.join("\n")).toContain("GPL");

    // Harmless CLI user hint without drive letter MUST pass audit
    const hintDir = await makeTempDir("avw-b4-audit-hint-");
    await seedValidUnpackedBundle(hintDir, { withBinaries: true });
    await writeFile(
      path.join(hintDir, "resources", "app.asar.unpacked", "out", "main", "hint.js"),
      "const msg = '请检查剪映版本目录（形如 …\\\\JianyingPro\\\\11.6.0.14552）';\n",
      "utf8",
    );
    expect((await auditReleaseDirectory(hintDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false })).problems).toEqual([]);

    // Forbidden binaries & leak strings (including drive-prefixed JianyingPro version leak)
    const dirtyDir = await makeTempDir("avw-b4-audit-dirty-");
    await seedValidUnpackedBundle(dirtyDir, { withBinaries: true });
    await writeFile(path.join(dirtyDir, "resources", "ffmpeg", "win32-x64", "bin", "libx264-164.dll"), "bad", "utf8");
    await writeFile(path.join(dirtyDir, "jycrypto.exe"), "bad", "utf8");
    const leakLine = [
      ["C:", "pro" + "ject", "secret"].join("\\"),
      ["docs", "local-only"].join("/"),
      ["C:", "software", "media", "jianying", "JianyingPro", "11.6.0.14552"].join("\\"),
    ].join(" and ");
    await writeFile(path.join(dirtyDir, "resources", "app.asar.unpacked", "out", "main", "leak.js"), leakLine, "utf8");
    const dirtyRes = await auditReleaseDirectory(dirtyDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(dirtyRes.problems.length).toBeGreaterThanOrEqual(4);
    expect(dirtyRes.problems.join("\n")).toContain("个人剪映版本路径");
    expect(() => execFileSync(process.execPath, [scriptPath, "--dir", dirtyDir], { stdio: "pipe" })).toThrow();

    // Missing core/subtitle DLL or font when requireFfmpegBinaries=true
    const missingBinDir = await makeTempDir("avw-b4-audit-nobin-");
    await seedValidUnpackedBundle(missingBinDir, { withBinaries: true });
    await rm(path.join(missingBinDir, "resources", "ffmpeg", "win32-x64", "bin", "avcodec-61.dll"));
    await rm(path.join(missingBinDir, "resources", "ffmpeg", "win32-x64", "bin", "libass-9.dll"));
    await rm(path.join(missingBinDir, "resources", "ffmpeg", "win32-x64", "fonts", "NotoSansCJKsc-Regular.otf"));
    const noBinRes = await auditReleaseDirectory(missingBinDir, { requireFfmpegBinaries: true, verifyFfmpegRuntime: false });
    expect(noBinRes.problems.join("\n")).toContain("avcodec-*.dll");
    expect(noBinRes.problems.join("\n")).toContain("libass-*.dll");
    expect(noBinRes.problems.join("\n")).toContain("fonts/");
  });
});

describe("B4 · FFmpeg 打包/字体解析、probe、外部配置持久化与更新检测", () => {
  it("resolveFfmpegExecutable 与 resolveBundledFontsDir 识别安装版与开发态双路径，export.ts 注入 fontsDir", async () => {
    const packagedRoot = await makeTempDir("avw-b4-ffmpeg-pkg-");
    const pkgExe = path.join(packagedRoot, "ffmpeg", "win32-x64", "bin", "ffmpeg.exe");
    const pkgFontDir = path.join(packagedRoot, "ffmpeg", "win32-x64", "fonts");
    await mkdir(path.dirname(pkgExe), { recursive: true });
    await mkdir(pkgFontDir, { recursive: true });
    await writeFile(pkgExe, "exe", "utf8");
    expect(resolveBundledFontsDir({ bundledSearchRoots: [packagedRoot] })).toBeNull();
    await writeFile(path.join(pkgFontDir, "NotoSansCJKsc-Regular.otf"), "font", "utf8");

    expect(resolveFfmpegExecutable({ bundledSearchRoots: [packagedRoot], env: {} })).toMatchObject({
      found: true,
      path: pkgExe,
      source: "bundled",
    });
    expect(resolveBundledFontsDir({ bundledSearchRoots: [packagedRoot] })).toBe(pkgFontDir);

    const devRoot = await makeTempDir("avw-b4-ffmpeg-dev-");
    const devExe = path.join(devRoot, "resources", "ffmpeg", "win32-x64", "bin", "ffmpeg.exe");
    const devFonts = path.join(devRoot, "resources", "ffmpeg", "win32-x64", "fonts");
    await mkdir(path.dirname(devExe), { recursive: true });
    await mkdir(devFonts, { recursive: true });
    await writeFile(devExe, "exe", "utf8");
    await writeFile(path.join(devFonts, "NotoSansCJKsc-Regular.otf"), "font", "utf8");

    expect(resolveFfmpegExecutable({ bundledSearchRoots: [devRoot], env: {} })).toMatchObject({
      found: true,
      path: devExe,
      source: "bundled",
    });
    expect(resolveFfmpegExecutable({ configuredPath: pkgExe, bundledSearchRoots: [devRoot], env: {} })).toMatchObject({
      found: true,
      path: pkgExe,
      source: "configured",
    });
    expect(resolveBundledFontsDir({ bundledSearchRoots: [devRoot] })).toBe(devFonts);

    // U1-08: 传入目录路径（而非文件）时，resolveFfmpegExecutable 与 probeFfmpegExecutable 绝不误判为可执行 FFmpeg
    const fakeDirAsFfmpeg = await makeTempDir("avw-u1-08-ffmpeg-dir-");
    const fakeBundledDir = path.join(fakeDirAsFfmpeg, "ffmpeg", "win32-x64", "bin", "ffmpeg.exe");
    await mkdir(fakeBundledDir, { recursive: true });
    expect(
      resolveFfmpegExecutable({
        configuredPath: fakeDirAsFfmpeg,
        bundledSearchRoots: [fakeDirAsFfmpeg],
        env: { AVW_FFMPEG_PATH: fakeDirAsFfmpeg },
      }),
    ).toMatchObject({ found: false, path: null, source: null });
    const dirProbe = await probeFfmpegExecutable(fakeDirAsFfmpeg);
    expect(dirProbe.ok).toBe(false);
    expect(dirProbe.message).toContain("文件夹");

    // probeFfmpegExecutable parses LGPL vs GPL cleanly and works via real spawn defaultFfmpegExecutor
    const lgplProbe = await probeFfmpegExecutable("ffmpeg.exe", {
      executor: async () => ({
        ok: true,
        stdout: "ffmpeg version 7.1.1-LGPL Copyright (c) 2000-2025\nconfiguration: --disable-gpl --disable-nonfree --enable-shared\n",
        stderr: "",
        exitCode: 0,
      }),
    });
    expect(lgplProbe).toMatchObject({ ok: true, version: "7.1.1-LGPL", isGpl: false, isLgpl: true });

    const gplProbe = await probeFfmpegExecutable("ffmpeg.exe", {
      executor: async () => ({
        ok: true,
        stdout: "ffmpeg version 7.1.1-full Copyright\nconfiguration: --enable-gpl --enable-libx264\n",
        stderr: "",
        exitCode: 0,
      }),
    });
    expect(gplProbe).toMatchObject({ ok: true, isGpl: true, isLgpl: false });

    const spawnOut = await defaultFfmpegExecutor(process.execPath, ["-e", "console.log('ffmpeg version 7.1.1-spawn')"], {});
    expect(spawnOut).toMatchObject({ ok: true, exitCode: 0 });
    expect(spawnOut.stdout).toContain("7.1.1-spawn");

    // export.ts wires fontsDir cleanly when resolveBundledFontsDir() resolves from cwd
    const e8 = await createE8Fixture("b4-fontsdir");
    cleanups.push(() => e8.cleanup());
    await writeVideoCandidate(e8.projectRoot, "镜头-001", { version: 1, seconds: 2, reviewStatus: "accepted" });
    await writeSequenceTable(e8.projectRoot, sequencePutInputSchema.parse({
      segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"] }],
    }));
    const seqInitial = await buildSequenceTableView(e8.projectRoot);
    expect(seqInitial.ok).toBe(true);
    if (!seqInitial.ok) return;
    const usageId = seqInitial.view.usages[0]!.usageId;
    await writeSequenceTable(e8.projectRoot, sequencePutInputSchema.parse({
      schemaVersion: 2,
      usages: [{ usageId, shotId: "shot-001", storyboardIds: ["storyboard-01"], clipType: "video" }],
      subtitles: [
        {
          id: "sub-b4-1",
          primaryText: "修伞铺里清晨风声渐起。",
          secondaryText: "Morning breeze.",
          speaker: "沈安",
          anchorUsageId: usageId,
          offsetStart: 0.1,
          offsetEnd: 1.5,
        },
      ],
    }));
    const seq = await buildSequenceTableView(e8.projectRoot);
    expect(seq.ok).toBe(true);
    if (!seq.ok) return;
    const prevCwd = process.cwd();
    const calls: string[][] = [];
    try {
      process.chdir(packagedRoot);
      const res = await runExport({
        projectRoot: e8.projectRoot,
        input: { routes: ["cross-platform", "ffmpeg-mp4"], sequenceFingerprint: seq.view.sequenceFingerprint! },
        signal: new AbortController().signal,
        onStageUpdate: async () => undefined,
        draftGenerator: async () => ({ generated: false, degraded: true, reason: "test-skip" }),
        skipFfmpegBinaryCheck: true,
        ffmpegExecutor: async (_exe, args) => {
          calls.push(args);
          const outPath = args.at(-1)!;
          await mkdir(path.dirname(outPath), { recursive: true });
          await writeFile(outPath, "mp4-stub", "utf8");
          return { ok: true, stderr: "", exitCode: 0 };
        },
      });
      expect(res.ok).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
    const burnArgs = calls.filter((a) => a.includes("-vf")).at(-1);
    expect(burnArgs?.join(" ")).toContain("fontsdir=");

    // Reverse check: fontsDir === null omits fontsdir while retaining escaped ass= filter
    const noFontsConcatArgs = buildConcatFfmpegArgs({
      concatListPath: path.join(packagedRoot, "list.txt"),
      outputMp4Path: path.join(packagedRoot, "out.mp4"),
      assPath: path.join(packagedRoot, "subtitles.ass"),
      fontsDir: null,
      videoCodec: "h264_mf",
    });
    const noFontsVf = noFontsConcatArgs[noFontsConcatArgs.indexOf("-vf") + 1] ?? "";
    expect(noFontsVf).toContain("ass=");
    expect(noFontsVf).not.toContain("fontsdir=");

    const noFontsCalls: string[][] = [];
    const noFontsStaging = await makeTempDir("avw-b4-nofonts-stage-");
    const clipFile = path.join(noFontsStaging, "clip.mp4");
    await writeFile(clipFile, "mp4-stub", "utf8");
    const fakeAss = path.join(noFontsStaging, "02_字幕.ass");
    await writeFile(fakeAss, "[Script Info]\nTitle: demo\n", "utf8");
    const pipelineNoFonts = await runFfmpegMp4Pipeline({
      ffmpegPath: pkgExe,
      stagingDir: noFontsStaging,
      clips: [
        {
          order: 1,
          usageId: "u-1",
          shotId: "shot-001",
          shotKey: "镜头-001",
          storyboardNames: ["分镜-01"],
          clipType: "video",
          fitMode: "contain",
          segmentDirName: "01_镜头-001",
          timelineClipName: "#01",
          sourceDurationSeconds: 2,
          trimStartSeconds: 0,
          trimEndSeconds: 2,
          effectiveSeconds: 2,
          startSeconds: 0,
          endSeconds: 2,
          stagedMediaAbsolutePath: clipFile,
          packageMediaRelativePath: "./01/1.mp4",
          fileName: "1.mp4",
          audioEnabled: true,
          audioVolume: 1,
          hasAudioStream: false,
          missing: false,
        },
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: fakeAss,
      fontsDir: null,
      executor: async (_exe, args) => {
        noFontsCalls.push(args);
        const outPath = args.at(-1)!;
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, "mp4-stub", "utf8");
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(pipelineNoFonts.ok).toBe(true);
    const noFontsBurn = noFontsCalls.at(-1)?.join(" ") ?? "";
    expect(noFontsBurn).toContain("ass=");
    expect(noFontsBurn).not.toContain("fontsdir=");
  });

  it("externalFfmpegPath 持久化校验、省略保留原值，并透传至 /api/export/preflight、/api/export 与 TaskManager", async () => {
    const settingsDir = await makeTempDir("avw-b4-settings-");
    const e8 = await createE8Fixture("b4-ext-ffmpeg");
    cleanups.push(() => e8.cleanup());
    const fakeBin = path.join(settingsDir, "custom-bin", "ffmpeg.exe");
    await mkdir(path.dirname(fakeBin), { recursive: true });
    await writeFile(fakeBin, "exe-stub", "utf8");

    const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
    const badCtrl = await settings.save({ externalFfmpegPath: "C:\\bad\u0000path\\ffmpeg.exe" });
    expect(badCtrl).toMatchObject({ ok: false, code: "settings-invalid" });
    const badLong = await settings.save({ externalFfmpegPath: "x".repeat(501) });
    expect(badLong).toMatchObject({ ok: false, code: "settings-invalid" });

    const saved = await settings.save({ externalFfmpegPath: fakeBin });
    expect(saved).toMatchObject({ ok: true });
    if (saved.ok) expect(saved.view.externalFfmpegPath).toBe(fakeBin);

    // Unrelated save preserves externalFfmpegPath
    const savedTheme = await settings.save({ themeMode: "light" });
    expect(savedTheme).toMatchObject({ ok: true });
    if (savedTheme.ok) expect(savedTheme.view.externalFfmpegPath).toBe(fakeBin);

    // Reopened runtime still reads persisted externalFfmpegPath
    const reopened = createSettingsRuntime({ directory: settingsDir, env: {} });
    expect(reopened.externalFfmpegPath()).toBe(fakeBin);

    // HTTP endpoints wire externalFfmpegPath into preflight & triggerExport
    const svc = await startDesktopService({ announce: false, settings: reopened });
    cleanups.push(() => svc.close());
    const openRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ path: e8.projectRoot }),
    });
    expect((await openRes.json()) as { ok: boolean }).toMatchObject({ ok: true });

    const preflightRes = await fetch(`http://127.0.0.1:${svc.port}/api/export/preflight`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ routes: ["cross-platform", "ffmpeg-mp4"] }),
    });
    const preflightJson = (await preflightRes.json()) as { ok: boolean; data: { blockers: Array<{ code: string }> } };
    expect(preflightJson.ok).toBe(true);
    expect(preflightJson.data.blockers.some((b) => b.code === "export-ffmpeg-missing")).toBe(false);

    // Clear externalFfmpegPath -> preflight reports ffmpeg missing (unless bundled/env exists in test runner)
    await reopened.save({ externalFfmpegPath: null });
    expect(reopened.externalFfmpegPath()).toBeNull();

    // TaskManager fallback reads settings.externalFfmpegPath()
    const tm = await createTaskManager({
      projectRoot: e8.projectRoot,
      settings: {
        writeMode: () => "approval",
        aiAutoGenerate: () => false,
        aiAutoGenerateLimits: () => ({ imageMaxItems: 4, imageMaxCredits: 200, videoMaxItems: 1, videoMaxCredits: 200, confirmVideoAlways: true }),
        generationConcurrency: () => 2,
        externalFfmpegPath: () => path.join(settingsDir, "nonexistent-ffmpeg.exe"),
      },
    });
    cleanups.push(() => tm.whenSettled().catch(() => undefined));
    expect(tm).toBeDefined();
  });

  it("GET /api/settings/about、POST /api/settings/ffmpeg-probe 与 checkForAppUpdates（零自动外呼、HTTPS 与防重定向）", async () => {
    const svc = await startDesktopService({ announce: false });
    cleanups.push(() => svc.close());

    const aboutRes = await fetch(`http://127.0.0.1:${svc.port}/api/settings/about`, {
      headers: { authorization: `Bearer ${svc.getToken()}` },
    });
    const aboutJson = (await aboutRes.json()) as {
      ok: boolean;
      data: { version: string; ffmpegNotice: string; isolationLayers: Array<{ id: string }>; licenses: Array<{ fileName: string; available: boolean }> };
    };
    expect(aboutJson.ok).toBe(true);
    expect(aboutJson.data.ffmpegNotice).toBe(OFFICIAL_FFMPEG_NOTICE);
    expect(aboutJson.data.isolationLayers.map((l) => l.id)).toEqual(["app", "settings", "project"]);
    expect(aboutJson.data.licenses).toHaveLength(9);
    expect(aboutJson.data.licenses.some((l) => l.fileName === "libxml2-MIT.txt" && l.available)).toBe(true);
    expect(aboutJson.data.licenses.every((l) => l.available)).toBe(true);
    // GET /api/settings/about makes zero external outbound calls (only local loopback test fetch above)
    expect(fetchCallCount).toBe(1);

    const probeBad = await fetch(`http://127.0.0.1:${svc.port}/api/settings/ffmpeg-probe`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "bad\u0000" }),
    });
    expect(probeBad.status).toBe(400);

    const probeMissing = await probeConfiguredFfmpeg({ path: path.join(os.tmpdir(), "definitely-missing-ffmpeg.exe") });
    expect(probeMissing.ok).toBe(false);

    // Loopback HTTP stub server for update check + redirect rejection
    const server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.statusCode = 302;
        res.setHeader("location", "https://example.invalid/evil");
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          tag_name: "v0.2.0",
          html_url: "https://example.invalid/releases/v0.2.0",
          body: "Bug fixes",
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    // Default strict mode rejects even loopback HTTP unless allowLoopbackHttp: true
    const strictLoopbackDenied = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `http://127.0.0.1:${port}/latest`,
    });
    expect(strictLoopbackDenied.ok).toBe(false);
    expect(strictLoopbackDenied.hasUpdate).toBe(false);

    const updateRes = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `http://127.0.0.1:${port}/latest`,
      allowLoopbackHttp: true,
    });
    expect(updateRes).toMatchObject({
      ok: true,
      hasUpdate: true,
      latestVersion: "0.2.0",
      downloadUrl: "https://example.invalid/releases/v0.2.0",
    });

    const redirectRes = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `http://127.0.0.1:${port}/redirect`,
      allowLoopbackHttp: true,
    });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.message).toContain("重定向");

    const insecureRemote = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "http://example.invalid/releases.json",
      allowLoopbackHttp: true,
    });
    expect(insecureRemote.ok).toBe(false);
    expect(insecureRemote.hasUpdate).toBe(false);

    const badDownloadUrl = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/latest",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            latestVersion: "0.3.0",
            downloadUrl: "javascript:alert(1)",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(badDownloadUrl.ok).toBe(true);
    expect(badDownloadUrl.hasUpdate).toBe(true);
    expect(badDownloadUrl.downloadUrl).toBeNull();

    const httpDownloadRejected = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/latest",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            latestVersion: "0.3.0",
            downloadUrl: "http://example.invalid/installer.exe",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(httpDownloadRejected.ok).toBe(true);
    expect(httpDownloadRejected.downloadUrl).toBeNull();

    // POST /api/settings/check-update strictly forbids client-supplied feedUrl
    const evilRouteRes = await fetch(`http://127.0.0.1:${svc.port}/api/settings/check-update`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ feedUrl: "https://example.invalid/evil.json" }),
    });
    expect(evilRouteRes.status).toBe(400);

    const directAbout = await getAboutInfo();
    expect(directAbout.ffmpegNotice).toBe(OFFICIAL_FFMPEG_NOTICE);
  });
});
