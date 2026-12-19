// V5 P4 真实窗口对照截图脚本（在仓库根或 apps/desktop 下经 node 执行；需先 pnpm desktop:build）。
// 仅用本地隔离复制的官方示例与模拟渠道（零外部请求、零真实付费额度）。
// 默认输出目录：.tmp/v5-p4-shots（可通过环境变量 OUT_DIR 或命令行第 1 参数覆盖）。
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..", "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");

function resolvePlaywrightGlobalRoot() {
  if (process.env.PLAYWRIGHT_GLOBAL_ROOT?.trim()) return process.env.PLAYWRIGHT_GLOBAL_ROOT.trim();
  if (process.env.NODE_PATH?.trim()) {
    for (const candidate of process.env.NODE_PATH.split(path.delimiter)) {
      const trimmed = candidate.trim();
      if (trimmed && existsSync(path.join(trimmed, "playwright"))) return trimmed;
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
        if (out && existsSync(path.join(out, "playwright"))) return out;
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
    if (existsSync(path.join(dir, "playwright"))) return dir;
  }
  throw new Error("未找到 Playwright：请设置 PLAYWRIGHT_GLOBAL_ROOT 或 NODE_PATH 指向包含 playwright 的目录。");
}

const requireFromGlobal = createRequire(path.join(resolvePlaywrightGlobalRoot(), "noop.js"));
const { _electron } = requireFromGlobal("playwright");

const OUT_DIR = path.resolve(process.env.OUT_DIR || process.argv[2] || path.join(REPO_ROOT, ".tmp", "v5-p4-shots"));
const TEMP_WORK = path.join(REPO_ROOT, ".tmp", "v5-p4-capture-runtime");
const PROJECT_FIXTURE = path.join(TEMP_WORK, "官方示例-云上早市");
const APP_DATA_DIR = path.join(TEMP_WORK, "app-data");
const EXAMPLE_SRC = path.join(REPO_ROOT, "examples", "官方示例-云上早市");
const ELECTRON_EXE = path.join(DESKTOP_ROOT, "node_modules", "electron", "dist", "electron.exe");
const MAIN_ENTRY = path.join(DESKTOP_ROOT, "out", "main", "main.js");

if (!existsSync(ELECTRON_EXE) || !existsSync(MAIN_ENTRY)) {
  throw new Error("请先执行 pnpm desktop:build 生成 Electron 构建产物。");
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

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TEMP_WORK, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true });
  copyDirSafe(EXAMPLE_SRC, PROJECT_FIXTURE);

  // 确保测试隔离应用设置目录严格走本地模拟模式（不读取本机真实密钥、不耗任何额度）
  writeFileSync(
    path.join(APP_DATA_DIR, "app-settings.json"),
    JSON.stringify({ schemaVersion: 1, themeMode: "dark", generationPlatform: "mock" }, null, 2),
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
        // ignore if already dismissed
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

    // 通过真实“打开项目”入口加载隔离示例工程
    await page.waitForSelector('[data-testid="toggle-manual-path"]', { timeout: 25000 });
    await page.click('[data-testid="toggle-manual-path"]');
    await page.fill('[aria-label="项目路径"]', PROJECT_FIXTURE);
    await page.click('[data-testid="manual-open-submit"]');
    await page.waitForSelector('nav[aria-label="主导航"], [data-testid="overview-page"]', { timeout: 25000 });

    // 1) 第 6 步：成片剪辑与导出（#/production）
    await page.evaluate(() => {
      window.location.hash = "#/production";
    });
    await page.waitForSelector('[data-testid="sequence-page"]', { timeout: 20000 });
    await page.waitForSelector('[data-testid="sequence-editor"]', { timeout: 20000 });
    // 若示例项目默认顺序表为空，点按左侧可用镜头与加字幕以完整展示双轨时间线状态
    const existingRows = await page.locator('[data-testid="sequence-row"]').count();
    if (existingRows === 0) {
      const firstShot = page.locator('button[data-testid^="tree-add-"]').first();
      if ((await firstShot.count()) > 0) {
        await firstShot.click();
        await page.waitForTimeout(200);
        if ((await page.locator('button[data-testid^="tree-add-"]').count()) > 1) {
          await page.locator('button[data-testid^="tree-add-"]').nth(1).click();
        }
        const firstTypeSelect = page.locator('[data-testid="segment-clip-type"]').first();
        if ((await firstTypeSelect.count()) > 0) {
          await firstTypeSelect.selectOption("placeholder_still");
          await page.waitForTimeout(150);
        }
        const addSub = page.locator('[data-testid="add-subtitle-btn"]');
        if (await addSub.isEnabled()) await addSub.click();
        const saveBtn = page.locator('[data-testid="sequence-save"]');
        if (await saveBtn.isEnabled()) {
          await saveBtn.click();
          await page.waitForTimeout(600);
        }
      }
    }
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, "p4-01-production.png") });
    console.log("[shot] p4-01-production.png");

    // 3) 素材库（#/library）—— 先跳转干净页，避免第7步离开守卫弹确认框
    await page.evaluate(() => {
      window.location.hash = "#/library";
    });
    await page.waitForSelector('[data-testid="library-page"]', { timeout: 20000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(OUT_DIR, "p4-03-library.png") });
    console.log("[shot] p4-03-library.png");

    // 2) 第 7 步：发布物料与右栏手机端预览框（#/publish）
    await page.evaluate(() => {
      window.location.hash = "#/publish";
    });
    await page.waitForSelector('[data-testid="publish-workspace"]', { timeout: 20000 });
    // 走离线 Step 1-3 AI 起草 + 生成离线横版主封面（0 额度）以呈现饱满真实的预览卡
    await page.click('[data-testid="publish-ai-draft"]');
    await page.waitForTimeout(500);
    await page.click('[data-testid="publish-gen-cover-16x9"]');
    await page.waitForTimeout(500);
    await page.waitForSelector('[data-testid="publish-phone-preview"]', { timeout: 15000 });
    await page.screenshot({ path: path.join(OUT_DIR, "p4-02-publish.png") });
    console.log("[shot] p4-02-publish.png");

    // 4) 第 7 步封面裁切弹窗（项目内选图 + 鼠标拖拽锁比例安全框 + 引导线）
    await page.click('[data-testid="publish-open-crop-modal"]');
    await page.waitForSelector('[data-testid="publish-crop-modal"]', { timeout: 15000 });
    await page.click('[data-testid="crop-ratio-3:4"]');
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, "p4-04-publish-crop.png") });
    console.log("[shot] p4-04-publish-crop.png");

    // 关闭弹窗并保存，清空未保存离开守卫后再退出
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="publish-save-now"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="publish-save-status"]');
      return Boolean(el && el.textContent && el.textContent.includes("已保存至"));
    }, { timeout: 10000 }).catch(() => undefined);

    console.log("[done] P4 截图已输出到：", OUT_DIR);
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
