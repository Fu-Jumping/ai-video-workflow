import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  failCommitAnnotationsOnce: false,
  failWriteMdOnce: false,
  assembleOverride: null as
    | null
    | ((projectRoot: string, options?: Record<string, unknown>) => Promise<{
        ok: boolean;
        mode: string;
        changes: Array<{ relPath: string; kind: string }>;
        issues: Array<{ code: string; message: string; path?: string }>;
        writeFailures: Array<{ relPath: string; message: string }>;
      }>),
  overrideSha256Hex: null as string | null,
  mockJycrypto: false,
  mockNoJianyingRunning: false
}));

vi.mock("../src/lib/content-assemble.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/content-assemble.js")>();
  return {
    ...actual,
    assembleContentTree: async (
      projectRoot: string,
      options?: Parameters<typeof actual.assembleContentTree>[1]
    ) => {
      if (mockState.assembleOverride !== null) {
        return (await mockState.assembleOverride(
          projectRoot,
          options as Record<string, unknown> | undefined
        )) as Awaited<ReturnType<typeof actual.assembleContentTree>>;
      }
      return actual.assembleContentTree(projectRoot, options);
    }
  };
});

vi.mock("../src/lib/review-annotations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/review-annotations.js")>();
  return {
    ...actual,
    commitReviewAnnotationsUnlocked: async (
      projectRoot: string,
      data: Parameters<typeof actual.commitReviewAnnotationsUnlocked>[1]
    ) => {
      if (mockState.failCommitAnnotationsOnce) {
        mockState.failCommitAnnotationsOnce = false;
        throw new Error("simulated commitReviewAnnotationsUnlocked failure");
      }
      return actual.commitReviewAnnotationsUnlocked(projectRoot, data);
    }
  };
});

vi.mock("../src/lib/fs-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/fs-utils.js")>();
  return {
    ...actual,
    writeTextAtomic: async (targetPath: string, content: string) => {
      if (mockState.failWriteMdOnce && targetPath.endsWith("待返修批注.md")) {
        mockState.failWriteMdOnce = false;
        const err = Object.assign(new Error("simulated EPERM on 待返修批注.md"), {
          code: "EPERM"
        });
        throw err;
      }
      return actual.writeTextAtomic(targetPath, content);
    }
  };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const wrappedCreateHash = ((...callArgs: unknown[]) => {
    if (callArgs[0] === "sha256" && mockState.overrideSha256Hex !== null) {
      const digestValue = mockState.overrideSha256Hex;
      const fakeHash = {
        update() {
          return fakeHash;
        },
        digest() {
          mockState.overrideSha256Hex = null;
          return digestValue;
        }
      };
      return fakeHash;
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
    if (mockState.mockJycrypto && typeof command === "string" && command.toLowerCase().includes("jycrypto")) {
      if (args[0] === "self") {
        return { status: 0, stdout: "match=1\n", stderr: "" };
      }
      if (args[0] === "enc" && typeof args[2] === "string") {
        nodeFs.writeFileSync(args[2], "ENCRYPTED_STUB", "utf8");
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

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { buildContentTree, renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import {
  buildDraftPlan,
  copyDraftVideosDedup,
  generateJianyingDraft,
  SUPPORTED_JIANYING_VERSIONS
} from "../src/lib/jianying-draft.js";
import { extractEdlEntries } from "../src/lib/jianying-edl.js";
import {
  mediaOutputDirectory,
  mediaRecordPath,
  renderMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import {
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  AVW_REVIEW_QUEUE_REL_DIR,
  REVISION_ANNOTATION_REL_PATH,
  assessFilePartialCapability,
  createReviewAnnotation,
  extractMarkdownFieldSpans,
  initOrReadReviewBaseline,
  isReviewQueueError,
  pushReviewBatch,
  realignAutoSummaryReviewFiles,
  updateReviewAnnotationStatus
} from "../src/lib/review-queue.js";
import {
  MEDIA_PACK_MANIFEST_FILE,
  ROUGH_CUT_PLAN_FILE,
  checkRoughCutPlan,
  exportMediaPack,
  readRoughCutTableRows,
  refreshRoughCutPlan,
  renderRoughCutSummary
} from "../src/lib/roughcut.js";
import { syncProject } from "../src/lib/sync.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];
const FENCE = "```";

afterEach(async () => {
  mockState.failCommitAnnotationsOnce = false;
  mockState.failWriteMdOnce = false;
  mockState.assembleOverride = null;
  mockState.overrideSha256Hex = null;
  mockState.mockJycrypto = false;
  mockState.mockNoJianyingRunning = false;
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createSampleProject(name = "f1d-project"): Promise<string> {
  const root = await makeTempDir("avw-f1d-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

async function writeRel(projectRoot: string, relPath: string, content: string): Promise<void> {
  await fs.outputFile(path.join(projectRoot, ...relPath.split("/")), content, "utf8");
}

function minimalMp4(durationMs: number): Buffer {
  const timescaleBuf = Buffer.alloc(4);
  timescaleBuf.writeUInt32BE(1000);
  const durationBuf = Buffer.alloc(4);
  durationBuf.writeUInt32BE(durationMs);
  const mvhdBody = Buffer.concat([
    Buffer.from([0x00, 0, 0, 0]),
    Buffer.alloc(8),
    timescaleBuf,
    durationBuf
  ]);
  const mvhdSize = Buffer.alloc(4);
  mvhdSize.writeUInt32BE(mvhdBody.length + 8);
  const mvhd = Buffer.concat([mvhdSize, Buffer.from("mvhd"), mvhdBody]);
  const moovHeader = Buffer.alloc(8);
  moovHeader.writeUInt32BE(mvhd.length + 8);
  moovHeader.write("moov", 4);
  const ftypHeader = Buffer.alloc(8);
  ftypHeader.writeUInt32BE(16);
  ftypHeader.write("ftyp", 4);
  return Buffer.concat([ftypHeader, Buffer.from("isomiso2"), moovHeader, mvhd]);
}

async function seedShot(
  projectRoot: string,
  shotDirName: string,
  watchOrder: number,
  storyboardText = "镜头1：推门。"
): Promise<string> {
  const sceneRel = "03_分镜与镜头/场-001";
  const groupRel = `${sceneRel}/镜头组-001`;
  const shotRel = `${groupRel}/${shotDirName}`;
  await writeRel(projectRoot, `${sceneRel}/00_场总览.md`, "# 场-001 场总览\n");
  await writeRel(projectRoot, `${groupRel}/00_镜头组总览.md`, "# 镜头组-001 镜头组总览\n");
  await writeRel(
    projectRoot,
    `${shotRel}/00_${shotDirName}.md`,
    [
      `# 镜头 ${shotDirName.replace(/^镜头-/u, "")}：测试`,
      "",
      `- 观看顺序：${watchOrder}`,
      "- 目标时长：10 秒",
      "",
      renderAutoBlock("分镜速览", "（待刷新）"),
      "",
      renderAutoBlock("图片提示词", "（待刷新）"),
      "",
      renderManualBlock("视频提示词前段", "整镜公共说明。"),
      "",
      renderAutoBlock("镜头段拼装", "（待拼装）"),
      "",
      renderManualBlock("视频提示词后段", "无配乐、无字幕。"),
      "",
      renderAutoBlock("完整视频提示词预览", "（待拼装）"),
      ""
    ].join("\n")
  );
  await writeRel(
    projectRoot,
    `${shotRel}/分镜-01.md`,
    [
      "# 分镜-01",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **画面与动作**：林青站在门前。",
      "",
      "## 二、关键帧",
      "",
      "本段没有单独关键帧。",
      "",
      "## 三、视频提示词片段",
      "",
      `${FENCE}text`,
      storyboardText,
      FENCE,
      ""
    ].join("\n")
  );
  return shotRel;
}

async function seedAcceptedVideo(
  projectRoot: string,
  shotId: string,
  fileName: string,
  durationMs: number
): Promise<string> {
  const identity: MediaIdentity = { category: "video", objectId: shotId, purpose: "视频" };
  const cand: MediaCandidateRecord = {
    version: 1,
    candidate: 1,
    fileName,
    platformStatus: "completed",
    downloadStatus: "downloaded",
    reviewStatus: "accepted",
    selected: true
  };
  const record: MediaRecord = {
    identity,
    displayName: `${shotId.replace(/^shot-/u, "镜头-")} 视频`,
    source: "generated",
    candidates: [cand],
    createdAt: "2026-10-25T00:00:00.000Z",
    updatedAt: "2026-10-25T00:00:00.000Z"
  };
  await writeRel(projectRoot, mediaRecordPath(identity), renderMediaRecord(record));
  const absVideo = path.join(projectRoot, ...mediaOutputDirectory(identity).split("/"), fileName);
  await fs.outputFile(absVideo, minimalMp4(durationMs));
  return absVideo;
}

async function listQueueBatchContents(projectRoot: string): Promise<string[]> {
  const queueDir = path.join(projectRoot, ...AVW_REVIEW_QUEUE_REL_DIR.split("/"));
  if (!(await fs.pathExists(queueDir))) return [];
  const entries = await fs.readdir(queueDir);
  const contents: string[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    contents.push(await fs.readFile(path.join(queueDir, name), "utf8"));
  }
  return contents;
}

describe("F1d overnight audit regressions (review / roughcut / jianying)", () => {
  test("D13b-01: pushReviewBatch refuses unsafe annotation target before writing batch JSON and rolls back on commit error", async () => {
    const projectRoot = await createSampleProject("f1d-01");
    await initOrReadReviewBaseline(projectRoot);
    const created = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "把开篇冲突提前"
    });
    expect(created.annotationId).toBe("ANN-001");

    // 制造真实的正式文稿差异（U-042 规定 0 改动推审不触发工单核销），以验证核销路径的前置校验与失败回滚。
    const kernelAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    await fs.appendFile(kernelAbs, "\n- 返修：已把开篇冲突提前至第一场。\n", "utf8");

    // 1) Pre-validation: replace 待返修批注.md with a symlink/junction pointing outside projectRoot.
    const mdAbs = path.join(projectRoot, ...REVISION_ANNOTATION_REL_PATH.split("/"));
    const externalDir = await makeTempDir("avw-f1d-ext-md-");
    await fs.remove(mdAbs);
    await fs.symlink(externalDir, mdAbs, process.platform === "win32" ? "junction" : "dir");

    await expect(
      pushReviewBatch({
        projectRoot,
        title: "返修推送",
        summary: "核销 ANN-001",
        resolves: ["ANN-001"]
      })
    ).rejects.toThrow();

    const batchesAfterPrecheck = await listQueueBatchContents(projectRoot);
    expect(batchesAfterPrecheck.some((raw) => raw.includes("ANN-001"))).toBe(false);

    // 2) Rollback: restore real file, pass pre-validation, and force commitReviewAnnotationsUnlocked to throw.
    await fs.remove(mdAbs);
    await fs.writeFile(mdAbs, "# 待返修批注\n", "utf8");
    mockState.failCommitAnnotationsOnce = true;

    await expect(
      pushReviewBatch({
        projectRoot,
        title: "返修推送-回滚测试",
        summary: "核销 ANN-001",
        resolves: ["ANN-001"]
      })
    ).rejects.toThrow(/simulated commitReviewAnnotationsUnlocked failure/u);

    const batchesAfterRollback = await listQueueBatchContents(projectRoot);
    expect(batchesAfterRollback.some((raw) => raw.includes("ANN-001"))).toBe(false);
  });

  test("D13b-02: realignAutoSummaryReviewFiles fails on assemble writeFailures and ok === false without mutating batch JSON", async () => {
    const projectRoot = await createSampleProject("f1d-02");
    const shotRel = await seedShot(projectRoot, "镜头-001", 1, "镜头1：雨夜推门。");
    await assembleContentTree(projectRoot, { force: true });
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    await initOrReadReviewBaseline(projectRoot);

    const shotAbs = path.join(projectRoot, ...shotRel.split("/"), "00_镜头-001.md");
    const origShot = await fs.readFile(shotAbs, "utf8");
    await fs.writeFile(shotAbs, origShot.replace("整镜公共说明。", "雨夜推进说明。"), "utf8");
    await assembleContentTree(projectRoot, { force: false });

    const videoPromptRel = "05_视频生成/00_视频发片提示词总单.md";
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "更新镜头说明",
      summary: "同步 Tier 1 视频总单"
    });
    expect(pushed.batch.files.some((f) => f.relPath === videoPromptRel)).toBe(true);

    const batchAbs = path.join(projectRoot, ...pushed.batchRelPath.split("/"));
    const batchBefore = await fs.readFile(batchAbs, "utf8");

    // Case A: writeFailures returned by assembleContentTree
    mockState.assembleOverride = async () => ({
      ok: false,
      mode: "content-tree",
      changes: [{ relPath: videoPromptRel, kind: "updated" }],
      issues: [],
      writeFailures: [{ relPath: videoPromptRel, message: "EPERM simulated write failure" }]
    });

    let errWrite: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [videoPromptRel]
      });
    } catch (error) {
      errWrite = error;
    }
    expect(isReviewQueueError(errWrite)).toBe(true);
    if (isReviewQueueError(errWrite)) {
      expect(errWrite.code).toBe("review-auto-summary-assemble-failed");
    }
    expect(await fs.readFile(batchAbs, "utf8")).toBe(batchBefore);

    // Case B: real assembleContentTree ok === false via unsupported content format version
    mockState.assembleOverride = null;
    const configAbs = path.join(projectRoot, "project.config.yaml");
    const configRaw = await fs.readFile(configAbs, "utf8");
    const parsedConfig = parseYaml<Record<string, unknown>>(configRaw);
    parsedConfig.content = { format_version: 99 };
    await fs.writeFile(configAbs, stringifyYaml(parsedConfig), "utf8");

    let errUnsupported: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [videoPromptRel]
      });
    } catch (error) {
      errUnsupported = error;
    }
    expect(isReviewQueueError(errUnsupported)).toBe(true);
    if (isReviewQueueError(errUnsupported)) {
      expect(errUnsupported.code).toBe("review-auto-summary-assemble-failed");
    }
    expect(await fs.readFile(batchAbs, "utf8")).toBe(batchBefore);
  });

  test("D13b-03: corrupted roughcut auto block marker prevents overwrite and reports broken marker", async () => {
    const projectRoot = await createSampleProject("f1d-03");
    await seedShot(projectRoot, "镜头-001", 1);
    const initial = await refreshRoughCutPlan(projectRoot);
    expect(initial.ok).toBe(true);

    const planAbs = path.join(projectRoot, ...ROUGH_CUT_PLAN_FILE.split("/"));
    const userNote = "保留这句人工调整记录，严禁被清空。";
    const withNote = (await fs.readFile(planAbs, "utf8")).replace(
      /<!-- avw:manual:start name=调整记录 -->[\s\S]*?<!-- avw:manual:end name=调整记录 -->/u,
      renderManualBlock("调整记录", userNote)
    );
    const corrupted = withNote.replace("<!-- avw:auto:end name=粗剪顺序 -->", "<!-- avw:auto:end name=损坏 -->");
    await fs.writeFile(planAbs, corrupted, "utf8");

    expect(await readRoughCutTableRows(projectRoot)).toBeNull();

    const refreshed = await refreshRoughCutPlan(projectRoot);
    expect(refreshed.ok).toBe(false);
    expect(refreshed.issues.some((i) => i.code === "content-block-marker-invalid")).toBe(true);
    expect(await fs.readFile(planAbs, "utf8")).toBe(corrupted);
    expect(await fs.readFile(planAbs, "utf8")).toContain(userNote);

    const checked = await checkRoughCutPlan(projectRoot);
    expect(checked.ok).toBe(false);
    expect(checked.issues.some((i) => i.code === "content-block-marker-invalid")).toBe(true);
    expect(checked.issues.some((i) => i.message.includes("缺少「"))).toBe(false);

    // CF1 #7: changing auto table marker to manual must be rejected as corrupt instead of overwriting manual block
    const manualSpoof = withNote
      .replace("<!-- avw:auto:start name=粗剪顺序 -->", "<!-- avw:manual:start name=粗剪顺序 -->")
      .replace("<!-- avw:auto:end name=粗剪顺序 -->", "<!-- avw:manual:end name=粗剪顺序 -->");
    await fs.writeFile(planAbs, manualSpoof, "utf8");
    expect(await readRoughCutTableRows(projectRoot)).toBeNull();
    const spoofRefresh = await refreshRoughCutPlan(projectRoot);
    expect(spoofRefresh.ok).toBe(false);
    expect(spoofRefresh.issues.map((issue) => issue.code)).toContain("content-block-marker-invalid");
    expect(await fs.readFile(planAbs, "utf8")).toBe(manualSpoof);
  });

  test("D13b-04: copyDraftVideosDedup rejects symlink/junction parent directory inside projectRoot", async () => {
    const projectRoot = await createSampleProject("f1d-04");
    await seedShot(projectRoot, "镜头-001", 1);
    const identity: MediaIdentity = { category: "video", objectId: "shot-001", purpose: "视频" };
    const videoFile = "shot-001_v001_c01.mp4";
    const record: MediaRecord = {
      identity,
      displayName: "镜头-001 视频",
      source: "generated",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: videoFile,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true
        }
      ],
      createdAt: "2026-10-25T00:00:00.000Z",
      updatedAt: "2026-10-25T00:00:00.000Z"
    };
    await writeRel(projectRoot, mediaRecordPath(identity), renderMediaRecord(record));

    const externalDir = await makeTempDir("avw-f1d-ext-vid-");
    const expectedRelDir = mediaOutputDirectory(identity);
    const expectedParent = path.join(projectRoot, ...expectedRelDir.split("/").slice(0, 2));
    const externalSubDir = path.join(externalDir, ...expectedRelDir.split("/").slice(2));
    await fs.outputFile(path.join(externalSubDir, videoFile), minimalMp4(2000));
    await fs.remove(expectedParent);
    await fs.ensureDir(path.dirname(expectedParent));
    await fs.symlink(externalDir, expectedParent, process.platform === "win32" ? "junction" : "dir");

    await refreshRoughCutPlan(projectRoot);
    const plan = await buildDraftPlan(projectRoot, "symlink-test");
    expect(plan.segments.length).toBe(1);

    const outVideoDir = path.join(await makeTempDir("avw-f1d-draft-out-"), "materials", "video");
    await expect(copyDraftVideosDedup(plan.segments, outVideoDir, projectRoot)).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outVideoDir)).toEqual([]);
  });

  test("D13b-05: extractMarkdownFieldSpans follows CommonMark fence rules on inline backticks and indented fences", () => {
    const docText = [
      "# 镜头 001：测试",
      "",
      "说明行：",
      `${FENCE}example${FENCE}`,
      "",
      "## 第二节",
      "",
      "- 画面：雨夜街道",
      "- 动作：推门而出",
      ""
    ].join("\n");

    const parsed = extractMarkdownFieldSpans(docText, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    expect(parsed.hasUnclosedFence).toBe(false);
    expect(parsed.spans.some((s) => s.label.includes("画面") && s.normalizedValue === "雨夜街道")).toBe(true);
    expect(parsed.spans.some((s) => s.label.includes("动作") && s.normalizedValue === "推门而出")).toBe(true);
  });

  test("D13b-06: hasDuplicateRawKeyCountShift includes auto-block spans sharing seenKeys numbering", () => {
    const beforeText = [
      "# 镜头 001：测试",
      "",
      "<!-- avw:auto:start name=自动汇总 -->",
      "- 画面：a",
      "<!-- avw:auto:end name=自动汇总 -->",
      "",
      "- 画面：b",
      "- 动作：跑",
      ""
    ].join("\n");
    const afterText = [
      "# 镜头 001：测试",
      "",
      "<!-- avw:auto:start name=自动汇总 -->",
      "- 画面：a",
      "- 画面：c",
      "<!-- avw:auto:end name=自动汇总 -->",
      "",
      "- 画面：b2",
      "- 动作：走",
      ""
    ].join("\n");

    const cap = assessFilePartialCapability(
      beforeText,
      afterText,
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      "modified"
    );
    expect(cap.partialCapable).toBe(false);
  });

  test("D13b-07: formatClock carries seconds rounding up to 60.0 into minutes", async () => {
    const projectRoot = await createSampleProject("f1d-07");
    await seedShot(projectRoot, "镜头-001", 1);
    await seedShot(projectRoot, "镜头-002", 2);
    await seedAcceptedVideo(projectRoot, "shot-001", "shot-001_v001_c01.mp4", 59960);
    await seedAcceptedVideo(projectRoot, "shot-002", "shot-002_v001_c01.mp4", 60030);

    const refreshed = await refreshRoughCutPlan(projectRoot);
    expect(refreshed.ok).toBe(true);

    const planText = await fs.readFile(path.join(projectRoot, ...ROUGH_CUT_PLAN_FILE.split("/")), "utf8");
    const summaryText = renderRoughCutSummary(refreshed);

    expect(planText).toContain("01:00.0");
    expect(planText).toContain("02:00.0");
    expect(planText).not.toContain("00:60.0");
    expect(planText).not.toContain("01:60.0");
    expect(summaryText).toContain("01:00.0");
    expect(summaryText).toContain("02:00.0");
    expect(summaryText).not.toContain("00:60.0");
    expect(summaryText).not.toContain("01:60.0");
  });

  test("D13b-08: exportMediaPack treats dangling symlink as conflict without creating external target", async () => {
    const projectRoot = await createSampleProject("f1d-08");
    await seedShot(projectRoot, "镜头-001", 1);
    await seedAcceptedVideo(projectRoot, "shot-001", "shot-001_v001_c01.mp4", 2000);
    await refreshRoughCutPlan(projectRoot);

    const outDir = await makeTempDir("avw-f1d-pack-");
    const extRoot = await makeTempDir("avw-f1d-pack-ext-");
    const nonExistentTarget = path.join(extRoot, "should-not-exist");
    const danglingPath = path.join(outDir, MEDIA_PACK_MANIFEST_FILE);
    await fs.symlink(
      nonExistentTarget,
      danglingPath,
      process.platform === "win32" ? "junction" : "file"
    );

    const result = await exportMediaPack(projectRoot, outDir);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((i) => i.code === "media-pack-conflict" && i.message.includes(MEDIA_PACK_MANIFEST_FILE))
    ).toBe(true);
    expect(await fs.pathExists(nonExistentTarget)).toBe(false);
  });

  test("D13b-09: generateJianyingDraft removes partial draftDir when root_meta_info.backup.json write fails", async () => {
    const projectRoot = await createSampleProject("f1d-09");
    await seedShot(projectRoot, "镜头-001", 1);
    await seedAcceptedVideo(projectRoot, "shot-001", "shot-001_v001_c01.mp4", 2000);
    await refreshRoughCutPlan(projectRoot);

    const sandbox = await makeTempDir("avw-f1d-jy-");
    const jianyingDir = path.join(sandbox, "jianying");
    const draftsRoot = path.join(sandbox, "drafts");
    const jycryptoPath = path.join(sandbox, "jycrypto.exe");
    const indexFilePath = path.join(sandbox, "root_meta_info.json");
    await fs.outputFile(path.join(jianyingDir, "videoeditor.dll"), "x", "utf8");
    await fs.outputFile(jycryptoPath, "stub", "utf8");
    await fs.ensureDir(draftsRoot);
    await fs.outputFile(indexFilePath, JSON.stringify({ all_draft_store: [], draft_ids: 0 }), "utf8");

    const origWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(((...args: unknown[]) => {
      if (String(args[0]).endsWith("root_meta_info.backup.json")) {
        return Promise.reject(new Error("simulated backup write failure"));
      }
      return (origWriteFile as (...inner: unknown[]) => unknown)(...args);
    }) as typeof fs.writeFile);

    mockState.mockNoJianyingRunning = true;
    mockState.mockJycrypto = true;
    mockState.overrideSha256Hex = SUPPORTED_JIANYING_VERSIONS[0]!.sha256;

    const draftName = "f1d-backup-fail-draft";
    const result = await generateJianyingDraft({
      projectRoot,
      jianyingDir,
      jycryptoPath,
      draftsRoot,
      indexFilePath,
      draftName
    });

    expect(result.ok).toBe(false);
    expect(result.draftDir).toBeNull();
    expect(result.issues.some((i) => i.message.includes("simulated backup write failure"))).toBe(true);
    expect(await fs.pathExists(path.join(draftsRoot, draftName))).toBe(false);
  });

  test("D13b-10: stripNonManualBlocks ignores block markers inside fenced code blocks and inline prose", async () => {
    const projectRoot = await createSampleProject("f1d-10");
    await seedShot(
      projectRoot,
      "镜头-001",
      1,
      [
        "镜头1：雨夜推门。",
        ""
      ].join("\n")
    );
    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    await writeRel(
      projectRoot,
      sbRel,
      [
        "# 分镜-01",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "说明：正文中提及 <!-- avw:auto:start name=内联示例 --> 不应吞掉后续行。",
        "",
        `${FENCE}markdown`,
        "<!-- avw:auto:start name=代码示例 -->",
        `${FENCE}`,
        "",
        "- 结尾切黑 1 秒。",
        "",
        "## 二、关键帧",
        "",
        "本段没有单独关键帧。",
        "",
        "## 三、视频提示词片段",
        "",
        `${FENCE}text`,
        "镜头1：推门。",
        `${FENCE}`,
        ""
      ].join("\n")
    );

    const tree = await buildContentTree(projectRoot);
    const entries = await extractEdlEntries(projectRoot, tree);
    expect(entries.some((e) => e.description.includes("结尾切黑 1 秒"))).toBe(true);
  });

  test("D13b-11: extractEdlEntries preserves unresolved explicit shot references instead of falling back to ownerShot", async () => {
    const projectRoot = await createSampleProject("f1d-11");
    await seedShot(projectRoot, "镜头-001", 1);
    await writeRel(
      projectRoot,
      "03_分镜与镜头/场-001/00_场总览.md",
      [
        "# 场-001 场总览",
        "",
        "## 后期剪辑",
        "",
        "- 镜头-012 结尾切黑 1 秒。",
        ""
      ].join("\n")
    );

    const tree = await buildContentTree(projectRoot);
    const entries = await extractEdlEntries(projectRoot, tree);
    const refEntry = entries.find((e) => e.description.includes("镜头-012"));
    expect(refEntry).toBeDefined();
    expect(refEntry?.shotId).toBe("shot-012");
  });

  test("D13b-12: commitReviewAnnotationsUnlocked rolls back review-annotations.json when 待返修批注.md write fails", async () => {
    const projectRoot = await createSampleProject("f1d-12");
    const jsonAbs = path.join(projectRoot, ...AVW_REVIEW_ANNOTATIONS_REL_PATH.split("/"));

    // Case A: no prior JSON -> unlink newly written JSON on MD failure
    mockState.failWriteMdOnce = true;
    await expect(
      createReviewAnnotation(projectRoot, {
        relPath: "01_概念策划/故事内核.md",
        instruction: "首次创建但投影失败"
      })
    ).rejects.toThrow(/simulated EPERM/u);
    expect(await fs.pathExists(jsonAbs)).toBe(false);

    // Case B: existing JSON -> restore exact previous contents on MD failure
    const created = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "保留原内容"
    });
    const priorJsonRaw = await fs.readFile(jsonAbs, "utf8");

    mockState.failWriteMdOnce = true;
    await expect(
      updateReviewAnnotationStatus(projectRoot, {
        annotationId: created.annotationId,
        status: "resolved",
        resolvedBy: "manual"
      })
    ).rejects.toThrow(/simulated EPERM/u);
    expect(await fs.readFile(jsonAbs, "utf8")).toBe(priorJsonRaw);
  });
});
