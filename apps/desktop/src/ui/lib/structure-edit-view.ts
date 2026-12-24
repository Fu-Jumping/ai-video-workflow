// V2′ 结构编辑 —— 界面侧中文文案与状态映射的唯一来源。
// 服务合同（StructureNode / StructureOperation / StructurePreview / StructureReceipt）由
// workbench-contracts.ts 转出口；本文件只做展示层映射与表单组装，不新增业务判定：
// 写入、备份、恢复、影响范围、P4 重看全部由既有服务计算，界面不得改写或推断。
import type { OpenProjectSummary } from "./types.js";
import type {
  PreparedStructurePreview,
  StructureNode,
  StructureOperation,
  StructureReceipt,
} from "./workbench-contracts.js";

/** 表单可选动作；与现有服务 operation.type 一一对应，额外加 up/down 两个排序快捷动作。 */
export type StructureAction = "rename" | "set-settings" | "set-context" | "add" | "delete" | "move" | "up" | "down";

/** 未确认结构草稿（GET /api/project/structure/draft 的返回形状）。 */
export interface StructureDraft {
  operations: StructureOperation[];
  baselineFingerprint: string;
}

/** 操作表单的可编辑输入；buildStructureOperation 是唯一组装入口（从既有面板原样迁移）。 */
export interface OperationDraft {
  action: StructureAction;
  target: StructureNode;
  boards: StructureNode[];
  name: string;
  settings: string;
  context: string;
  content: string;
  targetShotId: string;
  position: number;
}

/** 把表单输入折叠成服务合同里的 StructureOperation；语义与既有面板完全一致。 */
export function buildStructureOperation(draft: OperationDraft): StructureOperation {
  const { action, target, boards, name, settings, context, content, targetShotId, position } = draft;
  if (action === "rename") return { type: "rename", nodeId: target.id, name: name.trim() };
  if (action === "set-settings") {
    return {
      type: "set-settings",
      nodeId: target.id,
      refs: settings.split(/[，,、]/u).map((item) => item.trim()).filter(Boolean),
    };
  }
  if (action === "set-context") return { type: "set-context", nodeId: target.id, context: context.trim() };
  if (action === "add") {
    if (target.kind !== "shot") throw new Error("请选择镜头");
    return {
      type: "add", kind: "storyboard", parentId: target.id, id: crypto.randomUUID(),
      name: name.trim(), content, position,
    };
  }
  if (target.kind !== "storyboard") throw new Error("请选择分镜");
  if (action === "delete") return { type: "delete", nodeId: target.id };
  if (action === "move") return { type: "move", nodeId: target.id, targetParentId: targetShotId, position };
  const ordered = boards.map((board) => board.id);
  const index = ordered.indexOf(target.id);
  const next = index + (action === "up" ? -1 : 1);
  if (index < 0 || next < 0 || next >= ordered.length) throw new Error("已到边界");
  [ordered[index], ordered[next]] = [ordered[next]!, ordered[index]!];
  return { type: "reorder", parentId: target.parentId!, orderedIds: ordered };
}

/** 界面状态机的九个可见阶段（外加未展开的 idle）。 */
export type StructureEditStage =
  | "idle"
  | "loading"
  | "ready"
  | "previewing"
  | "awaiting-confirmation"
  | "writing"
  | "success"
  | "partial"
  | "conflict"
  | "failed";

export type StructureTone = "neutral" | "working" | "warning" | "danger" | "success";

/** 固定文案常量：组件与测试共用，避免同一句中文出现两个版本。 */
export const STRUCTURE_COPY = {
  entryTitle: "调整结构",
  entryHint: "先预览影响，再确认写入",
  expandAction: "展开调整结构",
  collapseAction: "收起调整结构",
  loadFailedTitle: "结构读取失败",
  operationFailedTitle: "操作未完成",
  previewAction: "预览影响",
  previewingAction: "预览中…",
  confirmCheckbox: "确认范围",
  writeAction: "确认写入",
  writingAction: "写入中…",
  recheck: "待重看",
  backup: "将备份",
  receiptTitle: "写入结果",
  restoreAction: "恢复备份",
  restoreConfirm: "确认恢复",
  restorable: "可恢复",
  notWrittenNotice: "预览中，尚未写入",
  draftRecoveryTitle: "有未写入的草稿",
  draftRecoveryAction: "恢复草稿",
  objectLabel: "对象",
  actionLabel: "操作",
  nameLabel: "名称",
  settingsLabel: "设定引用",
  contextLabel: "镜头语境",
  contentLabel: "分镜正文",
  targetShotLabel: "目标镜头",
  positionLabel: "目标位置",
  previewTitle: "影响预览",
  receiptTitleLine: "回执",
} as const;

const ACTION_LABELS: Record<StructureAction, string> = {
  rename: "改名",
  "set-settings": "继承设定",
  "set-context": "镜头语境",
  add: "新增分镜",
  delete: "删除分镜",
  move: "移动",
  up: "前移",
  down: "后移",
};

/** 表单动作下拉的全部选项（顺序稳定，测试可直接按文案点击）。 */
export const STRUCTURE_ACTIONS: ReadonlyArray<{ value: StructureAction; label: string }> =
  (["rename", "set-settings", "set-context", "add", "delete", "move", "up", "down"] as const)
    .map((value) => ({ value, label: ACTION_LABELS[value] }));

const STAGE_LABELS: Record<StructureEditStage, string> = {
  idle: "未开始",
  loading: "读取中",
  ready: "待预览",
  previewing: "预览中",
  "awaiting-confirmation": "待确认",
  writing: "写入中",
  success: "已完成",
  partial: "部分完成",
  conflict: "有冲突",
  failed: "未完成",
};

const STAGE_TONES: Record<StructureEditStage, StructureTone> = {
  idle: "neutral",
  loading: "working",
  ready: "neutral",
  previewing: "working",
  "awaiting-confirmation": "warning",
  writing: "working",
  success: "success",
  partial: "warning",
  conflict: "danger",
  failed: "danger",
};

const STAGE_DETAILS: Record<StructureEditStage, string> = {
  idle: "未开始",
  loading: "加载中…",
  ready: "先预览影响再写入",
  previewing: "预览中…",
  "awaiting-confirmation": "勾选确认后写入",
  writing: "写入中…",
  success: "已写入",
  partial: "部分已写入，请核对回执",
  conflict: "文件已变化，请重新预览",
  failed: "未写入，请核对原因后重试",
};

export function stageLabel(stage: StructureEditStage): string { return STAGE_LABELS[stage]; }
export function stageTone(stage: StructureEditStage): StructureTone { return STAGE_TONES[stage]; }
export function stageDetail(stage: StructureEditStage): string { return STAGE_DETAILS[stage]; }

const RECEIPT_LABELS: Record<StructureReceipt["status"], string> = {
  applying: "写入中",
  success: "已完成",
  conflict: "有冲突",
  "backup-failed": "备份失败",
  "write-failed": "写入失败",
  "self-check-failed": "自检未通过",
  partial: "部分完成",
  "rolled-back": "已恢复",
};

const RECEIPT_TONES: Record<StructureReceipt["status"], StructureTone> = {
  applying: "working",
  success: "success",
  conflict: "danger",
  "backup-failed": "danger",
  "write-failed": "danger",
  "self-check-failed": "danger",
  partial: "warning",
  "rolled-back": "danger",
};

export function receiptStatusLabel(status: StructureReceipt["status"]): string { return RECEIPT_LABELS[status]; }
export function receiptTone(status: StructureReceipt["status"]): StructureTone { return RECEIPT_TONES[status]; }

/** 回执状态折叠成阶段标签（用于入口/状态条）。 */
export function receiptStage(status: StructureReceipt["status"]): StructureEditStage {
  if (status === "applying") return "writing";
  if (status === "success") return "success";
  if (status === "partial") return "partial";
  if (status === "conflict") return "conflict";
  return "failed";
}

const FILE_STATUS_LABELS: Record<StructureReceipt["files"][number]["status"], string> = {
  pending: "待写入",
  written: "已写入",
  failed: "写入失败",
  skipped: "已跳过",
};

export function fileStatusLabel(status: StructureReceipt["files"][number]["status"]): string {
  return FILE_STATUS_LABELS[status];
}

const RESTORE_LABELS: Record<NonNullable<StructureReceipt["restore"]>["status"], string> = {
  conflict: "恢复冲突",
  partial: "部分恢复",
  "self-check-failed": "恢复自检未通过",
  success: "已按备份恢复",
};

export function restoreStatusLabel(status: NonNullable<StructureReceipt["restore"]>["status"]): string {
  return RESTORE_LABELS[status];
}

const RESTORE_FILE_LABELS: Record<NonNullable<StructureReceipt["restore"]>["files"][number]["status"], string> = {
  restored: "已恢复",
  unchanged: "无需恢复",
  failed: "恢复失败",
  skipped: "已跳过",
};

export function restoreFileStatusLabel(status: NonNullable<StructureReceipt["restore"]>["files"][number]["status"]): string {
  return RESTORE_FILE_LABELS[status];
}

const RECHECK_REASON_LABELS: Record<string, string> = {
  ownership: "所属关系变化",
  settings: "继承设定变化",
  context: "镜头语境变化",
  removed: "对象已删除",
};

export function recheckReasonLabel(reason: string): string {
  return RECHECK_REASON_LABELS[reason] ?? "需要重新核对";
}

const CHANGE_TYPE_LABELS: Record<StructureOperation["type"], string> = {
  add: "新增分镜",
  delete: "删除分镜",
  rename: "改名",
  reorder: "调整顺序",
  move: "移动",
  "set-settings": "继承设定",
  "set-context": "镜头语境",
};

export function changeTypeLabel(type: StructureOperation["type"]): string { return CHANGE_TYPE_LABELS[type]; }

const NODE_KIND_LABELS: Record<StructureNode["kind"], string> = {
  scene: "场",
  group: "镜头组",
  shot: "镜头",
  storyboard: "分镜",
};

export function nodeKindLabel(kind: StructureNode["kind"]): string { return NODE_KIND_LABELS[kind]; }

/** 主视图只显示节点 name；查不到时给中性称呼，绝不回退到内部 nodeId。 */
export function nodeLabel(nodesById: ReadonlyMap<string, StructureNode>, id: string): string {
  const node = nodesById.get(id);
  if (node === undefined) return "结构调整记录中的对象";
  return node.name.trim() === "" ? "未命名对象" : node.name;
}

/** 文件展示名：只取相对路径最后一段，技术路径留给展开明细。 */
export function fileDisplayName(relPath: string): string {
  const parts = relPath.split(/[\\/]/u).filter((part) => part !== "");
  return parts[parts.length - 1] ?? relPath;
}

/** 与既有面板一致的可恢复判定（服务决定备份是否存在，界面不额外收紧）。 */
export function isRestorableReceipt(receipt: StructureReceipt): boolean {
  if (!["success", "partial", "write-failed", "self-check-failed"].includes(receipt.status)) return false;
  return receipt.restore === undefined || receipt.restore.status === "conflict";
}

export interface ReceiptCounts {
  written: number;
  failed: number;
  skipped: number;
  pending: number;
  total: number;
}

export function receiptCounts(receipt: StructureReceipt): ReceiptCounts {
  return {
    written: receipt.files.filter((file) => file.status === "written").length,
    failed: receipt.files.filter((file) => file.status === "failed").length,
    skipped: receipt.files.filter((file) => file.status === "skipped").length,
    pending: receipt.files.filter((file) => file.status === "pending").length,
    total: receipt.files.length,
  };
}

export interface RestoreCounts {
  restored: number;
  unchanged: number;
  failed: number;
  skipped: number;
  total: number;
}

export function restoreCounts(restore: NonNullable<StructureReceipt["restore"]>): RestoreCounts {
  return {
    restored: restore.files.filter((file) => file.status === "restored").length,
    unchanged: restore.files.filter((file) => file.status === "unchanged").length,
    failed: restore.files.filter((file) => file.status === "failed").length,
    skipped: restore.files.filter((file) => file.status === "skipped").length,
    total: restore.files.length,
  };
}

/** 预览摘要：本次会改多少文件、影响多少结构节点、多少待重看、关联多少草稿。 */
export function previewHeadline(preview: PreparedStructurePreview): string {
  const files = preview.confirmationScope.length;
  const affected = preview.impact.directNodes.length;
  const recheck = preview.impact.needsRecheck.length;
  const drafts = preview.impact.drafts.length;
  const base = `改 ${files} 个文件 · 影响 ${affected} 项 · 待重看 ${recheck} 项`;
  return drafts > 0 ? `${base} · 关联草稿 ${drafts} 项` : base;
}

/** 回执摘要：逐项回执 · 状态 · 已写入/总数。 */
export function receiptHeadline(receipt: StructureReceipt): string {
  const counts = receiptCounts(receipt);
  return receiptStatusLabel(receipt.status) + " · 已写入 " + counts.written + " / " + counts.total + " 项";
}

/** 在项目摘要里找镜头的展示名；找不到返回 undefined，由调用方回退。 */
export function findShotLabel(summary: OpenProjectSummary | null, shotId: string | undefined): string | undefined {
  if (summary === null || shotId === undefined) return undefined;
  for (const scene of summary.scenes) {
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        if (shot.shotId === shotId) return shot.displayName ?? shot.shotId;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 主视图错误文本边界：服务返回的原始错误可以包含路径、JSON、内部编号、英文状态码与机器报错。
// 主视图只显示可读中文；原始文本只在回执的「技术明细」里完整保留。
// ---------------------------------------------------------------------------

const CJK = /[\u3400-\u9fff]/u;
const URL_TEXT = /\bhttps?:\/\/[^\s"'，。；：、）()]+/giu;
const ERROR_PREFIX = /^\s*(?:[A-Z][A-Z0-9_]{2,}|(?:[A-Z][a-z]+)?Error)\s*[:：]\s*/u;
const NODE_ID = /\b(?:scene|group|shot|storyboard):[^\s"'，。；：、）()]+/gu;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const UUID_ONE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const LONG_HEX = /(?<![0-9a-z])[0-9a-f]{32,}(?![0-9a-z])/giu;
const INTERNAL_KEY_VALUE = /\b(?:previewId|receiptId|nodeId|fingerprint|baselineFingerprint|confirmationScope|relPath|sha256|file|path)\s*[=:：]\s*(?:"[^"]*"|'[^']*'|[^\s，。；]+)/giu;
const INTERNAL_WORD = /\b(?:previewId|receiptId|nodeId|fingerprint|baselineFingerprint|confirmationScope|relPath|sha256|apply)\b/giu;
const STATUS_CODE = /\b(?:success|partial|conflict|backup-failed|write-failed|self-check-failed|rolled-back|applying|pending|written|failed|skipped|restored|unchanged)\b/giu;
const KEBAB_CODE = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/giu;
const CAMEL_FIELD = /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/gu;
const UPPER_CODE = /\b[A-Z][A-Z0-9_]{2,}\b/gu;
const WINDOWS_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\\/\s"'，。；：、）()]+[\\/])*([^\\/\s"'，。；：、）()]+)/gu;
const POSIX_PATH = /(^|[\s"'（(])(\/(?:[^\s"'，。；：、）()]+\/)*)([^\s"'，。；：、）()]+)/gu;
const RELATIVE_PATH = /(?:[\w\u3400-\u9fff.-]+\\)+[\w\u3400-\u9fff.-]+|(?:[\w\u3400-\u9fff.-]+\/)+[\w\u3400-\u9fff.-]+\.(?:md|json|png|jpe?g|webp|mp4|mov|wav|mp3|ya?ml|txt|log|csv|ts|tsx|js|jsx|mjs|cjs|bak|tmp|svg|gif)(?![\w.-])/giu;
const DANGLING_SEPARATOR = /\s*[:：=]\s*(?=，|。|；|$)/gu;
const TRAILING_PUNCTUATION = /[\s：:，,；;、=]+$/u;
const LEADING_PUNCTUATION = /^[\s：:，,；;、=]+/u;

function stripJsonLike(raw: string): string {
  let current = raw;
  for (let round = 0; round < 8; round += 1) {
    const next = current.replace(/\{[^{}]*\}/gu, " ").replace(/\[[^[\]]*\]/gu, " ");
    if (next === current) break;
    current = next;
  }
  return current;
}

function capVisible(text: string, max = 120): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join("") + "…";
}

/** 路径只保留可读文件名；内部编号文件（如 <uuid>.json）整段丢弃，避免只剩扩展名。 */
function pathTail(match: string): string {
  const parts = match.split(/[\\/]/u).filter((part) => part !== "");
  const tail = parts[parts.length - 1] ?? "";
  if (tail === "" || UUID_ONE.test(tail) || /^\.[A-Za-z0-9]+$/u.test(tail)) return " ";
  return tail;
}

/**
 * 主视图清理：英文错误码、绝对/相对路径（只保留文件名）、JSON、内部字段与状态码、
 * UUID/指纹等标识一律移除；清理后没有中文就使用调用方给的中文兜底。
 */
export function sanitizeVisibleMessage(raw: string, fallback = ""): string {
  const cleaned = stripJsonLike(raw)
    .trim()
    .replace(URL_TEXT, " ")
    .replace(ERROR_PREFIX, "")
    .replace(INTERNAL_KEY_VALUE, " ")
    .replace(NODE_ID, " ")
    .replace(WINDOWS_PATH, (_match: string, tail: string) => pathTail(tail))
    .replace(POSIX_PATH, (_match: string, prefix: string, _directory: string, tail: string) => prefix + pathTail(tail))
    .replace(RELATIVE_PATH, pathTail)
    .replace(UUID, " ")
    .replace(LONG_HEX, " ")
    .replace(INTERNAL_WORD, " ")
    .replace(STATUS_CODE, " ")
    .replace(KEBAB_CODE, " ")
    .replace(CAMEL_FIELD, " ")
    .replace(UPPER_CODE, " ")
    .replace(DANGLING_SEPARATOR, "")
    .replace(/\s{2,}/gu, " ")
    .replace(LEADING_PUNCTUATION, "")
    .replace(TRAILING_PUNCTUATION, "")
    .trim();
  if (cleaned === "" || !CJK.test(cleaned)) return fallback;
  return capVisible(cleaned);
}

const RECEIPT_PROBLEM_FALLBACKS: Record<StructureReceipt["status"], string> = {
  applying: "写入中…",
  success: "已写入",
  conflict: "文件在写入前已被修改，未覆盖",
  "backup-failed": "备份失败，未修改原文件",
  "write-failed": "写入失败，未修改原文件",
  "self-check-failed": "写入后检查未通过，尚未确认",
  partial: "部分文件已写入，其余未完成",
  "rolled-back": "已按备份恢复",
};

const FILE_PROBLEM_FALLBACKS: Record<StructureReceipt["files"][number]["status"], string> = {
  pending: "待处理",
  written: "已写入",
  failed: "写入失败，见技术明细",
  skipped: "已跳过，见技术明细",
};

const RESTORE_PROBLEM_FALLBACKS: Record<NonNullable<StructureReceipt["restore"]>["status"], string> = {
  conflict: "恢复前文件已被外部修改，未覆盖",
  partial: "仅部分文件恢复到备份版本",
  "self-check-failed": "恢复后检查未通过",
  success: "已恢复",
};

const RESTORE_FILE_PROBLEM_FALLBACKS: Record<NonNullable<StructureReceipt["restore"]>["files"][number]["status"], string> = {
  restored: "已恢复",
  unchanged: "无需恢复",
  failed: "恢复失败，见技术明细",
  skipped: "已跳过，见技术明细",
};

function composeProblem(raw: string, fallback: string): string {
  const detail = sanitizeVisibleMessage(raw, "");
  if (detail === "") return fallback;
  if (detail === fallback || fallback.includes(detail)) return fallback;
  // 原始文本已经讲清同一条状态语义时，不重复同一句话。
  const fallbackKey = fallback.split(/[，。]/u)[0] ?? "";
  if (fallbackKey !== "" && detail.includes(fallbackKey)) return fallback;
  return capVisible(fallback + detail, 180);
}

/** 回执级错误：按真实状态给中文兜底，再附上清理后的中文细节。 */
export function receiptErrorMessage(receipt: Pick<StructureReceipt, "status" | "error">): string | null {
  if (receipt.error === undefined) return null;
  return composeProblem(receipt.error, RECEIPT_PROBLEM_FALLBACKS[receipt.status]);
}

/** 逐项写入文件：只为失败/跳过显示中文状态兜底与清理后的原因。 */
export function receiptFileMessage(file: StructureReceipt["files"][number]): string | null {
  if (file.status !== "failed" && file.status !== "skipped") return null;
  const fallback = FILE_PROBLEM_FALLBACKS[file.status];
  return file.reason === undefined ? fallback : composeProblem(file.reason, fallback);
}

/** 恢复级错误：恢复冲突/部分恢复/自检失败的语义保持不变。 */
export function restoreErrorMessage(restore: NonNullable<StructureReceipt["restore"]>): string | null {
  if (restore.error === undefined) return null;
  return composeProblem(restore.error, RESTORE_PROBLEM_FALLBACKS[restore.status]);
}

/** 逐项恢复文件：只为失败/跳过显示中文状态兜底与清理后的原因。 */
export function restoreFileMessage(file: NonNullable<StructureReceipt["restore"]>["files"][number]): string | null {
  if (file.status !== "failed" && file.status !== "skipped") return null;
  const fallback = RESTORE_FILE_PROBLEM_FALLBACKS[file.status];
  return file.reason === undefined ? fallback : composeProblem(file.reason, fallback);
}