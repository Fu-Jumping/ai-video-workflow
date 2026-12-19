// Step 2 设定素材链专项（真实临时项目 + 替身，零额度）：
// 基底按人物 ID 共用、状态/角度按各自 ID 独立；缺基底拦截；替身任务第一输入与 {{Image 1}} 一致；MJ 固定四张显式选用。
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  describeMediaFile,
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaBatchRecord,
  parseMediaRecord,
  readMediaRecord,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { settingMediaIdentity } from "ai-video-workflow/lib/setting-media";
import { createProject } from "ai-video-workflow/lib/init";
import {
  buildSettingGenerationPlan,
  commitSettingGenerationStub,
  selectSettingStubCandidate,
} from "../src/service/project/setting-media.js";
import { verifyProject } from "ai-video-workflow/lib/verify";

// 1x1 透明 PNG；只作为“已下载的基底文件”证据，不来自任何平台调用。
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");

const CHARACTER = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const STATE = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
const ANGLE = "ang-aaaaaaaaaaaaaaaaaaaaaaaa";
const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

let projectRoot = "";
let base = "";
let token = "";

beforeAll(async () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "avw-setting-media-"));
  createdRoots.push(sandbox);
  projectRoot = path.join(sandbox, "设定素材项目");
  await createProject({ targetRoot: sandbox, projectName: "设定素材项目", pack: "official-ai-video", ide: "codex", imagePlatform: "openai", videoPlatform: "seedance" });

  const identity = settingMediaIdentity("foundation", CHARACTER)!;
  const dir = path.join(projectRoot, mediaOutputDirectory(identity));
  mkdirSync(dir, { recursive: true });
  const fileName = "甲_v001_c01.png";
  writeFileSync(path.join(dir, fileName), PNG);
  const described = (await describeMediaFile(path.join(dir, fileName)))!;
  const record: MediaRecord = {
    identity,
    displayName: "甲",
    source: "generated",
    candidates: [{ version: 1, candidate: 1, fileName, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true, bytes: described.bytes, sha256: described.sha256 }],
    currentSelection: fileName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await writeMediaRecord(projectRoot, record);

  const session = createProjectSession();
  const config: AccessConfig = { token: "token-setting-media", allowedOrigins: [] };
  token = config.token;
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  running.push({
    server,
    close: () => new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  });
  base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
});

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) rmSync(createdRoots.pop() as string, { recursive: true, force: true });
});

function headers(): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function post(pathName: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${pathName}`, { method: "POST", headers: headers(), body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function get(pathName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${pathName}`, { headers: headers() });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("Step 2 设定素材链", () => {
  it("缺基底时拦截状态生成，基底按人物 ID 共用", async () => {
    const missing = await get(`/api/project/setting-media?kind=state&stableId=${STATE}&baseStableId=chr-bbbbbbbbbbbbbbbbbbbbbbbb`);
    expect(missing.body.ok).toBe(true);
    expect((missing.body.data as { blocker: string }).blocker).toContain("缺少基底选用版本");
    const blockedPlan = await buildSettingGenerationPlan(projectRoot, {
      kind: "state", stableId: STATE, baseStableId: "chr-bbbbbbbbbbbbbbbbbbbbbbbb",
      model: "lib-prism", prompt: "{{Image 1}}", params: {},
    });
    expect(blockedPlan.ok).toBe(false);
    if (!blockedPlan.ok) expect(blockedPlan.code).toBe("missing-base");

    const chain = (await get(`/api/project/setting-media?kind=state&stableId=${STATE}&baseStableId=${CHARACTER}`)).body.data as { baseIdentityKey: string; base: { version: number; candidate: number; fileName: string } };
    expect(chain.baseIdentityKey).toBe(`character:${CHARACTER}/foundation`);
    expect(chain.base).toMatchObject({ version: 1, candidate: 1, fileName: "甲_v001_c01.png" });
  });

  it("替身计划把精确基底版本放第一输入，并保留 {{Image 1}}；标签提示词被拒绝", async () => {
    const request = {
      kind: "state" as const, stableId: STATE, baseStableId: CHARACTER,
      model: "lib-prism", prompt: "在 {{Image 1}} 的角色形态上补充工作场景。", params: { ratio: "16:9" },
    };
    const planned = await buildSettingGenerationPlan(projectRoot, request);
    expect(planned.ok).toBe(true);
    if (planned.ok) {
      expect(planned.references[0]).toMatchObject({ order: 1, fileName: "甲_v001_c01.png" });
      expect(planned.references[0]!.purpose).toContain("v001c01");
      expect(planned.prompt).toContain("{{Image 1}}");
      expect(planned.expectedCount).toBe(1);
    }

    const labelled = await buildSettingGenerationPlan(projectRoot, { ...request, prompt: "人物基底图：{{Image 1}}" });
    expect(labelled.ok).toBe(false);
    if (!labelled.ok) expect(labelled.code).toBe("invalid-prompt");
  });

  it("状态图按状态 ID、角度图按角度 ID 独立登记；Midjourney 固定四张且必须显式选用", async () => {
    const mjPlan = await buildSettingGenerationPlan(projectRoot, {
      kind: "state", stableId: STATE, baseStableId: CHARACTER, model: "mj-v8.2", prompt: "沿用 {{Image 1}} 的人物，生成四种工作姿态。", params: { ratio: "16:9" },
    });
    expect(mjPlan.ok).toBe(true);
    if (!mjPlan.ok) return;
    const submitted = await commitSettingGenerationStub(projectRoot, mjPlan);
    expect("candidates" in submitted).toBe(true);
    if (!("candidates" in submitted)) return;
    const stub = submitted;
    expect(stub.candidates).toHaveLength(4);
    expect(stub.candidates.every((candidate) => candidate.selected === false)).toBe(true);

    const batchFile = path.join(projectRoot, "素材记录", "生成批次", `${STATE}_state_v${String(stub.version).padStart(3, "0")}.md`);
    const batchRaw = readFileSync(batchFile, "utf8");
    const batch = parseMediaBatchRecord(batchRaw)!;
    expect(batch.references[0]).toMatchObject({ order: 1, fileName: "甲_v001_c01.png" });
    expect(batchRaw).toContain("{{Image 1}}");
    expect(batch.candidates).toHaveLength(4);

    const record = (await readMediaRecord(projectRoot, settingMediaIdentity("state", STATE)!))!;
    expect(record.currentSelection).toBeUndefined();

    // B2-B 铁律：无真实文件落地时禁止直接 select 替身候选
    const missingPicked = await selectSettingStubCandidate(projectRoot, { identityKey: `character:${STATE}/state`, version: stub.version, candidate: 3 });
    expect(missingPicked).toMatchObject({ ok: false, code: "media-file-missing" });

    // 落地真实 PNG 文件后再选定，允许选定并标 readable: true
    const cand3 = record.candidates.find((c) => c.candidate === 3)!;
    const stateDir = path.join(projectRoot, mediaOutputDirectory(settingMediaIdentity("state", STATE)!));
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, cand3.fileName), PNG);

    const picked = await selectSettingStubCandidate(projectRoot, { identityKey: `character:${STATE}/state`, version: stub.version, candidate: 3 });
    expect("selected" in picked && picked.selected?.readable).toBe(true);
    if ("currentSelection" in picked) {
      expect(picked.currentSelection).toContain("c03");
    }
    const after = (await readMediaRecord(projectRoot, settingMediaIdentity("state", STATE)!))!;
    expect(after.candidates.filter((candidate) => candidate.selected)).toHaveLength(1);

    const anglePlan = await buildSettingGenerationPlan(projectRoot, {
      kind: "angle", stableId: ANGLE, baseStableId: CHARACTER, model: "lib-prism", prompt: "以 {{Image 1}} 为基底生成角度图。", params: { ratio: "16:9" },
    });
    expect(anglePlan.ok).toBe(true);
    if (!anglePlan.ok) return;
    const angleSubmitted = await commitSettingGenerationStub(projectRoot, anglePlan);
    expect("candidates" in angleSubmitted).toBe(true);
    const angleRecord = await readMediaRecord(projectRoot, settingMediaIdentity("angle", ANGLE)!);
    expect(angleRecord).toBeDefined();
    expect(mediaRecordPath(settingMediaIdentity("angle", ANGLE)!)).toContain(`${ANGLE}_angle.md`);
    expect((await readMediaRecord(projectRoot, settingMediaIdentity("state", STATE)!))!.candidates.length).toBe(4);
  });

  it("角度图不套人物基底；选用状态按真实文件可读性如实返回", async () => {
    const angleChain = (await get(`/api/project/setting-media?kind=angle&stableId=${ANGLE}`)).body.data as { baseIdentityKey: string | null; base: unknown; blocker: string | null; own: { selected: { readable: boolean; fileName: string } | null } | null };
    expect(angleChain.baseIdentityKey).toBeNull();
    expect(angleChain.base).toBeNull();
    expect(angleChain.blocker).toBeNull();

    const foundation = (await get(`/api/project/setting-media?kind=foundation&stableId=${CHARACTER}`)).body.data as { own: { selected: { readable: boolean; fileName: string } | null } };
    expect(foundation.own.selected).toMatchObject({ fileName: "甲_v001_c01.png", readable: true });

    const stateReadable = (await get(`/api/project/setting-media?kind=state&stableId=${STATE}&baseStableId=${CHARACTER}`)).body.data as { own: { selected: { readable: boolean; fileName: string; absolutePath: string } | null } };
    expect(stateReadable.own?.selected?.readable).toBe(true);

    // 真实文件从磁盘移走后，可读性必须如实返回 false
    const movedPath = path.join(projectRoot, "..", "removed-setting.png");
    if (stateReadable.own?.selected?.absolutePath) {
      renameSync(stateReadable.own.selected.absolutePath, movedPath);
      expect(existsSync(stateReadable.own.selected.absolutePath)).toBe(false);
    }
    const stateMissing = (await get(`/api/project/setting-media?kind=state&stableId=${STATE}&baseStableId=${CHARACTER}`)).body.data as { own: { selected: { readable: boolean } | null } };
    expect(stateMissing.own?.selected?.readable).toBe(false);
    // 恢复文件以便后续全量 verifyProject 校验素材记录完整性
    if (stateReadable.own?.selected?.absolutePath) {
      renameSync(movedPath, stateReadable.own.selected.absolutePath);
    }
  });

  it("非法模型参数与未知目标明确失败；写盘后 verify 无素材记录错误", async () => {
    const invalid = await buildSettingGenerationPlan(projectRoot, {
      kind: "state", stableId: STATE, baseStableId: CHARACTER, model: "no-such-model", prompt: "{{Image 1}}", params: { ratio: "16:9" },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.code).toBe("unknown-model");

    const badParam = await buildSettingGenerationPlan(projectRoot, {
      kind: "state", stableId: STATE, baseStableId: CHARACTER, model: "lib-prism", prompt: "{{Image 1}}", params: { ratio: "99:1" },
    });
    expect(badParam.ok).toBe(false);
    if (!badParam.ok) expect(badParam.code).toBe("invalid-model-settings");

    const verification = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verification.issues.filter((issue) => issue.code.startsWith("media-record") || issue.code.startsWith("invalid-media"))).toEqual([]);
    void post;
  });
});
