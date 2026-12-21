// 模块 2A 桌面服务端端点矩阵测试：
// 覆盖 GET /api/review/external/annotations、POST /api/review/external/annotate (fieldKey)、
// POST /api/review/external/annotations/status、readonly 拦截、严格零写入、队列 resolvedAnnotations 摘要、
// 损坏 JSON 容错保护以及整批撤销联动自动重开工单。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import {
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  initOrReadReviewBaseline,
  pushReviewBatch,
  REVISION_ANNOTATION_REL_PATH,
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
  const tempRoot = mkdtempSync(path.join(tmpdir(), `avw-2a-srv-${name}-`));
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
    "# 镜头 001：雨夜开场\n\n- 观看顺序：1\n- 目标时长：10秒\n",
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    "# 分镜-01\n\n## 一、本段正文（画面与动作）\n\n- 画面与动作：推开木门。\n",
    "utf8",
  );
  await assembleContentTree(projectRoot, { skipBackup: true });
  if (options.seed) await options.seed(projectRoot);

  const session = createProjectSession();
  const config: AccessConfig = { token: `token-2a-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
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

describe("模块 2A：桌面服务端返修工单端点矩阵与联动", () => {
  it("空项目 GET /api/review/external/annotations 严格零写入；annotate/status/queue/revert 全链路闭环", async () => {
    const h = await startSession("full-cycle", {
      seed: async (projectRoot) => {
        await initOrReadReviewBaseline(projectRoot, { force: true });
      },
    });
    const jsonAbs = path.join(h.projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);
    const mdAbs = path.join(h.projectRoot, REVISION_ANNOTATION_REL_PATH);

    // 1. 严格只读零写入校验
    const emptyRes = await getJson(h, "/api/review/external/annotations");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.ok).toBe(true);
    expect(emptyRes.body.data).toMatchObject({
      annotations: [],
      openCount: 0,
      resolvedCount: 0,
      hasLegacyNotes: false,
    });
    expect(existsSync(jsonAbs)).toBe(false);
    expect(existsSync(mdAbs)).toBe(false);

    // 2. 禁止 PATCH / DELETE（严守 IPC 仅 GET|HEAD|POST|PUT）
    const patchRes = await fetch(`${h.base}/api/review/external/annotations/status`, {
      method: "PATCH",
      headers: auth(h),
      body: JSON.stringify({ annotationId: "ANN-001", status: "resolved" }),
    });
    expect(patchRes.status).toBe(405);

    // 3. POST /api/review/external/annotate 支持 fieldKey 并返回结构化工单与 --resolves 指令
    const coreRel = "01_概念策划/故事内核.md";
    const ann1 = await postJson(h, "/api/review/external/annotate", {
      batchId: "batch-seed-1",
      batchTitle: "初稿审核",
      relPath: coreRel,
      fieldKey: "premise",
      fieldLabel: "一句话前提",
      originalExcerpt: "旧前提",
      instruction: "收紧开场悬念",
    });
    expect(ann1.status).toBe(200);
    expect(ann1.body.ok).toBe(true);
    const ann1Data = ann1.body.data as {
      annotationId: string;
      status: string;
      record: { id: string; fieldKey?: string };
      clipboardText: string;
    };
    expect(ann1Data.annotationId).toBe("ANN-001");
    expect(ann1Data.status).toBe("open");
    expect(ann1Data.record.fieldKey).toBe("premise");
    expect(ann1Data.clipboardText).toContain("--resolves ANN-001");
    expect(ann1Data.clipboardText).toContain('resolves: ["ANN-001"]');

    // 创建第二条工单
    const ann2 = await postJson(h, "/api/review/external/annotate", {
      relPath: "01_概念策划/剧本.md",
      instruction: "补充雨夜环境音",
    });
    expect((ann2.body.data as { annotationId: string }).annotationId).toBe("ANN-002");

    // 4. 手工状态切换：ANN-002 标为已解决 -> GET 默认只列 open (1条)，includeResolved=1 列全部 (2条)
    const resolveManual = await postJson(h, "/api/review/external/annotations/status", {
      annotationId: "ANN-002",
      status: "resolved",
      note: "导演已在桌面直接改完",
    });
    expect(resolveManual.status).toBe(200);
    expect(resolveManual.body.ok).toBe(true);
    expect(resolveManual.body.data).toMatchObject({
      openCount: 1,
      resolvedCount: 1,
      record: { id: "ANN-002", status: "resolved", resolvedBy: "manual", resolutionNote: "导演已在桌面直接改完" },
    });

    const openOnly = await getJson(h, "/api/review/external/annotations");
    expect((openOnly.body.data as { annotations: Array<{ id: string }> }).annotations.map((a) => a.id)).toEqual(["ANN-001"]);

    const withResolved = await getJson(h, "/api/review/external/annotations?includeResolved=1");
    expect((withResolved.body.data as { annotations: Array<{ id: string }> }).annotations.map((a) => a.id)).toEqual([
      "ANN-001",
      "ANN-002",
    ]);

    // 5. 外部 AI 改稿并 push --resolves ANN-001 -> GET /api/review/external/queue 附带 resolvedAnnotationIds 与 resolvedAnnotations 摘要
    const coreAbs = path.join(h.projectRoot, coreRel);
    writeFileSync(coreAbs, `${readFileSync(coreAbs, "utf8")}\n- 返修：加强开场悬念。\n`, "utf8");
    const pushed = await pushReviewBatch({
      projectRoot: h.projectRoot,
      title: "返修故事内核",
      summary: "落实 ANN-001 开场悬念要求",
      resolves: ["ANN-001"],
    });
    expect(pushed.resolvedAnnotationIds).toEqual(["ANN-001"]);

    const queueRes = await getJson(h, "/api/review/external/queue");
    expect(queueRes.status).toBe(200);
    const pendingBatches = (queueRes.body.data as {
      pendingBatches: Array<{
        batchId: string;
        resolvedAnnotationIds?: string[];
        resolvedAnnotations?: Array<{ id: string; relPath: string; fieldLabel?: string; instruction: string }>;
      }>;
    }).pendingBatches;
    const matchedBatch = pendingBatches.find((b) => b.batchId === pushed.batch.batchId);
    expect(matchedBatch?.resolvedAnnotationIds).toEqual(["ANN-001"]);
    expect(matchedBatch?.resolvedAnnotations).toEqual([
      {
        id: "ANN-001",
        relPath: coreRel,
        fieldLabel: "一句话前提",
        instruction: "收紧开场悬念",
      },
    ]);

    // 6. 桌面端整批撤销 -> 自动重开 ANN-001（reopenCount = 1），并重投影 待返修批注.md
    const revertRes = await postJson(h, "/api/review/external/revert", {
      batchId: pushed.batch.batchId,
      relPaths: [coreRel],
    });
    expect(revertRes.status).toBe(200);
    expect(revertRes.body.ok).toBe(true);
    expect((revertRes.body.data as { reopenedAnnotationIds?: string[] }).reopenedAnnotationIds).toEqual(["ANN-001"]);

    const afterRevertAnns = await getJson(h, "/api/review/external/annotations");
    expect(afterRevertAnns.body.data).toMatchObject({
      openCount: 1,
      resolvedCount: 1,
    });
    const reopenedRec = (afterRevertAnns.body.data as {
      annotations: Array<{ id: string; status: string; reopenCount?: number; resolvedByBatchId?: string }>;
    }).annotations[0]!;
    expect(reopenedRec.id).toBe("ANN-001");
    expect(reopenedRec.status).toBe("open");
    expect(reopenedRec.reopenCount).toBe(1);
    expect(reopenedRec.resolvedByBatchId).toBeUndefined();
    expect(readFileSync(mdAbs, "utf8")).toContain("## 未解决返修工单（1）");
  });

  it("readonly 模式拦截、strict 参数校验与损坏 JSON 保护", async () => {
    const h = await startSession("guards");
    const jsonAbs = path.join(h.projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);

    // 1. readonly 模式拦截 status 写接口
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roStatus = await postJson(h, "/api/review/external/annotations/status", {
        annotationId: "ANN-001",
        status: "resolved",
      });
      expect(roStatus.status).toBe(200);
      expect(roStatus.body.ok).toBe(false);
      expect((roStatus.body.error as { code: string }).code).toBe("write-mode-readonly");
      expect(existsSync(jsonAbs)).toBe(false);
    } finally {
      if (prevMode === undefined) delete process.env.AVW_DESKTOP_WRITE_MODE;
      else process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
    }

    // 2. strict schema 校验（多余字段 / 非法状态返回 400）
    const hWrite = await startSession("strict-and-corrupt");
    const badStatus = await postJson(hWrite, "/api/review/external/annotations/status", {
      annotationId: "ANN-001",
      status: "pending-review",
      unknownField: true,
    });
    expect(badStatus.status).toBe(400);
    expect(badStatus.body.ok).toBe(false);

    const badAnnotate = await postJson(hWrite, "/api/review/external/annotate", {
      relPath: "01_概念策划/故事内核.md",
      instruction: "测试",
      extraProp: 1,
    });
    expect(badAnnotate.status).toBe(400);

    // 3. 损坏 .avw/review-annotations.json：GET 返回 review-annotations-corrupt 且不覆盖，queue 仍正常返回
    const corruptAbs = path.join(hWrite.projectRoot, AVW_REVIEW_ANNOTATIONS_REL_PATH);
    mkdirSync(path.dirname(corruptAbs), { recursive: true });
    writeFileSync(corruptAbs, "{not valid json", "utf8");

    const corruptRes = await getJson(hWrite, "/api/review/external/annotations");
    expect(corruptRes.status).toBe(200);
    expect(corruptRes.body.ok).toBe(false);
    expect((corruptRes.body.error as { code: string }).code).toBe("review-annotations-corrupt");
    expect(readFileSync(corruptAbs, "utf8")).toBe("{not valid json");

    const queueStillWorks = await getJson(hWrite, "/api/review/external/queue");
    expect(queueStillWorks.status).toBe(200);
    expect(queueStillWorks.body.ok).toBe(true);
  });
});
