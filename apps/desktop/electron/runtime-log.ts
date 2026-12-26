import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { humanText } from "../src/service/persist/human-projection.js";

export interface RuntimeLog {
  directory: string;
  write(level: "info" | "warn" | "error", event: string, details?: unknown): void;
  flush(): Promise<void>;
  addSecret(value: string): void;
}

export function createRuntimeLog(directory: string, options: { maxBytes?: number; backups?: number } = {}): RuntimeLog {
  const maxBytes = Math.max(256, options.maxBytes ?? 1024 * 1024);
  const backups = Math.max(1, Math.min(10, options.backups ?? 3));
  const file = path.join(directory, "application.jsonl");
  const secrets = new Set<string>();
  let pending = Promise.resolve();
  let queued = 0;
  function clean(value: unknown, key = "", depth = 0): unknown {
    if (depth > 6) return "[内容已省略]";
    if (/(token|secret|pass(?:word|wd)?|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|authorization|credential|cookie|useruuid|webid)/iu.test(key)) return "[凭据已隐藏]";
    if (value instanceof Error) return { name: clean(value.name, "", depth + 1), message: clean(value.message, "", depth + 1) };
    if (Array.isArray(value)) return value.slice(0, 50).map((entry) => clean(entry, "", depth + 1));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 50).map(([name, entry]) => [String(clean(name, "", depth + 1)), clean(entry, name, depth + 1)]));
    if (typeof value !== "string") return value;
    // 两个固定的代理端点可写入耗时日志，项目文件夹路径仍由 humanText 脱敏。
    if (key === "path" && (value === "/api/project/create" || value === "/api/project/open")) return value;
    let text = redactSecrets(value, "[凭据已隐藏]");
    for (const secret of secrets) text = text.split(secret).join("[凭据已隐藏]");
    return humanText(text).slice(0, 8192);
  }
  return {
    directory,
    addSecret(value) { if (value.length > 0) secrets.add(value); },
    flush: () => pending,
    write(level, event, details) {
      if (queued >= 200) return;
      let entry: string;
      try { entry = JSON.stringify({ at: new Date().toISOString(), level, event: clean(event), details: clean(details) }) + "\n"; }
      catch { return; }
      if (Buffer.byteLength(entry) > maxBytes) entry = JSON.stringify({ at: new Date().toISOString(), level, event: String(clean(event)).slice(0, 40), details: "日志内容超过单条上限，已省略" }) + "\n";
      queued++;
      pending = pending.then(async () => {
        await mkdir(directory, { recursive: true });
        const size = await stat(file).then((info) => info.size).catch(() => 0);
        if (size > 0 && size + Buffer.byteLength(entry) > maxBytes) {
          await rm(file + "." + backups, { force: true });
          for (let index = backups - 1; index >= 1; index--) await rename(file + "." + index, file + "." + (index + 1)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
          await rename(file, file + ".1");
        }
        await appendFile(file, entry, "utf8");
      }).catch(() => undefined).finally(() => { queued--; });
    },
  };
}

export type IncidentKind = "main-exception" | "unhandled-rejection" | "service-exit" | "service-start" | "renderer-load" | "renderer-gone";
export interface RuntimeIncident { at: string; kind: IncidentKind; recoverable: boolean; message: string }

const incidentFile = (directory: string): string => path.join(directory, "last-incident.json");
const incidentUpdates = new Map<string, Promise<void>>();

function updateRuntimeIncident(directory: string, update: () => Promise<void>): Promise<void> {
  const pending = (incidentUpdates.get(directory) ?? Promise.resolve()).then(update).catch(() => undefined);
  incidentUpdates.set(directory, pending);
  return pending.finally(() => {
    if (incidentUpdates.get(directory) === pending) incidentUpdates.delete(directory);
  });
}

const DEFAULT_RECORDED_INCIDENT_MESSAGE = "运行出现异常。已完成的项目事实保留，请重新打开应用核对未完成任务。";
const DEFAULT_READ_INCIDENT_MESSAGE = "上次运行出现异常，请在任务中心核对未完成任务和已有回执。";

export async function recordRuntimeIncident(
  log: RuntimeLog,
  kind: IncidentKind,
  error: unknown,
  recoverable: boolean,
  recordedMessage?: string,
): Promise<RuntimeIncident> {
  const normalizedMessage =
    typeof recordedMessage === "string" && recordedMessage.trim().length > 0
      ? recordedMessage.trim()
      : DEFAULT_RECORDED_INCIDENT_MESSAGE;
  const receipt: RuntimeIncident = { at: new Date().toISOString(), kind, recoverable, message: normalizedMessage };
  log.write("error", kind, { error, recoverable });
  await updateRuntimeIncident(log.directory, async () => {
    const target = incidentFile(log.directory);
    const temporary = target + "." + randomUUID() + ".tmp";
    try {
      await mkdir(log.directory, { recursive: true });
      await writeFile(temporary, JSON.stringify(receipt) + "\n", { encoding: "utf8", flag: "wx" });
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }).catch(() => undefined); }
  });
  await log.flush();
  return receipt;
}

export async function readRuntimeIncident(directory: string): Promise<RuntimeIncident | null> {
  try {
    const value = JSON.parse(await readFile(incidentFile(directory), "utf8")) as RuntimeIncident;
    if (typeof value.at !== "string" || typeof value.recoverable !== "boolean" || !["main-exception", "unhandled-rejection", "service-exit", "service-start", "renderer-load", "renderer-gone"].includes(value.kind)) return null;
    const storedMessage = typeof value.message === "string" ? value.message.trim() : "";
    return {
      at: value.at,
      kind: value.kind,
      recoverable: value.recoverable,
      message: storedMessage.length > 0 && storedMessage !== DEFAULT_RECORDED_INCIDENT_MESSAGE
        ? storedMessage
        : DEFAULT_READ_INCIDENT_MESSAGE,
    };
  } catch { return null; }
}

/** 只清除已经展示的存根；弹窗期间记录的新异常留给下次启动。 */
export function clearRuntimeIncident(directory: string, shown: RuntimeIncident): Promise<void> {
  return updateRuntimeIncident(directory, async () => {
    const latest = await readRuntimeIncident(directory);
    if (latest?.at === shown.at && latest.kind === shown.kind && latest.recoverable === shown.recoverable) {
      await rm(incidentFile(directory), { force: true });
    }
  });
}
