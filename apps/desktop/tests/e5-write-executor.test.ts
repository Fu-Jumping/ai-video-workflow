// E5 写入执行器测试（真实夹具项目，零额度）：
// 1) 审批档全链：确认 → 写入 → 磁盘逐字节等于差异引擎产物、备份存在且等于原文、回执正确、迁已处理、
//    assemble 刷新 + 缩范围 verify 摘要；
// 2) 指纹冲突：apply 前外部改文件 → conflict、零覆盖、回 pending、write-conflict 标志；
// 3) 部分确认只写勾过的（未确认目标 skipped 且不动磁盘）；
// 4) 失败路径（伪造锚点漂移）：部分写入、failed 标志、回 pending、回执逐文件如实；rollback 清理已写部分；
// 5) rollback 全链：archived 撤回 + 哈希重验 + 重复撤回拒绝 + 写后漂移整体拒绝。
// 逐目标流水线口径（已拍板）：基线指纹不符整单停（冲突绝不覆盖）；锚点/写入失败中途停、已写保留。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildProposedContent } from "../src/service/project/diff-engine.js";
import { executeProposalWrite, isReadOnlySummarySheet, rollbackProposalWrite } from "../src/service/project/write-executor.js";
import {
  createFileProposalStore,
  proposalAttachmentRoot,
  proposalBackupManifestFileName,
  proposalBackupSubdirectory,
  type ProposalDraftInput,
  type ProposalRecord,
  type ProposalStore,
} from "../src/service/persist/proposal-store.js";
import { AVW_PROPOSALS_HANDLED_REL_DIR, AVW_PROPOSALS_PENDING_REL_DIR } from "../src/service/persist/avw-paths.js";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具 ---------------- */

const createdRoots: string[] = [];

afterEach(() => {
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function shotDocRel(shotNumber: string): string {
  return `03_分镜与镜头/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
}
function storyboardRel(shotNumber: string): string {
  return `03_分镜与镜头/场-001/镜头组-001/镜头-${shotNumber}/分镜-01.md`;
}
/** 分镜正文的锚点行（人工正文区；其内容会流入汇总层与执行文件，写入后 assemble 有实际刷新量）。 */
function storyboardAnchor(shotNumber: string): string {
  return `- 画面与动作：镜头 ${shotNumber} 的夹具动作描述。`;
}
function storyboardNewText(shotNumber: string): string {
  return `- 画面与动作：镜头 ${shotNumber} 的修订动作描述（E5 写入）。`;
}

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [`# 镜头 ${shotNumber}：E5 写入夹具镜头`, "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，手持跟拍。",
      storyboardAnchor(shotNumber),
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 的关键时刻描述。`,
      "",
      "```text",
      `Close-up shot: fixture keyframe ${shotNumber}, cinematic, photorealistic.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：夹具提示词，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

interface Fixture {
  projectRoot: string;
}

async function createTwoShotFixture(name: string): Promise<Fixture> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e5-executor-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShotDoc(projectRoot, "001");
  seedShotDoc(projectRoot, "002");
  await assembleContentTree(projectRoot, { skipBackup: true });
  return { projectRoot };
}

/* ---------------- 种提案与确认辅助 ---------------- */

interface TargetSpec {
  shotNumber: string;
  /** 覆盖锚点（伪造漂移：给一个文件里已不存在的文本；基线仍取磁盘现状）。 */
  oldText?: string;
}

interface SeedOptions {
  /** 提案目标文件种类：storyboard = 分镜正文（默认）；shotDoc = 镜头汇总（目标时长行）。 */
  kind?: "storyboard" | "shotDoc";
}

const FIXED_NOW = (): Date => new Date("2026-10-27T09:00:00Z");

async function seedProposal(
  projectRoot: string,
  specs: TargetSpec[],
  options: SeedOptions = {},
): Promise<ProposalRecord> {
  const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
  const kind = options.kind ?? "storyboard";
  const targets = specs.map((spec) => {
    const relPath = kind === "storyboard" ? storyboardRel(spec.shotNumber) : shotDocRel(spec.shotNumber);
    const oldText = kind === "storyboard" ? (spec.oldText ?? storyboardAnchor(spec.shotNumber)) : (spec.oldText ?? "- 目标时长：10秒");
    const newText = kind === "storyboard" ? storyboardNewText(spec.shotNumber) : "- 目标时长：6秒";
    return {
      relPath,
      anchor: { oldText },
      newText,
      reason: "E5 写入夹具修订",
      baselineSha256: sha256Of(readFileSync(path.join(projectRoot, relPath), "utf8")),
    };
  });
  const draft: ProposalDraftInput = {
    origin: { userMessage: "压缩开场", agentRestatement: "修订画面与动作" },
    targets,
    shotIds: specs.map((spec) => `shot-${spec.shotNumber}`),
    requirements: { original: ["开场拖"], newGoal: "10 秒内进入正题", candidateKeeps: [], conflicts: [] },
  };
  return store.save(draft);
}

/** 逐文件确认全部目标（模拟 confirm 端点语义，直接经 update 回填）。 */
async function confirmAll(store: ProposalStore, id: string): Promise<ProposalRecord> {
  return store.update(id, (rec) => ({
    ...rec,
    targets: rec.targets.map((target) => ({
      ...target,
      confirmation: { confirmed: true, at: "2026-10-27T09:01:00.000Z" },
    })),
  }));
}

/** 只确认 relPath 以给定镜头号结尾的目标。 */
async function confirmOnly(
  store: ProposalStore,
  id: string,
  relPath: string,
): Promise<ProposalRecord> {
  return store.update(id, (rec) => ({
    ...rec,
    targets: rec.targets.map((target) => ({
      ...target,
      confirmation:
        target.relPath === relPath
          ? { confirmed: true, at: "2026-10-27T09:01:00.000Z" }
          : { confirmed: false, at: null },
    })),
  }));
}

function executorOptions(projectRoot: string, store: ProposalStore) {
  return { projectRoot, store, now: FIXED_NOW };
}

/* ---------------- 用例 ---------------- */

describe("E5 写入执行器 · 审批档全链", () => {
  it("确认 → 写入：磁盘逐字节等于差异引擎产物、备份存在且等于原文、回执正确、迁已处理、附属目录随迁", async () => {
    const { projectRoot } = await createTwoShotFixture("full-chain");
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const record = await seedProposal(projectRoot, [{ shotNumber: "001" }, { shotNumber: "002" }]);

    // 期望产物在写入前算好（写后磁盘必须逐字节等于差异引擎产物）。
    const before001 = readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8");
    const before002 = readFileSync(path.join(projectRoot, storyboardRel("002")), "utf8");
    const expected001 = buildProposedContent(before001, storyboardAnchor("001"), storyboardNewText("001"));
    const expected002 = buildProposedContent(before002, storyboardAnchor("002"), storyboardNewText("002"));

    const confirmed = await confirmAll(store, record.id);
    const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
    expect(outcome.ok).toBe(true);
    if (outcome.ok === false) return;
    const after = outcome.record;

    // 磁盘逐字节断言。
    expect(readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8")).toBe(expected001);
    expect(readFileSync(path.join(projectRoot, storyboardRel("002")), "utf8")).toBe(expected002);

    // 回执：逐文件 written、前后哈希、备份路径。
    expect(after.status).toBe("archived");
    expect(after.flags).toContain("written");
    expect(after.writeResult?.status).toBe("written");
    expect(after.writeResult?.mode).toBe("content-tree");
    const files = after.writeResult?.files ?? [];
    expect(files.map((file) => file.relPath)).toEqual([storyboardRel("001"), storyboardRel("002")]);
    expect(files.every((file) => file.status === "written")).toBe(true);
    expect(files[0]?.preSha256).toBe(sha256Of(before001));
    expect(files[0]?.postSha256).toBe(sha256Of(expected001));
    expect(files[0]?.backupRelPath).toBe(`${proposalBackupSubdirectory}/${storyboardRel("001")}`);

    // 备份（Q8）：内容等于写前原文；manifest 有两条记录。
    const attachmentRoot = proposalAttachmentRoot(projectRoot, record.id, "archived");
    expect(readFileSync(path.join(attachmentRoot, files[0]?.backupRelPath ?? ""), "utf8")).toBe(before001);
    expect(readFileSync(path.join(attachmentRoot, files[1]?.backupRelPath ?? ""), "utf8")).toBe(before002);
    const manifest = JSON.parse(
      readFileSync(path.join(attachmentRoot, proposalBackupSubdirectory, proposalBackupManifestFileName), "utf8"),
    ) as { entries: Array<{ relPath: string; preSha256: string }> };
    expect(manifest.entries).toHaveLength(2);
    expect(manifest.entries[0]?.preSha256).toBe(sha256Of(before001));

    // 提案文件与附属目录都迁到 已处理/。
    expect(existsSync(path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, `${record.id}.proposal.json`))).toBe(false);
    expect(existsSync(path.join(projectRoot, AVW_PROPOSALS_HANDLED_REL_DIR, `${record.id}.proposal.json`))).toBe(true);
    expect(existsSync(proposalAttachmentRoot(projectRoot, record.id, "archived"))).toBe(true);
    expect(existsSync(proposalAttachmentRoot(projectRoot, record.id, "pending"))).toBe(false);

    // content-tree 刷新摘要：assemble 有实际刷新量（分镜正文流入执行文件），缩范围 verify 干净。
    expect(after.writeResult?.refresh?.assemble.ok).toBe(true);
    expect(after.writeResult?.refresh?.assemble.changedFiles.length).toBeGreaterThan(0);
    expect(after.writeResult?.refresh?.verify.ok).toBe(true);
    expect(after.writeResult?.refresh?.verify.affectedShots).toEqual(["shot-001", "shot-002"]);
  });
});

describe("E5 写入执行器 · 指纹冲突", () => {
  it("apply 前外部改文件 → conflict、零覆盖、回 pending、write-conflict 标志", async () => {
    const { projectRoot } = await createTwoShotFixture("conflict");
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const record = await seedProposal(projectRoot, [{ shotNumber: "001" }]);

    const original = readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8");
    const external = original.replace(storyboardAnchor("001"), "- 画面与动作：外部改动（不是提案产物）。");
    writeFileSync(path.join(projectRoot, storyboardRel("001")), external, "utf8");

    const confirmed = await confirmAll(store, record.id);
    const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
    expect(outcome.ok).toBe(false);
    if (outcome.ok === true) return;
    expect(outcome.code).toBe("baseline-conflict");
    expect(outcome.record.status).toBe("pending");
    expect(outcome.record.flags).toContain("write-conflict");
    expect(outcome.record.writeResult?.status).toBe("conflict");
    expect(outcome.record.writeResult?.files[0]).toMatchObject({ relPath: storyboardRel("001"), status: "conflict" });
    expect(outcome.record.writeResult?.files[0]?.reason).toContain("基线指纹不符");

    // 零覆盖：外部改动原样保留；提案文件仍在待确认。
    expect(readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8")).toBe(external);
    expect(existsSync(path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, `${record.id}.proposal.json`))).toBe(true);
  });
});

describe("E5 写入执行器 · 部分确认", () => {
  it("只写勾过的目标：未确认目标 skipped 且磁盘不动", async () => {
    const { projectRoot } = await createTwoShotFixture("partial");
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const record = await seedProposal(projectRoot, [{ shotNumber: "001" }, { shotNumber: "002" }]);
    const before002 = readFileSync(path.join(projectRoot, storyboardRel("002")), "utf8");

    const confirmed = await confirmOnly(store, record.id, storyboardRel("001"));
    const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
    expect(outcome.ok).toBe(true);
    if (outcome.ok === false) return;
    const files = outcome.record.writeResult?.files ?? [];
    expect(files[0]).toMatchObject({ relPath: storyboardRel("001"), status: "written" });
    expect(files[1]).toMatchObject({ relPath: storyboardRel("002"), status: "skipped" });
    expect(files[1]?.reason).toContain("未确认");
    expect(readFileSync(path.join(projectRoot, storyboardRel("002")), "utf8")).toBe(before002);
    expect(outcome.record.status).toBe("archived");
  });
});

describe("E5 写入执行器 · 失败路径（人为制造锚点漂移）", () => {
  it("部分写入、failed 标志、回执逐文件如实；rollback 清理已写部分且哈希重验", async () => {
    const { projectRoot } = await createTwoShotFixture("anchor-drift");
    // 外部把 002 的锚点行改走，再种提案（基线取漂移后磁盘 → 基线过、锚点不中）。
    const doc002 = path.join(projectRoot, storyboardRel("002"));
    writeFileSync(
      doc002,
      readFileSync(doc002, "utf8").replace(storyboardAnchor("002"), "- 画面与动作：被外部改走的描述。"),
      "utf8",
    );
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const record = await seedProposal(projectRoot, [
      { shotNumber: "001" },
      { shotNumber: "002", oldText: storyboardAnchor("002") },
    ]);
    const before001 = readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8");

    const confirmed = await confirmAll(store, record.id);
    const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
    expect(outcome.ok).toBe(false);
    if (outcome.ok === true) return;
    expect(outcome.code).toBe("write-failed");
    expect(outcome.record.status).toBe("pending");
    expect(outcome.record.flags).toContain("write-failed");
    expect(outcome.record.writeResult?.status).toBe("failed");
    const files = outcome.record.writeResult?.files ?? [];
    expect(files[0]).toMatchObject({ relPath: storyboardRel("001"), status: "written" });
    expect(files[1]?.status).toBe("failed");
    expect(files[1]?.reason).toContain("anchor_not_found");

    // 部分写入如实：001 已写、002 未动；提案文件回到待确认。
    expect(readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8")).not.toBe(before001);
    expect(readFileSync(doc002, "utf8")).toContain("被外部改走的描述");
    expect(existsSync(path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, `${record.id}.proposal.json`))).toBe(true);

    // rollback 清理已写部分（pending 侧有备份即可撤）：001 恢复原样且哈希重验。
    const rolled = await rollbackProposalWrite(executorOptions(projectRoot, store), outcome.record);
    expect(rolled.ok).toBe(true);
    if (rolled.ok === false) return;
    expect(readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8")).toBe(before001);
    expect(rolled.record.status).toBe("pending");
    expect(rolled.record.flags).toContain("rolled-back");
    expect(rolled.record.writeResult?.rolledBack).toMatchObject({
      files: [storyboardRel("001")],
      verified: true,
    });
  });
});

describe("E5 写入执行器 · 撤回全链（archived）", () => {
  it("撤回恢复原样且哈希重验；重复撤回拒绝；写后漂移整体拒绝且不覆盖", async () => {
    const { projectRoot } = await createTwoShotFixture("rollback");
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const record = await seedProposal(projectRoot, [{ shotNumber: "001" }]);
    const before001 = readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8");

    const confirmed = await confirmAll(store, record.id);
    const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
    expect(outcome.ok).toBe(true);
    if (outcome.ok === false) return;
    expect(readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8")).not.toBe(before001);

    // 撤回：按备份回写 + 哈希重验；撤回事实入归档（状态保持 archived）。
    const rolled = await rollbackProposalWrite(executorOptions(projectRoot, store), outcome.record);
    expect(rolled.ok).toBe(true);
    if (rolled.ok === false) return;
    expect(rolled.record.status).toBe("archived");
    expect(rolled.record.flags).toContain("rolled-back");
    expect(rolled.record.writeResult?.rolledBack).toMatchObject({
      files: [storyboardRel("001")],
      verified: true,
    });
    const restored = readFileSync(path.join(projectRoot, storyboardRel("001")), "utf8");
    expect(restored).toBe(before001);
    expect(sha256Of(restored)).toBe(record.targets[0]?.baselineSha256);

    // 重复撤回：结构化拒绝。
    const again = await rollbackProposalWrite(executorOptions(projectRoot, store), rolled.record);
    expect(again.ok).toBe(false);
    if (again.ok === true) return;
    expect(again.code).toBe("already-rolled-back");

    // 写后漂移：第二条提案写入后文件又被外部改走 → 撤回整体拒绝、不覆盖。
    const record2 = await seedProposal(projectRoot, [{ shotNumber: "002" }]);
    expect(record2.id).not.toBe(record.id);
    const confirmed2 = await confirmAll(store, record2.id);
    const outcome2 = await executeProposalWrite(executorOptions(projectRoot, store), confirmed2);
    expect(outcome2.ok).toBe(true);
    if (outcome2.ok === false) return;
    const doc002 = path.join(projectRoot, storyboardRel("002"));
    const external = readFileSync(doc002, "utf8").replace(storyboardNewText("002"), "- 画面与动作：写入后又被外部改走。");
    writeFileSync(doc002, external, "utf8");
    const drifted = await rollbackProposalWrite(executorOptions(projectRoot, store), outcome2.record);
    expect(drifted.ok).toBe(false);
    if (drifted.ok === true) return;
    expect(drifted.code).toBe("rollback-drift");
    expect(drifted.message).toContain(storyboardRel("002"));
    expect(readFileSync(doc002, "utf8")).toBe(external);
  });
});

describe("E5 写入执行器 · D64 只读总表/发片总单拦截", () => {
  it("isReadOnlySummarySheet 与 executeProposalWrite 拒绝直接写入 00_设定总表 / 00_图片发片提示词总单 / 00_视频发片提示词总单", async () => {
    const { projectRoot } = await createTwoShotFixture("readonly-sheet");
    const store = createFileProposalStore(projectRoot, { now: FIXED_NOW });
    const readonlySheets = [
      "02_世界设定/00_设定总表.md",
      "04_关键帧生成/00_图片发片提示词总单.md",
      "05_视频生成/00_视频发片提示词总单.md",
    ];
    expect(isReadOnlySummarySheet(storyboardRel("001"))).toBe(false);
    expect(isReadOnlySummarySheet("02_世界设定/角色/林昼/00_林昼.md")).toBe(false);

    for (const relPath of readonlySheets) {
      expect(isReadOnlySummarySheet(relPath)).toBe(true);
      const absPath = path.join(projectRoot, relPath);
      const original = readFileSync(absPath, "utf8");
      const firstLine = original.split("\n")[0] ?? "# 总表";
      const record = await store.save({
        origin: { userMessage: "尝试改只读总单", agentRestatement: "尝试改只读总单" },
        targets: [
          {
            relPath,
            anchor: { oldText: firstLine },
            newText: `${firstLine}（篡改）`,
            reason: "D64 只读总单回归验证",
            baselineSha256: sha256Of(original),
          },
        ],
        shotIds: [],
        requirements: { original: [], newGoal: "测试拦截", candidateKeeps: [], conflicts: [] },
      });
      const confirmed = await confirmAll(store, record.id);
      const outcome = await executeProposalWrite(executorOptions(projectRoot, store), confirmed);
      expect(outcome.ok).toBe(false);
      if (outcome.ok === true) return;
      expect(outcome.code).toBe("readonly-summary-sheet");
      expect(readFileSync(absPath, "utf8")).toBe(original);
    }
  });
});
