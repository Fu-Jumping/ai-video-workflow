import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  CURRENT_APP_VERSION,
  DEFAULT_MIN_APP_VERSION,
  DEFAULT_PACK,
  MAX_LIBTV_CONCURRENCY,
  MIN_LIBTV_CONCURRENCY,
  PROJECT_FORMAT_VERSION,
  SUPPORTED_CONTENT_FORMAT_VERSIONS,
  SUPPORTED_IDES,
  SUPPORTED_KEYFRAME_MODES,
  SUPPORTED_LINT_LEVELS,
  SUPPORTED_PLATFORMS,
  SUPPORTED_PROJECT_FORMAT_VERSIONS,
  SUPPORTED_PROMPT_LINT_RULES,
  SUPPORTED_WORKFLOW_PROFILES
} from "./constants.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import { withProjectFileLock } from "./project-file-lock.js";
import type { Ide, ProjectConfig, VerificationIssue } from "./types.js";
import { parseYaml, stringifyYaml } from "./yaml.js";

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

// Pack names must be a single safe path segment (no separators, not "." or "..") so the CLI can
// resolve them under the repository `packs/` directory without path traversal. Any name matching
// this is accepted so custom packs can be consumed via `init --pack` / project config.
const packNameSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !value.includes("/") && !value.includes("\\") && value !== "." && value !== ".." && !value.startsWith("."),
    { message: "must be a single safe directory name under packs/" }
  );

export type ProjectStyleMode = "text" | "reference";

export const PROJECT_CONFIG_DEFAULTS = {
  aspect_ratio: "16:9",
  fps: 24,
  style_mode: "text" as ProjectStyleMode,
  turnaround_keep_white_bg: true,
  video_no_music: true,
  video_no_subtitle: true,
  video_keep_ambient: true,
  video_include_seg_duration: false
} as const;

export interface ExtendedProjectConfig extends ProjectConfig {
  style_mode?: ProjectStyleMode;
  turnaround_keep_white_bg?: boolean;
  video_no_music?: boolean;
  video_no_subtitle?: boolean;
  video_keep_ambient?: boolean;
  video_include_seg_duration?: boolean;
}

const aspectRatioSchema = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u, { message: "must be a valid aspect ratio such as 16:9 or 21:9" })
  .refine(
    (value) => {
      const match = value.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u);
      if (!match) return false;
      const width = Number(match[1]);
      const height = Number(match[2]);
      return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
    },
    { message: "both width and height must be positive numbers" }
  );

const LIBTV_TARGET_ID_PATTERN = /^[A-Za-z][A-Za-z0-9:_-]{0,80}$/u;
const FORBIDDEN_TARGET_IDS = new Set(["__proto__", "constructor", "prototype"]);

export const projectConfigSchema = z.object({
  formatVersion: z.number().int().positive().optional(),
  minAppVersion: z.string().regex(SEMVER_PATTERN, "must be a valid semver version like 0.1.0").optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  pack: packNameSchema,
  ide: z.enum(SUPPORTED_IDES as [typeof SUPPORTED_IDES[number], ...typeof SUPPORTED_IDES]),
  aspect_ratio: aspectRatioSchema.optional(),
  fps: z.number().finite().positive().optional(),
  image_avoid_words: z.union([z.string(), z.array(z.string())]).optional(),
  video_style_limit: z.union([z.string(), z.array(z.string())]).optional(),
  style_mode: z.enum(["text", "reference"]).optional(),
  turnaround_keep_white_bg: z.boolean().optional(),
  video_no_music: z.boolean().optional(),
  video_no_subtitle: z.boolean().optional(),
  video_keep_ambient: z.boolean().optional(),
  video_include_seg_duration: z.boolean().optional(),
  platforms: z.object({
    image: z.object({
      default: z.enum(SUPPORTED_PLATFORMS as [typeof SUPPORTED_PLATFORMS[number], ...typeof SUPPORTED_PLATFORMS]),
      model: z.string().trim().min(1).optional(),
      stylize: z.number().int().min(0).max(1000).optional()
    }),
    video: z.object({
      default: z.enum(SUPPORTED_PLATFORMS as [typeof SUPPORTED_PLATFORMS[number], ...typeof SUPPORTED_PLATFORMS]),
      model: z.string().trim().min(1).optional(),
      max_shot_seconds: z.number().int().min(1).max(120).optional()
    })
  }),
  workflow: z.object({
    research_step: z.object({
      enabled: z.boolean()
    }).optional(),
    enhanced_flow: z.object({
      enabled: z.boolean()
    }),
    rough_cut: z.object({
      enabled: z.boolean()
    }).optional(),
    keyframe_mode: z.enum(SUPPORTED_KEYFRAME_MODES).optional(),
    profile: z.enum(SUPPORTED_WORKFLOW_PROFILES).optional(),
    single_file_shot: z.boolean().optional()
  }),
  content: z.object({
    format_version: z.number().int().positive().optional()
  }).optional(),
  libtv: z.object({
    image_model: z.string().min(1).optional(),
    video_model: z.string().min(1).optional(),
    concurrency: z.number().int().min(MIN_LIBTV_CONCURRENCY).max(MAX_LIBTV_CONCURRENCY).optional(),
    image_settings: z.record(z.string(), z.unknown()).optional(),
    video_settings: z.record(z.string(), z.unknown()).optional(),
    targets: z.record(
      z.string().regex(LIBTV_TARGET_ID_PATTERN).refine((key) => !FORBIDDEN_TARGET_IDS.has(key), {
        message: "forbidden libtv target id"
      }),
      z.object({ model: z.string().min(1), settings: z.record(z.string(), z.unknown()).optional() }).strict()
    ).optional()
  }).optional(),
  lint: z.object({
    enabled: z.boolean().optional(),
    slot_limit: z.number().int().min(1).optional(),
    compass_whitelist: z.array(z.string()).optional(),
    dialect_whitelist: z.array(z.string()).optional(),
    rules: z.partialRecord(z.enum(SUPPORTED_PROMPT_LINT_RULES), z.enum(SUPPORTED_LINT_LEVELS)).optional()
  }).optional()
});

export interface ProjectConfigReadResult {
  config: ExtendedProjectConfig | null;
  issues: VerificationIssue[];
}

export function validateProjectConfigData(
  raw: unknown,
  currentAppVersion?: string
): ProjectConfigReadResult {
  const result = projectConfigSchema.safeParse(raw);
  if (!result.success) {
    return {
      config: null,
      issues: result.error.issues.map((issue) => ({
        code: "invalid-project-config",
        message: `Invalid project.config.yaml: ${formatZodIssue(issue)}`,
        path: "project.config.yaml"
      }))
    };
  }

  const unsupportedIssue = detectUnsupportedProjectFormat(result.data, currentAppVersion);
  if (unsupportedIssue) {
    return { config: null, issues: [unsupportedIssue] };
  }

  return { config: result.data, issues: [] };
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver | null {
  const matched = version.trim().match(SEMVER_PATTERN);
  if (!matched) {
    return null;
  }
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    prerelease: matched[4] ? matched[4].split(".") : []
  };
}

function compareSemverIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) {
    const diff = Number(left) - Number(right);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) {
    return null;
  }
  for (const [x, y] of [
    [a.major, b.major],
    [a.minor, b.minor],
    [a.patch, b.patch]
  ]) {
    if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) {
    return 0;
  }
  if (a.prerelease.length === 0) {
    return 1;
  }
  if (b.prerelease.length === 0) {
    return -1;
  }
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const cmp = compareSemverIdentifiers(ai, bi);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** 读取项目配置的内置粗剪开关；未配置时默认关闭（false），以《剪映后期剪辑清单》作为默认交付模式。 */
export function effectiveRoughCutEnabled(config: ProjectConfig | null | undefined): boolean {
  return config?.workflow?.rough_cut?.enabled === true;
}

/** 读取项目配置的顶层包格式版本；未声明返回 null。 */
export function projectFormatVersion(config: ProjectConfig | null): number | null {
  const declared = config?.formatVersion;
  return typeof declared === "number" ? declared : null;
}

/** 允许未声明（按兼容 v1 处理）或当前受支持的顶层 formatVersion。 */
export function isSupportedProjectFormatVersion(version: number | null): boolean {
  return version === null || SUPPORTED_PROJECT_FORMAT_VERSIONS.includes(version);
}

/**
 * 读取项目声明的内容树格式版本；未声明返回 null。
 */
export function contentFormatVersion(config: ProjectConfig | null): number | null {
  const declared = config?.content?.format_version;
  return typeof declared === "number" ? declared : null;
}

/** 允许未声明（由 CLI 按 legacy 处理）或当前受支持的 content.format_version。 */
export function isSupportedContentFormatVersion(version: number | null): boolean {
  return version === null || SUPPORTED_CONTENT_FORMAT_VERSIONS.includes(version);
}

export function resolveEffectiveAppVersion(currentAppVersion?: string): string {
  const explicit = currentAppVersion?.trim();
  if (explicit && explicit.length > 0) return explicit;
  const fromEnv = process.env.AVW_APP_VERSION?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return CURRENT_APP_VERSION || DEFAULT_MIN_APP_VERSION;
}

/** 检查项目声明的 minAppVersion 是否被当前软件版本满足。 */
export function isMinAppVersionSupported(
  minAppVersion: string | null | undefined,
  currentVersion: string = resolveEffectiveAppVersion()
): boolean {
  if (minAppVersion === undefined || minAppVersion === null) {
    return true;
  }
  const cmp = compareSemver(minAppVersion, currentVersion);
  return cmp !== null && cmp <= 0;
}

/** 检测已解析配置是否存在显式声明的格式版本或最低应用版本不兼容；全部兼容返回 null。 */
export function detectUnsupportedProjectFormat(
  config: ProjectConfig,
  currentAppVersion?: string
): VerificationIssue | null {
  const effectiveAppVersion = resolveEffectiveAppVersion(currentAppVersion);
  const formatVersion = projectFormatVersion(config);
  if (formatVersion !== null && !isSupportedProjectFormatVersion(formatVersion)) {
    return {
      code: "unsupported-content-format",
      message:
        "project.config.yaml 声明的项目格式版本 formatVersion=" +
        String(formatVersion) +
        " 当前版本还不支持（仅支持 formatVersion=" +
        String(PROJECT_FORMAT_VERSION) +
        "）；请升级软件后再打开，避免损坏新版配置。",
      path: "project.config.yaml"
    };
  }
  const declaredContentVersion = contentFormatVersion(config);
  if (declaredContentVersion !== null && !isSupportedContentFormatVersion(declaredContentVersion)) {
    return {
      code: "unsupported-content-format",
      message:
        "project.config.yaml 声明的内容树格式版本 " +
        String(declaredContentVersion) +
        " 本工具还不支持；请升级工具或改回受支持的版本。",
      path: "project.config.yaml"
    };
  }
  if (config.minAppVersion !== undefined && !isMinAppVersionSupported(config.minAppVersion, effectiveAppVersion)) {
    return {
      code: "unsupported-content-format",
      message:
        "该项目要求至少 v" +
        config.minAppVersion +
        " 版本的软件才能打开（当前版本为 v" +
        effectiveAppVersion +
        "）；为防止损坏新版数据，当前版本已只读拒绝，请先升级软件。",
      path: "project.config.yaml"
    };
  }
  return null;
}

function formatZodIssue(issue: z.ZodIssue): string {
  const fieldPath = issue.path.length > 0 ? issue.path.join(".") : "project.config.yaml";
  return `${fieldPath}: ${issue.message}`;
}

export async function readProjectConfig(
  projectRoot: string,
  currentAppVersion?: string
): Promise<ProjectConfigReadResult> {
  const configPath = path.join(projectRoot, "project.config.yaml");
  if (!(await fs.pathExists(configPath))) {
    return {
      config: null,
      issues: [{ code: "missing-config", message: "Missing project.config.yaml", path: "project.config.yaml" }]
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml<unknown>(await retryTransientFsError(() => fs.readFile(configPath, "utf8")));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: null,
      issues: [
        {
          code: "invalid-project-config-yaml",
          message: `project.config.yaml is not valid YAML: ${message}`,
          path: "project.config.yaml"
        }
      ]
    };
  }

  const result = projectConfigSchema.safeParse(parsed);
  if (!result.success) {
    return {
      config: null,
      issues: result.error.issues.map((issue) => ({
        code: "invalid-project-config",
        message: `Invalid project.config.yaml: ${formatZodIssue(issue)}`,
        path: "project.config.yaml"
      }))
    };
  }

  const unsupportedIssue = detectUnsupportedProjectFormat(result.data, currentAppVersion);
  if (unsupportedIssue) {
    return { config: null, issues: [unsupportedIssue] };
  }

  return { config: result.data, issues: [] };
}

const TRANSIENT_FS_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

async function retryTransientFsError<T>(operation: () => Promise<T>): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isTransient = code === "EPERM" || code === "EBUSY";
      if (!isTransient || attempt >= TRANSIENT_FS_RETRY_DELAYS_MS.length) {
        throw error;
      }
      const delayMs = TRANSIENT_FS_RETRY_DELAYS_MS[attempt];
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

const configWriteQueues = new Map<string, Promise<unknown>>();

function enqueueConfigWrite<T>(configPath: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(configPath);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const next = (configWriteQueues.get(key) ?? Promise.resolve()).then(operation, operation);
  const settled = next.catch(() => undefined);
  configWriteQueues.set(key, settled);
  void settled.finally(() => {
    if (configWriteQueues.get(key) === settled) {
      configWriteQueues.delete(key);
    }
  });
  return next;
}

async function writeConfigFileAtomic(configPath: string, content: string): Promise<void> {
  const directory = path.dirname(configPath);
  const temp = path.join(
    directory,
    `.${path.basename(configPath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  );
  const buffer = Buffer.from(content, "utf8");
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await retryTransientFsError(() => rename(temp, configPath));
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 按稳定生成目标 ID 写入或清除 libtv.targets 覆盖。保留项目配置的其它字段，写入前整体复验。
 */
export async function setLibtvTargetOverride(
  projectRoot: string,
  targetId: string,
  override: { model: string; settings?: Record<string, unknown> } | null,
  currentAppVersion?: string
): Promise<ProjectConfigReadResult> {
  if (!LIBTV_TARGET_ID_PATTERN.test(targetId) || FORBIDDEN_TARGET_IDS.has(targetId)) {
    return {
      config: null,
      issues: [{ code: "invalid-project-config", message: `Invalid libtv targetId: ${targetId}`, path: "project.config.yaml" }]
    };
  }
  const configPath = path.join(projectRoot, "project.config.yaml");
  await assertNoSymlinkInsideRoot(projectRoot, configPath, "project.config.yaml");
  return withProjectFileLock(projectRoot, "project-write", () =>
    enqueueConfigWrite(configPath, async () => {
      await assertNoSymlinkInsideRoot(projectRoot, configPath, "project.config.yaml");
      if (!(await fs.pathExists(configPath))) {
        return { config: null, issues: [{ code: "missing-config", message: "Missing project.config.yaml", path: "project.config.yaml" }] };
      }
      let raw: Record<string, unknown>;
      try {
        const parsed = parseYaml<unknown>(await retryTransientFsError(() => fs.readFile(configPath, "utf8")));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("配置根节点必须是对象");
        raw = parsed as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { config: null, issues: [{ code: "invalid-project-config-yaml", message, path: "project.config.yaml" }] };
      }
      const libtv = (raw.libtv !== null && typeof raw.libtv === "object" && !Array.isArray(raw.libtv) ? raw.libtv : {}) as Record<string, unknown>;
      const targets = (libtv.targets !== null && typeof libtv.targets === "object" && !Array.isArray(libtv.targets) ? libtv.targets : {}) as Record<string, unknown>;
      if (override === null) delete targets[targetId];
      else targets[targetId] = override;
      libtv.targets = targets;
      raw.libtv = libtv;
      const validated = projectConfigSchema.safeParse(raw);
      if (!validated.success) {
        return { config: null, issues: validated.error.issues.map((issue) => ({ code: "invalid-project-config", message: `Invalid project.config.yaml: ${formatZodIssue(issue)}`, path: "project.config.yaml" })) };
      }
      const unsupportedIssue = detectUnsupportedProjectFormat(validated.data, currentAppVersion);
      if (unsupportedIssue) {
        return { config: null, issues: [unsupportedIssue] };
      }
      // 落盘写入原对象 raw（仅更新 libtv.targets），保留用户或新版本写入的未知扩展字段不被 Zod strip 丢弃。
      await writeConfigFileAtomic(configPath, stringifyYaml(raw));
      return { config: validated.data, issues: [] };
    })
  );
}

export interface ProjectPrimaryIdeUpdateResult extends ProjectConfigReadResult {
  updated: boolean;
}

/**
 * 原子更新 project.config.yaml 中的主 IDE（ide 字段），保留其余配置不丢失；
 * 若磁盘配置已是目标 IDE，则不重写文件并返回 updated: false。
 */
export async function setProjectPrimaryIde(
  projectRoot: string,
  ide: Ide,
  currentAppVersion?: string
): Promise<ProjectPrimaryIdeUpdateResult> {
  if (!SUPPORTED_IDES.includes(ide)) {
    return {
      config: null,
      issues: [{ code: "invalid-project-config", message: `Unsupported IDE: ${String(ide)}`, path: "project.config.yaml" }],
      updated: false
    };
  }
  const configPath = path.join(projectRoot, "project.config.yaml");
  await assertNoSymlinkInsideRoot(projectRoot, configPath, "project.config.yaml");
  return withProjectFileLock(projectRoot, "project-write", () =>
    enqueueConfigWrite(configPath, async () => {
      await assertNoSymlinkInsideRoot(projectRoot, configPath, "project.config.yaml");
      if (!(await fs.pathExists(configPath))) {
        return {
          config: null,
          issues: [{ code: "missing-config", message: "Missing project.config.yaml", path: "project.config.yaml" }],
          updated: false
        };
      }
      let raw: Record<string, unknown>;
      try {
        const parsed = parseYaml<unknown>(await retryTransientFsError(() => fs.readFile(configPath, "utf8")));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("配置根节点必须是对象");
        }
        raw = parsed as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          config: null,
          issues: [{ code: "invalid-project-config-yaml", message, path: "project.config.yaml" }],
          updated: false
        };
      }

      const currentValidated = projectConfigSchema.safeParse(raw);
      if (!currentValidated.success) {
        return {
          config: null,
          issues: currentValidated.error.issues.map((issue) => ({
            code: "invalid-project-config",
            message: `Invalid project.config.yaml: ${formatZodIssue(issue)}`,
            path: "project.config.yaml"
          })),
          updated: false
        };
      }
      const unsupportedCurrent = detectUnsupportedProjectFormat(currentValidated.data, currentAppVersion);
      if (unsupportedCurrent) {
        return { config: null, issues: [unsupportedCurrent], updated: false };
      }
      if (currentValidated.data.ide === ide) {
        return { config: currentValidated.data, issues: [], updated: false };
      }

      raw.ide = ide;
      const validated = projectConfigSchema.safeParse(raw);
      if (!validated.success) {
        return {
          config: null,
          issues: validated.error.issues.map((issue) => ({
            code: "invalid-project-config",
            message: `Invalid project.config.yaml: ${formatZodIssue(issue)}`,
            path: "project.config.yaml"
          })),
          updated: false
        };
      }
      const unsupportedNext = detectUnsupportedProjectFormat(validated.data, currentAppVersion);
      if (unsupportedNext) {
        return { config: null, issues: [unsupportedNext], updated: false };
      }
      // 落盘写入原对象 raw（仅更新 ide），保留用户或新版本写入的未知扩展字段不被 Zod strip 丢弃。
      await writeConfigFileAtomic(configPath, stringifyYaml(raw));
      return { config: validated.data, issues: [], updated: true };
    })
  );
}
