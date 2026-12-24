import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  DEFAULT_ASPECT_RATIO,
  DEFAULT_FPS,
  DEFAULT_LIBTV_CONCURRENCY,
  DEFAULT_LIBTV_IMAGE_MODEL,
  DEFAULT_LIBTV_VIDEO_MODEL,
  DEFAULT_MIN_APP_VERSION,
  MAX_SHOT_DURATION_SECONDS,
  PROJECT_FORMAT_VERSION
} from "../src/lib/constants.js";
import {
  assembleContentTree,
  inspectAutoBlockDrift,
  loadMaterialIndex,
  renderStep4File
} from "../src/lib/content-assemble.js";
import {
  assembleShotVideoPrompt,
  buildContentTree,
  parseShotDocument,
  parseStoryboardDocument,
  renderAutoBlock,
  renderManualBlock
} from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import {
  createMediaBackup,
  isBackupExcludedRelativePath,
  restoreMediaBackup,
  rewriteRestoredReferences,
  scanBackupEntries
} from "../src/lib/media-backup.js";
import {
  assetLibraryDraftsDirectory,
  assetLibraryReferencesDirectory,
  describeMediaFile,
  parseMediaRecord,
  renderMediaRecord,
  resolveMediaCandidateFilePath,
  resolveSafeProjectRelativePath,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaRecord
} from "../src/lib/media-records.js";
import { validateSafeDirectoryName } from "../src/lib/name-validation.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { assertCanInitializeProject } from "../src/lib/project-root.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import {
  classifyEntityRefPrefix,
  extractEntityRefs,
  stripEntityRefSyntax
} from "../src/lib/reference-assets.js";
import { parseSettingDocument } from "../src/lib/setting-models.js";
import { syncProject } from "../src/lib/sync.js";
import type { VerificationIssue } from "../src/lib/types.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "../../..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe("模块 A（C-01）：v1 配置、命名护栏、路径护栏与原子建项", () => {
  test("拦截 Windows 7 个非法文件名字符，并保留正常中文项目名", () => {
    for (const bad of ["a<b", "a>b", "ab:c", 'a"b', "a|b", "a?b", "a*b"]) {
      expect(() => validateSafeDirectoryName(bad, "Project name")).toThrow("Windows forbidden characters");
    }
    expect(validateSafeDirectoryName("云上早市-01", "Project name")).toBe("云上早市-01");
  });

  test("拦截工具源码仓自身与系统根、Home、Desktop、Documents 根目录直建，放行子目录", async () => {
    const repoParent = path.dirname(repoRoot);
    const repoName = path.basename(repoRoot);
    await expect(assertCanInitializeProject(repoParent, repoName)).rejects.toThrow("tool repository");
    await expect(assertCanInitializeProject(repoRoot, "nested-demo")).rejects.toThrow("tool repository");

    const home = path.resolve(os.homedir());
    const homeParent = path.dirname(home);
    const homeBase = path.basename(home);
    if (homeParent !== home) {
      await expect(assertCanInitializeProject(homeParent, homeBase)).rejects.toThrow("high-risk root");
    }
    await expect(assertCanInitializeProject(home, "Desktop")).rejects.toThrow("high-risk root");
    await expect(assertCanInitializeProject(home, "Documents")).rejects.toThrow("high-risk root");

    const safeBase = await makeTempDir("avw-root-guard-");
    const allowed = await assertCanInitializeProject(safeBase, "my-video-project");
    expect(path.basename(allowed)).toBe("my-video-project");
  });

  test("新建项目写入完整 v1 配置，异常失败时不留残余目录", async () => {
    const base = await makeTempDir("avw-init-atomic-");
    await expect(
      createProject({
        targetRoot: path.join(base, "nonexistent-parent"),
        projectName: "failed-project",
        pack: "does-not-exist-pack",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "seedance"
      })
    ).rejects.toThrow("Pack not found");
    expect(await fs.pathExists(path.join(base, "nonexistent-parent"))).toBe(false);

    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "v1-demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "gpt-image-2",
      videoPlatform: "seedance"
    });
    const { config, issues } = await readProjectConfig(projectRoot);
    expect(issues).toEqual([]);
    expect(config?.formatVersion).toBe(PROJECT_FORMAT_VERSION);
    expect(config?.minAppVersion).toBe(DEFAULT_MIN_APP_VERSION);
    expect(config?.aspect_ratio).toBe(DEFAULT_ASPECT_RATIO);
    expect(config?.fps).toBe(DEFAULT_FPS);
    expect(config?.libtv?.image_model).toBe(DEFAULT_LIBTV_IMAGE_MODEL);
    expect(config?.libtv?.video_model).toBe(DEFAULT_LIBTV_VIDEO_MODEL);
    expect(config?.libtv?.concurrency).toBe(DEFAULT_LIBTV_CONCURRENCY);
    expect(await fs.pathExists(path.join(projectRoot, assetLibraryReferencesDirectory))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, assetLibraryDraftsDirectory))).toBe(true);
  });
});

describe("模块 C（C-03）：30 秒硬限、自动区块防篡改与 6 类实体引用", () => {
  test("renderAutoBlock 原生写入哈希，缺哈希与篡改都能被检出；残缺标记阻止合并写盘", async () => {
    const block = renderAutoBlock("分镜速览", "| a |\n| --- |");
    expect(block).toContain("<!-- avw:auto:hash=");
    const inner = block.split("\n").slice(1, -1).join("\n");
    expect(inspectAutoBlockDrift(inner)).toBe("clean");
    expect(inspectAutoBlockDrift("| a |\n| --- |")).toBe("missing-hash");
    expect(inspectAutoBlockDrift(inner.replace("| a |", "| tampered |"))).toBe("drifted");

    const base = await makeTempDir("avw-marker-invalid-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "marker-invalid",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    const shotOverviewPath = path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md");
    await fs.writeFile(shotOverviewPath, "# 镜头总表\n\n<!-- avw:auto:start name=镜头总表 -->\n未闭合内容\n", "utf8");
    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.issues.some((issue) => issue.code === "content-block-marker-invalid")).toBe(true);
    expect(await fs.readFile(shotOverviewPath, "utf8")).toContain("未闭合内容");
  });

  test("单镜与分镜超过 30 秒在 verify 中被硬性拦截", async () => {
    expect(MAX_SHOT_DURATION_SECONDS).toBe(30);
    const base = await makeTempDir("avw-duration-cap-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "duration-cap",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "阿岚", "00_阿岚.md"),
      "# 阿岚\n\n- ID：chr-000000000000000000000001\n- 主角色：是\n- 三视图引用：@阿岚三视图\n",
      "utf8"
    );
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：超时镜头",
        "",
        "- 观看顺序：1",
        "- 目标时长：35 秒",
        "",
        "## 一、分镜速览",
        "",
        renderAutoBlock("分镜速览", "（待刷新）"),
        "",
        "## 二、图片提示词",
        "",
        renderAutoBlock("图片提示词", "（待刷新）"),
        "",
        "## 三、完整视频提示词",
        "",
        renderManualBlock("视频提示词前段", "@阿岚三视图。"),
        "",
        renderAutoBlock("镜头段拼装", "（待拼装）"),
        "",
        renderManualBlock("视频提示词后段", "写实光影，无配乐、无字幕。"),
        "",
        renderAutoBlock("完整视频提示词预览", "（待拼装）")
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：超长片段",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：中景。",
        "- **分镜时长**：35 秒",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：中景，阿岚站立。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const durationIssues = verified.issues.filter((issue) => issue.code === "invalid-shot-duration");
    expect(durationIssues.length).toBeGreaterThanOrEqual(2);
  });

  test("6 类实体引用识别、Step 4/5 脱敏剥离与 Obsidian 精准双链转换", async () => {
    const sampleLine =
      "角色 [@沈安三视图](ref:chr-000000000000000000000001)、场景 [@早市](ref:scn-000000000000000000000001)、" +
      "状态 [@雨夜衣](ref:sta-000000000000000000000001)、角度 [@仰视](ref:ang-000000000000000000000001)、" +
      "道具 [@青伞](ref:prop-000000000000000000000001)、风格 [@胶片感](ref:sty-000000000000000000000001)。";
    const refs = extractEntityRefs(sampleLine);
    expect(refs.map((r) => r.prefix)).toEqual(["chr", "scn", "sta", "ang", "prop", "sty"]);
    expect(refs.map((r) => r.category)).toEqual(["character", "scene", "state", "angle", "prop", "style"]);
    expect(classifyEntityRefPrefix("prop-000000000000000000000001").category).toBe("prop");
    expect(stripEntityRefSyntax(sampleLine)).not.toContain("(ref:");
    expect(stripEntityRefSyntax(sampleLine)).toContain("@沈安三视图");
    expect(stripEntityRefSyntax(sampleLine)).toContain("@青伞");

    // 设定文档识别 prop 与 sty 顶级段落，以及 chr/scn 子项 sta/ang（D64 单实体一目录）。
    const parsedChar = parseSettingDocument(
      [
        "# 沈安",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 三视图引用：@沈安三视图",
        "",
        "## 状态：雨夜湿衣",
        "- ID：sta-000000000000000000000001",
        ""
      ].join("\n"),
      "02_世界设定/角色/沈安/00_沈安.md"
    );
    expect(parsedChar.items[0]?.id).toBe("chr-000000000000000000000001");
    expect(parsedChar.items[0]?.children[0]?.id).toBe("sta-000000000000000000000001");

    const parsedProp = parseSettingDocument(
      "# 青伞\n- ID：prop-000000000000000000000001\n",
      "02_世界设定/道具/青伞/00_青伞.md"
    );
    expect(parsedProp.items[0]?.kind).toBe("prop");

    // Step 4 / Step 5 生成总单剥离 (ref:...) 语法。
    const base = await makeTempDir("avw-entity-ref-obsidian-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "entity-ref-demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "沈安", "00_沈安.md"),
      [
        "# 沈安",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 三视图引用：@沈安三视图",
        "",
        "## 状态：雨夜湿衣",
        "- ID：sta-000000000000000000000001",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "道具", "青伞", "00_青伞.md"),
      [
        "# 青伞",
        "- ID：prop-000000000000000000000001",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "风格", "胶片感", "00_胶片感.md"),
      [
        "# 胶片感",
        "- ID：sty-000000000000000000000001",
        ""
      ].join("\n"),
      "utf8"
    );
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：雨夜持伞",
        "",
        "- 观看顺序：1",
        "- 目标时长：15 秒",
        "",
        "## 一、分镜速览",
        "",
        renderAutoBlock("分镜速览", "（待刷新）"),
        "",
        "## 二、图片提示词",
        "",
        renderAutoBlock("图片提示词", "（待刷新）"),
        "",
        "## 三、完整视频提示词",
        "",
        renderManualBlock(
          "视频提示词前段",
          "把 [@沈安三视图](ref:chr-000000000000000000000001) 的 [@雨夜湿衣](ref:sta-000000000000000000000001) 与 [@青伞](ref:prop-000000000000000000000001) 绑定为参考。"
        ),
        "",
        renderAutoBlock("镜头段拼装", "（待拼装）"),
        "",
        renderManualBlock(
          "视频提示词后段",
          "[@胶片感](ref:sty-000000000000000000000001) 质感，保留环境声，无配乐、无字幕。"
        ),
        "",
        renderAutoBlock("完整视频提示词预览", "（待拼装）")
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：站定",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：中景。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：转身瞬间",
        "",
        "```text",
        "参考 [@沈安三视图](ref:chr-000000000000000000000001) 与 [@青伞](ref:prop-000000000000000000000001)，中景夜雨。",
        "避免：现代广告牌。",
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：中景夜雨，[@沈安](ref:chr-000000000000000000000001) 撑开 [@青伞](ref:prop-000000000000000000000001)。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });

    const shotDoc = parseShotDocument("00_镜头-001.md", await fs.readFile(path.join(shotDir, "00_镜头-001.md"), "utf8"));
    const segDoc = parseStoryboardDocument("分镜-01.md", await fs.readFile(path.join(shotDir, "分镜-01.md"), "utf8"));
    const assembledPrompt = assembleShotVideoPrompt(shotDoc, [segDoc]).text ?? "";
    expect(assembledPrompt).not.toContain("(ref:");
    expect(assembledPrompt).toContain("@沈安");

    const step4Text = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    const step5Text = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step4Text).toContain('<a id="shot-001-keyframe-01"></a>');
    expect(step4Text).toContain("<!-- avw:dispatch:start");
    expect(step5Text).toContain('<a id="shot-001"></a>');
    expect(step5Text).toContain("<!-- avw:dispatch:start");
    expect(step4Text).not.toContain("(ref:");
    expect(step5Text).not.toContain("(ref:");
    expect(step4Text).toContain("@沈安三视图");
    expect(step5Text).toContain("@青伞");

    // Obsidian 导出将 [@显示名](ref:实体编号) 改写为带小节锚点的 [[目标笔记#准确小节标题|@显示名]]。
    const vaultRoot = await makeTempDir("avw-entity-vault-");
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: true, includePluginRecipes: true });
    const projectedShot = await fs.readFile(
      path.join(vaultRoot, "01_阶段审核", "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "00_镜头-001.md"),
      "utf8"
    );
    expect(projectedShot).not.toContain("(ref:");
    expect(projectedShot).toContain("[[01_阶段审核/02_世界设定/角色/沈安/00_沈安#沈安|@沈安三视图]]");
    expect(projectedShot).toContain("[[01_阶段审核/02_世界设定/角色/沈安/00_沈安#状态：雨夜湿衣|@雨夜湿衣]]");
    expect(projectedShot).toContain("[[01_阶段审核/02_世界设定/道具/青伞/00_青伞#青伞|@青伞]]");
    expect(projectedShot).toContain("[[01_阶段审核/02_世界设定/风格/胶片感/00_胶片感#胶片感|@胶片感]]");

    // 确认 renderStep4File 单元测试出口同样剥离实体语法。
    const tree = await buildContentTree(projectRoot);
    const materialIndex = await loadMaterialIndex(projectRoot);
    const renderedStep4 = renderStep4File(tree.shots[0]!, tree.shots[0]!.storyboards[0]!.relPath, "keyframe-01", "openai", materialIndex);
    expect(renderedStep4).not.toContain("(ref:");
  });
});

describe("模块 D（C-06）：相对路径图库、防越界、sha256 校验与多平台备份重写", () => {
  test("MediaCandidateRecord 支持 relativePath 往返，拦截越界路径与 sha256 不一致", async () => {
    const projectRoot = await makeTempDir("avw-media-relpath-");
    const refRel = `${assetLibraryReferencesDirectory}/chr-001/定妆照.png`;
    await fs.outputFile(path.join(projectRoot, ...refRel.split("/")), Buffer.from([10, 20, 30, 40]));
    const described = await describeMediaFile(path.join(projectRoot, ...refRel.split("/")));
    expect(described).toBeDefined();

    const record: MediaRecord = {
      identity: { category: "character", objectId: "chr-001", purpose: "定妆图" },
      displayName: "角色定妆图",
      source: "imported",
      currentSelection: "定妆照.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "定妆照.png",
          relativePath: refRel,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: described!.bytes,
          sha256: described!.sha256
        }
      ],
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z"
    };

    const parsed = parseMediaRecord(renderMediaRecord(record));
    expect(parsed?.candidates[0]?.relativePath).toBe(refRel);
    expect(resolveSafeProjectRelativePath(projectRoot, "../escape.png")).toBeNull();
    expect(resolveSafeProjectRelativePath(projectRoot, "/etc/passwd")).toBeNull();
    expect(resolveSafeProjectRelativePath(projectRoot, "Z:\\outside\\a.png")).toBeNull();

    const safeResolved = resolveMediaCandidateFilePath(projectRoot, record, record.candidates[0]!);
    expect(safeResolved?.relativePath).toBe(refRel);

    await writeMediaRecord(projectRoot, record);
    const cleanIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, cleanIssues);
    expect(cleanIssues).toEqual([]);

    // 篡改文件字节（保持长度相同以单独触发 sha256 mismatch）：
    await fs.writeFile(path.join(projectRoot, ...refRel.split("/")), Buffer.from([10, 20, 30, 99]));
    const hashIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, hashIssues);
    expect(hashIssues.map((issue) => issue.code)).toContain("media-record-hash-mismatch");

    // 非法越界 relativePath 报 media-record-unsafe-path：
    record.candidates[0]!.relativePath = "../outside/hack.png";
    await writeMediaRecord(projectRoot, record);
    const unsafeIssues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, unsafeIssues);
    expect(unsafeIssues.map((issue) => issue.code)).toContain("media-record-unsafe-path");
  });

  test("备份排除 .cranefilm/cache，纳入用户图库，且还原按前缀大小写/跨平台重写绝对引用", async () => {
    expect(isBackupExcludedRelativePath(".cranefilm/cache/thumb.webp")).toBe(true);
    expect(isBackupExcludedRelativePath("assets/library/references/a.png")).toBe(false);

    const root = await makeTempDir("avw-backup-multios-");
    const projectRoot = path.join(root, "src-proj");
    const backupRoot = path.join(root, "backup-tree");
    const restoredRoot = path.join(root, "dst-proj");

    await fs.outputFile(path.join(projectRoot, "project.config.yaml"), "formatVersion: 1\nminAppVersion: \"0.1.0\"\n");
    await fs.outputFile(path.join(projectRoot, ".cranefilm", "cache", "skip.bin"), "cache-ignored");
    await fs.outputFile(path.join(projectRoot, "assets", "library", "references", "ref.png"), Buffer.from([1, 2, 3, 4]));
    await fs.outputFile(path.join(projectRoot, "assets", "library", "drafts", "draft.png"), Buffer.from([5, 6, 7, 8]));

    const oldMixedWin = projectRoot.replace(/\\/g, "/");
    const oldWinUpper = oldMixedWin.toUpperCase();
    const oldJsonEscaped = projectRoot.replace(/\\/g, "\\\\");
    const oldMacPath = "/Users/example/projects/old-show";
    const oldLinuxPath = "/home/example/projects/old-show";

    await fs.outputFile(
      path.join(projectRoot, "工作记录", "说明.md"),
      [
        `winMixed: ${oldMixedWin}/assets/library/references/ref.png`,
        `winUpper: ${oldWinUpper}/assets/library/drafts/draft.png`,
        `macOld: ${oldMacPath}/assets/library/references/ref.png`,
        `linuxOld: ${oldLinuxPath}/assets/library/drafts/draft.png`
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "素材记录", "meta.json"),
      JSON.stringify({ file: `${oldJsonEscaped}\\assets\\library\\references\\ref.png` }),
      "utf8"
    );

    const scan = await scanBackupEntries(projectRoot);
    const backedPaths = scan.entries.map((e) => e.relativePath);
    expect(backedPaths).toContain("assets/library/references/ref.png");
    expect(backedPaths).toContain("assets/library/drafts/draft.png");
    expect(backedPaths.some((p) => p.includes(".cranefilm/cache"))).toBe(false);

    await createMediaBackup(projectRoot, backupRoot);
    expect(await fs.pathExists(path.join(backupRoot, ".cranefilm", "cache", "skip.bin"))).toBe(false);

    const restored = await restoreMediaBackup(backupRoot, restoredRoot);
    expect(restored.ok).toBe(true);
    const crossOsRewrite = await rewriteRestoredReferences(restoredRoot, [oldMacPath, oldLinuxPath], restoredRoot);
    expect(crossOsRewrite.changed.length).toBeGreaterThanOrEqual(1);
    const mdAfter = await fs.readFile(path.join(restoredRoot, "工作记录", "说明.md"), "utf8");
    const restoredPosix = restoredRoot.replace(/\\/g, "/");
    expect(mdAfter).toContain(`winMixed: ${restoredPosix}/assets/library/references/ref.png`);
    expect(mdAfter).toContain(`macOld: ${restoredPosix}/assets/library/references/ref.png`);
    expect(mdAfter).toContain(`linuxOld: ${restoredPosix}/assets/library/drafts/draft.png`);
    expect(mdAfter).not.toContain("/Users/example/");
    expect(mdAfter).not.toContain("/home/example/");
  });
});
