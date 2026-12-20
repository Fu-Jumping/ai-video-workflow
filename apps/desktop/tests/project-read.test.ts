// E1 读引擎测试 —— 真实数据源（CLI lib 快照式）在真实项目上的行为：
// 1. 夹具：系统临时目录内经 CLI lib 的 createProject（ai-video-workflow/lib/init，vite 直接吃 TS 源码，无需构建 dist）
//    生成完整测试项目，再手写最小内容树（CLI 新建项目只有总表骨架，镜头是创作产物）；
//    不向 examples/ 或仓库内任何路径写入；
// 2. 断言覆盖：内容树导航与项目文件对得上、单镜头材料聚合、路径不存在/格式不识别/外部素材缺失的结构化错误、
//    首次打开前后项目目录零变化（目录快照硬断言）；
// 3. 另对 examples/官方示例-云上早市 做只读断言（只读资产，测试不得改动它，末尾指纹比对兜底）。
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createProject } from "ai-video-workflow/lib/init";
import { STEP_DIRS } from "ai-video-workflow/lib/constants";

import { ProjectOpenError, openProject } from "../src/service/project/open-project.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import type { ProjectSnapshot } from "../src/service/project/read-model.js";

const EXAMPLE_PROJECT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../examples/官方示例-云上早市",
);

/* ---------------- 纯同步递归复制/删除/指纹（node:fs 的递归 cp/rm 在本机 vitest worker 中会崩进程） ---------------- */

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else copyFileSync(src, dst);
  }
}

function rmTree(target: string): void {
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) rmTree(full);
    else unlinkSync(full);
  }
  rmdirSync(target);
}

/** 目录树指纹：relPath → "size:mtimeMs:sha256"。任何写入（新建/修改/删除）都会改变它。 */
function fingerprintTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const stat = statSync(full);
      const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
      out.set(path.relative(root, full).split(path.sep).join("/"), String(stat.size) + ":" + String(stat.mtimeMs) + ":" + sha256);
    }
  };
  walk(root);
  return out;
}

/** 断言以指定错误码打开失败，返回该错误供补充断言。 */
async function expectOpenError(projectPath: string, code: string): Promise<ProjectOpenError> {
  const caught = await openProject(projectPath).then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(ProjectOpenError);
  expect((caught as ProjectOpenError).code).toBe(code);
  return caught as ProjectOpenError;
}

/* ---------------- 夹具：手写最小内容树 ---------------- */

/** 手写最小内容树：CLI 新建项目只有总表骨架（镜头是创作产物），这里播种 1 场 1 组 1 镜头 1 分镜供读取断言。 */
function seedContentTree(projectRoot: string): void {
  const contentDir = path.join(projectRoot, "03_分镜与镜头");
  const shotDir = path.join(contentDir, "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });

  writeFileSync(path.join(contentDir, "场-001", "00_场总览.md"), "# 场 001 总览\n\n## 这一场讲什么\n\n（夹具场说明。）\n", "utf8");
  writeFileSync(
    path.join(contentDir, "场-001", "镜头组-001", "00_镜头组总览.md"),
    "# 镜头组-001 镜头组总览\n\n## 这一组讲什么\n\n场景：夹具场景\n事件范围：夹具事件。\n",
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头 001：夹具的清晨", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：15秒", "- 观看顺序：1", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "> 所属镜头：[00_镜头-001.md](00_镜头-001.md) ｜ 顺序：第 1 段",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：室内近中景，夹具测试。",
      "- 画面与动作：夹具主角低头修补，同伴递来纸条。",
      "- 声音提示：线绳摩擦与清晨风声。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：同伴把纸条递到木案边。",
      "",
      "```text",
      "夹具测试关键帧提示词正文。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：夹具测试视频提示词。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

/* ---------------- 夹具状态 ---------------- */

let tempRoot = "";
let fixtureRoot = "";
let fixtureFingerprintBefore = new Map<string, string>();
let exampleFingerprintBefore = new Map<string, string>();
let fixtureSnapshot: ProjectSnapshot | null = null;

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "e1-project-read-"));

  // CLI 生成完整测试项目（不交互：四选项齐备；start-from script 跳过步骤 0）。
  fixtureRoot = await createProject({
    targetRoot: tempRoot,
    projectName: "e1-fixture-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script",
  });

  // 播种最小内容树（1 场 1 组 1 镜头 1 分镜），供导航与材料断言。
  seedContentTree(fixtureRoot);

  // 外部素材缺失夹具：素材记录声明「已审可用、已选用」的候选，但文件不存在。
  // 期望口径（media-human-state.ts:25-51）：文件读不到 → not-ready，不报错。
  writeFileSync(
    path.join(fixtureRoot, "素材记录", "镜头-001_关键帧-01.md"),
    [
      "---",
      "记录类型: 素材",
      "身份键: keyframe:镜头-001/关键帧-01",
      "展示名: 镜头-001 关键帧-01",
      "来源: 生成",
      "候选:",
      "  - 版本: v001",
      "    候选: c001",
      "    文件: e1-missing-file.png",
      "    平台: 平台已完成",
      "    下载: 已下载",
      "    审核: 已审可用",
      "    选用: 是",
      "创建时间: 2026-01-01 00:00:00",
      "更新时间: 2026-01-01 00:00:00",
      "记录版本: 1",
      "---",
      "",
    ].join("\n"),
    "utf8",
  );

  fixtureFingerprintBefore = fingerprintTree(fixtureRoot);
  exampleFingerprintBefore = fingerprintTree(EXAMPLE_PROJECT);

  fixtureSnapshot = (await createCliProjectDataSource(fixtureRoot)).snapshot;
}, 60000);

afterAll(() => {
  if (tempRoot.length > 0) rmTree(tempRoot);
});

/* ---------------- 夹具项目：打开、导航、材料、零写入 ---------------- */

describe("E1 夹具项目（CLI 生成于临时目录）", () => {
  it("openProject 判定为 content-tree，概览字段与项目一致", () => {
    const snapshot = fixtureSnapshot as ProjectSnapshot;
    expect(snapshot.mode).toBe("content-tree");
    expect(snapshot.formatVersion).toBe(1);
    expect(snapshot.contentRootExists).toBe(true);
    expect(snapshot.projectName).toBe("e1-fixture-project");
    expect(snapshot.projectRoot).toBe(fixtureRoot);
    expect(snapshot.shots.length).toBeGreaterThan(0);
    expect(STEP_DIRS).toContain(snapshot.currentStep);
  });

  it("内容树导航数据与项目文件对得上（场/镜头组/镜头目录逐层核对）", () => {
    const snapshot = fixtureSnapshot as ProjectSnapshot;
    const contentDir = path.join(fixtureRoot, "03_分镜与镜头");

    // 场层：导航树里的场与 03_分镜与镜头/ 下的场目录一一对应。
    const sceneDirs = readdirSync(contentDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(snapshot.scenes.length).toBe(sceneDirs.length);
    for (const scene of snapshot.scenes) {
      const sceneDirName = scene.directoryRelPath.split("/").pop() as string;
      expect(existsSync(path.join(contentDir, sceneDirName))).toBe(true);

      // 镜头组层：组总览文件真实存在，组内镜头编号与镜头目录对应。
      for (const group of scene.groups) {
        expect(existsSync(path.join(fixtureRoot, group.overviewRelPath))).toBe(true);
        const groupDir = path.join(fixtureRoot, path.dirname(group.overviewRelPath));
        const shotDirs = readdirSync(groupDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name.startsWith("镜头-"))
          .map((entry) => entry.name)
          .sort();
        const expectedIds = shotDirs.map((dir) => "shot-" + (dir.match(/(\d+)/)?.[1] ?? "").padStart(3, "0"));
        expect(group.shots.map((shot) => shot.shotId)).toEqual(expectedIds);
        // 组内镜头行带待处理数（展示名可能缺省）。
        for (const shot of group.shots) {
          expect(shot.pendingCount).toBeGreaterThanOrEqual(0);
        }
      }
    }

    // 两张总表入口与设定总表入口指向真实文件（入口带存在性标志）。
    expect(snapshot.overviewTables.shotOverview).toEqual({ relPath: "03_分镜与镜头/00_镜头总表.md", exists: true });
    expect(snapshot.overviewTables.storyboardOverview).toEqual({ relPath: "03_分镜与镜头/01_分镜总表.md", exists: true });
    expect(snapshot.settings.overview).toEqual({ relPath: "02_世界设定/00_设定总表.md", exists: true });
    expect(existsSync(path.join(fixtureRoot, snapshot.overviewTables.shotOverview?.relPath ?? "missing"))).toBe(true);
    expect(existsSync(path.join(fixtureRoot, snapshot.overviewTables.storyboardOverview?.relPath ?? "missing"))).toBe(true);
  });

  it("单镜头材料聚合正确：分镜、整镜拼装、材料入口与 ShotContext 投影", async () => {
    const snapshot = fixtureSnapshot as ProjectSnapshot;
    const first = snapshot.shots[0];

    // 汇总文件与分镜文件真实存在；分镜的区块与编号被正确解析。
    expect(existsSync(path.join(fixtureRoot, first.summaryRelPath))).toBe(true);
    expect(first.displayName).toBe("夹具的清晨");
    expect(first.targetDuration).toBe("15秒");
    expect(first.storyboards.length).toBe(1);
    expect(first.storyboards[0].id).toBe("storyboard-01");
    expect(first.storyboards[0].shotSize).toContain("近中景");
    expect(existsSync(path.join(fixtureRoot, first.storyboards[0].relPath))).toBe(true);
    expect(first.assembledVideoPrompt).toContain("夹具测试视频提示词");
    expect(Array.isArray(first.referenceAssets)).toBe(true);
    expect(first.script.relPath).toBe("01_概念策划/剧本.md");
    expect(existsSync(path.join(fixtureRoot, first.script.relPath))).toBe(true);

    // 数据源三方法：概览与单镜头上下文投影。
    const source = await createCliProjectDataSource(fixtureRoot);
    const overview = source.getOverview();
    expect(overview.projectName).toBe("e1-fixture-project");
    expect(overview.shotCount).toBe(snapshot.shots.length);
    expect(typeof overview.logline).toBe("string");

    const shot = source.getShotContext(first.shotId);
    expect(shot.shotId).toBe(first.shotId);
    expect(shot.scene.length).toBeGreaterThan(0);
    expect(shot.storyboard).toContain(first.storyboards[0].id);
    expect(shot.prevShotId).toBeUndefined();
    if (snapshot.shots.length > 1) {
      expect(shot.nextShotId).toBe(snapshot.shots[1].shotId);
      const last = source.getShotContext(snapshot.shots[snapshot.shots.length - 1].shotId);
      expect(last.nextShotId).toBeUndefined();
    }
    expect(() => source.getShotContext("shot-999")).toThrowError("镜头不存在：shot-999");
  });

  it("外部素材缺失：记录声明已审候选但文件不存在 → 四态 not-ready、fileFound=false、pending 提示，不报错", () => {
    const snapshot = fixtureSnapshot as ProjectSnapshot;

    const missing = snapshot.media.assets.find((asset) => asset.fileName === "e1-missing-file.png");
    expect(missing).toBeDefined();
    expect(missing?.relatedShotId).toBe("shot-001");
    expect(missing?.humanState).toBe("not-ready");
    expect(missing?.humanStateLabel).toBe("还没准备好");
    expect(missing?.fileFound).toBe(false);

    const byShot = snapshot.media.byShot.get("shot-001");
    expect(byShot?.totalAssets).toBe(1);
    expect(byShot?.readyAssets).toBe(0);
    expect(byShot?.pending.join("、")).toContain("文件读取不到");

    const shotPending = snapshot.shots.find((shot) => shot.shotId === "shot-001")?.pending.join("、") ?? "";
    expect(shotPending).toContain("文件读取不到");
  });

  it("首次打开零写入：全部用例执行期间项目目录指纹不变（硬断言）", () => {
    expect(fingerprintTree(fixtureRoot)).toEqual(fixtureFingerprintBefore);
  });
});

/* ---------------- 错误矩阵 ---------------- */

describe("E1 错误矩阵（结构化错误）", () => {
  it("路径不存在 → project-not-found", async () => {
    const error = await expectOpenError(path.join(tempRoot, "path-does-not-exist"), "project-not-found");
    expect(error.message.length).toBeGreaterThan(0);
  });

  it("空目录（无文件）→ empty-directory；有无关文件的非项目目录 → not-a-project", async () => {
    const plain = path.join(tempRoot, "plain-dir");
    mkdirSync(plain);
    await expectOpenError(plain, "empty-directory");
    const nonEmpty = path.join(tempRoot, "non-empty-dir");
    mkdirSync(nonEmpty);
    writeFileSync(path.join(nonEmpty, "notes.txt"), "hello", "utf8");
    await expectOpenError(nonEmpty, "not-a-project");
  });

  it("格式版本过高（format_version: 99 的项目副本）→ newer-version-project", async () => {
    const future = path.join(tempRoot, "future-version");
    copyTree(fixtureRoot, future);
    const configPath = path.join(future, "project.config.yaml");
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace("format_version: 1", "format_version: 99"), "utf8");
    await expectOpenError(future, "newer-version-project");
    expect(existsSync(path.join(future, "project.config.yaml"))).toBe(true);
  });
});

/* ---------------- 示例项目只读断言 ---------------- */

describe("示例项目只读断言（examples/官方示例-云上早市，只读资产）", () => {
  let snapshot: ProjectSnapshot;

  beforeAll(async () => {
    snapshot = (await createCliProjectDataSource(EXAMPLE_PROJECT)).snapshot;
  });

  it("content-tree：1 场 1 组 3 镜头、每镜头 2 分镜、无素材记录、libtv 未绑定", () => {
    expect(snapshot.mode).toBe("content-tree");
    expect(snapshot.formatVersion).toBe(1);
    expect(snapshot.scenes.length).toBe(1);
    expect(snapshot.scenes[0].sceneId).toBe("scene-001");
    expect(snapshot.scenes[0].groups.length).toBe(1);
    expect(snapshot.scenes[0].groups[0].groupId).toBe("group-001");
    expect(snapshot.scenes[0].groups[0].shots.map((shot) => shot.shotId)).toEqual(["shot-001", "shot-002", "shot-003"]);
    // 树上镜头行带展示名与待处理数（示例项目镜头有展示名）。
    for (const shot of snapshot.scenes[0].groups[0].shots) {
      expect(shot.displayName).toBeTruthy();
      expect(shot.pendingCount).toBeGreaterThanOrEqual(0);
    }
    expect(snapshot.shots.length).toBe(3);
    for (const shot of snapshot.shots) {
      expect(shot.storyboards.length).toBe(2);
    }
    expect(snapshot.logline.length).toBeGreaterThan(0);
    expect(snapshot.media.all.totalAssets).toBe(0);
    expect(snapshot.libtv.available).toBe(false);
    expect(snapshot.pendingProposals).toEqual([]);
    expect(snapshot.overviewTables.shotOverview).toEqual({ relPath: "03_分镜与镜头/00_镜头总表.md", exists: true });
    expect(snapshot.settings.overview).toEqual({ relPath: "02_世界设定/00_设定总表.md", exists: true });
    expect(existsSync(path.join(EXAMPLE_PROJECT, snapshot.overviewTables.shotOverview?.relPath ?? "missing"))).toBe(true);
  });

  it("只读资产零写入：打开前后目录指纹不变", () => {
    expect(fingerprintTree(EXAMPLE_PROJECT)).toEqual(exampleFingerprintBefore);
  });
});

/* ---------------- 待确认提案扫描（E4 二轮：读 .proposal.json） ---------------- */

describe("待确认提案扫描（读 .proposal.json；E4 二轮）", () => {
  it("路径清单只含 .proposal.json（.md 旧口径文件忽略）；概要取 id/状态/newGoal；坏文件只进路径清单", async () => {
    const scanRoot = path.join(tempRoot, "scan-copy");
    copyTree(fixtureRoot, scanRoot);
    const pendingDir = path.join(scanRoot, ".avw", "proposals", "pending");
    mkdirSync(pendingDir, { recursive: true });
    const goodRecord = {
      id: "prop-20261027-0001",
      version: 1,
      status: "pending",
      flags: [],
      origin: { userMessage: "压缩开场", agentRestatement: "10 秒改 6 秒" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          anchor: { oldText: "- 目标时长：15秒" },
          newText: "- 目标时长：8秒",
          reason: "开场压缩",
          baselineSha256: "a".repeat(64),
          confirmation: { confirmed: false, at: null },
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["开场拖"], newGoal: "10 秒内进入正题", candidateKeeps: [], conflicts: [] },
      discussion: [],
      writeResult: null,
      createdAt: "2026-10-27T09:00:00.000Z",
      updatedAt: "2026-10-27T09:00:00.000Z",
    };
    writeFileSync(path.join(pendingDir, "prop-20261027-0001.proposal.json"), JSON.stringify(goodRecord), "utf8");
    writeFileSync(path.join(pendingDir, "prop-20261027-0002.proposal.json"), "{不是合法JSON", "utf8");
    writeFileSync(path.join(pendingDir, "旧口径提案.md"), "# 旧口径提案（应被忽略）", "utf8");

    const snapshot = (await createCliProjectDataSource(scanRoot)).snapshot;
    expect(snapshot.pendingProposals).toEqual([
      ".avw/proposals/pending/prop-20261027-0001.proposal.json",
      ".avw/proposals/pending/prop-20261027-0002.proposal.json",
    ]);
    expect(snapshot.pendingProposalSummaries).toEqual([{ id: "prop-20261027-0001", status: "pending", summary: "10 秒内进入正题" }]);
  });
});

it("F2 官方空模板的一句话梗概保持为空", () => {
  expect(fixtureSnapshot?.logline).toBe("");
});
