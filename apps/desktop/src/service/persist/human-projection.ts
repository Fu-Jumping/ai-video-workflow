import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../log/secret-redactor.js";
import { atomicWriteFile } from "../project/atomic-write.js";

export interface ProjectionReceipt {
  ok: boolean;
  path: string;
  code: "written" | "source-invalid" | "source-missing" | "path-unsafe" | "write-failed" | "partial";
  sourceIssues: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function resolveCurrentOsUsername(): string | null {
  try {
    const username = os.userInfo().username?.trim() ?? "";
    return username.length >= 3 ? username : null;
  } catch {
    return null;
  }
}

const CURRENT_OS_USERNAME = resolveCurrentOsUsername();
const USERNAME_FLAGS = process.platform === "win32" ? "giu" : "gu";
const HOST_USERNAME_PATTERN =
  CURRENT_OS_USERNAME !== null
    ? new RegExp(
        `(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{1,64}\\\\${escapeRegExp(CURRENT_OS_USERNAME)}(?![A-Za-z0-9._-])`,
        USERNAME_FLAGS,
      )
    : null;
const ASSIGNED_USERNAME_PATTERN =
  CURRENT_OS_USERNAME !== null
    ? new RegExp(
        `((?:^|[\\s,;(\\[{])(?:user|username|owner|account)["']?\\s*[=:]\\s*["']?)${escapeRegExp(CURRENT_OS_USERNAME)}(?![A-Za-z0-9._-])`,
        "giu",
      )
    : null;

export function humanText(value: unknown): string {
  let result = redactSecrets(String(value ?? ""), "[凭据已隐藏]")
    .replace(/^\s*at\s+[^\n]+$/gmu, "[技术详情已隐藏]")
    .replace(/([?&#](?:key|api[-_]?key|token|access_?token|secret|auth)=)[^&#\s"'<>，；。)]+/giu, "$1[凭据已隐藏]")
    .replace(/\bBearer\s+[^\s,;]+|\bsk-[\w-]+/giu, "[凭据已隐藏]")
    .replace(/\b(?:AIza[A-Za-z0-9_-]{10,}|gh[pous]_[A-Za-z0-9]{10,})\b/gu, "[凭据已隐藏]")
    .replace(/((?:api[-_ ]?key|token|secret|password|authorization|credential|cookie|令牌|密钥|密码)["']?\s*[=:：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;，；）)]+)/giu, "$1[凭据已隐藏]")
    .replace(/(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/(?!\[(?:凭据已隐藏|REDACTED)\](?::\[(?:凭据已隐藏|REDACTED)\])?@)[^\s/@"'`<>]{1,512}@[^\s]+/giu, "[凭据地址已隐藏]")
    .replace(/file:\/\/[^\s"'<>|，；、。）)]+/giu, "[本机路径已隐藏]")
    .replace(/(?<![A-Za-z0-9:/._-])~[\\/][^\r\n<>"'|、；，。）]*/gu, "[本机路径已隐藏]")
    .replace(/(?<![A-Za-z])(?:[A-Za-z]:[\\/]|\\\\)[^\r\n<>"'|、；，。）]*/gu, "[本机路径已隐藏]")
    .replace(/(?<![\p{L}\p{N}.:/_\-)\]）】])\/(?:[^\s/<>"'|、；，。）]+\/)*[^\s/<>"'|、；，。）)]+/gu, "[本机路径已隐藏]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "");
  if (HOST_USERNAME_PATTERN !== null) {
    result = result.replace(HOST_USERNAME_PATTERN, "[本机用户已隐藏]");
  }
  if (ASSIGNED_USERNAME_PATTERN !== null) {
    result = result.replace(ASSIGNED_USERNAME_PATTERN, "$1[本机用户已隐藏]");
  }
  return result;
}

export async function safeProjectPath(projectRoot: string, relativePath: string): Promise<string> {
  if (path.win32.isAbsolute(relativePath) || relativePath.includes(":")) throw new Error("path-unsafe");
  if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/u).some((part) => part === "..") || relativePath.includes("\0")) throw new Error("path-unsafe");
  const root = await realpath(projectRoot);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error("path-unsafe");
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("path-unsafe");
      const actual = await realpath(current);
      const inside = path.relative(root, actual);
      if (inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside)) throw new Error("path-unsafe");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}

export async function writeProjection(projectRoot: string, relativePath: string, content: string, sourceIssues = 0): Promise<ProjectionReceipt> {
  try {
    const target = await safeProjectPath(projectRoot, relativePath);
    const root = await realpath(projectRoot);
    await atomicWriteFile(target, humanText(content), { allowedRoot: root });
    return { ok: sourceIssues === 0, path: relativePath, code: sourceIssues > 0 ? "partial" : "written", sourceIssues };
  } catch (error) {
    const isUnsafe = (error as Error).message === "path-unsafe" || (error as { code?: string }).code === "symlink-unsafe";
    return { ok: false, path: relativePath, code: isUnsafe ? "path-unsafe" : "write-failed", sourceIssues };
  }
}

export const projectionNotice = "> 自动生成的只读材料。机器文件是唯一事实源；修改本文件不会修改业务状态，可由机器文件重建。\n";
