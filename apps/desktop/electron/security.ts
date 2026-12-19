// B0-B —— Electron 主进程纯函数安全边界：
// 1. 窗口导航白名单（will-navigate / will-redirect）：只放行本应用 UI / debug 入口同源同路径地址（忽略 #hash）；
// 2. 外链打开二次校验（openExternalUrl）：仅允许无内嵌凭据、长度有界、无控制字符的 http/https 地址；
// 3. 原生文件选择入参清洗（selectFiles）：过滤扩展名白名单与标题长度；
// 4. 日志脱敏（sanitizeUrlForLog）：移除 URL 内嵌账号密码与查询串，截断超长载荷。

import type { FileFilterOption, SelectFilesOptions } from "./ipc-contract.js";

const MAX_EXTERNAL_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 120;
const MAX_FILTER_NAME_LENGTH = 80;
const MAX_FILTERS = 20;
const MAX_EXTENSIONS_PER_FILTER = 32;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const CONTROL_CHAR_GLOBAL_PATTERN = /[\u0000-\u001f\u007f]/gu;
const SAFE_EXTENSION_PATTERN = /^[a-z0-9]{1,16}$/u;

/** 对准备写入日志的 URL 脱敏：剥离内嵌凭据与查询参数，并限制最大长度。 */
export function sanitizeUrlForLog(rawUrl: string): string {
  const cleaned = rawUrl.replace(/[\u0000-\u001f\u007f]/gu, "");
  try {
    const parsed = new URL(cleaned);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href.slice(0, 256);
  } catch {
    const colon = cleaned.indexOf(":");
    if (colon > 0 && colon <= 24) {
      return `${cleaned.slice(0, colon + 1)}[redacted]`.slice(0, 128);
    }
    return "[invalid-url]";
  }
}

function normalizeFilePathname(pathname: string, platform: NodeJS.Platform): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  if (platform === "win32") {
    return decoded.replace(/^\/([A-Za-z]:)/u, (_, drive: string) => `/${drive.toLowerCase()}`).toLowerCase();
  }
  return decoded;
}

/**
 * 校验渲染层导航地址是否在受控入口白名单内（忽略 #hash）。
 * 仅允许本应用启动时确定的 UI / debug 入口（http/https 同源同路径或 file 同路径）；
 * 拒绝任意外部 HTTP/HTTPS、其他本地 file://、javascript:、data: 等地址。
 */
export function isAllowedAppNavigation(
  targetUrl: string,
  allowedEntryUrls: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof targetUrl !== "string" || targetUrl.length === 0 || CONTROL_CHAR_PATTERN.test(targetUrl)) {
    return false;
  }
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (target.username !== "" || target.password !== "") {
    return false;
  }
  if (target.protocol !== "file:" && target.protocol !== "http:" && target.protocol !== "https:") {
    return false;
  }

  for (const entryRaw of allowedEntryUrls) {
    let entry: URL;
    try {
      entry = new URL(entryRaw);
    } catch {
      continue;
    }
    if (target.protocol !== entry.protocol) continue;
    if (target.search !== entry.search) continue;

    if (target.protocol === "file:") {
      if (target.host !== entry.host || target.port !== "") continue;
      const targetPath = normalizeFilePathname(target.pathname, platform);
      const entryPath = normalizeFilePathname(entry.pathname, platform);
      if (targetPath !== null && entryPath !== null && targetPath === entryPath) {
        return true;
      }
    } else if (target.origin === entry.origin && target.pathname === entry.pathname) {
      return true;
    }
  }
  return false;
}

/**
 * 主进程打开外链前二次校验：仅放行无内嵌凭据、无控制字符、长度 <= 2048 的 http:/https: 网址。
 */
export function validateExternalUrl(
  rawUrl: unknown,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "non-string-url" };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EXTERNAL_URL_LENGTH) {
    return { ok: false, reason: "invalid-length" };
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { ok: false, reason: "control-characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "malformed-url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "unsupported-protocol" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "embedded-credentials" };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, reason: "missing-hostname" };
  }
  return { ok: true, url: parsed.href };
}

export interface SanitizedSelectFilesOptions {
  title: string;
  multiple: boolean;
  filters: FileFilterOption[];
}

/** 清洗并校验原生文件选择对话框入参（过滤非法扩展名，限制长度与数量）。 */
export function sanitizeSelectFilesOptions(input: unknown): SanitizedSelectFilesOptions {
  const raw = (typeof input === "object" && input !== null && !Array.isArray(input)
    ? input
    : {}) as Partial<SelectFilesOptions>;

  const rawTitle = typeof raw.title === "string" ? raw.title.replace(CONTROL_CHAR_GLOBAL_PATTERN, "").trim() : "";
  const title = rawTitle.length > 0 ? rawTitle.slice(0, MAX_TITLE_LENGTH) : "选择文件";
  const multiple = raw.multiple === true;

  const filters: FileFilterOption[] = [];
  if (Array.isArray(raw.filters)) {
    for (const item of raw.filters.slice(0, MAX_FILTERS)) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const entry = item as { name?: unknown; extensions?: unknown };
      if (typeof entry.name !== "string" || !Array.isArray(entry.extensions)) continue;
      const name = entry.name.replace(CONTROL_CHAR_GLOBAL_PATTERN, "").trim().slice(0, MAX_FILTER_NAME_LENGTH);
      if (name.length === 0) continue;
      const cleanExts: string[] = [];
      const seen = new Set<string>();
      for (const ext of entry.extensions) {
        if (cleanExts.length >= MAX_EXTENSIONS_PER_FILTER) break;
        if (typeof ext !== "string") continue;
        const normalized = ext.trim().replace(/^\./u, "").toLowerCase();
        if (!SAFE_EXTENSION_PATTERN.test(normalized) || seen.has(normalized)) continue;
        seen.add(normalized);
        cleanExts.push(normalized);
      }
      if (cleanExts.length > 0) {
        filters.push({ name, extensions: cleanExts });
      }
    }
  }

  return { title, multiple, filters };
}
