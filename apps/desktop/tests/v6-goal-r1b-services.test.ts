// V6 Round 1 (R1-B) 跨层桌面服务修复回归测试：
// 覆盖 A2-13 (P1 setting-media mediaDir), A3-02 (P1 publish/store Step 7 模板兼容),
// U2-04 (P1 dreamina/auth/start readonly 拦截), U2-10 (P1 剧本 H4/加粗场次标题), U2-13 (P1 传统与歧义引用修复)。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import {
  describeMediaFile,
  writeMediaRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { settingMediaIdentity } from "ai-video-workflow/lib/setting-media";
import { verifyProject } from "ai-video-workflow/lib/verify";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import type { DreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { createPlanningItem, savePlanningDocument } from "../src/service/project/planning-service.js";
import { createProjectSession } from "../src/service/project/session.js";
import {
  buildSettingGenerationPlan,
  readSettingMediaChain,
  selectSettingStubCandidate,
} from "../src/service/project/setting-media.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import {
  patchDanglingOccurrencesOutsideAuto,
  resolveDanglingSettingRef,
} from "../src/service/project/storyboard-write.js";
import {
  draftPublishBundleFromStep1To3,
  PUBLISH_DIR_NAME,
  PUBLISH_MARKDOWN_FILES,
  readPublishWorkspace,
  writePublishWorkspace,
} from "../src/service/publish/store.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

const createdRoots: string[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];

function rmTree(target: string): void {
  if (!existsSync(target)) return;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        unlinkSync(full);
      } catch {
        rmdirSync(full);
      }
    } else if (entry.isDirectory()) {
      rmTree(full);
    } else {
      unlinkSync(full);
    }
  }
  rmdirSync(target);
}

afterAll(async () => {
  for (const srv of runningServers.splice(0)) await srv.close();
  while (createdRoots.length > 0) {
    rmTree(createdRoots.pop() as string);
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function createTempProject(name: string): Promise<string> {
  const sandbox = mkdtempSync(path.join(tmpdir(), `r1b-svc-${name}-`));
  createdRoots.push(sandbox);
  return createProject({
    targetRoot: sandbox,
    projectName: `${name}-proj`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
}

describe("R1-B 跨层桌面服务修复回归", () => {
  it("A2-13: setting-media 解析 record.identity.mediaDir 与 candidate.mediaDir（兼容 CLI media ingest 落盘到 02_世界设定/_媒体/...）", async () => {
    const projectRoot = await createTempProject("a2-13");
    const chrId = "chr-111111111111111111111111";
    const staId = "sta-222222222222222222222222";

    const mediaDirV1 = "02_世界设定/_媒体/角色";
    const mediaDirV2 = "02_世界设定/_媒体/角色/多视角";
    mkdirSync(path.join(projectRoot, mediaDirV1), { recursive: true });
    mkdirSync(path.join(projectRoot, mediaDirV2), { recursive: true });

    const fileV1 = `${chrId}_foundation_v001_c01.png`;
    const fileV2 = `${chrId}_foundation_v002_c01.png`;
    writeFileSync(path.join(projectRoot, mediaDirV1, fileV1), PNG);
    writeFileSync(path.join(projectRoot, mediaDirV2, fileV2), PNG);

    const descV1 = (await describeMediaFile(path.join(projectRoot, mediaDirV1, fileV1)))!;
    const descV2 = (await describeMediaFile(path.join(projectRoot, mediaDirV2, fileV2)))!;

    // 模拟 CLI `media ingest` 落盘的设定素材记录：不含 candidate.relativePath，依赖 identity.mediaDir 与 candidate.mediaDir
    const baseIdentity = {
      ...settingMediaIdentity("foundation", chrId)!,
      mediaDir: mediaDirV1,
    };
    const record: MediaRecord = {
      identity: baseIdentity,
      displayName: "林昼",
      source: "imported",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: fileV1,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: descV1.bytes,
          sha256: descV1.sha256,
        },
        {
          version: 2,
          candidate: 1,
          fileName: fileV2,
          mediaDir: mediaDirV2,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: descV2.bytes,
          sha256: descV2.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeMediaRecord(projectRoot, record);

    // 1. 选定依赖 identity.mediaDir 的 v1c1 不得报 media-file-missing
    const pickedV1 = await selectSettingStubCandidate(projectRoot, {
      identityKey: `character:${chrId}/foundation`,
      version: 1,
      candidate: 1,
    });
    expect("selected" in pickedV1).toBe(true);
    if ("selected" in pickedV1) {
      expect(pickedV1.selected?.readable).toBe(true);
      expect(pickedV1.selected?.relativePath).toBe(`${mediaDirV1}/${fileV1}`);
    }

    // 2. 子状态链 readSettingMediaChain / buildSettingGenerationPlan 读取基底时也能解析 record.identity.mediaDir
    const chainV1 = await readSettingMediaChain(projectRoot, {
      kind: "state",
      stableId: staId,
      baseStableId: chrId,
    });
    expect(chainV1.ok).toBe(true);
    if (chainV1.ok) {
      expect(chainV1.blocker).toBeNull();
      expect(chainV1.base?.relativePath).toBe(`${mediaDirV1}/${fileV1}`);
    }
    const plan = await buildSettingGenerationPlan(projectRoot, {
      kind: "state",
      stableId: staId,
      baseStableId: chrId,
      model: "lib-prism",
      prompt: "基于 {{Image 1}} 延展雨夜工装造型",
      params: { ratio: "16:9" },
    });
    expect(plan.ok).toBe(true);

    // 3. 选定依赖 candidate.mediaDir 的 v2c1 同样成功解析
    const pickedV2 = await selectSettingStubCandidate(projectRoot, {
      identityKey: `character:${chrId}/foundation`,
      version: 2,
      candidate: 1,
    });
    expect("selected" in pickedV2).toBe(true);
    if ("selected" in pickedV2) {
      expect(pickedV2.selected?.readable).toBe(true);
      expect(pickedV2.selected?.relativePath).toBe(`${mediaDirV2}/${fileV2}`);
    }
  });

  it("A3-02: publish/store 完整兼容官方 Step 7 模板（6 平台标签/封面大字/YouTube 英文标题）、修正故事内核路径并跳过 01_自由抽卡沙盒.md", async () => {
    const projectRoot = await createTempProject("a3-02");
    const pubDir = path.join(projectRoot, PUBLISH_DIR_NAME);
    mkdirSync(pubDir, { recursive: true });

    // 1. 写入与 packs/official-ai-video/templates/07_发布物料/*.md 完全一致的官方模板写法
    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.titles),
      [
        "# 标题模板",
        "",
        "## 来源亮点",
        "",
        "- Step 1 故事内核：[故事内核](../01_概念策划/故事内核.md) → 主题卖点",
        "",
        "## 抖音/快手",
        "",
        "- 主推标题：雨夜旧船票反转",
        "- 备选标题：",
        "  - 深夜码头藏着什么秘密",
        "",
        "## B站",
        "",
        "- 主推标题：原创悬疑短片：旧船票背后的真相",
        "- 备选标题：雨夜码头一镜到底",
        "",
        "## 小红书",
        "",
        "- 主推标题：暗房青蓝氛围感短片",
        "- 备选标题：",
        "  - 电影质感雨夜镜头",
        "",
        "## 视频号",
        "",
        "- 主推标题：深夜看完这段故事",
        "- 备选标题：",
        "",
        "## YouTube",
        "",
        "- 主推标题（英文）：The Rainy Pier | Original Noir Short",
        "- 备选标题（英文）：",
        "  - Old Ticket Mystery - Short Film",
        "- 中文标题（可选）：雨夜码头（原创短片）",
        "",
        "## 避免:",
        "",
        "- 使用项目内部代号",
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.bodies),
      [
        "# 简介正文模板",
        "",
        "## 来源亮点",
        "",
        "- Step 1 故事内核：[故事内核](../01_概念策划/故事内核.md)",
        "",
        "## 抖音/快手",
        "",
        "- 正文：雨夜码头重逢，旧船票背面藏着真相。",
        "",
        "## B站",
        "",
        "- 简介：原创悬疑动画短片，讲述侦探在旧船票背面发现线索。",
        "",
        "## 小红书",
        "",
        "- 正文：这组冷调霓虹光影太有故事感了。",
        "",
        "## 视频号",
        "",
        "- 简介：适合深夜静静看完的一段反转短片。",
        "",
        "## YouTube",
        "",
        "- 描述（英文）：A detective uncovers a secret behind an old ferry ticket.",
        "- 描述（中文，可选）：",
        "",
        "## 避免:",
        "",
        "- 使用项目内部代号",
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.tags),
      [
        "# 话题标签模板",
        "",
        "## 来源亮点",
        "",
        "- Step 1 故事内核：[故事内核](../01_概念策划/故事内核.md)",
        "",
        "## 抖音/快手",
        "",
        "- 话题标签（平台格式说明）：#雨夜短片 #悬疑反转",
        "- 关键词：旧船票, 码头",
        "",
        "## B站",
        "",
        "- 话题标签（平台格式说明）：#原创短片, #悬疑动画",
        "",
        "## 小红书",
        "",
        "- 话题标签（`#话题` 格式）：#氛围感短片 #电影美学",
        "- 关键词：独立短片",
        "",
        "## 视频号",
        "",
        "- 话题标签（平台格式说明）：#深夜故事, #高能反转",
        "",
        "## YouTube",
        "",
        "- 关键词（标签）：short film, noir thriller",
        "- 描述内关键词（可选）：detective story",
        "",
        "## 避免:",
        "",
        "- 使用项目内部代号",
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.coverCopy),
      [
        "# 封面文案模板",
        "",
        "## 来源亮点",
        "",
        "- Step 1 故事内核：[故事内核](../01_概念策划/故事内核.md)",
        "",
        "## 抖音/快手",
        "",
        "- 封面大字标题：旧船票藏着谁的秘密",
        "- 副标题：雨夜码头三分钟反转",
        "- 角标文字：悬疑短片",
        "",
        "## 避免:",
        "",
        "- 使用项目内部代号",
        "",
      ].join("\n"),
      "utf8",
    );

    const parsed = await readPublishWorkspace(projectRoot);
    // 全 6 平台标题、正文、标签与封面大字均无损读出
    expect(parsed.platforms.douyin.title).toBe("雨夜旧船票反转");
    expect(parsed.platforms.kuaishou.title).toBe("雨夜旧船票反转");
    expect(parsed.platforms.youtube.title).toBe("The Rainy Pier | Original Noir Short");
    expect(parsed.platforms.youtube.titleCandidates).toContain("Old Ticket Mystery - Short Film");
    expect(parsed.platforms.youtube.titleCandidates).toContain("雨夜码头（原创短片）");
    expect(parsed.platforms.youtube.body).toBe("A detective uncovers a secret behind an old ferry ticket.");
    expect(parsed.platforms.douyin.tags).toEqual(["雨夜短片", "悬疑反转", "旧船票", "码头"]);
    expect(parsed.platforms.kuaishou.tags).toEqual(["雨夜短片", "悬疑反转", "旧船票", "码头"]);
    expect(parsed.platforms.bilibili.tags).toEqual(["原创短片", "悬疑动画"]);
    expect(parsed.platforms.xiaohongshu.tags).toEqual(["氛围感短片", "电影美学", "独立短片"]);
    expect(parsed.platforms.channels.tags).toEqual(["深夜故事", "高能反转"]);
    expect(parsed.platforms.youtube.tags).toEqual(["short film", "noir thriller", "detective story"]);
    expect(parsed.cover.coverTitles.main).toBe("旧船票藏着谁的秘密");
    expect(parsed.cover.coverTitles.sub).toBe("雨夜码头三分钟反转");

    // 桌面端保存后不丢失任何字段，且来源亮点指向真实存在的 ../01_概念策划/故事内核.md
    await writePublishWorkspace(projectRoot, parsed);
    const savedTitlesMd = readFileSync(path.join(pubDir, PUBLISH_MARKDOWN_FILES.titles), "utf8");
    expect(savedTitlesMd).toContain("../01_概念策划/故事内核.md");
    expect(savedTitlesMd).not.toContain("01_故事大纲.md");

    const reloaded = await readPublishWorkspace(projectRoot);
    expect(reloaded.platforms.youtube.title).toBe("The Rainy Pier | Original Noir Short");
    expect(reloaded.platforms.bilibili.tags).toEqual(["原创短片", "悬疑动画"]);
    expect(reloaded.platforms.youtube.tags).toEqual(["short film", "noir thriller", "detective story"]);
    expect(reloaded.cover.coverTitles.main).toBe("旧船票藏着谁的秘密");

    const verifyRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifyRes.issues).toEqual([]);

    // 2. 验证 draftPublishBundleFromStep1To3 跳过 01_自由抽卡沙盒.md
    writeFileSync(
      path.join(projectRoot, "01_概念策划", "01_自由抽卡沙盒.md"),
      "# 沙盒错误标题不应被采纳\n\n这是自由抽卡沙盒里的临时草稿句子。\n",
      "utf8",
    );
    writeFileSync(
      path.join(projectRoot, "01_概念策划", "剧本.md"),
      "# 真正短片主标题\n\n类型：悬疑短片\n\n真正的正式剧本故事主线。\n",
      "utf8",
    );
    const drafted = await draftPublishBundleFromStep1To3(projectRoot);
    expect(drafted.platforms.douyin.title).toContain("真正短片主标题");
    expect(drafted.platforms.douyin.title).not.toContain("沙盒错误标题");
  });

  it("U2-04: 只读模式下 POST /api/extensions/generation/dreamina/auth/start 返回 write-mode-readonly 且绝不调用 startLogin", async () => {
    const startLogin = vi.fn(async () => ({
      status: "pending" as const,
      deviceCode: "dev-should-not-run",
      message: "started",
    }));
    const fakeDreamina = {
      startLogin,
    } as unknown as DreaminaGenerationPlatform;

    const settings = createSettingsRuntime({ directory: null });
    await settings.save({
      writeMode: "readonly",
      generationExtension: { enabled: true, provider: "dreamina" },
    });
    const session = createProjectSession({
      settings,
      dreaminaPlatform: fakeDreamina,
    });
    const config: AccessConfig = { token: `tok-u2-04-${randomUUID().slice(0, 8)}`, allowedOrigins: [] };
    const server = createServer(createRequestHandler(config, session));
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    runningServers.push({
      server,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    });

    const res = await fetch(`http://127.0.0.1:${port}/api/extensions/generation/dreamina/auth/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const body = (await res.json()) as { ok: boolean; error?: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe("write-mode-readonly");
    expect(startLogin).not.toHaveBeenCalled();
  });

  it("U2-10: planning-service 对齐前端支持 #### 与加粗 **第 N 场 / 场景 N** 标题编辑与编号递增", async () => {
    const projectRoot = await createTempProject("u2-10");
    const scriptRel = "01_概念策划/剧本.md";
    const scriptAbs = path.join(projectRoot, scriptRel);
    const initialScript = [
      "# 雨夜测试剧本",
      "",
      "#### **第 1 场 雨夜码头**",
      "",
      "旧正文一。",
      "",
      "### **场景 2：旧茶馆**",
      "",
      "旧正文二。",
      "",
    ].join("\n");
    writeFileSync(scriptAbs, initialScript, "utf8");

    // 编辑第 3 行（#### **第 1 场 雨夜码头**）
    const edit1 = await savePlanningDocument(projectRoot, {
      relPath: scriptRel,
      baseSha256: sha256(initialScript),
      sceneEdit: {
        headingLine: 3,
        nextHeading: "暴雨码头",
        nextBody: "更新后的第一场正文。",
      },
    });
    expect(edit1.status).toBe("saved");
    if (edit1.status !== "saved") return;
    expect(edit1.content).toContain("#### 第 1 场 暴雨码头");
    expect(edit1.content).toContain("更新后的第一场正文。");

    // 编辑第 7 行（### **场景 2：旧茶馆**）
    const linesAfter1 = edit1.content.split("\n");
    const scene2Line = linesAfter1.findIndex((line) => line.includes("场景 2")) + 1;
    expect(scene2Line).toBeGreaterThan(0);
    const edit2 = await savePlanningDocument(projectRoot, {
      relPath: scriptRel,
      baseSha256: edit1.sha256,
      sceneEdit: {
        headingLine: scene2Line,
        nextBody: "更新后的第二场正文。",
      },
    });
    expect(edit2.status).toBe("saved");
    if (edit2.status !== "saved") return;
    expect(edit2.content).toContain("更新后的第二场正文。");

    // 新增场次编号正确递增为第 3 场
    const createdScene = await createPlanningItem(projectRoot, {
      kind: "scene",
      title: "尾声天亮",
      summary: "雨停天亮。",
    });
    expect(createdScene.kind).toBe("scene");
    expect(createdScene.sceneNumber).toBe(3);
  });

  it("U2-13: 歧义传统 @名称三视图 不挂靠错误 entityId 且 patchDanglingOccurrencesOutsideAuto / resolveDanglingSettingRef 可靠替换传统与新语法引用", async () => {
    // 1. 纯函数级验证：同时替换 [@...](ref:...) 与传统 @名称三视图/场景图/道具图/风格图，保护 avw:auto 区块
    const mixedContent = [
      "<!-- avw:auto:start name=自动块 -->",
      "- 自动块内 @阿岚三视图 与 [@阿岚](ref:chr-aaaaaaaaaaaaaaaaaaaaaaaa) 不得被改写",
      "<!-- avw:auto:end name=自动块 -->",
      "",
      "- 画面与动作：@阿岚三视图 推门走进 @茶馆场景图，手里拿着 @折扇道具图，延续 @胶片风格图，同时保留 [@阿岚](ref:chr-aaaaaaaaaaaaaaaaaaaaaaaa)。",
    ].join("\n");

    const patchedByToken = patchDanglingOccurrencesOutsideAuto(
      mixedContent,
      "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
      "@阿岚三视图",
      () => "[@阿岚新](ref:chr-bbbbbbbbbbbbbbbbbbbbbbbb)",
    );
    expect(patchedByToken.count).toBe(1);
    expect(patchedByToken.after).toContain("自动块内 @阿岚三视图");
    expect(patchedByToken.after).toContain("画面与动作：[@阿岚新](ref:chr-bbbbbbbbbbbbbbbbbbbbbbbb) 推门走进");

    // 当调用方传实体 ID + fallbackLegacyNames 时，同时命中 ref: 和传统 @阿岚三视图（不重复漏换）
    const patchedMixed = patchDanglingOccurrencesOutsideAuto(
      mixedContent,
      "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
      "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
      () => "[@阿岚改绑](ref:chr-cccccccccccccccccccccccc)",
      { fallbackLegacyNames: ["阿岚"] },
    );
    expect(patchedMixed.count).toBe(2);
    expect(patchedMixed.after).toContain("自动块内 @阿岚三视图 与 [@阿岚](ref:chr-aaaaaaaaaaaaaaaaaaaaaaaa)");
    expect(patchedMixed.after).toContain("画面与动作：[@阿岚改绑](ref:chr-cccccccccccccccccccccccc) 推门走进");
    expect(patchedMixed.after).toContain("同时保留 [@阿岚改绑](ref:chr-cccccccccccccccccccccccc)。");

    // 1b. 阻断项 2 回归：合法 [@老陈三视图](ref:chr-aaaa...) 与传统 @老陈三视图、同名悬空 ID [@老陈](ref:chr-dddd...) 共存时，
    // 合法实体引用 100% 保持原样，严禁被第二遍传统 @ 扫描破坏成嵌套 [[@...]]
    const validLaochenId = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    const danglingLaochenId = "chr-dddddddddddddddddddddddd";
    const newLaochenId = "chr-eeeeeeeeeeeeeeeeeeeeeeee";
    const coexistText = [
      "# 分镜-01",
      "",
      `- 画面与动作：合法 [@老陈三视图](ref:${validLaochenId}) 与传统 @老陈三视图 并肩站在雨里，旁边是悬空 [@老陈](ref:${danglingLaochenId})。`,
    ].join("\n");

    const patchedLegacyOnly = patchDanglingOccurrencesOutsideAuto(
      coexistText,
      "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
      "@老陈三视图",
      () => `[@老陈新](ref:${newLaochenId})`,
    );
    expect(patchedLegacyOnly.count).toBe(1);
    expect(patchedLegacyOnly.after).toContain(`合法 [@老陈三视图](ref:${validLaochenId})`);
    expect(patchedLegacyOnly.after).toContain(`与传统 [@老陈新](ref:${newLaochenId}) 并肩`);
    expect(patchedLegacyOnly.after).toContain(`悬空 [@老陈](ref:${danglingLaochenId})`);
    expect(patchedLegacyOnly.after).not.toContain("[[@");

    const patchedDanglingWithFallback = patchDanglingOccurrencesOutsideAuto(
      coexistText,
      "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
      danglingLaochenId,
      () => `[@老陈新](ref:${newLaochenId})`,
      { fallbackLegacyNames: ["老陈"] },
    );
    expect(patchedDanglingWithFallback.count).toBe(2);
    expect(patchedDanglingWithFallback.after).toContain(`合法 [@老陈三视图](ref:${validLaochenId})`);
    expect(patchedDanglingWithFallback.after).toContain(`与传统 [@老陈新](ref:${newLaochenId}) 并肩`);
    expect(patchedDanglingWithFallback.after).toContain(`悬空 [@老陈新](ref:${newLaochenId})。`);
    expect(patchedDanglingWithFallback.after).not.toContain("[[@");

    // 2. 端到端验证：歧义传统 @阿岚三视图 在 storyboard-review 中 entityId 为 null，通过 resolveDanglingSettingRef 改绑真实落盘
    const projectRoot = await createTempProject("u2-13");
    const chr1 = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    const chr2 = "chr-bbbbbbbbbbbbbbbbbbbbbbbb";
    const alanDir = path.join(projectRoot, "02_世界设定", "角色", "阿岚");
    const alanOldDir = path.join(projectRoot, "02_世界设定", "角色", "阿岚老年版");
    mkdirSync(alanDir, { recursive: true });
    mkdirSync(alanOldDir, { recursive: true });
    writeFileSync(
      path.join(alanDir, "00_阿岚.md"),
      [
        "# 阿岚",
        `- ID：${chr1}`,
        "- 核心身份：主角年轻态",
        "- 三视图引用：@阿岚三视图",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(alanOldDir, "00_阿岚老年版.md"),
      [
        "# 阿岚老年版",
        `- ID：${chr2}`,
        "- 核心身份：主角老年态",
        "- 三视图引用：@阿岚老年版三视图",
        "",
      ].join("\n"),
      "utf8",
    );

    // 写入两条同名 displayName="阿岚" 的媒体记录，触发 matches.ambiguousTokens.has("@阿岚三视图")
    for (const [id, dirRel, dirAbs, verFile] of [
      [chr1, "02_世界设定/角色/阿岚", alanDir, "alan1.png"],
      [chr2, "02_世界设定/角色/阿岚老年版", alanOldDir, "alan2.png"],
    ] as const) {
      writeFileSync(path.join(dirAbs, verFile), PNG);
      const desc = (await describeMediaFile(path.join(dirAbs, verFile)))!;
      await writeMediaRecord(projectRoot, {
        identity: { category: "character", objectId: id, purpose: "三视图", mediaDir: dirRel },
        displayName: "阿岚",
        source: "imported",
        currentSelection: verFile,
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: verFile,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "accepted",
            selected: true,
            bytes: desc.bytes,
            sha256: desc.sha256,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001：歧义引用测试\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：10秒\n",
      "utf8",
    );
    const sbAbs = path.join(shotDir, "分镜-01.md");
    writeFileSync(
      sbAbs,
      "# 分镜-01\n\n## 一、本段画面与动作\n\n- 景别与视角：近景。\n- 画面与动作：@阿岚三视图 转身回头。\n",
      "utf8",
    );
    await assembleContentTree(projectRoot, { skipBackup: true });

    const source = await createCliProjectDataSource(projectRoot);
    const reviewBefore = await readStoryboardReview(projectRoot, source.snapshot);
    const shotBefore = reviewBefore.scenes[0]?.groups[0]?.shots.find((s) => s.shotId === "shot-001");
    const ambRef = shotBefore?.settingReferences.find((ref) => ref.token === "@阿岚三视图");
    expect(ambRef?.statusKind).toBe("ambiguous");
    expect(ambRef?.entityId).toBeNull();
    expect(ambRef?.objectId).toBeNull();

    // 使用 token 改绑 -> 真实替换为 [@阿岚](ref:chr1)
    const resolved = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId: "shot-001",
      danglingRef: "@阿岚三视图",
      displayName: "阿岚",
      action: "rebind",
      targetEntityId: chr1,
    });
    expect(resolved.updatedFiles.length).toBeGreaterThanOrEqual(1);
    const sbAfter = readFileSync(sbAbs, "utf8");
    expect(sbAfter).toContain(`[@阿岚](ref:${chr1})`);
    expect(sbAfter).not.toContain("@阿岚三视图");
  });

  it("A2-13 安全加固回归：setting-media 严格拦截 Junction/symlink 逃逸、../ fileName、前导 / 绝对路径与 //host UNC 路径", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "r1b-a2-13-sec-"));
    createdRoots.push(sandbox);
    const projectRoot = await createProject({
      targetRoot: sandbox,
      projectName: "a2-13-sec-proj",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });

    // 在项目根外部放置真实 PNG（模拟攻击目标）
    const outsideDir = path.join(sandbox, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    const outsidePng = path.join(outsideDir, "secret.png");
    writeFileSync(outsidePng, PNG);
    const outsideDesc = (await describeMediaFile(outsidePng))!;

    // 同时在项目根内放置 foo/bar.png 和 host/share/a.png，验证前导 `/` 与 `//host` 绝不被剥离前导斜杠而误命中项目内文件
    mkdirSync(path.join(projectRoot, "foo"), { recursive: true });
    writeFileSync(path.join(projectRoot, "foo", "bar.png"), PNG);
    mkdirSync(path.join(projectRoot, "host", "share"), { recursive: true });
    writeFileSync(path.join(projectRoot, "host", "share", "a.png"), PNG);

    const stateId = "sta-222222222222222222222222";

    // Case 1: NTFS Junction / 目录符号链接逃逸
    const chrJunction = "chr-111111111111111111111111";
    const mediaRoot = path.join(projectRoot, "02_世界设定", "_媒体");
    mkdirSync(mediaRoot, { recursive: true });
    const junctionDir = path.join(mediaRoot, "角色-escape");
    symlinkSync(outsideDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
    const junctionIdentity = settingMediaIdentity("foundation", chrJunction)!;
    await writeMediaRecord(projectRoot, {
      identity: { ...junctionIdentity, mediaDir: "02_世界设定/_媒体/角色-escape" },
      displayName: "越界角色",
      source: "imported",
      currentSelection: "secret.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "secret.png",
          mediaDir: "02_世界设定/_媒体/角色-escape",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: outsideDesc.bytes,
          sha256: outsideDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const chainJunction = await readSettingMediaChain(projectRoot, {
      kind: "state",
      stableId: stateId,
      baseStableId: chrJunction,
    });
    expect(chainJunction.ok).toBe(true);
    if (chainJunction.ok) {
      expect(chainJunction.base?.absolutePath).toBeUndefined();
    }
    const foundationJunction = await readSettingMediaChain(projectRoot, {
      kind: "foundation",
      stableId: chrJunction,
    });
    expect(foundationJunction.ok).toBe(true);
    if (foundationJunction.ok) {
      expect(foundationJunction.own?.selected?.readable).toBe(false);
      expect(foundationJunction.own?.selected?.absolutePath).toBe("");
    }
    const planJunction = await buildSettingGenerationPlan(projectRoot, {
      kind: "state",
      stableId: stateId,
      baseStableId: chrJunction,
      model: "lib-prism",
      prompt: "保持 {{Image 1}} 一致",
      params: { ratio: "16:9", count: 1 },
    });
    expect(planJunction.ok).toBe(false);
    if (!planJunction.ok) expect(planJunction.code).toBe("base-file-missing");

    // Case 2: candidate.fileName 含 `../` 逃逸到项目根外
    const chrDotDot = "chr-222222222222222222222222";
    const dotDotFileName = "../../../../outside-secret/secret.png";
    await writeMediaRecord(projectRoot, {
      identity: settingMediaIdentity("foundation", chrDotDot)!,
      displayName: "穿越文件名",
      source: "imported",
      currentSelection: dotDotFileName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: dotDotFileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: outsideDesc.bytes,
          sha256: outsideDesc.sha256,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const foundationDotDot = await readSettingMediaChain(projectRoot, {
      kind: "foundation",
      stableId: chrDotDot,
    });
    expect(foundationDotDot.ok).toBe(true);
    if (foundationDotDot.ok) {
      expect(foundationDotDot.own?.selected?.readable).toBe(false);
      expect(foundationDotDot.own?.selected?.absolutePath).toBe("");
    }
    const planDotDot = await buildSettingGenerationPlan(projectRoot, {
      kind: "state",
      stableId: stateId,
      baseStableId: chrDotDot,
      model: "lib-prism",
      prompt: "保持 {{Image 1}} 一致",
      params: { ratio: "16:9", count: 1 },
    });
    expect(planDotDot.ok).toBe(false);
    if (!planDotDot.ok) expect(planDotDot.code).toBe("base-file-missing");

    // Case 3: 前导 `/` POSIX 绝对路径 `/foo/bar.png` 与 UNC 路径 `//host/share/a.png`
    for (const [chrId, maliciousRel, fileName] of [
      ["chr-333333333333333333333333", "/foo/bar.png", "bar.png"],
      ["chr-444444444444444444444444", "//host/share/a.png", "a.png"],
    ] as const) {
      await writeMediaRecord(projectRoot, {
        identity: settingMediaIdentity("foundation", chrId)!,
        displayName: "绝对路径测试",
        source: "imported",
        currentSelection: fileName,
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName,
            relativePath: maliciousRel,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "accepted",
            selected: true,
            bytes: outsideDesc.bytes,
            sha256: outsideDesc.sha256,
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const chain = await readSettingMediaChain(projectRoot, {
        kind: "foundation",
        stableId: chrId,
      });
      expect(chain.ok).toBe(true);
      if (chain.ok) {
        expect(chain.own?.selected?.readable, maliciousRel).toBe(false);
        expect(chain.own?.selected?.absolutePath, maliciousRel).toBe("");
      }
      const plan = await buildSettingGenerationPlan(projectRoot, {
        kind: "state",
        stableId: stateId,
        baseStableId: chrId,
        model: "lib-prism",
        prompt: "保持 {{Image 1}} 一致",
        params: { ratio: "16:9", count: 1 },
      });
      expect(plan.ok, maliciousRel).toBe(false);
      if (!plan.ok) expect(plan.code, maliciousRel).toBe("base-file-missing");
    }
  });
});
