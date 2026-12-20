// V6 UI 还原度全量端到端验收脚本（真实 Electron 窗口 1440×900，零外部请求、零付费额度）。
// 仅用隔离临时空项目与官方示例副本验证：
// - Scenario A：POST /api/project/create 新建空项目遍历总览与第 1-7 步（零旧降级 DOM、纯黑槽、无边框按钮/输入、标题栏拖拽区比例）
// - Scenario B：官方示例副本遍历 F-03 全页真点折展、F-06 全页 `...` 浮层、F-08/F-09/R2 专项、v0.2.0 关于信息与深浅双主题全套截图
// 默认输出目录：<repo>/.tmp/v6-overhaul-shots（可通过 --out <dir>、位置参数 argv[2] 或环境变量 OUT_DIR 覆盖）。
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
  return path.join(REPO_ROOT, ".tmp", "v6-overhaul-shots");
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
const TEMP_WORK = path.join(os.tmpdir(), "avw-v6-overhaul-verify-runtime");
const EMPTY_PROJECT_DIR = path.join(TEMP_WORK, "empty-project");
const SAMPLE_PROJECT_DIR = path.join(TEMP_WORK, "官方示例-云上早市");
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
      const band = x > width * 0.28 && x < width * 0.72 && y > height * 0.24 && y < height * 0.76 ? 24 : 0;
      raw[px] = Math.min(255, r + band);
      raw[px + 1] = Math.min(255, g + band);
      raw[px + 2] = Math.min(255, b + band);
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

function runCli(args, cwd = SAMPLE_PROJECT_DIR) {
  execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function seedIsolatedSampleProject() {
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
    const propDir = path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "道具", prop.name);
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

  const settingMediaDir = path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "角色", "沈安");
  mkdirSync(settingMediaDir, { recursive: true });
  const c1Name = "chr-000000000000000000000001_沈安_foundation_v001_c01.png";
  const c2Name = "chr-000000000000000000000001_沈安_foundation_v001_c02.png";
  const c1Buf = createSolidGradientPng(480, 270, [34, 62, 88], [18, 28, 42]);
  const c2Buf = createSolidGradientPng(480, 270, [52, 74, 68], [22, 34, 38]);
  writeFileSync(path.join(settingMediaDir, c1Name), c1Buf);
  writeFileSync(path.join(settingMediaDir, c2Name), c2Buf);

  const mediaRecordsDir = path.join(SAMPLE_PROJECT_DIR, "素材记录");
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

  runCli(["review", "baseline-init", "--project", SAMPLE_PROJECT_DIR, "--json"]);

  const shotOverviewPath = path.join(
    SAMPLE_PROJECT_DIR,
    "03_分镜与镜头",
    "场-001_云上早市",
    "镜头组-001_清晨邀约",
    "镜头-001_清晨前的邀请",
    "00_镜头-001_清晨前的邀请.md",
  );
  const originalShotOverview = readFileSync(shotOverviewPath, "utf8");
  const updatedShotOverview =
    originalShotOverview.replace("- 目标时长：15秒", "- 目标时长：16秒").trimEnd() +
    [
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
    SAMPLE_PROJECT_DIR,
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

  runCli(["content", "assemble", "--project", SAMPLE_PROJECT_DIR]);

  const edlPath = path.join(SAMPLE_PROJECT_DIR, "06_执行计划", "03_剪映后期剪辑清单.md");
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
    SAMPLE_PROJECT_DIR,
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
  await page.waitForTimeout(500);
}

async function assertNoLegacyFallbackDom(page, label, { isOverview = false } = {}) {
  const res = await page.evaluate((overviewFlag) => {
    const wsDocsCount = document.querySelectorAll('[data-testid="workspace-documents"]').length;
    const sceneTreeCount = document.querySelectorAll(".scene-tree, .scene-tree__title").length;
    const rawText = document.body.innerText ?? "";
    const textWithoutHealthOk = overviewFlag ? rawText.replaceAll("项目结构正常", "") : rawText;
    return {
      wsDocsCount,
      sceneTreeCount,
      hasStepDocs: rawText.includes("本步文档"),
      hasTreeIndex: rawText.includes("内容树索引"),
      hasProjectStructureTitle: textWithoutHealthOk.includes("项目结构"),
    };
  }, isOverview);

  assert(res.wsDocsCount === 0, `${label}: [data-testid="workspace-documents"] count === 0 (got ${res.wsDocsCount})`);
  assert(res.sceneTreeCount === 0, `${label}: .scene-tree/.scene-tree__title count === 0 (got ${res.sceneTreeCount})`);
  assert(!res.hasStepDocs, `${label}: no "本步文档" fallback text`);
  assert(!res.hasTreeIndex, `${label}: no "内容树索引" fallback text`);
  assert(!res.hasProjectStructureTitle, `${label}: no "项目结构" legacy SceneTree heading`);
}

async function assertGutterBackground(page, expectedRgb, label) {
  const res = await page.evaluate((targetRgb) => {
    const surface = document.querySelector(".app-surface");
    if (!surface) return { ok: false, reason: "missing .app-surface" };
    const surfaceBg = getComputedStyle(surface).backgroundColor;
    const containers = Array.from(
      document.querySelectorAll(
        ".app-surface__content > *, .step-materials, .script-workspace, .ws-body, .review-shell, .split-body",
      ),
    );
    const badContainers = [];
    for (const el of containers) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const bg = getComputedStyle(el).backgroundColor;
      if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" && bg !== targetRgb) {
        badContainers.push(`${el.tagName}.${el.className}=${bg}`);
      }
    }

    // 探测工具栏下方与面板之间的真实像素/元素背景色
    const toolbar = document.querySelector(".ws-toolbar");
    const center = document.querySelector(".ws-center, .ws-left-rail, .queue-rail, .gen-rail, .prod-bin");
    let gapBg = null;
    if (toolbar && center) {
      const tbRect = toolbar.getBoundingClientRect();
      const ctRect = center.getBoundingClientRect();
      if (ctRect.top - tbRect.bottom >= 2) {
        const probeX = Math.round(ctRect.left + Math.min(40, ctRect.width / 2));
        const probeY = Math.round((tbRect.bottom + ctRect.top) / 2);
        const stack = document.elementsFromPoint(probeX, probeY);
        for (const el of stack) {
          const bg = getComputedStyle(el).backgroundColor;
          if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
            gapBg = bg;
            break;
          }
        }
      }
    }
    return { ok: true, surfaceBg, badContainers, gapBg };
  }, expectedRgb);

  assert(res.ok, `${label}: ${res.reason ?? "ok"}`);
  assert(
    res.surfaceBg === expectedRgb,
    `${label}: .app-surface backgroundColor === ${expectedRgb} (got ${res.surfaceBg})`,
  );
  assert(
    res.badContainers.length === 0,
    `${label}: gutter wrapper elements transparent or ${expectedRgb} (violations: ${res.badContainers.join(", ")})`,
  );
  if (res.gapBg !== null) {
    assert(
      res.gapBg === expectedRgb,
      `${label}: gutter gap under .ws-toolbar renders ${expectedRgb} (got ${res.gapBg})`,
    );
  }
}

async function assertIconButtonsBorderless(page, label) {
  const bad = await page.evaluate(() => {
    const violations = [];
    const btns = document.querySelectorAll(".btn-icon, .btn-icon-sm, .icon-btn");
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
      const hasVisibleBorder = borders.some(([w, c]) => w !== "0px" && c !== "rgba(0, 0, 0, 0)" && c !== "transparent");
      if (hasVisibleBorder) {
        violations.push(
          `${el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className} (top:${cs.borderTopWidth}/${cs.borderTopColor})`,
        );
      }
    }
    return violations;
  });
  assert(bad.length === 0, `${label}: all visible icon buttons borderless (violations: ${bad.join("; ")})`);
}

async function assertNoBareTextButtons(page, label) {
  const bad = await page.evaluate(() => {
    const NON_ACTION_ROLES = new Set(["tab", "menuitem", "treeitem", "option", "switch", "checkbox", "radio"]);
    const NON_ACTION_CLASSES = [
      "btn-icon",
      "btn-icon-sm",
      "icon-btn",
      "settings-dialog__close",
      "app-sidebar__item",
      "app-titlebar__btn",
      "app-titlebar__pill",
      "start-nav-btn",
      "start-recent-item",
      "start-quick-item",
      "rail-nav-btn",
      "rail-folder-btn",
      "rail-tree-item",
      "rail-chevron",
      "queue-item",
      "anchor-tab",
      "chip-tab",
      "settings-tab",
      "m3-mode-btn",
      "m3-file-item",
      "m3-outline-item",
      "m3-set-nav-item",
      "m3-sb-group-head",
      "m3-sb-shot",
      "m3-sb-ref-main",
      "tree-row",
      "set-entry-row",
      "wb-tree-scene-head",
      "wb-tree-group-head",
      "wb-tree-group-label",
      "planning-dir-row",
      "planning-scene__toggle",
      "shot-main-btn",
      "scene-head",
      "prod-shot-card",
      "m4-shot-item",
      "m4-kf-item",
      "m4-cand-tile__thumb",
      "m4-lang-seg__btn",
      "m4-ref-chip",
      "cand-frame-btn",
      "library-card-thumb",
      "prod-bin-item",
      "prod-shot-btn",
      "prod-tl-clip",
      "pub-plat-item",
      "todo-row",
      "step-row",
      "step-item",
      "darkroom-variant-pill",
      "settings-nav-item",
    ];
    const violations = [];
    for (const el of document.querySelectorAll("button")) {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || cs.display === "none" || cs.visibility === "hidden") continue;
      if (el.matches(":hover") || el.matches(":focus-visible")) continue;

      const role = (el.getAttribute("role") ?? "").trim();
      if (NON_ACTION_ROLES.has(role)) continue;
      if (el.closest('[role="tablist"], [role="menu"], [role="tree"], [role="listbox"], .wb-seg-pill, .app-sidebar, .app-titlebar')) {
        continue;
      }
      if (NON_ACTION_CLASSES.some((cls) => el.classList.contains(cls))) continue;

      const hasSvg = Boolean(el.querySelector("svg"));
      const text = (el.textContent ?? "").trim();
      if (hasSvg || text.length === 0) continue;

      const borders = [
        [cs.borderTopWidth, cs.borderTopColor],
        [cs.borderRightWidth, cs.borderRightColor],
        [cs.borderBottomWidth, cs.borderBottomColor],
        [cs.borderLeftWidth, cs.borderLeftColor],
      ];
      const hasVisibleBorder = borders.some(([w, c]) => w !== "0px" && c !== "rgba(0, 0, 0, 0)" && c !== "transparent");
      const hasVisibleBg = cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
      if (!hasVisibleBorder && !hasVisibleBg) {
        violations.push(
          `${el.getAttribute("data-testid") || el.className || "button"}:"${text.slice(0, 24)}"`,
        );
      }
    }
    return violations;
  });
  assert(bad.length === 0, `${label}: zero bare text action buttons (violations: ${bad.join("; ")})`);
}

async function assertInputsBorderlessAndContrasty(page, label) {
  const bad = await page.evaluate(() => {
    const violations = [];
    const controls = document.querySelectorAll(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="range"]):not([type="hidden"]), textarea, select',
    );
    for (const el of controls) {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || cs.display === "none" || cs.visibility === "hidden") continue;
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

      const card = el.closest(
        ".ws-center, .ws-right-rail, .ws-left-rail, .wb-panel, .prod-pane, .pub-pane, .settings-dialog, .modal-card, .hero-band",
      );
      if (card) {
        const cardBg = getComputedStyle(card).backgroundColor;
        if (cs.backgroundColor === "rgba(0, 0, 0, 0)" || cs.backgroundColor === "transparent") {
          violations.push(
            `transparent bg on ${el.tagName}[${el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className}]`,
          );
        } else if (cs.backgroundColor === cardBg) {
          violations.push(
            `same bg (${cs.backgroundColor}) as parent card on ${el.tagName}[${el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className}]`,
          );
        }
      }
    }
    return violations;
  });
  assert(
    bad.length === 0,
    `${label}: visible inputs/textareas/selects borderless & contrasty (violations: ${bad.join("; ")})`,
  );
}

async function assertStep2FieldLabelsClean(page, label, { requireNonEmpty = false } = {}) {
  const res = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll(".settings-review-fact-name")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const badSuffix = [];
    const badHeight = [];
    for (const el of labels) {
      const text = (el.textContent ?? "").trim();
      const h = el.getBoundingClientRect().height;
      if (/[（(].*[）)]/.test(text) || text.includes("（")) {
        badSuffix.push(text);
      }
      if (h > 28) {
        badHeight.push(`${text}:${Math.round(h)}px`);
      }
    }
    return { count: labels.length, badSuffix, badHeight };
  });
  if (requireNonEmpty) {
    assert(res.count > 0, `${label}: Step 2 has visible .settings-review-fact-name labels (got ${res.count})`);
  }
  assert(
    res.badSuffix.length === 0,
    `${label}: Step 2 field labels have NO parenthetical suffixes (found: ${res.badSuffix.join(", ")})`,
  );
  assert(
    res.badHeight.length === 0,
    `${label}: Step 2 field labels stay single-line height <= 28px (found: ${res.badHeight.join(", ")})`,
  );
}

async function assertTitlebarDragRatio(page, label) {
  const res = await page.evaluate(() => {
    const bar = document.querySelector(".app-titlebar");
    if (!bar) return { ok: false, reason: "missing .app-titlebar" };
    const barRect = bar.getBoundingClientRect();
    if (barRect.width <= 0) return { ok: false, reason: "titlebar width <= 0" };

    // 收集所有带 -webkit-app-region: no-drag 且自身不是容器或为最内层交互块的水平区间
    const intervals = [];
    const all = bar.querySelectorAll("*");
    for (const el of all) {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || cs.display === "none" || cs.visibility === "hidden") continue;
      const appRegion = cs.getPropertyValue("-webkit-app-region") || cs.webkitAppRegion || "";
      if (appRegion.trim() === "no-drag") {
        const left = Math.max(barRect.left, r.left);
        const right = Math.min(barRect.right, r.right);
        if (right > left) intervals.push([left, right]);
      }
    }
    intervals.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of intervals) {
      if (merged.length === 0 || s > merged[merged.length - 1][1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      }
    }
    const noDragWidth = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
    const draggableWidth = Math.max(0, barRect.width - noDragWidth);
    const ratio = draggableWidth / barRect.width;
    return { ok: true, barWidth: barRect.width, noDragWidth, draggableWidth, ratio };
  });
  assert(res.ok, `${label}: ${res.reason ?? "ok"}`);
  assert(
    res.ratio >= 0.4,
    `${label}: .app-titlebar draggable ratio >= 40% (got ${(res.ratio * 100).toFixed(1)}%, draggable=${Math.round(res.draggableWidth)}/${Math.round(res.barWidth)}px)`,
  );
}

async function getRailBoxState(page, railSelector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { exists: false, display: null, width: 0, height: 0 };
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      exists: true,
      display: cs.display,
      width: rect.width,
      height: rect.height,
    };
  }, railSelector);
}

async function verifyCollapseToggle(page, toggleSelector, railSelector, label, screenshotPath = null) {
  const before = await getRailBoxState(page, railSelector);
  assert(
    before.exists && before.display !== "none" && before.width > 120,
    `${label}: initial rail ${railSelector} visible width > 120px (display=${before.display}, width=${before.width})`,
  );

  await page.click(toggleSelector);
  await page.waitForTimeout(220);

  const collapsed = await getRailBoxState(page, railSelector);
  assert(
    collapsed.exists && (collapsed.display === "none" || collapsed.width === 0),
    `${label}: collapsed rail ${railSelector} hidden (display=${collapsed.display}, width=${collapsed.width})`,
  );

  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath });
  }

  await page.click(toggleSelector);
  await page.waitForTimeout(220);

  const restored = await getRailBoxState(page, railSelector);
  assert(
    restored.exists && restored.display !== "none" && restored.width > 120,
    `${label}: restored rail ${railSelector} visible width > 120px (display=${restored.display}, width=${restored.width})`,
  );
}

async function verifyMoreMenuPopover(page, toggleSelector, label, screenshotPath) {
  const toolbarBoxBefore = await page.locator(".ws-toolbar").first().boundingBox();
  assert(toolbarBoxBefore !== null, `${label}: .ws-toolbar boundingBox exists`);

  const toggle = page.locator(toggleSelector);
  await toggle.click();
  await page.waitForTimeout(200);

  const menuContainer = toggle.locator("xpath=..");
  const menu = menuContainer.locator('[role="menu"]').first();
  const menuState = await menu.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      hiddenAttr: el.hasAttribute("hidden"),
      display: cs.display,
      opacity: cs.opacity,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  });

  assert(
    !menuState.hiddenAttr && menuState.display !== "none" && menuState.opacity === "1",
    `${label}: [role="menu"] visible with opacity === "1" (hidden=${menuState.hiddenAttr}, display=${menuState.display}, opacity=${menuState.opacity})`,
  );
  assert(
    menuState.left >= 0 && menuState.right <= 1440 && menuState.top >= 0 && menuState.bottom <= 900 && menuState.width > 40 && menuState.height > 20,
    `${label}: [role="menu"] rect inside 1440x900 viewport (${JSON.stringify(menuState)})`,
  );

  const toolbarBoxAfter = await page.locator(".ws-toolbar").first().boundingBox();
  const heightDelta = Math.abs((toolbarBoxAfter?.height ?? 0) - toolbarBoxBefore.height);
  assert(heightDelta <= 2, `${label}: .ws-toolbar height delta <= 2px (delta=${heightDelta})`);

  await page.screenshot({ path: screenshotPath });

  // 点击外部关闭
  await page.mouse.click(220, 460);
  await page.waitForTimeout(180);
  const closedByOutside = await menu.evaluate((el) => !el.isConnected || el.hasAttribute("hidden") || getComputedStyle(el).display === "none").catch(() => true);
  assert(closedByOutside, `${label}: [role="menu"] closes on outside click`);

  // 重新打开并按 Escape 关闭
  await toggle.click();
  await page.waitForTimeout(180);
  const reopenedVisible = await menu.evaluate((el) => !el.hasAttribute("hidden") && getComputedStyle(el).display !== "none" && getComputedStyle(el).opacity === "1");
  assert(reopenedVisible, `${label}: [role="menu"] reopens cleanly`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(180);
  const closedByEsc = await menu.evaluate((el) => !el.isConnected || el.hasAttribute("hidden") || getComputedStyle(el).display === "none").catch(() => true);
  assert(closedByEsc, `${label}: [role="menu"] closes on Escape`);
}

async function runScenarioA(page) {
  console.log("=== Scenario A: Fresh Empty Project (POST /api/project/create) ===");
  mkdirSync(EMPTY_PROJECT_DIR, { recursive: true });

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
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(OUT_DIR, "empty-01-start.png") });

  const createRes = await page.evaluate(async (targetDir) => {
    return window.desktop.apiRequest("POST", "/api/project/create", { path: targetDir });
  }, EMPTY_PROJECT_DIR);
  assert(
    createRes?.status === 200 && createRes?.body?.ok === true,
    `Scenario A: POST /api/project/create succeeded (status=${createRes?.status}, ok=${createRes?.body?.ok})`,
  );

  await openProjectViaManualInput(page, EMPTY_PROJECT_DIR);

  const pages = [
    { hash: "#/overview", ready: '[data-testid="overview-page"]', shot: "empty-02-overview.png", isOverview: true },
    { hash: "#/planning", ready: '[data-testid="script-workspace"]', shot: "empty-03-step1-planning.png" },
    { hash: "#/settings", ready: '[data-testid="settings-workspace"]', shot: "empty-04-step2-settings.png" },
    { hash: "#/storyboard", ready: '[data-testid="storyboard-workspace"]', shot: "empty-05-step3-storyboard.png" },
    { hash: "#/images", ready: '[data-testid="images-workspace"]', shot: "empty-06-step4-images.png" },
    { hash: "#/videos", ready: '[data-testid="videos-workspace"]', shot: "empty-07-step5-videos.png" },
    { hash: "#/sequence", ready: '[data-testid="sequence-page"]', shot: "empty-08-step6-sequence.png" },
    { hash: "#/publish", ready: '[data-testid="publish-workspace"]', shot: "empty-09-step7-publish.png" },
  ];

  for (const item of pages) {
    await gotoRoute(page, item.hash, item.ready);
    await assertNoLegacyFallbackDom(page, `Empty ${item.hash}`, { isOverview: Boolean(item.isOverview) });
    await assertGutterBackground(page, "rgb(4, 5, 7)", `Empty ${item.hash} (dark)`);
    await assertIconButtonsBorderless(page, `Empty ${item.hash}`);
    await assertNoBareTextButtons(page, `Empty ${item.hash}`);
    await assertInputsBorderlessAndContrasty(page, `Empty ${item.hash}`);
    await assertTitlebarDragRatio(page, `Empty ${item.hash}`);
    if (item.hash === "#/settings") {
      await assertStep2FieldLabelsClean(page, "Empty Step 2", { requireNonEmpty: false });
    }
    await page.screenshot({ path: path.join(OUT_DIR, item.shot) });
  }

  // 验证空项目下切换浅色模式时纯色槽切换正确，再切回深色
  await page.click('[data-testid="sidebar-theme-toggle"]');
  await page.waitForTimeout(350);
  const lightTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  assert(lightTheme === "light", `Scenario A: theme switched to light (got ${lightTheme})`);
  await assertGutterBackground(page, "rgb(208, 215, 227)", "Empty #/publish (light)");
  await page.click('[data-testid="sidebar-theme-toggle"]');
  await page.waitForTimeout(350);
  const darkRestored = await page.evaluate(() => document.documentElement.dataset.theme);
  assert(darkRestored !== "light", `Scenario A: theme restored to dark (got ${darkRestored})`);
}

async function runScenarioB(page) {
  console.log("=== Scenario B: Seeded Sample Project (官方示例-云上早市) ===");
  copyDirSafe(EXAMPLE_SRC, SAMPLE_PROJECT_DIR);
  seedIsolatedSampleProject();

  // D64 磁盘结构校验：单实体一目录、顶层只读总表/发片总单、无旧平铺清单与 _媒体/
  const settingOverviewPath = path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "00_设定总表.md");
  assert(existsSync(settingOverviewPath), "D64: 02_世界设定/00_设定总表.md exists after content assemble");
  const settingOverviewText = readFileSync(settingOverviewPath, "utf8");
  assert(
    settingOverviewText.includes("沈安") && settingOverviewText.includes("青色油纸伞"),
    "D64: 02_世界设定/00_设定总表.md lists seeded character and prop entities",
  );
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "道具清单.md")), "D64: no legacy 02_世界设定/道具清单.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "角色设定.md")), "D64: no legacy 02_世界设定/角色设定.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "场景设定.md")), "D64: no legacy 02_世界设定/场景设定.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "道具设定.md")), "D64: no legacy 02_世界设定/道具设定.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "风格设定.md")), "D64: no legacy 02_世界设定/风格设定.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "02_世界设定", "_媒体")), "D64: no legacy 02_世界设定/_媒体/");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "03_分镜与镜头", "00_内容树索引.md")), "D64: no legacy 03_分镜与镜头/00_内容树索引.md");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "内容")), "D64: no legacy 内容/ directory");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "03_分镜脚本")), "D64: no legacy 03_分镜脚本/ directory");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "04_图片提示词")), "D64: no legacy 04_图片提示词/ directory");
  assert(!existsSync(path.join(SAMPLE_PROJECT_DIR, "05_视频提示词")), "D64: no legacy 05_视频提示词/ directory");
  assert(
    existsSync(path.join(SAMPLE_PROJECT_DIR, "03_分镜与镜头", "00_镜头总表.md")),
    "D64: 03_分镜与镜头/00_镜头总表.md exists",
  );
  const findShot001Summary = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = findShot001Summary(fullPath);
        if (hit) return hit;
      } else if (/^00_镜头-001_.*\.md$/u.test(entry.name)) {
        return fullPath;
      }
    }
    return null;
  };
  const shot001SummaryPath = findShot001Summary(path.join(SAMPLE_PROJECT_DIR, "03_分镜与镜头"));
  assert(Boolean(shot001SummaryPath), "D64: 03_分镜与镜头/**/00_镜头-001_*.md exists");
  const shot001SummaryText = readFileSync(shot001SummaryPath, "utf8");
  assert(
    shot001SummaryText.includes("完整视频提示词预览"),
    "D64: 00_镜头-001_*.md contains 完整视频提示词预览",
  );
  const step4MasterSheetPath = path.join(SAMPLE_PROJECT_DIR, "04_关键帧生成", "00_图片发片提示词总单.md");
  const step5MasterSheetPath = path.join(SAMPLE_PROJECT_DIR, "05_视频生成", "00_视频发片提示词总单.md");
  assert(
    existsSync(step4MasterSheetPath),
    "D64: 04_关键帧生成/00_图片发片提示词总单.md exists",
  );
  assert(
    readFileSync(step4MasterSheetPath, "utf8").includes("avw:dispatch"),
    "D64: 04_关键帧生成/00_图片发片提示词总单.md contains avw:dispatch anchors",
  );
  assert(
    existsSync(step5MasterSheetPath),
    "D64: 05_视频生成/00_视频发片提示词总单.md exists",
  );
  assert(
    readFileSync(step5MasterSheetPath, "utf8").includes("avw:dispatch"),
    "D64: 05_视频生成/00_视频发片提示词总单.md contains avw:dispatch anchors",
  );

  await openProjectViaManualInput(page, SAMPLE_PROJECT_DIR);

  // 1) Start page & Overview (dark)
  await gotoRoute(page, "#/open", '[data-testid="start-stage"]');
  await page.screenshot({ path: path.join(OUT_DIR, "sample-01-start-dark.png") });
  await openProjectViaManualInput(page, SAMPLE_PROJECT_DIR);
  await page.waitForSelector('[data-testid="overview-diagnostics-panel"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(450);
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Overview (dark)");
  await assertNoBareTextButtons(page, "Sample Overview (dark)");
  await assertTitlebarDragRatio(page, "Sample Overview (dark)");
  const overviewText = await page.evaluate(() => document.body.innerText ?? "");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-02-overview-dark.png") });

  // 2) Step 1: Planning & Script (F-03 + F-06 + F-08)
  await gotoRoute(page, "#/planning", '[data-testid="script-workspace"]');
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 1 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 1 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 1 (dark)");
  await assertInputsBorderlessAndContrasty(page, "Sample Step 1 (dark)");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-03-step1-script-dark.png") });

  await verifyCollapseToggle(page, '[data-testid="script-files-toggle"]', '[data-testid="script-files"]', "Step 1 left");
  // 收起右栏时顺便验证 F-08（无 script-quick-toggle）
  await page.click('[data-testid="script-directory-toggle"]');
  await page.waitForTimeout(220);
  const rightCollapsed = await getRailBoxState(page, '[data-testid="planning-context-rail"]');
  assert(
    rightCollapsed.exists && (rightCollapsed.display === "none" || rightCollapsed.width === 0),
    `Step 1 right collapsed (display=${rightCollapsed.display}, width=${rightCollapsed.width})`,
  );
  const quickToggleCount = await page.locator('[data-testid="script-quick-toggle"]').count();
  assert(quickToggleCount === 0, `F-08: Step 1 right rail collapsed has ZERO script-quick-toggle (got ${quickToggleCount})`);
  await page.screenshot({ path: path.join(OUT_DIR, "collapsed-step1-right.png") });
  await page.click('[data-testid="script-directory-toggle"]');
  await page.waitForTimeout(220);
  const rightRestored = await getRailBoxState(page, '[data-testid="planning-context-rail"]');
  assert(rightRestored.width > 120, `Step 1 right restored width > 120px (${rightRestored.width})`);

  await verifyMoreMenuPopover(page, '[data-testid="script-more-toggle"]', "F-06 Step 1", path.join(OUT_DIR, "menu-step1.png"));

  // 3) Step 2: Settings (F-03 + F-06 + F-09)
  await gotoRoute(page, "#/settings", '[data-testid="settings-workspace"]');
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 2 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 2 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 2 (dark)");
  await assertInputsBorderlessAndContrasty(page, "Sample Step 2 (dark)");
  await assertStep2FieldLabelsClean(page, "F-09 Sample Step 2", { requireNonEmpty: true });

  await verifyCollapseToggle(page, '[data-testid="settings-directory-toggle"]', '[data-testid="settings-list"]', "Step 2 left");
  await verifyCollapseToggle(page, '[data-testid="settings-right-toggle"]', ".pg-settings .ws-right-rail", "Step 2 right");
  await verifyMoreMenuPopover(page, '[data-testid="settings-more-toggle"]', "F-06 Step 2", path.join(OUT_DIR, "menu-step2.png"));

  // D64: 校验旧道具总表入口已退役，改为校验 角色/道具 分类组、单实体高亮与文档视图
  const retiredPropNavCount = await page.locator('[data-testid="settings-prop-inventory-nav"]').count();
  const retiredPropTableCount = await page.locator('[data-testid="settings-prop-inventory-table"]').count();
  assert(retiredPropNavCount === 0, `D64 Step 2: retired settings-prop-inventory-nav removed (got ${retiredPropNavCount})`);
  assert(retiredPropTableCount === 0, `D64 Step 2: retired settings-prop-inventory-table removed (got ${retiredPropTableCount})`);
  assert((await page.locator('[data-testid="settings-group-character"]').count()) === 1, "D64 Step 2: character category group visible");
  assert((await page.locator('[data-testid="settings-group-prop"]').count()) === 1, "D64 Step 2: prop category group visible");

  await page.click('[data-testid="settings-mode-review"]');
  await page.waitForSelector('[data-testid="settings-document-view"]', { timeout: 10000 });
  const docViewTitles = await page.locator('[data-testid="settings-document-view"] .set-doc-section-title').allInnerTexts();
  assert(
    docViewTitles.includes("角色 · 沈安") && docViewTitles.includes("道具 · 青色油纸伞"),
    `D64 Step 2: Document Mode renders per-entity sections for 沈安 and 青色油纸伞 (got ${JSON.stringify(docViewTitles)})`,
  );
  assert(
    !docViewTitles.some((title) => title.includes("角色设定") || title.includes("道具设定") || title.includes("道具清单")),
    `D64 Step 2: Document Mode has no legacy flat category section titles (got ${JSON.stringify(docViewTitles)})`,
  );
  const docViewText = await page.locator('[data-testid="settings-document-view"]').innerText();
  assert(
    docViewText.includes("chr-000000000000000000000001") && docViewText.includes("prop-000000000000000000000001"),
    "D64 Step 2: Document Mode displays formal entity IDs for character and prop docs",
  );
  await page.click('.pg-settings [role="tab"]:has-text("编辑")');
  await page.waitForTimeout(250);

  await page.click('[data-testid="settings-entry-prop-000000000000000000000001"]');
  await page.waitForSelector('[data-testid="settings-entry-prop-000000000000000000000001"][data-active="true"]', { timeout: 10000 });
  await page.waitForTimeout(300);
  const propCheck = await page.evaluate(() => {
    const propEntryActive = document
      .querySelector('[data-testid="settings-entry-prop-000000000000000000000001"]')
      ?.getAttribute("data-active");
    const activeEntries = Array.from(document.querySelectorAll('[data-testid^="settings-entry-"][data-active="true"]')).length;
    const badge = document.querySelector(".pg-settings .ws-center .panel-head .status-chip")?.textContent?.trim() ?? "";
    return { propEntryActive, activeEntries, badge };
  });
  assert(propCheck.propEntryActive === "true", `D64 Step 2: prop entity entry is active (got ${propCheck.propEntryActive})`);
  assert(propCheck.activeEntries === 1, `D64 Step 2: exactly one active entity entry selected (got ${propCheck.activeEntries})`);
  assert(propCheck.badge === "道具", `D64 Step 2: center card category badge === "道具" (got "${propCheck.badge}")`);
  await page.screenshot({ path: path.join(OUT_DIR, "sample-04-step2-settings-dark.png") });

  // 4) Step 3: Storyboard (F-03 + F-06 + R2 shot cap)
  await gotoRoute(page, "#/storyboard", '[data-testid="storyboard-workspace"]');
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 3 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 3 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 3 (dark)");
  const step3RefCards = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll(".pg-storyboard .m3-sb-ref-card")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const unstyled = cards
      .filter((el) => {
        const cs = getComputedStyle(el);
        const hasBg = cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
        const hasBorder =
          cs.borderTopWidth !== "0px" && cs.borderTopColor !== "rgba(0, 0, 0, 0)" && cs.borderTopColor !== "transparent";
        return !hasBg || !hasBorder;
      })
      .map((el) => (el.textContent ?? "").trim().slice(0, 24));
    return { count: cards.length, unstyled };
  });
  assert(
    step3RefCards.count > 0 && step3RefCards.unstyled.length === 0,
    `Sample Step 3 (dark): .m3-sb-ref-card renders visible pill border & background (count=${step3RefCards.count}, unstyled=${step3RefCards.unstyled.join(", ")})`,
  );
  await assertInputsBorderlessAndContrasty(page, "Sample Step 3 (dark)");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-05-step3-storyboard-dark.png") });

  const step3Title = (await page.locator(".pg-storyboard .toolbar-section-title").first().textContent())?.trim() ?? "";
  assert(step3Title.includes("分镜与镜头"), `D64 Step 3: toolbar title includes "分镜与镜头" (got "${step3Title}")`);
  const step3BadgeText = await page.locator('[data-testid="storyboard-workflow-badge"]').textContent();
  assert(
    Boolean(step3BadgeText && step3BadgeText.includes("单镜上限 30s")),
    `R2 Step 3: top pill matches Seedance 2.5 30s cap (got "${step3BadgeText}")`,
  );
  if (overviewText.includes("单镜上限")) {
    assert(overviewText.includes("30s"), "R2 Overview: 单镜上限 matches 30s");
  }

  await verifyCollapseToggle(page, '[data-testid="storyboard-directory-toggle"]', '[data-testid="storyboard-directory"]', "Step 3 left");
  await verifyCollapseToggle(page, '[data-testid="storyboard-right-toggle"]', ".pg-storyboard .ws-right-rail", "Step 3 right");
  await verifyMoreMenuPopover(page, '[data-testid="storyboard-more-toggle"]', "F-06 Step 3", path.join(OUT_DIR, "menu-step3.png"));

  // 5) Step 4: Images (F-03 + narrow <= 920px drawer check)
  await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
  await page.waitForSelector('[data-testid="step4-copy-canvas-card"]', { timeout: 15000 });
  const step4Title = (await page.locator(".pg-images .toolbar-section-title").first().textContent())?.trim() ?? "";
  assert(step4Title.includes("关键帧生成"), `D64 Step 4: toolbar title includes "关键帧生成" (got "${step4Title}")`);
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 4 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 4 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 4 (dark)");
  await assertInputsBorderlessAndContrasty(page, "Sample Step 4 (dark)");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-06-step4-images-dark.png") });

  await verifyCollapseToggle(
    page,
    '[data-testid="images-directory-toggle"]',
    '[data-testid="step4-left-rail"]',
    "Step 4 left",
    path.join(OUT_DIR, "collapsed-step4-left.png"),
  );
  await verifyCollapseToggle(page, '[data-testid="images-right-toggle"]', '[data-testid="step4-right-pane"]', "Step 4 right");

  // 窄窗 <= 920px 抽屉测试
  await page.setViewportSize({ width: 880, height: 900 });
  await page.waitForTimeout(300);
  await page.click('[data-testid="images-directory-toggle"]');
  await page.waitForTimeout(250);
  const narrowLeftOpen = await getRailBoxState(page, '[data-testid="step4-left-rail"]');
  assert(
    narrowLeftOpen.exists && narrowLeftOpen.display !== "none" && narrowLeftOpen.width > 120,
    `Narrow <= 920px Step 4 left drawer opens cleanly (display=${narrowLeftOpen.display}, width=${narrowLeftOpen.width})`,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);

  // 6) Step 5: Videos (F-03 + R2 copy)
  await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
  await page.waitForSelector('[data-testid="step5-copy-canvas-card"]', { timeout: 15000 });
  const step5Title = (await page.locator(".pg-videos .toolbar-section-title").first().textContent())?.trim() ?? "";
  assert(step5Title.includes("视频生成"), `D64 Step 5: toolbar title includes "视频生成" (got "${step5Title}")`);
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 5 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 5 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 5 (dark)");
  await assertInputsBorderlessAndContrasty(page, "Sample Step 5 (dark)");
  const step5Text = await page.evaluate(() => document.body.innerText ?? "");
  assert(
    !step5Text.includes("默认拦截视频生成") && !step5Text.includes("默认拦截进入第 5 步生视频"),
    "R2 Step 5: lacks stale blocking copy '默认拦截视频生成'",
  );
  await page.locator('[data-testid="step5-copy-canvas-card"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(OUT_DIR, "sample-07-step5-videos-dark.png") });

  await verifyCollapseToggle(page, '[data-testid="videos-directory-toggle"]', '[data-testid="step5-left-rail"]', "Step 5 left");
  await verifyCollapseToggle(page, '[data-testid="videos-right-toggle"]', '[data-testid="step5-right-pane"]', "Step 5 right");

  // 7) Review (F-03 + F-06 + R2 hiding 正文指纹)
  await gotoRoute(page, "#/review", '[data-testid="review-page"]');
  await page.waitForSelector('[data-testid="review-external-item"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(450);
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Review (dark)");
  await assertIconButtonsBorderless(page, "Sample Review (dark)");
  await assertNoBareTextButtons(page, "Sample Review (dark)");
  const reviewText = await page.locator('[data-testid="review-page"]').innerText();
  assert(!reviewText.includes("正文指纹"), "R2 Review: hides '正文指纹' by default");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-08-review-dark.png") });

  await verifyCollapseToggle(
    page,
    '[data-testid="review-toggle-queue"]',
    '[data-testid="review-queue-rail"]',
    "Review left",
    path.join(OUT_DIR, "collapsed-review-left.png"),
  );
  await verifyCollapseToggle(page, '[data-testid="review-toggle-peek"]', '[data-testid="review-peek-pane"]', "Review right");
  await verifyMoreMenuPopover(page, '[data-testid="review-more-menu"]', "F-06 Review", path.join(OUT_DIR, "menu-review.png"));

  // 8) Generation / Darkroom (F-03 + SW-P0-07 + SW-P0-08)
  await gotoRoute(page, "#/generation", '[data-testid="generation-page"]');
  await page.waitForSelector('[data-testid="gen-active-variants"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(450);
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Generation (dark)");
  await assertIconButtonsBorderless(page, "Sample Generation (dark)");
  await assertNoBareTextButtons(page, "Sample Generation (dark)");
  const genDomCheck = await page.evaluate(() => {
    const groups = Array.from(document.querySelectorAll(".pg-gen .stage-transport .transport-group"));
    const nonFlexGroups = groups.filter((el) => getComputedStyle(el).display !== "flex").length;
    const chips = Array.from(document.querySelectorAll(".pg-gen .gen-inspector .filter-chip")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const bareChips = chips.filter((el) => {
      const cs = getComputedStyle(el);
      const hasBg = cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent";
      const hasBorder = cs.borderTopWidth !== "0px" && cs.borderTopColor !== "rgba(0, 0, 0, 0)" && cs.borderTopColor !== "transparent";
      return !hasBg && !hasBorder;
    }).length;
    return { groupCount: groups.length, nonFlexGroups, chipCount: chips.length, bareChips };
  });
  assert(
    genDomCheck.groupCount > 0 && genDomCheck.nonFlexGroups === 0,
    `SW-P0-07 Darkroom .transport-group uses display: flex (groups=${genDomCheck.groupCount}, nonFlex=${genDomCheck.nonFlexGroups})`,
  );
  assert(
    genDomCheck.chipCount > 0 && genDomCheck.bareChips === 0,
    `SW-P0-07 Darkroom inspector .filter-chip styled (chips=${genDomCheck.chipCount}, bare=${genDomCheck.bareChips})`,
  );

  // SW-P0-08: compareMode 下检查卡片内纯图标按钮无边框且不拉宽
  const compareToggle = page.locator('[data-testid="gen-compare-toggle"]');
  if ((await compareToggle.count()) > 0 && (await compareToggle.isEnabled())) {
    await compareToggle.click();
    await page.waitForTimeout(260);
    await assertIconButtonsBorderless(page, "Sample Generation compareMode");
    await assertNoBareTextButtons(page, "Sample Generation compareMode");
    await compareToggle.click();
    await page.waitForTimeout(220);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "sample-09-generation-dark.png") });

  await verifyCollapseToggle(page, '[data-testid="gen-rail-toggle"]', ".pg-gen .gen-rail", "Generation left");
  await verifyCollapseToggle(page, '[data-testid="gen-inspector-toggle"]', ".pg-gen .gen-inspector", "Generation right");

  // 9) Step 6: Production / Sequence (R2 copy + F-03 rough-cut collapse)
  await gotoRoute(page, "#/production", '[data-testid="sequence-page"]');
  await page.waitForSelector('[data-testid="step6-edl-checklist"]', { timeout: 15000 });
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 6 EDL (dark)");
  await assertNoBareTextButtons(page, "Sample Step 6 EDL (dark)");
  const step6Text = await page.evaluate(() => document.body.innerText ?? "");
  assert(!step6Text.includes("先从左侧镜头树"), "R2 Step 6: lacks stale copy '先从左侧镜头树'");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-10-step6-edl-dark.png") });

  await page.click('[data-testid="step6-rough-cut-toggle"]');
  await page.waitForSelector('[data-testid="step6-rough-cut-timeline"]', { timeout: 15000 });
  await page.waitForTimeout(350);
  await assertIconButtonsBorderless(page, "Sample Step 6 rough-cut (dark)");
  await assertNoBareTextButtons(page, "Sample Step 6 rough-cut (dark)");
  await verifyCollapseToggle(page, '[data-testid="seq-bin-toggle"]', '[data-testid="sequence-tree"]', "Step 6 rough-cut left");
  await verifyCollapseToggle(page, '[data-testid="seq-inspector-toggle"]', ".pg-prod .prod-inspector", "Step 6 rough-cut right");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-11-step6-roughcut-dark.png") });

  // 10) Step 7: Publish
  await gotoRoute(page, "#/publish", '[data-testid="publish-workspace"]');
  await assertGutterBackground(page, "rgb(4, 5, 7)", "Sample Step 7 (dark)");
  await assertIconButtonsBorderless(page, "Sample Step 7 (dark)");
  await assertNoBareTextButtons(page, "Sample Step 7 (dark)");
  await assertInputsBorderlessAndContrasty(page, "Sample Step 7 (dark)");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-12-step7-publish-dark.png") });

  // 11) Settings Modal & About current version + build timestamp + git short SHA
  const desktopPkg = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8"));
  const expectedVerTag = `v${desktopPkg.version}`;
  await page.click('[data-testid="sidebar-settings"]');
  await page.waitForSelector('[data-testid="settings-page"]', { timeout: 15000 });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(OUT_DIR, "sample-13-settings-modal-dark.png") });

  await page.click('[data-testid="settings-tab-diagnostics"]');
  await page.waitForSelector('[data-testid="about-summary"]', { timeout: 15000 });
  await page.waitForTimeout(350);
  const aboutText = await page.locator('[data-testid="about-summary"]').innerText();
  assert(aboutText.includes(expectedVerTag), `Settings About shows ${expectedVerTag} (got "${aboutText}")`);
  const buildMetaText = (await page.locator('[data-testid="about-build-meta"]').textContent()) ?? "";
  assert(
    buildMetaText.includes("构建时间") && /Commit\s+[0-9a-f]{7,}/i.test(buildMetaText),
    `Settings About shows build timestamp & git short SHA (got "${buildMetaText}")`,
  );
  await page.screenshot({ path: path.join(OUT_DIR, `settings-about-${expectedVerTag}.png`) });
  await page.click('[data-testid="settings-done"]');
  await page.waitForTimeout(250);

  // 12) Light Mode Full Screenshot Suite (01–13) + Light Mode Gutter / Darkroom Verification
  await page.click('[data-testid="sidebar-theme-toggle"]');
  await page.waitForTimeout(450);
  const lightActive = await page.evaluate(() => document.documentElement.dataset.theme);
  assert(lightActive === "light", `Scenario B Light Mode active (got ${lightActive})`);

  await gotoRoute(page, "#/open", '[data-testid="start-stage"]');
  await page.screenshot({ path: path.join(OUT_DIR, "sample-01-start-light.png") });

  await openProjectViaManualInput(page, SAMPLE_PROJECT_DIR);
  await page.waitForSelector('[data-testid="overview-diagnostics-panel"]', { timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(450);
  await assertGutterBackground(page, "rgb(208, 215, 227)", "Sample Overview (light)");
  await page.screenshot({ path: path.join(OUT_DIR, "sample-02-overview-light.png") });

  const lightRoutes = [
    { hash: "#/planning", ready: '[data-testid="script-workspace"]', shot: "sample-03-step1-script-light.png" },
    { hash: "#/settings", ready: '[data-testid="settings-workspace"]', shot: "sample-04-step2-settings-light.png" },
    { hash: "#/storyboard", ready: '[data-testid="storyboard-workspace"]', shot: "sample-05-step3-storyboard-light.png" },
    { hash: "#/images", ready: '[data-testid="images-workspace"]', shot: "sample-06-step4-images-light.png" },
    { hash: "#/videos", ready: '[data-testid="videos-workspace"]', shot: "sample-07-step5-videos-light.png" },
    { hash: "#/review", ready: '[data-testid="review-page"]', shot: "sample-08-review-light.png" },
    { hash: "#/generation", ready: '[data-testid="generation-page"]', shot: "sample-09-generation-light.png" },
  ];

  for (const item of lightRoutes) {
    await gotoRoute(page, item.hash, item.ready);
    await assertGutterBackground(page, "rgb(208, 215, 227)", `Sample ${item.hash} (light)`);
    if (item.hash === "#/generation") {
      // R2: 确保暗房浅色模式无硬编码黑底面板（inspect rail/inspector 背景非深色十六进制）
      const genLightCheck = await page.evaluate(() => {
        const rail = document.querySelector(".pg-gen .gen-rail");
        const insp = document.querySelector(".pg-gen .gen-inspector");
        return {
          railBg: rail ? getComputedStyle(rail).backgroundColor : null,
          inspBg: insp ? getComputedStyle(insp).backgroundColor : null,
        };
      });
      assert(
        genLightCheck.railBg !== "rgb(10, 13, 19)" && genLightCheck.inspBg !== "rgb(11, 15, 22)",
        `R2 Darkroom light mode has no hardcoded dark panels (rail=${genLightCheck.railBg}, insp=${genLightCheck.inspBg})`,
      );
    }
    await page.screenshot({ path: path.join(OUT_DIR, item.shot) });
  }

  await gotoRoute(page, "#/production", '[data-testid="sequence-page"]');
  // 若仍处于粗剪开启态，先切回默认清单拍 10，再开拍 11
  const roughSwitch = page.locator('[data-testid="step6-rough-cut-toggle"]');
  if (await roughSwitch.isChecked()) {
    await roughSwitch.click();
    await page.waitForSelector('[data-testid="step6-edl-checklist"]', { timeout: 15000 });
    await page.waitForTimeout(300);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "sample-10-step6-edl-light.png") });
  await roughSwitch.click();
  await page.waitForSelector('[data-testid="step6-rough-cut-timeline"]', { timeout: 15000 });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(OUT_DIR, "sample-11-step6-roughcut-light.png") });

  await gotoRoute(page, "#/publish", '[data-testid="publish-workspace"]');
  await page.screenshot({ path: path.join(OUT_DIR, "sample-12-step7-publish-light.png") });

  await page.click('[data-testid="sidebar-settings"]');
  await page.waitForSelector('[data-testid="settings-page"]', { timeout: 15000 });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(OUT_DIR, "sample-13-settings-modal-dark.png") });
  await page.click('[data-testid="settings-done"]');
  await page.waitForTimeout(200);
}

async function setWindowSize(app, page, width, height) {
  await app.evaluate(
    ({ BrowserWindow }, dims) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        win.setContentSize(dims.width, dims.height);
        win.center();
      }
    },
    { width, height },
  );
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(300);
}

async function assertZeroHorizontalOverflow(page, label) {
  const res = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    const appSurface = document.querySelector(".app-surface");
    const surfaceOverflow = appSurface ? appSurface.scrollWidth - appSurface.clientWidth : 0;
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      docOverflow,
      surfaceOverflow,
    };
  });
  assert(
    res.docOverflow <= 1 && res.surfaceOverflow <= 2,
    `${label}: zero horizontal overflow (innerWidth=${res.innerWidth}, docScrollWidth=${res.docScrollWidth}, surfaceOverflow=${res.surfaceOverflow})`,
  );
}

async function isDrawerShown(page, drawerSel) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el || !el.isConnected) return false;
    if (el.hasAttribute("hidden")) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 40 || r.height <= 40) return false;
    if (r.right <= 2 || r.left >= window.innerWidth - 2) return false;
    return true;
  }, drawerSel);
}

async function verifyNarrowDrawerCycle(page, { toggleSel, drawerSel, backdropSel, label, shotPath = null }) {
  const initiallyShown = await isDrawerShown(page, drawerSel);
  assert(!initiallyShown, `${label}: collapsed on narrow initial view`);

  const toggle = page.locator(toggleSel);
  await toggle.click();
  await page.waitForTimeout(260);
  const shownAfterOpen = await isDrawerShown(page, drawerSel);
  assert(shownAfterOpen, `${label}: opens via ${toggleSel}`);
  const openBox = await page.locator(drawerSel).boundingBox();
  assert(
    openBox !== null && openBox.width >= 150 && openBox.height >= 150 && openBox.x >= -1 && openBox.x + openBox.width <= 882,
    `${label}: valid drawer bounding box (${JSON.stringify(openBox)})`,
  );
  if (shotPath) {
    await page.screenshot({ path: shotPath });
  }

  if (backdropSel) {
    const backdrop = page.locator(backdropSel);
    assert((await backdrop.count()) > 0, `${label}: backdrop ${backdropSel} mounted`);
    await backdrop.click({ position: { x: 420, y: 260 }, force: true });
    await page
      .waitForFunction(
        (sel) => {
          const el = document.querySelector(sel);
          if (!el) return true;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.display === "none" || cs.visibility === "hidden" || r.right <= 2 || r.left >= window.innerWidth - 2;
        },
        drawerSel,
        { timeout: 2500 },
      )
      .catch(() => undefined);
    const closedByBackdrop = !(await isDrawerShown(page, drawerSel));
    assert(closedByBackdrop, `${label}: closes on backdrop click`);
    await toggle.click();
    await page.waitForTimeout(260);
    assert(await isDrawerShown(page, drawerSel), `${label}: reopens cleanly before Escape`);
  }

  await page.keyboard.press("Escape");
  await page
    .waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        if (!el) return true;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display === "none" || cs.visibility === "hidden" || r.right <= 2 || r.left >= window.innerWidth - 2;
      },
      drawerSel,
      { timeout: 2500 },
    )
    .catch(() => undefined);
  const closedByEsc = !(await isDrawerShown(page, drawerSel));
  assert(closedByEsc, `${label}: closes on Escape`);
}

async function assertModalViewportClearance(page, modalSelector, footerSelectors, viewportHeight, label) {
  const res = await page.evaluate(
    ({ modalSel, footSels, maxH }) => {
      const dlg = document.querySelector(modalSel);
      if (!dlg) return { ok: false, reason: `missing ${modalSel}` };
      const dlgRect = dlg.getBoundingClientRect();
      const footChecks = footSels
        .map((sel) => {
          const el = dlg.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { sel, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        })
        .filter(Boolean);
      const anyFootOutside = footChecks.some((c) => c.bottom > maxH + 1 || c.top < 38);
      return {
        ok: dlgRect.width > 120 && dlgRect.height > 80 && dlgRect.top >= 38 && dlgRect.bottom <= maxH + 1 && !anyFootOutside,
        top: dlgRect.top,
        bottom: dlgRect.bottom,
        height: dlgRect.height,
        footChecks,
      };
    },
    { modalSel: modalSelector, footSels: footerSelectors, maxH: viewportHeight },
  );
  assert(
    res.ok,
    `${label}: modal clears 38px titlebar and fits within ${viewportHeight}px (top=${Math.round(res.top ?? -1)}, bottom=${Math.round(res.bottom ?? -1)}, foot=${JSON.stringify(res.footChecks ?? [])})`,
  );
}

async function assertStep5TopbarNoCollision(page, label) {
  const step5Collision = await page.evaluate(() => {
    const badge = document.querySelector('[data-testid="step5-workflow-badge"]')?.getBoundingClientRect();
    const btn = document.querySelector('[data-testid="step5-reassemble-preview"]')?.getBoundingClientRect();
    if (!badge || !btn) return { found: false, collided: false };
    const horizOverlap = badge.left < btn.right - 1 && badge.right > btn.left + 1;
    const vertOverlap = badge.top < btn.bottom - 1 && badge.bottom > btn.top + 1;
    return { found: true, collided: horizOverlap && vertOverlap };
  });
  assert(step5Collision.found, `${label}: step5-workflow-badge & step5-reassemble-preview mounted`);
  assert(!step5Collision.collided, `${label}: Step 5 topbar badge does not collide with reassemble button`);
}

async function runScenarioC(app, page) {
  console.log("=== Scenario C: Responsive Matrix (1280x800, 880x900, 780x680) ===");
  // Restore dark mode first for consistent visual inspection
  const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme);
  if (themeBefore === "light") {
    await page.click('[data-testid="sidebar-theme-toggle"]');
    await page.waitForTimeout(300);
  }

  // Phase 1: 1280x800 mainstream laptop viewport
  await setWindowSize(app, page, 1280, 800);
  await gotoRoute(page, "#/overview", '[data-testid="overview-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Laptop 1280x800 #/overview");
  await assertNoBareTextButtons(page, "Laptop 1280x800 #/overview");
  const overviewSplit = await page.evaluate(() => {
    const el = document.querySelector(".pg-overview .main-split");
    return el ? el.getBoundingClientRect().height : 0;
  });
  assert(overviewSplit >= 160, `Laptop 1280x800 Overview .main-split height >= 160px (got ${Math.round(overviewSplit)})`);
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-1280-overview.png") });

  await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Laptop 1280x800 #/videos");
  await assertStep5TopbarNoCollision(page, "Laptop 1280x800");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-1280-step5-videos.png") });

  await gotoRoute(page, "#/generation", '[data-testid="generation-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Laptop 1280x800 #/generation");
  await assertNoBareTextButtons(page, "Laptop 1280x800 #/generation");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-1280-generation.png") });

  await setWindowSize(app, page, 880, 900);

  // 1) Review (F-P1-35)
  await gotoRoute(page, "#/review", '[data-testid="review-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/review");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="review-toggle-queue"]',
    drawerSel: '[data-testid="review-queue-rail"]',
    backdropSel: '[data-testid="review-rail-backdrop"]',
    label: "880 Review queue drawer",
    shotPath: path.join(OUT_DIR, "narrow-880-review-drawer.png"),
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="review-toggle-peek"]',
    drawerSel: '[data-testid="review-peek-pane"]',
    backdropSel: '[data-testid="review-peek-backdrop"]',
    label: "880 Review peek drawer",
  });

  // 2) Darkroom / Generation (F-P1-35 + F-P1-39)
  await gotoRoute(page, "#/generation", '[data-testid="generation-page"]');
  await page.waitForTimeout(350);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/generation");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="gen-rail-toggle"]',
    drawerSel: ".pg-gen .gen-rail",
    backdropSel: '[data-testid="gen-rail-backdrop"]',
    label: "880 Darkroom rail drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="gen-inspector-toggle"]',
    drawerSel: ".pg-gen .gen-inspector",
    backdropSel: '[data-testid="gen-inspector-backdrop"]',
    label: "880 Darkroom inspector drawer",
  });

  await page.click('[data-testid="gen-ingest-open"]');
  await page.waitForSelector('[data-testid="gen-ingest-dialog"]', { timeout: 10000 });
  await page.waitForTimeout(200);
  const ingestLayout = await page.evaluate(() => {
    const dlg = document.querySelector('[data-testid="gen-ingest-dialog"]');
    const head = dlg?.querySelector(".wb-dialog-head")?.getBoundingClientRect();
    const body = dlg?.querySelector(".wb-dialog-body")?.getBoundingClientRect();
    const foot = dlg?.querySelector(".wb-dialog-foot")?.getBoundingClientRect();
    const activeTab = dlg?.querySelector('.wb-seg-pill button[aria-selected="true"]');
    const activeBg = activeTab ? getComputedStyle(activeTab).backgroundColor : "";
    return {
      ok: Boolean(head && body && foot && body.height >= 120 && head.bottom <= body.top + 2 && body.bottom <= foot.top + 2),
      bodyHeight: body?.height ?? 0,
      activeBg,
    };
  });
  assert(
    ingestLayout.ok && ingestLayout.activeBg !== "rgba(0, 0, 0, 0)" && ingestLayout.activeBg !== "transparent",
    `880 Darkroom ingest modal flex layout & active tab intact (bodyHeight=${ingestLayout.bodyHeight}, activeBg=${ingestLayout.activeBg})`,
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-880-darkroom-ingest.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // 3) Step 1 Planning (F-P1-36)
  await gotoRoute(page, "#/planning", '[data-testid="script-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/planning");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="script-files-toggle"]',
    drawerSel: '[data-testid="script-files"]',
    backdropSel: '[data-testid="script-backdrop"]',
    label: "880 Step 1 files drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="script-directory-toggle"]',
    drawerSel: '[data-testid="planning-context-rail"]',
    backdropSel: '[data-testid="script-backdrop"]',
    label: "880 Step 1 directory drawer",
  });

  // 4) Step 2 Settings (F-P1-36)
  await gotoRoute(page, "#/settings", '[data-testid="settings-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/settings");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="settings-directory-toggle"]',
    drawerSel: '[data-testid="settings-list"]',
    backdropSel: '[data-testid="settings-backdrop"]',
    label: "880 Step 2 directory drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="settings-right-toggle"]',
    drawerSel: ".pg-settings .ws-right-rail",
    backdropSel: '[data-testid="settings-backdrop"]',
    label: "880 Step 2 right drawer",
  });

  // 5) Step 3 Storyboard (F-P1-36 + F-P2-13)
  await gotoRoute(page, "#/storyboard", '[data-testid="storyboard-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/storyboard");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="storyboard-directory-toggle"]',
    drawerSel: '[data-testid="storyboard-directory"]',
    backdropSel: '[data-testid="storyboard-backdrop"]',
    label: "880 Step 3 directory drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="storyboard-preview-toggle"]',
    drawerSel: '[data-testid="storyboard-preview-overlay"]',
    backdropSel: null,
    label: "880 Step 3 preview overlay",
  });

  // 6) Step 4 Images (F-P1-36)
  await gotoRoute(page, "#/images", '[data-testid="images-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/images");
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="images-directory-toggle"]',
    drawerSel: '[data-testid="step4-left-rail"]',
    backdropSel: ".pg-images .m3-drawer-backdrop",
    label: "880 Step 4 left drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="images-right-toggle"]',
    drawerSel: '[data-testid="step4-right-pane"]',
    backdropSel: ".pg-images .m3-drawer-backdrop",
    label: "880 Step 4 right drawer",
  });

  // 7) Step 5 Videos (F-P1-36 + F-P2-13)
  await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/videos");
  await assertStep5TopbarNoCollision(page, "880");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-880-step5-videos.png") });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="videos-directory-toggle"]',
    drawerSel: '[data-testid="step5-left-rail"]',
    backdropSel: ".pg-videos .m3-drawer-backdrop",
    label: "880 Step 5 left drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="videos-right-toggle"]',
    drawerSel: '[data-testid="step5-right-pane"]',
    backdropSel: ".pg-videos .m3-drawer-backdrop",
    label: "880 Step 5 right drawer",
  });

  // 8) Step 6 Sequence rough-cut (F-P1-36 + F-P2-10 + F-P2-12)
  await gotoRoute(page, "#/production", '[data-testid="sequence-page"]');
  const roughSwitchC = page.locator('[data-testid="step6-rough-cut-toggle"]');
  if (!(await roughSwitchC.isChecked())) {
    await roughSwitchC.click();
    await page.waitForSelector('[data-testid="step6-rough-cut-timeline"]', { timeout: 15000 });
  }
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/production");
  await assertIconButtonsBorderless(page, "Narrow 880 #/production");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-880-step6-roughcut.png") });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="seq-bin-toggle"]',
    drawerSel: '[data-testid="sequence-tree"]',
    backdropSel: '[data-testid="sequence-backdrop"]',
    label: "880 Step 6 bin drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="seq-inspector-toggle"]',
    drawerSel: ".pg-prod .prod-inspector",
    backdropSel: '[data-testid="sequence-backdrop"]',
    label: "880 Step 6 inspector drawer",
  });

  // 9) Step 7 Publish (F-P1-36 + F-P2-12)
  await gotoRoute(page, "#/publish", '[data-testid="publish-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/publish");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-880-step7-publish.png") });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="publish-rail-toggle"]',
    drawerSel: '[data-testid="publish-rail"]',
    backdropSel: '[data-testid="publish-backdrop"]',
    label: "880 Step 7 rail drawer",
  });
  await verifyNarrowDrawerCycle(page, {
    toggleSel: '[data-testid="publish-preview-toggle"]',
    drawerSel: '[data-testid="publish-phone-preview"]',
    backdropSel: '[data-testid="publish-backdrop"]',
    label: "880 Step 7 phone preview drawer",
  });

  // 10) Library single-column at 880x900 (F-P1-37)
  await gotoRoute(page, "#/library", '[data-testid="library-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Narrow 880 #/library");
  const libCols = await page.evaluate(() => {
    const body = document.querySelector(".pg-library .library-body");
    if (!body) return [];
    return getComputedStyle(body).gridTemplateColumns.trim().split(/\s+/);
  });
  assert(libCols.length === 1, `880 Library body is single-column (cols=${libCols.join(" ")})`);
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-880-library.png") });

  // 11) Min Window Size 780x680: Titlebar 38x137px clearance, Modals, Step 5/6/7 & Library
  await setWindowSize(app, page, 780, 680);

  await gotoRoute(page, "#/overview", '[data-testid="overview-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Min 780x680 #/overview");
  await assertNoBareTextButtons(page, "Min 780x680 #/overview");

  // Settings modal clearance at 780x680
  await page.click('[data-testid="sidebar-settings"]');
  await page.waitForSelector('[data-testid="settings-page"]', { timeout: 15000 });
  await page.waitForTimeout(250);
  await assertModalViewportClearance(
    page,
    '[data-testid="settings-page"]',
    ['[data-testid="settings-done"]', '[data-testid="settings-close"]'],
    680,
    "780x680 Settings modal",
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780x680-settings-modal.png") });
  await page.click('[data-testid="settings-done"]');
  await page.waitForTimeout(220);

  // Project Config modal clearance at 780x680
  await page.click('[data-testid="sidebar-project-config"]');
  await page.waitForSelector('[data-testid="project-config-modal"]', { timeout: 15000 });
  await page.waitForTimeout(250);
  await assertModalViewportClearance(
    page,
    '[data-testid="project-config-modal"]',
    ['[data-testid="project-config-cancel"]', '[data-testid="project-config-save"]'],
    680,
    "780x680 ProjectConfig modal",
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780x680-project-config.png") });
  await page.click('[data-testid="project-config-cancel"]');
  await page.waitForTimeout(220);

  // Step 5 at 780x680
  await gotoRoute(page, "#/videos", '[data-testid="videos-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Min 780x680 #/videos");
  await assertNoBareTextButtons(page, "Min 780x680 #/videos");
  await assertStep5TopbarNoCollision(page, "Min 780x680");

  // Step 6 rough-cut dock/player fit at 780x680
  await gotoRoute(page, "#/production", '[data-testid="sequence-page"]');
  const roughSwitchMin = page.locator('[data-testid="step6-rough-cut-toggle"]');
  if (!(await roughSwitchMin.isChecked())) {
    await roughSwitchMin.click();
    await page.waitForSelector('[data-testid="step6-rough-cut-timeline"]', { timeout: 15000 });
  }
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Min 780x680 #/production");
  await assertNoBareTextButtons(page, "Min 780x680 #/production");
  const step6MinFit = await page.evaluate(() => {
    const player = document.querySelector(".pg-prod .prod-player-canvas")?.getBoundingClientRect();
    const dock = document.querySelector(".pg-prod .prod-timeline-dock")?.getBoundingClientRect();
    return {
      ok: Boolean(player && dock && player.height >= 70 && dock.bottom <= 682 && player.bottom <= dock.top + 4),
      playerH: player?.height ?? 0,
      dockBottom: dock?.bottom ?? 0,
    };
  });
  assert(
    step6MinFit.ok,
    `780x680 Step 6 rough-cut player/dock fit (playerH=${Math.round(step6MinFit.playerH)}, dockBottom=${Math.round(step6MinFit.dockBottom)})`,
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780x680-step6-roughcut.png") });

  // Step 7 form fit & Crop modal clearance at 780x680
  await gotoRoute(page, "#/publish", '[data-testid="publish-workspace"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Min 780x680 #/publish");
  await assertNoBareTextButtons(page, "Min 780x680 #/publish");
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780x680-step7-publish.png") });

  await page.click('[data-testid="publish-rail-toggle"]');
  await page.waitForTimeout(250);
  await page.click('[data-testid="publish-open-crop-modal"]');
  await page.waitForSelector('[data-testid="publish-crop-modal"]', { timeout: 10000 });
  await page.waitForTimeout(250);
  await assertModalViewportClearance(
    page,
    '[data-testid="publish-crop-modal"]',
    ['[data-testid="crop-export-btn"]'],
    680,
    "780x680 Step 7 Crop modal",
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780x680-step7-crop-modal.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(220);

  // Library titlebar 38x137px clearance at 780x680
  await gotoRoute(page, "#/library", '[data-testid="library-page"]');
  await page.waitForTimeout(300);
  await assertZeroHorizontalOverflow(page, "Min-width 780x680 #/library");
  await assertNoBareTextButtons(page, "Min-width 780x680 #/library");
  const minWidthCheck = await page.evaluate(() => {
    const bar = document.querySelector(".app-titlebar");
    const padRight = bar ? parseFloat(getComputedStyle(bar).paddingRight) : 0;
    const items = bar ? Array.from(bar.querySelectorAll("button, a, [role='button']")) : [];
    const maxRight = items.reduce((acc, el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 ? Math.max(acc, r.right) : acc;
    }, 0);
    const zoneTitles = Array.from(document.querySelectorAll(".pg-library .zone-title, .pg-library h1, .pg-library h2"));
    const maxTitleHeight = zoneTitles.reduce((acc, el) => Math.max(acc, el.getBoundingClientRect().height), 0);
    return { padRight, maxRight, maxTitleHeight, innerWidth: window.innerWidth };
  });
  assert(
    minWidthCheck.padRight >= 144 && minWidthCheck.maxRight <= minWidthCheck.innerWidth - 137 + 1,
    `780x680 titlebar clears 137px native controls (padRight=${minWidthCheck.padRight}, maxRight=${minWidthCheck.maxRight}, limit=${minWidthCheck.innerWidth - 137})`,
  );
  assert(
    minWidthCheck.maxTitleHeight > 0 && minWidthCheck.maxTitleHeight <= 44,
    `780x680 Library header/zone titles do not crush vertically (maxHeight=${minWidthCheck.maxTitleHeight})`,
  );
  await page.screenshot({ path: path.join(OUT_DIR, "narrow-780-library-titlebar.png") });
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TEMP_WORK, { recursive: true, force: true });
  mkdirSync(APP_DATA_DIR, { recursive: true });

  writeFileSync(
    path.join(APP_DATA_DIR, "app-settings.json"),
    JSON.stringify({ schemaVersion: 1, themeMode: "dark", writeMode: "direct" }, null, 2),
    "utf8",
  );

  const launchEnv = { ...process.env };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  launchEnv.AVW_DESKTOP_APP_DATA_DIR = APP_DATA_DIR;
  launchEnv.AVW_DESKTOP_ALLOW_MULTI_INSTANCE = "1";

  console.log("[verify] launching electron:", ELECTRON_EXE);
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

    await runScenarioA(page);
    await runScenarioB(page);
    await runScenarioC(app, page);

    console.log(`[done] 全部 ${assertions.length} 项断言通过，截图已输出至：${OUT_DIR}`);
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
    console.error("[verify-error]", error);
    process.exit(1);
  });
