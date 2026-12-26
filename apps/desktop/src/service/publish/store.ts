// Step 7 独立发布物料读写与 Step 1–3 上下文起草（严格与第 6 步时间线持久化完全隔离，文件命名与结构完全对齐 CLI STEP7_FILES / verifyStep7）。
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { SETTING_OVERVIEW_FILE, STEP_DIR_BY_NUMBER, STEP7_FILES } from "cranefilm/lib/constants";

import { atomicWriteFile } from "../project/atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { pathExists } from "../project/open-project.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { verifyNoSymlinkInsideRoot } from "../references/safe-media-ref.js";
import { stripPublishLeaksFromText } from "./leak-scan.js";
import {
  createDefaultCoverState,
  createEmptyPublishBundle,
  type CoverRatio,
  type PublishBundle,
  type PublishPlatformId,
} from "./types.js";

export const PUBLISH_DIR_NAME = STEP_DIR_BY_NUMBER[7]; // "07_发布物料"
export const COVER_ASSETS_DIR_NAME = "封面素材";

export const PUBLISH_MARKDOWN_FILES = {
  summary: STEP7_FILES[0],   // "00_发布总表.md"
  titles: STEP7_FILES[1],    // "01_标题.md"
  bodies: STEP7_FILES[2],    // "02_简介正文.md"
  tags: STEP7_FILES[3],      // "03_话题标签.md"
  coverCopy: STEP7_FILES[4], // "04_封面文案.md"
} as const;

const KNOWN_TOP_HEADINGS = /^(抖音\/快手|B\s*站|小红书|视频号|YouTube|来源亮点|避免[：:]?|一、平台清单与规格|二、内容继承来源|三、物料文件与锁版状态|四、发布前核对清单|封面大字|主封面来源|裁切成品)$/u;

function normalizeTopHeading(heading: string): string {
  const trimmed = heading.trim();
  return /^B\s*站$/u.test(trimmed) ? "B站" : trimmed;
}

function splitSectionsByKnownHeadings(markdown: string): Map<string, string> {
  const map = new Map<string, string>();
  let current = "";
  let buf: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const match = line.match(/^##\s+(.+)$/u);
    if (match && KNOWN_TOP_HEADINGS.test(match[1]!.trim())) {
      if (current) map.set(current, buf.join("\n").trim());
      current = normalizeTopHeading(match[1]!);
      buf = [];
      continue;
    }
    if (current) buf.push(line);
  }
  if (current) map.set(current, buf.join("\n").trim());
  return map;
}

function splitPlatformSubSections(sectionBody: string, subHeadings: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  let current = "";
  let buf: string[] = [];
  for (const line of sectionBody.split(/\r?\n/u)) {
    const match = line.match(/^###\s+(.+)$/u);
    if (match && subHeadings.includes(match[1]!.trim())) {
      if (current) map.set(current, buf.join("\n").trim());
      current = match[1]!.trim();
      buf = [];
      continue;
    }
    if (current) buf.push(line);
  }
  if (current) map.set(current, buf.join("\n").trim());
  return map;
}

function sourceHighlightsBlock(): string[] {
  return [
    "## 来源亮点",
    "",
    "- Step 1 故事内核：`../01_概念策划/故事内核.md` → 主题卖点、钩子、一句话故事",
    "- Step 2 世界设定：`../02_世界设定/` → 角色与场景核心记忆点",
    "- Step 3 分镜高光：`../03_分镜与镜头/01_分镜总表.md` → 高光场面、情绪爆点",
    "",
  ];
}

function avoidSectionBlock(): string[] {
  return [
    "## 避免：",
    "",
    "- 泄露项目内部编号（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`/`shot-`/`scene-`/`group-`/`seg-`）",
    "- 残留废弃的搜索关键词提示词条",
    "- 编造成片中不存在的剧情卖点",
    "",
  ];
}

const DEFAULT_SUMMARY_CHECKLIST: ReadonlyArray<{ defaultChecked: boolean; text: string }> = [
  { defaultChecked: true, text: "本目录仅引用 Step 1–3 内容，独立于成片时间线顺序。" },
  { defaultChecked: false, text: "已完成全平台内部编号扫描，无泄漏残留。" },
  { defaultChecked: false, text: "封面裁切成品已检查防挡线并核对分辨率。" },
  { defaultChecked: false, text: "本步骤只准备对外发布物料，不登记发布后运营状态。" },
];

function extractChecklistState(existingSummaryMarkdown: string | null): {
  checkedByText: Map<string, boolean>;
  extraItems: Array<{ checked: boolean; text: string }>;
} {
  const checkedByText = new Map<string, boolean>();
  const extraItems: Array<{ checked: boolean; text: string }> = [];
  if (!existingSummaryMarkdown) return { checkedByText, extraItems };
  const sec = splitSectionsByKnownHeadings(existingSummaryMarkdown);
  const body = sec.get("四、发布前核对清单");
  if (!body) return { checkedByText, extraItems };
  const defaultSet = new Set(DEFAULT_SUMMARY_CHECKLIST.map((item) => item.text));
  for (const line of body.split(/\r?\n/u)) {
    const match = line.trim().match(/^-\s*\[([ xX])\]\s*(.+)$/u);
    if (!match) continue;
    const checked = match[1]!.toLowerCase() === "x";
    const text = match[2]!.trim();
    if (!text) continue;
    if (defaultSet.has(text)) {
      checkedByText.set(text, checked);
    } else {
      extraItems.push({ checked, text });
    }
  }
  return { checkedByText, extraItems };
}

function renderSummaryMarkdown(bundle: PublishBundle, existingSummaryMarkdown: string | null = null): string {
  const row = (label: string, id: PublishPlatformId, titleLim: string, bodyLim: string, tagRule: string, lang: string) => {
    const copy = bundle.platforms[id];
    const state = copy.enabled ? "已启用" : "未启用";
    const sync = id === "kuaishou" ? (copy.sameAsDouyin ? "（同抖音）" : "（独立编辑）") : "";
    return `| ${label} | ${state}${sync} | ${titleLim} | ${bodyLim} | ${tagRule} | ${lang} |`;
  };
  const { checkedByText, extraItems } = extractChecklistState(existingSummaryMarkdown);
  const checklistLines = [
    ...DEFAULT_SUMMARY_CHECKLIST.map((item) => {
      const checked = checkedByText.get(item.text) ?? item.defaultChecked;
      return `- [${checked ? "x" : " "}] ${item.text}`;
    }),
    ...extraItems.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`),
  ];
  return [
    "# 发布总表",
    "",
    `> 最近保存：${bundle.updatedAt ?? "未保存"}`,
    "> 说明：本目录全部面向对外发布的平台文案与封面，与第 6 步时间线彻底隔离。",
    "",
    "## 一、平台清单与规格",
    "",
    "| 平台 | 当前状态 | 标题规格 | 简介/正文长度 | 话题与标签规格 | 语言 |",
    "| --- | --- | --- | --- | --- | --- |",
    row("抖音", "douyin", "建议 <= 30 字", "建议 <= 300 字", "建议 <= 5 个标签", "中文"),
    row("快手", "kuaishou", "建议 <= 30 字", "建议 <= 300 字", "建议 <= 5 个标签", "中文"),
    row("B站", "bilibili", "硬上限 80 字", "硬上限 2000 字", "主话题 <= 1 个 + 标签 <= 10 个", "中文"),
    row("小红书", "xiaohongshu", "建议 <= 20 字", "建议 <= 1000 字", "建议 <= 10 个 #话题", "中文"),
    row("视频号", "channels", "建议 <= 30 字", "建议 <= 1000 字", "建议 <= 10 个标签", "中文"),
    row("YouTube", "youtube", "硬上限 100 字符", "硬上限 5000 UTF-8 字节", "全文及标签区 <= 60 个 #话题", "英文/多语"),
    "",
    "## 二、内容继承来源",
    "",
    "| 来源类型 | 源文件（相对路径） | 提炼用途 |",
    "| --- | --- | --- |",
    "| Step 1 故事内核 | `../01_概念策划/` | 主题卖点、钩子、一句话故事 |",
    "| Step 2 世界设定 | `../02_世界设定/` | 视觉与人设亮点 |",
    "| Step 3 分镜高光 | `../03_分镜与镜头/01_分镜总表.md` | 高光场面、情绪转折 |",
    "",
    "## 三、物料文件与锁版状态",
    "",
    "| 物料文件 | 说明 |",
    "| --- | --- |",
    `| ${PUBLISH_MARKDOWN_FILES.titles} | 各平台主标题与纯文案备选标题 |`,
    `| ${PUBLISH_MARKDOWN_FILES.bodies} | 各平台发布简介/正文 |`,
    `| ${PUBLISH_MARKDOWN_FILES.tags} | B 站主话题+标签及全平台话题标签 |`,
    `| ${PUBLISH_MARKDOWN_FILES.coverCopy} | 封面大字文案与裁切成品清单 |`,
    "",
    "## 四、发布前核对清单",
    "",
    ...checklistLines,
    "",
  ].join("\n");
}

function sanitizeSingleLine(value: string): string {
  return value.replace(/\r\n|\r|\n/gu, " ").trim();
}

function shouldEscapeBodyLine(unprefixed: string): boolean {
  const h2 = unprefixed.match(/^##\s+(.+)$/u);
  if (h2 && KNOWN_TOP_HEADINGS.test(h2[1]!.trim())) return true;
  const h3 = unprefixed.match(/^###\s+(.+)$/u);
  if (h3 && (h3[1]!.trim() === "抖音" || h3[1]!.trim() === "快手")) return true;
  if (/^-\s*(?:正文|简介|描述)(?:[（(][^）)\r\n]{1,32}[）)])?[：:]/u.test(unprefixed)) return true;
  return false;
}

function escapeBodyForMarkdown(body: string): string {
  return body
    .split(/\r?\n/u)
    .map((line) => {
      const m = line.match(/^(\\*)([\s\S]*)$/u);
      const slashes = m?.[1] ?? "";
      const rest = m?.[2] ?? line;
      return shouldEscapeBodyLine(rest) ? `\\${slashes}${rest}` : line;
    })
    .join("\n");
}

function unescapeBodyLine(line: string): string {
  const m = line.match(/^(\\+)([\s\S]*)$/u);
  if (!m) return line;
  const slashes = m[1]!;
  const rest = m[2]!;
  return shouldEscapeBodyLine(rest) ? `${slashes.slice(1)}${rest}` : line;
}

function sliceCodePoints(text: string, maxLen: number): string {
  return Array.from(text).slice(0, maxLen).join("");
}

function stripExcerptLeaks(text: string): string {
  return stripPublishLeaksFromText(text);
}

function renderTitleBlock(copy: PublishBundle["platforms"][PublishPlatformId]): string[] {
  const safeTitle = sanitizeSingleLine(copy.title);
  const lines = [
    `- 主推标题：${safeTitle || "（未填写）"}`,
    "- 备选标题：",
  ];
  if (copy.titleCandidates.length === 0) {
    lines.push("  - （暂无）");
  } else {
    for (const c of copy.titleCandidates) {
      const safeCand = sanitizeSingleLine(c);
      if (safeCand) lines.push(`  - ${safeCand}`);
    }
    if (lines.length === 2) lines.push("  - （暂无）");
  }
  return lines;
}

function renderTitlesMarkdown(bundle: PublishBundle): string {
  const p = bundle.platforms;
  return [
    "# 标题文案",
    "",
    ...sourceHighlightsBlock(),
    "## 抖音/快手",
    "",
    "### 抖音",
    ...renderTitleBlock(p.douyin),
    "",
    "### 快手",
    `- 同步策略：${p.kuaishou.sameAsDouyin ? "同抖音" : "独立编辑"}`,
    ...renderTitleBlock(p.kuaishou),
    "",
    "## B站",
    "",
    ...renderTitleBlock(p.bilibili),
    "",
    "## 小红书",
    "",
    ...renderTitleBlock(p.xiaohongshu),
    "",
    "## 视频号",
    "",
    ...renderTitleBlock(p.channels),
    "",
    "## YouTube",
    "",
    ...renderTitleBlock(p.youtube),
    "",
    ...avoidSectionBlock(),
  ].join("\n");
}

function renderBodiesMarkdown(bundle: PublishBundle): string {
  const p = bundle.platforms;
  return [
    "# 简介正文",
    "",
    ...sourceHighlightsBlock(),
    "## 抖音/快手",
    "",
    "### 抖音",
    p.douyin.body ? escapeBodyForMarkdown(p.douyin.body) : "（未填写）",
    "",
    "### 快手",
    p.kuaishou.body ? escapeBodyForMarkdown(p.kuaishou.body) : "（未填写）",
    "",
    "## B站",
    "",
    p.bilibili.body ? escapeBodyForMarkdown(p.bilibili.body) : "（未填写）",
    "",
    "## 小红书",
    "",
    p.xiaohongshu.body ? escapeBodyForMarkdown(p.xiaohongshu.body) : "（未填写）",
    "",
    "## 视频号",
    "",
    p.channels.body ? escapeBodyForMarkdown(p.channels.body) : "（未填写）",
    "",
    "## YouTube",
    "",
    p.youtube.body ? escapeBodyForMarkdown(p.youtube.body) : "（未填写）",
    "",
    ...avoidSectionBlock(),
  ].join("\n");
}

function escapeTagDelimiters(tag: string): string {
  return tag.replace(/[\\,，、]/gu, (ch) => `\\${ch}`);
}

function unescapeTagDelimiters(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "\\" || next === "," || next === "，" || next === "、") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function formatTagLine(tags: string[]): string {
  const cleaned = tags.map((t) => sanitizeSingleLine(t).replace(/^#+/u, "")).filter((t) => t.length > 0);
  return cleaned.length > 0 ? cleaned.map((t) => `#${escapeTagDelimiters(t)}`).join(", ") : "（暂无）";
}

function renderTagsMarkdown(bundle: PublishBundle): string {
  const p = bundle.platforms;
  const safeMainTopic = sanitizeSingleLine(p.bilibili.mainTopic);
  return [
    "# 话题标签",
    "",
    ...sourceHighlightsBlock(),
    "## 抖音/快手",
    "",
    "### 抖音",
    `- 话题标签：${formatTagLine(p.douyin.tags)}`,
    "",
    "### 快手",
    `- 话题标签：${formatTagLine(p.kuaishou.tags)}`,
    "",
    "## B站",
    "",
    `- 主话题（限 1 个）：${safeMainTopic || "（未填写）"}`,
    `- 普通标签（最多 10 个）：${formatTagLine(p.bilibili.tags)}`,
    "",
    "## 小红书",
    "",
    `- 话题标签：${formatTagLine(p.xiaohongshu.tags)}`,
    "",
    "## 视频号",
    "",
    `- 话题标签：${formatTagLine(p.channels.tags)}`,
    "",
    "## YouTube",
    "",
    `- 话题标签：${formatTagLine(p.youtube.tags)}`,
    "",
    ...avoidSectionBlock(),
  ].join("\n");
}

export function renderCoverCopyMarkdown(bundle: PublishBundle): string {
  const cover = bundle.cover;
  const safeMain = sanitizeSingleLine(cover.coverTitles.main);
  const safeSub = sanitizeSingleLine(cover.coverTitles.sub);
  const lines = [
    "# 封面文案与裁切清单",
    "",
    ...sourceHighlightsBlock(),
    "## 封面大字",
    "",
    `- 主标：${safeMain || "（未填写）"}`,
    `- 副标：${safeSub || "（未填写）"}`,
    "",
    "## 抖音/快手",
    "",
    `- 封面大字标题：${safeMain || "（未填写）"}`,
    `- 副标题：${safeSub || "（未填写）"}`,
    "",
    "## 主封面来源",
    "",
    `- 主图路径：${cover.masterCoverRelPath ?? "（未选定）"}`,
    `- 主图尺寸：${cover.masterWidth ?? 0}x${cover.masterHeight ?? 0}`,
    `- 当前裁切比例：${cover.activeRatio}`,
    "",
    "## 裁切成品",
    "",
  ];
  for (const ratio of ["16:9", "3:4", "4:3", "6:7"] as const) {
    const c = cover.crops[ratio];
    lines.push(
      `- ${ratio}：${c.exportedRelPath ?? "（未导出）"} | 区域=${c.x},${c.y},${c.width},${c.height} | 像素=${c.exportedWidth ?? 0}x${c.exportedHeight ?? 0}`,
    );
  }
  lines.push("", ...avoidSectionBlock());
  return lines.join("\n");
}

async function readIfExists(
  projectRoot: string,
  filePath: string,
  options?: { throwOnUnsafe?: boolean },
): Promise<string | null> {
  const check = await verifyNoSymlinkInsideRoot(projectRoot, filePath, { expect: "file" });
  if (!check.ok || !check.realPath) {
    if (options?.throwOnUnsafe && !check.ok && check.reason !== "missing") {
      throw new Error(`发布物料路径不安全（${check.reason}），已拒绝读取。`);
    }
    return null;
  }
  try {
    return await readFile(check.realPath, "utf8");
  } catch {
    return null;
  }
}

function isPublishPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed === "（未填写）" || trimmed === "（暂无）" || trimmed === "(未填写)" || trimmed === "(暂无)";
}

function parseTitleBlock(block: string): { title: string; candidates: string[]; sameAsDouyin?: boolean } {
  const titleMatch = block.match(/^- (?:主推标题|主标题)(?:[（(][^）)\r\n]{1,32}[）)])?[：:]\s*(.*)$/mu);
  const rawTitle = titleMatch ? titleMatch[1]!.trim() : "";
  let title = isPublishPlaceholder(rawTitle) ? "" : rawTitle;
  const syncMatch = block.match(/^- 同步策略[：:]\s*(同抖音|独立编辑)$/mu);
  const candidates: string[] = [];
  let inCand = false;
  for (const line of block.split(/\r?\n/u)) {
    const candHeadMatch = line.match(/^- 备选标题(?:[（(][^）)\r\n]{1,32}[）)])?[：:]\s*(.*)$/u);
    if (candHeadMatch) {
      inCand = true;
      const inline = candHeadMatch[1]!.trim();
      if (!isPublishPlaceholder(inline)) candidates.push(inline);
      continue;
    }
    const extraLangMatch = line.match(/^- (?:中文标题|英文标题)(?:[（(][^）)\r\n]{1,32}[）)])?[：:]\s*(.*)$/u);
    if (extraLangMatch) {
      inCand = false;
      const extraVal = extraLangMatch[1]!.trim();
      if (!isPublishPlaceholder(extraVal)) {
        if (!title) {
          title = extraVal;
        } else if (extraVal !== title && !candidates.includes(extraVal)) {
          candidates.push(extraVal);
        }
      }
      continue;
    }
    if (inCand) {
      const itemMatch = line.match(/^\s+-\s+(.+)$/u);
      if (itemMatch) {
        const val = itemMatch[1]!.trim();
        if (!isPublishPlaceholder(val) && !candidates.includes(val)) candidates.push(val);
      } else if (/^- /u.test(line)) {
        inCand = false;
      }
    }
  }
  return {
    title,
    candidates,
    ...(syncMatch ? { sameAsDouyin: syncMatch[1] === "同抖音" } : {}),
  };
}

function splitTagValues(raw: string): string[] {
  const trimmed = raw.trim();
  if (isPublishPlaceholder(trimmed)) return [];
  // 按未转义逗号/顿号分割（支持 \, \， \、 \\ 转义），保留多词英文标签与标签内部标点。
  const parts: string[] = [];
  let buf = "";
  let sawUnescapedDelimiter = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1]!;
      if (next === "\\" || next === "," || next === "，" || next === "、") {
        buf += ch + next;
        i += 1;
        continue;
      }
    }
    if (ch === "," || ch === "，" || ch === "、") {
      sawUnescapedDelimiter = true;
      parts.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  parts.push(buf);

  if (sawUnescapedDelimiter) {
    return parts
      .map((item) => unescapeTagDelimiters(item.trim().replace(/^#+/u, "").trim()))
      .filter((item) => item.length > 0 && !isPublishPlaceholder(item));
  }
  const hashCount = (trimmed.match(/#/gu) ?? []).length;
  if (hashCount >= 2) {
    return trimmed
      .split(/\s+/u)
      .map((item) => unescapeTagDelimiters(item.trim().replace(/^#+/u, "").trim()))
      .filter((item) => item.length > 0 && !isPublishPlaceholder(item));
  }
  const single = unescapeTagDelimiters(trimmed.replace(/^#+/u, "").trim());
  return single.length > 0 && !isPublishPlaceholder(single) ? [single] : [];
}

function parseTagsLine(block: string, labelPattern: RegExp): string[] {
  const globalFlags = labelPattern.flags.includes("g") ? labelPattern.flags : `${labelPattern.flags}g`;
  const scanner = new RegExp(labelPattern.source, globalFlags);
  const out: string[] = [];
  for (const m of block.matchAll(scanner)) {
    for (const tag of splitTagValues(m[1] ?? "")) {
      if (!out.includes(tag)) out.push(tag);
    }
  }
  return out;
}

const GENERIC_TAG_LINE_RE = /^- (?:话题标签|普通标签|关键词|描述内关键词|标签)(?:[（(][^）)\r\n]{1,36}[）)])?[：:]\s*(.*)$/gmu;

const LEGACY_BODY_LABEL_RE = /^-\s*(?:正文|简介|描述)(?:[（(][^）)\r\n]{1,32}[）)])?[：:]\s*(.*)$/u;

function cleanPublishBodyBlock(raw: string): string {
  const lines = raw.split(/\r?\n/u);
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const allUnescapedTemplateLabels =
    nonEmptyLines.length > 0
    && nonEmptyLines.every((line) => LEGACY_BODY_LABEL_RE.test(line));
  const cleanedLines: string[] = [];
  for (const line of lines) {
    if (allUnescapedTemplateLabels) {
      const labeled = line.match(LEGACY_BODY_LABEL_RE);
      if (labeled) {
        const value = labeled[1]!.trim();
        if (!isPublishPlaceholder(value)) {
          cleanedLines.push(value);
        }
        continue;
      }
    }
    cleanedLines.push(unescapeBodyLine(line));
  }
  const joined = cleanedLines.join("\n").trim();
  return isPublishPlaceholder(joined) ? "" : joined;
}

/** 从项目 07_发布物料/ 5 份规范文件读取现有发布物料；不存在则返回干净初始状态（读时零写入，与第 6 步剪辑隔离）。 */
export async function readPublishWorkspace(projectRoot: string): Promise<PublishBundle> {
  const publishDir = path.join(projectRoot, PUBLISH_DIR_NAME);
  const bundle = createEmptyPublishBundle();

  const summaryRaw = await readIfExists(projectRoot, path.join(publishDir, PUBLISH_MARKDOWN_FILES.summary));
  if (summaryRaw) {
    const updatedMatch = summaryRaw.match(/^>\s*最近保存[：:]\s*(.+)$/mu);
    const updatedVal = updatedMatch ? updatedMatch[1]!.trim() : "";
    if (updatedVal && updatedVal !== "未保存") bundle.updatedAt = updatedVal;
    const tableByName: Array<[string, PublishPlatformId]> = [
      ["抖音", "douyin"],
      ["快手", "kuaishou"],
      ["B\\s*站", "bilibili"],
      ["小红书", "xiaohongshu"],
      ["视频号", "channels"],
      ["YouTube", "youtube"],
    ];
    let matchedDyOrKs = false;
    for (const [label, id] of tableByName) {
      const rowMatch = summaryRaw.match(new RegExp(`^\\|\\s*${label}\\s*\\|\\s*(已启用|未启用)(?:（(同抖音|独立编辑)）)?\\s*\\|`, "mu"));
      if (rowMatch) {
        if (id === "douyin" || id === "kuaishou") matchedDyOrKs = true;
        bundle.platforms[id].enabled = rowMatch[1] === "已启用";
        if (id === "kuaishou" && rowMatch[2]) {
          bundle.platforms.kuaishou.sameAsDouyin = rowMatch[2] === "同抖音";
        }
      }
    }
    if (!matchedDyOrKs) {
      const mergedRow = summaryRaw.match(/^\|\s*抖音\/快手\s*\|\s*(已启用|未启用)\s*\|/mu);
      if (mergedRow) {
        const enabled = mergedRow[1] === "已启用";
        bundle.platforms.douyin.enabled = enabled;
        bundle.platforms.kuaishou.enabled = enabled;
      }
    }
  }

  const titlesRaw = await readIfExists(projectRoot, path.join(publishDir, PUBLISH_MARKDOWN_FILES.titles));
  if (titlesRaw) {
    const sec = splitSectionsByKnownHeadings(titlesRaw);
    const dyKs = sec.get("抖音/快手");
    if (dyKs) {
      const subs = splitPlatformSubSections(dyKs, ["抖音", "快手"]);
      if (subs.has("抖音")) {
        const parsed = parseTitleBlock(subs.get("抖音")!);
        bundle.platforms.douyin.title = parsed.title;
        bundle.platforms.douyin.titleCandidates = parsed.candidates;
      }
      if (subs.has("快手")) {
        const parsed = parseTitleBlock(subs.get("快手")!);
        bundle.platforms.kuaishou.title = parsed.title;
        bundle.platforms.kuaishou.titleCandidates = parsed.candidates;
        if (parsed.sameAsDouyin !== undefined) bundle.platforms.kuaishou.sameAsDouyin = parsed.sameAsDouyin;
      }
      if (!subs.has("抖音") && !subs.has("快手")) {
        const fallback = parseTitleBlock(dyKs);
        bundle.platforms.douyin.title = fallback.title;
        bundle.platforms.douyin.titleCandidates = fallback.candidates;
        bundle.platforms.kuaishou.title = fallback.title;
        bundle.platforms.kuaishou.titleCandidates = [...fallback.candidates];
      }
    }
    const singleMap: Array<[string, PublishPlatformId]> = [
      ["B站", "bilibili"],
      ["小红书", "xiaohongshu"],
      ["视频号", "channels"],
      ["YouTube", "youtube"],
    ];
    for (const [heading, id] of singleMap) {
      const body = sec.get(heading);
      if (body) {
        const parsed = parseTitleBlock(body);
        bundle.platforms[id].title = parsed.title;
        bundle.platforms[id].titleCandidates = parsed.candidates;
      }
    }
  }

  const bodiesRaw = await readIfExists(projectRoot, path.join(publishDir, PUBLISH_MARKDOWN_FILES.bodies));
  if (bodiesRaw) {
    const sec = splitSectionsByKnownHeadings(bodiesRaw);
    const dyKs = sec.get("抖音/快手");
    if (dyKs) {
      const subs = splitPlatformSubSections(dyKs, ["抖音", "快手"]);
      if (subs.has("抖音")) bundle.platforms.douyin.body = cleanPublishBodyBlock(subs.get("抖音")!);
      if (subs.has("快手")) bundle.platforms.kuaishou.body = cleanPublishBodyBlock(subs.get("快手")!);
      if (!subs.has("抖音") && !subs.has("快手")) {
        const sharedBody = cleanPublishBodyBlock(dyKs);
        bundle.platforms.douyin.body = sharedBody;
        bundle.platforms.kuaishou.body = sharedBody;
      }
    }
    if (sec.has("B站")) bundle.platforms.bilibili.body = cleanPublishBodyBlock(sec.get("B站")!);
    if (sec.has("小红书")) bundle.platforms.xiaohongshu.body = cleanPublishBodyBlock(sec.get("小红书")!);
    if (sec.has("视频号")) bundle.platforms.channels.body = cleanPublishBodyBlock(sec.get("视频号")!);
    if (sec.has("YouTube")) bundle.platforms.youtube.body = cleanPublishBodyBlock(sec.get("YouTube")!);
  }

  const tagsRaw = await readIfExists(projectRoot, path.join(publishDir, PUBLISH_MARKDOWN_FILES.tags));
  if (tagsRaw) {
    const sec = splitSectionsByKnownHeadings(tagsRaw);
    const dyKs = sec.get("抖音/快手");
    if (dyKs) {
      const subs = splitPlatformSubSections(dyKs, ["抖音", "快手"]);
      if (subs.has("抖音")) bundle.platforms.douyin.tags = parseTagsLine(subs.get("抖音")!, GENERIC_TAG_LINE_RE);
      if (subs.has("快手")) bundle.platforms.kuaishou.tags = parseTagsLine(subs.get("快手")!, GENERIC_TAG_LINE_RE);
      if (!subs.has("抖音") && !subs.has("快手")) {
        const sharedTags = parseTagsLine(dyKs, GENERIC_TAG_LINE_RE);
        bundle.platforms.douyin.tags = sharedTags;
        bundle.platforms.kuaishou.tags = [...sharedTags];
      }
    }
    const bili = sec.get("B站");
    if (bili) {
      const mainM = bili.match(/^- 主话题(?:[（(][^）)\r\n]{1,24}[）)])?[：:]\s*(.*)$/mu);
      if (mainM) {
        const val = mainM[1]!.trim();
        bundle.platforms.bilibili.mainTopic = isPublishPlaceholder(val) ? "" : val;
      }
      const explicitNormalTags = parseTagsLine(bili, /^- 普通标签(?:[（(][^）)\r\n]{1,24}[）)])?[：:]\s*(.*)$/gmu);
      bundle.platforms.bilibili.tags =
        explicitNormalTags.length > 0 ? explicitNormalTags : parseTagsLine(bili, GENERIC_TAG_LINE_RE);
    }
    if (sec.has("小红书")) bundle.platforms.xiaohongshu.tags = parseTagsLine(sec.get("小红书")!, GENERIC_TAG_LINE_RE);
    if (sec.has("视频号")) bundle.platforms.channels.tags = parseTagsLine(sec.get("视频号")!, GENERIC_TAG_LINE_RE);
    if (sec.has("YouTube")) bundle.platforms.youtube.tags = parseTagsLine(sec.get("YouTube")!, GENERIC_TAG_LINE_RE);
  }

  const coverRaw = await readIfExists(projectRoot, path.join(publishDir, PUBLISH_MARKDOWN_FILES.coverCopy));
  if (coverRaw) {
    const cover = createDefaultCoverState();
    const mainMatch = coverRaw.match(/^- 主标[：:]\s*(.+)$/mu);
    if (mainMatch && !isPublishPlaceholder(mainMatch[1]!)) {
      cover.coverTitles.main = mainMatch[1]!.trim();
    } else {
      for (const fallbackMain of coverRaw.matchAll(/^- 封面大字标题(?:[（(][^）)\r\n]{1,24}[）)])?[：:]\s*(.+)$/gmu)) {
        const val = fallbackMain[1]!.trim();
        if (!isPublishPlaceholder(val)) {
          cover.coverTitles.main = val;
          break;
        }
      }
    }
    const subMatch = coverRaw.match(/^- 副标[：:]\s*(.+)$/mu);
    if (subMatch && !isPublishPlaceholder(subMatch[1]!)) {
      cover.coverTitles.sub = subMatch[1]!.trim();
    } else {
      for (const fallbackSub of coverRaw.matchAll(/^- 副标题(?:[（(][^）)\r\n]{1,24}[）)])?[：:]\s*(.+)$/gmu)) {
        const val = fallbackSub[1]!.trim();
        if (!isPublishPlaceholder(val)) {
          cover.coverTitles.sub = val;
          break;
        }
      }
    }
    const masterMatch = coverRaw.match(/^- 主图路径[：:]\s*(.+)$/mu);
    const masterVal = masterMatch ? masterMatch[1]!.trim() : "";
    if (masterVal && masterVal !== "（未选定）") cover.masterCoverRelPath = masterVal;
    const dimsMatch = coverRaw.match(/^- 主图尺寸[：:]\s*(\d+)\s*[xX×]\s*(\d+)$/mu);
    if (dimsMatch) {
      const mw = Number(dimsMatch[1]);
      const mh = Number(dimsMatch[2]);
      cover.masterWidth = mw > 0 && mh > 0 ? mw : null;
      cover.masterHeight = mw > 0 && mh > 0 ? mh : null;
    }
    const ratioMatch = coverRaw.match(/^- 当前裁切比例[：:]\s*(16:9|3:4|4:3|6:7)$/mu);
    if (ratioMatch) cover.activeRatio = ratioMatch[1] as CoverRatio;
    const numPat = "([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?)";
    for (const ratio of ["16:9", "3:4", "4:3", "6:7"] as const) {
      const lineMatch = coverRaw.match(
        new RegExp(`^- ${ratio}[：:]\\s*(.+?)\\s*\\|\\s*区域=${numPat},${numPat},${numPat},${numPat}\\s*\\|\\s*像素=(\\d+)[xX×](\\d+)$`, "mu"),
      );
      if (lineMatch) {
        const parseCoord = (rawNum: string, minVal: number, maxVal: number) => {
          const n = Number(rawNum);
          return Number.isFinite(n) ? Math.max(minVal, Math.min(maxVal, n)) : minVal;
        };
        const exportedVal = lineMatch[1]!.trim();
        const x = parseCoord(lineMatch[2]!, 0, 1);
        const y = parseCoord(lineMatch[3]!, 0, 1);
        const width = x >= 1 ? 0 : parseCoord(lineMatch[4]!, Math.min(0.0001, 1 - x), 1 - x);
        const height = y >= 1 ? 0 : parseCoord(lineMatch[5]!, Math.min(0.0001, 1 - y), 1 - y);
        cover.crops[ratio] = {
          exportedRelPath: exportedVal === "（未导出）" ? null : exportedVal,
          x,
          y,
          width,
          height,
          exportedWidth: Number(lineMatch[6]) || undefined,
          exportedHeight: Number(lineMatch[7]) || undefined,
          updatedAt: bundle.updatedAt,
        };
      }
    }
    bundle.cover = cover;
  }

  return bundle;
}

/** 原子写入 07_发布物料/ 全部 5 份与 CLI STEP7_FILES 一致的 Markdown 文件（绝不包含「搜索关键词：」）。 */
export async function writePublishWorkspace(
  projectRoot: string,
  input: PublishBundle,
  options?: { beforeWriteFile?: (fileName: string) => void | Promise<void> },
): Promise<PublishBundle> {
  const publishDir = path.join(projectRoot, PUBLISH_DIR_NAME);
  const now = new Date().toISOString();
  const next: PublishBundle = {
    schemaVersion: 1,
    updatedAt: now,
    platforms: structuredClone(input.platforms),
    cover: structuredClone(input.cover),
  };

  if (next.platforms.kuaishou.sameAsDouyin) {
    next.platforms.kuaishou = {
      ...structuredClone(next.platforms.douyin),
      enabled: next.platforms.kuaishou.enabled,
      sameAsDouyin: true,
    };
  }

  await withProjectWriteLock(projectRoot, async () => {
    const existingSummary = await readIfExists(
      projectRoot,
      path.join(publishDir, PUBLISH_MARKDOWN_FILES.summary),
      { throwOnUnsafe: true },
    );
    const files: Array<{ name: string; content: string }> = [
      { name: PUBLISH_MARKDOWN_FILES.summary, content: renderSummaryMarkdown(next, existingSummary) },
      { name: PUBLISH_MARKDOWN_FILES.titles, content: renderTitlesMarkdown(next) },
      { name: PUBLISH_MARKDOWN_FILES.bodies, content: renderBodiesMarkdown(next) },
      { name: PUBLISH_MARKDOWN_FILES.tags, content: renderTagsMarkdown(next) },
      { name: PUBLISH_MARKDOWN_FILES.coverCopy, content: renderCoverCopyMarkdown(next) },
    ];
    const previousSnapshots = new Map<string, string | null>();
    for (const file of files) {
      if (file.name === PUBLISH_MARKDOWN_FILES.summary) {
        previousSnapshots.set(file.name, existingSummary);
      } else {
        const prev = await readIfExists(projectRoot, path.join(publishDir, file.name), { throwOnUnsafe: true });
        previousSnapshots.set(file.name, prev);
      }
    }
    const writtenFiles: string[] = [];
    for (const file of files) {
      try {
        await options?.beforeWriteFile?.(file.name);
        await atomicWriteFile(path.join(publishDir, file.name), file.content, {
          allowedRoot: projectRoot,
        });
        writtenFiles.push(file.name);
      } catch (writeError: unknown) {
        const restoredFiles: string[] = [];
        const unrestoredFiles: string[] = [];
        for (const prevName of writtenFiles) {
          const prevContent = previousSnapshots.get(prevName);
          if (typeof prevContent === "string") {
            try {
              await atomicWriteFile(path.join(publishDir, prevName), prevContent, {
                allowedRoot: projectRoot,
              });
              restoredFiles.push(prevName);
            } catch {
              unrestoredFiles.push(prevName);
            }
          } else {
            unrestoredFiles.push(prevName);
          }
        }
        const reason = writeError instanceof Error ? writeError.message : String(writeError);
        const recoverySummary =
          writtenFiles.length === 0
            ? "尚未写入任何文件。"
            : unrestoredFiles.length === 0
              ? `已自动恢复此前写入的 ${restoredFiles.join("、")}。`
              : `已写入但未能全部恢复：${unrestoredFiles.join("、")}。`;
        throw new Error(`写入发布物料文件「${file.name}」失败（${reason}）；${recoverySummary}`);
      }
    }
    await syncBaselineAfterDesktopWrite(
      projectRoot,
      files.map((file) => path.posix.join(PUBLISH_DIR_NAME, file.name)),
    );
  });

  return next;
}

const MAX_DRAFT_SCAN_DEPTH = 5;
const MAX_DRAFT_SCAN_FILES = 100;
const MAX_DRAFT_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DRAFT_SCAN_TOTAL_CHARS = 4 * 1024 * 1024;

interface DraftScanState {
  filesRead: number;
  totalChars: number;
}

async function collectMarkdownTextFromDir(
  dirPath: string,
  options?: {
    skipNames?: ReadonlySet<string>;
    priorityNames?: readonly string[];
  },
  depth = 0,
  state: DraftScanState = { filesRead: 0, totalChars: 0 },
): Promise<string[]> {
  if (
    depth > MAX_DRAFT_SCAN_DEPTH
    || state.filesRead >= MAX_DRAFT_SCAN_FILES
    || state.totalChars >= MAX_DRAFT_SCAN_TOTAL_CHARS
  ) {
    return [];
  }
  if (!(await pathExists(dirPath))) return [];
  const entries = (await readdir(dirPath, { withFileTypes: true }).catch(() => []))
    .sort((a, b) => {
      if (options?.priorityNames) {
        const pa = options.priorityNames.indexOf(a.name);
        const pb = options.priorityNames.indexOf(b.name);
        if (pa !== -1 || pb !== -1) {
          if (pa === -1) return 1;
          if (pb === -1) return -1;
          return pa - pb;
        }
      }
      return a.name.localeCompare(b.name, "zh-CN");
    });
  const texts: string[] = [];
  for (const entry of entries) {
    if (state.filesRead >= MAX_DRAFT_SCAN_FILES || state.totalChars >= MAX_DRAFT_SCAN_TOTAL_CHARS) break;
    if (entry.name.startsWith(".") || entry.name === "已迁移" || entry.name === "backups") continue;
    if (options?.skipNames?.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    const lst = await lstat(full).catch(() => null);
    if (!lst || lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      if (depth < MAX_DRAFT_SCAN_DEPTH) {
        texts.push(...(await collectMarkdownTextFromDir(full, options, depth + 1, state)));
      }
    } else if (lst.isFile() && entry.name.endsWith(".md")) {
      if (lst.size <= 0 || lst.size > MAX_DRAFT_SCAN_FILE_BYTES) continue;
      state.filesRead += 1;
      const content = await readFile(full, "utf8").catch(() => "");
      const trimmed = content.trim();
      if (trimmed.length === 0) continue;
      const remainingChars = MAX_DRAFT_SCAN_TOTAL_CHARS - state.totalChars;
      if (remainingChars <= 0) break;
      const clipped = trimmed.length > remainingChars ? trimmed.slice(0, remainingChars) : trimmed;
      state.totalChars += clipped.length;
      texts.push(clipped);
    }
  }
  return texts;
}

const STEP1_SKIP_FILES = new Set(["00_决策记录.md", "01_自由抽卡沙盒.md", "自由抽卡对比沙盒.md"]);
const STEP2_SKIP_FILES = new Set([SETTING_OVERVIEW_FILE]);
const STEP1_PRIORITY_FILES = ["01_故事大纲.md", "剧本.md", "故事内核.md"] as const;
const PLACEHOLDER_HEADLINE_RE = /^(?:设定总表|(?:故事内核|决策记录|世界设定|角色设定|场景设定|道具设定|分镜脚本)模板)$/u;

function cleanExcerptFromMarkdown(rawDocs: string[]): { headline: string; logline: string; themes: string[] } {
  let headline = "";
  let fallbackHeadline = "";
  const bodyLines: string[] = [];
  const themeCandidates: string[] = [];

  for (const doc of rawDocs) {
    for (const rawLine of doc.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("<!--")) continue;
      if (!headline && /^#\s+(.+)$/u.test(line)) {
        const rawTitle = line.replace(/^#\s+/u, "").replace(/^(?:剧本|大纲|策划|概念|设定)[:：]\s*/u, "").trim();
        const title = stripExcerptLeaks(rawTitle);
        if (title) {
          if (PLACEHOLDER_HEADLINE_RE.test(title)) {
            if (!fallbackHeadline) fallbackHeadline = title;
          } else {
            headline = title;
          }
        }
        continue;
      }
      if (/^(?:主题|风格|卖点|标签|类型)[:：]/u.test(line)) {
        const val = line.replace(/^[^:：]+[:：]/u, "").trim();
        for (const piece of val.split(/[,，、/\s]+/u)) {
          const clean = stripExcerptLeaks(piece);
          if (clean.length >= 2 && clean.length <= 12) themeCandidates.push(clean);
        }
        continue;
      }
      if (!line.startsWith("#") && !line.startsWith("|") && !line.startsWith("```") && bodyLines.length < 4) {
        const cleaned = stripExcerptLeaks(line.replace(/^[-*]\s+/u, ""));
        if (cleaned.length >= 8) bodyLines.push(cleaned);
      }
    }
  }

  return {
    headline: headline || fallbackHeadline || "新故事成片发布",
    logline: sliceCodePoints(bodyLines.join(" "), 160) || "围绕角色抉择与关键冲突展开的影视短片。",
    themes: [...new Set(themeCandidates)].slice(0, 6),
  };
}

/** 收集 Step 1–3 文案上下文（严格与第 6 步时间线隔离），供真实大模型拟稿与封面生图提示词使用。 */
export async function collectStep1To3SummaryContext(projectRoot: string): Promise<{
  headline: string;
  logline: string;
  themes: string[];
  excerptText: string;
}> {
  const step1Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[1]), {
    skipNames: STEP1_SKIP_FILES,
    priorityNames: STEP1_PRIORITY_FILES,
  });
  const step2Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[2]), {
    skipNames: STEP2_SKIP_FILES,
  });
  const step3Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[3]));
  const allDocs = [...step1Texts, ...step2Texts, ...step3Texts];
  const { headline, logline, themes } = cleanExcerptFromMarkdown(allDocs);
  const excerptText = sliceCodePoints(
    allDocs
      .map((doc) => stripExcerptLeaks(doc))
      .filter((doc) => doc.length > 0)
      .join("\n\n---\n\n"),
    6000,
  );
  return { headline, logline, themes, excerptText };
}

/**
 * 基于 Step 1–3（01_概念策划 / 02_世界设定 / 03_分镜与镜头）离线确定性起草 6 平台发布物料：
 * - 零真实模型外呼，零额度消耗；
 * - 严格隔离 Step 6（绝不读 .cranefilm/ 下时间线文件）。
 */
export async function draftPublishBundleFromStep1To3(projectRoot: string): Promise<PublishBundle> {
  const step1Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[1]), {
    skipNames: STEP1_SKIP_FILES,
    priorityNames: STEP1_PRIORITY_FILES,
  });
  const step2Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[2]), {
    skipNames: STEP2_SKIP_FILES,
  });
  const step3Texts = await collectMarkdownTextFromDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[3]));

  const { headline, logline, themes } = cleanExcerptFromMarkdown([
    ...step1Texts,
    ...step2Texts,
    ...step3Texts,
  ]);
  const tags = themes.length > 0 ? themes : ["短片创作", "故事分享", "视觉叙事"];
  const current = await readPublishWorkspace(projectRoot);
  return {
    schemaVersion: 1,
    updatedAt: current.updatedAt,
    cover: {
      ...current.cover,
      coverTitles: {
        main: current.cover.coverTitles.main || sliceCodePoints(headline, 14),
        sub: current.cover.coverTitles.sub || sliceCodePoints(logline, 20),
      },
    },
    platforms: {
      douyin: {
        enabled: current.platforms.douyin.enabled,
        title: sliceCodePoints(`${headline}｜关键反转一镜到底`, 30),
        titleCandidates: [sliceCodePoints(`为什么这一刻改变一切｜${headline}`, 30), sliceCodePoints(`${headline} 完整高能片段`, 30)],
        body: `${logline} 看完结尾你想到了谁？`,
        mainTopic: "",
        tags: tags.slice(0, 5),
      },
      kuaishou: {
        enabled: current.platforms.kuaishou.enabled,
        sameAsDouyin: current.platforms.kuaishou.sameAsDouyin ?? false,
        title: sliceCodePoints(`${headline}｜紧凑爽点一口气看完`, 30),
        titleCandidates: [sliceCodePoints(`${headline} 全程高燃`, 30)],
        body: `${logline} 欢迎在评论区聊聊你的看法。`,
        mainTopic: "",
        tags: tags.slice(0, 5),
      },
      channels: {
        enabled: current.platforms.channels.enabled,
        title: sliceCodePoints(headline, 20),
        titleCandidates: [sliceCodePoints(`${headline}｜故事看点`, 24)],
        body: `${logline}\n\n适合夜深时静静看完的一段故事。`,
        mainTopic: "",
        tags: tags.slice(0, 6),
      },
      xiaohongshu: {
        enabled: current.platforms.xiaohongshu.enabled,
        title: sliceCodePoints(`${headline}｜氛围感绝了`, 20),
        titleCandidates: [sliceCodePoints(`熬夜剪完这版｜${headline}`, 20)],
        body: `${logline}\n\n你最喜欢哪一幕的光影细节？欢迎留言讨论。`,
        mainTopic: "",
        tags: tags.slice(0, 8),
      },
      bilibili: {
        enabled: current.platforms.bilibili.enabled,
        title: sliceCodePoints(`【故事短片】${headline}：细节拉满与情绪铺垫`, 80),
        titleCandidates: [sliceCodePoints(`[${tags[0] ?? "原创短片"}] ${headline}`, 80)],
        body: `简介：${logline}\n欢迎三连支持继续打磨下一章！`,
        mainTopic: tags[0] ?? "原创短片",
        tags: tags.slice(0, 10),
      },
      youtube: {
        enabled: current.platforms.youtube.enabled,
        title: sliceCodePoints(`${headline} | Original Short Film`, 100),
        titleCandidates: [sliceCodePoints(`${headline} - Director's Cut`, 100)],
        body: `${logline}\n\nChapters & Story Notes included.`,
        mainTopic: "",
        tags: tags.slice(0, 8),
      },
    },
  };
}
