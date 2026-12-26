// .cranefilm/tasks.jsonl 及同类 JSONL 事实日志的串行写盘（fsync）与防崩溃读取。
// - 同一路径通过进程内串行队列顺序追加并 fsync（Windows 路径大小写归一化），杜绝并发交错与半行丢数据；
// - 纯读时跳过坏行并计数，绝不修改磁盘（兼容只读保护与开项零写入契约）；
// - 仅在非只读持写锁的写前修复阶段安全截断末尾未以换行收尾的残片行；
// - 绝不因单行损坏拖垮整个项目的任务恢复与账本读取。
import { mkdir, open, readFile, stat, truncate } from "node:fs/promises";
import path from "node:path";

import { AVW_DIR_NAME, TASKS_JSONL_FILE_NAME, tasksJsonlPath } from "../persist/avw-paths.js";
import type { TaskRecordLine } from "./types.js";

export const TASK_DIR_NAME = AVW_DIR_NAME;
export const TASK_RECORD_FILE_NAME = TASKS_JSONL_FILE_NAME;

export function taskRecordFilePath(projectRoot: string): string {
  return tasksJsonlPath(projectRoot);
}

const fileSerialQueue = new Map<string, Promise<unknown>>();

function serialQueueKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function runSerialized<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const key = serialQueueKey(filePath);
  const previous = fileSerialQueue.get(key) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  fileSerialQueue.set(key, tail);
  void tail.then(() => {
    if (fileSerialQueue.get(key) === tail) {
      fileSerialQueue.delete(key);
    }
  });
  return next;
}

async function repairTrailingPartialUnlocked(filePath: string): Promise<{ truncated: boolean; lineNumber: number | null }> {
  let rawBuffer: Buffer;
  try {
    rawBuffer = await readFile(filePath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { truncated: false, lineNumber: null };
    }
    throw error;
  }
  const text = rawBuffer.toString("utf8");
  if (text.length === 0 || text.endsWith("\n")) {
    return { truncated: false, lineNumber: null };
  }
  const rawLines = text.split(/\r?\n/u);
  const lastIndex = rawLines.length - 1;
  const lastTrimmed = (rawLines[lastIndex] ?? "").trim();
  if (lastTrimmed.length > 0) {
    try {
      JSON.parse(lastTrimmed);
      return { truncated: false, lineNumber: null };
    } catch {
      // 末尾为半残 JSON 碎片，截断回上一条完整行结尾。
    }
  }
  const lastLf = rawBuffer.lastIndexOf(0x0a);
  const safeOffset = lastLf >= 0 ? lastLf + 1 : 0;
  const info = await stat(filePath).catch(() => null);
  if (info !== null && safeOffset < info.size) {
    await truncate(filePath, safeOffset);
    return { truncated: true, lineNumber: lastIndex + 1 };
  }
  return { truncated: false, lineNumber: null };
}

export async function repairTrailingPartialJsonl(filePath: string): Promise<{ truncated: boolean; lineNumber: number | null }> {
  return runSerialized(filePath, () => repairTrailingPartialUnlocked(filePath));
}

export interface PartialWriteHandle {
  write(buffer: Uint8Array, offset?: number, length?: number): Promise<{ bytesWritten: number }>;
}

export async function writeAllBytes(handle: PartialWriteHandle, payload: Buffer): Promise<void> {
  let offset = 0;
  while (offset < payload.length) {
    const { bytesWritten } = await handle.write(payload, offset, payload.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("JSONL append made zero write progress (bytesWritten <= 0)");
    }
    offset += bytesWritten;
  }
}

export async function appendJsonlRecord(
  filePath: string,
  value: unknown,
  options: { sync?: boolean; repairTrailingPartial?: boolean } = {},
): Promise<void> {
  const line = `${JSON.stringify(value)}\n`;
  const shouldSync = options.sync ?? true;
  const repairTrailingPartial = options.repairTrailingPartial ?? false;
  await runSerialized(filePath, async () => {
    if (repairTrailingPartial) {
      await repairTrailingPartialUnlocked(filePath);
    }
    await mkdir(path.dirname(filePath), { recursive: true });
    // 若非空文件末尾缺少换行符（例如上次在 } 与 \n 之间中断），追加前先补 \n 避免两行粘连丢记录。
    let prefix = "";
    const existingInfo = await stat(filePath).catch(() => null);
    if (existingInfo !== null && existingInfo.size > 0) {
      const readHandle = await open(filePath, "r");
      try {
        const lastByte = Buffer.alloc(1);
        const { bytesRead } = await readHandle.read(lastByte, 0, 1, existingInfo.size - 1);
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      } finally {
        await readHandle.close();
      }
    }
    const handle = await open(filePath, "a");
    try {
      const payload = Buffer.from(`${prefix}${line}`, "utf8");
      await writeAllBytes(handle, payload);
      if (shouldSync) {
        await handle.sync();
      }
    } finally {
      await handle.close();
    }
  });
}

export interface JsonlDetailedReadResult<T> {
  records: T[];
  corruptLineCount: number;
  truncatedTrailing: boolean;
}

export async function readJsonlRecordsDetailed<T>(
  filePath: string,
  options: {
    truncateTrailingPartial?: boolean;
    onCorruptLine?: (info: { filePath: string; lineNumber: number; truncated: boolean }) => void;
  } = {},
): Promise<JsonlDetailedReadResult<T>> {
  const truncateTrailingPartial = options.truncateTrailingPartial ?? false;
  return runSerialized(filePath, async () => {
    let rawBuffer: Buffer;
    try {
      rawBuffer = await readFile(filePath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { records: [], corruptLineCount: 0, truncatedTrailing: false };
      }
      throw error;
    }
    const text = rawBuffer.toString("utf8");
    if (text.trim().length === 0) {
      return { records: [], corruptLineCount: 0, truncatedTrailing: false };
    }
    const endsWithNewline = text.endsWith("\n");
    const rawLines = text.split(/\r?\n/u);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    const records: T[] = [];
    let corruptLineCount = 0;
    let truncatedTrailing = false;

    for (let index = 0; index < rawLines.length; index += 1) {
      const trimmed = rawLines[index]!.trim();
      if (trimmed.length === 0) continue;
      const isLast = index === rawLines.length - 1;
      try {
        records.push(JSON.parse(trimmed) as T);
      } catch {
        const lineNumber = index + 1;
        if (isLast && !endsWithNewline && truncateTrailingPartial) {
          const lastLf = rawBuffer.lastIndexOf(0x0a);
          const safeOffset = lastLf >= 0 ? lastLf + 1 : 0;
          const info = await stat(filePath).catch(() => null);
          if (info !== null && safeOffset < info.size) {
            await truncate(filePath, safeOffset);
            truncatedTrailing = true;
          }
          corruptLineCount += 1;
          options.onCorruptLine?.({ filePath, lineNumber, truncated: true });
          continue;
        }
        corruptLineCount += 1;
        options.onCorruptLine?.({ filePath, lineNumber, truncated: false });
      }
    }
    return { records, corruptLineCount, truncatedTrailing };
  });
}

export async function appendTaskRecord(
  projectRoot: string,
  line: TaskRecordLine,
  options: { repairTrailingPartial?: boolean } = {},
): Promise<void> {
  await appendJsonlRecord(taskRecordFilePath(projectRoot), line, {
    sync: true,
    ...(options.repairTrailingPartial === undefined ? {} : { repairTrailingPartial: options.repairTrailingPartial }),
  });
}

export interface TaskRecordReadResult {
  lines: TaskRecordLine[];
  corruptLineCount: number;
  truncatedTrailing?: boolean;
}

export async function readTaskRecords(
  projectRoot: string,
  options: { truncateTrailingPartial?: boolean } = {},
): Promise<TaskRecordReadResult> {
  const filePath = taskRecordFilePath(projectRoot);
  const { records, corruptLineCount, truncatedTrailing } = await readJsonlRecordsDetailed<TaskRecordLine>(filePath, {
    truncateTrailingPartial: options.truncateTrailingPartial ?? false,
    onCorruptLine: ({ lineNumber, truncated }) => {
      console.warn(`[tasks.jsonl] 已跳过损坏行 #${lineNumber}（truncated=${truncated}）`);
    },
  });
  return { lines: records, corruptLineCount, truncatedTrailing };
}
