import os from "node:os";
import path from "node:path";

const WIN_EXTENDED_UNC_PREFIX = /^[\\/]{2}\?[\\/]UNC[\\/]/iu;
const WIN_DEVICE_PATH_PREFIX = /^[\\/]{2}[?.][\\/]/u;
const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const WIN_UNC_PATH = /^\\\\[^\\/\s]+\\[^\\/\s]+/u;
const UNIX_EXTERNAL_ROOT = /^\/(?:Users|home|mnt|Volumes)\//u;
const TRAILING_PUNCTUATION = /[，。！？、；：）)\]】”’」』》,;.]+$/u;
const HTTP_URL_MASK_RE = /https?:\/\/[^\s"'`<>)\]}，。！？、；：）\]】”’」』》]+/giu;

function stripWindowsExtendedPrefix(targetPath: string): string {
  if (WIN_EXTENDED_UNC_PREFIX.test(targetPath)) {
    return `\\\\${targetPath.slice(8).replace(/\//gu, "\\")}`;
  }
  if (WIN_DEVICE_PATH_PREFIX.test(targetPath)) {
    return targetPath.slice(4);
  }
  return targetPath;
}

function normalizePathForCompare(targetPath: string): { isWin: boolean; value: string } {
  const stripped = stripWindowsExtendedPrefix(targetPath);
  if (WIN_DRIVE_PATH.test(stripped) || WIN_UNC_PATH.test(stripped)) {
    return {
      isWin: true,
      value: path.win32.resolve(stripped).toLowerCase().replace(/\\+$/u, ""),
    };
  }
  if (stripped.startsWith("/")) {
    return {
      isWin: false,
      value: path.posix.resolve(stripped).replace(/\/+$/u, ""),
    };
  }
  const resolved = path.resolve(stripped);
  const isWin = WIN_DRIVE_PATH.test(resolved) || WIN_UNC_PATH.test(resolved);
  return {
    isWin,
    value: (isWin ? resolved.toLowerCase() : resolved).replace(/[\\/]+$/u, ""),
  };
}

function isSubOrSamePath(candidatePath: string, rootPath: string): boolean {
  if (rootPath.trim().length === 0) return false;
  const candidate = normalizePathForCompare(candidatePath);
  const root = normalizePathForCompare(rootPath);
  if (candidate.isWin !== root.isWin || root.value === "") return false;
  if (candidate.value === root.value) return true;
  const sep = root.isWin ? "\\" : "/";
  const prefix = root.value.endsWith(sep) ? root.value : `${root.value}${sep}`;
  return candidate.value.startsWith(prefix);
}

/**
 * 禁止把项目外本机磁盘路径直接写入正式 `.md` 文档（搬家保护）。
 * 检测 Windows 盘符、Windows 设备/扩展长度前缀、普通 Windows UNC 路径（`\\server\share\...`）
 * 与常见 Unix 家目录/挂载根（`/Users`、`/home`、`/mnt`、`/Volumes`、`~/`），
 * 排除指向 `projectRoot` 内部的合法路径；过滤尾部标点与设备前缀。
 */
export function findExternalPathLeaksInDocumentContent(
  content: string,
  projectRoot: string,
): string[] {
  const leaks: string[] = [];
  const seen = new Set<string>();

  const recordIfExternal = (displayPath: string, comparePath: string = displayPath): void => {
    if (!displayPath) return;
    if (isSubOrSamePath(comparePath, projectRoot)) return;
    if (!seen.has(displayPath)) {
      seen.add(displayPath);
      leaks.push(displayPath);
    }
  };

  // 1a. Windows 扩展 UNC 设备前缀路径（\\?\UNC\server\share\... 或 //?/UNC/server/share/...）
  const extUncMatches = content.matchAll(
    /(?<![A-Za-z0-9_.-])([\\/]{2}\?[\\/]UNC[\\/][^\s"'`<>|*?“”‘’「」『』《》，。！？；：]+)/giu,
  );
  for (const match of extUncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    recordIfExternal(cleaned, cleaned);
  }

  // 1b. 普通 Windows UNC 路径（\\server\share\...），排除 \\?\ 与 \\.\ 设备前缀
  const plainUncMatches = content.matchAll(
    /(?<![A-Za-z0-9_.\\-])(\\\\(?![?.][\\/])[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+\\[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+(?:\\[^\s"'`<>|*?“”‘’「」『』《》，。！？；：]*)?)/gu,
  );
  for (const match of plainUncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw || !WIN_UNC_PATH.test(raw)) continue;
    recordIfExternal(raw, raw);
  }

  // 2. Windows 盘符路径（含可选 \\?\ / \\.\ / //?/ / //./ 设备前缀），排除 URL scheme（如 https://）
  const winMatches = content.matchAll(
    /(?<![A-Za-z0-9_.-])(?:[\\/]{2}[?.][\\/])?[A-Za-z]:[\\/][^\s"'`<>|*?“”‘’「」『』《》，。！？；：]+/gu,
  );
  for (const match of winMatches) {
    const raw = match[0].replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    if (!WIN_DRIVE_PATH.test(cleaned)) continue;
    recordIfExternal(cleaned, cleaned);
  }

  // 3. 常见 Unix 家目录/挂载根与 ~/ 路径：先占位屏蔽 http(s):// URL，覆盖中文标点、汉字、等号紧邻与 file:/// 场景
  const contentWithoutHttpUrls = content.replace(HTTP_URL_MASK_RE, " ");
  const unixMatches = contentWithoutHttpUrls.matchAll(
    /(?<![A-Za-z0-9_.-])((?:\/(?:Users|home|mnt|Volumes)|(?<!\/)~)\/[^\s"'`<>“”‘’「」『』《》，。！？；：]+)/gu,
  );
  for (const match of unixMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    if (raw.startsWith("~/")) {
      const expanded = path.join(os.homedir(), raw.slice(2));
      recordIfExternal(raw, expanded);
      continue;
    }
    if (UNIX_EXTERNAL_ROOT.test(raw)) {
      recordIfExternal(raw, raw);
    }
  }

  return leaks;
}
