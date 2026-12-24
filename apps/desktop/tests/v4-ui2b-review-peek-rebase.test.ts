// UI-2B 后端核心链路测试：
// 1. GET /api/review/peek 原内容速览（doc/scene/shot/proposalId，高亮受影响字段与段落，脱敏零路径/编号泄露，防越界）
// 2. POST /api/proposals/:id/rebase 冲突按最新内容重算（非重叠变更自动重锚+version++，同段语义冲突保留原文并清晰提示）
// 3. POST /api/chat/cards/action 扩展卡片动作（分批 2 条调度、L3 部分确认、改写逐条忽略/全部采用、记忆条真实撤销）
// 全程纯本地模拟桩与临时夹具，零真实付费额度消耗。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { friendlyTargetDescriptor, rebaseProposal, sanitizeCreatorText } from "../src/service/project/review-peek-rebase.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const s of runningServers.splice(0)) await s.close();
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function seedFixtureShots(projectRoot: string): void {
  const shot1Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  const shot2Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
  mkdirSync(shot1Dir, { recursive: true });
  mkdirSync(shot2Dir, { recursive: true });

  writeFileSync(
    path.join(shot1Dir, "00_镜头-001.md"),
    ["# 镜头 001：雨夜推门", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", "- 主体气氛：潮湿霓虹", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shot1Dir, "分镜-01.md"),
    ["# 分镜-01", "", "## 一、本段画面与动作", "", "- 画面与动作：主角林昼推门望向雨夜街口。", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shot2Dir, "00_镜头-002.md"),
    ["# 镜头 002：热气特写", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：6秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shot2Dir, "分镜-01.md"),
    ["# 分镜-01", "", "## 一、本段画面与动作", "", "- 画面与动作：碗口白雾在冷空气里上升。", ""].join("\n"),
    "utf8",
  );
  const kernelPath = path.join(projectRoot, "01_概念策划", "故事内核.md");
  mkdirSync(path.dirname(kernelPath), { recursive: true });
  writeFileSync(
    kernelPath,
    ["# 故事内核", "", "- 一句话梗概：雨夜侦探在旧船票背面发现真相。", "- 视觉基调：暗房青蓝冷调与湿润霓虹", ""].join("\n"),
    "utf8",
  );
}

async function setupServerFixture(options?: {
  sessionDeps?: Parameters<typeof createProjectSession>[0];
}): Promise<{
  projectRoot: string;
  session: ProjectSession;
  base: string;
  token: string;
}> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "ui2b-peek-rebase-"));
  createdRoots.push(tempRoot);
  const projectRoot = await createProject({
    targetRoot: tempRoot,
    projectName: "ui2b-fixture",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  seedFixtureShots(projectRoot);
  await assembleContentTree(projectRoot, { skipBackup: true });

  const session = createProjectSession({
    ...options?.sessionDeps,
  });
  const config: AccessConfig = { token: `tok-${randomUUID().slice(0, 8)}`, allowedOrigins: [] };
  const server = createServer(createRequestHandler(config, session));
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
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
  const openJson = (await opened.json()) as { ok: boolean };
  expect(openJson.ok).toBe(true);
  return { projectRoot, session, base, token: config.token };
}

describe("UI-2B · GET /api/review/peek 与 POST /api/proposals/:id/rebase", () => {
  it("GET /api/review/peek 安全只读返回脱敏原文上下文、高亮受影响项，并拦截越界路径", async () => {
    const env = await setupServerFixture();
    const store = await createFileProposalStore(env.projectRoot);
    const shotRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const kernelRel = "01_概念策划/故事内核.md";
    const shotDisk = readFileSync(path.join(env.projectRoot, shotRel), "utf8");
    const kernelDisk = readFileSync(path.join(env.projectRoot, kernelRel), "utf8");

    const proposal = await store.save({
      origin: { userMessage: "改短镜头 1 并调整视觉基调", agentRestatement: "修改第 1 镜时长和核心视觉基调" },
      targets: [
        {
          relPath: shotRel,
          anchor: { oldText: "- 目标时长：10秒" },
          newText: "- 目标时长：6秒",
          reason: "节奏紧凑",
          baselineSha256: sha256(shotDisk),
        },
        {
          relPath: kernelRel,
          anchor: { oldText: "- 视觉基调：暗房青蓝冷调与湿润霓虹" },
          newText: "- 视觉基调：高反差暗房青蓝冷调",
          reason: "强化质感",
          baselineSha256: sha256(kernelDisk),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["改短节奏"], newGoal: "紧凑开场节奏", candidateKeeps: [], conflicts: [] },
    });

    const headers = { authorization: `Bearer ${env.token}` };

    // 1) 查 doc:core
    const coreRes = await fetch(`${env.base}/api/review/peek?target=doc:core&proposalId=${proposal.id}`, { headers });
    expect(coreRes.status).toBe(200);
    const coreBody = (await coreRes.json()) as { ok: true; data: Record<string, unknown> };
    expect(coreBody.ok).toBe(true);
    const serializedCore = JSON.stringify(coreBody.data);
    expect(serializedCore).toContain("视觉基调");
    expect(serializedCore).not.toContain(env.projectRoot);
    expect(serializedCore).not.toContain(".proposal.json");
    expect(serializedCore).not.toMatch(/\bprop-\d{8}-\d{4}\b/u);

    // 2) 查 scene:scn-001，验证下属镜头 shot-001 被标为 touched
    const sceneRes = await fetch(`${env.base}/api/review/peek?target=scene:scn-001&proposalId=${proposal.id}`, { headers });
    const sceneJson = (await sceneRes.json()) as {
      ok: true;
      data: { sections: Array<{ kind: string; items?: Array<{ targetKey: string; touched?: boolean }> }> };
    };
    expect(sceneJson.ok).toBe(true);
    const shotsSec = sceneJson.data.sections.find((s) => s.kind === "shots");
    const touchedShot = shotsSec?.items?.find((it) => it.targetKey === "shot:shot-001");
    expect(touchedShot?.touched).toBe(true);

    // 3) 查 shot:shot-001，验证高亮字段与相关跳转
    const shotRes = await fetch(`${env.base}/api/review/peek?target=shot:shot-001&proposalId=${proposal.id}`, { headers });
    const shotJson = (await shotRes.json()) as {
      ok: true;
      data: {
        title: string;
        sections: Array<{ kind: string; rows?: Array<{ label: string; touched?: boolean }> }>;
        relatedTargets: Array<{ targetKey: string }>;
      };
    };
    expect(shotJson.ok).toBe(true);
    expect(shotJson.data.title).toContain("雨夜推门");
    const kvSec = shotJson.data.sections.find((s) => s.kind === "kv");
    expect(kvSec?.rows?.some((r) => r.label === "目标时长" && r.touched === true)).toBe(true);
    expect(shotJson.data.relatedTargets.some((r) => r.targetKey.startsWith("scene:"))).toBe(true);

    // 4) 安全防越界、敏感目录(.cranefilm/.git/.env/*.key/*.pem)、目录链接防逃逸 & 24-hex/sta/ang/sty 脱敏
    const badRes = await fetch(`${env.base}/api/review/peek?target=../../secret.txt`, { headers });
    const badJson = (await badRes.json()) as { ok: false; error: { code: string } };
    expect(badJson.ok).toBe(false);
    expect(badJson.error.code).toBe("invalid-target");

    writeFileSync(path.join(env.projectRoot, ".env"), "SECRET_KEY=top-secret", "utf8");
    writeFileSync(path.join(env.projectRoot, "private.pem"), "PEM-DATA", "utf8");
    mkdirSync(path.join(env.projectRoot, ".git"), { recursive: true });
    writeFileSync(path.join(env.projectRoot, ".git", "config"), "[core]", "utf8");
    for (const blockedTarget of [
      "rel:.cranefilm/config.json",
      "rel:.git/config",
      "rel:.env",
      "rel:private.pem",
      "rel:node_modules/pkg/index.js",
    ]) {
      const blockedRes = await fetch(`${env.base}/api/review/peek?target=${encodeURIComponent(blockedTarget)}`, { headers });
      const blockedJson = (await blockedRes.json()) as { ok: false; error: { code: string } };
      expect(blockedJson.ok, `${blockedTarget} 必须拦截`).toBe(false);
      expect(blockedJson.error.code).toBe("invalid-target");
    }

    const outsideDir = mkdtempSync(path.join(tmpdir(), "ui2b-outside-"));
    createdRoots.push(outsideDir);
    writeFileSync(path.join(outsideDir, "leak.md"), "机密外泄内容", "utf8");
    symlinkSync(outsideDir, path.join(env.projectRoot, "outside-link"), "junction");
    const linkRes = await fetch(`${env.base}/api/review/peek?target=${encodeURIComponent("rel:outside-link/leak.md")}`, { headers });
    const linkJson = (await linkRes.json()) as { ok: false; error: { code: string } };
    expect(linkJson.ok).toBe(false);
    expect(linkJson.error.code).toBe("invalid-target");

    const rawIdsDoc = path.join(env.projectRoot, "01_概念策划", "剧本正文.md");
    writeFileSync(
      rawIdsDoc,
      "- 关联角色：chr-507f1f77bcf86cd799439011 与 sta-002 和 ang-003 及 sty-004\n",
      "utf8",
    );
    const scriptPeek = await fetch(`${env.base}/api/review/peek?target=doc:script`, { headers });
    const scriptJson = (await scriptPeek.json()) as { ok: true; data: Record<string, unknown> };
    expect(scriptJson.ok).toBe(true);
    const scriptStr = JSON.stringify(scriptJson.data);
    expect(scriptStr).not.toMatch(/\b(?:chr|sta|ang|sty)-[0-9a-f]{24}|\b(?:sta|ang|sty)-\d+/iu);
  });

  it("POST /api/proposals/:id/rebase：非重叠修改自动重锚并可成功落盘；同段语义冲突保留磁盘原文并明示", async () => {
    const env = await setupServerFixture();
    const store = await createFileProposalStore(env.projectRoot);
    const shotRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const shotAbs = path.join(env.projectRoot, shotRel);
    const initialDisk = readFileSync(shotAbs, "utf8");

    // 提案 A：把「- 目标时长：10秒」改为「- 目标时长：6秒」
    const propClean = await store.save({
      origin: { userMessage: "改成 6 秒", agentRestatement: "调整镜头 1 时长" },
      targets: [
        {
          relPath: shotRel,
          anchor: { oldText: "- 目标时长：10秒" },
          newText: "- 目标时长：6秒",
          reason: "更紧凑",
          baselineSha256: sha256(initialDisk),
        },
      ],
      requirements: { original: ["改6秒"], newGoal: "改第1镜为6秒", candidateKeeps: [], conflicts: [] },
    });

    // 外部非重叠编辑：只改了末尾气氛描述，未碰「- 目标时长：10秒」
    writeFileSync(shotAbs, initialDisk.replace("- 主体气氛：潮湿霓虹", "- 主体气氛：暴雨雷鸣霓虹"), "utf8");

    // 此时直接 confirm+apply 会因为 baselineSha256 漂移而 conflict
    const detailPre = await env.session.proposalDetail(propClean.id);
    expect(detailPre.ok).toBe(true);
    if (detailPre.ok) {
      const cPre = await env.session.confirmProposal(propClean.id, {
        version: detailPre.data.record.version,
        changeIds: detailPre.data.changes.map((c) => c.changeId),
      });
      expect(cPre.ok).toBe(true);
      const aPre = await env.session.applyProposal(
        propClean.id,
        cPre.ok && cPre.data.selectionToken ? { version: cPre.data.version, selectionToken: cPre.data.selectionToken } : undefined,
      );
      expect(aPre.ok).toBe(false);
    }

    // 调 rebase 自动重算基线
    const rebaseRes = await fetch(`${env.base}/api/proposals/${propClean.id}/rebase`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(rebaseRes.status).toBe(200);
    const rebaseJson = (await rebaseRes.json()) as {
      ok: true;
      data: { version: number; rebasedStatus: string; resolvedCount: number; conflictCount: number };
    };
    expect(rebaseJson.ok).toBe(true);
    expect(rebaseJson.data.rebasedStatus).toBe("clean");
    expect(rebaseJson.data.version).toBe(2);
    expect(rebaseJson.data.resolvedCount).toBe(1);
    expect(existsSync(path.join(env.projectRoot, ".cranefilm", "proposals", "pending", propClean.id, "versions", "v1.proposal.json"))).toBe(true);

    // 重算后再次 confirm+apply 成功写入，且保留外部对主体气氛的修改！
    const detPost = await env.session.proposalDetail(propClean.id);
    expect(detPost.ok).toBe(true);
    if (detPost.ok) {
      const cRes = await env.session.confirmProposal(propClean.id, {
        version: detPost.data.record.version,
        changeIds: detPost.data.changes.map((c) => c.changeId),
      });
      expect(cRes.ok).toBe(true);
      const aRes = await env.session.applyProposal(
        propClean.id,
        cRes.ok && cRes.data.selectionToken ? { version: cRes.data.version, selectionToken: cRes.data.selectionToken } : undefined,
      );
      expect(aRes.ok).toBe(true);
    }
    const finalShot = readFileSync(shotAbs, "utf8");
    expect(finalShot).toContain("- 目标时长：6秒");
    expect(finalShot).toContain("- 主体气氛：暴雨雷鸣霓虹");

    // 场景 B：同段真实语义冲突（磁盘上把同一行「6秒」改为「12秒」，再对基于旧「6秒」->「4秒」的提案做 rebase）
    const propConflict = await store.save({
      origin: { userMessage: "改4秒", agentRestatement: "改镜头时长为4秒" },
      targets: [
        {
          relPath: shotRel,
          anchor: { oldText: "- 目标时长：6秒" },
          newText: "- 目标时长：4秒",
          reason: "极限紧凑",
          baselineSha256: sha256(finalShot),
        },
      ],
      requirements: { original: ["改4秒"], newGoal: "改第1镜为4秒", candidateKeeps: [], conflicts: [] },
    });
    writeFileSync(shotAbs, finalShot.replace("- 目标时长：6秒", "- 目标时长：12秒"), "utf8");

    const conflictRebaseRes = await fetch(`${env.base}/api/proposals/${propConflict.id}/rebase`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const conflictRebaseJson = (await conflictRebaseRes.json()) as {
      ok: true;
      data: { rebasedStatus: string; conflictCount: number; targets: Array<{ status: string; reason: string }> };
    };
    expect(conflictRebaseJson.ok).toBe(true);
    expect(conflictRebaseJson.data.rebasedStatus).toBe("manual-review-required");
    expect(conflictRebaseJson.data.conflictCount).toBe(1);
    expect(conflictRebaseJson.data.targets[0]?.status).toBe("manual-conflict");
    expect(readFileSync(shotAbs, "utf8")).toContain("- 目标时长：12秒");
  });


  it("CRLF 换行 rebase 保持原有换行符且刷新 edits 可直接 confirm+apply", async () => {
    const env = await setupServerFixture();
    const store = await createFileProposalStore(env.projectRoot);
    const scriptRel = "01_概念策划/剧本正文.md";
    const scriptAbs = path.join(env.projectRoot, scriptRel);
    const initialCrlf = "第一幕\r\n第二句旧内容\r\n第三句旧行\r\n第四句尾巴\r\n";
    writeFileSync(scriptAbs, initialCrlf, "utf8");

    const proposal = await store.save({
      origin: { userMessage: "改剧本第二三句", agentRestatement: "将第二三句改为新内容" },
      targets: [
        {
          relPath: scriptRel,
          anchor: { oldText: "第一幕\r\n第二句旧内容\r\n第三句旧行\r\n第四句尾巴" },
          edits: [{ oldText: "第二句旧内容\r\n第三句旧行", newText: "第二句新内容\r\n第三句新行" }],
          newText: "第一幕\r\n第二句新内容\r\n第三句新行\r\n第四句尾巴",
          reason: "对白更精炼",
          baselineSha256: sha256(initialCrlf),
        },
      ],
      requirements: { original: ["改第二三句"], newGoal: "精炼剧本对白", candidateKeeps: [], conflicts: [] },
    });

    const externalCrlf = "第一幕外改\r\n第二句旧内容\r\n第三句旧行\r\n第四句尾巴\r\n";
    writeFileSync(scriptAbs, externalCrlf, "utf8");

    const rebaseRes = await fetch(`${env.base}/api/proposals/${proposal.id}/rebase`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const rebaseJson = (await rebaseRes.json()) as { ok: true; data: { rebasedStatus: string; version: number } };
    expect(rebaseJson.ok).toBe(true);
    expect(rebaseJson.data.rebasedStatus).toBe("clean");

    const rebasedRec = await store.get(proposal.id);
    expect(rebasedRec?.targets[0]?.anchor.oldText).toContain("\r\n");
    expect(rebasedRec?.targets[0]?.newText).toContain("\r\n");
    expect(rebasedRec?.targets[0]?.edits?.[0]?.oldText).toBe("第二句旧内容\r\n第三句旧行");

    const confirm = await env.session.confirmProposal(proposal.id, [scriptRel]);
    expect(confirm.ok).toBe(true);
    const apply = await env.session.applyProposal(proposal.id);
    expect(apply.ok).toBe(true);
    expect(readFileSync(scriptAbs, "utf8")).toBe("第一幕外改\r\n第二句新内容\r\n第三句新行\r\n第四句尾巴\r\n");
  });

  it("创作者脱敏（overviewName / displayName / targetDuration / 24-hex / strategyFailReason）", async () => {
    const env = await setupServerFixture();
    const leadingNlScriptRel = "01_概念策划/剧本正文.md";
    writeFileSync(path.join(env.projectRoot, leadingNlScriptRel), "\n旧开场\n第二行动作\n", "utf8");

    // 创作者脱敏（overviewName / displayName / targetDuration / 24-hex / strategyFailReason）
    const origSnap = env.session.dataSource!.snapshot;
    const dirtyShot = origSnap.shots[0]!;
    const dirtyScene = origSnap.scenes[0]!;
    Object.assign(dirtyScene, { overviewName: "雨巷 scn-002 65f1a2b3c4d5e6f7a8b9c0d1" });
    Object.assign(dirtyShot, { displayName: "开场 chr-001 rev-v2", targetDuration: "6秒 rev-9" });
    const peekShotRes = await fetch(`${env.base}/api/review/peek?target=${encodeURIComponent(`shot:${dirtyShot.shotId}`)}`, {
      headers: { authorization: `Bearer ${env.token}` },
    });
    const peekShotJson = (await peekShotRes.json()) as { ok: true; data: { title: string; sections: Array<{ rows?: Array<{ value: string }> }>; relatedTargets: Array<{ label: string }> } };
    expect(peekShotJson.ok).toBe(true);
    const peekBlob = JSON.stringify(peekShotJson.data);
    expect(peekBlob).not.toMatch(/chr-001|scn-002|rev-v2|rev-9|65f1a2b3c4d5e6f7a8b9c0d1/);
    expect(sanitizeCreatorText("片段 65f1a2b3c4d5e6f7a8b9c0d1")).toBe("片段 参考项");

    const store = createFileProposalStore(env.projectRoot);
    const conflictProp = await store.save({
      origin: { userMessage: "改台词", agentRestatement: "改台词" },
      targets: [
        {
          relPath: leadingNlScriptRel,
          anchor: { oldText: "不存在的锚点" },
          newText: "新台词",
          reason: "改台词",
          baselineSha256: "b".repeat(64),
        },
      ],
      requirements: { original: ["改台词"], newGoal: "改台词", candidateKeeps: [], conflicts: [] },
    });
    const stratRebase = await rebaseProposal(env.session, conflictProp.id, {
      customStrategy: async () => ({ ok: false, reason: "策略冲突 chr-001 rev-3 无法重锚" }),
    });
    expect(stratRebase.ok).toBe(true);
    if (stratRebase.ok) {
      expect(stratRebase.data.targets[0]?.reason).not.toContain("chr-001");
      expect(stratRebase.data.targets[0]?.reason).not.toContain("rev-3");
    }
  });

  it("D64 契约：friendlyTargetDescriptor 与 doc:characters/doc:scenes/entity: 多文件聚合速览", async () => {
    const env = await setupServerFixture();
    const char1Dir = path.join(env.projectRoot, "02_世界设定", "角色", "林昼");
    const char2Dir = path.join(env.projectRoot, "02_世界设定", "角色", "老陈");
    const scene1Dir = path.join(env.projectRoot, "02_世界设定", "场景", "旧站台");
    mkdirSync(char1Dir, { recursive: true });
    mkdirSync(char2Dir, { recursive: true });
    mkdirSync(scene1Dir, { recursive: true });
    writeFileSync(
      path.join(char1Dir, "00_林昼.md"),
      "# 林昼\n\n- 身份：雨夜侦探\n- 造型：深灰风衣\n",
      "utf8",
    );
    writeFileSync(
      path.join(char2Dir, "00_老陈.md"),
      "# 老陈\n\n- 身份：旧船票摊主\n- 特征：花白络腮胡\n",
      "utf8",
    );
    writeFileSync(
      path.join(scene1Dir, "00_旧站台.md"),
      "# 旧站台\n\n- 氛围：湿冷霓虹倒影\n",
      "utf8",
    );
    writeFileSync(
      path.join(env.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段画面与动作",
        "",
        "- 画面与动作：主角林昼推门望向雨夜街口。",
        "",
        "## 二、本段关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：林昼推门停顿。",
        "",
        "```text",
        "Close-up shot: detective opening door in neon rain.",
        "```",
        "",
        "## 三、视频提示词",
        "",
        "```text",
        "镜头1：林昼推门望向雨夜街口，无配乐，无字幕。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
    await assembleContentTree(env.projectRoot, { force: true, skipBackup: true });
    await env.session.refreshProject();

    const snap = env.session.dataSource!.snapshot;
    expect(friendlyTargetDescriptor("02_世界设定/00_设定总表.md", snap).targetKey).toBe("rel:02_世界设定/00_设定总表.md");
    expect(friendlyTargetDescriptor("02_世界设定/角色/林昼/00_林昼.md", snap).targetKey).toBe("entity:林昼");
    expect(friendlyTargetDescriptor("04_关键帧生成/场-001/镜头组-001/镜头-001/关键帧-01.png", snap).targetKey).toBe("shot:shot-001");
    expect(friendlyTargetDescriptor("05_视频生成/场-001/镜头组-001/镜头-002/视频.mp4", snap).targetKey).toBe("shot:shot-002");

    const shot1 = snap.shots.find((s) => s.shotId === "shot-001")!;
    expect(shot1.imagePromptFiles.length).toBeGreaterThan(0);
    expect(friendlyTargetDescriptor(shot1.imagePromptFiles[0]!, snap).targetKey).toBe("shot:shot-001");
    expect(shot1.videoPromptFile).not.toBeNull();
    expect(friendlyTargetDescriptor(shot1.videoPromptFile!, snap).targetKey).toBe("shot:shot-001");

    const headers = { authorization: `Bearer ${env.token}` };
    const charsRes = await fetch(`${env.base}/api/review/peek?target=doc:characters`, { headers });
    const charsJson = (await charsRes.json()) as { ok: true; data: { exists: boolean; sections: Array<{ title?: string }> } };
    expect(charsJson.ok).toBe(true);
    expect(charsJson.data.exists).toBe(true);
    const charsBlob = JSON.stringify(charsJson.data);
    expect(charsBlob).toContain("雨夜侦探");
    expect(charsBlob).toContain("旧船票摊主");

    const scenesRes = await fetch(`${env.base}/api/review/peek?target=doc:scenes`, { headers });
    const scenesJson = (await scenesRes.json()) as { ok: true; data: { exists: boolean } };
    expect(scenesJson.ok).toBe(true);
    expect(scenesJson.data.exists).toBe(true);
    expect(JSON.stringify(scenesJson.data)).toContain("湿冷霓虹倒影");

    const entityRes = await fetch(`${env.base}/api/review/peek?target=${encodeURIComponent("entity:林昼")}`, { headers });
    const entityJson = (await entityRes.json()) as { ok: true; data: { exists: boolean; title: string } };
    expect(entityJson.ok).toBe(true);
    expect(entityJson.data.exists).toBe(true);
    expect(entityJson.data.title).toContain("林昼");
    expect(JSON.stringify(entityJson.data)).toContain("深灰风衣");
  });
});
