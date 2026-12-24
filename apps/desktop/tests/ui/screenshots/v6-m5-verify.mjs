// V6-M5 生成扩展真窗交互验收与实拍脚本（真实 Electron 窗口 1440×900，严格 0 外网请求、0 付费额度）。
// 全程通过内置本地 Node 桩脚本（AVW_DREAMINA_CLI_PATH）模拟 dreamina-canvas 与本地 Mock 平台，
// 输出 14 张 1440×900 实拍图并执行完整程序化 DOM/样式/状态/落盘断言。
// 默认输出目录：<repo>/.tmp/v6-m5-shots（支持 --out <dir>、--out=<dir>、位置参数或 OUT_DIR 环境变量覆盖）。
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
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
  return path.join(REPO_ROOT, ".tmp", "v6-m5-shots");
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
const TEMP_WORK = path.join(os.tmpdir(), "avw-v6-m5-verify-runtime");
const EMPTY_PROJECT_DIR = path.join(TEMP_WORK, "empty-project");
const SAMPLE_PROJECT_DIR = path.join(TEMP_WORK, "官方示例-云上早市");
const APP_DATA_DIR = path.join(TEMP_WORK, "app-data");
const STUB_DIR = path.join(TEMP_WORK, "dreamina-stub");
const STUB_CLI_PATH = path.join(STUB_DIR, "dreamina-canvas-stub.mjs");
const STUB_STATE_PATH = path.join(STUB_DIR, "stub-state.json");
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

const assertions = [];
function assert(condition, message) {
  if (!condition) {
    console.error(`[FAIL] ${message}`);
    throw new Error(message);
  }
  assertions.push(message);
  console.log(`[PASS] ${message}`);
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

function createCinematicGradientPng(width, height, topRgb, bottomRgb, accentRgb = [0, 208, 220]) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    const ty = height > 1 ? y / (height - 1) : 0;
    const baseR = topRgb[0] + (bottomRgb[0] - topRgb[0]) * ty;
    const baseG = topRgb[1] + (bottomRgb[1] - topRgb[1]) * ty;
    const baseB = topRgb[2] + (bottomRgb[2] - topRgb[2]) * ty;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      const tx = width > 1 ? x / (width - 1) : 0;
      // 柔和电影景深光晕与地平线云层轮廓，确保暗房选片台肉眼清晰可辨
      const dx = (tx - 0.52) * 1.6;
      const dy = (ty - 0.42) * 1.1;
      const glow = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy)) * 0.48;
      const horizon = ty > 0.62 && ty < 0.72 ? 18 : 0;
      const ridge =
        ty > 0.7 + Math.sin(tx * Math.PI * 3.2) * 0.05 + Math.cos(tx * Math.PI * 7.0) * 0.018
          ? -32
          : 0;
      const frameLine =
        Math.abs(tx - 0.333) < 0.0025 || Math.abs(tx - 0.666) < 0.0025 || Math.abs(ty - 0.333) < 0.003
          ? 14
          : 0;
      const r = Math.round(baseR * (1 - glow) + accentRgb[0] * glow + horizon + ridge + frameLine);
      const g = Math.round(baseG * (1 - glow) + accentRgb[1] * glow + horizon + ridge + frameLine);
      const b = Math.round(baseB * (1 - glow) + accentRgb[2] * glow + horizon + ridge + frameLine);
      raw[px] = Math.max(0, Math.min(255, r));
      raw[px + 1] = Math.max(0, Math.min(255, g));
      raw[px + 2] = Math.max(0, Math.min(255, b));
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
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

function buildValidMinimalMp4Buffer() {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  const moov = Buffer.from([
    0x00, 0x00, 0x00, 0x08,
    0x6d, 0x6f, 0x6f, 0x76, // moov
  ]);
  return Buffer.concat([ftyp, moov]);
}

function createDreaminaStubCli() {
  mkdirSync(STUB_DIR, { recursive: true });
  const generatedPng = createCinematicGradientPng(640, 360, [24, 52, 82], [238, 168, 92], [38, 214, 224]);
  const generatedMp4 = buildValidMinimalMp4Buffer();

  const initialState = {
    authenticated: true,
    nextCanvasSeq: 2,
    nextResourceSeq: 1,
    nextNodeSeq: 1,
    creditTokenSecret: "ctok_m5_verify_ephemeral_secret_never_persist",
    quoteCredits: 24,
    quoteCeiling: 30,
    currentCanvasId: "11111111-2222-4333-8444-000000000001",
    canvases: [
      {
        projectId: "11111111-2222-4333-8444-000000000001",
        title: "历史示例画布",
        webUrl: "https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001",
      },
    ],
    pollCallsBySubmit: {},
    invocations: [],
  };
  writeFileSync(STUB_STATE_PATH, JSON.stringify(initialState, null, 2), "utf8");

  const stubSource = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const STATE_PATH = ${JSON.stringify(STUB_STATE_PATH)};
const PNG_BUF = Buffer.from(${JSON.stringify(generatedPng.toString("base64"))}, "base64");
const MP4_BUF = Buffer.from(${JSON.stringify(generatedMp4.toString("base64"))}, "base64");

const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
const argv = process.argv.slice(2);
state.invocations.push({ argv });
writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");

function flagValue(name) {
  const idx = argv.indexOf(name);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify({ schemaVersion: "2", ...payload }) + "\\n");
  process.exit(exitCode);
}

const cmd = argv[0];
const sub = argv[1];

if (cmd === "version") {
  emit(0, { ok: true, data: { version: "1.5.4-stub" }, meta: { requestId: "req-ver-m5" } });
}

if (cmd === "auth" && sub === "account") {
  if (!state.authenticated) {
    emit(11, { ok: false, error: { code: 40001, message: "Authentication required.", reason: "not_logged_in" } });
  }
  emit(0, {
    ok: true,
    data: {
      account: {
        accountId: "acc_m5_001",
        displayName: "即梦导演测试号",
        membership: "Pro 创作者版",
        credits: 1280,
      },
    },
    meta: { requestId: "req-auth-m5" },
  });
}

if (cmd === "auth" && sub === "login") {
  if (state.authenticated) {
    emit(0, { ok: true, data: { status: "reused" } });
  }
  emit(0, {
    ok: true,
    data: {
      status: "authorization_required",
      challenge: {
        deviceCode: "dc_m5_stub_001",
        userCode: "AVW-0300",
        verificationUri: "https://jimeng.example.invalid/device",
        verificationUriComplete: "https://jimeng.example.invalid/device?code=AVW-0300",
        expiresInSeconds: 300,
      },
    },
  });
}

if (cmd === "auth" && sub === "wait") {
  state.authenticated = true;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { status: "logged_in", account: { displayName: "即梦导演测试号" } } });
}

if (!state.authenticated) {
  emit(11, { ok: false, error: { code: 40001, message: "Login required." } });
}

if (cmd === "canvas" && sub === "current") {
  const cur = state.canvases.find((item) => item.projectId === state.currentCanvasId) || state.canvases[0] || null;
  emit(0, { ok: true, data: { project: cur } });
}

if (cmd === "canvas" && sub === "ls") {
  emit(0, { ok: true, data: { items: state.canvases } });
}

if (cmd === "canvas" && sub === "create") {
  const title = argv[2] || "未命名画布";
  const seq = state.nextCanvasSeq++;
  const projectId = "11111111-2222-4333-8444-" + String(seq).padStart(12, "0");
  const created = {
    projectId,
    title,
    webUrl: "https://jimeng.jianying.com/ai-tool/canvas/" + projectId,
  };
  state.canvases.unshift(created);
  state.currentCanvasId = projectId;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { project: created } });
}

if (cmd === "model" && sub === "ls") {
  const type = flagValue("--type") || "image";
  const items = type === "video"
    ? [
        {
          canonicalModel: "seedance_2.5",
          displayName: "Seedance 2.5（即梦主力视频）",
          modes: ["t2v", "first_last_frame", "m2v"],
          references: { max: 9 },
          ratios: ["16:9", "9:16"],
          resolutions: ["720P", "1080P"],
          durations: [5, 10, 15],
        },
      ]
    : [
        {
          canonicalModel: "seedream_5.5",
          displayName: "Seedream 5.5（即梦主力图像）",
          modes: ["t2i", "i2i"],
          references: { max: 6 },
          ratios: ["16:9", "9:16", "1:1", "3:4"],
          resolutions: ["2K", "4K"],
        },
      ];
  emit(0, { ok: true, data: { items } });
}

if (cmd === "resource" && sub === "upload") {
  const filePath = flagValue("--file");
  if (!filePath) emit(2, { ok: false, error: { code: 2, message: "Missing --file" } });
  const seq = state.nextResourceSeq++;
  const resourceId = "22222222-3333-4444-8555-" + String(seq).padStart(12, "0");
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { resourceId, mediaType: filePath.endsWith(".mp4") ? "video" : "image" } });
}

if (cmd === "node" && sub === "create") {
  if (argv.includes("--run")) {
    emit(2, { ok: false, error: { code: 2, message: "Draft node create must never pass --run" } });
  }
  const mediaType = argv[2] || "image";
  const mode = flagValue("--mode") || "import";
  const seq = state.nextNodeSeq++;
  const nodeId = "node_" + mediaType + "_" + seq;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { node: { nodeId, mediaType, mode } } });
}

if (cmd === "node" && sub === "quote") {
  const nodeId = flagValue("--node-id");
  emit(0, {
    ok: true,
    data: {
      nodeId,
      estimatedCredits: state.quoteCredits,
      minimumCreditCeiling: state.quoteCeiling,
      creditUnit: "积分",
      requiresConfirmation: true,
      warnings: ["本地桩测试报价（0 真实扣费，确认后下载测试图至暗房）"],
    },
  });
}

if (cmd === "node" && sub === "confirm") {
  const ceiling = Number(flagValue("--credit-ceiling") || "0");
  if (ceiling < state.quoteCeiling) {
    emit(10, {
      ok: false,
      error: { code: 40018, message: "Ceiling lower than minimum required." },
      creditConfirmation: { reason: "ceiling_too_low", minimumCreditCeiling: state.quoteCeiling },
    });
  }
  emit(0, { ok: true, data: { creditToken: state.creditTokenSecret } });
}

if (cmd === "node" && sub === "run") {
  const submitId = flagValue("--submit-id");
  const nodeId = flagValue("--node-id");
  const creditToken = flagValue("--credit-token");
  if (creditToken !== state.creditTokenSecret) {
    emit(10, {
      ok: false,
      error: { code: 40018, message: "Missing or invalid credit token." },
      creditConfirmation: { reason: "unconfirmed", minimumCreditCeiling: state.quoteCeiling },
    });
  }
  emit(0, {
    ok: true,
    data: {
      submission: { submitId, nodeId },
      items: [{ nodeId, submitId, state: "accepted" }],
    },
  });
}

if (cmd === "operation" && sub === "status") {
  const submitId = argv[2];
  const calls = (state.pollCallsBySubmit[submitId] || 0) + 1;
  state.pollCallsBySubmit[submitId] = calls;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  if (calls === 1) {
    emit(0, { ok: true, data: { state: "running", resources: [] } });
  }
  emit(0, {
    ok: true,
    data: {
      state: "succeeded",
      creditsAmount: state.quoteCredits,
      resources: [{ resourceId: "33333333-4444-4555-8666-000000000001", state: "succeeded" }],
    },
  });
}

if (cmd === "resource" && sub === "download") {
  const outFile = flagValue("--output");
  if (!outFile) emit(2, { ok: false, error: { code: 2, message: "Missing --output" } });
  mkdirSync(path.dirname(outFile), { recursive: true });
  const buf = outFile.endsWith(".mp4") ? MP4_BUF : PNG_BUF;
  writeFileSync(outFile, buf);
  emit(0, { ok: true, data: { outputPath: outFile, sizeBytes: buf.length } });
}

emit(2, { ok: false, error: { code: 2, message: "Unsupported stub command: " + argv.join(" ") } });
`;
  writeFileSync(STUB_CLI_PATH, stubSource, "utf8");
}

function readStubState() {
  return JSON.parse(readFileSync(STUB_STATE_PATH, "utf8"));
}

function countStubCommand(cmd, sub) {
  const state = readStubState();
  return state.invocations.filter((item) => item.argv[0] === cmd && item.argv[1] === sub).length;
}

function runCli(args, cwd = SAMPLE_PROJECT_DIR) {
  execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function seedIsolatedSampleProject() {
  const settingMediaDir = path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "角色", "沈安");
  mkdirSync(settingMediaDir, { recursive: true });
  const c1Name = "chr-000000000000000000000001_沈安_foundation_v001_c01.png";
  const c1Buf = createCinematicGradientPng(480, 270, [34, 62, 88], [18, 28, 42], [90, 160, 210]);
  writeFileSync(path.join(settingMediaDir, c1Name), c1Buf);

  const mediaRecordsDir = path.join(SAMPLE_PROJECT_DIR, "素材记录");
  mkdirSync(mediaRecordsDir, { recursive: true });
  const now = "2026-12-17T03:00:00.000Z";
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
      "当前选用: 已启用 1 张定妆图",
      "启用清单:",
      `  - 文件: ${c1Name}`,
      '    子标签: "@沈安_正面三视图"',
      "    启用: 是",
      "    状态: 通过",
      `创建时间: "${now}"`,
      `更新时间: "${now}"`,
      "候选:",
      "  - 版本: v001",
      "    候选: c01",
      `    文件: ${c1Name}`,
      `    相对路径: 02_世界设定/角色/沈安/${c1Name}`,
      "    平台: 平台已完成",
      "    下载: 已下载",
      "    审核: 通过",
      "    选用: 是",
      '    子标签: "@沈安_正面三视图"',
      `    字节: ${c1Buf.length}`,
      "    目录: 02_世界设定/角色/沈安",
      "    说明: 外部定妆导入",
      "---",
      "",
      "# 沈安 · 三视图",
      "",
    ].join("\n"),
    "utf8",
  );

  runCli(["content", "assemble", "--project", SAMPLE_PROJECT_DIR]);
}

function collectFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function gotoRoute(page, hash, readySelector) {
  await page.evaluate((nextHash) => {
    window.location.hash = nextHash;
  }, hash);
  await page.waitForSelector(readySelector, { timeout: 25000 });
  await page.waitForTimeout(450);
}

async function openProjectViaManualInput(page, projectDir) {
  await page.evaluate(() => {
    window.location.hash = "#/open";
  });
  await page.waitForSelector('[data-testid="start-stage"]', { timeout: 25000 });
  const manualBox = page.locator('[data-testid="manual-path-box"]');
  if ((await manualBox.count()) === 0) {
    await page.click('[data-testid="toggle-manual-path"]');
    await page.waitForSelector('[data-testid="manual-path-box"]', { timeout: 10000 });
  }
  await page.fill('[aria-label="项目路径"]', projectDir);
  await page.click('[data-testid="manual-open-submit"]');
  await page.waitForSelector('[data-testid="overview-page"]', { timeout: 25000 });
  await page.waitForTimeout(450);
}

async function setThemeMode(page, targetTheme) {
  const current = await page.evaluate(() => document.documentElement.dataset.theme || "dark");
  if ((targetTheme === "light" && current === "light") || (targetTheme === "dark" && current !== "light")) {
    return;
  }
  await page.click('[data-testid="sidebar-theme-toggle"]');
  await page.waitForTimeout(350);
  const next = await page.evaluate(() => document.documentElement.dataset.theme || "dark");
  assert(
    targetTheme === "light" ? next === "light" : next !== "light",
    `Theme switched to ${targetTheme} (got ${next})`,
  );
}

async function assertGutterBackground(page, expectedRgb, label) {
  const res = await page.evaluate((targetRgb) => {
    const surface = document.querySelector(".app-surface");
    if (!surface) return { ok: false, reason: "missing .app-surface" };
    const surfaceBg = getComputedStyle(surface).backgroundColor;
    const toolbar = document.querySelector(".ws-toolbar");
    const center = document.querySelector(".ws-center, .ws-left-rail, .gen-rail");
    let gapBg = null;
    if (toolbar && center) {
      const tbRect = toolbar.getBoundingClientRect();
      const ctRect = center.getBoundingClientRect();
      if (ctRect.top - tbRect.bottom >= 2) {
        const probeX = Math.round(ctRect.left + Math.min(40, ctRect.width / 2));
        const probeY = Math.round((tbRect.bottom + ctRect.top) / 2);
        for (const el of document.elementsFromPoint(probeX, probeY)) {
          const bg = getComputedStyle(el).backgroundColor;
          if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
            gapBg = bg;
            break;
          }
        }
      }
    }
    return { ok: true, surfaceBg, gapBg };
  }, expectedRgb);
  assert(res.ok, `${label}: ${res.reason ?? "ok"}`);
  assert(res.surfaceBg === expectedRgb, `${label}: .app-surface gutter === ${expectedRgb} (got ${res.surfaceBg})`);
  if (res.gapBg !== null) {
    assert(res.gapBg === expectedRgb, `${label}: toolbar/panel gap === ${expectedRgb} (got ${res.gapBg})`);
  }
}

async function assertIconButtonsBorderless(page, label, rootSelector = "body") {
  const bad = await page.evaluate((scopeSel) => {
    const root = document.querySelector(scopeSel) || document.body;
    const violations = [];
    const btns = root.querySelectorAll(".btn-icon, .btn-icon-sm, .icon-btn, .gen-ext-icon-btn, .settings-dialog__close");
    for (const el of btns) {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || cs.display === "none" || cs.visibility === "hidden") continue;
      if (el.matches(":hover") || el.matches(":focus-visible")) continue;
      const borders = [
        [cs.borderTopWidth, cs.borderTopColor],
        [cs.borderRightWidth, cs.borderRightColor],
        [cs.borderBottomWidth, cs.borderBottomColor],
        [cs.borderLeftWidth, cs.borderLeftColor],
      ];
      const hasBorder = borders.some(([w, c]) => w !== "0px" && c !== "rgba(0, 0, 0, 0)" && c !== "transparent");
      if (hasBorder) {
        violations.push(`${el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className} (${cs.borderTopWidth} ${cs.borderTopColor})`);
      }
    }
    return violations;
  }, rootSelector);
  assert(bad.length === 0, `${label}: visible icon-only buttons have ZERO static border (violations: ${bad.join("; ")})`);
}

async function assertInputsBorderlessAndContrasty(page, label, rootSelector = "body") {
  const result = await page.evaluate((scopeSel) => {
    const root = document.querySelector(scopeSel) || document.body;
    const violations = [];
    let checked = 0;
    const controls = root.querySelectorAll(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="range"]):not([type="hidden"]), textarea, select',
    );
    for (const el of controls) {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || cs.display === "none" || cs.visibility === "hidden") continue;
      checked += 1;
      const borders = [
        [cs.borderTopWidth, cs.borderTopColor],
        [cs.borderRightWidth, cs.borderRightColor],
        [cs.borderBottomWidth, cs.borderBottomColor],
        [cs.borderLeftWidth, cs.borderLeftColor],
      ];
      const hasBorder = borders.some(([w, c]) => w !== "0px" && c !== "rgba(0, 0, 0, 0)" && c !== "transparent");
      if (hasBorder) {
        violations.push(
          `border on ${el.tagName}[${el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className}]: ${cs.borderTopWidth} ${cs.borderTopColor}`,
        );
      }
      const parentCard = el.closest(".gen-ext-panel, .gen-ext-dialog, .settings-dialog, .ws-center, .ws-right-rail, .ws-left-rail");
      if (parentCard) {
        const cardBg = getComputedStyle(parentCard).backgroundColor;
        if (cs.backgroundColor === "rgba(0, 0, 0, 0)" || cs.backgroundColor === "transparent") {
          violations.push(`transparent bg on ${el.tagName}[${el.getAttribute("data-testid") || el.className}]`);
        } else if (cs.backgroundColor === cardBg) {
          violations.push(`same bg (${cs.backgroundColor}) as parent on ${el.tagName}[${el.getAttribute("data-testid") || el.className}]`);
        }
      }
    }
    return { checked, violations };
  }, rootSelector);
  assert(result.checked > 0, `${label}: inspected >= 1 visible input/select/textarea (checked=${result.checked})`);
  assert(
    result.violations.length === 0,
    `${label}: inputs/selects/textareas have ZERO static border and distinct fill contrast (violations: ${result.violations.join("; ")})`,
  );
}

async function openSettingsTab(page, tabTestId, waitSelector) {
  if ((await page.locator('[data-testid="settings-page"]').count()) === 0) {
    await page.click('[data-testid="sidebar-settings"]');
    await page.waitForSelector('[data-testid="settings-page"]', { timeout: 15000 });
  }
  await page.click(`[data-testid="${tabTestId}"]`);
  await page.waitForSelector(waitSelector, { timeout: 15000 });
  await page.waitForTimeout(350);
}

async function closeSettingsModal(page) {
  if ((await page.locator('[data-testid="settings-done"]').count()) > 0) {
    await page.click('[data-testid="settings-done"]');
    await page.waitForTimeout(300);
  }
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TEMP_WORK, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true });
  mkdirSync(EMPTY_PROJECT_DIR, { recursive: true });

  createDreaminaStubCli();
  copyDirSafe(EXAMPLE_SRC, SAMPLE_PROJECT_DIR);
  seedIsolatedSampleProject();

  writeFileSync(
    path.join(APP_DATA_DIR, "app-settings.json"),
    JSON.stringify({ schemaVersion: 1, themeMode: "dark", writeMode: "direct" }, null, 2),
    "utf8",
  );

  const launchEnv = { ...process.env };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  launchEnv.AVW_DESKTOP_APP_DATA_DIR = APP_DATA_DIR;
  launchEnv.AVW_DESKTOP_ALLOW_MULTI_INSTANCE = "1";
  launchEnv.AVW_DREAMINA_CLI_PATH = STUB_CLI_PATH;

  console.log("[v6-m5-verify] launching electron:", ELECTRON_EXE);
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

    // 清理 localStorage 并打开隔离示例副本
    await page.waitForSelector('[data-testid="start-stage"]', { timeout: 25000 });
    await page.evaluate(() => {
      try {
        window.localStorage.clear();
      } catch {
        // ignore
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="start-stage"]', { timeout: 25000 });
    await openProjectViaManualInput(page, SAMPLE_PROJECT_DIR);

    // =========================================================================
    // 1. m5-01-step1-menu-left-aligned.png
    // =========================================================================
    console.log("=== [1/14] Step 1 menu left alignment & 查波及影响 copy ===");
    await gotoRoute(page, "#/planning", '[data-testid="script-workspace"]');
    await page.click('[data-testid="script-more-toggle"]');
    await page.waitForSelector('[data-testid="planning-impact-btn"]', { timeout: 10000 });
    await page.waitForTimeout(250);
    const step1MenuCheck = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('[role="menu"] .menu-item')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const nonFlexStart = items
        .filter((el) => getComputedStyle(el).justifyContent !== "flex-start")
        .map((el) => `${(el.textContent || "").trim()}=${getComputedStyle(el).justifyContent}`);
      const impactText = (document.querySelector('[data-testid="planning-impact-btn"]')?.textContent || "").trim();
      const bodyText = document.body.innerText || "";
      return {
        itemCount: items.length,
        nonFlexStart,
        impactText,
        hasLegacyAiLabel: bodyText.includes("AI 查影响"),
      };
    });
    assert(step1MenuCheck.itemCount > 0, `Shot 01: Step 1 popover menu renders ${step1MenuCheck.itemCount} items`);
    assert(
      step1MenuCheck.nonFlexStart.length === 0,
      `Shot 01: all .menu-item use justify-content: flex-start (violations: ${step1MenuCheck.nonFlexStart.join(", ")})`,
    );
    assert(
      step1MenuCheck.impactText.includes("查波及影响"),
      `Shot 01: menu contains "查波及影响" (got "${step1MenuCheck.impactText}")`,
    );
    assert(!step1MenuCheck.hasLegacyAiLabel, 'Shot 01: ZERO occurrence of legacy "AI 查影响"');
    await page.screenshot({ path: path.join(OUT_DIR, "m5-01-step1-menu-left-aligned.png") });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // =========================================================================
    // 2. m5-02-step3-light-placeholder.png
    // =========================================================================
    console.log("=== [2/14] Step 3 light mode missing-image placeholder opacity <= 0.2 ===");
    await setThemeMode(page, "light");
    await gotoRoute(page, "#/storyboard", '[data-testid="storyboard-workspace"]');
    await page.waitForSelector(".pg-storyboard .m3-sb-art-empty img", { timeout: 15000 });
    await page.waitForTimeout(350);
    const step3LightPlaceholder = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll(".pg-storyboard .m3-sb-art-empty img")).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const opacities = imgs.map((el) => Number.parseFloat(getComputedStyle(el).opacity));
      return { count: imgs.length, opacities };
    });
    assert(
      step3LightPlaceholder.count > 0,
      `Shot 02: visible Step 3 empty placeholder images found (count=${step3LightPlaceholder.count})`,
    );
    assert(
      step3LightPlaceholder.opacities.every((v) => Number.isFinite(v) && v <= 0.2),
      `Shot 02: Step 3 light mode placeholder opacity <= 0.2 (values=${step3LightPlaceholder.opacities.join(", ")})`,
    );
    await assertGutterBackground(page, "rgb(208, 215, 227)", "Shot 02 Step 3 (light)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-02-step3-light-placeholder.png") });
    await setThemeMode(page, "dark");

    // =========================================================================
    // 3. m5-03-empty-step4-refresh.png
    // =========================================================================
    console.log("=== [3/14] Empty project Step 4 zero legacy tree + styled refresh button ===");
    const createEmptyRes = await page.evaluate(async (targetDir) => {
      return window.desktop.apiRequest("POST", "/api/project/create", { path: targetDir });
    }, EMPTY_PROJECT_DIR);
    assert(
      createEmptyRes?.status === 200 && createEmptyRes?.body?.ok === true,
      `Shot 03: POST /api/project/create succeeded (status=${createEmptyRes?.status})`,
    );
    await openProjectViaManualInput(page, EMPTY_PROJECT_DIR);
    await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
    const emptyStep4Check = await page.evaluate(() => {
      const wsDocs = document.querySelectorAll('[data-testid="workspace-documents"]').length;
      const sceneTree = document.querySelectorAll(".scene-tree, .scene-tree__title").length;
      const rawText = document.body.innerText || "";
      const buttons = Array.from(document.querySelectorAll("button")).filter((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && (btn.textContent || "").trim() === "刷新";
      });
      const refreshBtn = buttons[0] || null;
      let refreshInfo = null;
      if (refreshBtn) {
        const cs = getComputedStyle(refreshBtn);
        const svg = refreshBtn.querySelector("svg");
        const svgRect = svg ? svg.getBoundingClientRect() : null;
        const hasVisibleBorder =
          cs.borderTopWidth !== "0px" &&
          cs.borderTopColor !== "rgba(0, 0, 0, 0)" &&
          cs.borderTopColor !== "transparent";
        const hasVisibleBg = cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
        refreshInfo = {
          hasSvgIcon: Boolean(svgRect && svgRect.width > 0 && svgRect.height > 0),
          hasVisibleBorder,
          hasVisibleBg,
          border: `${cs.borderTopWidth} ${cs.borderTopColor}`,
          bg: cs.backgroundColor,
        };
      }
      return {
        wsDocs,
        sceneTree,
        hasLegacyCopy: rawText.includes("本步文档") || rawText.includes("内容树索引"),
        refreshFound: Boolean(refreshBtn),
        refreshInfo,
      };
    });
    assert(emptyStep4Check.wsDocs === 0 && emptyStep4Check.sceneTree === 0, "Shot 03: zero legacy doc-tree DOM");
    assert(!emptyStep4Check.hasLegacyCopy, "Shot 03: zero legacy fallback copy");
    assert(emptyStep4Check.refreshFound, 'Shot 03: empty Step 4 displays "刷新" button');
    assert(
      Boolean(emptyStep4Check.refreshInfo?.hasSvgIcon),
      `Shot 03: "刷新" button renders visible icon (${JSON.stringify(emptyStep4Check.refreshInfo)})`,
    );
    assert(
      Boolean(emptyStep4Check.refreshInfo?.hasVisibleBorder || emptyStep4Check.refreshInfo?.hasVisibleBg),
      `Shot 03: "刷新" button has visible border or background (${JSON.stringify(emptyStep4Check.refreshInfo)})`,
    );
    await page.screenshot({ path: path.join(OUT_DIR, "m5-03-empty-step4-refresh.png") });

    // 重新打开隔离示例项目进入 V6-M5 扩展验收
    await openProjectViaManualInput(page, SAMPLE_PROJECT_DIR);

    // =========================================================================
    // 4. m5-04-settings-ext-off.png
    // =========================================================================
    console.log("=== [4/14] Default OFF state: zero triggers on Steps 2/4/5 & Settings closed view ===");
    for (const checkStep of [
      { hash: "#/settings", ready: '[data-testid="settings-workspace"]', name: "Step 2" },
      { hash: "#/images", ready: '[data-testid="images-workspace"]', name: "Step 4" },
      { hash: "#/videos", ready: '[data-testid="videos-workspace"]', name: "Step 5" },
    ]) {
      await gotoRoute(page, checkStep.hash, checkStep.ready);
      const triggerCount = await page.locator('[data-testid^="gen-ext-trigger-"]').count();
      assert(triggerCount === 0, `Shot 04: ${checkStep.name} has ZERO gen-ext triggers when extension OFF (got ${triggerCount})`);
    }

    await openSettingsTab(page, "settings-tab-generation", '[data-testid="settings-generation-extension"]');
    const toggleCheckedOff = await page.locator('[data-testid="settings-gen-ext-toggle"]').isChecked();
    assert(!toggleCheckedOff, "Shot 04: generation extension toggle is OFF by default");
    assert(
      await page.locator('[data-testid="settings-gen-ext-closed-note"]').isVisible(),
      "Shot 04: closed-state external-mode note is visible",
    );
    await assertIconButtonsBorderless(page, "Shot 04 Settings OFF", '[data-testid="settings-page"]');
    await page.screenshot({ path: path.join(OUT_DIR, "m5-04-settings-ext-off.png") });

    // =========================================================================
    // 5 & 6. m5-05-settings-dreamina-dark.png & m5-06-settings-dreamina-light.png
    // =========================================================================
    console.log("=== [5-6/14] Settings Dreamina enabled (dark & light) ===");
    await page.click('label.toggle-switch:has([data-testid="settings-gen-ext-toggle"])');
    await page.waitForSelector('[data-testid="settings-dreamina-panel"]', { timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="settings-dreamina-status-pill"]')?.textContent?.trim() === "已登录",
      { timeout: 15000 },
    );
    await page.waitForTimeout(300);

    // 为当前作品新建并绑定专属即梦画布，使网页画布链接立即呈现
    await page.click('[data-testid="settings-dreamina-create-canvas"]');
    await page.waitForSelector('[data-testid="settings-dreamina-open-canvas"]', { timeout: 15000 });
    await page.waitForTimeout(350);

    const verifyDreaminaSettingsState = async (modeLabel) => {
      const installText = (await page.locator('[data-testid="settings-dreamina-install-info"]').innerText()).trim();
      const accountText = (await page.locator('[data-testid="settings-dreamina-account-info"]').innerText()).trim();
      const canvasText = (await page.locator('[data-testid="settings-dreamina-bound-canvas"]').innerText()).trim();
      const openCanvasVisible = await page.locator('[data-testid="settings-dreamina-open-canvas"]').isVisible();
      assert(installText.includes("1.5.4-stub"), `${modeLabel}: shows CLI version 1.5.4-stub (got "${installText}")`);
      assert(accountText.includes("即梦导演测试号"), `${modeLabel}: shows Dreamina login account (got "${accountText}")`);
      const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
      assert(
        canvasText.includes("云上早市") && !canvasText.includes("未绑定") && !uuidPattern.test(canvasText),
        `${modeLabel}: shows clean bound Dreamina canvas title without raw 36-char UUID (got "${canvasText}")`,
      );
      const bindingsPath = path.join(SAMPLE_PROJECT_DIR, ".cranefilm", "dreamina-bindings.json");
      assert(existsSync(bindingsPath), `${modeLabel}: persisted ${path.basename(bindingsPath)} exists`);
      const persistedBindings = JSON.parse(readFileSync(bindingsPath, "utf8"));
      const persistedCanvasId = persistedBindings?.canvas?.canvasId ?? "";
      assert(
        /11111111-2222-4333-8444-\d{12}/.test(persistedCanvasId),
        `${modeLabel}: persisted dreamina-bindings.json canvasId matches expected UUID (got "${persistedCanvasId}")`,
      );
      const canvasApiRes = await page.evaluate(async () => {
        return window.desktop.apiRequest("GET", "/api/extensions/generation/dreamina/canvas");
      });
      const apiCanvasId = canvasApiRes?.body?.data?.canvas?.projectId ?? "";
      assert(
        canvasApiRes?.status === 200 && /11111111-2222-4333-8444-\d{12}/.test(apiCanvasId) && apiCanvasId === persistedCanvasId,
        `${modeLabel}: canvas API returns matching bound projectId (api="${apiCanvasId}", disk="${persistedCanvasId}")`,
      );
      assert(openCanvasVisible, `${modeLabel}: shows bound Dreamina canvas web link button`);
      await assertIconButtonsBorderless(page, modeLabel, '[data-testid="settings-page"]');
      await assertInputsBorderlessAndContrasty(page, modeLabel, '[data-testid="settings-dreamina-panel"]');
    };

    await verifyDreaminaSettingsState("Shot 05 Settings Dreamina (dark)");
    await page.evaluate(() => {
      const mainPane = document.querySelector(".settings-main");
      if (mainPane) mainPane.scrollTop = 0;
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT_DIR, "m5-05-settings-dreamina-dark.png") });

    // 切到浅色模式重拍 m5-06
    await closeSettingsModal(page);
    await setThemeMode(page, "light");
    await openSettingsTab(page, "settings-tab-generation", '[data-testid="settings-dreamina-panel"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="settings-dreamina-status-pill"]')?.textContent?.trim() === "已登录",
      { timeout: 15000 },
    );
    await page.waitForSelector('[data-testid="settings-dreamina-open-canvas"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    await verifyDreaminaSettingsState("Shot 06 Settings Dreamina (light)");
    await page.evaluate(() => {
      const mainPane = document.querySelector(".settings-main");
      if (mainPane) mainPane.scrollTop = 0;
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT_DIR, "m5-06-settings-dreamina-light.png") });

    // 切回深色模式
    await closeSettingsModal(page);
    await setThemeMode(page, "dark");

    // =========================================================================
    // 7. m5-07-settings-libtv-dark.png (+ Mock platform quick check)
    // =========================================================================
    console.log("=== [7/14] Settings LibTV dark & Mock platform verification ===");
    await openSettingsTab(page, "settings-tab-generation", '[data-testid="settings-generation-extension"]');
    await page.click('[data-testid="settings-provider-libtv"]');
    await page.waitForSelector('[data-testid="settings-libtv-panel"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    await assertIconButtonsBorderless(page, "Shot 07 Settings LibTV (dark)", '[data-testid="settings-page"]');
    await assertInputsBorderlessAndContrasty(page, "Shot 07 Settings LibTV (dark)", '[data-testid="settings-libtv-panel"]');
    await page.screenshot({ path: path.join(OUT_DIR, "m5-07-settings-libtv-dark.png") });

    // 额外校验本地 Mock 平台切换与 0 积分报价通路，再切回即梦
    await page.click('[data-testid="settings-provider-mock"]');
    await page.waitForSelector('[data-testid="settings-mock-panel"]', { timeout: 15000 });
    const mockQuoteRes = await page.evaluate(async () => {
      return window.desktop.apiRequest("POST", "/api/extensions/generation/quote", {
        modality: "image",
        category: "keyframe",
        objectId: "shot-001",
        purpose: "keyframe-01",
        prompt: "本地模拟测试零积分报价验证",
      });
    });
    assert(
      mockQuoteRes?.status === 200 && mockQuoteRes?.body?.ok === true && mockQuoteRes?.body?.data?.estimatedCredits === 0,
      `Mock platform quote returns 0 credits (got ${JSON.stringify(mockQuoteRes?.body?.data?.estimatedCredits)})`,
    );

    // 切回即梦并关闭设置弹窗
    await page.click('[data-testid="settings-provider-dreamina"]');
    await page.waitForSelector('[data-testid="settings-dreamina-panel"]', { timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="settings-dreamina-status-pill"]')?.textContent?.trim() === "已登录",
      { timeout: 15000 },
    );
    await closeSettingsModal(page);

    // =========================================================================
    // 8, 9, 10. m5-08-step2-ext-on.png / m5-09-step4-ext-on.png / m5-10-step5-ext-on.png
    // =========================================================================
    console.log("=== [8-10/14] Steps 2 / 4 / 5 with Dreamina extension ON ===");
    await gotoRoute(page, "#/settings", '[data-testid="settings-workspace"]');
    await page.waitForSelector('[data-testid="gen-ext-trigger-step2-setting"]', { timeout: 15000 });
    const step2TriggerText = (await page.locator('[data-testid="gen-ext-trigger-step2-setting"]').first().innerText()).trim();
    assert(step2TriggerText.includes("即梦生图"), `Shot 08: Step 2 shows compact Dreamina trigger ("${step2TriggerText}")`);
    await assertGutterBackground(page, "rgb(4, 5, 7)", "Shot 08 Step 2 ext ON (dark)");
    await assertIconButtonsBorderless(page, "Shot 08 Step 2 ext ON (dark)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-08-step2-ext-on.png") });

    await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
    await page.waitForSelector('[data-testid="gen-ext-trigger-step4-keyframe"]', { timeout: 15000 });
    await page.locator('[data-testid="gen-ext-trigger-step4-keyframe"]').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const step4TriggerText = (await page.locator('[data-testid="gen-ext-trigger-step4-keyframe"]').first().innerText()).trim();
    assert(step4TriggerText.includes("即梦生图"), `Shot 09: Step 4 shows compact Dreamina trigger ("${step4TriggerText}")`);
    await assertGutterBackground(page, "rgb(4, 5, 7)", "Shot 09 Step 4 ext ON (dark)");
    await assertIconButtonsBorderless(page, "Shot 09 Step 4 ext ON (dark)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-09-step4-ext-on.png") });

    await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
    await page.waitForSelector('[data-testid="gen-ext-trigger-step5-video"]', { timeout: 15000 });
    await page.locator('[data-testid="gen-ext-trigger-step5-video"]').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const step5TriggerText = (await page.locator('[data-testid="gen-ext-trigger-step5-video"]').first().innerText()).trim();
    assert(step5TriggerText.includes("即梦生视频"), `Shot 10: Step 5 shows compact Dreamina trigger ("${step5TriggerText}")`);
    await assertGutterBackground(page, "rgb(4, 5, 7)", "Shot 10 Step 5 ext ON (dark)");
    await assertIconButtonsBorderless(page, "Shot 10 Step 5 ext ON (dark)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-10-step5-ext-on.png") });

    // =========================================================================
    // 11 & 12. m5-11-quote-modal-dreamina-dark.png & m5-12-quote-modal-dreamina-light.png
    // =========================================================================
    console.log("=== [11-12/14] Step 4 Quote & Confirm Modal (dark & light) + Cancel zero-dispatch ===");
    await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
    await page.waitForSelector('[data-testid="gen-ext-trigger-step4-keyframe"]', { timeout: 15000 });

    const confirmCountBeforeCancel = countStubCommand("node", "confirm");
    const runCountBeforeCancel = countStubCommand("node", "run");

    const openAndAssertQuoteModal = async (modeLabel) => {
      await page.locator('[data-testid="gen-ext-trigger-step4-keyframe"]').first().click();
      await page.waitForSelector('[data-testid="gen-ext-dispatch-modal"]', { timeout: 15000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="gen-ext-quote-credits"]')?.textContent || "").includes("24 积分"),
        { timeout: 15000 },
      );
      await page.waitForTimeout(300);

      const modalState = await page.evaluate(() => {
        const modelVal = document.querySelector('[data-testid="gen-ext-model-select"]')?.value || "";
        const modeVal = document.querySelector('[data-testid="gen-ext-mode-select"]')?.value || "";
        const aspectVal = document.querySelector('[data-testid="gen-ext-aspect-select"]')?.value || "";
        const promptVal = document.querySelector('[data-testid="gen-ext-prompt-input"]')?.value || "";
        const creditsText = (document.querySelector('[data-testid="gen-ext-quote-credits"]')?.textContent || "").trim();
        const canvasBtn = document.querySelector('[data-testid="gen-ext-quote-open-canvas"]');
        const canvasRect = canvasBtn ? canvasBtn.getBoundingClientRect() : null;
        return {
          modelVal,
          modeVal,
          aspectVal,
          promptLen: promptVal.trim().length,
          creditsText,
          hasCanvasLink: Boolean(canvasRect && canvasRect.width > 0 && canvasRect.height > 0),
        };
      });

      assert(modalState.modelVal.length > 0, `${modeLabel}: model selected (${modalState.modelVal})`);
      assert(modalState.modeVal.length > 0, `${modeLabel}: mode selected (${modalState.modeVal})`);
      assert(modalState.aspectVal.length > 0, `${modeLabel}: aspect selected (${modalState.aspectVal})`);
      assert(modalState.promptLen > 0, `${modeLabel}: prompt prefilled (len=${modalState.promptLen})`);
      assert(modalState.creditsText.includes("24 积分"), `${modeLabel}: live quote displays 24 积分 ("${modalState.creditsText}")`);
      assert(modalState.hasCanvasLink, `${modeLabel}: canvas web link button visible in quote card`);
      await assertIconButtonsBorderless(page, modeLabel, '[data-testid="gen-ext-dispatch-modal"]');
      await assertInputsBorderlessAndContrasty(page, modeLabel, '[data-testid="gen-ext-dispatch-modal"]');
    };

    await openAndAssertQuoteModal("Shot 11 Quote Modal (dark)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-11-quote-modal-dreamina-dark.png") });

    // 点击取消：严禁触发 confirm/run 派发
    await page.click('[data-testid="gen-ext-cancel-dispatch"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="gen-ext-dispatch-modal"]') === null, { timeout: 10000 });
    await page.waitForTimeout(300);
    assert(
      countStubCommand("node", "confirm") === confirmCountBeforeCancel && countStubCommand("node", "run") === runCountBeforeCancel,
      `Shot 11: clicking Cancel triggers ZERO node confirm/run dispatch (confirm=${countStubCommand("node", "confirm")}, run=${countStubCommand("node", "run")})`,
    );

    // 浅色模式弹窗实拍
    await setThemeMode(page, "light");
    await openAndAssertQuoteModal("Shot 12 Quote Modal (light)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-12-quote-modal-dreamina-light.png") });
    await page.click('[data-testid="gen-ext-cancel-dispatch"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="gen-ext-dispatch-modal"]') === null, { timeout: 10000 });
    await setThemeMode(page, "dark");

    // =========================================================================
    // 13. m5-13-darkroom-after-gen.png
    // =========================================================================
    console.log("=== [13/14] Confirm dispatch -> Dreamina stub download/archive -> Darkroom display ===");
    await openAndAssertQuoteModal("Shot 13 Confirm Dispatch");
    await page.click('[data-testid="gen-ext-confirm-dispatch"]');
    await page.waitForSelector('[data-testid="gen-ext-dispatch-success"]', { timeout: 20000 });
    const techDetails = page.locator('[data-testid="gen-ext-dispatch-tech-details"]');
    await techDetails.waitFor({ state: "visible", timeout: 10000 });
    const techDetailsInitiallyOpen = await techDetails.evaluate((el) => Boolean(el.open));
    assert(!techDetailsInitiallyOpen, "Shot 13: gen-ext-dispatch-tech-details is collapsed by default");
    const taskIdHiddenBeforeExpand = !(await page.locator('[data-testid="gen-ext-dispatch-task-id"]').isVisible());
    assert(taskIdHiddenBeforeExpand, "Shot 13: gen-ext-dispatch-task-id is hidden before expanding tech details");
    await techDetails.locator("summary").click();
    await page.waitForSelector('[data-testid="gen-ext-dispatch-task-id"]', { state: "visible", timeout: 10000 });
    const techDetailsOpened = await techDetails.evaluate((el) => Boolean(el.open));
    assert(techDetailsOpened, "Shot 13: gen-ext-dispatch-tech-details expands after clicking summary");
    const taskIdLine = (await page.locator('[data-testid="gen-ext-dispatch-task-id"]').innerText()).trim();
    assert(taskIdLine.includes("任务编号"), `Shot 13: dispatch succeeded (${taskIdLine})`);
    const dispatchedTaskId = taskIdLine.replace(/^.*?任务编号[：:]\s*/u, "").trim();

    // 点击「前往暗房选片查看」跳转到 #/generation
    await page.click('[data-testid="gen-ext-goto-darkroom"]');
    await page.waitForSelector('[data-testid="generation-page"]', { timeout: 15000 });

    // 等待后台即梦任务走完 confirm -> run -> operation status -> resource download -> 归档入库
    let completedTask = null;
    let lastTasksSnapshot = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const tasksRes = await page.evaluate(async () => {
        return window.desktop.apiRequest("GET", "/api/tasks");
      });
      const list = tasksRes?.body?.data?.tasks ?? tasksRes?.body?.data ?? [];
      lastTasksSnapshot = list;
      if (Array.isArray(list)) {
        const hit = list.find(
          (t) =>
            (dispatchedTaskId ? t.id === dispatchedTaskId : t.type === "generation") &&
            t.state === "finished",
        );
        if (hit) {
          completedTask = hit;
          break;
        }
      }
      await page.waitForTimeout(350);
    }
    assert(
      Boolean(completedTask && completedTask.result?.ok === true),
      `Shot 13: Dreamina stub task finished ok (task=${JSON.stringify(completedTask ?? lastTasksSnapshot)})`,
    );
    assert(countStubCommand("node", "confirm") >= 1, "Shot 13: stub recorded node confirm");
    assert(countStubCommand("node", "run") >= 1, "Shot 13: stub recorded node run");
    assert(countStubCommand("operation", "status") >= 2, "Shot 13: stub recorded operation status polling");
    assert(countStubCommand("resource", "download") >= 1, "Shot 13: stub recorded resource download");

    // 校验新生成的 PNG 已真实落盘至 D64 04_关键帧生成/<场>/<组>/<镜>/<file>.png（零 _媒体/）且 creditToken 零泄露到配置文件或绑定文件
    const keyframeRoot = path.join(SAMPLE_PROJECT_DIR, "04_关键帧生成");
    const allKeyframeFiles = collectFilesRecursive(keyframeRoot);
    const legacyMediaDirFiles = allKeyframeFiles.filter((f) => f.includes(`${path.sep}_媒体${path.sep}`));
    assert(
      legacyMediaDirFiles.length === 0,
      `Shot 13: zero files exist under 04_关键帧生成/**/_媒体/ (found=${legacyMediaDirFiles.length})`,
    );
    const projectPngFiles = allKeyframeFiles.filter((f) => {
      if (!f.toLowerCase().endsWith(".png")) return false;
      const relParts = path.relative(keyframeRoot, f).split(path.sep);
      return relParts.length === 4;
    });
    assert(
      projectPngFiles.length >= 1,
      `Shot 13: newly generated keyframe PNG archived at exact 3-level depth 04_关键帧生成/<场>/<组>/<镜>/<file>.png (count=${projectPngFiles.length}, sample=${projectPngFiles[0] ? path.relative(SAMPLE_PROJECT_DIR, projectPngFiles[0]) : "none"})`,
    );

    const secretToken = readStubState().creditTokenSecret;
    const filesToCheckLeak = [
      ...collectFilesRecursive(APP_DATA_DIR),
      path.join(SAMPLE_PROJECT_DIR, ".cranefilm", "dreamina-bindings.json"),
    ].filter((f) => existsSync(f) && /\.(json|jsonl|log|txt|md)$/iu.test(f));
    for (const filePath of filesToCheckLeak) {
      const text = readFileSync(filePath, "utf8");
      assert(!text.includes(secretToken), `Shot 13: creditToken NEVER leaked into ${path.basename(filePath)}`);
    }

    // 刷新暗房并选中新生成的分镜关键帧条目，验证舞台图片真实渲染
    await gotoRoute(page, "#/overview", '[data-testid="overview-page"]');
    await gotoRoute(page, "#/generation", '[data-testid="generation-page"]');
    await page.waitForSelector('[data-testid="gen-pick-group-keyframe"] [data-testid^="gen-pick-item-"]', {
      timeout: 15000,
    });
    await page.locator('[data-testid="gen-pick-group-keyframe"] [data-testid^="gen-pick-item-"]').first().click();
    await page.waitForTimeout(500);

    const darkroomImgState = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('[data-testid="generation-page"] img')).filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width >= 120 && r.height >= 80;
      });
      return imgs.map((img) => ({
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        rectW: Math.round(img.getBoundingClientRect().width),
        rectH: Math.round(img.getBoundingClientRect().height),
      }));
    });
    assert(
      darkroomImgState.some((info) => info.complete && info.naturalWidth >= 320 && info.naturalHeight >= 180),
      `Shot 13: Darkroom displays generated keyframe candidate image (${JSON.stringify(darkroomImgState)})`,
    );
    const darkroomDetailModel = (await page.locator('[data-testid="gen-detail-model"]').textContent())?.trim() ?? "";
    assert(
      darkroomDetailModel === "seedream_5.5",
      `Shot 13: Darkroom detail prioritizes actual candidate model seedream_5.5 (got "${darkroomDetailModel}")`,
    );
    const ledgerCheck = await page.evaluate(async () => {
      return window.desktop.apiRequest("GET", "/api/generation/ledger");
    });
    const ledgerData = ledgerCheck?.body?.data;
    assert(
      ledgerCheck?.status === 200
        && ledgerData?.costKind === "real"
        && Number(ledgerData?.realActualCreditsTotal) > 0
        && Array.isArray(ledgerData?.rows)
        && ledgerData.rows.some((r) => r.platform === "dreamina" && r.costKind === "real"),
      `Shot 13: Dreamina ledger records real platform & credits (${JSON.stringify({ costKind: ledgerData?.costKind, realActualCreditsTotal: ledgerData?.realActualCreditsTotal, platforms: ledgerData?.rows?.map((r) => r.platform) })})`,
    );
    await assertGutterBackground(page, "rgb(4, 5, 7)", "Shot 13 Darkroom after gen (dark)");
    await page.screenshot({ path: path.join(OUT_DIR, "m5-13-darkroom-after-gen.png") });

    // =========================================================================
    // 14. m5-14-about-v<desktopVersion>.png
    // =========================================================================
    const desktopPkg = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8"));
    const desktopVersion = typeof desktopPkg.version === "string" && desktopPkg.version.trim()
      ? desktopPkg.version.trim()
      : "0.1.0";
    console.log(`=== [14/14] Settings About v${desktopVersion} + build time + git short SHA ===`);
    await openSettingsTab(page, "settings-tab-diagnostics", '[data-testid="about-summary"]');
    await page.waitForTimeout(350);
    const aboutText = (await page.locator('[data-testid="about-summary"]').innerText()).trim();
    assert(aboutText.includes(`CraneFilm v${desktopVersion}`), `Shot 14: About displays CraneFilm v${desktopVersion} (got "${aboutText}")`);
    const buildMetaText = (await page.locator('[data-testid="about-build-meta"]').textContent()) ?? "";
    assert(
      buildMetaText.includes("构建时间") && /Commit\s+[0-9a-f]{7,}/i.test(buildMetaText),
      `Shot 14: About displays build time & git short SHA (got "${buildMetaText}")`,
    );
    await page.screenshot({ path: path.join(OUT_DIR, `m5-14-about-v${desktopVersion}.png`) });

    console.log(`[done] 全部 ${assertions.length} 项断言通过，14 张实拍图已输出至：${OUT_DIR}`);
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
    console.error("[v6-m5-verify-error]", error);
    process.exit(1);
  });
