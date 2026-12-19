// UI 收尾轮 —— 截图自证驱动脚本（Node + 全局 Playwright 的 _electron；输出直写 stdout）。
// 用法：node capture.mjs <输出目录>（在 apps/desktop 下运行；需先 pnpm desktop:build）。
// 三张截图：生成全链（完成待审核+刷新）/ 顺序表编辑（保存前差异确认）/ 导出回执（降级明示）。
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Playwright 用机器上的全局安装（本仓不引入该依赖；须经环境变量显式传入全局 node_modules 路径）。
const globalRoot = process.env.PLAYWRIGHT_GLOBAL_ROOT;
if (!globalRoot) {
  throw new Error("请设置当前机器 PLAYWRIGHT_GLOBAL_ROOT（指向全局 node_modules 目录），不复用硬编码本机路径。");
}
const requireFromGlobal = createRequire(path.join(globalRoot, "noop.js"));
const { _electron } = requireFromGlobal("playwright");

const desktopRoot = process.cwd();
const OUT_DIR = process.argv[2] ?? path.join(desktopRoot, "tests", "ui", "screenshots", "shots");
const PROJECT_ROOT = process.env.AVW_SCREENSHOT_PROJECT_ROOT ?? path.join(tmpdir(), "avw-screenshot-fixture");
const ELECTRON_EXE = path.join(desktopRoot, "node_modules", "electron", "dist", "electron.exe");
const HARNESS = path.join(desktopRoot, "tests", "ui", "screenshots", "harness-main.mjs");

mkdirSync(OUT_DIR, { recursive: true });

const app = await _electron.launch({ executablePath: ELECTRON_EXE, args: [HARNESS] });
const page = await app.firstWindow();
page.setDefaultTimeout(20000);

async function shot(name) {
  await page.waitForTimeout(400); // 等字体/过渡落定
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  console.log(`[shot] ${name}`);
}

try {
  /* ---- 打开项目（真实链路） ---- */
  await page.waitForSelector('[aria-label="项目路径"]');
  await page.fill('[aria-label="项目路径"]', PROJECT_ROOT);
  await page.getByRole("button", { name: /打开项目/ }).click();
  await page.waitForSelector('[data-testid="task-center"]'); // 总览页挂载标志

  /* ---- 1) 生成全链 ---- */
  await page.evaluate(() => {
    window.location.hash = "#/workbench";
  });
  await page.waitForSelector('[data-testid="material-description"]');
  await page.waitForSelector('[data-testid="generate-open"]');
  await page.click('[data-testid="generate-open"]');
  await page.waitForSelector('[data-testid="generate-config"]');
  await page.fill('[data-testid="generate-prompt"]', "近景：手握门把，门缝的光变宽，尘埃在光束里浮动，电影感。");
  await page.click('[data-testid="generate-next"]');
  await page.waitForSelector('[data-testid="generate-authorize-card"]');
  await page.click('[data-testid="generate-auth-checkbox"]');
  await page.click('[data-testid="generate-confirm"]');
  await page.waitForSelector('[data-testid="generate-success"]');
  await page.click('[data-testid="generate-refresh"]');
  await page.waitForSelector('[data-testid="generate-refresh-done"]');
  await shot("01-生成全链-完成待审核与刷新.png");
  await page.click('[data-testid="generate-close"]');

  /* ---- 2) 顺序表编辑（保存前差异确认） ---- */
  await page.evaluate(() => {
    window.location.hash = "#/sequence";
  });
  await page.waitForSelector('[data-testid="sequence-empty"]');
  await page.click('[data-testid="tree-add-shot-002"]');
  await page.click('[data-testid="tree-add-shot-001"]');
  await page.waitForSelector('[data-shot-id="shot-001"] [data-testid="segment-up"]');
  await page.click('[data-shot-id="shot-001"] [data-testid="segment-up"]');
  await page.fill('[data-shot-id="shot-001"] [data-testid="segment-trim-start"]', "0.5");
  await page.fill('[data-shot-id="shot-001"] [data-testid="segment-trim-end"]', "2");
  await page.click('[data-testid="sequence-save"]');
  await page.waitForSelector('[data-testid="sequence-save-confirm"]');
  await shot("02-顺序表-编辑与保存前差异确认.png");
  await page.click('[data-testid="sequence-save-confirm-put"]');
  await page.waitForSelector('[data-testid="sequence-saved-notice"]');

  /* ---- 3) 导出回执（降级明示） ---- */
  await page.click('[data-testid="export-trigger"]');
  await page.waitForSelector('[data-testid="export-receipt"]');
  await page.waitForSelector('[data-testid="export-jianying-degraded"]');
  await shot("03-导出回执-剪映降级明示.png");

  console.log("[done] 三张截图已输出到", OUT_DIR);
} finally {
  await app.close();
}
