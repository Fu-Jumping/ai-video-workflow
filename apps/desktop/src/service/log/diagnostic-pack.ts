import { lstat, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { humanText } from "../persist/human-projection.js";
import { atomicWriteFile, AtomicWriteError } from "../project/atomic-write.js";
import type { TaskView } from "../tasks/types.js";
import type { AppSettingsView } from "../settings/types.js";
import { listRedactedSecrets, redactSecrets } from "./secret-redactor.js";

export const DIAGNOSTIC_ENTRY_NAMES = [
  "脱敏运行日志.jsonl",
  "最近崩溃摘要.json",
  "环境与模型连通自检摘要.json",
  "最近任务状态码摘要.json",
] as const;

export type DiagnosticEntryName = (typeof DIAGNOSTIC_ENTRY_NAMES)[number];

export const MAX_DIAGNOSTIC_LOG_LINES = 400;
export const MAX_DIAGNOSTIC_TASKS = 50;
export const MAX_DIAGNOSTIC_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
export const MAX_DIAGNOSTIC_ZIP_BYTES = 1 * 1024 * 1024;

export interface DiagnosticRedlineCheck {
  id:
    | "no-plaintext-secrets"
    | "no-local-paths"
    | "no-raw-creative-or-chat-text"
    | "no-project-file-contents"
    | "bounded-size";
  label: string;
  passed: boolean;
  detail?: string;
}

export interface DiagnosticPreviewEntry {
  name: DiagnosticEntryName;
  sizeBytes: number;
  preview: string;
}

export interface DiagnosticPreviewResult {
  ok: boolean;
  fileName: string;
  generatedAt: string;
  entries: DiagnosticPreviewEntry[];
  checks: DiagnosticRedlineCheck[];
  error?: { code: string; message: string };
}

export interface DiagnosticExportResult {
  ok: boolean;
  fileName?: string;
  path?: string;
  directory?: string;
  sizeBytes?: number;
  generatedAt: string;
  checks: DiagnosticRedlineCheck[];
  error?: { code: string; message: string };
}

export interface DiagnosticBuildInput {
  logsDirectory?: string | null;
  settingsDirectory?: string | null;
  projectRoot?: string | null;
  settings?: AppSettingsView | null;
  tasks?: readonly TaskView[];
  serviceHealth?: { status: string; version?: string; port?: number | null } | null;
  now?: () => Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * 零外部依赖构建标准 ZIP（DEFLATE + UTF-8 文件名标记 0x0800 + CRC32 + Central Directory + EOCD）。
 */
export function buildZipArchive(
  entries: ReadonlyArray<{ name: string; content: string | Buffer }>,
  date = new Date(),
): Buffer {
  const { dosTime, dosDate } = toDosTimeDate(date);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const compressedBuf = deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressedBuf);
    centralParts.push(central);
    offset += local.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function formatDiagnosticFileName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `avw-diagnostic-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}.zip`;
}

function sanitizeJsonValue(value: unknown, key = ""): unknown {
  if (/(token|secret|pass(?:word|wd)?|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|authorization|credential|cookie|useruuid|webid)/iu.test(key)) {
    return "[凭据已隐藏]";
  }
  if (typeof value === "string") {
    // 仅纯路由接口路径（key === "path" 且无查询串/本机路径）保留路径形态，且仍经过凭据脱敏。
    if (key === "path" && /^\/api\/[A-Za-z0-9/_-]+$/u.test(value)) {
      return redactSecrets(value, "[凭据已隐藏]");
    }
    return humanText(redactSecrets(value, "[凭据已隐藏]"));
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        humanText(redactSecrets(k, "[凭据已隐藏]")),
        sanitizeJsonValue(v, k),
      ]),
    );
  }
  return value;
}

async function readSanitizedLogLines(logsDir: string | null | undefined): Promise<string> {
  if (!logsDir) return "";
  const candidates = [path.join(logsDir, "application.jsonl.1"), path.join(logsDir, "application.jsonl")];
  const collected: string[] = [];
  for (const file of candidates) {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/u)) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        collected.push(JSON.stringify(sanitizeJsonValue(parsed)));
      } catch {
        collected.push(JSON.stringify({ note: humanText(redactSecrets(line)) }));
      }
    }
  }
  return collected.slice(-MAX_DIAGNOSTIC_LOG_LINES).map((line) => `${line}\n`).join("");
}

async function readSanitizedIncident(logsDir: string | null | undefined): Promise<string> {
  if (!logsDir) {
    return `${JSON.stringify({ hasIncident: false, incident: null }, null, 2)}\n`;
  }
  try {
    const raw = await readFile(path.join(logsDir, "last-incident.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return `${JSON.stringify(
      {
        hasIncident: true,
        incident: {
          at: typeof parsed.at === "string" ? parsed.at : null,
          kind: typeof parsed.kind === "string" ? parsed.kind : "unknown",
          recoverable: typeof parsed.recoverable === "boolean" ? parsed.recoverable : null,
          message: typeof parsed.message === "string" ? humanText(redactSecrets(parsed.message)) : "",
        },
      },
      null,
      2,
    )}\n`;
  } catch {
    return `${JSON.stringify({ hasIncident: false, incident: null }, null, 2)}\n`;
  }
}

function buildEnvironmentSummary(input: DiagnosticBuildInput, generatedAt: string): string {
  const settings = input.settings ?? null;
  const payload = {
    generatedAt,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    electronVersion: process.versions.electron ?? null,
    osRelease: os.release(),
    service: input.serviceHealth
      ? {
          status: input.serviceHealth.status,
          version: input.serviceHealth.version ?? null,
          port: input.serviceHealth.port ?? null,
        }
      : null,
    settingsSummary: settings
      ? {
          writeMode: settings.writeMode.value,
          themeMode: settings.themeMode,
          localeMode: settings.localeMode ?? "system",
          externalFfmpegPathConfigured: Boolean(settings.externalFfmpegPath),
          defaultWorkspaceDirConfigured: Boolean(settings.defaultWorkspaceDir),
          hasProjectOpen: Boolean(input.projectRoot),
        }
      : null,
  };
  return `${JSON.stringify(sanitizeJsonValue(payload), null, 2)}\n`;
}

function buildTaskStatusSummary(tasks: readonly TaskView[], generatedAt: string): string {
  const recent = tasks.slice(-MAX_DIAGNOSTIC_TASKS).map((task) => ({
    id: task.id,
    type: task.type,
    state: task.state,
    flags: [...task.flags],
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    stages: task.stages.map((stage) => ({ name: stage.name, status: stage.status })),
    resultOk: task.result === undefined ? null : task.result.ok,
    errorCode: task.result?.ok === false ? task.result.error.code : null,
  }));
  return `${JSON.stringify({ generatedAt, totalTasks: tasks.length, recent }, null, 2)}\n`;
}

const REDACTED_SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/iu,
  /\bAIza[A-Za-z0-9_-]{10,}/u,
  /\bgh[pous]_[A-Za-z0-9]{10,}/u,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/u,
  /(https?:\/\/)(?!\[(?:凭据已隐藏|REDACTED)\](?::\[(?:凭据已隐藏|REDACTED)\])?@)[^/\s:@"'`<>]+:[^/\s:@"'`<>]+@/iu,
  /\bBearer\s+(?!\[(?:凭据已隐藏|REDACTED)\])[^\s,;"}]+/iu,
  /[?&](?:key|api[-_]?key|token|access_token|refresh_token|signature|x-amz-signature|x-amz-security-token|x-oss-signature|x-tos-signature|secret|auth)=(?!\[(?:凭据已隐藏|REDACTED)\])[^&\s"'<>]+/iu,
];

const LOCAL_PATH_LEAK_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z])[A-Za-z]:[\\/]/u,
  /\\\\[^\s\\]+\\/u,
  /file:\/\/\//iu,
  /(?:^|[\s"'(=])\/(?:Users|home)\/[^\s"'<>]+/u,
];

const FORBIDDEN_CREATIVE_OR_CHAT_KEYS = new Set([
  "question",
  "messages",
  "prompt",
  "script",
  "storyboard",
  "systemPrompt",
  "responseText",
  "assistantMessage",
  "userMessage",
  "newGoal",
  "documentContent",
  "filesContent",
  "rawContent",
]);

function hasForbiddenObjectKeys(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = hasForbiddenObjectKeys(item);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CREATIVE_OR_CHAT_KEYS.has(k)) return k;
      const hit = hasForbiddenObjectKeys(v);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** 校验诊断包 5 条隐私与体积红线。 */
export function validateDiagnosticRedlines(
  files: ReadonlyArray<{ name: DiagnosticEntryName; content: string }>,
  zipSizeBytes?: number,
): DiagnosticRedlineCheck[] {
  const combined = files.map((file) => file.content).join("\n");
  const registeredSecrets = listRedactedSecrets();
  const leakedSecret = registeredSecrets.find((secret) => combined.includes(secret));
  const patternSecret = REDACTED_SECRET_LEAK_PATTERNS.find((pattern) => pattern.test(combined));

  const pathLeak = LOCAL_PATH_LEAK_PATTERNS.find((pattern) => pattern.test(combined));

  let forbiddenKey: string | null = null;
  for (const file of files) {
    const lines = file.name.endsWith(".jsonl") ? file.content.split(/\r?\n/u).filter(Boolean) : [file.content];
    for (const line of lines) {
      try {
        const hit = hasForbiddenObjectKeys(JSON.parse(line) as unknown);
        if (hit !== null) {
          forbiddenKey = `${file.name}:${hit}`;
          break;
        }
      } catch {
        // 非 JSON 行继续由上层内容策略覆盖
      }
    }
    if (forbiddenKey !== null) break;
  }

  const totalBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);
  const onlyAllowedEntries =
    files.length === DIAGNOSTIC_ENTRY_NAMES.length &&
    files.every((file, index) => file.name === DIAGNOSTIC_ENTRY_NAMES[index]);
  const sizeOk =
    totalBytes <= MAX_DIAGNOSTIC_UNCOMPRESSED_BYTES &&
    (zipSizeBytes === undefined || zipSizeBytes <= MAX_DIAGNOSTIC_ZIP_BYTES);

  return [
    {
      id: "no-plaintext-secrets",
      label: "不含 API Key / Token 等密钥明文",
      passed: leakedSecret === undefined && patternSecret === undefined,
      ...(leakedSecret !== undefined || patternSecret !== undefined
        ? { detail: "检测到潜在密钥明文，已拦截导出" }
        : {}),
    },
    {
      id: "no-local-paths",
      label: "不含本机盘符或用户主目录路径",
      passed: pathLeak === undefined,
      ...(pathLeak !== undefined ? { detail: "检测到潜在本机路径，已拦截导出" } : {}),
    },
    {
      id: "no-raw-creative-or-chat-text",
      label: "不含未脱敏聊天、提示词或剧本文本",
      passed: forbiddenKey === null,
      ...(forbiddenKey !== null ? { detail: `检测到敏感字段 ${forbiddenKey}` } : {}),
    },
    {
      id: "no-project-file-contents",
      label: "不含创作项目作品正文内容（仅允许 4 份结构化摘要）",
      passed: onlyAllowedEntries && forbiddenKey === null,
      ...(!onlyAllowedEntries ? { detail: "诊断包条目清单超出约定范围" } : {}),
    },
    {
      id: "bounded-size",
      label: "诊断文件体积处于安全上限内",
      passed: sizeOk,
      ...(!sizeOk ? { detail: "诊断包体积超过上限" } : {}),
    },
  ];
}

export function resolveDiagnosticsDirectory(settingsDirectory: string): string {
  return path.join(path.resolve(settingsDirectory), "diagnostics");
}

function isInsideDirectory(parentDir: string, candidateDir: string): boolean {
  const norm = (value: string) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value));
  const parent = norm(parentDir);
  const candidate = norm(candidateDir);
  if (parent === candidate) return true;
  const rel = path.relative(parent, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolveWithDeepestExistingAncestor(target: string): Promise<string> {
  const missingSegments: string[] = [];
  let cursor = path.resolve(target);
  for (;;) {
    try {
      const realAncestor = await realpath(cursor);
      return missingSegments.length === 0
        ? realAncestor
        : path.join(realAncestor, ...missingSegments.reverse());
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(target);
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function buildDiagnosticEntries(input: DiagnosticBuildInput): Promise<{
  generatedAt: string;
  nowDate: Date;
  files: Array<{ name: DiagnosticEntryName; content: string }>;
}> {
  const nowDate = (input.now ?? (() => new Date()))();
  const generatedAt = nowDate.toISOString();
  const [logsText, incidentText] = await Promise.all([
    readSanitizedLogLines(input.logsDirectory),
    readSanitizedIncident(input.logsDirectory),
  ]);
  const envText = buildEnvironmentSummary(input, generatedAt);
  const tasksText = buildTaskStatusSummary(input.tasks ?? [], generatedAt);

  return {
    nowDate,
    generatedAt,
    files: [
      { name: "脱敏运行日志.jsonl", content: logsText },
      { name: "最近崩溃摘要.json", content: incidentText },
      { name: "环境与模型连通自检摘要.json", content: envText },
      { name: "最近任务状态码摘要.json", content: tasksText },
    ],
  };
}

/** 只读预览诊断日志包内容与 5 条隐私红线自检结果（100% 零落盘）。 */
export async function previewDiagnosticPack(input: DiagnosticBuildInput): Promise<DiagnosticPreviewResult> {
  const { nowDate, generatedAt, files } = await buildDiagnosticEntries(input);
  const fileName = formatDiagnosticFileName(nowDate);
  const checks = validateDiagnosticRedlines(files);
  const failed = checks.filter((check) => !check.passed);
  const entries: DiagnosticPreviewEntry[] = files.map((file) => ({
    name: file.name,
    sizeBytes: Buffer.byteLength(file.content, "utf8"),
    preview: file.content,
  }));
  if (failed.length > 0) {
    return {
      ok: false,
      fileName,
      generatedAt,
      entries: [],
      checks,
      error: {
        code: "diagnostic-redline-failed",
        message: `隐私保护自检未通过（${failed.map((item) => item.label).join("、")}），已阻断诊断预览。`,
      },
    };
  }
  return { ok: true, fileName, generatedAt, entries, checks };
}

/** 打包并原子写入 `<settingsDirectory>/diagnostics/avw-diagnostic-YYYYMMDD-HHMM.zip`。 */
export async function exportDiagnosticPack(
  input: DiagnosticBuildInput & { settingsDirectory: string | null | undefined },
): Promise<DiagnosticExportResult> {
  const nowDate = (input.now ?? (() => new Date()))();
  const generatedAt = nowDate.toISOString();
  if (!input.settingsDirectory || input.settingsDirectory.trim().length === 0) {
    return {
      ok: false,
      generatedAt,
      checks: [],
      error: { code: "diagnostic-dir-unavailable", message: "当前运行模式未设置应用配置目录，无法导出诊断日志包。" },
    };
  }
  const diagnosticsDir = resolveDiagnosticsDirectory(input.settingsDirectory);
  let diagnosticsStat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    diagnosticsStat = await lstat(diagnosticsDir);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return {
        ok: false,
        generatedAt,
        checks: [],
        error: {
          code: "diagnostic-path-unsafe",
          message: "无法核验诊断目录安全性，已阻止导出。",
        },
      };
    }
  }
  if (diagnosticsStat !== null && (diagnosticsStat.isSymbolicLink() || !diagnosticsStat.isDirectory())) {
    return {
      ok: false,
      generatedAt,
      checks: [],
      error: { code: "diagnostic-path-unsafe", message: "诊断目录为符号链接或非目录，已阻止导出。" },
    };
  }
  if (input.projectRoot) {
    let realProjectRoot: string;
    let resolvedDiagnosticsDir: string;
    try {
      realProjectRoot = await realpath(input.projectRoot);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return {
          ok: false,
          generatedAt,
          checks: [],
          error: { code: "diagnostic-path-unsafe", message: "无法核验创作项目根目录安全性，已阻止导出。" },
        };
      }
      realProjectRoot = path.resolve(input.projectRoot);
    }
    try {
      resolvedDiagnosticsDir = await resolveWithDeepestExistingAncestor(diagnosticsDir);
    } catch {
      return {
        ok: false,
        generatedAt,
        checks: [],
        error: { code: "diagnostic-path-unsafe", message: "无法核验诊断目录祖先安全性，已阻止导出。" },
      };
    }
    if (
      isInsideDirectory(input.projectRoot, diagnosticsDir)
      || isInsideDirectory(realProjectRoot, resolvedDiagnosticsDir)
    ) {
      return {
        ok: false,
        generatedAt,
        checks: [],
        error: { code: "diagnostic-path-unsafe", message: "诊断日志包禁止写入创作项目目录。" },
      };
    }
  }

  const built = await buildDiagnosticEntries({ ...input, now: () => nowDate });
  const fileName = formatDiagnosticFileName(built.nowDate);
  const zipBuffer = buildZipArchive(built.files, built.nowDate);
  const checks = validateDiagnosticRedlines(built.files, zipBuffer.length);
  const failed = checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    return {
      ok: false,
      generatedAt: built.generatedAt,
      checks,
      error: {
        code: "diagnostic-redline-failed",
        message: `隐私保护自检未通过（${failed.map((item) => item.label).join("、")}），已阻止导出诊断日志包。`,
      },
    };
  }

  const destination = path.join(diagnosticsDir, fileName);
  try {
    await atomicWriteFile(destination, zipBuffer, { allowedRoot: diagnosticsDir, rejectSymlinkRoot: true });
  } catch (error: unknown) {
    const code = error instanceof AtomicWriteError ? error.code : "diagnostic-write-failed";
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      generatedAt: built.generatedAt,
      checks,
      error: {
        code,
        message: `诊断日志包写入失败：${humanText(redactSecrets(rawMessage))}`,
      },
    };
  }
  return {
    ok: true,
    fileName,
    path: destination,
    directory: diagnosticsDir,
    sizeBytes: zipBuffer.length,
    generatedAt: built.generatedAt,
    checks,
  };
}
