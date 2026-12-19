// V3′ 生成管理 —— 纯展示格式化：类别中文名、任务可读状态（标签 + 层级 + 结论）、
// 批次与成本账本的摘要文案。
// 只依赖镜像类型与 shot-label 的短名，不 import 服务运行代码；未知输入回退原值，不抛错。
import type { LedgerView, TaskView } from "./types.js";
import { shotKeyOf } from "./shot-label.js";

/** 状态徽章的视觉层级（页面用 data-tone 配合 .v3-status 样式）。 */
export type StatusTone = "success" | "active" | "waiting" | "review" | "failure" | "warning" | "neutral";

/** 任务状态的人读投影：主视图中文状态、视觉层级、一句话可读结论。 */
export interface ReadableTaskStatus {
  /** 主视图中文状态，如「成功 · 待审核」「付费失败」「已撤队」「已放弃跟踪」「需要重新授权」。 */
  label: string;
  /** 视觉层级；页面用 data-tone 属性配合 .v3-status 样式。 */
  tone: StatusTone;
  /** 一句话可读结论；没有额外结论时为空字符串。 */
  detail: string;
}

/** 生成类别中文名；未知类别回退原值。 */
const CATEGORY_LABELS: ReadonlyMap<string, string> = new Map([
  ["character", "角色"],
  ["scene", "场景"],
  ["prop", "道具"],
  ["style", "风格"],
  ["keyframe", "关键帧"],
  ["video", "视频"],
]);

/** 生成类别 → 中文名（角色/场景/道具/风格/关键帧/视频）；未知回退原值。 */
export function generationCategoryLabel(category: string): string {
  return CATEGORY_LABELS.get(category) ?? category;
}

const RAW_SETTING_ID_PATTERN = /^(?:chr|sta|ang|scn|prop|sty)-/iu;
const RAW_SHOT_ID_PATTERN = /^shot-\d+[a-z]*$/iu;

/** 把原始对象 ID（shot-xxx / chr-xxx 等）转为人可读名称；找不到时避免直出原始技术编号。 */
export function humanizeObjectId(
  objectId: string,
  category?: string,
  labelLookup?: ReadonlyMap<string, string>,
): string {
  const trimmed = objectId.trim();
  if (trimmed.length === 0) return category ? `对应${generationCategoryLabel(category)}` : "对应对象";
  const mapped = labelLookup?.get(trimmed) ?? labelLookup?.get(trimmed.toLowerCase());
  if (mapped && mapped.trim().length > 0) return mapped.trim();
  if (category === "keyframe" || category === "video" || RAW_SHOT_ID_PATTERN.test(trimmed)) {
    return shotKeyOf(trimmed);
  }
  if (RAW_SETTING_ID_PATTERN.test(trimmed)) {
    const catLabel = category ? generationCategoryLabel(category) : "设定";
    return `对应${catLabel}`;
  }
  return trimmed;
}

/** 批次清单项的可读对象名：优先使用显示名或映射表；shot-001 转为镜头-001；设定原始编号脱敏。 */
export function batchItemObjectLabel(
  item: { category: string; objectId: string; displayName?: string; objectLabel?: string },
  labelLookup?: ReadonlyMap<string, string>,
): string {
  const explicit = item.displayName?.trim() || item.objectLabel?.trim();
  if (explicit && explicit.length > 0) return explicit;
  return humanizeObjectId(item.objectId, item.category, labelLookup);
}

/** 判断平台 ID 是否为真实云端付费平台（LibTV / 即梦）。 */
export function isRealPlatformId(platform: string | undefined | null): boolean {
  return platform === "libtv" || platform === "dreamina";
}

/** 平台徽标中文展示名（即梦 / LibTV / 模拟）。 */
export function platformDisplayLabel(platform: string | undefined | null): string {
  if (platform === "dreamina") return "即梦";
  if (platform === "libtv") return "LibTV";
  return "模拟";
}

/** 判断单条任务是否归属真实云端平台（LibTV / 即梦）；无平台信息时按 fallbackPlatform 回落。 */
export function isRealPlatformTask(
  task: TaskView,
  fallbackPlatform: "mock" | "libtv" | "dreamina" = "mock",
): boolean {
  const receiptPlatform = task.platformReceipt?.platform;
  if (isRealPlatformId(receiptPlatform)) return true;
  if (receiptPlatform === "mock") return false;
  const targetPlatform = task.targetPlatform;
  if (isRealPlatformId(targetPlatform)) return true;
  if (targetPlatform === "mock") return false;
  const itemPlatform = task.generation?.item?.platform;
  if (isRealPlatformId(itemPlatform)) return true;
  if (itemPlatform === "mock") return false;
  return isRealPlatformId(fallbackPlatform);
}

/** 任务 → 可读状态。判定顺序固定：排队（含待重新授权）→ 执行 → 撤队 → 放弃跟踪 →
 * 中断 → 失败（含付费失败/待重新授权）→ 生成成功待审 → 其他完成。
 * progressHint / error.message 有值时优先作为结论，保证与执行现场一致。 */
export function readableTaskStatus(
  task: TaskView,
  fallbackPlatform: "mock" | "libtv" | "dreamina" = "mock",
): ReadableTaskStatus {
  const lifecycleState = task.lifecycleState;
  if (task.state === "queued" && (task.recovery === "reauthorization-required" || lifecycleState === "paused-for-auth")) {
    return {
      label: "需重新授权",
      tone: "warning",
      detail: task.progressHint ?? "授权无法核验，未自动重提",
    };
  }
  if (lifecycleState === "paused-for-auth") {
    return {
      label: "需重新授权",
      tone: "warning",
      detail: task.progressHint ?? "平台授权失效，请重新授权",
    };
  }
  if (lifecycleState === "paused-stale") {
    return {
      label: "已暂停",
      tone: "warning",
      detail: task.progressHint ?? "提示词或设定已改，请重新确认",
    };
  }
  if (
    lifecycleState === "submission-uncertain"
    && !task.flags.includes("cancelled")
    && !task.flags.includes("abandoned")
  ) {
    const uncertainDetail = task.progressHint
      ?? (task.result !== undefined && !task.result.ok ? task.result.error.message : undefined)
      ?? "提交状态未明，请重查后再试";
    return {
      label: "待确认",
      tone: "warning",
      detail: uncertainDetail,
    };
  }
  if (task.state === "queued") {
    return { label: "排队中", tone: "waiting", detail: "排队中" };
  }
  if (task.state === "running") {
    return { label: "生成中", tone: "active", detail: task.progressHint ?? "" };
  }
  if (task.flags.includes("cancelled")) {
    if (task.type === "generation") {
      const isReal = isRealPlatformTask(task, fallbackPlatform);
      return {
        label: "已撤回",
        tone: "neutral",
        detail: isReal ? "已撤回，未扣费" : "已撤回，未消耗",
      };
    }
    return { label: "已取消", tone: "neutral", detail: "已取消" };
  }
  if (task.flags.includes("abandoned")) {
    const isReal = isRealPlatformTask(task, fallbackPlatform);
    const resolvedPlat =
      task.platformReceipt?.platform
      ?? task.targetPlatform
      ?? task.generation?.item?.platform
      ?? fallbackPlatform;
    const cloudName = resolvedPlat === "dreamina" ? "即梦" : "LibTV";
    return {
      label: "已停止跟踪",
      tone: "warning",
      detail: isReal
        ? `${cloudName}仍在运行，已停止本端跟踪（以平台实扣为准）`
        : "已停止本端跟踪（模拟模式不扣费）",
    };
  }
  if (task.flags.includes("interrupted")) {
    if (task.recovery === "reauthorization-required") {
      return { label: "需重新授权", tone: "warning", detail: task.progressHint ?? "请重新授权" };
    }
    return { label: "已中断", tone: "failure", detail: task.progressHint ?? "任务已中断" };
  }
  // 剩余状态均为 finished（queued/running 与带撤队/中断标志的任务已在上面返回）。
  const result = task.result;
  if (result !== undefined && !result.ok) {
    if (result.error.code === "generation-payment-failed") {
      return {
        label: "扣费失败",
        tone: "failure",
        detail: "扣费失败，请重新确认生成",
      };
    }
    if (task.recovery === "reauthorization-required") {
      return { label: "需重新授权", tone: "warning", detail: result.error.message };
    }
    if (task.type === "generation") {
      return { label: "生成失败", tone: "failure", detail: result.error.message };
    }
    return { label: "执行失败", tone: "failure", detail: result.error.message };
  }
  if (result !== undefined && result.ok && task.type === "generation") {
    return { label: "待审核", tone: "review", detail: "已生成，待审核" };
  }
  return { label: "已完成", tone: "success", detail: "" };
}

/** 按 costKind 严格解析账本/分组的「按表估算点数」，0 值绝不被 || simulatedAmount 吞掉。 */
export function resolveLedgerSummaryEstimated(
  summary: Pick<
    LedgerView["summary"],
    "estimatedAmount" | "simulatedAmount" | "realEstimatedAmount" | "simulatedEstimatedAmount"
  >,
  costKind: LedgerView["costKind"] = "simulated",
): number {
  if (costKind === "estimated" || costKind === "real") {
    return summary.realEstimatedAmount ?? summary.estimatedAmount ?? 0;
  }
  if (costKind === "mixed") {
    return summary.estimatedAmount ?? 0;
  }
  return summary.estimatedAmount ?? summary.simulatedEstimatedAmount ?? summary.simulatedAmount ?? 0;
}

/** 按单条账本记录严格解析估算点数（estimatedAmount 为 0 时仍返回 0，不回退 simulatedAmount）。 */
export function resolveLedgerRowEstimated(
  row: {
    estimatedAmount?: number;
    simulatedAmount?: number;
    costKind?: string;
    platform?: string;
  },
): number {
  if (isRealPlatformId(row.platform) || row.costKind === "estimated" || row.costKind === "real") {
    return row.estimatedAmount ?? 0;
  }
  return row.estimatedAmount ?? row.simulatedAmount ?? 0;
}

/** 严格按 costKind 解析账本「按表估算点数」，避免 realEstimatedAmount=0 时 ?? 吞掉 estimatedAmount。 */
export function resolveLedgerEstimatedTotal(ledger: LedgerView): number {
  return resolveLedgerSummaryEstimated(ledger.summary, ledger.costKind);
}

/** 解析账本实扣点数（优先 realActualCreditsTotal，再回退 actualCreditsTotal/actualCredits）。 */
export function resolveLedgerActualTotal(ledger: LedgerView): number {
  const { summary } = ledger;
  return summary.realActualCreditsTotal ?? summary.actualCreditsTotal ?? summary.actualCredits ?? 0;
}

/** 成本账本汇总：清晰并列展示按表估算与平台实扣点数，严格区分有效平台与账本 costKind。 */
export function ledgerSummaryText(
  summary: LedgerView["summary"],
  costKind: LedgerView["costKind"] = "simulated",
  effectivePlatform?: "mock" | "libtv" | "dreamina",
): string {
  const actualTotal = summary.realActualCreditsTotal ?? summary.actualCreditsTotal ?? summary.actualCredits ?? 0;
  const est = resolveLedgerSummaryEstimated(summary, costKind);
  const unknownSuffix = summary.unknownCount > 0 ? ` · 未知 ${summary.unknownCount} 笔` : "";
  if (costKind === "real") {
    return `${summary.count} 笔 · 预估 ${est} 点 · 实扣 ${actualTotal} 点${unknownSuffix}`;
  }
  if (costKind === "estimated") {
    return `${summary.count} 笔 · 估算 ${est} 点 · 实扣 ${actualTotal} 点${unknownSuffix}`;
  }
  if (costKind === "mixed") {
    const realEst = summary.realEstimatedAmount ?? 0;
    const simEst = summary.simulatedEstimatedAmount ?? summary.simulatedAmount;
    return `${summary.count} 笔 · 估算 ${est} 点（真实 ${realEst} · 模拟 ${simEst}） · 实扣 ${actualTotal} 点${unknownSuffix}`;
  }
  if (effectivePlatform === "dreamina" || effectivePlatform === "libtv") {
    const simNote = summary.count > 0 ? `（历史模拟 ${summary.simulatedAmount} 点）` : "";
    return `${summary.count} 笔 · 估算 ${est} 点 · 实扣 ${actualTotal} 点${simNote}${unknownSuffix}`;
  }
  return `${summary.count} 笔 · 模拟 ${summary.simulatedAmount} 点（不扣费）${unknownSuffix}`;
}
