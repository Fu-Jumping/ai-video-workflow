// Overnight audit F2e regression tests: review-peek-rebase, proposal-store, diff-engine,
// proposal-projection, and proposal-selection (offline fixtures only, zero network/credits).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { initOrReadReviewBaseline } from "cranefilm/lib/review-queue";

import {
  AVW_PROPOSALS_HANDLED_REL_DIR,
  AVW_PROPOSALS_PENDING_REL_DIR,
} from "../src/service/persist/avw-paths.js";
import { renderProposal } from "../src/service/persist/proposal-projection.js";
import {
  createFileProposalStore,
  markPendingProposalsStaleForFiles,
  proposalFileName,
  proposalRecordSchema,
  type ProposalRecord,
} from "../src/service/persist/proposal-store.js";
import { buildEnclosingSpanFromEdits, sha256Of } from "../src/service/project/diff-engine.js";
import { validateProposalApply } from "../src/service/project/proposal-selection.js";
import { peekReviewTarget, rebaseProposal } from "../src/service/project/review-peek-rebase.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const FIXED_NOW = new Date("2026-12-24T10:00:00+08:00");
const fixtures: HealthCheckFixture[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()!.cleanup();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function openFixtureSession(name: string) {
  const fixture = await createHealthCheckFixture(name);
  fixtures.push(fixture);
  const session = createProjectSession();
  const opened = await session.openProject(fixture.projectRoot);
  expect(opened.ok).toBe(true);
  return { fixture, session };
}

function makeBaseProposalRecord(overrides?: Partial<ProposalRecord>): ProposalRecord {
  const iso = FIXED_NOW.toISOString();
  return {
    id: "prop-20261224-0001",
    version: 1,
    status: "pending",
    flags: [],
    origin: { userMessage: "调整文稿", agentRestatement: "调整目标文稿" },
    targets: [
      {
        relPath: "01_概念策划/A.md",
        anchor: { oldText: "旧文" },
        newText: "新文",
        reason: "修正措辞",
        baselineSha256: sha256Of("旧文"),
        confirmation: { confirmed: false, at: null },
      },
    ],
    requirements: {
      original: ["调整文稿"],
      newGoal: "完成修订",
      candidateKeeps: [],
      conflicts: [],
    },
    discussion: [],
    writeResult: null,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  };
}

async function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: "file" | "dir" | "junction",
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

describe("F2e overnight audit · review, diff & persist fixes", () => {
  it("D10b_svc_review_persist-01: unapplied edit is reanchored even when newText exists elsewhere", async () => {
    const { fixture, session } = await openFixtureSession("f2e-01");
    const relPath = "01_概念策划/颜色.md";
    const absPath = path.join(fixture.projectRoot, relPath);
    const initial = "颜色：红\n";
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, initial, "utf8");

    const store = createFileProposalStore(fixture.projectRoot, { now: () => FIXED_NOW });
    const prop = await store.save({
      origin: { userMessage: "把红改成蓝", agentRestatement: "修改颜色为蓝" },
      targets: [
        {
          relPath,
          anchor: { oldText: "红" },
          newText: "蓝",
          reason: "调整设定",
          baselineSha256: sha256Of(initial),
        },
      ],
      requirements: { original: ["改颜色"], newGoal: "把红改为蓝", candidateKeeps: [], conflicts: [] },
    });

    // Append unrelated line containing newText ("蓝")
    writeFileSync(absPath, "颜色：红\n天空：很蓝\n", "utf8");

    const rebased = await rebaseProposal(session, prop.id);
    expect(rebased.ok).toBe(true);
    if (rebased.ok) {
      expect(rebased.data.rebasedStatus).toBe("clean");
      expect(rebased.data.targets[0]?.status).toBe("reanchored");
    }
    const updated = await store.get(prop.id);
    expect(updated?.targets[0]?.anchor.oldText).toBe("红");
    expect(updated?.targets[0]?.newText).toBe("蓝");

    // Duplicate oldText + unique newText must NOT report already-applied
    const dupProp = await store.save({
      origin: { userMessage: "把红改成蓝", agentRestatement: "修改颜色为蓝" },
      targets: [
        {
          relPath,
          anchor: { oldText: "红" },
          newText: "蓝",
          reason: "调整设定",
          baselineSha256: sha256Of(initial),
        },
      ],
      requirements: { original: ["改颜色"], newGoal: "把红改为蓝", candidateKeeps: [], conflicts: [] },
    });
    writeFileSync(absPath, "甲：红\n乙：红\n天空：很蓝\n", "utf8");
    const dupRebased = await rebaseProposal(session, dupProp.id);
    expect(dupRebased.ok).toBe(true);
    if (dupRebased.ok) {
      expect(dupRebased.data.targets[0]?.status).toBe("manual-conflict");
    }

    // Genuine already-applied (oldText absent, newText unique) still reports already-applied
    writeFileSync(absPath, "颜色：蓝\n", "utf8");
    const appliedRebased = await rebaseProposal(session, prop.id);
    expect(appliedRebased.ok).toBe(true);
    if (appliedRebased.ok) {
      expect(appliedRebased.data.targets[0]?.status).toBe("already-applied");
    }
  });

  it("D10b_svc_review_persist-02: partial rebase preserves conflict state and matches Windows case", async () => {
    const { fixture, session } = await openFixtureSession("f2e-02");
    const relA = "01_概念策划/A.md";
    const relB = "01_概念策划/B.md";
    const absA = path.join(fixture.projectRoot, relA);
    const absB = path.join(fixture.projectRoot, relB);
    writeFileSync(absA, "A旧文\n", "utf8");
    writeFileSync(absB, "B旧文\n", "utf8");

    const store = createFileProposalStore(fixture.projectRoot, { now: () => FIXED_NOW });
    const prop = await store.save({
      origin: { userMessage: "改AB", agentRestatement: "修改A与B" },
      targets: [
        {
          relPath: relA,
          anchor: { oldText: "A旧文" },
          newText: "A新文",
          reason: "修订A",
          baselineSha256: sha256Of("A旧文\n"),
        },
        {
          relPath: relB,
          anchor: { oldText: "B旧文" },
          newText: "B新文",
          reason: "修订B",
          baselineSha256: sha256Of("B旧文\n"),
        },
      ],
      requirements: { original: ["改AB"], newGoal: "修改A与B", candidateKeeps: [], conflicts: [] },
    });

    await store.update(prop.id, (rec) => ({
      ...rec,
      writeResult: {
        at: FIXED_NOW.toISOString(),
        mode: "content-tree",
        status: "conflict",
        files: [
          { relPath: relA, status: "skipped", reason: "已阻断：其他目标存在基线冲突" },
          { relPath: relB, status: "conflict", reason: "基线已漂移" },
        ],
      },
    }));

    // Drift B.md while keeping A.md clean
    writeFileSync(absB, "B已被外部修改\n", "utf8");

    const partial = await rebaseProposal(session, prop.id, { targetRelPath: relA });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.data.rebasedStatus).not.toBe("clean");
      expect(partial.data.version).toBe(1);
    }
    const afterCleanPartial = await store.get(prop.id);
    expect(afterCleanPartial?.writeResult?.status).toBe("conflict");
    expect(afterCleanPartial?.version).toBe(1);

    // Case-insensitive and ./ normalized targetRelPath matching
    const filterPath = process.platform === "win32" ? "./01_概念策划/a.md" : "./01_概念策划/A.md";
    const partialVariant = await rebaseProposal(session, prop.id, { targetRelPath: filterPath });
    expect(partialVariant.ok).toBe(true);
    if (partialVariant.ok) {
      expect(partialVariant.data.targets.map((t) => t.relPath)).toEqual([relA]);
      expect(partialVariant.data.rebasedStatus).not.toBe("clean");
    }

    // Even when A.md itself reanchors cleanly, skipped conflicted B.md keeps proposal non-clean
    writeFileSync(absA, "A旧文\n无关新增行\n", "utf8");
    const partialReanchor = await rebaseProposal(session, prop.id, { targetRelPath: filterPath });
    expect(partialReanchor.ok).toBe(true);
    if (partialReanchor.ok) {
      expect(partialReanchor.data.rebasedStatus).toBe("partial-conflict");
      expect(partialReanchor.data.resolvedCount).toBe(1);
    }
    const afterReanchor = await store.get(prop.id);
    expect(afterReanchor?.writeResult?.status).toBe("conflict");
  });

  it("D10b_svc_review_persist-03: markPendingProposalsStaleForFiles skips applying records and normalizes paths", async () => {
    const projectRoot = makeTempDir("f2e-03-");
    const store = createFileProposalStore(projectRoot, { now: () => FIXED_NOW });
    const draft = {
      origin: { userMessage: "改A", agentRestatement: "修改A" },
      targets: [
        {
          relPath: "01_概念策划/A.md",
          anchor: { oldText: "旧" },
          newText: "新",
          reason: "修订",
          baselineSha256: sha256Of("旧"),
        },
      ],
      requirements: { original: ["改A"], newGoal: "修改A", candidateKeeps: [], conflicts: [] },
    };
    const p1 = await store.save(draft);
    const p2 = await store.save(draft);
    await store.transition(p1.id, "applying");

    const touched = process.platform === "win32" ? ".\\01_概念策划\\a.md" : "./01_概念策划\\A.md";
    const marked = await markPendingProposalsStaleForFiles(store, [touched], "updated");
    expect(marked).toEqual([p2.id]);

    const r1 = await store.get(p1.id);
    expect(r1?.status).toBe("applying");
    expect(r1?.staleReason).toBeUndefined();

    const r2 = await store.get(p2.id);
    expect(r2?.status).toBe("stale");
    expect(r2?.staleReason).toBe("updated");
  });

  it("D10b_svc_review_persist-04: buildEnclosingSpanFromEdits and rebase reject spans crossing auto blocks", async () => {
    const autoDoc = [
      "# 镜头摘要",
      "",
      "前段旧文",
      "",
      "<!-- avw:auto:start name=summary -->",
      "自动生成内容",
      "<!-- avw:auto:end name=summary -->",
      "",
      "后段旧文",
      "",
    ].join("\n");
    const relPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const edits = [
      { oldText: "前段旧文", newText: "前段新文" },
      { oldText: "后段旧文", newText: "后段新文" },
    ];
    const autoSpan = buildEnclosingSpanFromEdits(autoDoc, edits, relPath);
    expect(autoSpan.ok).toBe(false);
    if (!autoSpan.ok) {
      expect(autoSpan.issue.code).toBe("anchor_in_auto_block");
    }

    const manualDoc = [
      "前段旧文",
      "<!-- avw:manual:start name=note -->",
      "人工内容",
      "<!-- avw:manual:end name=note -->",
      "后段旧文",
    ].join("\n");
    const manualSpan = buildEnclosingSpanFromEdits(manualDoc, edits, relPath);
    expect(manualSpan.ok).toBe(false);
    if (!manualSpan.ok) {
      expect(manualSpan.issue.code).toBe("new_text_in_auto_block");
    }

    const { fixture, session } = await openFixtureSession("f2e-04");
    const absPath = path.join(fixture.projectRoot, relPath);
    writeFileSync(absPath, autoDoc, "utf8");
    const store = createFileProposalStore(fixture.projectRoot, { now: () => FIXED_NOW });
    const oldSpan = autoDoc.slice(autoDoc.indexOf("前段旧文"), autoDoc.indexOf("后段旧文") + "后段旧文".length);
    const newSpan = oldSpan.replace("前段旧文", "前段新文").replace("后段旧文", "后段新文");
    const prop = await store.save({
      origin: { userMessage: "改前后两段", agentRestatement: "修改前后两段" },
      targets: [
        {
          relPath,
          anchor: { oldText: oldSpan },
          edits,
          newText: newSpan,
          reason: "同步修改",
          baselineSha256: sha256Of(autoDoc),
        },
      ],
      requirements: { original: ["改前后两段"], newGoal: "同步修改", candidateKeeps: [], conflicts: [] },
    });

    writeFileSync(absPath, `${autoDoc}\n末尾备注\n`, "utf8");
    const rebased = await rebaseProposal(session, prop.id);
    expect(rebased.ok).toBe(true);
    if (rebased.ok) {
      expect(rebased.data.targets[0]?.status).toBe("manual-conflict");
      expect(rebased.data.version).toBe(1);
    }
    expect((await store.get(prop.id))?.version).toBe(1);
  });

  it("D10b_svc_review_persist-05: rebasing empty create target against existing empty file stays valid", async () => {
    const { fixture, session } = await openFixtureSession("f2e-05");
    const relPath = "01_概念策划/空文件.md";
    const absPath = path.join(fixture.projectRoot, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });

    const store = createFileProposalStore(fixture.projectRoot, { now: () => FIXED_NOW });
    const prop = await store.save({
      origin: { userMessage: "新建空文件", agentRestatement: "创建空文稿" },
      targets: [
        {
          relPath,
          mode: "create",
          anchor: { oldText: "" },
          newText: "",
          reason: "占位",
          baselineSha256: sha256Of(""),
        },
      ],
      requirements: { original: ["新建空文件"], newGoal: "创建空文稿", candidateKeeps: [], conflicts: [] },
    });

    writeFileSync(absPath, "", "utf8");
    const rebased = await rebaseProposal(session, prop.id);
    expect(rebased.ok).toBe(true);
    if (rebased.ok) {
      expect(rebased.data.targets[0]?.status).toBe("already-applied");
    }

    const updated = await store.get(prop.id);
    expect(updated).not.toBeNull();
    expect(proposalRecordSchema.safeParse(updated).success).toBe(true);
    expect(updated?.targets[0]?.mode).toBe("create");
    expect(updated?.targets[0]?.anchor.oldText).toBe("");
    expect(updated?.targets[0]?.newText).toBe("");
    expect(updated?.targets[0]?.baselineSha256).toBe(sha256Of(""));
  });

  it("D10b_svc_review_persist-06: baseline peek prefers exact entity, resolves entity ID, and normalizes group IDs", async () => {
    const fixture = await createHealthCheckFixture("f2e-06");
    fixtures.push(fixture);

    const decoyDir = path.join(fixture.projectRoot, "02_世界设定", "角色", "0小明");
    const targetDir = path.join(fixture.projectRoot, "02_世界设定", "角色", "小明");
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      path.join(decoyDir, "00_0小明.md"),
      "# 0小明\n\n- ID：chr-111111111111111111111111\n- 特征：干扰角色特征\n",
      "utf8",
    );
    writeFileSync(
      path.join(targetDir, "00_小明.md"),
      "# 小明\n\n- ID：chr-222222222222222222222222\n- 特征：目标小明特征\n",
      "utf8",
    );

    await initOrReadReviewBaseline(fixture.projectRoot, { force: true });
    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);

    const byName = await peekReviewTarget(session, { view: "baseline", target: "entity:小明" });
    expect(byName.ok).toBe(true);
    if (byName.ok) {
      expect(byName.data.baselineMissing).toBe(false);
      expect(byName.data.content).toContain("目标小明特征");
      expect(byName.data.content).not.toContain("干扰角色特征");
    }

    const byId = await peekReviewTarget(session, {
      view: "baseline",
      target: "entity:chr-222222222222222222222222",
    });
    expect(byId.ok).toBe(true);
    if (byId.ok) {
      expect(byId.data.baselineMissing).toBe(false);
      expect(byId.data.content).toContain("目标小明特征");
      expect(byId.data.content).not.toContain("干扰角色特征");
    }

    const byGroup = await peekReviewTarget(session, { view: "baseline", target: "group:group-1" });
    expect(byGroup.ok).toBe(true);
    if (byGroup.ok) {
      expect(byGroup.data.exists).toBe(true);
      expect(byGroup.data.baselineMissing).toBe(false);
      expect((byGroup.data.content ?? "").length).toBeGreaterThan(0);
    }
  });

  it("D10b_svc_review_persist-07: proposal store rejects symlinks, validates dir/id consistency, and prefers handledDir", async () => {
    const projectRoot = makeTempDir("f2e-07-proj-");
    const outsideDir = makeTempDir("f2e-07-out-");
    const store = createFileProposalStore(projectRoot, { now: () => FIXED_NOW });
    const pendingDir = path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
    const handledDir = path.join(projectRoot, AVW_PROPOSALS_HANDLED_REL_DIR);
    mkdirSync(pendingDir, { recursive: true });
    mkdirSync(handledDir, { recursive: true });

    const externalRecord = makeBaseProposalRecord({ id: "prop-20261224-0001" });
    const outsideFile = path.join(outsideDir, "secret.proposal.json");
    writeFileSync(outsideFile, JSON.stringify(externalRecord, null, 2), "utf8");

    // 1) Junction symlink named like a proposal file (works without elevated privileges on Windows)
    const junctionId = "prop-20261224-0002";
    const junctionPath = path.join(pendingDir, proposalFileName(junctionId));
    expect(
      await tryCreateSymlink(outsideDir, junctionPath, process.platform === "win32" ? "junction" : "dir"),
    ).toBe(true);
    expect((await store.listPending()).map((r) => r.id)).not.toContain(junctionId);
    await expect(store.get(junctionId)).rejects.toMatchObject({ code: "invalid_record" });

    // File symlink (when OS allows creating file symlinks)
    const fileLinkId = "prop-20261224-0001";
    const fileLinkPath = path.join(pendingDir, proposalFileName(fileLinkId));
    if (await tryCreateSymlink(outsideFile, fileLinkPath, "file")) {
      expect((await store.listPending()).map((r) => r.id)).not.toContain(fileLinkId);
      await expect(store.get(fileLinkId)).rejects.toMatchObject({ code: "invalid_record" });
    }

    // 2) Split-brain: handled archived copy wins over stale applying copy in pending
    const splitId = "prop-20261224-0003";
    const applyingCopy = makeBaseProposalRecord({ id: splitId, status: "applying" });
    const archivedCopy = makeBaseProposalRecord({ id: splitId, status: "archived" });
    writeFileSync(path.join(pendingDir, proposalFileName(splitId)), JSON.stringify(applyingCopy, null, 2), "utf8");
    writeFileSync(path.join(handledDir, proposalFileName(splitId)), JSON.stringify(archivedCopy, null, 2), "utf8");
    const found = await store.get(splitId);
    expect(found?.status).toBe("archived");

    // 3) ID/directory status mismatch rejected
    const badId = "prop-20261224-0009";
    const mismatched = makeBaseProposalRecord({ id: "prop-20261224-0088", status: "pending" });
    writeFileSync(path.join(pendingDir, proposalFileName(badId)), JSON.stringify(mismatched, null, 2), "utf8");
    expect((await store.listPending()).map((r) => r.id)).not.toContain(badId);
    await expect(store.get(badId)).rejects.toMatchObject({ code: "invalid_record" });

    const wrongStatusId = "prop-20261224-0010";
    const archivedInPending = makeBaseProposalRecord({ id: wrongStatusId, status: "archived" });
    writeFileSync(
      path.join(pendingDir, proposalFileName(wrongStatusId)),
      JSON.stringify(archivedInPending, null, 2),
      "utf8",
    );
    expect((await store.listPending()).map((r) => r.id)).not.toContain(wrongStatusId);
    await expect(store.get(wrongStatusId)).rejects.toMatchObject({ code: "invalid_record" });

    // Confirm no external contents leaked into readFileSync check
    expect(readFileSync(outsideFile, "utf8")).toContain(fileLinkId);
  });

  it("D10b_svc_review_persist-08: renderProposal displays stale status and staleReason", () => {
    const staleRecord = makeBaseProposalRecord({
      status: "stale",
      writeResult: null,
      staleReason: "同文件已修改",
    });
    const md = renderProposal(staleRecord);
    expect(md).toContain("状态：已过期");
    expect(md).toContain("同文件已修改");
    expect(md).not.toContain("状态：待确认");
  });

  it("D10b_svc_review_persist-09: validateProposalApply detects normalized duplicate target paths", () => {
    const dotPrefixDup = makeBaseProposalRecord({
      targets: [
        {
          relPath: "01_概念策划/A.md",
          anchor: { oldText: "旧" },
          newText: "新1",
          reason: "改动1",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
        {
          relPath: "./01_概念策划/A.md",
          anchor: { oldText: "旧" },
          newText: "新2",
          reason: "改动2",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
      ],
    });
    expect(validateProposalApply(dotPrefixDup, {})).toMatchObject({ code: "duplicate-target" });

    const slashCaseDup = makeBaseProposalRecord({
      targets: [
        {
          relPath: "01_概念策划/A.md",
          anchor: { oldText: "旧" },
          newText: "新1",
          reason: "改动1",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
        {
          relPath: process.platform === "win32" ? "01_概念策划\\\\a.md" : "01_概念策划\\\\A.md",
          anchor: { oldText: "旧" },
          newText: "新2",
          reason: "改动2",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
      ],
    });
    expect(validateProposalApply(slashCaseDup, {})).toMatchObject({ code: "duplicate-target" });

    const distinctTargets = makeBaseProposalRecord({
      targets: [
        {
          relPath: "01_概念策划/A.md",
          anchor: { oldText: "旧" },
          newText: "新1",
          reason: "改动1",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
        {
          relPath: "01_概念策划/B.md",
          anchor: { oldText: "旧" },
          newText: "新2",
          reason: "改动2",
          baselineSha256: sha256Of("旧"),
          confirmation: { confirmed: false, at: null },
        },
      ],
    });
    expect(validateProposalApply(distinctTargets, {})).toBeNull();
  });
});
