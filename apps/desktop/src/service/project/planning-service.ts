import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { SCRIPT_FILE, STEP_DIR_BY_NUMBER, STORY_KERNEL_FILE } from "cranefilm/lib/constants";

const PLANNING_SCRIPT_REL = `${STEP_DIR_BY_NUMBER[1]}/${SCRIPT_FILE}`;
const PLANNING_KERNEL_REL = `${STEP_DIR_BY_NUMBER[1]}/${STORY_KERNEL_FILE}`;
const RESEARCH_DIR = STEP_DIR_BY_NUMBER[0];

import { resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { buildContentTree } from "cranefilm/lib/content-tree";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { applyCascadeImpactUnlocked } from "./cascade-engine.js";
import { sha256Of } from "./diff-engine.js";
import { updateProjectConfig } from "./project-config-service.js";
import { isFormalDocumentPath } from "./project-documents.js";
import type { ProjectSnapshot } from "./read-model.js";
import { scanStep2SettingsCatalog } from "./setting-rename.js";
import { readStoryboardReview } from "./storyboard-review.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u, "摘要指纹必须是 64 位小写十六进制字符。");

export const storyCoreFieldsSchema = z.object({
  projectName: z.string().max(200).optional(),
  projectType: z.string().max(200).optional(),
  targetDuration: z.string().max(120).optional(),
  outputSpec: z.string().max(120).optional(),
  logline: z.string().max(2000).optional(),
  coreTheme: z.string().max(2000).optional(),
  coreConflict: z.string().max(2000).optional(),
  protagonistGoal: z.string().max(2000).optional(),
  mainObstacle: z.string().max(2000).optional(),
  endingIntent: z.string().max(2000).optional(),
  stateCurve: z.string().max(2000).optional(),
  artDirection: z.string().max(2000).optional(),
  visualConstraints: z.string().max(2000).optional(),
  cameraLanguage: z.string().max(2000).optional(),
  colorConstraints: z.string().max(2000).optional(),
  avoidProblems: z.string().max(2000).optional(),
  anchorBegin: z.string().max(2000).optional(),
  anchorDevelop: z.string().max(2000).optional(),
  anchorClimax: z.string().max(2000).optional(),
  anchorEnding: z.string().max(2000).optional(),
}).strict();

export type StoryCoreFieldsPatch = z.infer<typeof storyCoreFieldsSchema>;

export const scriptSceneEditSchema = z.object({
  headingLine: z.number().int().min(1),
  nextHeading: z.string().trim().min(1).max(240).optional(),
  nextBody: z.string().max(160_000),
}).strict();

export const scriptHeaderEditSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  workType: z.string().max(200).optional(),
  logline: z.string().max(2000).optional(),
}).strict();

export const planningSaveInputSchema = z.object({
  relPath: z.string().min(1).max(400),
  baseSha256: digest,
  baseContent: z.string().max(400_000).optional(),
  content: z.string().max(400_000).optional(),
  storyCore: storyCoreFieldsSchema.optional(),
  sceneEdit: scriptSceneEditSchema.optional(),
  scriptHeader: scriptHeaderEditSchema.optional(),
}).strict();

export type PlanningSaveInput = z.infer<typeof planningSaveInputSchema>;

export const planningResolveConflictInputSchema = z.object({
  relPath: z.string().min(1).max(400),
  strategy: z.enum(["keep-disk", "overwrite", "merge"]),
  expectedDiskSha256: digest,
  content: z.string().max(400_000).optional(),
}).strict();

export type PlanningResolveConflictInput = z.infer<typeof planningResolveConflictInputSchema>;

export const planningCreateInputSchema = z.object({
  kind: z.enum(["script", "outline", "research", "scene", "other"]),
  title: z.string().trim().min(1).max(160),
  relPath: z.string().trim().min(1).max(400).optional(),
  setting: z.string().trim().max(120).optional(),
  timeOfDay: z.string().trim().max(80).optional(),
  summary: z.string().max(4000).optional(),
}).strict();

export type PlanningCreateInput = z.infer<typeof planningCreateInputSchema>;

export const planningResearchToggleInputSchema = z.object({
  enabled: z.boolean(),
}).strict();

export const planningImpactInputSchema = z.object({
  relPath: z.string().min(1).max(400),
  sceneNumber: z.number().int().min(1).optional(),
  sceneTitle: z.string().max(240).optional(),
  sceneLineRange: z.object({
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
  }).strict().optional(),
  candidateContent: z.string().max(400_000).optional(),
  storyCore: storyCoreFieldsSchema.optional(),
  sceneEdit: scriptSceneEditSchema.optional(),
  scriptHeader: scriptHeaderEditSchema.optional(),
}).strict();

export type PlanningImpactInput = z.infer<typeof planningImpactInputSchema>;

export class PlanningServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PlanningServiceError";
  }
}

export interface PlanningSaveSavedResult {
  status: "saved";
  relPath: string;
  sha256: string;
  content: string;
  snapshotRelPath: string;
}

export interface PlanningSaveConflictResult {
  status: "conflict";
  relPath: string;
  baseSha256: string;
  diskSha256: string;
  baseContent: string | null;
  diskContent: string;
  incomingContent: string;
}

export type PlanningSaveResult = PlanningSaveSavedResult | PlanningSaveConflictResult;

export interface PlanningResolveConflictResult {
  status: "resolved";
  strategy: "keep-disk" | "overwrite" | "merge";
  relPath: string;
  sha256: string;
  content: string;
  snapshotRelPath: string | null;
}

export interface PlanningCreateResult {
  kind: PlanningCreateInput["kind"];
  relPath: string;
  title: string;
  sha256: string;
  content: string;
  sceneNumber?: number;
  snapshotRelPath: string | null;
}

export interface PlanningImpactSceneItem {
  sceneNumber: number;
  title: string;
  reason: string;
}

export interface PlanningImpactShotItem {
  sceneName: string;
  groupName: string;
  shotName: string;
  summaryRelPath: string;
  reason: string;
}

export interface PlanningImpactSettingItem {
  name: string;
  categoryLabel: string;
  reason: string;
}

export interface PlanningImpactResult {
  relPath: string;
  checkedAt: string;
  summary: string;
  affectedScenes: PlanningImpactSceneItem[];
  affectedShots: PlanningImpactShotItem[];
  affectedSettings: PlanningImpactSettingItem[];
}

const DISALLOWED_STEP_PREFIXES = [
  ".cranefilm/",
  "工作记录/",
  "素材记录/",
  `${STEP_DIR_BY_NUMBER[2]}/`,
  `${STEP_DIR_BY_NUMBER[3]}/`,
  `${STEP_DIR_BY_NUMBER[4]}/`,
  `${STEP_DIR_BY_NUMBER[5]}/`,
  `${STEP_DIR_BY_NUMBER[6]}/`,
  `${STEP_DIR_BY_NUMBER[7]}/`,
  "outputs/",
  "logs/",
  "node_modules/",
  "_views/",
  "dist/",
  "tmp/",
  "temp/",
] as const;

const STORY_CORE_FIELD_DEFS: ReadonlyArray<{
  key: keyof StoryCoreFieldsPatch;
  heading: string;
  label: string;
}> = [
  { key: "projectName", heading: "## 一、项目基础", label: "项目名称" },
  { key: "projectType", heading: "## 一、项目基础", label: "项目类型" },
  { key: "targetDuration", heading: "## 一、项目基础", label: "目标时长" },
  { key: "outputSpec", heading: "## 一、项目基础", label: "输出规格" },
  { key: "logline", heading: "## 一、项目基础", label: "一句话梗概" },
  { key: "coreTheme", heading: "## 二、叙事基线", label: "核心主题" },
  { key: "coreConflict", heading: "## 二、叙事基线", label: "核心冲突" },
  { key: "protagonistGoal", heading: "## 二、叙事基线", label: "主角目标" },
  { key: "mainObstacle", heading: "## 二、叙事基线", label: "主要阻碍" },
  { key: "endingIntent", heading: "## 二、叙事基线", label: "结尾意图" },
  { key: "stateCurve", heading: "## 二、叙事基线", label: "状态变化曲线" },
  { key: "artDirection", heading: "## 三、视觉工程基线", label: "美术方向" },
  { key: "visualConstraints", heading: "## 三、视觉工程基线", label: "视觉约束策略" },
  { key: "cameraLanguage", heading: "## 三、视觉工程基线", label: "镜头语言" },
  { key: "colorConstraints", heading: "## 三、视觉工程基线", label: "色彩约束" },
  { key: "avoidProblems", heading: "## 三、视觉工程基线", label: "必须避免的问题" },
  { key: "anchorBegin", heading: "## 五、结构锚点", label: "开端" },
  { key: "anchorDevelop", heading: "## 五、结构锚点", label: "发展" },
  { key: "anchorClimax", heading: "## 五、结构锚点", label: "高潮" },
  { key: "anchorEnding", heading: "## 五、结构锚点", label: "结局" },
];

const DEFAULT_STORY_CORE_TEMPLATE = `# 故事内核

## 一、项目基础

- 项目名称：
- 项目类型：
- 目标时长：
- 输出规格：
- 一句话梗概：

## 二、叙事基线

- 核心主题：
- 核心冲突：
- 主角目标：
- 主要阻碍：
- 结尾意图：
- 状态变化曲线：

## 三、视觉工程基线

- 美术方向：
- 视觉约束策略：
- 镜头语言：
- 色彩约束：
- 必须避免的问题：

## 五、结构锚点

- 开端：
- 发展：
- 高潮：
- 结局：
`;

function normalizePlanningRelPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/gu, "/");
  if (!isFormalDocumentPath(trimmed)) {
    throw new PlanningServiceError("planning-invalid-path", "只能写入项目内的正式 Markdown（.md）策划文档。");
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    throw new PlanningServiceError("planning-invalid-path", "文档路径不能超出项目目录边界。");
  }
  const lowerNormalized = normalized.toLowerCase();
  for (const prefix of DISALLOWED_STEP_PREFIXES) {
    if (lowerNormalized.startsWith(prefix.toLowerCase())) {
      throw new PlanningServiceError("planning-protected-path", `策划保存仅允许修改研究、策划或补充材料，不能直接改写「${prefix.replace(/\/$/u, "")}」。`);
    }
  }
  return normalized;
}

async function resolveSafePlanningAbsPath(projectRoot: string, relPath: string): Promise<string> {
  const normalized = normalizePlanningRelPath(relPath);
  const rootAbs = await realpath(path.resolve(projectRoot));
  const candidateAbs = path.resolve(rootAbs, normalized);
  const relFromRoot = path.relative(rootAbs, candidateAbs);
  if (relFromRoot.length === 0 || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new PlanningServiceError("planning-invalid-path", "文档目标路径超出项目目录。");
  }
  const parts = normalized.split("/");
  let cursor = rootAbs;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        throw new PlanningServiceError("planning-symlink-blocked", "安全限制：目标路径包含符号链接，已禁止写入。");
      }
      if (i === parts.length - 1 && info.isDirectory()) {
        throw new PlanningServiceError("planning-invalid-path", "目标路径是文件夹而非文档。");
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw error;
    }
  }
  return candidateAbs;
}

async function readOptionalText(absPath: string): Promise<string | null> {
  try {
    return await readFile(absPath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function writePlanningSnapshot(
  projectRoot: string,
  payload: {
    action: string;
    relPath: string;
    beforeSha256: string | null;
    afterSha256: string;
    contentBefore: string | null;
  },
): Promise<string> {
  const root = path.resolve(projectRoot);
  const snapshotId = `planning-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const snapshotAbs = resolveAvwSafePath(root, SNAPSHOTS_DIR_NAME, "planning", `${snapshotId}.json`);
  const snapshotRelPath = path.relative(root, snapshotAbs).replace(/\\/gu, "/");
  await mkdir(path.dirname(snapshotAbs), { recursive: true });
  await atomicWriteFile(
    snapshotAbs,
    `${JSON.stringify({
      schemaVersion: 1,
      snapshotId,
      createdAt: new Date().toISOString(),
      ...payload,
    }, null, 2)}\n`,
    { allowedRoot: root },
  );
  return snapshotRelPath;
}

const WINDOWS_RESERVED_DOC_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

function sanitizeDocStem(title: string): string {
  const stem = title
    .trim()
    .replace(/[\\/:*?"<>|]/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/\.md$/iu, "")
    .replace(/[. ]+$/u, "")
    .trim();
  if (stem.length === 0 || stem === "." || stem === "..") {
    throw new PlanningServiceError("planning-invalid-name", "请填写有效的新建材料名称。");
  }
  const baseName = stem.split(".")[0]!.trimEnd().toUpperCase();
  if (WINDOWS_RESERVED_DOC_NAMES.has(baseName)) {
    throw new PlanningServiceError("planning-invalid-name", `材料名称不能使用系统保留名称：${baseName}。`);
  }
  return stem;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function patchStoryCoreMarkdown(raw: string, patch: StoryCoreFieldsPatch): string {
  const base = raw.trim().length > 0 ? raw : DEFAULT_STORY_CORE_TEMPLATE;
  const eol = base.includes("\r\n") ? "\r\n" : "\n";
  let lines = base.replace(/\r\n/gu, "\n").split("\n");

  for (const def of STORY_CORE_FIELD_DEFS) {
    const nextValue = patch[def.key];
    if (nextValue === undefined) continue;
    const cleanValue = nextValue.replace(/\r?\n/gu, " ").trim();
    const bulletRegex = new RegExp(`^(\\s*[-*]\\s+${escapeRegExp(def.label)}\\s*[：:])(.*)$`, "u");
    const existingIdx = lines.findIndex((line) => bulletRegex.test(line));
    if (existingIdx >= 0) {
      const m = lines[existingIdx]!.match(bulletRegex);
      lines[existingIdx] = `${m![1]}${cleanValue.length > 0 ? cleanValue : ""}`;
      continue;
    }

    const headingSuffix = def.heading.replace(/^##\s*[一二三四五六七八九十]+、/u, "");
    const sectionIdx = lines.findIndex((line) => {
      const trimmed = line.trim();
      return trimmed === def.heading || (trimmed.startsWith("## ") && trimmed.includes(headingSuffix));
    });
    const newLine = `- ${def.label}：${cleanValue}`;
    if (sectionIdx >= 0) {
      let insertAt = sectionIdx + 1;
      while (insertAt < lines.length && !lines[insertAt]!.trim().startsWith("#")) {
        insertAt += 1;
      }
      while (insertAt > sectionIdx + 1 && lines[insertAt - 1]!.trim() === "") {
        insertAt -= 1;
      }
      lines.splice(insertAt, 0, newLine);
    } else {
      if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") lines.push("");
      lines.push(def.heading, "", newLine);
    }
  }

  return `${lines.join("\n").replace(/\n+$/u, "")}\n`.replace(/\n/gu, eol);
}

function stripInlineHeadingFormat(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/`([^`]*)`/gu, "$1")
    .trim();
}

function isScriptSceneHeadingLine(line: string): boolean {
  const m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/u);
  if (!m) return false;
  const text = stripInlineHeadingFormat(m[2]!);
  return /^第\s*[零〇一二三四五六七八九十百\d]+\s*场/u.test(text)
    || /^场景\s*[零〇一二三四五六七八九十百\d]+/u.test(text);
}

function extractSceneHeadingPrefix(rawLine: string): { hashes: string; prefix: string; title: string } {
  const m = rawLine.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/u);
  const hashes = m?.[1] ?? "##";
  const body = stripInlineHeadingFormat(m?.[2] ?? "");
  const prefixMatch = body.match(/^((?:第\s*[零〇一二三四五六七八九十百\d]+\s*场|场景\s*[零〇一二三四五六七八九十百\d]+\s*[场次]?)(?:\s*[:：])?)\s*(.*)$/u);
  if (prefixMatch) {
    return {
      hashes,
      prefix: prefixMatch[1]!.trim(),
      title: prefixMatch[2]!.trim(),
    };
  }
  return { hashes, prefix: "", title: body };
}

function patchScriptSceneMarkdown(
  raw: string,
  edit: z.infer<typeof scriptSceneEditSchema>,
): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.replace(/\r\n/gu, "\n").split("\n");
  const startIdx = edit.headingLine - 1;
  if (startIdx < 0 || startIdx >= lines.length) {
    throw new PlanningServiceError("planning-scene-not-found", `第 ${edit.headingLine} 行找不到对应的剧本场次标题。`);
  }
  const targetHeading = lines[startIdx]!;
  if (!isScriptSceneHeadingLine(targetHeading)) {
    throw new PlanningServiceError("planning-scene-not-found", "目标行不是有效场次标题，请先刷新文档再编辑。");
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (isScriptSceneHeadingLine(lines[i]!)) {
      endIdx = i;
      break;
    }
  }

  let nextHeadingLine = targetHeading;
  if (edit.nextHeading !== undefined) {
    const orig = extractSceneHeadingPrefix(targetHeading);
    const stripped = edit.nextHeading.replace(/^#{1,6}\s*/u, "").trim();
    if (stripped.length === 0) {
      throw new PlanningServiceError("planning-invalid-input", "场次标题不能为空。");
    }
    const candidateLine = `${orig.hashes} ${stripped}`;
    if (isScriptSceneHeadingLine(candidateLine)) {
      nextHeadingLine = candidateLine;
    } else if (orig.prefix.length > 0) {
      const separator = orig.prefix.endsWith("：") || orig.prefix.endsWith(":") ? "" : " ";
      nextHeadingLine = `${orig.hashes} ${orig.prefix}${separator}${stripped}`;
    } else {
      throw new PlanningServiceError("planning-invalid-input", "场次标题必须保留「第 N 场」或「场景X」编号前缀。");
    }
  }
  const bodyLines = edit.nextBody.replace(/\r\n/gu, "\n").replace(/^\n+/u, "").replace(/\n+$/u, "").split("\n");
  const replacement = bodyLines.length === 1 && bodyLines[0] === ""
    ? [nextHeadingLine, ""]
    : [nextHeadingLine, "", ...bodyLines, ""];

  lines.splice(startIdx, endIdx - startIdx, ...replacement);
  return `${lines.join("\n").replace(/\n+$/u, "")}\n`.replace(/\n/gu, eol);
}

function patchScriptHeaderMarkdown(
  raw: string,
  header: z.infer<typeof scriptHeaderEditSchema>,
): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.replace(/\r\n/gu, "\n").split("\n");
  const headerBound = (): number => {
    const idx = lines.findIndex((line) => isScriptSceneHeadingLine(line) || /^##\s+(?:主要人物|剧本)\s*$/u.test(line.trim()));
    return idx >= 0 ? idx : lines.length;
  };

  if (header.title !== undefined) {
    const bound = headerBound();
    const h1Idx = lines.slice(0, bound).findIndex((line) => /^#\s+/u.test(line));
    const nextTitle = `# ${header.title.replace(/^#+\s*/u, "").trim()}`;
    if (h1Idx >= 0) {
      lines[h1Idx] = nextTitle;
    } else {
      lines.unshift(nextTitle, "");
    }
  }

  const upsertHeaderSection = (
    sectionName: "类型" | "一句话故事",
    legacyLabels: readonly string[],
    value: string | undefined,
    afterSection?: string,
  ): void => {
    if (value === undefined) return;
    const clean = value.replace(/\r?\n/gu, " ").trim();
    // 先清理头部区域里的旧版列表写法，统一成 parseScriptDocument 识别的标准 ## 小节格式
    for (let i = Math.min(headerBound(), lines.length) - 1; i >= 0; i -= 1) {
      const legacyRe = new RegExp(`^\\s*[-*]\\s+(?:${legacyLabels.map(escapeRegExp).join("|")})\\s*[：:]`, "u");
      if (legacyRe.test(lines[i]!)) {
        lines.splice(i, 1);
      }
    }

    const bound = headerBound();
    const secRe = new RegExp(`^##\\s+${escapeRegExp(sectionName)}\\s*$`, "u");
    const secIdx = lines.slice(0, bound).findIndex((line) => secRe.test(line.trim()));
    if (secIdx >= 0) {
      let secEnd = bound;
      for (let i = secIdx + 1; i < bound; i += 1) {
        if (/^#{1,6}\s+/u.test(lines[i]!.trim())) {
          secEnd = i;
          break;
        }
      }
      const nextBody = clean.length > 0 ? ["", clean, ""] : [""];
      lines.splice(secIdx + 1, secEnd - (secIdx + 1), ...nextBody);
      return;
    }

    let insertAt = 0;
    if (afterSection !== undefined) {
      const prevIdx = lines.slice(0, bound).findIndex((line) => new RegExp(`^##\\s+${escapeRegExp(afterSection)}\\s*$`, "u").test(line.trim()));
      if (prevIdx >= 0) {
        insertAt = bound;
        for (let i = prevIdx + 1; i < bound; i += 1) {
          if (/^#{1,6}\s+/u.test(lines[i]!.trim())) {
            insertAt = i;
            break;
          }
        }
      } else {
        const h1Idx = lines.slice(0, bound).findIndex((line) => /^#\s+/u.test(line));
        insertAt = h1Idx >= 0 ? h1Idx + 1 : 0;
      }
    } else {
      const h1Idx = lines.slice(0, bound).findIndex((line) => /^#\s+/u.test(line));
      insertAt = h1Idx >= 0 ? h1Idx + 1 : 0;
    }

    const block = clean.length > 0 ? ["", `## ${sectionName}`, "", clean, ""] : ["", `## ${sectionName}`, ""];
    lines.splice(insertAt, 0, ...block);
  };

  upsertHeaderSection("类型", ["作品类型", "项目类型", "类型"], header.workType);
  upsertHeaderSection("一句话故事", ["一句话梗概", "一句话故事"], header.logline, "类型");
  return `${lines.join("\n").replace(/\n{3,}/gu, "\n\n").replace(/\n+$/u, "")}\n`.replace(/\n/gu, eol);
}

function buildNextPlanningContent(
  input: PlanningSaveInput,
  seedContent: string,
): string {
  let next = seedContent;
  if (input.content !== undefined) {
    next = input.content;
  } else {
    if (input.storyCore !== undefined) {
      next = patchStoryCoreMarkdown(next, input.storyCore);
    }
    if (input.scriptHeader !== undefined) {
      next = patchScriptHeaderMarkdown(next, input.scriptHeader);
    }
    if (input.sceneEdit !== undefined) {
      next = patchScriptSceneMarkdown(next, input.sceneEdit);
    }
  }
  return next;
}

export async function savePlanningDocument(
  projectRoot: string,
  rawInput: unknown,
): Promise<PlanningSaveResult> {
  const parsed = planningSaveInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new PlanningServiceError("planning-invalid-input", `保存参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
  }
  const input = parsed.data;
  if (
    input.content === undefined
    && input.storyCore === undefined
    && input.sceneEdit === undefined
    && input.scriptHeader === undefined
  ) {
    throw new PlanningServiceError("planning-invalid-input", "保存请求必须包含正文或结构化改动字段。");
  }

  const root = path.resolve(projectRoot);
  return withProjectWriteLock(root, async () => {
    const normalizedRel = normalizePlanningRelPath(input.relPath);
    const absPath = await resolveSafePlanningAbsPath(root, normalizedRel);
    const diskRaw = await readOptionalText(absPath);
    if (diskRaw === null) {
      throw new PlanningServiceError("planning-document-missing", `找不到策划文档 ${normalizedRel}，请先新建或刷新列表。`);
    }
    const diskSha256 = sha256Of(diskRaw);
    if (diskSha256 !== input.baseSha256) {
      const seedForIncoming = input.baseContent ?? diskRaw;
      const incomingContent = buildNextPlanningContent(input, seedForIncoming);
      return {
        status: "conflict",
        relPath: normalizedRel,
        baseSha256: input.baseSha256,
        diskSha256,
        baseContent: input.baseContent ?? null,
        diskContent: diskRaw,
        incomingContent,
      };
    }

    const nextContent = buildNextPlanningContent(input, diskRaw);
    const nextSha256 = sha256Of(nextContent);
    const rootReal = await realpath(root);
    const snapshotRelPath = await writePlanningSnapshot(rootReal, {
      action: "save",
      relPath: normalizedRel,
      beforeSha256: diskSha256,
      afterSha256: nextSha256,
      contentBefore: diskRaw,
    });
    await mkdir(path.dirname(absPath), { recursive: true });
    await atomicWriteFile(absPath, nextContent, { allowedRoot: rootReal });
    await syncBaselineAfterDesktopWrite(root, [normalizedRel]);
    if (normalizedRel.startsWith(`${STEP_DIR_BY_NUMBER[1]}/`)) {
      const tree = await buildContentTree(root).catch(() => null);
      const allShotIds = tree?.shots.map((s) => s.shotId) ?? [];
      if (allShotIds.length > 0) {
        await applyCascadeImpactUnlocked(root, {
          changeKind: "global-script-rebuild",
          allShotIds,
          scope: "all",
          reason: `第 1 步策划文档 ${path.posix.basename(normalizedRel)} 已保存变更`,
        });
      }
    }
    return {
      status: "saved",
      relPath: normalizedRel,
      sha256: nextSha256,
      content: nextContent,
      snapshotRelPath,
    };
  });
}

export async function resolvePlanningConflict(
  projectRoot: string,
  rawInput: unknown,
): Promise<PlanningResolveConflictResult> {
  const parsed = planningResolveConflictInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new PlanningServiceError("planning-invalid-input", `冲突处理参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
  }
  const input = parsed.data;
  if ((input.strategy === "overwrite" || input.strategy === "merge") && input.content === undefined) {
    throw new PlanningServiceError("planning-invalid-input", "覆盖或合并保存时必须提交目标文档内容。");
  }

  const root = path.resolve(projectRoot);
  return withProjectWriteLock(root, async () => {
    const normalizedRel = normalizePlanningRelPath(input.relPath);
    const absPath = await resolveSafePlanningAbsPath(root, normalizedRel);
    const diskRaw = await readOptionalText(absPath);
    if (diskRaw === null) {
      throw new PlanningServiceError("planning-document-missing", `找不到策划文档 ${normalizedRel}。`);
    }
    const diskSha256 = sha256Of(diskRaw);
    if (diskSha256 !== input.expectedDiskSha256) {
      throw new PlanningServiceError("planning-conflict-changed", "磁盘文件又出现了新修改，请重新比对三方版本。");
    }

    if (input.strategy === "keep-disk") {
      return {
        status: "resolved",
        strategy: "keep-disk",
        relPath: normalizedRel,
        sha256: diskSha256,
        content: diskRaw,
        snapshotRelPath: null,
      };
    }

    const nextContent = input.content!;
    const nextSha256 = sha256Of(nextContent);
    const rootReal = await realpath(root);
    const snapshotRelPath = await writePlanningSnapshot(rootReal, {
      action: `conflict-${input.strategy}`,
      relPath: normalizedRel,
      beforeSha256: diskSha256,
      afterSha256: nextSha256,
      contentBefore: diskRaw,
    });
    await atomicWriteFile(absPath, nextContent, { allowedRoot: rootReal });
    await syncBaselineAfterDesktopWrite(root, [normalizedRel]);
    if (normalizedRel.startsWith(`${STEP_DIR_BY_NUMBER[1]}/`)) {
      const tree = await buildContentTree(root).catch(() => null);
      const allShotIds = tree?.shots.map((s) => s.shotId) ?? [];
      if (allShotIds.length > 0) {
        await applyCascadeImpactUnlocked(root, {
          changeKind: "global-script-rebuild",
          allShotIds,
          scope: "all",
          reason: `第 1 步策划文档 ${path.posix.basename(normalizedRel)} 已合并保存`,
        });
      }
    }
    return {
      status: "resolved",
      strategy: input.strategy,
      relPath: normalizedRel,
      sha256: nextSha256,
      content: nextContent,
      snapshotRelPath,
    };
  });
}

function listScriptSceneNumbers(content: string): number[] {
  const numbers: number[] = [];
  for (const line of content.replace(/\r\n/gu, "\n").split("\n")) {
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/u);
    if (!headingMatch) continue;
    const stripped = stripInlineHeadingFormat(headingMatch[1]!);
    const m = stripped.match(/^(?:第\s*(\d+)\s*场|场景\s*(\d+))/u);
    if (m) {
      const n = Number(m[1] ?? m[2]);
      if (Number.isFinite(n)) numbers.push(n);
    }
  }
  return numbers;
}

export async function createPlanningItem(
  projectRoot: string,
  rawInput: unknown,
): Promise<PlanningCreateResult> {
  const parsed = planningCreateInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new PlanningServiceError("planning-invalid-input", `新建策划材料参数不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
  }
  const input = parsed.data;
  const root = path.resolve(projectRoot);

  return withProjectWriteLock(root, async () => {
    if (input.kind === "scene") {
      const scriptRel = PLANNING_SCRIPT_REL;
      const absPath = await resolveSafePlanningAbsPath(root, scriptRel);
      const existing = await readOptionalText(absPath);
      const baseText = existing ?? `# ${sanitizeDocStem(input.title)}\n`;
      const sceneCount = baseText
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .filter((line) => isScriptSceneHeadingLine(line)).length;
      const maxNum = listScriptSceneNumbers(baseText).reduce((acc, n) => Math.max(acc, n), 0);
      const nextNum = Math.max(sceneCount + 1, maxNum + 1);
      const metaParts = [input.setting?.trim(), input.timeOfDay?.trim()].filter((v): v is string => Boolean(v && v.length > 0));
      const cleanTitle = input.title.trim();
      const heading = `## 第 ${nextNum} 场 ${cleanTitle}`;
      const bodyParts: string[] = [heading, ""];
      if (metaParts.length > 0) bodyParts.push(`- 场次信息：${metaParts.join(" · ")}`, "");
      bodyParts.push(input.summary?.trim() || "请补充本场发生的具体剧情、人物动作与情绪推进。", "");
      const normalizedBase = baseText.replace(/\r\n/gu, "\n").replace(/\n+$/u, "");
      const nextContent = `${normalizedBase}\n\n${bodyParts.join("\n")}`.replace(/\n+$/u, "") + "\n";

      const rootReal = await realpath(root);
      const snapshotRelPath = existing !== null
        ? await writePlanningSnapshot(rootReal, {
            action: "create-scene",
            relPath: scriptRel,
            beforeSha256: sha256Of(existing),
            afterSha256: sha256Of(nextContent),
            contentBefore: existing,
          })
        : null;
      await mkdir(path.dirname(absPath), { recursive: true });
      await atomicWriteFile(absPath, nextContent, { allowedRoot: rootReal });
      await syncBaselineAfterDesktopWrite(root, [scriptRel]);
      const tree = await buildContentTree(root).catch(() => null);
      const allShotIds = tree?.shots.map((s) => s.shotId) ?? [];
      if (allShotIds.length > 0) {
        await applyCascadeImpactUnlocked(root, {
          changeKind: "global-script-rebuild",
          allShotIds,
          scope: "all",
          reason: `第 1 步剧本新场次「${cleanTitle}」已建立`,
        });
      }
      return {
        kind: "scene",
        relPath: scriptRel,
        title: cleanTitle,
        sha256: sha256Of(nextContent),
        content: nextContent,
        sceneNumber: nextNum,
        snapshotRelPath,
      };
    }

    const stem = sanitizeDocStem(input.title);
    let targetRel: string;
    if (input.relPath !== undefined) {
      targetRel = normalizePlanningRelPath(input.relPath);
    } else if (input.kind === "script") {
      targetRel = PLANNING_SCRIPT_REL;
    } else if (input.kind === "outline") {
      const kernelAbs = await resolveSafePlanningAbsPath(root, PLANNING_KERNEL_REL);
      const kernelExists = (await readOptionalText(kernelAbs)) !== null;
      targetRel = kernelExists ? `${STEP_DIR_BY_NUMBER[1]}/${stem}.md` : PLANNING_KERNEL_REL;
    } else if (input.kind === "research") {
      targetRel = `${RESEARCH_DIR}/${stem}.md`;
    } else {
      targetRel = `补充材料/${stem}.md`;
    }

    const absPath = await resolveSafePlanningAbsPath(root, targetRel);
    const existing = await readOptionalText(absPath);
    if (existing !== null) {
      throw new PlanningServiceError("planning-already-exists", `文件「${targetRel}」已存在，请换一个名称或直接打开编辑。`);
    }

    let content: string;
    if (input.kind === "script") {
      content = [
        `# ${input.title.trim()}`,
        "",
        "## 类型",
        "",
        "故事短片",
        "",
        "## 一句话故事",
        "",
        input.summary?.trim() || "写下这个故事的一句话主线。",
        "",
        "## 第 1 场 开篇",
        "",
        input.summary?.trim() || "请从这里写下第一场的开场剧情。",
        "",
      ].join("\n");
    } else if (input.kind === "outline" && targetRel === PLANNING_KERNEL_REL) {
      content = patchStoryCoreMarkdown(DEFAULT_STORY_CORE_TEMPLATE, {
        projectName: input.title.trim(),
        logline: input.summary?.trim() ?? "",
      });
    } else if (input.kind === "outline") {
      content = `# ${input.title.trim()}\n\n## 故事大纲\n\n${input.summary?.trim() || "写下主线剧情推进与核心转折。"}\n`;
    } else if (input.kind === "research") {
      content = `# ${input.title.trim()}\n\n## 研究要点\n\n${input.summary?.trim() || "记录调研来源（如 SRC-0001）、事实依据与创作改编边界。"}\n`;
    } else {
      content = `# ${input.title.trim()}\n\n${input.summary?.trim() || "记录补充参考与创作备注。"}\n`;
    }

    const rootReal = await realpath(root);
    await mkdir(path.dirname(absPath), { recursive: true });
    await atomicWriteFile(absPath, content, { allowedRoot: rootReal });
    await syncBaselineAfterDesktopWrite(root, [targetRel]);
    if (targetRel.startsWith(`${STEP_DIR_BY_NUMBER[1]}/`)) {
      const tree = await buildContentTree(root).catch(() => null);
      const allShotIds = tree?.shots.map((s) => s.shotId) ?? [];
      if (allShotIds.length > 0) {
        await applyCascadeImpactUnlocked(root, {
          changeKind: "global-script-rebuild",
          allShotIds,
          scope: "all",
          reason: `第 1 步新建策划材料 ${path.posix.basename(targetRel)}`,
        });
      }
    }
    return {
      kind: input.kind,
      relPath: targetRel,
      title: input.title.trim(),
      sha256: sha256Of(content),
      content,
      snapshotRelPath: null,
    };
  });
}

export async function togglePlanningResearch(
  projectRoot: string,
  rawInput: unknown,
): Promise<{ researchEnabled: boolean; config: Awaited<ReturnType<typeof updateProjectConfig>> }> {
  const parsed = planningResearchToggleInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new PlanningServiceError("planning-invalid-input", "研究阶段开关参数无效。");
  }
  const config = await updateProjectConfig(projectRoot, {
    researchStepEnabled: parsed.data.enabled,
  });
  return {
    researchEnabled: config.researchStepEnabled,
    config,
  };
}

function extractInlineTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const m of text.matchAll(/^([^：:\n]{1,14})[：:]/gmu)) {
    const role = m[1]!.trim();
    if (role.length >= 2 && !role.startsWith("#") && !role.startsWith("-")) terms.add(role);
  }
  return [...terms];
}

const SETTING_KIND_LABEL: Record<string, string> = {
  character: "人物",
  scene: "场景",
  state: "状态",
  angle: "角度",
  prop: "道具",
  style: "风格",
};

export async function analyzePlanningImpact(
  projectRoot: string,
  snapshot: ProjectSnapshot,
  rawInput: unknown,
): Promise<PlanningImpactResult> {
  const parsed = planningImpactInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new PlanningServiceError("planning-invalid-input", `影响分析参数无效：${parsed.error.issues.map((i) => i.message).join("；")}`);
  }
  const input = parsed.data;
  const root = path.resolve(projectRoot);
  const relPath = normalizePlanningRelPath(input.relPath);
  const absPath = await resolveSafePlanningAbsPath(root, relPath);
  const diskContent = (await readOptionalText(absPath)) ?? "";
  let docContent = input.candidateContent ?? diskContent;
  if (input.candidateContent === undefined && (input.storyCore !== undefined || input.sceneEdit !== undefined || input.scriptHeader !== undefined)) {
    docContent = buildNextPlanningContent(
      {
        relPath,
        baseSha256: sha256Of(diskContent),
        storyCore: input.storyCore,
        sceneEdit: input.sceneEdit,
        scriptHeader: input.scriptHeader,
      },
      diskContent,
    );
  }

  let analysisScopeText = docContent;
  if (input.sceneEdit !== undefined) {
    analysisScopeText = `${input.sceneEdit.nextHeading ?? ""}\n${input.sceneEdit.nextBody}`;
  } else if (input.scriptHeader !== undefined) {
    analysisScopeText = [
      input.scriptHeader.title ?? "",
      input.scriptHeader.workType ?? "",
      input.scriptHeader.logline ?? "",
    ]
      .filter((part) => part.trim().length > 0)
      .join("\n");
  } else if (input.sceneLineRange !== undefined) {
    const docLines = docContent.replace(/\r\n/gu, "\n").split("\n");
    const startIdx = Math.max(0, input.sceneLineRange.startLine - 1);
    let endIdx = Math.min(docLines.length, Math.max(startIdx + 1, input.sceneLineRange.endLine - 1));
    if (endIdx < docLines.length && !isScriptSceneHeadingLine(docLines[endIdx]!)) {
      endIdx = Math.min(docLines.length, input.sceneLineRange.endLine);
    }
    analysisScopeText = docLines.slice(startIdx, endIdx).join("\n");
  }

  const [step2Catalog, storyboardView, rawScriptText] = await Promise.all([
    scanStep2SettingsCatalog(root).catch(() => ({ documents: [], entities: [], byId: new Map() })),
    readStoryboardReview(root, snapshot).catch(() => null),
    readOptionalText(path.join(root, PLANNING_SCRIPT_REL)),
  ]);
  const scriptText = relPath === PLANNING_SCRIPT_REL ? (docContent || rawScriptText) : rawScriptText;

  const affectedScenes: PlanningImpactSceneItem[] = [];
  const seenSceneNumbers = new Set<number>();
  if (input.sceneNumber !== undefined && input.sceneTitle !== undefined) {
    seenSceneNumbers.add(input.sceneNumber);
    affectedScenes.push({
      sceneNumber: input.sceneNumber,
      title: input.sceneTitle,
      reason: "当前正在查看/编辑此场内容，修改将直接影响对应分镜与设定。",
    });
  }
  if (scriptText !== null) {
    const terms = extractInlineTerms(analysisScopeText);
    const sceneTerms = input.sceneTitle ? input.sceneTitle.split(/[\s,，]+/u).filter((t) => t.length >= 2) : [];
    const scriptLines = scriptText.replace(/\r\n/gu, "\n").split("\n");
    let sceneOrdinal = 0;
    for (let i = 0; i < scriptLines.length; i += 1) {
      const line = scriptLines[i]!;
      if (!isScriptSceneHeadingLine(line)) continue;
      sceneOrdinal += 1;
      if (seenSceneNumbers.has(sceneOrdinal)) continue;
      const title = line.replace(/^\s*#{2,3}\s*/u, "").trim();
      let endIdx = scriptLines.length;
      for (let j = i + 1; j < scriptLines.length; j += 1) {
        if (isScriptSceneHeadingLine(scriptLines[j]!)) {
          endIdx = j;
          break;
        }
      }
      const slice = scriptLines.slice(i, endIdx).join("\n");
      const matchedTerm = terms.find((term) => slice.includes(term));
      const matchedEntity = step2Catalog.entities.find((entity) => analysisScopeText.includes(entity.name) && slice.includes(entity.name));
      const matchedTitleWord = sceneTerms.find((word) => slice.includes(word));
      if (
        (input.sceneNumber === undefined && relPath === PLANNING_KERNEL_REL)
        || matchedTerm !== undefined
        || matchedEntity !== undefined
        || matchedTitleWord !== undefined
      ) {
        seenSceneNumbers.add(sceneOrdinal);
        affectedScenes.push({
          sceneNumber: sceneOrdinal,
          title,
          reason: matchedEntity !== undefined
            ? `关联同剧本场次提及人物/设定「${matchedEntity.name}」`
            : matchedTerm !== undefined
              ? `场内提及与当前材料相关的要素「${matchedTerm}」`
              : matchedTitleWord !== undefined
                ? `关联场次提及线索「${matchedTitleWord}」`
                : "故事内核调整建议同步核对该场叙事基线与衔接",
        });
      }
    }
  }

  const affectedSettings: PlanningImpactSettingItem[] = [];
  for (const entity of step2Catalog.entities) {
    const mentionedInTarget = analysisScopeText.includes(entity.name);
    const mentionedInScene = input.sceneTitle ? input.sceneTitle.includes(entity.name) : false;
    if (mentionedInTarget || mentionedInScene) {
      const categoryLabel = SETTING_KIND_LABEL[entity.category] ?? entity.category;
      affectedSettings.push({
        name: entity.name,
        categoryLabel,
        reason: `正文中出现第 2 步「${categoryLabel}」设定，改名或调整特征需复核设定一致。`,
      });
    }
  }

  const affectedShots: PlanningImpactShotItem[] = [];
  const sceneTitlePlain = input.sceneTitle?.trim() ?? "";
  if (storyboardView !== null) {
    const scopeDocLines = docContent.replace(/\r\n/gu, "\n").split("\n");
    const effectiveRangeEnd = input.sceneLineRange !== undefined
      ? (
          input.sceneLineRange.endLine > input.sceneLineRange.startLine
          && isScriptSceneHeadingLine(scopeDocLines[input.sceneLineRange.endLine - 1] ?? "")
            ? input.sceneLineRange.endLine - 1
            : input.sceneLineRange.endLine
        )
      : undefined;
    for (const scene of storyboardView.scenes) {
      for (const group of scene.groups) {
        for (const shot of group.shots) {
          const reasons: string[] = [];
          const ref = shot.script;
          if (ref !== null && ref.relPath === relPath) {
            if (input.sceneLineRange !== undefined && effectiveRangeEnd !== undefined && ref.range !== null) {
              const m = ref.range.match(/(\d+)\s*[-~—到]\s*(\d+)/u);
              if (m) {
                const from = Number(m[1]);
                const to = Number(m[2]);
                if (from <= effectiveRangeEnd && to >= input.sceneLineRange.startLine) {
                  reasons.push(`对应剧本行范围（${ref.range}）与当前场重合`);
                }
              } else {
                reasons.push("显式指向当前策划文档");
              }
            } else {
              reasons.push("显式指向当前策划文档");
            }
          }
          const bodyBlob = [shot.name, shot.introduction, ...shot.segments.map((s) => s.fields.action)].join("\n");
          if (sceneTitlePlain.length > 0 && bodyBlob.includes(sceneTitlePlain)) {
            reasons.push(`画面描述提及「${sceneTitlePlain}」`);
          } else {
            const matchedEntity = affectedSettings.find((item) => bodyBlob.includes(item.name));
            if (matchedEntity !== undefined) {
              reasons.push(`分镜使用关联设定「${matchedEntity.name}」`);
            }
          }
          if (reasons.length > 0) {
            affectedShots.push({
              sceneName: scene.name,
              groupName: group.name,
              shotName: shot.name,
              summaryRelPath: shot.summaryRelPath,
              reason: reasons.join("；"),
            });
          }
        }
      }
    }
  }

  const summaryParts: string[] = [];
  if (affectedScenes.length > 0) summaryParts.push(`波及 ${affectedScenes.length} 个场次`);
  if (affectedSettings.length > 0) summaryParts.push(`关联 ${affectedSettings.length} 项设定`);
  if (affectedShots.length > 0) summaryParts.push(`波及 ${affectedShots.length} 个下游镜头`);
  const summary = summaryParts.length > 0
    ? `静态影响检查完成：${summaryParts.join("，")}。建议保存后按清单核对下游描述与关键帧。`
    : "静态影响检查完成：暂未发现与下游分镜或设定的直接引用重叠，可放心保存。";

  return {
    relPath,
    checkedAt: new Date().toISOString(),
    summary,
    affectedScenes,
    affectedShots,
    affectedSettings,
  };
}
