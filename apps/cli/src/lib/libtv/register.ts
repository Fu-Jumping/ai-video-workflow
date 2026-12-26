import type { Command } from "commander";
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import http from "node:http";
import { execFile, type ExecFileOptions } from "node:child_process";
import fs from "fs-extra";
import { confirm } from "@inquirer/prompts";
import { runCliAction, runCliPrompt, CliUserError, isNonInteractiveRuntime } from "../cli-errors.js";
import { redactUrlForLog, sanitizeMediaFileNameBase, saveUrlOutput } from "./download.js";
import {
  libTvCredentialsPath,
  libTvTokenFromEnv,
  printLibTvCredentialsSource,
  requireLibTvCredentials,
  updateLibTvActiveAccountId,
  writeLibTvCredentials
} from "./credentials.js";
import { LibTvApiClient } from "./api.js";
import {
  assertSafeExternalCliArg,
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  DEFAULT_LOCAL_LIBTV_TIMEOUT_MS,
  execLocalLibtvBinary,
  HttpLibTvBackend,
  requireLocalLibtvBinary
} from "./http-backend.js";
import { MockLibTvBackend } from "./mock-backend.js";
import type { LibTvBackend } from "./backend.js";
import { readBinding, resolveProjectRoot, writeBinding, clearBinding, writeGroupBinding, clearGroupBinding, writeWorkspaceBinding, clearWorkspaceBinding } from "./project-binding.js";
import { buildPlan, renderPlan } from "./plan.js";
import { applyPlan, pullLibTvTargets, redownloadLibTvOutputs, renderApplySummary, renderPullSummary, renderRedownloadSummary } from "./apply.js";
import { describeLibTvTargets } from "./targets.js";
import { buildStatus, renderStatus } from "./status.js";
import { verifyLibtvProject, renderVerifyIssues } from "./verify.js";
import { verifyLibtvOrder, renderOrderVerifyIssues, writeOrderContracts } from "./order.js";
import { approveImageNode, recordReview, runRefine } from "./refine.js";
import type { LibTvFetchLike } from "./types.js";

// 最小合法 1x1 透明 PNG 字节，供 --mock 下载/补下载/拉取路径离线生成占位文件（零真实网络访问）。
const MOCK_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);
const MOCK_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d
]);

function createMockDownloadFetch(): LibTvFetchLike {
  return async (url: string) => {
    const lower = url.toLowerCase();
    const payload = lower.includes(".mp4") || lower.includes(".mov") || lower.includes(".webm")
      ? MOCK_MP4_BYTES
      : MOCK_PNG_BYTES;
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => copy.buffer
    };
  };
}

function loginCallbackHeaders(contentType: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...extra
  };
}

function timingSafePathEquals(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

const LOGIN_URL_CONTROL_OR_QUOTE_PATTERN = /[\u0000-\u001f\u007f"'`]/u;

export function validateLibTvLoginWebUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new CliUserError("LibTV 登录地址不能为空。");
  }
  const trimmed = rawUrl.trim();
  if (LOGIN_URL_CONTROL_OR_QUOTE_PATTERN.test(trimmed)) {
    throw new CliUserError("LibTV 登录地址包含非法引号或控制字符，已拒绝打开。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliUserError(`LibTV 登录地址格式无效：${trimmed}`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new CliUserError("LibTV 登录地址必须使用有效的 https:// 链接。");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CliUserError("LibTV 登录地址禁止包含内嵌凭据。");
  }
  const normalized = parsed.toString();
  if (LOGIN_URL_CONTROL_OR_QUOTE_PATTERN.test(normalized)) {
    throw new CliUserError("LibTV 登录地址规范化后仍包含非法字符，已拒绝打开。");
  }
  return parsed;
}

const DEFAULT_LIBTV_LOGIN_WEB_ORIGIN = "https://www.liblib.tv";
const SAFE_LOGIN_WEB_PATH_PATTERN = /^\/(?![/\\])/u;

export function resolveLibTvLoginWebUrl(env: NodeJS.ProcessEnv = process.env): URL {
  if (env.LIBTV_LOGIN_WEB_URL !== undefined) {
    return validateLibTvLoginWebUrl(env.LIBTV_LOGIN_WEB_URL);
  }
  const rawPath = env.LIBTV_LOGIN_WEB_PATH ?? "/zh";
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new CliUserError(
      "环境变量 LIBTV_LOGIN_WEB_PATH 不能为空，必须是以单个 / 开头的站内路径（例如 /zh）。",
      undefined,
      "invalid-login-web-path"
    );
  }
  if (LOGIN_URL_CONTROL_OR_QUOTE_PATTERN.test(rawPath) || !SAFE_LOGIN_WEB_PATH_PATTERN.test(rawPath)) {
    throw new CliUserError(
      `环境变量 LIBTV_LOGIN_WEB_PATH 格式无效（必须以单个 / 开头，且禁止 //、反斜杠、引号或控制字符）：${rawPath}`,
      undefined,
      "invalid-login-web-path"
    );
  }
  let resolved: URL;
  try {
    resolved = new URL(rawPath, DEFAULT_LIBTV_LOGIN_WEB_ORIGIN);
  } catch {
    throw new CliUserError(
      `环境变量 LIBTV_LOGIN_WEB_PATH 无法解析为有效路径：${rawPath}`,
      undefined,
      "invalid-login-web-path"
    );
  }
  if (
    resolved.origin !== DEFAULT_LIBTV_LOGIN_WEB_ORIGIN ||
    resolved.hostname !== "www.liblib.tv" ||
    resolved.port !== "" ||
    resolved.username !== "" ||
    resolved.password !== ""
  ) {
    throw new CliUserError(
      `环境变量 LIBTV_LOGIN_WEB_PATH 越出官方登录域名 ${DEFAULT_LIBTV_LOGIN_WEB_ORIGIN}，已拒绝。`,
      undefined,
      "invalid-login-web-path"
    );
  }
  return validateLibTvLoginWebUrl(resolved.toString());
}

const SENSITIVE_LOGIN_KEY_PATTERN =
  /token|secret|cookie|session|auth|password|passwd|credential|jwt|api[_-]?key|set[-_]?cookie/iu;
const BARE_JWT_IN_LOGIN_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/gu;
const BARE_BEARER_IN_LOGIN_PATTERN = /\b(Bearer)\s+\S+/giu;
const BARE_SK_IN_LOGIN_PATTERN = /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/gu;

function redactSensitiveLoginString(value: string): string {
  return value
    .replace(BARE_JWT_IN_LOGIN_PATTERN, "[REDACTED]")
    .replace(BARE_BEARER_IN_LOGIN_PATTERN, "$1 [REDACTED]")
    .replace(BARE_SK_IN_LOGIN_PATTERN, "[REDACTED]");
}

export function redactSensitiveLoginPayload(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveLoginString(value);
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveLoginPayload(item, seen, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_LOGIN_KEY_PATTERN.test(key)) {
      out[key] = entry === null || entry === undefined ? entry : "[REDACTED]";
    } else {
      out[key] = redactSensitiveLoginPayload(entry, seen, depth + 1);
    }
  }
  return out;
}

export function buildLibTvLoginBrowserCommand(
  loginUrl: URL,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[]; options: ExecFileOptions } {
  const safeUrl = validateLibTvLoginWebUrl(loginUrl.toString()).toString();
  if (platform === "win32") {
    return {
      file: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", safeUrl],
      options: { shell: false, windowsHide: true }
    };
  }
  if (platform === "darwin") {
    return {
      file: "open",
      args: [safeUrl],
      options: { shell: false }
    };
  }
  return {
    file: "xdg-open",
    args: [safeUrl],
    options: { shell: false }
  };
}

export function openLibTvLoginUrl(
  rawUrl: string,
  launcher: (file: string, args: string[], options: ExecFileOptions) => void = (file, args, options) => {
    execFile(file, args, options, () => undefined);
  },
  platform: NodeJS.Platform = process.platform
): URL {
  const parsed = validateLibTvLoginWebUrl(rawUrl);
  const spec = buildLibTvLoginBrowserCommand(parsed, platform);
  launcher(spec.file, spec.args, spec.options);
  return parsed;
}

async function ensureLocalLibtvBinary(): Promise<string> {
  return requireLocalLibtvBinary();
}

function getAncestorOption(command: Command, key: string): unknown {
  let current: Command | null | undefined = command;
  while (current) {
    const opts = current.opts() as Record<string, unknown>;
    if (opts[key] !== undefined) return opts[key];
    current = current.parent;
  }
  return undefined;
}

async function backendWithCredentials(command: Command): Promise<LibTvBackend> {
  if (getAncestorOption(command, "mock") === true) {
    return new MockLibTvBackend();
  }
  const credentials = await requireLibTvCredentials();
  // Print the credential source before any real backend call so bare invocations
  // never silently use machine-global credentials (at most once per command).
  printLibTvCredentialsSource(credentials);
  const baseUrl = getAncestorOption(command, "baseUrl") as string | undefined;
  return new HttpLibTvBackend(new LibTvApiClient({ baseUrl, credentials }));
}

function backendWithoutRequiredCredentials(command: Command): LibTvBackend {
  if (getAncestorOption(command, "mock") === true) {
    return new MockLibTvBackend();
  }
  const baseUrl = getAncestorOption(command, "baseUrl") as string | undefined;
  return new HttpLibTvBackend(new LibTvApiClient({ baseUrl }));
}

function parsePositiveIntegerOption(raw: unknown, label: string): number {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是正整数`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是正整数`);
  }
  return value;
}

function parseNonNegativeIntegerOption(raw: unknown, label: string): number {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是非负整数`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是非负整数`);
  }
  return value;
}

function parseFiniteNumberOption(raw: unknown, label: string): number {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (trimmed.length === 0) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是有限数字`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new CliUserError(`无效的 ${label}: ${String(raw)}，必须是有限数字`);
  }
  return value;
}

function parseOnlyOption<T extends string>(
  rawValues: readonly string[] | undefined,
  allowed: readonly T[],
  commandName: string
): T[] | undefined {
  if (!rawValues || rawValues.length === 0) return undefined;
  const allowedSet = new Set<string>(allowed);
  const invalid = rawValues.filter((item) => !allowedSet.has(item));
  if (invalid.length > 0) {
    throw new CliUserError(
      `无效的 --only 参数 (${commandName}): ${invalid.join(", ")}。可选值：${allowed.join(" | ")}`
    );
  }
  return [...rawValues] as T[];
}

function renderProjectList(projects: Array<{ uuid: string; name: string; id?: number }>): string {
  return projects.map((project) => `${project.uuid}\t${project.name}`).join("\n");
}


const DEFAULT_STDIN_READ_TIMEOUT_MS = 15_000;
const MAX_LOGIN_WEB_TIMEOUT_SECONDS = 86_400;

function parseStdinTimeoutMs(): number {
  const raw = process.env.AVW_STDIN_TIMEOUT_MS?.trim();
  if (raw && /^\d+$/u.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_STDIN_READ_TIMEOUT_MS;
}

function toUtf8Buffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(typeof chunk === "string" ? chunk : String(chunk), "utf8");
}

async function readStdinNodeKeys(timeoutMs = parseStdinTimeoutMs()): Promise<string[]> {
  if (process.stdin.isTTY) return [];
  const raw = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const timeoutError = (): CliUserError =>
      new CliUserError(
        `读取 stdin 超时（${Math.ceil(timeoutMs / 1000)} 秒），请确认管道输入已结束（EOF）或移除 --stdin。`,
        undefined,
        "stdin-timeout"
      );

    if (Object.prototype.hasOwnProperty.call(process.stdin, Symbol.asyncIterator)) {
      let activeIterator: AsyncIterator<unknown>;
      try {
        activeIterator = (process.stdin as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      } catch (error) {
        reject(error);
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearTimer();
        if (typeof process.stdin.pause === "function") {
          process.stdin.pause();
        }
        if (typeof activeIterator.return === "function") {
          void Promise.resolve(activeIterator.return()).catch(() => undefined);
        }
        reject(timeoutError());
      }, timeoutMs);
      void (async () => {
        try {
          for (;;) {
            const step = await activeIterator.next();
            if (settled) return;
            if (step.done) break;
            chunks.push(toUtf8Buffer(step.value));
          }
          if (settled) return;
          settled = true;
          clearTimer();
          resolve(Buffer.concat(chunks).toString("utf8"));
        } catch (error) {
          if (settled) return;
          settled = true;
          clearTimer();
          reject(error);
        }
      })();
      return;
    }

    const cleanup = (): void => {
      clearTimer();
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };

    const onData = (chunk: Buffer | string): void => {
      chunks.push(toUtf8Buffer(chunk));
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      process.stdin.pause();
      reject(timeoutError());
    }, timeoutMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });

  const keys: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as { nodeKey?: unknown; newNodeKey?: unknown };
      const key = obj?.nodeKey ?? obj?.newNodeKey;
      if (typeof key === "string") keys.push(key);
    } catch {
      // ignore non-JSON lines
    }
  }
  return keys;
}

function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function parsePair(pair: string): [string, unknown] {
  const index = pair.indexOf("=");
  if (index === -1) return [pair.trim(), true];
  const key = pair.slice(0, index).trim();
  const raw = pair.slice(index + 1).trim();
  if (raw === "true") return [key, true];
  if (raw === "false") return [key, false];
  if (/^-?\d+$/.test(raw)) return [key, Number.parseInt(raw, 10)];
  if (/^-?\d*\.\d+$/.test(raw)) return [key, Number.parseFloat(raw)];
  try {
    return [key, JSON.parse(raw)];
  } catch {
    return [key, raw];
  }
}

function parsePairs(pairs: string[] | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const pair of pairs ?? []) {
    const [key, value] = parsePair(pair);
    result[key] = value;
  }
  return result;
}

function isEmptyOptionValue(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === false) return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

function getOption(command: Command, key: string): unknown {
  const own = (command.opts() as Record<string, unknown>)[key];
  if (own !== undefined && !isEmptyOptionValue(own)) return own;
  let current: Command | null = command.parent;
  while (current) {
    const opts = current.opts() as Record<string, unknown>;
    const value = opts[key];
    if (value !== undefined && !isEmptyOptionValue(value)) return value;
    current = current.parent;
  }
  return own;
}

function libtvActionOptions(command: Command): { debug: () => boolean; json: () => boolean } {
  return {
    debug: () => getOption(command, "debug") === true,
    json: () => getOption(command, "json") === true
  };
}

function isExplicitNonInteractive(command: Command): boolean {
  if (getOption(command, "nonInteractive") === true || getOption(command, "json") === true) {
    return true;
  }
  const envValue = process.env.AVW_NON_INTERACTIVE?.trim().toLowerCase();
  return envValue === "1" || envValue === "true";
}

function extractToken(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const pickNonEmpty = (candidate: unknown): string | undefined => {
    if (typeof candidate !== "string") return undefined;
    const trimmed = candidate.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const record = result as Record<string, unknown>;
  const direct = pickNonEmpty(record.token) ?? pickNonEmpty(record.usertoken);
  if (direct) return direct;
  if (record.data && typeof record.data === "object") {
    const data = record.data as Record<string, unknown>;
    return pickNonEmpty(data.token) ?? pickNonEmpty(data.usertoken);
  }
  return undefined;
}

function replacePromptPlaceholders(prompt: string | undefined, orderedLeft: string[], mixed = false): string | undefined {
  if (!prompt) return prompt;
  const pattern = /\{\{\s*Node\s+(?:"([^"]+)"|([^}]+?))\s*\}\}/g;
  const kind = mixed ? "Mixed" : "Image";
  return prompt.replace(pattern, (match, quoted: string | undefined, unquoted: string | undefined) => {
    const ref = (quoted ?? unquoted ?? "").trim();
    const index = orderedLeft.findIndex((item) => item === ref);
    return index === -1 ? match : `{{${kind} ${index + 1}}}`;
  });
}

function inferMediaKind(filePath: string): "image" | "video" | "audio" {
  const ext = path.extname(filePath).toLowerCase();
  if ([".mp4", ".mov", ".mkv", ".webm", ".avi", ".flv"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".aac", ".flac", ".ogg", ".m4a"].includes(ext)) return "audio";
  return "image";
}
export function registerLibTvCommands(program: Command): void {
  const libtv = program
    .command("libtv")
    .description("LibTV 素材适配层：上传、引用、图片/视频生成")
    .option("--mock", "Use in-memory mock backend for dry runs and tests；mock 状态只存在当前进程内存里（画布注册表等跨进程/跨命令不可见，持久化未实现），离线演示请勿依赖", false)
    .option("--base-url <url>", "LibTV account API base URL (https:// required; set LIBTV_ALLOW_INSECURE_LOCAL_HTTP=1 for local loopback testing; default LIBTV_API_BASE_URL or https://api2.liblib.art)");

  const login = libtv.command("login").description("登录：浏览器（web）或手机验证码");
  login
    .command("web")
    .description("浏览器登录：启动本机回调服务，打印带 callback_url 的登录链接")
    .option("--open", "尝试用系统默认浏览器打开登录链接", false)
    .option("--timeout <seconds>", "等待浏览器登录回调的超时秒数（默认 300）", "300")
    .action((options, command) => runCliAction(async () => {
      if (getAncestorOption(command, "mock") === true) {
        console.log(JSON.stringify({ ok: true, mock: true, mode: "web", credentialsPath: null }, null, 2));
        return;
      }
      if (isExplicitNonInteractive(command)) {
        throw new CliUserError(
          "非交互模式下已拒绝启动等待浏览器回调的 `libtv login web`。",
          "请在交互终端中运行（移除 --non-interactive / --json / AVW_NON_INTERACTIVE），或改用已配置凭据 / `libtv login phone`。",
          "non-interactive-login-web"
        );
      }
      const timeoutSeconds = parsePositiveIntegerOption(options.timeout, "--timeout");
      if (timeoutSeconds > MAX_LOGIN_WEB_TIMEOUT_SECONDS) {
        throw new CliUserError(
          `无效的 --timeout: ${timeoutSeconds}，不能超过 ${MAX_LOGIN_WEB_TIMEOUT_SECONDS} 秒（24 小时）。`,
          undefined,
          "invalid-timeout"
        );
      }
      const timeoutMs = timeoutSeconds * 1000;
      const baseLoginUrl = resolveLibTvLoginWebUrl();
      const callbackNonce = randomBytes(16).toString("hex");
      const expectedCallbackPath = `/callback/${callbackNonce}`;
      const server = http.createServer();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let consumed = false;
        let expectedPort = 0;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

        const closeServer = (): void => {
          try {
            server.close();
          } catch {
            // ignore if server is not listening
          }
          if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
        };

        const cleanup = (): void => {
          if (timeoutHandle !== undefined) {
            clearTimeout(timeoutHandle);
            timeoutHandle = undefined;
          }
          process.off("SIGINT", onSigInt);
          process.off("SIGTERM", onSigTerm);
        };

        const resolveOnce = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        const rejectOnce = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };

        const onSignal = (signal: NodeJS.Signals): void => {
          rejectOnce(
            new CliUserError(
              `收到 ${signal} 信号，已停止等待浏览器登录回调。`,
              undefined,
              "login-interrupted"
            )
          );
          closeServer();
        };
        const onSigInt = (): void => onSignal("SIGINT");
        const onSigTerm = (): void => onSignal("SIGTERM");

        process.once("SIGINT", onSigInt);
        process.once("SIGTERM", onSigTerm);

        server.on("error", (error) => {
          rejectOnce(error);
          closeServer();
        });
        server.on("close", resolveOnce);
        server.on("request", (req, res) => {
          // 1. 先解析请求 URL，畸形 URL 立即返回 400（兼容 r3-cli-hardening 回归契约）。
          let url: URL;
          try {
            url = new URL(req.url ?? "/", "http://127.0.0.1");
          } catch {
            res.writeHead(400, loginCallbackHeaders("text/plain; charset=utf-8"));
            res.end("无效的请求地址");
            return;
          }
          // 2. 仅允许 GET。
          if (req.method !== "GET") {
            res.writeHead(405, loginCallbackHeaders("text/plain; charset=utf-8", { allow: "GET" }));
            res.end("Method Not Allowed");
            return;
          }
          // 3. 严格校验 Host 为 127.0.0.1:<port>，防范 DNS 重绑定。
          const expectedHost = `127.0.0.1:${expectedPort}`;
          if (expectedPort <= 0 || req.headers.host !== expectedHost) {
            res.writeHead(403, loginCallbackHeaders("text/plain; charset=utf-8"));
            res.end("Forbidden Host");
            return;
          }
          // 4. 常量时间比对单次随机 nonce 路径，防 CSRF / 跨站探测。
          if (!timingSafePathEquals(url.pathname, expectedCallbackPath)) {
            res.writeHead(404, loginCallbackHeaders("text/plain; charset=utf-8"));
            res.end("Not Found");
            return;
          }
          // 5. 单次消费锁，防并发回调重复写盘。
          if (consumed) {
            res.writeHead(409, loginCallbackHeaders("text/plain; charset=utf-8"));
            res.end("登录回调已处理");
            return;
          }
          // 6. 校验非空且无控制字符的 token。
          const rawToken = url.searchParams.get("token");
          const token = typeof rawToken === "string" ? rawToken.trim() : "";
          if (!token || /[\u0000-\u001f\u007f]/u.test(rawToken ?? "")) {
            res.writeHead(400, loginCallbackHeaders("text/plain; charset=utf-8"));
            res.end("缺少有效 token");
            return;
          }
          consumed = true;
          void (async () => {
            try {
              const credsPath = await writeLibTvCredentials(token);
              res.writeHead(200, loginCallbackHeaders("text/html; charset=utf-8"));
              console.log(credsPath);
              res.end("登录成功，可以关闭此页面。", () => {
                closeServer();
              });
            } catch (error) {
              rejectOnce(error);
              if (!res.headersSent) {
                res.writeHead(500, loginCallbackHeaders("text/plain; charset=utf-8"));
              }
              res.end("保存登录凭据失败", () => {
                closeServer();
              });
            }
          })();
        });
        server.listen(0, "127.0.0.1", () => {
          timeoutHandle = setTimeout(() => {
            rejectOnce(
              new CliUserError(
                `等待浏览器登录回调超时（${timeoutSeconds} 秒），已关闭本机回调服务。`,
                "如需更长等待时间，可通过 --timeout <秒数> 重试。",
                "login-timeout"
              )
            );
            closeServer();
          }, timeoutMs);
          try {
            const address = server.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            expectedPort = port;
            const parsedUrl = validateLibTvLoginWebUrl(baseLoginUrl.toString());
            parsedUrl.searchParams.set("callback_url", `http://127.0.0.1:${port}${expectedCallbackPath}`);
            const loginUrl = parsedUrl.toString();
            console.error(`在浏览器中打开以下链接完成登录（成功后会自动回调本机并结束本命令）：

${loginUrl}
`);
            if (options.open) {
              openLibTvLoginUrl(loginUrl);
            }
          } catch (error) {
            rejectOnce(error);
            closeServer();
          }
        });
      });
    }, libtvActionOptions(command)));

  login
    .command("phone")
    .description("手机登录：发短信、验证码两步")
    .requiredOption("-p, --phone <phone>", "11 位中国大陆手机号")
    .option("-c, --code <code>", "短信中 6 位数字验证码")
    .option("--platform <x>", "平台标识")
    .option("--captcha <captcha-payload>", "人机验证返回串")
    .action((options, command) => runCliAction(async () => {
      const isMock = getAncestorOption(command, "mock") === true;
      const backend = backendWithoutRequiredCredentials(command);
      if (!options.code) {
        const result = await backend.sendLoginPhoneCode({ phone: options.phone, captcha: options.captcha });
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const result = await backend.loginByPhoneCode({ phone: options.phone, code: options.code, captcha: options.captcha });
      if (isMock) {
        console.log(JSON.stringify({ ok: true, mock: true, credentialsPath: null, result }, null, 2));
        return;
      }
      const token = extractToken(result);
      if (token) {
        const credsPath = await writeLibTvCredentials(token);
        console.log(JSON.stringify({ ok: true, credentialsPath: credsPath }, null, 2));
      } else {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: "未能从手机登录响应中识别有效凭据（敏感字段已脱敏）。",
              response: redactSensitiveLoginPayload(result)
            },
            null,
            2
          )
        );
        process.exitCode = 1;
      }
    }, libtvActionOptions(command)));

  libtv
    .command("logout")
    .description("退出登录：删除凭据文件")
    .action((_options, command) => runCliAction(async () => {
      if (getAncestorOption(command, "mock") === true) {
        console.log("mock 模式：未修改本机 LibTV 凭据文件");
        return;
      }
      await fs.remove(libTvCredentialsPath());
      console.log("已删除本机 LibTV 凭据文件");
    }, libtvActionOptions(command)));

  const account = libtv.command("account").description("多账户：查看当前账户信息、列出可切换账户、切换生效账户");
  account
    .command("info")
    .description("当前账号信息")
    .action((_options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      console.log(JSON.stringify(await backend.getAccountInfo(), null, 2));
    }, libtvActionOptions(command)));

  account
    .command("list")
    .alias("ls")
    .description("账户列表")
    .action((_options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      console.log(JSON.stringify(await backend.listAccounts(), null, 2));
    }, libtvActionOptions(command)));

  account
    .command("use")
    .argument("<account>", "accountId 或 accountName")
    .description("切换当前生效账户")
    .action((accountRef, _options, command) => runCliAction(async () => {
      const trimmed = typeof accountRef === "string" ? accountRef.trim() : "";
      if (trimmed.length === 0) {
        throw new CliUserError("无效的 <account>: 不能为空");
      }
      const isMock = getAncestorOption(command, "mock") === true;
      const backend = await backendWithCredentials(command);
      const parsedNumeric = /^\d+$/u.test(trimmed) ? Number(trimmed) : undefined;
      const requestedRef =
        parsedNumeric !== undefined && Number.isSafeInteger(parsedNumeric) ? parsedNumeric : trimmed;
      const result = await backend.activateAccount(requestedRef);
      if (!isMock && !libTvTokenFromEnv() && Array.isArray(result?.accounts)) {
        const active =
          result.accounts.find((acc) => acc.isActive) ??
          (typeof requestedRef === "number"
            ? result.accounts.find((acc) => acc.accountId === requestedRef)
            : result.accounts.find((acc) => acc.accountName === requestedRef));
        if (
          active &&
          typeof active.accountId === "number" &&
          Number.isSafeInteger(active.accountId) &&
          active.accountId > 0
        ) {
          await updateLibTvActiveAccountId(active.accountId);
        }
      }
      console.log(JSON.stringify(result, null, 2));
    }, libtvActionOptions(command)));

  const project = libtv.command("project").description("画布项目：新建、列表、更新、删除、本地绑定(use/unuse)、画布摘要");
  project
    .command("create")
    .argument("<project>", "项目名称")
    .option("-d, --description <text>", "项目简介")
    .option("--cover-url <url>", "封面图链接")
    .option("-t, --team-id <n>", "所属团队 ID")
    .option("-w, --workspace <n>", "落地的项目（工作区）id；0 = 根目录")
    .option("--folder-id <n>", "低层父文件夹 id（等价 -w，显式传入时优先）")
    .action((name, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const binding = await readBinding(process.cwd());
      const teamId = options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id");
      const folderId = options.folderId === undefined ? undefined : parseNonNegativeIntegerOption(options.folderId, "--folder-id");
      const workspaceId = folderId !== undefined
        ? folderId
        : options.workspace !== undefined
          ? parseNonNegativeIntegerOption(options.workspace, "--workspace")
          : binding?.workspaceId !== undefined
            ? parseNonNegativeIntegerOption(binding.workspaceId, "workspaceId")
            : undefined;
      const meta = await backend.createProject({
        name,
        description: options.description,
        coverUrl: options.coverUrl,
        teamId,
        folderId,
        workspaceId
      });
      console.log(JSON.stringify(meta, null, 2));
    }, libtvActionOptions(command)));

  project
    .command("list")
    .alias("ls")
    .description("项目列表")
    .option("-p, --page <n>", "页码", "1")
    .option("-s, --page-size <n>", "每页条数", "20")
    .option("-o, --order-by <field>", "排序方式", "updated_at_desc")
    .option("--name <text>", "名称关键字")
    .option("-t, --team-id <n>", "团队空间过滤")
    .option("-w, --workspace <n>", "项目（工作区）范围；0 = 根目录")
    .action((options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const binding = await readBinding(process.cwd());
      const workspaceId = options.workspace !== undefined
        ? parseNonNegativeIntegerOption(options.workspace, "--workspace")
        : binding?.workspaceId !== undefined
          ? parseNonNegativeIntegerOption(binding.workspaceId, "workspaceId")
          : undefined;
      const projects = await backend.listProjects({
        page: parsePositiveIntegerOption(options.page, "--page"),
        pageSize: parsePositiveIntegerOption(options.pageSize, "--page-size"),
        orderBy: options.orderBy,
        name: options.name,
        teamId: options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id"),
        workspaceId
      });
      console.log(renderProjectList(projects));
    }, libtvActionOptions(command)));

  project
    .command("update")
    .argument("<projectUuid>", "画布项目 UUID")
    .option("-n, --name <text>", "新项目名称")
    .option("-d, --description <text>", "新项目简介")
    .option("--cover-url <url>", "新封面图链接")
    .option("--folder-id <n>", "父文件夹 id")
    .action((projectUuid, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const meta = await backend.updateProject(projectUuid, {
        name: options.name,
        description: options.description,
        coverUrl: options.coverUrl,
        folderId: options.folderId === undefined ? undefined : parseNonNegativeIntegerOption(options.folderId, "--folder-id")
      });
      console.log(JSON.stringify(meta, null, 2));
    }, libtvActionOptions(command)));

  project
    .command("delete")
    .alias("rm")
    .argument("<projectUuid>", "画布项目 UUID")
    .option("-t, --team-id <n>", "团队空间 ID")
    .option("-y, --yes", "跳过二次确认：显式同意删除该画布项目（破坏性操作，不可恢复）", false)
    .action((projectUuid, options, command) => runCliAction(async () => {
      const teamId = options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id");
      if (options.yes !== true) {
        const nonInteractive = getOption(command, "nonInteractive") === true || getOption(command, "json") === true;
        if (!isNonInteractiveRuntime(nonInteractive)) {
          const confirmed = await runCliPrompt(
            () => confirm({
              message: `确定要删除画布项目 ${projectUuid} 吗？该操作会删除远端项目及其素材，不可恢复。`,
              default: false
            }),
            "交互提示已取消，未执行删除。如需跳过确认请显式传入 --yes。",
            { nonInteractive }
          );
          if (!confirmed) {
            throw new CliUserError(`已取消删除画布项目：${projectUuid}。未做任何修改；如需跳过确认请显式传入 --yes。`);
          }
        } else {
          throw new CliUserError(
            `删除画布项目 ${projectUuid} 是破坏性操作且不可恢复：非交互环境下必须显式传入 --yes 才会执行删除。`
          );
        }
      }
      const backend = await backendWithCredentials(command);
      await backend.deleteProject(projectUuid, teamId);
      console.log(`已删除项目 ${projectUuid}`);
    }, libtvActionOptions(command)));

  project
    .command("use")
    .argument("<project>", "画布项目 UUID")
    .description("将当前目录绑定到画布项目，并同步其所属项目/团队")
    .action((projectUuid, _options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const cwd = process.cwd();
      const detail = await backend.getProjectDetail(projectUuid);
      const workspaceId = detail.projectMeta?.folderId ?? detail.projectMeta?.projectSpaceId;
      let teamId: number | string | undefined;
      if (workspaceId) {
        try {
          const workspace = await backend.getWorkspaceDetail(workspaceId);
          teamId = workspace.teamId;
        } catch {
          teamId = undefined;
        }
      }
      await writeBinding(cwd, { projectUuid, workspaceId, teamId });
      console.log(JSON.stringify({ cwd, projectUuid, workspaceId, teamId }, null, 2));
    }, libtvActionOptions(command)));

  project
    .command("unuse")
    .description("解除当前目录与画布的绑定")
    .action((_options, command) => runCliAction(async () => {
      await clearBinding(process.cwd());
      console.log(JSON.stringify({ unbound: true }));
    }, libtvActionOptions(command)));

  project
    .argument("[projectUuid]", "画布项目 UUID")
    .description("画布摘要")
    .action((projectUuid, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const uuid = projectUuid ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!uuid) {
        throw new Error("缺少项目：请传入项目 UUID，或先执行 libtv project use <项目UUID>");
      }
      const detail = await backend.getProjectDetail(uuid);
      console.log(JSON.stringify({ projectUuid: detail.projectUuid, nodes: detail.nodes.length, edges: detail.edges.length }, null, 2));
    }, libtvActionOptions(command)));

  const workspace = libtv.command("workspace").description("项目（工作区）：新建、列表、更新、本地绑定(use/unuse)。一个项目下可容纳多张画布");
  workspace
    .command("create")
    .argument("<workspace>", "项目名称")
    .option("-d, --description <text>", "项目简介")
    .option("--cover-url <url>", "封面图 URL")
    .option("-t, --team-id <n>", "团队 ID")
    .action((name, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const workspace = await backend.createWorkspace({
        name,
        description: options.description,
        coverUrl: options.coverUrl,
        teamId: options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id")
      });
      console.log(JSON.stringify(workspace, null, 2));
    }, libtvActionOptions(command)));

  workspace
    .command("list")
    .alias("ls")
    .description("项目列表")
    .option("-p, --page <n>", "页码", "1")
    .option("-s, --page-size <n>", "每页条数", "20")
    .option("-o, --order-by <field>", "排序方式", "updated_at_desc")
    .option("--name <text>", "名称关键字")
    .option("-t, --team-id <n>", "团队空间过滤")
    .action((options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const result = await backend.listWorkspaces({
        page: parsePositiveIntegerOption(options.page, "--page"),
        pageSize: parsePositiveIntegerOption(options.pageSize, "--page-size"),
        orderBy: options.orderBy,
        name: options.name,
        teamId: options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id")
      });
      console.log(JSON.stringify(result, null, 2));
    }, libtvActionOptions(command)));

  workspace
    .command("update")
    .argument("<workspaceId>", "项目 ID")
    .option("-n, --name <text>", "新项目名称")
    .option("-d, --description <text>", "新项目简介")
    .option("--cover-url <url>", "封面图 URL")
    .option("-t, --team-id <n>", "团队 ID")
    .action((workspaceId, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const workspace = await backend.updateWorkspace(workspaceId, {
        name: options.name,
        description: options.description,
        coverUrl: options.coverUrl,
        teamId: options.teamId === undefined ? undefined : parseNonNegativeIntegerOption(options.teamId, "--team-id")
      });
      console.log(JSON.stringify(workspace, null, 2));
    }, libtvActionOptions(command)));

  workspace
    .command("use")
    .argument("<workspace>", "项目 ID")
    .description("将当前目录绑定到项目（工作区）：写入 workspaceId 与 teamId；不设置默认画布")
    .option("-t, --team-id <n>", "团队 ID")
    .action((workspaceId, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const workspace = await backend.getWorkspaceDetail(workspaceId);
      const teamId = options.teamId !== undefined ? parseNonNegativeIntegerOption(options.teamId, "--team-id") : workspace.teamId;
      await writeWorkspaceBinding(process.cwd(), String(workspace.id), teamId);
      console.log(JSON.stringify({ ok: true, cwd: process.cwd(), workspaceId: String(workspace.id), name: workspace.name, teamId }, null, 2));
    }, libtvActionOptions(command)));

  workspace
    .command("unuse")
    .description("解除当前目录与项目（工作区）的绑定")
    .action((_options, command) => runCliAction(async () => {
      const result = await clearWorkspaceBinding(process.cwd());
      console.log(JSON.stringify({ workspaceUnbound: true, remainingProjectUuid: result?.projectUuid ?? null }, null, 2));
    }, libtvActionOptions(command)));

  const node = libtv.command("node").description("画布节点：list/create/delete；默认用法操作已有节点");
  node
    .command("list")
    .description("列出画布节点")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "普通分组节点 ID 或展示名")
    .action((options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const nodes = await backend.listNodes(projectUuid, getOption(command, "group") as string | undefined);
      console.log(JSON.stringify({ projectUuid, count: nodes.length, nodes }, null, 2));
    }, libtvActionOptions(command)));

  node
    .command("create")
    .argument("<node>", "新节点展示名")
    .description("新建画布节点")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .requiredOption("-t, --type <type>", "节点类型：text、image、video、audio、group、script、video-clip")
    .option("--prompt <text>", "写入节点参数中的提示词")
    .option("-s, --set <pair>", "写入节点参数，可重复", collect, [])
    .option("-u, --update <pair>", "写入节点自身属性，可重复", collect, [])
    .option("--left <node>", "入边（确保），可重复", collect, [])
    .option("--left-add <node>", "入边（追加），可重复", collect, [])
    .option("--left-rm <node>", "入边（移除），可重复", collect, [])
    .option("--right <node>", "出边（确保），可重复", collect, [])
    .option("--right-add <node>", "出边（追加），可重复", collect, [])
    .option("--right-rm <node>", "出边（移除），可重复", collect, [])
    .option("--x <n>", "画布 X", "0")
    .option("--y <n>", "画布 Y", "0")
    .option("-r, --run", "创建成功后触发生成一次", false)
    .option("--allow-generation", "显式允许触发生成（-r/--run 会触发生成）", false)
    .action((name, options, command) => runCliAction(async () => {
      // Use the ancestor-aware getOption: the parent `node` command also defines
      // -r/--run and --allow-generation (for its default usage), and commander
      // lets the parent layer consume those flags before the create subcommand.
      if (getOption(command, "run") === true && getOption(command, "allowGeneration") !== true) {
        throw new Error("创建后触发生成会消耗真实额度，必须显式传入 --allow-generation");
      }
      const backend = await backendWithCredentials(command);
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const data = parsePairs(getOption(command, "update") as string[] | undefined);
      const params = parsePairs(getOption(command, "set") as string[] | undefined);
      const left = [
        ...((getOption(command, "left") as string[] | undefined) ?? []),
        ...((getOption(command, "leftAdd") as string[] | undefined) ?? [])
      ].filter(Boolean);
      const right = [
        ...((getOption(command, "right") as string[] | undefined) ?? []),
        ...((getOption(command, "rightAdd") as string[] | undefined) ?? [])
      ].filter(Boolean);
      const resolvedLeftNodes: Array<{ nodeKey: string; nodeType: string; url?: string }> = [];
      for (const ref of left) {
        const node = await backend.getNode(projectUuid, ref);
        if (!node) throw new Error(`未找到左侧节点: ${ref}`);
        const url = Array.isArray(node.data?.url) ? (node.data?.url as string[])[0] : undefined;
        resolvedLeftNodes.push({ nodeKey: node.nodeKey, nodeType: node.nodeType, url });
      }
      const resolvedLeft = resolvedLeftNodes.map((item) => item.nodeKey);
      const leftUrls: Record<string, string> = {};
      for (const item of resolvedLeftNodes) {
        if (item.url) leftUrls[item.nodeKey] = item.url;
      }
      const mixed = resolvedLeftNodes.some((item) => item.nodeType !== "image");
      const promptWithPlaceholders = replacePromptPlaceholders(getOption(command, "prompt") as string | undefined, left, mixed);
      const resolvedRight: string[] = [];
      for (const ref of right) {
        const node = await backend.getNode(projectUuid, ref);
        if (!node) throw new Error(`未找到右侧节点: ${ref}`);
        resolvedRight.push(node.nodeKey);
      }
      const groupRef = getOption(command, "group") as string | undefined;
      let groupNodeKey: string | undefined;
      if (groupRef) {
        const groupNode = await backend.getNode(projectUuid, groupRef);
        if (!groupNode) throw new Error(`未找到分组: ${groupRef}`);
        groupNodeKey = groupNode.nodeKey;
      }
      const result = await backend.createNode({
        projectUuid,
        name,
        type: getOption(command, "type") as string,
        prompt: promptWithPlaceholders,
        params,
        data,
        groupNodeKey,
        left: resolvedLeft,
        leftUrls,
        right: resolvedRight,
        x: parseFiniteNumberOption(getOption(command, "x") ?? "0", "--x"),
        y: parseFiniteNumberOption(getOption(command, "y") ?? "0", "--y"),
        run: getOption(command, "run") === true
      });
      console.log(JSON.stringify(result, null, 2));
    }, libtvActionOptions(command)));

  node
    .command("delete")
    .argument("<node>", "要删除的节点")
    .description("删除指定节点及其全部连线")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .action((ref, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const nodeDetail = await backend.getNode(projectUuid, ref);
      if (!nodeDetail) throw new Error(`未找到节点: ${ref}`);
      await backend.deleteNode(projectUuid, nodeDetail.nodeKey);
      console.log(`已删除节点 ${nodeDetail.nodeKey}`);
    }, libtvActionOptions(command)));

  node
    .argument("[node]", "目标节点 ID 或展示名")
    .description("默认用法：查询/更新已有节点")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .option("--prompt <text>", "写入节点参数中的提示词")
    .option("--name <text>", "将节点展示名更新为指定文本")
    .option("-s, --set <pair>", "写入节点参数，可重复", collect, [])
    .option("-u, --update <pair>", "写入节点自身属性，可重复", collect, [])
    .option("--left-add <node>", "入边（追加），可重复", collect, [])
    .option("--left-rm <node>", "入边（移除），可重复", collect, [])
    .option("--right-add <node>", "出边（追加），可重复", collect, [])
    .option("--right-rm <node>", "出边（移除），可重复", collect, [])
    .option("--x <n>", "画布 X")
    .option("--y <n>", "画布 Y")
    .option("--stdin", "显式从 stdin 读取 NDJSON 作为左侧引用节点（默认不读取 stdin）", false)
    .option("-r, --run", "主流程成功后触发生成一次", false)
    .option("--allow-generation", "显式允许触发生成（-r/--run 会触发生成）", false)
    .action((ref, options, command) => runCliAction(async () => {
      if (getOption(command, "run") === true && getOption(command, "allowGeneration") !== true) {
        throw new Error("更新后触发生成会消耗真实额度，必须显式传入 --allow-generation");
      }
      const backend = await backendWithCredentials(command);
      const projectUuid = options.project ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      if (!ref) {
        console.log("node 帮助：libtv node [node] [options]；子命令 list/create/delete");
        return;
      }
      const nextX = options.x !== undefined ? parseFiniteNumberOption(options.x, "--x") : undefined;
      const nextY = options.y !== undefined ? parseFiniteNumberOption(options.y, "--y") : undefined;
      const hasWrites =
        options.prompt ||
        options.name ||
        options.run === true ||
        options.set.length ||
        options.update.length ||
        options.leftAdd.length ||
        options.leftRm?.length ||
        options.rightAdd.length ||
        options.rightRm?.length ||
        nextX !== undefined ||
        nextY !== undefined;
      const stdinKeys = options.stdin === true ? await readStdinNodeKeys() : [];
      if (!hasWrites && stdinKeys.length === 0) {
        const detail = await backend.getNode(projectUuid, ref);
        if (!detail) throw new Error(`未找到节点: ${ref}`);
        console.log(JSON.stringify(detail, null, 2));
        return;
      }
      const detail = await backend.getNode(projectUuid, ref);
      if (!detail) throw new Error(`未找到节点: ${ref}`);
      const leftInputRefs = [...(options.leftAdd ?? []), ...stdinKeys];
      const leftAddNodes: Array<{ nodeKey: string; nodeType: string; url?: string }> = [];
      for (const leftRef of leftInputRefs) {
        const node = await backend.getNode(projectUuid, leftRef);
        if (!node) throw new Error(`未找到左侧节点: ${leftRef}`);
        const url = Array.isArray(node.data?.url) ? (node.data?.url as string[])[0] : undefined;
        leftAddNodes.push({ nodeKey: node.nodeKey, nodeType: node.nodeType, url });
      }
      const leftAddResolved = leftAddNodes.map((item) => item.nodeKey);
      const leftUrls: Record<string, string> = {};
      for (const item of leftAddNodes) {
        if (item.url) leftUrls[item.nodeKey] = item.url;
      }
      const mixed = leftAddNodes.some((item) => item.nodeType !== "image");
      const promptWithPlaceholders = replacePromptPlaceholders(options.prompt, leftInputRefs, mixed);
      const rightAddResolved: string[] = [];
      for (const rightRef of options.rightAdd ?? []) {
        const node = await backend.getNode(projectUuid, rightRef);
        if (!node) throw new CliUserError(`未找到右侧节点: ${rightRef}`);
        rightAddResolved.push(node.nodeKey);
      }
      const leftRemoveResolved: string[] = [];
      for (const leftRef of options.leftRm ?? []) {
        const node = await backend.getNode(projectUuid, leftRef);
        if (!node) throw new CliUserError(`未找到左侧待移除节点: ${leftRef}`);
        leftRemoveResolved.push(node.nodeKey);
      }
      const rightRemoveResolved: string[] = [];
      for (const rightRef of options.rightRm ?? []) {
        const node = await backend.getNode(projectUuid, rightRef);
        if (!node) throw new CliUserError(`未找到右侧待移除节点: ${rightRef}`);
        rightRemoveResolved.push(node.nodeKey);
      }
      const result = await backend.updateNode({
        projectUuid,
        nodeKey: detail.nodeKey,
        name: options.name,
        prompt: promptWithPlaceholders,
        params: parsePairs(options.set),
        data: parsePairs(options.update),
        leftAdd: leftAddResolved,
        leftUrls,
        leftRemove: leftRemoveResolved,
        rightAdd: rightAddResolved,
        rightRemove: rightRemoveResolved,
        ...(nextX !== undefined ? { x: nextX } : {}),
        ...(nextY !== undefined ? { y: nextY } : {}),
        run: options.run === true
      });
      console.log(JSON.stringify(result, null, 2));
    }, libtvActionOptions(command)));

  const group = libtv.command("group").description("普通分组：list/create/use/unuse；默认用法操作已有组");
  group
    .command("use")
    .argument("<group>", "分组节点 ID 或展示名")
    .description("将当前工作目录绑定到指定普通分组")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .action((groupRef, options, command) => runCliAction(async () => {
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      await writeGroupBinding(process.cwd(), groupRef);
      console.log(`已绑定默认分组 ${groupRef}`);
    }, libtvActionOptions(command)));

  group
    .command("unuse")
    .description("解除当前目录与默认分组的绑定")
    .action((_options, command) => runCliAction(async () => {
      await clearGroupBinding(process.cwd());
      console.log("已解除默认分组绑定");
    }, libtvActionOptions(command)));

  group
    .command("list")
    .description("列出画布普通分组")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .action((options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const groups = await backend.listGroups(projectUuid, getOption(command, "group") as string | undefined);
      console.log(JSON.stringify({ projectUuid, count: groups.length, groups }, null, 2));
    }, libtvActionOptions(command)));

  group
    .command("create")
    .argument("<group>", "新分组展示名")
    .description("新建普通分组")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .option("--node <node>", "待绑定子节点，可重复", collect, [])
    .option("-r, --run", "创建成功后整组生成一次", false)
    .option("--allow-generation", "显式允许触发生成（-r/--run 会触发生成）", false)
    .action((name, options, command) => runCliAction(async () => {
      const shouldRun = getOption(command, "run") === true;
      if (shouldRun && getOption(command, "allowGeneration") !== true) {
        throw new Error("整组触发生成会消耗真实额度，必须显式传入 --allow-generation");
      }
      const backend = await backendWithCredentials(command);
      const projectUuid = getOption(command, "project") as string | undefined ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const groupRef = getOption(command, "group") as string | undefined;
      let parentGroupNodeKey: string | undefined;
      if (groupRef) {
        const parentGroup = await backend.getNode(projectUuid, groupRef);
        if (!parentGroup) throw new CliUserError(`未找到父级分组: ${groupRef}`);
        parentGroupNodeKey = parentGroup.nodeKey;
      }
      const resolvedNodeKeys: string[] = [];
      for (const childRef of options.node ?? []) {
        const childNode = await backend.getNode(projectUuid, childRef);
        if (!childNode) throw new CliUserError(`未找到子节点: ${childRef}`);
        resolvedNodeKeys.push(childNode.nodeKey);
      }
      const created = await backend.createGroup({
        projectUuid,
        name,
        parentGroupNodeKey,
        nodeKeys: resolvedNodeKeys,
        run: shouldRun
      });
      console.log(JSON.stringify(created, null, 2));
    }, libtvActionOptions(command)));

  group
    .argument("[group]", "分组节点 ID 或展示名")
    .description("默认用法：查询已有分组")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .action((ref, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = options.project ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const groups = await backend.listGroups(projectUuid, options.group);
      const found = ref ? groups.find((group) => group.id === ref || group.name === ref) : groups[0];
      if (!found) throw new Error(`未找到分组: ${ref ?? "(默认)"}`);
      console.log(JSON.stringify(found, null, 2));
    }, libtvActionOptions(command)));

  const model = libtv.command("model").description("模型：search 在 supportModels 中检索；直接传模型 ID/名称拉取 schema");
  model
    .command("search")
    .argument("[name...]", "搜索词")
    .description("按关键词搜索模型")
    .option("-t, --type <node-type>", "节点类型：text、image、video、audio、script、storyboard")
    .action((nameArgs, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const models = await backend.listModels(options.type);
      const query = (nameArgs ?? []).join(" ").toLowerCase();
      const matches = query
        ? models.filter((model) => model.modelKey.toLowerCase().includes(query) || model.modelName.toLowerCase().includes(query))
        : models;
      console.log(JSON.stringify({ nodeType: options.type, query, matches }, null, 2));
    }, libtvActionOptions(command)));

  model
    .argument("[name...]", "模型 ID 或展示名")
    .description("拉取完整 tool_spec schema")
    .action((nameArgs, _options, command) => runCliAction(async () => {
      const ref = (nameArgs ?? []).join(" ");
      if (!ref) {
        throw new Error("缺少模型 ID 或名称。示例：libtv model qwen-3-vl-flash");
      }
      const backend = await backendWithCredentials(command);
      const schema = await backend.getModelSchema(ref);
      if (!schema) throw new Error(`未找到模型: ${ref}`);
      console.log(JSON.stringify(schema, null, 2));
    }, libtvActionOptions(command)));

  libtv
    .command("upload")
    .argument("<node>", "新资源节点显示名称")
    .description("媒体上传：上传文件并建资源节点")
    .option("-p, --project <project>", "目标项目 UUID")
    .option("-g, --group <group>", "父级普通分组")
    .option("--resource <path>", "本地媒体文件路径")
    .option("-f, --file <path>", "同 --resource")
    .option("-t, --type <kind>", "媒体种类：图片、视频或音频")
    .option("--x <n>", "画布 X", "0")
    .option("--y <n>", "画布 Y", "0")
    .action((name, options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = options.project ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      const filePath = options.resource ?? options.file;
      if (!filePath) throw new Error("请通过 --resource 或 -f/--file 传入本地媒体文件路径");
      const kind = options.type ?? inferMediaKind(filePath);
      const result = await backend.uploadAsset({
        projectUuid,
        nodeName: name,
        filePath,
        kind,
        groupNodeKey: options.group,
        x: parseFiniteNumberOption(options.x, "--x"),
        y: parseFiniteNumberOption(options.y, "--y")
      });
      console.log(JSON.stringify(result, null, 2));
    }, libtvActionOptions(command)));

  libtv
    .command("download")
    .description("下载节点资源到本地")
    .requiredOption("-n, --node <node>", "目标节点 id 或显示名")
    .option("-p, --project <project>", "项目 UUID")
    .option("-g, --group <node>", "限定在普通分组子节点范围内")
    .option("-o, --out <dir>", "输出目录", process.cwd())
    .option("--without-ai-watermark", "偏好不添加 AI 水印", false)
    .option("--vip", "声明当前账号为会员", false)
    .action((options, command) => runCliAction(async () => {
      const backend = await backendWithCredentials(command);
      const projectUuid = options.project ?? (await readBinding(process.cwd()))?.projectUuid;
      if (!projectUuid) throw new Error("缺少项目：请使用 -p/--project 或先 libtv project use");
      let node: Awaited<ReturnType<LibTvBackend["getNode"]>>;
      if (options.group) {
        const groups = await backend.listGroups(projectUuid);
        const matchedGroup =
          groups.find((item) => item.id === options.group) ??
          groups.find((item) => item.name === options.group);
        if (!matchedGroup) {
          throw new CliUserError(`未找到分组: ${options.group}`);
        }
        const scopedNodes = (await backend.listNodes(projectUuid, matchedGroup.id)).filter(
          (candidate) => candidate.id !== matchedGroup.id
        );
        const matchedNode =
          scopedNodes.find((candidate) => candidate.id === options.node) ??
          scopedNodes.find((candidate) => candidate.name === options.node);
        if (!matchedNode) {
          throw new CliUserError(`分组 ${options.group} 中未找到节点: ${options.node}`);
        }
        node = await backend.getNode(projectUuid, matchedNode.id);
      } else {
        node = await backend.getNode(projectUuid, options.node);
      }
      if (!node) throw new Error(`未找到节点: ${options.node}`);
      const urls = (node.data?.url ?? []) as string[];
      if (urls.length === 0) {
        throw new Error(`节点没有可下载的媒体 URL: ${node.nodeKey}`);
      }
      const outputDir = path.resolve(options.out);
      await fs.ensureDir(outputDir);
      const isMock = getAncestorOption(command, "mock") === true;
      if (!isMock && (options.withoutAiWatermark || options.vip || urls.length > 1)) {
        const safeNodeKey = assertSafeExternalCliArg(node.nodeKey, "节点 ID");
        const safeProjectUuid = assertSafeExternalCliArg(projectUuid, "项目 UUID");
        const binary = await ensureLocalLibtvBinary();
        const cliBaseUrl = getAncestorOption(command, "baseUrl") as string | undefined;
        const effectiveAccountBase = cliBaseUrl ?? process.env.LIBTV_API_BASE_URL ?? DEFAULT_LIBTV_ACCOUNT_BASE_URL;
        const effectiveCanvasBase = process.env.LIBTV_CANVAS_API_BASE_URL ?? DEFAULT_LIBTV_CANVAS_BASE_URL;
        const hasCustomBaseUrl =
          effectiveAccountBase.replace(/\/+$/u, "") !== DEFAULT_LIBTV_ACCOUNT_BASE_URL ||
          effectiveCanvasBase.replace(/\/+$/u, "") !== DEFAULT_LIBTV_CANVAS_BASE_URL;
        const childEnv: NodeJS.ProcessEnv | undefined = hasCustomBaseUrl
          ? {
              ...process.env,
              LIBTV_API_BASE_URL: effectiveAccountBase,
              LIBTV_CANVAS_API_BASE_URL: effectiveCanvasBase
            }
          : undefined;
        if (hasCustomBaseUrl) {
          console.error(
            `[libtv] 警告：当前配置了自定义 API 地址（account=${effectiveAccountBase}, canvas=${effectiveCanvasBase}），已通过环境变量透传，但外部 libtv CLI 可能忽略自定义 --base-url 并连接默认地址。`
          );
        }
        const args = [
          "download",
          "-n",
          safeNodeKey,
          "-p",
          safeProjectUuid,
          "-o",
          outputDir,
          ...(options.withoutAiWatermark ? ["--without-ai-watermark"] : []),
          ...(options.vip ? ["--vip"] : [])
        ];
        const { stdout } = await execLocalLibtvBinary(binary, args, {
          timeoutMs: DEFAULT_LOCAL_LIBTV_TIMEOUT_MS,
          ...(childEnv ? { env: childEnv } : {})
        });
        console.log(stdout.trim());
        return;
      }
      const saved: string[] = [];
      const safeNodeBase = sanitizeMediaFileNameBase(node.name, "node");
      const mockFetch = isMock ? createMockDownloadFetch() : undefined;
      for (const [index, url] of urls.entries()) {
        const fileNameBase = `${safeNodeBase}${urls.length > 1 ? `-${index + 1}` : ""}`;
        const result = await saveUrlOutput(url, {
          outputDir,
          fileNameBase,
          ...(mockFetch ? { fetchImpl: mockFetch } : {})
        });
        if (result.status !== "saved") {
          throw new Error(result.status === "failed" ? result.error : `下载失败 ${redactUrlForLog(url)}: 没有可用地址`);
        }
        saved.push(result.path);
      }
      console.log(JSON.stringify({ nodeKey: node.nodeKey, outputDir, saved }, null, 2));
    }, libtvActionOptions(command)));

  libtv
    .command("plan")
    .description("解析本地 Step 2/3，输出 LibTV 素材执行计划")
    .option("--project <path>", "本地项目目录")
    .action((options, command) => runCliAction(async () => {
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const plan = await buildPlan(projectRoot);
      const binding = await readBinding(projectRoot);
      console.log(renderPlan(plan, binding?.projectUuid));
    }, libtvActionOptions(command)));

  libtv
    .command("apply")
    .description("按计划幂等执行：上传锚点、生成关键帧、生成视频；真实生成必须显式 --allow-generation")
    .option("--project <path>", "本地项目目录")
    .option("--dry-run", "只输出操作计划，不调用画布", false)
    .option("--allow-generation", "显式允许关键帧/视频真实生成", false)
    .option("--poll-interval <ms>", "生成进度轮询间隔", "2000")
    .option("--timeout <ms>", "单节点生成超时", "1200000")
    .option("--retry <id>", "只重试指定已确认失败节点，可重复（status=unknown 将被拒绝以免重复计费）", collect, [])
    .option("--target <id>", "只执行指定镜头组／镜头／关键帧，可重复或用逗号分隔（小批量）", collect, [])
    .option("--json", "输出 JSON 结果", false)
    .option("--only <kind>", "只执行 anchors|keyframes|videos，可重复", collect, [])
    .action((options, command) => runCliAction(async () => {
      // 生成门禁在鉴权之前（I6）：缺 --allow-generation 时先报门禁提示，
      // 不让凭据错误（如未登录）抢在前面，导致门禁文案本身无法验证。
      const only = parseOnlyOption(options.only, ["anchors", "keyframes", "videos"] as const, "libtv apply");
      const willRunGenerationSections =
        options.dryRun !== true &&
        (only === undefined || only.some((kind) => kind === "keyframes" || kind === "videos"));
      if (willRunGenerationSections && options.allowGeneration !== true) {
        throw new CliUserError(
          "关键帧/视频生成会消耗真实额度，必须显式传入 --allow-generation；只想预演请加 --dry-run。"
        );
      }
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const isMock = getAncestorOption(command, "mock") === true;
      const backend = options.dryRun === true ? undefined : await backendWithCredentials(command);
      const retryIds = options.retry.length > 0 ? options.retry : undefined;
      const result = await applyPlan(projectRoot, backend, {
        dryRun: options.dryRun === true,
        allowGeneration: options.allowGeneration === true,
        only,
        targets: options.target.length > 0 ? options.target : undefined,
        retryIds,
        pollIntervalMs: parsePositiveIntegerOption(options.pollInterval, "--poll-interval"),
        timeoutMs: parsePositiveIntegerOption(options.timeout, "--timeout"),
        ...(isMock ? { fetchImpl: createMockDownloadFetch() } : {})
      });
      if (getOption(command, "json") === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(renderApplySummary(result));
      }
      if (
        result.summary.keyframes.failed > 0 ||
        result.summary.videos.failed > 0 ||
        result.summary.keyframes.unknown > 0 ||
        result.summary.videos.unknown > 0 ||
        result.summary.keyframes.downloadFailed > 0 ||
        result.summary.videos.downloadFailed > 0
      ) {
        process.exitCode = 1;
      }
    }, libtvActionOptions(command)));

  libtv
    .command("redownload")
    .description("只补下载已生成但本地没存下来的产物；不会重新触发生成")
    .option("--project <path>", "本地项目目录")
    .option("--id <id>", "只补指定节点，可重复", collect, [])
    .option("--target <id>", "只补指定镜头组／镜头／关键帧，可重复或用逗号分隔", collect, [])
    .option("--only <kind>", "只补 keyframes|videos，可重复", collect, [])
    .action((options, command) => runCliAction(async () => {
      const only = parseOnlyOption(options.only, ["keyframes", "videos"] as const, "libtv redownload");
      const isMock = getAncestorOption(command, "mock") === true;
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const result = await redownloadLibTvOutputs(projectRoot, {
        ids: options.id.length > 0 ? options.id : undefined,
        targets: options.target.length > 0 ? options.target : undefined,
        only,
        ...(isMock ? { fetchImpl: createMockDownloadFetch() } : {})
      });
      console.log(renderRedownloadSummary(result));
      if (result.failed > 0) process.exitCode = 1;
    }, libtvActionOptions(command)));

  libtv
    .command("pull")
    .description("只拉取远端已有结果落盘：单点/小批量，不创建节点、不生成、不消耗额度")
    .option("--project <path>", "本地项目目录")
    .option("--target <id>", "只拉取指定镜头组／镜头／关键帧，可重复或用逗号分隔", collect, [])
    .option("--only <kind>", "只拉取 keyframes|videos，可重复", collect, [])
    .action((options, command) => runCliAction(async () => {
      const only = parseOnlyOption(options.only, ["keyframes", "videos"] as const, "libtv pull");
      const isMock = getAncestorOption(command, "mock") === true;
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const targets = options.target.length > 0 ? options.target : undefined;
      const result = await pullLibTvTargets(projectRoot, {
        targets,
        only,
        ...(isMock ? { fetchImpl: createMockDownloadFetch() } : {})
      });
      console.log(`拉取范围：${describeLibTvTargets(targets)}`);
      console.log(renderPullSummary(result));
      if (result.failed > 0) process.exitCode = 1;
    }, libtvActionOptions(command)));

  libtv
    .command("status")
    .description("对比本地计划/镜像与画布实际节点（并对进行中/状态未知任务只读查询远端进度）")
    .option("--project <path>", "本地项目目录")
    .action((options, command) => runCliAction(async () => {
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const backend = await backendWithCredentials(command);
      const status = await buildStatus(projectRoot, backend);
      console.log(renderStatus(status));
    }, libtvActionOptions(command)));

  libtv
    .command("verify")
    .description("校验 LibTV 素材链路一致性（只读）")
    .option("--project <path>", "本地项目目录")
    .option("--remote", "同时检查画布远端节点", false)
    .action((options, command) => runCliAction(async () => {
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const backend = options.remote === true ? await backendWithCredentials(command) : undefined;
      const issues = await verifyLibtvProject(projectRoot, backend);
      console.log(renderVerifyIssues(issues));
      if (issues.length > 0) process.exitCode = 1;
    }, libtvActionOptions(command)));

  libtv
    .command("verify-order")
    .description("校验 LibTV 节点引用顺序与提示词占位符（只读）")
    .option("--project <path>", "本地项目目录")
    .option("--write-contract", "把当前节点顺序写成合同文件", false)
    .action((options, command) => runCliAction(async () => {
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const backend = await backendWithCredentials(command);
      if (options.writeContract) {
        const contractPath = await writeOrderContracts(projectRoot, backend);
        console.log(`已写入顺序合同: ${contractPath}`);
        return;
      }
      const issues = await verifyLibtvOrder(projectRoot, backend);
      console.log(renderOrderVerifyIssues(issues));
      if (issues.length > 0) process.exitCode = 1;
    }, libtvActionOptions(command)));

  libtv
    .command("approve")
    .description("将本地镜像中的图片节点标记为最终采用（支持关键帧和锚点精修版）")
    .argument("<id>", "图片节点 ID：关键帧 group-001/shot-001/keyframe-01，或锚点 @角色名三视图")
    .option("--project <path>", "本地项目目录")
    .action((id, options, command) => runCliAction(async () => {
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const { lastValidRefine } = await approveImageNode(projectRoot, id);
      console.log(`已通过图片节点 ${id}${lastValidRefine ? `（精修版 ${lastValidRefine.refineNodeId}）` : ""}`);
    }, libtvActionOptions(command)));

  libtv
    .command("review")
    .description("记录人工审阅决策：直接可用 / 需要精修 / 需要重生成")
    .argument("<id>", "图片节点 ID，例如 group-001/shot-001/keyframe-01 或 @角色名三视图")
    .requiredOption("--decision <decision>", "direct | refine | regenerate")
    .option("--feedback <text>", "用户反馈的问题点与调整指令")
    .option("--project <path>", "本地项目目录")
    .action((id, options, command) => runCliAction(async () => {
      const decision = options.decision as string;
      if (!["direct", "refine", "regenerate"].includes(decision)) {
        throw new Error(`Invalid --decision: ${decision}. Expected direct, refine, or regenerate.`);
      }
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const result = await recordReview(projectRoot, id, {
        decision: decision as "direct" | "refine" | "regenerate",
        feedback: options.feedback
      });
      const label = result.target.kind === "keyframe" ? result.target.item.keyframeId : result.target.item.token;
      console.log(`已记录 ${label} 审阅决策: ${decision}${options.feedback ? ` | ${options.feedback}` : ""}`);
    }, libtvActionOptions(command)));

  libtv
    .command("refine")
    .description("基于人工反馈创建 GPT Image 2（lib-image-2）精修节点")
    .argument("<id>", "图片节点 ID，例如 group-001/shot-001/keyframe-01 或 @角色名三视图")
    .requiredOption("--instruction <text>", "本次精修的中文修改指令")
    .option("--base <base>", "精修基准：first=回到首版；current=基于当前轮", "first")
    .option("--allow-generation", "显式允许触发生成", false)
    .option("--project <path>", "本地项目目录")
    .option("--poll-interval <ms>", "生成进度轮询间隔", "2000")
    .option("--timeout <ms>", "单节点生成超时", "1200000")
    .option("--retry", "重试最近一次失败的精修轮（复用已有精修节点）", false)
    .option("--x <n>", "画布 X 坐标，默认放在原图右侧")
    .option("--y <n>", "画布 Y 坐标，默认与原图同 Y")
    .action((id, options, command) => runCliAction(async () => {
      if (options.allowGeneration !== true) {
        throw new Error("精修会触发真实生成，必须显式传入 --allow-generation");
      }
      const projectRoot = await resolveProjectRoot(options.project, process.cwd());
      const backend = await backendWithCredentials(command);
      if (options.base !== "first" && options.base !== "current") {
        throw new CliUserError(`无效的 --base 参数: ${String(options.base)}，只能是 first 或 current`);
      }
      const base = options.base;
      const isMock = getAncestorOption(command, "mock") === true;
      const result = await runRefine(projectRoot, backend, id, {
        allowGeneration: true,
        base,
        instruction: options.instruction,
        retry: options.retry === true,
        pollIntervalMs: parsePositiveIntegerOption(options.pollInterval, "--poll-interval"),
        timeoutMs: parsePositiveIntegerOption(options.timeout, "--timeout"),
        x: options.x !== undefined ? parseFiniteNumberOption(options.x, "--x") : undefined,
        y: options.y !== undefined ? parseFiniteNumberOption(options.y, "--y") : undefined,
        ...(isMock ? { fetchImpl: createMockDownloadFetch() } : {})
      });
      console.log(`已创建精修节点 ${result.refineNodeId} (round ${result.round})`);
    }, libtvActionOptions(command)));
}
