import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

import { findExternalPathLeaksInDocumentContent } from "../src/service/project/external-path-leak.js";
import {
  readFailureStreak,
  recordGenerationFailure,
  recordGenerationSuccess,
  unlockFailureStreak,
} from "../src/service/project/failure-streak.js";
import {
  DirectEditSnapshotError,
  listDirectEditSnapshots,
  rollbackDirectEditSnapshot,
  saveDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { buildEnclosingSpanFromEdits, sha256Of } from "../src/service/project/diff-engine.js";
import { proposalChanges } from "../src/service/project/proposal-selection.js";
import { executeProposalWrite, isReadOnlySummarySheet, rollbackProposalWrite } from "../src/service/project/write-executor.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `avw-b2a-${prefix}-`));
  createdDirs.push(dir);
  return dir;
}

const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  fetchSpy = createFetchSpy();
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

describe("B2-A Slice 1 · D-469 同镜连败锁与只读查询", () => {
  it("剥离 401/429/local-save-failed；真失败连续 2 次锁死，仅合法触发器可解锁", async () => {
    const projectRoot = makeTempDir("streak");

    const skipped401 = await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "401",
      httpStatus: 401,
      summary: "鉴权失败",
    });
    expect(skipped401.counted).toBe(false);

    const skipped429 = await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "rate_limit",
      httpStatus: 429,
      summary: "限流",
    });
    expect(skipped429.counted).toBe(false);

    await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "content-mismatch",
      summary: "人物服饰跑偏",
    });
    let state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(false);

    await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "composition-broken",
      summary: "构图崩坏",
    });
    state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(true);
    expect(state.targets[0]?.count).toBe(2);

    await unlockFailureStreak({ projectRoot, shotId: "shot-001", trigger: "user-changed-direction" });
    state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(false);
    expect(state.targets[0]?.count).toBe(0);
    expect(state.targets[0]?.lastResetTrigger).toBe("user-changed-direction");

    await recordGenerationFailure({ projectRoot, shotId: "shot-001", modality: "video", errorCode: "timeout", summary: "超时" });
    await recordGenerationSuccess({ projectRoot, shotId: "shot-001", modality: "video" });
    expect((await readFailureStreak(projectRoot, { shotId: "shot-001", modality: "video" })).targets[0]?.count).toBe(0);
  });
});

describe("B2-A Slice 1 · 直写快照、多处合并、create/stale/手工润色保护", () => {
  it("直写快照支持跨重开一键撤回（还原改文件、删除新建文件、冲突拒覆）", async () => {
    const projectRoot = makeTempDir("de-snap");
    const existingRel = "03_分镜与镜头/场-001/00_场总览.md";
    const createdRel = "03_分镜与镜头/场-001/新增补充.md";
    mkdirSync(path.join(projectRoot, "03_分镜与镜头", "场-001"), { recursive: true });
    writeFileSync(path.join(projectRoot, existingRel), "原文 A\n", "utf8");
    writeFileSync(path.join(projectRoot, createdRel), "新建内容\n", "utf8");
    writeFileSync(path.join(projectRoot, existingRel), "直写改后 B\n", "utf8");

    const snap = await saveDirectEditSnapshot({
      projectRoot,
      conversationId: "conv-1",
      turnId: "turn-1",
      title: "微调场总览",
      summary: "更新了一处说明并新增补充",
      targets: [
        {
          relPath: existingRel,
          existedBefore: true,
          sha256Before: sha256Of("原文 A\n"),
          contentBefore: "原文 A\n",
          sha256After: sha256Of("直写改后 B\n"),
          contentAfter: "直写改后 B\n",
        },
        {
          relPath: createdRel,
          existedBefore: false,
          sha256Before: null,
          contentBefore: null,
          sha256After: sha256Of("新建内容\n"),
          contentAfter: "新建内容\n",
        },
      ],
    });

    const list = await listDirectEditSnapshots(projectRoot, "conv-1");
    expect(list).toHaveLength(1);
    const rolled = await rollbackDirectEditSnapshot({ projectRoot, directEditId: snap.directEditId });
    expect(rolled.restoredFiles).toEqual([
      { relPath: existingRel, action: "restored" },
      { relPath: createdRel, action: "removed" },
    ]);
    expect(readFileSync(path.join(projectRoot, existingRel), "utf8")).toBe("原文 A\n");
    expect(existsSync(path.join(projectRoot, createdRel))).toBe(false);
    await expect(
      rollbackDirectEditSnapshot({ projectRoot, directEditId: snap.directEditId }),
    ).rejects.toThrow(DirectEditSnapshotError);
  });

  it("支持同文件多处 edits 合成、句子级细选、Step 4/5 手工润色锁定与过期提案标 stale", async () => {
    const tempParent = makeTempDir("prop-adv");
    const projectRoot = await createProject({
      targetRoot: tempParent,
      projectName: "测试片",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001：雨夜\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：5秒\n", "utf8");
    const sbPath = path.join(shotDir, "分镜-01.md");
    const sbContent = [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景跟拍。",
      "- 画面与动作：主角撑黑伞走过长街。雨点打在青石板上。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：撑伞回头。",
      "",
      "```text",
      "A character in black umbrella",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "慢推近景镜头。",
      "```",
      "",
    ].join("\n");
    writeFileSync(sbPath, sbContent, "utf8");
    await assembleContentTree(projectRoot);

    // 验证 D64 只读总表/发片总单识别（单帧/单镜 .md 已取消，总单禁止提案直改）
    const imgRel = "04_关键帧生成/00_图片发片提示词总单.md";
    const vidRel = "05_视频生成/00_视频发片提示词总单.md";
    const setRel = "02_世界设定/00_设定总表.md";
    const imgAbs = path.join(projectRoot, imgRel);
    const derivedImg = readFileSync(imgAbs, "utf8");
    expect(isReadOnlySummarySheet(imgRel)).toBe(true);
    expect(isReadOnlySummarySheet(vidRel)).toBe(true);
    expect(isReadOnlySummarySheet(setRel)).toBe(true);
    expect(isReadOnlySummarySheet("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBe(false);
    expect(isReadOnlySummarySheet("02_世界设定/角色/林栖/00_林栖.md")).toBe(false);

    // 验证同文件多处 edits 合成与句子级细选
    const span = buildEnclosingSpanFromEdits(
      sbContent,
      [
        { oldText: "- 景别与视角：近景跟拍。", newText: "- 景别与视角：特写推镜。" },
        { oldText: "雨点打在青石板上。", newText: "霓虹倒映在积水里。" },
      ],
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
    );
    expect(span.ok).toBe(true);
    if (!span.ok) return;

    const store = createFileProposalStore(projectRoot);
    const prop1 = await store.save({
      title: "调整景别与氛围",
      impactLevel: 1,
      origin: { userMessage: "改特写并添霓虹", agentRestatement: "将分镜01调整为特写并补充霓虹倒影" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          anchor: { oldText: span.anchorOldText },
          edits: [
            { oldText: "- 景别与视角：近景跟拍。", newText: "- 景别与视角：特写推镜。" },
            { oldText: "雨点打在青石板上。", newText: "霓虹倒映在积水里。" },
          ],
          newText: span.newText,
          reason: "强化夜色氛围",
          baselineSha256: sha256Of(sbContent),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["改特写"], newGoal: "调整分镜 01 景别与夜色细节", candidateKeeps: [], conflicts: [] },
    });
    const prop2 = await store.save({
      title: "同文件备选方案",
      impactLevel: 1,
      origin: { userMessage: "备选", agentRestatement: "同文件另一改法" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          anchor: { oldText: "- 景别与视角：近景跟拍。" },
          newText: "- 景别与视角：全景俯拍。",
          reason: "备选构图",
          baselineSha256: sha256Of(sbContent),
        },
      ],
      requirements: { original: ["备选"], newGoal: "改全景", candidateKeeps: [], conflicts: [] },
    });

    const changes = proposalChanges(prop1);
    expect(changes).toHaveLength(2);

    // 验证 auto: true 试图覆盖只读发片提示词总单被安全拦截
    const lockedProposal = await store.save({
      origin: { userMessage: "覆盖生图总单", agentRestatement: "直接覆盖只读总单" },
      targets: [
        {
          relPath: imgRel,
          anchor: { oldText: "A character in black umbrella" },
          newText: "被自动覆写",
          reason: "测试只读保护",
          baselineSha256: sha256Of(derivedImg),
        },
      ],
      requirements: { original: ["覆盖"], newGoal: "测试只读总单拦截", candidateKeeps: [], conflicts: [] },
    });
    const blockedRes = await executeProposalWrite({ projectRoot, store }, lockedProposal, { auto: true });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.code).toBe("readonly-summary-sheet");
    }
    expect(readFileSync(imgAbs, "utf8")).toBe(derivedImg);

    // 应用 prop1 后，同文件 prop2 自动标为 stale
    const written = await executeProposalWrite({ projectRoot, store }, prop1, { auto: true });
    expect(written.ok).toBe(true);
    const staleProp2 = await store.get(prop2.id);
    expect(staleProp2?.status).toBe("stale");
    expect(staleProp2?.flags).toContain("stale");

    // 撤回 prop1
    if (written.ok) {
      const rb = await rollbackProposalWrite({ projectRoot, store }, written.record);
      expect(rb.ok).toBe(true);
      expect(readFileSync(sbPath, "utf8")).toBe(sbContent);
    }
  });
});

describe("B2-A 审计回归 · 安全边界与正文盘符防泄露", () => {
  it("阻断只读总单自动覆盖，并阻断把项目外磁盘路径写入正式 .md 文档", async () => {
    const tempParent = makeTempDir("b2a-audit-sec");
    const projectRoot = await createProject({
      targetRoot: tempParent,
      projectName: "安全回归片",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：5秒\n", "utf8");
    const sbPath = path.join(shotDir, "分镜-01.md");
    const sbBefore = "# 分镜-01\n\n## 二、本段关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：开镜。\n\n```text\nframe one\n```\n";
    writeFileSync(sbPath, sbBefore, "utf8");
    await assembleContentTree(projectRoot);
    const derivedRel = "04_关键帧生成/00_图片发片提示词总单.md";
    const derivedAbs = path.join(projectRoot, derivedRel);
    const derivedBefore = readFileSync(derivedAbs, "utf8");

    const store = createFileProposalStore(projectRoot);
    const lockProposal = await store.save({
      title: "覆盖只读发片总单",
      origin: { userMessage: "改衍生总单", agentRestatement: "尝试改只读总单" },
      targets: [
        {
          relPath: derivedRel,
          anchor: { oldText: "frame one" },
          newText: "被覆写",
          reason: "测试只读保护",
          baselineSha256: sha256Of(derivedBefore),
        },
      ],
      requirements: { original: ["改"], newGoal: "覆盖", candidateKeeps: [], conflicts: [] },
    });
    const lockRes = await executeProposalWrite({ projectRoot, store }, lockProposal, { auto: true });
    expect(lockRes).toMatchObject({ ok: false, code: "readonly-summary-sheet" });
    expect(readFileSync(derivedAbs, "utf8")).toBe(derivedBefore);

    // 2. 禁止外部盘符或 Unix 家目录路径写入正式 .md 文档（搬家保护）
    const extPosixExample = ["", "Users", "example", "Documents", "剧本参考.md"].join("/");
    expect(findExternalPathLeaksInDocumentContent(`参考来源：${extPosixExample}`, projectRoot)).toEqual([extPosixExample]);

    const leakProposal = await store.save({
      title: "尝试写入项目外绝对路径",
      origin: { userMessage: "写入外部路径", agentRestatement: "尝试写入绝对路径" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          anchor: { oldText: "- 关键时刻：开镜。" },
          newText: `- 关键时刻：参考 ${extPosixExample}`,
          reason: "测试盘符防泄露",
          baselineSha256: sha256Of(sbBefore),
        },
      ],
      requirements: { original: ["改"], newGoal: "测试外部路径拦截", candidateKeeps: [], conflicts: [] },
    });
    const leakRes = await executeProposalWrite({ projectRoot, store }, leakProposal, { auto: true });
    expect(leakRes).toMatchObject({ ok: false, code: "external-path-in-document" });
    expect(readFileSync(sbPath, "utf8")).toBe(sbBefore);
  });
});
