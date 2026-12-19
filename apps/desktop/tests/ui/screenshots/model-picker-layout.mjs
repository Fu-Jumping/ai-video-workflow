// 在 apps/desktop 下，desktop:build 后运行；内存桩 + 独立 profile，真实 Electron 布局测量。
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const runtimeRoot = process.env.PLAYWRIGHT_GLOBAL_ROOT;
if (!runtimeRoot) throw new Error("请设置当前机器 PLAYWRIGHT_GLOBAL_ROOT，不复用旧机器配置");
const { _electron } = createRequire(path.join(runtimeRoot, "noop.js"))("playwright");
const PROJECT_ROOT = process.env.AVW_SCREENSHOT_PROJECT_ROOT ?? path.join(tmpdir(), "avw-screenshot-fixture");
const base = process.cwd();
const profile = await mkdtemp(path.join(tmpdir(), "round2-layout-"));
const records = [];
const environment = { ...process.env, AVW_LAYOUT_USER_DATA: profile };
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.NODE_OPTIONS;
const app = await _electron.launch({
  executablePath: path.join(base, "node_modules/electron/dist/electron.exe"),
  args: [path.join(base, "tests/ui/screenshots/harness-main.mjs")],
  env: environment,
});
try {
  const page = await app.firstWindow();
  await page.getByLabel("项目路径").fill(PROJECT_ROOT);
  await page.getByRole("button", { name: /打开项目/ }).click();
  await page.locator('[data-testid="task-center"]').waitFor();
  await page.evaluate(() => { location.hash = "#/workbench?shot=shot-001"; });
  const assistantToggle = page.getByRole("button", { name: "打开助手" });
  if (await assistantToggle.count()) await assistantToggle.click();
  const picker = page.getByRole("button", { name: "选择模型" });
  try { await picker.waitFor(); }
  catch (error) {
    const debugText = await page.locator("body").innerText().catch(() => "<no body>");
    console.error(JSON.stringify({ url: page.url(), panels: await page.locator('[data-testid="split-pane-panel"]').count(), chatInput: await page.locator('[data-testid="chat-input"]').count(), debugText: debugText.slice(0, 2000) }));
    throw error;
  }
  // app.ts 的最小支持窗宽为 780；从产品下限开始测，不以不可达窗宽代表产品。
  for (const width of [780, 900, 1100]) {
    const window = await app.browserWindow(page);
    await window.evaluate((win, size) => win.setSize(size, 800), width);
    await picker.click();
    const menu = page.getByRole("menu", { name: "模型" });
    await menu.waitFor();
    await menu.getByRole("menuitemradio", { name: "内置模拟", exact: true }).click({ trial: true });
    await menu.getByRole("menuitem", { name: "模型设置", exact: true }).click({ trial: true });
    const bounds = await menu.boundingBox();
    const trigger = await picker.boundingBox();
    const send = await page.getByRole("button", { name: "发送", exact: true }).boundingBox();
    const composer = await page.locator(".chat-input-dock > div").boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const record = { width, bounds, trigger, send, composer, viewport };
    if (!bounds || !trigger || !send || !composer || bounds.x < 0 || bounds.y < 0
        || bounds.x + bounds.width > viewport.width || bounds.y + bounds.height > trigger.y + 1
        || trigger.x + trigger.width > send.x + 1 || trigger.x < composer.x || trigger.y < composer.y
        || send.x + send.width > composer.x + composer.width + 1) throw new Error(JSON.stringify(record));
    records.push(record);
    console.log(JSON.stringify(record));
    if (process.env.AVW_LAYOUT_REPORT) await page.screenshot({ path: process.env.AVW_LAYOUT_REPORT.replace(/\.json$/u, `-${width}.png`) });
    await page.keyboard.press("Escape");
  }
  const external = await app.evaluate(() => globalThis.__layoutExternalRequests);
  if (external?.length !== 0) throw new Error("layout-external-request");
  console.log(JSON.stringify({ externalRequests: external.length }));
  if (process.env.AVW_LAYOUT_REPORT) await writeFile(process.env.AVW_LAYOUT_REPORT, JSON.stringify({ records, externalRequests: external.length }, null, 2) + "\n");
} finally {
  await app.close();
  await rm(profile, { recursive: true, force: true });
}
