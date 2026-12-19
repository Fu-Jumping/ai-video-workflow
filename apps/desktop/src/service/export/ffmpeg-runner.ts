import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildSafeChildEnv } from "../extensions/dreamina-cli-runner.js";
import { isSafeUsageId } from "../project/sequence-store.js";
import { escapeFfmpegFilterPath, resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanClip } from "./types.js";

export type FfmpegExecutor = (
  executablePath: string,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; stdout?: string; stderr: string; exitCode: number | null }>;

export interface FfmpegResolutionResult {
  found: boolean;
  path: string | null;
  source: "configured" | "env" | "bundled" | null;
  searchedPaths: string[];
  message: string;
}

export interface FfmpegProbeResult {
  ok: boolean;
  executablePath: string;
  version: string | null;
  isGpl: boolean;
  isLgpl: boolean;
  summary: string;
  message: string;
}

function defaultBundledSearchRoots(): string[] {
  return [
    process.cwd(),
    path.resolve(import.meta.dirname, "..", "..", ".."),
    path.resolve(import.meta.dirname, "..", "..", "..", ".."),
    ...(process.resourcesPath ? [process.resourcesPath] : []),
  ];
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析可用的 FFmpeg 可执行路径：
 * 1. 用户配置或显式传入路径；
 * 2. AVW_FFMPEG_PATH 环境变量；
 * 3. 随包目录（优先安装版 process.resourcesPath/ffmpeg/win32-x64/bin/ffmpeg.exe，其次开发态 resources/ffmpeg/win32-x64/bin/ffmpeg.exe）。
 */
export function resolveFfmpegExecutable(options: {
  configuredPath?: string | null;
  bundledSearchRoots?: string[];
  env?: NodeJS.ProcessEnv;
} = {}): FfmpegResolutionResult {
  const searched: string[] = [];
  const configured = options.configuredPath?.trim();
  if (configured) {
    searched.push(configured);
    if (isExistingFile(configured)) {
      return { found: true, path: configured, source: "configured", searchedPaths: searched, message: "使用用户指认的 FFmpeg 路径。" };
    }
  }

  const envPath = (options.env ?? process.env).AVW_FFMPEG_PATH?.trim();
  if (envPath) {
    searched.push(envPath);
    if (isExistingFile(envPath)) {
      return { found: true, path: envPath, source: "env", searchedPaths: searched, message: "使用环境变量 AVW_FFMPEG_PATH 指定的 FFmpeg。" };
    }
  }

  const roots = options.bundledSearchRoots ?? defaultBundledSearchRoots();
  for (const root of roots) {
    const candidates = [
      path.join(root, "ffmpeg", "win32-x64", "bin", "ffmpeg.exe"),
      path.join(root, "resources", "ffmpeg", "win32-x64", "bin", "ffmpeg.exe"),
    ];
    for (const candidate of candidates) {
      searched.push(candidate);
      if (isExistingFile(candidate)) {
        return { found: true, path: candidate, source: "bundled", searchedPaths: searched, message: "使用随包内置 FFmpeg。" };
      }
    }
  }

  return {
    found: false,
    path: null,
    source: null,
    searchedPaths: searched,
    message: "未检测到随包或外部 FFmpeg 可执行文件（ffmpeg/win32-x64/bin/ffmpeg.exe）；请先安装随包或指认外部 FFmpeg 路径。",
  };
}

/**
 * 解析随包内嵌的中文字体目录（同时检查打包后 ffmpeg/win32-x64/fonts 与开发态 resources/ffmpeg/win32-x64/fonts），
 * 只有目录真实存在且至少含有一份 .otf/.ttf 字体时才返回路径。
 */
export function resolveBundledFontsDir(options: { bundledSearchRoots?: string[] } = {}): string | null {
  const roots = options.bundledSearchRoots ?? defaultBundledSearchRoots();
  for (const root of roots) {
    const candidates = [
      path.join(root, "ffmpeg", "win32-x64", "fonts"),
      path.join(root, "resources", "ffmpeg", "win32-x64", "fonts"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        const entries = readdirSync(candidate, { withFileTypes: true });
        if (entries.some((entry) => entry.isFile() && /\.(?:otf|ttf)$/iu.test(entry.name))) {
          return candidate;
        }
      } catch {
        // ignore unreadable directory and try next candidate
      }
    }
  }
  return null;
}

const FFMPEG_KILL_GRACE_MS = 2000;
const FFMPEG_FORCE_SETTLE_MS = 500;

/** 唯一原生执行接缝：严格使用 spawn 参数数组（shell 恒为 false，绝不调用 exec，环境变量走严格白名单）。 */
export const defaultFfmpegExecutor: FfmpegExecutor = (executablePath, args, options) =>
  new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ ok: false, stdout: "", stderr: "FFmpeg 执行已取消。", exitCode: null });
      return;
    }

    const child = spawn(executablePath, args, {
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSafeChildEnv(process.env),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killStarted = false;
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (killGraceTimer !== null) {
        clearTimeout(killGraceTimer);
        killGraceTimer = null;
      }
      if (forceSettleTimer !== null) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (outcome: { ok: boolean; stdout?: string; stderr: string; exitCode: number | null }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });

    const onAbort = () => {
      if (killStarted || settled) return;
      killStarted = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore abort kill failure
      }
      killGraceTimer = setTimeout(() => {
        if (settled) return;
        if (process.platform === "win32" && child.pid !== undefined) {
          try {
            const tk = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              shell: false,
              windowsHide: true,
              stdio: "ignore",
            });
            tk.on("error", () => undefined);
            tk.unref?.();
          } catch {
            // ignore taskkill spawn failure
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore kill failure
          }
        }
        forceSettleTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.stdout?.destroy();
          } catch {
            // ignore
          }
          try {
            child.stderr?.destroy();
          } catch {
            // ignore
          }
          finish({ ok: false, stdout, stderr: stderr || "FFmpeg 执行已中止。", exitCode: null });
        }, FFMPEG_FORCE_SETTLE_MS);
        forceSettleTimer.unref?.();
      }, FFMPEG_KILL_GRACE_MS);
      killGraceTimer.unref?.();
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      finish({ ok: false, stdout, stderr: err.message, exitCode: null });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, stdout, stderr, exitCode: code });
    });
  });

/**
 * 探测指定 FFmpeg 可执行文件的版本与授权提示（通过 spawn 执行 `-version`，绝不使用 shell/exec）。
 */
export async function probeFfmpegExecutable(
  executablePath: string,
  options: { executor?: FfmpegExecutor; signal?: AbortSignal } = {},
): Promise<FfmpegProbeResult> {
  const trimmed = executablePath.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      executablePath: "",
      version: null,
      isGpl: false,
      isLgpl: false,
      summary: "",
      message: "FFmpeg 路径为空，请先选择或填写有效的 ffmpeg.exe 路径。",
    };
  }
  const executor = options.executor ?? defaultFfmpegExecutor;
  if (
    options.executor === undefined &&
    (trimmed.includes("/") || trimmed.includes("\\") || trimmed.toLowerCase().endsWith(".exe"))
  ) {
    if (!existsSync(trimmed)) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: "找不到所选的 FFmpeg 可执行文件，请检查路径是否存在。",
      };
    }
    if (!isExistingFile(trimmed)) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: "所选路径是文件夹而非可执行文件，请指认具体的 ffmpeg.exe 文件。",
      };
    }
  }

  const outcome = await executor(trimmed, ["-version"], { signal: options.signal });
  const combined = [outcome.stdout ?? "", outcome.stderr ?? ""]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");
  const lines = combined.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const firstLine = (lines[0] ?? "").slice(0, 200);
  const versionMatch = combined.match(/\bffmpeg\s+version\s+([^\s]+)/iu);
  const version = versionMatch?.[1] ?? (firstLine.length > 0 ? firstLine : null);

  const hasEnableGplFlag = /--enable-gpl\b|--enable-nonfree\b/iu.test(combined);
  const hasGplBanner =
    (/\bGNU General Public License\b/iu.test(combined) && !/\bGNU Lesser General Public License\b/iu.test(combined)) ||
    /\blicense:\s*(?:nonfree|GPL)\b/iu.test(combined);
  const isGpl = hasEnableGplFlag || hasGplBanner;
  const isLgpl =
    !isGpl &&
    (/--disable-gpl\b|\bLGPL\b|GNU Lesser General Public License/iu.test(combined));

  if (!outcome.ok) {
    return {
      ok: false,
      executablePath: trimmed,
      version,
      isGpl,
      isLgpl,
      summary: firstLine,
      message: firstLine.length > 0 ? `无法运行 FFmpeg 版本探测：${firstLine}` : "无法运行所选文件，请确认它是有效的 FFmpeg 可执行程序。",
    };
  }

  if (isGpl) {
    return {
      ok: true,
      executablePath: trimmed,
      version,
      isGpl: true,
      isLgpl: false,
      summary: firstLine,
      message: `已识别 FFmpeg ${version ?? "未知版本"}，检测到含 GPL/nonfree 编译选项，仅作本机个人调用提示。`,
    };
  }

  return {
    ok: true,
    executablePath: trimmed,
    version,
    isGpl: false,
    isLgpl,
    summary: firstLine,
    message: `已识别 FFmpeg ${version ?? "可用版本"}${isLgpl ? "（纯 LGPL 配置）" : ""}。`,
  };
}

/**
 * 探测视频容器是否存在真实音轨（纯 Node 扫描 MP4/MOV/M4V 的 moov -> trak -> mdia -> hdlr === "soun"）。
 * 若为无声 AI 视频（无 soun 轨）或未知容器头，返回 false，触发 FFmpeg anullsrc 补齐 48kHz 立体声。
 */
export function probeMediaHasAudioStream(filePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return false;
  }
  const readBox = (offset: number, end: number): { type: string; totalSize: number; bodyStart: number; bodySize: number } | null => {
    if (offset + 8 > end) return null;
    const hdr = Buffer.alloc(8);
    if (readSync(fd, hdr, 0, 8, offset) < 8) return null;
    let totalSize = hdr.readUInt32BE(0);
    const type = hdr.toString("latin1", 4, 8);
    let bodyStart = offset + 8;
    if (totalSize === 1) {
      const large = Buffer.alloc(8);
      if (readSync(fd, large, 0, 8, bodyStart) < 8) return null;
      const hi = BigInt(large.readUInt32BE(0));
      const lo = BigInt(large.readUInt32BE(4));
      totalSize = Number((hi << 32n) | lo);
      bodyStart += 8;
    } else if (totalSize === 0) {
      totalSize = end - offset;
    }
    if (totalSize < bodyStart - offset || totalSize <= 0) return null;
    return { type, totalSize, bodyStart, bodySize: offset + totalSize - bodyStart };
  };
  const scanRange = (start: number, end: number, depth: number): boolean => {
    if (depth > 5) return false;
    let off = start;
    while (off < end) {
      const box = readBox(off, end);
      if (!box) return false;
      const boxEnd = Math.min(end, off + box.totalSize);
      if (box.type === "hdlr" && box.bodySize >= 12) {
        const hdlr = Buffer.alloc(12);
        if (readSync(fd, hdlr, 0, 12, box.bodyStart) === 12) {
          if (hdlr.toString("latin1", 8, 12) === "soun") return true;
        }
      } else if (box.type === "moov" || box.type === "trak" || box.type === "mdia") {
        if (scanRange(box.bodyStart, boxEnd, depth + 1)) return true;
      }
      off += box.totalSize;
    }
    return false;
  };
  try {
    const fileEnd = fstatSync(fd).size;
    return scanRange(0, fileEnd, 0);
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function buildVideoNormalizeFilter(params: {
  width: number;
  height: number;
  fps: number;
  fitMode: "contain" | "cover";
}): string {
  const { width, height, fps, fitMode } = params;
  const scaleStep = fitMode === "cover"
    ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
    : `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`;
  return `${scaleStep},setsar=1,fps=${fps},format=yuv420p`;
}

export function buildSegmentFfmpegArgs(params: {
  clip: ExportPlanClip;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  videoCodec: "h264_mf" | "libopenh264";
}): string[] {
  const { clip, outputPath, width, height, fps, videoCodec } = params;
  const vf = buildVideoNormalizeFilter({ width, height, fps, fitMode: clip.fitMode });
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  const hasRealVideo = clip.clipType === "video" && clip.stagedMediaAbsolutePath !== null;
  const hasRealStill = (clip.clipType === "intentional_still" || clip.clipType === "placeholder_still") && clip.stagedMediaAbsolutePath !== null;

  if (hasRealVideo) {
    if (clip.trimStartSeconds > 0) args.push("-ss", String(clip.trimStartSeconds));
    args.push("-t", String(clip.effectiveSeconds), "-i", clip.stagedMediaAbsolutePath!);
    const useAudio = clip.audioEnabled && clip.hasAudioStream !== false;
    if (!useAudio) {
      args.push("-f", "lavfi", "-t", String(clip.effectiveSeconds), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
      args.push("-map", "0:v:0", "-map", "1:a:0");
    } else {
      args.push("-map", "0:v:0", "-map", "0:a:0?");
    }
    const af = useAudio
      ? `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${Math.abs(clip.audioVolume - 1) > 1e-3 ? `,volume=${clip.audioVolume}` : ""}`
      : "anull";
    args.push("-vf", vf, "-af", af);
  } else if (hasRealStill) {
    args.push("-loop", "1", "-t", String(clip.effectiveSeconds), "-i", clip.stagedMediaAbsolutePath!);
    args.push("-f", "lavfi", "-t", String(clip.effectiveSeconds), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
    args.push("-map", "0:v:0", "-map", "1:a:0", "-vf", vf);
  } else {
    // 缺素材顶位黑卡 + 静音轨，保证 concat 与音轨连续不断。
    args.push("-f", "lavfi", "-t", String(clip.effectiveSeconds), "-i", `color=c=black:s=${width}x${height}:r=${fps}`);
    args.push("-f", "lavfi", "-t", String(clip.effectiveSeconds), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
    args.push("-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${fps},setsar=1,format=yuv420p`);
  }

  args.push(
    "-c:v", videoCodec,
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-ar", "48000",
    "-ac", "2",
    "-shortest",
    outputPath,
  );
  return args;
}

const SAFE_CONCAT_RELATIVE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const FORBIDDEN_PATH_CTRL_RE = /[\r\n\0]/u;

/**
 * 校验分段文件路径严格落在 partsDir 目录内且不含控制字符或单引号注入，
 * 返回可供 FFmpeg `-f concat -safe 1` 直接读取的纯 ASCII 相对文件名。
 */
export function assertPartPathInsidePartsDir(partsDir: string, partPath: string): string {
  if (typeof partPath !== "string" || partPath.length === 0 || FORBIDDEN_PATH_CTRL_RE.test(partPath)) {
    throw new Error("分段路径包含非法控制字符，已拒绝写入 concat 列表。");
  }
  const resolvedPartsDir = path.resolve(partsDir);
  const resolvedPartPath = path.resolve(partPath);
  const relative = path.relative(resolvedPartsDir, resolvedPartPath);
  if (
    relative.length === 0 ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("分段路径超出临时分段目录边界，已拒绝写入 concat 列表。");
  }
  const posixRelative = relative.replace(/\\/gu, "/");
  if (
    posixRelative.includes("/") ||
    /[\r\n\0']/u.test(posixRelative) ||
    !SAFE_CONCAT_RELATIVE_FILE_RE.test(posixRelative)
  ) {
    throw new Error("分段相对文件名不符合安全白名单，已拒绝写入 concat 列表。");
  }
  return posixRelative;
}

/** 构造可供 FFmpeg `-f concat -safe 1` 安全消费的 concat.txt 内容（仅包含受控纯 ASCII 相对文件名）。 */
export function buildSafeConcatList(partsDir: string, partPaths: string[]): string {
  if (partPaths.length === 0) {
    throw new Error("concat 列表不能为空。");
  }
  const entries = partPaths.map((partPath) => {
    const safeRel = assertPartPathInsidePartsDir(partsDir, partPath);
    return `file '${safeRel}'`;
  });
  return `${entries.join("\n")}\n`;
}

export function buildConcatFfmpegArgs(params: {
  concatListPath: string;
  outputMp4Path: string;
  assPath: string | null;
  fontsDir: string | null;
  videoCodec: "h264_mf" | "libopenh264";
}): string[] {
  const { concatListPath, outputMp4Path, assPath, fontsDir, videoCodec } = params;
  if (FORBIDDEN_PATH_CTRL_RE.test(concatListPath) || FORBIDDEN_PATH_CTRL_RE.test(outputMp4Path)) {
    throw new Error("FFmpeg 输入或输出路径包含非法控制字符。");
  }
  if (assPath !== null && FORBIDDEN_PATH_CTRL_RE.test(assPath)) {
    throw new Error("字幕路径包含非法控制字符。");
  }
  if (fontsDir !== null && FORBIDDEN_PATH_CTRL_RE.test(fontsDir)) {
    throw new Error("字体目录路径包含非法控制字符。");
  }
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", concatListPath];
  if (assPath !== null) {
    const escapedAss = escapeFfmpegFilterPath(assPath);
    const fontsPart = fontsDir ? `:fontsdir=${escapeFfmpegFilterPath(fontsDir)}` : "";
    args.push("-vf", `ass=${escapedAss}${fontsPart}`, "-c:v", videoCodec, "-pix_fmt", "yuv420p", "-c:a", "copy");
  } else {
    args.push("-c", "copy");
  }
  args.push("-movflags", "+faststart", outputMp4Path);
  return args;
}

export interface FfmpegPipelineResult {
  ok: boolean;
  outputMp4Path: string | null;
  codecUsed: "h264_mf" | "libopenh264" | null;
  errorMessage?: string;
}

async function runWithCodecFallback(
  executor: FfmpegExecutor,
  ffmpegPath: string,
  preferredCodec: "h264_mf" | "libopenh264",
  makeArgs: (codec: "h264_mf" | "libopenh264") => string[],
  options: { cwd: string; signal?: AbortSignal },
): Promise<{ ok: boolean; codecUsed: "h264_mf" | "libopenh264"; stderr: string }> {
  if (options.signal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: "导出已取消。" };
  }
  const first = await executor(ffmpegPath, makeArgs(preferredCodec), options);
  if (first.ok) return { ok: true, codecUsed: preferredCodec, stderr: first.stderr };
  // D3-06: 已被用户取消时直接早退，绝不白跑二次回退编码 libopenh264。
  if (options.signal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: first.stderr || "导出已取消。" };
  }
  if (preferredCodec === "h264_mf") {
    const second = await executor(ffmpegPath, makeArgs("libopenh264"), options);
    if (second.ok) return { ok: true, codecUsed: "libopenh264", stderr: second.stderr };
    return { ok: false, codecUsed: "libopenh264", stderr: `${first.stderr}\n[fallback libopenh264]: ${second.stderr}`.trim() };
  }
  return { ok: false, codecUsed: preferredCodec, stderr: first.stderr };
}

/**
 * 两阶段零转场 FFmpeg 直出 MP4 流水线：
 * Stage 1：逐段规格统一（aspect scale/pad/crop + setsar=1 + fps + yuv420p + 48kHz stereo / anullsrc）；
 * Stage 2：concat + 可选 .ass 烧录（含 Windows 冒号转义与 fontsdir）+ -movflags +faststart。
 */
export async function runFfmpegMp4Pipeline(params: {
  ffmpegPath: string;
  stagingDir: string;
  clips: ExportPlanClip[];
  aspectRatio: string;
  fps: number;
  assPath: string | null;
  fontsDir?: string | null;
  signal?: AbortSignal;
  executor?: FfmpegExecutor;
}): Promise<FfmpegPipelineResult> {
  const { ffmpegPath, stagingDir, clips, aspectRatio, fps, assPath, fontsDir = null, signal } = params;
  const executor = params.executor ?? defaultFfmpegExecutor;
  const { width, height } = resolveAspectRatioDimensions(aspectRatio);

  if (clips.length === 0) {
    return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "没有可拼接的时间线片段。" };
  }

  // 防御性二次校验：即使绕过 sequence schema 直接调用，也拒绝非法 usageId 与控制字符路径。
  for (const [index, clip] of clips.entries()) {
    if (!isSafeUsageId(clip.usageId)) {
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: null,
        errorMessage: `片段 ${index + 1} 的实例编号（usageId）包含非法字符，已拒绝导出。`,
      };
    }
  }
  if (
    FORBIDDEN_PATH_CTRL_RE.test(stagingDir) ||
    (assPath !== null && FORBIDDEN_PATH_CTRL_RE.test(assPath)) ||
    (fontsDir !== null && FORBIDDEN_PATH_CTRL_RE.test(fontsDir))
  ) {
    return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出工作路径或字幕路径包含非法控制字符。" };
  }

  const partsDir = path.join(stagingDir, ".ffmpeg-parts");
  await mkdir(partsDir, { recursive: true });

  const normalizedPartPaths: string[] = [];
  let activeCodec: "h264_mf" | "libopenh264" = "h264_mf";

  for (const [index, clip] of clips.entries()) {
    if (signal?.aborted) {
      await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
    }
    const resolvedClip: ExportPlanClip =
      clip.clipType === "video" && clip.stagedMediaAbsolutePath !== null && clip.hasAudioStream === undefined
        ? { ...clip, hasAudioStream: probeMediaHasAudioStream(clip.stagedMediaAbsolutePath) }
        : clip;
    // 彻底隔绝用户输入进入临时分段文件名：始终使用纯数字序号命名（001.mp4、002.mp4…）。
    const partPath = path.join(partsDir, `${String(index + 1).padStart(3, "0")}.mp4`);
    assertPartPathInsidePartsDir(partsDir, partPath);
    const step = await runWithCodecFallback(
      executor,
      ffmpegPath,
      activeCodec,
      (codec) => buildSegmentFfmpegArgs({ clip: resolvedClip, outputPath: partPath, width, height, fps, videoCodec: codec }),
      { cwd: stagingDir, signal },
    );
    if (!step.ok) {
      if (signal?.aborted) {
        await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
        return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
      }
      return { ok: false, outputMp4Path: null, codecUsed: step.codecUsed, errorMessage: `片段 ${clip.order} 规格统一失败：${step.stderr || "未知编码错误"}` };
    }
    activeCodec = step.codecUsed;
    normalizedPartPaths.push(partPath);
  }

  if (signal?.aborted) {
    await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
  }

  const concatListPath = path.join(partsDir, "concat.txt");
  const concatBody = buildSafeConcatList(partsDir, normalizedPartPaths);
  await writeFile(concatListPath, concatBody, "utf8");

  // 双保险字幕烧录：将 ASS 复制到 partsDir/subtitles.ass，并在 cwd=partsDir 下传入纯 ASCII 相对路径，
  // 彻底免疫含单引号、分号、中文或空格的任意 Windows 项目路径。
  let burnAssArg: string | null = null;
  if (assPath !== null) {
    const stagedAssPath = path.join(partsDir, "subtitles.ass");
    try {
      if (path.resolve(assPath) !== path.resolve(stagedAssPath)) {
        await copyFile(assPath, stagedAssPath);
      }
    } catch {
      await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, outputMp4Path: null, codecUsed: activeCodec, errorMessage: "无法读取字幕文件用于烧录。" };
    }
    burnAssArg = "subtitles.ass";
  }

  const outputMp4Path = path.join(stagingDir, "成片粗剪.mp4");
  const concatRes = await runWithCodecFallback(
    executor,
    ffmpegPath,
    activeCodec,
    (codec) => buildConcatFfmpegArgs({ concatListPath: "concat.txt", outputMp4Path, assPath: burnAssArg, fontsDir, videoCodec: codec }),
    { cwd: partsDir, signal },
  );
  if (!concatRes.ok) {
    if (signal?.aborted) {
      await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
    }
    return { ok: false, outputMp4Path: null, codecUsed: concatRes.codecUsed, errorMessage: `成片拼接或字幕烧录失败：${concatRes.stderr || "未知错误"}` };
  }
  if (!existsSync(outputMp4Path) || statSync(outputMp4Path).size <= 0) {
    return { ok: false, outputMp4Path: null, codecUsed: concatRes.codecUsed, errorMessage: "FFmpeg 执行完成但未产出有效的 MP4 文件。" };
  }

  // I-3：成片 MP4 落盘验真后立刻清掉临时分段目录 .ffmpeg-parts/。
  await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);

  return { ok: true, outputMp4Path, codecUsed: concatRes.codecUsed };
}
