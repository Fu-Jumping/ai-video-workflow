// 轮 B UI 测试 —— 工作台共享夹具：镜头上下文、提案清单/详情/回执。
// 形状严格对齐服务合同（workbench-contracts.ts 转出口的类型），字段缺省即合法值。
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import { SUMMARY_FIXTURE } from "./helpers.js";
import { proposalChanges, proposalSelection } from "../../src/service/project/proposal-selection.js";
import type {
  ProposalDetail,
  ProposalSummaryItem,
  ProposalWriteResult,
  ShotContext,
} from "../../src/ui/lib/workbench-contracts.js";

/* ================= 镜头上下文 ================= */

export function shotContextFixture(overrides: Partial<ShotContext> = {}): ShotContext {
  return {
    shotId: "shot-001",
    scene: "场-001",
    description: "开场推门：主角推开工作室的门，阳光切进来。",
    storyboard: "分镜-01：近景，手持跟拍。\n分镜-02：特写，门缝的光变宽。",
    ...overrides,
  };
}

/* ================= 提案清单与详情 ================= */

export function proposalSummaryFixture(overrides: Partial<ProposalSummaryItem> = {}): ProposalSummaryItem {
  return {
    id: "prop-20261027-0001",
    status: "pending",
    version: 1,
    flags: [],
    createdAt: "2026-10-27T09:00:00.000Z",
    updatedAt: "2026-10-27T09:00:00.000Z",
    newGoal: "压缩开场节奏：镜头-001 目标时长由 10 秒压到 6 秒。",
    targetCount: 2,
    shotIds: ["shot-001"],
    ...overrides,
  };
}

/** 详情夹具：两个目标文件（一个带逐行 diff，一个带上下文行）；需求四分离齐全。 */
export function proposalDetailFixture(overrides: {
  record?: Partial<ProposalDetail["record"]>;
  targetDiffs?: ProposalDetail["targetDiffs"];
  versionCompare?: ProposalDetail["versionCompare"];
  selected?: boolean;
} = {}): ProposalDetail {
  const record = {
    id: "prop-20261027-0001",
    version: 1,
    status: "pending" as const,
    flags: [] as string[],
    // UI 打磨轮回炉 —— origin 对齐服务合同 ProposalOrigin（{userMessage, agentRestatement}）：
    // 原夹具写的 {message, createdAt} 与合同漂移，此前因转出口路径错误被 any 掩盖。
    origin: { userMessage: "开场有点慢，帮我把第一镜压紧凑一点。", agentRestatement: "压缩开场节奏：镜头-001 目标时长由 10 秒压到 6 秒。" },
    targets: [
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：6秒",
        reason: "开场节奏偏慢",
        baselineSha256: "a".repeat(64),
        confirmation: { confirmed: false, at: null },
      },
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：6秒\n- 开场节奏：压缩铺垫",
        reason: "同步分镜节奏",
        baselineSha256: "b".repeat(64),
        confirmation: { confirmed: false, at: null },
      },
    ],
    shotIds: ["shot-001"],
    requirements: {
      original: ["开场有点慢，帮我把第一镜压紧凑一点。"],
      newGoal: "镜头-001 目标时长由 10 秒压缩到 6 秒，保留推门意象。",
      candidateKeeps: ["保留推门意象与门缝光束的画面。"],
      conflicts: [{ description: "压到 6 秒可能截断关键帧 02 的动作节拍，是否接受？", needsDecision: true }],
    },
    discussion: [],
    writeResult: null,
    createdAt: "2026-10-27T09:00:00.000Z",
    updatedAt: "2026-10-27T09:00:00.000Z",
    ...overrides.record,
  };
  const targetDiffs =
    overrides.targetDiffs ??
    [
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        diffStatus: "ok" as const,
        added: 1,
        removed: 1,
        context: 1,
        entries: [
          { kind: "context" as const, text: "## 镜头 001", beforeLine: 1, afterLine: 1, count: 1 },
          { kind: "removed" as const, text: "- 目标时长：10秒", beforeLine: 5, count: 1 },
          { kind: "added" as const, text: "- 目标时长：6秒", afterLine: 5, count: 1 },
        ],
      },
      {
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        diffStatus: "ok" as const,
        added: 2,
        removed: 1,
        entries: [
          { kind: "removed" as const, text: "- 目标时长：10秒", beforeLine: 4, count: 1 },
          { kind: "added" as const, text: "- 目标时长：6秒", afterLine: 4, count: 1 },
          { kind: "added" as const, text: "- 开场节奏：压缩铺垫", afterLine: 5, count: 1 },
        ],
      },
    ];
  if (overrides.selected) record.targets = record.targets.map((target) => ({ ...target, confirmation: { confirmed: true, at: "2026-10-29T00:00:00Z" } }));
  const changes = proposalChanges(record);
  const detail: ProposalDetail = { record, targetDiffs, changes, selection: proposalSelection(record, changes), ...(overrides.versionCompare === undefined ? {} : { versionCompare: overrides.versionCompare }) };
  return detail;
}

/** 写入回执夹具（written 全绿 + content-tree 刷新摘要）。 */
export function writeResultFixture(overrides: Partial<ProposalWriteResult> = {}): ProposalWriteResult {
  return {
    at: "2026-10-27T09:30:00.000Z",
    mode: "content-tree",
    status: "written",
    files: [
      { relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", status: "written", preSha256: "a".repeat(64), postSha256: "c".repeat(64) },
      { relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", status: "written", preSha256: "b".repeat(64), postSha256: "d".repeat(64) },
    ],
    refresh: {
      assemble: { ok: true, changedFiles: ["03_分镜与镜头/00_镜头总表.md"], issues: 0, writeFailures: [] },
      verify: { ok: true, affectedShots: ["shot-001"], issues: [] },
    },
    rolledBack: null,
    ...overrides,
  };
}

/** 打开摘要（复用 helpers 的 SUMMARY_FIXTURE，树里有 shot-001/002/003）。 */
export function openSummaryFixture(): OpenProjectSummary {
  return SUMMARY_FIXTURE;
}
