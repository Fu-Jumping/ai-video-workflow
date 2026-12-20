// V1 审核屏服务端点测试（真实夹具项目，零额度）：
// 1. GET /api/review/queue：待确认提案进清单；全部记录主候选经真实哈希审核 → reviewed=true；
//    自动预选仍待审；候选带本地绝对路径与四态标签；
//    零候选/非镜头作用域素材不进镜头清单；读不到文件的候选 fileFound=false 且无绝对路径。
// 2. POST /api/media/select：选定互斥（同记录其余候选取消选用）、当前选用指向选定文件、
//    人工选定同时审核并锚定真实哈希；全部记录人工选定后镜头在汇总里转已审。
// 3. 坏入参与越界：zod strict 拒绝、记录不存在、身份与镜头不匹配、候选不存在、文件缺失、
//    方法白名单（GET → 405）。
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { AVW_PROPOSALS_PENDING_REL_DIR } from "../src/service/persist/avw-paths.js";
import {
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaRecord,
  writeMediaRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

/* ---------------- 夹具（与 e9 同模式：createProject + 手种镜头文档与素材记录） ---------------- */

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
    ["# 镜头 " + shotNumber + "：审核屏夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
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
      `Close-up shot: review fixture keyframe ${shotNumber}.`,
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

/** 种一条关键帧媒体记录 + 两个候选文件；selectedFile 指定选用（null = 全不选）。 */
async function seedKeyframe(
  projectRoot: string,
  shotNumber: string,
  options: { selectedFile?: string | null; dropFileOfCandidate?: number } = {},
): Promise<void> {
  const identity = { category: "keyframe" as const, objectId: `镜头-${shotNumber}`, purpose: "关键帧-01" };
  const candidates = [
    { version: 1, candidate: 1, fileName: "keyframe-01-a.png" },
    { version: 1, candidate: 2, fileName: "keyframe-01-b.png" },
  ];
  const record: MediaRecord = {
    identity,
    displayName: `镜头 ${shotNumber} 关键帧`,
    source: "generated",
    candidates: candidates.map((item) => ({
      ...item,
      platformStatus: "completed" as const,
      downloadStatus: "downloaded" as const,
      reviewStatus: "unreviewed" as const,
      selected: options.selectedFile === item.fileName,
      bytes: 32,
    })),
    createdAt: "2026-10-28T00:00:00.000Z",
    updatedAt: "2026-10-28T00:00:00.000Z",
  };
  for (const [index, item] of candidates.entries()) {
    if (options.dropFileOfCandidate === index + 1) continue; // 故意不落文件（读不到）
    const dirRel = mediaOutputDirectory(identity);
    mkdirSync(path.join(projectRoot, dirRel), { recursive: true });
    writeFileSync(path.join(projectRoot, dirRel, item.fileName), `fixture-keyframe ${shotNumber} ${item.candidate}`, "utf8");
  }
  await writeMediaRecord(projectRoot, record);
}

/** 种一条视频媒体记录 + 一个候选（缺省不选 → 镜头待审）。 */
async function seedVideo(projectRoot: string, shotNumber: string): Promise<void> {
  const identity = { category: "video" as const, objectId: `镜头-${shotNumber}`, purpose: "视频" };
  const dirRel = mediaOutputDirectory(identity);
  mkdirSync(path.join(projectRoot, dirRel), { recursive: true });
  writeFileSync(path.join(projectRoot, dirRel, "video-01-a.mp4"), `fixture-video ${shotNumber}`, "utf8");
  await writeMediaRecord(projectRoot, {
    identity,
    displayName: `镜头 ${shotNumber} 视频`,
    source: "generated",
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: "video-01-a.mp4",
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: false,
        bytes: 32,
      },
    ],
    createdAt: "2026-10-28T00:00:00.000Z",
    updatedAt: "2026-10-28T00:00:00.000Z",
  });
}

/** 种一条待确认提案文件（完整合法 schema，仓库直读）。 */
function seedPendingProposal(projectRoot: string, id: string): void {
  const dirAbs = path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
  mkdirSync(dirAbs, { recursive: true });
  const record = {
    id,
    version: 1,
    status: "pending",
    flags: [],
    origin: { userMessage: "夹具诉求", agentRestatement: "夹具复述" },
    targets: [
      {
        relPath: shotDocRel("001"),
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：12秒",
        reason: "夹具修订理由",
        baselineSha256: "a".repeat(64),
        confirmation: { confirmed: false, at: null },
      },
    ],
    shotIds: ["shot-001"],
    requirements: {
      original: ["夹具原始诉求"],
      newGoal: "夹具新目标：把镜头 001 的目标时长改到 12 秒",
      candidateKeeps: [],
      conflicts: [],
    },
    discussion: [],
    writeResult: null,
    createdAt: "2026-10-28T00:00:00.000Z",
    updatedAt: "2026-10-28T00:00:00.000Z",
  };
  writeFileSync(path.join(dirAbs, `${id}.proposal.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

interface SessionHandle {
  session: ProjectSession;
  base: string;
  token: string;
  projectRoot: string;
}

async function startSession(name: string, seed: (projectRoot: string) => Promise<void>): Promise<SessionHandle> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), `review-endpoints-${name}-`));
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
  await seed(projectRoot);
  await assembleContentTree(projectRoot, { skipBackup: true });
  const session = createProjectSession();
  const config: AccessConfig = { token: `token-review-${name}`, allowedOrigins: [] };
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

async function postJson(
  handle: SessionHandle,
  pathName: string,
  body: unknown,
  headers: Record<string, string> = auth(handle),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${handle.base}${pathName}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** 汇总视图的窄化（测试内约定式窄化，与服务端合同同形）。 */
interface QueueBody {
  ok: boolean;
  data?: {
    proposals: Array<{ id: string; status: string; newGoal: string; targetCount: number; shotIds?: string[] }>;
    shots: Array<{
      shotId: string;
      displayName?: string;
      reviewed: boolean;
      records: Array<{
        identityKey: string;
        categoryLabel: string;
        purposeLabel: string;
        selected: { version: number; candidate: number; fileName: string } | null;
        assets: Array<{
          identityKey: string;
          version: number;
          candidate: number;
          fileName: string;
          fileFound: boolean;
          absolutePath?: string;
          selected: boolean;
          humanStateLabel: string;
        }>;
      }>;
    }>;
  };
}

async function getQueue(handle: SessionHandle): Promise<NonNullable<QueueBody["data"]>> {
  const response = await getJson(handle, "/api/review/queue");
  const parsed = response.body as unknown as QueueBody;
  expect(parsed.ok).toBe(true);
  return parsed.data as NonNullable<QueueBody["data"]>;
}

function shotOf(queue: NonNullable<QueueBody["data"]>, shotId: string) {
  const shot = queue.shots.find((entry) => entry.shotId === shotId);
  expect(shot).toBeDefined();
  return shot as NonNullable<QueueBody["data"]>["shots"][number];
}

/* ---------------- 汇总读取面 ---------------- */

describe("V1 审核屏 · GET /api/review/queue（待审汇总读取面）", () => {
  let handle: SessionHandle;
  let projectRoot: string;

  beforeAll(async () => {
    handle = await startSession("queue", async (root) => {
      projectRoot = root;
      // shot-001：关键帧两个候选，c1 选用 → 已审；另有视频未选 → 待审（混合：看记录级判定）。
      await seedKeyframe(root, "001", { selectedFile: "keyframe-01-a.png", dropFileOfCandidate: 2 });
      // shot-002：关键帧全不选、视频全不选 → 待审。
      await seedKeyframe(root, "002", { selectedFile: null });
      await seedVideo(root, "002");
      // 角色类素材（非镜头作用域）：不应进镜头清单。
      await writeMediaRecord(root, {
        identity: { category: "character", objectId: "角色-主角", purpose: "三视图" },
        displayName: "主角三视图",
        source: "generated",
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "character-a.png",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "unreviewed",
            selected: false,
            bytes: 32,
          },
        ],
        createdAt: "2026-10-28T00:00:00.000Z",
        updatedAt: "2026-10-28T00:00:00.000Z",
      });
      mkdirSync(path.join(root, "outputs/references/角色/角色-主角/三视图"), { recursive: true });
      writeFileSync(path.join(root, "outputs/references/角色/角色-主角/三视图/character-a.png"), "fixture-character", "utf8");
      seedPendingProposal(root, "prop-20261028-0001");
    });
  });

  it("待确认提案进清单（id/目标数/镜头归写）", async () => {
    const queue = await getQueue(handle);
    expect(queue.proposals).toHaveLength(1);
    expect(queue.proposals[0]?.id).toBe("prop-20261028-0001");
    expect(queue.proposals[0]?.targetCount).toBe(1);
    expect(queue.proposals[0]?.shotIds).toEqual(["shot-001"]);
    expect(queue.proposals[0]?.newGoal).toContain("12 秒");
  });

  it("镜头对照聚合：自动预选仍待审，未选记录也待审", async () => {
    const queue = await getQueue(handle);
    const shot001 = shotOf(queue, "shot-001");
    // 自动预选只有 selected，缺少人工审核事实，不能视为已审。
    expect(shot001.reviewed).toBe(false);
    expect(shot001.records[0]?.selected).toEqual({ version: 1, candidate: 1, fileName: "keyframe-01-a.png" });

    const shot002 = shotOf(queue, "shot-002");
    expect(shot002.reviewed).toBe(false);
    const keyframe = shot002.records.find((record) => record.categoryLabel === "关键帧");
    const video = shot002.records.find((record) => record.categoryLabel === "视频");
    expect(keyframe?.selected).toBeNull();
    expect(video?.selected).toBeNull();
    // 人读用途名（关键帧 01）与镜头展示名来自内容树。
    expect(keyframe?.purposeLabel).toContain("关键帧");
    expect(shot002.displayName).toBeDefined();
  });

  it("候选视图带本地绝对路径与四态；读不到文件的候选 fileFound=false 且无绝对路径", async () => {
    const queue = await getQueue(handle);
    const shot001 = shotOf(queue, "shot-001");
    const assets = shot001.records[0]?.assets ?? [];
    expect(assets).toHaveLength(2);
    const dropped = assets.find((asset) => asset.candidate === 2);
    expect(dropped?.fileFound).toBe(false);
    expect(dropped?.absolutePath).toBeUndefined();
    const present = assets.find((asset) => asset.candidate === 1);
    expect(present?.absolutePath).toBeDefined();
    expect(existsSync(present?.absolutePath ?? "")).toBe(true);
    // 非镜头作用域素材（角色）不进镜头清单。
    expect(queue.shots.map((shot) => shot.shotId)).not.toContain(expect.stringContaining("角色"));
  });

  it("只读端点：/api/review/queue 只放行 GET/HEAD（POST → 405）", async () => {
    const response = await postJson(handle, "/api/review/queue", {});
    expect(response.status).toBe(405);
  });
});

/* ---------------- 选定选用版本写入通道 ---------------- */

describe("V1 审核屏 · POST /api/media/select（选为选用版本）", () => {
  let handle: SessionHandle;
  let projectRoot: string;

  beforeAll(async () => {
    handle = await startSession("select", async (root) => {
      projectRoot = root;
      await seedKeyframe(root, "002", { selectedFile: null });
      await seedVideo(root, "002");
    });
  });

  it("人工选定关键帧 c2：同记录互斥置位、当前选用指向选定文件且该候选已审", async () => {
    const response = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "keyframe:shot-002/keyframe-01",
      version: 1,
      candidate: 2,
    });
    expect(response.status).toBe(200);
    const parsed = response.body as { ok: boolean; data?: { candidate: { selected: boolean; fileName: string } } };
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.candidate.selected).toBe(true);
    expect(parsed.data?.candidate.fileName).toBe("keyframe-01-b.png");

    const record = parseMediaRecord(await import("node:fs/promises").then((fs) => fs.readFile(path.join(projectRoot, mediaRecordPath({ category: "keyframe", objectId: "镜头-002", purpose: "关键帧-01" })), "utf8")));
    expect(record).toBeDefined();
    expect(record?.currentSelection).toBe("keyframe-01-b.png");
    const selected = record?.candidates.filter((candidate) => candidate.selected) ?? [];
    expect(selected).toHaveLength(1);
    expect(selected[0]?.candidate).toBe(2);
    expect(record?.candidates.find((candidate) => candidate.candidate === 2)?.reviewStatus).toBe("accepted");
    expect(record?.candidates.find((candidate) => candidate.candidate === 2)?.sha256).toMatch(/^[a-f\d]{64}$/u);
    expect(record?.candidates.find((candidate) => candidate.candidate === 1)?.reviewStatus).toBe("unreviewed");
  });

  it("人工选定后镜头仍待审（视频未选）；人工选定视频后整镜转已审", async () => {
    let queue = await getQueue(handle);
    expect(shotOf(queue, "shot-002").reviewed).toBe(false);

    const videoSelect = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "video:shot-002/视频",
      version: 1,
      candidate: 1,
    });
    expect(videoSelect.status).toBe(200);
    queue = await getQueue(handle);
    expect(shotOf(queue, "shot-002").reviewed).toBe(true);
  });

  it("坏入参与越界：strict 拒绝 / 记录不存在 / 镜头不匹配 / 候选不存在 / 文件缺失；GET → 405", async () => {
    const strict = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "video:shot-002/视频",
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(strict.status).toBe(400);

    const notFound = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "keyframe:shot-002/关键帧-99",
      version: 1,
      candidate: 1,
    });
    expect(notFound.status).toBe(200);
    expect((notFound.body as { error?: { code?: string } }).error?.code).toBe("record-not-found");

    const mismatch = await postJson(handle, "/api/media/select", {
      shotId: "shot-001",
      identityKey: "video:shot-002/视频",
      version: 1,
      candidate: 1,
    });
    expect((mismatch.body as { error?: { code?: string } }).error?.code).toBe("identity-shot-mismatch");

    const missingCandidate = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "video:shot-002/视频",
      version: 9,
      candidate: 9,
    });
    expect((missingCandidate.body as { error?: { code?: string } }).error?.code).toBe("candidate-not-found");

    // 文件缺失：临时挪走视频文件后选定 → media-file-missing（无新媒体不定选用）。
    const videoAbs = path.join(projectRoot, mediaOutputDirectory({ category: "video", objectId: "镜头-002", purpose: "视频" }), "video-01-a.mp4");
    const backupAbs = `${videoAbs}.bak`;
    const { renameSync } = await import("node:fs");
    renameSync(videoAbs, backupAbs);
    const missingFile = await postJson(handle, "/api/media/select", {
      shotId: "shot-002",
      identityKey: "video:shot-002/视频",
      version: 1,
      candidate: 1,
    });
    expect((missingFile.body as { error?: { code?: string } }).error?.code).toBe("media-file-missing");
    renameSync(backupAbs, videoAbs);

    const wrongMethod = await fetch(`${handle.base}/api/media/select`, { headers: auth(handle) });
    expect(wrongMethod.status).toBe(405);
  });
});
