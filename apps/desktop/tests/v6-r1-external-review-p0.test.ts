// V6-R1A F-P0-01 & F-P0-02 桌面端 HTTP 路由与服务层回归测试（零额度，临时目录隔离）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";
import { assembleContentTree, stripGeneratedFileHash } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import {
  initOrReadReviewBaseline,
  listExternalReviewBatches,
  pushReviewBatch,
  UNPUSHED_BATCH_ID,
  type ExternalReviewBatch,
} from "cranefilm/lib/review-queue";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";

const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function seedShotDoc(projectRoot: string, sceneNumber: string, groupNumber: string, shotNumber: string): void {
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", `场-${sceneNumber}`);
  const groupDir = path.join(sceneDir, `镜头组-${groupNumber}`);
  const shotDir = path.join(groupDir, `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [`# 镜头 ${shotNumber}：安全回归夹具`, "", `> 所属场与组：场-${sceneNumber} ｜ 镜头组-${groupNumber}`, "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景。",
      `- 画面与动作：镜头 ${shotNumber} 的原始动作描述。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 的关键时刻。`,
      "",
      "```text",
      `Close-up shot ${shotNumber}: original fixture frame.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNumber}：原始提示词，无配乐，无字幕。`,
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(
  name: string,
  seed?: (projectRoot: string) => Promise<void>,
): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `v6-r1a-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShotDoc(projectRoot, "001", "001", "001");
  seedShotDoc(projectRoot, "001", "001", "002");
  await assembleContentTree(projectRoot, { skipBackup: true });
  if (seed) await seed(projectRoot);
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-r1a-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  running.push({
    server,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
  return { session, base, token: config.token, projectRoot };
}

function auth(handle: SessionHandle): Record<string, string> {
  return { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };
}

async function getJson(handle: SessionHandle, pathName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, { headers: auth(handle) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postJson(handle: SessionHandle, pathName: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, {
    method: "POST",
    headers: auth(handle),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("V6-R1A 外部审阅 P0 止血 HTTP 路由回归", () => {
  it("1 & 3. /api/review/external/revert 与 /keep 拒绝非正式路径、目录与符号链接并返回 400，磁盘完好无损", async () => {
    const h = await startSession("forbidden-paths", async (projectRoot) => {
      mkdirSync(path.join(projectRoot, "assets", "keep"), { recursive: true });
      writeFileSync(path.join(projectRoot, "assets", "keep", "raw.png"), "png-bytes", "utf8");
      writeFileSync(path.join(projectRoot, ".env"), "API_KEY=do-not-delete\n", "utf8");
      mkdirSync(path.join(projectRoot, "01_概念策划", "目录伪装.md"), { recursive: true });
      writeFileSync(path.join(projectRoot, "01_概念策划", "目录伪装.md", "child.txt"), "keep", "utf8");
      symlinkSync(
        path.join(projectRoot, "assets", "keep"),
        path.join(projectRoot, "04_关键帧生成", "联接目录"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await initOrReadReviewBaseline(projectRoot, { force: true });
    });

    const configBefore = readFileSync(path.join(h.projectRoot, "project.config.yaml"), "utf8");

    for (const badPath of ["README.md", "assets", "03_分镜与镜头", ".cranefilm", ".env", "04_关键帧生成/_媒体", "05_视频生成/_衔接帧"]) {
      const rev = await postJson(h, "/api/review/external/revert", { relPaths: [badPath] });
      expect(rev.status).toBe(400);
      expect(rev.body.ok).toBe(false);
      expect((rev.body.error as { code: string }).code).toBe("non-formal-path");

      const keep = await postJson(h, "/api/review/external/keep", { relPaths: [badPath] });
      expect(keep.status).toBe(400);
      expect(keep.body.ok).toBe(false);
      expect((keep.body.error as { code: string }).code).toBe("non-formal-path");
    }

    const fakeDirRev = await postJson(h, "/api/review/external/revert", { relPaths: ["01_概念策划/目录伪装.md"] });
    expect(fakeDirRev.status).toBe(400);
    expect((fakeDirRev.body.error as { code: string }).code).toBe("non-file-target");

    const junctionRev = await postJson(h, "/api/review/external/revert", { relPaths: ["04_关键帧生成/联接目录/raw.md"] });
    expect(junctionRev.status).toBe(400);
    expect((junctionRev.body.error as { code: string }).code).toBe("non-file-target");

    // 核实文件与目录全部完好
    expect(readFileSync(path.join(h.projectRoot, "project.config.yaml"), "utf8")).toBe(configBefore);
    expect(readFileSync(path.join(h.projectRoot, "assets", "keep", "raw.png"), "utf8")).toBe("png-bytes");
    expect(readFileSync(path.join(h.projectRoot, ".env"), "utf8")).toBe("API_KEY=do-not-delete\n");
    expect(existsSync(path.join(h.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md"))).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, "01_概念策划", "目录伪装.md", "child.txt"), "utf8")).toBe("keep");
  });

  it("2. Windows 大小写：传入 01_概念策划/故事内核.MD 调用 /revert 恢复基线内容且绝不删除", async () => {
    const coreRel = "01_概念策划/故事内核.md";
    const h = await startSession("win-case", async (projectRoot) => {
      writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n基线 V0。\n", "utf8");
      await initOrReadReviewBaseline(projectRoot, { force: true });
      writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n改后 V1。\n", "utf8");
    });

    // 显式模拟 win32 平台验证大小写规范化防误删（Linux 区分大小写环境下同名不同大小写属于两个文件）
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const rev = await postJson(h, "/api/review/external/revert", {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: ["01_概念策划/故事内核.MD"],
      });
      expect(rev.status).toBe(200);
      expect(rev.body.ok).toBe(true);
      expect((rev.body.data as { revertedRelPaths: string[] }).revertedRelPaths).toEqual([coreRel]);
      expect(existsSync(path.join(h.projectRoot, "01_概念策划", "故事内核.md"))).toBe(true);
      expect(readFileSync(path.join(h.projectRoot, "01_概念策划", "故事内核.md"), "utf8")).toBe("# 故事内核\n\n基线 V0。\n");
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("4. 多批次冲突拦截：B1 后改 V2 并推 B2，/keep 与 /revert B1 均返 409 review-file-drifted 且列出漂移文件", async () => {
    let b1Id = "";
    let b2Id = "";
    const coreRel = "01_概念策划/故事内核.md";
    const h = await startSession("multi-batch-conflict", async (projectRoot) => {
      const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
      writeFileSync(coreAbs, "# 故事内核\n\n版本 V0。\n", "utf8");
      await initOrReadReviewBaseline(projectRoot, { force: true });

      writeFileSync(coreAbs, "# 故事内核\n\n版本 V1。\n", "utf8");
      b1Id = (await pushReviewBatch({ projectRoot, title: "批次 B1", summary: "V0→V1" })).batch.batchId;

      writeFileSync(coreAbs, "# 故事内核\n\n版本 V2。\n", "utf8");
      b2Id = (await pushReviewBatch({ projectRoot, title: "批次 B2", summary: "V0→V2" })).batch.batchId;
    });

    const keepB1 = await postJson(h, "/api/review/external/keep", { batchId: b1Id, relPaths: [coreRel] });
    expect(keepB1.status).toBe(409);
    expect(keepB1.body.ok).toBe(false);
    const keepErr = keepB1.body.error as { code: string; driftedFiles?: Array<{ relPath: string }> };
    expect(keepErr.code).toBe("review-file-drifted");
    expect(keepErr.driftedFiles?.map((d) => d.relPath)).toEqual([coreRel]);

    const revB1 = await postJson(h, "/api/review/external/revert", { batchId: b1Id, relPaths: [coreRel] });
    expect(revB1.status).toBe(409);
    expect(revB1.body.ok).toBe(false);
    expect((revB1.body.error as { code: string }).code).toBe("review-file-drifted");
    // V2 完好保留，B2 保持 pending
    expect(readFileSync(path.join(h.projectRoot, "01_概念策划", "故事内核.md"), "utf8")).toBe("# 故事内核\n\n版本 V2。\n");
    const batches = await listExternalReviewBatches(h.projectRoot);
    expect(batches.find((b) => b.batchId === b2Id)?.status).toBe("pending");
  });

  it("5, 6, 7. 单文件撤销 04 不被重拼覆写 + 保护无关镜头人工精修 + 清理新建场次空目录", async () => {
    const step4Rel = "04_关键帧生成/00_图片发片提示词总单.md";
    const shot1SbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot2Step5Rel = "05_视频生成/00_视频发片提示词总单.md";

    let step4V0 = "";
    let manualShot2Step5 = "";

    const h = await startSession("f-p0-02-revert-protections", async (projectRoot) => {
      await initOrReadReviewBaseline(projectRoot, { force: true });
      step4V0 = readFileSync(path.join(projectRoot, ...step4Rel.split("/")), "utf8");

      // 无关镜头 002 人工精修（移除自动哈希标记）
      const shot2Step5Abs = path.join(projectRoot, ...shot2Step5Rel.split("/"));
      manualShot2Step5 = `${stripGeneratedFileHash(readFileSync(shot2Step5Abs, "utf8"))}\n<!-- 人工精修：绝不可覆盖 -->\n`;
      writeFileSync(shot2Step5Abs, manualShot2Step5, "utf8");

      // 修改镜头 001 分镜并重拼，产生 04 V1（全部留在 __unpushed__）
      const shot1SbAbs = path.join(projectRoot, ...shot1SbRel.split("/"));
      writeFileSync(
        shot1SbAbs,
        readFileSync(shot1SbAbs, "utf8").replace("original fixture frame", "modified frame V1"),
        "utf8",
      );
      await assembleContentTree(projectRoot, { force: false });

      // 新建场-099 单文件
      const newSceneSbAbs = path.join(projectRoot, "03_分镜与镜头", "场-099", "镜头组-001", "镜头-099", "分镜-01.md");
      mkdirSync(path.dirname(newSceneSbAbs), { recursive: true });
      writeFileSync(newSceneSbAbs, "# 分镜-01：临时场-099\n", "utf8");
    });

    // 5. 单文件撤销 04：不被重拼盖回 V1，且队列中 __unpushed__ 不再冒出 04
    const revStep4 = await postJson(h, "/api/review/external/revert", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [step4Rel],
    });
    expect(revStep4.status).toBe(200);
    expect(revStep4.body.ok).toBe(true);
    expect((revStep4.body.data as { reassembled: boolean }).reassembled).toBe(false);
    expect(readFileSync(path.join(h.projectRoot, ...step4Rel.split("/")), "utf8")).toBe(step4V0);
    const qAfterStep4 = await getJson(h, "/api/review/external/queue");
    const unpushedAfterStep4 = (
      qAfterStep4.body.data as { pendingBatches: ExternalReviewBatch[] }
    ).pendingBatches.find((b) => b.batchId === UNPUSHED_BATCH_ID);
    expect(unpushedAfterStep4?.files.some((f) => f.relPath === step4Rel)).toBe(false);

    // 6 & 7. 撤销镜头 001 分镜与新建场-099：无关镜头 002 人工精修完好，场-099 空目录清除且无僵尸 00_场总览
    const revContent = await postJson(h, "/api/review/external/revert", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [shot1SbRel, "03_分镜与镜头/场-099/镜头组-001/镜头-099/分镜-01.md"],
    });
    expect(revContent.status).toBe(200);
    expect(revContent.body.ok).toBe(true);
    expect((revContent.body.data as { reassembled: boolean }).reassembled).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, ...shot2Step5Rel.split("/")), "utf8")).toBe(manualShot2Step5);
    expect(existsSync(path.join(h.projectRoot, "03_分镜与镜头", "场-099"))).toBe(false);
    expect(existsSync(path.join(h.projectRoot, "03_分镜与镜头", "场-099", "00_场总览.md"))).toBe(false);
    expect(readFileSync(path.join(h.projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "utf8")).not.toContain("场-099");
  });

  it("8. __unpushed__ 保留与撤销绝不误消另一条哈希不同的 pending 推送批次，且严格校验批次归属", async () => {
    const coreRel = "01_概念策划/故事内核.md";
    const scriptRel = "01_概念策划/剧本.md";
    let b1Id = "";

    const h = await startSession("unpushed-isolation", async (projectRoot) => {
      writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\nV0。\n", "utf8");
      await initOrReadReviewBaseline(projectRoot, { force: true });

      // 推送针对故事内核的 B1(V1)，随后在磁盘二次修改为 V2（进入 __unpushed__）
      writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\nB1_V1。\n", "utf8");
      b1Id = (await pushReviewBatch({ projectRoot, title: "故事内核 B1", summary: "V0→V1" })).batch.batchId;
      writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\nUNPUSHED_V2。\n", "utf8");
    });

    // 显式批次归属拦截：尝试用 B1 操作不属于 B1 的剧本文件，必须返 400
    const wrongMember = await postJson(h, "/api/review/external/keep", {
      batchId: b1Id,
      relPaths: [scriptRel],
    });
    expect(wrongMember.status).toBe(400);
    expect((wrongMember.body.error as { code: string }).code).toBe("review-file-not-in-batch");

    // 保留 __unpushed__ 的故事内核(V2) 绝不误消哈希不同的 B1(V1)
    const keepUnpushed = await postJson(h, "/api/review/external/keep", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [coreRel],
    });
    expect(keepUnpushed.status).toBe(200);
    expect(keepUnpushed.body.ok).toBe(true);
    let batches = await listExternalReviewBatches(h.projectRoot);
    let b1 = batches.find((b) => b.batchId === b1Id);
    expect(b1?.status).toBe("pending");
    expect(b1?.files.find((f) => f.relPath === coreRel)?.resolution).toBeUndefined();

    // 再次未推送修改为 V3 后经 __unpushed__ 撤销回 V2，B1(V0→V1) 仍不被误消
    writeFileSync(path.join(h.projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\nUNPUSHED_V3。\n", "utf8");
    const revUnpushed = await postJson(h, "/api/review/external/revert", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [coreRel],
    });
    expect(revUnpushed.status).toBe(200);
    expect(revUnpushed.body.ok).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, "01_概念策划", "故事内核.md"), "utf8")).toBe("# 故事内核\n\nUNPUSHED_V2。\n");
    batches = await listExternalReviewBatches(h.projectRoot);
    b1 = batches.find((b) => b.batchId === b1Id);
    expect(b1?.status).toBe("pending");
    expect(b1?.files.find((f) => f.relPath === coreRel)?.resolution).toBeUndefined();
  });

  it("9 & 11. [B-1/N-2] HTTP 路由省略或空 batchId 必返 400 review-batch-required（含无基线、漂移、新稿），且基线演进后旧批次返 409", async () => {
    const coreRel = "01_概念策划/故事内核.md";

    // 9a. 无基线项目：显式移除自动基线模拟存量无基线项目；省略/空 batchId 均返 400 且绝不静默初始化基线；路径穿越仍优先返 path-refused
    const hFresh = await startSession("b1-no-baseline", async (projectRoot) => {
      rmSync(path.join(projectRoot, ".cranefilm", "review-baseline"), { recursive: true, force: true });
    });
    const manifestFreshAbs = path.join(hFresh.projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    expect(existsSync(manifestFreshAbs)).toBe(false);

    for (const payload of [{ relPaths: [coreRel] }, { batchId: "", relPaths: [coreRel] }]) {
      const k = await postJson(hFresh, "/api/review/external/keep", payload);
      expect(k.status).toBe(400);
      expect(k.body.ok).toBe(false);
      expect((k.body.error as { code: string }).code).toBe("review-batch-required");

      const r = await postJson(hFresh, "/api/review/external/revert", payload);
      expect(r.status).toBe(400);
      expect(r.body.ok).toBe(false);
      expect((r.body.error as { code: string }).code).toBe("review-batch-required");
    }
    expect(existsSync(manifestFreshAbs)).toBe(false);

    const trav = await postJson(hFresh, "/api/review/external/revert", { relPaths: ["../outside.md"] });
    expect(trav.status).toBe(400);
    expect((trav.body.error as { code: string }).code).toBe("path-refused");

    // 9b & 11. B1→V2 漂移 + 新稿 V2 + 基线演进回写 V1 场景
    let b1Id = "";
    let b2Id = "";
    const newDraftRel = "01_概念策划/未审新稿V2.md";
    const h = await startSession("b1-n2-http", async (projectRoot) => {
      const coreAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
      writeFileSync(coreAbs, "# 故事内核\n\nV0。\n", "utf8");
      await initOrReadReviewBaseline(projectRoot, { force: true });

      writeFileSync(coreAbs, "# 故事内核\n\nV1。\n", "utf8");
      b1Id = (await pushReviewBatch({ projectRoot, title: "B1", summary: "V0→V1" })).batch.batchId;

      writeFileSync(coreAbs, "# 故事内核\n\nV2。\n", "utf8");
      b2Id = (await pushReviewBatch({ projectRoot, title: "B2", summary: "V0→V2" })).batch.batchId;

      writeFileSync(path.join(projectRoot, "01_概念策划", "未审新稿V2.md"), "# 新稿 V2\n", "utf8");
    });

    const coreAbs = path.join(h.projectRoot, "01_概念策划", "故事内核.md");
    const newDraftAbs = path.join(h.projectRoot, "01_概念策划", "未审新稿V2.md");

    for (const payload of [
      { relPaths: [coreRel, newDraftRel] },
      { batchId: "", relPaths: [coreRel, newDraftRel] },
    ]) {
      const revNoBatch = await postJson(h, "/api/review/external/revert", payload);
      expect(revNoBatch.status).toBe(400);
      expect((revNoBatch.body.error as { code: string }).code).toBe("review-batch-required");

      const keepNoBatch = await postJson(h, "/api/review/external/keep", payload);
      expect(keepNoBatch.status).toBe(400);
      expect((keepNoBatch.body.error as { code: string }).code).toBe("review-batch-required");
    }
    expect(readFileSync(coreAbs, "utf8")).toBe("# 故事内核\n\nV2。\n");
    expect(existsSync(newDraftAbs)).toBe(true);
    let batches = await listExternalReviewBatches(h.projectRoot);
    expect(batches.find((b) => b.batchId === b1Id)?.status).toBe("pending");
    expect(batches.find((b) => b.batchId === b2Id)?.status).toBe("pending");

    // R2-INT-02: 保留 B2 让基线演进为 V2 后，B1 中同名文件按 A1-01 自动标记为 superseded 并归档；
    // 随后再写回 V1 对 B1 发起撤销/保留应返回 409 review-file-already-resolved，且磁盘保持 V1。
    const keepB2 = await postJson(h, "/api/review/external/keep", { batchId: b2Id, relPaths: [coreRel] });
    expect(keepB2.status).toBe(200);
    batches = await listExternalReviewBatches(h.projectRoot);
    const supersededB1 = batches.find((b) => b.batchId === b1Id);
    expect(supersededB1?.status).toBe("resolved");
    expect(supersededB1?.files.find((f) => f.relPath === coreRel)?.resolution).toBe("superseded");

    writeFileSync(coreAbs, "# 故事内核\n\nV1。\n", "utf8");

    const revStaleB1 = await postJson(h, "/api/review/external/revert", { batchId: b1Id, relPaths: [coreRel] });
    expect(revStaleB1.status).toBe(409);
    expect((revStaleB1.body.error as { code: string }).code).toBe("review-file-already-resolved");
    expect(readFileSync(coreAbs, "utf8")).toBe("# 故事内核\n\nV1。\n");

    const keepStaleB1 = await postJson(h, "/api/review/external/keep", { batchId: b1Id, relPaths: [coreRel] });
    expect(keepStaleB1.status).toBe(409);
    expect((keepStaleB1.body.error as { code: string }).code).toBe("review-file-already-resolved");
    batches = await listExternalReviewBatches(h.projectRoot);
    expect(batches.find((b) => b.batchId === b1Id)?.status).toBe("resolved");

    // 真实外部磁盘漂移仍返 409 review-file-drifted，__unpushed__ 绝不吞掉显式批次，
    // 且 POST /api/review/external/dismiss 可归档漂移批次而不改磁盘与基线（D3-01 / R2-INT-02）。
    writeFileSync(coreAbs, "# 故事内核\n\nV3 推送版。\n", "utf8");
    const b3Id = (await pushReviewBatch({ projectRoot: h.projectRoot, title: "B3", summary: "V2→V3" })).batch.batchId;

    // 外部直接再次改写磁盘造成真实漂移（V3 → V4 外部改写），并新增一份未推送独立新稿测试 __unpushed__
    writeFileSync(coreAbs, "# 故事内核\n\nV4 外部漂移。\n", "utf8");
    const independentUnpushedRel = "01_概念策划/未推送独立新稿.md";
    writeFileSync(path.join(h.projectRoot, "01_概念策划", "未推送独立新稿.md"), "# 未推送独立新稿\n", "utf8");
    const baselineManifestBeforeDismiss = readFileSync(
      path.join(h.projectRoot, ".cranefilm", "review-baseline", "manifest.json"),
      "utf8",
    );

    const revDriftedB3 = await postJson(h, "/api/review/external/revert", { batchId: b3Id, relPaths: [coreRel] });
    expect(revDriftedB3.status).toBe(409);
    expect((revDriftedB3.body.error as { code: string }).code).toBe("review-file-drifted");
    expect(readFileSync(coreAbs, "utf8")).toBe("# 故事内核\n\nV4 外部漂移。\n");

    const keepDriftedB3 = await postJson(h, "/api/review/external/keep", { batchId: b3Id, relPaths: [coreRel] });
    expect(keepDriftedB3.status).toBe(409);
    expect((keepDriftedB3.body.error as { code: string }).code).toBe("review-file-drifted");

    // __unpushed__ 绝不吞掉显式待审批次 B3：队列里仍包含 B3，对 __unpushed__ 保留独立新稿也不得消掉 B3
    const queueBeforeDismiss = await getJson(h, "/api/review/external/queue");
    expect(queueBeforeDismiss.status).toBe(200);
    const pendingBefore = (queueBeforeDismiss.body.data as { pendingBatches: ExternalReviewBatch[] }).pendingBatches;
    expect(pendingBefore.some((b) => b.batchId === b3Id)).toBe(true);
    expect(pendingBefore.some((b) => b.batchId === UNPUSHED_BATCH_ID)).toBe(true);

    const keepUnpushedNew = await postJson(h, "/api/review/external/keep", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [independentUnpushedRel],
    });
    expect(keepUnpushedNew.status).toBe(200);
    batches = await listExternalReviewBatches(h.projectRoot);
    expect(batches.find((b) => b.batchId === b3Id)?.status).toBe("pending");

    // 虚拟批次 __unpushed__ 不允许调用 dismiss
    const dismissUnpushed = await postJson(h, "/api/review/external/dismiss", { batchId: UNPUSHED_BATCH_ID });
    expect(dismissUnpushed.status).toBe(400);
    expect((dismissUnpushed.body.error as { code: string }).code).toBe("review-batch-not-found");

    // 对真实漂移批次 B3 执行 dismiss：成功归档，磁盘内容与审阅基线均不被修改
    const baselineManifestAfterNew = readFileSync(
      path.join(h.projectRoot, ".cranefilm", "review-baseline", "manifest.json"),
      "utf8",
    );
    expect(baselineManifestAfterNew).not.toBe(baselineManifestBeforeDismiss);
    const dismissB3 = await postJson(h, "/api/review/external/dismiss", {
      batchId: b3Id,
      relPaths: [coreRel],
      reason: "文件已在外部更新至 V4，归档旧漂移批次",
    });
    expect(dismissB3.status).toBe(200);
    expect(dismissB3.body.ok).toBe(true);
    expect(dismissB3.body.data).toMatchObject({
      batchId: b3Id,
      dismissedRelPaths: [coreRel],
    });
    // 归档 B3 剩余全部条目使整批变为 resolved
    const dismissB3All = await postJson(h, "/api/review/external/dismiss", {
      batchId: b3Id,
      reason: "归档剩余旧条目",
    });
    expect(dismissB3All.status).toBe(200);
    expect(dismissB3All.body.ok).toBe(true);
    expect(dismissB3All.body.data).toMatchObject({
      batchId: b3Id,
      batchResolved: true,
    });
    expect(readFileSync(coreAbs, "utf8")).toBe("# 故事内核\n\nV4 外部漂移。\n");
    expect(
      readFileSync(path.join(h.projectRoot, ".cranefilm", "review-baseline", "manifest.json"), "utf8"),
    ).toBe(baselineManifestAfterNew);

    batches = await listExternalReviewBatches(h.projectRoot);
    const dismissedB3 = batches.find((b) => b.batchId === b3Id);
    expect(dismissedB3?.status).toBe("resolved");
    expect(dismissedB3?.files.find((f) => f.relPath === coreRel)?.resolution).toBe("dismissed");
  });
});
