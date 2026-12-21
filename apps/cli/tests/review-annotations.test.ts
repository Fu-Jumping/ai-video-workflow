import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import * as contentTreeModule from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { buildMcpPrompts } from "../src/lib/mcp/prompts.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { LockOrderViolationError, withProjectFileLock } from "../src/lib/project-file-lock.js";
import {
  ANNOTATIONS_MANAGED_END,
  ANNOTATIONS_MANAGED_START,
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  LEGACY_NOTES_HEADING,
  REVISION_ANNOTATION_REL_PATH,
  acceptReviewFiles,
  createReviewAnnotation,
  initOrReadReviewBaseline,
  isReviewAnnotationError,
  listExternalReviewBatches,
  listReviewAnnotations,
  normalizeAnnotationIds,
  pushReviewBatch,
  readReviewAnnotations,
  revertReviewFiles,
  updateReviewAnnotationStatus,
  withReviewFileLock
} from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const builtCliEntry = path.resolve(__dirname, "..", "dist", "index.js");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(name = "ann-demo"): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-ann-"));
  tempRoots.push(root);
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

describe("模块 2A：结构化返修工单、受管批注投影与 CLI / MCP 联动", () => {
  test("单调递增 ID（含 >999 自然增长且永不复用）、只读零写入与 normalizeAnnotationIds 规范化", async () => {
    const projectRoot = await makeProject("monotonic-ids");
    const jsonAbs = path.join(projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);
    const mdAbs = path.join(projectRoot, REVISION_ANNOTATION_REL_PATH);

    // 缺失 JSON 时严格只读零写入
    const emptyRead = await readReviewAnnotations(projectRoot);
    expect(emptyRead.ok).toBe(true);
    if (emptyRead.ok) {
      expect(emptyRead.data).toEqual({ schemaVersion: 1, nextSeq: 1, updatedAt: "", annotations: [] });
      expect(emptyRead.hasLegacyNotes).toBe(false);
    }
    expect(await fs.pathExists(jsonAbs)).toBe(false);
    expect(await fs.pathExists(mdAbs)).toBe(false);

    // 规范化校验
    expect(normalizeAnnotationIds([" ann-001 , ANN-002", "ANN-001", "ANN-1000", "bad-1", "ANN-9"])).toEqual({
      validIds: ["ANN-001", "ANN-002", "ANN-1000"],
      invalidIds: ["bad-1", "ANN-9"]
    });

    const first = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      fieldKey: "premise",
      fieldLabel: "一句话前提",
      instruction: "把冲突提前到前三秒"
    });
    const second = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      instruction: "补充开场雨声氛围"
    });
    expect(first.annotationId).toBe("ANN-001");
    expect(second.annotationId).toBe("ANN-002");
    expect(first.clipboardText).toContain("--resolves ANN-001");
    expect(first.clipboardText).toContain('resolves: ["ANN-001"]');

    // 标为已解决后继续新建，永不复用旧编号
    await updateReviewAnnotationStatus(projectRoot, {
      annotationId: "ANN-001",
      status: "resolved",
      resolutionNote: "已按导演意见改完"
    });
    const third = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "强化结尾悬念"
    });
    expect(third.annotationId).toBe("ANN-003");

    // 模拟 nextSeq = 1000，自然增长至 ANN-1000
    const raw = await fs.readJson(jsonAbs) as { schemaVersion: 1; nextSeq: number; updatedAt: string; annotations: unknown[] };
    raw.nextSeq = 1000;
    await fs.writeJson(jsonAbs, raw, { spaces: 2 });
    const thousandth = await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "第 1000 号工单"
    });
    expect(thousandth.annotationId).toBe("ANN-1000");

    // 路径穿越必须拒绝
    await expect(
      createReviewAnnotation(projectRoot, {
        relPath: "../outside.md",
        instruction: "越界测试"
      })
    ).rejects.toMatchObject({ code: "path-refused" });
  });

  test("受管投影无损迁移并持续保留历史手写批注，同时满足 A1-10 与 verify 零误报", async () => {
    const projectRoot = await makeProject("legacy-and-a1-10");
    const mdAbs = path.join(projectRoot, REVISION_ANNOTATION_REL_PATH);
    const legacyText = "# 待返修批注\r\n\r\n## 2026-12-01 手写旧记录\r\n- 保留老版结尾留白感。\r\n";
    await fs.outputFile(mdAbs, legacyText, "utf8");

    // 迁移前只读探测应识别 hasLegacyNotes = true 且零写入
    const beforeRead = await readReviewAnnotations(projectRoot);
    expect(beforeRead.ok).toBe(true);
    expect(beforeRead.hasLegacyNotes).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH))).toBe(false);

    // 首次结构化写入：包含本机路径、失效相对链接与嵌套反引号代码块
    const created = await createReviewAnnotation(projectRoot, {
      batchId: "batch-legacy-01",
      batchTitle: "参考 C:\\temp\\demo\\ref.png 与 [缺页](../missing.md) `raw`",
      relPath: "01_概念策划/故事内核.md",
      fieldKey: "core",
      fieldLabel: "核心冲突 C:\\demo\\a.png [图](../none.png) `tick`",
      originalExcerpt: "```text\n[分镜](./分镜-01.md)\nC:\\Users\\demo\\secret.png\n```",
      instruction: "请参考 D:\\assets\\tone.png 与 [剧本](./剧本.md) 调整节奏\n```nested```"
    });
    expect(created.hasLegacyNotes).toBe(true);

    const projected1 = await fs.readFile(mdAbs, "utf8");
    expect(projected1).toContain(ANNOTATIONS_MANAGED_START);
    expect(projected1).toContain(ANNOTATIONS_MANAGED_END);
    expect(projected1).toContain(LEGACY_NOTES_HEADING);
    expect(projected1).toContain("保留老版结尾留白感。");
    // 原文件使用 CRLF 时保持 CRLF
    expect(projected1).toContain("\r\n");
    expect(projected1.replace(/\r\n/gu, "")).not.toContain("\n");
    // 自适应 4 反引号围栏
    expect(projected1).toContain("````text\r\n```text");

    // 二次更新状态并写入备注后，历史手写段落依然完好保留在 end 标记之后（且不重复嵌套标题）
    await updateReviewAnnotationStatus(projectRoot, {
      annotationId: "ANN-001",
      status: "resolved",
      resolutionNote: "对照 C:\\demo\\final.png [旧稿](../old.md) 已完成"
    });
    const projected2 = await fs.readFile(mdAbs, "utf8");
    expect(projected2.split(LEGACY_NOTES_HEADING).length - 1).toBe(1);
    expect(projected2.indexOf(LEGACY_NOTES_HEADING)).toBeGreaterThan(projected2.indexOf(ANNOTATIONS_MANAGED_END));
    expect(projected2).toContain("保留老版结尾留白感。");
    expect(projected2).toContain("## 最近已解决工单（1）");

    // A1-10：整库 verify 严格 0 问题（既无 absolute-path-link/broken-relative-link，也无 research-sensitive-auth-material）
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues).toEqual([]);
    expect(verified.ok).toBe(true);
  });

  test("review push --resolves 两态核销、告警不阻断、全序锁保护与整批撤销自动重开", async () => {
    const projectRoot = await makeProject("push-and-revert");
    await initOrReadReviewBaseline(projectRoot, { force: true });

    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "把第一句改紧凑"
    });
    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      instruction: "补充结尾对白"
    });
    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      instruction: "此前已解决的工单"
    });
    await updateReviewAnnotationStatus(projectRoot, { annotationId: "ANN-003", status: "resolved" });

    // 修改两份正式文稿
    const coreRel = "01_概念策划/故事内核.md";
    const scriptRel = "01_概念策划/剧本.md";
    const coreAbs = path.join(projectRoot, ...coreRel.split("/"));
    const scriptAbs = path.join(projectRoot, ...scriptRel.split("/"));
    await fs.writeFile(coreAbs, `${await fs.readFile(coreAbs, "utf8")}\n- 返修：紧凑首句。\n`, "utf8");
    await fs.writeFile(scriptAbs, `${await fs.readFile(scriptAbs, "utf8")}\n- 返修：补充结尾对白。\n`, "utf8");

    // 反序锁保护：仅持 Level 2 调用带 resolves 的 pushReviewBatch 必须抛 LockOrderViolationError
    await expect(
      withReviewFileLock(projectRoot, { createAvwIfMissing: false }, () =>
        pushReviewBatch({
          projectRoot,
          title: "反序锁测试",
          summary: "应被拦截",
          resolves: ["ANN-001"]
        })
      )
    ).rejects.toThrow(LockOrderViolationError);

    // 持 Level 1 重入正常，且同时传有效 open、已 resolved、不存在、非法格式编号：有效核销、其余记入 warnings 不阻断
    const pushed = await withProjectFileLock(projectRoot, "project-write", () =>
      pushReviewBatch({
        projectRoot,
        title: "完成两项返修",
        summary: "按工单 ANN-001 和 ANN-002 修订",
        resolves: ["ann-001, ANN-002", "ANN-003", "ANN-999", "BAD-ID"]
      })
    );
    expect(pushed.resolvedAnnotationIds).toEqual(["ANN-001", "ANN-002"]);
    expect(pushed.batch.resolvedAnnotationIds).toEqual(["ANN-001", "ANN-002"]);
    expect(pushed.annotationWarnings).toHaveLength(3);
    expect(pushed.annotationWarnings?.some((w) => w.includes("ANN-003"))).toBe(true);
    expect(pushed.annotationWarnings?.some((w) => w.includes("ANN-999"))).toBe(true);
    expect(pushed.annotationWarnings?.some((w) => w.includes("BAD-ID"))).toBe(true);

    const batches = await listExternalReviewBatches(projectRoot);
    expect(batches.find((b) => b.batchId === pushed.batch.batchId)?.resolvedAnnotationIds).toEqual([
      "ANN-001",
      "ANN-002"
    ]);

    const afterPush = await readReviewAnnotations(projectRoot);
    expect(afterPush.ok).toBe(true);
    if (afterPush.ok) {
      const a1 = afterPush.data.annotations.find((r) => r.id === "ANN-001")!;
      expect(a1.status).toBe("resolved");
      expect(a1.resolvedBy).toBe("push");
      expect(a1.resolvedByBatchId).toBe(pushed.batch.batchId);
      expect(a1.resolvedAt).toBeTruthy();
    }

    // 仅撤销其中 1 份文件（批次尚未整体进入 reverted）→ 不重开工单
    const partialRevert = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [coreRel]
    });
    expect(partialRevert.reopenedAnnotationIds).toBeUndefined();
    const afterPartial = await listReviewAnnotations(projectRoot);
    expect(afterPartial.ok && afterPartial.openCount).toBe(0);

    // 撤销剩余最后 1 份文件 → 整批全部文件均已 reverted → 自动重开 ANN-001 与 ANN-002 并重投影 Markdown
    const finalRevert = await revertReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [scriptRel]
    });
    expect(finalRevert.reopenedAnnotationIds).toEqual(["ANN-001", "ANN-002"]);

    const afterFullRevert = await readReviewAnnotations(projectRoot);
    expect(afterFullRevert.ok).toBe(true);
    if (afterFullRevert.ok) {
      for (const id of ["ANN-001", "ANN-002"]) {
        const rec = afterFullRevert.data.annotations.find((r) => r.id === id)!;
        expect(rec.status).toBe("open");
        expect(rec.reopenCount).toBe(1);
        expect(rec.reopenedAt).toBeTruthy();
        expect(rec.resolvedAt).toBeUndefined();
        expect(rec.resolvedBy).toBeUndefined();
        expect(rec.resolvedByBatchId).toBeUndefined();
      }
      // 手工解决的 ANN-003 不受影响
      const a3 = afterFullRevert.data.annotations.find((r) => r.id === "ANN-003")!;
      expect(a3.status).toBe("resolved");
    }
    const mdAfterReopen = await fs.readFile(path.join(projectRoot, REVISION_ANNOTATION_REL_PATH), "utf8");
    expect(mdAfterReopen).toContain("## 未解决返修工单（2）");
    expect(mdAfterReopen).toContain("已重新打开 1 次");

    // 混合 保留 + 撤销 的批次不触发自动重开
    await fs.writeFile(coreAbs, `${await fs.readFile(coreAbs, "utf8")}\n- 第二轮紧凑。\n`, "utf8");
    await fs.writeFile(scriptAbs, `${await fs.readFile(scriptAbs, "utf8")}\n- 第二轮对白。\n`, "utf8");
    const pushed2 = await pushReviewBatch({
      projectRoot,
      title: "第二轮返修",
      summary: "再次核销 ANN-001",
      resolves: ["ANN-001"]
    });
    await acceptReviewFiles(projectRoot, { batchId: pushed2.batch.batchId, relPaths: [coreRel] });
    const mixedRevert = await revertReviewFiles(projectRoot, { batchId: pushed2.batch.batchId, relPaths: [scriptRel] });
    expect(mixedRevert.reopenedAnnotationIds).toBeUndefined();
    const afterMixed = await readReviewAnnotations(projectRoot);
    expect(afterMixed.ok && afterMixed.data.annotations.find((r) => r.id === "ANN-001")?.status).toBe("resolved");
  });

  test("损坏的 .avw/review-annotations.json 报 review-annotations-corrupt 且绝不覆盖损坏文件", async () => {
    const projectRoot = await makeProject("corrupt-json");
    const jsonAbs = path.join(projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);
    const brokenPayload = "{broken-annotations-json";
    await fs.outputFile(jsonAbs, brokenPayload, "utf8");

    const readRes = await readReviewAnnotations(projectRoot);
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) {
      expect(readRes.error.code).toBe("review-annotations-corrupt");
    }

    const listRes = await listReviewAnnotations(projectRoot, { includeResolved: true });
    expect(listRes.ok).toBe(false);
    if (!listRes.ok) {
      expect(listRes.error.code).toBe("review-annotations-corrupt");
    }

    try {
      await createReviewAnnotation(projectRoot, { relPath: "01_概念策划/剧本.md", instruction: "不应覆盖损坏文件" });
      expect.unreachable("should throw review-annotations-corrupt");
    } catch (error) {
      expect(isReviewAnnotationError(error)).toBe(true);
      if (isReviewAnnotationError(error)) {
        expect(error.code).toBe("review-annotations-corrupt");
      }
    }

    // 损坏文件字节 100% 完好未覆盖
    expect(await fs.readFile(jsonAbs, "utf8")).toBe(brokenPayload);

    // CLI review annotations --json 返回统一错误信封且 exitCode = 1
    let cliFailed = false;
    try {
      await execFileAsync(process.execPath, [
        builtCliEntry,
        "review",
        "annotations",
        "--project",
        projectRoot,
        "--json"
      ]);
    } catch (error: unknown) {
      cliFailed = true;
      const err = error as { stdout?: string; code?: number };
      expect(err.code).toBe(1);
      const parsed = JSON.parse(err.stdout ?? "{}") as { ok: boolean; error?: { code: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error?.code).toBe("review-annotations-corrupt");
    }
    expect(cliFailed).toBe(true);
    expect(await fs.readFile(jsonAbs, "utf8")).toBe(brokenPayload);
  });

  test("CLI `review annotations` 与 `review push --resolves` 支持重复与逗号参数及 --json 信封", async () => {
    const projectRoot = await makeProject("cli-commands");
    expect(await fs.pathExists(builtCliEntry)).toBe(true);

    await createReviewAnnotation(projectRoot, { relPath: "01_概念策划/故事内核.md", instruction: "修改一" });
    await createReviewAnnotation(projectRoot, { relPath: "01_概念策划/剧本.md", instruction: "修改二" });

    const openOut = await execFileAsync(process.execPath, [
      builtCliEntry,
      "review",
      "annotations",
      "--project",
      projectRoot,
      "--json"
    ]);
    const openJson = JSON.parse(openOut.stdout) as {
      ok: boolean;
      openCount: number;
      resolvedCount: number;
      hasLegacyNotes: boolean;
      annotations: Array<{ id: string }>;
    };
    expect(openJson.ok).toBe(true);
    expect(openJson.openCount).toBe(2);
    expect(openJson.resolvedCount).toBe(0);
    expect(openJson.hasLegacyNotes).toBe(false);
    expect(openJson.annotations.map((a) => a.id)).toEqual(["ANN-001", "ANN-002"]);

    const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    await fs.writeFile(coreAbs, `${await fs.readFile(coreAbs, "utf8")}\n- CLI 返修落实。\n`, "utf8");

    const pushOut = await execFileAsync(process.execPath, [
      builtCliEntry,
      "review",
      "push",
      "--project",
      projectRoot,
      "--title",
      "CLI 核销返修",
      "--summary",
      "核销 ANN-001 与 ANN-002",
      "--resolves",
      "ann-001",
      "--resolves",
      "ANN-002,ANN-888",
      "--json"
    ]);
    const pushJson = JSON.parse(pushOut.stdout) as {
      batch: { resolvedAnnotationIds?: string[] };
      resolvedAnnotationIds?: string[];
      annotationWarnings?: string[];
    };
    expect(pushJson.resolvedAnnotationIds).toEqual(["ANN-001", "ANN-002"]);
    expect(pushJson.batch.resolvedAnnotationIds).toEqual(["ANN-001", "ANN-002"]);
    expect(pushJson.annotationWarnings?.some((w) => w.includes("ANN-888"))).toBe(true);

    // 默认 review annotations 只列 open（此时为 0），--all 包含已解决的 2 条
    const afterOpen = JSON.parse(
      (await execFileAsync(process.execPath, [builtCliEntry, "review", "annotations", "--project", projectRoot, "--json"])).stdout
    ) as { openCount: number; resolvedCount: number; annotations: Array<{ id: string }> };
    expect(afterOpen.openCount).toBe(0);
    expect(afterOpen.resolvedCount).toBe(2);
    expect(afterOpen.annotations).toEqual([]);

    const afterAll = JSON.parse(
      (await execFileAsync(process.execPath, [builtCliEntry, "review", "annotations", "--project", projectRoot, "--all", "--json"])).stdout
    ) as { annotations: Array<{ id: string; status: string }> };
    expect(afterAll.annotations).toHaveLength(2);
    expect(afterAll.annotations.every((a) => a.status === "resolved")).toBe(true);
  }, 20000);

  test("MCP `list_open_annotations`、`ai-video-workflow://review/annotations` 资源短路与脱敏、`review_push(resolves)` 及 6-prompt 红线", async () => {
    const projectRoot = await makeProject("mcp-annotations");
    const leakedWinPath = ["C:", "Users", "director", "secret-ref.png"].join("\\");

    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      fieldLabel: "核心前提",
      instruction: `请参考 ${leakedWinPath} 和 ${projectRoot} 优化开场节奏`
    });
    await createReviewAnnotation(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      instruction: "补充人物反应"
    });

    // 红线验证：仍严格为 6 个 Prompt，且包含新旧关键字
    const prompts = buildMcpPrompts();
    expect(prompts).toHaveLength(6);
    const promptsJoined = JSON.stringify(prompts);
    expect(promptsJoined).toContain("待返修批注.md");
    expect(promptsJoined).toContain("review_push");
    expect(promptsJoined).toContain("list_open_annotations");

    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ann-mcp-test", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // 1. list_open_annotations：零全盘扫盘 + 深度路径脱敏 + readOnlyHint = true
      const toolsListed = await client.listTools();
      const annToolMeta = toolsListed.tools.find((t) => t.name === "list_open_annotations");
      expect(annToolMeta?.annotations?.readOnlyHint).toBe(true);

      const listToolRes = await client.callTool({ name: "list_open_annotations", arguments: {} });
      expect(listToolRes.isError).not.toBe(true);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
      const listRawText = (listToolRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(listRawText).not.toContain(leakedWinPath);
      expect(listRawText).not.toContain(projectRoot);
      expect(listRawText).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);
      const listParsed = JSON.parse(listRawText) as { openCount: number; annotations: Array<{ id: string }> };
      expect(listParsed.openCount).toBe(2);
      expect(listParsed.annotations.map((a) => a.id)).toEqual(["ANN-001", "ANN-002"]);

      // 2. 静态资源 ai-video-workflow://review/annotations：入口前置短路，零 buildContentTree，且脱敏
      const resRead = await client.readResource({ uri: "ai-video-workflow://review/annotations" });
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
      const resRawText = (resRead.contents[0] as { text: string }).text;
      expect(resRawText).not.toContain(leakedWinPath);
      expect(resRawText).not.toContain(projectRoot);
      const resParsed = JSON.parse(resRawText) as { openCount: number; resolvedCount: number; hasLegacyNotes: boolean };
      expect(resParsed.openCount).toBe(2);
      expect(resParsed.resolvedCount).toBe(0);
      expect(resParsed.hasLegacyNotes).toBe(false);

      // 3. review_push({ resolves }) 通过 MCP 核销 ANN-001，同时传不存在的 ANN-777 返回告警不阻断
      const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
      await fs.writeFile(coreAbs, `${await fs.readFile(coreAbs, "utf8")}\n- MCP 返修。\n`, "utf8");
      const pushRes = await client.callTool({
        name: "review_push",
        arguments: {
          title: "MCP 返修推审",
          summary: "核销 ANN-001",
          resolves: ["ANN-001", "ANN-777"]
        }
      });
      expect(pushRes.isError).not.toBe(true);
      const pushText = (pushRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(pushText).not.toContain(projectRoot);
      const pushParsed = JSON.parse(pushText) as {
        resolvedAnnotationIds?: string[];
        annotationWarnings?: string[];
        batch: { resolvedAnnotationIds?: string[] };
      };
      expect(pushParsed.resolvedAnnotationIds).toEqual(["ANN-001"]);
      expect(pushParsed.batch.resolvedAnnotationIds).toEqual(["ANN-001"]);
      expect(pushParsed.annotationWarnings?.some((w) => w.includes("ANN-777"))).toBe(true);

      // 4. 损坏 project.config.yaml（D4 坏配置容错）：list_open_annotations 与 review/annotations 资源依然可用
      await fs.writeFile(path.join(projectRoot, "project.config.yaml"), "pack: [invalid: yaml:\n", "utf8");
      treeSpy.mockClear();
      modeSpy.mockClear();
      const d4Tool = await client.callTool({ name: "list_open_annotations", arguments: { includeResolved: true } });
      expect(d4Tool.isError).not.toBe(true);
      const d4ToolParsed = JSON.parse((d4Tool.content as Array<{ type: string; text: string }>)[0]!.text) as {
        openCount: number;
        resolvedCount: number;
      };
      expect(d4ToolParsed.openCount).toBe(1);
      expect(d4ToolParsed.resolvedCount).toBe(1);

      const d4Res = await client.readResource({ uri: "ai-video-workflow://review/annotations" });
      const d4ResParsed = JSON.parse((d4Res.contents[0] as { text: string }).text) as {
        openCount: number;
        resolvedCount: number;
      };
      expect(d4ResParsed.openCount).toBe(1);
      expect(d4ResParsed.resolvedCount).toBe(1);
      expect(treeSpy).toHaveBeenCalledTimes(0);
      expect(modeSpy).toHaveBeenCalledTimes(0);
    } finally {
      await client.close();
    }
  }, 20000);
});
