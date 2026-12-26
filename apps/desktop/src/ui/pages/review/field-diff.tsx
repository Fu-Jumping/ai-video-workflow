// V5-P1 字段级业务语义差异渲染（彻底取代「+/- 行号代码 Diff UI」）：
// 1. 直接以服务端给出的「改动条目」（oldText → newText）为单位，不再从整文件行级 diff 反推，
//    因此不会出现行号、终端式 +/- 前缀与等宽代码块；
// 2. 条目自带「键：值」结构时抽出业务字段名（核心主题 / 目标时长 / 画面与动作…），
//    短字段走原型 kv-pair（旧值红底删除线 → 箭头 → 新值绿底），长句走句内红底删词 / 绿底增词；
// 3. 每条改动是一行 sub-row + sub-check 勾选框，与原型「逐项勾选」结构一致，选择状态仍由调用方按 changeId 维护。
import { useMemo } from "react";
import { MessageSquarePlus } from "lucide-react";

import { flattenDiffEntries } from "../../lib/diff-hunks.js";
import { USER_TEXT_ATTR, UserText } from "../../components/user-text.js";
import {
  sanitizeForCreatorMultiline,
  sanitizeForCreatorView,
  type ExternalReviewFieldDiff,
} from "../../lib/review-peek-client.js";
import type { LineDiffEntry } from "../../lib/workbench-contracts.js";
import type { ProposalChange } from "../../lib/workbench-contracts.js";

function normalizeDiffComparisonText(text: string | null | undefined): string {
  return (text ?? "").replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
}

interface DiffToken {
  kind: "equal" | "del" | "add";
  text: string;
}

const FIELD_LABEL_PATTERN = /^(?:#{1,6}\s+|[-*]\s+|\d+[.、]\s+)?\*{0,2}([^\n：:]{1,18}?)\*{0,2}\s*(?:：|:(?!\/\/))/u;
const HEADING_PATTERN = /^#{1,6}\s+(.+)$/u;
const TECH_FINGERPRINT_LINE_PATTERN = /^\s*(?:#{1,6}\s+|[-*]\s+|\d+[.、]\s+)?(?:\*\*)?正文指纹(?:\*\*)?\s*[：:]/u;

export function isTechnicalFingerprintLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed === "正文指纹" || trimmed.endsWith(" · 正文指纹");
}

export function isTechnicalFingerprintLine(line: string): boolean {
  return TECH_FINGERPRINT_LINE_PATTERN.test(line);
}

function tokenize(text: string): string[] {
  // 中日韩按字切，拉丁与数字按词切，标点单独成词——保证「红词紧跟绿词」的粒度与原型一致。
  return text.match(/[\u3400-\u9fff\u3040-\u30ff]|[A-Za-z0-9_'’-]+|\s+|[^\s]/gu) ?? [];
}

function diffTokens(before: string, after: string): DiffToken[] {
  const a = tokenize(normalizeDiffComparisonText(before));
  const b = tokenize(normalizeDiffComparisonText(after));
  if (a.length === 0) return b.map((text) => ({ kind: "add" as const, text }));
  if (b.length === 0) return a.map((text) => ({ kind: "del" as const, text }));

  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  const out: DiffToken[] = [];
  const push = (kind: DiffToken["kind"], text: string): void => {
    if (text === "") return;
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === kind) {
      last.text += text;
      return;
    }
    out.push({ kind, text });
  };

  for (let k = 0; k < prefixLen; k += 1) {
    push("equal", a[k]!);
  }

  if (midA.length === 0) {
    for (const text of midB) push("add", text);
  } else if (midB.length === 0) {
    for (const text of midA) push("del", text);
  } else if (midA.length * midB.length > 120_000) {
    for (const text of midA) push("del", text);
    for (const text of midB) push("add", text);
  } else {
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        table[i * cols + j] = midA[i] === midB[j]
          ? table[(i + 1) * cols + (j + 1)]! + 1
          : Math.max(table[(i + 1) * cols + j]!, table[i * cols + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        push("equal", midA[i]!);
        i += 1;
        j += 1;
      } else if (table[(i + 1) * cols + j]! >= table[i * cols + (j + 1)]!) {
        push("del", midA[i]!);
        i += 1;
      } else {
        push("add", midB[j]!);
        j += 1;
      }
    }
    while (i < midA.length) {
      push("del", midA[i]!);
      i += 1;
    }
    while (j < midB.length) {
      push("add", midB[j]!);
      j += 1;
    }
  }

  for (let k = a.length - suffixLen; k < a.length; k += 1) {
    push("equal", a[k]!);
  }
  return out;
}

/** 把单行「键：值」型文本拆成业务字段名与字段值；标题型文本整段作为字段名。多行块不借首行冒号误判字段名。 */
function splitFieldText(text: string): { label: string; value: string } | null {
  const trimmed = normalizeDiffComparisonText(text).trim();
  if (trimmed === "" || trimmed.includes("\n")) return null;
  const field = trimmed.match(FIELD_LABEL_PATTERN);
  if (field !== null) {
    const label = field[1]!.replace(/[*_`]/gu, "").trim();
    if (label === "") return null;
    return { label, value: trimmed.slice(field[0].length).trim() };
  }
  const heading = trimmed.match(HEADING_PATTERN);
  if (heading !== null) {
    const label = heading[1]!.replace(/[*_`]/gu, "").trim();
    if (label === "") return null;
    return { label, value: "" };
  }
  return null;
}

function isMultilineText(text: string | null | undefined): boolean {
  return normalizeDiffComparisonText(text).trim().includes("\n");
}

function lineContainingOffset(text: string, offset: number): string | undefined {
  if (!Number.isFinite(offset) || offset < 0 || offset > text.length) return undefined;
  const start = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const endIdx = text.indexOf("\n", offset);
  const end = endIdx === -1 ? text.length : endIdx;
  const line = text.slice(start, end).trim();
  return line === "" ? undefined : line;
}

function findMatchingSingleLine(text: string, needle: string): string | undefined {
  const trimmed = needle.trim();
  if (trimmed === "" || isMultilineText(trimmed)) return undefined;
  for (const rawLine of normalizeDiffComparisonText(text).split("\n")) {
    const line = rawLine.trim();
    if (line !== "" && line.includes(trimmed)) return line;
  }
  return undefined;
}

export interface FieldChange {
  changeId: string;
  label: string;
  before: string;
  after: string;
  sanitizedOnly?: "format" | "ref-comment";
}

export function isSanitizedEqualDiff(
  before: string | null | undefined,
  after: string | null | undefined,
): boolean {
  const normBefore = normalizeDiffComparisonText(before);
  const normAfter = normalizeDiffComparisonText(after);
  if (normBefore === normAfter) return true;
  return sanitizeForCreatorMultiline(normBefore) === sanitizeForCreatorMultiline(normAfter);
}

/** 单条改动 → 一个业务字段块（字段名 + 旧值 + 新值）。 */
export interface FieldAnchor {
  relPath: string;
  oldText: string;
  newText: string;
}

export function buildFieldChanges(
  changes: readonly ProposalChange[],
  entries?: readonly LineDiffEntry[],
  anchors?: readonly FieldAnchor[],
): FieldChange[] {
  // 服务端的改动条目已按「句 / 字段块」切成片段，片段本身常常不带「键：」前缀，
  // 因此再借同一文件的行级 diff 找到它所在的那一行，从整行里取业务字段名。
  // 行级 diff 里删行与增行按块对齐，据此还原「整行旧值 ↔ 整行新值」，
  // 让短字段以完整业务值呈现（片段级 oldText/newText 仅在找不到对应整行时兜底）。
  const linePairs: Array<{ oldLine: string; newLine: string }> = [];
  if (entries !== undefined) {
    let pendingOld: string[] = [];
    let pendingNew: string[] = [];
    const flushBlock = (): void => {
      const count = Math.max(pendingOld.length, pendingNew.length);
      for (let i = 0; i < count; i += 1) {
        linePairs.push({ oldLine: pendingOld[i] ?? "", newLine: pendingNew[i] ?? "" });
      }
      pendingOld = [];
      pendingNew = [];
    };
    for (const line of flattenDiffEntries(entries)) {
      if (line.kind === "context") flushBlock();
      else if (line.kind === "removed") {
        if (pendingNew.length > 0) flushBlock();
        pendingOld.push(line.text.trim());
      } else pendingNew.push(line.text.trim());
    }
    flushBlock();
  }

  const pairForChange = (change: ProposalChange): { oldLine: string; newLine: string } | undefined => {
    if (isMultilineText(change.oldText) || isMultilineText(change.newText)) return undefined;
    const needle = (change.oldText ?? "").trim();
    const addedNeedle = (change.newText ?? "").trim();
    const labelOf = (line: string): string | undefined => splitFieldText(line)?.label;
    const valueOf = (line: string): string => {
      const parsed = splitFieldText(line);
      return parsed !== null && parsed.value !== "" ? parsed.value : line;
    };
    const labelsCompatible = (pair: { oldLine: string; newLine: string }): boolean => {
      const oldLabel = labelOf(pair.oldLine);
      const newLabel = labelOf(pair.newLine);
      return oldLabel === undefined || newLabel === undefined || oldLabel === newLabel;
    };
    const sameLabelStructure = (pair: { oldLine: string; newLine: string }): boolean =>
      labelOf(pair.oldLine) === labelOf(pair.newLine);
    if (needle !== "" && addedNeedle !== "") {
      return linePairs.find(
        (pair) => pair.oldLine.includes(needle) && pair.newLine.includes(addedNeedle) && labelsCompatible(pair),
      );
    }
    if (needle !== "") {
      return (
        linePairs.find((pair) => pair.oldLine.includes(needle) && pair.newLine === "") ??
        linePairs.find(
          (pair) =>
            pair.newLine !== "" &&
            pair.oldLine.includes(needle) &&
            pair.oldLine.trim() !== needle &&
            sameLabelStructure(pair) &&
            valueOf(pair.oldLine).replace(needle, "") === valueOf(pair.newLine),
        )
      );
    }
    if (addedNeedle !== "") {
      return (
        linePairs.find((pair) => pair.oldLine === "" && pair.newLine.includes(addedNeedle)) ??
        linePairs.find(
          (pair) =>
            pair.oldLine !== "" &&
            pair.newLine.includes(addedNeedle) &&
            pair.newLine.trim() !== addedNeedle &&
            sameLabelStructure(pair) &&
            valueOf(pair.newLine).replace(addedNeedle, "") === valueOf(pair.oldLine),
        )
      );
    }
    return undefined;
  };

  // 提案记录里的目标锚点保存了「整行原文 + 整段新文」；仅在单条单行锚点时才从锚点展开整行值，
  // 同一锚点对应多条变更或多行锚点时，每条变更保留自身 oldText/newText 与对应真实行的字段标签。
  const anchorForChange = (change: ProposalChange): FieldAnchor | undefined => {
    if (anchors === undefined) return undefined;
    const candidates = anchors.filter((anchor) => anchor.relPath === change.relPath);
    const needle = (change.oldText ?? "").trim();
    if (needle !== "") {
      const hit = candidates.find((anchor) => anchor.oldText.includes(needle));
      if (hit !== undefined) return hit;
    }
    const addedNeedle = (change.newText ?? "").trim();
    if (addedNeedle !== "") {
      return candidates.find((anchor) => anchor.newText.includes(addedNeedle));
    }
    return undefined;
  };

  const matchedAnchorByChange = new Map<ProposalChange, FieldAnchor>();
  const anchorMatchCounts = new Map<FieldAnchor, number>();
  const matchedPairByChange = new Map<ProposalChange, { oldLine: string; newLine: string }>();
  const pairMatchCounts = new Map<{ oldLine: string; newLine: string }, number>();

  for (const change of changes) {
    const anchor = anchorForChange(change);
    if (anchor !== undefined) {
      matchedAnchorByChange.set(change, anchor);
      anchorMatchCounts.set(anchor, (anchorMatchCounts.get(anchor) ?? 0) + 1);
    }
    const pair = pairForChange(change);
    if (pair !== undefined) {
      matchedPairByChange.set(change, pair);
      pairMatchCounts.set(pair, (pairMatchCounts.get(pair) ?? 0) + 1);
    }
  }

  const labelFromMultilineAnchor = (change: ProposalChange, anchor: FieldAnchor): string => {
    if (
      typeof change.beforeStart === "number" &&
      typeof change.beforeEnd === "number" &&
      change.oldText !== "" &&
      anchor.oldText.slice(change.beforeStart, change.beforeEnd) === change.oldText
    ) {
      const line = lineContainingOffset(anchor.oldText, change.beforeStart);
      if (line !== undefined) {
        const hit = splitFieldText(line)?.label;
        if (hit) return hit;
      }
    }
    const oldLine = findMatchingSingleLine(anchor.oldText, change.oldText ?? "");
    if (oldLine !== undefined) {
      const hit = splitFieldText(oldLine)?.label;
      if (hit) return hit;
    }
    const newLine = findMatchingSingleLine(anchor.newText, change.newText ?? "");
    if (newLine !== undefined) {
      const hit = splitFieldText(newLine)?.label;
      if (hit) return hit;
    }
    return "";
  };

  return changes.map((change) => {
    const beforeField = splitFieldText(change.oldText ?? "");
    const afterField = splitFieldText(change.newText ?? "");
    let before = (change.oldText ?? "").trim();
    let after = (change.newText ?? "").trim();
    if (afterField !== null && afterField.value !== "") after = afterField.value;
    if (beforeField !== null && beforeField.value !== "") before = beforeField.value;

    const anchor = matchedAnchorByChange.get(change);
    const pair = matchedPairByChange.get(change);
    const singleLineChange = !isMultilineText(change.oldText) && !isMultilineText(change.newText);
    const singleLineAnchor =
      anchor !== undefined && !isMultilineText(anchor.oldText) && !isMultilineText(anchor.newText);
    const canExpandFromAnchor =
      singleLineChange && singleLineAnchor && (anchorMatchCounts.get(anchor) ?? 0) === 1;

    if (canExpandFromAnchor) {
      const oldField = splitFieldText(anchor.oldText);
      const newField = splitFieldText(anchor.newText);
      before = oldField !== null && oldField.value !== "" ? oldField.value : anchor.oldText.trim();
      after = newField !== null && newField.value !== "" ? newField.value : anchor.newText.trim();
    } else if (singleLineChange && pair !== undefined && (pairMatchCounts.get(pair) ?? 0) === 1) {
      const oldField = splitFieldText(pair.oldLine);
      const newField = splitFieldText(pair.newLine);
      if (pair.oldLine !== "") {
        if (oldField !== null && oldField.value !== "") before = oldField.value;
        else if (oldField === null) before = pair.oldLine;
      }
      if (pair.newLine !== "") {
        if (newField !== null && newField.value !== "") after = newField.value;
        else if (newField === null) after = pair.newLine;
      }
    }

    let label = beforeField?.label ?? afterField?.label ?? "";
    if (label === "" && singleLineAnchor) {
      label = splitFieldText(anchor.oldText)?.label ?? splitFieldText(anchor.newText)?.label ?? "";
    }
    if (label === "" && pair !== undefined) {
      label = splitFieldText(pair.oldLine)?.label ?? splitFieldText(pair.newLine)?.label ?? "";
    }
    if (label === "" && anchor !== undefined && singleLineChange) {
      label = labelFromMultilineAnchor(change, anchor);
    }

    return {
      changeId: change.changeId,
      label: label === "" ? "本段" : label,
      before,
      after,
    };
  });
}

/** 行级 diff → 字段块（仅用于「与上一版对比」这类只有行级数据的场景）。 */
export function fieldChangesFromEntries(entries: readonly LineDiffEntry[]): FieldChange[] {
  const lines = flattenDiffEntries(entries).filter((line) => line.text.trim() !== "");
  const out: FieldChange[] = [];
  let removes: string[] = [];
  let adds: string[] = [];
  let seq = 0;
  const stripValues = (texts: string[]): string =>
    texts
      .map((text) => {
        const field = splitFieldText(text);
        return field !== null && field.value !== "" ? field.value : text;
      })
      .join(" ");
  const flush = (): void => {
    if (removes.length === 0 && adds.length === 0) return;
    const parsedRemoves = removes.map((text) => ({ raw: text, field: splitFieldText(text) }));
    const parsedAdds = adds.map((text) => ({ raw: text, field: splitFieldText(text) }));
    const distinctLabels = new Set<string>();
    for (const item of parsedRemoves) {
      if (item.field !== null) distinctLabels.add(item.field.label);
    }
    for (const item of parsedAdds) {
      if (item.field !== null) distinctLabels.add(item.field.label);
    }

    // 连续增删块中包含 >=2 个独立「键：值」字段时，按字段名拆块配对，避免把多个字段揉成一行。
    if (distinctLabels.size >= 2) {
      const addBuckets = new Map<string, Array<{ raw: string; value: string }>>();
      const unlabeledAdds: string[] = [];
      for (const item of parsedAdds) {
        if (item.field !== null) {
          const val = item.field.value !== "" ? item.field.value : item.raw;
          const bucket = addBuckets.get(item.field.label) ?? [];
          bucket.push({ raw: item.raw, value: val });
          addBuckets.set(item.field.label, bucket);
        } else {
          unlabeledAdds.push(item.raw);
        }
      }
      const unlabeledRemoves: string[] = [];
      for (const item of parsedRemoves) {
        if (item.field !== null) {
          const beforeVal = item.field.value !== "" ? item.field.value : item.raw;
          const bucket = addBuckets.get(item.field.label);
          const matchedAdd = bucket && bucket.length > 0 ? bucket.shift()! : undefined;
          out.push({
            changeId: `entry-${seq}`,
            label: item.field.label,
            before: beforeVal,
            after: matchedAdd ? matchedAdd.value : "",
          });
          seq += 1;
        } else {
          unlabeledRemoves.push(item.raw);
        }
      }
      for (const [label, remaining] of addBuckets.entries()) {
        for (const addItem of remaining) {
          out.push({
            changeId: `entry-${seq}`,
            label,
            before: "",
            after: addItem.value,
          });
          seq += 1;
        }
      }
      if (unlabeledRemoves.length > 0 || unlabeledAdds.length > 0) {
        out.push({
          changeId: `entry-${seq}`,
          label: "本段",
          before: unlabeledRemoves.join(" "),
          after: unlabeledAdds.join(" "),
        });
        seq += 1;
      }
      removes = [];
      adds = [];
      return;
    }

    const beforeField = parsedRemoves[0]?.field ?? null;
    const afterField = parsedAdds[0]?.field ?? null;
    let label = "";
    if (afterField !== null && (beforeField === null || beforeField.label === afterField.label)) label = afterField.label;
    else if (beforeField !== null) label = beforeField.label;
    out.push({
      changeId: `entry-${seq}`,
      label: label === "" ? "本段" : label,
      before: stripValues(removes),
      after: stripValues(adds),
    });
    seq += 1;
    removes = [];
    adds = [];
  };
  for (const line of lines) {
    if (line.kind === "context") {
      flush();
      continue;
    }
    if (line.kind === "removed") {
      if (adds.length > 0) flush();
      removes.push(line.text.trim());
    } else {
      adds.push(line.text.trim());
    }
  }
  flush();
  return out;
}

function InlineTokens({ before, after }: { before: string; after: string }) {
  const tokens = useMemo(() => diffTokens(before, after), [before, after]);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === "equal") return <span key={index}>{token.text}</span>;
        if (token.kind === "del") {
          return (
            <span key={index} className="inl-del">
              {token.text}
            </span>
          );
        }
        return (
          <span key={index} className="inl-add">
            {token.text}
          </span>
        );
      })}
    </>
  );
}

/** 单条改动的字段值排布：短字段「旧 → 新」双卡，长句句内红绿词。 */
function FieldValue({ change }: { change: FieldChange }) {
  const { before, after } = change;
  if (change.sanitizedOnly) {
    return (
      <div className="kv-row" data-field={change.label}>
        <span className="kv-key">{change.label}</span>
        <span className="kv-val ws-subtle" data-testid={`field-sanitized-only-${change.changeId}`}>
          {change.sanitizedOnly === "format" ? "仅格式调整，正文无变化" : "内部引用/注释变更"}
        </span>
      </div>
    );
  }
  const isProse = before.length + after.length > 120 || before.includes("\n") || after.includes("\n");
  if (before === "") {
    return (
      <div className="kv-row" data-field={change.label}>
        <span className="kv-key">{change.label}</span>
        <UserText as="span" className="kv-val kv-val--new">{after}</UserText>
      </div>
    );
  }
  if (after === "") {
    return (
      <div className="kv-row" data-field={change.label}>
        <span className="kv-key">{change.label}</span>
        <UserText as="span" className="kv-val kv-val--old">{before}</UserText>
      </div>
    );
  }
  if (isProse) {
    return (
      <div className="kv-row" data-field={change.label}>
        <span className="kv-key">{change.label}</span>
        <div className="prose-inline" data-field={change.label} {...USER_TEXT_ATTR}>
          <InlineTokens before={before} after={after} />
        </div>
      </div>
    );
  }
  return (
    <div className="kv-row" data-field={change.label}>
      <span className="kv-key">{change.label}</span>
      <div className="kv-pair" data-field={change.label}>
        <UserText as="span" className="kv-val kv-val--old">{before}</UserText>
        <span className="kv-arrow" aria-hidden="true">
          →
        </span>
        <UserText as="span" className="kv-val kv-val--new">{after}</UserText>
      </div>
    </div>
  );
}

export interface FieldDiffItemMeta {
  inAutoBlock?: boolean;
  locked?: boolean;
}

export interface FieldDiffViewProps {
  /** 首选数据源：服务端逐项改动（自带 oldText / newText，可直接抽出业务字段名）。 */
  changes?: readonly ProposalChange[];
  /** 外部 AI 推送批次的章节/字段级差异。 */
  fieldDiffs?: readonly ExternalReviewFieldDiff[];
  /** 次选数据源：只有行级 diff 时（版本对比）退化推导字段块。 */
  entries?: readonly LineDiffEntry[];
  /** 提案目标锚点：提供整行原文 / 整段新文，用于还原业务字段名与完整字段值。 */
  anchors?: readonly FieldAnchor[];
  checked?: ReadonlySet<string>;
  onToggle?: (changeId: string) => void;
  disabledKeys?: ReadonlySet<string>;
  fieldMetaByKey?: Record<string, FieldDiffItemMeta>;
  onAnnotateField?: (fieldDiff: ExternalReviewFieldDiff) => void;
  readOnly?: boolean;
  fullMode?: boolean;
  showTechFingerprint?: boolean;
  /** 局部保留模式下仍需渲染的可编辑字段键（即使脱敏后前后文本一致，也保留勾选框并标注内部变更）。 */
  showZeroDiffEditableKeys?: ReadonlySet<string>;
}

export function FieldDiffView({
  changes,
  fieldDiffs,
  entries,
  anchors,
  checked,
  onToggle,
  disabledKeys,
  fieldMetaByKey,
  onAnnotateField,
  readOnly = false,
  fullMode = false,
  showTechFingerprint = false,
  showZeroDiffEditableKeys,
}: FieldDiffViewProps) {
  const fieldDiffByKey = useMemo(() => {
    const map = new Map<string, ExternalReviewFieldDiff>();
    if (fieldDiffs) {
      for (const fd of fieldDiffs) {
        if (!map.has(fd.fieldKey)) map.set(fd.fieldKey, fd);
      }
    }
    return map;
  }, [fieldDiffs]);
  const { fields, hadZeroDiffOnly } = useMemo(() => {
    const raw =
      fieldDiffs !== undefined && fieldDiffs.length > 0
        ? fieldDiffs.map((fd) => ({
            changeId: fd.fieldKey,
            label: sanitizeForCreatorView(fd.fieldLabel ?? "") || fd.fieldLabel || "本段",
            before: fd.before ?? "",
            after: fd.after ?? "",
          }))
        : (() => {
            const fromChanges =
              changes !== undefined && changes.length > 0
                ? buildFieldChanges(changes, entries, anchors)
                : [];
            if (fromChanges.length > 0) return fromChanges;
            return entries !== undefined && entries.length > 0 ? fieldChangesFromEntries(entries) : [];
          })();
    const visibleRaw = showTechFingerprint
      ? raw
      : raw.filter((field) => !isTechnicalFingerprintLabel(field.label));
    const normalizedNonEqual: FieldChange[] = [];
    let droppedZeroDiff = false;
    for (const field of visibleRaw) {
      const normBefore = normalizeDiffComparisonText(field.before ?? "");
      const normAfter = normalizeDiffComparisonText(field.after ?? "");
      const isRawEqual = normBefore === normAfter;
      const cleanBefore = isRawEqual ? normBefore : sanitizeForCreatorMultiline(normBefore);
      const cleanAfter = isRawEqual ? normAfter : sanitizeForCreatorMultiline(normAfter);
      if (isRawEqual || cleanBefore === cleanAfter) {
        if (showZeroDiffEditableKeys?.has(field.changeId)) {
          normalizedNonEqual.push({
            changeId: field.changeId,
            label: field.label,
            before: cleanBefore,
            after: cleanAfter,
            sanitizedOnly: isRawEqual ? "format" : "ref-comment",
          });
          continue;
        }
        droppedZeroDiff = true;
        continue;
      }
      normalizedNonEqual.push({
        changeId: field.changeId,
        label: field.label,
        before: cleanBefore,
        after: cleanAfter,
      });
    }
    return {
      fields: normalizedNonEqual,
      hadZeroDiffOnly: droppedZeroDiff && normalizedNonEqual.length === 0,
    };
  }, [fieldDiffs, changes, entries, anchors, showTechFingerprint, showZeroDiffEditableKeys]);
  const contextLines = useMemo(() => {
    if (!fullMode || entries === undefined) return [];
    return flattenDiffEntries(entries)
      .filter(
        (line) =>
          line.kind === "context"
          && line.text.trim() !== ""
          && (showTechFingerprint || !isTechnicalFingerprintLine(line.text)),
      )
      .slice(0, 40)
      .map((line) => ({
        ...line,
        text: sanitizeForCreatorView(line.text),
      }))
      .filter((line) => line.text !== "");
  }, [fullMode, entries, showTechFingerprint]);

  if (fields.length === 0 && contextLines.length === 0) {
    if (hadZeroDiffOnly) {
      return <p className="ws-muted" data-testid="field-diff-formatting-only">仅格式调整，正文无变化</p>;
    }
    return <p className="ws-muted">无字段改动</p>;
  }

  return (
    <div className="sub-list" data-testid="field-diff-view">
      {fields.map((field, index) => {
        const meta = fieldMetaByKey?.[field.changeId];
        const isAutoBlock = Boolean(meta?.inAutoBlock);
        const isLocked = Boolean(meta?.locked);
        const isDisabled = Boolean(disabledKeys?.has(field.changeId) || isAutoBlock || isLocked);
        const rawFieldDiff = fieldDiffByKey.get(field.changeId);
        return (
          <div
            className={`sub-row${isAutoBlock ? " sub-row--autoblock" : ""}`}
            key={field.changeId}
            data-testid={`review-change-${field.changeId}`}
            data-field={field.label}
          >
            {!readOnly && onToggle && (
              <input
                type="checkbox"
                className="sub-check"
                checked={isDisabled ? true : (checked?.has(field.changeId) ?? false)}
                disabled={isDisabled}
                onChange={() => {
                  if (!isDisabled) onToggle(field.changeId);
                }}
                aria-label={
                  isAutoBlock
                    ? `第${index + 1}处改动：${field.label}（自动区只读）`
                    : `第${index + 1}处改动：${field.label}`
                }
                title={isAutoBlock ? "自动生成区块由系统自动刷新，不支持单独撤回" : undefined}
              />
            )}
            <FieldValue change={field} />
            {(isAutoBlock || (!readOnly && onAnnotateField && rawFieldDiff)) && (
              <div className="ext-field-row-tools">
                {isAutoBlock && (
                  <span
                    className="ext-field-readonly-tag"
                    title="自动生成区块由系统自动刷新，不支持单独撤回"
                    data-testid={`field-autoblock-tag-${field.changeId}`}
                  >
                    自动区只读
                  </span>
                )}
                {!readOnly && onAnnotateField && rawFieldDiff && (
                  <button
                    type="button"
                    className="ext-field-annotate-btn"
                    onClick={() => onAnnotateField(rawFieldDiff)}
                    aria-label={`对「${field.label}」提修改`}
                    title={`对「${field.label}」提修改`}
                    data-testid={`review-field-annotate-${field.changeId}`}
                  >
                    <MessageSquarePlus size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
      {fullMode && contextLines.length > 0 && (
        <div className="diff-context" data-testid="field-diff-context">
          <span className="ctx-tag">上下文</span>
          <UserText>{contextLines.map((line) => line.text.trim()).join(" / ")}</UserText>
        </div>
      )}
    </div>
  );
}
