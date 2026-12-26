// E6 —— .cranefilm/session-events.jsonl 的追加、脱敏与体积轮转实现（本模块是唯一落盘实现）。
// 文件合同（与 tasks/jsonl.ts 同住 .cranefilm/ 目录、互不读写）：
// - 确切路径：<创作项目根>/.cranefilm/session-events.jsonl；
// - 编码与行分隔：UTF-8，每行一个 JSON 对象，行尾 LF（\n）；文件末尾以换行收尾；
// - 体积轮转：单文件默认上限 10MB，超出时按 .1/.2/.3 轮转最多保留 3 份；
// - 首事件才建文件：打开项目零写入（与任务记录同一纪律）；
// - 密钥脱敏：落盘前递归脱敏（疑似密钥键名替换为 [REDACTED]，字符串执行值级黑名单与路径/凭据脱敏）；
// - 追加失败静默：日志绝不阻断业务（写入/回执的成败不由日志决定）；
// - 分工：tasks.jsonl = 任务层状态机快照（同 id 折叠取末行）；session-events.jsonl =
//   会话/提案/写入/提问的事件审计流（无折叠，追加即事实）。
import { appendFile, lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { SESSION_EVENTS_FILE_NAME, sessionEventsPath } from "../persist/avw-paths.js";
import { humanText } from "../persist/human-projection.js";
import { renameWithTransientRetry, rmWithTransientRetry } from "../project/fs-transient-retry.js";
import { redactSecrets } from "./secret-redactor.js";

/** 会话日志文件名。 */
export const SESSION_LOG_FILE_NAME = SESSION_EVENTS_FILE_NAME;

/** 会话日志单文件默认上限：10 MB。 */
export const DEFAULT_SESSION_LOG_MAX_BYTES = 10 * 1024 * 1024;

/** 会话日志默认保留轮转份数。 */
export const DEFAULT_SESSION_LOG_BACKUPS = 3;

/** 会话日志文件在创作项目内的绝对路径。 */
export function sessionLogFilePath(projectRoot: string): string {
  return sessionEventsPath(projectRoot);
}

/** 疑似密钥的键名（大小写不敏感；命中即脱敏）。 */
const SENSITIVE_KEY_PATTERN = /(token|secret|pass(?:word|wd)?|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|authorization|credential|cookie|useruuid|webid)/iu;

/** 脱敏占位符（只说明「此处有值且被隐去」，不保留任何原值信息）。 */
export const REDACTED_PLACEHOLDER = "[REDACTED]";

const MAX_REDACT_DEPTH = 16;
const OMITTED_PLACEHOLDER = "[内容已省略]";

function redactValueInternal(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return humanText(redactSecrets(value, REDACTED_PLACEHOLDER));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH || seen.has(value)) {
    return OMITTED_PLACEHOLDER;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValueInternal(item, depth + 1, seen));
    }
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      redacted[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED_PLACEHOLDER
        : redactValueInternal(item, depth + 1, seen);
    }
    return redacted;
  } finally {
    seen.delete(value);
  }
}

/** 递归脱敏：数组/对象深拷贝（带深度上限与循环引用保护），疑似密钥键替换为占位符；字符串再做值级与路径/凭据脱敏。 */
export function redactValue(value: unknown): unknown {
  return redactValueInternal(value, 0, new WeakSet<object>());
}

/**
 * 会话日志事件（E6；公共字段 at/type 由落盘方补齐，载荷只记事实：id/路径/哈希/计数）。
 * 事件集覆盖任务书清单：loop.step / proposal.created / proposal.confirmed / proposal.applied /
 * write.fingerprint / write.applied / verify.passed / ask.requested / ask.answered /
 * proposal.rejected / proposal.iterated。
 */
export type SessionLogEvent =
  | { type: "loop.step"; runId: string; step: number; toolNames: string[] }
  | { type: "proposal.created"; proposalId: string; shotIds: string[]; relPaths: string[] }
  | { type: "proposal.confirmed"; proposalId: string; confirmedRelPaths: string[] }
  | {
      type: "proposal.applied";
      proposalId: string;
      /** 应用动作的结果状态（written = 全部写入；failed/conflict = 写入执行器如实上报的失败态）。 */
      status: "written" | "failed" | "conflict";
      autoApplied?: boolean;
    }
  | { type: "write.fingerprint"; proposalId: string; relPath: string; preSha256: string; postSha256: string }
  | {
      type: "write.applied";
      proposalId: string;
      mode: string;
      files: Array<{ relPath: string; postSha256: string }>;
      autoApplied?: boolean;
    }
  | { type: "verify.passed"; proposalId: string; affectedShots: string[] }
  | { type: "ask.requested"; askId: string; question: string }
  | { type: "ask.answered"; askId: string }
  | { type: "proposal.rejected"; proposalId: string }
  | { type: "proposal.iterated"; proposalId: string; version: number };

/** 会话日志的一行（事件 + 落盘时间戳）。 */
export type SessionLogLine = SessionLogEvent & { at: string };

/** 事件发射口：同步调用、内部排队落盘、绝不抛错（追加失败静默）。 */
export type SessionLogEmitter = (event: SessionLogEvent) => void;

export interface SessionLogOptions {
  maxBytes?: number;
  backups?: number;
  /** 测试注入用轮转重试退避序列（毫秒）。 */
  retryDelaysMs?: readonly number[];
  /** 测试注入用 rename 替身。 */
  renameImpl?: (sourcePath: string, targetPath: string) => Promise<void>;
  /** 测试注入用 rm 替身。 */
  rmImpl?: (targetPath: string, options?: { force?: boolean; recursive?: boolean }) => Promise<void>;
}

export interface SessionLog {
  /** 日志文件绝对路径（首事件前文件可能尚不存在）。 */
  readonly filePath: string;
  /** 发射一个事件（异步追加落盘；失败静默）。 */
  emit: SessionLogEmitter;
  /** 等待当前已排队的写入全部落盘完成。 */
  flush(): Promise<void>;
}

function isStrictlyInsideRoot(realRoot: string, candidatePath: string): boolean {
  const rootNorm = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const candidateNorm = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(rootNorm, candidateNorm);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 校验项目内 `.cranefilm` 目录及 `session-events.jsonl`（含 `.1`..`.backups` 轮转文件）均非符号链接且严格位于规范项目根内。
 * 允许 `projectRoot` 本身是通过软链接/Windows 目录联结（Junction）打开的目录，但严禁根内任意日志目录或日志文件是符号链接。
 */
async function assertSafeSessionLogTargets(projectRoot: string, backups: number): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    return null;
  }
  const rootStat = await stat(realRoot).catch(() => null);
  if (rootStat === null || !rootStat.isDirectory()) {
    return null;
  }

  const safeFilePath = sessionEventsPath(realRoot);
  const avwDir = path.dirname(safeFilePath);
  try {
    const avwStat = await lstat(avwDir);
    if (avwStat.isSymbolicLink() || !avwStat.isDirectory()) {
      return null;
    }
    const realAvw = await realpath(avwDir);
    if (!isStrictlyInsideRoot(realRoot, realAvw)) {
      return null;
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      return null;
    }
  }

  const candidates = [safeFilePath];
  for (let index = 1; index <= backups; index += 1) {
    candidates.push(`${safeFilePath}.${index}`);
  }
  for (const candidate of candidates) {
    try {
      const targetStat = await lstat(candidate);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        return null;
      }
      const realCandidate = await realpath(candidate);
      if (!isStrictlyInsideRoot(realRoot, realCandidate)) {
        return null;
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return null;
      }
    }
  }
  return safeFilePath;
}

/** 创建会话日志发射器（每个打开的项目一个；写队列串行，事件顺序 = 发射顺序）。 */
export function createSessionLog(projectRoot: string, options: SessionLogOptions = {}): SessionLog {
  const filePath = sessionLogFilePath(projectRoot);
  const maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_SESSION_LOG_MAX_BYTES);
  const backups = Math.max(1, Math.min(10, options.backups ?? DEFAULT_SESSION_LOG_BACKUPS));
  let queue: Promise<void> = Promise.resolve();
  return {
    filePath,
    flush: () => queue,
    emit(event: SessionLogEvent): void {
      let entry: string;
      try {
        const line = {
          at: new Date().toISOString(),
          ...(redactValue(event) as Record<string, unknown>),
        } as SessionLogLine;
        entry = `${JSON.stringify(line)}\n`;
      } catch {
        /* 脱敏或序列化失败静默：日志绝不阻断业务。 */
        return;
      }
      queue = queue
        .then(async () => {
          const safeFilePath = await assertSafeSessionLogTargets(projectRoot, backups);
          if (safeFilePath === null) {
            return;
          }
          await mkdir(path.dirname(safeFilePath), { recursive: true });
          const verifiedFilePath = await assertSafeSessionLogTargets(projectRoot, backups);
          if (verifiedFilePath === null) {
            return;
          }
          const currentSize = await lstat(verifiedFilePath)
            .then((info) => (info.isFile() && !info.isSymbolicLink() ? info.size : -1))
            .catch(() => 0);
          if (currentSize < 0) {
            return;
          }
          if (currentSize > 0 && currentSize + Buffer.byteLength(entry) > maxBytes) {
            await rmWithTransientRetry(`${verifiedFilePath}.${backups}`, {
              force: true,
              ...(options.retryDelaysMs === undefined ? {} : { delaysMs: options.retryDelaysMs }),
              ...(options.rmImpl === undefined ? {} : { rmImpl: options.rmImpl }),
            });
            for (let index = backups - 1; index >= 1; index -= 1) {
              await renameWithTransientRetry(`${verifiedFilePath}.${index}`, `${verifiedFilePath}.${index + 1}`, {
                ...(options.retryDelaysMs === undefined ? {} : { delaysMs: options.retryDelaysMs }),
                ...(options.renameImpl === undefined ? {} : { renameImpl: options.renameImpl }),
              }).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
              });
            }
            await renameWithTransientRetry(verifiedFilePath, `${verifiedFilePath}.1`, {
              ...(options.retryDelaysMs === undefined ? {} : { delaysMs: options.retryDelaysMs }),
              ...(options.renameImpl === undefined ? {} : { renameImpl: options.renameImpl }),
            }).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          }
          await appendFile(verifiedFilePath, entry, "utf8");
        })
        .catch(() => {
          /* 追加失败静默：日志绝不阻断业务。 */
        });
    },
  };
}

export interface SessionLogReadResult {
  /** 按文件顺序解析出的全部事件行（不含坏行）。 */
  lines: Array<SessionLogLine>;
  /** 解析失败被跳过的行数（观察口；不据此报错）。 */
  corruptLineCount: number;
}

/** 读取会话日志全文；文件不存在视为空（零写入纪律：打开项目不产生该文件）。 */
export async function readSessionEvents(projectRoot: string): Promise<SessionLogReadResult> {
  const safeFilePath = await assertSafeSessionLogTargets(projectRoot, DEFAULT_SESSION_LOG_BACKUPS);
  if (safeFilePath === null) {
    return { lines: [], corruptLineCount: 0 };
  }
  let raw: string;
  try {
    raw = await readFile(safeFilePath, "utf8");
  } catch {
    return { lines: [], corruptLineCount: 0 };
  }
  const lines: Array<SessionLogLine> = [];
  let corruptLineCount = 0;
  for (const lineText of raw.split(/\r?\n/)) {
    if (lineText.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(lineText) as SessionLogLine;
      if (typeof parsed?.at !== "string" || typeof parsed?.type !== "string") {
        corruptLineCount += 1;
        continue;
      }
      lines.push(parsed);
    } catch {
      corruptLineCount += 1;
    }
  }
  return { lines, corruptLineCount };
}
