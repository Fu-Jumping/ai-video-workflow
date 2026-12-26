// Wave C1b (DC-2) P1 regression suite: U-057, U-058, U-059, U-060, U-061, U-062.
// Strictly local temp-directory fixtures; zero network calls; zero paid generation calls.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree, loadMaterialIndex } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  candidateMediaDirectory,
  videoPurpose,
  writeMediaRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { parseYaml, stringifyYaml } from "cranefilm/lib/yaml";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import {
  createFileProposalStore,
  proposalAttachmentRoot,
  type ProposalStore,
} from "../src/service/persist/proposal-store.js";
import { listStructureReceiptsSafe } from "../src/service/persist/structure-edit-store.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import {
  rollbackDirectEditSnapshot,
  saveDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import { openProject } from "../src/service/project/open-project.js";
import { acquireProjectLock, type ProjectLockRecord } from "../src/service/project/project-lock.js";
import { buildProjectSnapshot } from "../src/service/project/read-model.js";
import { collectProjectRecheckList } from "../src/service/project/recheck.js";
import { buildReviewQueueView, reviewShotDirectoryOf } from "../src/service/project/review-queue.js";
import { buildSequenceTableView } from "../src/service/project/sequence-store.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createStep2SettingEntity } from "../src/service/project/setting-entities-service.js";
import {
  applySettingRename,
  previewSettingRename,
  restoreSettingRenameSnapshot,
} from "../src/service/project/setting-rename.js";
import { buildStaticPreview } from "../src/service/project/static-preview.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import {
  planStoryboardSave,
  saveStoryboard,
  StoryboardEditError,
  updateShotSettingRef,
} from "../src/service/project/storyboard-write.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot, structureHash } from "../src/service/project/structure-model.js";
import {
  acknowledgeStructureReview,
  pendingStructureRechecks,
} from "../src/service/project/structure-recheck.js";
import { executeProposalWrite, rollbackProposalWrite } from "../src/service/project/write-executor.js";

const fixtures: HealthCheckFixture[] = [];
const extraTempDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    fixtures.pop()!.cleanup();
  }
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createSingleFileShotFixture(name: string): Promise<{
  tempRoot: string;
  projectRoot: string;
  shotRelPath: string;
  sceneOverviewRelPath: string;
  groupOverviewRelPath: string;
}> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), `p1-sf-${name}-`));
  extraTempDirs.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-sf-proj`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });

  const cfgPath = path.join(projectRoot, "project.config.yaml");
  const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
  const workflow = (cfg.workflow as Record<string, unknown> | undefined) ?? {};
  workflow.single_file_shot = true;
  cfg.workflow = workflow;
  await writeFile(cfgPath, stringifyYaml(cfg), "utf8");

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  await mkdir(groupDir, { recursive: true });
  await writeFile(
    path.join(sceneDir, "00_场总览.md"),
    [
      "# 场 001：雨夜初遇",
      "",
      "## 场概述",
      "",
      "夜雨落在旧街巷。",
      "",
      "<!-- avw:auto:start name=场镜头组表 -->",
      "<!-- avw:auto:end name=场镜头组表 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(groupDir, "00_镜头组总览.md"),
    [
      "# 镜头组 001：巷口推进",
      "",
      "## 组概述",
      "",
      "镜头由远及近。",
      "",
      "<!-- avw:auto:start name=组镜头表 -->",
      "<!-- avw:auto:end name=组镜头表 -->",
      "",
    ].join("\n"),
    "utf8",
  );

  const shotRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001.md";
  await writeFile(
    path.join(projectRoot, shotRelPath),
    [
      "# 镜头 001：巷口雨夜",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10 秒",
      "",
      "### 分镜 01：推门望雨",
      "",
      "- 景别：近景",
      "- 画面与动作：主角推开木门望向雨夜长巷。",
      "- 运镜描述：镜头缓慢推进",
      "- 时长：5 秒",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：门缝透出暖光。",
      "",
      "```text",
      "Close-up of wooden door opening into rainy alley, cinematic lighting.",
      "```",
      "",
      "```text",
      "镜头1：近景，主角推门望雨，镜头缓慢推进，无配乐，无字幕。",
      "```",
      "",
      "### 分镜 02：转身回望",
      "",
      "- 景别：中景",
      "- 画面与动作：主角回头望向屋内的旧桌灯。",
      "- 运镜描述：镜头缓慢拉远",
      "- 时长：5 秒",
      "",
      "```text",
      "镜头2：中景，主角转身回望旧桌灯，镜头缓慢拉远，无配乐，无字幕。",
      "```",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      "雨夜推门到回望屋内的连续动作。",
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "胶片质感，冷暖对比。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "无配乐，无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      "",
    ].join("\n"),
    "utf8",
  );

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return {
    tempRoot,
    projectRoot,
    shotRelPath,
    sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
    groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
  };
}

describe("Wave C1b (DC-2) Desktop Project Core P1 regressions", () => {
  it("U-057: corrupt structure-edit receipts do not brick open/read/ack while strict pendingStructureRechecks still throws", async () => {
    const fixture = await createHealthCheckFixture("u057");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    // 1. Seed a valid media record + candidate for shot-001 so structure recheck & ack run on real media
    const mediaIdentity = {
      category: "video" as const,
      objectId: "镜头-001",
      purpose: videoPurpose,
    };
    const relDir = candidateMediaDirectory(mediaIdentity, {});
    const candDir = path.join(root, relDir);
    await mkdir(candDir, { recursive: true });
    const fileName = "镜头-001_视频_v01_c01.mp4";
    const dummyMp4 = Buffer.from("00000018667479706d70343200000000", "hex");
    await writeFile(path.join(candDir, fileName), dummyMp4);
    const record: MediaRecord = {
      identity: mediaIdentity,
      displayName: "镜头 001",
      source: "generated",
      currentSelection: fileName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName,
          relativePath: `${relDir}/${fileName}`,
          sha256: createHash("sha256").update(dummyMp4).digest("hex"),
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await writeMediaRecord(root, record);

    // 2. Seed one valid structure receipt + two corrupt/non-UUID receipt files
    const receiptsDir = path.join(root, ".cranefilm", "snapshots", "structure-edits");
    await mkdir(receiptsDir, { recursive: true });
    const validId = randomUUID();
    const corruptJsonName = "11111111-1111-4111-8111-111111111111.json";
    const nonUuidName = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json";
    await writeFile(
      path.join(receiptsDir, `${validId}.json`),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: validId,
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
          fingerprint: "a".repeat(64),
          confirmationScope: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"],
          backupDirectory: `.cranefilm/snapshots/structure-edits/backups/${validId}`,
          status: "success",
          files: [],
          impact: {
            affectedNodes: ["shot:scene-001/group-001/shot-001"],
            needsRecheck: [{ nodeId: "shot:scene-001/group-001/shot-001", reason: "ownership" }],
            invalidatedDraftIds: [],
            shots: [{ shotId: "shot-001", nodeId: "shot:scene-001/group-001/shot-001", reason: "ownership" }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(path.join(receiptsDir, corruptJsonName), "{broken-json", "utf8");
    await writeFile(path.join(receiptsDir, nonUuidName), "{}", "utf8");

    // 3. Safe listing preserves corrupt files untouched and reports both filenames
    const safeList = await listStructureReceiptsSafe(root);
    expect(safeList.receipts.map((item) => item.id)).toEqual([validId]);
    expect(safeList.corruptFiles.map((item) => item.fileName).sort()).toEqual([corruptJsonName, nonUuidName]);
    expect(await readFile(path.join(receiptsDir, corruptJsonName), "utf8")).toBe("{broken-json");

    // 4. Open / snapshot / review-queue / sequence / static-preview / recheck / ack ALL succeed
    const opened = await openProject(root);
    const snapshot = await buildProjectSnapshot(opened);
    expect(
      snapshot.warnings.some((warn) => warn.includes(corruptJsonName) && warn.includes(nonUuidName)),
    ).toBe(true);

    const reviewQueue = await buildReviewQueueView({
      projectRoot: root,
      listPendingProposals: async () => [],
      directory: reviewShotDirectoryOf(snapshot.scenes, snapshot.shots),
    });
    expect(reviewQueue.shots.length).toBeGreaterThanOrEqual(0);

    const seqView = await buildSequenceTableView(root);
    expect(seqView.ok).toBe(true);

    const preview = await buildStaticPreview(root, "confirmed");
    expect(preview.ok).toBe(true);

    const rechecks = await collectProjectRecheckList(root);
    expect(Array.isArray(rechecks.shots)).toBe(true);

    await expect(
      acknowledgeStructureReview(root, "shot-001", record, record.candidates[0]!),
    ).resolves.toBeUndefined();

    // 5. Strict pendingStructureRechecks STILL throws (preserving overnight-audit-f2c-steps13 Test 18 contract)
    const index = await loadMaterialIndex(root);
    await expect(pendingStructureRechecks(root, index)).rejects.toThrow();
  });

  it("U-058: stale heartbeat cannot overwrite a live takeover lock and session blocks writes after lock loss", async () => {
    const fixture = await createHealthCheckFixture("u058");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    // Part A: project-lock heartbeat vs stale takeover TOCTOU
    let clock = 1_000_000;
    const lostHolders: Array<ProjectLockRecord | null> = [];
    const acquireA = await acquireProjectLock(root, {
      instanceId: "win-a",
      heartbeatMs: 0,
      staleMs: 30_000,
      now: () => clock,
      isPidAlive: () => true,
      onLockLost: (holder) => {
        lostHolders.push(holder);
      },
    });
    expect(acquireA.ok).toBe(true);
    if (!acquireA.ok) throw new Error("expected lock A");

    clock += 60_000;
    const acquireB = await acquireProjectLock(root, {
      instanceId: "win-b",
      takeoverStaleLock: true,
      heartbeatMs: 0,
      staleMs: 30_000,
      now: () => clock,
      isPidAlive: () => true,
    });
    expect(acquireB.ok).toBe(true);
    if (!acquireB.ok) throw new Error("expected lock B takeover");

    // Window A wakes up and attempts heartbeat refresh -> must detect lock loss & preserve win-b on disk
    await expect(acquireA.handle.refreshHeartbeat()).resolves.toBeUndefined();
    expect(acquireA.handle.lost).toBe(true);
    expect(lostHolders.length).toBe(1);
    expect(lostHolders[0]?.instanceId).toBe("win-b");

    const diskAfterHeartbeat = JSON.parse(await readFile(acquireB.handle.lockPath, "utf8")) as ProjectLockRecord;
    expect(diskAfterHeartbeat.instanceId).toBe("win-b");

    await acquireA.handle.release();
    const diskAfterARelease = JSON.parse(await readFile(acquireB.handle.lockPath, "utf8")) as ProjectLockRecord;
    expect(diskAfterARelease.instanceId).toBe("win-b");
    await acquireB.handle.release();

    // Part B: session lock-lost detection after resume blocks writes until reopened
    const session = createProjectSession({ enableWatcher: false });
    try {
      const openRes = await session.openProject(root);
      expect(openRes.ok).toBe(true);
      expect(session.lockLost).toBe(false);

      const lockPath = path.join(root, ".cranefilm", "project.lock");
      const externalLock: ProjectLockRecord = {
        schemaVersion: 1,
        pid: process.pid,
        hostname: "peer-host",
        instanceId: "external-window-takeover",
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      };
      await writeFile(lockPath, `${JSON.stringify(externalLock, null, 2)}\n`, "utf8");

      await session.refreshAfterResume?.();
      expect(session.lockLost).toBe(true);

      const blockedWrite = await session.confirmProposal("prop-20261225-0001", []);
      expect(blockedWrite.ok).toBe(false);
      if (!blockedWrite.ok) {
        expect(blockedWrite.error.code).toBe("project-lock-lost");
      }

      // Release external lock and reopen -> session re-acquires lock cleanly
      await unlink(lockPath);
      const reopenRes = await session.openProject(root);
      expect(reopenRes.ok).toBe(true);
      expect(session.lockLost).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("U-059a: proposal write preflight missing target, archive-failure fallback, rollback backup precheck, and post-rollback re-assemble", async () => {
    const fixture = await createHealthCheckFixture("u059-prop");
    fixtures.push(fixture);
    const root = fixture.projectRoot;
    const store = createFileProposalStore(root);

    const file1Rel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const file2Rel = "01_概念策划/临时草案.md";
    const file1Abs = path.join(root, file1Rel);
    const file2Abs = path.join(root, file2Rel);
    await writeFile(file2Abs, "# 临时草案\n\n原始草案正文。\n", "utf8");

    const file1Orig = await readFile(file1Abs, "utf8");
    const file2Orig = await readFile(file2Abs, "utf8");

    // 1. Missing edit target caught at preflight before mutating file1
    const propMissing = await store.save({
      origin: { userMessage: "改两份文档", agentRestatement: "修改分镜与草案" },
      requirements: { original: ["改两份"], newGoal: "同步修改", candidateKeeps: [], conflicts: [] },
      targets: [
        {
          relPath: file1Rel,
          mode: "edit",
          anchor: { oldText: "主角推开工作室的门，阳光从百叶窗缝隙切进来。" },
          newText: "主角缓缓推开工作室木门，金色阳光切进来。",
          reason: "细化动作",
          baselineSha256: sha256Of(file1Orig),
        },
        {
          relPath: file2Rel,
          mode: "edit",
          anchor: { oldText: "原始草案正文。" },
          newText: "修订后的草案正文。",
          reason: "同步草案",
          baselineSha256: sha256Of(file2Orig),
        },
      ],
    });
    const confirmedMissing = await store.update(propMissing.id, (rec) => ({
      ...rec,
      targets: rec.targets.map((t) => ({ ...t, confirmation: { confirmed: true, at: "2026-12-25T00:00:00.000Z" } })),
    }));
    await unlink(file2Abs);

    const preflightRes = await executeProposalWrite({ projectRoot: root, store }, confirmedMissing);
    expect(preflightRes.ok).toBe(false);
    if (!preflightRes.ok) expect(preflightRes.code).toBe("baseline-conflict");
    expect(await readFile(file1Abs, "utf8")).toBe(file1Orig);
    expect((await store.get(propMissing.id))?.status).toBe("pending");

    // 2. Archive transition failure falls back to pending with writeResult preserved (never stuck in applying)
    await writeFile(file2Abs, file2Orig, "utf8");
    const propArchiveFail = await store.save({
      origin: { userMessage: "修改草案", agentRestatement: "修改草案正文" },
      requirements: { original: ["改草案"], newGoal: "测试归档失败回退", candidateKeeps: [], conflicts: [] },
      targets: [
        {
          relPath: file2Rel,
          mode: "edit",
          anchor: { oldText: "原始草案正文。" },
          newText: "归档失败测试正文。",
          reason: "测试",
          baselineSha256: sha256Of(file2Orig),
        },
      ],
    });
    const confirmedArchive = await store.update(propArchiveFail.id, (rec) => ({
      ...rec,
      targets: rec.targets.map((t) => ({ ...t, confirmation: { confirmed: true, at: "2026-12-25T00:00:00.000Z" } })),
    }));
    const failingArchiveStore: ProposalStore = {
      ...store,
      transition: async (id, nextStatus) => {
        if (nextStatus === "archived") {
          const err = Object.assign(new Error("simulated archive EBUSY"), { code: "EBUSY" });
          throw err;
        }
        return store.transition(id, nextStatus);
      },
    };
    const archiveFailOutcome = await executeProposalWrite(
      { projectRoot: root, store: failingArchiveStore },
      confirmedArchive,
    );
    expect(archiveFailOutcome.ok).toBe(false);
    if (!archiveFailOutcome.ok) expect(archiveFailOutcome.code).toBe("archive-failed");
    const persistedAfterFail = await store.get(propArchiveFail.id);
    expect(persistedAfterFail?.status).toBe("pending");
    expect(persistedAfterFail?.writeResult).not.toBeNull();

    // And the fallen-back proposal can still be rolled back cleanly
    const rollbackFallenBack = await rollbackProposalWrite({ projectRoot: root, store }, persistedAfterFail!);
    expect(rollbackFallenBack.ok).toBe(true);
    expect(await readFile(file2Abs, "utf8")).toBe(file2Orig);

    // 3. Full 2-file apply -> tampered backup fails rollback precheck without touching file1 -> valid rollback re-assembles sheets
    const propFull = await store.save({
      origin: { userMessage: "更新镜头动作", agentRestatement: "更新分镜1与草案" },
      requirements: { original: ["更新"], newGoal: "检验撤回预检与自动总表同步", candidateKeeps: [], conflicts: [] },
      targets: [
        {
          relPath: file1Rel,
          mode: "edit",
          anchor: { oldText: "镜头1：近景，主角推门而入，阳光在画面中形成光束，镜头缓慢推进，无配乐，无字幕。" },
          newText: "镜头1：特写，主角推门而入（已应用标记），阳光形成光束，无配乐，无字幕。",
          reason: "更新提示词",
          baselineSha256: sha256Of(file1Orig),
        },
        {
          relPath: file2Rel,
          mode: "edit",
          anchor: { oldText: "原始草案正文。" },
          newText: "草案已应用标记。",
          reason: "同步草案",
          baselineSha256: sha256Of(file2Orig),
        },
      ],
    });
    const confirmedFull = await store.update(propFull.id, (rec) => ({
      ...rec,
      targets: rec.targets.map((t) => ({ ...t, confirmation: { confirmed: true, at: "2026-12-25T00:00:00.000Z" } })),
    }));
    const applyOutcome = await executeProposalWrite({ projectRoot: root, store }, confirmedFull);
    expect(applyOutcome.ok).toBe(true);
    if (!applyOutcome.ok) throw new Error(applyOutcome.message);

    const step5SheetPath = path.join(root, "05_视频生成", "00_视频发片提示词总单.md");
    expect(await readFile(step5SheetPath, "utf8")).toContain("已应用标记");

    // Corrupt backup for file2 -> rollback precheck rejects BEFORE mutating file1
    const file2Receipt = applyOutcome.record.writeResult!.files.find((f) => f.relPath === file2Rel)!;
    const attachmentRoot = proposalAttachmentRoot(root, applyOutcome.record.id, "archived");
    const file2BackupAbs = path.join(attachmentRoot, file2Receipt.backupRelPath!);
    const validBackupText = await readFile(file2BackupAbs, "utf8");
    await writeFile(file2BackupAbs, "corrupted-backup-bytes", "utf8");

    const corruptRollback = await rollbackProposalWrite({ projectRoot: root, store }, applyOutcome.record);
    expect(corruptRollback.ok).toBe(false);
    if (!corruptRollback.ok) expect(corruptRollback.code).toBe("rollback-failed");
    expect(await readFile(file1Abs, "utf8")).toContain("已应用标记");

    // Restore backup -> rollback succeeds and re-assembles derived Step 5 sheet
    await writeFile(file2BackupAbs, validBackupText, "utf8");
    const cleanRollback = await rollbackProposalWrite({ projectRoot: root, store }, applyOutcome.record);
    expect(cleanRollback.ok).toBe(true);
    expect(await readFile(file1Abs, "utf8")).toBe(file1Orig);
    expect(await readFile(file2Abs, "utf8")).toBe(file2Orig);
    expect(await readFile(step5SheetPath, "utf8")).not.toContain("已应用标记");
  });

  it("U-059b: structure-editor restore retries after partial failure and direct-edit rollback compensates on partial failure", async () => {
    const fixture = await createHealthCheckFixture("u059-struct");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    // Part 1: structure-editor restore() retry after partial failure
    const editor1 = createStructureEditor(root);
    const preview = await editor1.prepare([
      { type: "rename", nodeId: "shot:scene-001/group-001/shot-001", name: "改名镜头用于测试恢复" },
    ]);
    const applied = await editor1.apply({
      previewId: preview.id,
      fingerprint: preview.fingerprint,
      confirmationScope: preview.confirmationScope,
    });
    expect(applied.status).toBe("success");
    expect(applied.confirmationScope.length).toBeGreaterThanOrEqual(2);

    let writeCount = 0;
    const editorFailSecond = createStructureEditor(root, {
      beforeRestoreWrite: async () => {
        writeCount += 1;
        if (writeCount === 2) throw new Error("simulated partial restore write error");
      },
    });
    const partialRestore = await editorFailSecond.restore({
      receiptId: applied.id,
      fingerprint: applied.fingerprint,
      confirmationScope: applied.confirmationScope,
    });
    expect(partialRestore.restore?.status).toBe("partial");

    const editorRetry = createStructureEditor(root);
    const retryRestore = await editorRetry.restore({
      receiptId: applied.id,
      fingerprint: applied.fingerprint,
      confirmationScope: applied.confirmationScope,
    });
    expect(retryRestore.status).toBe("rolled-back");
    expect(retryRestore.restore?.status).toBe("success");

    // Part 2: direct-edit rollback reverse-compensates file1 when file2 fails mid-rollback so retry succeeds
    const relA = "01_概念策划/直写测试A.md";
    const relB = "01_概念策划/直写测试B.md";
    const absA = path.join(root, relA);
    const absB = path.join(root, relB);
    const beforeA = "# A\n\n旧版A\n";
    const afterA = "# A\n\n新版A\n";
    const beforeB = "# B\n\n旧版B\n";
    const afterB = "# B\n\n新版B\n";
    await writeFile(absA, afterA, "utf8");
    await writeFile(absB, afterB, "utf8");

    const snap = await saveDirectEditSnapshot({
      projectRoot: root,
      conversationId: "conv-u059",
      turnId: "turn-1",
      title: "双文件直写",
      summary: "测试失败补偿",
      targets: [
        {
          relPath: relA,
          existedBefore: true,
          sha256Before: sha256Of(beforeA),
          contentBefore: beforeA,
          sha256After: sha256Of(afterA),
          contentAfter: afterA,
        },
        {
          relPath: relB,
          existedBefore: true,
          sha256Before: sha256Of(beforeB),
          contentBefore: beforeB,
          sha256After: sha256Of(afterB),
          contentAfter: afterB,
        },
      ],
    });

    // Replace absB with a non-empty directory so atomicWriteFile fails on target 2 under force:true
    await unlink(absB);
    await mkdir(absB, { recursive: true });
    await writeFile(path.join(absB, "blocker.txt"), "keep", "utf8");

    await expect(
      rollbackDirectEditSnapshot({ projectRoot: root, directEditId: snap.directEditId, force: true }),
    ).rejects.toThrow();

    // Target 1 MUST have been compensated back to afterA so a subsequent non-forced retry succeeds cleanly
    expect(await readFile(absA, "utf8")).toBe(afterA);

    await rm(absB, { recursive: true, force: true });
    await writeFile(absB, afterB, "utf8");

    const retryDirectRollback = await rollbackDirectEditSnapshot({
      projectRoot: root,
      directEditId: snap.directEditId,
    });
    expect(retryDirectRollback.restoredFiles.length).toBe(2);
    expect(await readFile(absA, "utf8")).toBe(beforeA);
    expect(await readFile(absB, "utf8")).toBe(beforeB);
  });

  it("U-060: setting rename rewrites bare @entity anchors & variants in Step 3 and all Step 1 docs, and restores cleanly", async () => {
    const fixture = await createHealthCheckFixture("u060");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    const chrA = await createStep2SettingEntity(root, { category: "character", name: "老陈", isMain: true });
    const chrB = await createStep2SettingEntity(root, { category: "character", name: "小梅", isMain: true });

    const segPath = path.join(root, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const segOrig = await readFile(segPath, "utf8");
    await writeFile(
      segPath,
      segOrig
        .replace(
          "主角推开工作室的门，阳光从百叶窗缝隙切进来。",
          `[@老陈](ref:${chrA.entityId})推开门，参考 @老陈三视图 与 @老陈_雨夜三视图；旁边的 [@小梅](ref:${chrB.entityId}) 与 @小梅三视图 保持不动。`,
        )
        .replace(
          "镜头1：近景，主角推门而入，阳光在画面中形成光束，镜头缓慢推进，无配乐，无字幕。",
          "镜头1：近景，@老陈三视图 推门而入，穿雨衣造型参考 @老陈_雨夜三视图，背景是 @小梅三视图，无配乐，无字幕。",
        ),
      "utf8",
    );

    const kernelPath = path.join(root, "01_概念策划", "故事内核.md");
    const decisionPath = path.join(root, "01_概念策划", "00_决策记录.md");
    await writeFile(
      kernelPath,
      `# 故事内核\n\n主角 [@老陈](ref:${chrA.entityId}) 的定妆锚点为 @老陈三视图。\n`,
      "utf8",
    );
    await writeFile(
      decisionPath,
      `# 决策记录\n\n确认使用 @老陈_雨夜三视图 与 [@老陈](ref:${chrA.entityId})。\n`,
      "utf8",
    );
    await assembleContentTree(root, { force: true, skipBackup: true });

    const preview = await previewSettingRename(root, { entityId: chrA.entityId, newName: "陈伯" });
    const receipt = await applySettingRename(root, {
      previewId: preview.previewId,
      expectedFingerprints: Object.fromEntries(preview.files.map((f) => [f.relPath, f.beforeSha256])),
    });

    const segAfter = await readFile(segPath, "utf8");
    expect(segAfter).toContain(`[@陈伯](ref:${chrA.entityId})`);
    expect(segAfter).toContain("@陈伯三视图");
    expect(segAfter).toContain("@陈伯_雨夜三视图");
    expect(segAfter).not.toContain("@老陈三视图");
    expect(segAfter).not.toContain("@老陈_雨夜三视图");
    expect(segAfter).toContain(`[@小梅](ref:${chrB.entityId})`);
    expect(segAfter).toContain("@小梅三视图");

    const kernelAfter = await readFile(kernelPath, "utf8");
    expect(kernelAfter).toContain(`[@陈伯](ref:${chrA.entityId})`);
    expect(kernelAfter).toContain("@陈伯三视图");

    const decisionAfter = await readFile(decisionPath, "utf8");
    expect(decisionAfter).toContain("@陈伯_雨夜三视图");
    expect(decisionAfter).toContain(`[@陈伯](ref:${chrA.entityId})`);

    await restoreSettingRenameSnapshot(root, receipt.snapshotId);
    const segRestored = await readFile(segPath, "utf8");
    expect(segRestored).toContain("@老陈三视图");
    expect(segRestored).toContain("@老陈_雨夜三视图");
    expect(await readFile(decisionPath, "utf8")).toContain("@老陈_雨夜三视图");
  });

  it("U-061: single-file shot mode supports per-segment setting bind, scene/group overview edit, malformed edit guard, and structure edits", async () => {
    const sf = await createSingleFileShotFixture("u061");
    const root = sf.projectRoot;

    const chr1 = await createStep2SettingEntity(root, { category: "character", name: "老陈", isMain: true });
    const chr2 = await createStep2SettingEntity(root, { category: "character", name: "小梅", isMain: true });

    // 1. Bind different settings to segment 1 and segment 2 of the same single-file shot
    let snapshot = await buildProjectSnapshot(await openProject(root));
    await updateShotSettingRef(root, snapshot, {
      shotId: "shot-001",
      action: "bind",
      entityId: chr1.entityId,
      segmentRelPath: sf.shotRelPath,
      storyboardNumber: 1,
    });
    snapshot = await buildProjectSnapshot(await openProject(root));
    await updateShotSettingRef(root, snapshot, {
      shotId: "shot-001",
      action: "bind",
      entityId: chr2.entityId,
      segmentRelPath: sf.shotRelPath,
      storyboardNumber: 2,
    });

    const shotTextAfterBind = await readFile(path.join(root, sf.shotRelPath), "utf8");
    const seg2Idx = shotTextAfterBind.indexOf("### 分镜 02");
    expect(seg2Idx).toBeGreaterThan(0);
    expect(shotTextAfterBind.slice(0, seg2Idx)).toContain(`[@老陈](ref:${chr1.entityId})`);
    expect(shotTextAfterBind.slice(seg2Idx)).toContain(`[@小梅](ref:${chr2.entityId})`);

    // 2. Document edit on 00_场总览.md and 00_镜头组总览.md succeeds in single-file shot mode
    const baselineOf = (view: Awaited<ReturnType<typeof readStoryboardReview>>) => {
      const shot = view.scenes[0]!.groups[0]!.shots.find((s) => s.shotId === "shot-001")!;
      return {
        summarySha256: shot.summarySha256,
        segments: shot.segments.map((seg) => ({ relPath: seg.relPath, sha256: seg.sha256 })),
      };
    };

    snapshot = await buildProjectSnapshot(await openProject(root));
    let review = await readStoryboardReview(root, snapshot);

    const sceneBefore = await readFile(path.join(root, sf.sceneOverviewRelPath), "utf8");
    const sceneAfter = sceneBefore.replace("夜雨落在旧街巷。", "夜雨细密落在旧街巷青石板上。");
    await saveStoryboard(root, snapshot, {
      shotId: "shot-001",
      baseline: baselineOf(review),
      documentEdit: {
        relPath: sf.sceneOverviewRelPath,
        sha256: structureHash(sceneBefore),
        content: sceneAfter,
      },
    });
    expect(await readFile(path.join(root, sf.sceneOverviewRelPath), "utf8")).toContain("青石板上");

    snapshot = await buildProjectSnapshot(await openProject(root));
    review = await readStoryboardReview(root, snapshot);
    const groupBefore = await readFile(path.join(root, sf.groupOverviewRelPath), "utf8");
    const groupAfter = groupBefore.replace("镜头由远及近。", "镜头由远及近平稳推进。");
    await saveStoryboard(root, snapshot, {
      shotId: "shot-001",
      baseline: baselineOf(review),
      documentEdit: {
        relPath: sf.groupOverviewRelPath,
        sha256: structureHash(groupBefore),
        content: groupAfter,
      },
    });
    expect(await readFile(path.join(root, sf.groupOverviewRelPath), "utf8")).toContain("平稳推进");

    // 3. Malformed single-file shot document edit (deleting ### 分镜 02) is rejected pre-write
    const badShotBefore = await readFile(path.join(root, sf.shotRelPath), "utf8");
    const brokenSingleFile = badShotBefore.replace(/### 分镜 02[\s\S]*?(?=<!-- avw:auto:start)/u, "");
    snapshot = await buildProjectSnapshot(await openProject(root));
    review = await readStoryboardReview(root, snapshot);

    const badErr = await planStoryboardSave(root, {
      shotId: "shot-001",
      baseline: baselineOf(review),
      documentEdit: {
        relPath: sf.shotRelPath,
        sha256: structureHash(badShotBefore),
        content: brokenSingleFile,
      },
    }).catch((err: unknown) => err);
    expect(badErr).toBeInstanceOf(StoryboardEditError);
    expect(await readFile(path.join(root, sf.shotRelPath), "utf8")).toBe(badShotBefore);

    // 4. Structure editor: set-settings & set-context on single-file storyboard + add flat single-file shot
    const beforeStruct = await readStructureSnapshot(root);
    const sb1Node = beforeStruct.nodes.find((n) => n.kind === "storyboard" && n.position === 1)!;
    expect(sb1Node).toBeDefined();

    const editor = createStructureEditor(root);
    const previewMeta = await editor.prepare([
      { type: "set-settings", nodeId: sb1Node.id, refs: ["老陈"] },
      { type: "set-context", nodeId: sb1Node.id, context: "雨夜开场氛围" },
    ]);
    const metaReceipt = await editor.apply({
      previewId: previewMeta.id,
      fingerprint: previewMeta.fingerprint,
      confirmationScope: previewMeta.confirmationScope,
    });
    expect(metaReceipt.status).toBe("success");

    const afterMetaStruct = await readStructureSnapshot(root);
    const shotNodeAfterMeta = afterMetaStruct.nodes.find((n) => n.kind === "shot")!;
    const sb1AfterMeta = afterMetaStruct.nodes.find((n) => n.kind === "storyboard" && n.position === 1)!;
    expect(shotNodeAfterMeta.settingRefs).toEqual([]);
    expect(sb1AfterMeta.settingRefs).toEqual(["老陈"]);
    expect(sb1AfterMeta.context).toBe("雨夜开场氛围");

    const newShotUuid = randomUUID();
    const previewAddShot = await editor.prepare([
      {
        type: "add",
        kind: "shot",
        id: newShotUuid,
        parentId: "group:scene-001/group-001",
        name: "新增单文件镜头",
      },
    ]);
    const addedShotNode = previewAddShot.newSnapshot.nodes.find((n) => n.id === `shot:${newShotUuid}`)!;
    expect(addedShotNode.relPath).toBe("03_分镜与镜头/场-001/镜头组-001/镜头-002.md");

    const addReceipt = await editor.apply({
      previewId: previewAddShot.id,
      fingerprint: previewAddShot.fingerprint,
      confirmationScope: previewAddShot.confirmationScope,
    });
    expect(addReceipt.status).toBe("success");
    expect(await readFile(path.join(root, addedShotNode.relPath), "utf8")).toContain("新增单文件镜头");
  });

  it("U-062: structure edit flags recheck on same-shot reorder, both source and target on cross-shot move, and adding storyboard to existing shot", async () => {
    const fixture = await createHealthCheckFixture("u062");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    // Seed second storyboard in shot-001 and a second shot-002 with one storyboard
    const shot1Dir = path.join(root, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    const shot2Dir = path.join(root, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
    await mkdir(shot2Dir, { recursive: true });
    await writeFile(
      path.join(shot1Dir, "分镜-02.md"),
      [
        "# 分镜-02",
        "",
        "## 一、本段画面与动作",
        "",
        "- 景别与视角：中景。",
        "- 画面与动作：主角回头关门。",
        "- 时长：4 秒",
        "",
        "## 二、本段关键帧",
        "",
        "## 三、视频提示词",
        "",
        "```text",
        "镜头2：中景，主角回头关门，无配乐，无字幕。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(shot2Dir, "00_镜头-002.md"),
      ["# 镜头 002：走廊背影", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(shot2Dir, "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段画面与动作",
        "",
        "- 景别与视角：全景。",
        "- 画面与动作：主角走进走廊。",
        "- 时长：4 秒",
        "",
        "## 二、本段关键帧",
        "",
        "## 三、视频提示词",
        "",
        "```text",
        "镜头1：全景，主角走进走廊，无配乐，无字幕。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
    await assembleContentTree(root, { force: true, skipBackup: true });

    const editor = createStructureEditor(root);

    // 1. Same-shot storyboard reorder flags shot-001
    const snap1 = await readStructureSnapshot(root);
    const shot1Sbs = snap1.nodes
      .filter((n) => n.kind === "storyboard" && n.parentId === "shot:scene-001/group-001/shot-001")
      .sort((a, b) => a.position - b.position);
    expect(shot1Sbs.length).toBe(2);

    const reorderPreview = await editor.prepare([
      {
        type: "reorder",
        parentId: "shot:scene-001/group-001/shot-001",
        orderedIds: [shot1Sbs[1]!.id, shot1Sbs[0]!.id],
      },
    ]);
    expect(reorderPreview.impact.needsRecheck.some((entry) => entry.reason === "ownership")).toBe(true);
    const reorderReceipt = await editor.apply({
      previewId: reorderPreview.id,
      fingerprint: reorderPreview.fingerprint,
      confirmationScope: reorderPreview.confirmationScope,
    });
    expect(reorderReceipt.status).toBe("success");
    expect((reorderReceipt.impact.shots ?? []).some((entry) => entry.shotId === "shot-001")).toBe(true);

    // 2. Cross-shot storyboard move records BOTH source shot (shot-001) AND target shot (shot-002)
    const snap2 = await readStructureSnapshot(root);
    const moveTargetSb = snap2.nodes.find(
      (n) => n.kind === "storyboard" && n.parentId === "shot:scene-001/group-001/shot-001" && n.position === 2,
    )!;
    const movePreview = await editor.prepare([
      {
        type: "move",
        nodeId: moveTargetSb.id,
        targetParentId: "shot:scene-001/group-001/shot-002",
        position: 2,
      },
    ]);
    const moveReceipt = await editor.apply({
      previewId: movePreview.id,
      fingerprint: movePreview.fingerprint,
      confirmationScope: movePreview.confirmationScope,
    });
    expect(moveReceipt.status).toBe("success");
    const movedShotIds = new Set((moveReceipt.impact.shots ?? []).map((entry) => entry.shotId));
    expect(movedShotIds.has("shot-001")).toBe(true);
    expect(movedShotIds.has("shot-002")).toBe(true);

    // 3. Adding a new storyboard to existing shot-001 flags shot-001
    const newSbUuid = randomUUID();
    const addSbPreview = await editor.prepare([
      {
        type: "add",
        kind: "storyboard",
        id: newSbUuid,
        parentId: "shot:scene-001/group-001/shot-001",
        name: "补拍特写",
      },
    ]);
    expect(
      addSbPreview.impact.needsRecheck.some(
        (entry) => entry.nodeId === `storyboard:${newSbUuid}` && entry.reason === "ownership",
      ),
    ).toBe(true);
    const addSbReceipt = await editor.apply({
      previewId: addSbPreview.id,
      fingerprint: addSbPreview.fingerprint,
      confirmationScope: addSbPreview.confirmationScope,
    });
    expect(addSbReceipt.status).toBe("success");
    expect((addSbReceipt.impact.shots ?? []).some((entry) => entry.shotId === "shot-001")).toBe(true);
  });
});
