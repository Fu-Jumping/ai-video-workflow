// Overnight audit F2b regression tests (offline, zero network calls, zero credits):
// Covers D09a_svc_project_core_collab-01 through -13 inside F2b-owned source modules.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  deriveProcessMediaDirectory,
  describeMediaFile,
  mediaIdentityCanonicalKey,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
} from "cranefilm/lib/media-records";
import { parseYaml, stringifyYaml } from "cranefilm/lib/yaml";

type FsPromisesModule = typeof import("node:fs/promises");

const hooks = vi.hoisted(() => ({
  rename: null as
    | ((oldPath: string, newPath: string, realRename: FsPromisesModule["rename"]) => Promise<void>)
    | null,
  readFile: null as
    | ((
        filePath: Parameters<FsPromisesModule["readFile"]>[0],
        options: Parameters<FsPromisesModule["readFile"]>[1],
        realReadFile: (...args: unknown[]) => Promise<unknown>,
      ) => Promise<unknown>)
    | null,
  throwStructureEditorOnce: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<FsPromisesModule>();
  const realReadFileFn = actual.readFile as unknown as (...args: unknown[]) => Promise<unknown>;
  const wrappedReadFile = ((...args: unknown[]) => {
    if (hooks.readFile !== null) {
      return hooks.readFile(
        args[0] as Parameters<FsPromisesModule["readFile"]>[0],
        args[1] as Parameters<FsPromisesModule["readFile"]>[1],
        realReadFileFn,
      );
    }
    return realReadFileFn(...args);
  }) as FsPromisesModule["readFile"];
  const wrappedRename: FsPromisesModule["rename"] = (oldPath, newPath) => {
    if (hooks.rename !== null) {
      return hooks.rename(String(oldPath), String(newPath), actual.rename);
    }
    return actual.rename(oldPath, newPath);
  };
  return {
    ...actual,
    readFile: wrappedReadFile,
    rename: wrappedRename,
    default: {
      ...actual,
      readFile: wrappedReadFile,
      rename: wrappedRename,
    },
  };
});

vi.mock("../src/service/project/structure-editor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/service/project/structure-editor.js")>();
  return {
    ...actual,
    createStructureEditor: (...args: Parameters<typeof actual.createStructureEditor>) => {
      if (hooks.throwStructureEditorOnce) {
        hooks.throwStructureEditorOnce = false;
        throw new Error("simulated structure editor init failure");
      }
      return actual.createStructureEditor(...args);
    },
  };
});

import {
  createFileProposalStore,
  proposalAttachmentRoot,
  proposalVersionsSubdirectory,
  type ProposalDraftInput,
  type ProposalRecord,
} from "../src/service/persist/proposal-store.js";
import { atomicWriteFile } from "../src/service/project/atomic-write.js";
import { readCascadeImpacts } from "../src/service/project/cascade-engine.js";
import { buildStepHandoffPrompt, quoteShellToken } from "../src/service/project/collab-service.js";
import {
  DirectEditSnapshotError,
  readDirectEditSnapshot,
  rollbackDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import { findExternalPathLeaksInDocumentContent } from "../src/service/project/external-path-leak.js";
import { applyMediaReview } from "../src/service/project/media-review.js";
import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { acquireProjectLock } from "../src/service/project/project-lock.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  applyUpstreamCascadeForPathsUnlocked,
  executeProposalWrite,
  isReadOnlySummarySheet,
  rollbackProposalWrite,
} from "../src/service/project/write-executor.js";
import { buildValidMockMp4Buffer } from "../src/service/tasks/mock-platform.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `avw-f2b-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function listTempFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

async function seedMinimalProject(
  prefix: string,
  options: {
    profile?: "standard" | "agile";
    keyframeMode?: "all" | "on_demand" | "skip";
    withKeyframe?: boolean;
  } = {},
): Promise<string> {
  const sandbox = makeTempDir(prefix);
  const projectRoot = await createProject({
    targetRoot: sandbox,
    projectName: prefix,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "gpt-image-2",
    videoPlatform: "seedance",
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.keyframeMode ? { keyframeMode: options.keyframeMode } : {}),
  });
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  const shotDir = path.join(groupDir, "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(sceneDir, "00_场总览.md"), "# 场-001：雨夜\n", "utf8");
  writeFileSync(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：巷口\n", "utf8");
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头-001：开场镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：6秒", ""].join("\n"),
    "utf8",
  );
  const withKf = options.withKeyframe !== false;
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，平视。",
      "- 画面与动作：主角推开旧木门停步。",
      "",
      "## 二、本段关键帧",
      "",
      ...(withKf
        ? [
            "#### 关键帧 01",
            "",
            "- 对应分镜：分镜 1",
            "- 关键时刻：推门停步",
            "",
            "```text",
            "Close-up cinematic shot of opening a wooden door.",
            "```",
          ]
        : ["本段没有单独关键帧。"]),
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：近景平视缓慢推进，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  return projectRoot;
}

async function seedPendingProposal(
  projectRoot: string,
  relPath: string,
  options: {
    oldText: string;
    newText: string;
    mode?: "create" | "edit";
    confirmed?: boolean;
    comment?: string;
    baselineSha256?: string;
  },
): Promise<{ store: ReturnType<typeof createFileProposalStore>; record: ProposalRecord }> {
  const store = createFileProposalStore(projectRoot);
  const baselineSha256 =
    options.baselineSha256 ??
    (options.mode === "create"
      ? sha256Of("")
      : sha256Of(readFileSync(path.join(projectRoot, relPath), "utf8")));
  const draft: ProposalDraftInput = {
    origin: { userMessage: "调整文案", agentRestatement: "修改目标文件" },
    targets: [
      {
        relPath,
        ...(options.mode ? { mode: options.mode } : {}),
        anchor: { oldText: options.oldText },
        newText: options.newText,
        reason: "regression fixture",
        baselineSha256,
      },
    ],
    shotIds: ["shot-001"],
    requirements: { original: ["原需求"], newGoal: "测试目标", candidateKeeps: [], conflicts: [] },
  };
  let record = await store.save(draft);
  if (options.confirmed) {
    record = await store.update(record.id, (rec) => ({
      ...rec,
      targets: rec.targets.map((target) => ({
        ...target,
        confirmation: { confirmed: true, at: new Date().toISOString() },
      })),
    }));
  }
  if (options.comment) {
    record = await store.update(record.id, (rec) => ({
      ...rec,
      discussion: [{ at: new Date().toISOString(), text: options.comment!, targetRelPath: relPath }],
    }));
  }
  return { store, record };
}

afterEach(() => {
  hooks.rename = null;
  hooks.readFile = null;
  hooks.throwStructureEditorOnce = false;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("F2b · atomic-write & project-lock hardening", () => {
  it("D09a-02: atomicWriteFile retries transient EPERM/EBUSY on rename and fails immediately on ENOSPC", async () => {
    const dir = makeTempDir("atomic");
    const target = path.join(dir, "doc.md");
    let attempts = 0;
    hooks.rename = async (oldPath, newPath, realRename) => {
      attempts += 1;
      if (attempts === 1) throw makeErrno("EPERM", "busy 1");
      if (attempts === 2) throw makeErrno("EBUSY", "busy 2");
      return realRename(oldPath, newPath);
    };
    await atomicWriteFile(target, "hello retry", { allowedRoot: dir });
    expect(attempts).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("hello retry");
    expect(listTempFiles(dir)).toEqual([]);

    let fatalAttempts = 0;
    hooks.rename = async () => {
      fatalAttempts += 1;
      throw makeErrno("ENOSPC", "disk full");
    };
    await expect(atomicWriteFile(path.join(dir, "fatal.md"), "nope", { allowedRoot: dir })).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(fatalAttempts).toBe(1);
    expect(listTempFiles(dir)).toEqual([]);
  });

  it("D09a-03: takeover finally error does not orphan project.lock and failed heartbeat preserves record.heartbeatAt", async () => {
    const projectRoot = makeTempDir("lock");
    const avwDir = path.join(projectRoot, ".cranefilm");
    mkdirSync(avwDir, { recursive: true });
    const lockFile = path.join(avwDir, "project.lock");
    const takeoverFile = `${lockFile}.takeover`;
    const staleIso = new Date(Date.now() - 120_000).toISOString();
    writeFileSync(
      lockFile,
      `${JSON.stringify({
        schemaVersion: 1,
        pid: 999999,
        hostname: "stale-host",
        instanceId: "stale-inst",
        startedAt: staleIso,
        heartbeatAt: staleIso,
      }, null, 2)}\n`,
      "utf8",
    );

    let failTakeoverRead = false;
    hooks.rename = async (oldPath, newPath, realRename) => {
      if (path.basename(oldPath) === "project.lock" && newPath.includes(".expired-")) {
        failTakeoverRead = true;
      }
      return realRename(oldPath, newPath);
    };
    hooks.readFile = async (filePath, options, realReadFile) => {
      if (failTakeoverRead && path.resolve(String(filePath)) === path.resolve(takeoverFile)) {
        throw makeErrno("EPERM", "transient takeover read failure");
      }
      return realReadFile(filePath, options);
    };

    const acquired = await acquireProjectLock(projectRoot, {
      takeoverStaleLock: true,
      heartbeatMs: 0,
      isPidAlive: () => false,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    hooks.readFile = null;
    hooks.rename = null;
    const beforeHeartbeat = acquired.handle.record.heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 15));

    hooks.rename = async () => {
      throw makeErrno("ENOSPC", "heartbeat disk full");
    };
    await acquired.handle.refreshHeartbeat();
    expect(acquired.handle.record.heartbeatAt).toBe(beforeHeartbeat);

    hooks.rename = null;
    await acquired.handle.release();
    expect(existsSync(lockFile)).toBe(false);
  });
});

describe("F2b · session lifecycle, cross-project isolation & iterateProposal", () => {
  it("D09a-01: switching projects mid-apply and mid-iterate never writes Project A events or pauses Project B tasks", async () => {
    const projectA = await seedMinimalProject("race-a");
    const projectB = await seedMinimalProject("race-b");
    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const { record: applyRec } = await seedPendingProposal(projectA, sbRel, {
      oldText: "- 画面与动作：主角推开旧木门停步。",
      newText: "- 画面与动作：主角缓缓推开旧木门。",
      confirmed: true,
    });

    const session = createProjectSession();
    try {
      expect((await session.openProject(projectA)).ok).toBe(true);

      const renameEntered = createDeferred<void>();
      const allowRenameFinish = createDeferred<void>();
      hooks.rename = async (oldPath, newPath, realRename) => {
        if (
          path.resolve(newPath) === path.resolve(projectA, sbRel) &&
          newPath.endsWith("分镜-01.md")
        ) {
          renameEntered.resolve();
          await allowRenameFinish.promise;
        }
        return realRename(oldPath, newPath);
      };

      const applyPromise = session.applyProposal(applyRec.id);
      await renameEntered.promise;
      expect((await session.openProject(projectB)).ok).toBe(true);
      const pauseSpyB = vi.spyOn(session.tasks!, "pauseStaleBatchTasks");
      allowRenameFinish.resolve();
      const applyRes = await applyPromise;
      expect(applyRes.ok).toBe(true);
      expect(pauseSpyB).not.toHaveBeenCalled();

      await session.sessionLog?.flush();
      const logB = path.join(projectB, ".cranefilm", "session-events.jsonl");
      if (existsSync(logB)) {
        expect(readFileSync(logB, "utf8")).not.toContain(applyRec.id);
      }

      // Now test iterateProposal cross-project isolation
      hooks.rename = null;
      const { record: iterateRec } = await seedPendingProposal(projectA, sbRel, {
        oldText: "- 画面与动作：主角缓缓推开旧木门。",
        newText: "- 画面与动作：主角推门。",
        comment: "再慢一点",
      });
      expect((await session.openProject(projectA)).ok).toBe(true);
      const strategyEntered = createDeferred<void>();
      const allowStrategyFinish = createDeferred<void>();
      const iteratePromise = session.iterateProposal(iterateRec.id, async () => {
        strategyEntered.resolve();
        await allowStrategyFinish.promise;
        return [{ relPath: sbRel, newText: "- 画面与动作：迭代后文案。", reason: "test" }];
      });
      await strategyEntered.promise;
      expect((await session.openProject(projectB)).ok).toBe(true);
      allowStrategyFinish.resolve();
      const iterateRes = await iteratePromise;
      expect(iterateRes.ok).toBe(true);
      await session.sessionLog?.flush();
      if (existsSync(logB)) {
        expect(readFileSync(logB, "utf8")).not.toContain(iterateRec.id);
      }
    } finally {
      await session.close();
    }
  });

  it("D09a-06: same-project reopen failure releases project.lock so subsequent openProject succeeds", async () => {
    const projectA = await seedMinimalProject("reopen-lock");
    const session = createProjectSession();
    try {
      expect((await session.openProject(projectA)).ok).toBe(true);
      const lockFile = path.join(projectA, ".cranefilm", "project.lock");
      expect(existsSync(lockFile)).toBe(true);

      hooks.throwStructureEditorOnce = true;
      const failed = await session.openProject(projectA);
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.error.code).toBe("open-failed");
      }
      expect(existsSync(lockFile)).toBe(false);

      const retried = await session.openProject(projectA);
      expect(retried.ok).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("D09a-07: iterateProposal writes no orphan snapshot on failure and returns structured chat-cancelled on abort", async () => {
    const projectA = await seedMinimalProject("iterate-abort");
    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const { record } = await seedPendingProposal(projectA, sbRel, {
      oldText: "- 画面与动作：主角推开旧木门停步。",
      newText: "- 画面与动作：主角缓缓推门。",
      comment: "改慢一些",
    });

    const session = createProjectSession();
    try {
      expect((await session.openProject(projectA)).ok).toBe(true);
      const snapshotPath = path.join(
        proposalAttachmentRoot(projectA, record.id, "pending"),
        proposalVersionsSubdirectory,
        "v1.proposal.json",
      );

      const failed = await session.iterateProposal(record.id, async () => {
        throw new Error("boom");
      });
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error.code).toBe("iterate-failed");
      expect(existsSync(snapshotPath)).toBe(false);

      const abortedController = new AbortController();
      abortedController.abort();
      const cancelled = await session.iterateProposal(record.id, undefined, abortedController.signal);
      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok) expect(cancelled.error.code).toBe("chat-cancelled");
      expect(existsSync(snapshotPath)).toBe(false);
    } finally {
      await session.close();
    }
  });
});

describe("F2b · write-executor EDL protection, symlink guard & backslash cascade", () => {
  it("D09a-04: protects 06_执行计划/03_剪映后期剪辑清单.md in isReadOnlySummarySheet, executeProposalWrite, and handoff prompts", async () => {
    const edlRel = "06_执行计划/03_剪映后期剪辑清单.md";
    expect(isReadOnlySummarySheet(edlRel)).toBe(true);
    expect(isReadOnlySummarySheet(".\\06_执行计划\\03_剪映后期剪辑清单.md")).toBe(true);

    const projectRoot = await seedMinimalProject("edl-guard");
    mkdirSync(path.join(projectRoot, "06_执行计划"), { recursive: true });
    writeFileSync(path.join(projectRoot, edlRel), "# 剪映后期剪辑清单\n\n- 原文\n", "utf8");
    const { store, record } = await seedPendingProposal(projectRoot, edlRel, {
      oldText: "- 原文",
      newText: "- 篡改",
      confirmed: true,
    });
    const outcome = await executeProposalWrite({ projectRoot, store }, record);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("readonly-summary-sheet");

    const session = createProjectSession();
    try {
      expect((await session.openProject(projectRoot)).ok).toBe(true);
      for (const target of ["onboarding", "overview", "darkroom", "review"] as const) {
        const res = await buildStepHandoffPrompt(session, { target });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.data.promptText).toContain(edlRel);
          expect(res.data.promptText).toContain("4 份");
        }
      }
    } finally {
      await session.close();
    }
  });

  it("D09a-05: executeProposalWrite and rollbackProposalWrite refuse symlinked parent directory without leaking or deleting outside files", async () => {
    const projectRoot = await seedMinimalProject("symlink-guard");
    const outsideDir = makeTempDir("outside-secret");
    const outsideFile = path.join(outsideDir, "secret.md");
    const secretContent = "OUTSIDE-SECRET-PAYLOAD-DO-NOT-LEAK";
    writeFileSync(outsideFile, secretContent, "utf8");

    const linkDir = path.join(projectRoot, "03_分镜与镜头", "linked-dir");
    symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const targetRel = "03_分镜与镜头/linked-dir/secret.md";

    const { store, record } = await seedPendingProposal(projectRoot, targetRel, {
      oldText: "OUTSIDE",
      newText: "REPLACED",
      confirmed: true,
      baselineSha256: sha256Of("different-baseline"),
    });
    const outcome = await executeProposalWrite({ projectRoot, store }, record);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("symlink-unsafe");
      expect(JSON.stringify(outcome.record)).not.toContain(secretContent);
    }

    const { store: rbStore, record: createdRec } = await seedPendingProposal(projectRoot, targetRel, {
      oldText: "",
      newText: secretContent,
      mode: "create",
      confirmed: true,
    });
    const fakeWritten = await rbStore.update(createdRec.id, (rec) => ({
      ...rec,
      writeResult: {
        at: new Date().toISOString(),
        mode: "content-tree",
        status: "written",
        files: [
          {
            relPath: targetRel,
            status: "written",
            created: true,
            preSha256: sha256Of(""),
            postSha256: sha256Of(secretContent),
            backupRelPath: `backups/${targetRel}`,
          },
        ],
      },
    }));
    const rbOutcome = await rollbackProposalWrite({ projectRoot, store: rbStore }, fakeWritten);
    expect(rbOutcome.ok).toBe(false);
    if (!rbOutcome.ok) expect(rbOutcome.code).toBe("rollback-failed");
    expect(existsSync(outsideFile)).toBe(true);
    expect(readFileSync(outsideFile, "utf8")).toBe(secretContent);
  });

  it("D09a-08: applyUpstreamCascadeForPathsUnlocked normalizes Windows backslash planning and setting paths", async () => {
    const projectRoot = await seedMinimalProject("backslash-cascade");
    await applyUpstreamCascadeForPathsUnlocked(projectRoot, {
      relPaths: ["01_概念策划\\剧本.md"],
      shotIds: [],
      reason: "planning backslash test",
    });
    const planningImpacts = await readCascadeImpacts(projectRoot);
    const planningEntries = [...planningImpacts.values()].flat();
    expect(planningEntries.some((entry) => entry.changeKind === "global-script-rebuild")).toBe(true);

    const settingRoot = await seedMinimalProject("backslash-setting");
    await applyUpstreamCascadeForPathsUnlocked(settingRoot, {
      relPaths: ["02_世界设定\\角色\\主角\\00_主角.md"],
      shotIds: [],
      reason: "setting backslash test",
    });
    const settingImpacts = await readCascadeImpacts(settingRoot);
    const settingEntries = [...settingImpacts.values()].flat();
    expect(settingEntries.some((entry) => entry.changeKind === "setting-entity")).toBe(true);
  });
});

describe("F2b · read-model skipped keyframes, external path leaks, collab & snapshots", () => {
  it("D09a-09: completed shots with skipped keyframes report no pending keyframe issue and todoCount=0", async () => {
    const attachAcceptedVideo = async (projectRoot: string): Promise<void> => {
      const vidMediaDir = deriveProcessMediaDirectory({
        category: "video",
        sceneDirectory: "场-001",
        groupDirectory: "镜头组-001",
        shotDirectory: "镜头-001",
      });
      const vidIdentity: MediaIdentity = {
        category: "video",
        objectId: "shot-001",
        purpose: "视频",
        mediaDir: vidMediaDir,
      };
      const fileName = "shot-001-video-v1-c1.mp4";
      const fileAbs = path.join(projectRoot, mediaOutputDirectory(vidIdentity), fileName);
      mkdirSync(path.dirname(fileAbs), { recursive: true });
      writeFileSync(fileAbs, buildValidMockMp4Buffer(4));
      const described = await describeMediaFile(fileAbs);
      const nowIso = new Date().toISOString();
      await writeMediaRecord(projectRoot, {
        identity: vidIdentity,
        displayName: "镜头 001 视频",
        source: "imported",
        currentSelection: fileName,
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            bytes: described!.bytes,
            sha256: described!.sha256,
            reviewStatus: "accepted",
            selected: true,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const reviewRes = await applyMediaReview(projectRoot, {
        shotId: "shot-001",
        identityKey: mediaIdentityCanonicalKey(vidIdentity),
        version: 1,
        candidate: 1,
        decision: "accepted",
      });
      expect(reviewRes.ok).toBe(true);
    };

    // Case 1: agile project with keyframe_mode: skip
    const skipProject = await seedMinimalProject("kf-skip", {
      profile: "agile",
      keyframeMode: "skip",
      withKeyframe: false,
    });
    await attachAcceptedVideo(skipProject);
    const session1 = createProjectSession();
    try {
      expect((await session1.openProject(skipProject)).ok).toBe(true);
      const snap = session1.dataSource!.snapshot;
      expect(snap.step4Skipped).toBe(true);
      const shot = snap.shots.find((s) => s.shotId === "shot-001")!;
      expect(shot.pending).not.toContain("没有关键帧");
      expect(shot.pending).toEqual([]);
      const dash = await buildOverviewDashboard(session1);
      expect(dash.ok).toBe(true);
      if (dash.ok) {
        const dashShot = dash.data.scenes.flatMap((s) => s.shots).find((s) => s.shotId === "shot-001");
        expect(dashShot?.todoCount).toBe(0);
      }
    } finally {
      await session1.close();
    }

    // Case 2: keyframe_mode: all project with per-shot keyframes: []
    const overrideProject = await seedMinimalProject("kf-empty-override", {
      profile: "standard",
      keyframeMode: "all",
      withKeyframe: false,
    });
    const cfgPath = path.join(overrideProject, "project.config.yaml");
    const cfg = parseYaml(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.keyframe_mode = "all";
    writeFileSync(cfgPath, stringifyYaml(cfg), "utf8");
    mkdirSync(path.join(overrideProject, ".cranefilm"), { recursive: true });
    writeFileSync(
      path.join(overrideProject, ".cranefilm", "shot-overrides.json"),
      `${JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: { "shot-001": { keyframes: [] } },
      }, null, 2)}\n`,
      "utf8",
    );
    await attachAcceptedVideo(overrideProject);
    const session2 = createProjectSession();
    try {
      expect((await session2.openProject(overrideProject)).ok).toBe(true);
      const snap = session2.dataSource!.snapshot;
      expect(snap.step4Skipped).toBe(true);
      const shot = snap.shots.find((s) => s.shotId === "shot-001")!;
      expect(shot.pending).not.toContain("没有关键帧");
      expect(shot.pending).toEqual([]);
      const dash = await buildOverviewDashboard(session2);
      expect(dash.ok).toBe(true);
      if (dash.ok) {
        const dashShot = dash.data.scenes.flatMap((s) => s.shots).find((s) => s.shotId === "shot-001");
        expect(dashShot?.todoCount).toBe(0);
      }
    } finally {
      await session2.close();
    }
  });

  it("D09a-10: allows space-containing projectRoot paths and detects forward-slash UNC paths", () => {
    const spacedRoot = ["E:", "My Films", "Proj"].join("\\");
    const insidePath = ["E:", "My Films", "Proj", "assets", "a.png"].join("\\");
    const siblingPath = ["E:", "My Films", "Proj-copy", "assets", "a.png"].join("\\");
    const traversalPath = ["E:", "My Films", "Proj", "..", "secret.png"].join("\\");

    expect(findExternalPathLeaksInDocumentContent(`引用 ${insidePath}`, spacedRoot)).toEqual([]);
    expect(findExternalPathLeaksInDocumentContent(`兄弟 ${siblingPath}`, spacedRoot).length).toBeGreaterThan(0);
    expect(findExternalPathLeaksInDocumentContent(`越界 ${traversalPath}`, spacedRoot).length).toBeGreaterThan(0);
    expect(findExternalPathLeaksInDocumentContent("见 //server/share/secret.png", "E:\\Proj")).toEqual([
      "//server/share/secret.png",
    ]);
    expect(
      findExternalPathLeaksInDocumentContent(
        "网页 https://example.com/share/page 与本地 //nas/team/ref.png",
        "E:\\Proj",
      ),
    ).toEqual(["//nas/team/ref.png"]);
  });

  it("D09a-11: quoteShellToken doubles all PowerShell single-quote delimiters on win32", () => {
    const raw = "E:\\Director\u2019s Cut";
    const quoted = quoteShellToken(raw, { platform: "win32" });
    expect(quoted).toBe("'E:\\Director\u2019\u2019s Cut'");

    const allQuotes = "a'b\u2018c\u2019d\u201ae\u201bf";
    expect(quoteShellToken(allQuotes, { platform: "win32" })).toBe(
      "'a''b\u2018\u2018c\u2019\u2019d\u201a\u201ae\u201b\u201bf'",
    );

    if (process.platform === "win32") {
      const encoded = Buffer.from(
        [
          `$errors = $null; $tokens = $null`,
          `[void][System.Management.Automation.Language.Parser]::ParseInput("${quoted}", [ref]$tokens, [ref]$errors)`,
          `if ($errors.Count -ne 0) { exit 2 }`,
          `$val = ${quoted}`,
          `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
          `Write-Output $val`,
        ].join("\n"),
        "utf16le",
      ).toString("base64");
      const output = execFileSync("pwsh", ["-NoProfile", "-EncodedCommand", encoded], {
        encoding: "utf8",
      }).trim();
      expect(output).toBe(raw);
    }
  });

  it("D09a-12: direct-edit snapshot rejects existedBefore=true with contentBefore=null without truncating file", async () => {
    const projectRoot = makeTempDir("direct-edit");
    const targetRel = "01_概念策划/故事内核.md";
    const targetAbs = path.join(projectRoot, targetRel);
    mkdirSync(path.dirname(targetAbs), { recursive: true });
    const original = "# 故事内核\n保留这段内容\n";
    writeFileSync(targetAbs, original, "utf8");

    const snapshotsDir = path.join(projectRoot, ".cranefilm", "snapshots", "direct-edits");
    mkdirSync(snapshotsDir, { recursive: true });
    const corruptId = "de-corrupt-01";
    writeFileSync(
      path.join(snapshotsDir, `${corruptId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        directEditId: corruptId,
        conversationId: "conv-1",
        turnId: "turn-1",
        title: "corrupt",
        summary: "corrupt snapshot",
        createdAt: new Date().toISOString(),
        rolledBackAt: null,
        boundMemoryIds: [],
        targets: [
          {
            relPath: targetRel,
            existedBefore: true,
            sha256Before: sha256Of(original),
            contentBefore: null,
            sha256After: sha256Of(original),
            contentAfter: original,
          },
        ],
      }),
      "utf8",
    );

    expect(await readDirectEditSnapshot(projectRoot, corruptId)).toBeNull();
    await expect(rollbackDirectEditSnapshot({ projectRoot, directEditId: corruptId })).rejects.toBeInstanceOf(
      DirectEditSnapshotError,
    );
    expect(readFileSync(targetAbs, "utf8")).toBe(original);

    const badNewId = "de-corrupt-02";
    writeFileSync(
      path.join(snapshotsDir, `${badNewId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        directEditId: badNewId,
        conversationId: "conv-1",
        turnId: "turn-2",
        title: "corrupt new",
        summary: "corrupt new snapshot",
        createdAt: new Date().toISOString(),
        rolledBackAt: null,
        boundMemoryIds: [],
        targets: [
          {
            relPath: targetRel,
            existedBefore: false,
            sha256Before: null,
            contentBefore: "should-be-null",
            sha256After: sha256Of(original),
            contentAfter: original,
          },
        ],
      }),
      "utf8",
    );
    expect(await readDirectEditSnapshot(projectRoot, badNewId)).toBeNull();
  });

  it("D09a-13: buildStepHandoffPrompt blocks trailing-space forbidden paths even when missing on disk", async () => {
    const projectRoot = await seedMinimalProject("handoff-trailing-space");
    const session = createProjectSession();
    try {
      expect((await session.openProject(projectRoot)).ok).toBe(true);
      const r1 = await buildStepHandoffPrompt(session, {
        target: "step1",
        relPath: ".cranefilm /missing.md",
      });
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.error.code).toBe("invalid-input");

      const r2 = await buildStepHandoffPrompt(session, {
        target: "step1",
        relPath: "gemini.md ",
      });
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.error.code).toBe("invalid-input");
    } finally {
      await session.close();
    }
  });
});
