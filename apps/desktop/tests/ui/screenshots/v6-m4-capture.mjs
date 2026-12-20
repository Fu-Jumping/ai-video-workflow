// V6-M4 真实窗口 1440×900 验收截图脚本（在仓库根或 apps/desktop 下经 node 执行；需先 pnpm desktop:build）。
// 仅用本地隔离复制的官方示例与合成 PNG 夹具（零外部请求、零真实付费额度）。
// 默认输出目录：<repo>/.tmp/v6-m4-shots（可通过 --out <dir>、位置参数 argv[2] 或环境变量 OUT_DIR 覆盖）。
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..", "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");

function parseOutDirArg(argv, envOutDir) {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (argv[i]?.startsWith("--out=")) {
      return path.resolve(argv[i].slice("--out=".length));
    }
  }
  const positional = argv.slice(2).find((arg) => !arg.startsWith("-"));
  if (positional) return path.resolve(positional);
  if (envOutDir) return path.resolve(envOutDir);
  return path.join(REPO_ROOT, ".tmp", "v6-m4-shots");
}

function resolvePlaywrightGlobalRoot() {
  if (process.env.PLAYWRIGHT_GLOBAL_ROOT?.trim()) {
    return process.env.PLAYWRIGHT_GLOBAL_ROOT.trim();
  }
  if (process.env.NODE_PATH?.trim()) {
    for (const candidate of process.env.NODE_PATH.split(path.delimiter)) {
      const trimmed = candidate.trim();
      if (trimmed && existsSync(path.join(trimmed, "playwright"))) {
        return trimmed;
      }
    }
  }
  const npmCliCandidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const npmCli of npmCliCandidates) {
    if (existsSync(npmCli)) {
      try {
        const out = execFileSync(process.execPath, [npmCli, "root", "-g"], { encoding: "utf8" }).trim();
        if (out && existsSync(path.join(out, "playwright"))) {
          return out;
        }
      } catch {
        // continue fallback
      }
    }
  }
  const staticGlobalDirs = [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules") : null,
    process.env.npm_config_prefix ? path.join(process.env.npm_config_prefix, "node_modules") : null,
    process.env.npm_config_prefix ? path.join(process.env.npm_config_prefix, "lib", "node_modules") : null,
  ].filter(Boolean);
  for (const dir of staticGlobalDirs) {
    if (existsSync(path.join(dir, "playwright"))) {
      return dir;
    }
  }
  throw new Error("未找到 Playwright：请设置 PLAYWRIGHT_GLOBAL_ROOT 或 NODE_PATH 指向包含 playwright 的目录。");
}

const requireFromGlobal = createRequire(path.join(resolvePlaywrightGlobalRoot(), "noop.js"));
const { _electron } = requireFromGlobal("playwright");

const OUT_DIR = parseOutDirArg(process.argv, process.env.OUT_DIR);
const TEMP_WORK = path.join(REPO_ROOT, ".tmp", "v6-m4-capture-runtime");
const PROJECT_FIXTURE = path.join(TEMP_WORK, "官方示例-云上早市");
const APP_DATA_DIR = path.join(TEMP_WORK, "app-data");
const EXAMPLE_SRC = path.join(REPO_ROOT, "examples", "官方示例-云上早市");
const CLI_ENTRY = path.join(REPO_ROOT, "apps", "cli", "dist", "index.js");
const ELECTRON_EXE = path.join(DESKTOP_ROOT, "node_modules", "electron", "dist", "electron.exe");
const MAIN_ENTRY = path.join(DESKTOP_ROOT, "out", "main", "main.js");

if (!existsSync(ELECTRON_EXE) || !existsSync(MAIN_ENTRY)) {
  throw new Error("请先执行 pnpm desktop:build 生成 Electron 构建产物。");
}
if (!existsSync(CLI_ENTRY)) {
  throw new Error("请先构建 CLI 产物（apps/cli/dist/index.js）。");
}
if (!existsSync(EXAMPLE_SRC)) {
  throw new Error(`找不到示例项目目录：${EXAMPLE_SRC}`);
}

function copyDirSafe(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirSafe(srcPath, dstPath);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidGradientPng(width, height, topRgb, bottomRgb) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    const t = height > 1 ? y / (height - 1) : 0;
    const r = Math.round(topRgb[0] + (bottomRgb[0] - topRgb[0]) * t);
    const g = Math.round(topRgb[1] + (bottomRgb[1] - topRgb[1]) * t);
    const b = Math.round(topRgb[2] + (bottomRgb[2] - topRgb[2]) * t);
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      const band = (x > width * 0.28 && x < width * 0.72 && y > height * 0.24 && y < height * 0.76) ? 24 : 0;
      raw[px] = Math.min(255, r + band);
      raw[px + 1] = Math.min(255, g + band);
      raw[px + 2] = Math.min(255, b + band);
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function runCli(args) {
  execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: PROJECT_FIXTURE,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function seedIsolatedProject() {
  // 1) 为 Step 2 补充单实体道具目录（D64：02_世界设定/道具/<对象名>/00_<对象名>.md）
  const propsSeed = [
    {
      id: "prop-000000000000000000000001",
      name: "青色油纸伞",
      owner: "沈安",
      needsImage: "是",
      refToken: "@青色油纸伞道具图",
      appearance: "桐油青伞面，细竹骨，边缘微磨旧",
      avoid: "现代塑料伞柄",
    },
    {
      id: "prop-000000000000000000000002",
      name: "黄铜修伞钳",
      owner: "沈安",
      needsImage: "否",
      refToken: "@黄铜修伞钳道具图",
      appearance: "老式磨砂黄铜，钳口略带手工锤痕",
      avoid: "镀铬新金属",
    },
    {
      id: "prop-000000000000000000000003",
      name: "竹编风篓",
      owner: "罗婆婆",
      needsImage: "是",
      refToken: "@竹编风篓道具图",
      appearance: "密织旧竹篓，口沿缠深青布条",
      avoid: "化纤编织篮",
    },
  ];
  for (const prop of propsSeed) {
    const propDir = path.join(PROJECT_FIXTURE, "02_世界设定", "道具", prop.name);
    mkdirSync(propDir, { recursive: true });
    const propPath = path.join(propDir, `00_${prop.name}.md`);
    if (!existsSync(propPath)) {
      writeFileSync(
        propPath,
        [
          `# ${prop.name}`,
          "",
          `- ID：${prop.id}`,
          `- 所属角色 / 场景：${prop.owner}`,
          `- 需要道具图：${prop.needsImage}`,
          `- 道具图引用：${prop.refToken}`,
          `- 绑定层外观：${prop.appearance}`,
          `- 画面中必须避免的内容：${prop.avoid}`,
          "",
        ].join("\n"),
        "utf8",
      );
    }
  }

  // 2) 为暗房选片台（#/generation）与 Step 7 裁切来源写入两张本地合成 PNG 与多视角/瑕疵媒体记录（D64 去 _媒体/）
  const settingMediaDir = path.join(PROJECT_FIXTURE, "02_世界设定", "角色", "沈安");
  mkdirSync(settingMediaDir, { recursive: true });
  const c1Name = "chr-000000000000000000000001_沈安_foundation_v001_c01.png";
  const c2Name = "chr-000000000000000000000001_沈安_foundation_v001_c02.png";
  const c1Buf = createSolidGradientPng(480, 270, [34, 62, 88], [18, 28, 42]);
  const c2Buf = createSolidGradientPng(480, 270, [52, 74, 68], [22, 34, 38]);
  writeFileSync(path.join(settingMediaDir, c1Name), c1Buf);
  writeFileSync(path.join(settingMediaDir, c2Name), c2Buf);

  const mediaRecordsDir = path.join(PROJECT_FIXTURE, "素材记录");
  mkdirSync(mediaRecordsDir, { recursive: true });
  const now = "2026-12-16T08:30:00.000Z";
  writeFileSync(
    path.join(mediaRecordsDir, "chr-000000000000000000000001_foundation.md"),
    [
      "---",
      "记录类型: 素材",
      "记录版本: 1",
      "身份键: character:chr-000000000000000000000001/foundation",
      "类别: 角色",
      "对象编号: chr-000000000000000000000001",
      "用途: foundation",
      "展示名: 沈安 · 三视图",
      "短标题: 沈安",
      "目录: 02_世界设定/角色/沈安",
      "来源: 导入",
      "当前选用: 已启用 2 张视角图（多视角包）",
      "启用清单:",
      `  - 文件: ${c1Name}`,
      "    子标签: \"@沈安_正面三视图\"",
      "    启用: 是",
      "    状态: 未审",
      "    已知瑕疵:",
      "      - 衣领纹理偏现代",
      `  - 文件: ${c2Name}`,
      "    子标签: \"@沈安_侧面三视图\"",
      "    启用: 是",
      "    状态: 未审",
      `创建时间: "${now}"`,
      `更新时间: "${now}"`,
      "候选:",
      "  - 版本: v001",
      "    候选: c01",
      `    文件: ${c1Name}`,
      `    相对路径: 02_世界设定/角色/沈安/${c1Name}`,
      "    平台: 平台已完成",
      "    下载: 已下载",
      "    审核: 未审",
      "    选用: 否",
      "    子标签: \"@沈安_正面三视图\"",
      "    已知瑕疵:",
      "      - 衣领纹理偏现代",
      `    字节: ${c1Buf.length}`,
      "    目录: 02_世界设定/角色/沈安",
      "    说明: 外部多视角定妆导入",
      "  - 版本: v001",
      "    候选: c02",
      `    文件: ${c2Name}`,
      `    相对路径: 02_世界设定/角色/沈安/${c2Name}`,
      "    平台: 平台已完成",
      "    下载: 已下载",
      "    审核: 未审",
      "    选用: 否",
      "    子标签: \"@沈安_侧面三视图\"",
      `    字节: ${c2Buf.length}`,
      "    目录: 02_世界设定/角色/沈安",
      "    说明: 外部多视角定妆导入",
      "---",
      "",
      "# 沈安 · 三视图",
      "",
      "身份键：character:chr-000000000000000000000001/foundation",
      "",
    ].join("\n"),
    "utf8",
  );

  // 3) 初始化审阅基线，再做一次真实改稿 + content assemble + review push
  runCli(["review", "baseline-init", "--project", PROJECT_FIXTURE, "--json"]);

  const shotOverviewPath = path.join(
    PROJECT_FIXTURE,
    "03_分镜与镜头",
    "场-001_云上早市",
    "镜头组-001_清晨邀约",
    "镜头-001_清晨前的邀请",
    "00_镜头-001_清晨前的邀请.md",
  );
  const originalShotOverview = readFileSync(shotOverviewPath, "utf8");
  const updatedShotOverview = originalShotOverview
    .replace("- 目标时长：15秒", "- 目标时长：16秒")
    .trimEnd()
    + [
      "",
      "",
      "## 六、共同要求",
      "",
      "- 画面开场前 0.5 秒做黑场渐亮过渡，左上角叠加素白日期小字「正月初三 · 清晨」。",
      "- 镜头末尾与下一场云海街景做 0.4 秒叠化转场，剪映后期补足环境风声铺底。",
      "",
    ].join("\n");
  writeFileSync(shotOverviewPath, updatedShotOverview, "utf8");

  const sb1Path = path.join(
    PROJECT_FIXTURE,
    "03_分镜与镜头",
    "场-001_云上早市",
    "镜头组-001_清晨邀约",
    "镜头-001_清晨前的邀请",
    "分镜-01.md",
  );
  const originalSb1 = readFileSync(sb1Path, "utf8");
  writeFileSync(
    sb1Path,
    originalSb1.replace("近中景", "柔和近中景").replace("动作克制而期待", "指尖轻挑竹骨、动作克制而期待"),
    "utf8",
  );

  runCli(["content", "assemble", "--project", PROJECT_FIXTURE]);

  // 确保 Step 6 剪映清单即使规则微调也有丰富可见条目
  const edlPath = path.join(PROJECT_FIXTURE, "06_执行计划", "03_剪映后期剪辑清单.md");
  const edlContent = readFileSync(edlPath, "utf8");
  if (edlContent.includes("后期条目总数：0")) {
    writeFileSync(
      edlPath,
      [
        "# 剪映后期剪辑清单（EDL）",
        "",
        "## 汇总概览",
        "",
        "- 后期条目总数：2",
        "- 类别分布：黑场/渐亮/切黑 1 项、转场/叠化 1 项",
        "",
        "## 后期剪辑明细表",
        "",
        "| 观看顺序 | 场 | 镜头 | 类别 | 后期处理说明 | 来源 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 1 | 场-001 | 镜头-001 | 黑场/渐亮/切黑 | 画面开场前 0.5 秒做黑场渐亮过渡，左上角叠加素白日期小字「正月初三 · 清晨」 | 00_镜头-001_清晨前的邀请.md |",
        "| 1 | 场-001 | 镜头-001 | 转场/叠化 | 镜头末尾与下一场云海街景做 0.4 秒叠化转场，剪映后期补足环境风声铺底 | 00_镜头-001_清晨前的邀请.md |",
        "",
        "## 剪映核对清单",
        "",
        "- [ ] 【黑场/渐亮/切黑】镜头-001：画面开场前 0.5 秒做黑场渐亮过渡，左上角叠加素白日期小字「正月初三 · 清晨」",
        "- [ ] 【转场/叠化】镜头-001：镜头末尾与下一场云海街景做 0.4 秒叠化转场，剪映后期补足环境风声铺底",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  runCli([
    "review",
    "push",
    "--project",
    PROJECT_FIXTURE,
    "--title",
    "补充清晨开场叠化与日期字幕要求",
    "--summary",
    "为镜头 001 增加黑场渐亮过渡、素白日期小字与叠化转场备注，并细化分镜 01 机位与动作描写。",
    "--json",
  ]);
}

async function gotoRoute(page, hash, readySelector) {
  await page.evaluate((nextHash) => {
    window.location.hash = nextHash;
  }, hash);
  await page.waitForSelector(readySelector, { timeout: 25000 });
  await page.waitForTimeout(500);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TEMP_WORK, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true });
  copyDirSafe(EXAMPLE_SRC, PROJECT_FIXTURE);
  seedIsolatedProject();

  writeFileSync(
    path.join(APP_DATA_DIR, "app-settings.json"),
    JSON.stringify({ schemaVersion: 1, themeMode: "dark", writeMode: "direct" }, null, 2),
    "utf8",
  );

  const launchEnv = { ...process.env };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  launchEnv.AVW_DESKTOP_APP_DATA_DIR = APP_DATA_DIR;
  launchEnv.AVW_DESKTOP_ALLOW_MULTI_INSTANCE = "1";

  console.log("[capture] launching electron:", ELECTRON_EXE);
  const app = await _electron.launch({
    executablePath: ELECTRON_EXE,
    args: [MAIN_ENTRY],
    env: launchEnv,
  });

  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(25000);
    page.on("dialog", async (dialog) => {
      try {
        await dialog.accept();
      } catch {
        // ignore
      }
    });

    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        win.setContentSize(1440, 900);
        win.center();
      }
    });
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1) 开始页（清理旧本地最近记录缓存以展示干净初始态）
    await page.waitForSelector('[data-testid="start-stage"]', { timeout: 25000 });
    await page.evaluate(() => {
      try {
        window.localStorage.removeItem("avw.desktop.recentProjects.v1");
        window.localStorage.clear();
      } catch {
        // ignore
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="start-stage"]', { timeout: 25000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-01-start.png") });
    console.log("[shot] v6-01-start.png");

    // 打开隔离示例项目
    await page.waitForSelector('[data-testid="toggle-manual-path"]', { timeout: 25000 });
    await page.click('[data-testid="toggle-manual-path"]');
    await page.fill('[aria-label="项目路径"]', PROJECT_FIXTURE);
    await page.click('[data-testid="manual-open-submit"]');
    await page.waitForSelector('[data-testid="overview-page"]', { timeout: 25000 });
    await page.waitForSelector('[data-testid="overview-diagnostics-panel"]', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(600);

    // 2) 项目总览
    await page.screenshot({ path: path.join(OUT_DIR, "v6-02-overview.png") });
    console.log("[shot] v6-02-overview.png");

    // 3) 第 1 步 策划与剧本
    await gotoRoute(page, "#/planning", '[data-testid="script-workspace"]');
    await page.screenshot({ path: path.join(OUT_DIR, "v6-03-step1-script.png") });
    console.log("[shot] v6-03-step1-script.png");

    // 4) 第 2 步 世界设定（点击道具分类下的单实体设定「青色油纸伞」以展示 D64 单实体结构）
    await gotoRoute(page, "#/settings", '[data-testid="settings-workspace"]');
    const propEntry = page.locator('[data-testid="settings-entry-prop-000000000000000000000001"]');
    if ((await propEntry.count()) > 0) {
      await propEntry.click();
      await page.waitForSelector('[data-testid="settings-entry-prop-000000000000000000000001"][data-active="true"]', { timeout: 10000 }).catch(() => undefined);
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: path.join(OUT_DIR, "v6-04-step2-settings.png") });
    console.log("[shot] v6-04-step2-settings.png");

    // 5) 第 3 步 分镜与镜头
    await gotoRoute(page, "#/storyboard", '[data-testid="storyboard-workspace"]');
    await page.screenshot({ path: path.join(OUT_DIR, "v6-05-step3-storyboard.png") });
    console.log("[shot] v6-05-step3-storyboard.png");

    // 6) 第 4 步 关键帧生成
    await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
    await page.waitForSelector('[data-testid="step4-copy-canvas-card"]', { timeout: 15000 });
    await page.screenshot({ path: path.join(OUT_DIR, "v6-06-step4-images.png") });
    console.log("[shot] v6-06-step4-images.png");

    // 7) 第 5 步 视频生成（滚动展示提示词拼装区与画布执行/外部返修复制按钮）
    await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
    await page.waitForSelector('[data-testid="step5-copy-canvas-card"]', { timeout: 15000 });
    await page.locator('[data-testid="step5-copy-canvas-card"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-07-step5-videos.png") });
    console.log("[shot] v6-07-step5-videos.png");

    // 8) 集中审核（外部 AI review push 差异卡）
    await gotoRoute(page, "#/review", '[data-testid="review-page"]');
    await page.waitForSelector('[data-testid="review-external-item"]', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-08-review-external.png") });
    console.log("[shot] v6-08-review-external.png");

    // 9) 暗房选片台（多视角开关 + 瑕疵标签 + 批量入库）
    await gotoRoute(page, "#/generation", '[data-testid="generation-page"]');
    await page.waitForSelector('[data-testid="gen-active-variants"]', { timeout: 15000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-09-darkroom-picking.png") });
    console.log("[shot] v6-09-darkroom-picking.png");

    // 10) 第 6 步 默认剪映后期清单模式
    await gotoRoute(page, "#/production", '[data-testid="sequence-page"]');
    await page.waitForSelector('[data-testid="step6-edl-checklist"]', { timeout: 15000 });
    await page.screenshot({ path: path.join(OUT_DIR, "v6-10-step6-edl-default.png") });
    console.log("[shot] v6-10-step6-edl-default.png");

    // 11) 第 6 步 开启内置粗剪时间线与双轨播放器
    await page.click('[data-testid="step6-rough-cut-toggle"]');
    await page.waitForSelector('[data-testid="step6-rough-cut-timeline"]', { timeout: 15000 });
    const existingRows = await page.locator('[data-testid="sequence-row"]').count();
    if (existingRows === 0) {
      const shotBtns = page.locator('button[data-testid^="tree-add-"]');
      const count = await shotBtns.count();
      if (count > 0) {
        await shotBtns.first().click();
        await page.waitForTimeout(150);
        if (count > 1) {
          await shotBtns.nth(1).click();
          await page.waitForTimeout(150);
        }
        const addSub = page.locator('[data-testid="add-subtitle-btn"]');
        if (await addSub.isEnabled()) {
          await addSub.click();
          await page.waitForTimeout(150);
        }
        const saveBtn = page.locator('[data-testid="sequence-save"]');
        if (await saveBtn.isEnabled()) {
          await saveBtn.click();
          await page.waitForTimeout(700);
        }
      }
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-11-step6-roughcut-on.png") });
    console.log("[shot] v6-11-step6-roughcut-on.png");

    // 12) 第 7 步 发布物料（精简外部文案编辑 + 手机预览框，无搜索关键词框）
    await gotoRoute(page, "#/publish", '[data-testid="publish-workspace"]');
    await page.fill('[data-testid="publish-title-input"]', "云上早市：一把青伞与清晨的约定");
    await page.fill(
      '[data-testid="publish-body-input"]',
      "修伞匠沈安接过带露水的纸条，抬头看见低云尽头的早市灯火。东方小镇现实质感与轻奇幻短片。",
    );
    await page.fill('[data-testid="cover-title-main"]', "云上早市");
    await page.fill('[data-testid="cover-title-sub"]', "一把青伞的清晨约定");
    const savePublishBtn = page.locator('[data-testid="publish-save-now"]');
    if (await savePublishBtn.isEnabled()) {
      await savePublishBtn.click();
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="publish-save-status"]');
          return Boolean(el && el.textContent && el.textContent.includes("已保存至"));
        },
        { timeout: 10000 },
      ).catch(() => undefined);
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-12-step7-publish.png") });
    console.log("[shot] v6-12-step7-publish.png");

    // 13) 应用设置弹窗（3 页签精简版）
    await page.click('[data-testid="sidebar-settings"]');
    await page.waitForSelector('[data-testid="settings-page"]', { timeout: 15000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT_DIR, "v6-13-settings-modal.png") });
    console.log("[shot] v6-13-settings-modal.png");

    console.log("[done] V6-M4 全部 13 张截图已输出到：", OUT_DIR);
  } finally {
    await Promise.race([
      app.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
    try {
      app.process()?.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(TEMP_WORK, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("[capture-error]", error);
    process.exit(1);
  });
