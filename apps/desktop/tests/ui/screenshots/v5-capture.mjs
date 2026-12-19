// V5-P1 —— 真窗口 1:1 对照截图脚本（真实编译产物 + 真实服务，仅 mock 平台，0 付费额度）。
// 用法：PLAYWRIGHT_GLOBAL_ROOT=<全局 node_modules> AVW_SHOT_RUN=<批次名> node tests/ui/screenshots/v5-capture.mjs <输出目录> [项目源目录]
// 关键约束：宿主环境必须清空 ELECTRON_RUN_AS_NODE（env -u ELECTRON_RUN_AS_NODE）；
// 不调用任何真实模型 / 生图 / 生视频 / LibTV；隔离副本逐文件复制到工作区 .tmp/。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const globalRoot = process.env.PLAYWRIGHT_GLOBAL_ROOT;
if (!globalRoot) {
  throw new Error("请设置 PLAYWRIGHT_GLOBAL_ROOT（指向全局 node_modules 目录）。");
}
const requireFromGlobal = createRequire(path.join(globalRoot, "noop.js"));
const { _electron } = requireFromGlobal("playwright");

const desktopRoot = process.cwd();
const workspaceRoot = path.resolve(desktopRoot, "..", "..");
const OUT_DIR = path.resolve(process.argv[2] ?? path.join(workspaceRoot, ".tmp", "v5-shots"));
const SOURCE_PROJECT = path.resolve(process.argv[3] ?? path.join(workspaceRoot, "examples", "官方示例-云上早市"));
const RUN = process.env.AVW_SHOT_RUN ?? "default";
// 隔离副本放进名为「官方示例-云上早市」的子目录：截图里的作品名称显示为真实示例名，而不是 run-xxx。
const PROJECT_ROOT = path.join(workspaceRoot, ".tmp", "avw-v5-p1", `run-${RUN}`, "官方示例-云上早市");
const ELECTRON_EXE = path.join(desktopRoot, "node_modules", "electron", "dist", "electron.exe");

function copyTree(src, dst, rel = "") {
  for (const entry of readdirSync(path.join(src, rel), { withFileTypes: true })) {
    const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      mkdirSync(path.join(dst, nextRel), { recursive: true });
      copyTree(src, dst, nextRel);
    } else if (entry.isFile()) {
      writeFileSync(path.join(dst, nextRel), readFileSync(path.join(src, nextRel)));
    }
  }
}

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(PROJECT_ROOT, { recursive: true });
// AVW_SHOT_SEEDED=1：目录已由夹具脚本写入（含待审提案），不再用空示例覆盖。
if (process.env.AVW_SHOT_SEEDED !== "1") {
  copyTree(SOURCE_PROJECT, PROJECT_ROOT);
}

const app = await _electron.launch({
  executablePath: ELECTRON_EXE,
  args: [desktopRoot],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
});
const page = await app.firstWindow();
page.setDefaultTimeout(30000);
await page.waitForLoadState("domcontentloaded");
// 任务书要求固定 1440x900 真窗口（容器查询断点与原型截图一致）。
const sized = await app.browserWindow(page);
await sized.evaluate((win) => {
  win.setContentSize(1440, 900);
  win.center();
});
await page.waitForTimeout(600);
console.log(`[viewport] ${JSON.stringify(await page.viewportSize())} | inner=${await page.evaluate(() => `${window.innerWidth}x${window.innerHeight}`)}`);

async function shot(name) {
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  console.log(`[shot] ${name}`);
}

async function goto(hash) {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
  await page.waitForTimeout(1100);
}

try {
  await page.waitForSelector('button:has-text("输入路径")', { timeout: 30000 });
  await page.getByRole("button", { name: /输入路径/ }).click();
  const pathInput = page.locator('[aria-label="项目路径"]');
  await pathInput.waitFor({ state: "visible", timeout: 20000 });
  await pathInput.fill(PROJECT_ROOT);
  await page.locator('[data-testid="manual-open-submit"]').click();
  await page.waitForTimeout(4500);
  // 上一批次若被强制结束，会留下异常占用标记：接管后继续，保证脚本可重复运行。
  const takeover = page.locator('[data-testid="error-takeover-lock"]');
  if (await takeover.isVisible().catch(() => false)) {
    console.log("[lock] 检测到异常占用标记，接管后重开");
    await takeover.click();
    await page.waitForTimeout(4000);
  }
  await shot("00-open.png");

  await goto("#/overview");
  await page.waitForSelector('[data-testid="overview-page"]');
  await shot("01-overview.png");

  await goto("#/review");
  await page.waitForSelector('[data-testid="review-page"]');
  await shot("02-review.png");

  await goto("#/generation");
  await page.waitForSelector('[data-testid="generation-page"]');
  await shot("03-generation.png");

  await goto("#/app-settings");
  await page.waitForSelector('[data-testid="settings-ai"]', { timeout: 20000 });
  // 点选真实预设「DeepSeek」：展示完整三栏、状态标签、青色启用拨动开关与模型药丸。
  await page.locator('[data-testid="settings-provider-deepseek"]').click();
  await page.waitForTimeout(900);
  // 只做本地设置写入（零外呼）：补两条模型 ID，让右栏出现模型药丸与「当前默认」标签。
  // 重复添加（上一批次已写过）时按钮可能不可用：容错跳过，不影响本张截图。
  for (const model of ["deepseek-chat", "deepseek-reasoner"]) {
    try {
      const addInput = page.locator('[data-testid="settings-model-add-input"]');
      if (!(await addInput.isVisible().catch(() => false))) break;
      await addInput.fill(model);
      await page.locator('[data-testid="settings-model-add"]').click({ timeout: 5000 });
      await page.waitForTimeout(700);
    } catch {
      console.log(`[skip] 模型 ${model} 已存在或当前不可添加`);
    }
  }
  await page.waitForTimeout(1200);
  await shot("04-app-settings.png");

  // 切到「写入」页签并选中「审批档」：让内置模拟剧本能走到「落提案 → 收尾文本」，
  // 从而在助手面板里拍到真实的回复气泡 / 提案卡（仍为纯本地写入，0 外呼）。
  await page.locator('[data-testid="settings-tab-writing"]').click();
  await page.waitForTimeout(700);
  const approvalChoice = page.locator('label.settings-choice:has-text("审批档")');
  if (await approvalChoice.isVisible().catch(() => false)) {
    await approvalChoice.click();
    await page.waitForTimeout(900);
  }

  await goto("#/overview");
  await page.waitForTimeout(900);
  await page.keyboard.press("Control+/");
  await page.waitForTimeout(1500);
  // 用内置模拟模型（mock）触发一轮对话：严格 0 真实外呼、0 额度。
  const resetBtn = page.locator('[data-testid="chat-reset"]');
  if (await resetBtn.isVisible().catch(() => false)) {
    await resetBtn.click();
    await page.waitForTimeout(1200);
  }
  const chatInput = page.locator('[data-testid="chat-input"]');
  if (await chatInput.isVisible().catch(() => false)) {
    await chatInput.fill("把镜头 001 的开场节奏压快一点，先给我一份修改提案。");
    await page.locator('[data-testid="chat-send"]').click();
    // 等本轮收尾并等助手回复气泡真正落进线程（回读后仍可见），再拍。
    await page.locator('[data-testid="chat-run-end"]').first().waitFor({ state: "visible", timeout: 30000 }).catch(() => undefined);
    await page.locator('[data-testid="chat-agent-text"]').first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {
      console.log("[warn] 未等到助手回复气泡");
    });
    await page.waitForTimeout(2000);
  }
  await shot("05-assistant.png");
} finally {
  console.log(`[project] ${PROJECT_ROOT}`);
  await app.close();
}
