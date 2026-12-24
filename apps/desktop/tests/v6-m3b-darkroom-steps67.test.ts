// V6-M3B 服务端与 API 集成测试：
// 1. project.config.yaml workflow.rough_cut.enabled（默认 false）与 .cranefilm/sequence.json 切换零丢失；
// 2. Step 6 GET /api/delivery/edl-checklist 与 POST /api/delivery/edl-checklist/toggle（落盘 .cranefilm/edl-checklist.json，不改 06_执行计划 Markdown）；
// 3. Darkroom POST /api/media/ingest（含 .cranefilm 路径拦截）、POST /api/media/variants/toggle、POST /api/media/defects 与 picking-queue 联动；
// 4. Step 7 POST /api/publish/cover/upload 零额度本地封面导入。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

const TOKEN = "v6-m3b-service-token";
const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];

async function startFixtureApi(name: string) {
  const fixture = await createHealthCheckFixture(name);
  fixtures.push(fixture);
  const session = createProjectSession({ env: {} });
  const access: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  const server = createServer(createRequestHandler(access, session) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${port}`;

  async function api<T = unknown>(method: "GET" | "PUT" | "POST", route: string, body?: unknown) {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  }

  const opened = await api("POST", "/api/project/open", { path: fixture.projectRoot });
  expect(opened.json.ok).toBe(true);
  return { fixture, session, api };
}

beforeAll(() => {
  // Placeholder hook for symmetry with afterAll.
});

afterAll(async () => {
  for (const srv of servers.reverse()) {
    await new Promise<void>((resolve) => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  }
  for (const fx of fixtures.reverse()) {
    fx.cleanup();
  }
});

describe("V6-M3B 服务端契约：rough_cut 开关、EDL 清单、多视角/瑕疵/入库、本地封面", () => {
  it("roughCutEnabled 默认 false，切换保存并保持 .cranefilm/sequence.json 完好；EDL 清单勾选落盘 .cranefilm/edl-checklist.json", async () => {
    const { fixture, api } = await startFixtureApi("v6-m3b-step6");

    // 写入含后期剪辑标记的镜头文档与 06_执行计划/03_剪映后期剪辑清单.md
    const shotPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md");
    const origShot = readFileSync(shotPath, "utf8");
    writeFileSync(
      shotPath,
      `${origShot}\n## 六、共同要求\n\n- 镜头-001 结尾做 0.5 秒黑场渐亮过渡，画面左下角加素白日期小字「正月初一」。\n`,
      "utf8",
    );
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });

    const edlDocAbs = path.join(fixture.projectRoot, "06_执行计划", "03_剪映后期剪辑清单.md");
    mkdirSync(path.dirname(edlDocAbs), { recursive: true });
    writeFileSync(edlDocAbs, "# 剪映后期剪辑清单（EDL）\n\n- [ ] 手工测试保留\n", "utf8");
    const edlDocBefore = readFileSync(edlDocAbs, "utf8");

    // 写入一条顺序表记录，验证切换 roughCutEnabled 时绝不损坏或丢失
    const putSeq = await api("PUT", "/api/sequence", {
      schemaVersion: 2,
      usages: [{ usageId: "u-keep-1", shotId: "shot-001", storyboardIds: [], clipType: "placeholder_still" }],
      subtitles: [],
    });
    expect(putSeq.json.ok).toBe(true);
    const seqJsonBefore = readFileSync(path.join(fixture.projectRoot, ".cranefilm", "sequence.json"), "utf8");

    // 默认读取 project config：roughCutEnabled === false
    const cfgDefault = await api<{ roughCutEnabled: boolean }>("GET", "/api/project/config");
    expect(cfgDefault.json.ok).toBe(true);
    expect(cfgDefault.json.data?.roughCutEnabled).toBe(false);

    // GET /api/delivery/edl-checklist 零写入读取
    const checklistPath = path.join(fixture.projectRoot, ".cranefilm", "edl-checklist.json");
    expect(existsSync(checklistPath)).toBe(false);
    const edl1 = await api<{
      roughCutEnabled: boolean;
      totalCount: number;
      checkedCount: number;
      items: Array<{ id: string; category: string; description: string; checked: boolean }>;
    }>("GET", "/api/delivery/edl-checklist");
    expect(edl1.status).toBe(200);
    expect(edl1.json.ok).toBe(true);
    expect(edl1.json.data?.roughCutEnabled).toBe(false);
    expect(edl1.json.data?.totalCount).toBeGreaterThanOrEqual(1);
    expect(existsSync(checklistPath)).toBe(false);

    // 勾选第一条并验证落盘到 .cranefilm/edl-checklist.json，不改动 06_执行计划/03_剪映后期剪辑清单.md
    const firstItem = edl1.json.data!.items[0]!;
    const toggled = await api<{ itemId: string; checked: boolean }>("POST", "/api/delivery/edl-checklist/toggle", {
      itemId: firstItem.id,
      checked: true,
    });
    expect(toggled.json.ok).toBe(true);
    expect(toggled.json.data?.checked).toBe(true);
    expect(existsSync(checklistPath)).toBe(true);
    expect(readFileSync(edlDocAbs, "utf8")).toBe(edlDocBefore);

    const edl2 = await api<{ checkedCount: number; items: Array<{ id: string; checked: boolean }> }>(
      "GET",
      "/api/delivery/edl-checklist",
    );
    expect(edl2.json.data?.checkedCount).toBe(1);
    expect(edl2.json.data?.items.find((i) => i.id === firstItem.id)?.checked).toBe(true);

    // 开启并再关闭 roughCutEnabled：写入 project.config.yaml 且 .cranefilm/sequence.json 完全不变
    const onRes = await api<{ roughCutEnabled: boolean }>("PUT", "/api/project/config", { roughCutEnabled: true });
    expect(onRes.json.ok).toBe(true);
    expect(onRes.json.data?.roughCutEnabled).toBe(true);
    expect((await readProjectConfig(fixture.projectRoot)).config?.workflow.rough_cut?.enabled).toBe(true);

    const offRes = await api<{ roughCutEnabled: boolean }>("PUT", "/api/project/config", { roughCutEnabled: false });
    expect(offRes.json.data?.roughCutEnabled).toBe(false);
    expect(readFileSync(path.join(fixture.projectRoot, ".cranefilm", "sequence.json"), "utf8")).toBe(seqJsonBefore);
  });

  it("暗房批量收编入库、active_variants[] 多视角开关、known_defects[] 瑕疵编辑与 Step 7 本地封面上传", async () => {
    const { fixture, api } = await startFixtureApi("v6-m3b-darkroom");

    // 准备外部素材目录（包含同角色两张视角图）
    const extDir = path.join(fixture.projectRoot, "外部下载");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(path.join(extDir, "角色_阿岚_正面三视图.png"), PNG_1X1);
    writeFileSync(path.join(extDir, "角色_阿岚_侧面三视图.png"), Buffer.concat([PNG_1X1, Buffer.from("v2")]));

    // 拦截位于 .cranefilm/ 内的非法路径及非法 targets 路径穿越
    const badIngest = await api("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: ".cranefilm",
    });
    expect(badIngest.status).toBe(400);
    expect(badIngest.json.ok).toBe(false);

    const traversalTargetIngest = await api("POST", "/api/media/ingest", {
      mode: "files",
      targets: ["../../etc/passwd"],
      files: [path.join(extDir, "角色_阿岚_正面三视图.png")],
    });
    expect(traversalTargetIngest.status).toBe(400);
    expect(traversalTargetIngest.json.ok).toBe(false);

    const backslashTargetIngest = await api("POST", "/api/media/ingest", {
      mode: "files",
      targets: ["foo\\bar"],
      files: [path.join(extDir, "角色_阿岚_正面三视图.png")],
    });
    expect(backslashTargetIngest.status).toBe(400);
    expect(backslashTargetIngest.json.ok).toBe(false);

    // 执行批量入库（enable: true 写入 active_variants[]）
    const ingestRes = await api<{
      importedCount: number;
      reportPath: string | null;
      items: Array<{ subtag?: string; relativePath: string }>;
    }>("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: extDir,
      category: "character",
      enable: true,
    });
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.json.ok).toBe(true);
    expect(ingestRes.json.data?.importedCount).toBe(2);
    expect(ingestRes.json.data?.reportPath).toBe("工作记录/批量入库对账清单.md");

    // 读取暗房选片队列，确认 activeVariants 与 candidates 上线
    const queue1 = await api<{
      items: Array<{
        kindGroup: string;
        settingId?: string;
        identityKey: string;
        candidates: Array<{ version: number; candidate: number; fileName: string; knownDefects?: string[] }>;
        activeVariants?: Array<{ fileName: string; subtag?: string; enabled: boolean; knownDefects?: string[] }>;
      }>;
    }>("GET", "/api/generation/picking-queue");
    expect(queue1.json.ok).toBe(true);
    const charEntry = queue1.json.data!.items.find((i) => i.identityKey.includes("阿岚"));
    expect(charEntry).toBeDefined();
    expect(charEntry!.kindGroup).toBe("setting");
    expect(charEntry!.settingId).toBeTruthy();
    expect(charEntry!.activeVariants?.length).toBe(2);
    expect(charEntry!.activeVariants!.every((v) => v.enabled)).toBe(true);

    // 回归：对批量入库的设定素材（purpose=character-triview）直接通过 settingId 调用 /api/media/review 与 /api/media/select
    const firstCand = charEntry!.candidates[0]!;
    const reviewRes = await api("POST", "/api/media/review", {
      settingId: charEntry!.settingId,
      identityKey: charEntry!.identityKey,
      version: firstCand.version,
      candidate: firstCand.candidate,
      decision: "accepted",
    });
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.json.error).toBeUndefined();
    expect(reviewRes.json.ok).toBe(true);

    const selectRes = await api("POST", "/api/media/select", {
      settingId: charEntry!.settingId,
      identityKey: charEntry!.identityKey,
      version: firstCand.version,
      candidate: firstCand.candidate,
    });
    expect(selectRes.status).toBe(200);
    expect(selectRes.json.error).toBeUndefined();
    expect(selectRes.json.ok).toBe(true);

    // 停用其中一个视角
    const secondVariant = charEntry!.activeVariants![1]!;
    const toggleRes = await api<{ activeVariants: Array<{ fileName: string; enabled: boolean }> }>(
      "POST",
      "/api/media/variants/toggle",
      {
        identityKey: charEntry!.identityKey,
        fileName: secondVariant.fileName,
        enabled: false,
      },
    );
    expect(toggleRes.json.ok).toBe(true);
    expect(toggleRes.json.data?.activeVariants.find((v) => v.fileName === secondVariant.fileName)?.enabled).toBe(false);

    // 添加并清空候选瑕疵标签
    const addDefectRes = await api<{ knownDefects: string[] }>("POST", "/api/media/defects", {
      identityKey: charEntry!.identityKey,
      version: firstCand.version,
      candidate: firstCand.candidate,
      knownDefects: ["手部畸形", "袖口色彩偏差", "手部畸形"],
    });
    expect(addDefectRes.json.ok).toBe(true);
    expect(addDefectRes.json.data?.knownDefects).toEqual(["手部畸形", "袖口色彩偏差"]);

    const queue2 = await api<NonNullable<typeof queue1.json.data>>("GET", "/api/generation/picking-queue");
    const updatedChar = queue2.json.data!.items.find((i) => i.identityKey === charEntry!.identityKey)!;
    expect(updatedChar.candidates[0]?.knownDefects).toEqual(["手部畸形", "袖口色彩偏差"]);
    expect(updatedChar.activeVariants?.find((v) => v.fileName === secondVariant.fileName)?.enabled).toBe(false);

    const clearDefectRes = await api<{ knownDefects: string[] }>("POST", "/api/media/defects", {
      identityKey: charEntry!.identityKey,
      version: firstCand.version,
      candidate: firstCand.candidate,
      knownDefects: [],
    });
    expect(clearDefectRes.json.ok).toBe(true);
    expect(clearDefectRes.json.data?.knownDefects).toEqual([]);

    // Step 7 本地 0 额度上传封面
    const coverUpload = await api<{ masterCoverRelPath: string; width: number; height: number; format: string }>(
      "POST",
      "/api/publish/cover/upload",
      {
        bytesBase64: PNG_1X1.toString("base64"),
        fileName: "custom-cover.png",
      },
    );
    expect(coverUpload.json.ok).toBe(true);
    expect(coverUpload.json.data?.masterCoverRelPath).toMatch(/^07_发布物料\/封面素材\/master-custom-cover-/u);
    expect(coverUpload.json.data?.width).toBe(1);
    expect(coverUpload.json.data?.height).toBe(1);
  });
});
