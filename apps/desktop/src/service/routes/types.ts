import type { IncomingMessage, ServerResponse } from "node:http";
import { redactSecrets } from "../log/secret-redactor.js";
import type { ProjectSession } from "../project/session.js";
import type { TrashItemFn } from "../references/trash.js";

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  session: ProjectSession;
  logsDirectory: string | null;
  servicePort: number | null;
  trashItem?: TrashItemFn;
}

export const TASK_ITEM_PATTERN = /^\/api\/tasks\/([^/]+)$/u;
export const TASK_CANCEL_PATTERN = /^\/api\/tasks\/([^/]+)\/cancel$/u;
export const PROPOSAL_ITEM_PATTERN = /^\/api\/proposals\/([^/]+)$/u;
export const STRUCTURE_PREVIEW_PATTERN = /^\/api\/project\/structure\/preview\/([0-9a-f-]{36})(?:\/(impact|deletion|apply))?$/u;
export const STRUCTURE_RECEIPT_PATTERN = /^\/api\/project\/structure\/edits\/([0-9a-f-]{36})(?:\/(restore))?$/u;
export const PROPOSAL_REJECT_PATTERN = /^\/api\/proposals\/([^/]+)\/reject$/u;
export const PROPOSAL_CONFIRM_PATTERN = /^\/api\/proposals\/([^/]+)\/confirm$/u;
export const PROPOSAL_APPLY_PATTERN = /^\/api\/proposals\/([^/]+)\/apply$/u;
export const PROPOSAL_ROLLBACK_PATTERN = /^\/api\/proposals\/([^/]+)\/rollback$/u;
export const PROPOSAL_COMMENTS_PATTERN = /^\/api\/proposals\/([^/]+)\/comments$/u;
export const PROPOSAL_ITERATE_PATTERN = /^\/api\/proposals\/([^/]+)\/iterate$/u;
export const PROPOSAL_REBASE_PATTERN = /^\/api\/proposals\/([^/]+)\/rebase$/u;
export const PROPOSAL_ACTION_PATTERN =
  /^\/api\/proposals\/[^/]+\/(?:reject|confirm|apply|rollback|comments|iterate|rebase)$/u;

const MAX_BODY_BYTES = 1_000_000;
const DEFAULT_BODY_READ_TIMEOUT_MS = 30_000;
const LARGE_BODY_READ_TIMEOUT_MS = 120_000;

export class BodyTooLargeError extends Error {}

export class BodyReadTimeoutError extends Error {
  constructor(message = "读取请求体超时。") {
    super(message);
    this.name = "BodyReadTimeoutError";
  }
}

const MAX_DISCARD_BYTES = 64 * 1024 * 1024;
const DISCARD_TIMEOUT_MS = 5_000;

const swallowReqError = (): void => undefined;

function keepErrorGuardUntilClose(req: IncomingMessage): void {
  req.on("error", swallowReqError);
  if (req.destroyed) return;
  req.once("close", () => {
    req.off("error", swallowReqError);
  });
}

function discardOversizedRequestBody(req: IncomingMessage): void {
  // Windows 下在客户端仍在写入大请求体时立即 destroy() 或发 connection: close 会触发 TCP RST，
  // 导致 fetch 收到 ECONNRESET 而读不到 413 JSON。改为丢弃式排空（不缓存内存、限额 64MB / 5s）。
  if (req.complete || req.destroyed) return;
  if (typeof req.on !== "function") {
    req.resume?.();
    return;
  }
  let discarded = 0;
  let closed = false;
  const finishClose = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    req.off("data", onDiscardData);
    req.off("end", finishClose);
    req.off("close", finishClose);
    req.off("error", finishClose);
    if (!req.complete && !req.destroyed) {
      keepErrorGuardUntilClose(req);
      req.destroy();
    }
  };
  const onDiscardData = (chunk: Buffer): void => {
    discarded += chunk.byteLength;
    if (discarded > MAX_DISCARD_BYTES) finishClose();
  };
  const timer = setTimeout(finishClose, DISCARD_TIMEOUT_MS);
  timer.unref?.();
  req.on("data", onDiscardData);
  req.once("end", finishClose);
  req.once("close", finishClose);
  req.once("error", finishClose);
  req.resume();
}

export class RequestAbortedError extends Error {
  constructor(message = "请求连接已中断。") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

export function createResponseAbortController(res: ServerResponse): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  if (typeof res.once === "function") {
    res.once("close", onClose);
  }
  if (res.destroyed && !res.writableEnded) {
    controller.abort();
  }
  return {
    signal: controller.signal,
    dispose: (): void => {
      if (typeof res.off === "function") {
        res.off("close", onClose);
      } else if (typeof res.removeListener === "function") {
        res.removeListener("close", onClose);
      }
    },
  };
}

function sanitizeFailureEnvelopeForResponse(body: unknown): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (record.ok !== false) return body;
  const err = record.error;
  if (typeof err === "string") {
    const redacted = redactSecrets(err);
    return redacted === err ? body : { ...record, error: redacted };
  }
  if (err !== null && typeof err === "object" && !Array.isArray(err)) {
    const errRec = err as Record<string, unknown>;
    let changed = false;
    const nextErr: Record<string, unknown> = { ...errRec };
    for (const field of ["message", "detail", "advice", "reason"] as const) {
      const value = errRec[field];
      if (typeof value === "string") {
        const redacted = redactSecrets(value);
        if (redacted !== value) {
          nextErr[field] = redacted;
          changed = true;
        }
      }
    }
    if (Array.isArray(errRec.details)) {
      let detailsChanged = false;
      const mapped = errRec.details.map((item) => {
        if (typeof item !== "string") return item;
        const redacted = redactSecrets(item);
        if (redacted !== item) detailsChanged = true;
        return redacted;
      });
      if (detailsChanged) {
        nextErr.details = mapped;
        changed = true;
      }
    }
    return changed ? { ...record, error: nextErr } : body;
  }
  return body;
}

export function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value);
    }
  }
  res.end(JSON.stringify(sanitizeFailureEnvelopeForResponse(body)));
}

export function writeInvalidInput(res: ServerResponse, message: string): void {
  writeJson(res, 400, { ok: false, error: { code: "invalid-input", message } });
}

export function writeReadonlyBlocked(res: ServerResponse): void {
  writeJson(res, 200, {
    ok: false,
    error: {
      code: "write-mode-readonly",
      message: "当前处于只读保护模式，已禁止修改、确认、写入或生成；请在界面右上角或设置页切换模式后再试。",
    },
  });
}

export function readBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs?: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    // D3-10: 检测已中断/销毁/已结束的请求并监听 aborted/close，避免断连请求使 Promise 永不 settle 卡死串行队列。
    if (req.aborted || req.destroyed) {
      reject(new RequestAbortedError());
      return;
    }
    if (req.readableEnded) {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const effectiveTimeoutMs =
      timeoutMs ?? (maxBytes > 10 * 1024 * 1024 ? LARGE_BODY_READ_TIMEOUT_MS : DEFAULT_BODY_READ_TIMEOUT_MS);
    let readTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (readTimer !== null) {
        clearTimeout(readTimer);
        readTimer = null;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const finishResolve = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        keepErrorGuardUntilClose(req);
        finishReject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finishResolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err: Error): void => {
      finishReject(err);
    };
    const onAborted = (): void => {
      finishReject(new RequestAbortedError());
    };
    const onClose = (): void => {
      if (!req.complete) {
        finishReject(new RequestAbortedError());
      } else {
        finishResolve(Buffer.concat(chunks).toString("utf8"));
      }
    };
    if (effectiveTimeoutMs > 0 && Number.isFinite(effectiveTimeoutMs)) {
      readTimer = setTimeout(() => {
        req.pause();
        keepErrorGuardUntilClose(req);
        finishReject(new BodyReadTimeoutError());
      }, effectiveTimeoutMs);
      readTimer.unref?.();
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

export async function readParsedJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  allowEmpty = false,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs?: number,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  let raw: string;
  try {
    raw = await readBody(req, maxBytes, timeoutMs);
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      writeJson(res, 413, { ok: false, error: { code: "payload-too-large", message: "请求体超过大小上限。" } });
      discardOversizedRequestBody(req);
      return { ok: false };
    }
    if (error instanceof BodyReadTimeoutError) {
      writeJson(res, 408, { ok: false, error: { code: "request-timeout", message: "读取请求体超时，连接已终止。" } });
      keepErrorGuardUntilClose(req);
      if (!req.destroyed) req.destroy();
      return { ok: false };
    }
    if (error instanceof RequestAbortedError) {
      return { ok: false };
    }
    throw error;
  }
  try {
    if (allowEmpty && raw.trim() === "") return { ok: true, body: {} };
    return { ok: true, body: JSON.parse(raw) as unknown };
  } catch {
    writeInvalidInput(res, "请求体不是合法 JSON。");
    return { ok: false };
  }
}

export async function readEmptyJsonObjectBody(
  req: IncomingMessage,
  res: ServerResponse,
  endpointLabel: string,
  timeoutMs?: number,
): Promise<boolean> {
  let raw = "";
  try {
    raw = await readBody(req, MAX_BODY_BYTES, timeoutMs);
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      writeJson(res, 413, { ok: false, error: { code: "payload-too-large", message: "请求体超过大小上限。" } });
      discardOversizedRequestBody(req);
      return false;
    }
    if (error instanceof BodyReadTimeoutError) {
      writeJson(res, 408, { ok: false, error: { code: "request-timeout", message: "读取请求体超时，连接已终止。" } });
      keepErrorGuardUntilClose(req);
      if (!req.destroyed) req.destroy();
      return false;
    }
    if (error instanceof RequestAbortedError) {
      return false;
    }
    throw error;
  }
  if (raw.trim().length === 0) return true;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(raw) as unknown;
  } catch {
    writeInvalidInput(res, "请求体不是合法 JSON。");
    return false;
  }
  if (
    parsedBody === null ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody) ||
    Object.keys(parsedBody).length > 0
  ) {
    writeInvalidInput(res, `POST ${endpointLabel} 无入参：请求体应为空或 {}。`);
    return false;
  }
  return true;
}

export const MAX_CONCURRENT_LARGE_UPLOADS = 2;

let activeLargeUploads = 0;

export function getActiveLargeUploadCount(): number {
  return activeLargeUploads;
}

export async function withLargeUploadSlot<T>(
  req: IncomingMessage,
  res: ServerResponse,
  work: () => Promise<T>,
  maxConcurrent = MAX_CONCURRENT_LARGE_UPLOADS,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (activeLargeUploads >= maxConcurrent) {
    writeJson(res, 429, {
      ok: false,
      error: {
        code: "upload-busy",
        message: "当前已有多个大文件正在上传处理，请稍后再试。",
      },
    });
    discardOversizedRequestBody(req);
    return { acquired: false };
  }
  activeLargeUploads += 1;
  try {
    const value = await work();
    return { acquired: true, value };
  } finally {
    activeLargeUploads = Math.max(0, activeLargeUploads - 1);
  }
}
