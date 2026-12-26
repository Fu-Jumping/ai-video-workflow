import fs from "fs-extra";
import path from "node:path";

import {
  cherryHostSurfaceDirs,
  cherryHostSurfaceFiles,
  classifySharedAgentEntry,
  sharedAgentDocMarkers,
  sharedAgentDocPaths,
  sharedAgentDocsDir,
  sharedAgentEntryPath
} from "./agent-workspace.js";
import {
  CONTENT_BLOCK_NAMES,
  CONTENT_ROOT_DIRECTORY,
  DECISION_LOG_FILE,
  DEFAULT_MAX_SHOT_SECONDS,
  MAX_SHOT_DURATION_SECONDS,
  MIGRATED_SNAPSHOT_DIRECTORY,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  STEP0_FILES,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP6_FILES,
  STEP7_FILES,
  STEP_DIR_BY_NUMBER,
  STORY_KERNEL_FILE,
  TRANSITION_FRAMES_DIR,
  effectiveKeyframeMode,
  effectiveMaxShotSeconds,
  effectiveSingleFileShot,
  effectiveWorkflowProfile,
  researchStepEnabled
} from "./constants.js";
import {
  autoBlockDrifted,
  checkExecutionFileFreshness,
  inspectAutoBlockDrift,
  isManualPromptOverrideActive,
  loadMaterialIndex,
  platformDefaults,
  readShotOverridesForAssemble,
  renderShotSegmentDigest,
  renderShotVideoPromptPreview,
  step4PathConflicts,
  step5FileRelPath,
  stripBlockHash,
  type ShotOverridesForAssemble
} from "./content-assemble.js";
import {
  buildContentTree,
  durationSecondsOfTarget,
  getContentBlockBody,
  hasMigrationSnapshot,
  parseSingleFileShot,
  resolveContentMode,
  shotCreativeDuration,
  shotGroupDirectoryName
} from "./content-tree.js";
import { applyAcceptedDeviations, readDeviations } from "./deviations.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import { listMediaRecords, verifyMediaRecords } from "./media-records.js";
import { stripInlineCodeSpans } from "./obsidian/markdown.js";
import {
  isSupplementalEntityDocumentPath,
  listStep2SettingDocuments,
  parseSettingDocument,
  verifySettingIds
} from "./setting-models.js";
import { contentFormatVersion, isSupportedContentFormatVersion, readProjectConfig } from "./project-config.js";
import { projectRootIssues } from "./project-root.js";
import { lintProjectPrompts } from "./prompt-linter.js";
import {
  declaredReferenceAssetTokens,
  extractBoundReferenceAssets,
  extractDeclaredTokenFileLinks,
  extractEntityRefs,
  extractReferenceAssets,
  findMissingCharacterTriViews,
  findMissingSceneReferenceImages,
  hasReferenceAssetRequirementSection,
  missingReferenceAssets,
  parseMarkdownLinkDestination,
  safeDecodeUriPath
} from "./reference-assets.js";
import { REVISION_ANNOTATION_REL_PATH } from "./review-queue.js";
import { buildShotGraph, keyframeMappedSegment, linkedStepFiles, type ShotGraph } from "./shot-graph.js";
import { IDE_RUNTIME_REQUIREMENTS, type IdeRuntimeRequirement } from "./sync.js";
import type { Ide, KeyframeMode, Platform, VerificationIssue, VerificationResult } from "./types.js";

export { IDE_RUNTIME_REQUIREMENTS, type IdeRuntimeRequirement };

const step6Dir = STEP_DIR_BY_NUMBER[6];
const step4RequiredSections = ["快速导读", "中文完整版本", "可复制提示词"];
const step4ForbiddenText = ["参考前文", "同上", "模型应自行理解剧情", "same as previous"];
// Quick-guide blocks must stay pure visual facts; these markers indicate maintenance or director
// meta-language that belongs in the review conversation, not in the prompt file.
const step4QuickGuideMetaMarkers = ["导演解释", "导演意图", "镜头设计意图", "画面设计意图"];
const step5RequiredSections = ["元信息", "平台执行设置", "参考素材映射", "可复制提示词", "负面约束"];
const step5PlatformExecutionMarkers = ["默认视频平台", "目标时长", "画幅", "参考素材", "素材上传顺序", "负面约束"];
const step4PlatformExecutionMarkers = ["## 平台执行参数", "midjourney", "--v 8.2", "--ar"];
const step4MidjourneyForbiddenParameters = ["--cref", "--cw", "::"];
const step4MidjourneyPromptMaxLength = 1024;
const step4MidjourneyMinChineseLength = 180;
const step4MidjourneyStylizeMax = 1000;
const step5ForbiddenImagePlatformParameters = ["--v 8.2", "--ar", "--style raw", "--stylize"];
const step7ContentFiles = ["01_标题.md", "02_简介正文.md", "03_话题标签.md", "04_封面文案.md"];
const step7PlatformHeadingPattern = /^##\s*(抖音\/快手|B站|小红书|视频号|YouTube)\s*$/mu;
const step7AvoidHeadingPattern = /^##\s*避免[：:]\s*$/mu;
// Template-generic negative constraints. A Step 5 file must add at least one shot-specific
// constraint beyond these defaults, otherwise the negative block is not per-shot customized.
const step5GenericNegativeDefaults = [
  "不得超过 15 秒。",
  "不得超过 30 秒。",
  "不得超过 6 个连续编号的镜头段。",
  // Kept so projects written before the 4→6 contract change are still recognized as
  // carrying only template-default negatives instead of looking customized.
  "不得超过 4 个连续编号的镜头段。",
  "不得丢失 Step 4 已选关键帧和语义参考素材。",
  "不得把 `{{Mixed n}}` 槽位号写成事实源引用。",
  "不得加入配乐或字幕；无字幕不禁止场景内真实招牌、木牌等叙事文字。",
  "不得使用“同上”“保持一致”替代具体可见事实。"
];
const step5GenericNegativeNormalized = new Set(step5GenericNegativeDefaults.map(normalizeNegativeLine));

function normalizeNegativeLine(line: string): string {
  return line
    .replace(/[“”]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/`/gu, "")
    .replace(/\s+/gu, "")
    .replace(/[。；;]$/u, "")
    .toLowerCase();
}

interface MarkdownFenceState {
  char: "`" | "~";
  len: number;
}

function updateMarkdownFenceState(
  line: string,
  active: MarkdownFenceState | null
): { next: MarkdownFenceState | null; isFenceLine: boolean } {
  if (active) {
    const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u);
    if (closeMatch && closeMatch[1]![0] === active.char && closeMatch[1]!.length >= active.len) {
      return { next: null, isFenceLine: true };
    }
    return { next: active, isFenceLine: false };
  }
  const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (openMatch) {
    const marker = openMatch[1]!;
    const char = marker[0] as "`" | "~";
    const info = openMatch[2] ?? "";
    if (char === "~" || !info.includes("`")) {
      return { next: { char, len: marker.length }, isFenceLine: true };
    }
  }
  return { next: null, isFenceLine: false };
}

function extractFirstFencedBlock(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/u);
  let activeFence: MarkdownFenceState | null = null;
  let captured: string[] = [];
  for (const line of lines) {
    if (!activeFence) {
      const { next, isFenceLine } = updateMarkdownFenceState(line, null);
      if (isFenceLine && next) {
        activeFence = next;
        captured = [];
      }
      continue;
    }
    const { next, isFenceLine } = updateMarkdownFenceState(line, activeFence);
    if (isFenceLine && next === null) {
      return captured.join("\n").replace(/\n+$/u, "");
    }
    captured.push(line);
  }
  return null;
}

/** Returns the body of the markdown section matching `headingText` (accepts H2–H4 when prefixed with `## `), ignoring headings inside fenced code blocks, or "". */
function sectionAfterHeading(content: string, headingText: string): string {
  const lines = content.split(/\r?\n/u);
  const normalizedTarget = headingText.replace(/^##\s+/u, "").trim();
  const isFlexibleH2 = headingText.startsWith("## ");

  let activeFence: MarkdownFenceState | null = null;
  let headingIndex = -1;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const { next, isFenceLine } = updateMarkdownFenceState(line, activeFence);
    if (isFenceLine || activeFence !== null) {
      activeFence = next;
      continue;
    }
    activeFence = next;
    const trimmed = line.trim().replace(/#+\s*$/u, "").trim();
    if (trimmed === headingText) {
      headingIndex = idx;
      break;
    }
    if (isFlexibleH2) {
      const match = trimmed.match(/^#{2,4}\s+(.+)$/u);
      if (match !== null && (match[1] ?? "").trim() === normalizedTarget) {
        headingIndex = idx;
        break;
      }
    }
  }
  if (headingIndex === -1) {
    return "";
  }

  const body: string[] = [];
  let bodyFence: MarkdownFenceState | null = null;
  for (const line of lines.slice(headingIndex + 1)) {
    const { next, isFenceLine } = updateMarkdownFenceState(line, bodyFence);
    if (!isFenceLine && bodyFence === null && /^#{1,6}\s/u.test(line)) {
      break;
    }
    bodyFence = next;
    body.push(line);
  }
  return body.join("\n");
}

function hasFlexibleSectionHeading(content: string, title: string): boolean {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`^#{2,4}\\s*${escaped}\\s*$`, "u");
  let activeFence: MarkdownFenceState | null = null;
  for (const line of content.split(/\r?\n/u)) {
    const { next, isFenceLine } = updateMarkdownFenceState(line, activeFence);
    if (isFenceLine || activeFence !== null) {
      activeFence = next;
      continue;
    }
    activeFence = next;
    if (pattern.test(line)) {
      return true;
    }
  }
  return false;
}

/** 逐字比对前统一剥离 UTF-8 BOM 与行尾：小节提取经 split/join 已是 LF，拼装正文保留分镜文件原样（可能是 CRLF/BOM，J8）。 */
function normalizeLineEndings(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}
// .tmp 是工具自己的临时区（整理前的备份、探针与夹具），不属于项目正文。
// _媒体/ 存的是图片/视频等过程产物，不参与正文链接检查；其余目录照旧。
const ignoredMarkdownDirs = new Set(["node_modules", ".git", ".tmp", "_媒体"]);
// 迁移快照目录：迁移后的旧文件在这里保留为只读快照，不参与当前内容的链接检查与投影；
// .cranefilm 为工具运行时与审阅基线/队列状态区，.agents 为开放标准技能镜像目录，均不参与正文链接与敏感词扫描。
const ignoredGeneratedViewRootDirs = ["_views", ".obsidian", ".cranefilm", ".agents", MIGRATED_SNAPSHOT_DIRECTORY] as const;
// 显式注为 Set<string>：字面量元组展开会让 Set 推断成字面量联合，has(任意文件名) 过不了类型检查。
const ignoredRootMarkdownDirs: Set<string> = new Set([...cherryHostSurfaceDirs, ...ignoredGeneratedViewRootDirs]);
const ignoredRootMarkdownFiles: Set<string> = new Set(cherryHostSurfaceFiles);
// 盘符分支带负向后行：https:// 里的 s:/ 不再误判为绝对路径（K1）；file:/ 和 vscode:/ 忽略大小写且允许尖括号根路径链接；同时覆盖 Windows UNC 路径（\\server\share）。
const absoluteLinkPattern =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?<![A-Za-z0-9+.-])(?:file|vscode):\/|\]\(\s*<?\/(?!\/)|(?:^|[\s("'<])\\\\[A-Za-z0-9._-]+\\[^\s\\/"'<>]+)/i;
const runtimeTruthConflictPattern =
  /(runtime mirror|运行镜像).{0,40}(source of truth|事实源|project truth)|(source of truth|事实源|project truth).{0,40}(runtime mirror|运行镜像)/i;
const runtimeTruthNegationPattern = /(not|不是|并非|only|只).{0,80}(source of truth|事实源|project truth)/i;
const researchSourceIdPattern = /^SRC-\d{4}$/;
export const SENSITIVE_AUTH_PATTERN =
  /(?:(?<![A-Za-z0-9_])(?:cookie|cookies|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|credit[_-]?token|csrf[_-]?token|xsrf[_-]?token|ms[_-]?token|authorization|bearer|session[_-]?id|api[_-]?key|client[_-]?secret|app[_-]?secret|api[_-]?secret|auth[_-]?secret|jwt[_-]?secret|secret[_-]?key|private[_-]?key)|手机号|私信)(?:["'`]|\*{1,2})?\s*[:=]/i;
export const JSON_SENSITIVE_KEY_PATTERN =
  /(?:^|[\s{,])["'](?:secret|password|passwd|clientSecret|apiKey|privateKey)["']\s*:/i;
const ignoredResearchArchivePatterns = [
  /^00_前期研究\/_资料库\/[^/]+\/(?:raw|media|full-comments|browser-profile|cookies)\//u,
  /^00_前期研究\/_inbox\//u
];
const ignoredGeneratedLibtvStatePattern = /^\.libtv\/(?:state|project|order-contracts)\.json$/u;

const ideSharedRuntimeEntryPaths: Record<Ide, string[]> = {
  codex: [".codex/agent-rules.md", ".codex/repo-context.md"],
  cursor: [".cursor/rules/cranefilm.mdc"],
  "claude-code": ["CLAUDE.md", ".claude/commands/cranefilm.md"],
  trae: [".trae/rules/cranefilm.md"]
};

function normalizeIssuePath(issue: VerificationIssue): VerificationIssue {
  if (issue.path === undefined || path.isAbsolute(issue.path)) {
    return issue;
  }
  return { ...issue, path: normalizeProjectRelPath(issue.path) };
}

function pushIssue(issues: VerificationIssue[], issue: VerificationIssue): void {
  issues.push(normalizeIssuePath(issue));
}

function stripTrailingNewlines(value: string): string {
  return normalizeLineEndings(value).replace(/\n+$/u, "");
}

async function listMarkdownFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (ignoredMarkdownDirs.has(entry.name) || entry.name.toLowerCase() === ".cranefilm") {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (current === root && (ignoredRootMarkdownDirs.has(entry.name) || entry.name.toLowerCase() === ".cranefilm")) {
        continue;
      }
      files.push(...(await listMarkdownFiles(root, fullPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      if (current === root && ignoredRootMarkdownFiles.has(entry.name)) {
        continue;
      }
      files.push(path.relative(root, fullPath));
    }
  }
  return files;
}

async function listProjectTextFiles(root: string, extensions: string[], current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (ignoredMarkdownDirs.has(entry.name) || entry.name.toLowerCase() === ".cranefilm") {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (current === root && (ignoredRootMarkdownDirs.has(entry.name) || entry.name.toLowerCase() === ".cranefilm")) {
        continue;
      }
      files.push(...(await listProjectTextFiles(root, extensions, fullPath)));
    } else if (entry.isFile() && extensions.some((extension) => entry.name.toLowerCase().endsWith(extension.toLowerCase()))) {
      if (current === root && ignoredRootMarkdownFiles.has(entry.name)) {
        continue;
      }
      files.push(path.relative(root, fullPath));
    }
  }
  return files;
}

/** 按 CommonMark 围栏规则剥离多行代码围栏块（支持 ``` / ~~~ 及长度 >= openLen 的嵌套围栏）。 */
function stripFencedCodeBlocks(content: string): string {
  const lines = content.split(/\r?\n/u);
  const kept: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  for (const line of lines) {
    if (activeFence !== null) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u);
      if (
        closeMatch
        && closeMatch[1]![0] === activeFence.char
        && closeMatch[1]!.length >= activeFence.len
      ) {
        activeFence = null;
      }
      continue;
    }

    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
    if (openMatch) {
      const fence = openMatch[1]!;
      const fenceChar = fence[0] as "`" | "~";
      const info = openMatch[2] ?? "";
      // CommonMark §4.5：反引号围栏的 info string 不能包含反引号（避免误伤行内代码）
      if (fenceChar === "~" || !info.includes("`")) {
        activeFence = { char: fenceChar, len: fence.length };
        continue;
      }
    }

    kept.push(line);
  }

  return kept.join("\n");
}

function isIngestedReferenceRawPath(relPath: string): boolean {
  const normalized = normalizeProjectRelPath(relPath);
  return (
    /^assets\/library\/docs\/[^/]+\/raw\//iu.test(normalized)
    || /^00_前期研究\/_资料库\/[^/]+\/raw\//u.test(normalized)
  );
}

async function verifyRelativeMarkdownLinks(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  if (!(await fs.pathExists(projectRoot))) {
    return;
  }
  const files = await listMarkdownFiles(projectRoot);
  for (const relPath of files) {
    if (isIngestedReferenceRawPath(relPath)) {
      continue;
    }
    const content = await fs.readFile(path.join(projectRoot, relPath), "utf8");
    const withoutFences =
      normalizeProjectRelPath(relPath) === REVISION_ANNOTATION_REL_PATH
        ? stripFencedCodeBlocks(content)
        : content;
    const searchableContent = stripInlineCodeSpans(withoutFences)
      .replace(/https?:\/\/[^\s)\]>]+/giu, "")
      .replace(/mailto:[^\s)\]>]+/giu, "");
    if (absoluteLinkPattern.test(searchableContent)) {
      pushIssue(issues, {
        code: "absolute-path-link",
        message: "Found absolute path link",
        path: relPath
      });
    }
  }
}

const relativeMarkdownLinkStartPattern = /(?<!!)\[[^\]\r\n]+\]\(/gu;

function findStrictMarkdownLinkCloseParenLocal(segment: string, openParenIndex: number): number {
  let i = openParenIndex + 1;
  const len = segment.length;
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  if (i >= len || segment[i] === "\r" || segment[i] === "\n") {
    return -1;
  }

  let hasDestination = false;
  if (segment[i] === "<") {
    i += 1;
    const destStart = i;
    while (i < len) {
      const ch = segment[i]!;
      if (ch === "\r" || ch === "\n" || ch === "<") {
        return -1;
      }
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === ">") {
        hasDestination = i > destStart;
        i += 1;
        break;
      }
      i += 1;
    }
    if (!hasDestination) {
      return -1;
    }
  } else {
    let parenDepth = 0;
    const destStart = i;
    while (i < len) {
      const ch = segment[i]!;
      if (ch === "\r" || ch === "\n") {
        return -1;
      }
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          hasDestination = i > destStart;
          return hasDestination ? i : -1;
        }
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if ((ch === " " || ch === "\t") && parenDepth === 0) {
        hasDestination = i > destStart;
        break;
      }
      i += 1;
    }
    if (!hasDestination || parenDepth !== 0) {
      return -1;
    }
  }

  const wsStart = i;
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  if (i < len && segment[i] === ")") {
    return i;
  }
  if (i === wsStart || i >= len) {
    return -1;
  }

  const openQuote = segment[i]!;
  const closeQuote = openQuote === '"' ? '"' : openQuote === "'" ? "'" : openQuote === "(" ? ")" : null;
  if (!closeQuote) {
    return -1;
  }
  i += 1;
  let closedTitle = false;
  while (i < len) {
    const ch = segment[i]!;
    if (ch === "\r" || ch === "\n") {
      return -1;
    }
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (openQuote === "(" && ch === "(") {
      return -1;
    }
    if (ch === closeQuote) {
      closedTitle = true;
      i += 1;
      break;
    }
    i += 1;
  }
  if (!closedTitle) {
    return -1;
  }
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  return i < len && segment[i] === ")" ? i : -1;
}

function findBalancedMarkdownLinkCloseParen(segment: string, openParenIndex: number): number {
  const strictClose = findStrictMarkdownLinkCloseParenLocal(segment, openParenIndex);
  if (strictClose !== -1) {
    return strictClose;
  }
  // 兼容未包裹尖括号且含空格的裸路径，同时保持同行括号平衡。
  let parenDepth = 0;
  for (let i = openParenIndex + 1; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "\r" || ch === "\n") {
      return -1;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        return i > openParenIndex + 1 ? i : -1;
      }
      parenDepth -= 1;
    }
  }
  return -1;
}

function extractRelativeMarkdownLinkInners(content: string): string[] {
  const inners: string[] = [];
  let minNextIndex = 0;
  for (const match of content.matchAll(relativeMarkdownLinkStartPattern)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex < minNextIndex) {
      continue;
    }
    const openParenIndex = matchIndex + match[0].length - 1;
    const closeParenIndex = findBalancedMarkdownLinkCloseParen(content, openParenIndex);
    if (closeParenIndex === -1) {
      continue;
    }
    inners.push(content.slice(openParenIndex + 1, closeParenIndex).trim());
    minNextIndex = closeParenIndex + 1;
  }
  return inners;
}

function normalizeProjectRelPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function isExternalOrAbsoluteLink(target: string): boolean {
  return (
    /^(https?|mailto|tel|file|vscode):/i.test(target) ||
    target.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(target) ||
    /^\\\\[^\\/\s]+[\\/][^\\/\s]+/.test(target)
  );
}

function stepDirNamesByNumber(): Map<string, number> {
  const byDir: Map<string, number> = new Map();
  for (const [number, dirName] of Object.entries(STEP_DIR_BY_NUMBER)) {
    byDir.set(dirName, Number(number));
  }
  return byDir;
}

async function verifyRelativeMarkdownLinkTargets(projectRoot: string, issues: VerificationIssue[], step?: number): Promise<void> {
  if (!(await fs.pathExists(projectRoot))) {
    return;
  }
  const stepByDir = stepDirNamesByNumber();
  const files = await listMarkdownFiles(projectRoot);
  for (const relPath of files) {
    if (isIngestedReferenceRawPath(relPath)) {
      continue;
    }
    const fullPath = path.join(projectRoot, relPath);
    const content = await fs.readFile(fullPath, "utf8");
    const searchableContent = stripInlineCodeSpans(stripFencedCodeBlocks(content));
    for (const rawInner of extractRelativeMarkdownLinkInners(searchableContent)) {
      const target = parseMarkdownLinkDestination(rawInner);
      if (/^ref:[A-Za-z0-9_-]+$/iu.test(target)) {
        continue;
      }
      if (target === "" || isExternalOrAbsoluteLink(target)) {
        continue;
      }
      const decodedTarget = safeDecodeUriPath(target);
      if (isExternalOrAbsoluteLink(decodedTarget)) {
        pushIssue(issues, {
          code: "broken-relative-link",
          message: `Markdown link escapes the project root: ${rawInner}`,
          path: normalizeProjectRelPath(relPath)
        });
        continue;
      }
      const baseDir = path.dirname(fullPath);
      const decodedResolved = path.resolve(baseDir, decodedTarget);
      const rawResolved = path.resolve(baseDir, target);
      const decodedProjectRelative = normalizeProjectRelPath(path.relative(projectRoot, decodedResolved));
      const rawProjectRelative = normalizeProjectRelPath(path.relative(projectRoot, rawResolved));
      if (
        path.isAbsolute(decodedProjectRelative) ||
        decodedProjectRelative === ".." ||
        decodedProjectRelative.startsWith("../")
      ) {
        pushIssue(issues, {
          code: "broken-relative-link",
          message: `Markdown link escapes the project root: ${rawInner}`,
          path: normalizeProjectRelPath(relPath)
        });
        continue;
      }
      // Step-scoped verification must not demand downstream files that are not due yet
      // (for example `verify --step 3` may link to Step 4 keyframes created later).
      const targetStepDir = decodedProjectRelative.split("/")[0] ?? "";
      const targetStep = stepByDir.get(targetStepDir);
      if (step !== undefined && targetStep !== undefined && targetStep > step) {
        continue;
      }
      let existsDecoded = false;
      let symlinkRejected = false;
      try {
        await assertNoSymlinkInsideRoot(projectRoot, decodedResolved, "Markdown link target");
        existsDecoded = await fs.pathExists(decodedResolved);
      } catch {
        symlinkRejected = true;
      }
      let existsRaw = false;
      if (
        !existsDecoded &&
        rawResolved !== decodedResolved &&
        !path.isAbsolute(rawProjectRelative) &&
        rawProjectRelative !== ".." &&
        !rawProjectRelative.startsWith("../")
      ) {
        try {
          await assertNoSymlinkInsideRoot(projectRoot, rawResolved, "Markdown link target");
          existsRaw = await fs.pathExists(rawResolved);
        } catch {
          symlinkRejected = true;
        }
      }
      if (!existsDecoded && !existsRaw) {
        pushIssue(issues, {
          code: "broken-relative-link",
          message: symlinkRejected
            ? `Markdown link target contains a symlink or escapes the project root: ${rawInner}`
            : `Markdown link target does not exist: ${rawInner}`,
          path: normalizeProjectRelPath(relPath)
        });
      }
    }
  }
}

async function verifyStep6(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  for (const file of STEP6_FILES) {
    const fullPath = path.join(projectRoot, step6Dir, file);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, {
        code: "missing-step6-file",
        message: `Missing ${file}`,
        path: step6Dir
      });
    }
  }
}

async function verifyStep7(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  const step7Dir = "07_发布物料";
  const fullDir = path.join(projectRoot, step7Dir);
  if (!(await fs.pathExists(fullDir))) {
    return;
  }
  for (const file of STEP7_FILES) {
    const fullPath = path.join(fullDir, file);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, {
        code: "missing-step7-file",
        message: `Missing Step 7 file: ${file}`,
        path: path.join(step7Dir, file)
      });
      continue;
    }
    const content = await fs.readFile(fullPath, "utf8");
    const relPath = path.join(step7Dir, file);
    if (file === "00_发布总表.md") {
      if (!content.includes("## 一、平台清单与规格") || !content.includes("## 四、发布前核对清单")) {
        pushIssue(issues, {
          code: "invalid-step7-overview",
          message: "Step 7 发布总表 must include 平台清单与规格 and 发布前核对清单",
          path: relPath
        });
      }
      continue;
    }
    if (!content.includes("## 来源亮点")) {
      pushIssue(issues, {
        code: "missing-step7-source-highlights",
        message: `Step 7 publish material must include 来源亮点: ${file}`,
        path: relPath
      });
    }
    if (!step7PlatformHeadingPattern.test(content)) {
      pushIssue(issues, {
        code: "missing-step7-platform-section",
        message: `Step 7 publish material must include at least one ## 平台 section: ${file}`,
        path: relPath
      });
    }
    if (!step7AvoidHeadingPattern.test(content)) {
      pushIssue(issues, {
        code: "missing-step7-avoid-section",
        message: `Step 7 publish material must include ## 避免: section: ${file}`,
        path: relPath
      });
    }
  }
}

async function verifyStep0(
  projectRoot: string,
  issues: VerificationIssue[],
  options?: { agileProfile?: boolean }
): Promise<void> {
  const step0Dir = STEP_DIR_BY_NUMBER[0];
  if (!options?.agileProfile) {
    for (const file of STEP0_FILES) {
      const fullPath = path.join(projectRoot, step0Dir, file);
      if (!(await fs.pathExists(fullPath))) {
        pushIssue(issues, {
          code: "missing-step0-file",
          message: `Missing Step 0 file: ${file}`,
          path: path.join(step0Dir, file)
        });
      }
    }
  }
  const libraryRoot = path.join(projectRoot, step0Dir, "_资料库");
  if (await fs.pathExists(libraryRoot)) {
    const entries = await fs.readdir(libraryRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !researchSourceIdPattern.test(entry.name)) {
        pushIssue(issues, {
          code: "invalid-research-source-id",
          message: `Invalid research source id directory: ${entry.name}`,
          path: path.join(step0Dir, "_资料库", entry.name)
        });
      }
    }
  }
}

async function verifyResearchSensitiveAuthMaterial(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  const files = await listMarkdownFiles(projectRoot);
  const jsonFiles = await listProjectTextFiles(projectRoot, [".json"]);
  for (const relPath of [...files, ...jsonFiles]) {
    const normalized = relPath.replace(/\\/g, "/");
    if (
      isIngestedReferenceRawPath(normalized) ||
      ignoredResearchArchivePatterns.some((pattern) => pattern.test(normalized)) ||
      ignoredGeneratedLibtvStatePattern.test(normalized)
    ) {
      continue;
    }
    const content = await fs.readFile(path.join(projectRoot, relPath), "utf8");
    const isJsonFile = normalized.toLowerCase().endsWith(".json");
    if (SENSITIVE_AUTH_PATTERN.test(content) || (isJsonFile && JSON_SENSITIVE_KEY_PATTERN.test(content))) {
      pushIssue(issues, {
        code: "research-sensitive-auth-material",
        message: "Found possible auth material in project text file",
        path: relPath
      });
    }
  }
}

function isOnDemandStep4Placeholder(content: string): boolean {
  return /(?:尚未写|画布.*自生|画布对话(?:直接)?生成|画面锚点|按需)/u.test(content);
}

async function verifyStep4(
  graph: ShotGraph,
  issues: VerificationIssue[],
  options?: { keyframeMode?: KeyframeMode; imagePlatform?: Platform }
): Promise<void> {
  const keyframeMode = options?.keyframeMode ?? "all";
  for (const file of graph.files.filter((candidate) => candidate.step === 4 && candidate.shotId !== undefined)) {
    const relPath = file.relPath;
    const content = file.content;
    const exemptOnDemand = keyframeMode === "on_demand" && isOnDemandStep4Placeholder(content);
    if (!exemptOnDemand) {
      for (const section of step4RequiredSections) {
        if (!content.includes(section)) {
          pushIssue(issues, {
            code: "missing-step4-section",
            message: `Missing Step 4 section: ${section}`,
            path: relPath
          });
        }
      }
      if (!content.includes("避免：") && !content.includes("避免:")) {
        pushIssue(issues, {
          code: "missing-step4-section",
          message: "Missing `避免：` in Step 4 contract",
          path: relPath
        });
      }
    }
    if (/避免[：:]\s*避免[：:]/u.test(content)) {
      pushIssue(issues, {
        code: "step4-avoid-double-prefix",
        message: "Found duplicated `避免：` prefix in Step 4 contract",
        path: relPath
      });
    }
    const quickGuide = sectionAfterHeading(content, "## 快速导读");
    const metaMarker = step4QuickGuideMetaMarkers.find((marker) => quickGuide.includes(marker));
    if (metaMarker) {
      pushIssue(issues, {
        code: "step4-quick-guide-meta-language",
        message: `Step 4 快速导读 must stay pure visual facts; found meta-language marker: ${metaMarker}`,
        path: relPath
      });
    }
    for (const forbidden of step4ForbiddenText) {
      if (content.includes(forbidden)) {
        pushIssue(issues, {
          code: "step4-forbidden-text",
          message: `Found forbidden Step 4 text: ${forbidden}`,
          path: relPath
        });
      }
    }
  }
}

async function verifyStep4PlatformExecutionSettings(
  graph: ShotGraph,
  defaultImagePlatform: Platform,
  issues: VerificationIssue[],
  keyframeMode: KeyframeMode = "all"
): Promise<void> {
  if (
    keyframeMode === "skip" ||
    (defaultImagePlatform !== "midjourney" && defaultImagePlatform !== "gpt-image-2" && defaultImagePlatform !== "dreamina")
  ) {
    return;
  }
  const cjkPattern = /[\u4e00-\u9fff]/u;
  const nonMidjourneyForbiddenMjPattern =
    /(?:--v\b|--ar\b|--style\s+raw\b|--raw\b|--stylize\b|--s\b|--sref\b|--oref\b|--cref\b|--cw\b|--no\b|--q\b|--profile\b|--chaos\b|--weird\b|--seed\b|--tile\b|--repeat\b|--draft\b|::)/iu;
  const dreaminaForbiddenMjPattern =
    /(?:--v\b|--ar\b|--style\s+raw\b|--raw\b|--stylize\b|--s\b|--sref\b|--oref\b|--cref\b|--cw\b|--no\b|--q\b|--chaos\b|--weird\b|--seed\b|--tile\b|--repeat\b|--draft\b|::)/iu;
  for (const file of graph.files.filter((candidate) => candidate.step === 4 && candidate.shotId !== undefined)) {
    const relPath = file.relPath;
    const content = file.content;
    if (keyframeMode === "on_demand" && isOnDemandStep4Placeholder(content)) {
      continue;
    }
    const hasHeading = /^#{2,4}\s*平台执行参数\s*$/mu.test(content);
    const platformSection = hasHeading ? sectionAfterHeading(content, "## 平台执行参数") : "";

    if (defaultImagePlatform === "midjourney") {
      const missingMarker = !hasHeading
        ? "## 平台执行参数"
        : step4PlatformExecutionMarkers.slice(1).find((marker) => !platformSection.includes(marker));
      if (missingMarker) {
        pushIssue(issues, {
          code: "missing-step4-platform-execution-setting",
          message: `Step 4 must include 平台执行参数 with ${missingMarker} for midjourney`,
          path: relPath
        });
        continue;
      }
      const promptBlock = sectionAfterHeading(content, "## 可复制提示词");
      const rawPromptBody =
        extractFirstFencedBlock(promptBlock) ??
        promptBlock.replace(/^[ ]{0,3}(?:`{3,}|~{3,})[^\n]*$/gmu, "");
      const promptBody = rawPromptBody.replace(/避免[：:][\s\S]*$/u, "").trim();
      if (promptBody.length > step4MidjourneyPromptMaxLength) {
        pushIssue(issues, {
          code: "step4-midjourney-prompt-too-long",
          message: `Step 4 midjourney prompt body exceeds ${step4MidjourneyPromptMaxLength} characters`,
          path: relPath
        });
      }
      const styleLine = platformSection.split(/\r?\n/).find((line) => line.includes("风格参数")) ?? "";
      const validStyle =
        /(?:^|[\s`'"（(，,。；;：:])--style\s+raw(?=$|[\s`'"）)，,。；;：:])/u.test(styleLine) ||
        /(?:^|[\s`'"（(，,。；;：:])--raw(?=$|[\s`'"）)，,。；;：:])/u.test(styleLine);
      if (styleLine && !validStyle) {
        pushIssue(issues, {
          code: "invalid-step4-midjourney-style-parameter",
          message: "Step 4 midjourney 平台执行参数 must use --style raw (or --raw)",
          path: relPath
        });
      }
      const stylizeLine = platformSection.split(/\r?\n/).find((line) => /stylize/iu.test(line)) ?? "";
      const stylizeNumber =
        stylizeLine.match(/(?:--stylize|\bstylize\b)(?:(?!--)(?!-\d)[^0-9\r\n])*?(-?\d+)/iu)?.[1] ??
        stylizeLine.match(/(?:^|\s)--s\s+(-?\d+)/iu)?.[1] ??
        promptBlock.match(/(?:^|\s)--stylize\s+(-?\d+)/iu)?.[1] ??
        promptBlock.match(/(?:^|\s)--s\s+(-?\d+)/iu)?.[1];
      if (stylizeNumber !== undefined) {
        const parsedStylize = Number.parseInt(stylizeNumber, 10);
        if (parsedStylize < 0 || parsedStylize > step4MidjourneyStylizeMax) {
          pushIssue(issues, {
            code: "invalid-step4-midjourney-stylize-range",
            message: `Step 4 midjourney stylize must be 0-${step4MidjourneyStylizeMax}`,
            path: relPath
          });
        }
      }
      const chineseBlock = sectionAfterHeading(content, "## 中文完整版本");
      const chineseBody = chineseBlock.replace(/```text|```/gu, "").replace(/避免[：:][\s\S]*$/u, "").trim();
      if (chineseBody.replace(/\s+/gu, "").length < step4MidjourneyMinChineseLength) {
        pushIssue(issues, {
          code: "invalid-step4-midjourney-chinese-length",
          message: `Step 4 midjourney Chinese full prompt must be at least ${step4MidjourneyMinChineseLength} non-whitespace characters`,
          path: relPath
        });
      }
      if (cjkPattern.test(promptBody)) {
        pushIssue(issues, {
          code: "invalid-step4-midjourney-copyable-language",
          message: "Step 4 midjourney copyable prompt must be English",
          path: relPath
        });
      }
      const scannableContent = `${platformSection}\n${promptBlock}`;
      const forbidden = step4MidjourneyForbiddenParameters.find((parameter) =>
        parameter === "--cw" ? /\B--cw\b/u.test(scannableContent) : scannableContent.includes(parameter)
      );
      if (/\B--q\b/u.test(scannableContent) || forbidden) {
        pushIssue(issues, {
          code: "invalid-step4-midjourney-parameter",
          message: "Step 4 midjourney prompt uses parameters unsupported in V8 (--cref / --cw / --q / ::)",
          path: relPath
        });
      }
      continue;
    }

    if (defaultImagePlatform === "dreamina") {
      if (!hasHeading || !/dreamina/iu.test(platformSection)) {
        pushIssue(issues, {
          code: "missing-step4-dreamina-platform-setting",
          message: "Step 4 must include 平台执行参数 with dreamina for dreamina",
          path: relPath
        });
        continue;
      }
      const promptBlock = sectionAfterHeading(content, "## 可复制提示词");
      const promptBody = promptBlock.replace(/避免[：:][\s\S]*$/u, "").trim();
      if (!cjkPattern.test(promptBody)) {
        pushIssue(issues, {
          code: "invalid-step4-dreamina-copyable-language",
          message: "Step 4 dreamina copyable prompt must be Chinese natural language",
          path: relPath
        });
      }
      const scannableContent = `${platformSection}\n${promptBlock}`;
      if (dreaminaForbiddenMjPattern.test(scannableContent)) {
        pushIssue(issues, {
          code: "invalid-step4-dreamina-parameter",
          message: "Step 4 dreamina prompt must not use Midjourney parameters",
          path: relPath
        });
      }
      continue;
    }

    // gpt-image-2 (LibTV lib-image-2) prompt contract.
    const missingMarker = !hasHeading
      ? "## 平台执行参数"
      : ["gpt-image-2", "lib-image-2"].find((marker) => !platformSection.includes(marker));
    if (missingMarker) {
      pushIssue(issues, {
        code: "missing-step4-gpt-image-2-platform-setting",
        message: `Step 4 must include 平台执行参数 with ${missingMarker} for gpt-image-2`,
        path: relPath
      });
      continue;
    }
    const promptBlock = sectionAfterHeading(content, "## 可复制提示词");
    const promptBody = promptBlock.replace(/避免[：:][\s\S]*$/u, "").trim();
    if (!cjkPattern.test(promptBody)) {
      pushIssue(issues, {
        code: "invalid-step4-gpt-image-2-copyable-language",
        message: "Step 4 gpt-image-2 copyable prompt must be Chinese natural language",
        path: relPath
      });
    }
    const scannableContent = `${platformSection}\n${promptBlock}`;
    if (nonMidjourneyForbiddenMjPattern.test(scannableContent)) {
      pushIssue(issues, {
        code: "invalid-step4-gpt-image-2-parameter",
        message: "Step 4 gpt-image-2 prompt must not use Midjourney parameters",
        path: relPath
      });
    }
  }
}

async function verifyStep5NegativeConstraints(graph: ShotGraph, issues: VerificationIssue[]): Promise<void> {
  for (const file of graph.files.filter((candidate) => candidate.step === 5 && candidate.shotId !== undefined)) {
    const relPath = file.relPath;
    const negativeBlock = sectionAfterHeading(file.content, "## 负面约束");
    const lines = negativeBlock
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
      .filter((line) => line.length > 0);
    const customLines = lines.filter((line) => {
      const normalized = normalizeNegativeLine(line);
      return !step5GenericNegativeNormalized.has(normalized) && !/^不得超过\d+[秒s]$/u.test(normalized);
    });
    if (lines.length > 0 && customLines.length === 0) {
      pushIssue(issues, {
        code: "step5-generic-negative-only",
        message: "Step 5 负面约束 must include at least one shot-specific constraint beyond the template defaults",
        path: relPath
      });
    }
  }
}

function verifyShotGraphContract(
  graph: ShotGraph,
  issues: VerificationIssue[],
  requireKeyframes: boolean,
  contentTreeMode = false,
  keyframeMode: KeyframeMode = "all",
  step?: number
): void {
  for (const group of graph.groups.filter((candidate) => candidate.shots.length > 0 && !candidate.description)) {
    pushIssue(issues, {
      code: "missing-shot-group",
      message: `Shot group ${group.id} must include 00_镜头组说明.md in Step 3`,
      path: `${STEP_DIR_BY_NUMBER[3]}/${group.directoryName}`
    });
  }
  for (const file of graph.ungroupedShotFiles) {
    pushIssue(issues, {
      code: "missing-shot-group",
      message: "Shot files must live under a 镜头组-001 directory",
      path: file.relPath
    });
  }
  for (const duplicate of graph.duplicateShotFiles) {
    pushIssue(issues, {
      code: "duplicate-shot-id",
      message: `Shot id ${duplicate.shotId} appears more than once in Step ${duplicate.step}`,
      path: duplicate.relPaths.join(", ")
    });
  }
  for (const mismatch of graph.groupMismatches) {
    pushIssue(issues, {
      code: "shot-group-mismatch",
      message: `Shot ${mismatch.shotId} is split across groups: ${mismatch.groupIds.join(", ")}`,
      path: mismatch.relPaths.join(", ")
    });
  }
  for (const unclosed of graph.unclosedDispatchSections ?? []) {
    if (step !== undefined && unclosed.step > step) continue;
    pushIssue(issues, {
      code: "content-block-marker-invalid",
      message: `发片提示词总单存在未闭合的 avw:dispatch:start 分段标记（${unclosed.shotId ?? unclosed.relPath}），请补充 <!-- avw:dispatch:end --> 或重新整理内容树。`,
      path: unclosed.relPath
    });
  }
  for (const shot of graph.shots) {
    if (!shot.storyboard) {
      continue;
    }
    const segments = shot.storyboardSegments;
    const consecutive = segments.every((value, index) => value === index + 1);
    if (segments.length < 1 || segments.length > 6 || !consecutive) {
      pushIssue(issues, {
        code: "invalid-storyboard-segment-count",
        message: `Storyboard ${shot.id} must declare 1-6 consecutive 分镜 sections — use \`### 分镜 N\` headings numbered 1..6 (entry-style \`- 分镜 1：...\` lines are not supported)`,
        path: shot.storyboard.relPath
      });
    }
    // 内容树、on_demand 与 skip 模式都允许整镜没有独立关键帧（0 帧）；上限仍是 min(4, max(分镜数, 1))，不重新定值。
    const keyframeFloor = contentTreeMode || keyframeMode === "on_demand" || keyframeMode === "skip" ? 0 : 1;
    const keyframeCeiling = Math.min(4, Math.max(segments.length, 1));
    if (requireKeyframes && (shot.imagePrompts.length < keyframeFloor || shot.imagePrompts.length > keyframeCeiling)) {
      pushIssue(issues, {
        code: "invalid-keyframe-mapping",
        message: `Shot ${shot.id} must select ${keyframeFloor}-${keyframeCeiling} keyframes`,
        path: shot.storyboard.relPath
      });
    }
    if (requireKeyframes && shot.imagePrompts.length > 0) {
      for (const imagePrompt of shot.imagePrompts) {
        const mappedSegment = keyframeMappedSegment(imagePrompt.content);
        // 元信息里的人读编号（镜头组-001 / 镜头-001）与内部标识（group-001 / shot-001）指向同一实体：
        // 两种写法都接受，旧项目无需迁移，新项目按人读编号生成也能通过同一映射校验。
        const declaredGroup = imagePrompt.content
          .match(/镜头组\s*[：:]\s*((?:group|镜头组)-\d{3})/iu)?.[1]
          ?.toLowerCase()
          .replace(/^镜头组-/u, "group-");
        const declaredShot = imagePrompt.content
          .match(/镜头编号\s*[：:]\s*((?:shot|镜头)-\d{3}[a-z]?)/iu)?.[1]
          ?.toLowerCase()
          .replace(/^镜头-/u, "shot-");
        const hasMoment = /关键时刻\s*[：:]\s*\S+/u.test(imagePrompt.content);
        if (
          !imagePrompt.keyframeId ||
          !mappedSegment ||
          !segments.includes(mappedSegment) ||
          declaredGroup !== shot.groupId ||
          declaredShot !== shot.id ||
          !hasMoment
        ) {
          pushIssue(issues, {
            code: "invalid-keyframe-mapping",
            message: `Keyframe must declare matching 镜头组、镜头编号、对应分镜和关键时刻 for ${shot.id}`,
            path: imagePrompt.relPath
          });
        }
      }
    }
    if ((step === undefined || step >= 5) && shot.videoPrompt) {
      const videoShots = shot.videoPromptShots;
      const videoConsecutive = videoShots.every((value, index) => value === index + 1);
      if (videoShots.length < 1 || videoShots.length > 6 || !videoConsecutive || videoShots.length !== segments.length) {
        pushIssue(issues, {
          code: "invalid-step5-contract",
          message: `Step 5 ${shot.id} must contain 1-6 continuous 镜头N sections matching Step 3 分镜 count`,
          path: shot.videoPrompt.relPath
        });
      }
    }
  }
  for (const shot of graph.shots.filter((candidate) => !candidate.storyboard && candidate.imagePrompts.length > 0)) {
    for (const imagePrompt of shot.imagePrompts) {
      pushIssue(issues, {
        code: "invalid-keyframe-mapping",
        message: `Keyframe cannot map without a Step 3 storyboard for ${shot.id}`,
        path: imagePrompt.relPath
      });
    }
  }
}

async function verifyStep2ReferenceAssets(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  const docs = (await listStep2SettingDocuments(projectRoot))
    .filter((doc) => path.posix.basename(doc.relPath.replace(/\\/gu, "/")) !== SETTING_OVERVIEW_FILE)
    .map((doc) => ({
      relPath: normalizeProjectRelPath(doc.relPath),
      content: doc.content
    }));
  if (docs.length === 0) {
    return;
  }
  const docsWithDeclaredIds = new Set(
    docs
      .filter((doc) => parseSettingDocument(doc.content, doc.relPath).ids.size > 0)
      .map((doc) => doc.relPath)
  );
  for (const issue of verifySettingIds(docs)) {
    if (issue.code === "missing-setting-id" && !docsWithDeclaredIds.has(normalizeProjectRelPath(issue.path))) {
      continue;
    }
    pushIssue(issues, { code: issue.code, message: issue.message, path: issue.path });
  }
  for (const doc of docs) {
    if (isSupplementalEntityDocumentPath(doc.relPath)) {
      continue;
    }
    for (const missing of findMissingCharacterTriViews(doc.content, { relPath: doc.relPath })) {
      pushIssue(issues, {
        code: missing.code,
        message: `Main character ${missing.name} must declare ${missing.expectedToken} — use \`# <角色名>\` (in \`02_世界设定/角色/<角色名>/00_<角色名>.md\`) or flat \`## <角色名>\` with \`主角色：是\` and the tri-view reference`,
        path: doc.relPath
      });
    }
    for (const missing of findMissingSceneReferenceImages(doc.content, { relPath: doc.relPath })) {
      pushIssue(issues, {
        code: missing.code,
        message: `Special scene ${missing.name} must declare ${missing.expectedToken} — use \`# <场景名>\` (in \`02_世界设定/场景/<场景名>/00_<场景名>.md\`) or flat \`## <场景名>\` with \`需要场景图：是\` and the scene image reference`,
        path: doc.relPath
      });
    }
  }
}

async function verifyStep2DeclaredAssetUsage(
  projectRoot: string,
  graph: ShotGraph,
  issues: VerificationIssue[],
  step?: number
): Promise<void> {
  const declaredTokens = new Set<string>();
  const declaredSettingIds = new Set<string>();
  const step2Docs = (await listStep2SettingDocuments(projectRoot)).filter(
    (doc) => path.posix.basename(doc.relPath.replace(/\\/gu, "/")) !== SETTING_OVERVIEW_FILE
  );
  for (const doc of step2Docs) {
    const relPath = normalizeProjectRelPath(doc.relPath);
    const content = doc.content;
    for (const asset of declaredReferenceAssetTokens(content, { relPath })) {
      declaredTokens.add(asset.token);
    }
    for (const token of extractDeclaredTokenFileLinks(content, relPath).keys()) {
      declaredTokens.add(token);
    }
    const parsed = parseSettingDocument(content, relPath);
    for (const item of parsed.items) {
      if (item.id.length > 0) declaredSettingIds.add(item.id);
      for (const child of item.children) {
        if (child.id.length > 0) declaredSettingIds.add(child.id);
      }
    }
  }

  // Collect `@...衔接帧` declarations and image files under `05_视频生成/_衔接帧/`
  const transitionDirAbs = path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/"));
  if (await fs.pathExists(transitionDirAbs)) {
    const transitionEntries = await fs.readdir(transitionDirAbs, { withFileTypes: true });
    for (const entry of transitionEntries) {
      if (!entry.isFile()) continue;
      if (entry.name.toLowerCase().endsWith(".md")) {
        const relPath = normalizeProjectRelPath(path.posix.join(TRANSITION_FRAMES_DIR, entry.name));
        const content = await fs.readFile(path.join(transitionDirAbs, entry.name), "utf8");
        for (const asset of declaredReferenceAssetTokens(content)) {
          declaredTokens.add(asset.token);
        }
        for (const token of extractDeclaredTokenFileLinks(content, relPath).keys()) {
          declaredTokens.add(token);
        }
      } else if (/\.(?:jpg|jpeg|png|webp|gif|bmp)$/iu.test(entry.name)) {
        const stem = path.basename(entry.name, path.extname(entry.name));
        const mediaStemMatch = stem.match(/^(.+?)_衔接帧_v\d+_c\d+/u);
        const baseName = mediaStemMatch?.[1] ?? stem;
        const cleanBase = baseName.replace(/^@/u, "");
        declaredTokens.add(cleanBase.endsWith("衔接帧") ? `@${cleanBase}` : `@${cleanBase}衔接帧`);
        if (stem !== baseName) {
          const cleanStem = stem.replace(/^@/u, "");
          declaredTokens.add(cleanStem.endsWith("衔接帧") ? `@${cleanStem}` : `@${cleanStem}衔接帧`);
        }
      }
    }
  }

  // Also include transition media records from `素材记录/`
  if (await fs.pathExists(path.join(projectRoot, "素材记录"))) {
    const mediaRecords = await listMediaRecords(projectRoot);
    for (const record of mediaRecords) {
      if (record.identity.category !== "transition") continue;
      const cleanObjectId = record.identity.objectId.replace(/^@/u, "");
      declaredTokens.add(cleanObjectId.endsWith("衔接帧") ? `@${cleanObjectId}` : `@${cleanObjectId}衔接帧`);
      for (const variant of record.active_variants ?? []) {
        if (variant.subtag?.startsWith("@")) {
          declaredTokens.add(variant.subtag);
        }
      }
    }
  }

  const declaredStructureIds = new Set<string>();
  const scanTargets: Array<{ relPath: string; stepLabel: string; step: number | undefined; content: string }> = [];
  const seenPaths = new Set<string>();
  for (const file of graph.files) {
    if (file.step < 3 || file.step > 5 || file.shotId === undefined) {
      continue;
    }
    if (step !== undefined && file.step > step) {
      continue;
    }
    seenPaths.add(normalizeProjectRelPath(file.relPath));
    scanTargets.push({ relPath: file.relPath, stepLabel: `Step ${file.step}`, step: file.step, content: file.content });
  }
  for (const shot of graph.shots) declaredStructureIds.add(shot.id);
  for (const group of graph.groups) declaredStructureIds.add(group.id);

  const mode = await resolveContentMode(projectRoot);
  if (mode.supported && mode.contentRootExists) {
    const tree = await buildContentTree(projectRoot);
    for (const scene of tree.scenes) declaredStructureIds.add(scene.sceneId);
    for (const group of tree.groups) declaredStructureIds.add(group.groupId);
    for (const shot of tree.shots) {
      declaredStructureIds.add(shot.shotId);
      if (step !== undefined && step < 3) continue;
      for (const storyboard of shot.storyboards) {
        const rel = normalizeProjectRelPath(storyboard.relPath);
        if (seenPaths.has(rel)) continue;
        seenPaths.add(rel);
        scanTargets.push({
          relPath: storyboard.relPath,
          stepLabel: "内容树分镜",
          step: 3,
          content: [
            storyboard.document.bodySection,
            storyboard.document.keyframeSection,
            storyboard.document.promptSection
          ].join("\n")
        });
      }
    }
  }

  const settingPrefixes = new Set(["chr", "scn", "sta", "ang", "prop", "sty"]);
  const structurePrefixes = new Set(["shot", "scene", "group"]);

  for (const target of scanTargets) {
    if (step !== undefined && target.step !== undefined && target.step > step) {
      continue;
    }
    if (declaredTokens.size > 0) {
      for (const asset of extractBoundReferenceAssets(target.content, { step: target.step, excludeSections: true })) {
        if (!declaredTokens.has(asset.token)) {
          pushIssue(issues, {
            code: "undeclared-reference-asset",
            message: `Reference asset ${asset.token} is used in ${target.stepLabel} but not declared in Step 2 (${asset.name}). Only sections with 主角色：是 or 需要场景图：是 (or Step 2 prop declarations @名称道具图, or Step 5 衔接帧) declare a token.`,
            path: target.relPath
          });
        }
      }
    }
    for (const ref of extractEntityRefs(target.content)) {
      if (settingPrefixes.has(ref.prefix) && !declaredSettingIds.has(ref.entityId)) {
        pushIssue(issues, {
          code: "undeclared-reference-asset",
          message: `实体引用 ${ref.raw}（${ref.entityId}）在 ${target.stepLabel} 使用，但在第 2 步设定库中未声明。`,
          path: target.relPath
        });
      } else if (structurePrefixes.has(ref.prefix) && !declaredStructureIds.has(ref.entityId)) {
        pushIssue(issues, {
          code: "undeclared-reference-asset",
          message: `结构引用 ${ref.raw}（${ref.entityId}）在 ${target.stepLabel} 使用，但当前内容树中不存在该编号。`,
          path: target.relPath
        });
      }
    }
  }
}

async function verifyStep3Step4Traceability(
  projectRoot: string,
  graph: ShotGraph,
  issues: VerificationIssue[],
  contentTreeMode = false,
  keyframeMode: KeyframeMode = "all"
): Promise<void> {
  const graphPaths = new Set(graph.files.map((file) => file.relPath));
  for (const shot of graph.shots) {
    if (!shot.storyboard) {
      continue;
    }
    const relPath = shot.storyboard.relPath;
    const content = shot.storyboard.content;
    const requiredReferenceAssets = extractBoundReferenceAssets(content, { step: 3, excludeSections: true });
    if (hasReferenceAssetRequirementSection(content) && requiredReferenceAssets.length === 0) {
      pushIssue(issues, {
        code: "missing-storyboard-reference-assets",
        message: "Storyboard reference asset section is empty; declare required @xx三视图 or @xx场景图 assets",
        path: relPath
      });
    }
    if (contentTreeMode) {
      // 内容树模式：Step 4 目标由内容树的稳定身份推导（shot.imagePrompts 就是本镜的 04 执行文件），
      // 不要求镜头汇总里再手写一遍 04 链接；缺文件由内容树检查负责报。
      // 若对应分镜文件（分镜-NN.md）自身声明了 @ 参考资产，则按该分镜声明的资产子集核对单张关键帧，
      // 避免把同镜头其他分镜的场景/道具参考图强塞进无关关键帧。
      for (const imagePrompt of shot.imagePrompts) {
        const step4Content = imagePrompt.content;
        if (keyframeMode === "on_demand" && isOnDemandStep4Placeholder(step4Content)) {
          continue;
        }
        let expectedAssets = requiredReferenceAssets;
        const mappedSegment = keyframeMappedSegment(step4Content);
        if (mappedSegment !== null) {
          const siblingStoryboardPath = path.join(
            projectRoot,
            ...path.posix
              .join(path.posix.dirname(relPath), `分镜-${String(mappedSegment).padStart(2, "0")}.md`)
              .split("/")
          );
          if (await fs.pathExists(siblingStoryboardPath)) {
            const ownAssets = extractBoundReferenceAssets(await fs.readFile(siblingStoryboardPath, "utf8"), {
              step: 3,
              excludeSections: true
            });
            if (ownAssets.length > 0) {
              expectedAssets = ownAssets;
            }
          } else {
            // 单文件镜头模式下没有同级 分镜-NN.md，改为从同一镜头文件解析对应分镜段自身的参考资产。
            const parsedSingle = parseSingleFileShot(relPath, content, shot.id);
            const matchedSegment = parsedSingle.storyboards.find(
              (segment) => segment.document.storyboardNumber === mappedSegment
            );
            if (matchedSegment) {
              const ownAssets = extractBoundReferenceAssets(matchedSegment.document.raw, {
                step: 3,
                excludeSections: true
              });
              if (ownAssets.length > 0) {
                expectedAssets = ownAssets;
              }
            }
          }
        }
        if (expectedAssets.length > 0) {
          const missingAssets = missingReferenceAssets(
            expectedAssets,
            extractBoundReferenceAssets(step4Content, { step: 4, excludeSections: true })
          );
          for (const asset of missingAssets) {
            pushIssue(issues, {
              code: "missing-step4-reference-asset",
              message: `Step 4 prompt must include required reference asset: ${asset.token}`,
              path: imagePrompt.relPath
            });
          }
        }
      }
      continue;
    }
    const linkedPaths = linkedStepFiles(shot.storyboard, 4);
    if (linkedPaths.length === 0) {
      if (
        (keyframeMode === "skip" && shot.imagePrompts.length === 0) ||
        (keyframeMode === "on_demand" && shot.imagePrompts.length === 0 && /按需|画布.*自生|无独立关键帧|无关键帧/u.test(content))
      ) {
        continue;
      }
      pushIssue(issues, {
        code: "missing-step3-step4-link",
        message: "Storyboard file does not link to a Step 4 image prompt",
        path: relPath
      });
      continue;
    }
    for (const target of linkedPaths) {
      const targetPath = path.join(projectRoot, ...target.split("/"));
      if (!graphPaths.has(target) || !(await fs.pathExists(targetPath))) {
        pushIssue(issues, {
          code: "broken-step3-step4-link",
          message: `Storyboard file links to missing Step 4 target: ${target}`,
          path: relPath
        });
        continue;
      }
      const linkedFile = graph.files.find((file) => file.relPath === target);
      if (linkedFile && (linkedFile.shotId !== shot.id || linkedFile.groupId !== shot.groupId)) {
        pushIssue(issues, {
          code: "invalid-keyframe-mapping",
          message: `Storyboard ${shot.id} links a keyframe from another shot or group: ${target}`,
          path: relPath
        });
      }
      if (requiredReferenceAssets.length > 0) {
        const step4Content = await fs.readFile(targetPath, "utf8");
        if (keyframeMode === "on_demand" && isOnDemandStep4Placeholder(step4Content)) {
          continue;
        }
        const missingAssets = missingReferenceAssets(
          requiredReferenceAssets,
          extractBoundReferenceAssets(step4Content, { step: 4, excludeSections: true })
        );
        for (const asset of missingAssets) {
          pushIssue(issues, {
            code: "missing-step4-reference-asset",
            message: `Step 4 prompt must include required reference asset: ${asset.token}`,
            path: target
          });
        }
      }
    }
    for (const imagePrompt of shot.imagePrompts) {
      if (!linkedPaths.includes(imagePrompt.relPath)) {
        pushIssue(issues, {
          code: "invalid-keyframe-mapping",
          message: `Storyboard must link selected keyframe: ${imagePrompt.relPath}`,
          path: relPath
        });
      }
    }
  }
}

async function verifyStep4Step5ReferenceAssets(graph: ShotGraph, issues: VerificationIssue[]): Promise<void> {
  for (const shot of graph.shots) {
    if (!shot.videoPrompt || shot.imagePrompts.length === 0) {
      continue;
    }
    const requiredReferenceAssets = shot.imagePrompts.flatMap((imagePrompt) =>
      extractBoundReferenceAssets(imagePrompt.content, { step: 4, excludeSections: true })
    );
    if (requiredReferenceAssets.length === 0) {
      continue;
    }
    const videoRelPath = shot.videoPrompt.relPath;
    const missingAssets = missingReferenceAssets(
      requiredReferenceAssets,
      extractBoundReferenceAssets(shot.videoPrompt.content, { step: 5, excludeSections: true })
    );
    for (const asset of missingAssets) {
      pushIssue(issues, {
        code: "missing-step5-reference-asset",
        message: `Step 5 prompt must inherit Step 4 reference asset: ${asset.token}`,
        path: videoRelPath
      });
    }
  }
}

async function verifyStep5PlatformExecutionSettings(
  graph: ShotGraph,
  defaultVideoPlatform: Platform,
  issues: VerificationIssue[],
  configuredVideoModel?: string,
  maxShotSeconds: number = DEFAULT_MAX_SHOT_SECONDS,
  overrides?: ShotOverridesForAssemble | null
): Promise<void> {
  const expectedSeedanceModel = configuredVideoModel?.trim() || null;
  for (const file of graph.files.filter((candidate) => candidate.step === 5 && candidate.shotId !== undefined)) {
    const relPath = file.relPath;
    const content = file.content;
    const missingSection = step5RequiredSections.find((section) => !hasFlexibleSectionHeading(content, section));
    const missingMarker = step5PlatformExecutionMarkers.find((marker) => !content.includes(marker));
    const copyPrompt = sectionAfterHeading(content, "## 可复制提示词");
    const platformExecSection = sectionAfterHeading(content, "## 平台执行设置");
    const hasSeedanceModel = expectedSeedanceModel
      ? content.includes(expectedSeedanceModel)
      : /Seedance\s+2\.\d+\b/u.test(content);
    const seedanceSettingsMissing =
      defaultVideoPlatform === "seedance" && (!hasSeedanceModel || !content.includes("全能参考模式"));
    // Scope {{Mixed N}} drift detection strictly to copyPrompt and ## 平台执行设置;
    // ## 画布执行卡 legitimately documents {{Mixed N}} slot mappings.
    const driftingMixedSlot = /\{\{Mixed\s*\d+\}\}/iu.test(`${copyPrompt}\n${platformExecSection}`);
    const durationMatch = content.match(/(?:目标时长|计划时长)\s*[：:|]\s*(\d+(?:\.\d+)?)\s*[秒s]/iu);
    if (durationMatch?.[1]) {
      const durationSeconds = Number.parseFloat(durationMatch[1]);
      if (Number.isFinite(durationSeconds) && durationSeconds > maxShotSeconds) {
        pushIssue(issues, {
          code: "shot-duration-exceeded",
          message: `Step 5 目标时长 ${durationSeconds}秒 超过配置上限 ${maxShotSeconds}秒`,
          path: relPath
        });
      }
    }
    // 只改消息：把缺失项逐条点名，通过／失败条件与 issue code 仍由下面同一组布尔值决定。
    const missingSeedanceSettings: string[] = [];
    if (defaultVideoPlatform === "seedance") {
      if (!hasSeedanceModel) {
        missingSeedanceSettings.push(expectedSeedanceModel ?? "Seedance 2.0");
      }
      if (!content.includes("全能参考模式")) {
        missingSeedanceSettings.push("全能参考模式");
      }
    }
    const videoOverride = file.shotId ? overrides?.shots?.[file.shotId]?.video : undefined;
    const manualLocked = isManualPromptOverrideActive(videoOverride);
    const expectedSoundWords: string[] = [];
    if (!manualLocked) {
      if (videoOverride?.soundConstraints?.noMusic !== false) expectedSoundWords.push("无配乐");
      if (videoOverride?.soundConstraints?.noSubtitle !== false) expectedSoundWords.push("无字幕");
    }
    const missingCopyPromptMarkers = expectedSoundWords.filter((word) => !copyPrompt.includes(word));
    const missingItems: string[] = [];
    if (missingSection) missingItems.push("小节 " + missingSection);
    if (missingMarker) missingItems.push("平台执行项 " + missingMarker);
    if (!content.includes(defaultVideoPlatform)) missingItems.push("平台名 " + defaultVideoPlatform);
    missingItems.push(...missingSeedanceSettings, ...missingCopyPromptMarkers);
    if (driftingMixedSlot) missingItems.push("提示词里仍有 {{Mixed N}} 占位");
    if (
      missingSection ||
      missingMarker ||
      !content.includes(defaultVideoPlatform) ||
      seedanceSettingsMissing ||
      missingCopyPromptMarkers.length > 0 ||
      driftingMixedSlot
    ) {
      pushIssue(issues, {
        code: missingSection || missingCopyPromptMarkers.length > 0 || driftingMixedSlot
          ? "invalid-step5-contract"
          : "missing-step5-platform-execution-setting",
        message: `Step 5 缺少必需内容：${missingItems.join("、")}（平台 ${defaultVideoPlatform}；正式提示词契约见 workflow-spec Step 5）`,
        path: relPath
      });
    }
  }
  // Image platform parameters are banned across the whole Step 5 layer, including
  // shot-group template files without a shot id: those templates get copied into
  // per-shot files, so scanning only shot-domain files lets a violating template
  // pass verify as a "compliant" seed.
  for (const file of graph.files.filter((candidate) => candidate.step === 5)) {
    const forbiddenImageParameter = step5ForbiddenImagePlatformParameters.find((parameter) =>
      file.content.includes(parameter)
    );
    if (forbiddenImageParameter) {
      pushIssue(issues, {
        code: "step5-forbidden-image-platform-parameter",
        message: `Step 5 must not include image platform parameter: ${forbiddenImageParameter}`,
        path: file.relPath
      });
    }
  }
}

async function verifyIdeRuntime(projectRoot: string, ide: Ide, issues: VerificationIssue[]): Promise<void> {
  for (const requirement of IDE_RUNTIME_REQUIREMENTS[ide]) {
    if (!(await fs.pathExists(path.join(projectRoot, requirement.path)))) {
      pushIssue(issues, {
        code: "missing-ide-runtime",
        message: `Missing ${requirement.label}: ${requirement.path}`,
        path: requirement.path
      });
    }
  }
}

function contentHasAllMarkers(content: string, markers: readonly string[]): boolean {
  return markers.every((marker) => content.includes(marker));
}

function contentMentionsProjectTruth(content: string): boolean {
  return (
    content.includes("project-step-files") ||
    content.includes("enabled Step files") ||
    content.includes("已启用步骤文件") ||
    content.includes("Step 1 to Step 6 files") ||
    content.includes("步骤一到步骤六文件")
  );
}

async function verifySharedAgentWorkspace(projectRoot: string, ide: Ide, issues: VerificationIssue[]): Promise<void> {
  const agentEntryFullPath = path.join(projectRoot, sharedAgentEntryPath);
  if (!(await fs.pathExists(agentEntryFullPath))) {
    pushIssue(issues, {
      code: "missing-shared-agent-entry",
      message: "Missing shared agent entry: AGENTS.md",
      path: sharedAgentEntryPath
    });
  } else {
    const content = await fs.readFile(agentEntryFullPath, "utf8");
    const classification = classifySharedAgentEntry(content);
    if (classification === "custom-entry-needs-merge") {
      pushIssue(issues, {
        code: "shared-agent-entry-needs-merge",
        message:
          "Existing AGENTS.md must merge the cranefilm shared entry block; keep user and Cherry Studio guidance intact.",
        path: sharedAgentEntryPath
      });
    }
  }

  const newSharedAgentDocPaths: readonly string[] = [
    `${sharedAgentDocsDir}/入口说明.md`,
    `${sharedAgentDocsDir}/边界与交接.md`
  ];
  const legacySharedAgentDocPaths: readonly string[] = [
    `${sharedAgentDocsDir}/入口说明.md`,
    `${sharedAgentDocsDir}/边界说明.md`,
    `${sharedAgentDocsDir}/智能体交接.md`,
    `${sharedAgentDocsDir}/安全边界.md`,
    `${sharedAgentDocsDir}/平台矩阵.md`,
    `${sharedAgentDocsDir}/入口协调.md`
  ];
  const hasNewBoundaryDoc = await fs.pathExists(path.join(projectRoot, `${sharedAgentDocsDir}/边界与交接.md`));
  const hasLegacyBoundaryDoc = await fs.pathExists(path.join(projectRoot, `${sharedAgentDocsDir}/边界说明.md`));
  const expectedSharedAgentDocPaths: readonly string[] = hasNewBoundaryDoc
    ? newSharedAgentDocPaths
    : hasLegacyBoundaryDoc
      ? legacySharedAgentDocPaths
      : sharedAgentDocPaths;

  for (const relPath of expectedSharedAgentDocPaths) {
    const fullPath = path.join(projectRoot, relPath);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, {
        code: "missing-shared-agent-doc",
        message: `Missing shared agent doc: ${relPath}`,
        path: relPath
      });
      continue;
    }
    const content = await fs.readFile(fullPath, "utf8");
    if (!contentHasAllMarkers(content, sharedAgentDocMarkers)) {
      pushIssue(issues, {
        code: "invalid-shared-agent-doc",
        message: `Shared agent doc is missing required cranefilm markers: ${relPath}`,
        path: relPath
      });
    }
  }

  for (const relPath of ideSharedRuntimeEntryPaths[ide]) {
    const fullPath = path.join(projectRoot, relPath);
    if (!(await fs.pathExists(fullPath))) {
      continue;
    }
    const content = await fs.readFile(fullPath, "utf8");
    if (!content.includes("AGENTS.md") || !content.includes(sharedAgentDocsDir) || !contentMentionsProjectTruth(content)) {
      pushIssue(issues, {
        code: "agent-runtime-conflict",
        message: `Runtime entry does not point to the shared agent workspace: ${relPath}`,
        path: relPath
      });
      continue;
    }
    if (runtimeTruthConflictPattern.test(content) && !runtimeTruthNegationPattern.test(content)) {
      pushIssue(issues, {
        code: "agent-runtime-conflict",
        message: `Runtime entry appears to redefine project truth: ${relPath}`,
        path: relPath
      });
    }
  }
}

async function verifyNestedProjects(projectRoot: string, issues: VerificationIssue[], current = projectRoot): Promise<void> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === ".git" ||
      entry.name === "node_modules" ||
      entry.name === "_views" ||
      entry.name === ".obsidian" ||
      entry.name === ".tmp" ||
      entry.name === MIGRATED_SNAPSHOT_DIRECTORY ||
      entry.name.toLowerCase() === ".cranefilm"
    ) {
      continue;
    }
    if (current === projectRoot && [".agents", ".codex", ".cursor", ".claude", ".trae"].includes(entry.name)) {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      const nestedConfig = path.join(fullPath, "project.config.yaml");
      if (await fs.pathExists(nestedConfig)) {
        pushIssue(issues, {
          code: "nested-project",
          message: "Found nested cranefilm project inside this project",
          path: path.relative(projectRoot, nestedConfig)
        });
        continue;
      }
      await verifyNestedProjects(projectRoot, issues, fullPath);
    }
  }
}

/* ------------------------------ 内容树校验 ------------------------------ */

/** 旧格式镜头文件名：与 shot-graph 旧路径同一口径（03 递归、04／05 递归）。 */
const legacyShotFileNamePattern = /(?:^|[-_ ])(?:镜头|shot)[-_ ]?(\d+[a-z]?)/iu;
/** 已由 verifyShotGraphContract 用同一文件报过的错误码，合并内容树问题时不再重复。 */
const contentTreeOverlappingCodes = new Set<string>(["invalid-storyboard-segment-count", "invalid-keyframe-mapping"]);

/**
 * 旧 03／04／05 目录下仍然存在的旧格式镜头文件（相对项目根、正斜杠）。
 *
 * 判定口径与 shot-graph 旧路径一致：03 递归、04／05 递归，文件名匹配「镜头N／shotN」。
 * 内容树自己生成在 04／05 的执行文件不算旧正文，由 expectedExecution 排除；
 * 已在「已迁移/」留有只读快照的原件也不算「两套正文并存」（规范 §7.8）。
 */
async function listLegacyShotMarkdownFiles(projectRoot: string, expectedExecution: Set<string>): Promise<string[]> {
  const found: string[] = [];
  const legacyDirNames = ["03_分镜脚本", "04_图片提示词", "05_视频提示词", "内容"] as const;
  for (const stepDir of legacyDirNames) {
    const absDir = path.join(projectRoot, stepDir);
    if (!(await fs.pathExists(absDir))) continue;
    for (const relPath of await listMarkdownFiles(absDir)) {
      if (!legacyShotFileNamePattern.test(path.basename(relPath))) continue;
      const projectRelPath = normalizeProjectRelPath(path.join(stepDir, relPath));
      if (expectedExecution.has(projectRelPath)) continue;
      if (await hasMigrationSnapshot(projectRoot, projectRelPath)) continue;
      found.push(projectRelPath);
    }
  }
  return found.sort();
}

/** 取「## 可复制提示词」里的第一个代码块正文（严格追踪 CommonMark 围栏）；没有区块或没有代码块返回 null。 */
function copyablePromptBody(content: string): string | null {
  const section = sectionAfterHeading(content, "## 可复制提示词");
  if (section.trim().length === 0) return null;
  return extractFirstFencedBlock(section);
}

function joinPromptParts(parts: Array<string | null>): string {
  return parts
    .map((part) => (part ?? "").trim())
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/**
 * 内容树模式下的专项校验。
 *
 * 结构问题直接并入 buildContentTree 的结果；本函数另外负责：
 * 1. 单镜与单分镜时长上限（默认 MAX_SHOT_DURATION_SECONDS = 30 秒创作上限；若 `platforms.video.max_shot_seconds` 显式配置 > 30 秒，按配置上限校验，最高 120 秒）；
 * 2. 汇总自动区块与拼装结果（过期／手工改动／缺防篡改哈希）；
 * 3. 05 执行文件与拼装结果（过期）；
 * 4. 汇总展示的整镜正文与 05 执行文件（互不相等）；
 * 5. 03 内容树索引是否存在（链接存在性交给通用链接检查）。
 */
async function verifyContentTree(
  projectRoot: string,
  shotGraph: ShotGraph,
  issues: VerificationIssue[],
  singleFileShot = false,
  step?: number
): Promise<void> {
  const resolution = await resolveContentMode(projectRoot);
  // 版本号这类问题在总入口已经报过一次；同一处只报一次，读的人不会被重复条目干扰。
  const alreadyReported = new Set(issues.map((issue) => `${issue.code}::${issue.path ?? ""}`));
  for (const issue of resolution.issues) {
    const key = `${issue.code}::${issue.path ?? ""}`;
    if (alreadyReported.has(key)) continue;
    alreadyReported.add(key);
    pushIssue(issues, issue);
  }
  if (!resolution.supported || resolution.mode !== "content-tree") {
    return;
  }
  // 声明了新格式但没有「03_分镜与镜头/」目录：上面已经报 content-tree-missing，不再叠加结构问题。
  if (!resolution.contentRootExists) {
    return;
  }

  const tree = await buildContentTree(projectRoot);
  const reportedKeys = new Set(issues.map((issue) => `${issue.code}::${issue.path ?? ""}`));
  for (const issue of tree.issues) {
    if (contentTreeOverlappingCodes.has(issue.code)) {
      const key = `${issue.code}::${issue.path ?? ""}`;
      if (reportedKeys.has(key)) continue;
      reportedKeys.add(key);
    }
    pushIssue(issues, issue);
  }

  // 1. 单镜与分镜时长硬校验：未设置或配置 <= 30 秒时采用 30 秒创作硬上限
  //    （默认 15s 等较低平台软上限由 buildContentTree -> validateShotDuration 与 Step 5 校验负责），
  //    显式配置 > 30 秒（如 custom-60s-model 的 60 秒）时采用配置上限（与桌面端 storyboard-review.ts 对齐）。
  const { config } = await readProjectConfig(projectRoot);
  const configuredMaxShotSeconds = config?.platforms?.video?.max_shot_seconds;
  const effectiveShotDurationLimit =
    configuredMaxShotSeconds !== undefined && configuredMaxShotSeconds > MAX_SHOT_DURATION_SECONDS
      ? configuredMaxShotSeconds
      : MAX_SHOT_DURATION_SECONDS;
  for (const shot of tree.shots) {
    const targetSeconds = durationSecondsOfTarget(shot.document.targetDuration);
    if (targetSeconds !== null && targetSeconds > effectiveShotDurationLimit) {
      pushIssue(issues, {
        code: "invalid-shot-duration",
        message: `镜头 ${shot.shotId} 的目标时长 ${targetSeconds} 秒超过上限 ${effectiveShotDurationLimit} 秒。`,
        path: shot.relPath
      });
    }
    for (const storyboard of shot.storyboards) {
      const rawSegSeconds = durationSecondsOfTarget(storyboard.document.segmentFields.durationText);
      if (rawSegSeconds !== null && rawSegSeconds > effectiveShotDurationLimit) {
        pushIssue(issues, {
          code: "invalid-shot-duration",
          message: `分镜 ${storyboard.document.storyboardId} 的时长 ${rawSegSeconds} 秒超过单镜上限 ${effectiveShotDurationLimit} 秒。`,
          path: storyboard.relPath
        });
      }
    }
    const creative = shotCreativeDuration(shot.document, shot.storyboards.map((entry) => entry.document));
    if (creative.source === "segments" && creative.complete && creative.seconds !== null && creative.seconds > effectiveShotDurationLimit) {
      pushIssue(issues, {
        code: "invalid-shot-duration",
        message: `镜头 ${shot.shotId} 的分镜合计创作时长 ${creative.seconds} 秒超过上限 ${effectiveShotDurationLimit} 秒。`,
        path: shot.relPath
      });
    }
  }

  // 内容树模式下自动生成的汇总与发片总单不算「旧正文」。
  const expectedExecution = new Set<string>([
    SETTING_OVERVIEW_REL_PATH,
    STEP4_PROMPT_SHEET_REL_PATH,
    STEP5_PROMPT_SHEET_REL_PATH
  ]);

  // 2. 新旧两套正文并存：内容树模式以内容树（03_分镜与镜头/）为准。
  const legacyFiles = await listLegacyShotMarkdownFiles(projectRoot, expectedExecution);
  if (legacyFiles.length > 0) {
    pushIssue(issues, {
      code: "content-legacy-and-tree-coexist",
      message:
        "项目已声明内容树格式（content.format_version），旧目录（03_分镜脚本/04_图片提示词/05_视频提示词/内容）里却还留着旧格式镜头正文：" +
        legacyFiles.join("、") +
        "。以「" + CONTENT_ROOT_DIRECTORY + "/」为准；旧正文请迁入「" +
        MIGRATED_SNAPSHOT_DIRECTORY +
        "/」作为只读快照，不要两套并存。",
      path: legacyFiles[0]
    });
  }

  const overrides = await readShotOverridesForAssemble(projectRoot);
  const step5ByShot = new Map<string, { relPath: string; content: string }>();
  for (const graphShot of shotGraph.shots) {
    if (graphShot.videoPrompt) {
      step5ByShot.set(graphShot.id, {
        relPath: normalizeProjectRelPath(graphShot.videoPrompt.relPath),
        content: graphShot.videoPrompt.content
      });
    }
  }

  for (const shot of tree.shots) {
    if (shot.assembly.text === null || shot.assembly.segments.length === 0) {
      // 拼装本身失败：原因已由内容树结构检查报出，这里不再比对。
      continue;
    }
    if (!(await fs.pathExists(path.join(projectRoot, shot.relPath)))) {
      continue;
    }

    const shotLabel = shot.shotId.replace(/^shot-/u, "镜头-");
    const assembledSegments = shot.assembly.segments
      .map((segment) => segment.text.replace(/\n+$/u, ""))
      .join("\n\n");
    const summaryBlock = shot.document.segmentsBody;
    const summaryActual = summaryBlock === null ? null : stripBlockHash(summaryBlock).replace(/\n+$/u, "");
    const summaryFresh =
      summaryActual !== null && normalizeLineEndings(summaryActual) === normalizeLineEndings(assembledSegments);
    const summaryWholeText = joinPromptParts([shot.document.promptBefore, summaryActual, shot.document.promptAfter]);

    if (summaryBlock === null) {
      if (!singleFileShot) {
        pushIssue(issues, {
          code: "content-summary-stale",
          message:
            "「" + shot.relPath + "」缺少自动区块「镜头段拼装」；镜头汇总必须由各分镜片段拼装后刷新（content assemble）。",
          path: shot.relPath
        });
      }
    } else if (autoBlockDrifted(summaryBlock)) {
      const driftState = inspectAutoBlockDrift(summaryBlock);
      pushIssue(issues, {
        code: "content-summary-manual-drift",
        message:
          driftState === "missing-hash"
            ? "「" + shot.relPath + "」的自动区块「镜头段拼装」缺少防篡改哈希；自动区块必须由工具刷新（content assemble --force）。"
            : "「" + shot.relPath + "」的自动区块「镜头段拼装」被手工改过（区块内记录的哈希与正文不符）；自动区块只能由工具刷新，正文请改对应的分镜文件。",
        path: shot.relPath
      });
    } else if (!summaryFresh) {
      pushIssue(issues, {
        code: "content-summary-stale",
        message:
          "「" + shot.relPath + "」的自动区块「镜头段拼装」与按分镜重新拼装的结果不一致；正文改过之后要重新整理（content assemble）。",
        path: shot.relPath
      });
    }

    if (step === undefined || step >= 5) {
      const step5Entry = step5ByShot.get(shot.shotId);
      if (step5Entry === undefined) {
        pushIssue(issues, {
          code: "content-execution-stale",
          message:
            shotLabel + " 在「" + STEP5_PROMPT_SHEET_REL_PATH + "」中缺少发片分段；请重新整理（content assemble）。",
          path: `${STEP5_PROMPT_SHEET_REL_PATH}#${shot.shotId}`
        });
        continue;
      }
      if (isManualPromptOverrideActive(overrides?.shots?.[shot.shotId]?.video)) {
        continue;
      }
      const step5RelPath = step5Entry.relPath;
      const step5Content = step5Entry.content;
      const step5Copyable = copyablePromptBody(step5Content);
      if (step5Copyable === null) {
        pushIssue(issues, {
          code: "content-summary-execution-mismatch",
          message:
            "「" + step5RelPath + "」没有「#### 可复制提示词」代码块，无法与镜头汇总「" + shot.relPath + "」逐字核对；" +
            "请运行 content assemble --force（覆盖前会备份到 .tmp/）恢复。",
          path: step5RelPath
        });
        continue;
      }
      if (normalizeLineEndings(step5Copyable) !== normalizeLineEndings(shot.assembly.text)) {
        if (summaryFresh) {
          pushIssue(issues, {
            code: "content-execution-stale",
            message:
              "「" + step5RelPath + "」的可复制提示词与镜头 " + shotLabel + " 的当前拼装结果不一致（汇总「" +
              shot.relPath + "」已是最新）；请重新整理（content assemble）。",
            path: step5RelPath
          });
        } else if (normalizeLineEndings(step5Copyable) !== normalizeLineEndings(summaryWholeText)) {
          pushIssue(issues, {
            code: "content-summary-execution-mismatch",
            message:
              "镜头 " + shotLabel + " 的汇总「" + shot.relPath + "」与发片总单分段「" + step5RelPath +
              "」展示的整镜正文互不相等，且都与当前拼装结果不一致；请重新整理后再核对。",
            path: step5RelPath
          });
        }
      }
    }
  }

  // 设定总表、发片总单与汇总区块新鲜度：
  // 正文、设定或素材状态改动后未重新整理时，verify 会显式报出。
  if (step === undefined || step >= 2) {
    const materialIndex = await loadMaterialIndex(projectRoot);
    const keyframeMode = effectiveKeyframeMode(config);
    const hasStep4Files = shotGraph.files.some((file) => file.step === 4);
    const pathConflicts = step4PathConflicts(tree);
    await checkExecutionFileFreshness(
      projectRoot,
      tree,
      materialIndex,
      platformDefaults(config),
      issues,
      pathConflicts,
      {
        includeStep2: true,
        includeStep4: (step === undefined || step >= 4) && (keyframeMode !== "skip" || hasStep4Files),
        includeStep5: step === undefined || step >= 5,
        includeStep6: step === undefined || step >= 6,
        config,
        overrides
      }
    );
  }
  for (const shot of tree.shots) {
    const absPath = path.join(projectRoot, shot.relPath);
    if (!(await fs.pathExists(absPath))) continue;
    const content = await fs.readFile(absPath, "utf8");
    const digestBody = getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotSegmentDigest);
    if (digestBody !== null) {
      if (autoBlockDrifted(digestBody)) {
        const driftState = inspectAutoBlockDrift(digestBody);
        pushIssue(issues, {
          code: "content-summary-manual-drift",
          message:
            driftState === "missing-hash"
              ? "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotSegmentDigest + "」缺少防篡改哈希；请运行 content assemble --force 恢复。"
              : "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotSegmentDigest + "」被手工改过（哈希与正文不符）；请改对应的分镜文件或运行 content assemble --force。",
          path: shot.relPath
        });
      } else {
        const expected = stripTrailingNewlines(renderShotSegmentDigest(shot));
        const actual = stripTrailingNewlines(stripBlockHash(digestBody));
        if (actual !== expected) {
          pushIssue(issues, {
            code: "content-summary-stale",
            message:
              "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotSegmentDigest + "」与分镜正文不一致；正文改过之后要重新整理（content assemble）。",
            path: shot.relPath
          });
        }
      }
    }
    const previewBody = getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotVideoPromptPreview);
    if (previewBody !== null) {
      if (autoBlockDrifted(previewBody)) {
        const driftState = inspectAutoBlockDrift(previewBody);
        pushIssue(issues, {
          code: "content-summary-manual-drift",
          message:
            driftState === "missing-hash"
              ? "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotVideoPromptPreview + "」缺少防篡改哈希；请运行 content assemble --force 恢复。"
              : "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotVideoPromptPreview + "」被手工改过（哈希与正文不符）；请改对应的分镜文件或运行 content assemble --force。",
          path: shot.relPath
        });
      } else {
        const expectedPreview = stripTrailingNewlines(renderShotVideoPromptPreview(shot));
        const actualPreview = stripTrailingNewlines(stripBlockHash(previewBody));
        if (actualPreview !== expectedPreview) {
          pushIssue(issues, {
            code: "content-summary-stale",
            message:
              "「" + shot.relPath + "」的自动区块「" + CONTENT_BLOCK_NAMES.shotVideoPromptPreview + "」与当前整镜拼装结果不一致；请重新整理（content assemble）。",
            path: shot.relPath
          });
        }
      }
    }
  }
}

/**
 * Step 1 决策访谈软检查（Issue #3）：只产出 warnings，不阻塞 verify 通过。
 * 模板抬头（引用块/标题）里的 `[assumption]` 字样不算正文标记。
 */
async function verifyStep1DecisionLog(projectRoot: string, warnings: VerificationIssue[]): Promise<void> {
  const step1DirName = STEP_DIR_BY_NUMBER[1];
  const kernelPath = path.join(projectRoot, step1DirName, STORY_KERNEL_FILE);
  if (!(await fs.pathExists(kernelPath))) {
    return;
  }
  const kernelContent = await fs.readFile(kernelPath, "utf8");
  const assumptionInBody = kernelContent.split(/\r?\n/).some((rawLine) => {
    const line = rawLine.trim();
    return !line.startsWith(">") && !line.startsWith("#") && line.includes("[assumption]");
  });
  if (assumptionInBody) {
    warnings.push({
      code: "step1-assumption-markers",
      message: "故事内核仍有 [assumption] 标记：存在未确认的创作判断，请完成决策访谈或确认后移除标记",
      path: `${step1DirName}/${STORY_KERNEL_FILE}`
    });
  }
  if (!storyKernelFilled(kernelContent)) {
    return;
  }
  const decisionLogPath = path.join(projectRoot, step1DirName, DECISION_LOG_FILE);
  if (!(await fs.pathExists(decisionLogPath))) {
    warnings.push({
      code: "step1-decision-log-missing",
      message: "故事内核已填写但 00_决策记录.md 不存在：Step 1 可能跳过了动笔前决策访谈，请补记 P0 决策",
      path: `${step1DirName}/${DECISION_LOG_FILE}`
    });
    return;
  }
  const decisionLogContent = await fs.readFile(decisionLogPath, "utf8");
  if (/\|\s*pending\s*\|/.test(decisionLogContent)) {
    warnings.push({
      code: "step1-decision-log-unconfirmed",
      message: "00_决策记录.md 仍有 pending 状态的决策项：完成访谈确认后再推进 Step 2",
      path: `${step1DirName}/${DECISION_LOG_FILE}`
    });
  }
  const interviewSection = sectionByHeadingKeyword(decisionLogContent, "访谈记录");
  const interviewFilled =
    interviewSection !== null &&
    interviewSection.split(/\r?\n/).some((rawLine) => {
      const line = rawLine.trim();
      return line.startsWith("- ") && !interviewEntryPlaceholderPattern.test(line);
    });
  if (!interviewFilled) {
    warnings.push({
      code: "step1-interview-log-empty",
      message: "00_决策记录.md 的访谈记录节仍为模板占位：请逐组补记日期、覆盖编号与用户答复要点",
      path: `${step1DirName}/${DECISION_LOG_FILE}`
    });
  }
}

/**
 * 访谈记录节的模板占位行形态：`- 第 1 组（日期，覆盖编号）：`，冒号后无内容。
 * 模板（00_决策记录.md）的占位行必须保持该形态，否则"未留痕"检查失效（合同）。
 */
const interviewEntryPlaceholderPattern = /^-\s*第\s*\d*\s*组\s*（[^）]*）\s*[:：]\s*$/u;

/** 取二级标题包含 keyword 的节正文（到下一个标题为止）；找不到返回 null。 */
function sectionByHeadingKeyword(content: string, keyword: string): string | null {
  const lines = content.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => /^##\s/u.test(line) && line.includes(keyword));
  if (startIndex === -1) {
    return null;
  }
  const body: string[] = [];
  for (const line of lines.slice(startIndex + 1)) {
    if (/^#{1,6}\s/u.test(line)) {
      break;
    }
    body.push(line);
  }
  return body.join("\n");
}

/**
 * 判断故事内核是否已从模板填写为正文：统计「字段：内容」形态的非表格行。
 * 模板基线（空字段、标题、占位表格、引用块抬头）计为 0；阈值取 3，防止单个字段误触发。
 */
function storyKernelFilled(content: string): boolean {
  let filled = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("|") || line.startsWith("#") || line.startsWith(">")) {
      continue;
    }
    const separator = line.search(/[：:]/);
    if (separator >= 0 && line.slice(separator + 1).trim().length > 0) {
      filled += 1;
    }
  }
  return filled >= 3;
}

export async function verifyProject({
  projectRoot,
  ide,
  step,
  strict
}: {
  projectRoot: string;
  ide: Ide;
  /**
   * Optional workflow pack name retained for caller signature compatibility; active pack
   * configuration is always resolved from `project.config.yaml`.
   */
  pack?: string;
  /**
   * Optional step filter 0-7: verify only what has been completed so far. Checks that require
   * artifacts from later steps (for example Step 3 keyframe mapping before Step 4 files exist)
   * are skipped, turning the command into a per-step gate.
   */
  step?: number;
  /**
   * When true, ignore registered deviations in deviations.yaml and report all matching issues.
   * Defaults to false: explicitly registered deviations are accepted and shown as accepted.
   */
  strict?: boolean;
}): Promise<VerificationResult> {
  const issues: VerificationIssue[] = [];
  const rootIssues = await projectRootIssues(projectRoot);
  if (rootIssues.length > 0) {
    return { ok: false, issues: rootIssues };
  }

  const { config, issues: configIssues } = await readProjectConfig(projectRoot);
  for (const issue of configIssues) {
    pushIssue(issues, issue);
  }
  if (config) {
    if (!config.platforms?.image?.default) {
      pushIssue(issues, {
        code: "missing-image-default-platform",
        message: "Missing image default platform",
        path: "project.config.yaml"
      });
    }
    if (!config.platforms?.video?.default) {
      pushIssue(issues, {
        code: "missing-video-default-platform",
        message: "Missing video default platform",
        path: "project.config.yaml"
      });
    }
  }
  const keyframeMode = effectiveKeyframeMode(config);
  const profile = effectiveWorkflowProfile(config);
  const maxShotSeconds = effectiveMaxShotSeconds(config);
  const singleFileShot = effectiveSingleFileShot(config);

  await verifyNestedProjects(projectRoot, issues);
  const warnings: VerificationIssue[] = [];
  if (step === undefined || step >= 0) {
    if (config && researchStepEnabled(config)) {
      await verifyStep0(projectRoot, issues, { agileProfile: profile === "agile" });
    }
  }
  if (step === undefined || step >= 1) {
    await verifyStep1DecisionLog(projectRoot, warnings);
  }
  if (step === undefined || step >= 2) {
    await verifyStep2ReferenceAssets(projectRoot, issues);
  }
  const contentMode = await resolveContentMode(projectRoot);
  const contentTreeMode = contentMode.mode === "content-tree";
  const shotGraph = step === undefined || step >= 3 ? await buildShotGraph(projectRoot) : { groups: [], shots: [], files: [], ungroupedShotFiles: [], duplicateShotFiles: [], groupMismatches: [] };
  const hasStep4Files = shotGraph.files.some((file) => file.step === 4);
  const checkStep4 = (step === undefined || step >= 4) && (keyframeMode !== "skip" || hasStep4Files);
  if (step === undefined || step >= 3) {
    const requireKeyframes = checkStep4;
    verifyShotGraphContract(shotGraph, issues, requireKeyframes, contentTreeMode, keyframeMode, step);
    await verifyContentTree(projectRoot, shotGraph, issues, singleFileShot, step);
    await verifyStep2DeclaredAssetUsage(projectRoot, shotGraph, issues, step);
  }
  if (checkStep4) {
    await verifyStep4(shotGraph, issues, {
      keyframeMode,
      imagePlatform: config?.platforms.image.default
    });
    if (config?.platforms.image.default) {
      await verifyStep4PlatformExecutionSettings(shotGraph, config.platforms.image.default, issues, keyframeMode);
    }
    await verifyStep3Step4Traceability(projectRoot, shotGraph, issues, contentTreeMode, keyframeMode);
  }
  if (step === undefined || step >= 5) {
    if (keyframeMode !== "skip" || hasStep4Files) {
      await verifyStep4Step5ReferenceAssets(shotGraph, issues);
    }
    await verifyStep5NegativeConstraints(shotGraph, issues);
    if (config?.platforms.video.default) {
      const overrides = await readShotOverridesForAssemble(projectRoot);
      await verifyStep5PlatformExecutionSettings(
        shotGraph,
        config.platforms.video.default,
        issues,
        config.platforms.video.model,
        maxShotSeconds,
        overrides
      );
    }
  }
  if (step === undefined || step >= 6) {
    await verifyStep6(projectRoot, issues);
  }
  if (step === undefined || step >= 7) {
    await verifyStep7(projectRoot, issues);
  }
  const lintResult = await lintProjectPrompts({ projectRoot, config, step });
  for (const lintIssue of lintResult.issues) {
    pushIssue(issues, lintIssue);
  }
  warnings.push(...lintResult.warnings);
  await verifyResearchSensitiveAuthMaterial(projectRoot, issues);
  await verifyRelativeMarkdownLinks(projectRoot, issues);
  await verifyRelativeMarkdownLinkTargets(projectRoot, issues, step);
  await verifyIdeRuntime(projectRoot, ide, issues);
  await verifySharedAgentWorkspace(projectRoot, ide, issues);
  await verifyMediaRecords(projectRoot, issues);

  const { mode, deviations, shots, issues: deviationIssues } = await readDeviations(projectRoot);
  for (const issue of deviationIssues) {
    pushIssue(issues, issue);
  }
  const shotByPath = new Map<string, string>();
  for (const file of shotGraph.files) {
    if (file.shotId) {
      shotByPath.set(normalizeProjectRelPath(file.relPath), file.shotId);
    }
  }
  const { issues: finalIssues, acceptedDeviations } = applyAcceptedDeviations(
    issues,
    deviations,
    strict ?? false,
    mode,
    shots,
    shotByPath
  );
  const normalizedWarnings = warnings.map(normalizeIssuePath);
  return {
    ok: finalIssues.length === 0,
    issues: finalIssues,
    ...(normalizedWarnings.length > 0 ? { warnings: normalizedWarnings } : {}),
    ...(acceptedDeviations.length > 0 ? { acceptedDeviations } : {})
  };
}
