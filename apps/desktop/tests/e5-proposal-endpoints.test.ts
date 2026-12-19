// E5 端点测试 —— 确认/应用/撤回/评论/迭代/详情版本对比与直写档自动应用（真实夹具项目 + 模拟模型，零额度）：
// 1. 审批档全链：confirm → apply → 详情回执可见 → 磁盘/备份断言 → rollback 恢复；
// 2. 错误矩阵：no-confirmed-targets、unknown-target、重复 apply、?from 非法/缺失版本、
//    iterate 无评论、rollback 无写入历史；
// 3. 讨论迭代 v2：评论 → iterate 出 v2（同 id version+1）→ ?from=v1 只标变化 → v3 继承未评论条目确认态；
// 4. 直写档：落盘自动应用（回执 autoApplied）；带待拍板项强制审批（落盘不自动，确认后手动 apply 放行）；
//    无待拍板项提案手动 apply 幂等拒绝。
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

function sha256Of(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function shotDocRel(shotNumber: string): string {
  return `内容/场-001/镜头组-001/镜头-${shotNumber}/00_镜头-${shotNumber}.md`;
}

const SHOT_DOC_ANCHOR = "- 目标时长：10秒";
const SHOT_DOC_NEW_TEXT = "- 目标时长：6秒";

/** 种一个完整镜头（分镜带关键帧小节，视频提示词满足 Step 5 契约），使写入后缩范围 verify 干净。 */
function seedShotDoc(projectRoot: string, shotNumber: string): void {
  const shotDir = path.join(projectRoot, "内容", "场-001", "镜头组-001", `镜头-${shotNumber}`);
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(
    path.join(shotDir, `00_镜头-${shotNumber}.md`),
    [`# 镜头 ${shotNumber}：E5 端点夹具镜头`, "", "> 所属场与组：场-001 ｜ 镜头组-001", "", SHOT_DOC_ANCHOR, ""].join("\n"),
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
      "镜头1：夹具提示词，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

interface Fixture {
  projectRoot: string;
}

async function createFixture(name: string, shotNumbers: readonly string[]): Promise<Fixture> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `e5-endpoints-${name}-`));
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
  return { projectRoot };
}

const createdRoots: string[] = [];

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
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
  shotNumbers: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<SessionHandle> {
  const fixture = await createFixture(name, shotNumbers);
  const session = createProjectSession({
    ...(options?.env === undefined ? {} : { env: options.env }),
  });
  const config: AccessConfig = { token: `token-e5-${name}`, allowedOrigins: [] };
  const { base } = await listenHandler((req, res) => createRequestHandler(config, session)(req as never, res as never));
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: fixture.projectRoot }),
  });
  expect(opened.status).toBe(200);
  return { session, base, token: config.token, projectRoot: fixture.projectRoot };
}

function auth(handle: SessionHandle): Record<string, string> {
  return { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };
}

async function postJson(handle: SessionHandle, pathName: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, {
    method: "POST",
    headers: auth(handle),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postEmpty(handle: SessionHandle, pathName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers: auth(handle), body: "{}" });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** 经文件仓直接种一条待确认提案（基线取磁盘现状）。 */
async function seedPendingProposal(
  handle: SessionHandle,
  shotNumbers: readonly string[],
  options?: { requirements?: ProposalDraftInput["requirements"] },
): Promise<string> {
  const store = createFileProposalStore(handle.projectRoot, { now: () => new Date("2026-10-27T09:00:00Z") });
  const draft: ProposalDraftInput = {
    origin: { userMessage: "压缩开场", agentRestatement: "10 秒改 6 秒" },
    targets: shotNumbers.map((shotNumber) => ({
      relPath: shotDocRel(shotNumber),
      anchor: { oldText: SHOT_DOC_ANCHOR },
      newText: SHOT_DOC_NEW_TEXT,
      reason: "E5 端点夹具修订",
      baselineSha256: sha256Of(readFileSync(path.join(handle.projectRoot, shotDocRel(shotNumber)), "utf8")),
    })),
    shotIds: shotNumbers.map((shotNumber) => `shot-${shotNumber}`),
    requirements:
      options?.requirements ??
      { original: ["开场拖"], newGoal: "10 秒内进入正题", candidateKeeps: [], conflicts: [] },
  };
  const record = await store.save(draft);
  return record.id;
}

interface DetailBody {
  ok: boolean;
  error?: { code: string; message?: string };
  data?: {
    record: {
      id: string;
      status: string;
      version: number;
      flags: string[];
      targets: Array<{ relPath: string; confirmation: { confirmed: boolean }; baselineSha256: string }>;
      writeResult: {
        status: string;
        mode: string;
        autoApplied?: boolean;
        rolledBack?: { files: string[]; verified: boolean } | null;
        files: Array<{ relPath: string; status: string; reason?: string }>;
        refresh?: { assemble: { changedFiles: string[] }; verify: { ok: boolean; affectedShots: string[] } };
      } | null;
      discussion: Array<{ text: string; targetRelPath?: string }>;
    };
    targetDiffs: Array<{ relPath: string; diffStatus: string }>;
    versionCompare?: {
      from: number;
      to: number;
      targets: Array<{ relPath: string; change: string; added?: number; removed?: number }>;
    };
  };
}

async function getDetail(handle: SessionHandle, id: string, from?: number): Promise<{ status: number; body: DetailBody }> {
  const suffix = from === undefined ? "" : `?from=${from}`;
  const response = await fetch(`${handle.base}/api/proposals/${id}${suffix}`, { headers: auth(handle) });
  return { status: response.status, body: (await response.json()) as DetailBody };
}

/* ---------------- 审批档：确认 → 应用 → 撤回 ---------------- */

describe("E5 端点 · 审批档全链（confirm → apply → 详情回执 → rollback）", () => {
  let handle: SessionHandle;

  beforeAll(async () => {
    handle = await startSession("approval", ["001", "002", "003", "004"]);
  }, 60000);

  it("确认 → 应用 → 磁盘写入、回执与备份全部对得上", async () => {
    const id = await seedPendingProposal(handle, ["001"]);

    // 未确认就 apply → no-confirmed-targets。
    const premature = await postEmpty(handle, `/api/proposals/${id}/apply`);
    expect(premature.body).toMatchObject({ ok: false, error: { code: "no-confirmed-targets" } });

    // 未知 relPath → unknown-target。
    const unknown = await postJson(handle, `/api/proposals/${id}/confirm`, {
      confirmedRelPaths: [shotDocRel("001"), "内容/不存在.md"],
    });
    expect(unknown.body).toMatchObject({ ok: false, error: { code: "unknown-target" } });

    // 全勾确认。
    const confirmed = await postJson(handle, `/api/proposals/${id}/confirm`, {
      confirmedRelPaths: [shotDocRel("001")],
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({
      ok: true,
      data: { id, targets: [{ relPath: shotDocRel("001"), confirmed: true }] },
    });

    // 详情可见确认态。
    const before = await getDetail(handle, id);
    expect(before.body.data?.record.targets[0]?.confirmation.confirmed).toBe(true);
    expect(before.body.data?.record.writeResult).toBeNull();

    // 应用：终态 archived + 回执 written。
    const applied = await postEmpty(handle, `/api/proposals/${id}/apply`);
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({
      ok: true,
      data: { id, status: "archived", writeResult: { status: "written", mode: "content-tree" } },
    });

    // 磁盘：目标文件已写、备份在 已处理/<id>/backups/。
    const docPath = path.join(handle.projectRoot, shotDocRel("001"));
    expect(readFileSync(docPath, "utf8")).toContain(SHOT_DOC_NEW_TEXT);
    const backupPath = path.join(handle.projectRoot, AVW_PROPOSALS_HANDLED_REL_DIR, id, "backups", shotDocRel("001"));
    expect(readFileSync(backupPath, "utf8")).toContain(SHOT_DOC_ANCHOR);
    expect(existsSync(path.join(handle.projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, `${id}.proposal.json`))).toBe(false);

    // 详情回执段可见：written + 刷新摘要 + 逐文件结果。
    const after = await getDetail(handle, id);
    expect(after.body.data?.record.status).toBe("archived");
    expect(after.body.data?.record.writeResult?.status).toBe("written");
    expect(after.body.data?.record.writeResult?.files[0]).toMatchObject({
      relPath: shotDocRel("001"),
      status: "written",
    });
    expect(after.body.data?.record.writeResult?.refresh?.verify.affectedShots).toEqual(["shot-001"]);

    // 列表（已处理）带 version 与 flags。
    const listResponse = await fetch(`${handle.base}/api/proposals?status=handled`, { headers: auth(handle) });
    const listBody = (await listResponse.json()) as {
      data?: { proposals: Array<{ id: string; version: number; flags: string[] }> };
    };
    const summary = listBody.data?.proposals.find((item) => item.id === id);
    expect(summary).toMatchObject({ id, version: 1, flags: ["written"] });

    // 重复 apply 幂等拒绝（提案已不在待确认）。
    const again = await postEmpty(handle, `/api/proposals/${id}/apply`);
    expect(again.body).toMatchObject({ ok: false, error: { code: "proposal-not-pending" } });

    // 撤回：恢复原样 + 撤回事实入归档。
    const rolled = await postEmpty(handle, `/api/proposals/${id}/rollback`);
    expect(rolled.body).toMatchObject({
      ok: true,
      data: { id, status: "archived", rolledBack: { files: [shotDocRel("001")], verified: true } },
    });
    expect(readFileSync(docPath, "utf8")).toContain(SHOT_DOC_ANCHOR);
    const afterRollback = await getDetail(handle, id);
    expect(afterRollback.body.data?.record.writeResult?.rolledBack).toMatchObject({ verified: true });

    // 重复撤回：already-rolled-back。
    const rolledAgain = await postEmpty(handle, `/api/proposals/${id}/rollback`);
    expect(rolledAgain.body).toMatchObject({ ok: false, error: { code: "already-rolled-back" } });
  });

  it("部分确认只写勾过的目标", async () => {
    const id = await seedPendingProposal(handle, ["002", "003"]);
    const confirmed = await postJson(handle, `/api/proposals/${id}/confirm`, {
      confirmedRelPaths: [shotDocRel("002")],
    });
    expect(confirmed.body).toMatchObject({ ok: true, data: { confirmedRelPaths: [shotDocRel("002")] } });

    const applied = await postEmpty(handle, `/api/proposals/${id}/apply`);
    expect(applied.body).toMatchObject({ ok: true, data: { status: "archived" } });
    const after = await getDetail(handle, id);
    const files = after.body.data?.record.writeResult?.files ?? [];
    expect(files[0]).toMatchObject({ relPath: shotDocRel("002"), status: "written" });
    expect(files[1]).toMatchObject({ relPath: shotDocRel("003"), status: "skipped" });
    expect(readFileSync(path.join(handle.projectRoot, shotDocRel("002")), "utf8")).toContain(SHOT_DOC_NEW_TEXT);
    expect(readFileSync(path.join(handle.projectRoot, shotDocRel("003")), "utf8")).toContain(SHOT_DOC_ANCHOR);
  });

  it("错误矩阵：详情 from 非法/缺失、未知 id、无写入历史的撤回", async () => {
    const badFrom = await fetch(`${handle.base}/api/proposals/prop-20261027-0001?from=abc`, { headers: auth(handle) });
    expect(badFrom.status).toBe(400);
    expect(await badFrom.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const missingVersion = await getDetail(handle, "prop-20261027-0001", 5);
    expect(missingVersion.body).toMatchObject({ ok: false, error: { code: "version-not-found" } });

    const unknownApply = await postEmpty(handle, "/api/proposals/prop-19990101-9999/apply");
    expect(unknownApply.body).toMatchObject({ ok: false, error: { code: "proposal-not-found" } });

    const unknownIterate = await postEmpty(handle, "/api/proposals/prop-19990101-9999/iterate");
    expect(unknownIterate.body).toMatchObject({ ok: false, error: { code: "proposal-not-found" } });

    const id = await seedPendingProposal(handle, ["004"]);
    const nothing = await postEmpty(handle, `/api/proposals/${id}/rollback`);
    expect(nothing.body).toMatchObject({ ok: false, error: { code: "nothing-to-rollback" } });

    const malformed = await postJson(handle, `/api/proposals/${id}/confirm`, {});
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
});

/* ---------------- 讨论迭代 v2 ---------------- */

describe("E5 端点 · 讨论迭代（comments → iterate → 版本对比 → 继承）", () => {
  let handle: SessionHandle;

  beforeAll(async () => {
    handle = await startSession("iterate", ["001", "002"]);
  }, 60000);

  it("评论后迭代出新版：version+1、新版本全部确认态重置、?from=v1 只标变化", async () => {
    const id = await seedPendingProposal(handle, ["001", "002"]);

    // 无评论直接迭代 → no-new-comments。
    const bare = await postEmpty(handle, `/api/proposals/${id}/iterate`);
    expect(bare.body).toMatchObject({ ok: false, error: { code: "no-new-comments" } });

    // 评论挂条目 + 全局评论；挂未知条目拒绝。
    const unknownTarget = await postJson(handle, `/api/proposals/${id}/comments`, {
      text: "这条挂错了",
      targetRelPath: "内容/不存在.md",
    });
    expect(unknownTarget.body).toMatchObject({ ok: false, error: { code: "unknown-target" } });
    const first = await postJson(handle, `/api/proposals/${id}/comments`, {
      text: "开场节奏再压缩一点",
      targetRelPath: shotDocRel("001"),
    });
    expect(first.body).toMatchObject({ ok: true, data: { id, discussionCount: 1 } });
    const second = await postJson(handle, `/api/proposals/${id}/comments`, { text: "整体再顺一遍" });
    expect(second.body).toMatchObject({ ok: true, data: { discussionCount: 2 } });

    // 两版都先确认，用于 v3 的继承断言。
    await postJson(handle, `/api/proposals/${id}/confirm`, {
      confirmedRelPaths: [shotDocRel("001"), shotDocRel("002")],
    });

    // 迭代 → v2。
    const iterated = await postEmpty(handle, `/api/proposals/${id}/iterate`);
    expect(iterated.status).toBe(200);
    expect(iterated.body).toMatchObject({
      ok: true,
      data: { id, version: 2, revisedRelPaths: [shotDocRel("001")], inheritedRelPaths: [shotDocRel("002")] },
    });

    // 版本快照落盘在提案附属目录。
    const snapshotPath = path.join(handle.projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, id, "versions", "v1.proposal.json");
    expect(existsSync(snapshotPath)).toBe(true);

    // ?from=1：只标变化（001 changed 带 diff，002 unchanged）。
    const compare = await getDetail(handle, id, 1);
    expect(compare.body.data?.versionCompare).toMatchObject({ from: 1, to: 2 });
    const entries = compare.body.data?.versionCompare?.targets ?? [];
    expect(entries[0]).toMatchObject({ relPath: shotDocRel("001"), change: "changed" });
    expect(entries[0]?.added).toBeGreaterThan(0);
    expect(entries[1]).toMatchObject({ relPath: shotDocRel("002"), change: "unchanged" });

    // v2：被评论条目确认态被重算重置；未评论条目正文继承但确认态重置。
    const detailV2 = await getDetail(handle, id);
    const targetsV2 = detailV2.body.data?.record.targets ?? [];
    expect(targetsV2.find((target) => target.relPath === shotDocRel("001"))?.confirmation.confirmed).toBe(false);
    expect(targetsV2.find((target) => target.relPath === shotDocRel("002"))?.confirmation.confirmed).toBe(false);
    expect(detailV2.body.data?.record.discussion).toEqual([]);

    // 再评论 → v3；讨论史随 v2 快照留档。
    await postJson(handle, `/api/proposals/${id}/comments`, { text: "001 还要改", targetRelPath: shotDocRel("001") });
    const iteratedAgain = await postEmpty(handle, `/api/proposals/${id}/iterate`);
    expect(iteratedAgain.body).toMatchObject({ ok: true, data: { version: 3 } });
    const snapshotV2 = JSON.parse(
      readFileSync(path.join(handle.projectRoot, AVW_PROPOSALS_PENDING_REL_DIR, id, "versions", "v2.proposal.json"), "utf8"),
    ) as { version: number; discussion: unknown[] };
    // v2 快照 = 迭代前一刻的 v2 记录：版本 2，讨论流水只含 v2→v3 这轮消费的 1 条新评论。
    expect(snapshotV2.version).toBe(2);
    expect(snapshotV2.discussion).toHaveLength(1);
    const compareV3 = await getDetail(handle, id, 2);
    expect(compareV3.body.data?.versionCompare?.targets[0]).toMatchObject({ relPath: shotDocRel("001"), change: "changed" });

    // 评论消费完再迭代 → no-new-comments。
    const bareAgain = await postEmpty(handle, `/api/proposals/${id}/iterate`);
    expect(bareAgain.body).toMatchObject({ ok: false, error: { code: "no-new-comments" } });
  });
});
