import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import {
  analyzePlanningImpact,
  createPlanningItem,
  resolvePlanningConflict,
  savePlanningDocument,
  togglePlanningResearch,
} from "../src/service/project/planning-service.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { updateShotSettingRef } from "../src/service/project/storyboard-write.js";
import { parseStoryCoreFields, parseScriptHeaderFields, sha256HexSync } from "../src/ui/lib/steps13-client.js";
import { parseScriptDocument } from "../src/ui/lib/script-document.js";

const CHR_ID = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const SCN_ID = "scn-bbbbbbbbbbbbbbbbbbbbbbbb";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function seedPlanningAndStoryboardProject(prefix = "avw-ui3a-"): Promise<string> {
  const rootParent = path.join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(rootParent, { recursive: true });
  cleanups.push(async () => rm(rootParent, { recursive: true, force: true }));

  const projectRoot = await createProject({
    targetRoot: rootParent,
    projectName: "ui3a-test",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });

  await writeFile(
    path.join(projectRoot, "01_概念策划/故事内核.md"),
    [
      "# 故事内核",
      "",
      "## 一、项目基础",
      "",
      "- 项目名称：云上早市",
      "- 项目类型：奇幻短片",
      "- 目标时长：3 分钟",
      "- 输出规格：16:9",
      "- 一句话梗概：修伞匠在云雾早市寻找失落的铜铃。",
      "",
      "## 二、叙事基线",
      "",
      "- 核心主题：告别胆怯",
      "- 核心冲突：修伞匠害怕离开小镇。",
      "- 主角目标：找回祖传铜铃",
      "- 主要阻碍：早市散场前雾气消散",
      "- 结尾意图：鼓起勇气踏入新街区",
      "- 状态变化曲线：胆怯退缩 → 愿意迈步",
      "",
      "## 五、结构锚点",
      "",
      "- 开端：修伞铺清晨闻声",
      "- 发展：追入早市人群",
      "- 高潮：铜灯点亮云海",
      "- 结局：拎伞远行",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(projectRoot, "01_概念策划/剧本.md"),
    [
      "# 云上早市",
      "",
      "## 类型",
      "",
      "奇幻短片",
      "",
      "## 一句话故事",
      "",
      "清晨云雾中的老街奇遇。",
      "",
      "## 第 1 场 修伞铺",
      "",
      "内景 清晨",
      "",
      "沈安擦拭桌面铜灯，窗外传来叫卖声。",
      "",
      "小满：沈安哥，天上开早市啦。",
      "",
      "## 第 2 场 青石阶",
      "",
      "外景 清晨",
      "",
      "两人沿着雾气弥漫的石阶往上走，准备去见卖风人。",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定/角色/沈安"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定/角色/沈安/00_沈安.md"),
    [
      "# 沈安",
      `- ID：${CHR_ID}`,
      "- 主角色：是",
      "- 核心特征：青年修伞匠，青灰粗布衫。",
      "- 三视图引用：@沈安三视图",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定/场景/修伞铺"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定/场景/修伞铺/00_修伞铺.md"),
    [
      "# 修伞铺",
      `- ID：${SCN_ID}`,
      "- 需要场景图：是",
      "- 环境描述：木质老铺，纸伞悬梁。",
      "- 场景图引用：@修伞铺场景图",
      "",
    ].join("\n"),
    "utf8",
  );

  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await mkdir(shotDir, { recursive: true });
  await writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：开场点灯",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "- 对应剧本：`01_概念策划/剧本.md`（6-13）",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      "```text",
      `[@沈安](ref:${CHR_ID}) 在修伞铺点燃铜灯。`,
      "```",
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：点灯",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别：中景",
      "- 机位与角度：平视室内",
      "- 画面与动作：沈安俯身拧亮桌上铜灯。",
      "- 运镜类型：固定",
      "- 运镜描述：机位保持稳定",
      "- 声音：火柴划燃与铜灯轻响",
      "- 分镜时长：7 秒",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：灯芯亮起瞬间",
      "",
      "```text",
      "Medium shot in workshop lighting brass lamp.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：中景，机位保持稳定，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(shotDir, "分镜-02.md"),
    [
      "# 分镜-02：闻声抬头",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别：近景",
      "- 机位与角度：微仰",
      "- 画面与动作：沈安听见叫卖声缓缓抬头看窗外。",
      "- 运镜类型：推",
      "- 运镜描述：缓慢推近面部表情",
      "- 声音：远处隐约叫卖声",
      "- 分镜时长：9 秒",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 2",
      "- 关键时刻：目光转向窗棂",
      "",
      "```text",
      "Close up looking toward window.",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头2：近景，缓慢推近面部表情，无配乐，无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  await assembleContentTree(projectRoot);
  return projectRoot;
}

describe("UI-3A Step 1 & Step 3 服务端与 HTTP 接口", () => {
  it("client sha256HexSync 与 Node sha256Of 对中英文、换行与空串完全一致", () => {
    for (const sample of ["", "hello world", "# 云上早市\n\n修伞匠害怕离开小镇。\n", "line1\r\nline2"]) {
      expect(sha256HexSync(sample)).toBe(sha256Of(sample));
    }
  });

  it("Step 1：支持故事内核结构化直写、逐场修改、写前快照、3-way SHA256 冲突及三选一解决", async () => {
    const projectRoot = await seedPlanningAndStoryboardProject();
    const kernelAbs = path.join(projectRoot, "01_概念策划/故事内核.md");
    const kernelBefore = await readFile(kernelAbs, "utf8");

    const parsedBefore = parseStoryCoreFields(kernelBefore);
    expect(parsedBefore.projectName).toBe("云上早市");
    expect(parsedBefore.coreConflict).toBe("修伞匠害怕离开小镇。");

    // 1. 直接结构化保存故事内核（含状态变化曲线）并生成写前快照
    const savedCore = await savePlanningDocument(projectRoot, {
      relPath: "01_概念策划/故事内核.md",
      baseSha256: sha256Of(kernelBefore),
      baseContent: kernelBefore,
      storyCore: {
        coreConflict: "害怕跨出老街，却又向往云海。",
        stateCurve: "拘谨退缩 → 主动告别 → 迈出小镇",
      },
    });
    expect(savedCore.status).toBe("saved");
    if (savedCore.status !== "saved") throw new Error("expected saved");
    expect(existsSync(path.join(projectRoot, savedCore.snapshotRelPath))).toBe(true);
    expect(savedCore.snapshotRelPath).toContain(".cranefilm/snapshots/planning/");
    expect(parseStoryCoreFields(savedCore.content).coreConflict).toBe("害怕跨出老街，却又向往云海。");
    expect(parseStoryCoreFields(savedCore.content).stateCurve).toBe("拘谨退缩 → 主动告别 → 迈出小镇");
    expect(parseStoryCoreFields(savedCore.content).projectName).toBe("云上早市");

    // 2. M2 & M3：修改剧本抬头输出标准 ## 类型 / ## 一句话故事（同时兼容旧列表读取），且编辑场名自动保留场次前缀
    const scriptAbs = path.join(projectRoot, "01_概念策划/剧本.md");
    const scriptBefore = await readFile(scriptAbs, "utf8");
    const parsedLegacyHeader = parseScriptHeaderFields("# 旧剧\n\n- 作品类型：旧类型\n- 一句话梗概：旧梗概\n\n## 第 1 场 甲\n");
    expect(parsedLegacyHeader).toEqual({ title: "旧剧", workType: "旧类型", logline: "旧梗概" });

    const savedHeader = await savePlanningDocument(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      baseSha256: sha256Of(scriptBefore),
      baseContent: scriptBefore,
      scriptHeader: { title: "云上早市·修订版", workType: "现实奇幻", logline: "少年踏出老街。" },
    });
    expect(savedHeader.status).toBe("saved");
    if (savedHeader.status !== "saved") throw new Error("expected saved");
    expect(savedHeader.content).toContain("## 类型\n\n现实奇幻");
    expect(savedHeader.content).toContain("## 一句话故事\n\n少年踏出老街。");
    const parsedByScriptDoc = parseScriptDocument(savedHeader.content);
    expect(parsedByScriptDoc.type).toBe("现实奇幻");
    expect(parsedByScriptDoc.logline).toBe("少年踏出老街。");
    expect(parseScriptHeaderFields(savedHeader.content)).toEqual({
      title: "云上早市·修订版",
      workType: "现实奇幻",
      logline: "少年踏出老街。",
    });

    const scene1Line = parsedByScriptDoc.scenes[0]!.line;
    const savedScene = await savePlanningDocument(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      baseSha256: savedHeader.sha256,
      baseContent: savedHeader.content,
      sceneEdit: {
        headingLine: scene1Line,
        // 故意仅传新场名不带「第 1 场」前缀，服务端必须自动保留场头前缀防失踪
        nextHeading: "夜晚修伞铺",
        nextBody: "内景 清晨\n\n沈安点亮桌面铜灯，雨水滴在瓦檐上。",
      },
    });
    expect(savedScene.status).toBe("saved");
    if (savedScene.status !== "saved") throw new Error("expected saved");
    expect(savedScene.content).toContain("## 第 1 场 夜晚修伞铺");
    expect(savedScene.content).toContain("雨水滴在瓦檐上。");
    expect(savedScene.content).toContain("## 第 2 场 青石阶");
    expect(parseScriptDocument(savedScene.content).scenes[0]?.place).toBe("夜晚修伞铺");

    // 3. 模拟外部改写磁盘 -> 触发 3-way 冲突 -> keep-disk / merge 分别验证
    const staleBase = savedScene.content;
    const staleSha = savedScene.sha256;
    const diskEdit = staleBase.replace("青石阶", "云雾石阶");
    await writeFile(scriptAbs, diskEdit, "utf8");

    const conflictRes = await savePlanningDocument(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      baseSha256: staleSha,
      baseContent: staleBase,
      content: staleBase.replace("雨水滴在瓦檐上。", "雾气漫过门槛。"),
    });
    expect(conflictRes.status).toBe("conflict");
    if (conflictRes.status !== "conflict") throw new Error("expected conflict");
    expect(conflictRes.diskContent).toContain("云雾石阶");
    expect(conflictRes.incomingContent).toContain("雾气漫过门槛。");

    const kept = await resolvePlanningConflict(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      strategy: "keep-disk",
      expectedDiskSha256: conflictRes.diskSha256,
    });
    expect(kept.content).toContain("云雾石阶");

    const mergedText = conflictRes.diskContent.replace("雨水滴在瓦檐上。", "雾气漫过门槛。");
    const merged = await resolvePlanningConflict(projectRoot, {
      relPath: "01_概念策划/剧本.md",
      strategy: "merge",
      expectedDiskSha256: conflictRes.diskSha256,
      content: mergedText,
    });
    expect(merged.snapshotRelPath).toBeTruthy();
    const finalDisk = await readFile(scriptAbs, "utf8");
    expect(finalDisk).toContain("云雾石阶");
    expect(finalDisk).toContain("雾气漫过门槛。");
  });

  it("Step 1：新建场次/研究报告/补充材料、切换 researchEnabled 与 AI 查影响只读分析", async () => {
    const projectRoot = await seedPlanningAndStoryboardProject();
    const source = await createCliProjectDataSource(projectRoot);

    const addedScene = await createPlanningItem(projectRoot, {
      kind: "scene",
      title: "云端集市",
      setting: "外景",
      timeOfDay: "日出",
      summary: "摊贩在浮云木桥上摆出竹伞。",
    });
    expect(addedScene.sceneNumber).toBe(3);
    expect(addedScene.content).toContain("## 第 3 场 云端集市");

    const addedResearch = await createPlanningItem(projectRoot, {
      kind: "research",
      title: "徽州油纸伞工艺",
      summary: "记录传统竹骨与桐油制作来源 SRC-0001。",
    });
    expect(addedResearch.relPath).toBe("00_前期研究/徽州油纸伞工艺.md");
    expect(existsSync(path.join(projectRoot, addedResearch.relPath))).toBe(true);

    const addedOther = await createPlanningItem(projectRoot, {
      kind: "other",
      title: "创作备忘",
    });
    expect(addedOther.relPath).toBe("补充材料/创作备忘.md");

    // 拦截非法路径或受保护目录写操作（含 02-07 全部步骤目录、素材记录等）
    for (const protectedRel of [
      "../../outside.md",
      "03_分镜与镜头/x.md",
      "06_执行计划/00_执行计划.md",
      "07_发布物料/00_发布总表.md",
      "素材记录/记录.md",
    ]) {
      await expect(
        savePlanningDocument(projectRoot, {
          relPath: protectedRel,
          baseSha256: "a".repeat(64),
          content: "bad",
        }),
      ).rejects.toThrow();
    }

    // 新建剧本应输出标准 ## 类型 与 ## 一句话故事 小节格式
    await rm(path.join(projectRoot, "01_概念策划/剧本.md"));
    const recreatedScript = await createPlanningItem(projectRoot, {
      kind: "script",
      title: "新剧本",
      summary: "一段重写的旅程。",
    });
    expect(recreatedScript.content).toContain("## 类型\n\n故事短片");
    expect(recreatedScript.content).toContain("## 一句话故事\n\n一段重写的旅程。");
    expect(parseScriptDocument(recreatedScript.content).type).toBe("故事短片");

    // 切换 researchEnabled 并确认写入 project.config.yaml
    const toggledOn = await togglePlanningResearch(projectRoot, { enabled: true });
    expect(toggledOn.researchEnabled).toBe(true);
    expect(await readFile(path.join(projectRoot, "project.config.yaml"), "utf8")).toContain("enabled: true");
    const toggledOff = await togglePlanningResearch(projectRoot, { enabled: false });
    expect(toggledOff.researchEnabled).toBe(false);

    // 恢复标准 2 场剧本验证 AI 查影响支持未保存 sceneEdit 传入并波及关联同剧本场次
    await writeFile(
      path.join(projectRoot, "01_概念策划/剧本.md"),
      [
        "# 云上早市",
        "",
        "## 类型",
        "",
        "奇幻短片",
        "",
        "## 一句话故事",
        "",
        "清晨奇遇。",
        "",
        "## 第 1 场 修伞铺",
        "",
        "沈安点燃桌上铜灯。",
        "",
        "## 第 2 场 青石阶",
        "",
        "沈安拎着竹伞走上石阶。",
        "",
      ].join("\n"),
      "utf8",
    );
    const impact = await analyzePlanningImpact(projectRoot, source.snapshot, {
      relPath: "01_概念策划/剧本.md",
      sceneNumber: 1,
      sceneTitle: "修伞铺",
      sceneLineRange: { startLine: 11, endLine: 15 },
      sceneEdit: {
        headingLine: 11,
        nextHeading: "第 1 场 修伞铺",
        nextBody: "沈安放下铜灯与老竹伞。",
      },
    });
    expect(impact.affectedScenes.length).toBeGreaterThanOrEqual(2);
    expect(impact.affectedSettings.some((s) => s.name === "沈安")).toBe(true);
    expect(impact.affectedShots.some((s) => s.shotName.includes("开场点灯"))).toBe(true);

    // Minor 3 精确性：传入 sceneLineRange 分析第 2 场时，只提取第 2 场内的设定与词条，不得误报第 1/3 场共享的「沈安 / 老王」
    const threeSceneScript = [
      "# 云上早市",
      "",
      "## 类型",
      "",
      "奇幻短片",
      "",
      "## 一句话故事",
      "",
      "清晨奇遇。",
      "",
      "## 第 1 场 修伞铺",
      "",
      "老王：收伞了，沈安。",
      "",
      "## 第 2 场 茶馆",
      "",
      "阿梅：青瓷茶壶刚沏好新茶。",
      "",
      "## 第 3 场 老宅",
      "",
      "老王：沈安记得带铜灯。",
      "",
    ].join("\n");
    await writeFile(path.join(projectRoot, "01_概念策划/剧本.md"), threeSceneScript, "utf8");
    const scene2 = parseScriptDocument(threeSceneScript).scenes[1]!;
    const scopedImpact = await analyzePlanningImpact(projectRoot, source.snapshot, {
      relPath: "01_概念策划/剧本.md",
      sceneNumber: 2,
      sceneTitle: scene2.place,
      sceneLineRange: { startLine: scene2.line, endLine: scene2.endLine },
    });
    expect(scopedImpact.affectedScenes.map((s) => s.sceneNumber)).toEqual([2]);
    expect(scopedImpact.affectedSettings).toHaveLength(0);
    expect(scopedImpact.affectedShots).toHaveLength(0);
  });

  it("Step 3：readStoryboardReview 返回 total 与模型显示名；直接绑定/解绑世界设定并触发 pauseStaleBatchTasks", async () => {
    const projectRoot = await seedPlanningAndStoryboardProject();
    const source = await createCliProjectDataSource(projectRoot);

    // 1. readStoryboardReview 包含整镜合计 total 与 videoModelLimit.modelName
    const review = await readStoryboardReview(projectRoot, source.snapshot);
    const shot = review.scenes[0]!.groups[0]!.shots[0]!;
    expect(shot.duration.seconds).toBe(16);
    expect(shot.duration.total).toBe(16);
    expect(review.videoModelLimit?.maxSeconds).toBeTypeOf("number");
    expect(review.videoModelLimit?.modelName).toBeTruthy();

    // 2. 绑定第 2 步场景设定「修伞铺」
    const bound = await updateShotSettingRef(projectRoot, source.snapshot, {
      shotId: "shot-001",
      action: "bind",
      entityId: SCN_ID,
    });
    expect(bound.updatedFiles.length).toBe(1);
    expect(bound.snapshotRelPath).toContain(".cranefilm/snapshots/storyboard-refs/");
    expect(bound.shot?.settingReferences.some((r) => r.entityId === SCN_ID)).toBe(true);
    const summaryDisk = await readFile(path.join(projectRoot, shot.summaryRelPath), "utf8");
    expect(summaryDisk).toContain(`[@修伞铺](ref:${SCN_ID})`);

    // 3. 解绑角色设定「沈安」
    const unbound = await updateShotSettingRef(projectRoot, source.snapshot, {
      shotId: "shot-001",
      action: "unbind",
      entityId: CHR_ID,
    });
    expect(unbound.shot?.settingReferences.some((r) => r.entityId === CHR_ID)).toBe(false);
    const summaryAfterUnbind = await readFile(path.join(projectRoot, shot.summaryRelPath), "utf8");
    expect(summaryAfterUnbind).not.toContain(`(ref:${CHR_ID})`);
  });

  it("HTTP 白名单、405 错方法、zod.strict、只读保护与 pauseStaleBatchTasks 联动完整打通", async () => {
    const projectRoot = await seedPlanningAndStoryboardProject();
    const token = "token-ui3a-http";
    const session = createProjectSession();
    const config: AccessConfig = { token, allowedOrigins: [] };
    const handler = createRequestHandler(config, session);
    const server: Server = createServer(((req: unknown, res: unknown) => handler(req as never, res as never)) as never);
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    cleanups.push(() => new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    }));

    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // 1. 核对 main.ts 白名单在各路径仅放行精确方法，错方法直接被 HTTP 层 405 拦截
    for (const [wrongMethod, ep] of [
      ["GET", "/api/project/planning/save"],
      ["GET", "/api/project/planning/resolve-conflict"],
      ["GET", "/api/project/planning/create"],
      ["POST", "/api/project/planning/research-toggle"],
      ["GET", "/api/project/planning/impact"],
      ["GET", "/api/project/storyboard/setting-ref"],
    ] as const) {
      expect((await fetch(`${base}${ep}`, { method: wrongMethod, headers })).status).toBe(405);
    }

    expect((await fetch(`${base}/api/project/open`, { method: "POST", headers, body: JSON.stringify({ path: projectRoot }) })).status).toBe(200);
    // 观测真实 session.tasks.pauseStaleBatchTasks 调用（不改写业务磁盘流程）
    const pauseSpy = session.tasks !== null
      ? vi.spyOn(session.tasks, "pauseStaleBatchTasks").mockResolvedValue(2)
      : (() => {
          const fallback = vi.fn(async () => 2);
          Object.defineProperty(session, "tasks", { configurable: true, value: { pauseStaleBatchTasks: fallback } });
          return fallback;
        })();

    // 2. 错方法在项目已打开后同样返回 405
    expect((await fetch(`${base}/api/project/planning/save`, { method: "PUT", headers, body: "{}" })).status).toBe(405);
    expect((await fetch(`${base}/api/project/planning/research-toggle`, { method: "POST", headers, body: "{}" })).status).toBe(405);
    expect((await fetch(`${base}/api/project/storyboard/setting-ref`, { method: "DELETE", headers })).status).toBe(405);

    // 3. zod.strict() 拒绝多余字段返回 400
    const strictBad = await fetch(`${base}/api/project/planning/research-toggle`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true, extraHack: 123 }),
    });
    expect(strictBad.status).toBe(400);

    // 4. 正常调用 setting-ref bind -> 写盘并触发 pauseStaleBatchTasks
    const bindRes = await fetch(`${base}/api/project/storyboard/setting-ref`, {
      method: "POST",
      headers,
      body: JSON.stringify({ shotId: "shot-001", action: "bind", entityId: SCN_ID }),
    });
    const bindJson = (await bindRes.json()) as { ok: boolean; data: { updatedFiles: unknown[] } };
    expect(bindJson.ok).toBe(true);
    expect(bindJson.data.updatedFiles.length).toBe(1);
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // 5. 切换只读保护模式：写入接口拦截 write-mode-readonly，而只读 impact 分析仍可正常返回
    await fetch(`${base}/api/settings`, { method: "PUT", headers, body: JSON.stringify({ writeMode: "readonly" }) });
    for (const [method, ep, body] of [
      ["POST", "/api/project/planning/create", { kind: "other", title: "只读拦截测试" }],
      ["PUT", "/api/project/planning/research-toggle", { enabled: true }],
      ["POST", "/api/project/storyboard/setting-ref", { shotId: "shot-001", action: "unbind", entityId: CHR_ID }],
    ] as const) {
      const r = (await (await fetch(`${base}${ep}`, { method, headers, body: JSON.stringify(body) })).json()) as { ok: boolean; error: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe("write-mode-readonly");
    }

    const roImpact = (await (await fetch(`${base}/api/project/planning/impact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ relPath: "01_概念策划/剧本.md" }),
    })).json()) as { ok: boolean; data: { affectedShots: unknown[] } };
    expect(roImpact.ok).toBe(true);
    expect(roImpact.data.affectedShots.length).toBeGreaterThanOrEqual(1);
    // 确认快照目录未被只读新建污染
    const planningSnapFiles = await readdir(path.join(projectRoot, ".cranefilm/snapshots/planning")).catch(() => []);
    expect(planningSnapFiles).toHaveLength(0);
  });

  it("CR2 #5：写入后刷新期间切换项目，不得暂停新项目 B 的批量任务（project/prompt/generation 路由）", async () => {
    const projectRoot = await seedPlanningAndStoryboardProject("avw-cr2-route-race-");
    const session = createProjectSession();
    cleanups.push(async () => {
      await session.close();
    });
    const access: AccessConfig = {
      token: "cr2-race-token",
      allowedOrigins: [],
    };
    const handler = createRequestHandler(access, session);
    const server: Server = createServer(((req: unknown, res: unknown) => handler(req as never, res as never)) as never);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("server address unavailable");
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${access.token}`,
    };

    expect((await fetch(`${base}/api/project/open`, { method: "POST", headers, body: JSON.stringify({ path: projectRoot }) })).status).toBe(200);
    const projectASource = session.dataSource;
    const pauseA = vi.fn(async () => 1);
    const pauseB = vi.fn(async () => 1);
    const origRefresh = session.refreshProject.bind(session);
    const fakeTasksA = { pauseStaleBatchTasks: pauseA };
    const fakeTasksB = { pauseStaleBatchTasks: pauseB };
    const fakeSourceB = { snapshot: projectASource!.snapshot };

    let nextSwap = false;
    vi.spyOn(session, "refreshProject").mockImplementation(async () => {
      const res = await origRefresh();
      if (nextSwap) {
        nextSwap = false;
        Object.defineProperty(session, "dataSource", { configurable: true, get: () => fakeSourceB });
        Object.defineProperty(session, "tasks", { configurable: true, get: () => fakeTasksB });
      }
      return res;
    });

    const resetToA = () => {
      Object.defineProperty(session, "dataSource", { configurable: true, get: () => projectASource });
      Object.defineProperty(session, "tasks", { configurable: true, get: () => fakeTasksA });
      nextSwap = true;
    };

    // 1. project-routes.ts (/api/project/storyboard/setting-ref)
    resetToA();
    const projRes = await fetch(`${base}/api/project/storyboard/setting-ref`, {
      method: "POST",
      headers,
      body: JSON.stringify({ shotId: "shot-001", action: "bind", entityId: SCN_ID }),
    });
    expect(((await projRes.json()) as { ok: boolean }).ok).toBe(true);
    expect(pauseA).not.toHaveBeenCalled();
    expect(pauseB).not.toHaveBeenCalled();

    // 2. prompt-routes.ts (/api/project/prompts/step4/save)
    resetToA();
    const promptRes = await fetch(`${base}/api/project/prompts/step4/save`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        assembledPrompt: "晨光微亮，铜灯映照木桌。",
        manualEdit: true,
      }),
    });
    expect(((await promptRes.json()) as { ok: boolean }).ok).toBe(true);
    expect(pauseA).not.toHaveBeenCalled();
    expect(pauseB).not.toHaveBeenCalled();

    // 3. generation-routes.ts (/api/project/setting-media/adopt)
    resetToA();
    const png1x1Base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const genRes = await fetch(`${base}/api/project/setting-media/adopt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "foundation",
        stableId: CHR_ID,
        bytesBase64: png1x1Base64,
        fileName: "cr2-race.png",
      }),
    });
    expect(((await genRes.json()) as { ok: boolean }).ok).toBe(true);
    expect(pauseA).not.toHaveBeenCalled();
    expect(pauseB).not.toHaveBeenCalled();
  });
});
