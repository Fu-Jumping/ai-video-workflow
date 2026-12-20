import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { describeMediaFile, mediaOutputDirectory, writeMediaRecord } from "ai-video-workflow/lib/media-records";
import { settingMediaIdentity } from "ai-video-workflow/lib/setting-media";
import { verifyProject } from "ai-video-workflow/lib/verify";
import { createRequestHandler } from "../src/service/main.js";
import { readProjectDocuments } from "../src/service/project/project-documents.js";
import { buildSettingGenerationPlan } from "../src/service/project/setting-media.js";
import { scanStep2SettingsCatalog } from "../src/service/project/setting-rename.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];

const CHR_1 = "chr-111111111111111111111111";
const CHR_2 = "chr-222222222222222222222222";
const STA_1 = "sta-111111111111111111111111";
const STA_2 = "sta-222222222222222222222222";
const SCN_1 = "scn-111111111111111111111111";
const ANG_1 = "ang-111111111111111111111111";
const PROP_1 = "prop-111111111111111111111111";
const STY_1 = "sty-111111111111111111111111";

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});

function seedFullStep2Project(projectRoot: string): void {
  const settingsDir = path.join(projectRoot, "02_世界设定");
  const shenAnDir = path.join(settingsDir, "角色", "沈安");
  const zhouDir = path.join(settingsDir, "角色", "周老板");
  const shopDir = path.join(settingsDir, "场景", "临河修伞铺");
  const propDir = path.join(settingsDir, "道具", "黄铜修伞钳");
  const styleDir = path.join(settingsDir, "风格", "江南晨雾胶片");
  for (const dir of [shenAnDir, zhouDir, shopDir, propDir, styleDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    path.join(shenAnDir, "00_沈安.md"),
    [
      "# 沈安",
      `- ID：${CHR_1}`,
      "- 核心身份：修伞匠",
      "- 主角色：是",
      "- 三视图引用：@沈安三视图",
      "- 外观特征：瘦高个子，左手常戴旧皮指套",
      "- 常见服装：深灰布衫",
      "- 关键道具：黄铜修伞钳",
      "- 基础外观提示词：修伞匠沈安三视图，写实电影质感",
      "",
      "### 状态：工作时",
      `- ID：${STA_1}`,
      "- 外观特征：卷起袖口，专注修伞",
      "- 常见服装：深灰工作围裙",
      "- 关键道具：黄铜修伞钳",
      "",
      "### 状态：雨夜外出",
      `- ID：${STA_2}`,
      "- 外观特征：披戴黑蓑衣与斗笠",
      "- 常见服装：防水旧油布披风",
      "- 关键道具：油纸伞",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(zhouDir, "00_周老板.md"),
    [
      "# 周老板",
      `- ID：${CHR_2}`,
      "- 核心身份：茶铺掌柜",
      "- 主角色：是",
      "- 三视图引用：@周老板三视图",
      "- 外观特征：圆脸微胖，笑眼",
      "- 基础外观提示词：茶铺掌柜周老板三视图",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shopDir, "00_临河修伞铺.md"),
    [
      "# 临河修伞铺",
      `- ID：${SCN_1}`,
      "- 空间位置：早市巷口东侧临河木屋",
      "- 需要场景图：是",
      "- 场景图引用：@临河修伞铺场景图",
      "- 主要材质：旧杉木与青石板",
      "- 光线来源：晨雾透出冷白散射光",
      "",
      "### 角度：铺口正视",
      `- ID：${ANG_1}`,
      "- 景别与视角：中景正对木铺门面",
      "- 空间提示词：早市木屋修伞铺正面中景",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(propDir, "00_黄铜修伞钳.md"),
    [
      "# 黄铜修伞钳",
      `- ID：${PROP_1}`,
      "- 道具概述：传家老式弯嘴黄铜钳",
      "- 外观与材质提示词：斑驳氧化黄铜表面，带木纹握柄",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(styleDir, "00_江南晨雾胶片.md"),
    [
      "# 江南晨雾胶片",
      `- ID：${STY_1}`,
      "- 风格基调：低饱和青灰胶片影调搭配暖黄点光源",
      "- 风格提示词：35mm film still, desaturated cyan mist, warm tungsten accent",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"),
    [
      "# 镜头 001：修伞铺开张",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "",
      "- 目标时长：10秒",
      "- 参考资产：@沈安三视图、@临河修伞铺场景图",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function setupServer(withExtraDocs = true) {
  const fixture = await createHealthCheckFixture("ui3b-api");
  fixtures.push(fixture);
  if (withExtraDocs) {
    seedFullStep2Project(fixture.projectRoot);
  }
  const session = createProjectSession({
    env: {
      APPDATA: fixture.tempRoot,
      HOME: fixture.tempRoot,
      USERPROFILE: fixture.tempRoot,
    },
  });
  const opened = await session.openProject(fixture.projectRoot);
  expect(opened.ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "ui3b-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  async function api(method: string, endpoint: string, body?: unknown) {
    const response = await fetch(`${base}${endpoint}`, {
      method,
      headers: {
        authorization: "Bearer ui3b-token",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  }

  return { ...fixture, session, api };
}

describe("UI-3B 第 2 步设定实体读写、子项增删与文档读取接口", () => {
  it("按磁盘实际情况读取 2 份或全部 4 份设定文档，极简项目不报道具/风格文件缺失警告", async () => {
    const minimal = await createHealthCheckFixture("ui3b-min-docs");
    fixtures.push(minimal);
    const minSession = createProjectSession();
    const minOpen = await minSession.openProject(minimal.projectRoot);
    expect(minOpen.ok).toBe(true);
    if (!minOpen.ok) return;
    const minDocs = await readProjectDocuments(minSession.dataSource!.snapshot, "settings");
    expect(minDocs.documents.map((d) => d.relPath).sort()).toEqual([
      "02_世界设定/00_设定总表.md",
    ]);
    expect(minDocs.warnings ?? []).toEqual([]);

    mkdirSync(path.join(minimal.projectRoot, "02_世界设定/道具/测试怀表"), { recursive: true });
    mkdirSync(path.join(minimal.projectRoot, "02_世界设定/风格/胶片调色"), { recursive: true });
    writeFileSync(path.join(minimal.projectRoot, "02_世界设定/道具/测试怀表/00_测试怀表.md"), "# 测试怀表\n- ID：prop-aaaaaaaaaaaaaaaaaaaaaaaa\n", "utf8");
    writeFileSync(path.join(minimal.projectRoot, "02_世界设定/风格/胶片调色/00_胶片调色.md"), "# 胶片调色\n- ID：sty-aaaaaaaaaaaaaaaaaaaaaaaa\n", "utf8");
    await minSession.refreshProject();
    const fullDocs = await readProjectDocuments(minSession.dataSource!.snapshot, "settings");
    expect(fullDocs.documents.map((d) => d.relPath).sort()).toEqual([
      "02_世界设定/00_设定总表.md",
      "02_世界设定/道具/测试怀表/00_测试怀表.md",
      "02_世界设定/风格/胶片调色/00_胶片调色.md",
    ].sort());
    expect(fullDocs.warnings ?? []).toEqual([]);
  });

  it("GET /api/project/settings-entities 返回完整 4 大类、状态/角度与关联镜头并拦截非法方法", async () => {
    const h = await setupServer(true);
    const badMethod = await h.api("POST", "/api/project/settings-entities", {});
    expect(badMethod.status).toBe(405);

    const res = await h.api("GET", "/api/project/settings-entities");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.groups.map((g: any) => g.category)).toEqual(["character", "scene", "prop", "style"]);
    const chars = res.body.data.groups[0].entities;
    expect(chars).toHaveLength(2);
    const shenAn = chars.find((c: any) => c.entityId === CHR_1);
    expect(shenAn).toBeTruthy();
    expect(shenAn.variants.map((v: any) => v.entityId)).toEqual([STA_1, STA_2]);
    expect(shenAn.linkedShots.some((s: any) => s.shotId === "shot-001")).toBe(true);
    expect(res.body.data.groups[1].entities[0].variants[0].entityId).toBe(ANG_1);
    expect(res.body.data.groups[2].entities[0].entityId).toBe(PROP_1);
    expect(res.body.data.groups[3].entities[0].entityId).toBe(STY_1);
  });

  it("支持 4 大类顶级设定新建、状态/角度精准增删（不伤及兄弟节点或主角色）与只读阻断", async () => {
    const h = await setupServer(true);

    // 1. 新建道具与风格并保持 verifySettingIds 全绿
    const createdProp = await h.api("POST", "/api/project/settings-entities/create", {
      category: "prop",
      name: "铜铃铛",
      overview: "店门檐下挂着的老铜铃",
      basePrompt: "old tarnished brass bell hanging under wooden eave",
    });
    expect(createdProp.status).toBe(200);
    expect(createdProp.body.ok).toBe(true);
    expect(createdProp.body.data.entityId).toMatch(/^prop-[0-9a-f]{24}$/u);
    expect(createdProp.body.data.snapshotRelPath).toContain(".avw/snapshots/settings/");

    // 2. zod.strict() 拒绝未知字段
    const badExtra = await h.api("POST", "/api/project/settings-entities/create", {
      category: "prop",
      name: "非法字段测试",
      unknownKey: "x",
    });
    expect(badExtra.status).toBe(400);

    // 3. 为角色新增状态 + 为场景新增角度；拒绝跨类型（给场景加状态）
    const crossErr = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: SCN_1,
      kind: "state",
      name: "错位测试",
    });
    expect(crossErr.status).toBe(400);

    const addedState = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: CHR_1,
      kind: "state",
      name: "收摊歇脚",
      overview: "解下围裙擦汗",
    });
    expect(addedState.status).toBe(200);
    expect(addedState.body.data.entityId).toMatch(/^sta-[0-9a-f]{24}$/u);

    const addedAngle = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: SCN_1,
      kind: "angle",
      name: "高处俯瞰",
      overview: "街巷屋檐俯视全景",
    });
    expect(addedAngle.status).toBe(200);
    expect(addedAngle.body.data.entityId).toMatch(/^ang-[0-9a-f]{24}$/u);

    // 4. 删除中间子状态 STA_1，必须保留 STA_2 与 CHR_2（回归验证不误采 child.endLine=parentEnd）
    const deletedState = await h.api("POST", "/api/project/settings-entities/variant/delete", { entityId: STA_1 });
    expect(deletedState.status).toBe(200);
    expect(deletedState.body.data.deletedEntityId).toBe(STA_1);
    const shenAnMdAfter = readFileSync(path.join(h.projectRoot, "02_世界设定/角色/沈安/00_沈安.md"), "utf8");
    expect(shenAnMdAfter).not.toContain(STA_1);
    expect(shenAnMdAfter).toContain(STA_2);
    expect(shenAnMdAfter).toContain("### 状态：雨夜外出");
    const zhouMdAfter = readFileSync(path.join(h.projectRoot, "02_世界设定/角色/周老板/00_周老板.md"), "utf8");
    expect(zhouMdAfter).toContain(CHR_2);
    expect(zhouMdAfter).toContain("# 周老板");

    // 5. 拒绝删除主实体
    const forbidMain = await h.api("POST", "/api/project/settings-entities/variant/delete", { entityId: CHR_1 });
    expect(forbidMain.status).toBe(403);
    expect(forbidMain.body.error.code).toBe("setting-delete-forbidden");

    // 6. 写入全部符合 CLI verify 合同
    const verified = await verifyProject({
      projectRoot: h.projectRoot,
      ide: "codex",
      pack: "official-ai-video",
    });
    const idIssues = verified.issues.filter((i) => /setting-id|triview|scene-reference/iu.test(i.code));
    expect(idIssues).toEqual([]);

    // 7. 只读保护门禁拦截全部写入
    await h.session.settings.save({ writeMode: "readonly" });
    const roCreate = await h.api("POST", "/api/project/settings-entities/create", { category: "style", name: "水墨" });
    expect(roCreate.body.ok).toBe(false);
    expect(roCreate.body.error.code).toBe("write-mode-readonly");
    const roSave = await h.api("POST", "/api/project/settings-entities/save", { entityId: CHR_1, overview: "只读改写" });
    expect(roSave.body.error.code).toBe("write-mode-readonly");
    const roAdd = await h.api("POST", "/api/project/settings-entities/variant/add", { parentId: CHR_1, kind: "state", name: "只读新增" });
    expect(roAdd.body.error.code).toBe("write-mode-readonly");
    const roDel = await h.api("POST", "/api/project/settings-entities/variant/delete", { entityId: STA_2 });
    expect(roDel.body.error.code).toBe("write-mode-readonly");
  });

  it("直写保存写入结构化字段并落盘轻快照，检测到磁盘外部修改时返回 409 三方冲突对比详情", async () => {
    const h = await setupServer(true);
    const initial = await h.api("GET", "/api/project/settings-entities");
    const entity = initial.body.data.groups[0].entities.find((item: any) => item.entityId === CHR_1)!;
    const baseSha = entity.sectionSha256 as string;

    const okSave = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: CHR_1,
      overview: "街口老手艺人",
      fields: [{ label: "外观特征", value: "左手戴磨旧牛皮指套，鬓角微白" }],
      baseSectionSha256: baseSha,
    });
    expect(okSave.status).toBe(200);
    expect(okSave.body.ok).toBe(true);
    const nextSha = okSave.body.data.sectionSha256 as string;
    expect(nextSha).not.toBe(baseSha);

    const snapshotsDir = path.join(h.projectRoot, ".avw", "snapshots", "settings");
    expect(readdirSync(snapshotsDir).length).toBeGreaterThanOrEqual(1);

    // 模拟外部磁盘改动同一设定区块
    const rolePath = path.join(h.projectRoot, "02_世界设定/角色/沈安/00_沈安.md");
    writeFileSync(rolePath, readFileSync(rolePath, "utf8").replace("左手戴磨旧牛皮指套，鬓角微白", "外部工具改写了外观特征"), "utf8");

    const conflictSave = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: CHR_1,
      fields: [{ label: "外观特征", value: "我方编辑器的新草稿" }],
      baseSectionSha256: nextSha,
      resolution: "check",
    });
    expect(conflictSave.status).toBe(409);
    expect(conflictSave.body.ok).toBe(false);
    expect(conflictSave.body.error.code).toBe("setting-conflict");
    expect(conflictSave.body.error.details.diskSectionText).toContain("外部工具改写了外观特征");
    expect(conflictSave.body.error.details.proposedSectionText).toContain("我方编辑器的新草稿");

    // 用户拍板以我方改动覆盖
    const overwriteSave = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: CHR_1,
      fields: [{ label: "外观特征", value: "我方编辑器的新草稿" }],
      baseSectionSha256: nextSha,
      resolution: "overwrite",
    });
    expect(overwriteSave.status).toBe(200);
    expect(readFileSync(rolePath, "utf8")).toContain("我方编辑器的新草稿");
  });

  it("Blocker 2 回归：带末尾连续性规则/下游继承规则的官方模板格式下，末尾实体新增状态角度、保存与新建主项均不吞并规则节", async () => {
    const h = await setupServer(true);
    const rolePath = path.join(h.projectRoot, "02_世界设定/角色/周老板/00_周老板.md");
    const scenePath = path.join(h.projectRoot, "02_世界设定/场景/临河修伞铺/00_临河修伞铺.md");

    writeFileSync(
      rolePath,
      `${readFileSync(rolePath, "utf8").trimEnd()}\n\n## 连续性规则\n\n- 主角色三视图不可跨镜随意改脸。\n- 未声明状态变化时继承基础服装。\n`,
      "utf8",
    );
    writeFileSync(
      scenePath,
      `${readFileSync(scenePath, "utf8").trimEnd()}\n\n## 下游继承规则\n\n- 下游分镜优先继承本场自然光方向。\n`,
      "utf8",
    );
    await h.session.refreshProject();

    const wsRes = await h.api("GET", "/api/project/settings-entities");
    expect(wsRes.status).toBe(200);
    const chars = wsRes.body.data.groups[0].entities as Array<{ entityId: string; fields: Array<{ label: string }> }>;
    const scenes = wsRes.body.data.groups[1].entities as Array<{ entityId: string; fields: Array<{ label: string }> }>;
    const lastChar = chars.find((c) => c.entityId === CHR_2)!;
    const lastScene = scenes.find((s) => s.entityId === SCN_1)!;
    expect(lastChar.fields.some((f) => f.label.includes("连续性规则"))).toBe(false);
    expect(lastScene.fields.some((f) => f.label.includes("下游继承规则"))).toBe(false);

    // 1. 对最后一个角色/场景新增状态/角度
    const addLastState = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: lastChar.entityId,
      kind: "state",
      name: "末尾角色新状态",
      overview: "夜雨微湿",
    });
    expect(addLastState.status).toBe(200);
    const addLastAngle = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: lastScene.entityId,
      kind: "angle",
      name: "临河低机位",
      overview: "低角度仰拍木门",
    });
    expect(addLastAngle.status).toBe(200);

    // 2. 直写保存最后一个角色字段
    const saveLastChar = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: lastChar.entityId,
      fields: [{ label: "外观特征", value: "戴老花镜，身穿藏青长衫" }],
    });
    expect(saveLastChar.status).toBe(200);

    // 3. 新建顶级角色与场景（D64 单实体一目录）
    const createNewChar = await h.api("POST", "/api/project/settings-entities/create", {
      category: "character",
      name: "季掌柜",
      overview: "巷尾茶叶铺店主",
    });
    expect(createNewChar.status).toBe(200);
    const createNewScene = await h.api("POST", "/api/project/settings-entities/create", {
      category: "scene",
      name: "青石拱桥",
      overview: "晨雾里的老石桥",
    });
    expect(createNewScene.status).toBe(200);

    const roleAfter = readFileSync(rolePath, "utf8");
    const sceneAfter = readFileSync(scenePath, "utf8");
    expect(roleAfter.indexOf("### 状态：末尾角色新状态")).toBeGreaterThan(-1);
    expect(roleAfter.indexOf("## 连续性规则")).toBeGreaterThan(roleAfter.indexOf("### 状态：末尾角色新状态"));
    expect(roleAfter.trimEnd().endsWith("- 未声明状态变化时继承基础服装。")).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, "02_世界设定/角色/季掌柜/00_季掌柜.md"), "utf8")).toContain("# 季掌柜");

    expect(sceneAfter.indexOf("### 角度：临河低机位")).toBeGreaterThan(-1);
    expect(sceneAfter.indexOf("## 下游继承规则")).toBeGreaterThan(sceneAfter.indexOf("### 角度：临河低机位"));
    expect(sceneAfter.trimEnd().endsWith("- 下游分镜优先继承本场自然光方向。")).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, "02_世界设定/场景/青石拱桥/00_青石拱桥.md"), "utf8")).toContain("# 青石拱桥");
  });

  it("Blocker 1 & Major 1 回归：fields 提示词不被旧 basePrompt 覆盖，且基底图 + 垫图 {{Image 2}} 预校验按总张数放行", async () => {
    const h = await setupServer(true);

    // Blocker 1: fields 已改提示词且同时带过期 basePrompt 时不得覆盖新提示词
    const saveRes = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: CHR_1,
      fields: [{ label: "基础外观提示词", value: "全新提示词：雨中手持竹伞三视图" }],
      basePrompt: "修伞匠沈安三视图，写实电影质感",
    });
    expect(saveRes.status).toBe(200);
    const roleMd = readFileSync(path.join(h.projectRoot, "02_世界设定/角色/沈安/00_沈安.md"), "utf8");
    expect(roleMd).toContain("- 基础外观提示词：全新提示词：雨中手持竹伞三视图");

    // Major 1: 写入 CHR_1 选定基底图（D64 直落角色目录，无 _媒体/），再用 state + 1 张额外垫图校验 {{Image 2}} 合法与 {{Image 3}} 超限拒审
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
    const identity = settingMediaIdentity("foundation", CHR_1, { mediaDir: "02_世界设定/角色/沈安" })!;
    const dir = path.join(h.projectRoot, mediaOutputDirectory(identity));
    mkdirSync(dir, { recursive: true });
    const fileName = `${CHR_1}_v001_c01.png`;
    writeFileSync(path.join(dir, fileName), png);
    const described = (await describeMediaFile(path.join(dir, fileName)))!;
    await writeMediaRecord(h.projectRoot, {
      identity,
      displayName: "沈安",
      source: "generated",
      candidates: [{
        version: 1,
        candidate: 1,
        fileName,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true,
        bytes: described.bytes,
        sha256: described.sha256,
      }],
      currentSelection: fileName,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const okPlan = await buildSettingGenerationPlan(h.projectRoot, {
      kind: "state",
      stableId: STA_1,
      baseStableId: CHR_1,
      model: "lib-image-2",
      prompt: "参考 {{Image 1}} 保持长相，服饰参考 {{Image 2}}",
      params: { ratio: "16:9", resolution: "2K", quality: "high", __extraReferenceCount: 1 },
    });
    expect(okPlan.ok).toBe(true);
    if (okPlan.ok) {
      expect(okPlan.params.__extraReferenceCount).toBeUndefined();
    }

    const overflowPlan = await buildSettingGenerationPlan(h.projectRoot, {
      kind: "state",
      stableId: STA_1,
      baseStableId: CHR_1,
      model: "lib-image-2",
      prompt: "参考 {{Image 1}} 与越界的 {{Image 3}}",
      params: { ratio: "16:9", resolution: "2K", quality: "high", __extraReferenceCount: 1 },
    });
    expect(overflowPlan.ok).toBe(false);
    if (!overflowPlan.ok) {
      expect(overflowPlan.code).toBe("invalid-prompt");
      expect(overflowPlan.message).toContain("{{Image 3}}");
      expect(overflowPlan.message).toContain("当前共 2 张");
    }
  });

  it("Blocker 2 真官方模板回归：带中文冒号的连续性规则与下游继承规则不得被末项或其末状态 fields/basePrompt 吞并或复制", async () => {
    const h = await setupServer(true);
    const shenAnPath = path.join(h.projectRoot, "02_世界设定/角色/沈安/00_沈安.md");
    const rolePath = path.join(h.projectRoot, "02_世界设定/角色/周老板/00_周老板.md");
    const scenePath = path.join(h.projectRoot, "02_世界设定/场景/临河修伞铺/00_临河修伞铺.md");

    // 按 D64 单实体文件格式写入末尾带中文冒号的连续性规则/下游继承规则块
    writeFileSync(
      shenAnPath,
      [
        "# 沈安",
        `- ID：${CHR_1}`,
        "- 核心身份：修伞匠",
        "- 主角色：是",
        "- 三视图引用：@沈安三视图",
        "- 外观特征：左手常戴旧皮指套",
        "- 基础外观提示词：修伞匠沈安三视图，写实电影质感",
        "",
        "### 状态：工作时",
        `- ID：${STA_1}`,
        "- 外观特征：卷起袖口，专注修伞",
        "- 关键道具：黄铜修伞钳",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      rolePath,
      [
        "# 周老板",
        `- ID：${CHR_2}`,
        "- 核心身份：茶铺掌柜",
        "- 主角色：是",
        "- 三视图引用：@周老板三视图",
        "- 外观特征：圆框眼镜，青布长衫",
        "",
        "### 状态：雨夜盘账",
        `- ID：${STA_2}`,
        "- 外观特征：披深灰棉袍，手里拿着算盘",
        "- 关键道具：黄木算盘",
        "",
        "## 连续性规则",
        "",
        "- 不能随镜头改变的特征：眉心旧疤痕与圆框眼镜",
        "- 可以随剧情变化的状态：外衣干湿程度",
        "- 需要在步骤三到步骤五持续继承的细节：黄铜算盘不离身",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      scenePath,
      [
        "# 临河修伞铺",
        `- ID：${SCN_1}`,
        "- 空间位置：江南老街东头",
        "- 需要场景图：是",
        "- 场景图引用：@临河修伞铺场景图",
        "- 主要材质：青石板、老杉木、生锈铁皮檐",
        "",
        "### 角度：门外仰视",
        `- ID：${ANG_1}`,
        "- 景别与视角：低角度仰拍",
        "- 空间提示词：青石街角老木门，晨雾光束",
        "",
        "## 下游继承规则",
        "",
        "- 步骤三分镜必须继承：青石板微湿反光",
        "- 步骤四图片提示词必须继承：清晨斜射散射光",
        "- 步骤五视频提示词必须继承：河面薄雾缓缓流动",
      ].join("\n"),
      "utf8",
    );
    await h.session.refreshProject();

    // 1. 服务端目录扫描 scanStep2SettingsCatalog 与 GET /api/project/settings-entities 均不得把规则行放进末项或末状态 fields
    const catalog = await scanStep2SettingsCatalog(h.projectRoot);
    const catLastChar = catalog.byId.get(CHR_2)!;
    const catLastState = catalog.byId.get(STA_2)!;
    const catLastScene = catalog.byId.get(SCN_1)!;
    const catLastAngle = catalog.byId.get(ANG_1)!;
    for (const ent of [catLastChar, catLastState, catLastScene, catLastAngle]) {
      expect(ent.fields.some((f) => /不能随镜头改变的特征|可以随剧情变化的状态|需要在步骤三到步骤五持续继承的细节|步骤三分镜必须继承|步骤四图片提示词必须继承|步骤五视频提示词必须继承/u.test(f.label))).toBe(false);
    }

    const wsRes = await h.api("GET", "/api/project/settings-entities");
    expect(wsRes.status).toBe(200);
    const chars = wsRes.body.data.groups[0].entities as Array<{
      entityId: string;
      overview: string;
      basePrompt: string;
      fields: Array<{ label: string; value: string }>;
      variants: Array<{ entityId: string; overview: string; basePrompt: string; fields: Array<{ label: string; value: string }> }>;
    }>;
    const scenes = wsRes.body.data.groups[1].entities as typeof chars;
    const lastChar = chars.find((c) => c.entityId === CHR_2)!;
    const lastState = lastChar.variants.find((v) => v.entityId === STA_2)!;
    const lastScene = scenes.find((s) => s.entityId === SCN_1)!;
    const lastAngle = lastScene.variants.find((v) => v.entityId === ANG_1)!;
    for (const target of [lastChar, lastState, lastScene, lastAngle]) {
      const joinedLabels = target.fields.map((f) => f.label).join("|");
      expect(joinedLabels).not.toMatch(/不能随镜头改变|可以随剧情变化|持续继承的细节|必须继承/u);
      expect(target.basePrompt).not.toMatch(/眉心旧疤痕|黄铜算盘不离身|青石板微湿反光|河面薄雾/u);
    }
    expect(lastState.fields.map((f) => f.label)).toEqual(["ID", "外观特征", "关键道具"]);
    expect(lastAngle.fields.map((f) => f.label)).toEqual(["ID", "景别与视角", "空间提示词"]);

    // 2. 保存末状态 STA_2 与末角色 CHR_2 字段、新增状态/角度并新建顶级实体后，全文规则小节唯独且稳居文末
    const saveState = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: STA_2,
      fields: lastState.fields
        .filter((f) => f.label !== "ID")
        .map((f) => ({ label: f.label, value: f.label === "外观特征" ? "披深灰棉袍，袖口微湿" : f.value })),
    });
    expect(saveState.status).toBe(200);
    const saveChar = await h.api("POST", "/api/project/settings-entities/save", {
      entityId: CHR_2,
      fields: lastChar.fields
        .filter((f) => f.label !== "ID")
        .map((f) => ({ label: f.label, value: f.label === "外观特征" ? "圆框眼镜，青布棉衫" : f.value })),
    });
    expect(saveChar.status).toBe(200);
    const addState = await h.api("POST", "/api/project/settings-entities/variant/add", {
      parentId: CHR_2,
      kind: "state",
      name: "深夜收账",
      overview: "提着马灯锁茶柜",
    });
    expect(addState.status).toBe(200);
    const addChar = await h.api("POST", "/api/project/settings-entities/create", {
      category: "character",
      name: "陆先生",
      overview: "书店说书人",
    });
    expect(addChar.status).toBe(200);

    const roleAfter = readFileSync(rolePath, "utf8");
    expect(roleAfter.match(/## 连续性规则/gu)?.length).toBe(1);
    expect(roleAfter.match(/- 不能随镜头改变的特征：/gu)?.length).toBe(1);
    expect(roleAfter.indexOf("## 连续性规则")).toBeGreaterThan(roleAfter.indexOf("### 状态：深夜收账"));
    expect(roleAfter.trimEnd().endsWith("- 需要在步骤三到步骤五持续继承的细节：黄铜算盘不离身")).toBe(true);
    expect(readFileSync(path.join(h.projectRoot, "02_世界设定/角色/陆先生/00_陆先生.md"), "utf8")).toContain("# 陆先生");
  });
});
