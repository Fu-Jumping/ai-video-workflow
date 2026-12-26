import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { buildContentTree, displayNameFromTitle, firstHeading, resolveContentMode } from "cranefilm/lib/content-tree";

export type StructureKind = "scene" | "group" | "shot" | "storyboard";

export interface StructureNode {
  id: string;
  kind: StructureKind;
  parentId: string | null;
  ownerId: string | null;
  position: number;
  name: string;
  relPath: string;
  settingRefs: string[];
  inheritedSettings: string[];
  context: string | null;
}

export interface StructureSnapshot {
  projectRoot: string;
  mode: "content-tree";
  nodes: StructureNode[];
  files: Array<{ relPath: string; sha256: string }>;
  fingerprint: string;
}

export const STRUCTURE_ID_PATTERN = /^<!-- avw:desktop:structure-id=([0-9a-f-]{36}) -->$/mu;

export function structureHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function refsOf(text: string): string[] {
  const line = text.match(/^(?:\s*[-*>]\s*)?(?:继承设定|设定引用)[：:]\s*(.+)$/mu)?.[1];
  return line === undefined || line.trim() === "无" ? [] : line.split(/[，,、]/u).map((part) => part.trim()).filter(Boolean);
}

function contextOf(text: string): string | null {
  const value = text.match(/^(?:\s*[-*>]\s*)?(?:内容语境|结构语境)[：:]\s*(.+)$/mu)?.[1]?.trim();
  return value === "无" || value === undefined ? null : value;
}

const SINGLE_FILE_SEGMENT_HEADING = /^(#{2,3})\s+分镜[-_\s]*0*(\d+)(?:[：:_\s-].*)?$/u;
const SINGLE_FILE_KEYFRAME_HEADING = /^#{2,3}\s+.*关键帧/u;

/** 剥离单文件镜头内的 `### 分镜 N` 段落，避免镜头级 `继承设定`/`内容语境` 误拾取子分镜段落的字段。 */
function singleFileShotHeaderText(raw: string): string {
  const lines = raw.split(/\r?\n/u);
  const kept: string[] = [];
  let inSegmentLevel: number | null = null;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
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
      if (inSegmentLevel === null) kept.push(line);
      continue;
    }
    if (inFence) {
      if (inSegmentLevel === null) kept.push(line);
      continue;
    }
    const segMatch = line.match(SINGLE_FILE_SEGMENT_HEADING);
    if (segMatch) {
      inSegmentLevel = segMatch[1]!.length;
      continue;
    }
    if (inSegmentLevel !== null) {
      if (/^\s*<!--\s*avw:(?:auto|manual):start\b/u.test(line)) {
        inSegmentLevel = null;
        kept.push(line);
        continue;
      }
      const anyHeading = line.match(/^(#{1,6})\s+/u);
      if (anyHeading && anyHeading[1]!.length <= inSegmentLevel && !SINGLE_FILE_KEYFRAME_HEADING.test(line)) {
        inSegmentLevel = null;
        kept.push(line);
        continue;
      }
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function readStructureFile(projectRoot: string, relPath: string): Promise<string> {
  const root = await realpath(projectRoot);
  const candidate = path.resolve(root, relPath);
  if (!within(root, candidate) || candidate === root) throw new Error("结构文件路径越出项目。");
  const info = await lstat(candidate);
  if (!info.isFile() || info.isSymbolicLink() || !within(root, await realpath(candidate))) throw new Error("结构文件不是项目内普通文件。");
  return readFile(candidate, "utf8");
}

/** 只读读取内容树；格式不受支持或版本不符时直接阻断，不做迁移。 */
export async function readStructureSnapshot(projectRoot: string): Promise<StructureSnapshot> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree") {
    throw new Error("结构编辑目前只支持合规的 v1 内容树项目。");
  }
  const tree = await buildContentTree(projectRoot);
  if (tree.issues.some((issue) => issue.code === "content-identity-invalid")) throw new Error("内容树身份或分镜合同不合法，请先修复再编辑结构。");
  const nodes: StructureNode[] = [];
  const files: StructureSnapshot["files"] = [];
  const identities = new Set<string>();
  async function add(
    kind: StructureKind,
    id: string,
    parent: StructureNode | null,
    position: number,
    relPath: string,
    fallback: string,
    raw?: string,
    nameOverride?: string,
    metadataRaw?: string,
  ): Promise<StructureNode> {
    const text = raw ?? await readStructureFile(projectRoot, relPath);
    const metaText = metadataRaw ?? text;
    const settingRefs = refsOf(metaText);
    const node: StructureNode = {
      id, kind, parentId: parent?.id ?? null, ownerId: parent?.id ?? null, position,
      name: nameOverride ?? displayNameFromTitle(firstHeading(text)) ?? fallback, relPath, settingRefs,
      inheritedSettings: [...(parent?.inheritedSettings ?? []), ...settingRefs], context: contextOf(metaText),
    };
    if (identities.has(node.id)) throw new Error(`结构身份重复：${node.id}`);
    identities.add(node.id);
    nodes.push(node);
    if (!files.some((file) => file.relPath === relPath)) {
      files.push({ relPath, sha256: structureHash(text) });
    }
    return node;
  }
  for (const [sceneIndex, scene] of tree.scenes.entries()) {
    const sceneNode = await add("scene", `scene:${scene.sceneId}`, null, sceneIndex + 1, scene.overviewRelPath, scene.sceneId);
    for (const [groupIndex, group] of scene.groups.entries()) {
      const groupNode = await add("group", `group:${scene.sceneId}/${group.groupId}`, sceneNode, groupIndex + 1, group.overviewRelPath, group.groupId);
      for (const [shotIndex, shot] of group.shots.entries()) {
        const shotNode = await add(
          "shot",
          `shot:${scene.sceneId}/${group.groupId}/${shot.shotId}`,
          groupNode,
          shot.document.watchOrder ?? shotIndex + 1,
          shot.relPath,
          shot.shotId,
          shot.document.raw,
          undefined,
          shot.document.isSingleFile === true ? singleFileShotHeaderText(shot.document.raw) : undefined,
        );
        for (const storyboard of shot.storyboards) {
          if (shot.document.isSingleFile === true) {
            await add(
              "storyboard",
              `storyboard-file:${storyboard.relPath}#${storyboard.document.storyboardId}`,
              shotNode,
              storyboard.document.storyboardNumber,
              storyboard.relPath,
              storyboard.document.storyboardId,
              storyboard.document.raw,
              storyboard.document.displayName ?? storyboard.document.storyboardId,
            );
          } else {
            const raw = await readStructureFile(projectRoot, storyboard.relPath);
            const stable = raw.match(STRUCTURE_ID_PATTERN)?.[1];
            await add("storyboard", stable === undefined ? `storyboard-file:${storyboard.relPath}` : `storyboard:${stable}`,
              shotNode, storyboard.document.storyboardNumber, storyboard.relPath, storyboard.document.storyboardId, raw);
          }
        }
      }
    }
  }
  return { projectRoot, mode: "content-tree", nodes, files, fingerprint: structureHash(files.map((file) => `${file.relPath}:${file.sha256}`).join("\n")) };
}
