// E2 界面 —— 任务与体检结果的展示侧格式化与窄化工具：
// 把任务视图、导出回执折叠成人读文案（阶段中文名、耗时、本地时间），
// 只依赖镜像类型，不 import 服务代码。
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

/** 任务类型的中文短名（按钮/徽章/文案共用，如「取消生成」「导出 · 已完成」）。 */
export function taskTypeLabel(type: string): string {
  if (type === "generation") return "生成";
  if (type === "export") return "导出";
  return "体检";
}

/** 阶段中文名；未知阶段回退原名。 */
export function stageLabel(name: string): string {
  return STAGE_LABELS.get(name) ?? name;
}

/** 耗时格式化：<1 秒显示「xxx 毫秒」，<60 秒显示「x.x 秒」，否则「x 分 yy 秒」。 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`;
}

/** ISO 时间 → 本地时区中文展示（24 小时制，如 2026/10/27 14:30:05）；无法解析时原样返回。 */
export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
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
