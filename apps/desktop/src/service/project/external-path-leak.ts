import os from "node:os";
import path from "node:path";

const WIN_EXTENDED_UNC_PREFIX = /^[\\/]{2}\?[\\/]UNC[\\/]/iu;
const WIN_DEVICE_PATH_PREFIX = /^[\\/]{2}[?.][\\/]/u;
const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const WIN_UNC_PATH = /^\\\\[^\\/\s]+\\[^\\/\s]+/u;
const WIN_FWD_UNC_PATH = /^\/\/[^\\/\s]+\/[^\\/\s]+/u;
const UNIX_EXTERNAL_ROOT = /^\/(?:Users|home|mnt|Volumes)\//u;
const TRAILING_PUNCTUATION = /[，。！？、；：）)\]】”’」』》,;.]+$/u;
const HTTP_URL_MASK_RE = /https?:\/\/[^\s"'`<>)\]}，。！？、；：）\]】”’」』》]+/giu;
const PROJECT_ROOT_PLACEHOLDER = "__AVW_PROJECT_ROOT__";
const ROOT_RIGHT_BOUNDARY = String.raw`(?=$|[\\/]|[\s"'` + "`" + String.raw`<>|*?“”‘’「」『』《》，。！？；：）)\]】,;]|\.(?:$|[\s"'` + "`" + String.raw`<>]))`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stripWindowsExtendedPrefix(targetPath: string): string {
  if (WIN_EXTENDED_UNC_PREFIX.test(targetPath)) {
    return `\\\\${targetPath.slice(8).replace(/\//gu, "\\")}`;
  }
  if (WIN_DEVICE_PATH_PREFIX.test(targetPath)) {
    return targetPath.slice(4);
  }
  return targetPath;
}

function hasParentTraversal(suffix: string): boolean {
  const token = suffix.split(/[\r\n"'`<>|*?“”‘’「」『』《》，。！？；：）)\]】,]/u)[0] ?? "";
  return token.length > 0 && /(?:^|[\\/])\.\.(?:$|[\\/])/u.test(token);
}

/**
 * 在正则扫描前先屏蔽指向 projectRoot 内部且不含 `..` 越界段的根路径前缀，
 * 避免 projectRoot 含空格时被空白截断而误报；同时保持兄弟目录（如 proj-copy）不被误放行。
 */
function maskProjectRootOccurrences(content: string, projectRoot: string): string {
  const trimmed = projectRoot.trim();
  if (trimmed.length === 0) return content;
  const stripped = stripWindowsExtendedPrefix(trimmed).replace(/[\\/]+$/u, "");
  if (stripped.length === 0) return content;

  let pattern: RegExp | null = null;
  if (WIN_DRIVE_PATH.test(stripped)) {
    const segments = stripped.split(/[\\/]+/u).filter((part) => part.length > 0);
    if (segments.length >= 2) {
      const body = segments.map(escapeRegExp).join("[\\\\/]+");
      pattern = new RegExp(`(?<![A-Za-z0-9_.-])(?:[\\\\/]{2}[?.][\\\\/])?${body}${ROOT_RIGHT_BOUNDARY}`, "giu");
    }
  } else if (WIN_UNC_PATH.test(stripped) || WIN_FWD_UNC_PATH.test(stripped)) {
    const segments = stripped.split(/[\\/]+/u).filter((part) => part.length > 0);
    if (segments.length >= 2) {
      const body = segments.map(escapeRegExp).join("[\\\\/]+");
      pattern = new RegExp(
        `(?<![A-Za-z0-9_.-])(?:[\\\\/]{2}\\?[\\\\/]UNC[\\\\/]|[\\\\/]{2})${body}${ROOT_RIGHT_BOUNDARY}`,
        "giu",
      );
    }
  } else if (stripped.startsWith("/")) {
    const segments = stripped.split("/").filter((part) => part.length > 0);
    if (segments.length >= 1) {
      const body = segments.map(escapeRegExp).join("\\/+");
      pattern = new RegExp(`(?<![A-Za-z0-9_.-])\\/+${body}${ROOT_RIGHT_BOUNDARY}`, "gu");
    }
  }

  if (pattern === null) return content;
  return content.replace(pattern, (matched, offset: number, full: string) => {
    const rest = full.slice(offset + matched.length);
    if ((rest.startsWith("\\") || rest.startsWith("/")) && hasParentTraversal(rest)) {
      return matched;
    }
    return PROJECT_ROOT_PLACEHOLDER;
  });
}

function normalizePathForCompare(targetPath: string): { isWin: boolean; value: string } {
  const stripped = stripWindowsExtendedPrefix(targetPath);
  if (WIN_DRIVE_PATH.test(stripped) || WIN_UNC_PATH.test(stripped) || WIN_FWD_UNC_PATH.test(stripped)) {
    const winNormalized = WIN_FWD_UNC_PATH.test(stripped) ? stripped.replace(/\//gu, "\\") : stripped;
    return {
      isWin: true,
      value: path.win32.resolve(winNormalized).toLowerCase().replace(/\\+$/u, ""),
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
 * 检测 Windows 盘符、Windows 设备/扩展长度前缀、普通 Windows UNC 路径（`\\server\share\...` 与 `//server/share/...`）
 * 与常见 Unix 家目录/挂载根（`/Users`、`/home`、`/mnt`、`/Volumes`、`~/`），
 * 排除指向 `projectRoot` 内部的合法路径（含带空格路径）；过滤尾部标点与设备前缀。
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

  // 先屏蔽 http(s):// URL，再屏蔽合法项目根前缀（支持含空格路径，拒绝 .. 越界与兄弟目录）
  const contentWithoutHttpUrls = content.replace(HTTP_URL_MASK_RE, " ");
  const maskedContent = maskProjectRootOccurrences(contentWithoutHttpUrls, projectRoot);

  // 1a. Windows 扩展 UNC 设备前缀路径（\\?\UNC\server\share\... 或 //?/UNC/server/share/...）
  const extUncMatches = maskedContent.matchAll(
    /(?<![A-Za-z0-9_.-])([\\/]{2}\?[\\/]UNC[\\/][^\s"'`<>|*?“”‘’「」『』《》，。！？；：]+)/giu,
  );
  for (const match of extUncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    recordIfExternal(cleaned, cleaned);
  }

  // 1b. 普通 Windows UNC 路径（\\server\share\...），排除 \\?\ 与 \\.\ 设备前缀
  const plainUncMatches = maskedContent.matchAll(
    /(?<![A-Za-z0-9_.\\-])(\\\\(?![?.][\\/])[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+\\[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+(?:\\[^\s"'`<>|*?“”‘’「」『』《》，。！？；：]*)?)/gu,
  );
  for (const match of plainUncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw || !WIN_UNC_PATH.test(raw)) continue;
    recordIfExternal(raw, raw);
  }

  // 1c. 正斜杠 Windows UNC 路径（//server/share/...），已在 contentWithoutHttpUrls 中排除 http(s)://，并排除 ://、/// 与 //?/ //./
  const fwdUncMatches = maskedContent.matchAll(
    /(?<![A-Za-z0-9_.:/\\-])(\/\/(?![?.][\\/])(?!\/)[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+\/[^\\/\s"'`<>|*?“”‘’「」『』《》，。！？；：]+(?:\/[^\s"'`<>|*?“”‘’「」『』《》，。！？；：]*)?)/gu,
  );
  for (const match of fwdUncMatches) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION, "");
    if (!raw || !WIN_FWD_UNC_PATH.test(raw)) continue;
    recordIfExternal(raw, raw);
  }

  // 2. Windows 盘符路径（含可选 \\?\ / \\.\ / //?/ / //./ 设备前缀），排除 URL scheme（如 https://）
  const winMatches = maskedContent.matchAll(
    /(?<![A-Za-z0-9_.-])(?:[\\/]{2}[?.][\\/])?[A-Za-z]:[\\/][^\s"'`<>|*?“”‘’「」『』《》，。！？；：]+/gu,
  );
  for (const match of winMatches) {
    const raw = match[0].replace(TRAILING_PUNCTUATION, "");
    if (!raw) continue;
    const cleaned = stripWindowsExtendedPrefix(raw);
    if (!WIN_DRIVE_PATH.test(cleaned)) continue;
    recordIfExternal(cleaned, cleaned);
  }

  // 3. 常见 Unix 家目录/挂载根与 ~/ 路径：覆盖中文标点、汉字、等号紧邻与 file:/// 场景
  const unixMatches = maskedContent.matchAll(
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
