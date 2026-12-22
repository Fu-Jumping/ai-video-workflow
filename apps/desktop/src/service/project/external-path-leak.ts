import os from "node:os";
import path from "node:path";

const WIN_EXTENDED_UNC_PREFIX = /^[\\/]{2}\?[\\/]UNC[\\/]/iu;
const WIN_DEVICE_PATH_PREFIX = /^[\\/]{2}[?.][\\/]/u;
const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const UNIX_EXTERNAL_ROOT = /^\/(?:Users|home|mnt|Volumes)\//u;
const TRAILING_PUNCTUATION = /[，。！？、；：）)\]】]+$/u;

function stripWindowsExtendedPrefix(targetPath: string): string {
  if (WIN_EXTENDED_UNC_PREFIX.test(targetPath)) {
    return `\\\\${targetPath.slice(8)}`;
  }
  if (WIN_DEVICE_PATH_PREFIX.test(targetPath)) {
    return targetPath.slice(4);
  }
  return targetPath;
}

function normalizePathForCompare(targetPath: string): { isWin: boolean; value: string } {
  const stripped = stripWindowsExtendedPrefix(targetPath);
  if (WIN_DRIVE_PATH.test(stripped)) {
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
  const isWin = WIN_DRIVE_PATH.test(resolved);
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
 * 检测 Windows 盘符、Windows 设备/扩展长度前缀与常见 Unix 家目录/挂载根（`/Users`、`/home`、`/mnt`、`/Volumes`、`~/`），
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

  // 1. Windows 扩展 UNC 设备前缀路径（\\?\UNC\server\share\... 或 //?/UNC/server/share/...）
  const uncMatches = content.matchAll(/(?:^|[\s"'`(：:【\[（])([\\/]{2}\?[\\/]UNC[\\/][^\s"'`<>|*?]+)/giu);
  for (const match of uncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    recordIfExternal(cleaned, cleaned);
  }

  // 2. Windows 盘符路径（含可选 \\?\ / \\.\ / //?/ / //./ 设备前缀），排除 URL scheme（如 https://）
  const winMatches = content.matchAll(/(?<![A-Za-z])(?:[\\/]{2}[?.][\\/])?[A-Za-z]:[\\/][^\s"'`<>|*?]+/gu);
  for (const match of winMatches) {
    const raw = match[0].replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    if (!WIN_DRIVE_PATH.test(cleaned)) continue;
    recordIfExternal(cleaned, cleaned);
  }

  // 3. 常见 Unix 家目录/挂载根与 ~/ 路径（兼容 file:///...，排除普通 http(s) URL 中间路径）
  const unixMatches = content.matchAll(
    /(?:^|[\s"'`(：:【\[（]|file:\/\/)((?:\/(?:Users|home|mnt|Volumes)|~)\/[^\s"'`<>]+)/gu,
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
