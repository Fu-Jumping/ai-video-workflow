import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import {
  assembleContentTree,
  checkContentConsistency,
  expectedExecutionPaths,
  groupOverviewSkeleton,
  sceneOverviewSkeleton,
  shotSummarySkeleton,
  stampGeneratedFile,
  storyboardSkeleton
} from "../src/lib/content-assemble.js";
import { diagnoseProject, explainIssue } from "../src/lib/doctor.js";
import {
  CorruptDreaminaBindingsError,
  dreaminaBindingsPath,
  getCachedDreaminaReference
} from "../src/lib/dreamina-bindings.js";
import {
  assertNoSymlinkInsideRoot,
  buildAtomicTempFileName,
  copyFileAtomic,
  writeTextAtomic
} from "../src/lib/fs-utils.js";
import { createProject } from "../src/lib/init.js";
import { step6EdlRelPath } from "../src/lib/jianying-edl.js";
import {
  cleanInProjectObsidianView,
  parseCleanViewFilter,
  renderCleanViewSummary
} from "../src/lib/maintenance.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { ingestMediaFiles } from "../src/lib/media-ingest.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import {
  hashContent,
  projectionManifestPath,
  readProjectionManifest,
  renderProjectionManifest
} from "../src/lib/obsidian/manifest.js";
import {
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  formatAnnotationClipboardText,
  readReviewAnnotations,
  type ReviewAnnotationRecord
} from "../src/lib/review-annotations.js";
import { verifyAutoSummaryFileSafety } from "../src/lib/review-auto-summary.js";
import {
  assessFilePartialCapability,
  computePartialFieldMerge,
  extractMarkdownFieldSpans
} from "../src/lib/review-partial.js";
import {
  acceptReviewFiles,
  archiveResolvedReviewBatches,
  AVW_REVIEW_QUEUE_REL_DIR,
  computeLineDiffSummary,
  dismissReviewFiles,
  initOrReadReviewBaseline,
  listExternalReviewBatches,
  pushReviewBatch,
  realignAutoSummaryReviewFiles,
  type ExternalReviewBatch
} from "../src/lib/review-queue.js";
import { resolveSettingMediaIdentity } from "../src/lib/setting-media.js";
import { resolveSettingEntityDir } from "../src/lib/setting-models.js";
import { syncProject } from "../src/lib/sync.js";
import { resolveInProjectObsidianView } from "../src/lib/view-layer.js";
import { verifyProject } from "../src/lib/verify.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function seedContentTreeProject(options: {
  prefix?: string;
  sceneDirName?: string;
  groupDirName?: string;
  shotDirName?: string;
  storyboardExtra?: string;
} = {}): Promise<{ projectRoot: string; tempRoot: string; storyboardRelPath: string }> {
  const tempRoot = await makeTempDir(options.prefix ?? "cranefilm-p3-");
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: "demo-p3",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  const sceneDirName = options.sceneDirName ?? "场-001";
  const groupDirName = options.groupDirName ?? "镜头组-001";
  const shotDirName = options.shotDirName ?? "镜头-001";
  const shotDirAbs = path.join(projectRoot, "03_分镜与镜头", sceneDirName, groupDirName, shotDirName);
  await fs.ensureDir(shotDirAbs);
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", sceneDirName, "00_场总览.md"),
    sceneOverviewSkeleton("scene-001"),
    "utf8"
  );
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", sceneDirName, groupDirName, "00_镜头组总览.md"),
    groupOverviewSkeleton("group-001"),
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDirAbs, "00_镜头-001.md"),
    shotSummarySkeleton(1, "雨夜开场"),
    "utf8"
  );
  const storyboardRelPath = `03_分镜与镜头/${sceneDirName}/${groupDirName}/${shotDirName}/分镜-01.md`;
  const populatedSkeleton = storyboardSkeleton(1, "推门瞬间").replace(
    "本段没有独立关键帧。",
    [
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推门瞬间",
      "",
      "```text",
      "电影写实风，主角推开老木门，雨夜青石巷冷调自然光，中景构图，门缝透出暖色微光，湿润石阶反光，无文字无水印。",
      "```"
    ].join("\n")
  );
  const storyboardBase = [
    populatedSkeleton.trimEnd(),
    "",
    options.storyboardExtra ?? ""
  ]
    .filter((part, idx) => idx < 2 || part.length > 0)
    .join("\n") + "\n";
  await fs.outputFile(path.join(projectRoot, storyboardRelPath), storyboardBase, "utf8");

  return { projectRoot, tempRoot, storyboardRelPath };
}

function pngPayload(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(tag, "utf8")
  ]);
}

describe("Stage 4 P3 U-196: doctor / sync / maintenance / verify", () => {
  test("diagnoseProject outputs healthy status, renders acceptedDeviations, and explainIssue uses D64 guidance", async () => {
    const healthy = await diagnoseProject({ issues: [] });
    expect(healthy).toContain("# Doctor Report");
    expect(healthy).toContain("未发现阻塞性问题（0 个错误）。");

    const withDeviations = await diagnoseProject({
      issues: [],
      acceptedDeviations: [
        {
          code: "missing-step4-section",
          message: "镜头 001 采用无关键帧直生视频",
          path: "04_关键帧生成/00_图片发片提示词总单.md"
        }
      ]
    });
    expect(withDeviations).toContain("## 已登记偏离（不阻塞 verify）");
    expect(withDeviations).toContain("[missing-step4-section] 镜头 001 采用无关键帧直生视频");

    const explained = explainIssue({
      code: "invalid-keyframe-mapping",
      message: "关键帧映射异常"
    });
    const joined = explained.advice.join("\n");
    expect(joined).toContain("03_分镜与镜头/");
    expect(joined).toContain("content assemble");
    expect(joined).toContain("04_关键帧生成/00_图片发片提示词总单.md");
    expect(joined).not.toContain("镜头-001-关键帧-01.md");
  });

  test("syncCodex writes active custom pack name to .codex/repo-context.md and lists 4 auto-summary sheets", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-sync-pack-");
    const fakeRepoRoot = path.join(tempRoot, "fake-repo");
    const customPackName = "custom-p3-pack";

    await fs.copy(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), path.join(fakeRepoRoot, "WORKFLOW_OVERVIEW.md"));
    await fs.copy(
      path.join(repoRoot, "packs", "official-ai-video"),
      path.join(fakeRepoRoot, "packs", "official-ai-video")
    );
    await fs.copy(
      path.join(repoRoot, "packs", "official-ai-video"),
      path.join(fakeRepoRoot, "packs", customPackName)
    );

    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "custom-pack-proj",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const configAbs = path.join(projectRoot, "project.config.yaml");
    const configRaw = await fs.readFile(configAbs, "utf8");
    await fs.writeFile(configAbs, configRaw.replace("pack: official-ai-video", `pack: ${customPackName}`), "utf8");

    await syncProject({
      repoRoot: fakeRepoRoot,
      projectRoot,
      pack: customPackName,
      ide: "codex"
    });

    const repoContext = await fs.readFile(path.join(projectRoot, ".codex", "repo-context.md"), "utf8");
    expect(repoContext).toContain(`- 默认工作流包：\`${customPackName}\``);
    expect(repoContext).not.toContain("- 默认工作流包：`official-ai-video`");

    const agentRules = await fs.readFile(path.join(projectRoot, ".codex", "agent-rules.md"), "utf8");
    const agentsMd = await fs.readFile(path.join(projectRoot, "AGENTS.md"), "utf8");
    const workspaceReadme = await fs.readFile(path.join(projectRoot, "文档", "智能体工作区", "入口说明.md"), "utf8");
    for (const text of [agentRules, agentsMd, workspaceReadme]) {
      expect(text).toContain("4 份自动只读总单");
      expect(text).toContain("06_执行计划/03_剪映后期剪辑清单.md");
      expect(text).not.toContain("3 份自动只读总单");
    }
  });

  test("clean-view supports single-quoted YAML frontmatter, prints cranefilm command, and verifyProject works without pack", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-clean-view-");
    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "clean-view-proj",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    const vaultRoot = resolveInProjectObsidianView(projectRoot);
    await exportObsidianVault({
      projectRoot,
      outRoot: vaultRoot,
      force: false,
      includePluginRecipes: false,
      inProjectView: true
    });

    const manifest = await readProjectionManifest(vaultRoot);
    expect(manifest).not.toBeNull();
    const targetEntry = manifest!.files.find((entry) => entry.vaultPath.endsWith(".md"));
    expect(targetEntry).toBeDefined();

    const targetAbs = path.join(vaultRoot, ...targetEntry!.vaultPath.split("/"));
    const singleQuotedDoc = [
      "---",
      "status: 'done'",
      "mismatched: 'open\"",
      "---",
      "",
      "# 单引号 Frontmatter 测试",
      ""
    ].join("\n");
    await fs.writeFile(targetAbs, singleQuotedDoc, "utf8");
    const updatedManifest = {
      ...manifest!,
      files: manifest!.files.map((entry) =>
        entry.vaultPath === targetEntry!.vaultPath
          ? { ...entry, contentHash: hashContent(singleQuotedDoc) }
          : entry
      )
    };
    await fs.writeFile(path.join(vaultRoot, projectionManifestPath), renderProjectionManifest(updatedManifest), "utf8");

    const dryResult = await cleanInProjectObsidianView({
      projectRoot,
      dryRun: true,
      filter: parseCleanViewFilter({ properties: ["status=done"] })
    });
    expect(dryResult.operations.some((op) => op.vaultPath === targetEntry!.vaultPath && op.status === "would-remove")).toBe(
      true
    );

    const mismatchedDry = await cleanInProjectObsidianView({
      projectRoot,
      dryRun: true,
      filter: parseCleanViewFilter({ properties: ["mismatched=open"] })
    });
    expect(mismatchedDry.operations).toHaveLength(0);

    const summary = renderCleanViewSummary(dryResult);
    expect(summary).toContain("next command: cranefilm clean-view ");
    expect(summary).not.toContain("node apps/cli/dist/index.js");

    // verifyProject allows omitting deprecated-unused pack parameter
    const verifyResult = await verifyProject({ projectRoot, ide: "codex" });
    expect(verifyResult).toHaveProperty("ok");
    expect(Array.isArray(verifyResult.issues)).toBe(true);
  });
});

describe("Stage 4 P3 U-197: content-assemble relativeLink & Step 6 EDL freshness", () => {
  test("wraps relative links containing parentheses/brackets and verifies with zero broken-relative-link issues", async () => {
    const { projectRoot } = await seedContentTreeProject({
      prefix: "cranefilm-p3-links-",
      sceneDirName: "场-001_雨夜(外景)",
      groupDirName: "镜头组-001_序幕[A]",
      shotDirName: "镜头-001_推门(近景)"
    });
    await assembleContentTree(projectRoot);

    const shotOverview = await fs.readFile(path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "utf8");
    const step4Sheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    expect(shotOverview).toMatch(/\(<[^>\n]*雨夜\(外景\)[^>\n]*序幕\[A\][^>\n]*>\)/u);
    expect(step4Sheet).toMatch(/\(<[^>\n]*雨夜\(外景\)[^>\n]*序幕\[A\][^>\n]*>\)/u);

    const verified = await verifyProject({ projectRoot, ide: "codex" });
    const brokenLinks = verified.issues.filter((issue) => issue.code === "broken-relative-link");
    expect(brokenLinks).toEqual([]);
  });

  test("expectedExecutionPaths and checkExecutionFileFreshness track 06_执行计划/03_剪映后期剪辑清单.md with step scoping", async () => {
    const { projectRoot, storyboardRelPath } = await seedContentTreeProject({
      prefix: "cranefilm-p3-edl-freshness-",
      storyboardExtra: "## 后期备注\n\n本镜头结尾采用剪映黑场渐亮过渡。\n"
    });
    await assembleContentTree(projectRoot);

    const expected = await expectedExecutionPaths(projectRoot);
    expect(expected.has(step6EdlRelPath())).toBe(true);

    // Modify EDL directive in storyboard without re-running content assemble
    const storyboardAbs = path.join(projectRoot, storyboardRelPath);
    const before = await fs.readFile(storyboardAbs, "utf8");
    await fs.writeFile(
      storyboardAbs,
      before.replace("黑场渐亮过渡", "剪映 0.8 秒叠化转场衔接下一镜"),
      "utf8"
    );

    const consistency = await checkContentConsistency(projectRoot);
    expect(
      consistency.issues.some(
        (issue) => issue.code === "content-execution-stale" && issue.path === step6EdlRelPath()
      )
    ).toBe(true);

    const fullVerify = await verifyProject({ projectRoot, ide: "codex" });
    expect(
      fullVerify.issues.some(
        (issue) => issue.code === "content-execution-stale" && issue.path === step6EdlRelPath()
      )
    ).toBe(true);

    // Step 3 verification must NOT fail on Step 6 EDL staleness
    const step3Verify = await verifyProject({ projectRoot, ide: "codex", step: 3 });
    expect(
      step3Verify.issues.some(
        (issue) => issue.code === "content-execution-stale" && issue.path === step6EdlRelPath()
      )
    ).toBe(false);

    // Re-assembling clears EDL staleness
    await assembleContentTree(projectRoot);
    const afterAssemble = await checkContentConsistency(projectRoot);
    expect(
      afterAssemble.issues.some(
        (issue) => issue.code === "content-execution-stale" && issue.path === step6EdlRelPath()
      )
    ).toBe(false);
  });
});

describe("Stage 4 P3 U-198: Dreamina read-only cache, media-ingest dry-run parity & setting ID guards", () => {
  test("getCachedDreaminaReference fails closed without writing .corrupt-*.bak on corrupt bindings", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-dreamina-ro-");
    const bindingsFile = dreaminaBindingsPath(tempRoot);
    await fs.ensureDir(path.dirname(bindingsFile));
    await fs.writeFile(bindingsFile, "{corrupt json", "utf8");

    let caught: unknown;
    try {
      await getCachedDreaminaReference(tempRoot, "canvas-1", "a".repeat(64));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CorruptDreaminaBindingsError);
    expect((caught as CorruptDreaminaBindingsError).backupPath).toBe("");

    const avwEntries = await fs.readdir(path.join(tempRoot, ".cranefilm"));
    expect(avwEntries).toEqual(["dreamina-bindings.json"]);
  });

  test("ingestMediaFiles --dry-run increments versions across repeated targets matching real execution 1:1", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-ingest-dryrun-");
    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "ingest-dryrun",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"),
      "# 镜头 001：雨夜\n",
      "utf8"
    );

    const imgA = path.join(tempRoot, "ext-a.png");
    const imgB = path.join(tempRoot, "ext-b.png");
    await fs.writeFile(imgA, pngPayload("img-a"));
    await fs.writeFile(imgB, pngPayload("img-b"));

    const dry = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01", "镜头-001/关键帧-01"],
      files: [imgA, imgB],
      dryRun: true
    });
    expect(dry.items).toHaveLength(2);
    expect(dry.items.map((item) => item.version)).toEqual([1, 2]);
    expect(dry.items[0]!.fileName).toContain("_v001_c01.");
    expect(dry.items[1]!.fileName).toContain("_v002_c01.");
    expect(await fs.pathExists(dry.items[0]!.archivePath)).toBe(false);
    expect(await fs.pathExists(dry.items[1]!.archivePath)).toBe(false);

    const real = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01", "镜头-001/关键帧-01"],
      files: [imgA, imgB],
      dryRun: false
    });
    expect(real.items.map((item) => item.fileName)).toEqual(dry.items.map((item) => item.fileName));
  });

  test("resolveSettingEntityDir rejects duplicate cross-directory IDs and resolveSettingMediaIdentity enforces category match", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-setting-id-");
    const dupChrId = `chr-${"a".repeat(24)}`;
    const misScnId = `scn-${"b".repeat(24)}`;
    const misStaId = `sta-${"c".repeat(24)}`;
    await fs.outputFile(
      path.join(tempRoot, "02_世界设定", "角色", "主角甲", "00_主角甲.md"),
      ["# 主角甲", "", `- ID：${dupChrId}`, ""].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(tempRoot, "02_世界设定", "角色", "主角乙", "00_主角乙.md"),
      ["# 主角乙", "", `- ID：${dupChrId}`, ""].join("\n"),
      "utf8"
    );

    await expect(resolveSettingEntityDir(tempRoot, dupChrId)).rejects.toThrow(CliUserError);
    await expect(resolveSettingEntityDir(tempRoot, dupChrId)).rejects.toThrow(/主角甲.*主角乙|主角乙.*主角甲/u);

    await fs.outputFile(
      path.join(tempRoot, "02_世界设定", "场景", "误放场景", "00_误放场景.md"),
      [
        "# 误放场景",
        "",
        `- ID：${misScnId}`,
        "",
        "## 状态：雨夜状态",
        "",
        `- ID：${misStaId}`,
        ""
      ].join("\n"),
      "utf8"
    );
    const mismatched = await resolveSettingMediaIdentity(tempRoot, "state", misStaId);
    expect(mismatched).toBeNull();
  });
});

describe("Stage 4 P3 U-199: review-partial, review-queue, review-annotations & review-auto-summary", () => {
  test("review-partial keeps URLs and timestamps as prose instead of fake KV fields while preserving real KV lines", () => {
    const beforeDoc = [
      "# 镜头 001",
      "",
      "## 参考与节拍",
      "",
      "- 时长: 15s",
      "- 01：开场",
      "- https://example.com/ref/v1",
      "- mailto:director@example.com",
      "00:15 主角推门进入青石巷",
      "00:05-00:10 镜头缓推",
      ""
    ].join("\n");

    const docRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const extracted = extractMarkdownFieldSpans(beforeDoc, docRelPath);
    const keys = extracted.spans.map((field) => field.key);
    expect(keys.some((key) => key.includes("https") || key.includes("mailto") || key.endsWith(":00"))).toBe(false);
    expect(keys.some((key) => key.includes("时长"))).toBe(true);
    expect(keys.some((key) => key.includes("01"))).toBe(true);

    const afterDoc = beforeDoc
      .replace("- 时长: 15s", "- 时长: 20s")
      .replace("- https://example.com/ref/v1", "- https://example.com/ref/v2\n- https://example.com/ref/v3");

    const capability = assessFilePartialCapability(beforeDoc, afterDoc, docRelPath, "modified");
    expect(capability.partialCapable).toBe(true);
    const durationKey = capability.editableFieldKeys.find((key) => key.includes("时长"));
    const revertKeys = capability.editableFieldKeys.filter((key) => key !== durationKey);
    expect(durationKey).toBeDefined();
    expect(revertKeys.length).toBeGreaterThan(0);

    const merged = computePartialFieldMerge(beforeDoc, afterDoc, docRelPath, {
      keepFieldKeys: [durationKey!],
      revertFieldKeys: revertKeys
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.mergedText).toContain("- 时长: 20s");
      expect(merged.mergedText).toContain("- https://example.com/ref/v1");
      expect(merged.mergedText).not.toContain("https://example.com/ref/v3");
    }
  });

  test("computeLineDiffSummary handles >200,000 cell large docs accurately via multiset intersection", () => {
    const baseLines = Array.from({ length: 600 }, (_, i) => `第 ${i + 1} 行：稳定剧本台词与画面描写`);
    const editedLines = [...baseLines];
    editedLines[0] = "第 1 行：修改后的开场台词";
    editedLines[599] = "第 600 行：修改后的收尾台词";

    const diff = computeLineDiffSummary(baseLines.join("\n"), editedLines.join("\n"));
    expect(diff).toEqual({ added: 2, removed: 2 });
  });

  test("archiveResolvedReviewBatches orders by resolvedAt desc rather than createdAt desc", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-archive-order-");
    const queueDir = path.join(tempRoot, AVW_REVIEW_QUEUE_REL_DIR);
    await fs.ensureDir(queueDir);

    const makeResolvedBatch = (batchId: string, createdAt: string, resolvedAt: string): ExternalReviewBatch => ({
      schemaVersion: 1,
      batchId,
      source: "external-push",
      status: "resolved",
      createdAt,
      resolvedAt,
      title: `批次 ${batchId}`,
      summary: "测试归档排序",
      checks: {
        verifyIssueCount: 0,
        verifyIssues: [],
        lintWarningCount: 0,
        lintWarnings: [],
        staleCount: 0,
        staleItems: []
      },
      files: []
    });

    // batch-old-created-new-resolved was created earlier, but resolved MOST RECENTLY -> must be kept!
    await fs.writeJson(
      path.join(queueDir, "batch-old-created-new-resolved.json"),
      makeResolvedBatch("batch-old-created-new-resolved", "2026-12-01T00:00:00.000Z", "2026-12-20T12:00:00.000Z")
    );
    await fs.writeJson(
      path.join(queueDir, "batch-new-created-old-resolved.json"),
      makeResolvedBatch("batch-new-created-old-resolved", "2026-12-15T00:00:00.000Z", "2026-12-16T00:00:00.000Z")
    );

    const archived = await archiveResolvedReviewBatches(tempRoot, { keepRecent: 1 });
    expect(archived.archivedBatchIds).toEqual(["batch-new-created-old-resolved"]);
    const remaining = await listExternalReviewBatches(tempRoot);
    expect(remaining.map((batch) => batch.batchId)).toEqual(["batch-old-created-new-resolved"]);
  });

  test("review-annotations rejects duplicate IDs fail-closed and provides non-empty clipboard summary fallback", async () => {
    const tempRoot = await makeTempDir("cranefilm-p3-ann-dup-");
    const annAbs = path.join(tempRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);
    await fs.ensureDir(path.dirname(annAbs));
    const sampleRec: ReviewAnnotationRecord = {
      id: "ANN-001",
      relPath: "01_概念策划/02_剧本正文.md",
      instruction: "把开场雨声写得更克制",
      status: "open",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z"
    };
    await fs.writeJson(annAbs, {
      schemaVersion: 1,
      nextSeq: 2,
      updatedAt: "2026-12-25T00:00:00.000Z",
      annotations: [sampleRec, { ...sampleRec, instruction: "重复 ID 记录" }]
    });

    const readRes = await readReviewAnnotations(tempRoot);
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) {
      expect(readRes.error.code).toBe("review-annotations-corrupt");
      expect(readRes.error.message).toContain("重复工单编号");
    }

    for (const degenerateInstruction of ["$$$\r\n   ", '"""$$$`']) {
      const clipboard = formatAnnotationClipboardText({
        ...sampleRec,
        instruction: degenerateInstruction
      });
      expect(clipboard).toContain('--summary "按导演批注修订"');
      expect(clipboard).not.toContain('--summary ""');
    }
  });

  test("verifyAutoSummaryFileSafety checks Tier 1 deleted baseline hash and realign does not prematurely resolve batch", async () => {
    const unhashedMissing = verifyAutoSummaryFileSafety({
      relPath: "04_关键帧生成/00_图片发片提示词总单.md",
      tier: 1,
      diskText: null,
      baselineText: "# 手写总单无哈希\n",
      hasBaselineEntry: true
    });
    expect(unhashedMissing.ok).toBe(false);

    const missingSnapshot = verifyAutoSummaryFileSafety({
      relPath: "04_关键帧生成/00_图片发片提示词总单.md",
      tier: 1,
      diskText: null,
      baselineText: null,
      hasBaselineEntry: true
    });
    expect(missingSnapshot.ok).toBe(false);

    const cleanStampedMissing = verifyAutoSummaryFileSafety({
      relPath: "04_关键帧生成/00_图片发片提示词总单.md",
      tier: 1,
      diskText: null,
      baselineText: stampGeneratedFile("# 自动生成总单\n"),
      hasBaselineEntry: true
    });
    expect(cleanStampedMissing).toEqual({ ok: true });

    // End-to-end: realigning a Tier 1 file back to baseline must NOT let accepting another file auto-resolve the batch
    const { projectRoot, storyboardRelPath } = await seedContentTreeProject({
      prefix: "cranefilm-p3-realign-resolve-"
    });
    await assembleContentTree(projectRoot);
    await initOrReadReviewBaseline(projectRoot, { force: true });

    const step4Rel = "04_关键帧生成/00_图片发片提示词总单.md";
    const storyboardAbs = path.join(projectRoot, storyboardRelPath);
    const originalStoryboard = await fs.readFile(storyboardAbs, "utf8");
    const scriptRel = "01_概念策划/剧本.md";
    const scriptAbs = path.join(projectRoot, scriptRel);

    // Edit storyboard keyframe prompt + assemble (changes Step 4 sheet), then edit script too, and push a batch containing both
    await fs.writeFile(
      storyboardAbs,
      originalStoryboard.replace("主角推开老木门", "主角缓缓推开朱红老木门"),
      "utf8"
    );
    await assembleContentTree(projectRoot);
    await fs.writeFile(scriptAbs, `${await fs.readFile(scriptAbs, "utf8")}\n补充一句测试台词。\n`, "utf8");

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "改动剧本与关键帧总单",
      summary: "验证重拼回基准条目需显式保留"
    });
    expect(pushed.batch.files.some((file) => file.relPath === step4Rel)).toBe(true);
    expect(pushed.batch.files.some((file) => file.relPath === scriptRel)).toBe(true);

    // Restore storyboard back to baseline and realign Tier 1 Step 4 sheet -> matchesBaseline = true
    await fs.writeFile(storyboardAbs, originalStoryboard, "utf8");
    const realigned = await realignAutoSummaryReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [step4Rel]
    });
    expect(realigned.matchesBaselineRelPaths).toContain(step4Rel);

    // Dismiss non-script companion files and accept scriptRel so ONLY step4Rel remains without resolution
    const companionPaths = pushed.batch.files
      .map((file) => file.relPath)
      .filter((relPath) => relPath !== step4Rel && relPath !== scriptRel);
    if (companionPaths.length > 0) {
      await dismissReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: companionPaths
      });
    }
    await acceptReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [scriptRel]
    });

    const afterAcceptOthers = (await listExternalReviewBatches(projectRoot)).find(
      (batch) => batch.batchId === pushed.batch.batchId
    );
    expect(afterAcceptOthers?.status).toBe("pending");
    const step4Entry = afterAcceptOthers?.files.find((file) => file.relPath === step4Rel);
    expect(step4Entry?.resolution).toBeUndefined();

    // Explicitly keeping step4Rel resolves the batch cleanly
    await acceptReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [step4Rel]
    });
    const afterFinalKeep = (await listExternalReviewBatches(projectRoot)).find(
      (batch) => batch.batchId === pushed.batch.batchId
    );
    expect(afterFinalKeep?.status).toBe("resolved");
    expect(afterFinalKeep?.files.find((file) => file.relPath === step4Rel)?.resolution).toBe("kept");
  });
});

describe("Stage 4 P3 U-200: MCP standard error codes & omitted optional arguments", () => {
  test("returns -32002 for missing resources, -32602 for invalid step param, and accepts omitted arguments on all-optional tools/prompts", async () => {
    const { projectRoot } = await seedContentTreeProject({
      prefix: "cranefilm-p3-mcp-"
    });
    await assembleContentTree(projectRoot);

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const client = new Client({ name: "p3-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Missing shot resource -> -32002 without duplicated MCP error prefix
      let missingShotErr: unknown;
      try {
        await client.readResource({ uri: "cranefilm://shots/shot-999" });
      } catch (error) {
        missingShotErr = error;
      }
      expect(missingShotErr).toBeInstanceOf(McpError);
      expect((missingShotErr as McpError).code).toBe(-32002);
      expect((missingShotErr as McpError).message).toContain("Unknown shotId: shot-999");
      expect((missingShotErr as McpError).message).not.toMatch(/MCP error -32002:\s*MCP error -32002:/u);

      // 2. Missing numeric workflow step -> -32002
      let missingStepErr: unknown;
      try {
        await client.readResource({ uri: "cranefilm://workflow/step/99" });
      } catch (error) {
        missingStepErr = error;
      }
      expect(missingStepErr).toBeInstanceOf(McpError);
      expect((missingStepErr as McpError).code).toBe(-32002);

      // 3. Malformed step parameter (`3abc`) -> -32602 InvalidParams (must NOT parseInt to step 3)
      for (const badUri of [
        "cranefilm://workflow/step/3abc",
        "cranefilm://workflow/step/3abc/03_分镜与镜头"
      ]) {
        let badStepErr: unknown;
        try {
          await client.readResource({ uri: badUri });
        } catch (error) {
          badStepErr = error;
        }
        expect(badStepErr, badUri).toBeInstanceOf(McpError);
        expect((badStepErr as McpError).code, badUri).toBe(ErrorCode.InvalidParams);
      }

      // 4. All-optional prompts succeed when `arguments` is omitted; required-arg prompt still rejects -32602
      for (const promptName of ["review_project", "verify_project"]) {
        const res = await client.getPrompt({ name: promptName });
        expect(res.messages.length).toBeGreaterThan(0);
      }
      let missingPromptArgErr: unknown;
      try {
        await client.getPrompt({ name: "inspect_shot" });
      } catch (error) {
        missingPromptArgErr = error;
      }
      expect(missingPromptArgErr).toBeInstanceOf(McpError);
      expect((missingPromptArgErr as McpError).code).toBe(ErrorCode.InvalidParams);

      // 5. All-optional tools succeed when `arguments` is omitted, while `tools/list` retains full parameter schemas
      const listedTools = await client.listTools();
      const listShotsTool = listedTools.tools.find((tool) => tool.name === "list_shots");
      expect(listShotsTool?.inputSchema?.properties).toBeDefined();
      expect(Object.keys(listShotsTool?.inputSchema?.properties ?? {})).toContain("sceneId");

      for (const toolName of [
        "list_shots",
        "run_project_verify",
        "list_open_annotations",
        "check_project_freshness",
        "lint_project_prompts",
        "get_review_queue_status",
        "list_media_status"
      ]) {
        const callRes = await client.callTool({ name: toolName });
        expect(callRes.isError, toolName).not.toBe(true);
      }

      // 6. Tool with required argument (`get_shot_context`) still fails validation when `arguments` is omitted
      const missingRequiredRes = await client.callTool({ name: "get_shot_context" });
      expect(missingRequiredRes.isError).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe("Cross-OS filesystem hardening (Linux NAME_MAX 255B & ENOTDIR)", () => {
  test("buildAtomicTempFileName caps long CJK temp names at <= 185 bytes and handles ENOTDIR cleanly", async () => {
    const longPropName = `${"长".repeat(60)}_道具图_v001_c01.png`;
    const tempName = buildAtomicTempFileName(longPropName);
    expect(tempName.startsWith(".")).toBe(true);
    expect(tempName.endsWith(".tmp")).toBe(true);
    expect(tempName).not.toContain("\uFFFD");
    expect(Buffer.byteLength(tempName, "utf8")).toBeLessThanOrEqual(185);

    const shortName = "00_视频发片提示词总单.md";
    expect(Buffer.byteLength(shortName, "utf8")).toBeLessThanOrEqual(120);
    expect(buildAtomicTempFileName(shortName).startsWith(`.${shortName}.`)).toBe(true);

    const tempRoot = await makeTempDir("cranefilm-cross-os-");
    const longTargetName = `${"长".repeat(68)}.md`;
    expect(Buffer.byteLength(longTargetName, "utf8")).toBe(207);
    const writeTarget = path.join(tempRoot, "writes", longTargetName);
    await writeTextAtomic(writeTarget, "ok-write");
    expect(await fs.readFile(writeTarget, "utf8")).toBe("ok-write");
    expect(await fs.readdir(path.dirname(writeTarget))).toEqual([longTargetName]);

    const copyTarget = path.join(tempRoot, "copies", longTargetName);
    await copyFileAtomic(writeTarget, copyTarget);
    expect(await fs.readFile(copyTarget, "utf8")).toBe("ok-write");
    expect(await fs.readdir(path.dirname(copyTarget))).toEqual([longTargetName]);

    // assertNoSymlinkInsideRoot stops cleanly at non-symlink regular file without probing child paths
    const obstructed = path.join(tempRoot, "obstructed-dir");
    const obstructedChild = path.join(obstructed, "child.md");
    await fs.writeFile(obstructed, "not-a-dir", "utf8");
    const lstatTracker = vi.spyOn(fs, "lstat");
    try {
      await expect(assertNoSymlinkInsideRoot(tempRoot, obstructedChild)).resolves.toBeUndefined();
      expect(lstatTracker.mock.calls.some(([target]) => String(target) === obstructedChild)).toBe(false);
    } finally {
      lstatTracker.mockRestore();
    }

    // Still rejects when the obstructing segment is a symlink
    const outsideDir = path.join(tempRoot, "outside");
    await fs.ensureDir(outsideDir);
    const symlinkPath = path.join(tempRoot, "symlink-dir");
    await fs.symlink(outsideDir, symlinkPath, process.platform === "win32" ? "junction" : "dir");
    await expect(assertNoSymlinkInsideRoot(tempRoot, path.join(symlinkPath, "child.md"))).rejects.toThrow(/符号链接/u);
  });

  test("assembleContentTree tolerates Linux ENOTDIR when 05_视频生成 is replaced by a regular file", async () => {
    const { projectRoot, storyboardRelPath } = await seedContentTreeProject({ prefix: "cranefilm-enotdir-" });
    await assembleContentTree(projectRoot, { force: true });

    const step5DirAbs = path.join(projectRoot, "05_视频生成");
    const step5Prefix = `${step5DirAbs}${path.sep}`;
    await fs.remove(step5DirAbs);
    await fs.writeFile(step5DirAbs, "占位文件", "utf8");

    const origFsLstat = fs.lstat.bind(fs);
    const origFspLstat = fsp.lstat.bind(fsp);
    const makeEnotdirError = (targetPath: string): NodeJS.ErrnoException => {
      const err = new Error(`ENOTDIR: not a directory, lstat '${targetPath}'`) as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      return err;
    };
    const fsLstatSpy = vi.spyOn(fs, "lstat").mockImplementation(((target: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
      if (typeof target === "string" && target.startsWith(step5Prefix)) {
        return Promise.reject(makeEnotdirError(target));
      }
      return (origFsLstat as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstat);
    const fspLstatSpy = vi.spyOn(fsp, "lstat").mockImplementation(((target: Parameters<typeof fsp.lstat>[0], ...rest: unknown[]) => {
      if (typeof target === "string" && target.startsWith(step5Prefix)) {
        return Promise.reject(makeEnotdirError(target));
      }
      return (origFspLstat as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fsp.lstat);

    try {
      const sbAbs = path.join(projectRoot, storyboardRelPath);
      const original = await fs.readFile(sbAbs, "utf8");
      await fs.writeFile(sbAbs, original.replace("推门瞬间", "推门张望"), "utf8");

      const result = await assembleContentTree(projectRoot, { force: true });
      expect(result.ok).toBe(false);
      expect(result.writeFailures.map((entry) => entry.relPath)).toEqual(["05_视频生成/00_视频发片提示词总单.md"]);
      expect(await fs.pathExists(path.join(projectRoot, "02_世界设定/00_设定总表.md"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"))).toBe(true);
    } finally {
      fsLstatSpy.mockRestore();
      fspLstatSpy.mockRestore();
    }
  });
});
