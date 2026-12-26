import { execFile } from "node:child_process";
import { createHash, type BinaryLike, type BinaryToTextEncoding } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import fs from "fs-extra";
import { afterEach, describe, expect, test, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  mockNoJianyingRunning: false,
  jycryptoMode: "off" as "off" | "ok" | "empty-output" | "missing-output",
  overrideDllSentinel: "FAKE_VIDEOEDITOR_DLL_SENTINEL",
  overrideDllSha256: ""
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const wrappedCreateHash = ((...callArgs: unknown[]) => {
    if (callArgs[0] === "sha256" && mockState.overrideDllSha256.length > 0) {
      const realHash = actual.createHash("sha256");
      let sawDllSentinel = false;
      const proxyHash = {
        update(data: unknown, encoding?: unknown) {
          if (
            (Buffer.isBuffer(data) && data.toString("utf8") === mockState.overrideDllSentinel) ||
            data === mockState.overrideDllSentinel
          ) {
            sawDllSentinel = true;
          }
          if (encoding !== undefined) {
            realHash.update(data as string, encoding as BufferEncoding);
          } else {
            realHash.update(data as BinaryLike);
          }
          return proxyHash;
        },
        digest(encoding?: unknown) {
          if (sawDllSentinel) {
            return mockState.overrideDllSha256;
          }
          return encoding !== undefined
            ? realHash.digest(encoding as BinaryToTextEncoding)
            : realHash.digest();
        }
      };
      return proxyHash;
    }
    return (actual.createHash as (...inner: unknown[]) => unknown)(...callArgs);
  }) as typeof actual.createHash;
  return {
    ...actual,
    default: {
      ...actual,
      createHash: wrappedCreateHash
    },
    createHash: wrappedCreateHash
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const nodeFs = await import("node:fs");
  const wrappedExecFileSync = ((...callArgs: unknown[]) => {
    const file = callArgs[0];
    if (mockState.mockNoJianyingRunning && typeof file === "string" && file.toLowerCase() === "tasklist") {
      return "";
    }
    return (actual.execFileSync as (...inner: unknown[]) => unknown)(...callArgs);
  }) as typeof actual.execFileSync;
  const wrappedSpawnSync = ((...callArgs: unknown[]) => {
    const command = callArgs[0];
    const args = Array.isArray(callArgs[1]) ? callArgs[1] : [];
    if (mockState.jycryptoMode !== "off" && typeof command === "string" && command.toLowerCase().includes("jycrypto")) {
      if (args[0] === "self") {
        return { status: 0, stdout: "match=1\n", stderr: "" };
      }
      if (args[0] === "enc" && typeof args[2] === "string") {
        if (mockState.jycryptoMode === "ok") {
          nodeFs.writeFileSync(args[2], "ENCRYPTED_STUB_PAYLOAD", "utf8");
        } else if (mockState.jycryptoMode === "empty-output") {
          nodeFs.writeFileSync(args[2], "", "utf8");
        }
        return { status: 0, stdout: "roundtrip=1\n", stderr: "" };
      }
    }
    return (actual.spawnSync as (...inner: unknown[]) => unknown)(...callArgs);
  }) as typeof actual.spawnSync;
  return {
    ...actual,
    default: {
      ...actual,
      execFileSync: wrappedExecFileSync,
      spawnSync: wrappedSpawnSync
    },
    execFileSync: wrappedExecFileSync,
    spawnSync: wrappedSpawnSync
  };
});

import { renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import {
  bindDreaminaCanvas,
  dreaminaBindingsPath,
  upsertDreaminaReference
} from "../src/lib/dreamina-bindings.js";
import { createProject } from "../src/lib/init.js";
import {
  buildDraftPlan,
  generateJianyingDraft,
  renderJianyingDraftSummary,
  SUPPORTED_JIANYING_VERSIONS
} from "../src/lib/jianying-draft.js";
import {
  backupFormatId,
  backupManifestFileName,
  backupManifestSchemaVersion,
  createMediaBackup,
  isSafeAbsoluteRewriteRoot,
  renderBackupManifest,
  restoreMediaBackup
} from "../src/lib/media-backup.js";
import {
  allocateMediaTarget,
  listMediaRecords,
  markShotVideoProgress,
  mediaBatchRecordPath,
  mediaOutputDirectory,
  mediaRecordPath,
  readMediaRecord,
  renderMediaRecord,
  reserveMediaBatch,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { PROJECT_WRITE_LOCK_REL_PATH } from "../src/lib/project-file-lock.js";
import {
  ingestResearchInbox,
  ingestResearchSource,
  MAX_RESEARCH_LOCAL_FILE_BYTES
} from "../src/lib/research.js";
import {
  checkRoughCutPlan,
  exportMediaPack,
  refreshRoughCutPlan,
  ROUGH_CUT_PLAN_FILE
} from "../src/lib/roughcut.js";

const execFileAsync = promisify(execFile);
const CLI_DIST = path.resolve(import.meta.dirname, "..", "dist", "index.js");
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  mockState.mockNoJianyingRunning = false;
  mockState.jycryptoMode = "off";
  mockState.overrideDllSha256 = "";
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix = "avw-p1-s25-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd,
      env: { ...process.env, AVW_NON_INTERACTIVE: "1" },
      windowsHide: true
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? ""
    };
  }
}

function minimalMp4(durationMs: number): Buffer {
  const mvhdBody = Buffer.concat([
    Buffer.from([0x00, 0, 0, 0]),
    Buffer.alloc(8),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(1000);
      return b;
    })(),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(durationMs);
      return b;
    })()
  ]);
  const mvhd = Buffer.concat([
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(mvhdBody.length + 8);
      return b;
    })(),
    Buffer.from("mvhd"),
    mvhdBody
  ]);
  const moovHeader = Buffer.alloc(8);
  moovHeader.writeUInt32BE(mvhd.length + 8);
  moovHeader.write("moov", 4);
  const ftypHeader = Buffer.alloc(8);
  ftypHeader.writeUInt32BE(16);
  ftypHeader.write("ftyp", 4);
  return Buffer.concat([ftypHeader, Buffer.from("isomiso2"), moovHeader, mvhd]);
}

async function seedProjectWithShot(startFrom: "research" | "script" = "script"): Promise<string> {
  const root = await makeTempDir("avw-p1-s25-proj-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "s25-project",
    ide: "codex",
    pack: "official-ai-video",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom
  });
  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001 场总览\n", "utf8");
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"),
    "# 镜头组-001 镜头组总览\n",
    "utf8"
  );
  const shotDir = path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
  await fs.outputFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：开场",
      "",
      "- 观看顺序：1",
      "- 目标时长：6 秒",
      "",
      renderAutoBlock("分镜速览", "（待刷新）"),
      "",
      renderAutoBlock("图片提示词", "（待刷新）"),
      "",
      renderManualBlock("视频提示词前段", "电影写实光影。"),
      "",
      renderAutoBlock("镜头段拼装", "（待拼装）"),
      "",
      renderManualBlock("视频提示词后段", "无配乐、无字幕。"),
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **画面与动作**：林青推开木门。",
      "",
      "## 二、关键帧",
      "",
      "本段没有单独关键帧。",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，林青推开木门。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );
  return projectRoot;
}

async function seedAcceptedVideoOnDisk(projectRoot: string, shotId: string, fileName: string, durationMs = 2000): Promise<string> {
  const identity: MediaIdentity = { category: "video", objectId: shotId, purpose: "视频" };
  const record: MediaRecord = {
    identity,
    displayName: `${shotId} 视频`,
    source: "generated",
    currentSelection: fileName,
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true
      }
    ],
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z"
  };
  await fs.outputFile(path.join(projectRoot, mediaRecordPath(identity)), renderMediaRecord(record), "utf8");
  const absVideo = path.join(projectRoot, ...mediaOutputDirectory(identity).split("/"), fileName);
  await fs.outputFile(absVideo, minimalMp4(durationMs));
  return absVideo;
}

async function seedJianyingSandbox(draftIds = 1): Promise<{
  sandbox: string;
  jianyingDir: string;
  draftsRoot: string;
  jycryptoPath: string;
  indexFilePath: string;
}> {
  const sandbox = await makeTempDir("avw-p1-s25-jy-");
  const jianyingDir = path.join(sandbox, "jianying");
  const draftsRoot = path.join(sandbox, "drafts");
  const jycryptoPath = path.join(sandbox, "jycrypto.exe");
  const indexFilePath = path.join(sandbox, "root_meta_info.json");
  await fs.outputFile(path.join(jianyingDir, "videoeditor.dll"), mockState.overrideDllSentinel, "utf8");
  await fs.outputFile(jycryptoPath, "stub", "utf8");
  await fs.ensureDir(draftsRoot);
  await fs.outputFile(
    indexFilePath,
    JSON.stringify({
      all_draft_store: [
        {
          draft_name: "既有草稿",
          draft_fold_path: path.join(draftsRoot, "old").replaceAll("\\", "/"),
          draft_id: "OLD-DRAFT",
          draft_root_path: draftsRoot.replaceAll("\\", "/"),
          tm_duration: 1_000_000
        }
      ],
      draft_ids: draftIds,
      root_path: sandbox.replaceAll("\\", "/")
    }),
    "utf8"
  );
  mockState.mockNoJianyingRunning = true;
  mockState.overrideDllSha256 = SUPPORTED_JIANYING_VERSIONS[0]!.sha256;
  return { sandbox, jianyingDir, draftsRoot, jycryptoPath, indexFilePath };
}

describe("Stage 2 Batch S2-5: U-030 & U-031 jycrypto UTF-16 & jianying-draft hardening", () => {
  test("U-030: jycrypto.cpp uses UTF-16 Windows I/O and writes ciphertext before reporting roundtrip=1", async () => {
    const cpp = await fs.readFile(path.join(REPO_ROOT, "apps", "cli", "vendor", "jycrypto.cpp"), "utf8");
    expect(cpp).toContain("GetCommandLineW");
    expect(cpp).toContain("CommandLineToArgvW");
    expect(cpp).toContain("_wgetenv(L\"JY_DIR\")");
    expect(cpp).toContain("CreateFileW");
    expect(cpp).toContain("FlushFileBuffers");
    const encSection = cpp.slice(cpp.indexOf('else if (mode == L"enc")'));
    const writePos = encSection.indexOf("write_text(outp, e)");
    const roundtripPrintPos = encSection.indexOf("roundtrip=1");
    expect(writePos).toBeGreaterThan(-1);
    expect(roundtripPrintPos).toBeGreaterThan(writePos);
  });

  test("U-030: generateJianyingDraft rejects empty or missing ciphertext even when jycrypto prints roundtrip=1", async () => {
    const projectRoot = await seedProjectWithShot();
    await seedAcceptedVideoOnDisk(projectRoot, "shot-001", "shot-001_v001_c01.mp4");
    await refreshRoughCutPlan(projectRoot);
    const jy = await seedJianyingSandbox(1);

    for (const badMode of ["empty-output", "missing-output"] as const) {
      mockState.jycryptoMode = badMode;
      const draftName = `draft-${badMode}`;
      const res = await generateJianyingDraft({
        projectRoot,
        jianyingDir: jy.jianyingDir,
        jycryptoPath: jy.jycryptoPath,
        draftsRoot: jy.draftsRoot,
        indexFilePath: jy.indexFilePath,
        draftName
      });
      expect(res.ok).toBe(false);
      expect(res.draftDir).toBeNull();
      expect(res.indexRegistered).toBe(false);
      expect(await fs.pathExists(path.join(jy.draftsRoot, draftName))).toBe(false);
    }
  });

  test("U-031: rejects dangling symlink draftDir, preserves monotonic draft_ids, serializes concurrent index updates, and avoids misleading summary on index write failure", async () => {
    const projectRoot = await seedProjectWithShot();
    await seedAcceptedVideoOnDisk(projectRoot, "shot-001", "shot-001_v001_c01.mp4");
    await refreshRoughCutPlan(projectRoot);
    const jy = await seedJianyingSandbox(10);
    mockState.jycryptoMode = "ok";

    // 1. Dangling symlink at <draftsRoot>/<draftName> is rejected without touching external path
    const missingExternal = path.join(jy.sandbox, "dangling-target-missing");
    const danglingDraft = path.join(jy.draftsRoot, "draft-dangling");
    await fs.symlink(missingExternal, danglingDraft, process.platform === "win32" ? "junction" : "dir");
    const danglingRes = await generateJianyingDraft({
      projectRoot,
      jianyingDir: jy.jianyingDir,
      jycryptoPath: jy.jycryptoPath,
      draftsRoot: jy.draftsRoot,
      indexFilePath: jy.indexFilePath,
      draftName: "draft-dangling"
    });
    expect(danglingRes.ok).toBe(false);
    expect(danglingRes.issues.some((issue) => issue.message.includes("符号链接"))).toBe(true);
    expect(await fs.pathExists(missingExternal)).toBe(false);

    // 2. Concurrent draft generations serialize root_meta_info.json updates & keep monotonic draft_ids (10)
    const [resA, resB] = await Promise.all([
      generateJianyingDraft({
        projectRoot,
        jianyingDir: jy.jianyingDir,
        jycryptoPath: jy.jycryptoPath,
        draftsRoot: jy.draftsRoot,
        indexFilePath: jy.indexFilePath,
        draftName: "draft-concurrent-a"
      }),
      generateJianyingDraft({
        projectRoot,
        jianyingDir: jy.jianyingDir,
        jycryptoPath: jy.jycryptoPath,
        draftsRoot: jy.draftsRoot,
        indexFilePath: jy.indexFilePath,
        draftName: "draft-concurrent-b"
      })
    ]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resA.indexRegistered).toBe(true);
    expect(resB.indexRegistered).toBe(true);

    const parsedIndex = (await fs.readJson(jy.indexFilePath)) as {
      all_draft_store: Array<{ draft_name: string }>;
      draft_ids: number;
    };
    const names = parsedIndex.all_draft_store.map((item) => item.draft_name);
    expect(names).toContain("既有草稿");
    expect(names).toContain("draft-concurrent-a");
    expect(names).toContain("draft-concurrent-b");
    expect(parsedIndex.draft_ids).toBe(10);

    // 3. Index write failure sets indexRegistered: false and summary does NOT falsely claim registered
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(((src: unknown, dest: unknown) => {
      if (String(dest) === jy.indexFilePath) {
        return Promise.reject(Object.assign(new Error("simulated index write EIO"), { code: "EIO" }));
      }
      return (origRename as (a: unknown, b: unknown) => Promise<void>)(src, dest);
    }) as typeof fs.rename);

    const failedIndexRes = await generateJianyingDraft({
      projectRoot,
      jianyingDir: jy.jianyingDir,
      jycryptoPath: jy.jycryptoPath,
      draftsRoot: jy.draftsRoot,
      indexFilePath: jy.indexFilePath,
      draftName: "draft-index-fail"
    });
    expect(failedIndexRes.ok).toBe(false);
    expect(failedIndexRes.draftDir).not.toBeNull();
    expect(failedIndexRes.indexRegistered).toBe(false);
    const summary = renderJianyingDraftSummary(failedIndexRes);
    expect(summary).not.toContain("已注册剪映索引");
    expect(summary).toContain("未注册到剪映索引");
  });
});

describe("Stage 2 Batch S2-5: U-034 media-backup fromRoot, target guard, source lock & restore lock", () => {
  test("U-034: rejects relative/broad fromRoot in rewriteRestoredReferences, blocks non-empty backup target by default, and locks brand-new restore targets", async () => {
    expect(isSafeAbsoluteRewriteRoot("outputs")).toBe(false);
    expect(isSafeAbsoluteRewriteRoot("shot")).toBe(false);
    expect(isSafeAbsoluteRewriteRoot("C:\\")).toBe(false);
    expect(isSafeAbsoluteRewriteRoot("/")).toBe(false);
    expect(isSafeAbsoluteRewriteRoot("/tmp")).toBe(false);
    expect(isSafeAbsoluteRewriteRoot(["", "opt", "demo", "project"].join("/"))).toBe(true);
    expect(isSafeAbsoluteRewriteRoot(["D:", "demo", "project"].join("\\"))).toBe(true);

    const root = await makeTempDir("avw-p1-s25-bkp-");
    const projectRoot = path.join(root, "src-project");
    const backupRoot = path.join(root, "backup-out");
    await fs.outputFile(path.join(projectRoot, "project.config.yaml"), "pack: official-ai-video\n", "utf8");
    await fs.outputFile(
      path.join(projectRoot, "工作记录/生成记录/说明.md"),
      "这里提到 outputs 目录和 shot 镜头，不该被相对路径改写。\n",
      "utf8"
    );

    // 1. Non-empty backupRoot rejected unless allowNonEmpty: true
    await fs.outputFile(path.join(backupRoot, "stale.txt"), "old", "utf8");
    await expect(createMediaBackup(projectRoot, backupRoot)).rejects.toThrow(/非空/u);
    const allowedRes = await createMediaBackup(projectRoot, backupRoot, { allowNonEmpty: true });
    expect(allowedRes.manifest.entries.length).toBeGreaterThan(0);

    // 2. Tamper manifest sourceProjectRoot to relative token "outputs" -> restore must NOT clobber "outputs" in docs
    const manifestPath = path.join(backupRoot, backupManifestFileName);
    const tamperedManifest = renderBackupManifest({
      ...allowedRes.manifest,
      format: backupFormatId,
      schemaVersion: backupManifestSchemaVersion,
      sourceProjectRoot: "outputs"
    });
    await fs.writeFile(manifestPath, tamperedManifest, "utf8");

    const restoredRoot = path.join(root, "restored-fresh");
    const restoreReport = await restoreMediaBackup(backupRoot, restoredRoot);
    expect(restoreReport.ok).toBe(true);
    expect(restoreReport.rewrittenReferences).toEqual([]);
    const restoredDoc = await fs.readFile(path.join(restoredRoot, "工作记录/生成记录/说明.md"), "utf8");
    expect(restoredDoc).toContain("这里提到 outputs 目录和 shot 镜头");

    // 3. Aborted restore to brand-new target creates zero directories
    const badBackup = path.join(root, "bad-backup");
    await fs.ensureDir(badBackup);
    const abortedTarget = path.join(root, "never-created-target");
    const aborted = await restoreMediaBackup(badBackup, abortedTarget);
    expect(aborted.ok).toBe(false);
    expect(aborted.aborted).toBe(true);
    expect(await fs.pathExists(abortedTarget)).toBe(false);

    // 4. createMediaBackup genuinely waits on external project-write lock on sourceRoot
    const lockFile = path.join(projectRoot, PROJECT_WRITE_LOCK_REL_PATH);
    await fs.outputJson(lockFile, {
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: new Date().toISOString(),
      heartbeatMs: 5000
    });
    const backup2 = path.join(root, "backup-locked");
    let backupDone = false;
    const backupPromise = createMediaBackup(projectRoot, backup2).then(() => {
      backupDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(backupDone).toBe(false);
    await fs.remove(lockFile);
    await backupPromise;
    expect(backupDone).toBe(true);

    // 5. Symlink targetRoot pointing outside projectRoot is rejected
    const symTarget = path.join(root, "sym-backup-target");
    const extTarget = path.join(root, "ext-backup-target");
    await fs.ensureDir(extTarget);
    await fs.symlink(extTarget, symTarget, process.platform === "win32" ? "junction" : "dir");
    await expect(createMediaBackup(projectRoot, symTarget)).rejects.toThrow(/non-symlink directory/iu);
  });
});

describe("Stage 2 Batch S2-5: U-035 roughcut availability, atomic/symlink guards & buildDraftPlan error order", () => {
  test("U-035: undownloaded, pruned, and deleted-on-disk videos are marked missing; buildDraftPlan reports missing file before duration failure; symlink roughcut plan rejected", async () => {
    const projectRoot = await seedProjectWithShot();

    // 1. mark-generated (accepted + not-downloaded) -> missing (未下载), never ✅ 可用
    await markShotVideoProgress({ projectRoot, shot: "shot-001", status: "passed" });
    const notDownloadedPlan = await refreshRoughCutPlan(projectRoot);
    expect(notDownloadedPlan.rows[0]?.availability).toBe("missing");
    expect(notDownloadedPlan.rows[0]?.missingReason).toBe("not-downloaded");
    expect(notDownloadedPlan.rows[0]?.videoFile).toBeNull();
    const docNotDl = await fs.readFile(path.join(projectRoot, ROUGH_CUT_PLAN_FILE), "utf8");
    expect(docNotDl).toContain("❌ 缺素材（未下载）");
    expect(docNotDl).not.toContain("✅ 可用");

    // exportMediaPack does not crash on not-downloaded shot
    const packOut = path.join(path.dirname(projectRoot), "pack-not-dl");
    const packed = await exportMediaPack(projectRoot, packOut);
    expect(packed.ok).toBe(true);

    // 2. Pruned video -> missing (已清理)
    const identity: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };
    const prunedCandidate: MediaCandidateRecord = {
      version: 2,
      candidate: 1,
      fileName: "镜头-001_v002_c01.mp4",
      platformStatus: "completed",
      downloadStatus: "pruned",
      reviewStatus: "accepted",
      selected: true
    };
    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "镜头-001 视频",
      source: "generated",
      currentSelection: prunedCandidate.fileName,
      candidates: [prunedCandidate],
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z"
    });
    const prunedPlan = await refreshRoughCutPlan(projectRoot);
    expect(prunedPlan.rows[0]?.availability).toBe("missing");
    expect(prunedPlan.rows[0]?.missingReason).toBe("pruned");
    expect(await fs.readFile(path.join(projectRoot, ROUGH_CUT_PLAN_FILE), "utf8")).toContain("❌ 缺素材（已清理）");

    // 3. Video existed during refreshRoughCutPlan, then deleted on disk -> buildDraftPlan reports "不存在" (NOT "时长探测失败")
    const absVideo = await seedAcceptedVideoOnDisk(projectRoot, "镜头-001", "镜头-001_v003_c01.mp4", 3000);
    await refreshRoughCutPlan(projectRoot);
    await fs.remove(absVideo);
    const checked = await checkRoughCutPlan(projectRoot);
    expect(checked.rows[0]?.missingReason).toBe("file-missing");
    const draftPlan = await buildDraftPlan(projectRoot, "missing-video-draft");
    expect(draftPlan.segments).toHaveLength(0);
    expect(draftPlan.skipped[0]?.reason).toContain("不存在");
    expect(draftPlan.skipped[0]?.reason).not.toContain("时长探测失败");

    // Refreshing after deletion marks ❌ 缺素材（文件缺失）
    const refreshedMissing = await refreshRoughCutPlan(projectRoot);
    expect(refreshedMissing.rows[0]?.availability).toBe("missing");
    expect(refreshedMissing.rows[0]?.missingReason).toBe("file-missing");
    expect(await fs.readFile(path.join(projectRoot, ROUGH_CUT_PLAN_FILE), "utf8")).toContain("❌ 缺素材（文件缺失）");

    // 4. Symlinked 06_执行计划/00_粗剪顺序表.md is rejected without touching external target
    const outsideDir = await makeTempDir("avw-p1-s25-rc-out-");
    const externalSentinel = path.join(outsideDir, "00_粗剪顺序表.md");
    await fs.writeFile(externalSentinel, "EXTERNAL_UNTOUCHED", "utf8");
    const step6Dir = path.join(projectRoot, "06_执行计划");
    await fs.remove(step6Dir);
    await fs.symlink(outsideDir, step6Dir, process.platform === "win32" ? "junction" : "dir");
    await expect(refreshRoughCutPlan(projectRoot)).rejects.toThrow(/符号链接/u);
    expect(await fs.readFile(externalSentinel, "utf8")).toBe("EXTERNAL_UNTOUCHED");
  });
});

describe("Stage 2 Batch S2-5: U-037 research local ingest credential/internal-dir/size guards & honest auth_material_excluded", () => {
  test("U-037: blocks credential filenames, embedded secrets, internal dirs, and >50MB files; marks binary auth_material_excluded honestly", async () => {
    const projectRoot = await seedProjectWithShot("research");
    const externalDir = await makeTempDir("avw-p1-s25-res-ext-");

    // 1. Credential filenames blocked via ingestResearchSource & ingestResearchInbox
    for (const badName of ["cookies.json", "credentials.json", ".env", "id_rsa", "auth_token.txt"]) {
      const f = path.join(externalDir, badName);
      await fs.writeFile(f, "benign placeholder content\n", "utf8");
      await expect(
        ingestResearchSource({
          projectRoot,
          source: f,
          platform: "auto",
          runtime: "ide-inbox",
          withComments: false,
          commentLimit: 0
        }),
        badName
      ).rejects.toThrow(/凭证\/密钥类文件名/u);
    }

    // 2. Innocuous-named files with secret content blocked without echoing raw secret
    const fakeSecretValue = ["demo", "Bearer", "998877665544332211"].join("_");
    const secretCases: Array<{ name: string; content: string }> = [
      { name: "note-bearer.txt", content: `Header\n${["Authorization", ": Bearer ", fakeSecretValue].join("")}\n` },
      { name: "note-cookie.txt", content: `${["Cookie", ": session=", fakeSecretValue].join("")}\n` },
      { name: "note-json.json", content: JSON.stringify({ [["access", "token"].join("_")]: fakeSecretValue }) },
      {
        name: "note-pem.txt",
        content: [
          ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
          fakeSecretValue,
          ["-----END ", "RSA PRIVATE KEY-----"].join("")
        ].join("\n")
      }
    ];
    for (const sc of secretCases) {
      const f = path.join(externalDir, sc.name);
      await fs.writeFile(f, sc.content, "utf8");
      let caughtMessage = "";
      try {
        await ingestResearchSource({
          projectRoot,
          source: f,
          platform: "auto",
          runtime: "ide-inbox",
          withComments: false,
          commentLimit: 0
        });
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMessage, sc.name).toContain("安全拦截");
      expect(caughtMessage, sc.name).not.toContain(fakeSecretValue);
    }

    // Inbox rejects credential file too
    const inboxDir = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxDir);
    await fs.writeFile(path.join(inboxDir, "cookies.json"), "{}", "utf8");
    await expect(ingestResearchInbox({ projectRoot })).rejects.toThrow(/凭证\/密钥类文件名/u);
    await fs.remove(path.join(inboxDir, "cookies.json"));

    // 3. Internal project dirs blocked (.git, .cranefilm, .libtv)
    for (const dirName of [".git", ".cranefilm", ".libtv"]) {
      const internalFile = path.join(projectRoot, dirName, "state-note.txt");
      await fs.outputFile(internalFile, "internal state\n", "utf8");
      await expect(
        ingestResearchSource({
          projectRoot,
          source: internalFile,
          platform: "auto",
          runtime: "ide-inbox",
          withComments: false,
          commentLimit: 0
        }),
        dirName
      ).rejects.toThrow(/项目内部受控目录/u);
    }

    // 4. Oversized file (>50 MB) blocked
    const hugeFile = path.join(externalDir, "oversized.txt");
    await fs.writeFile(hugeFile, "", "utf8");
    await fsp.truncate(hugeFile, MAX_RESEARCH_LOCAL_FILE_BYTES + 1);
    await expect(
      ingestResearchSource({
        projectRoot,
        source: hugeFile,
        platform: "auto",
        runtime: "ide-inbox",
        withComments: false,
        commentLimit: 0
      })
    ).rejects.toThrow(/50 MB/u);
    await fs.remove(hugeFile);

    // Zero SRC-xxxx dirs created by all rejected attempts above
    const libDir = path.join(projectRoot, "00_前期研究", "_资料库");
    const libEntries = (await fs.pathExists(libDir)) ? await fs.readdir(libDir) : [];
    expect(libEntries.filter((name) => /^SRC-\d{4}$/u.test(name))).toEqual([]);

    // 5. Benign text file -> auth_material_excluded: true; binary .png -> auth_material_excluded: false
    const cleanMd = path.join(externalDir, "story-secret.md");
    await fs.writeFile(cleanMd, "# 剧情秘密设定\n普通故事资料，不含任何凭据。\n", "utf8");
    const mdRes = await ingestResearchSource({
      projectRoot,
      source: cleanMd,
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });
    const mdMeta = (await fs.readJson(path.join(projectRoot, mdRes.sourceRoot, "metadata.json"))) as Record<string, unknown>;
    expect(mdMeta.auth_material_excluded).toBe(true);
    expect(mdMeta.auth_scan_status).toBe("verified-text-clean");

    const cleanPng = path.join(externalDir, "mood-ref.png");
    await fs.writeFile(cleanPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const pngRes = await ingestResearchSource({
      projectRoot,
      source: cleanPng,
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });
    const pngMeta = (await fs.readJson(path.join(projectRoot, pngRes.sourceRoot, "metadata.json"))) as Record<string, unknown>;
    expect(pngMeta.auth_material_excluded).toBe(false);
    expect(pngMeta.auth_scan_status).toBe("filename-only-unverified-binary");
  });
});

describe("Stage 2 Batch S2-5: U-038 & U-044 media-records collision guard, wx batching & symlink protection", () => {
  test("U-038 & U-044: blocks cross-category collision, enforces wx batch creation & allocateMediaTarget/listMediaRecords symlink boundaries", async () => {
    const root = await makeTempDir("avw-p1-s25-mr-");
    const projectRoot = path.join(root, "project");
    await fs.ensureDir(projectRoot);

    const charIdentity: MediaIdentity = { category: "character", objectId: "老陈", purpose: "造型-01" };
    const propIdentity: MediaIdentity = { category: "prop", objectId: "老陈", purpose: "造型-01" };

    await writeMediaRecord(projectRoot, {
      identity: charIdentity,
      displayName: "角色 老陈",
      source: "generated",
      candidates: [],
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z"
    });

    // Cross-category read/write/reserve on same stem must fail closed without clobbering character record
    await expect(readMediaRecord(projectRoot, propIdentity)).rejects.toThrow(/类别不同|文件名冲突/u);
    await expect(
      writeMediaRecord(projectRoot, {
        identity: propIdentity,
        displayName: "道具 老陈",
        source: "generated",
        candidates: [],
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z"
      })
    ).rejects.toThrow(/类别不同|文件名冲突/u);
    await expect(
      reserveMediaBatch(projectRoot, {
        identity: propIdentity,
        mode: "generate",
        prompt: "collide",
        references: [],
        candidates: [],
        sources: []
      })
    ).rejects.toThrow(/类别不同|文件名冲突/u);

    const stillChar = await readMediaRecord(projectRoot, charIdentity);
    expect(stillChar?.identity.category).toBe("character");

    // Concurrent reserveMediaBatch yields distinct versions via lock + wx exclusive creation
    const [b1, b2] = await Promise.all([
      reserveMediaBatch(projectRoot, {
        identity: charIdentity,
        mode: "generate",
        prompt: "p1",
        references: [],
        candidates: [],
        sources: []
      }),
      reserveMediaBatch(projectRoot, {
        identity: charIdentity,
        mode: "generate",
        prompt: "p2",
        references: [],
        candidates: [],
        sources: []
      })
    ]);
    expect(new Set([b1.version, b2.version]).size).toBe(2);
    expect(await fs.pathExists(path.join(projectRoot, mediaBatchRecordPath(charIdentity, b1.version)))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, mediaBatchRecordPath(charIdentity, b2.version)))).toBe(true);

    // allocateMediaTarget rejects symlinked output dir without writing outside
    const outsideOut = path.join(root, "outside-media-out");
    await fs.ensureDir(outsideOut);
    const outParent = path.join(projectRoot, "outputs");
    await fs.symlink(outsideOut, outParent, process.platform === "win32" ? "junction" : "dir");
    await expect(allocateMediaTarget(projectRoot, charIdentity, 1, ".png")).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideOut)).toEqual([]);
    await fs.remove(outParent);

    // U-044: listMediaRecords works through project-root junction (Desktop compatibility)
    const rootJunction = path.join(root, "project-junction");
    await fs.symlink(projectRoot, rootJunction, process.platform === "win32" ? "junction" : "dir");
    const viaJunction = await listMediaRecords(rootJunction);
    expect(viaJunction).toHaveLength(1);
    expect(viaJunction[0]?.identity.objectId).toBe("老陈");

    // U-044: listMediaRecords rejects interior symlinked 素材记录/ directory
    const outsideRecords = path.join(root, "outside-records");
    await fs.ensureDir(outsideRecords);
    const recordsDir = path.join(projectRoot, "素材记录");
    await fs.remove(recordsDir);
    await fs.symlink(outsideRecords, recordsDir, process.platform === "win32" ? "junction" : "dir");
    await expect(listMediaRecords(projectRoot)).rejects.toThrow(/符号链接/u);
  });
});

describe("Stage 2 Batch S2-5: U-039 dreamina-bindings cross-canvas guard & CLI lookup-upload filtering", () => {
  test("U-039: rejects unbound/mismatched canvas upsert and filters lookup-upload by canvas and optional --require-node", async () => {
    const projectRoot = await makeTempDir("avw-p1-s25-dreamina-");
    const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const sha = createHash("sha256").update(sampleBytes).digest("hex");

    // 1. Unbound project rejects upsertDreaminaReference
    await expect(
      upsertDreaminaReference(projectRoot, {
        sha256: sha,
        canvasId: "canvas-1",
        resourceId: "res-1",
        mediaType: "image"
      })
    ).rejects.toThrow(/尚未绑定即梦画布/u);

    // 2. Bind canvas-1, record resource-only upload (empty nodeId), then reject cross-canvas upsert
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-1", title: "画布1" });
    await upsertDreaminaReference(projectRoot, {
      sha256: sha,
      canvasId: "canvas-1",
      resourceId: "res-canvas-1",
      mediaType: "image"
    });
    await expect(
      upsertDreaminaReference(projectRoot, {
        sha256: sha,
        canvasId: "canvas-2",
        resourceId: "res-canvas-2",
        mediaType: "image"
      })
    ).rejects.toThrow(/画布 ID 不匹配/u);

    // Existing canvas-1 reference must remain intact
    const lookupDefault = await runCli(
      ["dreamina", "lookup-upload", "--sha256", sha, "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupDefault.code).toBe(0);
    expect(JSON.parse(lookupDefault.stdout)).toMatchObject({
      ok: true,
      found: true,
      nodeReady: false,
      reference: {
        canvasId: "canvas-1",
        resourceId: "res-canvas-1",
        nodeId: ""
      }
    });

    // 3. --require-node returns found: false, nodeMissing: true when nodeId is empty
    const lookupRequireNode = await runCli(
      ["dreamina", "lookup-upload", "--sha256", sha, "--require-node", "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupRequireNode.code).toBe(0);
    expect(JSON.parse(lookupRequireNode.stdout)).toMatchObject({
      ok: true,
      found: false,
      nodeReady: false,
      nodeMissing: true,
      reference: null
    });

    // 4. --canvas-id canvas-2 returns found: false, canvasMismatch: true
    const lookupWrongCanvas = await runCli(
      ["dreamina", "lookup-upload", "--sha256", sha, "--canvas-id", "canvas-2", "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupWrongCanvas.code).toBe(0);
    expect(JSON.parse(lookupWrongCanvas.stdout)).toMatchObject({
      ok: true,
      found: false,
      canvasMismatch: true,
      mismatchedCanvasId: "canvas-1",
      expectedCanvasId: "canvas-2",
      reference: null
    });

    // 5. Stale reference from another canvas directly in file is also filtered out by bound canvas
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    const rawBindings = (await fs.readJson(bindingsFile)) as {
      references: Record<string, { canvasId: string; nodeId: string }>;
    };
    rawBindings.references[sha]!.canvasId = "canvas-stale-old";
    rawBindings.references[sha]!.nodeId = "node-stale";
    await fs.writeJson(bindingsFile, rawBindings);

    const lookupStale = await runCli(
      ["dreamina", "lookup-upload", "--sha256", sha, "--project", projectRoot, "--json"],
      projectRoot
    );
    expect(lookupStale.code).toBe(0);
    expect(JSON.parse(lookupStale.stdout)).toMatchObject({
      ok: true,
      found: false,
      canvasMismatch: true,
      mismatchedCanvasId: "canvas-stale-old",
      expectedCanvasId: "canvas-1",
      reference: null
    });
  });
});
