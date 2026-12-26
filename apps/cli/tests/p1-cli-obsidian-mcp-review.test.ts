import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  cleanInProjectObsidianView,
  rebuildInProjectObsidianView,
  renderCleanViewSummary
} from "../src/lib/maintenance.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { buildMcpMediaStatus } from "../src/lib/mcp/tools.js";
import {
  describeMediaFile,
  mediaOutputDirectory,
  mediaRecordPath,
  mediaRecordsDirectory,
  renderMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { renderShotReviewCanvases } from "../src/lib/obsidian/canvas.js";
import { defaultNotesIndexContent, renderDashboardFiles } from "../src/lib/obsidian/dashboard.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import {
  projectionManifestPath,
  readProjectionManifest,
  renderProjectionManifest
} from "../src/lib/obsidian/manifest.js";
import {
  buildMediaReviewDisplay,
  planMediaReviewAssets,
  readProjectMediaRecords,
  renderMediaReviewFiles
} from "../src/lib/obsidian/media-viewer.js";
import { mediaReviewDirectory, mediaReviewPagePath, notesIndexPath } from "../src/lib/obsidian/routes.js";
import type { ObsidianProjectionManifest, ObsidianSourceFile } from "../src/lib/obsidian/types.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import {
  createReviewAnnotation,
  initOrReadReviewBaseline,
  listReviewAnnotations,
  pushReviewBatch
} from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import { resolveInProjectObsidianView } from "../src/lib/view-layer.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const cliDistEntry = path.resolve(__dirname, "..", "dist", "index.js");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createSyncedDemoProject(projectName = "s2-6-demo"): Promise<string> {
  const root = await makeTempDir("cranefilm-s2-6-proj-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, pack: "official-ai-video", ide: "codex" });
  return projectRoot;
}

async function seedTwoShotContentTree(projectRoot: string): Promise<void> {
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  const shot1Dir = path.join(groupDir, "镜头-001");
  const shot2Dir = path.join(groupDir, "镜头-002");
  await fs.ensureDir(shot1Dir);
  await fs.ensureDir(shot2Dir);

  await fs.writeFile(path.join(sceneDir, "00_场总览.md"), "# 场-001：晨光集市\n", "utf8");
  await fs.writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：开场\n", "utf8");

  await fs.writeFile(
    path.join(shot1Dir, "00_镜头-001.md"),
    "# 镜头 001：入场\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shot1Dir, "分镜-01.md"),
    [
      "# 分镜-01：推门",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      "- **画面与动作**：人物推开木门。",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推门半开",
      "",
      "```text",
      "中景，清晨阳光照入木门，自然写实电影质感。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景跟拍推门进入，无配乐、无字幕。",
      "```"
    ].join("\n"),
    "utf8"
  );

  await fs.writeFile(
    path.join(shot2Dir, "00_镜头-002.md"),
    "# 镜头 002：驻足\n\n- 观看顺序：2\n- 目标时长：10 秒\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shot2Dir, "分镜-01.md"),
    [
      "# 分镜-01：驻足",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：近景。",
      "- **画面与动作**：人物停步。",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：刚停步",
      "",
      "```text",
      "近景，人物刚停步，清晨柔光。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：近景稳拍，人物刚停步，无配乐、无字幕。",
      "```"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shot2Dir, "分镜-02.md"),
    [
      "# 分镜-02：抬头",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：近景。",
      "- **画面与动作**：人物抬头望向晨雾。",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 02",
      "",
      "- 对应分镜：分镜 2",
      "- 关键时刻：抬头望天",
      "",
      "```text",
      "近景，人物抬头望向晨雾，自然胶片质感。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头2：近景慢推，人物抬头望向晨雾，无配乐、无字幕。",
      "```"
    ].join("\n"),
    "utf8"
  );
}

async function tryCreateDirLink(target: string, linkPath: string): Promise<boolean> {
  await fs.ensureDir(path.dirname(linkPath));
  try {
    await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

async function tryCreateFileLink(target: string, linkPath: string): Promise<boolean> {
  await fs.ensureDir(path.dirname(linkPath));
  try {
    await fs.symlink(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

describe("U-018: clean-view non-file guard, nested .git force guard, stale export lock recovery, CLI symlink guard", () => {
  test("cleanInProjectObsidianView refuses non-regular directory entry in manifest and preserves nested files", async () => {
    const projectRoot = await createSyncedDemoProject("u018-clean-dir");
    const vaultRoot = resolveInProjectObsidianView(projectRoot);
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: false, includePluginRecipes: false, inProjectView: true });

    const manifest = (await readProjectionManifest(vaultRoot)) as ObsidianProjectionManifest;
    const trapDirRel = "01_阶段审核/fake-generated.md";
    const trapDirAbs = path.join(vaultRoot, ...trapDirRel.split("/"));
    const innerFile = path.join(trapDirAbs, "important.txt");
    await fs.outputFile(innerFile, "must-not-delete", "utf8");
    await fs.writeFile(
      path.join(vaultRoot, projectionManifestPath),
      renderProjectionManifest({
        ...manifest,
        files: [...manifest.files, { vaultPath: trapDirRel, contentHash: "deadbeef" }]
      }),
      "utf8"
    );

    await expect(cleanInProjectObsidianView({ projectRoot })).rejects.toThrow(/non-regular file/i);
    expect(await fs.readFile(innerFile, "utf8")).toBe("must-not-delete");
  });

  test("exportObsidianVault --force refuses nested .git directory inside output root", async () => {
    const projectRoot = await createSyncedDemoProject("u018-nested-git");
    const outRoot = await makeTempDir("cranefilm-u018-nested-git-vault-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });

    const nestedGitConfig = path.join(outRoot, "04_个人笔记", "subrepo", ".git", "config");
    await fs.outputFile(nestedGitConfig, "[core]\n", "utf8");

    await expect(
      exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false })
    ).rejects.toThrow("containing .git");
    expect(await fs.pathExists(nestedGitConfig)).toBe(true);
  });

  test("exportObsidianVault recovers stale same-host dead-PID export lock while refusing active same-host lock", async () => {
    const projectRoot = await createSyncedDemoProject("u018-export-lock");
    const outRoot = await makeTempDir("cranefilm-u018-lock-vault-");
    const lockPath = `${outRoot}.cranefilm-export.lock`;
    tempRoots.push(lockPath);

    // 1) 同宿主机死进程遗留锁 -> 自动回收并完成导出，结束后不留锁文件
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        projectName: "crashed-project",
        pid: 99999999,
        host: os.hostname(),
        token: "stale-dead-token",
        heartbeatMs: 5000,
        startedAt: new Date(Date.now() - 120_000).toISOString()
      }),
      "utf8"
    );
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });
    expect(await fs.pathExists(lockPath)).toBe(false);

    // 2) 同宿主机活进程新鲜锁 -> 正常拒绝
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        projectName: "active-project",
        pid: process.pid,
        host: os.hostname(),
        token: "active-live-token",
        heartbeatMs: 5000,
        startedAt: new Date().toISOString()
      }),
      "utf8"
    );
    await expect(
      exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: false })
    ).rejects.toThrow("Another Obsidian export is already running");
    await fs.remove(lockPath);
  });

  test("CLI clean-view and export-obsidian --in-project-view reject symlink projectRoot", async () => {
    const realProject = await createSyncedDemoProject("u018-cli-symlink");
    const linkParent = await makeTempDir("cranefilm-u018-cli-link-");
    const linkedProject = path.join(linkParent, "linked-project");
    if (!(await tryCreateDirLink(realProject, linkedProject))) {
      return;
    }

    await expect(
      execFileAsync(process.execPath, [cliDistEntry, "export-obsidian", "--project", linkedProject, "--in-project-view"])
    ).rejects.toThrow(/non-symlink directory/i);

    await expect(
      execFileAsync(process.execPath, [cliDistEntry, "clean-view", "--project", linkedProject])
    ).rejects.toThrow(/non-symlink directory/i);
  });
});

describe("U-041: preserve user-edited 04_个人笔记/说明.md, non-.md attachments, .obsidian/ UI config, and modified generated notes", () => {
  test("force rebuild preserves user-edited 04_个人笔记/说明.md (without deleting manifest entry), binary attachments, and .obsidian/ config while passing verify-obsidian", async () => {
    const projectRoot = await createSyncedDemoProject("u041-force-preserve");
    const outRoot = await makeTempDir("cranefilm-u041-force-vault-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });

    const notesPath = path.join(outRoot, ...notesIndexPath.split("/"));
    const binaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const binaryPdf = Buffer.from("%PDF-1.4\n%test\n", "utf8");
    const pngPath = path.join(outRoot, "04_个人笔记", "sketch.png");
    const pdfPath = path.join(outRoot, "04_个人笔记", "reference.pdf");
    const appearancePath = path.join(outRoot, ".obsidian", "appearance.json");
    const snippetPath = path.join(outRoot, ".obsidian", "snippets", "director.css");

    // 直接编辑清单已追踪的 04_个人笔记/说明.md（不手工改 投影清单.json）
    await fs.writeFile(notesPath, `${defaultNotesIndexContent}\n导演新增审阅备注：片头节奏再紧一点。\n`, "utf8");
    await fs.outputFile(pngPath, binaryPng);
    await fs.outputFile(pdfPath, binaryPdf);
    await fs.outputFile(appearancePath, "{\"theme\":\"obsidian\",\"accentColor\":\"#4c8bf5\"}\n", "utf8");
    await fs.outputFile(snippetPath, "body { font-size: 15px; }\n", "utf8");

    // 1) --force（不含 includeObsidianUi）全部保留且 verify-obsidian 零报错
    const res1 = await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });
    expect(res1.operations.find((op) => op.vaultPath === notesIndexPath)?.status).toBe("skipped-user-modified");
    expect(await fs.readFile(notesPath, "utf8")).toContain("导演新增审阅备注：片头节奏再紧一点。");
    expect((await fs.readFile(pngPath)).equals(binaryPng)).toBe(true);
    expect((await fs.readFile(pdfPath)).equals(binaryPdf)).toBe(true);
    expect(await fs.readFile(appearancePath, "utf8")).toContain("#4c8bf5");
    expect(await fs.readFile(snippetPath, "utf8")).toContain("font-size: 15px");

    const manifestAfter = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    expect(manifestAfter.files.some((entry) => entry.vaultPath === notesIndexPath)).toBe(false);
    const verify1 = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verify1.issues).toEqual([]);
    expect(verify1.ok).toBe(true);

    // 2) --force --include-obsidian-ui 仍保留用户自定义的 .obsidian/appearance.json 与 snippets
    const res2 = await exportObsidianVault({
      projectRoot,
      outRoot,
      force: true,
      includePluginRecipes: false,
      includeObsidianUi: true
    });
    expect(res2.operations.find((op) => op.vaultPath === ".obsidian/appearance.json")?.status).toBe("skipped-user-config-existing");
    expect(await fs.readFile(appearancePath, "utf8")).toContain("#4c8bf5");
    expect(await fs.readFile(snippetPath, "utf8")).toContain("font-size: 15px");
    expect(await fs.pathExists(path.join(outRoot, ".obsidian", "cranefilm-suggested", "appearance.json"))).toBe(true);
    const verify2 = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verify2.issues).toEqual([]);
    expect(verify2.ok).toBe(true);
  });

  test("clean-view skips user-modified generated files & 04_个人笔记/说明.md; rebuild-view preserves edited 04_个人笔记/说明.md and passes verify", async () => {
    const projectRoot = await createSyncedDemoProject("u041-clean-rebuild");
    const vaultRoot = resolveInProjectObsidianView(projectRoot);
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: false, includePluginRecipes: false, inProjectView: true });

    const notesPath = path.join(vaultRoot, ...notesIndexPath.split("/"));
    const overviewPath = path.join(vaultRoot, "00_开始审阅", "01_审阅总览.md");
    await fs.writeFile(notesPath, `${defaultNotesIndexContent}\n我的长期意见。\n`, "utf8");
    await fs.appendFile(overviewPath, "\n本地手写补充，clean-view 不可误删。\n", "utf8");

    const cleanRes = await cleanInProjectObsidianView({ projectRoot });
    expect(cleanRes.operations.find((op) => op.vaultPath === notesIndexPath)?.status).toBe("skipped-user-modified");
    expect(cleanRes.operations.find((op) => op.vaultPath === "00_开始审阅/01_审阅总览.md")?.status).toBe("skipped-user-modified");
    expect(renderCleanViewSummary(cleanRes)).toContain("skipped user-modified files: 2");
    expect(await fs.readFile(notesPath, "utf8")).toContain("我的长期意见。");
    expect(await fs.readFile(overviewPath, "utf8")).toContain("本地手写补充，clean-view 不可误删。");

    // 还原 01_审阅总览.md（移除后重建），仅保留用户手改的 04_个人笔记/说明.md，验证 rebuild-view 全绿通过
    await fs.remove(overviewPath);
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: true, includePluginRecipes: false, inProjectView: true });
    const rebuildRes = await rebuildInProjectObsidianView({ repoRoot, projectRoot, skipSync: true });
    expect(rebuildRes.verificationIssues).toEqual([]);
    expect(await fs.readFile(notesPath, "utf8")).toContain("我的长期意见。");
  });
});

describe("U-042: review push --resolves and MCP review_push do not resolve tickets on 0 diff or initial baseline", () => {
  test("skips annotation resolution with clear warning when diff is empty (direct API and MCP review_push)", async () => {
    const projectRoot = await createSyncedDemoProject("u042-zero-diff");
    await initOrReadReviewBaseline(projectRoot, { force: true });
    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "把结尾收束写得更有余韵"
    });

    // 1) 直接调用 pushReviewBatch（0 差异）
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "空推审测试",
      summary: "未改正式文稿时不应核销工单",
      resolves: ["ANN-001"]
    });
    expect(pushed.batch.files).toEqual([]);
    expect(pushed.resolvedAnnotationIds).toEqual([]);
    expect(pushed.batch.resolvedAnnotationIds).toBeUndefined();
    expect(pushed.annotationWarnings?.some((w) => w.includes("ANN-001") && w.includes("0 个改动文件"))).toBe(true);

    const listedAfterDirect = await listReviewAnnotations(projectRoot);
    expect(listedAfterDirect.ok && listedAfterDirect.openCount).toBe(1);
    expect(listedAfterDirect.ok && listedAfterDirect.annotations[0]?.id).toBe("ANN-001");

    // 2) 通过 MCP review_push（0 差异）
    const server = await createAiVideoMcpServer({ projectRoot, pack: "official-ai-video", ide: "codex" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "u042-client", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const mcpRes = await client.callTool({
        name: "review_push",
        arguments: {
          title: "MCP 空推审",
          summary: "0 差异不应核销 ANN-001",
          resolves: ["ANN-001"]
        }
      });
      expect(mcpRes.isError).not.toBe(true);
      const parsed = JSON.parse((mcpRes.content as Array<{ type: string; text: string }>)[0]!.text) as {
        resolvedAnnotationIds?: string[];
        annotationWarnings?: string[];
      };
      expect(parsed.resolvedAnnotationIds).toEqual([]);
      expect(parsed.annotationWarnings?.some((w) => w.includes("ANN-001"))).toBe(true);
    } finally {
      await client.close();
    }

    const listedAfterMcp = await listReviewAnnotations(projectRoot);
    expect(listedAfterMcp.ok && listedAfterMcp.openCount).toBe(1);
  });

  test("skips annotation resolution with warning when first push auto-initializes baseline", async () => {
    const projectRoot = await createSyncedDemoProject("u042-first-baseline");
    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "补充主角动机"
    });
    // 模拟老项目尚未建立 review-baseline
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "首次建基线推审",
      summary: "首次初始化基线不应核销既有工单",
      resolves: ["ANN-001"]
    });
    expect(pushed.baselineInitialized).toBe(true);
    expect(pushed.resolvedAnnotationIds).toEqual([]);
    expect(pushed.annotationWarnings?.some((w) => w.includes("首次自动初始化审阅基线") && w.includes("ANN-001"))).toBe(true);

    const listed = await listReviewAnnotations(projectRoot);
    expect(listed.ok && listed.openCount).toBe(1);
  });
});

describe("U-043: Obsidian projection honors .cranefilm/shot-overrides.json and keyframe_mode: skip without broken anchors", () => {
  test("respects skipKeyframes and deletedKeyframeIds across shot hub, handoff, storyboard page, and shot review canvas", async () => {
    const projectRoot = await createSyncedDemoProject("u043-overrides");
    await seedTwoShotContentTree(projectRoot);

    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": { skipKeyframes: true },
            "shot-002": { deletedKeyframeIds: ["keyframe-01"] }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);

    const vaultRoot = resolveInProjectObsidianView(projectRoot);
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: true, includePluginRecipes: false, inProjectView: true });

    const verifyRes = await verifyObsidianVault({ projectRoot, vaultRoot });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);

    const shot1Hub = await fs.readFile(path.join(vaultRoot, "02_按镜头联查", "单镜头", "shot-001.md"), "utf8");
    expect(shot1Hub).toContain("图片提示词：已跳过");
    expect(shot1Hub).not.toContain("#shot-001-keyframe-01");

    const shot1Sb = await fs.readFile(
      path.join(vaultRoot, "02_按镜头联查", "内容树", "分镜", "shot-001", "storyboard-01.md"),
      "utf8"
    );
    expect(shot1Sb).toContain("已跳过");
    expect(shot1Sb).not.toContain("#shot-001-keyframe-01");

    const shot1Canvas = await fs.readFile(
      path.join(vaultRoot, "02_按镜头联查", "逐镜头审阅画布", "shot-001.canvas"),
      "utf8"
    );
    expect(shot1Canvas).toContain("已跳过图片提示词");
    expect(shot1Canvas).not.toContain("#shot-001-keyframe-01");

    const shot2Hub = await fs.readFile(path.join(vaultRoot, "02_按镜头联查", "单镜头", "shot-002.md"), "utf8");
    expect(shot2Hub).not.toContain("#shot-002-keyframe-01");
    expect(shot2Hub).toContain("#shot-002-keyframe-02");

    const shot2Sb1 = await fs.readFile(
      path.join(vaultRoot, "02_按镜头联查", "内容树", "分镜", "shot-002", "storyboard-01.md"),
      "utf8"
    );
    expect(shot2Sb1).not.toContain("#shot-002-keyframe-01");
    expect(shot2Sb1).toContain("无独立关键帧");

    const shot2Sb2 = await fs.readFile(
      path.join(vaultRoot, "02_按镜头联查", "内容树", "分镜", "shot-002", "storyboard-02.md"),
      "utf8"
    );
    expect(shot2Sb2).not.toContain("#shot-002-keyframe-01");
    expect(shot2Sb2).toContain("#shot-002-keyframe-02");

    const shot2Canvas = await fs.readFile(
      path.join(vaultRoot, "02_按镜头联查", "逐镜头审阅画布", "shot-002.canvas"),
      "utf8"
    );
    expect(shot2Canvas).not.toContain("#shot-002-keyframe-01");
    expect(shot2Canvas).toContain("#shot-002-keyframe-02");
  });

  test("filters unprompted keyframes in storyboard page and canvas when keyframeMode is skip", () => {
    const sbEmptyPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const sourceFiles: ObsidianSourceFile[] = [
      {
        sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        sourceKind: "storyboard",
        step: 3,
        title: "镜头 001",
        shotGroupId: "group-001",
        shotId: "shot-001"
      },
      {
        sourcePath: sbEmptyPath,
        sourceKind: "storyboard",
        step: 3,
        title: "分镜-01",
        shotGroupId: "group-001",
        keyframeIds: ["keyframe-01"]
      },
      {
        sourcePath: "04_关键帧生成/00_图片发片提示词总单.md",
        sourceKind: "image-prompt",
        step: 4,
        title: "图片发片提示词总单"
      }
    ];
    const promptedMap = new Map<string, Set<string>>([[sbEmptyPath, new Set<string>()]]);
    const dashboards = renderDashboardFiles("demo", sourceFiles, false, undefined, null, false, undefined, "skip", true, "codex", promptedMap);
    const sbPage = dashboards.find((f) => f.vaultPath === "02_按镜头联查/内容树/分镜/shot-001/storyboard-01.md")?.content ?? "";
    expect(sbPage).toContain("已跳过");
    expect(sbPage).not.toContain("#shot-001-keyframe-01");

    const canvases = renderShotReviewCanvases(sourceFiles, "skip", promptedMap);
    const canvas1 = canvases.find((f) => f.vaultPath.endsWith("shot-001.canvas"))?.content ?? "";
    expect(canvas1).toContain("已跳过图片提示词");
    expect(canvas1).not.toContain("#shot-001-keyframe-01");
  });
});

describe("U-044: MCP server & pushReviewBatch project boundary and symlink read isolation", () => {
  test("rejects non-project directories and symlink roots without creating .cranefilm/", async () => {
    const nonProjectDir = await makeTempDir("cranefilm-u044-non-project-");
    await expect(
      createAiVideoMcpServer({ projectRoot: nonProjectDir, pack: "official-ai-video", ide: "codex" })
    ).rejects.toThrow(/missing project\.config\.yaml/i);
    await expect(
      pushReviewBatch({ projectRoot: nonProjectDir, title: "非法目录", summary: "应拒绝" })
    ).rejects.toThrow(/project\.config\.yaml/i);
    expect(await fs.pathExists(path.join(nonProjectDir, ".cranefilm"))).toBe(false);

    const realProject = await createSyncedDemoProject("u044-real-project");
    const linkContainer = await makeTempDir("cranefilm-u044-link-");
    const linkedProject = path.join(linkContainer, "linked-root");
    if (await tryCreateDirLink(realProject, linkedProject)) {
      await expect(
        createAiVideoMcpServer({ projectRoot: linkedProject, pack: "official-ai-video", ide: "codex" })
      ).rejects.toThrow(/non-symlink directory/i);
      await expect(
        pushReviewBatch({ projectRoot: linkedProject, title: "软链目录", summary: "应拒绝" })
      ).rejects.toThrow(/non-symlink directory/i);
    }
  });

  test("damaged project.config.yaml allows MCP startup for D4 diagnosis but blocks review_push with zero .cranefilm/ creation", async () => {
    const brokenRoot = await makeTempDir("cranefilm-u044-broken-yaml-");
    await fs.writeFile(path.join(brokenRoot, "project.config.yaml"), "pack: [invalid: yaml:\n", "utf8");

    const server = await createAiVideoMcpServer({ projectRoot: brokenRoot, pack: "official-ai-video", ide: "codex" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "u044-d4-client", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const verifyRes = await client.callTool({ name: "run_project_verify", arguments: {} });
      expect(verifyRes.isError).not.toBe(true);
      const pushRes = await client.callTool({
        name: "review_push",
        arguments: { title: "坏配置推审", summary: "应拒绝写入" }
      });
      expect(pushRes.isError).toBe(true);
    } finally {
      await client.close();
    }
    expect(await fs.pathExists(path.join(brokenRoot, ".cranefilm"))).toBe(false);
  });

  test("readProjectMediaRecords and buildMcpMediaStatus reject symlinked 素材记录/ pointing outside projectRoot", async () => {
    const projectRoot = await createSyncedDemoProject("u044-symlink-media-records");
    const outsideDir = await makeTempDir("cranefilm-u044-outside-media-");
    await fs.writeFile(path.join(outsideDir, "secret.md"), "# outside\n", "utf8");

    const mediaRecordsDir = path.join(projectRoot, mediaRecordsDirectory);
    await fs.remove(mediaRecordsDir);
    if (await tryCreateDirLink(outsideDir, mediaRecordsDir)) {
      await expect(readProjectMediaRecords(projectRoot)).rejects.toThrow(/符号链接|symlink/i);
      await expect(buildMcpMediaStatus(projectRoot)).rejects.toThrow(/符号链接|symlink/i);
    }

    // 也验证单个记录文件为软链时被拒
    await fs.remove(mediaRecordsDir);
    await fs.ensureDir(mediaRecordsDir);
    const linkedRecord = path.join(mediaRecordsDir, "角色-001_三视图.md");
    if (await tryCreateFileLink(path.join(outsideDir, "secret.md"), linkedRecord)) {
      await expect(readProjectMediaRecords(projectRoot)).rejects.toThrow(/符号链接|symlink/i);
    }
  });
});

describe("U-045: deterministic category/purpose isolation and same-filename candidate disambiguation in Obsidian media viewer", () => {
  function makeCandidate(overrides: Partial<MediaCandidateRecord>): MediaCandidateRecord {
    return {
      version: 1,
      candidate: 1,
      fileName: "v001_c01.png",
      platformStatus: "completed",
      downloadStatus: "downloaded",
      reviewStatus: "unreviewed",
      selected: true,
      ...overrides
    };
  }

  function makeRecord(identity: MediaIdentity, displayName: string, candidates: MediaCandidateRecord[], currentSelection?: string): MediaRecord {
    return {
      identity,
      displayName,
      source: "generated",
      ...(currentSelection ? { currentSelection } : {}),
      candidates,
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z"
    };
  }

  test("isolates same-fileName assets across different purposes of the same object and different keyframes of the same shot", async () => {
    const projectRoot = await createSyncedDemoProject("u045-purpose-isolation");
    const outRoot = await makeTempDir("cranefilm-u045-purpose-vault-");

    // 同一角色两种用途（三视图 vs 定妆照）均使用同名文件 v001_c01.png，但字节与四态不同
    const triviewId: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "三视图" };
    const costumeId: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "定妆照" };
    const triviewRel = `${mediaOutputDirectory(triviewId)}/triview/v001_c01.png`;
    const costumeRel = `${mediaOutputDirectory(costumeId)}/costume/v001_c01.png`;
    await fs.outputFile(path.join(projectRoot, ...triviewRel.split("/")), "TRIVIEW_BYTES", "utf8");
    await fs.outputFile(path.join(projectRoot, ...costumeRel.split("/")), "COSTUME_BYTES", "utf8");
    const triviewDesc = await describeMediaFile(path.join(projectRoot, ...triviewRel.split("/")));

    await fs.outputFile(
      path.join(projectRoot, ...mediaRecordPath(triviewId).split("/")),
      renderMediaRecord(
        makeRecord(
          triviewId,
          "角色-001 三视图",
          [makeCandidate({ fileName: "v001_c01.png", relativePath: triviewRel, reviewStatus: "accepted", sha256: triviewDesc!.sha256 })],
          "v001_c01.png"
        )
      ),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...mediaRecordPath(costumeId).split("/")),
      renderMediaRecord(
        makeRecord(
          costumeId,
          "角色-001 定妆照",
          [makeCandidate({ fileName: "v001_c01.png", relativePath: costumeRel, reviewStatus: "unreviewed" })],
          "v001_c01.png"
        )
      ),
      "utf8"
    );

    // 同镜头两个关键帧（关键帧-01 vs 关键帧-02）均使用同名 preview.png
    const kf1Id: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const kf2Id: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-02" };
    const kf1Rel = `${mediaOutputDirectory(kf1Id)}/kf1/preview.png`;
    const kf2Rel = `${mediaOutputDirectory(kf2Id)}/kf2/preview.png`;
    await fs.outputFile(path.join(projectRoot, ...kf1Rel.split("/")), "KF1_BYTES", "utf8");
    await fs.outputFile(path.join(projectRoot, ...kf2Rel.split("/")), "KF2_BYTES", "utf8");
    await fs.outputFile(
      path.join(projectRoot, ...mediaRecordPath(kf1Id).split("/")),
      renderMediaRecord(makeRecord(kf1Id, "镜头-001 关键帧 01", [makeCandidate({ fileName: "preview.png", relativePath: kf1Rel })], "preview.png")),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...mediaRecordPath(kf2Id).split("/")),
      renderMediaRecord(makeRecord(kf2Id, "镜头-001 关键帧 02", [makeCandidate({ fileName: "preview.png", relativePath: kf2Rel })], "preview.png")),
      "utf8"
    );

    const exportRes = await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });
    const verifyRes = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);

    // 副本文件互不覆盖且字节完全独立
    expect(
      await fs.readFile(path.join(outRoot, mediaReviewDirectory, "_素材", "参考素材", "角色", "角色-001", "三视图", "v001_c01.png"), "utf8")
    ).toBe("TRIVIEW_BYTES");
    expect(
      await fs.readFile(path.join(outRoot, mediaReviewDirectory, "_素材", "参考素材", "角色", "角色-001", "定妆照", "v001_c01.png"), "utf8")
    ).toBe("COSTUME_BYTES");
    expect(
      await fs.readFile(path.join(outRoot, mediaReviewDirectory, "_素材", "关键帧", "镜头-001", "关键帧-01", "preview.png"), "utf8")
    ).toBe("KF1_BYTES");
    expect(
      await fs.readFile(path.join(outRoot, mediaReviewDirectory, "_素材", "关键帧", "镜头-001", "关键帧-02", "preview.png"), "utf8")
    ).toBe("KF2_BYTES");

    // 四态完全独立（三视图：你已接受；定妆照：等你看）
    const triviewPage = exportRes.files.find((f) => f.vaultPath === mediaReviewPagePath("character", "角色-001", "三视图"))!.content;
    const costumePage = exportRes.files.find((f) => f.vaultPath === mediaReviewPagePath("character", "角色-001", "定妆照"))!.content;
    expect(triviewPage).toContain("- 人工审核：**你已接受**");
    expect(costumePage).toContain("- 人工审核：**等你看**");
  });

  test("disambiguates two candidates with identical fileName in different subdirectories within one record", async () => {
    const projectRoot = await createSyncedDemoProject("u045-same-record-dup");
    const outRoot = await makeTempDir("cranefilm-u045-same-record-vault-");

    const kfId: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const relA = `${mediaOutputDirectory(kfId)}/round-a/preview.png`;
    const relB = `${mediaOutputDirectory(kfId)}/round-b/preview.png`;
    await fs.outputFile(path.join(projectRoot, ...relA.split("/")), "ROUND_A_BYTES", "utf8");
    await fs.outputFile(path.join(projectRoot, ...relB.split("/")), "ROUND_B_BYTES", "utf8");
    const descA = await describeMediaFile(path.join(projectRoot, ...relA.split("/")));

    await fs.outputFile(
      path.join(projectRoot, ...mediaRecordPath(kfId).split("/")),
      renderMediaRecord(
        makeRecord(
          kfId,
          "镜头-001 关键帧 01",
          [
            makeCandidate({ version: 1, candidate: 1, fileName: "preview.png", relativePath: relA, reviewStatus: "accepted", selected: true, sha256: descA!.sha256 }),
            makeCandidate({ version: 2, candidate: 1, fileName: "preview.png", relativePath: relB, reviewStatus: "unreviewed", selected: false })
          ],
          "preview.png"
        )
      ),
      "utf8"
    );

    const planned = await planMediaReviewAssets(projectRoot);
    expect(planned).toHaveLength(2);
    expect(new Set(planned.map((a) => a.vaultPath)).size).toBe(2);

    const exportRes = await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });
    const verifyRes = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);

    const bytes = await Promise.all(
      planned.map((a) => fs.readFile(path.join(outRoot, ...a.vaultPath.split("/")), "utf8"))
    );
    expect(bytes.sort()).toEqual(["ROUND_A_BYTES", "ROUND_B_BYTES"]);

    const page = exportRes.files.find((f) => f.vaultPath === mediaReviewPagePath("keyframe", "镜头-001", "关键帧-01"))!.content;
    for (const asset of planned) {
      expect(page).toContain(`![[${asset.embedTarget}]]`);
    }
  });

  test("renders distinct pages and assets when character and scene share identical objectId and purpose", async () => {
    const projectRoot = await createSyncedDemoProject("u045-cross-category");
    const charId: MediaIdentity = { category: "character", objectId: "共享-001", purpose: "主图" };
    const sceneId: MediaIdentity = { category: "scene", objectId: "共享-001", purpose: "主图" };
    const charRel = `${mediaOutputDirectory(charId)}/main.png`;
    const sceneRel = `${mediaOutputDirectory(sceneId)}/main.png`;
    await fs.outputFile(path.join(projectRoot, ...charRel.split("/")), "CHAR_MAIN", "utf8");
    await fs.outputFile(path.join(projectRoot, ...sceneRel.split("/")), "SCENE_MAIN", "utf8");
    await fs.outputFile(
      path.join(projectRoot, mediaRecordsDirectory, "角色_共享-001_主图.md"),
      renderMediaRecord(makeRecord(charId, "角色 共享-001", [makeCandidate({ fileName: "main.png", relativePath: charRel })], "main.png")),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, mediaRecordsDirectory, "场景_共享-001_主图.md"),
      renderMediaRecord(makeRecord(sceneId, "场景 共享-001", [makeCandidate({ fileName: "main.png", relativePath: sceneRel })], "main.png")),
      "utf8"
    );

    const display = await buildMediaReviewDisplay(projectRoot);
    const pages = await renderMediaReviewFiles(projectRoot, display);
    const pagePaths = pages.map((p) => p.vaultPath);
    expect(new Set(pagePaths).size).toBe(pagePaths.length);
    expect(pagePaths).toContain("05_素材审阅/参考素材/角色/共享-001/主图.md");
    expect(pagePaths).toContain("05_素材审阅/参考素材/场景/共享-001/主图.md");
    expect(display.assets.size).toBe(2);
  });
});
