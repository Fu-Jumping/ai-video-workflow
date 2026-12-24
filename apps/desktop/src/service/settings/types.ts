// V6 精简设置能力 —— 本机应用级设置的类型与公开视图。
// 边界：设置只存本机应用数据目录，绝不写入创作项目。
import { LOCALE_MODES, type LocaleMode } from "../../shared/i18n/locales.js";
import type { WriteMode } from "./write-mode.js";

/** 应用数据目录覆盖变量（缺省按平台落到 %APPDATA%/cranefilm-desktop/settings 等；测试与子进程共用）。 */
export const SETTINGS_DIR_ENV_VAR = "AVW_DESKTOP_APP_DATA_DIR";

export const THEME_MODES = ["dark", "light", "system"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export { LOCALE_MODES, type LocaleMode };

/** 单项生效来源：设置页保存值 / 环境变量 / 内置默认。 */
export type SettingSource = "settings" | "env" | "default";

/** 只读视图（GET /api/settings 的返回体）。 */
export interface AppSettingsView {
  writeMode: {
    value: WriteMode;
    source: SettingSource;
    envVar: string;
    envValue: string | null;
    /** 界面用一句白话说明当前来源与生效方式。 */
    note: string;
  };
  themeMode: ThemeMode;
  localeMode: LocaleMode;
  externalFfmpegPath: string | null;
  defaultWorkspaceDir: string | null;
  /** V6-M5 可选生成扩展设置（默认关闭；绝不回传任何明文密钥/token）。 */
  generationExtension: GenerationExtensionSettings;
  /** 上次保存时间（ISO）；从未保存为 null。 */
  savedAt: string | null;
  /**
   * 是否落盘（技术明细，界面折叠展示）。
   * 注意：不向渲染层暴露本机设置目录的绝对路径——只需知道「是否保存在本机」。
   */
  storage: { persistent: boolean };
  /** 配置损坏、环境变量覆盖等如实说明。 */
  notes: string[];
}

/** PUT /api/settings 的入参（严格校验，未知字段拒绝）。 */
export interface AppSettingsSaveInput {
  writeMode?: WriteMode;
  themeMode?: ThemeMode;
  localeMode?: LocaleMode;
  externalFfmpegPath?: string | null;
  defaultWorkspaceDir?: string | null;
  generationExtension?: GenerationExtensionSettingsSaveInput;
}

export type SaveSettingsResult =
  | { ok: true; view: AppSettingsView }
  | { ok: false; code: string; message: string };

export type LibTvCredentialMutationResult =
  | { ok: true; configured: boolean; view: AppSettingsView }
  | { ok: false; code: string; message: string };

/** 运行时可读的有效设置（会话/导出/界面共用同一份）。 */
export interface SettingsRuntime {
  /** 设置目录；内存模式为空字符串。 */
  readonly directory: string;
  /** 是否落盘（false = 仅本进程内存，应用重启即丢）。 */
  readonly persistent: boolean;
  /** 重新读盘并返回视图（配置损坏时回落默认值并给出 notes）。 */
  load(): Promise<AppSettingsView>;
  save(input: AppSettingsSaveInput): Promise<SaveSettingsResult>;
  /** 当前生效写入档位（设置优先，其次环境变量，最后审批档）。 */
  writeMode(): WriteMode;
  /** 写入档位与来源（兼容既有 GET /api/settings/write-mode 形状）。 */
  writeModeInfo(): { value: WriteMode; source: SettingSource; envVar: string; envValue: string | null };
  /** 应用外框主题模式（默认 dark）。 */
  themeMode(): ThemeMode;
  /** 应用界面语言模式（默认 system，跟随系统语言）。 */
  localeMode(): LocaleMode;
  /** 用户在设置中指认的外部 FFmpeg 可执行路径（null 表示使用随包内置或环境变量）。 */
  externalFfmpegPath(): string | null;
  /** 默认工作区目录（用于新建/打开项目快捷入口；null 表示未配置）。 */
  defaultWorkspaceDir(): string | null;
  /** V6-M5 生成扩展只读配置快照（绝不含明文凭据）。 */
  generationExtension(): GenerationExtensionSettings;
  /** 通过安全存储加密保存 LibTV 凭据至 LIBTV_SECRET_SLOT（绝不写明文进 settings.json）。 */
  saveLibTvCredentials(input: LibTvCredentialInput): Promise<LibTvCredentialMutationResult>;
  /** 清除已加密保存的 LibTV 凭据。 */
  clearLibTvCredentials(): Promise<LibTvCredentialMutationResult>;
  // ---- 以下为供内部 TaskManager / V6-M5 平台适配读取的只读槽位 ----
  aiAutoGenerate(): boolean;
  aiAutoGenerateLimits(): AiAutoGenerateLimits;
  generationConcurrency(): number;
  generationPlatformConfig(): GenerationPlatformConfig;
  generationPlatformCredential(platform?: "libtv"): {
    platform: "libtv";
    credentials: LibTvStoredCredentials | null;
    error: { code: string; message: string } | null;
  };
}

/* ---------- 生成扩展与平台类型/常量 ---------- */

/** 生成并发上限的合法区间（1-6，缺省 2）。 */
export const CONCURRENCY_MIN = 1;
export const CONCURRENCY_MAX = 6;
/** 未设置时的缺省并发。 */
export const CONCURRENCY_DEFAULT = 2;

export const GENERATION_PLATFORM_IDS = ["mock", "libtv", "dreamina"] as const;
export type GenerationPlatformId = (typeof GENERATION_PLATFORM_IDS)[number];

export const DEFAULT_DREAMINA_PROFILE = "default";
export const DEFAULT_LIBTV_ACCOUNT_BASE_URL = "https://api2.liblib.art";
export const DEFAULT_LIBTV_CANVAS_BASE_URL = "https://api.liblib.tv";
export const LIBTV_SECRET_SLOT = "generation-platform:libtv" as const;

export interface GenerationExtensionSettings {
  enabled: boolean;
  provider: GenerationPlatformId;
  dreaminaCliPath: string | null;
  dreaminaProfile: string;
  libtvAccountBaseUrl: string;
  libtvCanvasBaseUrl: string;
  libtvCanvasId: string | null;
  libtvAllowInsecureLocalHttp: boolean;
  libtvCredentialsConfigured: boolean;
}

export interface GenerationExtensionSettingsSaveInput {
  enabled?: boolean;
  provider?: GenerationPlatformId;
  dreaminaCliPath?: string | null;
  dreaminaProfile?: string | null;
  libtvAccountBaseUrl?: string | null;
  libtvCanvasBaseUrl?: string | null;
  libtvCanvasId?: string | null;
  libtvAllowInsecureLocalHttp?: boolean;
}

export interface LibTvStoredCredentials {
  usertoken: string;
  useruuid?: string;
  webid?: string;
  activeAccountId?: number;
  accessKey?: string;
  secretKey?: string;
}

export interface LibTvCredentialInput {
  platform?: "libtv";
  usertoken?: string;
  token?: string;
  useruuid?: string;
  webid?: string;
  activeAccountId?: number | string | null;
  accessKey?: string;
  secretKey?: string;
}

export interface GenerationPlatformConfig {
  activePlatform: GenerationPlatformId;
  accountBaseUrl: string;
  canvasBaseUrl: string;
  canvasId: string | null;
  allowInsecureLocalHttp: boolean;
}

export type TestConnectionErrorCategory =
  | "auth"
  | "billing"
  | "endpoint"
  | "model"
  | "rate-limit"
  | "server"
  | "timeout"
  | "network";

export interface LibTvConnectionTestInput {
  platform?: "libtv";
  accountBaseUrl?: string | null;
  canvasBaseUrl?: string | null;
  canvasId?: string | null;
  allowInsecureLocalHttp?: boolean;
  usertoken?: string | null;
  token?: string | null;
  useruuid?: string | null;
  webid?: string | null;
  activeAccountId?: number | string | null;
  accessKey?: string | null;
  secretKey?: string | null;
}

export interface LibTvConnectionTestResult {
  ok: boolean;
  code?: string;
  category?: TestConnectionErrorCategory;
  message: string;
  status?: number;
  accountsCount?: number;
  projectsCount?: number;
  accountLabel?: string;
}

export interface AiAutoGenerateLimits {
  imageMaxItems: number;
  imageMaxCredits: number;
  videoMaxItems: number;
  videoMaxCredits: number;
  confirmVideoAlways: boolean;
}

export const DEFAULT_AI_AUTO_GENERATE_LIMITS: AiAutoGenerateLimits = {
  imageMaxItems: 12,
  imageMaxCredits: 1000,
  videoMaxItems: 2,
  videoMaxCredits: 3000,
  confirmVideoAlways: false,
};
