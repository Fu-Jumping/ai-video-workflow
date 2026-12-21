// 模块 2B 桌面服务端端点矩阵测试：
// 覆盖 GET /api/review/external/queue 零写入及 partialCapable 元数据透传、
// POST /api/review/external/partial 局部保留成功、readonly 拦截（HTTP 200 write-mode-readonly）、
// 409 review-file-drifted 乐观锁漂移、409 review-partial-merge-conflict 合并自证失败零写盘、
// 以及 strict 入参校验与方法白名单（禁止 PATCH/DELETE）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import {
  initOrReadReviewBaseline,
  pushReviewBatch,
  readBaselineSnapshotText,
} from "ai-video-workflow/lib/review-queue";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of runningServers.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(
  name: string,
  options: { seed?: (projectRoot: string) => Promise<void> } = {},
): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `avw-2b-srv-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script",
  });
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    "# 镜头 001：雨夜开场\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    "# 分镜-01\n\n## 一、本段正文（画面与动作）\n\n- 景别与视角：近景\n- 画面与动作：推开木门。\n",
    "utf8",
  );
  await assembleContentTree(projectRoot, { skipBackup: true });
  if (options.seed) await options.seed(projectRoot);

  const session = createProjectSession();
  const config: AccessConfig = { token: `token-2b-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) =>
    createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  runningServers.push({
    server,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${port}`;
  const openRes = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(openRes.status).toBe(200);
  return { session, base, token: config.token, projectRoot };
}

function auth(h: SessionHandle): Record<string, string> {
  return { authorization: `Bearer ${h.token}`, "content-type": "application/json" };
}

async function getJson(h: SessionHandle, pathname: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${h.base}${pathname}`, { headers: auth(h) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function postJson(
  h: SessionHandle,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${h.base}${pathname}`, {
    method: "POST",
    headers: auth(h),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("模块 2B：桌面服务端 POST /api/review/external/partial 与队列能力透传", () => {
  it("无基线项目 GET /api/review/external/queue 保持严格零写入，且禁止 PATCH/DELETE", async () => {
    const h = await startSession("zero-write", {
      seed: async (projectRoot) => {
        rmSync(path.join(projectRoot, ".avw", "review-baseline"), { recursive: true, force: true });
      },
    });
    const queueRes = await getJson(h, "/api/review/external/queue");
    expect(queueRes.status).toBe(200);
    expect(queueRes.body.ok).toBe(true);
    expect(existsSync(path.join(h.projectRoot, ".avw", "review-baseline", "manifest.json"))).toBe(false);

    const patchRes = await fetch(`${h.base}/api/review/external/partial`, {
      method: "PATCH",
      headers: auth(h),
      body: JSON.stringify({ batchId: "b", relPath: "a.md", keepFieldKeys: ["a"], revertFieldKeys: ["b"] }),
    });
    expect(patchRes.status).toBe(405);
  });

  it("队列透传 partialCapable / editableFieldKeys / partialBlockedReason，POST /partial 局部应用并回传 partially-kept + partialDetail", async () => {
    const kernelRel = "01_概念策划/故事内核.md";
    const addedRel = "01_概念策划/新增补充.md";
    let pushedBatchId = "";
    const h = await startSession("partial-ok", {
      seed: async (projectRoot) => {
        const kernelAbs = path.join(projectRoot, ...kernelRel.split("/"));
        writeFileSync(
          kernelAbs,
          "# 故事内核\n\n- 一句话前提：旧前提\n- 核心冲突：旧冲突\n- 情绪基调：冷峻\n",
          "utf8",
        );
        await initOrReadReviewBaseline(projectRoot, { force: true });

        writeFileSync(
          kernelAbs,
          "# 故事内核\n\n- 一句话前提：新前提\n- 核心冲突：新冲突\n- 情绪基调：温暖\n",
          "utf8",
        );
        writeFileSync(path.join(projectRoot, ...addedRel.split("/")), "# 新增补充\n\n- 备注：新增文件\n", "utf8");
        const pushed = await pushReviewBatch({
          projectRoot,
          title: "多字段修订与新增",
          summary: "修改故事内核 3 个字段并新增补充文件",
        });
        pushedBatchId = pushed.batch.batchId;
      },
    });

    // 1. GET /api/review/external/queue 透传可拆性元数据
    const queueRes = await getJson(h, "/api/review/external/queue");
    expect(queueRes.status).toBe(200);
    expect(queueRes.body.ok).toBe(true);
    const pendingBatches = (queueRes.body.data as {
      pendingBatches: Array<{
        batchId: string;
        files: Array<{
          relPath: string;
          baselineSha256: string | null;
          currentSha256: string | null;
          partialCapable?: boolean;
          partialBlockedReason?: string;
          editableFieldKeys?: string[];
          autoBlockFieldKeys?: string[];
        }>;
      }>;
    }).pendingBatches;
    const batch = pendingBatches.find((b) => b.batchId === pushedBatchId)!;
    expect(batch).toBeDefined();
    const kernelFile = batch.files.find((f) => f.relPath === kernelRel)!;
    const addedFile = batch.files.find((f) => f.relPath === addedRel)!;

    expect(kernelFile.partialCapable).toBe(true);
    expect(kernelFile.editableFieldKeys).toEqual(["kv:一句话前提", "kv:核心冲突", "kv:情绪基调"]);
    expect(kernelFile.autoBlockFieldKeys).toEqual([]);
    expect(addedFile.partialCapable).toBe(false);
    expect(addedFile.partialBlockedReason).toContain("新增");

    // 2. 调用 POST /api/review/external/partial：保留前 2 项，撤回「情绪基调」
    const partialRes = await postJson(h, "/api/review/external/partial", {
      batchId: pushedBatchId,
      relPath: kernelRel,
      keepFieldKeys: ["kv:一句话前提", "kv:核心冲突"],
      revertFieldKeys: ["kv:情绪基调"],
      expectedBaselineSha256: kernelFile.baselineSha256,
      expectedDiskSha256: kernelFile.currentSha256,
    });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.ok).toBe(true);
    expect(partialRes.body.data).toMatchObject({
      batchId: pushedBatchId,
      relPath: kernelRel,
      mode: "partially-kept",
      keptFieldKeys: ["kv:一句话前提", "kv:核心冲突"],
      revertedFieldKeys: ["kv:情绪基调"],
    });

    const diskAfter = readFileSync(path.join(h.projectRoot, ...kernelRel.split("/")), "utf8");
    expect(diskAfter).toContain("- 一句话前提：新前提");
    expect(diskAfter).toContain("- 核心冲突：新冲突");
    expect(diskAfter).toContain("- 情绪基调：冷峻");

    // 3. 再次读取队列：该文件已标记 partially-kept 且附带 partialDetail
    const queueAfter = await getJson(h, "/api/review/external/queue");
    const updatedBatch = (queueAfter.body.data as {
      pendingBatches: Array<{
        batchId: string;
        files: Array<{
          relPath: string;
          resolution?: string;
          partialDetail?: { keptFieldKeys: string[]; revertedFieldKeys: string[] };
        }>;
      }>;
    }).pendingBatches.find((b) => b.batchId === pushedBatchId)!;
    const resolvedKernel = updatedBatch.files.find((f) => f.relPath === kernelRel)!;
    expect(resolvedKernel.resolution).toBe("partially-kept");
    expect(resolvedKernel.partialDetail).toEqual({
      keptFieldKeys: ["kv:一句话前提", "kv:核心冲突"],
      revertedFieldKeys: ["kv:情绪基调"],
    });
  });

  it("readonly 拦截（HTTP 200 write-mode-readonly）、409 乐观锁漂移、409 合并冲突拒绝与 strict 入参校验", async () => {
    const kernelRel = "01_概念策划/故事内核.md";
    const trapRel = "01_概念策划/剧本.md";
    let pushedBatchId = "";
    const v0Trap = "# 剧本\n\n## 段落\n\n- 字段A：旧A\n原始说明段落\n- 字段B：旧B\n";
    const v1Trap = "# 剧本\n\n## 段落\n\n  - 独立子项\n- 字段B：新B\n";

    const h = await startSession("guards-2b", {
      seed: async (projectRoot) => {
        writeFileSync(path.join(projectRoot, ...kernelRel.split("/")), "# 故事内核\n\n- A：旧A\n- B：旧B\n", "utf8");
        writeFileSync(path.join(projectRoot, ...trapRel.split("/")), v0Trap, "utf8");
        await initOrReadReviewBaseline(projectRoot, { force: true });

        writeFileSync(path.join(projectRoot, ...kernelRel.split("/")), "# 故事内核\n\n- A：新A\n- B：新B\n", "utf8");
        writeFileSync(path.join(projectRoot, ...trapRel.split("/")), v1Trap, "utf8");
        const pushed = await pushReviewBatch({
          projectRoot,
          title: "护栏校验批次",
          summary: "验证 readonly / 409 漂移 / 409 合并自证失败",
        });
        pushedBatchId = pushed.batch.batchId;
      },
    });

    // 1. readonly 模式拦截：HTTP 200 + write-mode-readonly
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roRes = await postJson(h, "/api/review/external/partial", {
        batchId: pushedBatchId,
        relPath: kernelRel,
        keepFieldKeys: ["kv:A"],
        revertFieldKeys: ["kv:B"],
      });
      expect(roRes.status).toBe(200);
      expect(roRes.body.ok).toBe(false);
      expect((roRes.body.error as { code: string }).code).toBe("write-mode-readonly");
    } finally {
      if (prevMode === undefined) delete process.env.AVW_DESKTOP_WRITE_MODE;
      else process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
    }

    // 2. strict schema 拒绝多余字段
    const badSchema = await postJson(h, "/api/review/external/partial", {
      batchId: pushedBatchId,
      relPath: kernelRel,
      keepFieldKeys: ["kv:A"],
      revertFieldKeys: ["kv:B"],
      unexpectedProp: 123,
    });
    expect(badSchema.status).toBe(400);
    expect(badSchema.body.ok).toBe(false);

    // 3. 合并自证失败（护栏 4）-> 409 review-partial-merge-conflict 且磁盘/基线零写入
    const conflictRes = await postJson(h, "/api/review/external/partial", {
      batchId: pushedBatchId,
      relPath: trapRel,
      keepFieldKeys: ["section:段落", "kv:段落::字段B"],
      revertFieldKeys: ["kv:段落::字段A"],
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.ok).toBe(false);
    expect((conflictRes.body.error as { code: string }).code).toBe("review-partial-merge-conflict");
    expect(readFileSync(path.join(h.projectRoot, ...trapRel.split("/")), "utf8")).toBe(v1Trap);
    expect(await readBaselineSnapshotText(h.projectRoot, trapRel)).toBe(v0Trap);

    // 4. 外部再改文件触发 409 review-file-drifted + driftedFiles
    const driftedText = "# 故事内核\n\n- A：外部二次修改\n- B：外部二次修改\n";
    writeFileSync(path.join(h.projectRoot, ...kernelRel.split("/")), driftedText, "utf8");
    const driftRes = await postJson(h, "/api/review/external/partial", {
      batchId: pushedBatchId,
      relPath: kernelRel,
      keepFieldKeys: ["kv:A"],
      revertFieldKeys: ["kv:B"],
    });
    expect(driftRes.status).toBe(409);
    expect(driftRes.body.ok).toBe(false);
    const driftErr = driftRes.body.error as { code: string; driftedFiles?: Array<{ relPath: string }> };
    expect(driftErr.code).toBe("review-file-drifted");
    expect(driftErr.driftedFiles?.map((d) => d.relPath)).toEqual([kernelRel]);
    // 磁盘未被覆盖
    expect(readFileSync(path.join(h.projectRoot, ...kernelRel.split("/")), "utf8")).toBe(driftedText);
  });
});
