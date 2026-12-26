// 真实发生事实账本（.cranefilm/generation-batches.jsonl + .cranefilm/generation-ledger.jsonl + .cranefilm/task-history-hidden.jsonl）：
// - 串行锁写 + fsync + 坏行计数跳过与末尾残片截断；
// - 同时记录「按表估算点数（标注 pricingUpdatedAt）」与「平台实扣点数（actualCredits）」；
// - CSV 导出带 UTF-8 BOM 与电子表格公式前缀中和（'=cmd 等）。
import path from "node:path";
import type { BatchRecord, BatchTaskBinding, PlatformReceipt } from "./batch-authorization.js";
import type { GenerationFailureClass, TaskView } from "./types.js";
import { appendJsonlRecord, readJsonlRecordsDetailed } from "./jsonl.js";
import { rebuildLedgerProjection } from "./ledger-projection.js";
import {
  GENERATION_BATCHES_FILE_NAME,
  GENERATION_LEDGER_JSONL_FILE_NAME,
  TASK_HISTORY_HIDDEN_FILE_NAME,
  avwDirPath,
} from "../persist/avw-paths.js";
import type { ProjectionReceipt } from "../persist/human-projection.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import type { WriteMode } from "../settings/write-mode.js";

export interface LedgerRow {
  taskId: string;
  batchId: string;
  snapshotFingerprint: string;
  objectId: string;
  category: string;
  authorizedBy: string;
  platform: "mock" | "libtv" | "dreamina";
  model: string;
  receipt?: PlatformReceipt;
  status: string;
  costKind: "simulated" | "estimated" | "real";
  estimatedAmount: number;
  simulatedAmount: number;
  /** 平台明确回报的实扣点数（可能不同于按表估算）。 */
  actualCredits?: number;
  /** 模型单价表更新日期（YYYY-MM-DD）。 */
  pricingUpdatedAt?: string;
  idempotencyKey?: string;
  cdnUrl?: string;
  failureClass?: GenerationFailureClass;
  settlement: "simulated" | "estimated" | "actual" | "not-charged" | "unknown";
  at: string;
}

export interface LedgerSummary {
  count: number;
  estimatedAmount: number;
  simulatedAmount: number;
  /** 真实平台（LibTV / 即梦）明确回报的实扣点数合计（不累加本地模拟回执点数）。 */
  actualCreditsTotal?: number;
  /** 兼容既有读取：与 actualCreditsTotal 同源，仅在真实平台有实扣回报时填充。 */
  actualCredits?: number;
  /** 真实平台（LibTV / 即梦）估算/报价点数合计。 */
  realEstimatedAmount?: number;
  /** 真实平台（LibTV / 即梦）平台实扣点数合计。 */
  realActualCreditsTotal?: number;
  /** 本地模拟平台按表估算点数合计（不产生真实扣费）。 */
  simulatedEstimatedAmount?: number;
  unknownCount: number;
}

export interface LedgerView {
  rows: LedgerRow[];
  summary: LedgerSummary;
  byShot: Record<string, LedgerSummary>;
  byType: Record<string, LedgerSummary>;
  costKind: "simulated" | "estimated" | "real" | "mixed";
  estimatedAmount?: number;
  actualCreditsTotal?: number;
  realActualCreditsTotal?: number;
  simulatedAmountTotal?: number;
  pricingUpdatedAt?: string | null;
  corruptLineCount?: number;
}

function isRealLedgerPlatform(platform: string | undefined): boolean {
  return platform === "libtv" || platform === "dreamina";
}

function isRealLedgerRow(row: Pick<LedgerRow, "platform" | "costKind">): boolean {
  return isRealLedgerPlatform(row.platform) || row.costKind === "estimated" || row.costKind === "real";
}

export type GenerationFact =
  | { kind: "batch"; record: BatchRecord }
  | { kind: "ledger"; row: LedgerRow }
  | { kind: "hide"; ids: string[]; at: string };

export async function createGenerationFacts(
  projectRoot: string,
  onProjection?: (receipt: ProjectionReceipt) => void,
  options: { readWriteMode?: () => WriteMode } = {},
) {
  const directory = avwDirPath(projectRoot);
  const batches = new Map<string, BatchRecord>();
  const ledger = new Map<string, LedgerRow>();
  const hidden = new Set<string>();
  const files = {
    batch: GENERATION_BATCHES_FILE_NAME,
    ledger: GENERATION_LEDGER_JSONL_FILE_NAME,
    hide: TASK_HISTORY_HIDDEN_FILE_NAME,
  } as const;
  let pending = Promise.resolve();
  let corruptLineCount = 0;

  function fold(fact: unknown): boolean {
    if (fact === null || typeof fact !== "object" || Array.isArray(fact)) return false;
    const candidate = fact as Partial<GenerationFact>;
    if (candidate.kind === "batch") {
      const record = candidate.record;
      if (
        record === null
        || typeof record !== "object"
        || record.snapshot === null
        || typeof record.snapshot !== "object"
        || typeof record.snapshot.id !== "string"
        || record.snapshot.id.length === 0
        || typeof record.snapshot.fingerprint !== "string"
        || !Array.isArray(record.snapshot.items)
      ) {
        return false;
      }
      if (
        record.authorization !== undefined
        && (
          record.authorization === null
          || typeof record.authorization !== "object"
          || typeof record.authorization.authorizedBy !== "string"
          || !Array.isArray(record.authorization.taskIds)
        )
      ) {
        return false;
      }
      batches.set(record.snapshot.id, record);
      return true;
    }
    if (candidate.kind === "ledger") {
      const row = candidate.row;
      if (
        row === null
        || typeof row !== "object"
        || typeof row.taskId !== "string"
        || row.taskId.length === 0
        || typeof row.at !== "string"
        || typeof row.estimatedAmount !== "number"
        || !Number.isFinite(row.estimatedAmount)
      ) {
        return false;
      }
      ledger.set(row.taskId, row);
      return true;
    }
    if (candidate.kind === "hide") {
      if (!Array.isArray(candidate.ids) || !candidate.ids.every((id) => typeof id === "string")) {
        return false;
      }
      candidate.ids.forEach((id) => hidden.add(id));
      return true;
    }
    return false;
  }

  for (const file of Object.values(files)) {
    const detailed = await readJsonlRecordsDetailed<GenerationFact>(path.join(directory, file), {
      truncateTrailingPartial: false,
      onCorruptLine: ({ lineNumber, truncated }) => {
        console.warn(`[generation-facts] ${file} 跳过坏行 #${lineNumber}（truncated=${truncated}）`);
      },
    });
    corruptLineCount += detailed.corruptLineCount;
    for (const fact of detailed.records) {
      if (!fold(fact)) {
        corruptLineCount += 1;
        console.warn(`[generation-facts] ${file} 跳过结构畸形记录行`);
      }
    }
  }

  async function append(fact: GenerationFact): Promise<void> {
    if (options.readWriteMode?.() === "readonly") {
      throw new Error("readonly-mode-forbidden");
    }
    const snapshot = structuredClone(fact);
    const write = pending.then(async () => {
      await withProjectWriteLock(projectRoot, async () => {
        if (options.readWriteMode?.() === "readonly") {
          throw new Error("readonly-mode-forbidden");
        }
        await appendJsonlRecord(path.join(directory, files[snapshot.kind]), snapshot, {
          sync: true,
          repairTrailingPartial: true,
        });
      });
      fold(snapshot);
      if (snapshot.kind === "ledger") {
        const receipt = await rebuildLedgerProjection(projectRoot);
        try {
          onProjection?.(receipt);
        } catch {
          /* 观察口不能影响事实。 */
        }
      }
    });
    pending = write.catch(() => undefined);
    await write;
  }

  return { batches, ledger, hidden, append, get corruptLineCount() { return corruptLineCount; } };
}

export function taskLedgerRow(task: TaskView, binding: BatchTaskBinding): LedgerRow {
  const code = task.result?.ok === false ? task.result.error.code : "";
  const status = task.lifecycleState === "paused-for-auth"
    ? "paused-for-auth"
    : task.lifecycleState === "paused-stale"
      ? "paused-stale"
      : task.lifecycleState === "submission-uncertain"
        ? "submission-uncertain"
        : task.flags.includes("abandoned")
          ? "abandoned"
          : task.flags.includes("cancelled")
            ? "cancelled"
            : task.flags.includes("interrupted")
              ? "interrupted"
              : code === "generation-payment-failed"
                ? "payment-failed"
                : task.state !== "finished"
                  ? task.state
                  : task.result?.ok
                    ? "succeeded"
                    : "failed";
  const notCharged =
    status === "payment-failed"
    || (status === "cancelled" && task.platformReceipt === undefined)
    || (status === "paused-for-auth" && task.platformReceipt === undefined)
    || (status === "paused-stale" && task.platformReceipt === undefined)
    || (task.platformReceipt === undefined && status !== "submission-uncertain");
  const rawActualCredits = task.actualCredits ?? task.platformReceipt?.actualCredits ?? task.generation?.actualCredits;
  const isRemoteKnownSuccess = status === "succeeded" || task.failureClass === "local-save-failed";
  // 只有确认远端成功（含仅本地落盘失败但远端已完成）的任务才允许落入 actualCredits；失败/未知/挂起/未扣费行绝不计入实扣
  const actualCredits = isRemoteKnownSuccess && !notCharged ? rawActualCredits : undefined;
  const pricingUpdatedAt = task.pricingUpdatedAt ?? task.generation?.pricingUpdatedAt ?? binding.item.pricingUpdatedAt;
  const idempotencyKey = task.idempotencyKey ?? task.generation?.idempotencyKey;
  const cdnUrl = task.cdnUrl ?? task.platformReceipt?.cdnUrl;
  const rawPlatform = task.platformReceipt?.platform ?? task.targetPlatform ?? binding.item.platform;
  const platform: LedgerRow["platform"] =
    rawPlatform === "dreamina" ? "dreamina" : rawPlatform === "libtv" ? "libtv" : "mock";
  const isRealPlatform = isRealLedgerPlatform(platform);
  const costKind: LedgerRow["costKind"] =
    platform === "dreamina" ? "real" : platform === "libtv" ? "estimated" : "simulated";
  const simulatedAmount = !isRealPlatform && isRemoteKnownSuccess ? (actualCredits ?? binding.estimatedAmount) : 0;
  const settlement: LedgerRow["settlement"] = isRemoteKnownSuccess
    ? isRealPlatform
      ? (typeof actualCredits === "number" ? "actual" : "estimated")
      : "simulated"
    : notCharged
      ? "not-charged"
      : "unknown";
  return {
    taskId: task.id,
    batchId: binding.batchId,
    snapshotFingerprint: binding.snapshotFingerprint,
    objectId: binding.item.objectId,
    category: binding.item.category,
    authorizedBy: task.authorizedBy ?? "",
    platform,
    model: binding.item.model,
    ...(task.platformReceipt === undefined ? {} : { receipt: task.platformReceipt }),
    status,
    costKind,
    estimatedAmount: binding.estimatedAmount,
    simulatedAmount,
    ...(actualCredits === undefined ? {} : { actualCredits }),
    ...(pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(cdnUrl === undefined ? {} : { cdnUrl }),
    ...(task.failureClass === undefined ? {} : { failureClass: task.failureClass }),
    settlement,
    at: task.updatedAt,
  };
}

export function projectLedger(rows: LedgerRow[], corruptLineCount = 0): LedgerView {
  const empty = (): LedgerSummary => ({
    count: 0,
    estimatedAmount: 0,
    simulatedAmount: 0,
    actualCreditsTotal: 0,
    realEstimatedAmount: 0,
    realActualCreditsTotal: 0,
    simulatedEstimatedAmount: 0,
    unknownCount: 0,
  });
  const summary = empty();
  const byShot: Record<string, LedgerSummary> = Object.create(null) as Record<string, LedgerSummary>;
  const byType: Record<string, LedgerSummary> = Object.create(null) as Record<string, LedgerSummary>;
  let latestPricingDate: string | null = null;
  let hasReal = false;
  let hasRealDirectKind = false;
  let hasSimulated = false;
  function add(target: LedgerSummary, row: LedgerRow): void {
    const isReal = isRealLedgerRow(row);
    target.count++;
    target.estimatedAmount += row.estimatedAmount;
    target.simulatedAmount += row.simulatedAmount;
    if (isReal) {
      target.realEstimatedAmount = (target.realEstimatedAmount ?? 0) + row.estimatedAmount;
    } else {
      target.simulatedEstimatedAmount = (target.simulatedEstimatedAmount ?? 0) + row.estimatedAmount;
    }
    if (row.settlement === "actual" && typeof row.actualCredits === "number" && isReal) {
      target.actualCredits = (target.actualCredits ?? 0) + row.actualCredits;
      target.actualCreditsTotal = (target.actualCreditsTotal ?? 0) + row.actualCredits;
      target.realActualCreditsTotal = (target.realActualCreditsTotal ?? 0) + row.actualCredits;
    }
    if (row.settlement === "unknown") target.unknownCount++;
  }
  for (const row of rows) {
    const isReal = isRealLedgerRow(row);
    if (isReal) {
      hasReal = true;
      if (row.platform === "dreamina" || row.costKind === "real") {
        hasRealDirectKind = true;
      }
    } else {
      hasSimulated = true;
    }
    add(summary, row);
    add((byShot[row.objectId] ??= empty()), row);
    add((byType[row.category] ??= empty()), row);
    if (typeof row.pricingUpdatedAt === "string" && row.pricingUpdatedAt.length > 0) {
      latestPricingDate = row.pricingUpdatedAt;
    }
  }
  const viewCostKind: LedgerView["costKind"] =
    hasReal && hasSimulated
      ? "mixed"
      : hasReal
        ? (hasRealDirectKind ? "real" : "estimated")
        : "simulated";
  return structuredClone({
    rows,
    summary,
    byShot,
    byType,
    costKind: viewCostKind,
    estimatedAmount: summary.estimatedAmount,
    actualCreditsTotal: summary.actualCreditsTotal,
    realActualCreditsTotal: summary.realActualCreditsTotal,
    simulatedAmountTotal: summary.simulatedAmount,
    pricingUpdatedAt: latestPricingDate,
    ...(corruptLineCount > 0 ? { corruptLineCount } : {}),
  });
}

export function ledgerCsv(view: LedgerView): string {
  const cell = (value: unknown): string => {
    const text = String(value ?? "");
    return `"${(/^[=+\-@\t\r]/u.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
  };
  return (
    "\uFEFF"
    + [
      [
        "任务",
        "批次",
        "授权快照",
        "镜头",
        "类型",
        "成本性质",
        "按表估算点数",
        "Pricing日期",
        "模拟耗费",
        "平台实扣点数",
        "结算状态",
        "授权人",
        "平台",
        "模型",
        "平台回执",
        "状态",
      ],
      ...view.rows.map((row) => {
        const isReal = isRealLedgerRow(row);
        const costLabel =
          row.platform === "dreamina" || row.costKind === "real"
            ? "真实付费平台（即梦实扣积分）"
            : isReal
              ? "真实平台估算（以平台实扣为准）"
              : "本地模拟（非真实价格，不扣费）";
        return [
          row.taskId,
          row.batchId,
          row.snapshotFingerprint,
          row.objectId,
          row.category,
          costLabel,
          row.estimatedAmount,
          row.pricingUpdatedAt ?? "",
          row.simulatedAmount,
          isReal ? (row.settlement === "actual" && typeof row.actualCredits === "number" ? row.actualCredits : "") : 0,
          row.settlement,
          row.authorizedBy,
          row.platform,
          row.model,
          row.receipt?.platformTaskId,
          row.status,
        ];
      }),
    ]
      .map((row) => row.map(cell).join(","))
      .join("\r\n")
  );
}
