// E6 恢复补强测试（真实夹具项目，零额度）：
// 伪造崩溃：提案被直接流转到 applying（进程「死」在这一步）→ 重新打开项目 →
// 打开扫描把 applying 回退为 pending（补 recovered-from-applying 标志），提案恢复可操作
// （可确认、可应用写入）；未卡死的待确认提案不受影响（不加标志）。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createFileProposalStore, type ProposalDraftInput } from "../src/service/persist/proposal-store.js";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具与临时 server ---------------- */

const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "内容", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    ["# 镜头 " + shotNumber + "：E6 恢复夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，手持跟拍。",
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
      `Close-up shot: fixture keyframe ${shotNumber}, cinematic, photorealistic.`,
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

interface Handle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(name: string, shotNumbers: readonly string[]): Promise<Handle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e6-recovery-${name}-`));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: `${name}-fixture`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  for (const shotNumber of shotNumbers) seedShotDoc(projectRoot, shotNumber);
  await assembleContentTree(projectRoot, { skipBackup: true });
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-e6-recovery-${name}`, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  running.push({ server, close });
  const base = `http://127.0.0.1:${port}`;
  return { session, base, token: config.token, projectRoot };
}

async function openProject(handle: Handle): Promise<void> {
  const opened = await fetch(`${handle.base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${handle.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: handle.projectRoot }),
  });
  expect(opened.status).toBe(200);
  expect(((await opened.json()) as { ok?: boolean }).ok).toBe(true);
}

function auth(handle: Handle): Record<string, string> {
  return { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };
}

async function postJson(handle: Handle, pathName: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, {
    method: "POST",
    headers: auth(handle),
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, unknown>;
}

async function postEmpty(handle: Handle, pathName: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers: auth(handle), body: "{}" });
  return (await response.json()) as Record<string, unknown>;
}

async function getJson(handle: Handle, pathName: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.base}${pathName}`, { headers: auth(handle) });
  return (await response.json()) as Record<string, unknown>;
}

interface ProposalListItem {
  id: string;
  status: string;
  flags: string[];
}

async function listPending(handle: Handle): Promise<ProposalListItem[]> {
  const body = (await getJson(handle, "/api/proposals?status=pending")) as {
    ok: boolean;
    data?: { proposals: ProposalListItem[] };
  };
  expect(body.ok).toBe(true);
  return body.data?.proposals ?? [];
}

const SHOT_DOC_ANCHOR = "- 目标时长：10秒";
const SHOT_DOC_NEW_TEXT = "- 目标时长：6秒";

async function seedProposal(handle: Handle, shotNumber: string): Promise<string> {
  const store = createFileProposalStore(handle.projectRoot, { now: () => new Date("2026-10-27T09:00:00Z") });
  const relPath = `内容/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
  const draft: ProposalDraftInput = {
    origin: { userMessage: "压时长", agentRestatement: "10 秒改 6 秒" },
    targets: [
      {
        relPath,
        anchor: { oldText: SHOT_DOC_ANCHOR },
        newText: SHOT_DOC_NEW_TEXT,
        reason: "E6 恢复夹具修订",
        baselineSha256: sha256Of(readFileSync(path.join(handle.projectRoot, relPath), "utf8")),
      },
    ],
    shotIds: [`shot-${shotNumber}`],
    requirements: { original: [], newGoal: "压缩时长", candidateKeeps: [], conflicts: [] },
  };
  return (await store.save(draft)).id;
}

describe("E6 恢复补强 · applying 中断的提案重启后可照常操作", () => {
  let handle: Handle;
  let stuckId: string;
  let normalId: string;

  beforeAll(async () => {
    handle = await startSession("crash", ["001", "002"]);
    await openProject(handle);
    stuckId = await seedProposal(handle, "001");
    normalId = await seedProposal(handle, "002");
    // 伪造崩溃：提案 A 直接停在 applying（没有回执、没有收尾）。
    const store = createFileProposalStore(handle.projectRoot);
    await store.transition(stuckId, "applying");
    // 重开项目：打开扫描负责恢复。
    await openProject(handle);
  }, 90000);

  it("打开扫描把 applying 回退为 pending 并补 recovered-from-applying 标志", async () => {
    const pending = await listPending(handle);
    const stuck = pending.find((item) => item.id === stuckId);
    expect(stuck?.status).toBe("pending");
    expect(stuck?.flags).toContain("recovered-from-applying");
  });

  it("未卡死的提案不受影响（不加恢复标志）", async () => {
    const pending = await listPending(handle);
    const normal = pending.find((item) => item.id === normalId);
    expect(normal?.status).toBe("pending");
    expect(normal?.flags).not.toContain("recovered-from-applying");
  });

  it("恢复后的提案可确认、可应用写入（端到端可操作）", async () => {
    const confirmed = await postJson(handle, `/api/proposals/${stuckId}/confirm`, {
      confirmedRelPaths: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
    });
    expect(confirmed.ok).toBe(true);
    const applied = await postEmpty(handle, `/api/proposals/${stuckId}/apply`);
    expect(applied.ok).toBe(true);
    expect((applied.data as { writeResult: { status: string } }).writeResult.status).toBe("written");
    const pending = await listPending(handle);
    expect(pending.find((item) => item.id === stuckId)).toBeUndefined();
  });
});

describe("E6 恢复补强 · 没有 applying 提案时打开零扰动", () => {
  it("重开项目不改动任何待确认提案的标志", async () => {
    const handle = await startSession("clean", ["001"]);
    await openProject(handle);
    const id = await seedProposal(handle, "001");
    await openProject(handle);
    const pending = await listPending(handle);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.flags).not.toContain("recovered-from-applying");
  }, 60000);
});
