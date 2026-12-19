// V5-P2 —— 第 1-3 步真窗口 1:1 对照截图脚本（真实编译产物 + 真实服务，仅 mock 平台，0 付费额度）。
// 用法：PLAYWRIGHT_GLOBAL_ROOT=<全局 node_modules> AVW_SHOT_RUN=<批次名> node tests/ui/screenshots/p2-capture.mjs [输出目录] [项目源目录]
// 关键约束：宿主环境必须清空 ELECTRON_RUN_AS_NODE（env -u ELECTRON_RUN_AS_NODE）；
// 不调用任何真实模型 / 生图 / 生视频 / LibTV；隔离副本逐文件复制到工作区 .tmp/。
// 播种说明：示例项目本身缺 01_概念策划/剧本.md 且角色无状态子项；为让三张对照图呈现真实结构与数据，
// 复制后仅在隔离副本内补写剧本与两个角色状态（纯本地文本，0 额度，不触碰示例源目录）。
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
const OUT_DIR = path.resolve(
  process.argv[2] ?? path.join(workspaceRoot, ".tmp", "v5-p2-shots"),
);
const SOURCE_PROJECT = path.resolve(
  process.argv[3] ?? path.join(workspaceRoot, "examples", "官方示例-云上早市"),
);
const RUN = process.env.AVW_SHOT_RUN ?? "default";
const PROJECT_ROOT = path.join(workspaceRoot, ".tmp", "avw-v5-p2", `run-${RUN}`, "官方示例-云上早市");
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

const SCRIPT_SEED = `# 云上早市

## 类型

奇幻短片

## 一句话故事

修伞匠沈安在云上早市修好一把黑伞，也修好自己不肯离开小镇的心事。

## 主要人物

- 沈安：二十七岁，小镇修伞匠。
- 小满：十二岁，沈安邻居家的孩子。
- 罗婆婆：云上早市的卖风人。
- 沈母：只通过伞内旧路与声音出现。

## 第 1 场 内景, 小镇修伞铺, 清晨前

黄灯照着木案，窗外低云压着屋檐。沈安低头缝补一把青色油纸伞，桌上摊着竹骨、线轴与一碗凉茶。

小满：沈安哥，云边又亮起来了，早市今天一定开。

沈安：先把这把伞补完。伞骨没对齐，走到半路就会散。

门轴轻响，小满把一张被露水打湿的纸条递到桌边。沈安接过纸条，指尖停顿。

## 第 2 场 外景, 云上早市, 日出前

窄街悬在云里，竹棚和木桌排成两列，纸灯一盏盏亮起。沈安背着工具箱走进来，脚步声被雾吞掉一半。

罗婆婆：修伞的？我这把黑伞断过三次骨，还能再撑一程吗？

沈安：能修。断过的地方，反而记得路。

罗婆婆把黑伞放在木桌上。伞面下透出一线旧光，像有人从很远的雨里回头。

## 第 3 场 内景, 黑伞旧事, 日出前

沈安撑开黑伞，伞骨内侧浮出一条旧路：年轻时的沈母背着包，站在雨后镇口，回头看了一眼。

沈安：她不是走了。她是去替我把路走了一遍。

小满在伞外屏住呼吸。纸灯的火苗轻晃，旧路上的光慢慢收拢成一根线。

## 第 4 场 外景, 镇口晨光, 日出后

井边石阶被晨光照亮，石板路通向镇外的桥。沈安把修好的黑伞收进竹篓，翻过铺子的旧木牌。

小满：今天还回来吗？

沈安：回来。修完伞的路，总要有人走一趟再捎回来。

沈安背起工具箱，向桥走去。低云散开，早市的方向传来一声很轻的鸡鸣。
`;

const STATES_SEED = `### 状态：日常修伞态

- ID：sta-0000000000000000000000a1
- 外观特征：深色布衣外罩旧围裙，袖口卷起，指尖缠着补伞用的细线。
- 常见服装：深色布衣、旧围裙、磨旧的布鞋。
- 关键道具：青色油纸伞、竹骨、线轴、木质工具箱。
- 生图提示词：沈安（日常修伞态），保持三视图中的长相与身形一致，坐在修伞铺木案前低头缝补青色油纸伞。

### 状态：雨夜出门态

- ID：sta-0000000000000000000000a2
- 外观特征：肩头被细雨打湿，背着木质工具箱，手里撑一把补好的青色油纸伞。
- 常见服装：深色布衣外披旧披风，裤脚沾着泥点。
- 关键道具：青色油纸伞、木质工具箱、湿纸条。
- 生图提示词：沈安（雨夜出门态），保持三视图中的长相与身形一致，雨夜石板上撑伞回望低云灯火。

`;

// 示例项目首镜两段分镜只有散文化景别且缺时长；为让第 3 步对照图出现标准景别、
// 青色时长滑条与「01 2s / 02 3s」药丸，仅在隔离副本内按标准字段重写这两段正文。
const SEGMENT_1_SEED = `# 分镜-01

> 所属镜头：[00_镜头-001.md](00_镜头-001.md) ｜ 顺序：第 1 段

## 一、本段画面与动作

- 景别：中近景
- 机位：低机位平拍木案
- 画面与动作：沈安低头缝补青色油纸伞，小满把湿纸条递到桌边。
- 运镜类型：推
- 运镜描述：缓慢推向木案
- 声音提示：线绳摩擦、门轴轻响和清晨风声。
- 本段时长：2 秒

## 二、本段关键帧

#### 关键帧 01

- 对应分镜：分镜 1
- 关键时刻：小满把湿纸条递到木案边，沈安尚未抬头。

\`\`\`text
参考 @沈安三视图、@小满三视图、@小镇修伞铺场景图。
清晨前的小镇修伞铺室内，温暖黄灯照着木案，二十七岁的修伞匠沈安穿深色布衣和旧围裙，低头缝补一把青色油纸伞，桌上摆着竹骨、线轴、剪刀、旧伞和一碗凉茶。十二岁的小满从右侧门缝探进来，手里拿着一张被露水打湿的纸条，纸条边缘微微发亮。窗外低云压着屋檐，云边有细小纸灯一样的集市灯火。画面是安静真实的东方小镇生活质感，近中景构图，沈安在左侧桌前，小满在右侧门边，氛围克制、温柔、带轻微奇幻感。
避免：现代商店、魔法实验室、夸张光效、少年化沈安、赛博朋克元素、恐怖氛围、过度拥挤的道具。
\`\`\`

## 三、视频提示词

\`\`\`text
镜头1：近中景，室内侧面视角，镜头缓慢向木案推进；主体1低头拉紧伞面细线，主体2从右侧门缝进入并把湿纸条递到桌边，动作克制而期待；黄灯轻晃，窗外低云缓慢流动，伴随线绳摩擦、门轴轻响和清晨风声。
\`\`\`
`;

const SEGMENT_2_SEED = `# 分镜-02

> 所属镜头：[00_镜头-001.md](00_镜头-001.md) ｜ 顺序：第 2 段

## 一、本段画面与动作

- 景别：特写
- 机位：侧脸平视
- 画面与动作：沈安接过纸条，指尖停顿，慢慢抬头看向云边灯火。
- 运镜类型：固定
- 运镜描述：停在指尖与侧脸
- 声音提示：纸张轻响、压低的呼吸和远处模糊叫卖声。
- 本段时长：3 秒

## 二、本段关键帧

本段没有单独关键帧。

## 三、视频提示词

\`\`\`text
镜头2：近景，镜头从湿纸条柔和上摇并推向主体1的侧脸，随后把窗外云边灯火留在后景；主体1接过纸条后指尖停顿，缓慢抬头，神情从专注转为安静的惊疑，主体2在焦外等待；伴随纸张轻响、主体1压低的呼吸声和远处模糊叫卖声。
\`\`\`
`;

function seedProject(root) {
  writeFileSync(path.join(root, "01_概念策划", "剧本.md"), SCRIPT_SEED);
  const castPath = path.join(root, "02_世界设定", "角色设定.md");
  const cast = readFileSync(castPath, "utf8");
  if (!cast.includes("### 状态：日常修伞态")) {
    const at = cast.search(/\r?\n## 小满/u);
    if (at < 0) throw new Error("角色设定.md 未找到「## 小满」小节，无法播种状态子项。");
    writeFileSync(castPath, `${cast.slice(0, at)}\n${STATES_SEED}${cast.slice(at + 1)}`);
  }
  const shotDir = path.join(root, "内容", "场-001", "镜头组-001", "镜头-001");
  writeFileSync(path.join(shotDir, "分镜-01.md"), SEGMENT_1_SEED);
  writeFileSync(path.join(shotDir, "分镜-02.md"), SEGMENT_2_SEED);
}

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(PROJECT_ROOT, { recursive: true });
copyTree(SOURCE_PROJECT, PROJECT_ROOT);
seedProject(PROJECT_ROOT);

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
console.log(
  `[viewport] ${JSON.stringify(await page.viewportSize())} | inner=${await page.evaluate(() => `${window.innerWidth}x${window.innerHeight}`)}`,
);

async function shot(name) {
  await page.waitForTimeout(900);
  const overflow = await page.evaluate(() => {
    const rows = [];
    for (const el of document.querySelectorAll("body *")) {
      const over = el.scrollWidth - el.clientWidth;
      if (over > 2 && el.clientWidth > 120) {
        const cs = getComputedStyle(el);
        if (cs.overflowX === "auto" || cs.overflowX === "scroll") {
          rows.push({ tag: el.tagName, cls: String(el.className).slice(0, 90), sw: el.scrollWidth, cw: el.clientWidth, ox: cs.overflowX });
        }
      }
    }
    return rows.slice(0, 12);
  });
  console.log(`[overflow] ${name} ${JSON.stringify(overflow)}`);
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  console.log(`[shot] ${name}`);
}

async function goto(hash) {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
  await page.waitForTimeout(1400);
}

try {
  await page.waitForSelector('button:has-text("输入路径")', { timeout: 30000 });
  await page.getByRole("button", { name: /输入路径/ }).click();
  const pathInput = page.locator('[aria-label="项目路径"]');
  await pathInput.waitFor({ state: "visible", timeout: 20000 });
  await pathInput.fill(PROJECT_ROOT);
  await page.locator('[data-testid="manual-open-submit"]').click();
  await page.waitForTimeout(4500);
  const takeover = page.locator('[data-testid="error-takeover-lock"]');
  if (await takeover.isVisible().catch(() => false)) {
    console.log("[lock] 检测到异常占用标记，接管后重开");
    await takeover.click();
    await page.waitForTimeout(4000);
  }

  // 1/3 第 1 步剧本（对照 03-第1步剧本-dark.png）：展开左栏 → 阅读视图 → 选中剧本，
  // 让左栏（文件/前期研究/其他材料 + 底部前期研究开关）、剧本正文、目录（场卡片）三栏同屏。
  await goto("#/planning");
  await page.waitForSelector('[data-testid="script-workspace"]', { timeout: 30000 });
  const filesToggle = page.locator('[data-testid="script-files-toggle"]');
  if ((await filesToggle.getAttribute("aria-expanded")) !== "true") {
    await filesToggle.click();
    await page.waitForTimeout(700);
  }
  await page.locator('[role="tab"]:has-text("阅读")').click();
  await page.waitForTimeout(500);
  await page.locator('[data-testid="script-files"] button:has-text("剧本")').first().click();
  await page.waitForSelector('[data-testid="script-stats"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="planning-research-toggle"]', { timeout: 20000 });
  await page.waitForTimeout(900);
  await shot("p2-01-planning.png");

  // 2/3 第 2 步设定（对照 04-第2步设定-dark.png）：沈安选中并展开状态子项，
  // 左栏人物下出现「日常修伞态/雨夜出门态」，右栏同时出现人物基底图与当前状态图两张卡。
  await goto("#/settings");
  await page.waitForSelector('[data-testid="settings-workspace"]', { timeout: 30000 });
  await page.locator('[data-testid="settings-entry-chr-000000000000000000000001"]').click();
  await page.waitForSelector('[data-testid="settings-variant-sta-0000000000000000000000a1"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="settings-image-empty-当前状态图"]', { timeout: 20000 });
  await page.waitForTimeout(900);
  await shot("p2-02-settings.png");

  // 3/3 第 3 步分镜（对照 05-第3步分镜-dark.png）：选中第一镜，中央出现概览/小段药丸与
  // 「景别·机位·运镜·描述·时长」横向一行控件条，右栏关键帧卡与状态卡常驻同屏。
  await goto("#/storyboard");
  await page.waitForSelector('[data-testid="storyboard-workspace"]', { timeout: 30000 });
  await page.locator('[data-testid="storyboard-workspace"] button', { hasText: "清晨前的邀请" }).first().click();
  await page.waitForSelector('[data-testid="storyboard-review-text"]', { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const body = document.querySelector('[data-testid="storyboard-review-text"] .m3-sb-body');
      return body !== null && body.getBoundingClientRect().height > 100;
    },
    undefined,
    { timeout: 20000 },
  );
  await page.waitForSelector('[data-testid="storyboard-preview-panel"] .m3-sb-kf-card', { timeout: 20000 });
  await page.waitForSelector('.m3-sb-seg-pill', { timeout: 20000 });
  await page.waitForTimeout(1200);
  await shot("p2-03-storyboard.png");
} finally {
  console.log(`[project] ${PROJECT_ROOT}`);
  await app.close();
}
