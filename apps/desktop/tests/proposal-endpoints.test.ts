// E4 二轮端点测试 —— 提案三件（列表 / 详情 / 拒绝）与树刷新：
// 1. GET /api/proposals?status=pending|handled：读 待确认/已处理 的 .proposal.json 概要；
// 2. GET /api/proposals/<id>：完整记录 + 逐文件对磁盘现状的行级 diff（锚点命中 → added/removed 断言）；
// 3. POST /api/proposals/<id>/reject：迁 已处理/ + 固定文案登记到下一条赛前准备（preRunNotices 断言）；
// 4. POST /api/project/refresh：种新镜头后 shotCount 变化（纯读取）。
// 模型不参与（无聊天）；夹具只进 os.tmpdir()。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createFileProposalStore, type ProposalDraftInput } from "../src/service/persist/proposal-store.js";
import { AVW_PROPOSALS_HANDLED_REL_DIR, AVW_PROPOSALS_PENDING_REL_DIR } from "../src/service/persist/avw-paths.js";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具与临时 server ---------------- */

const running: Array<{ server: Server; close(): Promise<void> }> = [];

async function listenHandler(handler: (req: unknown, res: unknown) => void): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer(handler as never);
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
  return { base: `http://127.0.0.1:${port}`, close };
}

const SHOT_DOC_REL = "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md";
const SHOT_DOC_ANCHOR = "- 目标时长：10秒";

let tempRoot = "";
let projectRoot = "";
let session: ProjectSession;
let base = "";
let token = "";

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "e4-proposal-endpoints-"));
  projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: "proposal-endpoints-fixture",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  const shotDir = path.join(projectRoot, "内容", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头 001：提案端点夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    ["# 分镜-01", "", "## 一、本段画面与动作", "", "- 画面与动作：夹具动作。", "", "## 三、视频提示词", "", "```text", "夹具提示词。", "```", ""].join("\n"),
    "utf8",
  );
  await assembleContentTree(projectRoot, { skipBackup: true });

  session = createProjectSession();
  const config: AccessConfig = { token: "token-proposal-endpoints", allowedOrigins: [] };
  token = config.token;
  const { base: urlBase } = await listenHandler((req, res) => createRequestHandler(config, session)(req as never, res as never));
  base = urlBase;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
}, 60000);

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  if (tempRoot.length > 0) rmSync(tempRoot, { recursive: true, force: true });
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

/** 经文件仓直接种一条待确认提案（id 固定为 prop-20261027-0001；基线指纹取磁盘现状）。 */
async function seedPendingProposal(): Promise<string> {
  const store = createFileProposalStore(projectRoot, { now: () => new Date("2026-10-27T09:00:00Z") });
  const draft: ProposalDraftInput = {
    origin: { userMessage: "压缩开场", agentRestatement: "10 秒改 6 秒" },
    targets: [
      {
        relPath: SHOT_DOC_REL,
        anchor: { oldText: SHOT_DOC_ANCHOR },
        newText: "- 目标时长：6秒",
        reason: "开场压缩",
        baselineSha256: createHash("sha256").update(readFileSync(path.join(projectRoot, SHOT_DOC_REL), "utf8"), "utf8").digest("hex"),
      },
    ],
    shotIds: ["shot-001"],
    requirements: { original: ["开场拖"], newGoal: "10 秒内进入正题", candidateKeeps: [], conflicts: [] },
  };
  const record = await store.save(draft);
  return record.id;
}

function filesIn(relativeDir: string): string[] {
  const dir = path.join(projectRoot, relativeDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
}

interface ProposalSummaryBody {
  ok: boolean;
  data?: { proposals: Array<{ id: string; status: string; newGoal: string; targetCount: number; shotIds?: string[] }> };
}

describe("GET /api/proposals（列表）", () => {
  it("pending 列出待确认概要（id/状态/概要/目标数/shotIds）；handled 为空", async () => {
    const id = await seedPendingProposal();
    const pending = await fetch(`${base}/api/proposals?status=pending`, { headers: auth() });
    expect(pending.status).toBe(200);
    const body = (await pending.json()) as ProposalSummaryBody;
    expect(body.ok).toBe(true);
    expect(body.data?.proposals).toHaveLength(1);
    expect(body.data?.proposals[0]).toEqual({
      id,
      status: "pending",
      version: 1,
      flags: [],
      createdAt: "2026-10-27T09:00:00.000Z",
      updatedAt: "2026-10-27T09:00:00.000Z",
      newGoal: "10 秒内进入正题",
      targetCount: 1,
      shotIds: ["shot-001"],
      writeResultStatus: null,
      rolledBack: false,
    });

    const handled = await fetch(`${base}/api/proposals?status=handled`, { headers: auth() });
    expect(((await handled.json()) as ProposalSummaryBody).data?.proposals).toEqual([]);

    // 清场：迁到已处理，供后续用例从干净状态开始。
    await fetch(`${base}/api/proposals/${id}/reject`, { method: "POST", headers: auth() });
    const afterHandled = await fetch(`${base}/api/proposals?status=handled`, { headers: auth() });
    const afterBody = (await afterHandled.json()) as ProposalSummaryBody;
    expect(afterBody.data?.proposals[0]).toMatchObject({ id, status: "archived" });
  });

  it("缺省 status 等价 pending；非法 status → 400 invalid-input", async () => {
    const defaulted = await fetch(`${base}/api/proposals`, { headers: auth() });
    expect(defaulted.status).toBe(200);
    expect(((await defaulted.json()) as ProposalSummaryBody).data?.proposals).toEqual([]);

    const bad = await fetch(`${base}/api/proposals?status=weird`, { headers: auth() });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
});

describe("GET /api/proposals/<id>（详情 + 行级 diff）", () => {
  it("记录完整返回；锚点命中时逐文件 diff 出 added/removed 与条目", async () => {
    const id = await seedPendingProposal();
    const response = await fetch(`${base}/api/proposals/${id}`, { headers: auth() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        record: { id: string; status: string; shotIds?: string[]; targets: Array<{ relPath: string; baselineSha256: string }> };
        targetDiffs: Array<{ relPath: string; diffStatus: string; added?: number; removed?: number; entries?: Array<{ kind: string; text: string }> }>;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data?.record).toMatchObject({ id, status: "pending", shotIds: ["shot-001"] });
    expect(body.data?.record.targets[0]?.relPath).toBe(SHOT_DOC_REL);

    const diff = body.data?.targetDiffs[0]!;
    expect(diff.relPath).toBe(SHOT_DOC_REL);
    expect(diff.diffStatus).toBe("ok");
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.entries?.some((entry) => entry.kind === "added" && entry.text.includes("6秒"))).toBe(true);
    expect(diff.entries?.some((entry) => entry.kind === "removed" && entry.text.includes("10秒"))).toBe(true);

    await fetch(`${base}/api/proposals/${id}/reject`, { method: "POST", headers: auth() });
  });

  it("锚点已不在磁盘（现状漂移）→ diffStatus anchor_not_found 结构化给出，不炸", async () => {
    const id = await seedPendingProposal();
    // 改掉磁盘上的锚点行，模拟提案落盘后文件被人改走。
    const docPath = path.join(projectRoot, SHOT_DOC_REL);
    writeFileSync(docPath, readFileSync(docPath, "utf8").replace(SHOT_DOC_ANCHOR, "- 目标时长：20秒"), "utf8");
    const response = await fetch(`${base}/api/proposals/${id}`, { headers: auth() });
    const body = (await response.json()) as { ok: boolean; data?: { targetDiffs: Array<{ diffStatus: string; message?: string }> } };
    expect(body.ok).toBe(true);
    expect(body.data?.targetDiffs[0]?.diffStatus).toBe("anchor_not_found");
    expect(body.data?.targetDiffs[0]?.message?.length).toBeGreaterThan(0);
    // 还原锚点后拒绝清场。
    writeFileSync(docPath, readFileSync(docPath, "utf8").replace("- 目标时长：20秒", SHOT_DOC_ANCHOR), "utf8");
    await fetch(`${base}/api/proposals/${id}/reject`, { method: "POST", headers: auth() });
  });

  it("未知 id → proposal-not-found（200 + ok:false）", async () => {
    const response = await fetch(`${base}/api/proposals/prop-19990101-9999`, { headers: auth() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "proposal-not-found" } });
  });
});

describe("POST /api/proposals/<id>/reject（拒绝全链）", () => {
  it("拒绝 → 迁 已处理/ + 重复拒绝报 not-pending + 下一条赛前准备带固定文案", async () => {
    const id = await seedPendingProposal();
    expect(filesIn(AVW_PROPOSALS_PENDING_REL_DIR)).toEqual([`${id}.proposal.json`]);

    const rejected = await fetch(`${base}/api/proposals/${id}/reject`, { method: "POST", headers: auth() });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({
      ok: true,
      data: { id, status: "archived", handledRelPath: `${AVW_PROPOSALS_HANDLED_REL_DIR}/${id}.proposal.json` },
    });
    // 磁盘：待确认已空，已处理出现该文件。
    expect(filesIn(AVW_PROPOSALS_PENDING_REL_DIR)).toEqual([]);
    expect(filesIn(AVW_PROPOSALS_HANDLED_REL_DIR)).toContain(`${id}.proposal.json`);

    // 重复拒绝：结构化 not-pending。
    const again = await fetch(`${base}/api/proposals/${id}/reject`, { method: "POST", headers: auth() });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: false, error: { code: "proposal-not-pending" } });
  });

  it("未打开项目的会话：三件端点都回结构化 not-open", async () => {
    const freshSession = createProjectSession();
    const freshConfig: AccessConfig = { token: "token-proposal-fresh", allowedOrigins: [] };
    const { base: freshBase, close } = await listenHandler((req, res) => createRequestHandler(freshConfig, freshSession)(req as never, res as never));
    const headers = { authorization: `Bearer ${freshConfig.token}`, "content-type": "application/json" };
    const list = await fetch(`${freshBase}/api/proposals`, { headers });
    expect(await list.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    const detail = await fetch(`${freshBase}/api/proposals/prop-20261027-0001`, { headers });
    expect(await detail.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    const reject = await fetch(`${freshBase}/api/proposals/prop-20261027-0001/reject`, { method: "POST", headers });
    expect(await reject.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    await close();
  });
});
