// 项目级即梦画布与参考图映射持久化（<projectRoot>/.avw/dreamina-bindings.json，已签核 D61）：
// - 仅保存绑定画布公开身份（canvasId / title / webUrl）与本机参考图 sha256 → 远端 resourceId / nodeId 映射；
// - 严禁保存任何 OAuth 凭据、access token、cookie、signed URL 或 creditToken；
// - 全部写盘经 withProjectWriteLock + atomicWriteFile（allowedRoot=projectRoot）完成。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";

export const DREAMINA_BINDINGS_FILE_NAME = "dreamina-bindings.json";
export const DREAMINA_BINDINGS_REL_PATH = `.avw/${DREAMINA_BINDINGS_FILE_NAME}`;
export const DREAMINA_BINDINGS_SCHEMA_VERSION = 1;
export const ALLOWED_DREAMINA_WEB_HOSTS = new Set<string>([
  "jimeng.jianying.com",
  "dreamina.jianying.com",
  "dreamina.capcut.com",
]);

export class CorruptDreaminaBindingsError extends Error {
  readonly code = "dreamina-bindings-corrupt" as const;
  readonly filePath: string;
  readonly backupPath: string;

  constructor(filePath: string, backupPath: string, detail?: string) {
    super(
      `即梦绑定文件已损坏，已备份至 ${path.basename(backupPath)} 并阻断静默覆盖${detail ? `：${detail}` : "。"}`,
    );
    this.name = "CorruptDreaminaBindingsError";
    this.filePath = filePath;
    this.backupPath = backupPath;
  }
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const FORBIDDEN_KEY_PATTERN =
  /(?:^|[_-])(?:token|secret|password|cookie|oauth|credential|credentials|signed[-_]?url|access[-_]?key|secret[-_]?key|authorization|bearer|credit[-_]?token|refresh[-_]?token|session[-_]?id)/iu;
const FORBIDDEN_URL_PARAM_PATTERN =
  /(?:^|[?&])(?:token|access_token|refresh_token|signature|x-amz-signature|x-amz-security-token|x-oss-signature|x-tos-signature|auth|api_key|key|secret)=/iu;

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

export function emptyDreaminaBindings(): DreaminaProjectBindings {
  return {
    schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
    canvas: null,
    references: {},
    updatedAt: null,
  };
}

/** 校验并解析 `<projectRoot>/.avw/dreamina-bindings.json` 绝对路径，确保不越出项目根边界。 */
export function dreaminaBindingsPath(projectRoot: string): string {
  const trimmed = projectRoot.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error("无效的项目根目录路径，已拒绝访问即梦绑定文件。");
  }
  const resolvedRoot = path.resolve(trimmed);
  const target = resolveAvwSafePath(resolvedRoot, DREAMINA_BINDINGS_FILE_NAME);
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
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error("画布链接包含非法控制字符。");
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
  if (FORBIDDEN_URL_PARAM_PATTERN.test(parsed.search)) {
    throw new Error("画布链接包含签名或令牌查询参数，严禁持久化到 .avw/dreamina-bindings.json。");
  }
  return parsed.toString();
}

function sanitizeOptionalRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().replaceAll("\\", "/");
  if (
    normalized.length === 0
    || normalized.length > 500
    || CONTROL_CHAR_PATTERN.test(normalized)
    || normalized.startsWith("/")
    || /^[a-zA-Z]:/u.test(normalized)
    || normalized.split("/").some((segment) => segment === ".." || segment === ".")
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

/** 深度检查待写对象中是否夹带任何凭据/token/signedUrl 字段；发现即抛出阻断。 */
export function assertNoForbiddenBindingFields(value: unknown, trail = "root"): void {
  if (value === null || value === undefined || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenBindingFields(item, `${trail}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      throw new Error(`安全拦截：.avw/dreamina-bindings.json 严禁写入敏感字段「${trail}.${key}」。`);
    }
    if (typeof nested === "string" && FORBIDDEN_URL_PARAM_PATTERN.test(nested)) {
      throw new Error(`安全拦截：.avw/dreamina-bindings.json 严禁写入含临时签名或令牌的链接（${trail}.${key}）。`);
    }
    assertNoForbiddenBindingFields(nested, `${trail}.${key}`);
  }
}

/**
 * 严格白名单清洗：
 * - rejectForbidden=true（写入路径）：出现凭据/token/signedUrl 立即抛错拒绝；
 * - rejectForbidden=false（读盘容错路径）：静默剥离任何未知或非法字段，仅保留合法公开标识。
 */
export function sanitizeDreaminaBindingsForPersistence(
  raw: unknown,
  options: { rejectForbidden?: boolean } = {},
): DreaminaProjectBindings {
  const rejectForbidden = options.rejectForbidden === true;
  if (rejectForbidden) {
    assertNoForbiddenBindingFields(raw);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emptyDreaminaBindings();
  }
  const record = raw as Record<string, unknown>;
  const nowIso = new Date().toISOString();

  let canvas: DreaminaCanvasBinding | null = null;
  if (typeof record.canvas === "object" && record.canvas !== null && !Array.isArray(record.canvas)) {
    const rawCanvas = record.canvas as Record<string, unknown>;
    try {
      const canvasId = sanitizeSafeId(rawCanvas.canvasId, "canvasId");
      const title =
        typeof rawCanvas.title === "string" && rawCanvas.title.trim().length > 0 && !CONTROL_CHAR_PATTERN.test(rawCanvas.title)
          ? rawCanvas.title.trim().slice(0, 200)
          : "未命名画布";
      let webUrl: string | null = null;
      if (typeof rawCanvas.webUrl === "string") {
        try {
          webUrl = assertCleanPublicUrl(rawCanvas.webUrl);
        } catch (urlError: unknown) {
          if (rejectForbidden) throw urlError;
          webUrl = null;
        }
      }
      const boundAt = typeof rawCanvas.boundAt === "string" && rawCanvas.boundAt.length > 0 ? rawCanvas.boundAt : nowIso;
      const updatedAt = typeof rawCanvas.updatedAt === "string" && rawCanvas.updatedAt.length > 0 ? rawCanvas.updatedAt : boundAt;
      canvas = { canvasId, title, webUrl, boundAt, updatedAt };
    } catch (error: unknown) {
      if (rejectForbidden) throw error;
      canvas = null;
    }
  }

  const references: Record<string, DreaminaReferenceBinding> = {};
  if (typeof record.references === "object" && record.references !== null && !Array.isArray(record.references)) {
    for (const [key, item] of Object.entries(record.references as Record<string, unknown>)) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawSha = (typeof rec.sha256 === "string" ? rec.sha256 : key).trim().toLowerCase();
      if (!SHA256_PATTERN.test(rawSha)) {
        if (rejectForbidden) throw new Error(`参考图指纹 sha256 不合法：${rawSha}`);
        continue;
      }
      try {
        const canvasId = sanitizeSafeId(rec.canvasId, "references.canvasId");
        const resourceId = sanitizeSafeId(rec.resourceId, "references.resourceId");
        const nodeId = sanitizeSafeId(rec.nodeId, "references.nodeId");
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
          uploadedAt,
        };
      } catch (error: unknown) {
        if (rejectForbidden) throw error;
      }
    }
  }

  return {
    schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
    canvas,
    references,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}

async function backupCorruptBindingsFile(
  projectRoot: string,
  filePath: string,
  rawText: string,
): Promise<string> {
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const digest = createHash("sha256").update(rawText, "utf8").digest("hex");
  const existingEntries = await readdir(dir).catch(() => [] as string[]);
  const prefix = `${baseName}.corrupt-`;
  for (const name of existingEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const candidatePath = path.join(dir, name);
    try {
      const existingContent = await readFile(candidatePath, "utf8");
      const existingDigest = createHash("sha256").update(existingContent, "utf8").digest("hex");
      if (existingDigest === digest) {
        return candidatePath;
      }
    } catch {
      // Ignore unreadable backup candidate and write a fresh one below.
    }
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await atomicWriteFile(backupPath, rawText, {
    encoding: "utf8",
    allowedRoot: path.resolve(projectRoot),
  });
  return backupPath;
}

export async function readDreaminaBindings(projectRoot: string): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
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
    const backupPath = await backupCorruptBindingsFile(projectRoot, filePath, rawText);
    const detail = error instanceof Error ? error.message : String(error);
    throw new CorruptDreaminaBindingsError(filePath, backupPath, detail);
  }

  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || (parsed as Record<string, unknown>).schemaVersion !== DREAMINA_BINDINGS_SCHEMA_VERSION
  ) {
    const backupPath = await backupCorruptBindingsFile(projectRoot, filePath, rawText);
    throw new CorruptDreaminaBindingsError(filePath, backupPath, "顶层结构或 schemaVersion 无效。");
  }

  return sanitizeDreaminaBindingsForPersistence(parsed, { rejectForbidden: false });
}

export async function writeDreaminaBindings(
  projectRoot: string,
  bindings: DreaminaProjectBindings,
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  const sanitized = sanitizeDreaminaBindingsForPersistence(bindings, { rejectForbidden: true });
  sanitized.updatedAt = new Date().toISOString();
  await withProjectWriteLock(projectRoot, async () => {
    await atomicWriteFile(filePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: path.resolve(projectRoot),
    });
  });
  return sanitized;
}

export async function bindDreaminaCanvas(
  projectRoot: string,
  canvas: { canvasId: string; title: string; webUrl?: string | null },
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  assertNoForbiddenBindingFields(canvas);
  const cleanCanvasId = sanitizeSafeId(canvas.canvasId, "canvasId");
  const cleanTitle =
    canvas.title.trim().length > 0 && !CONTROL_CHAR_PATTERN.test(canvas.title)
      ? canvas.title.trim().slice(0, 200)
      : "未命名画布";
  const cleanWebUrl = assertCleanPublicUrl(canvas.webUrl ?? null);

  return withProjectWriteLock(projectRoot, async () => {
    const existing = await readDreaminaBindings(projectRoot);
    const nowIso = new Date().toISOString();
    const sameCanvas = existing.canvas?.canvasId === cleanCanvasId;
    const next: DreaminaProjectBindings = {
      schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
      canvas: {
        canvasId: cleanCanvasId,
        title: cleanTitle,
        webUrl: cleanWebUrl ?? (sameCanvas ? existing.canvas?.webUrl ?? null : null),
        boundAt: sameCanvas ? existing.canvas?.boundAt ?? nowIso : nowIso,
        updatedAt: nowIso,
      },
      references: sameCanvas ? { ...existing.references } : {},
      updatedAt: nowIso,
    };
    const sanitized = sanitizeDreaminaBindingsForPersistence(next, { rejectForbidden: true });
    await atomicWriteFile(filePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: path.resolve(projectRoot),
    });
    return sanitized;
  });
}

export async function unbindDreaminaCanvas(projectRoot: string): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  return withProjectWriteLock(projectRoot, async () => {
    // 解绑前先读取并校验绑定文件，防止损坏 JSON 被静默覆盖丢失。
    await readDreaminaBindings(projectRoot);
    const nowIso = new Date().toISOString();
    const next: DreaminaProjectBindings = {
      schemaVersion: DREAMINA_BINDINGS_SCHEMA_VERSION,
      canvas: null,
      references: {},
      updatedAt: nowIso,
    };
    await atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: path.resolve(projectRoot),
    });
    return next;
  });
}

export async function getCachedDreaminaReference(
  projectRoot: string,
  canvasId: string,
  sha256: string,
): Promise<DreaminaReferenceBinding | null> {
  const normalizedSha = sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(normalizedSha)) return null;
  const bindings = await readDreaminaBindings(projectRoot);
  const hit = bindings.references[normalizedSha];
  if (!hit || hit.canvasId !== canvasId) return null;
  return { ...hit };
}

export async function upsertDreaminaReference(
  projectRoot: string,
  entry: Omit<DreaminaReferenceBinding, "uploadedAt"> & { uploadedAt?: string },
): Promise<DreaminaProjectBindings> {
  const filePath = dreaminaBindingsPath(projectRoot);
  assertNoForbiddenBindingFields(entry);
  const sha = entry.sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(sha)) {
    throw new Error(`参考图指纹 sha256 不合法：${entry.sha256}`);
  }
  const cleanCanvasId = sanitizeSafeId(entry.canvasId, "canvasId");
  const cleanResourceId = sanitizeSafeId(entry.resourceId, "resourceId");
  const cleanNodeId = sanitizeSafeId(entry.nodeId, "nodeId");
  const cleanRel = sanitizeOptionalRelativePath(entry.relativePath);
  return withProjectWriteLock(projectRoot, async () => {
    const existing = await readDreaminaBindings(projectRoot);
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
          mediaType: entry.mediaType === "video" ? "video" : "image",
          ...(cleanRel === undefined ? {} : { relativePath: cleanRel }),
          uploadedAt: entry.uploadedAt ?? nowIso,
        },
      },
      updatedAt: nowIso,
    };
    const sanitized = sanitizeDreaminaBindingsForPersistence(next, { rejectForbidden: true });
    await atomicWriteFile(filePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: "utf8",
      allowedRoot: path.resolve(projectRoot),
    });
    return sanitized;
  });
}
