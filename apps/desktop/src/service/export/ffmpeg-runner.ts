import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { buildSafeChildEnv } from "../extensions/dreamina-cli-runner.js";
import { redactSecrets } from "../log/secret-redactor.js";
import { isSafeUsageId } from "../project/sequence-store.js";
import { SUPPORTED_AUDIO_EXTENSIONS } from "./audio-probe.js";
import { escapeFfmpegFilterPath, resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "./types.js";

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
  const roots: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    roots.push(resourcesPath);
  }
  roots.push(
    path.resolve(import.meta.dirname, "..", "..", ".."),
    path.resolve(import.meta.dirname, "..", "..", "..", ".."),
  );
  if (!resourcesPath) {
    roots.push(process.cwd());
  }
  return roots;
}

const FFMPEG_PATH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const FFMPEG_UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/u;
const FFMPEG_FORBIDDEN_SCRIPT_EXTS = new Set([
  ".cmd",
  ".bat",
  ".ps1",
  ".vbs",
  ".vbe",
  ".wsf",
  ".wsh",
  ".sh",
  ".bash",
  ".zsh",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".pl",
  ".com",
  ".scr",
  ".hta",
  ".msi",
]);
const ALLOWED_FFMPEG_BASENAMES = new Set(["ffmpeg", "ffmpeg.exe", "ffprobe", "ffprobe.exe"]);

export interface FfmpegPathValidationResult {
  ok: boolean;
  message?: string;
}

/** 校验 FFmpeg/FFprobe 可执行文件路径语法与 basename 白名单（阻断控制字符、UNC/设备路径、脚本包装与任意二进制）。 */
export function validateFfmpegExecutablePathSyntax(rawPath: string): FfmpegPathValidationResult {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || FFMPEG_PATH_CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      message: "外部 FFmpeg 路径包含非法控制字符或超过长度上限，请重新选择有效的 ffmpeg 可执行文件。",
    };
  }
  if (FFMPEG_UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    return {
      ok: false,
      message: "出于安全限制，FFmpeg 路径不支持网络共享路径（UNC）或设备路径，请指认本地 ffmpeg 可执行文件。",
    };
  }
  const isWindowsDrivePath = /^[A-Za-z]:[\\/]/u.test(trimmed);
  const baseName = (isWindowsDrivePath ? path.win32.basename(trimmed) : path.basename(trimmed)).toLowerCase();
  const ext = path.extname(baseName).toLowerCase();
  if (FFMPEG_FORBIDDEN_SCRIPT_EXTS.has(ext)) {
    return {
      ok: false,
      message: "出于安全限制，FFmpeg 路径不支持脚本包装文件，请指认真实的 ffmpeg 可执行文件。",
    };
  }
  if (!ALLOWED_FFMPEG_BASENAMES.has(baseName)) {
    return {
      ok: false,
      message: "出于安全限制，仅允许执行名为 ffmpeg 或 ffprobe 的本地可执行文件。",
    };
  }
  return { ok: true };
}

function validateFfmpegExecutableOnDisk(candidate: string): FfmpegPathValidationResult {
  const syntax = validateFfmpegExecutablePathSyntax(candidate);
  if (!syntax.ok) return syntax;
  const trimmed = candidate.trim();
  if (!isExistingFile(trimmed)) {
    return {
      ok: false,
      message: "找不到所选的 FFmpeg 可执行文件，请检查路径是否存在。",
    };
  }
  try {
    const realBaseName = path.basename(realpathSync(trimmed)).toLowerCase();
    if (!ALLOWED_FFMPEG_BASENAMES.has(realBaseName)) {
      return {
        ok: false,
        message: "出于安全限制，仅允许执行名为 ffmpeg 或 ffprobe 的本地可执行文件。",
      };
    }
  } catch {
    return {
      ok: false,
      message: "找不到所选的 FFmpeg 可执行文件，请检查路径是否存在。",
    };
  }
  return { ok: true };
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
    const syntax = validateFfmpegExecutablePathSyntax(configured);
    if (!syntax.ok) {
      return {
        found: false,
        path: null,
        source: null,
        searchedPaths: searched,
        message: syntax.message ?? "外部 FFmpeg 路径不合法。",
      };
    }
    if (validateFfmpegExecutableOnDisk(configured).ok) {
      return { found: true, path: configured, source: "configured", searchedPaths: searched, message: "使用用户指认的 FFmpeg 路径。" };
    }
  }

  const envPath = (options.env ?? process.env).AVW_FFMPEG_PATH?.trim();
  if (envPath) {
    searched.push(envPath);
    if (validateFfmpegExecutableOnDisk(envPath).ok) {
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
const FFMPEG_TASKKILL_TIMEOUT_MS = 1500;
const MAX_FFMPEG_STREAM_BYTES = 64 * 1024;
const PROBE_DEFAULT_TIMEOUT_MS = 5_000;
const MAX_FFMPEG_ERROR_CHARS = 300;
const DEFAULT_PIPELINE_TOTAL_TIMEOUT_MS = 2_700_000;
const DEFAULT_STEP_MIN_TIMEOUT_MS = 120_000;
const DEFAULT_CONCAT_MIN_TIMEOUT_MS = 180_000;
const DEFAULT_STEP_MAX_TIMEOUT_MS = 900_000;
const MAX_MP4_BOX_ITERATIONS = 10_000;
const FFMPEG_PROTOCOL_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,}:/u;
const BUSY_FS_RETRY_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
const BUSY_FS_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

/** 校验传入 FFmpeg 参数的本地路径：阻断控制字符、前置 '-' 参数注入与非盘符协议前缀（如 http:/concat:/pipe:）。 */
export function assertSafeFfmpegPathArg(rawPath: string, label: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error(`${label}不能为空。`);
  }
  if (FFMPEG_PATH_CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error(`${label}包含非法控制字符，已拒绝传给 FFmpeg。`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("-")) {
    throw new Error(`${label}不能以 '-' 开头，已拦截非法参数注入。`);
  }
  if (FFMPEG_PROTOCOL_PREFIX_RE.test(trimmed)) {
    throw new Error(`${label}不允许携带 FFmpeg 协议前缀，请传入本地文件路径。`);
  }
  return rawPath;
}

/** 跨平台可靠终止 FFmpeg 子进程树（Windows 显式调用 System32\\taskkill.exe 并在失败时回退 SIGKILL），并销毁流句柄避免文件锁残留。 */
export function terminateChildProcessTree(
  child: ChildProcess,
  options: { taskkillTimeoutMs?: number } = {},
): Promise<void> {
  const destroyStreams = (): void => {
    try {
      child.stdout?.destroy();
    } catch {
      // ignore stream destroy failure
    }
    try {
      child.stderr?.destroy();
    } catch {
      // ignore stream destroy failure
    }
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    destroyStreams();
    return Promise.resolve();
  }

  const fallbackSigkill = (): void => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore kill failure
    }
  };

  if (process.platform === "win32" && child.pid !== undefined) {
    const pid = child.pid;
    const taskkillExe = path.join(
      process.env.SystemRoot || process.env.windir || "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    const timeoutMs = options.taskkillTimeoutMs ?? FFMPEG_TASKKILL_TIMEOUT_MS;
    return new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (needFallback: boolean): void => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (needFallback) fallbackSigkill();
        destroyStreams();
        resolve();
      };
      try {
        const tk = spawn(taskkillExe, ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        timer = setTimeout(() => {
          try {
            tk.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish(true);
        }, timeoutMs);
        timer.unref?.();
        tk.once("error", () => finish(true));
        tk.once("close", (code) => finish(code !== 0));
      } catch {
        finish(true);
      }
    });
  }

  fallbackSigkill();
  destroyStreams();
  return Promise.resolve();
}

async function rmWithBusyRetry(
  target: string,
  options: { recursive?: boolean; force?: boolean },
): Promise<void> {
  for (let attempt = 0; attempt <= BUSY_FS_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await rm(target, options);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      if (attempt >= BUSY_FS_RETRY_DELAYS_MS.length || !code || !BUSY_FS_RETRY_CODES.has(code)) {
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, BUSY_FS_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

function formatFfmpegErrorDetail(rawStderr: string, fallback: string): string {
  const redacted = redactSecrets(rawStderr)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")
    .trim();
  if (redacted.length === 0) return fallback;
  if (redacted.length <= MAX_FFMPEG_ERROR_CHARS) return redacted;
  return `…${redacted.slice(-MAX_FFMPEG_ERROR_CHARS)}`;
}

function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  let end = buffer.byteLength;
  if (end === 0) return buffer;
  let cont = 0;
  while (end - 1 - cont >= 0 && cont < 3 && (buffer[end - 1 - cont]! & 0xc0) === 0x80) {
    cont += 1;
  }
  const leadIdx = end - 1 - cont;
  if (leadIdx >= 0) {
    const lead = buffer[leadIdx]!;
    const expectedLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (expectedLen > cont + 1) {
      end = leadIdx;
    }
  }
  return buffer.subarray(0, end);
}

function decodeUtf8TailBuffer(buffer: Buffer): string {
  if (buffer.length === 0) return "";
  let start = 0;
  // 若尾部截断落在多字节 UTF-8 字符中间，跳过最多 3 个续字节避免开头出现替换乱码。
  while (start < Math.min(3, buffer.length) && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return new StringDecoder("utf8").write(buffer.subarray(start));
}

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
    const stdoutHeadChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrTail: Buffer = Buffer.alloc(0);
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

    const readStdout = (): string => {
      const merged = stdoutHeadChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(stdoutHeadChunks);
      const decoder = new StringDecoder("utf8");
      return stdoutTruncated
        ? decoder.write(trimIncompleteUtf8Tail(merged))
        : decoder.write(merged) + decoder.end();
    };
    const readStderr = (): string => decodeUtf8TailBuffer(stderrTail);

    const finish = (outcome: { ok: boolean; stdout?: string; stderr: string; exitCode: number | null }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (stdoutBytes >= MAX_FFMPEG_STREAM_BYTES) {
        if (buf.byteLength > 0) stdoutTruncated = true;
        return;
      }
      const remaining = MAX_FFMPEG_STREAM_BYTES - stdoutBytes;
      if (buf.byteLength > remaining) {
        stdoutTruncated = true;
        stdoutHeadChunks.push(Buffer.from(buf.subarray(0, remaining)));
        stdoutBytes += remaining;
      } else {
        stdoutHeadChunks.push(Buffer.from(buf));
        stdoutBytes += buf.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.byteLength === 0) return;
      if (buf.byteLength >= MAX_FFMPEG_STREAM_BYTES) {
        stderrTail = Buffer.from(buf.subarray(buf.byteLength - MAX_FFMPEG_STREAM_BYTES));
      } else {
        const combined = stderrTail.byteLength === 0 ? buf : Buffer.concat([stderrTail, buf]);
        stderrTail = combined.byteLength > MAX_FFMPEG_STREAM_BYTES
          ? Buffer.from(combined.subarray(combined.byteLength - MAX_FFMPEG_STREAM_BYTES))
          : Buffer.from(combined);
      }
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
        void terminateChildProcessTree(child).finally(() => {
          if (settled) return;
          forceSettleTimer = setTimeout(() => {
            if (settled) return;
            finish({ ok: false, stdout: readStdout(), stderr: readStderr() || "FFmpeg 执行已中止。", exitCode: null });
          }, FFMPEG_FORCE_SETTLE_MS);
          forceSettleTimer.unref?.();
        });
      }, FFMPEG_KILL_GRACE_MS);
      killGraceTimer.unref?.();
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      finish({ ok: false, stdout: readStdout(), stderr: err.message, exitCode: null });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, stdout: readStdout(), stderr: readStderr(), exitCode: code });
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
  if (options.executor === undefined) {
    if (trimmed.length > 500 || FFMPEG_PATH_CONTROL_CHAR_RE.test(trimmed)) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: "外部 FFmpeg 路径包含非法控制字符或超过长度上限，请重新选择有效的 ffmpeg 可执行文件。",
      };
    }
    if (FFMPEG_UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: "出于安全限制，FFmpeg 路径不支持网络共享路径（UNC）或设备路径，请指认本地 ffmpeg 可执行文件。",
      };
    }
    const ext = path.extname(path.basename(trimmed)).toLowerCase();
    if (FFMPEG_FORBIDDEN_SCRIPT_EXTS.has(ext)) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: "出于安全限制，FFmpeg 路径不支持脚本包装文件，请指认真实的 ffmpeg 可执行文件。",
      };
    }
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
    const diskCheck = validateFfmpegExecutableOnDisk(trimmed);
    if (!diskCheck.ok) {
      return {
        ok: false,
        executablePath: trimmed,
        version: null,
        isGpl: false,
        isLgpl: false,
        summary: "",
        message: diskCheck.message ?? "出于安全限制，仅允许执行名为 ffmpeg 或 ffprobe 的本地可执行文件。",
      };
    }
  }

  const timeoutSignal = AbortSignal.timeout(PROBE_DEFAULT_TIMEOUT_MS);
  const combinedSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const outcome = await executor(trimmed, ["-version"], { signal: combinedSignal });
  const combined = [outcome.stdout ?? "", outcome.stderr ?? ""]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");
  const lines = combined.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const firstLine = (lines[0] ?? "").slice(0, 200);
  const versionMatch = combined.match(/\bffmpeg\s+version\s+([^\s]+)/iu);
  const version = versionMatch?.[1] ?? null;

  const hasEnableGplFlag = /--enable-gpl\b|--enable-nonfree\b/iu.test(combined);
  const hasGplBanner =
    (/\bGNU General Public License\b/iu.test(combined) && !/\bGNU Lesser General Public License\b/iu.test(combined)) ||
    /\blicense:\s*(?:nonfree|GPL)\b/iu.test(combined);
  const hasConfigurationLine = /\bconfiguration:/iu.test(combined);
  const isGpl = hasEnableGplFlag || hasGplBanner;
  const isLgpl =
    !isGpl &&
    (/--disable-gpl\b|\bLGPL\b|GNU Lesser General Public License/iu.test(combined) || hasConfigurationLine);

  if (!outcome.ok) {
    return {
      ok: false,
      executablePath: trimmed,
      version,
      isGpl,
      isLgpl,
      summary: firstLine,
      message: firstLine.length > 0
        ? `无法运行 FFmpeg 版本探测：${formatFfmpegErrorDetail(firstLine, "执行失败")}`
        : "无法运行所选文件，请确认它是有效的 FFmpeg 可执行程序。",
    };
  }

  if (version === null) {
    return {
      ok: false,
      executablePath: trimmed,
      version: null,
      isGpl: false,
      isLgpl: false,
      summary: firstLine,
      message: "所选程序输出不包含有效的 FFmpeg 版本标识，请确认它是真正的 ffmpeg 可执行文件。",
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
      message: `已识别 FFmpeg ${version}，检测到含 GPL/nonfree 编译选项，仅作本机个人调用提示。`,
    };
  }

  return {
    ok: true,
    executablePath: trimmed,
    version,
    isGpl: false,
    isLgpl,
    summary: firstLine,
    message: `已识别 FFmpeg ${version}${isLgpl ? "（纯 LGPL 配置）" : ""}。`,
  };
}

/**
 * 探测视频容器是否存在真实音轨：
 * - MP4/MOV/M4V：纯 Node 扫描 moov -> trak -> mdia -> hdlr === "soun"；
 * - WebM/MKV（EBML/Matroska，魔数 1A 45 DF A3）：纯 Node 解析 VINT 扫描 Segment -> Tracks -> TrackEntry -> TrackType === 2。
 * 若为无声 AI 视频或未知/损坏容器头，返回 false，触发 FFmpeg anullsrc 补齐 48kHz 立体声。
 */
export function probeMediaHasAudioStream(filePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return false;
  }
  const readBytes = (offset: number, length: number, end: number): Buffer | null => {
    if (offset < 0 || length <= 0 || offset + length > end) return null;
    const buf = Buffer.alloc(length);
    return readSync(fd, buf, 0, length, offset) === length ? buf : null;
  };
  const readEbmlVint = (
    offset: number,
    end: number,
    stripMarker: boolean,
  ): { value: bigint; width: number; unknown: boolean } | null => {
    const firstBuf = readBytes(offset, 1, end);
    if (!firstBuf) return null;
    const first = firstBuf[0]!;
    if (first === 0) return null;
    let width = 1;
    let mask = 0x80;
    while (width <= 8 && (first & mask) === 0) {
      width += 1;
      mask >>= 1;
    }
    if (width > 8) return null;
    if (!stripMarker && width > 4) return null;
    const fullBuf = width === 1 ? firstBuf : readBytes(offset, width, end);
    if (!fullBuf) return null;
    let val = BigInt(stripMarker ? first & (mask - 1) : first);
    for (let i = 1; i < width; i += 1) {
      val = (val << 8n) | BigInt(fullBuf[i]!);
    }
    const unknown = stripMarker && val === ((1n << BigInt(7 * width)) - 1n);
    return { value: val, width, unknown };
  };
  const scanEbmlTrackEntry = (start: number, end: number): boolean => {
    let off = start;
    let iters = 0;
    while (off < end && iters < 2000) {
      iters += 1;
      const id = readEbmlVint(off, end, false);
      if (!id) return false;
      const size = readEbmlVint(off + id.width, end, true);
      if (!size || size.unknown) return false;
      const dataStart = off + id.width + size.width;
      if (size.value > BigInt(end - dataStart) || size.value > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      const dataLen = Number(size.value);
      const nextOff = dataStart + dataLen;
      if (nextOff <= off) return false;
      if (id.value === 0x83n && dataLen >= 1 && dataLen <= 8) {
        const typeBuf = readBytes(dataStart, dataLen, end);
        if (!typeBuf) return false;
        let trackType = 0n;
        for (let i = 0; i < dataLen; i += 1) {
          trackType = (trackType << 8n) | BigInt(typeBuf[i]!);
        }
        if (trackType === 2n) return true;
      }
      off = nextOff;
    }
    return false;
  };
  const scanEbmlTracks = (start: number, end: number): boolean => {
    let off = start;
    let iters = 0;
    while (off < end && iters < 2000) {
      iters += 1;
      const id = readEbmlVint(off, end, false);
      if (!id) return false;
      const size = readEbmlVint(off + id.width, end, true);
      if (!size || size.unknown) return false;
      const dataStart = off + id.width + size.width;
      if (size.value > BigInt(end - dataStart) || size.value > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      const nextOff = dataStart + Number(size.value);
      if (nextOff <= off) return false;
      if (id.value === 0xaen && scanEbmlTrackEntry(dataStart, nextOff)) {
        return true;
      }
      off = nextOff;
    }
    return false;
  };
  const parseEbmlSeekHeadForTracks = (start: number, end: number, segmentDataStart: number): number | null => {
    let off = start;
    let iters = 0;
    while (off < end && iters < 2000) {
      iters += 1;
      const id = readEbmlVint(off, end, false);
      if (!id) return null;
      const size = readEbmlVint(off + id.width, end, true);
      if (!size || size.unknown) return null;
      const dataStart = off + id.width + size.width;
      if (size.value > BigInt(end - dataStart) || size.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      const nextOff = dataStart + Number(size.value);
      if (nextOff <= off) return null;
      if (id.value === 0x4dbbn) {
        let seekOff = dataStart;
        let seekIters = 0;
        let seekId: bigint | null = null;
        let seekPos: bigint | null = null;
        while (seekOff < nextOff && seekIters < 64) {
          seekIters += 1;
          const fieldId = readEbmlVint(seekOff, nextOff, false);
          if (!fieldId) break;
          const fieldSize = readEbmlVint(seekOff + fieldId.width, nextOff, true);
          if (!fieldSize || fieldSize.unknown) break;
          const fieldStart = seekOff + fieldId.width + fieldSize.width;
          if (fieldSize.value > BigInt(nextOff - fieldStart) || fieldSize.value > BigInt(Number.MAX_SAFE_INTEGER)) break;
          const fieldLen = Number(fieldSize.value);
          const fieldEnd = fieldStart + fieldLen;
          if (fieldEnd <= seekOff) break;
          if (fieldId.value === 0x53abn && fieldLen >= 1 && fieldLen <= 4) {
            const buf = readBytes(fieldStart, fieldLen, nextOff);
            if (buf) {
              let val = 0n;
              for (let i = 0; i < fieldLen; i += 1) val = (val << 8n) | BigInt(buf[i]!);
              seekId = val;
            }
          } else if (fieldId.value === 0x53acn && fieldLen >= 1 && fieldLen <= 8) {
            const buf = readBytes(fieldStart, fieldLen, nextOff);
            if (buf) {
              let val = 0n;
              for (let i = 0; i < fieldLen; i += 1) val = (val << 8n) | BigInt(buf[i]!);
              seekPos = val;
            }
          }
          seekOff = fieldEnd;
        }
        if (seekId === 0x1654ae6bn && seekPos !== null && seekPos <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const absTarget = segmentDataStart + Number(seekPos);
          if (Number.isSafeInteger(absTarget) && absTarget >= segmentDataStart) {
            return absTarget;
          }
        }
      }
      off = nextOff;
    }
    return null;
  };
  const scanEbmlTracksAt = (targetOff: number, segEnd: number): boolean => {
    if (targetOff < 0 || targetOff >= segEnd) return false;
    const id = readEbmlVint(targetOff, segEnd, false);
    if (!id || id.value !== 0x1654ae6bn) return false;
    const size = readEbmlVint(targetOff + id.width, segEnd, true);
    if (!size) return false;
    const start = targetOff + id.width + size.width;
    if (size.unknown) return scanEbmlTracks(start, segEnd);
    if (size.value > BigInt(segEnd - start) || size.value > BigInt(Number.MAX_SAFE_INTEGER)) return false;
    const end = start + Number(size.value);
    if (end <= targetOff) return false;
    return scanEbmlTracks(start, end);
  };
  const scanEbmlFile = (fileEnd: number): boolean => {
    let off = 0;
    let iters = 0;
    while (off < fileEnd && iters < 2000) {
      iters += 1;
      const id = readEbmlVint(off, fileEnd, false);
      if (!id) return false;
      const size = readEbmlVint(off + id.width, fileEnd, true);
      if (!size) return false;
      const dataStart = off + id.width + size.width;
      if (id.value === 0x18538067n) {
        const segEnd = size.unknown
          ? fileEnd
          : size.value > BigInt(fileEnd - dataStart) || size.value > BigInt(Number.MAX_SAFE_INTEGER)
            ? fileEnd
            : dataStart + Number(size.value);
        let segOff = dataStart;
        let segIters = 0;
        let seekHeadTracksOffset: number | null = null;
        while (segOff < segEnd && segIters < 10_000) {
          segIters += 1;
          const childId = readEbmlVint(segOff, segEnd, false);
          if (!childId) break;
          const childSize = readEbmlVint(segOff + childId.width, segEnd, true);
          if (!childSize) break;
          const childStart = segOff + childId.width + childSize.width;
          if (childId.value === 0x1654ae6bn) {
            if (childSize.unknown) {
              return scanEbmlTracks(childStart, segEnd);
            }
            if (childSize.value > BigInt(segEnd - childStart) || childSize.value > BigInt(Number.MAX_SAFE_INTEGER)) {
              return false;
            }
            const tracksEnd = childStart + Number(childSize.value);
            if (tracksEnd <= segOff) return false;
            return scanEbmlTracks(childStart, tracksEnd);
          }
          if (childSize.unknown) {
            // 遇到未知长度元素（如流式 Cluster）时，若有 SeekHead 记录的尾部 Tracks 偏移则直接跳转探测。
            break;
          }
          if (childSize.value > BigInt(segEnd - childStart) || childSize.value > BigInt(Number.MAX_SAFE_INTEGER)) {
            break;
          }
          const nextSegOff = childStart + Number(childSize.value);
          if (nextSegOff <= segOff) break;
          if (childId.value === 0x114d9b74n && seekHeadTracksOffset === null) {
            seekHeadTracksOffset = parseEbmlSeekHeadForTracks(childStart, nextSegOff, dataStart);
          }
          segOff = nextSegOff;
        }
        if (seekHeadTracksOffset !== null && seekHeadTracksOffset < segEnd) {
          return scanEbmlTracksAt(seekHeadTracksOffset, segEnd);
        }
        return false;
      }
      if (size.unknown) return false;
      if (size.value > BigInt(fileEnd - dataStart) || size.value > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      const nextOff = dataStart + Number(size.value);
      if (nextOff <= off) return false;
      off = nextOff;
    }
    return false;
  };
  const readBox = (offset: number, end: number): { type: string; totalSize: number; bodyStart: number; bodySize: number } | null => {
    if (offset + 8 > end) return null;
    const hdr = Buffer.alloc(8);
    if (readSync(fd, hdr, 0, 8, offset) < 8) return null;
    let totalSize = hdr.readUInt32BE(0);
    const type = hdr.toString("latin1", 4, 8);
    let bodyStart = offset + 8;
    if (totalSize === 1) {
      if (bodyStart + 8 > end) return null;
      const large = Buffer.alloc(8);
      if (readSync(fd, large, 0, 8, bodyStart) < 8) return null;
      const hi = BigInt(large.readUInt32BE(0));
      const lo = BigInt(large.readUInt32BE(4));
      const size64 = (hi << 32n) | lo;
      bodyStart += 8;
      if (
        size64 < BigInt(bodyStart - offset) ||
        size64 > BigInt(end - offset) ||
        size64 > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return null;
      }
      totalSize = Number(size64);
    } else if (totalSize === 0) {
      totalSize = end - offset;
    }
    if (!Number.isSafeInteger(totalSize) || totalSize < bodyStart - offset || totalSize <= 0) return null;
    return { type, totalSize, bodyStart, bodySize: offset + totalSize - bodyStart };
  };
  const mp4Budget = { boxes: 0 };
  const scanRange = (start: number, end: number, depth: number): boolean => {
    if (depth > 5) return false;
    let off = start;
    while (off < end) {
      mp4Budget.boxes += 1;
      if (mp4Budget.boxes > MAX_MP4_BOX_ITERATIONS) return false;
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
    const magic = readBytes(0, 4, fileEnd);
    if (magic && magic[0] === 0x1a && magic[1] === 0x45 && magic[2] === 0xdf && magic[3] === 0xa3) {
      return scanEbmlFile(fileEnd);
    }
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

/** 按目标分辨率像素量分档设置清晰视频码率，避免回落到 FFmpeg 默认 200 kb/s 低码率糊片。 */
export function resolveVideoBitrateArgs(width: number, height: number): string[] {
  const pixels = width * height;
  if (pixels >= 1920 * 1080 * 1.8) {
    return ["-b:v", "12M", "-maxrate", "18M", "-bufsize", "24M"];
  }
  if (pixels >= 1280 * 720 * 1.3) {
    return ["-b:v", "8M", "-maxrate", "12M", "-bufsize", "16M"];
  }
  return ["-b:v", "4M", "-maxrate", "6M", "-bufsize", "8M"];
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
  assertSafeFfmpegPathArg(outputPath, "输出路径");
  if (!Number.isFinite(clip.effectiveSeconds) || clip.effectiveSeconds <= 0) {
    throw new Error("片段有效时长必须为正数。");
  }
  const effectiveSeconds = Math.min(MAX_AUDIO_FILTER_SECONDS, clip.effectiveSeconds);
  const effStr = formatFilterNumber(effectiveSeconds);
  const trimStart =
    Number.isFinite(clip.trimStartSeconds) && clip.trimStartSeconds > 0
      ? Math.min(MAX_AUDIO_FILTER_SECONDS, clip.trimStartSeconds)
      : 0;
  const audioVolume = Number.isFinite(clip.audioVolume) ? Math.min(2, Math.max(0, clip.audioVolume)) : 1;

  const vf = buildVideoNormalizeFilter({ width, height, fps, fitMode: clip.fitMode });
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  const hasRealVideo = clip.clipType === "video" && clip.stagedMediaAbsolutePath !== null;
  const hasRealStill = (clip.clipType === "intentional_still" || clip.clipType === "placeholder_still") && clip.stagedMediaAbsolutePath !== null;

  if (hasRealVideo) {
    const mediaPath = assertSafeFfmpegPathArg(clip.stagedMediaAbsolutePath!, "素材路径");
    if (trimStart > 0) args.push("-ss", formatFilterNumber(trimStart));
    args.push("-t", effStr, "-i", mediaPath);
    const useAudio = clip.audioEnabled && clip.hasAudioStream === true;
    if (!useAudio) {
      args.push("-f", "lavfi", "-t", effStr, "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
      args.push("-map", "0:v:0", "-map", "1:a:0");
    } else {
      args.push("-map", "0:v:0", "-map", "0:a:0?");
    }
    const volPart = Math.abs(audioVolume - 1) > 1e-3 ? `,volume=${formatFilterNumber(audioVolume)}` : "";
    const af = useAudio
      ? `aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo${volPart},apad=whole_dur=${effStr},atrim=0:${effStr}`
      : "anull";
    args.push("-vf", `${vf},tpad=stop_mode=clone:stop_duration=${effStr}`, "-af", af);
  } else if (hasRealStill) {
    const stillPath = assertSafeFfmpegPathArg(clip.stagedMediaAbsolutePath!, "素材路径");
    const ext = path.extname(stillPath).toLowerCase();
    if (ext === ".gif") {
      // 实测随包 FFmpeg 7.1.1 的 gif demuxer 不支持 -stream_loop -1 回绕 seek（报 Operation not permitted）；使用 -f gif -ignore_loop 0 避免失败，并以 tpad 定格补足时长。
      args.push("-f", "gif", "-ignore_loop", "0", "-t", effStr, "-i", stillPath);
    } else {
      args.push("-f", "image2", "-pattern_type", "none", "-loop", "1", "-t", effStr, "-i", stillPath);
    }
    args.push("-f", "lavfi", "-t", effStr, "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
    const stillVf = ext === ".gif" ? `${vf},tpad=stop_mode=clone:stop_duration=${effStr}` : vf;
    args.push("-map", "0:v:0", "-map", "1:a:0", "-vf", stillVf);
  } else {
    // 缺素材顶位黑卡 + 静音轨，保证 concat 与音轨连续不断。
    args.push("-f", "lavfi", "-t", effStr, "-i", `color=c=black:s=${width}x${height}:r=${fps}`);
    args.push("-f", "lavfi", "-t", effStr, "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
    args.push("-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${fps},setsar=1,format=yuv420p`);
  }

  args.push(
    "-c:v", videoCodec,
    ...resolveVideoBitrateArgs(width, height),
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", "48000",
    "-ac", "2",
    "-avoid_negative_ts", "make_zero",
    "-t", effStr,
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

export interface StagedAudioMixInput {
  /** 位于 partsDir 内的纯 ASCII 相对文件名（如 audio-001.mp3）。 */
  stagedFileName: string;
  clip: ExportPlanAudioClip;
}

const MIN_AUDIO_FILTER_DURATION_SECONDS = 1e-6;
const MIN_AUDIO_FADE_SECONDS = 0.001;
const MAX_AUDIO_FILTER_SECONDS = 86_400;

function formatFilterNumber(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_AUDIO_FILTER_SECONDS) return "0";
  const fixed = value.toFixed(6).replace(/\.?0+$/u, "");
  return fixed === "-0" || fixed === "" ? "0" : fixed;
}

function resolveAudioClipExtension(clip: ExportPlanAudioClip, stagedFileName?: string): string {
  const raw = clip.extension || (stagedFileName ? path.extname(stagedFileName) : path.extname(clip.fileName || clip.relativePath || clip.absolutePath || ""));
  return raw.trim().toLowerCase();
}

function resolveActiveAudioClipDuration(clip: ExportPlanAudioClip, videoTotalDurationSeconds?: number): number {
  let duration = 0;
  if (typeof clip.effectiveSeconds === "number" && Number.isFinite(clip.effectiveSeconds) && clip.effectiveSeconds > 0) {
    duration = clip.effectiveSeconds;
  } else if (
    typeof clip.startSeconds === "number"
    && typeof clip.endSeconds === "number"
    && Number.isFinite(clip.startSeconds)
    && Number.isFinite(clip.endSeconds)
    && clip.endSeconds > clip.startSeconds
  ) {
    duration = clip.endSeconds - clip.startSeconds;
  }
  if (duration <= 0) return 0;
  if (
    !clip.loop
    && typeof clip.sourceDurationSeconds === "number"
    && Number.isFinite(clip.sourceDurationSeconds)
    && clip.sourceDurationSeconds > 0
  ) {
    const trimStart = Number.isFinite(clip.trimStartSeconds) && clip.trimStartSeconds >= 0 ? clip.trimStartSeconds : 0;
    const playable = Math.max(0, clip.sourceDurationSeconds - trimStart);
    duration = Math.min(duration, playable);
  }
  if (
    typeof videoTotalDurationSeconds === "number"
    && Number.isFinite(videoTotalDurationSeconds)
    && videoTotalDurationSeconds > 0
  ) {
    const startSec = Number.isFinite(clip.startSeconds) && clip.startSeconds > 0 ? clip.startSeconds : 0;
    const remainingVideo = videoTotalDurationSeconds - startSec;
    if (remainingVideo <= 0) return 0;
    duration = Math.min(duration, remainingVideo);
  }
  duration = Math.min(duration, MAX_AUDIO_FILTER_SECONDS);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function isActiveAudioMixClip(clip: ExportPlanAudioClip, videoTotalDurationSeconds?: number): boolean {
  if (
    clip.muted
    || !Number.isFinite(clip.startSeconds)
    || clip.startSeconds < 0
    || clip.startSeconds > MAX_AUDIO_FILTER_SECONDS
  ) {
    return false;
  }
  if (
    typeof videoTotalDurationSeconds === "number"
    && Number.isFinite(videoTotalDurationSeconds)
    && videoTotalDurationSeconds > 0
    && clip.startSeconds >= videoTotalDurationSeconds
  ) {
    return false;
  }
  return resolveActiveAudioClipDuration(clip, videoTotalDurationSeconds) >= MIN_AUDIO_FILTER_DURATION_SECONDS;
}

/**
 * 构造 Stage 2 多轨混音 filter_complex：
 * - [0:a] 为视频主音轨（已由 Stage 1 统一为 48kHz stereo，或补齐 anullsrc）；
 * - [1:a]..[M:a] 为依次挂接的活跃音频片段，均经过 atrim / asetpts / aresample=48000 /
 *   aformat=sample_fmts=fltp:channel_layouts=stereo / 限幅 afade(<= dur/2) / volume / adelay（原始 ADTS .aac 循环经 aloop 兜底）；
 * - 最终经 amix=inputs=N:duration=first:dropout_transition=0:normalize=0 与 alimiter=limit=0.98:attack=5:release=50 输出 [aout]；
 * - 严禁将任何用户原始文件名或标签写入滤镜图字符串。
 */
export function buildAudioMixFilterComplex(
  audioClips: readonly ExportPlanAudioClip[],
  options: { videoTotalDurationSeconds?: number } = {},
): string {
  const videoTotal = options.videoTotalDurationSeconds;
  const activeClips = audioClips.filter((clip) => isActiveAudioMixClip(clip, videoTotal));
  if (activeClips.length === 0) return "";

  const chains: string[] = [
    "[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a0]",
  ];
  const mixInputs: string[] = ["[a0]"];

  for (const [index, clip] of activeClips.entries()) {
    const inputIndex = index + 1;
    const duration = resolveActiveAudioClipDuration(clip, videoTotal);
    let trimStart = Number.isFinite(clip.trimStartSeconds) && clip.trimStartSeconds >= 0
      ? Math.min(MAX_AUDIO_FILTER_SECONDS, clip.trimStartSeconds)
      : 0;
    if (
      clip.loop
      && typeof clip.sourceDurationSeconds === "number"
      && Number.isFinite(clip.sourceDurationSeconds)
      && clip.sourceDurationSeconds > 0
      && trimStart >= clip.sourceDurationSeconds
    ) {
      trimStart = trimStart % clip.sourceDurationSeconds;
    }

    const halfDur = duration / 2;
    const rawFadeIn = Number.isFinite(clip.fadeInSeconds) && clip.fadeInSeconds > 0 ? clip.fadeInSeconds : 0;
    const rawFadeOut = Number.isFinite(clip.fadeOutSeconds) && clip.fadeOutSeconds > 0 ? clip.fadeOutSeconds : 0;
    const fadeIn = Math.min(halfDur, rawFadeIn);
    const fadeOut = Math.min(halfDur, rawFadeOut);
    const fadeOutStart = Math.max(0, duration - fadeOut);
    const fadeInFormatted = fadeIn >= MIN_AUDIO_FADE_SECONDS ? formatFilterNumber(fadeIn) : "0";
    const fadeOutFormatted = fadeOut >= MIN_AUDIO_FADE_SECONDS ? formatFilterNumber(fadeOut) : "0";

    const volume = Number.isFinite(clip.volume) ? Math.min(2, Math.max(0, clip.volume)) : 1;
    const startSeconds = Number.isFinite(clip.startSeconds) && clip.startSeconds > 0
      ? Math.min(MAX_AUDIO_FILTER_SECONDS, clip.startSeconds)
      : 0;
    const delayMs = Math.max(0, Math.round(startSeconds * 1000));
    const useAloop = clip.loop && resolveAudioClipExtension(clip) === ".aac";

    const filters: string[] = useAloop
      ? [
          "aresample=48000",
          "aformat=sample_fmts=fltp:channel_layouts=stereo",
          "aloop=loop=-1:size=2147483647",
          `atrim=start=${formatFilterNumber(trimStart)}:duration=${formatFilterNumber(duration)}`,
          "asetpts=PTS-STARTPTS",
        ]
      : [
          `atrim=start=${formatFilterNumber(trimStart)}:duration=${formatFilterNumber(duration)}`,
          "asetpts=PTS-STARTPTS",
          "aresample=48000",
          "aformat=sample_fmts=fltp:channel_layouts=stereo",
        ];
    if (fadeInFormatted !== "0") {
      filters.push(`afade=t=in:st=0:d=${fadeInFormatted}`);
    }
    if (fadeOutFormatted !== "0") {
      filters.push(`afade=t=out:st=${formatFilterNumber(fadeOutStart)}:d=${fadeOutFormatted}`);
    }
    filters.push(`volume=${formatFilterNumber(volume)}`);
    filters.push(`adelay=${delayMs}|${delayMs}`);

    const label = `[a${inputIndex}]`;
    chains.push(`[${inputIndex}:a]${filters.join(",")}${label}`);
    mixInputs.push(label);
  }

  const totalInputs = activeClips.length + 1;
  chains.push(
    `${mixInputs.join("")}amix=inputs=${totalInputs}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50[aout]`,
  );
  return chains.join(";");
}

export function buildConcatFfmpegArgs(params: {
  concatListPath: string;
  outputMp4Path: string;
  assPath: string | null;
  fontsDir: string | null;
  videoCodec: "h264_mf" | "libopenh264";
  width?: number;
  height?: number;
  forceReencode?: boolean;
  stagedAudioInputs?: readonly StagedAudioMixInput[];
  videoTotalDurationSeconds?: number;
}): string[] {
  const {
    concatListPath,
    outputMp4Path,
    assPath,
    fontsDir,
    videoCodec,
    width = 1920,
    height = 1080,
    forceReencode = false,
    stagedAudioInputs = [],
    videoTotalDurationSeconds,
  } = params;
  if (FORBIDDEN_PATH_CTRL_RE.test(concatListPath) || FORBIDDEN_PATH_CTRL_RE.test(outputMp4Path)) {
    throw new Error("FFmpeg 输入或输出路径包含非法控制字符。");
  }
  if (assPath !== null && FORBIDDEN_PATH_CTRL_RE.test(assPath)) {
    throw new Error("字幕路径包含非法控制字符。");
  }
  if (fontsDir !== null && FORBIDDEN_PATH_CTRL_RE.test(fontsDir)) {
    throw new Error("字体目录路径包含非法控制字符。");
  }

  const activeStagedAudio = stagedAudioInputs.filter((item) => isActiveAudioMixClip(item.clip, videoTotalDurationSeconds));
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", concatListPath];

  if (activeStagedAudio.length === 0) {
    if (assPath !== null) {
      const escapedAss = escapeFfmpegFilterPath(assPath);
      const fontsPart = fontsDir ? `:fontsdir=${escapeFfmpegFilterPath(fontsDir)}` : "";
      args.push("-vf", `ass=${escapedAss}${fontsPart}`, "-c:v", videoCodec, ...resolveVideoBitrateArgs(width, height), "-pix_fmt", "yuv420p", "-c:a", "copy");
    } else if (forceReencode) {
      args.push("-c:v", videoCodec, ...resolveVideoBitrateArgs(width, height), "-pix_fmt", "yuv420p", "-c:a", "copy");
    } else {
      args.push("-c", "copy");
    }
    args.push("-movflags", "+faststart", outputMp4Path);
    return args;
  }

  for (const item of activeStagedAudio) {
    if (
      FORBIDDEN_PATH_CTRL_RE.test(item.stagedFileName)
      || item.stagedFileName.includes("/")
      || item.stagedFileName.includes("\\")
      || item.stagedFileName.includes("'")
      || !SAFE_CONCAT_RELATIVE_FILE_RE.test(item.stagedFileName)
    ) {
      throw new Error("暂存音频文件名不符合纯 ASCII 安全白名单，已拒绝传给 FFmpeg。");
    }
    const ext = resolveAudioClipExtension(item.clip, item.stagedFileName);
    // 原始 ADTS .aac 不走 demuxer -stream_loop -1，改由滤镜图内 aloop 循环避免时间戳回绕错乱。
    if (item.clip.loop && ext !== ".aac") {
      args.push("-stream_loop", "-1");
    }
    args.push("-i", item.stagedFileName);
  }

  const filterComplex = buildAudioMixFilterComplex(
    activeStagedAudio.map((item) => item.clip),
    { videoTotalDurationSeconds },
  );
  args.push("-filter_complex", filterComplex, "-map", "0:v:0");
  if (assPath !== null) {
    const escapedAss = escapeFfmpegFilterPath(assPath);
    const fontsPart = fontsDir ? `:fontsdir=${escapeFfmpegFilterPath(fontsDir)}` : "";
    args.push("-vf", `ass=${escapedAss}${fontsPart}`, "-c:v", videoCodec, ...resolveVideoBitrateArgs(width, height), "-pix_fmt", "yuv420p");
  } else if (forceReencode) {
    args.push("-c:v", videoCodec, ...resolveVideoBitrateArgs(width, height), "-pix_fmt", "yuv420p");
  } else {
    args.push("-c:v", "copy");
  }
  args.push(
    "-map", "[aout]",
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", "48000",
    "-ac", "2",
    "-movflags", "+faststart",
    outputMp4Path,
  );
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
  options: {
    cwd: string;
    callerSignal?: AbortSignal;
    totalSignal?: AbortSignal;
    stepTimeoutMs?: number;
    partialOutputPath?: string;
    allowFallback?: boolean;
  },
): Promise<{ ok: boolean; codecUsed: "h264_mf" | "libopenh264"; stderr: string; timedOut?: boolean }> {
  const { callerSignal, totalSignal, stepTimeoutMs } = options;
  if (callerSignal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: "导出已取消。" };
  }
  if (totalSignal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: "FFmpeg 导出总耗时超出上限。", timedOut: true };
  }

  const runSingleAttempt = async (codec: "h264_mf" | "libopenh264") => {
    let stepTimedOut = false;
    const stepController = stepTimeoutMs !== undefined && stepTimeoutMs > 0 ? new AbortController() : null;
    let stepTimer: ReturnType<typeof setTimeout> | null = null;
    if (stepController !== null && stepTimeoutMs !== undefined) {
      stepTimer = setTimeout(() => {
        stepTimedOut = true;
        stepController.abort();
      }, stepTimeoutMs);
      stepTimer.unref?.();
    }
    const signals = [callerSignal, totalSignal, stepController?.signal].filter(
      (sig): sig is AbortSignal => sig !== undefined,
    );
    const combinedSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    try {
      const outcome = await executor(ffmpegPath, makeArgs(codec), { cwd: options.cwd, signal: combinedSignal });
      return {
        ...outcome,
        stepTimedOut,
      };
    } finally {
      if (stepTimer !== null) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
    }
  };

  const first = await runSingleAttempt(preferredCodec);
  if (first.ok) return { ok: true, codecUsed: preferredCodec, stderr: first.stderr };
  // D3-06: 已被用户取消或触及总超时时直接早退，绝不白跑二次回退编码 libopenh264。
  if (callerSignal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: first.stderr || "导出已取消。" };
  }
  if (totalSignal?.aborted) {
    return { ok: false, codecUsed: preferredCodec, stderr: first.stderr || "FFmpeg 导出总耗时超出上限。", timedOut: true };
  }
  const firstStderr = first.stepTimedOut ? first.stderr || "单步 FFmpeg 编码超时" : first.stderr;
  if (preferredCodec === "h264_mf" && options.allowFallback !== false) {
    if (options.partialOutputPath) {
      await rmWithBusyRetry(options.partialOutputPath, { force: true });
    }
    const second = await runSingleAttempt("libopenh264");
    if (second.ok) return { ok: true, codecUsed: "libopenh264", stderr: second.stderr };
    const secondStderr = second.stepTimedOut ? second.stderr || "单步 FFmpeg 编码超时" : second.stderr;
    return {
      ok: false,
      codecUsed: "libopenh264",
      stderr: `${firstStderr}\n[fallback libopenh264]: ${secondStderr}`.trim(),
      timedOut: first.stepTimedOut || second.stepTimedOut || totalSignal?.aborted === true,
    };
  }
  return { ok: false, codecUsed: preferredCodec, stderr: firstStderr, timedOut: first.stepTimedOut };
}

/**
 * 两阶段零转场 FFmpeg 直出 MP4 流水线：
 * Stage 1：逐段规格统一（aspect scale/pad/crop + setsar=1 + fps + yuv420p + 48kHz stereo / anullsrc）；
 * Stage 2：concat + 可选多轨音频混音（纯 ASCII 暂存音频）+ 可选 .ass 烧录（含 Windows 冒号转义与 fontsdir）+ -movflags +faststart。
 */
export async function runFfmpegMp4Pipeline(params: {
  ffmpegPath: string;
  stagingDir: string;
  clips: ExportPlanClip[];
  audioClips?: ExportPlanAudioClip[];
  aspectRatio: string;
  fps: number;
  assPath: string | null;
  fontsDir?: string | null;
  signal?: AbortSignal;
  executor?: FfmpegExecutor;
  stepTimeoutMs?: number;
  totalTimeoutMs?: number;
}): Promise<FfmpegPipelineResult> {
  const { ffmpegPath, stagingDir, clips, audioClips = [], aspectRatio, fps, assPath, fontsDir = null, signal } = params;
  const executor = params.executor ?? defaultFfmpegExecutor;
  if (params.executor === undefined) {
    const exeCheck = validateFfmpegExecutableOnDisk(ffmpegPath);
    if (!exeCheck.ok) {
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: null,
        errorMessage: exeCheck.message ?? "出于安全限制，仅允许执行名为 ffmpeg 或 ffprobe 的本地可执行文件。",
      };
    }
  }
  const { width, height } = resolveAspectRatioDimensions(aspectRatio);

  if (clips.length === 0) {
    return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "没有可拼接的时间线片段。" };
  }

  // 防御性二次校验：即使绕过 sequence schema 直接调用，也拒绝非法 usageId / audio clip id 与控制字符路径。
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
  const videoTotalDurationSeconds = clips.reduce(
    (sum, clip) => sum + (Number.isFinite(clip.effectiveSeconds) && clip.effectiveSeconds > 0 ? clip.effectiveSeconds : 0),
    0,
  );
  const activeAudioClips = audioClips.filter((clip) => isActiveAudioMixClip(clip, videoTotalDurationSeconds));
  for (const [index, audioClip] of activeAudioClips.entries()) {
    if (!isSafeUsageId(audioClip.id)) {
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: null,
        errorMessage: `音频片段 ${index + 1} 的编号（id）包含非法字符，已拒绝导出。`,
      };
    }
    const sourceAudioPath = audioClip.stagedMediaAbsolutePath ?? audioClip.absolutePath;
    if (!sourceAudioPath || FORBIDDEN_PATH_CTRL_RE.test(sourceAudioPath)) {
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: null,
        errorMessage: `音频片段 ${index + 1} 的源路径无效或包含非法控制字符，已拒绝导出。`,
      };
    }
    const ext = (audioClip.extension || path.extname(sourceAudioPath)).toLowerCase();
    if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: null,
        errorMessage: `音频片段 ${index + 1} 的扩展名（${ext || "无"}）不在安全音频白名单中，已拒绝导出。`,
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
  const outputMp4Path = path.join(stagingDir, "成片粗剪.mp4");
  await mkdir(partsDir, { recursive: true });

  const totalTimeoutMs =
    typeof params.totalTimeoutMs === "number" && Number.isFinite(params.totalTimeoutMs) && params.totalTimeoutMs > 0
      ? Math.max(10, Math.floor(params.totalTimeoutMs))
      : DEFAULT_PIPELINE_TOTAL_TIMEOUT_MS;
  const totalController = new AbortController();
  const totalTimer = setTimeout(() => totalController.abort(), totalTimeoutMs);
  totalTimer.unref?.();

  let succeeded = false;
  const normalizedPartPaths: string[] = [];
  let activeCodec: "h264_mf" | "libopenh264" = "h264_mf";
  let firstSegmentCodec: "h264_mf" | "libopenh264" | null = null;
  let mixedCodecs = false;

  try {
    for (const [index, clip] of clips.entries()) {
      if (signal?.aborted) {
        return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
      }
      if (totalController.signal.aborted) {
        return { ok: false, outputMp4Path: null, codecUsed: activeCodec, errorMessage: "FFmpeg 导出总耗时超出上限，已中止并清理临时文件。" };
      }
      const resolvedClip: ExportPlanClip =
        clip.clipType === "video" && clip.stagedMediaAbsolutePath !== null && clip.hasAudioStream === undefined
          ? { ...clip, hasAudioStream: probeMediaHasAudioStream(clip.stagedMediaAbsolutePath) }
          : clip;
      // 彻底隔绝用户输入进入临时分段文件名：始终使用纯数字序号命名（001.mp4、002.mp4…）。
      const partPath = path.join(partsDir, `${String(index + 1).padStart(3, "0")}.mp4`);
      assertPartPathInsidePartsDir(partsDir, partPath);
      const effSec = Number.isFinite(resolvedClip.effectiveSeconds) && resolvedClip.effectiveSeconds > 0 ? resolvedClip.effectiveSeconds : 5;
      const segmentTimeoutMs =
        typeof params.stepTimeoutMs === "number" && Number.isFinite(params.stepTimeoutMs) && params.stepTimeoutMs > 0
          ? Math.max(10, Math.floor(params.stepTimeoutMs))
          : Math.min(DEFAULT_STEP_MAX_TIMEOUT_MS, Math.max(DEFAULT_STEP_MIN_TIMEOUT_MS, Math.round(effSec * 15_000)));
      const step = await runWithCodecFallback(
        executor,
        ffmpegPath,
        activeCodec,
        (codec) => buildSegmentFfmpegArgs({ clip: resolvedClip, outputPath: partPath, width, height, fps, videoCodec: codec }),
        {
          cwd: stagingDir,
          callerSignal: signal,
          totalSignal: totalController.signal,
          stepTimeoutMs: segmentTimeoutMs,
          partialOutputPath: partPath,
        },
      );
      if (!step.ok) {
        if (signal?.aborted) {
          return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
        }
        if (totalController.signal.aborted) {
          return { ok: false, outputMp4Path: null, codecUsed: step.codecUsed, errorMessage: "FFmpeg 导出总耗时超出上限，已中止并清理临时文件。" };
        }
        return {
          ok: false,
          outputMp4Path: null,
          codecUsed: step.codecUsed,
          errorMessage: `片段 ${clip.order} 规格统一失败：${formatFfmpegErrorDetail(step.stderr, "未知编码错误")}`,
        };
      }
      if (firstSegmentCodec === null) firstSegmentCodec = step.codecUsed;
      else if (firstSegmentCodec !== step.codecUsed) mixedCodecs = true;
      activeCodec = step.codecUsed;
      normalizedPartPaths.push(partPath);
    }

    if (signal?.aborted) {
      return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
    }
    if (totalController.signal.aborted) {
      return { ok: false, outputMp4Path: null, codecUsed: activeCodec, errorMessage: "FFmpeg 导出总耗时超出上限，已中止并清理临时文件。" };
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
        return { ok: false, outputMp4Path: null, codecUsed: activeCodec, errorMessage: "无法读取字幕文件用于烧录。" };
      }
      burnAssArg = "subtitles.ass";
    }

    const stagedAudioInputs: StagedAudioMixInput[] = [];
    for (const [index, audioClip] of activeAudioClips.entries()) {
      if (signal?.aborted) {
        return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
      }
      const sourceAudioPath = audioClip.stagedMediaAbsolutePath ?? audioClip.absolutePath;
      const ext = (audioClip.extension || path.extname(sourceAudioPath)).toLowerCase();
      const stagedAudioFileName = `audio-${String(index + 1).padStart(3, "0")}${ext}`;
      const stagedAudioAbsPath = path.join(partsDir, stagedAudioFileName);
      const verifiedRelName = assertPartPathInsidePartsDir(partsDir, stagedAudioAbsPath);
      try {
        await copyFile(sourceAudioPath, stagedAudioAbsPath);
      } catch {
        return {
          ok: false,
          outputMp4Path: null,
          codecUsed: activeCodec,
          errorMessage: `无法读取音频素材（${audioClip.label || audioClip.id}）用于混音。`,
        };
      }
      stagedAudioInputs.push({ stagedFileName: verifiedRelName, clip: audioClip });
    }

    const needReencode = burnAssArg !== null || mixedCodecs;
    const concatPreferredCodec = mixedCodecs ? "libopenh264" : activeCodec;
    const concatTimeoutMs =
      typeof params.stepTimeoutMs === "number" && Number.isFinite(params.stepTimeoutMs) && params.stepTimeoutMs > 0
        ? Math.max(10, Math.floor(params.stepTimeoutMs))
        : Math.min(DEFAULT_STEP_MAX_TIMEOUT_MS, Math.max(DEFAULT_CONCAT_MIN_TIMEOUT_MS, Math.round(videoTotalDurationSeconds * 15_000)));
    const concatRes = await runWithCodecFallback(
      executor,
      ffmpegPath,
      concatPreferredCodec,
      (codec) => buildConcatFfmpegArgs({
        concatListPath: "concat.txt",
        outputMp4Path,
        assPath: burnAssArg,
        fontsDir,
        videoCodec: codec,
        width,
        height,
        forceReencode: mixedCodecs && burnAssArg === null,
        stagedAudioInputs,
        videoTotalDurationSeconds,
      }),
      {
        cwd: partsDir,
        callerSignal: signal,
        totalSignal: totalController.signal,
        stepTimeoutMs: concatTimeoutMs,
        partialOutputPath: outputMp4Path,
        allowFallback: needReencode,
      },
    );
    if (!concatRes.ok) {
      if (signal?.aborted) {
        return { ok: false, outputMp4Path: null, codecUsed: null, errorMessage: "导出已取消。" };
      }
      if (totalController.signal.aborted) {
        return { ok: false, outputMp4Path: null, codecUsed: concatRes.codecUsed, errorMessage: "FFmpeg 导出总耗时超出上限，已中止并清理临时文件。" };
      }
      return {
        ok: false,
        outputMp4Path: null,
        codecUsed: concatRes.codecUsed,
        errorMessage: `成片拼接或字幕烧录失败：${formatFfmpegErrorDetail(concatRes.stderr, "未知错误")}`,
      };
    }
    if (!existsSync(outputMp4Path) || statSync(outputMp4Path).size <= 0) {
      return { ok: false, outputMp4Path: null, codecUsed: concatRes.codecUsed, errorMessage: "FFmpeg 执行完成但未产出有效的 MP4 文件。" };
    }

    succeeded = true;
    return { ok: true, outputMp4Path, codecUsed: concatRes.codecUsed };
  } finally {
    clearTimeout(totalTimer);
    // I-3：无论成功、失败、超时或取消，一律带 Windows EBUSY 重试清理临时分段目录 .ffmpeg-parts/；失败时同步清除半成品输出文件。
    await rmWithBusyRetry(partsDir, { recursive: true, force: true });
    if (!succeeded) {
      await rmWithBusyRetry(outputMp4Path, { force: true });
    }
  }
}
