import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import fs from "fs-extra";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT_MS = 60000;

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const cliRoot = path.resolve(__dirname, "..");

let cliBuildDir = "";
let cliEntryPath = "";
const tempRoots: string[] = [];

async function runCli(
  args: string[],
  cwd: string
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntryPath, ...args], {
      cwd,
      env: { ...process.env, FORCE_COLOR: "0" }
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | null; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? ""
    };
  }
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

// 1x1 最小有效 PNG 字节模板，通过尾部附加唯一注释确保每个测试样本拥有独立 SHA-256。
const BASE_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

async function writeSamplePng(filePath: string, tag: string): Promise<void> {
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, Buffer.concat([BASE_PNG_BYTES, Buffer.from(tag, "utf8")]));
}

beforeAll(async () => {
  cliBuildDir = await fs.mkdtemp(path.join(cliRoot, ".tmp-integration-cli-"));
  const prevCwd = process.cwd();
  process.chdir(cliRoot);
  try {
    await build({
      entry: ["src/index.ts"],
      format: ["esm"],
      dts: false,
      clean: true,
      outDir: cliBuildDir,
      silent: true,
      target: "es2022",
      tsconfig: "tsconfig.build.json"
    });
  } finally {
    process.chdir(prevCwd);
  }
  cliEntryPath = path.join(cliBuildDir, "index.js");
}, TEST_TIMEOUT_MS);

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

afterAll(async () => {
  if (cliBuildDir) {
    await fs.remove(cliBuildDir);
  }
});

describe("workflow-next Phase 3 cross-module CLI integration", () => {
  test(
    "runs end-to-end agile flow: init -> sync -> media import-batch -> content assemble -> media mark-generated -> verify -> doctor --freshness",
    async () => {
      const workspaceRoot = await createTempDir("avw-phase3-e2e-");
      const projectName = "agile-e2e-demo";
      const projectRoot = path.join(workspaceRoot, projectName);

      // 1. init --profile agile --keyframe-mode on_demand --aspect-ratio 21:9
      const initResult = await runCli(
        [
          "init",
          "--name",
          projectName,
          "--ide",
          "codex",
          "--image",
          "midjourney",
          "--video",
          "seedance",
          "--profile",
          "agile",
          "--keyframe-mode",
          "on_demand",
          "--aspect-ratio",
          "21:9"
        ],
        workspaceRoot
      );
      expect(initResult.code, initResult.stderr).toBe(0);

      const rawConfig = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
      const parsedConfig = parseYaml(rawConfig) as Record<string, unknown>;
      expect(parsedConfig["aspect_ratio"]).toBe("21:9");
      expect((parsedConfig["workflow"] as Record<string, unknown>)["profile"]).toBe("agile");
      expect((parsedConfig["workflow"] as Record<string, unknown>)["keyframe_mode"]).toBe("on_demand");

      // 敏捷初始化目录与 2 文件共享工作区校验（D64）
      expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "00_设定总表.md"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "道具"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "05_视频生成", "_衔接帧"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "06_执行计划", "包装物料"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "06_执行计划", "03_剪映后期剪辑清单.md"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, "工作记录", "修改提案", "PROPOSAL-0000_模板.md"))).toBe(false);

      const workspaceFiles = (await fs.readdir(path.join(projectRoot, "文档", "智能体工作区"))).sort();
      expect(workspaceFiles).toEqual(["入口说明.md", "边界与交接.md"]);

      // 2. sync --ide codex 保持 2 文件结构
      const syncResult = await runCli(["sync", "--ide", "codex", "--project", projectRoot], repoRoot);
      expect(syncResult.code, syncResult.stderr).toBe(0);
      expect((await fs.readdir(path.join(projectRoot, "文档", "智能体工作区"))).sort()).toEqual([
        "入口说明.md",
        "边界与交接.md"
      ]);

      // 3. media import-batch（多视角 active_variants[]、单资产独立 v001、@道具图、@衔接帧）
      const batchSourceDir = await createTempDir("avw-phase3-batch-");
      await writeSamplePng(path.join(batchSourceDir, "老陈_鸭舌帽三视图.png"), "chen-triview");
      await writeSamplePng(path.join(batchSourceDir, "老陈_室内道具.png"), "chen-prop");
      await writeSamplePng(path.join(batchSourceDir, "旧茶壶_特写道具.png"), "teapot-prop");
      await writeSamplePng(path.join(batchSourceDir, "禁用道具_测试道具.png"), "forbidden-prop");
      await writeSamplePng(path.join(batchSourceDir, "门厅场景.png"), "hall-scene");
      await writeSamplePng(path.join(batchSourceDir, "场001尾帧衔接帧.png"), "transition-001");

      const importResult = await runCli(
        ["media", "import-batch", batchSourceDir, "--project", projectRoot, "--approve", "--enable"],
        repoRoot
      );
      expect(importResult.code, importResult.stderr).toBe(0);

      // 独立 v001 版本号与目录归属断言（D64 单实体一目录，无 _媒体/ 子目录）
      const propDirFiles = await fs.readdir(path.join(projectRoot, "02_世界设定", "道具", "老陈_室内"));
      const teapotDirFiles = await fs.readdir(path.join(projectRoot, "02_世界设定", "道具", "旧茶壶_特写"));
      expect(propDirFiles.some((name) => name.includes("老陈_室内") && name.includes("_v001_c01.png"))).toBe(true);
      expect(teapotDirFiles.some((name) => name.includes("旧茶壶_特写") && name.includes("_v001_c01.png"))).toBe(true);

      const transitionDirFiles = await fs.readdir(path.join(projectRoot, "05_视频生成", "_衔接帧"));
      expect(transitionDirFiles.some((name) => name.includes("场001尾帧") && name.includes("_v001_c01.png"))).toBe(true);
      const worldRootEntries = await fs.readdir(path.join(projectRoot, "02_世界设定"));
      expect(worldRootEntries).not.toContain("_媒体");
      expect(worldRootEntries).not.toContain("衔接帧");

      // 验证素材记录中的 active_variants[] 写入与 known_defects 注入
      const recordsDir = path.join(projectRoot, "素材记录");
      const recordFiles = await fs.readdir(recordsDir);
      const chenPropRecordName = recordFiles.find((name) => name.includes("老陈_室内") && name.endsWith(".md"));
      expect(chenPropRecordName).toBeDefined();
      const chenPropRecordPath = path.join(recordsDir, chenPropRecordName!);
      let chenPropRecordRaw = await fs.readFile(chenPropRecordPath, "utf8");
      expect(chenPropRecordRaw).toContain("启用清单:");
      expect(chenPropRecordRaw).toContain("已审可用");
      // 给该素材补充一条 known_defects（已知瑕疵）以验证向 Step 5 负面约束的透传
      chenPropRecordRaw = chenPropRecordRaw.replace(
        "    选用: 是",
        "    选用: 是\n    已知瑕疵:\n      - 茶几边缘反光过亮"
      );
      await fs.writeFile(chenPropRecordPath, chenPropRecordRaw, "utf8");

      // 4. 构造 Step 0 外链、Step 1 决策/剧本、Step 2 声明与 Step 3 内容树（含 007a 插镜、引号断句、负面透传、严格 @ 作用域、EDL 标记）
      await fs.writeFile(
        path.join(projectRoot, "00_前期研究", "01_资料索引.md"),
        [
          "# 资料索引",
          "",
          "- 参考资料：[官方示例文档](https://example.com/reference-guide)",
          "- 备用链接：[HTTP 验证站点](http://example.org/legacy-note)",
          ""
        ].join("\n"),
        "utf8"
      );

      await fs.writeFile(
        path.join(projectRoot, "01_概念策划", "00_决策记录.md"),
        [
          "# 决策记录",
          "",
          "## 决策清单",
          "",
          "| 编号 | 级别 | 决策 | 状态 |",
          "| --- | --- | --- | --- |",
          "| P0-01 | P0 | 21:9 写实敏捷制片 | confirmed |",
          "",
          "## 访谈记录",
          "",
          "- 第 1 组（2026-12-16，P0-01）：确认采用 21:9 画幅与按需关键帧模式。",
          ""
        ].join("\n"),
        "utf8"
      );

      await fs.writeFile(
        path.join(projectRoot, "01_概念策划", "剧本.md"),
        [
          "# 剧本",
          "",
          "## 场 1：门厅重逢",
          "",
          "> 老陈：“别急！先喝口水。”",
          ""
        ].join("\n"),
        "utf8"
      );

      const chenTriviewFile = (
        await fs.readdir(path.join(projectRoot, "02_世界设定", "角色", "老陈_鸭舌帽"))
      ).find((name) => name.includes("老陈_鸭舌帽"))!;
      const hallSceneFile = (
        await fs.readdir(path.join(projectRoot, "02_世界设定", "场景", "门厅"))
      ).find((name) => name.includes("门厅"))!;
      const chenPropFile = (
        await fs.readdir(path.join(projectRoot, "02_世界设定", "道具", "老陈_室内"))
      ).find((name) => name.includes("老陈_室内"))!;
      const forbiddenPropFile = (
        await fs.readdir(path.join(projectRoot, "02_世界设定", "道具", "禁用道具_测试"))
      ).find((name) => name.includes("禁用道具_测试"))!;

      await fs.outputFile(
        path.join(projectRoot, "02_世界设定", "角色", "老陈_鸭舌帽", "00_老陈_鸭舌帽.md"),
        [
          "# 老陈_鸭舌帽",
          "- 主角色：是",
          "- 说话方式：东北口音",
          `- 三视图：[@老陈_鸭舌帽三视图](${chenTriviewFile})`,
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.outputFile(
        path.join(projectRoot, "02_世界设定", "场景", "门厅", "00_门厅.md"),
        [
          "# 门厅",
          "- 需要场景图：是",
          `- 场景图：[@门厅场景图](${hallSceneFile})`,
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.outputFile(
        path.join(projectRoot, "02_世界设定", "道具", "老陈_室内", "00_老陈_室内.md"),
        [
          "# 室内茶具",
          `- 道具图：[@老陈_室内道具图](${chenPropFile})`,
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.outputFile(
        path.join(projectRoot, "02_世界设定", "道具", "禁用道具_测试", "00_禁用道具_测试.md"),
        [
          "# 禁用测试道具",
          `- 道具图：[@禁用道具_测试道具图](${forbiddenPropFile})`,
          ""
        ].join("\n"),
        "utf8"
      );

      const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_门厅", "镜头组-001_初见");
      await fs.ensureDir(sceneDir);
      await fs.writeFile(
        path.join(projectRoot, "03_分镜与镜头", "场-001_门厅", "00_场总览.md"),
        ["# 场-001：门厅", "", "- 场景：门厅内景", ""].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(sceneDir, "00_镜头组总览.md"),
        [
          "# 镜头组-001：初见",
          "",
          "- 组目标：交代人物入室",
          "",
          "<!-- avw:auto:start name=组内镜头清单 -->",
          "<!-- avw:auto:end name=组内镜头清单 -->",
          ""
        ].join("\n"),
        "utf8"
      );

      // 镜头-001：含自定义负面约束、共同要求排除项、否定子句与同句合法绑定、画布自生占位关键帧、Prompt Lint 预警点、EDL 标记
      const shot001Dir = path.join(sceneDir, "镜头-001_进门");
      await fs.ensureDir(shot001Dir);
      await fs.writeFile(
        path.join(shot001Dir, "00_镜头-001_进门.md"),
        [
          "# 镜头-001：进门",
          "",
          "- 目标时长：10秒",
          "- 观看顺序：1",
          "",
          "## 一、视频提示词前段",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "排除多余杂物，绑定 @老陈_鸭舌帽三视图 与 @门厅场景图 与 @老陈_室内道具图。",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "## 二、视频提示词后段",
          "",
          "<!-- avw:manual:start name=视频提示词后段 -->",
          "整体写实胶片质感，无配乐、无字幕。",
          "<!-- avw:manual:end name=视频提示词后段 -->",
          "",
          "## 三、整镜拼装",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          "",
          "## 四、参考图与当前结果",
          "",
          "<!-- avw:auto:start name=素材引用 -->",
          "<!-- avw:auto:end name=素材引用 -->",
          "",
          "## 五、分镜速览",
          "",
          "<!-- avw:auto:start name=分镜速览 -->",
          "<!-- avw:auto:end name=分镜速览 -->",
          "",
          "## 六、共同要求",
          "",
          "- 提交平台时须在负面约束栏追加排除：**窗外出现电线杆、门框变形**（注意不绑定 @禁用道具_测试道具图）。",
          "- 后期要求：黑场渐亮过渡，剪映后期叠加日期字幕。",
          "",
          "## 自定义负面约束",
          "",
          "<!-- avw:manual:start name=自定义负面约束 -->",
          "- 禁止出现现代广告牌",
          "<!-- avw:manual:end name=自定义负面约束 -->",
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(shot001Dir, "分镜-01.md"),
        [
          "# 分镜-01：老陈推门进屋",
          "",
          "## 一、本段正文",
          "",
          "- 画面与动作：老陈推门走进门厅，脱下帽子看向屋里。",
          "",
          "## 二、关键帧",
          "",
          "### 关键帧 01",
          "- 对应分镜：分镜 1",
          "- 关键时刻：画布自生首帧锚点",
          "- 状态：画布对话自生关键帧（按需占位，尚未写）",
          "- 画面内容：画布自生首帧锚点",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          "0-10秒：@老陈_鸭舌帽三视图 站在 @门厅场景图 内靠近 @老陈_室内道具图，朝北面门框走近，参考图中人物东北口音开口：“别急！先喝口水。”画面里没有任何还在停靠的汽车。",
          "```",
          ""
        ].join("\n"),
        "utf8"
      );

      // 镜头-007 与 镜头-007a（插镜编号、无关键帧输入方式、成对引号防截断）与 镜头-008
      const shot007Dir = path.join(sceneDir, "镜头-007_落座");
      await fs.ensureDir(shot007Dir);
      await fs.writeFile(
        path.join(shot007Dir, "00_镜头-007_落座.md"),
        [
          "# 镜头-007：落座",
          "",
          "- 目标时长：8秒",
          "",
          "## 一、视频提示词前段",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "## 三、整镜拼装",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(shot007Dir, "分镜-01.md"),
        [
          "# 分镜-01：老陈落座",
          "",
          "## 一、本段正文",
          "",
          "- 画面与动作：老陈在椅上缓缓落座。",
          "",
          "## 二、关键帧",
          "",
          "（无独立关键帧）",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          "0-8秒：@老陈_鸭舌帽三视图 在 @门厅场景图 椅上落座，环境自然写实，无配乐、无字幕。",
          "```",
          ""
        ].join("\n"),
        "utf8"
      );

      const shot007aDir = path.join(sceneDir, "镜头-007a_插镜");
      await fs.ensureDir(shot007aDir);
      await fs.writeFile(
        path.join(shot007aDir, "00_镜头-007a_插镜.md"),
        [
          "# 镜头-007a：插镜",
          "",
          "- 目标时长：6秒",
          "",
          "## 一、视频提示词前段",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "## 三、整镜拼装",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          "",
          "## 五、分镜速览",
          "",
          "<!-- avw:auto:start name=分镜速览 -->",
          "<!-- avw:auto:end name=分镜速览 -->",
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(shot007aDir, "分镜-01.md"),
        [
          "# 分镜-01：插镜特写",
          "",
          "## 一、本段正文",
          "",
          "- 画面与动作：老陈笑着说：“别急！先喝口水。”随后慢慢放下水杯。",
          "",
          "## 二、关键帧",
          "",
          "（无独立关键帧）",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          "0-6秒：近景特写桌面茶杯与老陈手部动作，自然光影，无配乐、无字幕。",
          "```",
          ""
        ].join("\n"),
        "utf8"
      );

      const shot008Dir = path.join(sceneDir, "镜头-008_收尾");
      await fs.ensureDir(shot008Dir);
      await fs.writeFile(
        path.join(shot008Dir, "00_镜头-008_收尾.md"),
        [
          "# 镜头-008：收尾",
          "",
          "- 目标时长：8秒",
          "",
          "## 一、视频提示词前段",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "## 三、整镜拼装",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          "",
          "## 六、共同要求",
          "",
          "- 剪映后期与前镜做 0.5 秒叠化转场并加片名。",
          ""
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(shot008Dir, "分镜-01.md"),
        [
          "# 分镜-01：光影渐暗",
          "",
          "## 一、本段正文",
          "",
          "- 画面与动作：屋檐光影慢慢暗下。",
          "",
          "## 二、关键帧",
          "",
          "（无独立关键帧）",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          "0-8秒：@门厅场景图 内光线渐暗，镜头平稳推进，无配乐、无字幕。",
          "```",
          ""
        ].join("\n"),
        "utf8"
      );

      // 5. content assemble --force
      const assembleResult = await runCli(["content", "assemble", "--force", "--project", projectRoot], repoRoot);
      expect(assembleResult.code, `${assembleResult.stdout}\n${assembleResult.stderr}`).toBe(0);

      const step5Sheet = await fs.readFile(
        path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"),
        "utf8"
      );
      const step5Shot001 =
        step5Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-001 -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
      // 自定义负面约束 + 共同要求排除 + 已知瑕疵透传
      expect(step5Shot001).toContain("禁止出现现代广告牌");
      expect(step5Shot001).toContain("窗外出现电线杆");
      expect(step5Shot001).toContain("门框变形");
      expect(step5Shot001).toContain("茶几边缘反光过亮");
      // 严禁泄露否定语境中的 @禁用道具_测试道具图
      expect(step5Shot001).not.toContain("@禁用道具_测试道具图");
      // 同句后续合法 @ 绑定保留，且包含画布执行卡
      expect(step5Shot001).toContain("@老陈_鸭舌帽三视图");
      expect(step5Shot001).toContain("@门厅场景图");
      expect(step5Shot001).toContain("@老陈_室内道具图");
      expect(step5Shot001).toContain("#### 画布执行卡");
      expect(step5Shot001).toContain("{{Mixed 1}}");

      // 插镜 007a 排序与无关键帧/无参考图输入方式
      const shotOverview = await fs.readFile(path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "utf8");
      const idx007 = shotOverview.indexOf("镜头-007 |");
      const idx007a = shotOverview.indexOf("镜头-007a");
      const idx008 = shotOverview.indexOf("镜头-008");
      expect(idx007).toBeGreaterThan(-1);
      expect(idx007a).toBeGreaterThan(idx007);
      expect(idx008).toBeGreaterThan(idx007a);

      const step5Shot007a =
        step5Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-007a -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
      expect(step5Shot007a).toContain("多图参考直驱 + 文字提示词（无独立关键帧）");
      expect(step5Shot007a).toContain("无额外参考素材");

      // 引号防截断（成对引号内含 ！ 。 时不断句丢失后引号）
      const shot007aDoc = await fs.readFile(path.join(shot007aDir, "00_镜头-007a_插镜.md"), "utf8");
      expect(shot007aDoc).toContain("老陈笑着说：“别急！先喝口水。”");

      // 自动生成 06_执行计划/03_剪映后期剪辑清单.md
      const edlContent = await fs.readFile(path.join(projectRoot, "06_执行计划", "03_剪映后期剪辑清单.md"), "utf8");
      expect(edlContent).toContain("黑场渐亮");
      expect(edlContent).toContain("日期字幕");
      expect(edlContent).toContain("叠化");

      // 6. media mark-generated --shot shot-001 --status passed --credits 1600
      const markResult = await runCli(
        ["media", "mark-generated", "--project", projectRoot, "--shot", "shot-001", "--status", "passed", "--credits", "1600"],
        repoRoot
      );
      expect(markResult.code, markResult.stderr).toBe(0);

      const updatedRecordFiles = await fs.readdir(recordsDir);
      const shot001VideoRecordName = updatedRecordFiles.find((name) => name.includes("镜头-001") && name.includes("视频"));
      expect(shot001VideoRecordName).toBeDefined();
      const shot001VideoRecord = await fs.readFile(path.join(recordsDir, shot001VideoRecordName!), "utf8");
      expect(shot001VideoRecord).toContain("总积分: 1600");
      expect(shot001VideoRecord).toContain("积分: 1600");
      expect(shot001VideoRecord).toContain("当前选用: 镜头-001_v001_c01.mp4");
      expect(shot001VideoRecord).toContain("平台: 平台已完成");
      expect(shot001VideoRecord).toContain("下载: 未下载");
      expect(shot001VideoRecord).toContain("审核: 已审可用");
      expect(shot001VideoRecord).toContain("选用: 是");

      // 回写视频进度后刷新内容树，使 00_镜头总表.md 与 05_视频生成/ 总单同步
      const reassembleResult = await runCli(["content", "assemble", "--project", projectRoot], repoRoot);
      expect(reassembleResult.code, `${reassembleResult.stdout}\n${reassembleResult.stderr}`).toBe(0);
      const updatedShotOverview = await fs.readFile(path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "utf8");
      expect(updatedShotOverview).toContain("已选用");

      // 7. verify（on_demand 关键帧豁免、https:// 不误报、Prompt Linter 默认 warn 放行）
      const verifyWarnResult = await runCli(["verify", "--project", projectRoot, "--ide", "codex"], repoRoot);
      expect(verifyWarnResult.code, `${verifyWarnResult.stdout}\n${verifyWarnResult.stderr}`).toBe(0);
      expect(verifyWarnResult.stdout).toContain("Verification passed");
      expect(verifyWarnResult.stdout).toContain("prompt-compass-word");
      expect(verifyWarnResult.stdout).toContain("prompt-meta-language");
      expect(verifyWarnResult.stdout).toContain("prompt-negative-in-positive");
      expect(verifyWarnResult.stdout).not.toContain("absolute-path-link");

      // 将 prompt-compass-word 升为 error 后应阻塞 verify 通过
      parsedConfig["lint"] = {
        enabled: true,
        rules: {
          "prompt-compass-word": "error"
        }
      };
      await fs.writeFile(path.join(projectRoot, "project.config.yaml"), stringifyYaml(parsedConfig), "utf8");

      const verifyErrorResult = await runCli(["verify", "--project", projectRoot, "--ide", "codex"], repoRoot);
      expect(verifyErrorResult.code).not.toBe(0);
      expect(`${verifyErrorResult.stdout}\n${verifyErrorResult.stderr}`).toContain("prompt-compass-word");

      // 恢复默认 lint 配置，测试 doctor --freshness 检出过期下游文档
      delete parsedConfig["lint"];
      await fs.writeFile(path.join(projectRoot, "project.config.yaml"), stringifyYaml(parsedConfig), "utf8");

      const scriptPath = path.join(projectRoot, "01_概念策划", "剧本.md");
      const futureTime = new Date(Date.now() + 180_000);
      await fs.utimes(scriptPath, futureTime, futureTime);

      const doctorResult = await runCli(
        ["doctor", "--freshness", "--project", projectRoot, "--ide", "codex"],
        repoRoot
      );
      expect(doctorResult.code, `${doctorResult.stdout}\n${doctorResult.stderr}`).toBe(0);
      expect(doctorResult.stdout).toContain("全仓新鲜度巡检报告");
      expect(doctorResult.stdout).toContain("[过期]");
      expect(doctorResult.stdout).toContain("01_概念策划/故事内核.md");
    },
    TEST_TIMEOUT_MS
  );

  test(
    "sync --ide codex preserves legacy 6-file workspace without injecting 边界与交接.md",
    async () => {
      const legacyRoot = await createTempDir("avw-phase3-legacy-");
      const workspaceDir = path.join(legacyRoot, "文档", "智能体工作区");
      await fs.ensureDir(workspaceDir);
      await fs.writeFile(
        path.join(legacyRoot, "project.config.yaml"),
        [
          "pack: official-ai-video",
          "ide: codex",
          "platforms:",
          "  image:",
          "    default: openai",
          "  video:",
          "    default: seedance",
          "workflow:",
          "  enhanced_flow:",
          "    enabled: true",
          ""
        ].join("\n"),
        "utf8"
      );
      for (const stepDir of [
        "01_概念策划",
        "02_世界设定",
        "03_分镜与镜头",
        "04_关键帧生成",
        "05_视频生成",
        "06_执行计划",
        "07_发布物料"
      ]) {
        await fs.ensureDir(path.join(legacyRoot, stepDir));
      }
      const legacyFiles = [
        "入口说明.md",
        "边界说明.md",
        "智能体交接.md",
        "安全边界.md",
        "平台矩阵.md",
        "入口协调.md"
      ];
      for (const file of legacyFiles) {
        await fs.writeFile(path.join(workspaceDir, file), `# ${file}\n\n旧版 6 文件保留。\n`, "utf8");
      }

      const syncResult = await runCli(["sync", "--ide", "codex", "--project", legacyRoot], repoRoot);
      expect(syncResult.code, syncResult.stderr).toBe(0);

      const afterFiles = (await fs.readdir(workspaceDir)).sort();
      expect(afterFiles).toEqual([...legacyFiles].sort());
      expect(await fs.pathExists(path.join(workspaceDir, "边界与交接.md"))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
