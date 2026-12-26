// B4 关于与诊断服务端逻辑（C-27 / 第 5 波三层隔离 & 轻量手动更新探测）：
// - 官方法定 LGPL 英文句式、三层隔离说明、随包 9 份 LICENSES 内容按需加载（零自动外呼）；
// - FFmpeg 探测严格通过 spawn `-version`；
// - 检查更新仅在显式调用 checkForAppUpdates 时通过 providerFetch 查询，绝不静默下载或启动自动联网。
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";

import {
  probeFfmpegExecutable,
  resolveBundledFontsDir,
  resolveFfmpegExecutable,
  type FfmpegExecutor,
  type FfmpegProbeResult,
} from "../export/ffmpeg-runner.js";
import { classifyProviderHost } from "./provider-address.js";
import { createProviderFetch, readResponseTextBounded, sanitizeProviderError } from "./provider-fetch.js";

declare const __AVW_DESKTOP_VERSION__: string | undefined;

export const OFFICIAL_FFMPEG_NOTICE = "This software uses libraries from the FFmpeg project under the LGPLv2.1.";
export const UPDATE_CHECK_ENV_VAR = "AVW_DESKTOP_UPDATE_URL";
export const DEFAULT_UPDATE_FEED_URL = "https://api.github.com/repos/Fu-Jumping/cranefilm/releases/latest";

const MAX_UPDATE_FEED_BYTES = 512 * 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface AboutIsolationLayer {
  id: "app" | "settings" | "project";
  title: string;
  locationNote: string;
  description: string;
}

export const THREE_LAYER_ISOLATION_LAYERS: readonly AboutIsolationLayer[] = [
  {
    id: "app",
    title: "第一层：软件本体与随包组件",
    locationNote: "程序安装目录（含随包 FFmpeg 与 LICENSES）",
    description: "只存放程序文件、精简纯 LGPL FFmpeg 共享库与开源许可文本；覆盖安装或卸载仅清理软件本体。",
  },
  {
    id: "settings",
    title: "第二层：全局配置与本地密钥",
    locationNote: "系统应用数据目录（settings.json、secrets/、diagnostics/）",
    description: "保存模型配置、加密 API Key、外部 FFmpeg 指认与脱敏诊断包；卸载与升级默认保留不丢失。",
  },
  {
    id: "project",
    title: "第三层：创作者项目作品目录",
    locationNote: "你自选的每个独立项目文件夹",
    description: "存放剧本、设定、镜头表、生成素材与导出成片；软件升级、覆盖安装与卸载绝不触碰创作者项目目录。",
  },
];

interface LicenseDescriptor {
  fileName: string;
  title: string;
  component: string;
  licenseName: string;
}

export const BUNDLED_LICENSE_DESCRIPTORS: readonly LicenseDescriptor[] = [
  {
    fileName: "LGPL-2.1.txt",
    title: "GNU LGPL v2.1 许可证原文",
    component: "FFmpeg / FriBidi",
    licenseName: "LGPL-2.1-or-later",
  },
  {
    fileName: "FFMPEG-SOURCES-AND-BUILD.md",
    title: "FFmpeg 源码、编译参数与共享库替换说明",
    component: "FFmpeg 7.1.1",
    licenseName: "LGPL-2.1 替换指南",
  },
  {
    fileName: "FreeType-FTL.txt",
    title: "FreeType 字体光栅化库许可（含官方版权致谢）",
    component: "FreeType",
    licenseName: "FreeType License (FTL)",
  },
  {
    fileName: "libass-ISC.txt",
    title: "libass 字幕渲染库许可",
    component: "libass",
    licenseName: "ISC License",
  },
  {
    fileName: "HarfBuzz-MIT.txt",
    title: "HarfBuzz 复杂文字排版引擎许可",
    component: "HarfBuzz",
    licenseName: "Old MIT License",
  },
  {
    fileName: "libxml2-MIT.txt",
    title: "libxml2 XML 解析库许可",
    component: "libxml2",
    licenseName: "MIT License",
  },
  {
    fileName: "OpenH264-BSD-2-Clause.txt",
    title: "OpenH264 许可与 Cisco 官方预编译免责声明",
    component: "OpenH264 (Cisco Binary)",
    licenseName: "BSD-2-Clause + Cisco Binary License",
  },
  {
    fileName: "SIL-OFL-1.1.txt",
    title: "思源黑体（Noto Sans CJK SC）字体许可",
    component: "NotoSansCJKsc-Regular.otf",
    licenseName: "SIL Open Font License 1.1",
  },
  {
    fileName: "THIRD_PARTY_NOTICES.md",
    title: "第三方组件、开源字体与仓库自绘素材总览",
    component: "全量合规总表",
    licenseName: "综合声明",
  },
];

export interface AboutLicenseEntry {
  fileName: string;
  title: string;
  component: string;
  licenseName: string;
  summary: string;
  content: string;
  available: boolean;
}

export interface AboutFfmpegStatus {
  mode: "external-configured" | "external-env" | "bundled-lgpl" | "missing";
  available: boolean;
  source: "configured" | "env" | "bundled" | null;
  configuredPath: string | null;
  activeLabel: string | null;
  fontsAvailable: boolean;
  message: string;
}

export interface AboutInfoView {
  appName: string;
  version: string;
  ffmpegNotice: string;
  ffmpegNoticeZh: string;
  isolationLayers: readonly AboutIsolationLayer[];
  ffmpeg: AboutFfmpegStatus;
  licenses: AboutLicenseEntry[];
}

export interface UpdateCheckResult {
  ok: boolean;
  checkedAt: string;
  currentVersion: string;
  hasUpdate: boolean;
  latestVersion: string | null;
  downloadUrl: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  message: string;
}

export function resolveDesktopVersion(override?: string): string {
  if (override && override.trim().length > 0) return override.trim();
  if (typeof __AVW_DESKTOP_VERSION__ === "string" && __AVW_DESKTOP_VERSION__.trim().length > 0) {
    return __AVW_DESKTOP_VERSION__.trim();
  }
  const candidates = [
    path.resolve(import.meta.dirname, "..", "..", "..", "package.json"),
    path.resolve(import.meta.dirname, "..", "..", "package.json"),
    path.resolve(process.cwd(), "package.json"),
    path.resolve(process.cwd(), "apps", "desktop", "package.json"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: unknown; version?: unknown };
      if (parsed.name === "cranefilm-desktop" && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // ignore invalid package.json candidate
    }
  }
  return "0.1.0";
}

function defaultSearchRoots(): string[] {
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

export function resolveLicensesDirectory(searchRoots?: string[]): string | null {
  const roots = searchRoots ?? defaultSearchRoots();
  for (const root of roots) {
    const candidates = [path.join(root, "LICENSES"), path.join(root, "resources", "LICENSES")];
    for (const candidate of candidates) {
      if (existsSync(path.join(candidate, "LGPL-2.1.txt"))) {
        return candidate;
      }
    }
  }
  return null;
}

export async function loadBundledLicenses(searchRoots?: string[]): Promise<AboutLicenseEntry[]> {
  const licensesDir = resolveLicensesDirectory(searchRoots);
  const results: AboutLicenseEntry[] = [];
  for (const item of BUNDLED_LICENSE_DESCRIPTORS) {
    let content = "";
    let available = false;
    if (licensesDir !== null) {
      const fullPath = path.join(licensesDir, item.fileName);
      if (existsSync(fullPath)) {
        try {
          content = await readFile(fullPath, "utf8");
          available = content.trim().length > 0;
        } catch {
          content = "";
          available = false;
        }
      }
    }
    const firstSummaryLine = content
      .split(/\r?\n/u)
      .map((line) => line.replace(/^#+\s*/u, "").trim())
      .find((line) => line.length > 0 && !/^[-=]{3,}$/u.test(line));
    results.push({
      fileName: item.fileName,
      title: item.title,
      component: item.component,
      licenseName: item.licenseName,
      summary: firstSummaryLine ? firstSummaryLine.slice(0, 140) : "随安装包分发于 resources/LICENSES/ 目录。",
      content,
      available,
    });
  }
  return results;
}

function describeFfmpegActiveLabel(
  source: "configured" | "env" | "bundled" | null,
  resolvedPath: string | null,
  configuredPath: string | null,
): string | null {
  if (source === "configured") return configuredPath ?? resolvedPath;
  if (source === "bundled") return "ffmpeg/win32-x64/bin/ffmpeg.exe";
  if (source === "env") return resolvedPath ? path.basename(resolvedPath) : "AVW_FFMPEG_PATH";
  return null;
}

export async function getAboutInfo(options: {
  externalFfmpegPath?: string | null;
  licensesSearchRoots?: string[];
  ffmpegSearchRoots?: string[];
  env?: NodeJS.ProcessEnv;
  appVersion?: string;
} = {}): Promise<AboutInfoView> {
  const configuredPath = options.externalFfmpegPath ?? null;
  const resolved = resolveFfmpegExecutable({
    configuredPath,
    bundledSearchRoots: options.ffmpegSearchRoots,
    env: options.env,
  });
  const fontsAvailable = resolveBundledFontsDir({ bundledSearchRoots: options.ffmpegSearchRoots }) !== null;
  const mode: AboutFfmpegStatus["mode"] =
    resolved.source === "configured"
      ? "external-configured"
      : resolved.source === "env"
        ? "external-env"
        : resolved.source === "bundled"
          ? "bundled-lgpl"
          : "missing";

  const licenses = await loadBundledLicenses(options.licensesSearchRoots);

  return {
    appName: "CraneFilm",
    version: resolveDesktopVersion(options.appVersion),
    ffmpegNotice: OFFICIAL_FFMPEG_NOTICE,
    ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库；支持按许可说明替换共享库或自行指认本地 FFmpeg。",
    isolationLayers: THREE_LAYER_ISOLATION_LAYERS,
    ffmpeg: {
      mode,
      available: resolved.found,
      source: resolved.source,
      configuredPath,
      activeLabel: describeFfmpegActiveLabel(resolved.source, resolved.path, configuredPath),
      fontsAvailable,
      message: resolved.message,
    },
    licenses,
  };
}

export async function probeConfiguredFfmpeg(options: {
  path?: string | null;
  configuredPath?: string | null;
  bundledSearchRoots?: string[];
  env?: NodeJS.ProcessEnv;
  executor?: FfmpegExecutor;
  signal?: AbortSignal;
}): Promise<FfmpegProbeResult & { source: "configured" | "env" | "bundled" | "manual" | null; executableLabel: string }> {
  const explicit = options.path?.trim();
  if (explicit) {
    const probed = await probeFfmpegExecutable(explicit, { executor: options.executor, signal: options.signal });
    return { ...probed, source: "manual", executableLabel: explicit };
  }

  const resolved = resolveFfmpegExecutable({
    configuredPath: options.configuredPath,
    bundledSearchRoots: options.bundledSearchRoots,
    env: options.env,
  });
  if (!resolved.found || resolved.path === null) {
    return {
      ok: false,
      executablePath: "",
      version: null,
      isGpl: false,
      isLgpl: false,
      summary: "",
      message: resolved.message,
      source: null,
      executableLabel: "",
    };
  }
  const probed = await probeFfmpegExecutable(resolved.path, { executor: options.executor, signal: options.signal });
  const label = describeFfmpegActiveLabel(resolved.source, resolved.path, options.configuredPath ?? null) ?? "ffmpeg.exe";
  return {
    ...probed,
    executablePath: label,
    executableLabel: label,
    source: resolved.source,
  };
}

function parseSemverParts(raw: string): [number, number, number, string] | null {
  const cleaned = raw.trim().replace(/^v/iu, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ""];
}

export function compareSemverVersions(candidate: string, current: string): number {
  const a = parseSemverParts(candidate);
  const b = parseSemverParts(current);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (a[3] === "" && b[3] === "") return 0;
  if (a[3] === "" && b[3] !== "") return 1;
  if (a[3] !== "" && b[3] === "") return -1;
  // 按 SemVer 2.0.0 §11.4 逐段比较预发布标识（纯数字按数值比较，数字优先级低于非数字）。
  const partsA = a[3].split(".");
  const partsB = b[3].split(".");
  const commonLen = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < commonLen; i += 1) {
    const idA = partsA[i]!;
    const idB = partsB[i]!;
    if (idA === idB) continue;
    const isNumA = /^\d+$/u.test(idA);
    const isNumB = /^\d+$/u.test(idB);
    if (isNumA && isNumB) {
      const diff = Number(idA) - Number(idB);
      if (diff !== 0) return diff > 0 ? 1 : -1;
      continue;
    }
    if (isNumA !== isNumB) return isNumA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  if (partsA.length === partsB.length) return 0;
  return partsA.length > partsB.length ? 1 : -1;
}

function isOfficialGithubReleaseHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  return (
    normalized === "github.com" ||
    (normalized.endsWith(".githubusercontent.com") && normalized.length > ".githubusercontent.com".length)
  );
}

function sanitizeHttpDownloadUrl(
  raw: unknown,
  options: { allowLoopbackHttp?: boolean; allowedHostMatcher?: (hostname: string) => boolean } = {},
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username !== "" || parsed.password !== "" || !parsed.hostname) {
      return null;
    }
    const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
    if (bareHost.length === 0) {
      return null;
    }
    const labels = bareHost.split(".");
    if (labels.some((label) => label.length === 0 || label.startsWith("xn--"))) {
      return null;
    }
    const hostCategory = classifyProviderHost(parsed.hostname);
    if (hostCategory === "forbidden" || hostCategory === "lan") {
      return null;
    }
    if (hostCategory === "loopback") {
      if (options.allowedHostMatcher !== undefined && !options.allowedHostMatcher(bareHost)) {
        return null;
      }
      if (options.allowLoopbackHttp === true && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        return parsed.href;
      }
      return null;
    }
    if (isIP(bareHost) !== 0) {
      return null;
    }
    if (options.allowedHostMatcher !== undefined && !options.allowedHostMatcher(bareHost)) {
      return null;
    }
    if (parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export async function checkForAppUpdates(options: {
  currentVersion?: string;
  feedUrl?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  allowInsecureLan?: boolean;
  allowLoopbackHttp?: boolean;
  now?: () => Date;
  signal?: AbortSignal;
} = {}): Promise<UpdateCheckResult> {
  const currentVersion = resolveDesktopVersion(options.currentVersion);
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const envUrl = (options.env ?? process.env)[UPDATE_CHECK_ENV_VAR]?.trim();
  const targetUrl = options.feedUrl?.trim() || (envUrl && envUrl.length > 0 ? envUrl : DEFAULT_UPDATE_FEED_URL);
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (sanitizeHttpDownloadUrl(targetUrl, { allowLoopbackHttp }) === null) {
    return {
      ok: false,
      checkedAt,
      currentVersion,
      hasUpdate: false,
      latestVersion: null,
      downloadUrl: null,
      releaseNotes: null,
      publishedAt: null,
      message: "检查更新仅支持 HTTPS 安全地址，已拒绝不安全的更新源。",
    };
  }

  try {
    const parsedTargetUrl = new URL(targetUrl);
    const defaultFeedUrl = new URL(DEFAULT_UPDATE_FEED_URL);
    const isDefaultGithubReleases =
      parsedTargetUrl.origin === defaultFeedUrl.origin &&
      parsedTargetUrl.pathname === defaultFeedUrl.pathname;
    const guardedFetch = createProviderFetch({
      baseUrl: parsedTargetUrl.origin,
      timeoutMs: 8000,
      maxResponseBytes: MAX_UPDATE_FEED_BYTES,
      allowInsecureLan: false,
      fetchImpl: options.fetchImpl,
    });
    const response = await guardedFetch(targetUrl, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": `CraneFilm/${currentVersion}`,
      },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && isDefaultGithubReleases) {
        return {
          ok: true,
          checkedAt,
          currentVersion,
          hasUpdate: false,
          latestVersion: null,
          downloadUrl: null,
          releaseNotes: null,
          publishedAt: null,
          message: "当前仓库暂未公开发布正式版本，当前已是最新版本。",
        };
      }
      if (response.status === 403 || response.status === 429) {
        return {
          ok: false,
          checkedAt,
          currentVersion,
          hasUpdate: false,
          latestVersion: null,
          downloadUrl: null,
          releaseNotes: null,
          publishedAt: null,
          message: `检查更新触发接口限流（HTTP ${response.status}），请稍后再试或前往发布页手动查看。`,
        };
      }
      return {
        ok: false,
        checkedAt,
        currentVersion,
        hasUpdate: false,
        latestVersion: null,
        downloadUrl: null,
        releaseNotes: null,
        publishedAt: null,
        message: `检查更新失败（服务端返回 HTTP ${response.status}），可稍后再试。`,
      };
    }

    const text = await readResponseTextBounded(response, MAX_UPDATE_FEED_BYTES);
    let parsed: Record<string, unknown>;
    try {
      const rawJson = JSON.parse(text) as unknown;
      if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
        throw new Error("invalid json object");
      }
      parsed = rawJson as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        checkedAt,
        currentVersion,
        hasUpdate: false,
        latestVersion: null,
        downloadUrl: null,
        releaseNotes: null,
        publishedAt: null,
        message: "更新信息格式无法识别，未执行任何改动。",
      };
    }

    const rawVersion =
      typeof parsed.latestVersion === "string"
        ? parsed.latestVersion
        : typeof parsed.version === "string"
          ? parsed.version
          : typeof parsed.tag_name === "string"
            ? parsed.tag_name
            : null;
    const latestVersion = rawVersion ? rawVersion.trim().replace(/^v/iu, "") : null;
    if (!latestVersion || parseSemverParts(latestVersion) === null) {
      return {
        ok: false,
        checkedAt,
        currentVersion,
        hasUpdate: false,
        latestVersion: null,
        downloadUrl: null,
        releaseNotes: null,
        publishedAt: null,
        message: "未获取到有效版本号，请稍后重试。",
      };
    }

    const downloadUrl = sanitizeHttpDownloadUrl(parsed.downloadUrl ?? parsed.html_url, {
      allowLoopbackHttp,
      ...(isDefaultGithubReleases ? { allowedHostMatcher: isOfficialGithubReleaseHost } : {}),
    });
    const rawNotes = typeof parsed.releaseNotes === "string"
      ? parsed.releaseNotes
      : typeof parsed.notes === "string"
        ? parsed.notes
        : typeof parsed.body === "string"
          ? parsed.body
          : null;
    const releaseNotes = rawNotes ? rawNotes.trim().slice(0, 1000) : null;
    const publishedAt =
      typeof parsed.publishedAt === "string"
        ? parsed.publishedAt
        : typeof parsed.published_at === "string"
          ? parsed.published_at
          : null;

    const hasUpdate = compareSemverVersions(latestVersion, currentVersion) > 0;
    return {
      ok: true,
      checkedAt,
      currentVersion,
      hasUpdate,
      latestVersion,
      downloadUrl,
      releaseNotes,
      publishedAt,
      message: hasUpdate
        ? `发现新版本 ${latestVersion}（当前 ${currentVersion}），请点击前往下载页手动下载覆盖安装；升级绝不触碰创作者项目目录。`
        : `当前已是最新版本（${currentVersion}）。`,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      checkedAt,
      currentVersion,
      hasUpdate: false,
      latestVersion: null,
      downloadUrl: null,
      releaseNotes: null,
      publishedAt: null,
      message: `检查更新未能完成：${sanitizeProviderError(error)}`,
    };
  }
}
