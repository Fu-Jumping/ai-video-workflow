import path from "node:path";
import { z } from "zod";
import {
  CONTENT_ROOT_DIRECTORY,
  SCENE_OVERVIEW_FILE,
  SHOT_GROUP_OVERVIEW_FILE,
  effectiveSingleFileShot,
} from "cranefilm/lib/constants";
import { buildContentTree, sceneDirectoryName, shotDirectoryName, shotGroupDirectoryName, parseStoryboardDocument } from "cranefilm/lib/content-tree";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { AVW_DIR_NAME, MEDIA_REVIEW_FILE_NAME } from "../persist/avw-paths.js";
import { readStructureSnapshot, structureHash, type StructureNode, type StructureSnapshot } from "./structure-model.js";
import { readCreativeDurationLimit } from "./storyboard-review.js";

const identifier = z.string().min(1).max(500);
export const structureOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("add"), parentId: identifier, kind: z.enum(["scene", "group", "shot", "storyboard"]), id: z.string().uuid(), name: z.string().min(1).max(160), content: z.string().max(200_000).optional(), position: z.number().int().positive().optional() }).strict(),
  z.object({ type: z.literal("delete"), nodeId: identifier }).strict(),
  z.object({ type: z.literal("rename"), nodeId: identifier, name: z.string().min(1).max(160) }).strict(),
  z.object({ type: z.literal("reorder"), parentId: identifier, orderedIds: z.array(identifier).min(1).max(200) }).strict(),
  z.object({ type: z.literal("move"), nodeId: identifier, targetParentId: identifier, position: z.number().int().positive() }).strict(),
  z.object({ type: z.literal("set-settings"), nodeId: identifier, refs: z.array(z.string().min(1).max(300)).max(100) }).strict(),
  z.object({ type: z.literal("set-context"), nodeId: identifier, context: z.string().max(2_000) }).strict(),
]);
export const structureOperationsSchema = z.array(structureOperationSchema).min(1).max(100);
export type StructureOperation = z.infer<typeof structureOperationSchema>;

export interface StructureChange {
  type: StructureOperation["type"];
  nodeId: string;
  before?: StructureNode;
  after?: StructureNode;
}

export interface StructureImpact {
  directNodes: string[];
  indirectNodes: string[];
  formalMaterials: string[];
  drafts: string[];
  invalidatedDraftIds?: string[];
  reviewFacts: string[];
  needsRecheck: Array<{ nodeId: string; reason: "ownership" | "settings" | "context" | "removed" }>;
  effectiveSettingDifferences: Array<{ nodeId: string; before: string[]; after: string[] }>;
  conflicts: string[];
}

export interface StructureDeletion {
  nodes: string[];
  directNodes: string[];
  indirectNodes: string[];
  formalMaterials: string[];
  drafts: string[];
  reviewFacts: string[];
  needsRecheck: StructureImpact["needsRecheck"];
  backupPaths: string[];
  confirmationScope: string[];
  expectedResult: string;
}

export interface StructurePreview {
  oldSnapshot: StructureSnapshot;
  newSnapshot: StructureSnapshot;
  changes: StructureChange[];
  impact: StructureImpact;
  deletion: StructureDeletion | null;
  backupPaths: string[];
  confirmationScope: string[];
  requiresOwnerConfirmation: true;
  fingerprint: string;
}

function descendants(nodes: StructureNode[], parentId: string): StructureNode[] {
  const children = nodes.filter((node) => node.parentId === parentId);
  return children.flatMap((node) => [node, ...descendants(nodes, node.id)]);
}

function renumber(nodes: StructureNode[], parentId: string): void {
  nodes.filter((node) => node.parentId === parentId).sort((a, b) => a.position - b.position)
    .forEach((node, index) => { node.position = index + 1; });
}

function nodeOrThrow(nodes: StructureNode[], id: string): StructureNode {
  const node = nodes.find((candidate) => candidate.id === id);
  if (node === undefined) throw new Error(`结构节点不存在或已失效：${id}`);
  return node;
}

function expectedChildKind(parent: StructureNode): StructureNode["kind"] | null {
  return ({ scene: "group", group: "shot", shot: "storyboard", storyboard: null } as const)[parent.kind];
}

/** 新节点先分配正式路径：场/组/镜头写总览，分镜由文件计划再定稿。 */
function allocateRelPath(
  node: StructureNode,
  nodes: StructureNode[],
  parent: StructureNode | null,
  singleFileShotMode = false,
): string {
  const pad = (value: number): string => String(value).padStart(3, "0");
  const taken = new Set(nodes.map((item) => item.relPath).filter((value) => value.length > 0));
  if (node.kind === "scene") {
    let number = node.position;
    let relPath = path.posix.join(CONTENT_ROOT_DIRECTORY, sceneDirectoryName(`scene-${pad(number)}`), SCENE_OVERVIEW_FILE);
    while (taken.has(relPath)) {
      number += 1;
      node.position = number;
      relPath = path.posix.join(CONTENT_ROOT_DIRECTORY, sceneDirectoryName(`scene-${pad(number)}`), SCENE_OVERVIEW_FILE);
    }
    return relPath;
  }
  if (parent === null) throw new Error("新增节点缺少父级。");
  const parentDirectory = path.posix.dirname(parent.relPath);
  if (node.kind === "group") {
    let number = node.position;
    let relPath = path.posix.join(parentDirectory, shotGroupDirectoryName(`group-${pad(number)}`), SHOT_GROUP_OVERVIEW_FILE);
    while (taken.has(relPath)) {
      number += 1;
      node.position = number;
      relPath = path.posix.join(parentDirectory, shotGroupDirectoryName(`group-${pad(number)}`), SHOT_GROUP_OVERVIEW_FILE);
    }
    return relPath;
  }
  if (node.kind === "shot") {
    const used = nodes.map((item) => item.relPath.match(/镜头-(\d{1,4})/u)?.[1]).filter((value): value is string => value !== undefined).map(Number);
    let number = (used.length === 0 ? 0 : Math.max(...used)) + 1;
    const makeShotRel = (n: number): string =>
      singleFileShotMode
        ? path.posix.join(parentDirectory, `${shotDirectoryName(`shot-${pad(n)}`)}.md`)
        : path.posix.join(parentDirectory, shotDirectoryName(`shot-${pad(n)}`), `00_${shotDirectoryName(`shot-${pad(n)}`)}.md`);
    let relPath = makeShotRel(number);
    while (taken.has(relPath) || nodes.some((item) => item.kind === "shot" && item.id.endsWith(`shot-${pad(number)}`))) {
      number += 1;
      relPath = makeShotRel(number);
    }
    return relPath;
  }
  return "";
}

function recomputeInheritance(nodes: StructureNode[]): void {
  for (const node of nodes) {
    let parent = node.parentId === null ? undefined : nodeOrThrow(nodes, node.parentId);
    const ancestors: StructureNode[] = [];
    while (parent !== undefined) {
      if (ancestors.some((ancestor) => ancestor.id === parent!.id)) throw new Error("结构父子关系形成循环。");
      ancestors.unshift(parent);
      parent = parent.parentId === null ? undefined : nodeOrThrow(nodes, parent.parentId);
    }
    node.inheritedSettings = [...ancestors.flatMap((ancestor) => ancestor.settingRefs), ...node.settingRefs];
  }
}

export async function relatedDraftIds(_root: string, _relPaths: Set<string>): Promise<string[]> {
  return [];
}

export async function previewStructureEdit(projectRoot: string, requested: StructureOperation[]): Promise<StructurePreview> {
  const operations = structureOperationsSchema.parse(requested);
  const oldSnapshot = await readStructureSnapshot(projectRoot);
  const { config: projectConfig } = await readProjectConfig(oldSnapshot.projectRoot).catch(() => ({ config: null }));
  const singleFileShotMode = effectiveSingleFileShot(projectConfig);
  const nodes = oldSnapshot.nodes.map((node) => ({ ...node, settingRefs: [...node.settingRefs], inheritedSettings: [...node.inheritedSettings] }));
  const changes: StructureChange[] = [];
  const removed: StructureNode[] = [];
  const conflicts: string[] = [];
  let cachedStoryboardDurations: Map<string, number | null> | null = null;
  let cachedDurationLimit: number | null = null;
  const oldNodeIds = new Set(oldSnapshot.nodes.map((item) => item.id));
  const loadOldStoryboardDurations = async (): Promise<Map<string, number | null>> => {
    if (cachedStoryboardDurations !== null) return cachedStoryboardDurations;
    const map = new Map<string, number | null>();
    try {
      const tree = await buildContentTree(oldSnapshot.projectRoot);
      for (const shot of tree.shots) {
        for (const storyboard of shot.storyboards) {
          const duration = storyboard.document.segmentFields.durationSeconds;
          if (shot.document.isSingleFile === true) {
            map.set(`storyboard-file:${storyboard.relPath}#${storyboard.document.storyboardId}`, duration);
          } else {
            map.set(storyboard.relPath, duration);
          }
        }
      }
    } catch {
      // 无法构建内容树时按时长未知处理，避免阻断其余合法结构操作
    }
    cachedStoryboardDurations = map;
    return map;
  };
  for (const operation of operations) {
    if (operation.type === "add") {
      if ((operation.kind === "scene" || operation.kind === "group") && Array.from(operation.name.trim()).length > 12) {
        throw new Error("场名和组名最多 12 个可见字符；已有长名不会被静默更改。");
      }
      let parent: StructureNode | null = null;
      if (operation.kind === "scene") {
        if (operation.parentId !== "root") throw new Error("新增场必须挂在内容树根上。");
      } else {
        parent = nodeOrThrow(nodes, operation.parentId);
        if (expectedChildKind(parent) !== operation.kind) throw new Error("新增节点的层级不符合场、组、镜头、分镜顺序。");
        if (operation.kind === "storyboard") {
          const siblings = nodes.filter((item) => item.parentId === parent!.id && item.kind === "storyboard");
          if (siblings.length >= 6) throw new Error("每镜最多 6 个分镜；请先调整结构再新增。");
          const oldDurations = await loadOldStoryboardDurations();
          let total = 0;
          let complete = siblings.length > 0;
          for (const sibling of siblings) {
            try {
              if (!oldNodeIds.has(sibling.id)) {
                const addedOp = operations.find(
                  (op) => op.type === "add" && `${op.kind}:${op.id}` === sibling.id,
                );
                if (addedOp?.type === "add" && addedOp.content !== undefined) {
                  const parsed = parseStoryboardDocument(sibling.relPath || `分镜-${String(sibling.position).padStart(2, "0")}.md`, addedOp.content);
                  if (parsed.segmentFields.durationSeconds === null) { complete = false; continue; }
                  total += parsed.segmentFields.durationSeconds;
                } else {
                  complete = false;
                }
                continue;
              }
              const duration = oldDurations.has(sibling.id)
                ? oldDurations.get(sibling.id)!
                : oldDurations.has(sibling.relPath)
                  ? oldDurations.get(sibling.relPath)!
                  : undefined;
              if (duration === undefined || duration === null) { complete = false; continue; }
              total += duration;
            } catch {
              complete = false;
            }
          }
          if (cachedDurationLimit === null) {
            cachedDurationLimit = await readCreativeDurationLimit(oldSnapshot.projectRoot);
          }
          if (complete && total >= cachedDurationLimit) {
            throw new Error(`整镜分镜时长合计已是 ${total} 秒（上限 ${cachedDurationLimit} 秒）；请先调低已有分镜时长并保存，再新增分镜。`);
          }
        }
      }
      const id = `${operation.kind}:${operation.id}`;
      if (nodes.some((node) => node.id === id)) throw new Error("新增结构身份已被使用。");
      const siblings = nodes
        .filter((item) => item.parentId === (parent?.id ?? null) && item.kind === operation.kind)
        .sort((a, b) => a.position - b.position);
      const position = operation.position === undefined
        ? (parent === null ? nodes.filter((item) => item.kind === "scene").length + 1 : siblings.length + 1)
        : Math.max(1, Math.min(operation.position, siblings.length + 1));
      const node: StructureNode = {
        id, kind: operation.kind, parentId: parent?.id ?? null, ownerId: parent?.id ?? null,
        position, name: operation.name, relPath: "", settingRefs: [], inheritedSettings: [...(parent?.inheritedSettings ?? [])], context: null,
      };
      if (operation.position !== undefined && (operation.kind === "storyboard" || operation.kind === "shot")) {
        siblings.splice(position - 1, 0, node);
        siblings.forEach((item, index) => { item.position = index + 1; });
      }
      node.relPath = allocateRelPath(node, nodes, parent, singleFileShotMode);
      nodes.push(node);
      changes.push({ type: "add", nodeId: id, after: { ...node } });
    } else if (operation.type === "delete") {
      const node = nodeOrThrow(nodes, operation.nodeId);
      const group = [node, ...descendants(nodes, node.id)];
      removed.push(...group);
      const ids = new Set(group.map((item) => item.id));
      for (const item of group) changes.push({ type: "delete", nodeId: item.id, before: { ...item } });
      for (const item of [...nodes]) if (ids.has(item.id)) nodes.splice(nodes.indexOf(item), 1);
      if (node.parentId !== null) renumber(nodes, node.parentId);
    } else if (operation.type === "reorder") {
      const parent = nodeOrThrow(nodes, operation.parentId);
      const children = nodes.filter((node) => node.parentId === parent.id);
      if (children.length !== operation.orderedIds.length || new Set(operation.orderedIds).size !== children.length || children.some((node) => !operation.orderedIds.includes(node.id))) throw new Error("排序必须包含当前父节点的全部子节点，且不能重复。");
      for (const child of children) {
        const before = { ...child };
        child.position = operation.orderedIds.indexOf(child.id) + 1;
        if (child.position !== before.position) changes.push({ type: "reorder", nodeId: child.id, before, after: { ...child } });
      }
    } else {
      const node = nodeOrThrow(nodes, operation.nodeId);
      if (operation.type === "rename" && (node.kind === "scene" || node.kind === "group") && Array.from(operation.name.trim()).length > 12) {
        throw new Error("场名和组名最多 12 个可见字符；已有长名不会被静默更改。");
      }
      const before = { ...node };
      if (operation.type === "rename") node.name = operation.name;
      if (operation.type === "set-settings") node.settingRefs = [...operation.refs];
      if (operation.type === "set-context") node.context = operation.context || null;
      if (operation.type === "move") {
        const target = nodeOrThrow(nodes, operation.targetParentId);
        if (expectedChildKind(target) !== node.kind || descendants(nodes, node.id).some((item) => item.id === target.id)) throw new Error("移动目标层级不正确或形成循环。");
        const previousParent = node.parentId;
        node.parentId = target.id;
        node.ownerId = target.id;
        node.position = operation.position;
        if (previousParent !== null) renumber(nodes, previousParent);
        const siblings = nodes.filter((item) => item.parentId === target.id && item.id !== node.id).sort((a, b) => a.position - b.position);
        siblings.splice(Math.min(operation.position - 1, siblings.length), 0, node);
        siblings.forEach((item, index) => { item.position = index + 1; });
      }
      if (JSON.stringify(before) !== JSON.stringify(node)) changes.push({ type: operation.type, nodeId: node.id, before, after: { ...node } });
    }
  }
  for (const node of nodes.filter((item) => item.kind === "storyboard")) {
    const previous = oldSnapshot.nodes.find((item) => item.id === node.id);
    if (previous !== undefined && node.position !== previous.position &&
      previous.name === `分镜-${String(previous.position).padStart(2, "0")}` &&
      !operations.some((operation) => operation.type === "rename" && operation.nodeId === node.id)) {
      node.name = `分镜-${String(node.position).padStart(2, "0")}`;
    }
  }
  recomputeInheritance(nodes);
  for (const node of nodes) {
    const before = oldSnapshot.nodes.find((item) => item.id === node.id);
    if (before !== undefined && before.position !== node.position && !changes.some((change) => change.nodeId === node.id && change.after?.position === node.position)) {
      changes.push({ type: "reorder", nodeId: node.id, before, after: { ...node } });
    }
  }
  for (const shot of nodes.filter((node) => node.kind === "shot")) {
    const count = nodes.filter((node) => node.kind === "storyboard" && node.parentId === shot.id).length;
    // 空镜头是合法未完成结构；但把已有镜头的最后一段删掉或移走仍按破坏性操作拒绝。
    const existingBefore = oldSnapshot.nodes.some((node) => node.id === shot.id);
    const removedSegment = oldSnapshot.nodes.some(
      (oldNode) =>
        oldNode.kind === "storyboard"
        && oldNode.parentId === shot.id
        && !nodes.some((currentNode) => currentNode.id === oldNode.id && currentNode.parentId === shot.id),
    );
    if (count === 0 && existingBefore && removedSegment) throw new Error(`镜头 ${shot.id} 须保留 1—6 个分镜；请先调整结构再确认删除或移动。`);
    if (count > 6) throw new Error(`镜头 ${shot.id} 已有 ${count} 个分镜；每镜最多 6 段，请先调整结构。`);
  }
  const directIds = new Set(changes.map((change) => change.nodeId));
  const changedSettingIds = new Set(changes.filter((change) => change.type === "set-settings").map((change) => change.nodeId));
  const changedContextIds = new Set(changes.filter((change) => change.type === "set-context").map((change) => change.nodeId));
  const recheck: StructureImpact["needsRecheck"] = [];
  const differences: StructureImpact["effectiveSettingDifferences"] = [];
  for (const current of nodes) {
    const previous = oldSnapshot.nodes.find((node) => node.id === current.id);
    if (previous === undefined) {
      // U-062：向已有镜头新增分镜会改变该镜头整体画面与视频提示词，必须标为待重看。
      if (current.kind === "storyboard" && current.parentId !== null && oldNodeIds.has(current.parentId)) {
        recheck.push({ nodeId: current.id, reason: "ownership" });
      }
      continue;
    }
    if (JSON.stringify(previous.inheritedSettings) !== JSON.stringify(current.inheritedSettings)) differences.push({ nodeId: current.id, before: previous.inheritedSettings, after: current.inheritedSettings });
    const reason = previous.parentId !== current.parentId || previous.position !== current.position ? "ownership" :
      JSON.stringify(previous.inheritedSettings) !== JSON.stringify(current.inheritedSettings) ? "settings" :
        changedContextIds.has(current.id) || nodes.some((ancestor) => changedContextIds.has(ancestor.id) && descendants(nodes, ancestor.id).some((child) => child.id === current.id)) ? "context" : null;
    if (reason !== null && current.kind === "storyboard") recheck.push({ nodeId: current.id, reason });
  }
  for (const item of removed.filter((node) => node.kind === "storyboard")) recheck.push({ nodeId: item.id, reason: "removed" });
  const affectedNodes = [...oldSnapshot.nodes, ...nodes].filter((node) => directIds.has(node.id) || changedSettingIds.has(node.id) || recheck.some((item) => item.nodeId === node.id));
  const formal = new Set(affectedNodes.map((node) => node.relPath).filter(Boolean));
  const drafts = await relatedDraftIds(projectRoot, formal);
  const indirectNodes = nodes.filter((node) => !directIds.has(node.id) && recheck.some((item) => item.nodeId === node.id)).map((node) => node.id);
  const reviewFacts = recheck.length === 0 ? [] : [`${AVW_DIR_NAME}/${MEDIA_REVIEW_FILE_NAME}`];
  const needsRecheck = recheck.filter((item, index) => recheck.findIndex((other) => other.nodeId === item.nodeId) === index);
  const impact: StructureImpact = {
    directNodes: [...directIds], indirectNodes, formalMaterials: [...formal].sort(), drafts, reviewFacts,
    needsRecheck, effectiveSettingDifferences: differences, conflicts,
  };
  const backupPaths = [...formal].sort();
  const deletionIds = changes.filter((change) => change.type === "delete").map((change) => change.nodeId);
  const deletion = deletionIds.length === 0 ? null : {
    nodes: deletionIds, directNodes: deletionIds, indirectNodes, formalMaterials: impact.formalMaterials,
    drafts, reviewFacts, needsRecheck, backupPaths, confirmationScope: backupPaths,
    expectedResult: "所列节点退出当前内容树；关联草稿与既有审核、素材保留为历史，不自动重绑或复审。",
  } satisfies StructureDeletion;
  const newSnapshot: StructureSnapshot = { ...oldSnapshot, nodes, fingerprint: structureHash(JSON.stringify(nodes)) };
  return { oldSnapshot, newSnapshot, changes, impact, deletion, backupPaths, confirmationScope: backupPaths, requiresOwnerConfirmation: true,
    fingerprint: structureHash(JSON.stringify([oldSnapshot.fingerprint, operations, backupPaths])) };
}
