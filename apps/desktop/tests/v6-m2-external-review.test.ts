// V6-M2 外部 AI 推送审阅 + 漏推兜底 + 批注落盘 服务端与路由端到端测试（零额度，真实夹具项目）。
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
  REVISION_ANNOTATION_REL_PATH,
  UNPUSHED_BATCH_ID,
  type ExternalReviewBatch,
} from "ai-video-workflow/lib/review-queue";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { guessPeekTargetFromRelPath } from "../src/ui/lib/review-peek-client.js";

const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function shotDocRel(shotNumber: string): string {
  return `03_分镜与镜头/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
}

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [`# 镜头 ${shotNumber}：外部审阅夹具镜头`, "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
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
      `- 画面与动作：镜头 ${shotNumber} 的夹具动作描述。`,
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `- 关键时刻：镜头 ${shotNumber} 的关键时刻描述。`,
      "",
      "```text",
      `Close-up shot: external review fixture keyframe ${shotNumber}.`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头${shotNumber}：夹具提示词，无配乐，无字幕。`,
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
  options: { seed?: (projectRoot: string) => Promise<void> } = {},
): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `v6-m2-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedShotDoc(projectRoot, "001");
  seedShotDoc(projectRoot, "002");
  await assembleContentTree(projectRoot, { skipBackup: true });
  if (options.seed) await options.seed(projectRoot);
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-m2-${name}`, allowedOrigins: [] };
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

describe("V6-M2 外部 AI 推送审阅闭环", () => {
  it("无基线项目只读 GET /api/review/external/queue 返回空队列且不落盘基线", async () => {
    const h = await startSession("fresh-ro", {
      seed: async (projectRoot) => {
        // 显式移除自动初始化的基线，验证历史无基线项目的只读队列行为
        rmSync(path.join(projectRoot, ".avw", "review-baseline"), { recursive: true, force: true });
      },
    });
    const res = await getJson(h, "/api/review/external/queue");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as { pendingBatches: ExternalReviewBatch[]; resolvedBatches: ExternalReviewBatch[]; pendingCount: number };
    expect(data.pendingBatches).toEqual([]);
    expect(data.resolvedBatches).toEqual([]);
    expect(data.pendingCount).toBe(0);
    expect(existsSync(path.join(h.projectRoot, ".avw", "review-baseline", "manifest.json"))).toBe(false);
  });

  it("推送批次 + 漏推兜底 + 导航计数 + 右栏黄框速览 + 批注落盘 + 保留与撤销重装配全链路", async () => {
    let pushedBatchId = "";
    const h = await startSession("full-flow", {
      seed: async (projectRoot) => {
        await initOrReadReviewBaseline(projectRoot, { force: true });
        const shot1Abs = path.join(projectRoot, shotDocRel("001"));
        writeFileSync(
          shot1Abs,
          readFileSync(shot1Abs, "utf8").replace("- 目标时长：10秒", "- 目标时长：6秒"),
          "utf8",
        );
        await assembleContentTree(projectRoot, { force: true, skipBackup: true });
        const pushed = await pushReviewBatch({
          projectRoot,
          title: "压缩镜头 001 时长",
          summary: "把镜头 001 目标时长从 10 秒压缩为 6 秒。",
          groupNote: "节奏优先紧凑",
        });
        pushedBatchId = pushed.batch.batchId;

        // 再改镜头 002 但故意不推，触发 __unpushed__ 漏推兜底
        const shot2Abs = path.join(projectRoot, shotDocRel("002"));
        writeFileSync(
          shot2Abs,
          readFileSync(shot2Abs, "utf8").replace("- 目标时长：10秒", "- 目标时长：15秒"),
          "utf8",
        );
        // 新增一份未推送文档，用于验证撤销可清理新增文件
        writeFileSync(path.join(projectRoot, "01_概念策划", "临时补充.md"), "# 临时补充\n\n未推送新增文件。\n", "utf8");
      },
    });

    // 1. 外部审阅队列同时包含已推送批次与 __unpushed__ 兜底批次
    const extRes = await getJson(h, "/api/review/external/queue");
    expect(extRes.status).toBe(200);
    const extData = extRes.body.data as {
      pendingBatches: ExternalReviewBatch[];
      resolvedBatches: ExternalReviewBatch[];
      pendingCount: number;
    };
    expect(extData.pendingCount).toBe(2);
    const pushed = extData.pendingBatches.find((b) => b.batchId === pushedBatchId);
    const unpushed = extData.pendingBatches.find((b) => b.batchId === UNPUSHED_BATCH_ID);
    expect(pushed).toBeDefined();
    expect(pushed?.title).toBe("压缩镜头 001 时长");
    expect(pushed?.groupNote).toBe("节奏优先紧凑");
    expect(typeof pushed?.checks.verifyIssueCount).toBe("number");
    expect(typeof pushed?.checks.lintWarningCount).toBe("number");
    expect(typeof pushed?.checks.staleCount).toBe("number");
    expect(pushed?.files.some((f) => f.relPath === shotDocRel("001") && f.fieldDiffs.length > 0)).toBe(true);
    expect(unpushed).toBeDefined();
    expect(unpushed?.source).toBe("unpushed-catchall");
    expect(unpushed?.files.some((f) => f.relPath === shotDocRel("002"))).toBe(true);

    // 2. /api/review/queue 的 totalPendingCount 计入外部批次数
    const qRes = await getJson(h, "/api/review/queue");
    expect(qRes.status).toBe(200);
    const qData = qRes.body.data as { proposals: unknown[]; totalPendingCount?: number };
    expect(qData.totalPendingCount).toBe(qData.proposals.length + 2);

    // 3. 右栏速览附带 batchId 时，目标字段标黄 (touched=true)
    const shot1File = pushed!.files.find((f) => f.relPath === shotDocRel("001"))!;
    const targetKey = guessPeekTargetFromRelPath(shot1File.relPath);
    const peekRes = await getJson(
      h,
      `/api/review/peek?target=${encodeURIComponent(targetKey)}&batchId=${encodeURIComponent(pushedBatchId)}`,
    );
    expect(peekRes.status).toBe(200);
    expect(peekRes.body.ok).toBe(true);
    const peekData = peekRes.body.data as {
      sections: Array<{ kind: string; rows?: Array<{ touched?: boolean }>; lines?: Array<{ touched?: boolean }> }>;
    };
    const hasTouched = peekData.sections.some(
      (s) => s.rows?.some((r) => r.touched === true) || s.lines?.some((l) => l.touched === true),
    );
    expect(hasTouched).toBe(true);

    // 4. 提修改：落盘待返修批注并返回可复制返修指令
    const annRes = await postJson(h, "/api/review/external/annotate", {
      batchId: pushedBatchId,
      batchTitle: pushed!.title,
      relPath: shotDocRel("001"),
      fieldLabel: "目标时长",
      originalExcerpt: "目标时长：6秒",
      instruction: "改成 8 秒更稳妥",
    });
    expect(annRes.status).toBe(200);
    expect(annRes.body.ok).toBe(true);
    const annData = annRes.body.data as { annotationRelPath: string; clipboardText: string };
    expect(annData.annotationRelPath).toBe(REVISION_ANNOTATION_REL_PATH);
    expect(annData.clipboardText).toContain("改成 8 秒更稳妥");
    expect(annData.clipboardText).toContain("review push");
    const annFile = readFileSync(path.join(h.projectRoot, REVISION_ANNOTATION_REL_PATH), "utf8");
    expect(annFile).toContain("改成 8 秒更稳妥");

    // 5. 保留已推送批次：更新基线并将批次转入 resolved
    const keepRes = await postJson(h, "/api/review/external/keep", {
      batchId: pushedBatchId,
      relPaths: pushed!.files.map((f) => f.relPath),
    });
    expect(keepRes.status).toBe(200);
    expect(keepRes.body.ok).toBe(true);
    const keepData = keepRes.body.data as { acceptedRelPaths: string[]; resolvedBatchIds: string[] };
    expect(keepData.acceptedRelPaths).toContain(shotDocRel("001"));
    expect(keepData.resolvedBatchIds).toContain(pushedBatchId);

    // 6. 撤销漏推变动（含修改 + 新增文件）：恢复原内容、删掉新增文件、重跑装配
    const revertRes = await postJson(h, "/api/review/external/revert", {
      batchId: UNPUSHED_BATCH_ID,
      relPaths: [shotDocRel("002"), "01_概念策划/临时补充.md"],
    });
    expect(revertRes.status).toBe(200);
    expect(revertRes.body.ok).toBe(true);
    const revertData = revertRes.body.data as { revertedRelPaths: string[]; reassembled: boolean };
    expect(revertData.reassembled).toBe(true);
    expect(revertData.revertedRelPaths).toContain(shotDocRel("002"));
    expect(readFileSync(path.join(h.projectRoot, shotDocRel("002")), "utf8")).toContain("- 目标时长：10秒");
    expect(existsSync(path.join(h.projectRoot, "01_概念策划", "临时补充.md"))).toBe(false);

    // 队列此时应清零，且 pushed 批次留在 resolvedBatches
    const afterRes = await getJson(h, "/api/review/external/queue");
    const afterData = afterRes.body.data as {
      pendingBatches: ExternalReviewBatch[];
      resolvedBatches: ExternalReviewBatch[];
      pendingCount: number;
    };
    expect(afterData.pendingCount).toBe(0);
    expect(afterData.resolvedBatches.some((b) => b.batchId === pushedBatchId)).toBe(true);
  });

  it("只读模式拦截与路径穿越防护、strict 入参校验", async () => {
    const h = await startSession("guards");
    const prevMode = process.env.AVW_DESKTOP_WRITE_MODE;
    process.env.AVW_DESKTOP_WRITE_MODE = "readonly";
    try {
      const roKeep = await postJson(h, "/api/review/external/keep", { relPaths: [shotDocRel("001")] });
      expect(roKeep.status).toBe(200);
      expect(roKeep.body.ok).toBe(false);
      expect((roKeep.body.error as { code: string }).code).toBe("write-mode-readonly");

      const roAnnotate = await postJson(h, "/api/review/external/annotate", {
        relPath: shotDocRel("001"),
        instruction: "不应写入",
      });
      expect((roAnnotate.body.error as { code: string }).code).toBe("write-mode-readonly");
    } finally {
      if (prevMode === undefined) {
        delete process.env.AVW_DESKTOP_WRITE_MODE;
      } else {
        process.env.AVW_DESKTOP_WRITE_MODE = prevMode;
      }
    }

    // 审批模式下测路径穿越 & strict 校验
    const hApproval = await startSession("path-guard");
    const travKeep = await postJson(hApproval, "/api/review/external/keep", { relPaths: ["../outside.md"] });
    expect(travKeep.status).toBe(400);
    expect(travKeep.body.ok).toBe(false);
    expect((travKeep.body.error as { code: string }).code).toBe("path-refused");

    const badAnnotate = await postJson(hApproval, "/api/review/external/annotate", {
      relPath: shotDocRel("001"),
      instruction: "   ",
      extraField: 123,
    });
    expect(badAnnotate.status).toBe(400);
    expect(badAnnotate.body.ok).toBe(false);
  });
});
