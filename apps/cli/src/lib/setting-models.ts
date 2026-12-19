/** Step 2 新格式设定模型：稳定 ID、6 类设定（角色/场景/状态/角度/道具/风格）的正式文档投影。 */

export type SettingKind = "character" | "scene" | "state" | "angle" | "prop" | "style";
export type SettingIdKind = "chr" | "scn" | "sta" | "ang" | "prop" | "sty";

const ID_PATTERN = /^(chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u;
const ID_FIELD = /^\s*[-*]\s*ID\s*[：:]\s*(\S+)\s*$/u;
const H1 = /^#\s+(.+?)\s*$/u;
const H2 = /^##\s+(.+?)\s*$/u;
const H3 = /^###\s+(状态|角度)\s*[：:]\s*(.+?)\s*$/u;

export interface ParsedSettingFieldLine {
  label: string;
  value: string;
}

/**
 * 括号深度感知的 Step 2 设定字段行键值切分器：
 * 扫描 `(` / `（` 深度 +1、`)` / `）` 深度 -1，仅在嵌套深度为 0 时将 `：` 或 `:` 识别为键/值分隔符，
 * 避免将键名括号说明中的冒号（如 `- 随身物件（示例：折扇）：竹骨折扇`）误切截断。
 */
export function parseSettingFieldLine(line: string): ParsedSettingFieldLine | null {
  const bulletMatch = line.match(/^[-*]\s*(.*)$/u);
  if (!bulletMatch) return null;
  const body = bulletMatch[1]!;
  let depth = 0;
  let sepIdx = -1;
  let firstColonIdx = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "(" || ch === "（") {
      depth += 1;
    } else if (ch === ")" || ch === "）") {
      if (depth > 0) depth -= 1;
    } else if (ch === "：" || ch === ":") {
      if (firstColonIdx < 0) firstColonIdx = i;
      if (depth === 0) {
        sepIdx = i;
        break;
      }
    }
  }
  // 括号未闭合且无顶层冒号时，兼容既有缺右括号的历史写法（如 `- 说话方式（未闭合说明：值`），避免整行丢失；
  // 若所有括号均已闭合但不存在顶层冒号（如纯说明行），则不视为键值字段。
  const effectiveSepIdx = sepIdx > 0 ? sepIdx : (depth > 0 && firstColonIdx > 0 ? firstColonIdx : -1);
  if (effectiveSepIdx <= 0) return null;
  const label = body.slice(0, effectiveSepIdx).trim();
  if (label.length === 0) return null;
  const value = body.slice(effectiveSepIdx + 1).trim();
  return { label, value };
}

/** 校验设定字段键名可安全回写：允许配对括号内的说明冒号，严格拒绝顶层冒号与任何未闭合括号。 */
export function isValidSettingFieldLabel(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed.length === 0) return false;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "(" || ch === "（") {
      depth += 1;
    } else if (ch === ")" || ch === "）") {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && (ch === ":" || ch === "：")) {
      return false;
    }
  }
  return depth === 0;
}

/**
 * 括号深度感知的字段标签拆分器：
 * 将原始字段键名拆分为主标签 `stem` 与全部顶层括号说明 `hints`（正确处理嵌套括号与尾缀文本，
 * 如 `服装（日常（春季））与配饰` -> `stem="服装与配饰"`、`hints=["日常（春季）"]`）。
 */
export function extractSettingFieldLabelParts(rawLabel: string): { stem: string; hints: string[] } {
  const trimmed = rawLabel.trim();
  const mainParts: string[] = [];
  const hints: string[] = [];
  let depth = 0;
  let groupStart = -1;
  let mainStart = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "(" || ch === "（") {
      if (depth === 0) {
        if (i > mainStart) mainParts.push(trimmed.slice(mainStart, i));
        groupStart = i;
      }
      depth += 1;
    } else if (ch === ")" || ch === "）") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && groupStart >= 0) {
          const inner = trimmed.slice(groupStart + 1, i).trim();
          if (inner.length > 0) hints.push(inner);
          groupStart = -1;
          mainStart = i + 1;
        }
      }
    }
  }

  if (depth > 0 && groupStart >= 0) {
    const unclosedInner = trimmed.slice(groupStart + 1).trim();
    if (unclosedInner.length > 0) hints.push(unclosedInner);
  } else if (mainStart < trimmed.length) {
    mainParts.push(trimmed.slice(mainStart));
  }

  const stem = mainParts.join("").replace(/\s+/gu, " ").trim();
  if (stem.length === 0) {
    return { stem: trimmed, hints: [] };
  }
  return { stem, hints };
}

function matchSettingFieldPass<T extends { label: string; value: string }>(
  fields: readonly T[],
  candidates: readonly string[],
  requireNonEmptyValue: boolean,
): T | null {
  const usable = requireNonEmptyValue
    ? fields.filter((item) => item.value.trim().length > 0)
    : fields;
  for (const candidate of candidates) {
    const exact = usable.find((item) => item.label === candidate);
    if (exact !== undefined) return exact;
  }
  for (const candidate of candidates) {
    const byStem = usable.find((item) => extractSettingFieldLabelParts(item.label).stem === candidate);
    if (byStem !== undefined) return byStem;
  }
  for (const candidate of candidates) {
    const partial = usable.find((item) => extractSettingFieldLabelParts(item.label).stem.includes(candidate));
    if (partial !== undefined) return partial;
  }
  return null;
}

/**
 * 读写统一的主字段选择器：按精确名 -> 去括号主标签 -> 主标签包含的顺序优先命中非空值，
 * 若全为空则回退命中已有空值字段，确保读取与写回始终锁定同一原始键名（rawLabel）。
 */
export function findPrimarySettingField<T extends { label: string; value: string }>(
  fields: readonly T[],
  candidates: readonly string[],
): T | null {
  return (
    matchSettingFieldPass(fields, candidates, true)
    ?? matchSettingFieldPass(fields, candidates, false)
  );
}

/** 判定字段键名（含括号说明后缀，如 `基础外观提示词（中文）`）是否归属候选字段族。 */
export function matchesSettingFieldLabel(rawLabel: string, candidates: readonly string[]): boolean {
  const trimmed = rawLabel.trim();
  if (candidates.includes(trimmed)) return true;
  const { stem } = extractSettingFieldLabelParts(trimmed);
  if (candidates.includes(stem)) return true;
  return candidates.some((candidate) => stem.includes(candidate));
}

const STRUCTURE_HEADINGS = new Set([
  "文件用途", "角色清单", "参考资产", "参考图版式与用途", "连续性规则",
  "场景清单", "场景图用途", "下游继承规则",
  "道具清单", "道具总表（一图一标记）", "道具总表", "核心道具详述（可选）", "核心道具详述",
  "道具说明", "关键道具", "重要道具", "核心道具", "道具与载体",
  "风格说明", "画风基调", "美术风格", "摄影与光线", "材质与色彩", "参考与禁忌", "资产清单",
]);

function isStructureHeading(headingName: string): boolean {
  const trimmed = headingName.trim();
  if (STRUCTURE_HEADINGS.has(trimmed)) return true;
  const { stem } = extractSettingFieldLabelParts(trimmed);
  return STRUCTURE_HEADINGS.has(stem);
}

export interface SettingField {
  label: string;
  value: string;
  line: number;
}

export interface SettingChild {
  id: string;
  kind: "state" | "angle";
  name: string;
  fields: SettingField[];
  startLine: number;
  endLine: number;
  raw: string;
}

export interface SettingItem {
  id: string;
  kind: "character" | "scene" | "prop" | "style";
  name: string;
  fields: SettingField[];
  children: SettingChild[];
  relPath: string;
  startLine: number;
  endLine: number;
  raw: string;
}

export interface SettingParseIssue {
  code: "missing-setting-id" | "invalid-setting-id" | "duplicate-setting-id" | "wrong-setting-id-kind";
  message: string;
  path: string;
  line: number;
}

export interface SettingParseResult {
  items: SettingItem[];
  ids: Set<string>;
  issues: SettingParseIssue[];
}

function fieldValue(fields: readonly SettingField[], label: string): string {
  return fields.find((field) => field.label === label)?.value.trim() ?? "";
}

function idFrom(fields: readonly SettingField[], expected: SettingIdKind): { id: string | null; issue: SettingParseIssue | null } {
  const raw = fieldValue(fields, "ID");
  if (raw.length === 0) return { id: null, issue: null };
  if (!ID_PATTERN.test(raw)) {
    return { id: null, issue: { code: "invalid-setting-id", message: `设定 ID 必须为 ${expected}-<24 位小写十六进制>，实际为 ${raw}`, path: "", line: 0 } };
  }
  if (!raw.startsWith(`${expected}-`)) {
    return { id: null, issue: { code: "wrong-setting-id-kind", message: `设定 ID 类型应为 ${expected}-，实际为 ${raw}`, path: "", line: 0 } };
  }
  return { id: raw, issue: null };
}

type TopLevelSettingKind = SettingItem["kind"];

const TOP_LEVEL_ID_PREFIX: Record<TopLevelSettingKind, SettingIdKind> = {
  character: "chr",
  scene: "scn",
  prop: "prop",
  style: "sty",
};

const ID_PREFIX_TO_TOP_LEVEL: Record<string, TopLevelSettingKind> = {
  chr: "character",
  scn: "scene",
  prop: "prop",
  sty: "style",
};

function detectKindSignals(text: string): Set<TopLevelSettingKind> {
  const hits = new Set<TopLevelSettingKind>();
  if (/道具|物品/u.test(text)) hits.add("prop");
  if (/风格|画风/u.test(text)) hits.add("style");
  if (/场景/u.test(text)) hits.add("scene");
  if (/角色|人物/u.test(text)) hits.add("character");
  return hits;
}

function inferDocumentSettingKind(relPath: string, lines: readonly string[]): TopLevelSettingKind | null {
  const normalized = relPath.replace(/\\/gu, "/");
  const fileName = normalized.split("/").pop() ?? normalized;
  const fileSignals = detectKindSignals(fileName);
  if (fileSignals.size === 1) {
    return [...fileSignals][0]!;
  }
  const h1Line = lines.find((line) => H1.test(line)) ?? "";
  const h1Signals = detectKindSignals(h1Line);
  if (h1Signals.size === 1) {
    return [...h1Signals][0]!;
  }
  return null;
}

function inferItemSettingKind(
  docKind: TopLevelSettingKind | null,
  headingName: string,
  fields: readonly SettingField[],
  children: readonly SettingChild[]
): TopLevelSettingKind {
  if (docKind !== null) {
    return docKind;
  }
  const headingPrefixMatch = headingName.match(/^(角色|场景|道具|风格|画风)\s*[：:]/u);
  if (headingPrefixMatch !== null) {
    const label = headingPrefixMatch[1]!;
    if (label === "道具") return "prop";
    if (label === "风格" || label === "画风") return "style";
    if (label === "场景") return "scene";
    return "character";
  }
  if (children.some((child) => child.kind === "angle")) return "scene";
  if (children.some((child) => child.kind === "state")) return "character";
  const rawId = fieldValue(fields, "ID");
  const idPrefix = rawId.split("-")[0] ?? "";
  return ID_PREFIX_TO_TOP_LEVEL[idPrefix] ?? "character";
}

export function settingIdKindOf(id: string): SettingIdKind | null {
  if (!ID_PATTERN.test(id)) return null;
  const prefix = id.split("-")[0];
  if (prefix === "chr" || prefix === "scn" || prefix === "sta" || prefix === "ang" || prefix === "prop" || prefix === "sty") {
    return prefix;
  }
  return null;
}

function updateSettingFenceState(
  line: string,
  current: { char: "`" | "~"; len: number } | null
): { next: { char: "`" | "~"; len: number } | null; isFenceLine: boolean } {
  const matched = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (!matched) {
    return { next: current, isFenceLine: false };
  }
  const marker = matched[1]!;
  const char = marker[0] as "`" | "~";
  const len = marker.length;
  const rest = matched[2] ?? "";
  if (!current) {
    if (char === "`" && rest.includes("`")) {
      return { next: null, isFenceLine: false };
    }
    return { next: { char, len }, isFenceLine: true };
  }
  if (char === current.char && len >= current.len && rest.trim().length === 0) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

/** 解析单份正式设定文档；只接受新格式，不按名称或顺序回退。 */
export function parseSettingDocument(content: string, relPath: string): SettingParseResult {
  const lines = content.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const issues: SettingParseIssue[] = [];
  const items: SettingItem[] = [];
  const ids = new Set<string>();
  const docKind = inferDocumentSettingKind(relPath, lines);
  const allH2: Array<{ name: string; start: number; isStructure: boolean }> = [];
  let h2Fence: { char: "`" | "~"; len: number } | null = null;
  lines.forEach((line, index) => {
    const updated = updateSettingFenceState(line, h2Fence);
    const wasInFence = h2Fence !== null;
    h2Fence = updated.next;
    if (updated.isFenceLine || wasInFence) return;
    const match = line.match(H2);
    if (match) {
      const name = match[1]!.trim();
      allH2.push({ name, start: index, isStructure: isStructureHeading(name) });
    }
  });

  const ALL_H3 = /^###\s+(.+?)\s*$/u;
  allH2.forEach((heading, headingIndex) => {
    if (heading.isStructure) return;
    const end = headingIndex + 1 < allH2.length ? allH2[headingIndex + 1]!.start : lines.length;
    const chunk = lines.slice(heading.start, end);
    const fields: SettingField[] = [];
    const children: SettingChild[] = [];
    let current: SettingChild | null = null;
    let chunkFence: { char: "`" | "~"; len: number } | null = null;
    chunk.forEach((line, offset) => {
      const updated = updateSettingFenceState(line, chunkFence);
      const wasInFence = chunkFence !== null;
      chunkFence = updated.next;
      if (updated.isFenceLine || wasInFence) {
        return;
      }
      const lineNo = heading.start + offset + 1;
      const sub = line.match(H3);
      if (sub) {
        if (current !== null) {
          current.endLine = lineNo - 1;
        }
        const subKind: "state" | "angle" = sub[1] === "角度" ? "angle" : "state";
        current = { id: "", kind: subKind, name: sub[2]!.trim(), fields: [], startLine: lineNo, endLine: end, raw: "" };
        children.push(current);
        return;
      }
      if (ALL_H3.test(line)) {
        if (current !== null) {
          current.endLine = lineNo - 1;
          current = null;
        }
        return;
      }
      const targetFields: SettingField[] = current !== null ? current.fields : fields;
      const idMatch = line.match(ID_FIELD);
      if (idMatch) {
        targetFields.push({ label: "ID", value: idMatch[1]!, line: lineNo });
        return;
      }
      const parsedField = parseSettingFieldLine(line);
      if (parsedField !== null) {
        targetFields.push({ label: parsedField.label, value: parsedField.value, line: lineNo });
      }
    });

    const kind = inferItemSettingKind(docKind, heading.name, fields, children);
    const itemId = idFrom(fields, TOP_LEVEL_ID_PREFIX[kind]);
    if (itemId.issue !== null) issues.push({ ...itemId.issue, path: relPath, line: heading.start + 1 });
    if (itemId.id !== null) {
      if (ids.has(itemId.id)) issues.push({ code: "duplicate-setting-id", message: `重复设定 ID ${itemId.id}`, path: relPath, line: heading.start + 1 });
      else ids.add(itemId.id);
    }
    for (const child of children) {
      const childKind: SettingIdKind = child.kind === "angle" ? "ang" : "sta";
      const childId = idFrom(child.fields, childKind);
      if (childId.issue !== null) issues.push({ ...childId.issue, path: relPath, line: child.startLine });
      if (childId.id !== null) {
        if (ids.has(childId.id)) issues.push({ code: "duplicate-setting-id", message: `重复设定 ID ${childId.id}`, path: relPath, line: child.startLine });
        else ids.add(childId.id);
      }
      child.id = childId.id ?? "";
      child.raw = lines.slice(child.startLine - 1, child.endLine).join("\n").trim();
    }
    items.push({
      id: itemId.id ?? "",
      kind,
      name: heading.name,
      fields,
      children,
      relPath,
      startLine: heading.start + 1,
      endLine: end,
      raw: chunk.join("\n").trim(),
    });
  });
  return { items, ids, issues };
}

/** 校验器用：收集两份设定文档的全部 ID 问题。 */
export function verifySettingIds(documents: ReadonlyArray<{ relPath: string; content: string }>): SettingParseIssue[] {
  const issues: SettingParseIssue[] = [];
  const ids = new Set<string>();
  for (const doc of documents) {
    const parsed = parseSettingDocument(doc.content, doc.relPath);
    for (const issue of parsed.issues) issues.push(issue);
    const seenInDoc = new Set<string>();
    for (const item of parsed.items) {
      const entries: Array<[string, number]> = [
        [item.id, item.startLine],
        ...item.children.map((child): [string, number] => [child.id, child.startLine])
      ];
      for (const [id, line] of entries) {
        if (id.length === 0 || !ID_PATTERN.test(id)) continue;
        if (seenInDoc.has(id)) continue;
        seenInDoc.add(id);
        if (ids.has(id)) issues.push({ code: "duplicate-setting-id", message: `跨文件重复设定 ID ${id}`, path: doc.relPath, line });
        else ids.add(id);
      }
    }
    // 新格式要求每个条目与子项都有 ID；缺 ID 单独报错，不用名称回退。
    for (const item of parsed.items) {
      if (item.id.length === 0 && !parsed.issues.some((issue) => issue.path === doc.relPath && issue.line === item.startLine)) {
        issues.push({ code: "missing-setting-id", message: `角色/场景段落缺少 ID 字段`, path: doc.relPath, line: item.startLine });
      }
      for (const child of item.children) {
        if (child.id.length === 0 && !parsed.issues.some((issue) => issue.path === doc.relPath && issue.line === child.startLine)) {
          issues.push({ code: "missing-setting-id", message: `状态/角度段落缺少 ID 字段`, path: doc.relPath, line: child.startLine });
        }
      }
    }
  }
  return issues;
}

export function isValidSettingId(id: string): boolean { return ID_PATTERN.test(id); }
