// V6 设置存储 —— 本机应用级设置存储、生成扩展配置与 LibTV 安全密文槽。
// 边界（硬规则）：
// 1. 只写本机应用数据目录，绝不写创作项目；
// 2. 兼容读取旧版 settings.json 中的冗余历史键（容错忽略不报错），默认保持生成扩展关闭；
// 3. LibTV 凭据只以 safeStorage/AES 密文落盘于 secrets/generation-platform-libtv.bin，
//    绝不写进 settings.json，GET /api/settings 与日志绝不回传明文密钥。
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { buildAtomicTempFileName } from "../project/atomic-write.js";
import { validateFfmpegExecutablePathSyntax } from "../export/ffmpeg-runner.js";
import { validateDreaminaCliPathSyntax } from "../extensions/dreamina-cli-runner.js";
import { registerRedactedSecret, unregisterRedactedSecret } from "../log/secret-redactor.js";
import {
  normalizeLibTvCredentialsInput,
  parseLibTvStoredCredentialsBlob,
  validateLibTvEndpointUrl,
} from "./libtv-connection.js";
import { createUnavailableSecretCodec, type SecretCodec } from "./secret-codec.js";
import {
  CONCURRENCY_DEFAULT,
  DEFAULT_AI_AUTO_GENERATE_LIMITS,
  DEFAULT_DREAMINA_PROFILE,
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  GENERATION_PLATFORM_IDS,
  LIBTV_SECRET_SLOT,
  LOCALE_MODES,
  SETTINGS_DIR_ENV_VAR,
  THEME_MODES,
  type AppSettingsSaveInput,
  type AppSettingsView,
  type GenerationExtensionSettings,
  type GenerationPlatformConfig,
  type GenerationPlatformId,
  type LibTvCredentialInput,
  type LibTvCredentialMutationResult,
  type LibTvStoredCredentials,
  type LocaleMode,
  type SaveSettingsResult,
  type SettingsRuntime,
  type ThemeMode,
} from "./types.js";
import { WRITE_MODE_ENV_VAR, resolveWriteMode, resolveWriteModeInfo, type WriteMode } from "./write-mode.js";

/** 设置文件名（便于人工核对与迁移说明）。 */
export const SETTINGS_FILE_NAME = "settings.json";
/** 密钥密文目录名（逐槽位 .bin，内容为 safeStorage/AES 密文）。 */
export const SECRETS_DIR_NAME = "secrets";

const LIBTV_SECRET_FILE_NAME = "generation-platform-libtv.bin";
const MAX_LIBTV_CREDENTIALS_PAYLOAD_LENGTH = 32 * 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const DREAMINA_PROFILE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;

interface StoredGenerationExtension {
  enabled: boolean;
  provider: GenerationPlatformId;
  dreaminaCliPath: string | null;
  dreaminaProfile: string;
  libtvAccountBaseUrl: string;
  libtvCanvasBaseUrl: string;
  libtvCanvasId: string | null;
  libtvAllowInsecureLocalHttp: boolean;
}

interface StoredSettings {
  version: number;
  writeMode: WriteMode | null;
  themeMode: ThemeMode;
  localeMode: LocaleMode;
  externalFfmpegPath: string | null;
  defaultWorkspaceDir: string | null;
  generationExtension: StoredGenerationExtension;
  updatedAt: string | null;
}

const DEFAULT_GENERATION_EXTENSION: StoredGenerationExtension = {
  enabled: false,
  provider: "dreamina",
  dreaminaCliPath: null,
  dreaminaProfile: DEFAULT_DREAMINA_PROFILE,
  libtvAccountBaseUrl: DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  libtvCanvasBaseUrl: DEFAULT_LIBTV_CANVAS_BASE_URL,
  libtvCanvasId: null,
  libtvAllowInsecureLocalHttp: false,
};

function defaultSettings(): StoredSettings {
  return {
    version: 5,
    writeMode: null,
    themeMode: "dark",
    localeMode: "system",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    generationExtension: { ...DEFAULT_GENERATION_EXTENSION },
    updatedAt: null,
  };
}

const externalFfmpegPathSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(500, "外部 FFmpeg 路径不能超过 500 个字符")
    .superRefine((value, ctx) => {
      if (value.length === 0) return;
      const checked = validateFfmpegExecutablePathSyntax(value);
      if (!checked.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: checked.message ?? "外部 FFmpeg 路径不合法",
        });
      }
    }),
]);

const defaultWorkspaceDirSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(500, "默认工作区目录路径不能超过 500 个字符")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "默认工作区目录路径包含非法控制字符"),
]);

const dreaminaCliPathSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(500, "即梦 CLI 路径不能超过 500 个字符")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "即梦 CLI 路径包含非法控制字符"),
]);

const dreaminaProfileSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(64, "即梦 Profile 名称不能超过 64 个字符")
    .refine(
      (value) => value.length === 0 || DREAMINA_PROFILE_PATTERN.test(value),
      "即梦 Profile 仅允许字母、数字、点、下划线和连字符",
    ),
]);

const libtvUrlFieldSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(2048, "LibTV 接口地址不能超过 2048 个字符")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "LibTV 接口地址包含非法控制字符"),
]);

const libtvCanvasIdSchema = z.union([
  z.null(),
  z
    .string()
    .trim()
    .max(120, "LibTV 画布 ID 不能超过 120 个字符")
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), "LibTV 画布 ID 包含非法控制字符"),
]);

const generationExtensionSaveSchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: z.enum(GENERATION_PLATFORM_IDS).optional(),
    dreaminaCliPath: dreaminaCliPathSchema.optional(),
    dreaminaProfile: dreaminaProfileSchema.optional(),
    libtvAccountBaseUrl: libtvUrlFieldSchema.optional(),
    libtvCanvasBaseUrl: libtvUrlFieldSchema.optional(),
    libtvCanvasId: libtvCanvasIdSchema.optional(),
    libtvAllowInsecureLocalHttp: z.boolean().optional(),
  })
  .strict();

const saveSchema = z
  .object({
    writeMode: z.enum(["readonly", "approval", "direct"]).optional(),
    themeMode: z.enum(THEME_MODES).optional(),
    localeMode: z.enum(LOCALE_MODES).optional(),
    externalFfmpegPath: externalFfmpegPathSchema.optional(),
    defaultWorkspaceDir: defaultWorkspaceDirSchema.optional(),
    generationExtension: generationExtensionSaveSchema.optional(),
    resetCorrupt: z.boolean().optional(),
  })
  .strict();

/** 读盘形状（对历史版本 settings.json 宽松兼容：未知字段与旧字段透传忽略，坏字段安全回落）。 */
const storedSchema = z
  .object({
    version: z.number().optional(),
    writeMode: z.enum(["readonly", "approval", "direct"]).nullable().optional(),
    themeMode: z.enum(THEME_MODES).nullable().optional(),
    localeMode: z.enum(LOCALE_MODES).nullable().optional(),
    externalFfmpegPath: z.string().nullable().optional(),
    defaultWorkspaceDir: z.string().nullable().optional(),
    generationExtension: z.unknown().optional(),
    updatedAt: z.string().nullable().optional(),
  })
  .passthrough();

/** 运行时构造选项。 */
export interface SettingsRuntimeOptions {
  /**
   * 设置目录：
   * - undefined：按平台/环境变量解析到用户应用数据目录；
   * - null：不落盘（内存模式，测试与独立 Node 服务用）；
   * - string：指定目录（Electron 主进程注入 userData 下的 settings 目录）。
   */
  directory?: string | null;
  /** 解析所用环境变量（缺省 process.env）。 */
  env?: NodeJS.ProcessEnv;
  /** 密钥编解码（主进程注入 safeStorage，子进程注入 remote codec，测试可注入 AES-GCM）。 */
  secretCodec?: SecretCodec;
  /** 时间源（测试注入固定时间）。 */
  now?: () => number;
  /** 是否允许即梦 CLI 指向 Node 桩脚本（默认仅 Vitest 非 Electron 测试态放行，生产态一律禁止）。 */
  allowNodeStubScripts?: boolean;
}

/** 解析缺省设置目录；都解析不了返回 null（调用方转内存模式）。 */
export function resolveSettingsDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const override = env[SETTINGS_DIR_ENV_VAR]?.trim();
  if (override !== undefined && override.length > 0) return path.resolve(override);
  const home = env.HOME ?? env.USERPROFILE ?? "";
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData !== undefined && appData.length > 0) return path.join(appData, "cranefilm-desktop", "settings");
    if (home.length > 0) return path.join(home, "AppData", "Roaming", "cranefilm-desktop", "settings");
    return null;
  }
  if (platform === "darwin") {
    return home.length > 0 ? path.join(home, "Library", "Application Support", "cranefilm-desktop", "settings") : null;
  }
  const configHome = env.XDG_CONFIG_HOME?.trim();
  if (configHome !== undefined && configHome.length > 0) return path.join(configHome, "cranefilm-desktop", "settings");
  return home.length > 0 ? path.join(home, ".config", "cranefilm-desktop", "settings") : null;
}

/** 原子写：wx 独占临时文件 → fsync → close → rename 整份替换。 */
function writeFileAtomic(
  directory: string,
  fileName: string,
  content: string | Uint8Array,
  mode = 0o666,
  dirMode?: number,
): void {
  mkdirSync(directory, { recursive: true, ...(dirMode !== undefined ? { mode: dirMode } : {}) });
  if (dirMode !== undefined && process.platform !== "win32") {
    try {
      chmodSync(directory, dirMode);
    } catch {
      /* 忽略目录权限收紧失败 */
    }
  }
  const target = path.join(directory, fileName);
  const temporary = path.join(directory, buildAtomicTempFileName(fileName));
  const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  let fd: number | null = null;
  try {
    fd = openSync(temporary, "wx", mode);
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporary, target);
  } catch (error: unknown) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* 忽略关闭失败 */
      }
    }
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* 忽略临时清理失败 */
    }
    throw error;
  }
}

function normalizeOptionalPath(raw: unknown, schema: z.ZodType<string | null>): string | null {
  if (typeof raw !== "string") return null;
  const parsed = schema.safeParse(raw);
  if (!parsed.success || typeof parsed.data !== "string" || parsed.data.length === 0) {
    return null;
  }
  return parsed.data;
}

function normalizeStoredGenerationExtension(
  raw: unknown,
  options: { allowNodeStubScripts?: boolean } = {},
): StoredGenerationExtension {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_GENERATION_EXTENSION };
  }
  const record = raw as Record<string, unknown>;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : DEFAULT_GENERATION_EXTENSION.enabled;
  const provider: GenerationPlatformId =
    typeof record.provider === "string" && (GENERATION_PLATFORM_IDS as readonly string[]).includes(record.provider)
      ? (record.provider as GenerationPlatformId)
      : DEFAULT_GENERATION_EXTENSION.provider;
  const rawDreaminaCliPath = normalizeOptionalPath(record.dreaminaCliPath, dreaminaCliPathSchema);
  const dreaminaCliPath =
    rawDreaminaCliPath !== null && validateDreaminaCliPathSyntax(rawDreaminaCliPath, options).ok
      ? rawDreaminaCliPath
      : null;
  const rawProfile = typeof record.dreaminaProfile === "string" ? record.dreaminaProfile.trim() : "";
  const dreaminaProfile =
    rawProfile.length > 0 && DREAMINA_PROFILE_PATTERN.test(rawProfile)
      ? rawProfile
      : DEFAULT_DREAMINA_PROFILE;
  const libtvAllowInsecureLocalHttp =
    typeof record.libtvAllowInsecureLocalHttp === "boolean"
      ? record.libtvAllowInsecureLocalHttp
      : DEFAULT_GENERATION_EXTENSION.libtvAllowInsecureLocalHttp;

  const rawAccountUrl = typeof record.libtvAccountBaseUrl === "string" ? record.libtvAccountBaseUrl.trim() : "";
  const validAccount =
    rawAccountUrl.length > 0
      ? validateLibTvEndpointUrl(rawAccountUrl, { allowInsecureLocalHttp: libtvAllowInsecureLocalHttp })
      : null;
  const libtvAccountBaseUrl =
    validAccount !== null && validAccount.ok ? validAccount.normalized : DEFAULT_LIBTV_ACCOUNT_BASE_URL;

  const rawCanvasUrl = typeof record.libtvCanvasBaseUrl === "string" ? record.libtvCanvasBaseUrl.trim() : "";
  const validCanvas =
    rawCanvasUrl.length > 0
      ? validateLibTvEndpointUrl(rawCanvasUrl, { allowInsecureLocalHttp: libtvAllowInsecureLocalHttp })
      : null;
  const libtvCanvasBaseUrl =
    validCanvas !== null && validCanvas.ok ? validCanvas.normalized : DEFAULT_LIBTV_CANVAS_BASE_URL;

  const libtvCanvasId = normalizeOptionalPath(record.libtvCanvasId, libtvCanvasIdSchema);

  return {
    enabled,
    provider,
    dreaminaCliPath,
    dreaminaProfile,
    libtvAccountBaseUrl,
    libtvCanvasBaseUrl,
    libtvCanvasId,
    libtvAllowInsecureLocalHttp,
  };
}

function extractLibTvSecretStrings(creds: LibTvStoredCredentials | null): string[] {
  const values = new Set<string>();
  if (creds) {
    if (creds.usertoken) values.add(creds.usertoken);
    if (creds.useruuid) values.add(creds.useruuid);
    if (creds.webid) values.add(creds.webid);
    if (creds.accessKey) values.add(creds.accessKey);
    if (creds.secretKey) values.add(creds.secretKey);
  }
  return [...values].filter((item) => item.trim().length > 0);
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 创建本机设置运行时（构造时同步读盘一次；之后按需 load 重读并异步预热密文槽）。 */
export function createSettingsRuntime(options: SettingsRuntimeOptions = {}): SettingsRuntime {
  const env = options.env ?? process.env;
  const resolvedDirectory = options.directory === undefined ? resolveSettingsDirectory(env) : options.directory;
  const directory = resolvedDirectory ?? "";
  const persistent = directory.length > 0;
  const secretCodec =
    options.secretCodec ??
    createUnavailableSecretCodec(
      "当前运行方式没有可用的安全存储（未接入系统密钥环）。为避免明文泄露，系统拒绝保存 LibTV 凭据。",
    );
  const now = options.now ?? (() => Date.now());

  const initialRead = readState();
  let state: StoredSettings = initialRead.state;
  let notes: string[] = initialRead.notes;
  let opTail: Promise<unknown> = Promise.resolve();
  let secretGeneration = 0;

  function enqueueSettingsOp<T>(operation: () => Promise<T>): Promise<T> {
    const next = opTail.then(operation, operation);
    opTail = next.catch(() => undefined);
    return next;
  }

  /** LibTV 已解密凭据仅驻留进程内存，绝不落盘明文、绝不进 AppSettingsView。 */
  let libtvSecretState: {
    blobSha256: string | null;
    credentials: LibTvStoredCredentials | null;
    error: { code: string; message: string } | null;
  } = { blobSha256: null, credentials: null, error: null };

  function settingsFilePath(): string {
    return path.join(directory, SETTINGS_FILE_NAME);
  }

  function libtvSecretsDirPath(): string {
    return path.join(directory, SECRETS_DIR_NAME);
  }

  function libtvSecretFilePath(): string {
    return path.join(libtvSecretsDirPath(), LIBTV_SECRET_FILE_NAME);
  }

  function hasLibTvSecretFile(): boolean {
    return persistent && existsSync(libtvSecretFilePath());
  }

  function updateLibTvSecretCache(
    nextBlobSha256: string | null,
    nextCreds: LibTvStoredCredentials | null,
    nextError: { code: string; message: string } | null,
  ): void {
    const prevStrings = extractLibTvSecretStrings(libtvSecretState.credentials);
    const nextStrings = new Set(extractLibTvSecretStrings(nextCreds));
    for (const secret of nextStrings) {
      registerRedactedSecret(secret);
    }
    for (const oldSecret of prevStrings) {
      if (!nextStrings.has(oldSecret)) {
        unregisterRedactedSecret(oldSecret);
      }
    }
    libtvSecretState = {
      blobSha256: nextBlobSha256,
      credentials: nextCreds,
      error: nextError,
    };
  }

  function tryDecryptLibTvSyncOnBoot(): void {
    if (!hasLibTvSecretFile()) return;
    if (!secretCodec.isAvailable()) return;
    // 远程代管 codec（service-child，带 probeAvailability）仅支持异步加解密，等待 load() 异步预热。
    if (typeof secretCodec.probeAvailability === "function") return;
    try {
      const blob = readFileSync(libtvSecretFilePath());
      const blobSha256 = sha256Hex(blob);
      const plain = secretCodec.decrypt(blob);
      const parsed = parseLibTvStoredCredentialsBlob(plain);
      if (parsed === null) {
        updateLibTvSecretCache(null, null, {
          code: "libtv-credentials-corrupt",
          message: "已保存的 LibTV 凭据内容格式异常，请重新保存。",
        });
      } else {
        updateLibTvSecretCache(blobSha256, parsed, null);
      }
    } catch (error: unknown) {
      if (error instanceof Error && error.message.includes("仅支持异步加解密")) {
        return;
      }
      updateLibTvSecretCache(null, null, {
        code: "secret-decrypt-failed",
        message: "已保存的 LibTV 凭据无法解密（可能是系统密钥环变更或密文损坏），请重新保存。",
      });
    }
  }

  async function loadLibTvSecretAsync(): Promise<void> {
    if (!persistent) return;
    const expectedGeneration = ++secretGeneration;
    if (!hasLibTvSecretFile()) {
      if (secretGeneration === expectedGeneration) {
        updateLibTvSecretCache(null, null, null);
      }
      return;
    }
    let blob: Buffer;
    try {
      blob = await readFile(libtvSecretFilePath());
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        if (secretGeneration === expectedGeneration) {
          updateLibTvSecretCache(null, null, null);
        }
        return;
      }
      // 读取暂态 I/O 异常时不清空内存中已解密生效的凭据与脱敏黑名单。
      if (secretGeneration === expectedGeneration && libtvSecretState.credentials === null) {
        updateLibTvSecretCache(null, null, {
          code: "secret-decrypt-failed",
          message: "已保存的 LibTV 凭据无法读取，请检查应用数据目录权限后重试。",
        });
      }
      return;
    }
    if (secretGeneration !== expectedGeneration) return;
    const blobSha256 = sha256Hex(blob);
    // 密文内容未变化且内存中已有可用凭据时跳过重复解密，避免每次 GET /api/settings 频繁触发跨进程代理。
    if (
      libtvSecretState.credentials !== null
      && libtvSecretState.blobSha256 === blobSha256
      && libtvSecretState.error === null
    ) {
      return;
    }
    if (!secretCodec.isAvailable() && secretCodec.probeAvailability) {
      await secretCodec.probeAvailability().catch(() => false);
      if (secretGeneration !== expectedGeneration) return;
    }
    if (!secretCodec.isAvailable()) {
      if (secretGeneration === expectedGeneration) {
        if (libtvSecretState.credentials !== null && libtvSecretState.blobSha256 === blobSha256) {
          // 代理暂态不可用且密文未变化：保留当前可用内存凭据与脱敏黑名单，不误清。
          return;
        }
        updateLibTvSecretCache(null, null, {
          code: "secret-storage-unavailable",
          message: secretCodec.unavailableReason() ?? "安全存储当前不可用，无法解密已保存的 LibTV 凭据。",
        });
      }
      return;
    }
    try {
      const plain = secretCodec.decryptAsync ? await secretCodec.decryptAsync(blob) : secretCodec.decrypt(blob);
      if (secretGeneration !== expectedGeneration) return;
      const parsed = parseLibTvStoredCredentialsBlob(plain);
      if (parsed === null) {
        updateLibTvSecretCache(null, null, {
          code: "libtv-credentials-corrupt",
          message: "已保存的 LibTV 凭据内容格式异常，请重新保存。",
        });
        return;
      }
      updateLibTvSecretCache(blobSha256, parsed, null);
    } catch {
      if (secretGeneration === expectedGeneration) {
        if (libtvSecretState.credentials !== null && libtvSecretState.blobSha256 === blobSha256) {
          return;
        }
        updateLibTvSecretCache(null, null, {
          code: "secret-decrypt-failed",
          message: "已保存的 LibTV 凭据无法解密（可能是系统密钥环变更或密文损坏），请重新保存。",
        });
      }
    }
  }

  tryDecryptLibTvSyncOnBoot();

  function commit(next: StoredSettings): boolean {
    next.updatedAt = new Date(now()).toISOString();
    if (persistent) {
      try {
        writeFileAtomic(directory, SETTINGS_FILE_NAME, `${JSON.stringify(next, null, 2)}\n`);
      } catch {
        return false;
      }
    }
    state = next;
    notes = [];
    return true;
  }

  function backupCorruptSettingsFile(): boolean {
    if (!persistent) return true;
    const file = settingsFilePath();
    if (!existsSync(file)) return true;
    try {
      const rawBytes = readFileSync(file);
      const backupName = `${SETTINGS_FILE_NAME}.corrupt-${now()}.bak`;
      writeFileAtomic(directory, backupName, rawBytes);
      return true;
    } catch {
      return false;
    }
  }

  function readState(): { state: StoredSettings; notes: string[]; corrupt: boolean; exists: boolean } {
    if (!persistent) return { state: defaultSettings(), notes: [], corrupt: false, exists: false };
    const file = settingsFilePath();
    let rawText: string;
    try {
      const st = statSync(file);
      if (st.isDirectory()) {
        return { state: defaultSettings(), notes: [], corrupt: false, exists: true };
      }
      rawText = readFileSync(file, "utf8");
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return { state: defaultSettings(), notes: [], corrupt: false, exists: false };
      }
      if (code === "EISDIR") {
        return { state: defaultSettings(), notes: [], corrupt: false, exists: true };
      }
      return {
        state: defaultSettings(),
        notes: ["本机设置文件无法读取，已只读回落到默认值；请检查权限或显式确认重置后再保存。"],
        corrupt: true,
        exists: true,
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawText) as unknown;
    } catch {
      return {
        state: defaultSettings(),
        notes: ["本机设置文件无法解析（可能已损坏），已只读回落到默认值；普通保存已拦截，请先确认重置（自动备份原文件）后再保存。"],
        corrupt: true,
        exists: true,
      };
    }
    const parsed = storedSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        state: defaultSettings(),
        notes: ["本机设置文件内容不合法，已只读回落到默认值；普通保存已拦截，请先确认重置（自动备份原文件）后再保存。"],
        corrupt: true,
        exists: true,
      };
    }
    const data = parsed.data;
    return {
      state: {
        version: 5,
        writeMode: data.writeMode ?? null,
        themeMode: data.themeMode ?? "dark",
        localeMode: data.localeMode ?? "system",
        externalFfmpegPath: normalizeOptionalPath(data.externalFfmpegPath, externalFfmpegPathSchema),
        defaultWorkspaceDir: normalizeOptionalPath(data.defaultWorkspaceDir, defaultWorkspaceDirSchema),
        generationExtension: normalizeStoredGenerationExtension(data.generationExtension, {
          allowNodeStubScripts: options.allowNodeStubScripts,
        }),
        updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
      },
      notes: [],
      corrupt: false,
      exists: true,
    };
  }

  function writeMode(): WriteMode {
    return state.writeMode ?? resolveWriteMode(env);
  }

  function writeModeInfo(): ReturnType<SettingsRuntime["writeModeInfo"]> {
    if (state.writeMode !== null) {
      const raw = env[WRITE_MODE_ENV_VAR];
      return {
        value: state.writeMode,
        source: "settings",
        envVar: WRITE_MODE_ENV_VAR,
        envValue: typeof raw === "string" && raw.length > 0 ? raw : null,
      };
    }
    const info = resolveWriteModeInfo(env);
    return { value: info.mode, source: info.source, envVar: info.envVar, envValue: info.envValue ?? null };
  }

  function generationExtension(): GenerationExtensionSettings {
    const ext = state.generationExtension;
    const configured =
      libtvSecretState.credentials !== null || (hasLibTvSecretFile() && libtvSecretState.error === null);
    return {
      enabled: ext.enabled,
      provider: ext.provider,
      dreaminaCliPath: ext.dreaminaCliPath,
      dreaminaProfile: ext.dreaminaProfile,
      libtvAccountBaseUrl: ext.libtvAccountBaseUrl,
      libtvCanvasBaseUrl: ext.libtvCanvasBaseUrl,
      libtvCanvasId: ext.libtvCanvasId,
      libtvAllowInsecureLocalHttp: ext.libtvAllowInsecureLocalHttp,
      libtvCredentialsConfigured: configured,
    };
  }

  function generationPlatformConfig(): GenerationPlatformConfig {
    const ext = state.generationExtension;
    return {
      activePlatform: ext.enabled ? ext.provider : "mock",
      accountBaseUrl: ext.libtvAccountBaseUrl,
      canvasBaseUrl: ext.libtvCanvasBaseUrl,
      canvasId: ext.libtvCanvasId,
      allowInsecureLocalHttp: ext.libtvAllowInsecureLocalHttp,
    };
  }

  function buildView(): AppSettingsView {
    const modeInfo = writeModeInfo();
    const viewNotes = [...notes];
    if (!persistent) {
      viewNotes.push("当前设置未落盘：只在本次运行有效，重新启动应用后回到默认值。");
    }
    if (state.writeMode !== null && typeof env[WRITE_MODE_ENV_VAR] === "string" && env[WRITE_MODE_ENV_VAR]!.length > 0) {
      viewNotes.push(`环境变量 ${WRITE_MODE_ENV_VAR} 已设置，但设置页保存的写入档位优先。`);
    }
    const writeModeNote =
      modeInfo.source === "settings"
        ? modeInfo.value === "direct"
          ? "来自设置页（直接写）：授权后的结构与文件修改直接落盘。"
          : modeInfo.value === "readonly"
            ? "来自设置页（只读）：禁止一切写入、提交提案和导出修改，仅可浏览分析。"
            : "来自设置页（确认后写）：文件修改须经审核确认后再应用。"
        : modeInfo.source === "env"
          ? `来自环境变量 ${WRITE_MODE_ENV_VAR}：在设置页保存后由设置值接管。`
          : "来自默认值（确认后写）：文件写入必须经提案确认。";
    return {
      writeMode: {
        value: modeInfo.value,
        source: modeInfo.source,
        envVar: modeInfo.envVar,
        envValue: modeInfo.envValue,
        note: writeModeNote,
      },
      themeMode: state.themeMode,
      localeMode: state.localeMode,
      externalFfmpegPath: state.externalFfmpegPath,
      defaultWorkspaceDir: state.defaultWorkspaceDir,
      generationExtension: generationExtension(),
      savedAt: state.updatedAt,
      storage: { persistent },
      notes: viewNotes,
    };
  }

  return {
    get directory() {
      return directory;
    },
    get persistent() {
      return persistent;
    },
    async load(): Promise<AppSettingsView> {
      return enqueueSettingsOp(async () => {
        const loaded = readState();
        state = loaded.state;
        notes = loaded.notes;
        await loadLibTvSecretAsync();
        return buildView();
      });
    },
    async save(input: AppSettingsSaveInput, saveOptions?: { resetCorrupt?: boolean }): Promise<SaveSettingsResult> {
      const parsed = saveSchema.safeParse(input);
      if (!parsed.success) {
        return {
          ok: false,
          code: "settings-invalid",
          message: `设置不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`,
        };
      }
      const { resetCorrupt: bodyResetCorrupt, ...patch } = parsed.data;
      const allowCorruptReset = saveOptions?.resetCorrupt === true || bodyResetCorrupt === true;

      return enqueueSettingsOp(async () => {
        let baseState = state;
        if (persistent) {
          const disk = readState();
          if (disk.corrupt) {
            state = disk.state;
            notes = disk.notes;
            if (!allowCorruptReset) {
              return {
                ok: false,
                code: "settings-corrupt",
                message: "本机设置文件已损坏，已阻止静默覆盖以防丢失原配置；请确认重置（将自动备份原文件）后再保存。",
              };
            }
            if (!backupCorruptSettingsFile()) {
              return {
                ok: false,
                code: "settings-save-failed",
                message: "无法为损坏的设置文件创建备份，已中止覆盖写入。",
              };
            }
            baseState = defaultSettings();
          } else if (disk.exists && existsSync(settingsFilePath())) {
            try {
              if (!statSync(settingsFilePath()).isDirectory()) {
                baseState = disk.state;
              }
            } catch {
              baseState = disk.state;
            }
          }
        }

        const next: StoredSettings = {
          ...baseState,
          generationExtension: { ...baseState.generationExtension },
        };
        if (patch.writeMode !== undefined) next.writeMode = patch.writeMode;
        if (patch.themeMode !== undefined) next.themeMode = patch.themeMode;
        if (patch.localeMode !== undefined) next.localeMode = patch.localeMode;
        if (patch.externalFfmpegPath !== undefined) {
          next.externalFfmpegPath =
            patch.externalFfmpegPath === null || patch.externalFfmpegPath.length === 0
              ? null
              : patch.externalFfmpegPath;
        }
        if (patch.defaultWorkspaceDir !== undefined) {
          next.defaultWorkspaceDir =
            patch.defaultWorkspaceDir === null || patch.defaultWorkspaceDir.length === 0
              ? null
              : patch.defaultWorkspaceDir;
        }
        if (patch.generationExtension !== undefined) {
          const extPatch = patch.generationExtension;
          const nextExt = next.generationExtension;
          if (extPatch.enabled !== undefined) nextExt.enabled = extPatch.enabled;
          if (extPatch.provider !== undefined) nextExt.provider = extPatch.provider;
          if (extPatch.dreaminaCliPath !== undefined) {
            if (extPatch.dreaminaCliPath === null || extPatch.dreaminaCliPath.length === 0) {
              nextExt.dreaminaCliPath = null;
            } else {
              const cliCheck = validateDreaminaCliPathSyntax(extPatch.dreaminaCliPath, {
                allowNodeStubScripts: options.allowNodeStubScripts,
              });
              if (!cliCheck.ok) {
                return {
                  ok: false,
                  code: "settings-invalid",
                  message: `设置不合法：${cliCheck.message ?? "即梦 CLI 路径不合法"}`,
                };
              }
              nextExt.dreaminaCliPath = extPatch.dreaminaCliPath;
            }
          }
          if (extPatch.dreaminaProfile !== undefined) {
            nextExt.dreaminaProfile =
              extPatch.dreaminaProfile === null || extPatch.dreaminaProfile.length === 0
                ? DEFAULT_DREAMINA_PROFILE
                : extPatch.dreaminaProfile;
          }
          if (extPatch.libtvAllowInsecureLocalHttp !== undefined) {
            nextExt.libtvAllowInsecureLocalHttp = extPatch.libtvAllowInsecureLocalHttp;
          }
          if (extPatch.libtvAccountBaseUrl !== undefined) {
            nextExt.libtvAccountBaseUrl =
              extPatch.libtvAccountBaseUrl === null || extPatch.libtvAccountBaseUrl.length === 0
                ? DEFAULT_LIBTV_ACCOUNT_BASE_URL
                : extPatch.libtvAccountBaseUrl;
          }
          if (extPatch.libtvCanvasBaseUrl !== undefined) {
            nextExt.libtvCanvasBaseUrl =
              extPatch.libtvCanvasBaseUrl === null || extPatch.libtvCanvasBaseUrl.length === 0
                ? DEFAULT_LIBTV_CANVAS_BASE_URL
                : extPatch.libtvCanvasBaseUrl;
          }
          if (extPatch.libtvCanvasId !== undefined) {
            nextExt.libtvCanvasId =
              extPatch.libtvCanvasId === null || extPatch.libtvCanvasId.length === 0
                ? null
                : extPatch.libtvCanvasId;
          }

          const accountValidation = validateLibTvEndpointUrl(nextExt.libtvAccountBaseUrl, {
            allowInsecureLocalHttp: nextExt.libtvAllowInsecureLocalHttp,
          });
          if (!accountValidation.ok) {
            return {
              ok: false,
              code: "settings-invalid",
              message: `LibTV 账号接口地址不合法：${accountValidation.message}`,
            };
          }
          const canvasValidation = validateLibTvEndpointUrl(nextExt.libtvCanvasBaseUrl, {
            allowInsecureLocalHttp: nextExt.libtvAllowInsecureLocalHttp,
          });
          if (!canvasValidation.ok) {
            return {
              ok: false,
              code: "settings-invalid",
              message: `LibTV 画布接口地址不合法：${canvasValidation.message}`,
            };
          }
          nextExt.libtvAccountBaseUrl = accountValidation.normalized;
          nextExt.libtvCanvasBaseUrl = canvasValidation.normalized;
        }

        if (!commit(next)) {
          return {
            ok: false,
            code: "settings-save-failed",
            message: "设置没能写入本机文件。请检查应用数据目录的写入权限后重试；本次改动未保存。",
          };
        }
        return { ok: true, view: buildView() };
      });
    },
    writeMode,
    writeModeInfo,
    themeMode: () => state.themeMode,
    localeMode: () => state.localeMode,
    externalFfmpegPath: () => state.externalFfmpegPath,
    defaultWorkspaceDir: () => state.defaultWorkspaceDir,
    generationExtension,
    async saveLibTvCredentials(input: LibTvCredentialInput): Promise<LibTvCredentialMutationResult> {
      return enqueueSettingsOp(async () => {
        const normalized = normalizeLibTvCredentialsInput(input);
        if (normalized === null) {
          return {
            ok: false,
            code: "libtv-credentials-invalid",
            message: "请填写有效的登录令牌（usertoken），或同时填写 accessKey 与 secretKey。",
          };
        }
        if (!secretCodec.isAvailable() && secretCodec.probeAvailability) {
          await secretCodec.probeAvailability().catch(() => false);
        }
        if (!secretCodec.isAvailable()) {
          return {
            ok: false,
            code: "secret-storage-unavailable",
            message: secretCodec.unavailableReason() ?? "安全存储不可用，系统拒绝以明文保存 LibTV 凭据。",
          };
        }
        const payload = JSON.stringify(normalized);
        if (payload.length > MAX_LIBTV_CREDENTIALS_PAYLOAD_LENGTH) {
          return {
            ok: false,
            code: "libtv-credentials-invalid",
            message: `LibTV 凭据总长度超出上限（最多 ${MAX_LIBTV_CREDENTIALS_PAYLOAD_LENGTH} 个字符），请精简后重试。`,
          };
        }
        try {
          const encrypted = secretCodec.encryptAsync
            ? await secretCodec.encryptAsync(payload)
            : secretCodec.encrypt(payload);
          const encryptedSha256 = sha256Hex(encrypted);
          if (persistent) {
            writeFileAtomic(libtvSecretsDirPath(), LIBTV_SECRET_FILE_NAME, encrypted, 0o600, 0o700);
          }
          secretGeneration += 1;
          updateLibTvSecretCache(encryptedSha256, normalized, null);
          return { ok: true, configured: true, view: buildView() };
        } catch {
          return {
            ok: false,
            code: "secret-save-failed",
            message: "LibTV 凭据加密或写入失败，请检查系统安全存储及应用数据目录权限后重试。",
          };
        }
      });
    },
    async clearLibTvCredentials(): Promise<LibTvCredentialMutationResult> {
      return enqueueSettingsOp(async () => {
        if (persistent) {
          try {
            rmSync(libtvSecretFilePath(), { force: true });
          } catch {
            return {
              ok: false,
              code: "secret-clear-failed",
              message: "无法删除已保存的 LibTV 凭据文件，请检查应用数据目录权限。",
            };
          }
        }
        secretGeneration += 1;
        updateLibTvSecretCache(null, null, null);
        return { ok: true, configured: false, view: buildView() };
      });
    },
    // 内部任务管理器读取方法
    aiAutoGenerate: () => false,
    aiAutoGenerateLimits: () => ({ ...DEFAULT_AI_AUTO_GENERATE_LIMITS }),
    generationConcurrency: () => CONCURRENCY_DEFAULT,
    generationPlatformConfig,
    generationPlatformCredential: () => ({
      platform: "libtv",
      credentials: libtvSecretState.credentials ? { ...libtvSecretState.credentials } : null,
      error: libtvSecretState.error ? { ...libtvSecretState.error } : null,
    }),
  };
}

export { LIBTV_SECRET_SLOT };
