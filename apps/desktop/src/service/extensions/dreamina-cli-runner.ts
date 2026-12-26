// 即梦（Dreamina Canvas）官方 CLI 安全调用器：
// - 严格使用 node:child_process spawn 参数数组（shell: false），绝不拼接 shell 命令；
// - 解析顺序：设置页配置的 dreaminaCliPath → 环境变量 AVW_DREAMINA_CLI_PATH → PATH 中的 dreamina-canvas（绝不硬编码本机个人路径）；
// - 完整支持 dreamina-canvas v1.5.4 命令集与 JSON schema v2 退出码（0 / 1 / 2 / 10 / 11 / 13 / 20）；
// - creditToken 等短期确认材料仅在调用期驻留内存并登记临时脱敏租约，绝不落盘、绝不写日志。
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { acquireTemporaryRedactedSecret, redactSecrets } from "../log/secret-redactor.js";

export const DREAMINA_CLI_PATH_ENV_VAR = "AVW_DREAMINA_CLI_PATH";
export const DREAMINA_CLI_DEFAULT_COMMAND = "dreamina-canvas";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const PROFILE_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/u;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 800;
const MAX_DIAGNOSTIC_DETAIL_CHARS = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 180_000;
const DEFAULT_KILL_GRACE_MS = 2000;
const FORCE_SETTLE_AFTER_KILL_MS = 500;

const SAFE_CHILD_ENV_KEYS = new Set([
  "path",
  "pathext",
  "systemroot",
  "windir",
  "comspec",
  "systemdrive",
  "temp",
  "tmp",
  "tmpdir",
  "home",
  "userprofile",
  "homedrive",
  "homepath",
  "appdata",
  "localappdata",
  "programdata",
  "programfiles",
  "programfiles(x86)",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "lang",
  "lc_all",
  "lc_ctype",
  "tz",
  "term",
  "no_color",
  "force_color",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ssl_cert_file",
  "ssl_cert_dir",
  "node_extra_ca_certs",
  "xdg_config_home",
  "xdg_data_home",
  "xdg_cache_home",
  "xdg_state_home",
]);

export function buildSafeChildEnv(
  sourceEnv: NodeJS.ProcessEnv,
  options: { isNodeScript?: boolean; allowElectronRunAsNode?: boolean } = {},
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (SAFE_CHILD_ENV_KEYS.has(key.toLowerCase())) {
      safeEnv[key] = value;
    }
  }
  if (options.isNodeScript && options.allowElectronRunAsNode === true && Boolean(process.versions.electron)) {
    safeEnv.ELECTRON_RUN_AS_NODE = "1";
  }
  return safeEnv;
}

export type DreaminaExitKind =
  | "ok"
  | "error"
  | "invalid-input"
  | "credit-confirmation-required"
  | "auth-required"
  | "policy-denied"
  | "incomplete"
  | "spawn-error";

export type DreaminaGenerationMode = "t2i" | "i2i" | "t2v" | "first_last_frame" | "m2v";

export interface DreaminaCliErrorInfo {
  code?: number;
  message?: string;
  reason?: string;
  resourceId?: string;
  projectId?: string;
  localStorage?: Record<string, unknown>;
  clientUpgrade?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DreaminaCliDiagnostic {
  detail: string;
  suggestion?: string;
  [key: string]: unknown;
}

export interface DreaminaCreditConfirmationInfo {
  reason?: string;
  minimumCreditCeiling?: number;
  estimatedCredits?: number;
  creditUnit?: string;
  [key: string]: unknown;
}

export interface DreaminaCliEnvelope<T = Record<string, unknown>> {
  schemaVersion?: string;
  ok?: boolean;
  data?: T;
  error?: DreaminaCliErrorInfo;
  diagnostics?: DreaminaCliDiagnostic[];
  creditConfirmation?: DreaminaCreditConfirmationInfo;
  partialData?: Record<string, unknown>;
  meta?: {
    requestId?: string;
    updateRecommendation?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface DreaminaCliExecutionResult<T = Record<string, unknown>> {
  ok: boolean;
  exitCode: number | null;
  exitKind: DreaminaExitKind;
  envelope: DreaminaCliEnvelope<T> | null;
  data: T | null;
  errorCode?: number | string;
  errorReason?: string;
  errorMessage?: string;
  diagnostics: DreaminaCliDiagnostic[];
  creditConfirmation?: DreaminaCreditConfirmationInfo;
  partialData?: Record<string, unknown>;
  requestId?: string;
  timedOut?: boolean;
}

export type DreaminaExecutableResolution =
  | {
      ok: true;
      command: string;
      prefixArgs: string[];
      displayPath: string;
      source: "settings" | "env" | "path";
      isNodeScript?: boolean;
    }
  | {
      ok: false;
      code: "dreamina-cli-path-invalid" | "dreamina-cli-not-found";
      message: string;
    };

export interface DreaminaCliRunnerOptions {
  getCliPath?: () => string | null | undefined;
  getProfile?: () => string | null | undefined;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  killGraceMs?: number;
  allowNodeStubScripts?: boolean;
}

export interface DreaminaNodeDraftInput {
  mediaType: "image" | "video";
  projectId: string;
  mode: DreaminaGenerationMode;
  model?: string;
  ratio?: string;
  resolution?: string;
  duration?: number;
  count?: number;
  prompt: string;
  title?: string;
  refs?: readonly string[];
  signal?: AbortSignal;
}

export interface DreaminaNodeImportInput {
  mediaType: "image" | "video";
  projectId: string;
  resourceId: string;
  importKind?: "local_upload" | "external_generated";
  title?: string;
  submitId?: string;
  signal?: AbortSignal;
}

export interface DreaminaCliRunner {
  resolveExecutable(): DreaminaExecutableResolution;
  runRaw<T = Record<string, unknown>>(
    args: readonly string[],
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      redactValues?: readonly (string | undefined)[];
      includeProfile?: boolean;
      killGraceMs?: number;
    },
  ): Promise<DreaminaCliExecutionResult<T>>;
  version(signal?: AbortSignal): Promise<DreaminaCliExecutionResult>;
  authAccount(signal?: AbortSignal): Promise<DreaminaCliExecutionResult>;
  authLogin(options?: { noBrowser?: boolean; signal?: AbortSignal }): Promise<DreaminaCliExecutionResult>;
  authWait(input: {
    deviceCode: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  canvasCurrent(signal?: AbortSignal): Promise<DreaminaCliExecutionResult>;
  canvasList(signal?: AbortSignal): Promise<DreaminaCliExecutionResult>;
  canvasCreate(input: {
    title: string;
    use?: boolean;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  modelList(input: {
    type: "image" | "video";
    query?: string;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  resourceUpload(input: {
    filePath: string;
    projectId: string;
    importKind?: "local_upload" | "external_generated";
    resourceId?: string;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  nodeCreateImport(input: DreaminaNodeImportInput): Promise<DreaminaCliExecutionResult>;
  nodeCreateDraft(input: DreaminaNodeDraftInput): Promise<DreaminaCliExecutionResult>;
  nodeQuote(input: {
    projectId: string;
    nodeId: string;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  nodeConfirm(input: {
    projectId: string;
    nodeId: string;
    creditCeiling: number;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  nodeRun(input: {
    projectId: string;
    nodeId: string;
    submitId: string;
    creditToken?: string;
    creditCeiling?: number;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  operationStatus(input: {
    submitId: string;
    projectId: string;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
  resourceDownload(input: {
    resourceId: string;
    projectId: string;
    outputPath: string;
    signal?: AbortSignal;
  }): Promise<DreaminaCliExecutionResult>;
}

const FORBIDDEN_CLI_SCRIPT_EXTENSIONS = new Set([
  ".cmd",
  ".bat",
  ".ps1",
  ".vbs",
  ".vbe",
  ".wsf",
  ".wsh",
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".rb",
  ".pl",
  ".com",
  ".scr",
  ".hta",
  ".msi",
]);

const NODE_STUB_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const ALLOWED_DREAMINA_CLI_BASENAMES = new Set(["dreamina-canvas", "dreamina-canvas.exe"]);
const UNC_OR_DEVICE_PATH_PATTERN = /^(?:\\\\|\/\/)/u;

function isDefaultNodeStubScriptsAllowed(): boolean {
  return process.env.VITEST === "true" && !process.versions.electron;
}

export interface DreaminaCliPathSyntaxResult {
  ok: boolean;
  code?: "dreamina-cli-path-invalid";
  message?: string;
  isNodeScript?: boolean;
}

/** 校验即梦 CLI 路径语法与允许列表（用于设置保存校验与启动前防御，不访问网络共享路径）。 */
export function validateDreaminaCliPathSyntax(
  rawPath: string,
  options: { allowNodeStubScripts?: boolean } = {},
): DreaminaCliPathSyntaxResult {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "即梦 CLI 路径包含非法控制字符或超过长度上限，请重新选择有效可执行文件。",
    };
  }
  if (UNC_OR_DEVICE_PATH_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径不支持网络共享路径（UNC）或设备路径，请指向本地 dreamina-canvas 可执行文件。",
    };
  }
  const isWindowsDrivePath = /^[A-Za-z]:[\\/]/u.test(trimmed);
  const baseName = (isWindowsDrivePath ? path.win32.basename(trimmed) : path.basename(trimmed)).toLowerCase();
  const ext = path.extname(baseName).toLowerCase();
  if (FORBIDDEN_CLI_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径不支持脚本包装文件，请指向 dreamina-canvas 可执行程序。",
    };
  }
  const allowNodeStubScripts = options.allowNodeStubScripts ?? isDefaultNodeStubScriptsAllowed();
  if (NODE_STUB_SCRIPT_EXTENSIONS.has(ext)) {
    if (!allowNodeStubScripts) {
      return {
        ok: false,
        code: "dreamina-cli-path-invalid",
        message: "出于安全限制，生产环境下即梦 CLI 路径不支持 .js/.mjs/.cjs 脚本，请指向 dreamina-canvas 可执行程序。",
      };
    }
    return { ok: true, isNodeScript: true };
  }
  if (!ALLOWED_DREAMINA_CLI_BASENAMES.has(baseName)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径仅允许指向 dreamina-canvas 可执行程序。",
    };
  }
  return { ok: true, isNodeScript: false };
}

function validateExplicitCliPath(
  rawPath: string,
  source: "settings" | "env",
  options: { allowNodeStubScripts?: boolean } = {},
): DreaminaExecutableResolution {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "即梦 CLI 路径包含非法控制字符或超过长度上限，请重新选择有效可执行文件。",
    };
  }
  if (UNC_OR_DEVICE_PATH_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径不支持网络共享路径（UNC）或设备路径，请指向本地 dreamina-canvas 可执行文件。",
    };
  }
  const resolved = path.resolve(trimmed);
  const ext = path.extname(resolved).toLowerCase();
  if (FORBIDDEN_CLI_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径不支持脚本包装文件，请指向 dreamina-canvas 可执行程序。",
    };
  }
  const allowNodeStubScripts = options.allowNodeStubScripts ?? isDefaultNodeStubScriptsAllowed();
  if (NODE_STUB_SCRIPT_EXTENSIONS.has(ext) && !allowNodeStubScripts) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，生产环境下即梦 CLI 路径不支持 .js/.mjs/.cjs 脚本，请指向 dreamina-canvas 可执行程序。",
    };
  }
  if (!existsSync(resolved)) {
    return {
      ok: false,
      code: "dreamina-cli-not-found",
      message:
        source === "settings"
          ? "设置中配置的即梦 CLI 路径不存在，请检查路径或留空以自动从系统 PATH 查找。"
          : `环境变量 ${DREAMINA_CLI_PATH_ENV_VAR} 指定的即梦 CLI 路径不存在。`,
    };
  }
  try {
    if (!statSync(resolved).isFile()) {
      return {
        ok: false,
        code: "dreamina-cli-path-invalid",
        message: "指定的即梦 CLI 路径不是普通文件，请指向可执行程序文件。",
      };
    }
  } catch {
    return {
      ok: false,
      code: "dreamina-cli-not-found",
      message: "无法读取指定的即梦 CLI 文件状态，请检查文件权限。",
    };
  }
  if (NODE_STUB_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      ok: true,
      command: process.execPath,
      prefixArgs: [resolved],
      displayPath: resolved,
      source,
      isNodeScript: true,
    };
  }
  const baseName = path.basename(resolved).toLowerCase();
  let realBaseName = baseName;
  try {
    realBaseName = path.basename(realpathSync(resolved)).toLowerCase();
  } catch {
    return {
      ok: false,
      code: "dreamina-cli-not-found",
      message: "无法读取指定的即梦 CLI 文件状态，请检查文件权限。",
    };
  }
  if (!ALLOWED_DREAMINA_CLI_BASENAMES.has(baseName) || !ALLOWED_DREAMINA_CLI_BASENAMES.has(realBaseName)) {
    return {
      ok: false,
      code: "dreamina-cli-path-invalid",
      message: "出于安全限制，即梦 CLI 路径仅允许指向 dreamina-canvas 可执行程序。",
    };
  }
  return {
    ok: true,
    command: resolved,
    prefixArgs: [],
    displayPath: resolved,
    source,
  };
}

/** 按「设置页路径 → 环境变量 AVW_DREAMINA_CLI_PATH → PATH 中的 dreamina-canvas」解析 CLI 可执行文件。 */
export function resolveDreaminaCliExecutable(options: {
  configuredPath?: string | null;
  env?: NodeJS.ProcessEnv;
  allowNodeStubScripts?: boolean;
} = {}): DreaminaExecutableResolution {
  const configured = typeof options.configuredPath === "string" ? options.configuredPath.trim() : "";
  if (configured.length > 0) {
    return validateExplicitCliPath(configured, "settings", { allowNodeStubScripts: options.allowNodeStubScripts });
  }
  const env = options.env ?? process.env;
  const fromEnv = typeof env[DREAMINA_CLI_PATH_ENV_VAR] === "string" ? env[DREAMINA_CLI_PATH_ENV_VAR]!.trim() : "";
  if (fromEnv.length > 0) {
    return validateExplicitCliPath(fromEnv, "env", { allowNodeStubScripts: options.allowNodeStubScripts });
  }
  return {
    ok: true,
    command: DREAMINA_CLI_DEFAULT_COMMAND,
    prefixArgs: [],
    displayPath: DREAMINA_CLI_DEFAULT_COMMAND,
    source: "path",
  };
}

export function classifyDreaminaExitCode<T = Record<string, unknown>>(
  exitCode: number | null,
  envelope: DreaminaCliEnvelope<T> | null,
): DreaminaExitKind {
  if (exitCode === 10) return "credit-confirmation-required";
  if (exitCode === 11) return "auth-required";
  if (exitCode === 13) return "policy-denied";
  if (exitCode === 20) return "incomplete";
  if (exitCode === 2) return "invalid-input";
  if (exitCode === 0) {
    return envelope === null || envelope.ok === false ? "error" : "ok";
  }
  return "error";
}

function tryParseJsonEnvelope<T>(stdout: string): DreaminaCliEnvelope<T> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as DreaminaCliEnvelope<T>;
    }
  } catch {
    // 尝试提取最后一行完整 JSON（容忍部分环境前导非 JSON 警告行）
    const lines = trimmed
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") && line.endsWith("}"));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]!) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          return parsed as DreaminaCliEnvelope<T>;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

function truncateRedactedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "...[truncated]";
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep)}${suffix}`;
}

function normalizeDiagnostics(raw: unknown): DreaminaCliDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  const list: DreaminaCliDiagnostic[] = [];
  for (const item of raw) {
    if (typeof item === "object" && item !== null && typeof (item as { detail?: unknown }).detail === "string") {
      const rec = item as Record<string, unknown>;
      const detail = truncateRedactedText(redactSecrets(String(rec.detail)), MAX_DIAGNOSTIC_DETAIL_CHARS);
      const suggestion =
        typeof rec.suggestion === "string"
          ? truncateRedactedText(redactSecrets(rec.suggestion), MAX_DIAGNOSTIC_DETAIL_CHARS)
          : undefined;
      list.push({ detail, ...(suggestion === undefined ? {} : { suggestion }) });
    }
  }
  return list;
}

function assertNoControlChars(value: string, label: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`${label}包含非法控制字符`);
  }
  return value;
}

function assertSafePositionalInput(value: string, label: string): string {
  const clean = assertNoControlChars(value, label);
  if (clean.startsWith("-")) {
    throw new Error(`${label}不能以 '-' 开头，已拦截非法参数注入`);
  }
  return clean;
}

function assertSafeFlagValue(value: string, label: string): string {
  const clean = assertNoControlChars(value, label);
  if (clean.startsWith("-")) {
    throw new Error(`${label}不能以 '-' 开头，已拦截非法参数注入`);
  }
  return clean;
}

const ENVELOPE_SECRET_KEYS = new Set([
  "credittoken",
  "confirmationtoken",
  "token",
  "accesstoken",
  "refreshtoken",
  "devicecode",
  "device_code",
  "cookie",
  "sessionid",
  "secret",
  "secretkey",
  "accesskey",
  "usertoken",
  "apikey",
  "api_key",
  "clientsecret",
  "client_secret",
]);

function extractEnvelopeSecretStrings(envelope: DreaminaCliEnvelope<unknown> | null): string[] {
  if (!envelope) return [];
  const collected: string[] = [];
  const visited = new WeakSet<object>();
  let visitedNodes = 0;
  const MAX_NODES = 500;
  const inspectObj = (obj: unknown, depth = 0): void => {
    if (depth > 5 || visitedNodes >= MAX_NODES || typeof obj !== "object" || obj === null) return;
    if (visited.has(obj)) return;
    visited.add(obj);
    visitedNodes += 1;
    if (Array.isArray(obj)) {
      for (const entry of obj) {
        if (visitedNodes >= MAX_NODES) break;
        inspectObj(entry, depth + 1);
      }
      return;
    }
    const rec = obj as Record<string, unknown>;
    for (const [key, val] of Object.entries(rec)) {
      if (visitedNodes >= MAX_NODES) break;
      if (typeof val === "string") {
        if (ENVELOPE_SECRET_KEYS.has(key.toLowerCase()) && val.trim().length > 0) {
          collected.push(val.trim());
        }
      } else if (typeof val === "object" && val !== null) {
        inspectObj(val, depth + 1);
      }
    }
  };
  inspectObj(envelope.data);
  inspectObj(envelope.partialData);
  inspectObj(envelope.error);
  inspectObj(envelope.creditConfirmation);
  return collected;
}

function normalizeProfileArgs(
  rawProfile: string | null | undefined,
): { ok: true; args: string[] } | { ok: false; code: string; message: string } {
  const trimmed = typeof rawProfile === "string" ? rawProfile.trim() : "";
  if (trimmed.length === 0 || trimmed === "default") return { ok: true, args: [] };
  if (!PROFILE_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "dreamina-cli-profile-invalid",
      message: "即梦 CLI profile 名称不合法（仅允许字母、数字、点、下划线和连字符，长度 1-64）。",
    };
  }
  return { ok: true, args: ["--profile", trimmed] };
}

export function createDreaminaCliRunner(options: DreaminaCliRunnerOptions = {}): DreaminaCliRunner {
  const env = options.env ?? process.env;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultKillGraceMs =
    typeof options.killGraceMs === "number" && Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
      ? Math.floor(options.killGraceMs)
      : DEFAULT_KILL_GRACE_MS;

  function resolveExecutable(): DreaminaExecutableResolution {
    return resolveDreaminaCliExecutable({
      configuredPath: options.getCliPath?.() ?? null,
      env,
      allowNodeStubScripts: options.allowNodeStubScripts,
    });
  }

  async function runRaw<T = Record<string, unknown>>(
    args: readonly string[],
    callOptions: {
      timeoutMs?: number;
      signal?: AbortSignal;
      redactValues?: readonly (string | undefined)[];
      includeProfile?: boolean;
      killGraceMs?: number;
    } = {},
  ): Promise<DreaminaCliExecutionResult<T>> {
    const profileResult =
      callOptions.includeProfile === false
        ? { ok: true as const, args: [] as string[] }
        : normalizeProfileArgs(options.getProfile?.());
    if (!profileResult.ok) {
      return {
        ok: false,
        exitCode: null,
        exitKind: "invalid-input",
        envelope: null,
        data: null,
        errorCode: profileResult.code,
        errorMessage: profileResult.message,
        diagnostics: [],
      };
    }

    const resolved = resolveExecutable();
    if (!resolved.ok) {
      return {
        ok: false,
        exitCode: null,
        exitKind: "spawn-error",
        envelope: null,
        data: null,
        errorCode: resolved.code,
        errorMessage: resolved.message,
        diagnostics: [],
      };
    }

    const leases = (callOptions.redactValues ?? [])
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map((value) => acquireTemporaryRedactedSecret(value));

    const finalArgs = [...resolved.prefixArgs, ...args, ...profileResult.args];
    const timeoutMs = callOptions.timeoutMs ?? defaultTimeoutMs;

    try {
      return await new Promise<DreaminaCliExecutionResult<T>>((resolve) => {
        if (callOptions.signal?.aborted) {
          resolve({
            ok: false,
            exitCode: null,
            exitKind: "incomplete",
            envelope: null,
            data: null,
            errorCode: "dreamina-aborted",
            errorMessage: "即梦 CLI 调用已取消。",
            diagnostics: [],
          });
          return;
        }

        const spawnEnv = buildSafeChildEnv(env, {
          isNodeScript: resolved.isNodeScript,
          allowElectronRunAsNode: options.allowNodeStubScripts === true,
        });

        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(resolved.command, finalArgs, {
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: spawnEnv,
          });
        } catch (error: unknown) {
          const err = error as NodeJS.ErrnoException;
          const isMissing = err?.code === "ENOENT";
          resolve({
            ok: false,
            exitCode: null,
            exitKind: "spawn-error",
            envelope: null,
            data: null,
            errorCode: isMissing ? "dreamina-cli-not-installed" : err?.code ?? "dreamina-cli-spawn-failed",
            errorMessage: isMissing
              ? "未检测到即梦官方命令行工具（dreamina-canvas）。请先安装并在 PATH 中可见，或在设置页手动指认其可执行文件路径。"
              : redactSecrets(`即梦 CLI 启动失败：${error instanceof Error ? error.message : String(error)}`),
            diagnostics: [],
          });
          return;
        }

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutTruncated = false;
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let killStarted = false;
        let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
        let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

        const killGraceMs =
          typeof callOptions.killGraceMs === "number" && Number.isFinite(callOptions.killGraceMs) && callOptions.killGraceMs >= 0
            ? Math.floor(callOptions.killGraceMs)
            : defaultKillGraceMs;

        const cleanup = (): void => {
          clearTimeout(timer);
          if (killGraceTimer !== null) {
            clearTimeout(killGraceTimer);
            killGraceTimer = null;
          }
          if (forceSettleTimer !== null) {
            clearTimeout(forceSettleTimer);
            forceSettleTimer = null;
          }
          if (callOptions.signal) {
            callOptions.signal.removeEventListener("abort", onAbort);
          }
        };

        const finish = (result: DreaminaCliExecutionResult<T>): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const buildForcedTerminationResult = (): DreaminaCliExecutionResult<T> => {
          if (aborted) {
            return {
              ok: false,
              exitCode: null,
              exitKind: "incomplete",
              envelope: null,
              data: null,
              errorCode: "dreamina-aborted",
              errorMessage: "即梦 CLI 调用已取消。",
              diagnostics: [],
            };
          }
          return {
            ok: false,
            exitCode: null,
            exitKind: "incomplete",
            envelope: null,
            data: null,
            errorCode: "dreamina-timeout",
            errorMessage: `即梦 CLI 执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请先查询原操作状态，切勿盲目重发。`,
            diagnostics: [],
            timedOut: true,
          };
        };

        const forceKillProcessTree = (): void => {
          if (process.platform === "win32" && child.pid !== undefined) {
            try {
              const tk = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                shell: false,
                windowsHide: true,
                stdio: "ignore",
              });
              tk.on("error", () => undefined);
              tk.unref?.();
            } catch {
              /* 忽略进程树清理异常 */
            }
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              /* 忽略已退出进程 */
            }
          }
        };

        const killChild = (): void => {
          if (killStarted || settled) return;
          killStarted = true;
          if (process.platform === "win32") {
            // Windows 下先直接结束整棵进程树，避免 SIGTERM 先杀掉父进程导致 taskkill /T 找不到子进程。
            forceKillProcessTree();
          } else {
            try {
              child.kill("SIGTERM");
            } catch {
              /* 忽略已退出进程 */
            }
          }
          killGraceTimer = setTimeout(() => {
            if (settled) return;
            forceKillProcessTree();
            forceSettleTimer = setTimeout(() => {
              if (settled) return;
              try {
                child.stdout?.destroy();
              } catch {
                /* ignore */
              }
              try {
                child.stderr?.destroy();
              } catch {
                /* ignore */
              }
              finish(buildForcedTerminationResult());
            }, FORCE_SETTLE_AFTER_KILL_MS);
            forceSettleTimer.unref?.();
          }, killGraceMs);
          killGraceTimer.unref?.();
        };

        const onAbort = (): void => {
          aborted = true;
          killChild();
        };

        if (callOptions.signal) {
          callOptions.signal.addEventListener("abort", onAbort, { once: true });
        }

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);

        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdoutBytes < MAX_STDOUT_BYTES) {
            const remaining = MAX_STDOUT_BYTES - stdoutBytes;
            if (chunk.length > remaining) {
              stdoutTruncated = true;
              const slice = chunk.subarray(0, remaining);
              stdoutChunks.push(slice);
              stdoutBytes += slice.length;
            } else {
              stdoutChunks.push(chunk);
              stdoutBytes += chunk.length;
            }
          } else if (chunk.length > 0) {
            stdoutTruncated = true;
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrBytes < MAX_STDERR_BYTES) {
            const remaining = MAX_STDERR_BYTES - stderrBytes;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            stderrChunks.push(slice);
            stderrBytes += slice.length;
          }
        });

        child.on("error", (error: NodeJS.ErrnoException) => {
          const isMissing = error.code === "ENOENT";
          finish({
            ok: false,
            exitCode: null,
            exitKind: "spawn-error",
            envelope: null,
            data: null,
            errorCode: isMissing ? "dreamina-cli-not-installed" : error.code ?? "dreamina-cli-spawn-failed",
            errorMessage: isMissing
              ? "未检测到即梦官方命令行工具（dreamina-canvas）。请先安装并在 PATH 中可见，或在设置页手动指认其可执行文件路径。"
              : redactSecrets(`即梦 CLI 启动失败：${error.message}`),
            diagnostics: [],
          });
        });

        child.on("close", (code) => {
          if (aborted) {
            finish({
              ok: false,
              exitCode: code,
              exitKind: "incomplete",
              envelope: null,
              data: null,
              errorCode: "dreamina-aborted",
              errorMessage: "即梦 CLI 调用已取消。",
              diagnostics: [],
            });
            return;
          }
          if (timedOut) {
            finish({
              ok: false,
              exitCode: code,
              exitKind: "incomplete",
              envelope: null,
              data: null,
              errorCode: "dreamina-timeout",
              errorMessage: `即梦 CLI 执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请先查询原操作状态，切勿盲目重发。`,
              diagnostics: [],
              timedOut: true,
            });
            return;
          }

          if (stdoutTruncated) {
            finish({
              ok: false,
              exitCode: code,
              exitKind: "incomplete",
              envelope: null,
              data: null,
              errorCode: "dreamina-stdout-truncated",
              errorMessage: "即梦 CLI 输出超过体积上限被截断，结果不完整，请先查询原操作状态，切勿盲目重发。",
              diagnostics: [],
            });
            return;
          }
          const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
          const envelope = tryParseJsonEnvelope<T>(stdoutText);
          // 解析 envelope 后立刻登记短期凭据脱敏租约（creditToken / deviceCode 等），先于 stderr / diagnostics / errorMessage 脱敏。
          for (const secretVal of extractEnvelopeSecretStrings(envelope)) {
            leases.push(acquireTemporaryRedactedSecret(secretVal));
          }
          const stderrText = redactSecrets(Buffer.concat(stderrChunks).toString("utf8").trim());
          const exitKind = classifyDreaminaExitCode(code, envelope);
          const ok = exitKind === "ok" && envelope !== null && envelope.ok !== false;
          const diagnostics = normalizeDiagnostics(envelope?.diagnostics);
          const requestId = typeof envelope?.meta?.requestId === "string" ? envelope.meta.requestId : undefined;
          const rawErrMsg =
            typeof envelope?.error?.message === "string" && envelope.error.message.trim().length > 0
              ? truncateRedactedText(redactSecrets(envelope.error.message.trim()), MAX_ERROR_MESSAGE_CHARS)
              : stderrText.length > 0
                ? truncateRedactedText(stderrText, MAX_ERROR_MESSAGE_CHARS)
                : ok
                  ? undefined
                  : `即梦 CLI 退出异常（exit=${code ?? "null"}）`;

          finish({
            ok,
            exitCode: code,
            exitKind,
            envelope,
            data: envelope?.data ?? null,
            ...(envelope?.error?.code !== undefined ? { errorCode: envelope.error.code } : {}),
            ...(typeof envelope?.error?.reason === "string" ? { errorReason: envelope.error.reason } : {}),
            ...(rawErrMsg !== undefined ? { errorMessage: rawErrMsg } : {}),
            diagnostics,
            ...(envelope?.creditConfirmation !== undefined
              ? { creditConfirmation: envelope.creditConfirmation }
              : {}),
            ...(envelope?.partialData !== undefined ? { partialData: envelope.partialData } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
          });
        });
      });
    } finally {
      for (const release of leases) {
        release();
      }
    }
  }

  return {
    resolveExecutable,
    runRaw,
    version(signal) {
      return runRaw(["version", "--format", "json"], { includeProfile: false, signal });
    },
    authAccount(signal) {
      return runRaw(["auth", "account", "--format", "json"], { signal });
    },
    authLogin(opts = {}) {
      const args = ["auth", "login"];
      if (opts.noBrowser !== false) args.push("--no-browser");
      args.push("--format", "json");
      return runRaw(args, { signal: opts.signal });
    },
    authWait(input) {
      const deviceCode = assertSafeFlagValue(input.deviceCode.trim(), "deviceCode");
      const timeoutSeconds = Math.max(5, Math.min(300, Math.floor(input.timeoutSeconds ?? 60)));
      return runRaw(
        ["auth", "wait", "--device-code", deviceCode, "--timeout", `${timeoutSeconds}s`, "--format", "json"],
        {
          timeoutMs: timeoutSeconds * 1000 + 15_000,
          signal: input.signal,
          redactValues: [deviceCode],
        },
      );
    },
    canvasCurrent(signal) {
      return runRaw(["canvas", "current", "--format", "json"], { signal });
    },
    canvasList(signal) {
      return runRaw(["canvas", "ls", "--format", "json"], { signal });
    },
    canvasCreate(input) {
      const title = assertSafePositionalInput(input.title.trim(), "画布标题");
      const args = ["canvas", "create", title];
      if (input.use) args.push("--use");
      args.push("--non-interactive", "--format", "json");
      return runRaw(args, { signal: input.signal });
    },
    modelList(input) {
      const args = ["model", "ls"];
      if (input.query && input.query.trim().length > 0) {
        args.push(assertSafePositionalInput(input.query.trim(), "模型筛选词"));
      }
      args.push("--type", input.type, "--format", "json");
      return runRaw(args, { signal: input.signal });
    },
    resourceUpload(input) {
      const filePath = assertSafeFlagValue(input.filePath, "上传文件路径");
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const args = [
        "resource",
        "upload",
        "--file",
        filePath,
        "--project-id",
        projectId,
        "--import-kind",
        assertSafeFlagValue(input.importKind ?? "local_upload", "importKind"),
      ];
      if (input.resourceId) {
        args.push("--resource-id", assertSafeFlagValue(input.resourceId.trim(), "resourceId"));
      }
      args.push("--non-interactive", "--format", "json");
      return runRaw(args, { timeoutMs: TRANSFER_TIMEOUT_MS, signal: input.signal });
    },
    nodeCreateImport(input) {
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const resourceId = assertSafeFlagValue(input.resourceId.trim(), "resourceId");
      const args = [
        "node",
        "create",
        input.mediaType,
        "--project-id",
        projectId,
        "--resource-id",
        resourceId,
        "--import-kind",
        assertSafeFlagValue(input.importKind ?? "local_upload", "importKind"),
      ];
      if (input.title && input.title.trim().length > 0) {
        const cleanTitle = assertNoControlChars(input.title.trim(), "节点标题");
        if (cleanTitle.startsWith("-")) {
          args.push(`--title=${cleanTitle}`);
        } else {
          args.push("--title", cleanTitle);
        }
      }
      if (input.submitId && input.submitId.trim().length > 0) {
        args.push("--submit-id", assertSafeFlagValue(input.submitId.trim(), "submitId"));
      }
      args.push("--non-interactive", "--format", "json");
      return runRaw(args, { signal: input.signal });
    },
    nodeCreateDraft(input) {
      // 硬红线：草稿纯保存绝不传入 --run，必须先报价并经创作者明确确认后再执行。
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const args = ["node", "create", input.mediaType, "--project-id", projectId, "--mode", input.mode];
      if (input.model && input.model.trim().length > 0) {
        args.push("--model", assertSafeFlagValue(input.model.trim(), "model"));
      }
      if (input.ratio && input.ratio.trim().length > 0) {
        args.push("--ratio", assertSafeFlagValue(input.ratio.trim(), "ratio"));
      }
      if (input.resolution && input.resolution.trim().length > 0) {
        args.push("--resolution", assertSafeFlagValue(input.resolution.trim(), "resolution"));
      }
      if (input.mediaType === "video" && input.duration !== undefined && Number.isFinite(input.duration) && input.duration > 0) {
        args.push("--duration", String(Math.round(input.duration)));
      }
      const count = input.count !== undefined && Number.isInteger(input.count) && input.count > 0 ? input.count : 1;
      args.push("--count", String(count));
      if (input.prompt.includes("\0")) {
        throw new Error("prompt 包含非法空字符");
      }
      if (input.prompt.startsWith("-")) {
        args.push(`--prompt=${input.prompt}`);
      } else {
        args.push("--prompt", input.prompt);
      }
      if (input.title && input.title.trim().length > 0) {
        const cleanTitle = assertNoControlChars(input.title.trim(), "title");
        if (cleanTitle.startsWith("-")) {
          args.push(`--title=${cleanTitle}`);
        } else {
          args.push("--title", cleanTitle);
        }
      }
      if (input.mode !== "t2v" && Array.isArray(input.refs)) {
        for (const ref of input.refs) {
          const trimmed = ref.trim();
          if (trimmed.length > 0) {
            args.push("--ref", assertSafeFlagValue(trimmed, "ref"));
          }
        }
      }
      args.push("--non-interactive", "--format", "json");
      return runRaw(args, { signal: input.signal });
    },
    nodeQuote(input) {
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const nodeId = assertSafeFlagValue(input.nodeId.trim(), "nodeId");
      return runRaw(
        ["node", "quote", "--project-id", projectId, "--node-id", nodeId, "--format", "json"],
        { signal: input.signal },
      );
    },
    async nodeConfirm(input) {
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const nodeId = assertSafeFlagValue(input.nodeId.trim(), "nodeId");
      if (!Number.isFinite(input.creditCeiling) || input.creditCeiling < 0) {
        throw new Error("creditCeiling 必须为非负有限数字");
      }
      const ceiling = Math.floor(input.creditCeiling);
      const result = await runRaw(
        [
          "node",
          "confirm",
          "--project-id",
          projectId,
          "--node-id",
          nodeId,
          "--credit-ceiling",
          String(ceiling),
          "--non-interactive",
          "--format",
          "json",
        ],
        { signal: input.signal },
      );
      return result;
    },
    nodeRun(input) {
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const nodeId = assertSafeFlagValue(input.nodeId.trim(), "nodeId");
      const submitId = assertSafeFlagValue(input.submitId.trim(), "submitId");
      const args = [
        "node",
        "run",
        "--project-id",
        projectId,
        "--node-id",
        nodeId,
        "--submit-id",
        submitId,
      ];
      if (input.creditToken && input.creditToken.trim().length > 0) {
        const cleanToken = assertNoControlChars(input.creditToken.trim(), "creditToken");
        if (cleanToken.startsWith("-")) {
          args.push(`--credit-token=${cleanToken}`);
        } else {
          args.push("--credit-token", cleanToken);
        }
      } else if (input.creditCeiling !== undefined && Number.isFinite(input.creditCeiling) && input.creditCeiling >= 0) {
        args.push("--credit-ceiling", String(Math.floor(input.creditCeiling)));
      }
      args.push("--non-interactive", "--format", "json");
      return runRaw(args, {
        signal: input.signal,
        redactValues: [input.creditToken],
      });
    },
    operationStatus(input) {
      const submitId = assertSafePositionalInput(input.submitId.trim(), "submitId");
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      return runRaw(
        ["operation", "status", submitId, "--project-id", projectId, "--format", "json"],
        { signal: input.signal },
      );
    },
    resourceDownload(input) {
      const resourceId = assertSafePositionalInput(input.resourceId.trim(), "resourceId");
      const projectId = assertSafeFlagValue(input.projectId.trim(), "projectId");
      const outputPath = assertSafeFlagValue(input.outputPath, "outputPath");
      return runRaw(
        ["resource", "download", resourceId, "--project-id", projectId, "--output", outputPath, "--format", "json"],
        { timeoutMs: TRANSFER_TIMEOUT_MS, signal: input.signal },
      );
    },
  };
}
