import { randomUUID } from "node:crypto";
import path from "node:path";
import { effectiveSingleFileShot } from "cranefilm/lib/constants";
import { groupOverviewSkeleton, sceneOverviewSkeleton, shotSummarySkeleton, storyboardSkeleton } from "cranefilm/lib/content-assemble";
import { parseStoryboardDocument } from "cranefilm/lib/content-tree";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { readStructureFile, STRUCTURE_ID_PATTERN, type StructureNode } from "./structure-model.js";
import type { StructureOperation, StructurePreview } from "./structure-impact.js";

export interface StructureFileChange {
  relPath: string;
  before: string | null;
  after: string | null;
}

function replaceHeading(text: string, name: string): string {
  if (/[\r\n]|<!--|-->/u.test(name)) throw new Error("结构名称只允许单行普通文本。");
  if (!/^#\s+[^\r\n]+/u.test(text)) throw new Error("结构文件缺少一级标题，拒绝猜测修改位置。");
  return text.replace(/^#\s+([^：:\r\n]+)(?:[：:][^\r\n]*)?/u, (_, identity: string) => `# ${identity}：${name}`);
}

function replaceLabel(text: string, label: string, value: string): string {
  if (/[\r\n]|<!--|-->/u.test(value)) throw new Error("结构字段只允许单行普通文本。");
  const prefix = label === "观看顺序" ? "- " : "> ";
  const matched = [...text.matchAll(new RegExp(`^(?:\\s*[-*>]\\s*)?${label}[：:].*$`, "gmu"))];
  if (matched.length > 1) throw new Error(`结构字段 ${label} 出现多次，拒绝含糊覆盖。`);
  if (matched.length === 1) return text.replace(matched[0]![0], () => `${prefix}${label}：${value}`);
  const firstNewline = text.indexOf("\n");
  if (firstNewline < 0) throw new Error("结构文件缺少标题换行，不能插入结构字段。");
  return `${text.slice(0, firstNewline + 1)}${prefix}${label}：${value}\n${text.slice(firstNewline + 1)}`;
}

/** 场/组总览骨架的 H1 补上展示名（已有冒号时保留原样）。 */
function withHeadingName(text: string, name: string): string {
  if (/[\r\n]|<!--|-->/u.test(name)) throw new Error("结构名称只允许单行普通文本。");
  return text.replace(/^#\s+(.+?)\s*$/mu, (line: string, heading: string) =>
    /[：:]/u.test(heading) ? line : `# ${heading}：${name}`);
}

function isSingleFileShotPath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return /^镜头-\d+[a-z]?(?:[_-].*)?\.md$/iu.test(base);
}

function skeletonForNewNode(node: StructureNode): string {
  const directoryName = path.basename(path.dirname(node.relPath));
  if (node.kind === "scene") {
    const sceneId = directoryName.match(/(\d{1,4})$/u)?.[1] ?? node.position;
    return withHeadingName(sceneOverviewSkeleton(`scene-${String(sceneId).padStart(3, "0")}`), node.name);
  }
  if (node.kind === "group") {
    const groupId = directoryName.match(/(\d{1,4})$/u)?.[1] ?? node.position;
    return withHeadingName(groupOverviewSkeleton(`group-${String(groupId).padStart(3, "0")}`), node.name);
  }
  if (node.kind === "shot") {
    const fileBase = path.posix.basename(node.relPath, ".md");
    const matchSource = isSingleFileShotPath(node.relPath) ? fileBase : directoryName;
    const number = Number(matchSource.match(/(\d{1,4})[a-z]?$/iu)?.[1] ?? node.position);
    return replaceLabel(shotSummarySkeleton(number, node.name), "观看顺序", String(node.position));
  }
  throw new Error("未知的新增结构类型。");
}

const SINGLE_FILE_SEGMENT_HEADING = /^(#{2,3})\s+分镜[-_\s]*0*(\d+)(?:[：:_\s-].*)?$/u;
const SINGLE_FILE_KEYFRAME_HEADING = /^#{2,3}\s+.*关键帧/u;

function formatSingleFileStoryboardBody(raw: string): string[] {
  const lines = raw.split(/\r?\n/u);
  const filtered: string[] = [];
  let skippedTopHeading = false;
  for (const line of lines) {
    if (!skippedTopHeading && /^#\s*分镜[-_ ]?\d{1,2}(?:[：:][^\r\n]*)?$/u.test(line.trim())) {
      skippedTopHeading = true;
      continue;
    }
    if (STRUCTURE_ID_PATTERN.test(line)) continue;
    // 单文件模式下的段内二级标题会提前结束 ### 分镜 段落，统一降级为 ####
    const demoted = /^##\s+/u.test(line) ? `##${line}` : line;
    filtered.push(demoted);
  }
  while (filtered.length > 0 && filtered[0]!.trim() === "") filtered.shift();
  while (filtered.length > 0 && filtered[filtered.length - 1]!.trim() === "") filtered.pop();
  return filtered;
}

function defaultSingleFileSegmentBody(number: number, name: string): string[] {
  return [
    `- **本段摘要**：${name || "待补充"}。`,
    "```text",
    `镜头${number}：待补充本段画面与动作、机位运动与声音。`,
    "```",
  ];
}

function parseSingleFileShotSections(baseText: string): {
  beforeLines: string[];
  afterLines: string[];
  sectionsByPosition: Map<number, { level: number; rawHeading: string; bodyLines: string[] }>;
} {
  const lines = baseText.split(/\r?\n/u);
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  const sectionsByPosition = new Map<number, { level: number; rawHeading: string; bodyLines: string[] }>();

  let seenFirstSegment = false;
  let inAfter = false;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let current: { number: number; level: number; rawHeading: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    if (inAfter) {
      afterLines.push(line);
      continue;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.slice(fenceMatch[0].length).trim() === "") {
        inFence = false;
      }
      if (current) current.bodyLines.push(line);
      else if (!seenFirstSegment) beforeLines.push(line);
      else afterLines.push(line);
      continue;
    }
    if (inFence) {
      if (current) current.bodyLines.push(line);
      else if (!seenFirstSegment) beforeLines.push(line);
      else afterLines.push(line);
      continue;
    }
    const segMatch = line.match(SINGLE_FILE_SEGMENT_HEADING);
    if (segMatch) {
      if (current) sectionsByPosition.set(current.number, { level: current.level, rawHeading: current.rawHeading, bodyLines: current.bodyLines });
      seenFirstSegment = true;
      current = { number: Number(segMatch[2]), level: segMatch[1]!.length, rawHeading: line, bodyLines: [] };
      continue;
    }
    if (current) {
      if (/^\s*<!--\s*avw:(?:auto|manual):start\b/u.test(line)) {
        sectionsByPosition.set(current.number, { level: current.level, rawHeading: current.rawHeading, bodyLines: current.bodyLines });
        current = null;
        inAfter = true;
        afterLines.push(line);
        continue;
      }
      const anyHeading = line.match(/^(#{1,6})\s+/u);
      if (anyHeading && anyHeading[1]!.length <= current.level && !SINGLE_FILE_KEYFRAME_HEADING.test(line)) {
        sectionsByPosition.set(current.number, { level: current.level, rawHeading: current.rawHeading, bodyLines: current.bodyLines });
        current = null;
        inAfter = true;
        afterLines.push(line);
        continue;
      }
      current.bodyLines.push(line);
      continue;
    }
    if (!seenFirstSegment) beforeLines.push(line);
    else afterLines.push(line);
  }
  if (current) sectionsByPosition.set(current.number, { level: current.level, rawHeading: current.rawHeading, bodyLines: current.bodyLines });
  return { beforeLines, afterLines, sectionsByPosition };
}

function applySingleFileShotStoryboards(
  shotRelPath: string,
  baseText: string,
  items: Array<{ node: StructureNode; original?: StructureNode; raw?: string; renamed: boolean }>,
): string {
  const { beforeLines, afterLines, sectionsByPosition } = parseSingleFileShotSections(baseText);

  const sorted = [...items].sort((left, right) => left.node.position - right.node.position);
  if (sorted.some((item) => item.node.position < 1 || item.node.position > 6)) {
    throw new Error("每镜分镜必须在 1—6 段之内。");
  }
  const renderedSegments: string[] = [];
  for (const item of sorted) {
    if (/[\r\n]|<!--|-->/u.test(item.node.name)) throw new Error("分镜名称只允许单行普通文本。");
    const pad = String(item.node.position).padStart(2, "0");
    const existing = item.original !== undefined && item.original.relPath === shotRelPath
      ? sectionsByPosition.get(item.original.position)
      : undefined;
    const hashes = "#".repeat(existing?.level ?? 3);
    const keepExistingHeading = existing !== undefined && !item.renamed && item.original?.position === item.node.position;
    const heading = keepExistingHeading
      ? existing.rawHeading
      : existing !== undefined && !item.renamed
        ? existing.rawHeading.replace(/^(#{2,3}\s+分镜[-_\s]*)0*\d+/u, `$1${pad}`)
        : `${hashes} 分镜 ${pad}${item.node.name ? `：${item.node.name}` : ""}`;
    let bodyLines: string[];
    if (existing) {
      bodyLines = [...existing.bodyLines];
      while (bodyLines.length > 0 && bodyLines[0]!.trim() === "") bodyLines.shift();
      while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === "") bodyLines.pop();
      if (item.original?.position !== item.node.position) {
        bodyLines = bodyLines.map((bodyLine) =>
          bodyLine
            .replace(/^(\s*[-*]\s*对应分镜\s*[：:]\s*分镜\s*)\d+/u, (_, prefix: string) => `${prefix}${item.node.position}`)
            .replace(/^(\s*镜头)\d+(\s*[：:])/u, (_, prefix: string, suffix: string) => `${prefix}${item.node.position}${suffix}`),
        );
      }
    } else if (item.raw !== undefined) {
      bodyLines = formatSingleFileStoryboardBody(item.raw);
      if (item.original !== undefined && item.original.position !== item.node.position) {
        bodyLines = bodyLines.map((bodyLine) =>
          bodyLine
            .replace(/^(\s*[-*]\s*对应分镜\s*[：:]\s*分镜\s*)\d+/u, (_, prefix: string) => `${prefix}${item.node.position}`)
            .replace(/^(\s*镜头)\d+(\s*[：:])/u, (_, prefix: string, suffix: string) => `${prefix}${item.node.position}${suffix}`),
        );
      }
    } else {
      bodyLines = defaultSingleFileSegmentBody(item.node.position, item.node.name);
    }
    let segmentText = bodyLines.length > 0 ? `${heading}\n\n${bodyLines.join("\n")}` : `${heading}\n`;
    // U-061：单文件分镜段同步写回「继承设定」与「内容语境」，与 structure-model.ts 解析及写后自检保持严格一致。
    if (
      item.original === undefined
        ? item.node.settingRefs.length > 0
        : JSON.stringify(item.node.settingRefs) !== JSON.stringify(item.original.settingRefs)
    ) {
      segmentText = replaceLabel(segmentText, "继承设定", item.node.settingRefs.join("、") || "无");
    }
    if (
      item.original === undefined
        ? item.node.context !== null
        : item.node.context !== item.original.context
    ) {
      segmentText = replaceLabel(segmentText, "内容语境", item.node.context ?? "无");
    }
    renderedSegments.push(segmentText.replace(/\n+$/u, ""));
  }

  const trimmedBefore = [...beforeLines];
  while (trimmedBefore.length > 0 && trimmedBefore[trimmedBefore.length - 1]!.trim() === "") trimmedBefore.pop();
  const trimmedAfter = [...afterLines];
  while (trimmedAfter.length > 0 && trimmedAfter[0]!.trim() === "") trimmedAfter.shift();

  const parts: string[] = [];
  if (trimmedBefore.length > 0) parts.push(trimmedBefore.join("\n"));
  if (renderedSegments.length > 0) parts.push(renderedSegments.join("\n\n"));
  if (trimmedAfter.length > 0) parts.push(trimmedAfter.join("\n"));
  return `${parts.join("\n\n")}\n`;
}

function rewriteStoryboard(raw: string, node: StructureNode, number: number, stableId: string, renamed: boolean, original?: StructureNode): string {
  if (number < 1 || number > 6) throw new Error("每镜分镜必须在 1—6 段之内。");
  if (/[\r\n]|<!--|-->/u.test(node.name)) throw new Error("分镜名称只允许单行普通文本。");
  const pad = String(number).padStart(2, "0");
  const heading = /^#\s*分镜[-_ ]?\d{1,2}(?:[：:][^\r\n]*)?/mu;
  if (!heading.test(raw)) throw new Error(`分镜标题不符合内容树合同：${node.relPath}`);
  let text = raw.replace(
    heading,
    (matchedHeading) => `# 分镜-${pad}${renamed ? `：${node.name}` : (/[：:]/u.test(matchedHeading) ? `：${node.name}` : "")}`,
  );
  if (original === undefined || JSON.stringify(node.settingRefs) !== JSON.stringify(original.settingRefs)) {
    if (node.settingRefs.length > 0 || original !== undefined) text = replaceLabel(text, "继承设定", node.settingRefs.join("、") || "无");
  }
  if (original === undefined || node.context !== original.context) {
    if (node.context !== null || original !== undefined) text = replaceLabel(text, "内容语境", node.context ?? "无");
  }
  text = text.replace(/^(\s*[-*]\s*对应分镜\s*[：:]\s*分镜\s*)\d+/gmu, (_, prefix: string) => `${prefix}${number}`);
  text = text.replace(/^(\s*镜头)\d+(\s*[：:])/gmu, (_, prefix: string, suffix: string) => `${prefix}${number}${suffix}`);
  if (STRUCTURE_ID_PATTERN.test(text)) {
    if (text.match(STRUCTURE_ID_PATTERN)?.[1] !== stableId) throw new Error("分镜稳定身份与文件标记不一致。");
  } else {
    const index = text.indexOf("\n");
    if (index < 0) throw new Error("分镜缺少标题换行。");
    text = `${text.slice(0, index + 1)}<!-- avw:desktop:structure-id=${stableId} -->\n${text.slice(index + 1)}`;
  }
  const parsed = parseStoryboardDocument(`分镜-${pad}.md`, text);
  if (parsed.issues.length > 0) throw new Error(`分镜文件合同不合法：${parsed.issues.map((issue) => issue.message).join("；")}`);
  return text;
}

function rewriteShotHeaderOnly(text: string, isSingleFile: boolean, updater: (header: string) => string): string {
  if (!isSingleFile) return updater(text);
  const lines = text.split(/\r?\n/u);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let splitIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.slice(fenceMatch[0].length).trim() === "") {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    if (SINGLE_FILE_SEGMENT_HEADING.test(line)) {
      splitIndex = i;
      break;
    }
  }
  if (splitIndex <= 0) return updater(text);
  const headerPart = `${lines.slice(0, splitIndex).join("\n")}\n`;
  const updatedHeader = updater(headerPart);
  if (updatedHeader === headerPart) return text;
  const suffix = lines.slice(splitIndex).join("\n");
  return updatedHeader.endsWith("\n") ? `${updatedHeader}${suffix}` : `${updatedHeader}\n${suffix}`;
}

export async function buildStructureFilePlan(root: string, preview: StructurePreview, operations: StructureOperation[], allocations: Map<string, string>): Promise<StructureFileChange[]> {
  const { config } = await readProjectConfig(root);
  const singleFileShotMode = effectiveSingleFileShot(config);
  const originals = new Map(preview.oldSnapshot.nodes.map((node) => [node.id, node]));
  const newNodes = preview.newSnapshot.nodes;
  const next = new Map<string, string | null>();
  const originalTexts = new Map<string, string>();
  for (const node of preview.oldSnapshot.nodes) {
    if (!originalTexts.has(node.relPath)) {
      originalTexts.set(node.relPath, await readStructureFile(root, node.relPath));
    }
  }
  const renamed = new Set(operations.filter((op) => op.type === "rename").map((op) => "nodeId" in op ? op.nodeId : ""));
  const added = new Map(operations.filter((op) => op.type === "add").map((op) => [`${op.kind}:${op.id}`, op.content]));

  const storyboardDestinations = new Set<string>();
  const singleFileShotGroups = new Map<string, Array<{ node: StructureNode; original?: StructureNode; raw?: string; renamed: boolean }>>();
  const singleFileShotParentPaths = new Set<string>();

  for (const node of newNodes) {
    const original = originals.get(node.id);
    if (node.kind !== "storyboard") {
      if (original === undefined) {
        next.set(node.relPath, skeletonForNewNode(node));
        continue;
      }
      if (original.parentId !== node.parentId) throw new Error("场、组或镜头移组必须迁移所有正式材料，本轮拒绝不完整写入。");
      const originalText = originalTexts.get(original.relPath)!;
      const isSingleFileShot = node.kind === "shot" && (isSingleFileShotPath(original.relPath) || (singleFileShotMode && !/^00_/u.test(path.posix.basename(original.relPath))));
      const text = rewriteShotHeaderOnly(originalText, isSingleFileShot, (header) => {
        let updated = header;
        if (renamed.has(node.id)) updated = replaceHeading(updated, node.name);
        if (node.context !== original.context) updated = replaceLabel(updated, "内容语境", node.context ?? "无");
        if (JSON.stringify(node.settingRefs) !== JSON.stringify(original.settingRefs)) updated = replaceLabel(updated, "继承设定", node.settingRefs.join("、") || "无");
        if (node.kind === "shot" && node.position !== original.position) updated = replaceLabel(updated, "观看顺序", String(node.position));
        return updated;
      });
      if (text !== originalText) next.set(original.relPath, text);
      continue;
    }
    const parent = newNodes.find((candidate) => candidate.id === node.parentId);
    if (parent?.kind !== "shot") throw new Error("分镜缺少目标镜头。");
    const isParentSingleFile = isSingleFileShotPath(parent.relPath) || (singleFileShotMode && !/^00_/u.test(path.posix.basename(parent.relPath)));
    if (isParentSingleFile) {
      node.relPath = parent.relPath;
      singleFileShotParentPaths.add(parent.relPath);
      let raw: string | undefined;
      if (original === undefined) {
        raw = added.get(node.id);
      } else if (original.relPath !== parent.relPath) {
        const sourceText = originalTexts.get(original.relPath);
        if (sourceText === undefined) {
          throw new Error(`找不到源分镜文件：${original.relPath}`);
        }
        const sourceIsSingleFile = isSingleFileShotPath(original.relPath)
          || preview.oldSnapshot.nodes.some((candidate) => candidate.kind === "shot" && candidate.relPath === original.relPath);
        if (sourceIsSingleFile) {
          const sourceSection = parseSingleFileShotSections(sourceText).sectionsByPosition.get(original.position);
          if (sourceSection === undefined) {
            throw new Error(`找不到源分镜段落：${original.relPath}#${original.position}`);
          }
          raw = sourceSection.bodyLines.join("\n");
        } else {
          raw = sourceText;
        }
      }
      const list = singleFileShotGroups.get(parent.relPath) ?? [];
      list.push({
        node,
        original,
        raw,
        renamed: renamed.has(node.id) || original === undefined,
      });
      singleFileShotGroups.set(parent.relPath, list);
      continue;
    }
    const destination = path.posix.join(path.posix.dirname(parent.relPath), `分镜-${String(node.position).padStart(2, "0")}.md`);
    node.relPath = destination;
    const raw = original === undefined ? (added.get(node.id) ?? storyboardSkeleton(node.position, node.name)) : originalTexts.get(original.relPath);
    if (raw === undefined) throw new Error("新增分镜必须提供完整三段文件内容。");
    const rawStableMatch = original === undefined ? null : raw.match(STRUCTURE_ID_PATTERN);
    const stable = original === undefined
      ? node.id.replace(/^storyboard:/u, "")
      : rawStableMatch !== null
        ? rawStableMatch[1]!
        : (allocations.get(original.id) ?? (() => { const id = randomUUID(); allocations.set(original.id, id); return id; })());
    const text = rewriteStoryboard(raw, node, node.position, stable, renamed.has(node.id) || original === undefined, original);
    if (storyboardDestinations.has(destination)) throw new Error(`分镜目标路径碰撞：${destination}`);
    storyboardDestinations.add(destination);
    next.set(destination, text);
  }

  for (const node of newNodes) {
    if (node.kind !== "shot") continue;
    if (isSingleFileShotPath(node.relPath) || (singleFileShotMode && !/^00_/u.test(path.posix.basename(node.relPath)))) {
      singleFileShotParentPaths.add(node.relPath);
    }
  }
  for (const shotRelPath of singleFileShotParentPaths) {
    const items = singleFileShotGroups.get(shotRelPath);
    if (!items) {
      // Check if an old single-file shot lost all its storyboards due to deletion: clear its ### 分镜 sections
      const hadOldStoryboards = preview.oldSnapshot.nodes.some((old) => old.kind === "storyboard" && old.relPath === shotRelPath);
      if (hadOldStoryboards) {
        const baseText = next.get(shotRelPath) ?? originalTexts.get(shotRelPath) ?? "";
        next.set(shotRelPath, applySingleFileShotStoryboards(shotRelPath, baseText, []));
      }
      continue;
    }
    const baseText = next.get(shotRelPath) ?? originalTexts.get(shotRelPath) ?? "";
    next.set(shotRelPath, applySingleFileShotStoryboards(shotRelPath, baseText, items));
  }

  for (const old of preview.oldSnapshot.nodes) {
    if (old.kind === "storyboard" && !isSingleFileShotPath(old.relPath) && !singleFileShotParentPaths.has(old.relPath) && !storyboardDestinations.has(old.relPath)) {
      next.set(old.relPath, null);
    }
    if (old.kind !== "storyboard" && !newNodes.some((node) => node.id === old.id)) {
      throw new Error("删除非空场、组或镜头需要列出其全部正式材料，本轮拒绝不完整写入。");
    }
  }
  const changes: StructureFileChange[] = [];
  for (const [relPath, after] of next) {
    const before = originalTexts.get(relPath) ?? null;
    if (before !== after) changes.push({ relPath, before, after });
  }
  return changes.sort((left, right) => left.relPath.localeCompare(right.relPath));
}
