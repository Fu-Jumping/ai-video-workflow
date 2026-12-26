// 项目级即梦画布与参考图映射持久化（<projectRoot>/.cranefilm/dreamina-bindings.json，已签核 D61）：
// - 跨端共享核心（CLI 与 Desktop 共用同一份 schema、安全守卫与跨进程 Level 1 写锁）；
// - 仅保存绑定画布公开身份（canvasId / title / webUrl）与本机参考图 sha256 → 远端 resourceId / nodeId 映射；
// - 严禁保存任何 OAuth 凭据、access token、cookie、signed URL 或 creditToken；
// - 导出严格零写盘只读函数 readDreaminaBindingsReadOnly（绝不建 .cranefilm/、绝不写 .corrupt-*.bak、绝不加锁）。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import {
  assertExistingNonSymlinkDirectory,
  assertNoSymlinkInsideRoot,
  isSameOrInsidePath,
  writeTextAtomic
} from "./fs-utils.js";
import { withProjectFileLock } from "./project-file-lock.js";
import {
  decodePercentSequencesIteratively,
  FORBIDDEN_URL_PARAM_PATTERN,
  hasForbiddenUrlParamText,
  hasForbiddenUrlPathname,
  MAX_SAFE_EXTERNAL_URL_LENGTH
} from "./url-safety.js";

export const DREAMINA_BINDINGS_FILE_NAME = "dreamina-bindings.json";
export const DREAMINA_BINDINGS_REL_PATH = `.cranefilm/${DREAMINA_BINDINGS_FILE_NAME}`;
export const DREAMINA_BINDINGS_SCHEMA_VERSION = 1 as const;
export const ALLOWED_DREAMINA_WEB_HOSTS = new Set<string>([
  "jimeng.jianying.com",
  "dreamina.jianying.com",
  "dreamina.capcut.com"
]);

export class CorruptDreaminaBindingsError extends Error {
  readonly code = "dreamina-bindings-corrupt" as const;
  readonly filePath: string;
  readonly backupPath: string;

  constructor(filePath: string, backupPath: string, detail?: string) {
    const backupNotice =
      backupPath.trim().length > 0
        ? `已备份至 ${path.basename(backupPath)} 并阻断静默覆盖`
        : "已阻断读取（只读检查未写入备份）";
    super(`即梦绑定文件已损坏，${backupNotice}${detail ? `：${detail}` : "。"}`);
    this.name = "CorruptDreaminaBindingsError";
    this.filePath = filePath;
    this.backupPath = backupPath;
  }
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const DEVICE_PATH_PREFIX_PATTERN = /^[\\/]{2}[?.][\\/]/u;
const OS_ROOT_SYMLINK_ALLOWLIST = new Set(["/tmp", "/var", "/etc"]);
const FORBIDDEN_KEY_PATTERN =
  /(?:^|[_-])(?:token|secret|secrets|password|passwd|cookie|cookies|oauth|credential|credentials|signed[-_]?url|presigned[-_]?url|access[-_]?token|access[-_]?key|api[-_]?key|private[-_]?key|secret[-_]?key|authorization|bearer|credit[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|csrf[-_]?token|session[-_]?id|jwt)/iu;
const FORBIDDEN_KEY_SUFFIX_PATTERN =
  /(?:token|secret|secrets|password|passwd|cookie|cookies|oauth|credential|credentials|authorization|bearer|jwt|signature|policy|signed[-_]?url|presigned[-_]?url|api[-_]?key|private[-_]?key|access[-_]?key|secret[-_]?key|session[-_]?id)$/iu;
const FORBIDDEN_SINGLE_KEY_TOKENS = new Set([
  "token",
  "secret",
  "secrets",
  "password",
  "passwd",
  "cookie",
  "cookies",
  "oauth",
  "credential",
  "credentials",
  "authorization",
  "bearer",
  "jwt",
  "signature",
  "sig",
  "policy"
]);
const FORBIDDEN_TOKEN_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["api", "key"],
  ["private", "key"],
  ["access", "key"],
  ["secret", "key"],
  ["signed", "url"],
  ["presigned", "url"],
  ["session", "id"],
  ["auth", "key"],
  ["auth", "header"]
];
const FORBIDDEN_HASH_CREDENTIAL_PATTERN =
  /(?:^|[?&#/])(?:bearer|oauth|cookie|cookies|password|passwd|jwt|authorization|session[-_]?id|session|secret|token|credential|credentials|signature|sig|policy|expires|api[-_]?key|private[-_]?key)\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b|\bsk-[A-Za-z0-9_-]{16,}/iu;

function splitBindingKeyTokens(key: string): string[] {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/[^A-Za-z0-9]+/gu, " ")
    .trim()
    .toLowerCase();
  return spaced.length > 0 ? spaced.split(/\s+/u) : [];
}

/** 识别任何蛇形/中划线/驼峰/帕斯卡命名的敏感凭据或令牌字段键名（不误伤 canvasId/resourceId/nodeId 等公开标识）。 */
export function hasForbiddenBindingKey(key: string): boolean {
  if (SHA256_PATTERN.test(key)) return false;
  if (FORBIDDEN_KEY_PATTERN.test(key) || FORBIDDEN_KEY_SUFFIX_PATTERN.test(key)) {
    return true;
  }
  const tokens = splitBindingKeyTokens(key);
  for (let i = 0; i < tokens.length; i += 1) {
    if (FORBIDDEN_SINGLE_KEY_TOKENS.has(tokens[i]!)) {
      return true;
    }
    if (i + 1 < tokens.length) {
      const first = tokens[i]!;
      const second = tokens[i + 1]!;
      if (FORBIDDEN_TOKEN_PAIRS.some(([left, right]) => left === first && right === second)) {
        return true;
      }
    }
  }
  return false;
}

export type DreaminaBindingsLockRunner = <T>(projectRoot: string, fn: () => Promise<T>) => Promise<T>;

export interface DreaminaBindingsWriteOptions {
  /** 可选自定义锁包装器（供桌面端接入 withProjectWriteLock 保持自写抑制）。 */
  withLock?: DreaminaBindingsLockRunner;
}

export interface DreaminaCanvasBinding {
  canvasId: string;
  title: string;
  webUrl: string | null;
  boundAt: string;
  updatedAt: string;
}

export interface DreaminaReferenceBinding {
  sha256: string;
  canvasId: string;
  resourceId: string;
  nodeId: string;
  mediaType: "image" | "video";
  relativePath?: string;
  uploadedAt: string;
}

export interface DreaminaProjectBindings {
  schemaVersion: 1;
  canvas: DreaminaCanvasBinding | null;
  references: Record<string, DreaminaReferenceBinding>;
  updatedAt: string | null;
}

export type ReadDreaminaBindingsReadOnlyResult =
  | {
      ok: true;
      exists: false;
      corrupt: false;
      bindings: null;
    }
  | {
      ok: true;
      exists: true;
      corrupt: false;
      bindings: DreaminaProjectBindings;
    }
  | {
      ok: false;
      exists: true;
      corrupt: true;
      error: string;
      bindings: null;
    };

export interface LocalFileFingerprint {
  sha256: string;
  bytes: number;
  resolvedPath: string;
}

function defaultWithLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  return withProjectFileLock(projectRoot, "project-write", fn);
}

export function emptyDreaminaBindings(): DreaminaProjectBindings {
  return {
    schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
    canvas: null,
    references: {},
    updatedAt: null
  };
}

/** 校验并解析 `<projectRoot>/.cranefilm/dreamina-bindings.json` 绝对路径，确保不越出项目根边界。 */
export function dreaminaBindingsPath(projectRoot: string): string {
  const trimmed = projectRoot.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error("无效的项目根目录路径，已拒绝访问即梦绑定文件。");
  }
  const resolvedRoot = path.resolve(trimmed);
  const target = path.resolve(resolvedRoot, ".cranefilm", DREAMINA_BINDINGS_FILE_NAME);
  if (!isSameOrInsidePath(resolvedRoot, target)) {
    throw new Error("即梦绑定文件路径越出项目根目录边界。");
  }
  const relative = path.relative(resolvedRoot, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("即梦绑定文件路径越出项目根目录边界。");
  }
  return target;
}

function assertCleanPublicUrl(rawUrl: string | null | undefined): string | null {
  if (rawUrl === undefined || rawUrl === null) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_SAFE_EXTERNAL_URL_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error("画布链接包含非法控制字符或超出长度上限。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("画布链接格式无效。");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("画布链接仅支持 https 协议。");
  }
  if (parsed.port.length > 0) {
    throw new Error("画布链接禁止指定非标准端口。");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("画布链接禁止包含内嵌凭据。");
  }
  const host = parsed.hostname.toLowerCase();
  if (host.includes("xn--") || /[^\u0000-\u007f]/u.test(host)) {
    throw new Error("画布链接域名包含非法国际化编码（punycode/IDN），已拦截。");
  }
  if (!ALLOWED_DREAMINA_WEB_HOSTS.has(host)) {
    throw new Error(`画布链接域名未在官方即梦白名单内：${host}`);
  }
  if (hasForbiddenUrlPathname(parsed.pathname)) {
    throw new Error("画布链接路径包含敏感签名、令牌或密钥信息，严禁持久化到 .cranefilm/dreamina-bindings.json。");
  }
  if (hasForbiddenUrlParamText(parsed.search)) {
    throw new Error("画布链接包含签名或令牌查询参数，严禁持久化到 .cranefilm/dreamina-bindings.json。");
  }
  if (parsed.hash.length === 0 || parsed.hash === "#") {
    // 清理无害空 `#` 尾缀，避免冗余空片段落盘。
    parsed.hash = "";
  } else {
    const hashBody = parsed.hash.slice(1);
    const decodedHashBody = decodePercentSequencesIteratively(hashBody);
    if (
      hasForbiddenUrlParamText(parsed.hash) ||
      FORBIDDEN_HASH_CREDENTIAL_PATTERN.test(hashBody) ||
      FORBIDDEN_HASH_CREDENTIAL_PATTERN.test(decodedHashBody)
    ) {
      throw new Error("画布链接片段（hash）包含敏感签名、令牌或凭据信息，严禁持久化到 .cranefilm/dreamina-bindings.json。");
    }
  }
  return parsed.toString();
}

function sanitizeOptionalRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 500 ||
    CONTROL_CHAR_PATTERN.test(normalized) ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/u.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    return undefined;
  }
  return normalized;
}

function sanitizeSafeId(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} 必须为非空字符串`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(`${label} 格式不合法`);
  }
  return trimmed;
}

function sanitizeOptionalNodeId(raw: unknown, label: string): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  if (typeof raw !== "string") {
    throw new Error(`${label} 必须为字符串`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.length > 200 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(`${label} 格式不合法`);
  }
  return trimmed;
}

/** 深度检查待写对象中是否夹带任何凭据/token/signedUrl 字段；发现即抛出阻断。 */
export function assertNoForbiddenBindingFields(value: unknown, trail = "root"): void {
  if (value === null || value === undefined || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenBindingFields(item, `${trail}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (hasForbiddenBindingKey(key)) {
      throw new Error(`安全拦截：.cranefilm/dreamina-bindings.json 严禁写入敏感字段「${trail}.${key}」。`);
    }
    if (typeof nested === "string") {
      let hasForbiddenPath = false;
      if (/^https?:\/\//iu.test(nested.trim())) {
        try {
          hasForbiddenPath = hasForbiddenUrlPathname(new URL(nested.trim()).pathname);
        } catch {
          hasForbiddenPath = false;
        }
      }
      if (hasForbiddenPath || FORBIDDEN_URL_PARAM_PATTERN.test(nested) || hasForbiddenUrlParamText(nested)) {
        throw new Error(`安全拦截：.cranefilm/dreamina-bindings.json 严禁写入含临时签名或令牌的链接（${trail}.${key}）。`);
      }
    }
    assertNoForbiddenBindingFields(nested, `${trail}.${key}`);
  }
}

/**
 * 严格白名单清洗：
 * - rejectForbidden=true（写入路径与严格只读校验）：出现凭据/token/signedUrl 或非法字段立即抛错拒绝；
 * - rejectForbidden=false（兼容读盘容错路径）：静默剥离任何未知或非法字段，仅保留合法公开标识。
 */
export function sanitizeDreaminaBindingsForPersistence(
  raw: unknown,
  options: { rejectForbidden?: boolean } = {}
): DreaminaProjectBindings {
  const rejectForbidden = options.rejectForbidden === true;
  if (rejectForbidden) {
    assertNoForbiddenBindingFields(raw);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    if (rejectForbidden) {
      throw new Error("顶层绑定结构必须为 JSON 对象。");
    }
    return emptyDreaminaBindings();
  }
  const record = raw as Record<string, unknown>;
  const nowIso = new Date().toISOString();

  let canvas: DreaminaCanvasBinding | null = null;
  if (record.canvas !== undefined && record.canvas !== null) {
    if (typeof record.canvas !== "object" || Array.isArray(record.canvas)) {
      if (rejectForbidden) {
        throw new Error("canvas 字段必须为对象或 null。");
      }
    } else {
      const rawCanvas = record.canvas as Record<string, unknown>;
      try {
        const canvasId = sanitizeSafeId(rawCanvas.canvasId, "canvasId");
        const title =
          typeof rawCanvas.title === "string" &&
          rawCanvas.title.trim().length > 0 &&
          !CONTROL_CHAR_PATTERN.test(rawCanvas.title)
            ? rawCanvas.title.trim().slice(0, 200)
            : "未命名画布";
        let webUrl: string | null = null;
        if (rawCanvas.webUrl !== undefined && rawCanvas.webUrl !== null) {
          if (typeof rawCanvas.webUrl !== "string") {
            if (rejectForbidden) throw new Error("画布链接必须为字符串或 null。");
          } else {
            try {
              webUrl = assertCleanPublicUrl(rawCanvas.webUrl);
            } catch (urlError: unknown) {
              if (rejectForbidden) throw urlError;
              webUrl = null;
            }
          }
        }
        const boundAt =
          typeof rawCanvas.boundAt === "string" && rawCanvas.boundAt.length > 0 ? rawCanvas.boundAt : nowIso;
        const updatedAt =
          typeof rawCanvas.updatedAt === "string" && rawCanvas.updatedAt.length > 0 ? rawCanvas.updatedAt : boundAt;
        canvas = { canvasId, title, webUrl, boundAt, updatedAt };
      } catch (error: unknown) {
        if (rejectForbidden) throw error;
        canvas = null;
      }
    }
  }

  const references: Record<string, DreaminaReferenceBinding> = {};
  if (record.references !== undefined && record.references !== null) {
    if (typeof record.references !== "object" || Array.isArray(record.references)) {
      if (rejectForbidden) {
        throw new Error("references 字段必须为对象。");
      }
    } else {
      for (const [key, item] of Object.entries(record.references as Record<string, unknown>)) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          if (rejectForbidden) throw new Error(`references.${key} 必须为对象。`);
          continue;
        }
        const rec = item as Record<string, unknown>;
        const rawSha = (typeof rec.sha256 === "string" ? rec.sha256 : key).trim().toLowerCase();
        if (!SHA256_PATTERN.test(rawSha)) {
          if (rejectForbidden) throw new Error(`参考图指纹 sha256 不合法：${rawSha}`);
          continue;
        }
        try {
          const canvasId = sanitizeSafeId(rec.canvasId, "references.canvasId");
          const resourceId = sanitizeSafeId(rec.resourceId, "references.resourceId");
          const nodeId = sanitizeOptionalNodeId(rec.nodeId, "references.nodeId");
          if (
            rejectForbidden &&
            rec.mediaType !== undefined &&
            rec.mediaType !== "image" &&
            rec.mediaType !== "video"
          ) {
            throw new Error(`references.${key}.mediaType 必须为 image 或 video`);
          }
          const mediaType: "image" | "video" = rec.mediaType === "video" ? "video" : "image";
          const relativePath = sanitizeOptionalRelativePath(rec.relativePath);
          const uploadedAt =
            typeof rec.uploadedAt === "string" && rec.uploadedAt.length > 0 ? rec.uploadedAt : nowIso;
          references[rawSha] = {
            sha256: rawSha,
            canvasId,
            resourceId,
            nodeId,
            mediaType,
            ...(relativePath === undefined ? {} : { relativePath }),
            uploadedAt
          };
        } catch (error: unknown) {
          if (rejectForbidden) throw error;
        }
      }
    }
  }

  return {
    schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
    canvas,
    references,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null
  };
}

/**
 * 严格零写盘只读读取 `.cranefilm/dreamina-bindings.json`（供 CLI `dreamina status` / `lookup-upload` 与 MCP 直接调用）：
 * - 文件不存在返回 `{ ok: true, exists: false, corrupt: false, bindings: null }`；
 * - JSON 损坏、软链或字段非法返回 `{ ok: false, exists: true, corrupt: true, error, bindings: null }`；
 * - 绝不写 `.corrupt-*.bak`、绝不建 `.cranefilm/`、绝不加锁。
 */
export async function readDreaminaBindingsReadOnly(
  projectRoot: string
): Promise<ReadDreaminaBindingsReadOnlyResult> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  const avwDir = path.join(resolvedRoot, ".cranefilm");

  const avwStat = await fsp.lstat(avwDir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (avwStat === null) {
    return { ok: true, exists: false, corrupt: false, bindings: null };
  }
  if (avwStat.isSymbolicLink() || !avwStat.isDirectory()) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: ".cranefilm 不是普通目录（发现符号链接或非目录）。",
      bindings: null
    };
  }

  const fileStat = await fsp.lstat(filePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (fileStat === null) {
    return { ok: true, exists: false, corrupt: false, bindings: null };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: ".cranefilm/dreamina-bindings.json 不是常规文件（发现符号链接或目录）。",
      bindings: null
    };
  }

  let rawText: string;
  try {
    rawText = await fsp.readFile(filePath, "utf8");
  } catch (error: unknown) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: `无法读取 .cranefilm/dreamina-bindings.json：${error instanceof Error ? error.message : String(error)}`,
      bindings: null
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error: unknown) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: `即梦绑定文件 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      bindings: null
    };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).schemaVersion !== DREAMINA_BINDINGS_SCHEMA_VERSION
  ) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: "即梦绑定文件顶层结构或 schemaVersion 无效。",
      bindings: null
    };
  }

  try {
    const bindings = sanitizeDreaminaBindingsForPersistence(parsed, { rejectForbidden: true });
    return {
      ok: true,
      exists: true,
      corrupt: false,
      bindings
    };
  } catch (error: unknown) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: error instanceof Error ? error.message : String(error),
      bindings: null
    };
  }
}

async function backupCorruptBindingsFile(
  projectRoot: string,
  filePath: string,
  rawText: string
): Promise<string> {
  const resolvedRoot = path.resolve(projectRoot);
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const digest = createHash("sha256").update(rawText, "utf8").digest("hex");
  const existingEntries = await fsp.readdir(dir).catch(() => [] as string[]);
  const prefix = `${baseName}.corrupt-`;
  for (const name of existingEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const candidatePath = path.join(dir, name);
    try {
      const st = await fsp.lstat(candidatePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const existingContent = await fsp.readFile(candidatePath, "utf8");
      const existingDigest = createHash("sha256").update(existingContent, "utf8").digest("hex");
      if (existingDigest === digest) {
        return candidatePath;
      }
    } catch {
      // Ignore unreadable backup candidate and write a fresh one below.
    }
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await assertNoSymlinkInsideRoot(resolvedRoot, backupPath, "即梦绑定损坏备份路径");
  await writeTextAtomic(backupPath, rawText);
  return backupPath;
}

export async function readDreaminaBindings(projectRoot: string): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  await assertNoSymlinkInsideRoot(resolvedRoot, filePath, "即梦绑定文件路径");

  let rawText: string;
  try {
    rawText = await fsp.readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return emptyDreaminaBindings();
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error: unknown) {
    const backupPath = await backupCorruptBindingsFile(resolvedRoot, filePath, rawText);
    const detail = error instanceof Error ? error.message : String(error);
    throw new CorruptDreaminaBindingsError(filePath, backupPath, detail);
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).schemaVersion !== DREAMINA_BINDINGS_SCHEMA_VERSION
  ) {
    const backupPath = await backupCorruptBindingsFile(resolvedRoot, filePath, rawText);
    throw new CorruptDreaminaBindingsError(filePath, backupPath, "顶层结构或 schemaVersion 无效。");
  }

  return sanitizeDreaminaBindingsForPersistence(parsed, { rejectForbidden: false });
}

export async function writeDreaminaBindings(
  projectRoot: string,
  bindings: DreaminaProjectBindings,
  options: DreaminaBindingsWriteOptions = {}
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  const sanitized = sanitizeDreaminaBindingsForPersistence(bindings, { rejectForbidden: true });
  sanitized.updatedAt = new Date().toISOString();
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const runWithLock = options.withLock ?? defaultWithLock;
  await runWithLock(resolvedRoot, async () => {
    await assertNoSymlinkInsideRoot(resolvedRoot, filePath, "即梦绑定文件路径");
    await writeTextAtomic(filePath, `${JSON.stringify(sanitized, null, 2)}\n`);
  });
  return sanitized;
}

export async function bindDreaminaCanvas(
  projectRoot: string,
  canvas: { canvasId: string; title?: string; webUrl?: string | null },
  options: DreaminaBindingsWriteOptions = {}
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  assertNoForbiddenBindingFields(canvas);
  const cleanCanvasId = sanitizeSafeId(canvas.canvasId, "canvasId");
  const rawTitle = typeof canvas.title === "string" ? canvas.title : "";
  const cleanTitle =
    rawTitle.trim().length > 0 && !CONTROL_CHAR_PATTERN.test(rawTitle)
      ? rawTitle.trim().slice(0, 200)
      : "未命名画布";
  const cleanWebUrl = assertCleanPublicUrl(canvas.webUrl ?? null);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const runWithLock = options.withLock ?? defaultWithLock;

  return runWithLock(resolvedRoot, async () => {
    await assertNoSymlinkInsideRoot(resolvedRoot, filePath, "即梦绑定文件路径");
    const existing = await readDreaminaBindings(resolvedRoot);
    const nowIso = new Date().toISOString();
    const sameCanvas = existing.canvas?.canvasId === cleanCanvasId;
    const next: DreaminaProjectBindings = {
      schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
      canvas: {
        canvasId: cleanCanvasId,
        title: cleanTitle,
        webUrl: cleanWebUrl ?? (sameCanvas ? existing.canvas?.webUrl ?? null : null),
        boundAt: sameCanvas ? existing.canvas?.boundAt ?? nowIso : nowIso,
        updatedAt: nowIso
      },
      references: sameCanvas ? { ...existing.references } : {},
      updatedAt: nowIso
    };
    const sanitized = sanitizeDreaminaBindingsForPersistence(next, { rejectForbidden: true });
    await writeTextAtomic(filePath, `${JSON.stringify(sanitized, null, 2)}\n`);
    return sanitized;
  });
}

export async function unbindDreaminaCanvas(
  projectRoot: string,
  options: DreaminaBindingsWriteOptions = {}
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const runWithLock = options.withLock ?? defaultWithLock;
  return runWithLock(resolvedRoot, async () => {
    await assertNoSymlinkInsideRoot(resolvedRoot, filePath, "即梦绑定文件路径");
    // 解绑前先读取并校验绑定文件，防止损坏 JSON 被静默覆盖丢失。
    await readDreaminaBindings(resolvedRoot);
    const nowIso = new Date().toISOString();
    const next: DreaminaProjectBindings = {
      schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
      canvas: null,
      references: {},
      updatedAt: nowIso
    };
    await writeTextAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

export async function getCachedDreaminaReference(
  projectRoot: string,
  canvasId: string,
  sha256: string
): Promise<DreaminaReferenceBinding | null> {
  const normalizedSha = sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(normalizedSha)) return null;
  const readResult = await readDreaminaBindingsReadOnly(projectRoot);
  if (!readResult.ok) {
    throw new CorruptDreaminaBindingsError(dreaminaBindingsPath(projectRoot), "", readResult.error);
  }
  if (!readResult.bindings) return null;
  const hit = readResult.bindings.references[normalizedSha];
  if (!hit || hit.canvasId !== canvasId || hit.nodeId.length === 0) return null;
  return { ...hit };
}

export async function upsertDreaminaReference(
  projectRoot: string,
  entry: Omit<DreaminaReferenceBinding, "uploadedAt" | "nodeId"> & { nodeId?: string; uploadedAt?: string },
  options: DreaminaBindingsWriteOptions = {}
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const resolvedRoot = path.resolve(projectRoot.trim());
  assertNoForbiddenBindingFields(entry);
  const sha = entry.sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(sha)) {
    throw new Error(`参考图指纹 sha256 不合法：${entry.sha256}`);
  }
  const cleanCanvasId = sanitizeSafeId(entry.canvasId, "canvasId");
  const cleanResourceId = sanitizeSafeId(entry.resourceId, "resourceId");
  const cleanNodeId = sanitizeOptionalNodeId(entry.nodeId, "nodeId");
  const cleanRel = sanitizeOptionalRelativePath(entry.relativePath);
  if (entry.mediaType !== "image" && entry.mediaType !== "video") {
    throw new Error(`references.${sha}.mediaType 必须为 image 或 video`);
  }
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const runWithLock = options.withLock ?? defaultWithLock;
  return runWithLock(resolvedRoot, async () => {
    await assertNoSymlinkInsideRoot(resolvedRoot, filePath, "即梦绑定文件路径");
    const existing = await readDreaminaBindings(resolvedRoot);
    if (existing.canvas === null) {
      throw new CliUserError(
        "项目尚未绑定即梦画布，请先执行 dreamina bind 绑定画布后再登记参考图上传记录。",
        undefined,
        "dreamina-canvas-not-bound"
      );
    }
    if (existing.canvas.canvasId !== cleanCanvasId) {
      throw new CliUserError(
        `画布 ID 不匹配：当前项目已绑定「${existing.canvas.canvasId}」，拒绝写入另一画布「${cleanCanvasId}」的参考图映射；请先重新绑定对应画布。`,
        undefined,
        "dreamina-canvas-mismatch"
      );
    }
    const nowIso = new Date().toISOString();
    const next: DreaminaProjectBindings = {
      schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
      canvas: existing.canvas,
      references: {
        ...existing.references,
        [sha]: {
          sha256: sha,
          canvasId: cleanCanvasId,
          resourceId: cleanResourceId,
          nodeId: cleanNodeId,
          mediaType: entry.mediaType,
          ...(cleanRel === undefined ? {} : { relativePath: cleanRel }),
          uploadedAt: entry.uploadedAt ?? nowIso
        }
      },
      updatedAt: nowIso
    };
    const sanitized = sanitizeDreaminaBindingsForPersistence(next, { rejectForbidden: true });
    await writeTextAtomic(filePath, `${JSON.stringify(sanitized, null, 2)}\n`);
    return sanitized;
  });
}

/** 对本地普通文件做非软链逐段校验后流式计算 sha256（供 CLI lookup-upload / record-upload 使用）。 */
export async function computeSafeLocalFileSha256(filePath: string): Promise<LocalFileFingerprint> {
  const trimmed = filePath.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || DEVICE_PATH_PREFIX_PATTERN.test(trimmed)) {
    throw new CliUserError("本地文件路径不合法或包含非法控制字符。", undefined, "dreamina-file-invalid");
  }
  const resolvedPath = path.resolve(trimmed);
  if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedPath)) {
    throw new CliUserError("不支持对设备路径计算文件指纹。", undefined, "dreamina-file-invalid");
  }

  const directStat = await fsp.lstat(resolvedPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (directStat === null) {
    throw new CliUserError(`找不到本地文件：${path.basename(resolvedPath)}`, undefined, "dreamina-file-missing");
  }
  if (directStat.isSymbolicLink() || !directStat.isFile()) {
    throw new CliUserError(
      `安全拦截：目标不是普通文件或为符号链接（${path.basename(resolvedPath)}）。`,
      undefined,
      "symlink-blocked"
    );
  }

  // 逐段 lstat 检查父路径段，阻断中间目录符号链接（兼容 OS 根级 /tmp /var /etc）
  const parsed = path.parse(resolvedPath);
  const segments = resolvedPath.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const segStat = await fsp.lstat(cursor).catch(() => null);
    if (!segStat) break;
    if (segStat.isSymbolicLink()) {
      const posixCursor = cursor.replace(/\\/gu, "/");
      if (OS_ROOT_SYMLINK_ALLOWLIST.has(posixCursor)) {
        continue;
      }
      throw new CliUserError(
        `安全拦截：文件路径包含符号链接段，已拒绝计算指纹（${path.basename(resolvedPath)}）。`,
        undefined,
        "symlink-blocked"
      );
    }
  }

  const sha256 = await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(resolvedPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });

  return {
    sha256,
    bytes: directStat.size,
    resolvedPath
  };
}

export function normalizeDreaminaSha256(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_PATTERN.test(normalized)) {
    throw new CliUserError(`参考图指纹 sha256 格式不合法（需 64 位小写十六进制）：${raw}`, undefined, "invalid-sha256");
  }
  return normalized;
}
