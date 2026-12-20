// V2′ 结构编辑 UI 测试夹具：冻结服务合同形状的快照、预览、回执与草稿构造器。
// 只服务界面测试；默认值贴近夹具项目（场-001 / 镜头组-001 / 两个镜头、两个分镜）。
import type {
  PreparedStructurePreview,
  StructureDeletion,
  StructureImpact,
  StructureNode,
  StructureOperation,
  StructureReceipt,
  StructureSnapshot,
} from "../../src/ui/lib/workbench-contracts.js";

export const SCENE_REL = "03_分镜与镜头/场-001/00_场总览.md";
export const GROUP_REL = "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md";
export const SHOT_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
export const BOARD_ONE_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-001/01_分镜-01.md";
export const BOARD_TWO_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-001/02_分镜-02.md";
export const SHOT_TWO_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";

export const SCENE_NODE_ID = "scene:场-001";
export const GROUP_NODE_ID = "group:场-001/镜头组-001";
export const SHOT_NODE_ID = "shot:场-001/镜头组-001/shot-001";
export const SHOT_TWO_NODE_ID = "shot:场-001/镜头组-001/shot-002";
export const BOARD_ONE_ID = "storyboard:11111111-1111-4111-8111-111111111111";
export const BOARD_TWO_ID = "storyboard:22222222-2222-4222-8222-222222222222";

export const PREVIEW_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const RECEIPT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const BACKUP_DIRECTORY = "桌面智能体/结构编辑/备份/cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function node(input: Pick<StructureNode, "id" | "kind" | "parentId" | "ownerId" | "position" | "name" | "relPath"> & Partial<StructureNode>): StructureNode {
  return {
    settingRefs: [],
    inheritedSettings: [],
    context: null,
    ...input,
  };
}

/** 覆盖全部层级的一份稳定结构快照；改动只通过 nodes/fingerprint 覆盖传入。 */
export function structureSnapshotFixture(overrides: Partial<StructureSnapshot> = {}): StructureSnapshot {
  const nodes: StructureNode[] = [
    node({ id: SCENE_NODE_ID, kind: "scene", parentId: null, ownerId: null, position: 1, name: "云上早市", relPath: SCENE_REL }),
    node({ id: GROUP_NODE_ID, kind: "group", parentId: SCENE_NODE_ID, ownerId: SCENE_NODE_ID, position: 1, name: "入场与热气", relPath: GROUP_REL }),
    node({
      id: SHOT_NODE_ID, kind: "shot", parentId: GROUP_NODE_ID, ownerId: GROUP_NODE_ID, position: 1,
      name: "镜头-001", relPath: SHOT_REL, settingRefs: ["设定/人物/摊主"], inheritedSettings: ["设定/人物/摊主"], context: "清晨刚开门，蒸汽最盛。",
    }),
    node({
      id: BOARD_ONE_ID, kind: "storyboard", parentId: SHOT_NODE_ID, ownerId: SHOT_NODE_ID, position: 1,
      name: "分镜-01", relPath: BOARD_ONE_REL, inheritedSettings: ["设定/人物/摊主"], context: "清晨刚开门，蒸汽最盛。",
    }),
    node({
      id: BOARD_TWO_ID, kind: "storyboard", parentId: SHOT_NODE_ID, ownerId: SHOT_NODE_ID, position: 2,
      name: "分镜-02", relPath: BOARD_TWO_REL, inheritedSettings: ["设定/人物/摊主"], context: "清晨刚开门，蒸汽最盛。",
    }),
    node({
      id: SHOT_TWO_NODE_ID, kind: "shot", parentId: GROUP_NODE_ID, ownerId: GROUP_NODE_ID, position: 2,
      name: "镜头-002", relPath: SHOT_TWO_REL,
    }),
  ];
  const files = nodes.filter((item) => item.kind !== "scene" && item.kind !== "group").map((item, index) => ({
    relPath: item.relPath,
    sha256: String(index + 1).repeat(64).slice(0, 64),
  }));
  return {
    projectRoot: "E:/夹具/夹具项目",
    mode: "content-tree",
    nodes,
    files,
    fingerprint: "f".repeat(64),
    ...overrides,
  };
}

/** 改名预览：默认只改当前镜头，影响两个分镜、一个正式材料，无需重看。 */
export function structurePreviewFixture(overrides: Partial<PreparedStructurePreview> = {}): PreparedStructurePreview {
  const oldSnapshot = structureSnapshotFixture();
  const oldShot = oldSnapshot.nodes.find((item) => item.id === SHOT_NODE_ID)!;
  const newShot: StructureNode = { ...oldShot, name: "开场推门·改名" };
  const newSnapshot: StructureSnapshot = {
    ...oldSnapshot,
    fingerprint: "e".repeat(64),
    nodes: oldSnapshot.nodes.map((item) => (item.id === SHOT_NODE_ID ? newShot : item)),
  };
  const impact: StructureImpact = {
    directNodes: [SHOT_NODE_ID],
    indirectNodes: [BOARD_ONE_ID, BOARD_TWO_ID],
    formalMaterials: [SHOT_REL],
    drafts: [],
    reviewFacts: ["桌面智能体/媒体审核.json"],
    needsRecheck: [],
    effectiveSettingDifferences: [],
    conflicts: [],
  };
  const base: PreparedStructurePreview = {
    id: PREVIEW_ID,
    oldSnapshot,
    newSnapshot,
    changes: [{ type: "rename", nodeId: SHOT_NODE_ID, before: oldShot, after: newShot }],
    impact,
    deletion: null,
    backupPaths: [SHOT_REL],
    confirmationScope: [SHOT_REL],
    requiresOwnerConfirmation: true,
    fingerprint: "d".repeat(64),
  };
  return { ...base, ...overrides };
}

/** 删除分镜时的删除清单：节点、材料、备份范围与「不自动重绑」的预期结果。 */
export function structureDeletionFixture(overrides: Partial<StructureDeletion> = {}): StructureDeletion {
  return {
    nodes: [BOARD_TWO_ID],
    directNodes: [BOARD_TWO_ID],
    indirectNodes: [],
    formalMaterials: [BOARD_TWO_REL],
    drafts: [],
    reviewFacts: [],
    needsRecheck: [{ nodeId: BOARD_TWO_ID, reason: "removed" }],
    backupPaths: [BOARD_TWO_REL, SHOT_REL],
    confirmationScope: [BOARD_TWO_REL, SHOT_REL],
    expectedResult: "所列节点退出当前内容树；关联草稿与既有审核、素材保留为历史，不自动重绑或复审。",
    ...overrides,
  };
}

/** 带删除清单的预览（删除分镜-02 后，镜头内仍保留分镜-01）。 */
export function structureDeletionPreviewFixture(overrides: Partial<PreparedStructurePreview> = {}): PreparedStructurePreview {
  const preview = structurePreviewFixture();
  const newSnapshot: StructureSnapshot = {
    ...preview.newSnapshot,
    nodes: preview.newSnapshot.nodes.filter((item) => item.id !== BOARD_TWO_ID),
  };
  return {
    ...preview,
    newSnapshot,
    changes: [{ type: "delete", nodeId: BOARD_TWO_ID, before: preview.oldSnapshot.nodes.find((item) => item.id === BOARD_TWO_ID) }],
    impact: {
      ...preview.impact,
      directNodes: [BOARD_TWO_ID],
      indirectNodes: [],
      formalMaterials: [BOARD_TWO_REL],
      needsRecheck: [{ nodeId: BOARD_TWO_ID, reason: "removed" }],
    },
    deletion: structureDeletionFixture(),
    backupPaths: [BOARD_TWO_REL, SHOT_REL],
    confirmationScope: [BOARD_TWO_REL],
    ...overrides,
  };
}

function receiptFiles(status: StructureReceipt["status"]): StructureReceipt["files"] {
  const file = { relPath: SHOT_REL, action: "update" as const, beforeSha256: "a".repeat(64), afterSha256: "b".repeat(64) };
  if (status === "partial") {
    return [
      { ...file, status: "written" },
      { relPath: BOARD_ONE_REL, action: "update", beforeSha256: "a".repeat(64), afterSha256: "b".repeat(64), status: "failed", reason: "写后文件校验不一致。" },
      { relPath: BOARD_TWO_REL, action: "update", beforeSha256: "a".repeat(64), afterSha256: "b".repeat(64), status: "skipped" },
    ];
  }
  if (status === "conflict") return [{ ...file, status: "pending" }];
  if (status === "write-failed" || status === "self-check-failed" || status === "backup-failed") {
    return [{ ...file, status: "failed", reason: status === "backup-failed" ? "备份校验失败。" : "写后文件校验不一致。" }];
  }
  return [{ ...file, status: "written" }];
}

/** 回执夹具：文件状态与 impact 随 status 变化；restore 由调用方显式覆盖。 */
export function structureReceiptFixture(
  status: StructureReceipt["status"] = "success",
  overrides: Partial<StructureReceipt> = {},
): StructureReceipt {
  const files = receiptFiles(status);
  const failed = status === "backup-failed" || status === "write-failed" || status === "self-check-failed";
  return {
    schemaVersion: 1,
    id: RECEIPT_ID,
    createdAt: "2026-10-28T09:00:00.000Z",
    updatedAt: "2026-10-28T09:00:05.000Z",
    fingerprint: "d".repeat(64),
    confirmationScope: files.map((item) => item.relPath).sort(),
    backupDirectory: BACKUP_DIRECTORY,
    status,
    files,
    ...(failed ? { error: files[0]?.reason ?? "写入未完成。" } : {}),
    impact: {
      affectedNodes: [SHOT_NODE_ID],
      needsRecheck: [],
      invalidatedDraftIds: [],
      shots: [],
    },
    ...overrides,
  };
}

/** 按备份恢复成功后的回执：原写入回执转为 rolled-back，restore 明细逐项可见。 */
export function restoredReceiptFixture(overrides: Partial<StructureReceipt> = {}): StructureReceipt {
  return structureReceiptFixture("rolled-back", {
    restore: {
      at: "2026-10-28T09:10:00.000Z",
      status: "success",
      files: [{ relPath: SHOT_REL, status: "restored" }],
    },
    ...overrides,
  });
}

/** 恢复撞上外部修改：保留原写入状态，restore 标记 conflict 供界面提示。 */
export function restoreConflictReceiptFixture(overrides: Partial<StructureReceipt> = {}): StructureReceipt {
  return structureReceiptFixture("success", {
    restore: {
      at: "2026-10-28T09:10:00.000Z",
      status: "conflict",
      files: [{ relPath: SHOT_REL, status: "skipped" }],
      error: "恢复前文件已被外部修改：03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    },
    ...overrides,
  });
}

/** 未确认草稿：默认一条改名操作，baseline 对齐快照指纹。 */
export function structureDraftFixture(
  operations: StructureOperation[] = [{ type: "rename", nodeId: SHOT_NODE_ID, name: "上次未写入的镜头名" }],
): { operations: StructureOperation[]; baselineFingerprint: string } {
  return { operations, baselineFingerprint: "f".repeat(64) };
}
