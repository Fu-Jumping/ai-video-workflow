// 生成成本账本投影（.cranefilm/generation-ledger.md）：区分真实平台（LibTV）与本地模拟记录，汇总按表估算点数与平台实扣点数。
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AVW_DIR_NAME, AVW_GENERATION_LEDGER_MD_REL_PATH, GENERATION_LEDGER_JSONL_FILE_NAME } from "../persist/avw-paths.js";
import { humanText, projectionNotice, safeProjectPath, writeProjection, type ProjectionReceipt } from "../persist/human-projection.js";

export const ledgerProjectionPath = AVW_GENERATION_LEDGER_MD_REL_PATH;

const rowSchema = z
  .object({
    taskId: z.string(),
    objectId: z.string(),
    category: z.string(),
    platform: z.string().optional(),
    status: z.string(),
    costKind: z.enum(["simulated", "estimated", "real"]),
    estimatedAmount: z.number().finite(),
    simulatedAmount: z.number().finite(),
    actualCredits: z.number().finite().optional(),
    pricingUpdatedAt: z.string().optional(),
    settlement: z.enum(["simulated", "estimated", "actual", "not-charged", "unknown"]),
    at: z.string(),
  })
  .passthrough();

export async function rebuildLedgerProjection(projectRoot: string): Promise<ProjectionReceipt> {
  let raw: string;
  try {
    raw = await readFile(await safeProjectPath(projectRoot, `${AVW_DIR_NAME}/${GENERATION_LEDGER_JSONL_FILE_NAME}`), "utf8");
  } catch (error) {
    return {
      ok: false,
      path: ledgerProjectionPath,
      code: (error as Error).message === "path-unsafe" ? "path-unsafe" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "source-missing" : "source-invalid",
      sourceIssues: 1,
    };
  }
  const rows = new Map<string, z.infer<typeof rowSchema>>();
  let issues = 0;
  for (const text of raw.split(/\r?\n/u).filter((line) => line.trim())) {
    try {
      const fact = JSON.parse(text) as { kind: string; row: unknown };
      if (fact.kind !== "ledger") throw new Error();
      const row = rowSchema.parse(fact.row);
      rows.set(row.taskId, row);
    } catch {
      issues++;
    }
  }
  if (rows.size === 0 && issues > 0) return { ok: false, path: ledgerProjectionPath, code: "source-invalid", sourceIssues: issues };

  const rowList = [...rows.values()];
  const isRealRow = (row: z.infer<typeof rowSchema>): boolean =>
    row.platform === "libtv" || row.platform === "dreamina" || row.costKind === "estimated" || row.costKind === "real";
  const hasReal = rowList.some(isRealRow);
  const hasSimulated = rowList.some((row) => !isRealRow(row));
  const modeNotice = hasReal && hasSimulated
    ? "本账本同时包含真实平台（LibTV / 即梦）与本地模拟记录：真实平台最终以平台实扣点数为准；本地模拟记录不是真实价格，不产生真实扣费。未知结算保留为未知，不补算真实成本。"
    : hasReal
      ? "本账本记录真实平台（LibTV / 即梦）生成事实：按表估算点数仅供参考，实际以平台实扣点数为准。未知结算保留为未知，不补算真实成本。"
      : "当前账本仅含本地模拟平台记录，不是真实价格，不产生真实扣费。未知结算保留为未知，不补算真实成本。";

  const lines = [
    "# 生成成本账本",
    "",
    projectionNotice,
    modeNotice,
    "",
    "损坏或不可读记录：" + issues,
    "",
    "## 逐笔事实",
    "",
  ];
  const statusNames: Record<string, string> = {
    queued: "等待执行",
    running: "执行中",
    succeeded: "完成",
    failed: "失败",
    cancelled: "已取消",
    abandoned: "放弃跟踪",
    interrupted: "中断",
    "payment-failed": "余额不足或扣费失败",
    "paused-for-auth": "暂停等待重新登录",
    "paused-stale": "上游已改暂停",
    "submission-uncertain": "发单待核查",
  };
  const settlementNames: Record<z.infer<typeof rowSchema>["settlement"], string> = {
    actual: "平台实扣已确认",
    estimated: "真实平台按表估算（待实扣回报）",
    simulated: "本地模拟（不扣费）",
    "not-charged": "未计费",
    unknown: "未知结算",
  };

  interface GroupBucket {
    estimatedAmount: number;
    actualCreditsTotal: number;
    realActualCredits: number;
    simulatedAmount: number;
  }
  const emptyBucket = (): GroupBucket => ({
    estimatedAmount: 0,
    actualCreditsTotal: 0,
    realActualCredits: 0,
    simulatedAmount: 0,
  });

  const byShot = new Map<string, GroupBucket>();
  const byType = new Map<string, GroupBucket>();
  let estimatedAmountTotal = 0;
  let realEstimatedTotal = 0;
  let simulatedEstimatedTotal = 0;
  let actualCreditsTotal = 0;
  let realActualCreditsTotal = 0;
  let simulatedActualCreditsTotal = 0;
  let unknown = 0;

  for (const [index, row] of rowList.entries()) {
    const isReal = isRealRow(row);
    const pricingSuffix = row.pricingUpdatedAt ? `（定价日期：${row.pricingUpdatedAt}）` : "";
    const actualDisplay = isReal
      ? (row.settlement === "actual" && typeof row.actualCredits === "number"
        ? `${row.actualCredits}（真实平台实扣）`
        : "待平台回报")
      : (typeof row.actualCredits === "number"
        ? `${row.actualCredits}（模拟回报，不扣费）`
        : `0（模拟耗费 ${row.simulatedAmount}，不扣费）`);
    const platformLabel =
      row.platform === "dreamina"
        ? "即梦（真实平台）"
        : isReal
          ? "LibTV（真实平台）"
          : "本地模拟（不扣费）";
    lines.push(
      "### 第 " + (index + 1) + " 笔",
      "",
      "镜头：" + row.objectId,
      "类型：" + row.category,
      "平台：" + platformLabel,
      "时间：" + row.at,
      "状态：" + (Object.hasOwn(statusNames, row.status) ? statusNames[row.status]! : "未验证"),
      "按表估算点数：" + row.estimatedAmount + pricingSuffix,
      "平台实扣点数：" + actualDisplay,
      "结算：" + (Object.hasOwn(settlementNames, row.settlement) ? settlementNames[row.settlement]! : "未知结算"),
      "",
      "<details><summary>技术明细</summary>",
      "",
      "任务定位：" + row.taskId,
      "",
      "</details>",
      "",
    );
    estimatedAmountTotal += row.estimatedAmount;
    if (isReal) realEstimatedTotal += row.estimatedAmount;
    else simulatedEstimatedTotal += row.estimatedAmount;
    if (isReal) {
      if (row.settlement === "actual" && typeof row.actualCredits === "number") {
        actualCreditsTotal += row.actualCredits;
        realActualCreditsTotal += row.actualCredits;
      }
    } else if (typeof row.actualCredits === "number") {
      simulatedActualCreditsTotal += row.actualCredits;
    }

    const shotBucket = byShot.get(row.objectId) ?? emptyBucket();
    shotBucket.estimatedAmount += row.estimatedAmount;
    shotBucket.simulatedAmount += row.simulatedAmount;
    if (isReal && row.settlement === "actual" && typeof row.actualCredits === "number") {
      shotBucket.actualCreditsTotal += row.actualCredits;
      shotBucket.realActualCredits += row.actualCredits;
    }
    byShot.set(row.objectId, shotBucket);

    const typeBucket = byType.get(row.category) ?? emptyBucket();
    typeBucket.estimatedAmount += row.estimatedAmount;
    typeBucket.simulatedAmount += row.simulatedAmount;
    if (isReal && row.settlement === "actual" && typeof row.actualCredits === "number") {
      typeBucket.actualCreditsTotal += row.actualCredits;
      typeBucket.realActualCredits += row.actualCredits;
    }
    byType.set(row.category, typeBucket);

    if (row.settlement === "unknown") unknown++;
  }
  lines.push(
    "## 汇总统计",
    "",
    `- 按表估算点数合计（estimatedAmount）：${estimatedAmountTotal}（真实平台 ${realEstimatedTotal} / 本地模拟 ${simulatedEstimatedTotal}）`,
    `- 平台实扣点数合计（actualCreditsTotal）：${actualCreditsTotal}（真实平台实扣 ${realActualCreditsTotal} / 本地模拟回报 ${simulatedActualCreditsTotal}）`,
    "",
    "## 按镜头汇总（估算 / 实扣）",
    "",
    ...[...byShot].map(
      ([key, bucket]) =>
        `- ${key}：按表估算 ${bucket.estimatedAmount} / 平台实扣 ${bucket.actualCreditsTotal}（真实实扣 ${bucket.realActualCredits}，模拟耗费 ${bucket.simulatedAmount}）`,
    ),
    "",
    "## 按类型汇总（估算 / 实扣）",
    "",
    ...[...byType].map(
      ([key, bucket]) =>
        `- ${key}：按表估算 ${bucket.estimatedAmount} / 平台实扣 ${bucket.actualCreditsTotal}（真实实扣 ${bucket.realActualCredits}，模拟耗费 ${bucket.simulatedAmount}）`,
    ),
    "",
    "未知结算笔数：" + unknown,
    "",
    "CSV 导出提示：在应用任务中心导出生成账本 CSV，逐笔事实仍以机器账本为准。",
    "",
  );
  return writeProjection(projectRoot, ledgerProjectionPath, humanText(lines.join("\n")), issues);
}
