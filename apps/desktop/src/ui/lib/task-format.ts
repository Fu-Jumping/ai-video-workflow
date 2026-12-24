// E2 界面 —— 任务与体检结果的展示侧格式化与窄化工具：
// 把任务视图、导出回执折叠成人读文案（阶段名、耗时、本地时间），
// 支持全部 5 种界面语种的 Intl 日期/时长格式化。
import { formatDurationMs, formatTimestampLocalized } from "../../shared/i18n/formatter.js";
import { getEffectiveLocale, type ResolvedLocale } from "./i18n.js";
import type { ExportSummary, TaskView } from "./types.js";

/** 体检四阶段展示顺序与中文名（与 service 的 HEALTH_CHECK_STAGE_NAMES 同序）。 */
export const HEALTH_CHECK_STAGES: ReadonlyArray<{ name: string; label: string }> = [
  { name: "scan-project", label: "扫描项目" },
  { name: "layer-alignment", label: "层级对齐" },
  { name: "impact-recalc", label: "影响面重算" },
  { name: "summary", label: "汇总" },
];

/** 生成五阶段展示顺序与中文名（与 service 的 GENERATION_STAGE_NAMES 同序）。 */
export const GENERATION_STAGES: ReadonlyArray<{ name: string; label: string }> = [
  { name: "authorize", label: "授权" },
  { name: "submit-platform", label: "提交平台" },
  { name: "await-platform", label: "生成中" },
  { name: "download", label: "下载" },
  { name: "archive", label: "归档" },
];

/** 导出三阶段展示顺序与中文名（与 service 的 EXPORT_STAGE_NAMES 同序）。 */
export const EXPORT_STAGES: ReadonlyArray<{ name: string; label: string }> = [
  { name: "sequence-snapshot", label: "顺序快照" },
  { name: "media-pack", label: "素材包" },
  { name: "jianying-draft", label: "剪映草稿" },
];

/** 全部已知阶段的中文对照（三类任务合并；未知阶段回退原名）。 */
const STAGE_LABELS: ReadonlyMap<string, string> = new Map(
  [...HEALTH_CHECK_STAGES, ...GENERATION_STAGES, ...EXPORT_STAGES].map((stage) => [stage.name, stage.label]),
);

/** 任务类型的短名（按钮/徽章/文案共用，如「取消生成」「导出 · 已完成」）。 */
export function taskTypeLabel(type: string): string {
  if (type === "generation") return "生成";
  if (type === "export") return "导出";
  return "体检";
}

/** 阶段名；未知阶段回退原名。 */
export function stageLabel(name: string): string {
  return STAGE_LABELS.get(name) ?? name;
}

/** 耗时格式化：随当前界面语言自动按本地习惯展示毫秒 / 秒 / 分秒。 */
export function formatDuration(ms: number, locale: ResolvedLocale = getEffectiveLocale()): string {
  return formatDurationMs(ms, locale);
}

/** ISO 时间 → 本地时区多语言展示（24 小时制）；无法解析时原样返回。 */
export function formatTimestamp(iso: string, locale: ResolvedLocale = getEffectiveLocale()): string {
  return formatTimestampLocalized(iso, locale);
}

/** 从任务视图窄化出导出回执；非 export、无结果或失败结果一律返回 null。 */
export function readExportSummary(task: TaskView): ExportSummary | null {
  if (task.type !== "export" || !task.result || !task.result.ok) return null;
  return task.result.data as ExportSummary;
}

/** 时间戳短展示（月-日 时:分）。审核屏（V1）共用本函数。 */
export function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
