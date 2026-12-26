import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import {
  CONTENT_BLOCK_NAMES,
  CONTENT_INDEX_FILE,
  CONTENT_ROOT_DIRECTORY,
  PLATFORM_DISPLAY_NAMES,
  SETTING_CATEGORY_DIRS,
  SETTING_CATEGORY_DIR_NAMES,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP_DIR_BY_NUMBER,
  TRANSITION_FRAMES_DIR,
  effectiveKeyframeMode
} from "./constants.js";
import {
  buildContentTree,
  getContentBlockBody,
  hashedBlockBody,
  labeledLine,
  parseContentBlocks,
  readBlockHash,
  renderAutoBlock,
  renderManualBlock,
  replaceContentBlockBody,
  resolveContentMode,
  sceneDirectoryName,
  shotCreativeDuration,
  shotGroupDirectoryName,
  stripBlockHash,
  shotSortKey,
  unwrapFencedBlock,
  type ContentTree,
  type ContentTreeGroup,
  type ContentTreeScene,
  type ContentTreeShot
} from "./content-tree.js";
import { assertNoSymlinkInsideRoot, buildAtomicTempFileName, isSameOrInsidePath } from "./fs-utils.js";
import { extractEdlEntries, renderJianyingEdlMarkdown, step6EdlRelPath } from "./jianying-edl.js";
import {
  extractCopyablePromptFromMarkdown,
  renderFencedCodeBlock,
  renderFencedCodeBlockLines,
  splitMarkdownTableRow,
  updateCodeFenceState
} from "./markdown-fence.js";
import { primaryMediaCandidate } from "./media-human-state.js";
import {
  deriveProcessMediaDirectory,
  describeMediaCandidateState,
  listMediaRecords,
  mediaIdentityCanonicalKey,
  mediaIdentityKey,
  mediaRecordsDirectory,
  mediaRecordGuideFileName,
  parseMediaFileName,
  resolveMediaFilePath,
  videoPurpose,
  type MediaRecord
} from "./media-records.js";
import { readProjectConfig } from "./project-config.js";
import {
  declaredReferenceAssetTokens,
  deduplicateReferenceAssetsWithBareEntityRefs,
  extractBoundReferenceAssetsWithEntityRefs,
  extractDeclaredTokenFileLinks,
  extractDeclaredTokenPendingNotes,
  extractReferenceAssets,
  stripEntityRefSyntax,
  unwrapInlineCodeAtTokens,
  type ReferenceAssetToken
} from "./reference-assets.js";
import {
  compareDeterministic,
  listStep2SettingDocuments,
  parseSettingDocument,
  type TopLevelSettingKind
} from "./setting-models.js";
import type {
  CanvasExecutionCard,
  ContentMode,
  KeyframeMode,
  MediaVariantEntry,
  Platform,
  ProjectConfig,
  ShotNegativeConstraints,
  VerificationIssue
} from "./types.js";
import { parseYaml } from "./yaml.js";

/* ------------------------------------------------------------------ *
 * 内容树整理：总表、场／组总览、镜头汇总、02 设定总表、04／05 发片提示词总单、06 剪映清单
 *
 * 约定：
 * - 自动区块内部第一行是哈希注释，用于判断「自动内容有没有被人手改过」；
 *   刷新时内容不一致默认不覆盖，需显式 force。
 * - 生成结果不含时间戳与随机量，同样输入重复整理结果逐字相同（幂等）。
 * ------------------------------------------------------------------ */

const BLOCK = CONTENT_BLOCK_NAMES;
const SELECTED_LABEL = "已选用";

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function padNumber(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function normalizeLf(value: string): string {
  const withoutBom = value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function stripTrailingNewlines(value: string): string {
  return normalizeLf(value).replace(/\n+$/u, "");
}

async function assertSafeInteriorProjectPath(
  projectRoot: string,
  targetPath: string,
  label: string
): Promise<string> {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rootStat = await fs.stat(resolvedRoot).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!rootStat || !rootStat.isDirectory()) {
    throw new CliUserError(`${label}所在根目录不是有效目录：${resolvedRoot}`);
  }
  const realRoot = await fs.realpath(resolvedRoot);
  let realTarget: string;
  if (isSameOrInsidePath(resolvedRoot, resolvedTarget)) {
    const rel = path.relative(resolvedRoot, resolvedTarget);
    realTarget = rel ? path.resolve(realRoot, rel) : realRoot;
  } else if (isSameOrInsidePath(realRoot, resolvedTarget)) {
    realTarget = resolvedTarget;
  } else {
    throw new CliUserError(`${label}超出允许根目录：${resolvedTarget}`);
  }
  await assertNoSymlinkInsideRoot(realRoot, realTarget, label);
  return realTarget;
}

async function atomicWriteUtf8WithRetry(projectRoot: string, targetPath: string, content: string): Promise<void> {
  const safeTarget = await assertSafeInteriorProjectPath(projectRoot, targetPath, "内容整理写入路径");
  const existingStat = await fsp.lstat(safeTarget).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new CliUserError(`内容整理拒绝写入符号链接或非普通文件：${targetPath}`);
  }
  const dir = path.dirname(safeTarget);
  await fs.ensureDir(dir);
  await assertSafeInteriorProjectPath(projectRoot, targetPath, "内容整理写入路径");
  const buf = Buffer.from(content, "utf8");
  const tmpPath = path.join(dir, buildAtomicTempFileName(safeTarget));
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o666);
    let offset = 0;
    while (offset < buf.length) {
      const written = await handle.write(buf, offset, buf.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await assertSafeInteriorProjectPath(projectRoot, targetPath, "内容整理写入路径");
    const retryDelays = [15, 45, 100, 200];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rename(tmpPath, safeTarget);
        break;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt === retryDelays.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]!));
      }
    }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/** 相对链接：从 fromRelPath 所在目录指向 toRelPath。 */
function relativeLink(fromRelPath: string, toRelPath: string): string {
  const relative = path.posix.relative(path.posix.dirname(fromRelPath), toRelPath);
  const withDot = relative.startsWith(".") ? relative : "./" + relative;
  const encoded = withDot.replace(/</gu, "%3C").replace(/>/gu, "%3E");
  return /[\s()[\]]/u.test(withDot) || encoded !== withDot ? `<${encoded}>` : encoded;
}

function singleLine(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/gu, " ").trim();
}

/** 正文首句：用于总表「本段摘要」，追踪成对引号避免在引语内部提前断句。 */
function firstSentence(value: string | null | undefined): string {
  const text = (value ?? "")
    .split("\n")
    .map((line) => line.replace(/^[\s>*\-+]+/u, "").trim())
    .filter((line) => line.length > 0)
    .join(" ");
  const collapsed = singleLine(text);
  if (collapsed.length === 0) return "";
  const quoteStack: string[] = [];
  const openToClose: Record<string, string> = {
    "“": "”",
    "「": "」",
    "『": "』"
  };
  const closeChars = new Set(["”", "」", "』"]);
  for (let index = 0; index < collapsed.length; index += 1) {
    const ch = collapsed[index]!;
    if (ch in openToClose) {
      quoteStack.push(openToClose[ch]!);
      continue;
    }
    if (closeChars.has(ch)) {
      if (quoteStack.length > 0 && quoteStack[quoteStack.length - 1] === ch) {
        quoteStack.pop();
      }
      continue;
    }
    if (ch === '"') {
      if (quoteStack.length > 0 && quoteStack[quoteStack.length - 1] === '"') {
        quoteStack.pop();
      } else {
        quoteStack.push('"');
      }
      continue;
    }
    if (quoteStack.length === 0 && (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?")) {
      return collapsed.slice(0, index + 1);
    }
  }
  return collapsed;
}

/**
 * 分镜总表的「本段摘要」：优先取分镜正文里明确标注的动作行，避免把整段
 * 结构化正文（景别／人物／背景／声音……）压成一格。没有标注行时退回首句。
 */
function storyboardSummary(document: { bodySection: string }): string {
  const labelled = labeledLine(document.bodySection, [
    "本段摘要",
    "画面与动作",
    "本段画面与动作",
    "动作起止",
    "动作与节奏",
    "内容"
  ]);
  return firstSentence(labelled ?? document.bodySection);
}

function tableCell(value: string): string {
  const text = value.replace(/\|/gu, "／").replace(/\n+/gu, " ").trim();
  return text.length > 0 ? text : "—";
}

function shotLabel(shot: ContentTreeShot): string {
  return shot.shotId.replace(/^shot-/u, "镜头-");
}

function storyboardLabel(storyboardId: string): string {
  return storyboardId.replace(/^storyboard-/u, "分镜-");
}

function keyframeLabel(keyframeId: string): string {
  return keyframeId.replace(/^keyframe-/u, "");
}

/* ------------------------------ 生成文件哈希 ------------------------------ */

/** 给整份生成文件加哈希标记（置于文件末尾，避免首行裸露机器注释影响阅读）。 */
export function stampGeneratedFile(content: string): string {
  const body = stripTrailingNewlines(content);
  return body + "\n<!-- avw:auto:hash=" + sha256(body) + " -->\n";
}

/** 读整份生成文件里记录的哈希；兼容首行与末行两种位置、UTF-8 BOM 与 CRLF，没有返回 null。 */
export function readGeneratedFileHash(content: string): string | null {
  const normalized = normalizeLf(content);
  const headMatched = normalized.match(/^<!--\s*avw:auto:hash=([0-9a-f]{64})\s*-->\n?/u);
  if (headMatched) return headMatched[1] ?? null;
  const tailMatched = normalized.match(/(?:^|\n)<!--\s*avw:auto:hash=([0-9a-f]{64})\s*-->\s*$/u);
  return tailMatched ? (tailMatched[1] ?? null) : null;
}

/** 去掉整份文件的哈希标记行（兼容首行与末行、UTF-8 BOM 与 CRLF）。 */
export function stripGeneratedFileHash(content: string): string {
  const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  if (/^<!--\s*avw:auto:hash=[0-9a-f]{64}\s*-->\r?\n?/u.test(withoutBom)) {
    return withoutBom.replace(/^<!--\s*avw:auto:hash=[0-9a-f]{64}\s*-->\r?\n?/u, "");
  }
  if (/^<!--\s*avw:auto:hash=[0-9a-f]{64}\s*-->\s*$/u.test(withoutBom)) {
    return "";
  }
  if (/\r?\n<!--\s*avw:auto:hash=[0-9a-f]{64}\s*-->\s*$/u.test(withoutBom)) {
    return withoutBom.replace(/\r?\n<!--\s*avw:auto:hash=[0-9a-f]{64}\s*-->\s*$/u, "\n");
  }
  return withoutBom;
}

export { hashedBlockBody, readBlockHash, stripBlockHash };

/** 渲染带哈希的自动区块（含首尾标记）：由 renderAutoBlock 原生写入单层哈希，避免双重套壳。 */
export function renderHashedAutoBlock(name: string, body: string): string {
  return renderAutoBlock(name, body);
}

export type AutoBlockDriftState = "clean" | "missing-hash" | "drifted";

/** 检查自动区块防篡改哈希：缺失哈希或哈希不符均视为异常，只有明确匹配才放行。 */
export function inspectAutoBlockDrift(body: string): AutoBlockDriftState {
  const recorded = readBlockHash(body);
  if (!recorded) return "missing-hash";
  return sha256(stripTrailingNewlines(stripBlockHash(body))) === recorded ? "clean" : "drifted";
}

const UNHASHED_AUTO_BLOCK_PLACEHOLDER_PATTERN =
  /^[（(](?:待刷新|待拼装|待整理|自动生成|分镜视频提示词片段还没写齐[^）)\n]*|暂无分镜[^）)\n]*)[）)]$/u;

function isUnhashedAutoBlockPlaceholder(body: string): boolean {
  const trimmed = stripTrailingNewlines(body).trim();
  return trimmed.length === 0 || UNHASHED_AUTO_BLOCK_PLACEHOLDER_PATTERN.test(trimmed);
}

/**
 * 判断已有自动区块是否被人手改过或被删去防篡改哈希：
 * - 哈希与正文不符 -> 视为漂移；
 * - 缺失防篡改哈希且包含非空/非占位正文 -> 视为漂移（防止静默覆盖用户手改内容，并激活 verify 缺哈希告警）；
 * - 空占位块或系统初始占位文字（如「（待刷新）」「（待拼装）」）允许首次填充并补写哈希。
 */
export function autoBlockDrifted(body: string): boolean {
  const state = inspectAutoBlockDrift(body);
  if (state === "drifted") return true;
  if (state === "missing-hash") {
    return !isUnhashedAutoBlockPlaceholder(body);
  }
  return false;
}

/* ------------------------------ 素材状态 ------------------------------ */

export interface MaterialIndex {
  records: Map<string, MediaRecord>;
  /** 身份经规范化的索引：人读编号与内部编号的素材记录落到同一个键。 */
  canonicalRecords: Map<string, MediaRecord>;
  /**
   * 同一规范身份下并存的多套编号记录（如「镜头-001」与「shot-001」各一条）。
   * 两套编号并用不是推荐用法，出现时给出重复身份诊断，状态仍取索引中的最后一条。
   */
  identityConflicts: Array<{ canonicalKey: string; identityKeys: string[] }>;
  /**
   * 规范身份键 → 当前可预览的项目相对媒体路径（POSIX）。
   * 只放真实存在的文件；没有本地素材时键不存在，渲染端只输出文字占位。
   */
  previewPaths: Map<string, string>;
  /**
   * Step 2 声明的 `@token` → 唯一绑定的具体媒体文件项目相对路径（POSIX，例如 `02_世界设定/场景/<场景名>/...jpg`）。
   * 仅当文件在磁盘上真实存在时收录。
   */
  tokenFilePaths?: Map<string, string>;
  /**
   * Step 2 声明的 `@token` → 尚未落盘的预留槽位说明（如前序镜头视频尾帧截图预留位）。
   * 一旦对应图片文件真实落盘并进入 `tokenFilePaths`，渲染端自动优先输出真实文件链接。
   */
  tokenPendingNotes?: Map<string, string>;
  /**
   * 素材记录（`素材记录/*.md`）中绑定 `@token` 对应已启用候选的 `known_defects` / `已知瑕疵`。
   */
  tokenKnownDefects?: Map<string, string[]>;
  /**
   * Step 2（`02_世界设定/<类别>/<对象名>/*.md`）中绑定 `@token` 的 `画面中必须避免的内容` / `重要纠偏` 条目。
   */
  step2AssetDefects?: Map<string, string[]>;
  /**
   * Step 2 已正式声明的 `@token` 集合（含主角色/场景/道具声明、真实落盘链接及预留槽位）。
   * 用于决定无后缀实体引用 `[@名称](ref:id)` 是否应归一到已声明的规范后缀标记，避免为未声明参考图的实体伪造后缀。
   */
  declaredTokens?: ReadonlySet<string>;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function appendUniqueItems(map: Map<string, string[]>, key: string, items: readonly string[]): void {
  if (!key || items.length === 0) return;
  const list = map.get(key) ?? [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  }
  if (list.length > 0) map.set(key, list);
}

interface ParsedMediaRawDefects {
  identityKey: string;
  canonicalKey: string;
  objectId: string;
  displayName: string;
  category: string;
  currentSelection?: string;
  recordDefects: string[];
  candidates: Array<{
    fileName: string;
    subtag?: string;
    selected: boolean;
    rejected: boolean;
    defects: string[];
  }>;
  activeVariants: MediaVariantEntry[];
}

function parseRawMediaDefects(content: string): ParsedMediaRawDefects | null {
  const normalized = normalizeLf(content);
  if (!normalized.startsWith("---\n")) return null;
  const endMatch = normalized.slice(4).match(/\n---(?:\n|$)/u);
  if (!endMatch || endMatch.index === undefined) return null;
  const end = 4 + endMatch.index;
  let data: Record<string, unknown>;
  try {
    const parsed = parseYaml<unknown>(normalized.slice(4, end));
    if (!parsed || typeof parsed !== "object") return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const identityKey = typeof data["身份键"] === "string" ? data["身份键"].trim() : "";
  if (!identityKey) return null;
  const objectId = typeof data["对象编号"] === "string" ? data["对象编号"].trim() : "";
  const displayName = typeof data["展示名"] === "string" ? data["展示名"].trim() : objectId;
  const category = typeof data["类别"] === "string" ? data["类别"].trim() : "";
  const rawSelection = typeof data["当前选用"] === "string" ? data["当前选用"].trim() : "";
  const currentSelection =
    rawSelection && rawSelection !== "未选" && !/^已启用\s*\d+\s*张视角图/u.test(rawSelection)
      ? rawSelection
      : undefined;
  const recordDefects = [
    ...asStringArray(data["已知瑕疵"]),
    ...asStringArray(data["known_defects"])
  ];
  const rawCandidates = Array.isArray(data["候选"]) ? data["候选"] : [];
  const candidates = rawCandidates
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const item = entry as Record<string, unknown>;
      const fileName = typeof item["文件"] === "string" ? item["文件"].trim() : "";
      if (!fileName) return null;
      const subtag = typeof item["子标签"] === "string" ? item["子标签"].trim() : typeof item["subtag"] === "string" ? item["subtag"].trim() : undefined;
      const selected = item["选用"] === true || item["选用"] === "是" || item["选用"] === "true";
      const rejected = item["审核"] === "已审不可用" || item["status"] === "rejected";
      const defects = [...asStringArray(item["已知瑕疵"]), ...asStringArray(item["known_defects"])];
      return { fileName, ...(subtag ? { subtag } : {}), selected, rejected, defects };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const rawVariants = Array.isArray(data["启用清单"]) ? data["启用清单"] : Array.isArray(data["active_variants"]) ? data["active_variants"] : [];
  const activeVariants: MediaVariantEntry[] = rawVariants
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const item = entry as Record<string, unknown>;
      const fileName = typeof item["fileName"] === "string" ? item["fileName"].trim() : typeof item["文件"] === "string" ? item["文件"].trim() : "";
      if (!fileName) return null;
      const subtag = typeof item["subtag"] === "string" ? item["subtag"].trim() : typeof item["子标签"] === "string" ? item["子标签"].trim() : undefined;
      const enabled = item["enabled"] === true || item["启用"] === true || item["启用"] === "是";
      const rawStatus = typeof item["status"] === "string" ? item["status"].trim() : typeof item["审核"] === "string" ? item["审核"].trim() : "unreviewed";
      const status: MediaVariantEntry["status"] =
        rawStatus === "accepted" || rawStatus === "已审可用"
          ? "accepted"
          : rawStatus === "rejected" || rawStatus === "已审不可用"
            ? "rejected"
            : "unreviewed";
      const knownDefects = [...asStringArray(item["known_defects"]), ...asStringArray(item["已知瑕疵"])];
      return {
        fileName,
        ...(subtag ? { subtag } : {}),
        enabled,
        status,
        ...(knownDefects.length > 0 ? { known_defects: knownDefects } : {})
      } satisfies MediaVariantEntry;
    })
    .filter((entry): entry is MediaVariantEntry => entry !== null);

  return {
    identityKey,
    canonicalKey: identityKey,
    objectId,
    displayName,
    category,
    ...(currentSelection ? { currentSelection } : {}),
    recordDefects,
    candidates,
    activeVariants
  };
}

/**
 * 明确表达禁止/排除意图的标记词。
 * 故意不包含裸「无」或「规避」，避免把「左半区参考图虽无头」「注意景别规避」等中性/正向描述误判为负面约束。
 */
const EXPLICIT_PROHIBITION_PATTERN =
  /严禁|禁止|不得|切忌|切勿|不要|避免|绝不|不能|不可|不许|不准|不出现|不拍|不带入|不沿用|不混用|不含|排除|去除|杜绝|屏蔽|剔除|避开|勿|切莫|莫要|莫将|莫把/u;

/**
 * 正向要求、背景说明或小标题/元标签特征（在没有明确禁止词时绝不作为负面约束收录）。
 */
const POSITIVE_OR_META_CLAUSE_PATTERN =
  /(?:必须|须|应该|需要|应当|要求|保持|保留|仅拆用|仅提|仅可|仅用|直接摆|一律按|注意|参考图|剧本第|正片|所有镜头|对应年龄|阶段[一二三四五六]|第\s*\d+\s*场|避坑|交接|统一|分拆|避让|提醒|说明|锁具|动作|以.*为准|虽|但|因此|所以|如果|若|即可|为主)/u;

const SENTENCE_DELIMITERS = new Set(["。", "；", ";"]);
const COMMA_DELIMITERS = new Set(["，", ","]);
const LIST_DELIMITERS = new Set(["、", "，", "；", ";", "。"]);

function hasExplicitProhibition(text: string): boolean {
  return EXPLICIT_PROHIBITION_PATTERN.test(text);
}

function splitByDelimitersOutsideParens(raw: string, delimiters: ReadonlySet<string>): string[] {
  const cleaned = raw.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
  if (!cleaned) return [];
  const parts: string[] = [];
  let buf = "";
  let parenDepth = 0;
  for (const ch of cleaned) {
    if (ch === "（" || ch === "(") {
      parenDepth += 1;
      buf += ch;
    } else if (ch === "）" || ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      buf += ch;
    } else if (parenDepth === 0 && delimiters.has(ch)) {
      const item = buf.trim().replace(/[。；;，、]+$/u, "");
      if (item.length > 0) parts.push(item);
      buf = "";
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim().replace(/[。；;，、]+$/u, "");
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function stripLeadingConjunction(clause: string): string {
  return clause.replace(/^(?:但|但是|可是|不过|然而|因此|所以|且|并且|并|而且)\s*/u, "").trim();
}

/**
 * 从自由叙述（如 `禁止变化`、`重要纠偏`、避坑说明子列表）中仅提取明确禁止/排除子句；
 * 若句子由「中性/正向前半句 + 禁止后半句」组成，只保留禁止半句；
 * 若两半句皆无明确禁止意图（例如 `左半区参考图虽无头，正片所有镜头必须保持完整头部`），整句丢弃。
 */
function extractProhibitiveClauses(raw: string): string[] {
  const results: string[] = [];
  for (const sentence of splitByDelimitersOutsideParens(raw, SENTENCE_DELIMITERS)) {
    if (!hasExplicitProhibition(sentence)) continue;
    const commaParts = splitByDelimitersOutsideParens(sentence, COMMA_DELIMITERS);
    if (commaParts.length <= 1) {
      const candidate = stripLeadingConjunction(sentence);
      if (candidate.length > 0 && candidate.length <= 120) {
        results.push(candidate);
      }
      continue;
    }
    for (const part of commaParts) {
      if (!hasExplicitProhibition(part)) continue;
      const candidate = stripLeadingConjunction(part);
      if (candidate.length > 0 && candidate.length <= 120) {
        results.push(candidate);
      }
    }
  }
  return results;
}

/**
 * 从显式「画面中必须避免的内容 / 必须避免 / 禁止项」短列表中提取负面项：
 * - 明确禁止句直接保留；
 * - 简短的纯负面名词短语（如 `塑料花/花圈/香烛/多余民俗供品`、`流动明水`）允许保留；
 * - 正向要求、背景说明或元标签一律过滤。
 */
function extractAvoidListItems(raw: string): string[] {
  const results: string[] = [];
  for (const part of splitByDelimitersOutsideParens(raw, LIST_DELIMITERS)) {
    const candidate = stripLeadingConjunction(part);
    if (!candidate || candidate.length > 120) continue;
    if (hasExplicitProhibition(candidate)) {
      results.push(candidate);
      continue;
    }
    if (candidate.length <= 32 && !POSITIVE_OR_META_CLAUSE_PATTERN.test(candidate)) {
      results.push(candidate);
    }
  }
  return results;
}

/**
 * 从文本中提取版本/候选标签（如 `v002_c02`、`c04`），支持范围（如 `v013_c01～c04`）
 * 及同句中紧跟在 `v013` 之后的裸 `c01` 自动补全为 `v013_c01`，避免跨版本误绑到 `v002_c01`。
 * 优先只看括号外标签，避免括号内「正片按 v002_c01 执行」之类说明造成反向跨图串扰。
 */
function parseVersionedCandidateTags(text: string): string[] {
  const cleaned = text.replace(/`/gu, "");
  const tags: string[] = [];
  const seen = new Set<string>();
  const addTag = (tag: string): void => {
    const lower = tag.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tags.push(lower);
    }
  };

  let currentVersion: string | null = null;
  const tokenRe = /\b(?:(v\d+)_(c\d+)(?:\s*[～~\-–—]\s*(?:(v\d+)_)?(c\d+))?|(v\d+)|(c\d+)(?:\s*[～~\-–—]\s*(c\d+))?)\b/giu;
  for (const match of cleaned.matchAll(tokenRe)) {
    if (match[1] && match[2]) {
      const ver = match[1].toLowerCase();
      currentVersion = ver;
      const startC = match[2].toLowerCase();
      addTag(`${ver}_${startC}`);
      if (match[4]) {
        const endVer = (match[3] ?? ver).toLowerCase();
        const startNum = Number(startC.slice(1));
        const endNum = Number(match[4].slice(1));
        const width = startC.length - 1;
        if (
          endVer === ver &&
          Number.isFinite(startNum) &&
          Number.isFinite(endNum) &&
          endNum >= startNum &&
          endNum - startNum <= 20
        ) {
          for (let n = startNum + 1; n <= endNum; n += 1) {
            addTag(`${ver}_c${String(n).padStart(width, "0")}`);
          }
        } else {
          addTag(`${endVer}_${match[4].toLowerCase()}`);
        }
      }
    } else if (match[5]) {
      currentVersion = match[5].toLowerCase();
    } else if (match[6]) {
      const startC = match[6].toLowerCase();
      const prefix = currentVersion ? `${currentVersion}_` : "";
      addTag(`${prefix}${startC}`);
      if (match[7]) {
        const startNum = Number(startC.slice(1));
        const endNum = Number(match[7].slice(1));
        const width = startC.length - 1;
        if (
          Number.isFinite(startNum) &&
          Number.isFinite(endNum) &&
          endNum >= startNum &&
          endNum - startNum <= 20
        ) {
          for (let n = startNum + 1; n <= endNum; n += 1) {
            addTag(`${prefix}c${String(n).padStart(width, "0")}`);
          }
        } else {
          addTag(`${prefix}${match[7].toLowerCase()}`);
        }
      }
    }
  }
  return tags;
}

function extractVersionedCandidateTags(text: string): string[] {
  const outsideParens = text.replace(/（[^）]*）|\([^)]*\)/gu, " ");
  const outerTags = parseVersionedCandidateTags(outsideParens);
  return outerTags.length > 0 ? outerTags : parseVersionedCandidateTags(text);
}

function pathMatchesCandidateTag(linkedPath: string, tag: string): boolean {
  if (!linkedPath) return false;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "iu").test(linkedPath);
}

function tokenUnderscoreAlias(token: string): string | null {
  const matched = token.match(/^(@[^@\s]+?)(_)?(三视图|场景图|道具图|参考图|风格图|衔接帧)$/u);
  if (!matched) return null;
  return matched[2] ? `${matched[1]}${matched[3]}` : `${matched[1]}_${matched[3]}`;
}

function getTokenMapValue<T>(map: ReadonlyMap<string, T> | undefined, token: string): T | undefined {
  if (!map) return undefined;
  const direct = map.get(token);
  if (direct !== undefined) return direct;
  const alias = tokenUnderscoreAlias(token);
  if (alias !== null) {
    const aliased = map.get(alias);
    if (aliased !== undefined) return aliased;
  }
  const canonicalMatch = token.match(/^(@[^@\s]+?)(?:_)?(?:三视图|场景图|道具图|风格图)$/u);
  if (canonicalMatch) {
    const genericRef = `${canonicalMatch[1]}参考图`;
    const genericHit = map.get(genericRef) ?? map.get(`${canonicalMatch[1]}_参考图`);
    if (genericHit !== undefined) return genericHit;
  }
  return undefined;
}

function registerTokenPathWithAlias(map: Map<string, string>, token: string, mediaRel: string): void {
  if (!map.has(token)) {
    map.set(token, mediaRel);
  }
  const alias = tokenUnderscoreAlias(token);
  if (alias && !map.has(alias)) {
    map.set(alias, mediaRel);
  }
}

function extractAvoidFromSectionBody(
  sectionBody: string,
  declaredInSection: ReadonlySet<string>,
  tokenFilePaths: ReadonlyMap<string, string>,
  targetMap: Map<string, string[]>
): void {
  if (declaredInSection.size === 0) return;
  const lines = sectionBody.split(/\r?\n/u);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    const avoidMatch = line.match(
      /^\s*[-*]\s*\*{0,2}(画面中必须避免的内容|必须避免|禁止项|重要纠偏|禁止变化)(?:\s*(?:（[^）]*）|\([^)]*\)))?(\s*&[^：:]+)?\*{0,2}\s*[：:]\s*(.*)$/u
    );
    if (!avoidMatch) continue;
    const fieldLabel = avoidMatch[1] ?? "";
    const hasExtraSuffix = Boolean(avoidMatch[2]?.trim());
    const isStrictAvoidList =
      !hasExtraSuffix && (fieldLabel === "画面中必须避免的内容" || fieldLabel === "必须避免" || fieldLabel === "禁止项");
    const inlineTail = (avoidMatch[3] ?? "").trim();
    const collectedInline =
      inlineTail.length > 0
        ? isStrictAvoidList
          ? extractAvoidListItems(inlineTail)
          : extractProhibitiveClauses(inlineTail)
        : [];

    // 读取紧邻缩进子项：严禁把加粗小标题/元标签或无禁止词的正向说明收入负面约束
    const baseIndent = line.search(/\S/u);
    for (let subIdx = lineIdx + 1; subIdx < lines.length; subIdx += 1) {
      const subLine = lines[subIdx]!;
      if (subLine.trim().length === 0) break;
      const subIndent = subLine.search(/\S/u);
      if (subIndent <= baseIndent) break;
      const bulletText = subLine.replace(/^\s*[-*]\s*/u, "").trim();
      if (!bulletText) continue;

      const bulletTags = extractVersionedCandidateTags(bulletText);
      const boldHead = bulletText.match(/^\*\*([^*]+)\*\*\s*[：:]\s*(.+)$/u);
      const scopedItems: Array<{ text: string; tags: string[] }> = [];

      if (boldHead) {
        const subHeading = boldHead[1]!.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
        const body = boldHead[2]!.trim();
        const cleanBody = body.replace(/\*\*/gu, "").replace(/`/gu, "").trim().replace(/[。；;]+$/u, "");
        if (cleanBody.length <= 80 && hasExplicitProhibition(cleanBody)) {
          const combined = `${subHeading}：${cleanBody}`;
          if (combined.length <= 120) {
            scopedItems.push({ text: combined, tags: bulletTags });
          }
        } else {
          for (const sentence of splitByDelimitersOutsideParens(body, SENTENCE_DELIMITERS)) {
            if (!hasExplicitProhibition(sentence)) continue;
            const sentenceTags = extractVersionedCandidateTags(sentence);
            const effectiveTags = sentenceTags.length > 0 ? sentenceTags : bulletTags;
            for (const clause of extractProhibitiveClauses(sentence)) {
              scopedItems.push({ text: clause, tags: effectiveTags });
            }
          }
        }
      } else {
        const cleanLine = bulletText.replace(/\*\*/gu, "").replace(/`/gu, "").trim().replace(/[。；;]+$/u, "");
        if (
          isStrictAvoidList &&
          cleanLine.length > 0 &&
          cleanLine.length <= 32 &&
          !hasExplicitProhibition(cleanLine) &&
          !POSITIVE_OR_META_CLAUSE_PATTERN.test(cleanLine)
        ) {
          scopedItems.push({ text: cleanLine, tags: bulletTags });
        } else {
          for (const sentence of splitByDelimitersOutsideParens(bulletText, SENTENCE_DELIMITERS)) {
            if (!hasExplicitProhibition(sentence)) continue;
            const sentenceTags = extractVersionedCandidateTags(sentence);
            const effectiveTags = sentenceTags.length > 0 ? sentenceTags : bulletTags;
            for (const clause of extractProhibitiveClauses(sentence)) {
              scopedItems.push({ text: clause, tags: effectiveTags });
            }
          }
        }
      }

      for (const entry of scopedItems) {
        for (const token of declaredInSection) {
          if (entry.tags.length > 0) {
            const linkedPath = getTokenMapValue(tokenFilePaths, token)?.toLowerCase() ?? "";
            const matchesAnyTag = entry.tags.some((tag) => pathMatchesCandidateTag(linkedPath, tag));
            if (!matchesAnyTag) continue;
          }
          appendUniqueItems(targetMap, token, [entry.text]);
        }
      }
    }

    if (collectedInline.length > 0) {
      for (const token of declaredInSection) {
        appendUniqueItems(targetMap, token, collectedInline);
      }
    }
  }
}

function isStep2SingleEntityPath(relPath?: string): boolean {
  if (!relPath) return false;
  const parts = relPath.replace(/\\/gu, "/").split("/").filter(Boolean);
  return (
    parts.length >= 4 &&
    parts[0] === STEP_DIR_BY_NUMBER[2] &&
    (SETTING_CATEGORY_DIR_NAMES as readonly string[]).includes(parts[1] ?? "")
  );
}

function extractStep2AssetDefects(
  step2Content: string,
  tokenFilePaths: ReadonlyMap<string, string>,
  targetMap: Map<string, string[]>,
  relPath?: string
): void {
  const tokenPattern = /@([^@\s，。、；;：:（）()【】\[\]<>《》"'`|]+?(?:三视图|场景图|道具图|参考图|风格图|衔接帧))/gu;
  const extractTags = (text: string): string[] =>
    [...unwrapInlineCodeAtTokens(text).matchAll(tokenPattern)].map((match) => "@" + (match[1] ?? ""));

  const allLines = step2Content.split(/\r?\n/u);

  // 1) 单行/表格行精确匹配：行内含明确 @token（兼容反引号包裹）与 重要纠偏 / 画面中必须避免的内容（可带括号注释）
  for (const rawLine of allLines) {
    const lineForMatch = unwrapInlineCodeAtTokens(rawLine).replace(/\*\*/gu, "");
    const tokens = extractTags(lineForMatch);
    if (tokens.length === 0) continue;
    const matched = lineForMatch.match(
      /(重要纠偏|画面中必须避免的内容|必须避免|禁止项)(?:\s*(?:（[^）]*）|\([^)]*\)))?\s*[：:]\s*([^\r\n|]+)/u
    );
    if (!matched) continue;
    const label = matched[1] ?? "";
    const snippet = (matched[2] ?? "").trim();
    if (!snippet) continue;
    const items = label === "重要纠偏" ? extractProhibitiveClauses(snippet) : extractAvoidListItems(snippet);
    if (items.length === 0) continue;
    for (const token of tokens) {
      appendUniqueItems(targetMap, token, items);
    }
  }

  // 1b) 官方道具清单等表格列提取：表头含「画面中必须避免的内容 / 必须避免 / 重要纠偏」列时按行归属到该行 @token
  for (let i = 0; i + 2 < allLines.length; i += 1) {
    const headerLine = allLines[i]!.trim();
    const sepLine = allLines[i + 1]!.trim();
    if (!headerLine.startsWith("|") || !/^\|(?:\s*:?-{2,}:?\s*\|)+\s*$/u.test(sepLine)) continue;
    const headers = splitMarkdownTableRow(headerLine);
    const avoidColIdx = headers.findIndex((h) => /画面中必须避免的内容|必须避免|重要纠偏/u.test(h));
    if (avoidColIdx < 0) continue;
    const isCorrectionCol = /重要纠偏/u.test(headers[avoidColIdx]!);
    for (let r = i + 2; r < allLines.length; r += 1) {
      const rowLine = allLines[r]!.trim();
      if (!rowLine.startsWith("|")) break;
      const cells = splitMarkdownTableRow(rowLine);
      const avoidCell = (cells[avoidColIdx] ?? "").replace(/\*\*/gu, "").trim();
      if (!avoidCell || /^(?:-|—|无|暂无)$/u.test(avoidCell)) continue;
      const rowTokens = extractTags(rowLine);
      if (rowTokens.length === 0) continue;
      const items = isCorrectionCol ? extractProhibitiveClauses(avoidCell) : extractAvoidListItems(avoidCell);
      if (items.length === 0) continue;
      for (const token of rowTokens) {
        appendUniqueItems(targetMap, token, items);
      }
    }
  }

  // 2) `## <Section>` 段落级提取：仅提取段落本身声明的 @token（兼容反引号包裹的子标签与引用行）
  const h2Matches = [...step2Content.matchAll(/^##\s+(.+?)\s*$/gmu)];
  let matchedAnyH2Section = false;
  for (let index = 0; index < h2Matches.length; index += 1) {
    const heading = (h2Matches[index]![1] ?? "").trim();
    if (
      heading === "文件用途" ||
      heading === "季节与基调" ||
      heading === "下游继承规则" ||
      heading === "参考资产" ||
      heading === "场景图用途" ||
      heading === "参考图版式与用途"
    ) {
      continue;
    }
    const bodyStart = (h2Matches[index]!.index ?? 0) + h2Matches[index]![0].length;
    const bodyEnd = h2Matches[index + 1]?.index ?? step2Content.length;
    const sectionBody = step2Content.slice(bodyStart, bodyEnd);

    const declaredInSection = new Set<string>();
    for (const line of sectionBody.split(/\r?\n/u)) {
      const unwrapped = unwrapInlineCodeAtTokens(line);
      if (
        /^\s*[-*]?\s*(?:三视图引用|场景图引用|道具图引用|风格图引用|引用标记)\s*[：:]/u.test(unwrapped) ||
        /^\s*[-*]\s*(?:\*\*[^*]+\*\*\s*[：:]\s*)?@/u.test(unwrapped)
      ) {
        for (const token of extractTags(unwrapped)) declaredInSection.add(token);
      }
    }
    if (declaredInSection.size === 0) continue;
    matchedAnyH2Section = true;
    extractAvoidFromSectionBody(sectionBody, declaredInSection, tokenFilePaths, targetMap);
  }

  // 3) H1 单对象文档兜底（D64 一对象一目录）：当文档本身用 `# <对象名>` 作为实体标题、
  //    且没有 `## <实体>` 重复声明时，将整份文档中声明的参考标记视为同一对象的范围并扫描禁用/纠偏行。
  const parsedDoc = relPath ? parseSettingDocument(step2Content, relPath) : null;
  const isSingleEntityH1 =
    !matchedAnyH2Section &&
    (/^#\s+\S/mu.test(step2Content) &&
      (isStep2SingleEntityPath(relPath) || (parsedDoc !== null && parsedDoc.items.length === 1 && parsedDoc.items[0]!.startLine <= 3)));
  if (isSingleEntityH1) {
    const entityTokens = new Set<string>();
    for (const token of declaredReferenceAssetTokens(step2Content, relPath ? { relPath } : undefined)) {
      entityTokens.add(token.token);
    }
    for (const line of allLines) {
      const unwrapped = unwrapInlineCodeAtTokens(line);
      if (
        /^\s*[-*]?\s*(?:三视图引用|场景图引用|道具图引用|风格图引用|引用标记)\s*[：:]/u.test(unwrapped) ||
        /^\s*[-*]\s*(?:\*\*[^*]+\*\*\s*[：:]\s*)?@/u.test(unwrapped)
      ) {
        for (const token of extractTags(unwrapped)) entityTokens.add(token);
      }
    }
    if (entityTokens.size > 0) {
      extractAvoidFromSectionBody(step2Content, entityTokens, tokenFilePaths, targetMap);
    }
  }
}

export async function loadMaterialIndex(projectRoot: string): Promise<MaterialIndex> {
  const records = new Map<string, MediaRecord>();
  const canonicalRecords = new Map<string, MediaRecord>();
  const canonicalIdentities = new Map<string, string[]>();
  for (const record of await listMediaRecords(projectRoot)) {
    records.set(mediaIdentityKey(record.identity), record);
    const canonicalKey = mediaIdentityCanonicalKey(record.identity);
    canonicalRecords.set(canonicalKey, record);
    const identityKey = mediaIdentityKey(record.identity);
    const seen = canonicalIdentities.get(canonicalKey);
    if (seen) {
      if (!seen.includes(identityKey)) seen.push(identityKey);
    } else {
      canonicalIdentities.set(canonicalKey, [identityKey]);
    }
  }
  const identityConflicts = [...canonicalIdentities.entries()]
    .filter(([, identityKeys]) => identityKeys.length > 1)
    .map(([canonicalKey, identityKeys]) => ({ canonicalKey, identityKeys }));

  // 预览路径在异步加载阶段一次性算好，渲染函数保持同步且可重复。
  // 优先当前选用；没有选用时取最新的已下载候选。已清理（pruned）的候选不生成链接。
  const previewPaths = new Map<string, string>();
  for (const [canonicalKey, record] of canonicalRecords) {
    const primary = primaryMediaCandidate(record);
    const rest = record.candidates
      .filter((candidate) => candidate !== primary && candidate.downloadStatus === "downloaded")
      .sort((left, right) => right.version - left.version || right.candidate - left.candidate);
    for (const candidate of primary ? [primary, ...rest] : rest) {
      const filePath = await resolveMediaFilePath(projectRoot, record.identity, candidate, record.candidates);
      if (!filePath) continue;
      previewPaths.set(canonicalKey, toPosix(path.relative(projectRoot, filePath)));
      break;
    }
  }
  const tokenFilePaths = new Map<string, string>();
  const tokenPendingNotes = new Map<string, string>();
  const step2AssetDefects = new Map<string, string[]>();
  const declaredTokensSet = new Set<string>();
  const step2Docs = (await listStep2SettingDocuments(projectRoot)).filter(
    (doc) => path.posix.basename(doc.relPath.replace(/\\/gu, "/")) !== SETTING_OVERVIEW_FILE
  );
  const imageFileExtPattern = /\.(?:jpg|jpeg|png|webp|gif|bmp)$/iu;
  for (const doc of step2Docs) {
    const step2Rel = toPosix(doc.relPath.replace(/\\/gu, "/"));
    const step2Content = doc.content;
    for (const declared of declaredReferenceAssetTokens(step2Content, { relPath: step2Rel })) {
      declaredTokensSet.add(declared.token);
    }
    for (const [token, mediaRel] of extractDeclaredTokenFileLinks(step2Content, step2Rel)) {
      if (await fs.pathExists(path.join(projectRoot, ...mediaRel.split("/")))) {
        registerTokenPathWithAlias(tokenFilePaths, token, mediaRel);
      }
    }
    for (const [token, pendingNote] of extractDeclaredTokenPendingNotes(step2Content)) {
      if (!tokenPendingNotes.has(token)) {
        tokenPendingNotes.set(token, pendingNote);
      }
    }

    // 扫描同实体目录内的真实图片文件（无 `_媒体/` 中间层）并补齐 tokenFilePaths
    const entityRelDir = path.posix.dirname(step2Rel);
    const entityAbsDir = path.join(projectRoot, ...entityRelDir.split("/"));
    if (await fs.pathExists(entityAbsDir)) {
      const dirEntries = (await fs.readdir(entityAbsDir, { withFileTypes: true })).sort((a, b) =>
        compareDeterministic(a.name, b.name)
      );
      const imageFiles = dirEntries
        .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && imageFileExtPattern.test(entry.name))
        .map((entry) => entry.name);
      const declaredTokens = declaredReferenceAssetTokens(step2Content, { relPath: step2Rel });
      for (const fileName of imageFiles) {
        const mediaRel = toPosix(path.posix.join(entityRelDir, fileName));
        const stem = path.posix.basename(fileName, path.posix.extname(fileName));
        const parsed = parseMediaFileName(fileName);
        if (/(?:三视图|场景图|道具图|风格图|参考图)$/u.test(stem)) {
          registerTokenPathWithAlias(tokenFilePaths, `@${stem}`, mediaRel);
        }
        if (parsed) {
          const objectClean = parsed.objectId.replace(/^@/u, "");
          if (/(?:三视图|场景图|道具图|风格图|参考图)$/u.test(objectClean)) {
            registerTokenPathWithAlias(tokenFilePaths, `@${objectClean}`, mediaRel);
          }
          if (parsed.purpose && /(?:三视图|场景图|道具图|风格图|参考图)$/u.test(parsed.purpose)) {
            registerTokenPathWithAlias(tokenFilePaths, `@${parsed.purpose}`, mediaRel);
            registerTokenPathWithAlias(tokenFilePaths, `@${objectClean}_${parsed.purpose}`, mediaRel);
          }
        }
        for (const declared of declaredTokens) {
          const bareName = declared.token.replace(/^@/u, "");
          if (
            stem === bareName ||
            stem.startsWith(`${bareName}_v`) ||
            (parsed && (`${parsed.objectId}${parsed.purpose ? `_${parsed.purpose}` : ""}` === bareName))
          ) {
            registerTokenPathWithAlias(tokenFilePaths, declared.token, mediaRel);
          }
        }
      }
      if (imageFiles.length === 1) {
        const onlyMediaRel = toPosix(path.posix.join(entityRelDir, imageFiles[0]!));
        const primaryUnbound = declaredTokens.filter((token) => !getTokenMapValue(tokenFilePaths, token.token));
        if (primaryUnbound.length === 1) {
          registerTokenPathWithAlias(tokenFilePaths, primaryUnbound[0]!.token, onlyMediaRel);
        }
      }
    }
  }
  for (const doc of step2Docs) {
    extractStep2AssetDefects(doc.content, tokenFilePaths, step2AssetDefects, toPosix(doc.relPath.replace(/\\/gu, "/")));
  }

  // 扫描 Step 5 专属衔接帧目录（05_视频生成/_衔接帧/）中的 .md 声明与 transition 素材记录
  const transitionDir = path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/"));
  const transitionImageFiles: string[] = [];
  if (await fs.pathExists(transitionDir)) {
    const entries = (await fs.readdir(transitionDir, { withFileTypes: true })).sort((a, b) =>
      compareDeterministic(a.name, b.name)
    );
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".md")) {
        const mdRel = toPosix(path.posix.join(TRANSITION_FRAMES_DIR, entry.name));
        const mdContent = await fs.readFile(path.join(transitionDir, entry.name), "utf8");
        for (const [token, mediaRel] of extractDeclaredTokenFileLinks(mdContent, mdRel)) {
          if (getTokenMapValue(tokenFilePaths, token)) continue;
          if (await fs.pathExists(path.join(projectRoot, ...mediaRel.split("/")))) {
            registerTokenPathWithAlias(tokenFilePaths, token, mediaRel);
          }
        }
        for (const [token, pendingNote] of extractDeclaredTokenPendingNotes(mdContent)) {
          if (!tokenPendingNotes.has(token)) {
            tokenPendingNotes.set(token, pendingNote);
          }
        }
      } else if (/\.(?:jpg|jpeg|png|webp|gif|bmp)$/iu.test(entry.name)) {
        transitionImageFiles.push(entry.name);
      }
    }
  }

  // 优先用素材记录中的 transition / 角色 / 场景 / 道具 已启用子标签补齐 tokenFilePaths（不覆盖 Step 2 显式路径）
  for (const [canonicalKey, record] of canonicalRecords) {
    const category = record.identity.category as string;
    const extRecord = record as MediaRecord & { active_variants?: MediaVariantEntry[] };
    for (const variant of extRecord.active_variants ?? []) {
      if (!variant.enabled || variant.status === "rejected" || !variant.subtag) continue;
      const matchedCand = record.candidates.find((c) => c.fileName === variant.fileName);
      if (!matchedCand) continue;
      const resolved = await resolveMediaFilePath(projectRoot, record.identity, matchedCand, record.candidates);
      if (resolved) {
        registerTokenPathWithAlias(tokenFilePaths, variant.subtag, toPosix(path.relative(projectRoot, resolved)));
      }
    }
    for (const cand of record.candidates) {
      const extCand = cand as typeof cand & { subtag?: string };
      if (!extCand.subtag || cand.reviewStatus === "rejected") continue;
      if (!cand.selected && record.currentSelection !== cand.fileName) continue;
      const resolved = await resolveMediaFilePath(projectRoot, record.identity, cand, record.candidates);
      if (resolved) {
        registerTokenPathWithAlias(tokenFilePaths, extCand.subtag, toPosix(path.relative(projectRoot, resolved)));
      }
    }

    if (category !== "transition") continue;
    const previewRel = previewPaths.get(canonicalKey);
    if (!previewRel) continue;
    const rawBase = record.identity.objectId.replace(/^参考[:：]/u, "").trim();
    if (rawBase) {
      registerTokenPathWithAlias(tokenFilePaths, rawBase.endsWith("衔接帧") ? `@${rawBase}` : `@${rawBase}衔接帧`, previewRel);
    }
  }

  for (const fileName of transitionImageFiles) {
    const relPath = toPosix(path.posix.join(TRANSITION_FRAMES_DIR, fileName));
    const parsed = parseMediaFileName(fileName);
    const stem = path.posix.basename(fileName, path.posix.extname(fileName));
    const candidateTokens: string[] = [];
    if (parsed) {
      const obj = parsed.objectId;
      candidateTokens.push(obj.endsWith("衔接帧") ? `@${obj}` : `@${obj}衔接帧`);
      if (parsed.purpose) {
        if (parsed.purpose === "衔接帧") {
          candidateTokens.push(`@${obj}_衔接帧`);
        } else if (parsed.purpose.endsWith("衔接帧")) {
          candidateTokens.push(`@${obj}_${parsed.purpose}`, `@${parsed.purpose}`);
        } else if (parsed.purpose.endsWith("参考图")) {
          candidateTokens.push(`@${obj}_${parsed.purpose}`);
        }
      }
    } else {
      candidateTokens.push(
        stem.endsWith("衔接帧") || stem.endsWith("参考图") ? `@${stem}` : `@${stem}衔接帧`
      );
    }
    for (const token of candidateTokens) {
      if (!getTokenMapValue(tokenFilePaths, token)) {
        registerTokenPathWithAlias(tokenFilePaths, token, relPath);
      }
    }
  }

  // 收集素材记录中的 known_defects / 已知瑕疵（兼容 Worker 2 扩展字段及原始 frontmatter）
  const tokenKnownDefects = new Map<string, string[]>();
  const fileKnownDefects = new Map<string, string[]>();
  const objectKnownDefects: ParsedMediaRawDefects[] = [];

  for (const record of canonicalRecords.values()) {
    const extRecord = record as MediaRecord & { active_variants?: MediaVariantEntry[]; known_defects?: string[] };
    for (const candidate of record.candidates) {
      const extCand = candidate as typeof candidate & { subtag?: string; known_defects?: string[] };
      const defects = extCand.known_defects ?? [];
      if (defects.length === 0 || candidate.reviewStatus === "rejected") continue;
      const isEnabled =
        candidate.selected ||
        record.currentSelection === candidate.fileName ||
        (extRecord.active_variants?.some((v) => v.fileName === candidate.fileName && v.enabled && v.status !== "rejected") ?? false);
      if (extCand.subtag && isEnabled) {
        appendUniqueItems(tokenKnownDefects, extCand.subtag, defects);
      }
      if (isEnabled || !record.currentSelection) {
        appendUniqueItems(fileKnownDefects, candidate.fileName, defects);
      }
    }
    for (const variant of extRecord.active_variants ?? []) {
      if (!variant.enabled || variant.status === "rejected" || !variant.known_defects?.length) continue;
      if (variant.subtag) appendUniqueItems(tokenKnownDefects, variant.subtag, variant.known_defects);
      appendUniqueItems(fileKnownDefects, variant.fileName, variant.known_defects);
    }
  }

  const recordsRoot = path.join(projectRoot, mediaRecordsDirectory);
  if (await fs.pathExists(recordsRoot)) {
    const recordEntries = await fs.readdir(recordsRoot, { withFileTypes: true });
    for (const entry of recordEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === mediaRecordGuideFileName) continue;
      const rawContent = await fs.readFile(path.join(recordsRoot, entry.name), "utf8");
      const parsed = parseRawMediaDefects(rawContent);
      if (!parsed) continue;
      objectKnownDefects.push(parsed);
      for (const candidate of parsed.candidates) {
        if (candidate.defects.length === 0 || candidate.rejected) continue;
        const isEnabled =
          candidate.selected ||
          parsed.currentSelection === candidate.fileName ||
          parsed.activeVariants.some((v) => v.fileName === candidate.fileName && v.enabled && v.status !== "rejected");
        if (candidate.subtag && isEnabled) {
          appendUniqueItems(tokenKnownDefects, candidate.subtag, candidate.defects);
        }
        if (isEnabled || !parsed.currentSelection) {
          appendUniqueItems(fileKnownDefects, candidate.fileName, candidate.defects);
        }
      }
      for (const variant of parsed.activeVariants) {
        if (!variant.enabled || variant.status === "rejected" || !variant.known_defects?.length) continue;
        if (variant.subtag) appendUniqueItems(tokenKnownDefects, variant.subtag, variant.known_defects);
        appendUniqueItems(fileKnownDefects, variant.fileName, variant.known_defects);
      }
    }
  }

  // 把 tokenFilePaths 对应的具体文件瑕疵映射到 @token
  for (const [token, mediaRel] of tokenFilePaths) {
    const base = path.posix.basename(mediaRel);
    const byFile = fileKnownDefects.get(base);
    if (byFile) {
      appendUniqueItems(tokenKnownDefects, token, byFile);
    }
  }
  // 同时把基础资产名（如 @老陈三视图 / @旧药瓶道具图）与素材记录对象匹配
  for (const parsed of objectKnownDefects) {
    const enabledCandidateDefects = parsed.candidates
      .filter((c) => !c.rejected && (c.selected || parsed.currentSelection === c.fileName))
      .flatMap((c) => c.defects);
    const allDefects = [...parsed.recordDefects, ...enabledCandidateDefects];
    if (allDefects.length === 0) continue;
    const suffix =
      parsed.category === "角色"
        ? "三视图"
        : parsed.category === "场景"
          ? "场景图"
          : parsed.category === "道具"
            ? "道具图"
            : "";
    if (suffix) {
      const shortObj = parsed.displayName.replace(/^(?:道具|角色|场景)-\d+_/u, "");
      if (shortObj) appendUniqueItems(tokenKnownDefects, `@${shortObj}${suffix}`, allDefects);
      if (parsed.objectId) appendUniqueItems(tokenKnownDefects, `@${parsed.objectId}${suffix}`, allDefects);
    }
  }

  for (const token of tokenFilePaths.keys()) {
    declaredTokensSet.add(token);
  }
  for (const token of tokenPendingNotes.keys()) {
    declaredTokensSet.add(token);
  }

  return {
    records,
    canonicalRecords,
    identityConflicts,
    previewPaths,
    tokenFilePaths,
    tokenPendingNotes,
    tokenKnownDefects,
    step2AssetDefects,
    declaredTokens: declaredTokensSet
  };
}

/**
 * 受控的只读预览区块。放在 04/05 生成文件末尾，不计入 Step 4 三块 / Step 5 五块合同。
 * 没有真实文件时只输出文字，不产生任何指向不存在文件的链接。
 */
function mediaPreviewBlock(
  index: MaterialIndex,
  canonicalKey: string,
  relPath: string,
  label: string,
  headingPrefix = "##"
): string[] {
  const preview = index.previewPaths?.get(canonicalKey);
  return [
    `${headingPrefix} 媒体预览`,
    "",
    preview
      ? "![" + label + "](" + relativeLink(relPath, preview) + ")"
      : "> 暂无本地已下载素材：把手动下载的素材用 `media ingest` 收编，或完成平台下载并选用后重新整理内容树，这里会出现预览。",
    "",
    "> 本区块由 content assemble 自动维护，只是只读预览，不是素材事实源；审核与选用以「素材记录/」为准。"
  ];
}

function recordState(record: MediaRecord | undefined): string | null {
  if (!record) return null;
  // 与镜头页／素材页四态同口径：当前选用按文件名匹配候选，而不是拿候选编号去比。
  const candidate = primaryMediaCandidate(record);
  return candidate ? describeMediaCandidateState(candidate) : null;
}

export function keyframeStatusText(index: MaterialIndex, shot: ContentTreeShot, keyframeId: string): string {
  const key = mediaIdentityCanonicalKey({ category: "keyframe", objectId: shot.shotId, purpose: keyframeId });
  return recordState(index.canonicalRecords.get(key)) ?? "未生成";
}

export function videoStatusText(index: MaterialIndex, shot: ContentTreeShot): string {
  const key = mediaIdentityCanonicalKey({ category: "video", objectId: shot.shotId, purpose: videoPurpose });
  return recordState(index.canonicalRecords.get(key)) ?? "未生成";
}

export function shotKeyframeIds(shot: ContentTreeShot): string[] {
  return shot.storyboards.flatMap((storyboard) => storyboard.document.keyframes.map((keyframe) => keyframe.id));
}

function keyframeSummaryText(index: MaterialIndex, shot: ContentTreeShot): string {
  const ids = shotKeyframeIds(shot);
  if (ids.length === 0) return "无独立关键帧";
  const states = ids.map((id) => keyframeStatusText(index, shot, id));
  const pending = states.filter((state) => state !== SELECTED_LABEL).length;
  if (pending === 0) return String(ids.length) + " 张（已选用）";
  if (pending === ids.length) return String(ids.length) + " 张（未生成）";
  return String(ids.length) + " 张（" + String(ids.length - pending) + " 张已选用，其余待处理）";
}

/** 总表「本轮待看事项」：只列自动可判的缺口，人工判断写在人工摘要区块。 */
function pendingHints(index: MaterialIndex, shot: ContentTreeShot, keyframeMode: KeyframeMode = "all"): string {
  const hints: string[] = [];
  if (shot.storyboards.length === 0) hints.push("还没有分镜");
  if (!shot.assembly.text) hints.push("整镜正文未拼装");
  const keyframes = shotKeyframeIds(shot);
  const explicitlySkippedKeyframes =
    shot.storyboards.length > 0 &&
    shot.storyboards.every((storyboard) =>
      /本段没有单独关键帧|无独立关键帧|跳过关键帧|本镜跳过/u.test(storyboard.document.keyframeSection)
    );
  if (keyframes.length === 0) {
    if (keyframeMode === "all" && !explicitlySkippedKeyframes) hints.push("没有关键帧");
  } else if (keyframes.some((id) => keyframeStatusText(index, shot, id) !== SELECTED_LABEL)) {
    hints.push("关键帧待选定");
  }
  if (videoStatusText(index, shot) !== SELECTED_LABEL) hints.push("视频待选定");
  if (!shot.document.displayName) hints.push("缺展示名");
  return hints.length > 0 ? hints.join("、") : "—";
}

/* ------------------------------ 顺序与总表 ------------------------------ */

export function orderedShots(tree: ContentTree): ContentTreeShot[] {
  return [...tree.shots].sort((left, right) => {
    const leftOrder = left.document.watchOrder !== null ? left.document.watchOrder * 100 : shotSortKey(left.shotId);
    const rightOrder = right.document.watchOrder !== null ? right.document.watchOrder * 100 : shotSortKey(right.shotId);
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return shotSortKey(left.shotId) - shotSortKey(right.shotId) || compareDeterministic(left.shotId, right.shotId);
  });
}

function watchOrderLabel(shot: ContentTreeShot): string {
  if (shot.document.watchOrder !== null) return String(shot.document.watchOrder);
  const stripped = shot.shotId.replace(/^shot-0*/u, "");
  return stripped.length > 0 ? stripped : String(shot.document.shotNumber);
}

function resolvedOrderLabels(shots: readonly ContentTreeShot[]): string[] {
  const raw = shots.map((shot) => watchOrderLabel(shot));
  const hasDuplicates = new Set(raw).size !== raw.length;
  return hasDuplicates ? shots.map((_, idx) => String(idx + 1)) : raw;
}

/** 00_镜头总表.md 的自动区块内容：一行一镜。 */
export function renderShotOverviewBody(
  tree: ContentTree,
  index: MaterialIndex,
  options?: { keyframeMode?: KeyframeMode }
): string {
  const keyframeMode = options?.keyframeMode ?? "all";
  const lines = [
    "| 顺序 | 镜头 | 所属场与组 | 内容 | 目标时长 | 分镜数 | 关键帧 | 视频 | 本轮待看事项 | 打开 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  ];
  const sorted = orderedShots(tree);
  const orderLabels = resolvedOrderLabels(sorted);
  for (let i = 0; i < sorted.length; i += 1) {
    const shot = sorted[i]!;
    lines.push(
      "| " +
        [
          orderLabels[i]!,
          shotLabel(shot),
          sceneDirectoryName(shot.sceneId) + " / " + shotGroupDirectoryName(shot.groupId),
          tableCell(singleLine(shot.document.displayName) || "（未写展示名）"),
          tableCell(shot.document.targetDuration ?? "—"),
          String(shot.storyboards.length),
          tableCell(keyframeSummaryText(index, shot)),
          tableCell(videoStatusText(index, shot)),
          tableCell(pendingHints(index, shot, keyframeMode)),
          "[打开](" + relativeLink(tree.shotOverviewRelPath, shot.relPath) + ")"
        ].join(" | ") +
        " |"
    );
  }
  return lines.join("\n");
}

/** 01_分镜总表.md 的自动区块内容：一行一分镜。 */
export function renderStoryboardOverviewBody(tree: ContentTree, index: MaterialIndex): string {
  const lines = [
    "| 顺序 | 分镜 | 所属镜头 | 景别与拍法 | 本段摘要 | 关键帧 | 视频提示词 | 打开 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  ];
  let order = 0;
  for (const shot of orderedShots(tree)) {
    for (const storyboard of shot.storyboards) {
      order += 1;
      const document = storyboard.document;
      const keyframeText =
        document.keyframes.length === 0
          ? "无独立关键帧"
          : document.keyframes.map((keyframe) => keyframe.id).join("、");
      lines.push(
        "| " +
          [
            String(order),
            storyboardLabel(document.storyboardId),
            shotLabel(shot),
            tableCell(document.shotSize ? stripEntityRefSyntax(document.shotSize) : "—"),
            tableCell(stripEntityRefSyntax(storyboardSummary(document))),
            tableCell(keyframeText),
            document.videoPromptSegment ? "已写" : "未写",
            "[打开](" + relativeLink(tree.storyboardOverviewRelPath, storyboard.relPath) + ")"
          ].join(" | ") +
          " |"
      );
    }
  }
  return lines.join("\n");
}

/** 场总览里的镜头组表。 */
export function renderSceneGroupTable(scene: ContentTreeScene, tree: ContentTree): string {
  const lines = ["| 镜头组 | 内容 | 镜头数 | 打开 |", "| --- | --- | --- | --- |"];
  for (const group of scene.groups) {
    const sortedShots = [...group.shots].sort(
      (left, right) => shotSortKey(left.shotId) - shotSortKey(right.shotId) || compareDeterministic(left.shotId, right.shotId)
    );
    const names = sortedShots.map((shot) => singleLine(shot.document.displayName) || shotLabel(shot)).join("、");
    lines.push(
      "| " +
        [
          shotGroupDirectoryName(group.groupId),
          tableCell(names.length > 0 ? names : "（还没有镜头）"),
          String(group.shots.length),
          "[打开](" + relativeLink(scene.overviewRelPath, group.overviewRelPath) + ")"
        ].join(" | ") +
        " |"
    );
  }
  return lines.join("\n");
}

/** 镜头组总览里的镜头表。 */
export function renderGroupShotTable(group: ContentTreeGroup, tree: ContentTree): string {
  const lines = ["| 顺序 | 镜头 | 内容 | 分镜数 | 打开 |", "| --- | --- | --- | --- | --- |"];
  const shots = [...group.shots].sort((left, right) => {
    const leftOrder = left.document.watchOrder !== null ? left.document.watchOrder * 100 : shotSortKey(left.shotId);
    const rightOrder = right.document.watchOrder !== null ? right.document.watchOrder * 100 : shotSortKey(right.shotId);
    return (
      leftOrder - rightOrder ||
      shotSortKey(left.shotId) - shotSortKey(right.shotId) ||
      compareDeterministic(left.shotId, right.shotId)
    );
  });
  const orderLabels = resolvedOrderLabels(shots);
  for (let i = 0; i < shots.length; i += 1) {
    const shot = shots[i]!;
    lines.push(
      "| " +
        [
          orderLabels[i]!,
          shotLabel(shot),
          tableCell(singleLine(shot.document.displayName) || "（未写展示名）"),
          String(shot.storyboards.length),
          "[打开](" + relativeLink(group.overviewRelPath, shot.relPath) + ")"
        ].join(" | ") +
        " |"
    );
  }
  return lines.join("\n");
}

/* ------------------------------ 镜头汇总三块 ------------------------------ */

/** 镜头汇总「一、下辖分镜速览」。 */
export function renderShotSegmentDigest(shot: ContentTreeShot): string {
  const lines = ["| 顺序 | 分镜 | 动作与拍法（一句话） | 关键帧 | 打开 |", "| --- | --- | --- | --- | --- |"];
  for (const storyboard of shot.storyboards) {
    const document = storyboard.document;
    lines.push(
      "| " +
        [
          String(document.storyboardNumber),
          storyboardLabel(document.storyboardId),
          tableCell(storyboardSummary(document)),
          tableCell(document.keyframes.length > 0 ? document.keyframes.map((entry) => entry.id).join("、") : "无"),
          "[打开](" + relativeLink(shot.relPath, storyboard.relPath) + ")"
        ].join(" | ") +
        " |"
    );
  }
  return lines.join("\n");
}

/** 镜头汇总「二、图片提示词」：按关键帧逐个给可复制正文。 */
export function renderShotImagePrompts(shot: ContentTreeShot): string {
  const parts: string[] = [];
  for (const storyboard of shot.storyboards) {
    for (const keyframe of storyboard.document.keyframes) {
      parts.push("### " + keyframe.id + "（对应分镜 " + String(keyframe.mappedSegment ?? "?") + "）");
      if (keyframe.moment) parts.push("> 关键时刻：" + stripEntityRefSyntax(keyframe.moment));
      parts.push("");
      parts.push(...renderFencedCodeBlockLines(stripEntityRefSyntax(stripTrailingNewlines(keyframe.prompt ?? "（本段关键帧提示词尚未写）"))));
      parts.push("");
    }
  }
  if (parts.length === 0) {
    return "本镜没有独立关键帧。若后续决定补关键帧，另起关键帧编号，不复用已删除的编号。";
  }
  return stripTrailingNewlines(parts.join("\n"));
}

/** 镜头汇总「三、完整视频提示词」的自动区块：按分镜序号拼装。 */
export function renderShotSegments(shot: ContentTreeShot): string {
  if (shot.assembly.segments.length === 0) {
    return "（分镜视频提示词片段还没写齐，暂不能拼装整镜正文。）";
  }
  return shot.assembly.segments.map((segment) => stripTrailingNewlines(segment.text)).join("\n\n");
}

/** 镜头汇总「完整视频提示词预览」自动区块：展示拼装后的完整整镜视频提示词。 */
export function renderShotVideoPromptPreview(shot: ContentTreeShot): string {
  if (!shot.assembly.text || shot.assembly.text.trim().length === 0) {
    return "（暂无分镜，补齐分镜后会自动拼装完整视频提示词预览。）";
  }
  return renderFencedCodeBlock(stripTrailingNewlines(shot.assembly.text));
}

/* ------------------------------ 参考资产 ------------------------------ */

function isPlaceholderKeyframePrompt(prompt: string | null | undefined): boolean {
  if (!prompt) return true;
  const trimmed = unwrapFencedBlock(prompt).trim();
  if (trimmed.length === 0) return true;
  return /^(?:（?本段关键帧(?:图片)?(?:可复制)?提示词尚未写）?|（?尚未写）?)$/u.test(trimmed);
}

function resolveDeclaredTokensForIndex(
  index?: Pick<MaterialIndex, "declaredTokens" | "tokenFilePaths" | "tokenPendingNotes">
): ReadonlySet<string> | undefined {
  if (!index) return undefined;
  if (index.declaredTokens) return index.declaredTokens;
  if ((index.tokenFilePaths?.size ?? 0) === 0 && (index.tokenPendingNotes?.size ?? 0) === 0) {
    return undefined;
  }
  const merged = new Set<string>();
  for (const token of index.tokenFilePaths?.keys() ?? []) merged.add(token);
  for (const token of index.tokenPendingNotes?.keys() ?? []) merged.add(token);
  return merged;
}

export function shotReferenceAssets(
  shot: ContentTreeShot,
  index?: Pick<MaterialIndex, "declaredTokens" | "tokenFilePaths" | "tokenPendingNotes">
): ReferenceAssetToken[] {
  const declaredTokens = resolveDeclaredTokensForIndex(index);
  const tokens: ReferenceAssetToken[] = [];
  // 严格限定抽取源：只扫描视频提示词前段、有序分镜视频提示词片段、视频提示词后段、以及非占位关键帧提示词；
  // 绝不扫描 shot.document.raw 或 storyboard.document.raw（避免误抓参考表、剧本对照、共同要求中的禁用资产）。
  const orderedStoryboards = [...shot.storyboards].sort(
    (left, right) => left.document.storyboardNumber - right.document.storyboardNumber
  );
  const sources: string[] = [unwrapFencedBlock(shot.document.promptBefore)];
  for (const storyboard of orderedStoryboards) {
    sources.push(unwrapFencedBlock(storyboard.document.videoPromptSegment));
  }
  sources.push(unwrapFencedBlock(shot.document.promptAfter));
  for (const storyboard of orderedStoryboards) {
    for (const keyframe of storyboard.document.keyframes) {
      if (!isPlaceholderKeyframePrompt(keyframe.prompt)) {
        sources.push(unwrapFencedBlock(keyframe.prompt));
      }
      if (!isPlaceholderKeyframePrompt(keyframe.copyablePrompt)) {
        sources.push(unwrapFencedBlock(keyframe.copyablePrompt));
      }
    }
  }
  for (const source of sources) {
    tokens.push(...extractBoundReferenceAssetsWithEntityRefs(source, { step: 5, excludeSections: true, declaredTokens }));
  }
  return deduplicateReferenceAssetsWithBareEntityRefs(tokens);
}

function storyboardOwnReferenceAssets(
  storyboard: ContentTreeShot["storyboards"][number],
  index?: Pick<MaterialIndex, "declaredTokens" | "tokenFilePaths" | "tokenPendingNotes">
): ReferenceAssetToken[] {
  const declaredTokens = resolveDeclaredTokensForIndex(index);
  const promptSources: string[] = [unwrapFencedBlock(storyboard.document.videoPromptSegment)];
  for (const keyframe of storyboard.document.keyframes) {
    if (!isPlaceholderKeyframePrompt(keyframe.prompt)) {
      promptSources.push(unwrapFencedBlock(keyframe.prompt));
    }
    if (!isPlaceholderKeyframePrompt(keyframe.copyablePrompt)) {
      promptSources.push(unwrapFencedBlock(keyframe.copyablePrompt));
    }
  }
  const directTokens = extractBoundReferenceAssetsWithEntityRefs(promptSources.join("\n\n"), {
    step: 4,
    excludeSections: true,
    declaredTokens
  });
  if (directTokens.length > 0) return directTokens;
  return extractBoundReferenceAssetsWithEntityRefs(storyboard.document.bodySection, {
    step: 4,
    excludeSections: true,
    declaredTokens
  });
}

/* ------------------------------ 负面约束与画布执行卡 ------------------------------ */

function normalizeNegativeKey(line: string): string {
  return line
    .replace(/^\s*(?:[-*]|\d+\.)\s*/u, "")
    .replace(/^(?:排除|避免)\s*[：:]\s*/u, "")
    .replace(/[“”]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/`/gu, "")
    .replace(/\s+/gu, "")
    .replace(/[。；;]+$/u, "")
    .toLowerCase();
}

function splitNegativeItemsOutsideParens(raw: string): string[] {
  const cleaned = raw.replace(/\*\*/gu, "").trim();
  if (!cleaned) return [];
  const items: string[] = [];
  let buf = "";
  let parenDepth = 0;
  for (const ch of cleaned) {
    if (ch === "（" || ch === "(") {
      parenDepth += 1;
      buf += ch;
    } else if (ch === "）" || ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      buf += ch;
    } else if (parenDepth === 0 && (ch === "、" || ch === "，" || ch === "；" || ch === ";")) {
      const item = buf.trim().replace(/[。；;]+$/u, "");
      if (item.length > 0) items.push(item);
      buf = "";
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim().replace(/[。；;]+$/u, "");
  if (tail.length > 0) items.push(tail);
  return items;
}

function extractCommonSectionNegativeItems(rawShotContent: string): string[] {
  const sectionMatch = rawShotContent.match(
    /^##\s+六[、.．]?\s*共同要求[^\r\n]*\r?\n([\s\S]*?)(?=^#{1,2}\s|\*\*整镜生成设置\*\*|$(?![\s\S]))/mu
  );
  if (!sectionMatch) return [];
  const sectionBody = sectionMatch[1] ?? "";
  const items: string[] = [];
  const seen = new Set<string>();
  const pushItem = (rawItem: string): void => {
    const cleaned = rawItem.replace(/^排除\s*[：:]\s*/u, "").trim().replace(/[。；;]+$/u, "");
    if (!cleaned) return;
    const key = normalizeNegativeKey(cleaned);
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push(cleaned);
  };

  const exclusionPrefixPattern = /(?:平台)?负面(?:约束)?(?:栏)?(?:需|须)?(?:追加)?排除\s*[：:]/gu;
  for (const line of sectionBody.split(/\r?\n/u)) {
    let extractedPrefixFromLine = false;
    for (const prefixMatch of line.matchAll(exclusionPrefixPattern)) {
      extractedPrefixFromLine = true;
      const after = line.slice((prefixMatch.index ?? 0) + prefixMatch[0].length);
      let captured = "";
      const boldMatch = after.match(/^\s*\*\*([\s\S]*?)\*\*/u);
      if (boldMatch) {
        captured = boldMatch[1] ?? "";
      } else {
        let parenDepth = 0;
        let endIdx = after.length;
        for (let idx = 0; idx < after.length; idx += 1) {
          const ch = after[idx]!;
          if (ch === "（" || ch === "(") {
            parenDepth += 1;
          } else if (ch === "）" || ch === ")") {
            if (parenDepth === 0) {
              endIdx = idx;
              break;
            }
            parenDepth -= 1;
          } else if (parenDepth === 0 && (ch === "。" || ch === "；" || ch === ";")) {
            endIdx = idx;
            break;
          }
        }
        captured = after.slice(0, endIdx);
      }
      for (const item of splitNegativeItemsOutsideParens(captured)) {
        pushItem(item);
      }
    }

    if (!extractedPrefixFromLine && /^\s*[-*]\s+/u.test(line)) {
      const bullet = line.replace(/^\s*[-*]\s+/u, "").replace(/\*\*/gu, "").trim();
      const isVisualProhibition = /(?:不拍|不出现|严禁保留|严禁出现|禁止出现|绝不出现|切勿出现|必须避免)/u.test(bullet);
      const isMetaInstruction = /(?:提示词|正向|否定表达|不写|写入|不让.*模型)/u.test(bullet);
      if (isVisualProhibition && !isMetaInstruction) {
        // 去掉 `...不绑定` 子句，避免被禁用的 `@token` 泄漏进负面约束行。
        const safeClauses = bullet
          .split(/[；;]/u)
          .map((c) => c.trim())
          .filter((c) => c.length > 0 && !/(?:不绑定|禁用|勿绑)/u.test(c) && extractReferenceAssets(c).length === 0);
        if (safeClauses.length > 0) {
          pushItem(safeClauses.join("；"));
        }
      }
    }
  }
  return items;
}

export function collectShotNegativeConstraints(
  shot: ContentTreeShot,
  index: MaterialIndex
): ShotNegativeConstraints {
  const customBlockItems: string[] = [];
  if (shot.document.customNegatives) {
    const body = unwrapFencedBlock(shot.document.customNegatives);
    for (const rawLine of body.split(/\r?\n/u)) {
      const cleaned = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s*/u, "").trim().replace(/[。；;]+$/u, "");
      if (!cleaned || /^(?:（?(?:无|暂无|待补充)）?)$/u.test(cleaned)) continue;
      customBlockItems.push(cleaned);
    }
  }

  const commonSectionItems = extractCommonSectionNegativeItems(shot.document.raw);

  const assetDefectItems: string[] = [];
  const assets = shotReferenceAssets(shot, index);
  for (const token of assets) {
    for (const item of getTokenMapValue(index.tokenKnownDefects, token.token) ?? []) {
      assetDefectItems.push(item);
    }
    for (const item of getTokenMapValue(index.step2AssetDefects, token.token) ?? []) {
      assetDefectItems.push(item);
    }
    // 兼容未通过 loadMaterialIndex 构建的测试夹具：若 index.records 含 known_defects/tokenFilePaths 也尝试直取
    if (!index.tokenKnownDefects) {
      const mediaPath = getTokenMapValue(index.tokenFilePaths, token.token);
      const fileName = mediaPath ? path.posix.basename(mediaPath) : undefined;
      for (const record of index.canonicalRecords.values()) {
        const extRecord = record as MediaRecord & { active_variants?: MediaVariantEntry[] };
        for (const candidate of record.candidates) {
          const extCand = candidate as typeof candidate & { subtag?: string; known_defects?: string[] };
          if (!extCand.known_defects?.length || candidate.reviewStatus === "rejected") continue;
          if (extCand.subtag === token.token || (fileName && candidate.fileName === fileName)) {
            assetDefectItems.push(...extCand.known_defects);
          }
        }
        for (const variant of extRecord.active_variants ?? []) {
          if (!variant.enabled || variant.status === "rejected" || !variant.known_defects?.length) continue;
          if (variant.subtag === token.token || (fileName && variant.fileName === fileName)) {
            assetDefectItems.push(...variant.known_defects);
          }
        }
      }
    }
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const item of [...customBlockItems, ...commonSectionItems, ...assetDefectItems]) {
    const key = normalizeNegativeKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return {
    customBlockItems,
    commonSectionItems,
    assetDefectItems,
    merged
  };
}

const CANVAS_SELF_GEN_PATTERN =
  /【特别注明[^】]*画布[^】]*】|画布(?:上传)?对话(?:自行)?(?:直接)?(?:生成|自生)|由画布[^\r\n。；;]{0,12}(?:生成|自生)|画布(?:直接生成|自生)|按需(?:画布)?(?:占位|自生)/u;

function isCanvasSelfGenKeyframe(
  shot: ContentTreeShot,
  storyboard: ContentTreeShot["storyboards"][number],
  keyframe: ContentTreeShot["storyboards"][number]["document"]["keyframes"][number]
): boolean {
  if (
    CANVAS_SELF_GEN_PATTERN.test(keyframe.moment ?? "") ||
    CANVAS_SELF_GEN_PATTERN.test(keyframe.raw) ||
    CANVAS_SELF_GEN_PATTERN.test(keyframe.prompt ?? "") ||
    CANVAS_SELF_GEN_PATTERN.test(storyboard.document.keyframeSection)
  ) {
    return true;
  }
  const commonMatch = shot.document.raw.match(
    /^##\s+六[、.．]?\s*共同要求[^\r\n]*\r?\n([\s\S]*?)(?=^#{1,2}\s|\*\*整镜生成设置\*\*|$(?![\s\S]))/mu
  );
  if (!commonMatch) return false;
  const commonBody = commonMatch[1] ?? "";
  const totalKeyframes = shotKeyframeIds(shot).length;
  const segNum = keyframe.mappedSegment ?? storyboard.document.storyboardNumber;
  const kfNum = keyframe.number;
  for (const line of commonBody.split(/\r?\n/u)) {
    if (!CANVAS_SELF_GEN_PATTERN.test(line)) continue;
    if (totalKeyframes === 1) return true;
    if (
      new RegExp(`分镜\\s*0*${String(segNum)}\\b`, "u").test(line) ||
      new RegExp(`关键帧\\s*0*${String(kfNum)}\\b`, "u").test(line)
    ) {
      return true;
    }
  }
  return false;
}

export function buildCanvasExecutionCard(
  shot: ContentTreeShot,
  index: MaterialIndex,
  shotOverride?: Pick<ShotOverrideEntryForAssemble, "skipKeyframes" | "deletedKeyframeIds">
): CanvasExecutionCard {
  const assets = shotReferenceAssets(shot, index);
  const uploadSlots: CanvasExecutionCard["uploadSlots"] = [];
  let slotIndex = 0;

  for (const token of assets) {
    slotIndex += 1;
    const filePath = getTokenMapValue(index.tokenFilePaths, token.token);
    const pendingNote = getTokenMapValue(index.tokenPendingNotes, token.token);
    uploadSlots.push({
      index: slotIndex,
      mixedPlaceholder: `{{Mixed ${String(slotIndex)}}}`,
      token: token.token,
      ...(filePath ? { filePath } : {}),
      ...(pendingNote ? { pendingNote } : {}),
      isKeyframe: false
    });
  }

  const selfGenKeyframeNotes: string[] = [];
  const skipAllKeyframes = shotOverride?.skipKeyframes === true;
  const deletedKeyframeIds = new Set(
    Array.isArray(shotOverride?.deletedKeyframeIds)
      ? shotOverride.deletedKeyframeIds.filter((id): id is string => typeof id === "string")
      : []
  );
  if (!skipAllKeyframes) {
    for (const storyboard of shot.storyboards) {
      for (const keyframe of storyboard.document.keyframes) {
        if (deletedKeyframeIds.has(keyframe.id)) continue;
        slotIndex += 1;
        const kfToken = `${shotLabel(shot)} 关键帧 ${keyframeLabel(keyframe.id)}`;
        const isSelfGen = isCanvasSelfGenKeyframe(shot, storyboard, keyframe);
        if (isSelfGen) {
          selfGenKeyframeNotes.push(
            `${kfToken}（对应分镜 ${String(keyframe.mappedSegment ?? storyboard.document.storyboardNumber)}）：由画布对话直接生成 — ${(keyframe.moment ?? "").replace(/\s+/gu, " ").trim()}`
          );
        }
        uploadSlots.push({
          index: slotIndex,
          mixedPlaceholder: `{{Mixed ${String(slotIndex)}}}`,
          token: kfToken,
          ...(isSelfGen ? { pendingNote: "画布对话直接生成起始帧" } : {}),
          isKeyframe: true
        });
      }
    }
  }

  const negatives = collectShotNegativeConstraints(shot, index);
  return {
    shotId: shot.shotId,
    uploadSlots,
    copyablePrompt: stripTrailingNewlines(shot.assembly.text ?? ""),
    negativeConstraints: negatives.merged,
    selfGenKeyframeNotes
  };
}

/* ------------------------------ 总表路径与只读覆写 ------------------------------ */

/** 02_世界设定/00_设定总表.md 相对路径。 */
export function settingOverviewRelPath(): string {
  return SETTING_OVERVIEW_REL_PATH;
}

/** 04_关键帧生成/00_图片发片提示词总单.md 相对路径。 */
export function step4PromptSheetRelPath(): string {
  return STEP4_PROMPT_SHEET_REL_PATH;
}

/** 05_视频生成/00_视频发片提示词总单.md 相对路径。 */
export function step5PromptSheetRelPath(): string {
  return STEP5_PROMPT_SHEET_REL_PATH;
}

export interface OverrideReferenceSlotForAssemble {
  id?: string;
  path?: string;
  title?: string;
  intent?: string;
}

/**
 * 下列字段（avoidTermsEn、leadText、visualBody、styleLimitMode、includeSegmentDuration、
 * leadBinding、overviewTask、segmentLines）由桌面端用于还原表单并在锁定时预拼入 manualPrompt，
 * CLI 只在未锁定且具备明确语义时消费直接影响总单渲染的字段。
 */
export interface Step4KeyframeOverrideForAssemble {
  id: string;
  no?: string;
  segmentNumber?: number;
  moment?: string;
  model?: string;
  platform?: Platform;
  params?: Record<string, unknown>;
  avoidMode?: "inherit" | "override";
  avoidTerms?: string[];
  avoidTermsEn?: string[];
  leadText?: string;
  visualBody?: string;
  referenceOrder?: OverrideReferenceSlotForAssemble[];
  syncMode?: string;
  manualPrompt?: string;
  storedBaseSha256?: string;
  promptSha256?: string;
  manualUpdatedAt?: string;
}

export interface Step5VideoOverrideForAssemble {
  model?: string;
  modeType?: string;
  params?: Record<string, unknown>;
  includeSegmentDuration?: boolean;
  styleLimitMode?: "inherit" | "override";
  styleLimit?: string;
  tailStyle?: string;
  soundConstraints?: {
    keepAmbient?: boolean;
    noMusic?: boolean;
    noSubtitle?: boolean;
  };
  leadBinding?: string;
  overviewTask?: string;
  segmentLines?: string[];
  referenceOrder?: OverrideReferenceSlotForAssemble[];
  syncMode?: string;
  manualPrompt?: string;
  storedBaseSha256?: string;
  promptSha256?: string;
  manualUpdatedAt?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isDangerousRecordKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function sanitizeOverrideReferenceOrder(value: unknown): OverrideReferenceSlotForAssemble[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const slots: OverrideReferenceSlotForAssemble[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    slots.push({
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      ...(typeof item.intent === "string" ? { intent: item.intent } : {})
    });
  }
  return slots;
}

function sanitizeStep4KeyframeOverride(value: unknown): Step4KeyframeOverrideForAssemble | null {
  if (!isPlainObject(value) || typeof value.id !== "string" || value.id.trim().length === 0) {
    return null;
  }
  const avoidTerms = sanitizeStringArray(value.avoidTerms);
  const avoidTermsEn = sanitizeStringArray(value.avoidTermsEn);
  const referenceOrder = sanitizeOverrideReferenceOrder(value.referenceOrder);
  return {
    id: value.id,
    ...(typeof value.no === "string" ? { no: value.no } : {}),
    ...(typeof value.segmentNumber === "number" && Number.isFinite(value.segmentNumber)
      ? { segmentNumber: value.segmentNumber }
      : {}),
    ...(typeof value.moment === "string" ? { moment: value.moment } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.platform === "string" ? { platform: value.platform as Platform } : {}),
    ...(isPlainObject(value.params) ? { params: value.params } : {}),
    ...(value.avoidMode === "inherit" || value.avoidMode === "override" ? { avoidMode: value.avoidMode } : {}),
    ...(avoidTerms !== undefined ? { avoidTerms } : {}),
    ...(avoidTermsEn !== undefined ? { avoidTermsEn } : {}),
    ...(typeof value.leadText === "string" ? { leadText: value.leadText } : {}),
    ...(typeof value.visualBody === "string" ? { visualBody: value.visualBody } : {}),
    ...(referenceOrder !== undefined ? { referenceOrder } : {}),
    ...(typeof value.syncMode === "string" ? { syncMode: value.syncMode } : {}),
    ...(typeof value.manualPrompt === "string" ? { manualPrompt: value.manualPrompt } : {}),
    ...(typeof value.storedBaseSha256 === "string" ? { storedBaseSha256: value.storedBaseSha256 } : {}),
    ...(typeof value.promptSha256 === "string" ? { promptSha256: value.promptSha256 } : {}),
    ...(typeof value.manualUpdatedAt === "string" ? { manualUpdatedAt: value.manualUpdatedAt } : {})
  };
}

function sanitizeStep5VideoOverride(value: unknown): Step5VideoOverrideForAssemble | undefined {
  if (!isPlainObject(value)) return undefined;
  const segmentLines = sanitizeStringArray(value.segmentLines);
  const referenceOrder = sanitizeOverrideReferenceOrder(value.referenceOrder);
  let soundConstraints: Step5VideoOverrideForAssemble["soundConstraints"];
  if (isPlainObject(value.soundConstraints)) {
    soundConstraints = {
      ...(typeof value.soundConstraints.keepAmbient === "boolean"
        ? { keepAmbient: value.soundConstraints.keepAmbient }
        : {}),
      ...(typeof value.soundConstraints.noMusic === "boolean" ? { noMusic: value.soundConstraints.noMusic } : {}),
      ...(typeof value.soundConstraints.noSubtitle === "boolean"
        ? { noSubtitle: value.soundConstraints.noSubtitle }
        : {})
    };
  }
  return {
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.modeType === "string" ? { modeType: value.modeType } : {}),
    ...(isPlainObject(value.params) ? { params: value.params } : {}),
    ...(typeof value.includeSegmentDuration === "boolean"
      ? { includeSegmentDuration: value.includeSegmentDuration }
      : {}),
    ...(value.styleLimitMode === "inherit" || value.styleLimitMode === "override"
      ? { styleLimitMode: value.styleLimitMode }
      : {}),
    ...(typeof value.styleLimit === "string" ? { styleLimit: value.styleLimit } : {}),
    ...(typeof value.tailStyle === "string" ? { tailStyle: value.tailStyle } : {}),
    ...(soundConstraints !== undefined ? { soundConstraints } : {}),
    ...(typeof value.leadBinding === "string" ? { leadBinding: value.leadBinding } : {}),
    ...(typeof value.overviewTask === "string" ? { overviewTask: value.overviewTask } : {}),
    ...(segmentLines !== undefined ? { segmentLines } : {}),
    ...(referenceOrder !== undefined ? { referenceOrder } : {}),
    ...(typeof value.syncMode === "string" ? { syncMode: value.syncMode } : {}),
    ...(typeof value.manualPrompt === "string" ? { manualPrompt: value.manualPrompt } : {}),
    ...(typeof value.storedBaseSha256 === "string" ? { storedBaseSha256: value.storedBaseSha256 } : {}),
    ...(typeof value.promptSha256 === "string" ? { promptSha256: value.promptSha256 } : {}),
    ...(typeof value.manualUpdatedAt === "string" ? { manualUpdatedAt: value.manualUpdatedAt } : {})
  };
}

function sanitizeShotOverrideEntry(value: unknown): ShotOverrideEntryForAssemble | null {
  if (!isPlainObject(value)) return null;
  const deletedKeyframeIds = sanitizeStringArray(value.deletedKeyframeIds);
  const keyframes = Array.isArray(value.keyframes)
    ? value.keyframes
        .map((entry) => sanitizeStep4KeyframeOverride(entry))
        .filter((entry): entry is Step4KeyframeOverrideForAssemble => entry !== null)
    : undefined;
  const video = sanitizeStep5VideoOverride(value.video);
  return {
    ...(typeof value.skipKeyframes === "boolean" ? { skipKeyframes: value.skipKeyframes } : {}),
    ...(deletedKeyframeIds !== undefined ? { deletedKeyframeIds } : {}),
    ...(keyframes !== undefined ? { keyframes } : {}),
    ...(video !== undefined ? { video } : {})
  };
}

export function isManualPromptOverrideActive(
  override: { syncMode?: string; manualPrompt?: string } | undefined
): boolean {
  if (!override || typeof override.manualPrompt !== "string") return false;
  if (override.syncMode === "auto") return false;
  return true;
}

export interface LockedShotOverrideSummary {
  shotId: string;
  lockedKeyframeIds: string[];
  videoPromptLocked: boolean;
  skipKeyframes?: boolean;
  deletedKeyframeIds?: string[];
}

export interface CollectLockedPromptOverridesOptions {
  filterShotIds?: ReadonlySet<string>;
  existingShotIds?: ReadonlySet<string>;
  includeSkipSummary?: boolean;
}

/**
 * 从只读 `.cranefilm/shot-overrides.json` 数据中采集真正处于手工锁定状态的镜头摘要。
 *
 * 规则：
 * - 过滤掉 `skipKeyframes === true` 或位于 `deletedKeyframeIds` 中的已删关键帧；
 * - 仅把 `isManualPromptOverrideActive(kf)` 为真的帧计入 `lockedKeyframeIds`，
 *   把 `isManualPromptOverrideActive(entry.video)` 计入 `videoPromptLocked`；
 * - 默认仅产出存在实际锁定的镜头（`lockedKeyframeIds.length > 0 || videoPromptLocked`），
 *   仅在显式开启 `includeSkipSummary: true` 时也收录 `skipKeyframes === true` 的镜头；
 * - 结果按镜头编号稳定排序。
 */
export function collectLockedPromptOverrides(
  overrides: ShotOverridesForAssemble | null | undefined,
  options?: CollectLockedPromptOverridesOptions
): LockedShotOverrideSummary[] {
  if (!overrides || !isPlainObject(overrides.shots)) {
    return [];
  }
  const results: LockedShotOverrideSummary[] = [];
  for (const [shotId, entry] of Object.entries(overrides.shots)) {
    if (!shotId || !isPlainObject(entry)) continue;
    if (options?.filterShotIds && !options.filterShotIds.has(shotId)) continue;
    if (options?.existingShotIds && !options.existingShotIds.has(shotId)) continue;

    const skipKeyframes = entry.skipKeyframes === true;
    const deletedSet = new Set(
      (Array.isArray(entry.deletedKeyframeIds) ? entry.deletedKeyframeIds : [])
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        .map((id) => id.trim())
    );
    const lockedKeyframeSet = new Set<string>();
    if (!skipKeyframes && Array.isArray(entry.keyframes)) {
      for (const kf of entry.keyframes) {
        if (!isPlainObject(kf) || typeof kf.id !== "string") continue;
        const kfId = kf.id.trim();
        if (!kfId || deletedSet.has(kfId)) continue;
        if (isManualPromptOverrideActive(kf)) {
          lockedKeyframeSet.add(kfId);
        }
      }
    }
    const lockedKeyframeIds = [...lockedKeyframeSet].sort(compareDeterministic);
    const videoPromptLocked = isPlainObject(entry.video) && isManualPromptOverrideActive(entry.video);
    const includeBySkip = options?.includeSkipSummary === true && skipKeyframes;

    if (lockedKeyframeIds.length === 0 && !videoPromptLocked && !includeBySkip) {
      continue;
    }

    const deletedKeyframeIds = [...deletedSet].sort(compareDeterministic);
    results.push({
      shotId,
      lockedKeyframeIds,
      videoPromptLocked,
      ...(skipKeyframes ? { skipKeyframes: true } : {}),
      ...(deletedKeyframeIds.length > 0 ? { deletedKeyframeIds } : {})
    });
  }

  return results.sort(
    (left, right) => shotSortKey(left.shotId) - shotSortKey(right.shotId) || compareDeterministic(left.shotId, right.shotId)
  );
}

export interface ShotOverrideEntryForAssemble {
  skipKeyframes?: boolean;
  deletedKeyframeIds?: string[];
  keyframes?: Step4KeyframeOverrideForAssemble[];
  video?: Step5VideoOverrideForAssemble;
}

export interface ShotOverridesForAssemble {
  version: number;
  shots: Record<string, ShotOverrideEntryForAssemble>;
}

/**
 * 只读读取桌面端覆写文件 `.cranefilm/shot-overrides.json`。
 *
 * 文件缺失、JSON 损坏或结构不合法时一律安静返回 null，绝不写入、绝不抛错。
 */
export async function readShotOverridesForAssemble(
  projectRoot: string
): Promise<ShotOverridesForAssemble | null> {
  const overridePath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
  if (!(await fs.pathExists(overridePath))) {
    return null;
  }
  try {
    const raw = await fs.readFile(overridePath, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/u, "")) as unknown;
    if (!isPlainObject(parsed)) {
      return null;
    }
    if (parsed.version !== 1 || !isPlainObject(parsed.shots)) {
      return null;
    }
    const shots: Record<string, ShotOverrideEntryForAssemble> = {};
    for (const [shotId, rawEntry] of Object.entries(parsed.shots)) {
      if (!shotId || isDangerousRecordKey(shotId)) continue;
      const sanitized = sanitizeShotOverrideEntry(rawEntry);
      if (sanitized !== null) {
        shots[shotId] = sanitized;
      }
    }
    return {
      version: 1,
      shots
    };
  } catch {
    return null;
  }
}

/* ------------------------------ 02 设定总表 ------------------------------ */

const SETTING_CATEGORY_TOKEN_KIND: Record<TopLevelSettingKind, ReferenceAssetToken["kind"]> = {
  character: "character-triview",
  scene: "scene-image",
  prop: "prop-image",
  style: "style-image"
};

function isCompatibleSettingTokenKind(category: TopLevelSettingKind, kind: ReferenceAssetToken["kind"]): boolean {
  return kind === SETTING_CATEGORY_TOKEN_KIND[category] || kind === "reference-image";
}

function collectOwnSettingOverviewTokens(
  content: string,
  relPath: string,
  categoryKind: TopLevelSettingKind,
  entityName: string,
  entityDir: string,
  variantNames: readonly string[]
): string[] {
  const ownPrefixes = new Set<string>();
  const addPrefix = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    ownPrefixes.add(trimmed);
    const stem = trimmed.replace(/[（(][^（）()]*[）)]/gu, "").trim();
    if (stem) ownPrefixes.add(stem);
  };
  addPrefix(entityName);
  addPrefix(entityDir);
  for (const variantName of variantNames) {
    addPrefix(variantName);
  }

  const matchesOwnName = (tokenName: string): boolean => {
    for (const prefix of ownPrefixes) {
      if (
        tokenName === prefix ||
        tokenName.startsWith(`${prefix}_`) ||
        tokenName.startsWith(`${prefix}-`) ||
        tokenName.startsWith(`${prefix}·`)
      ) {
        return true;
      }
    }
    return false;
  };

  const declaredAll = declaredReferenceAssetTokens(content, { relPath });
  const declaredTokenSet = new Set(declaredAll.map((item) => item.token));
  const ownTokens: string[] = [];
  const seen = new Set<string>();
  const pushToken = (token: string): void => {
    if (!seen.has(token)) {
      seen.add(token);
      ownTokens.push(token);
    }
  };

  const leadingIndent = (line: string): number => {
    let cols = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === " ") {
        cols += 1;
      } else if (ch === "\t") {
        cols += 2;
      } else {
        break;
      }
    }
    return cols;
  };

  let inRefDeclSection = false;
  let inVariantSection = false;
  let mappingListBaseIndent: number | null = null;
  for (const rawLine of content.split(/\r?\n/u)) {
    const headingMatch = rawLine.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/u);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = (headingMatch[2] ?? "").trim();
      mappingListBaseIndent = null;
      if (level >= 2 && level <= 4) {
        inRefDeclSection = /^(?:参考资产(?:声明|清单)?|参考图(?:版式与用途|声明|清单)?)$/u.test(headingText);
        inVariantSection = /^(?:状态|角度)\s*[：:]/u.test(headingText);
      } else if (level === 1) {
        inRefDeclSection = false;
        inVariantSection = false;
      }
      continue;
    }
    if (rawLine.trim().length === 0) {
      continue;
    }
    const indent = leadingIndent(rawLine);
    if (mappingListBaseIndent !== null && indent <= mappingListBaseIndent) {
      mappingListBaseIndent = null;
    }
    const unwrapped = unwrapInlineCodeAtTokens(rawLine);
    const isMappingHeader =
      /^\s*[-*]?\s*\*{0,2}(?:多装束参考映射|多态参考映射|参考图映射|(?:多机位|多状态|多角度)(?:\s*[\/／]\s*(?:多机位|多状态|多角度))*参考映射)\*{0,2}(?:\s*[（(][^）)\r\n]*[）)])?\*{0,2}\s*[：:]/u.test(
        unwrapped
      );
    const isIndentedMappingSubItem =
      mappingListBaseIndent !== null &&
      indent > mappingListBaseIndent &&
      /^\s*(?:[-*+]|\d+\.)\s+/u.test(rawLine);
    if (isMappingHeader) {
      mappingListBaseIndent = indent;
    }
    const isExplicitDeclLine =
      /^\s*[-*]?\s*\*{0,2}(?:三视图引用|场景图引用|道具图引用|风格图引用|参考图引用|引用标记|参考标记|状态参考图|角度参考图)\*{0,2}(?:\s*[（(][^）)\r\n]*[）)])?\*{0,2}\s*[：:]/u.test(
        unwrapped
      );
    const isVariantRefDeclLine =
      inVariantSection &&
      /^\s*[-*]?\s*\*{0,2}(?:(?:状态|角度|变体|主)?(?:参考图|三视图|场景图|道具图|风格图)|状态图|角度图)(?:引用)?\*{0,2}(?:\s*[（(][^）)\r\n]*[）)])?\*{0,2}\s*[：:]/u.test(
        unwrapped
      );
    if (!isExplicitDeclLine && !isVariantRefDeclLine && !isMappingHeader && !isIndentedMappingSubItem && !inRefDeclSection) {
      continue;
    }
    for (const token of extractReferenceAssets(unwrapped)) {
      if (isCompatibleSettingTokenKind(categoryKind, token.kind) && declaredTokenSet.has(token.token)) {
        pushToken(token.token);
      }
    }
  }

  for (const token of declaredAll) {
    if (isCompatibleSettingTokenKind(categoryKind, token.kind) && matchesOwnName(token.name)) {
      pushToken(token.token);
    }
  }

  return ownTokens;
}

/** 渲染只读总览 `02_世界设定/00_设定总表.md`（确定性排序，无时间戳）。 */
export async function renderSettingOverview(projectRoot: string): Promise<string> {
  const settingDocs = (await listStep2SettingDocuments(projectRoot)).filter(
    (doc) => path.posix.basename(doc.relPath.replace(/\\/gu, "/")) !== SETTING_OVERVIEW_FILE
  );
  const imageFileExtPattern = /\.(?:jpg|jpeg|png|webp|gif|bmp)$/iu;
  const kindByDir = new Map<string, TopLevelSettingKind>();
  for (const [kind, dirName] of Object.entries(SETTING_CATEGORY_DIRS) as Array<[TopLevelSettingKind, string]>) {
    kindByDir.set(dirName, kind);
  }

  const lines: string[] = [
    "# 设定总表",
    "",
    "> 本文档由系统自动生成，仅供总览查阅；修改设定请进入对应对象文件夹内的 00_<对象名>.md。",
    ""
  ];

  for (const categoryDirName of SETTING_CATEGORY_DIR_NAMES) {
    const categoryKind = kindByDir.get(categoryDirName);
    const primaryByEntityDir = new Map<string, (typeof settingDocs)[number]>();
    for (const doc of settingDocs) {
      if (doc.category !== categoryKind) continue;
      const existing = primaryByEntityDir.get(doc.entityDir);
      if (!existing) {
        primaryByEntityDir.set(doc.entityDir, doc);
        continue;
      }
      const existingZero = existing.fileName.startsWith("00_") ? 0 : 1;
      const nextZero = doc.fileName.startsWith("00_") ? 0 : 1;
      if (nextZero < existingZero || (nextZero === existingZero && compareDeterministic(doc.fileName, existing.fileName) < 0)) {
        primaryByEntityDir.set(doc.entityDir, doc);
      }
    }
    const docs = [...primaryByEntityDir.values()].sort(
      (left, right) =>
        compareDeterministic(left.entityDir, right.entityDir) ||
        compareDeterministic(left.relPath, right.relPath)
    );

    lines.push(`## ${categoryDirName}`);
    lines.push("");
    if (docs.length === 0) {
      lines.push("> 当前分类暂无设定对象。");
      lines.push("");
      continue;
    }

    lines.push("| 对象名 | 稳定 ID | 子变体（状态/角度） | 参考标记 | 参考图数 | 打开 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");

    for (const doc of docs) {
      const relPath = toPosix(doc.relPath.replace(/\\/gu, "/"));
      const parsed = parseSettingDocument(doc.content, relPath);
      const item = parsed.items[0];
      const name = item?.name || doc.entityDir;
      const stableId = item?.id || "—";
      const variants =
        item && item.children.length > 0
          ? item.children.map((child) => `${child.kind === "angle" ? "角度" : "状态"}：${child.name}`).join("、")
          : "—";
      const tokens = categoryKind
        ? collectOwnSettingOverviewTokens(
            doc.content,
            relPath,
            categoryKind,
            name,
            doc.entityDir,
            (item?.children ?? []).map((child) => child.name)
          )
        : declaredReferenceAssetTokens(doc.content, { relPath }).map((token) => token.token);
      const tokenText = tokens.length > 0 ? tokens.join("、") : "—";

      const entityRelDir = path.posix.dirname(relPath);
      const entityAbsDir = path.join(projectRoot, ...entityRelDir.split("/"));
      let imageCount = 0;
      if (await fs.pathExists(entityAbsDir)) {
        const entries = await fs.readdir(entityAbsDir, { withFileTypes: true });
        imageCount = entries.filter(
          (entry) => entry.isFile() && !entry.name.startsWith(".") && imageFileExtPattern.test(entry.name)
        ).length;
      }

      lines.push(
        "| " +
          [
            tableCell(name),
            tableCell(stableId),
            tableCell(variants),
            tableCell(tokenText),
            String(imageCount),
            `[打开](${relativeLink(SETTING_OVERVIEW_REL_PATH, relPath)})`
          ].join(" | ") +
          " |"
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/* ------------------------------ 04／05 完整执行文件与发片提示词总单 ------------------------------ */

function formatOverrideParamsText(params: Record<string, unknown> | undefined): string | null {
  if (!isPlainObject(params)) return null;
  const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (entries.length === 0) return null;
  return entries
    .sort(([a], [b]) => compareDeterministic(a, b))
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join("; ");
}

function safeOverrideSlotLink(sheetRelPath: string, rawPath: string | undefined): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  const slashed = trimmed.replace(/\\/gu, "/");
  if (slashed.startsWith("/") || /^[a-z][a-z0-9+.-]*:/iu.test(slashed) || /^[A-Za-z]:/u.test(slashed)) {
    return null;
  }
  const normalized = path.posix.normalize(slashed);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return `[${path.posix.basename(normalized)}](${relativeLink(sheetRelPath, normalized)})`;
}

function shotMediaTargetDirectory(shot: ContentTreeShot, category: "keyframe" | "video"): string {
  const sceneDirectory = shot.sceneDirectoryName ?? sceneDirectoryName(shot.sceneId);
  const groupDirectory = shot.groupDirectoryName ?? shotGroupDirectoryName(shot.groupId);
  const shotDir = shot.directoryName ?? shotLabel(shot);
  return deriveProcessMediaDirectory({
    category,
    sceneDirectory,
    groupDirectory,
    shotDirectory: shotDir
  });
}

function platformExecutionBlock(
  platform: Platform,
  options?: { aspectRatio?: string; stylize?: number; imageModel?: string }
): string[] {
  const normalizedAspect = options?.aspectRatio?.trim() || "16:9";
  if (platform === "midjourney") {
    const stylize = options?.stylize;
    const rows = [
      "| 项目 | 值 |",
      "| --- | --- |",
      // 平台行用枚举小写：校验器合同（verify）按字面小写 midjourney 检查本小节，
      // 显示名另起一行保留，不参与校验。
      "| 图片平台 | midjourney |",
      "| 平台显示名 | " + PLATFORM_DISPLAY_NAMES.midjourney + " |",
      "| 版本参数 | --v 8.2 |",
      "| 画幅参数 | --ar " + normalizedAspect + " |",
      "| 风格参数 | --style raw |"
    ];
    if (stylize !== undefined) {
      rows.push("| 风格化强度 | --stylize " + String(stylize) + "（不得超过 1000） |");
    }
    const paramLine =
      stylize !== undefined
        ? `--v 8.2 --ar ${normalizedAspect} --style raw --stylize ${String(stylize)}`
        : `--v 8.2 --ar ${normalizedAspect} --style raw`;
    return [...rows, "", ...renderFencedCodeBlockLines(paramLine)];
  }
  if (platform === "nanobanana") {
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | " + PLATFORM_DISPLAY_NAMES.nanobanana + " |",
      "| 模型 | nanobanana |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
      "",
      ...renderFencedCodeBlockLines("model=nanobanana; aspect=" + normalizedAspect)
    ];
  }
  if (platform === "gpt-image") {
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | " + PLATFORM_DISPLAY_NAMES["gpt-image"] + " |",
      "| 模型 | gpt-image |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
      "",
      ...renderFencedCodeBlockLines("model=gpt-image; aspect=" + normalizedAspect)
    ];
  }
  if (platform === "libtv") {
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | " + PLATFORM_DISPLAY_NAMES.libtv + " |",
      "| 执行模型 | lib-image-2 |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
      "",
      ...renderFencedCodeBlockLines("model=lib-image-2; aspect=" + normalizedAspect)
    ];
  }
  if (platform === "dreamina") {
    const resolvedModel = options?.imageModel?.trim() || "以 dreamina-canvas model ls --type image 实时结果为准";
    const modelSnippet = options?.imageModel?.trim() ? `model=${options.imageModel.trim()}; ` : "";
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | dreamina |",
      "| 平台显示名 | " + PLATFORM_DISPLAY_NAMES.dreamina + " |",
      "| 执行模型 | " + resolvedModel + " |",
      "| 生成模式 | t2i / i2i（含参考资产时使用 i2i 并优先引用画布节点） |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 依「参考资产」一栏的上传顺序关联 |",
      "",
      ...renderFencedCodeBlockLines(`platform=dreamina; ${modelSnippet}aspect=${normalizedAspect}`)
    ];
  }
  if (platform === "openai") {
    const resolvedModel = options?.imageModel?.trim() || "gpt-image-1（OpenAI 原生生图）";
    const modelSnippet = options?.imageModel?.trim() ? `model=${options.imageModel.trim()}; ` : "";
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | openai |",
      "| 平台显示名 | " + PLATFORM_DISPLAY_NAMES.openai + " |",
      "| 模型 | " + resolvedModel + " |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
      "",
      ...renderFencedCodeBlockLines(`platform=openai; ${modelSnippet}aspect=${normalizedAspect}`)
    ];
  }
  if (platform === "gpt-image-2") {
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | " + PLATFORM_DISPLAY_NAMES["gpt-image-2"] + " |",
      "| 执行模型 | gpt-image-2（LibTV 接口名 lib-image-2） |",
      "| 画幅 | " + normalizedAspect + " |",
      "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
      "",
      ...renderFencedCodeBlockLines("model=gpt-image-2; lib-image-2; aspect=" + normalizedAspect)
    ];
  }
  if (platform === "none") {
    return [
      "| 项目 | 值 |",
      "| --- | --- |",
      "| 图片平台 | " + PLATFORM_DISPLAY_NAMES.none + " |",
      "| 画幅 | " + normalizedAspect + " |"
    ];
  }
  const resolvedModel = options?.imageModel?.trim() || platform;
  return [
    "| 项目 | 值 |",
    "| --- | --- |",
    "| 图片平台 | " + (PLATFORM_DISPLAY_NAMES[platform] ?? platform) + "（" + platform + "） |",
    "| 模型 | " + resolvedModel + " |",
    "| 画幅 | " + normalizedAspect + " |",
    "| 参考图 | 按「参考资产」一栏的上传顺序使用 |",
    "",
    ...renderFencedCodeBlockLines(`platform=${platform}; model=${resolvedModel}; aspect=${normalizedAspect}`)
  ];
}

/** 04 执行文件所在的两级目录（场 + 镜头组，编号后带人读短标题）。 */
export function stepExecutionDirectory(shot: ContentTreeShot, step: 4 | 5): string {
  const sceneDirectory = shot.sceneDirectoryName ?? sceneDirectoryName(shot.sceneId);
  const groupDirectory = shot.groupDirectoryName ?? shotGroupDirectoryName(shot.groupId);
  return toPosix(path.join(STEP_DIR_BY_NUMBER[step], sceneDirectory, groupDirectory));
}

/**
 * @deprecated D64 起已改为写入 `04_关键帧生成/00_图片发片提示词总单.md`，本函数仅保留供桌面端 Wave 3 过渡编译。
 * 04 执行文件相对路径。
 */
export function step4FileRelPath(shot: ContentTreeShot, keyframeId: string): string {
  return toPosix(
    path.join(
      stepExecutionDirectory(shot, 4),
      shotLabel(shot) + "-关键帧-" + keyframeLabel(keyframeId) + ".md"
    )
  );
}

/**
 * 同镜跨分镜关键帧同号时的 04 执行文件路径冲突：同一 relPath 被多个分镜的关键帧声明争用。
 *
 * 返回 relPath → 涉事分镜标签列表；整理与新鲜度检查都要跳过这些路径并显式报错，
 * 不能静默按其中一份渲染写入（会表现为「每轮都更新却永不收敛」）。
 */
export function step4PathConflicts(tree: ContentTree): Map<string, string[]> {
  const sourcesByPath = new Map<string, string[]>();
  for (const shot of tree.shots) {
    for (const storyboard of shot.storyboards) {
      for (const keyframe of storyboard.document.keyframes) {
        const relPath = `${STEP4_PROMPT_SHEET_REL_PATH}#${shot.shotId}-${keyframe.id}`;
        const sources = sourcesByPath.get(relPath) ?? [];
        sources.push(storyboardLabel(storyboard.document.storyboardId));
        sourcesByPath.set(relPath, sources);
      }
    }
  }
  const conflicts = new Map<string, string[]>();
  for (const [relPath, sources] of sourcesByPath) {
    if (sources.length > 1) conflicts.set(relPath, sources);
  }
  return conflicts;
}

/**
 * @deprecated D64 起已改为写入 `05_视频生成/00_视频发片提示词总单.md`，本函数仅保留供桌面端 Wave 3 过渡编译。
 * 05 执行文件相对路径。
 */
export function step5FileRelPath(shot: ContentTreeShot): string {
  return toPosix(path.join(stepExecutionDirectory(shot, 5), shotLabel(shot) + ".md"));
}

/**
 * 内容树自动生成的只读汇总与发片总单路径集合。
 *
 * 包含：`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`。
 */
export async function expectedExecutionPaths(projectRoot: string): Promise<Set<string>> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree") return new Set();
  return new Set([
    SETTING_OVERVIEW_REL_PATH,
    STEP4_PROMPT_SHEET_REL_PATH,
    STEP5_PROMPT_SHEET_REL_PATH,
    step6EdlRelPath()
  ]);
}

/**
 * @deprecated D64 起已不再生成 `03_分镜脚本/00_内容树索引.md`。
 */
export function contentIndexRelPath(): string {
  return toPosix(path.join(STEP_DIR_BY_NUMBER[3], CONTENT_INDEX_FILE));
}

export interface RenderStep4SectionOptions {
  aspectRatio?: string;
  stylize?: number;
  imageModel?: string;
  override?: Step4KeyframeOverrideForAssemble;
}

/** 渲染单关键帧在 `04_关键帧生成/00_图片发片提示词总单.md` 中的发片分段（含 dispatch 边界标记）。 */
export function renderStep4Section(
  shot: ContentTreeShot,
  storyboardRelPath: string,
  keyframeId: string,
  platform: Platform,
  index: MaterialIndex,
  options?: RenderStep4SectionOptions
): string | null {
  const storyboard =
    shot.storyboards.find(
      (entry) =>
        entry.relPath === storyboardRelPath &&
        entry.document.keyframes.some((entryKeyframe) => entryKeyframe.id === keyframeId)
    ) ?? shot.storyboards.find((entry) => entry.relPath === storyboardRelPath);
  if (!storyboard) return null;
  const keyframe = storyboard.document.keyframes.find((entry) => entry.id === keyframeId);
  if (!keyframe) return null;

  const override = options?.override;
  const effectivePlatform: Platform = override && typeof override.platform === "string" ? override.platform : platform;
  const effectiveImageModel = (override && typeof override.model === "string" ? override.model.trim() : "") || options?.imageModel;
  const sheetRelPath = STEP4_PROMPT_SHEET_REL_PATH;
  const mediaTargetDir = shotMediaTargetDirectory(shot, "keyframe");
  const ownAssets = storyboardOwnReferenceAssets(storyboard, index);
  const assets = ownAssets.length > 0 ? ownAssets : shotReferenceAssets(shot, index);
  const chinese = stripEntityRefSyntax(stripTrailingNewlines(keyframe.prompt ?? ""));
  const useManualOverride = isManualPromptOverrideActive(override);
  const baseCopyable = stripEntityRefSyntax(stripTrailingNewlines(keyframe.copyablePrompt ?? keyframe.prompt ?? ""));
  const copyable = useManualOverride ? stripTrailingNewlines(override!.manualPrompt!) : baseCopyable;
  const momentText = keyframe.moment ? stripEntityRefSyntax(keyframe.moment) : null;
  const shotSizeText = storyboard.document.shotSize ? stripEntityRefSyntax(storyboard.document.shotSize) : null;
  const rawSubjectState = labeledLine(storyboard.document.bodySection, ["人物与位置", "主体状态", "画面与动作"]);
  const subjectStateText = rawSubjectState ? stripEntityRefSyntax(rawSubjectState) : null;
  const isCanvasSelfGen = isCanvasSelfGenKeyframe(shot, storyboard, keyframe);
  const placeholderText = isCanvasSelfGen
    ? "（画布对话直接生成：请结合「快速导读」「参考资产」与「关键时刻」在画布内直接生成本帧）"
    : "（本段关键帧提示词尚未写）";
  const copyablePlaceholder = isCanvasSelfGen
    ? "（画布对话直接生成：按「关键时刻」与「参考资产」顺序在画布中直接生图）"
    : "（本段关键帧可复制提示词尚未写）";

  const baseAvoidLines = [
    "- 避免：现代城市天际线、违和现代元素、塑料质感与过度磨皮。",
    "- 避免：画面出现文字、水印、平台角标或分屏拼贴。",
    "- 避免：改变已定角色三视图的脸型、发型与服装主色。"
  ];
  const overrideAvoidTerms = (Array.isArray(override?.avoidTerms) ? override.avoidTerms : [])
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  const negativeLines =
    override?.avoidMode === "override"
      ? overrideAvoidTerms.length > 0
        ? overrideAvoidTerms.map((term) => `- 避免：${term}`)
        : ["- （桌面端已覆写清空避免词）"]
      : [...baseAvoidLines, ...overrideAvoidTerms.map((term) => `- 避免：${term}`)];

  const paramLines = platformExecutionBlock(effectivePlatform, {
    aspectRatio: options?.aspectRatio,
    stylize: options?.stylize,
    imageModel: effectiveImageModel
  });
  const extraParamText = formatOverrideParamsText(override?.params);
  if (extraParamText) {
    paramLines.push("", `- 桌面端覆写参数：\`${extraParamText}\``);
  }

  const overrideRefOrder = Array.isArray(override?.referenceOrder)
    ? override.referenceOrder.filter((slot): slot is OverrideReferenceSlotForAssemble => isPlainObject(slot))
    : [];
  const referenceLines =
    overrideRefOrder.length > 0
      ? overrideRefOrder.map((slot, slotIdx) => {
          const title =
            (typeof slot.title === "string" && slot.title) ||
            (typeof slot.id === "string" && slot.id) ||
            `参考图 ${slotIdx + 1}`;
          const safeLink = safeOverrideSlotLink(sheetRelPath, slot.path);
          if (safeLink) {
            return `${String(slotIdx + 1)}. ${title}（${safeLink}）`;
          }
          return `${String(slotIdx + 1)}. ${title}`;
        })
      : assets.length > 0
        ? assets.map((token) => {
            const mediaPath = getTokenMapValue(index.tokenFilePaths, token.token);
            if (mediaPath) {
              return `- ${token.token}（[${path.posix.basename(mediaPath)}](${relativeLink(sheetRelPath, mediaPath)})）`;
            }
            const pendingNote = getTokenMapValue(index.tokenPendingNotes, token.token);
            if (pendingNote) {
              return `- ${token.token}（预留槽位：${pendingNote}）`;
            }
            return `- ${token.token}`;
          })
        : ["本段不引用额外参考资产；只使用项目内已登记的角色三视图与场景图。"];

  const startMarker = `<!-- avw:dispatch:start kind=image scene=${shot.sceneId} group=${shot.groupId} shot=${shot.shotId} keyframe=${keyframeId} -->`;
  const lines: string[] = [
    startMarker,
    `<a id="${shot.shotId}-${keyframeId}"></a>`,
    `### ${shotLabel(shot)} 关键帧 ${keyframeLabel(keyframeId)}：${singleLine(shot.document.displayName) || "图片提示词"}`,
    "",
    "#### 快速导读",
    "",
    "- **画面内容**：" + (momentText ?? "见中文完整版本。"),
    "- **机位关系**：" + (shotSizeText ?? "见本段分镜。"),
    "- **主体状态**：" +
      (subjectStateText ??
        (singleLine(shot.document.displayName) || shotLabel(shot)) + " 的当前状态以本段分镜为准。"),
    ...(isCanvasSelfGen ? ["- **生成方式**：交由画布上传对话在执行时按需直接生成。"] : []),
    "",
    "#### 维护元信息",
    "",
    "- 镜头组：" + shotGroupDirectoryName(shot.groupId),
    "- 镜头编号：" + shotLabel(shot),
    "- 对应分镜：分镜 " + String(keyframe.mappedSegment ?? "?"),
    "- 关键时刻：" + (momentText ?? "（未写）"),
    "- 来源：[" + storyboardLabel(storyboard.document.storyboardId) + "](" + relativeLink(sheetRelPath, storyboard.relPath) + ")",
    ...(useManualOverride ? ["- 提示词模式：已采用桌面端手工锁定提示词"] : []),
    "",
    "#### 中文完整版本",
    "",
    ...renderFencedCodeBlockLines(chinese.length > 0 ? chinese : placeholderText),
    "",
    "#### 可复制提示词",
    "",
    ...renderFencedCodeBlockLines(useManualOverride ? copyable : copyable.length > 0 ? copyable : copyablePlaceholder),
    "",
    "#### 负面约束",
    "",
    ...negativeLines,
    "",
    "#### 平台执行参数",
    "",
    ...paramLines,
    "",
    "#### 参考资产与目标存放目录",
    "",
    `- 目标图片存放目录：\`${mediaTargetDir}/\``,
    "",
    ...referenceLines,
    "",
    ...mediaPreviewBlock(
      index,
      mediaIdentityCanonicalKey({ category: "keyframe", objectId: shot.shotId, purpose: keyframe.id }),
      sheetRelPath,
      "关键帧预览",
      "####"
    ),
    "",
    `> 素材状态：${keyframeStatusText(index, shot, keyframe.id)}。本段由 \`content assemble\` 自动汇总，改提示词请改 \`03_分镜与镜头/\` 对应分镜或桌面端 Step 4 工作台。`,
    "<!-- avw:dispatch:end -->"
  ];
  return lines.join("\n");
}

/**
 * @deprecated D64 起已改为写入 `04_关键帧生成/00_图片发片提示词总单.md`，本函数仅保留供桌面端 Wave 3 过渡编译。
 * 单关键帧的 04 完整执行文件正文（保持 Step 4 文件合同三件套）。
 */
export function renderStep4File(
  shot: ContentTreeShot,
  storyboardRelPath: string,
  keyframeId: string,
  platform: Platform,
  index: MaterialIndex,
  options?: { aspectRatio?: string; stylize?: number; imageModel?: string }
): string | null {
  const storyboard =
    shot.storyboards.find(
      (entry) =>
        entry.relPath === storyboardRelPath &&
        entry.document.keyframes.some((entryKeyframe) => entryKeyframe.id === keyframeId)
    ) ?? shot.storyboards.find((entry) => entry.relPath === storyboardRelPath);
  if (!storyboard) return null;
  const keyframe = storyboard.document.keyframes.find((entry) => entry.id === keyframeId);
  if (!keyframe) return null;

  const relPath = step4FileRelPath(shot, keyframeId);
  const previewKey = mediaIdentityCanonicalKey({ category: "keyframe", objectId: shot.shotId, purpose: keyframeId });
  const ownAssets = storyboardOwnReferenceAssets(storyboard, index);
  const assets = ownAssets.length > 0 ? ownAssets : shotReferenceAssets(shot, index);
  const chinese = stripEntityRefSyntax(stripTrailingNewlines(keyframe.prompt ?? ""));
  const copyable = stripEntityRefSyntax(stripTrailingNewlines(keyframe.copyablePrompt ?? keyframe.prompt ?? ""));
  const momentText = keyframe.moment ? stripEntityRefSyntax(keyframe.moment) : null;
  const shotSizeText = storyboard.document.shotSize ? stripEntityRefSyntax(storyboard.document.shotSize) : null;
  const rawSubjectState = labeledLine(storyboard.document.bodySection, ["人物与位置", "主体状态", "画面与动作"]);
  const subjectStateText = rawSubjectState ? stripEntityRefSyntax(rawSubjectState) : null;
  const isCanvasSelfGen = isCanvasSelfGenKeyframe(shot, storyboard, keyframe);
  const placeholderText = isCanvasSelfGen
    ? "（画布对话直接生成：请结合「快速导读」「参考资产」与「关键时刻」在画布内直接生成本帧）"
    : "（本段关键帧提示词尚未写）";
  const copyablePlaceholder = isCanvasSelfGen
    ? "（画布对话直接生成：按「关键时刻」与「参考资产」顺序在画布中直接生图）"
    : "（本段关键帧可复制提示词尚未写）";

  const lines: string[] = [
    "# " + shotLabel(shot) + " 关键帧 " + keyframeLabel(keyframeId) + "：图片提示词",
    "",
    "## 快速导读",
    "",
    "- **画面内容**：" + (momentText ?? "见中文完整版本。"),
    "- **机位关系**：" + (shotSizeText ?? "见本段分镜。"),
    "- **主体状态**：" +
      (subjectStateText ??
        (singleLine(shot.document.displayName) || shotLabel(shot)) + " 的当前状态以本段分镜为准。"),
    ...(isCanvasSelfGen ? ["- **生成方式**：交由画布上传对话在执行时按需直接生成。"] : []),
    "",
    "## 维护元信息",
    "",
    "- 镜头组：" + shotGroupDirectoryName(shot.groupId),
    "- 镜头编号：" + shotLabel(shot),
    "- 对应分镜：分镜 " + String(keyframe.mappedSegment ?? "?"),
    "- 关键时刻：" + (momentText ?? "（未写）"),
    "- 来源：[" + storyboardLabel(storyboard.document.storyboardId) + "](" + relativeLink(relPath, storyboard.relPath) + ")",
    "",
    "## 中文完整版本",
    "",
    ...renderFencedCodeBlockLines(chinese.length > 0 ? chinese : placeholderText),
    "",
    "## 可复制提示词",
    "",
    ...renderFencedCodeBlockLines(copyable.length > 0 ? copyable : copyablePlaceholder),
    "",
    "## 负面约束",
    "",
    "- 避免：现代城市天际线、违和现代元素、塑料质感与过度磨皮。",
    "- 避免：画面出现文字、水印、平台角标或分屏拼贴。",
    "- 避免：改变已定角色三视图的脸型、发型与服装主色。",
    "",
    "## 平台执行参数",
    "",
    ...platformExecutionBlock(platform, {
      aspectRatio: options?.aspectRatio,
      stylize: options?.stylize,
      imageModel: options?.imageModel
    }),
    "",
    "## 参考资产",
    "",
    assets.length > 0
      ? assets
          .map((token) => {
            const mediaPath = getTokenMapValue(index.tokenFilePaths, token.token);
            if (mediaPath) {
              return "- " + token.token + "（[" + path.posix.basename(mediaPath) + "](" + relativeLink(relPath, mediaPath) + ")）";
            }
            const pendingNote = getTokenMapValue(index.tokenPendingNotes, token.token);
            if (pendingNote) {
              return "- " + token.token + "（预留槽位：" + pendingNote + "）";
            }
            return "- " + token.token;
          })
          .join("\n")
      : "本段不引用额外参考资产；只使用项目内已登记的角色三视图与场景图。",
    "",
    "## 中文自检",
    "",
    "- [ ] 提示词里没有绝对路径、账号或密钥。",
    "- [ ] 关键帧对应的分镜与实际分镜一致。",
    "- [ ] 参考资产按上传顺序写在上面，且与分镜里的 @ 引用一致。",
    "",
    ...mediaPreviewBlock(index, previewKey, relPath, "关键帧预览"),
    "",
    "> 素材状态：" + keyframeStatusText(index, shot, keyframe.id) + "。本文件由内容树生成，改提示词请改对应的分镜文件。"
  ];
  return lines.join("\n") + "\n";
}

/**
 * 镜头正文的短指纹：该镜全部分镜正文（画面与动作、对白等）的哈希前 12 位。
 * 写进 05 执行文件的元信息，让「只改正文、不改提示词」的变化也能被
 * 执行文件新鲜度检查逐字发现（正文一变指纹就变，渲染结果跟着变）。
 */
function shotBodyFingerprint(shot: ContentTreeShot): string {
  const combined = shot.storyboards
    .map((storyboard) => stripTrailingNewlines(storyboard.document.bodySection))
    .join("\n\n");
  return sha256(combined).slice(0, 12);
}

function defaultVideoModelLabel(platform: Platform, configuredModel?: string): string {
  const explicit = configuredModel?.trim();
  if (explicit) return explicit;
  if (platform === "seedance") return "Seedance 2.0";
  if (platform === "dreamina") return "Seedance 2.5（以 dreamina-canvas model ls --type video 实时结果为准）";
  return PLATFORM_DISPLAY_NAMES[platform];
}

export interface RenderStep5SectionOptions {
  aspectRatio?: string;
  videoModel?: string;
  override?: Step5VideoOverrideForAssemble;
  shotOverride?: Pick<ShotOverrideEntryForAssemble, "skipKeyframes" | "deletedKeyframeIds">;
}

/** 渲染单镜在 `05_视频生成/00_视频发片提示词总单.md` 中的发片分段（含 dispatch 边界标记）。 */
export function renderStep5Section(
  shot: ContentTreeShot,
  platform: Platform,
  index: MaterialIndex,
  options?: RenderStep5SectionOptions
): string {
  const override = options?.override;
  const sheetRelPath = STEP5_PROMPT_SHEET_REL_PATH;
  const mediaTargetDir = shotMediaTargetDirectory(shot, "video");
  const assets = shotReferenceAssets(shot, index);
  const displayName = singleLine(shot.document.displayName) || shotLabel(shot);
  const creative = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
  const targetDuration = creative.complete && creative.seconds !== null ? creative.seconds + " 秒" : shot.document.targetDuration ?? "15 秒";
  const aspectRatio = options?.aspectRatio?.trim() || "16:9";
  const videoModel = (typeof override?.model === "string" ? override.model.trim() : "") || defaultVideoModelLabel(platform, options?.videoModel);
  const defaultReferenceModeText =
    platform === "dreamina"
      ? "全能参考模式（即梦画布 m2v；支持首尾帧 first_last_frame）"
      : "全能参考模式";
  const referenceModeText = (typeof override?.modeType === "string" ? override.modeType.trim() : "") || defaultReferenceModeText;
  const deletedKeyframeIds = new Set(
    Array.isArray(options?.shotOverride?.deletedKeyframeIds)
      ? options.shotOverride.deletedKeyframeIds.filter((id): id is string => typeof id === "string")
      : []
  );
  const keyframeIds =
    options?.shotOverride?.skipKeyframes === true
      ? []
      : shotKeyframeIds(shot).filter((id) => !deletedKeyframeIds.has(id));
  const keyframeLink =
    keyframeIds.length > 0
      ? keyframeIds
          .map((id) => `[关键帧 ${keyframeLabel(id)}](${relativeLink(sheetRelPath, STEP4_PROMPT_SHEET_REL_PATH)}#${shot.shotId}-${id})`)
          .join("、")
      : "无独立关键帧";

  const overrideRefOrder = Array.isArray(override?.referenceOrder)
    ? override.referenceOrder.filter((slot): slot is OverrideReferenceSlotForAssemble => isPlainObject(slot))
    : [];
  const hasOverrideRefs = overrideRefOrder.length > 0;
  const uploadOrder = hasOverrideRefs
    ? overrideRefOrder
        .map(
          (slot, idx) =>
            (typeof slot.title === "string" && slot.title) ||
            (typeof slot.id === "string" && slot.id) ||
            `参考图 ${idx + 1}`
        )
        .join("、")
    : [
        ...assets.map((token) => token.token.replace(/^@/u, "")),
        ...keyframeIds.map((id) => shotLabel(shot) + " 关键帧 " + keyframeLabel(id))
      ].join("、");
  const inputModeText =
    keyframeIds.length === 0 ? "多图参考直驱 + 文字提示词（无独立关键帧）" : "关键帧图片 + 文字提示词";
  const uploadOrderText =
    !hasOverrideRefs && assets.length === 0 && keyframeIds.length === 0
      ? "无额外参考素材"
      : uploadOrder || "无额外参考素材，只上传本镜关键帧";

  const useManualOverride = isManualPromptOverrideActive(override);
  const copyablePromptText = useManualOverride
    ? stripTrailingNewlines(override!.manualPrompt!)
    : stripTrailingNewlines(shot.assembly.text ?? "（分镜视频提示词片段还没写齐，暂不能生成整镜正文。）");

  const sc = override && isPlainObject(override.soundConstraints) ? override.soundConstraints : undefined;
  const soundNegativeLine =
    sc === undefined
      ? "- 无配乐、无字幕。"
      : (() => {
          const parts: string[] = [];
          if (sc.keepAmbient === true) parts.push("保留环境声");
          if (sc.noMusic !== false) parts.push("无配乐");
          if (sc.noSubtitle !== false) parts.push("无字幕");
          return parts.length > 0 ? `- ${parts.join("、")}。` : null;
        })();
  const baseNegatives = [
    ...(soundNegativeLine ? [soundNegativeLine] : []),
    "- 画面里不要出现文字、字幕条、水印或平台角标。",
    "- 不得把本镜「" + displayName + "」拍成与分镜描述无关的场景或动作。",
    "- 不得改变角色三视图已定的脸型、发型与服装主色。",
    "- 不得超过 " + targetDuration + "。",
    "- 不得超过 6 个连续编号的镜头段。"
  ];
  const seenNegKeys = new Set(baseNegatives.map((line) => normalizeNegativeKey(line)));
  const shotNegatives = collectShotNegativeConstraints(shot, index);
  const extraNegativeLines: string[] = [];
  for (const item of shotNegatives.merged) {
    const key = normalizeNegativeKey(item);
    if (!key || seenNegKeys.has(key)) continue;
    seenNegKeys.add(key);
    extraNegativeLines.push(hasExplicitProhibition(item) ? `- ${item}` : `- 排除：${item}`);
  }
  const styleLimitText = typeof override?.styleLimit === "string" ? override.styleLimit.trim() : "";
  const tailStyleText = typeof override?.tailStyle === "string" ? override.tailStyle.trim() : "";
  if (styleLimitText) {
    extraNegativeLines.push(`- 风格限制：${styleLimitText}`);
  }

  const canvasCard = buildCanvasExecutionCard(shot, index, options?.shotOverride);
  const canvasSlotRows = hasOverrideRefs
    ? [
        "| 上传顺序 | 槽位占位 | 素材 / 关键帧 | 文件路径 / 状态 |",
        "| --- | --- | --- | --- |",
        ...overrideRefOrder.map((slot, idx) => {
          const title =
            (typeof slot.title === "string" && slot.title) ||
            (typeof slot.id === "string" && slot.id) ||
            `参考图 ${idx + 1}`;
          const safeLink = safeOverrideSlotLink(sheetRelPath, slot.path);
          const pathOrStatus = safeLink ?? "桌面端指定槽位";
          return `| ${String(idx + 1)} | \`{{Mixed ${String(idx + 1)}}}\` | ${tableCell(title)} | ${tableCell(pathOrStatus)} |`;
        })
      ]
    : canvasCard.uploadSlots.length > 0
      ? [
          "| 上传顺序 | 槽位占位 | 素材 / 关键帧 | 文件路径 / 状态 |",
          "| --- | --- | --- | --- |",
          ...canvasCard.uploadSlots.map((slot) => {
            const pathOrStatus = slot.filePath
              ? `[${path.posix.basename(slot.filePath)}](${relativeLink(sheetRelPath, slot.filePath)})`
              : slot.pendingNote
                ? `预留槽位：${slot.pendingNote}`
                : slot.isKeyframe
                  ? "见上方关键帧链接"
                  : "待绑定本地文件";
            return `| ${String(slot.index)} | \`${slot.mixedPlaceholder}\` | ${tableCell(slot.token)} | ${tableCell(pathOrStatus)} |`;
          })
        ]
      : ["> 本镜无需上传额外图片参考素材，直接使用文字提示词。"];

  const overrideParamText = formatOverrideParamsText(override?.params);
  const startMarker = `<!-- avw:dispatch:start kind=video scene=${shot.sceneId} group=${shot.groupId} shot=${shot.shotId} -->`;
  const lines: string[] = [
    startMarker,
    `<a id="${shot.shotId}"></a>`,
    `### ${shotLabel(shot)}：${displayName}`,
    "",
    "#### 元信息",
    "",
    "- 镜头组：" + shotGroupDirectoryName(shot.groupId),
    "- 镜头编号：" + shotLabel(shot),
    "- 场景事件范围：" + sceneDirectoryName(shot.sceneId) + " / " + shotGroupDirectoryName(shot.groupId),
    "- 目标时长：" + targetDuration,
    "- 分镜数量：" + String(shot.storyboards.length) + "（1—6 段）",
    "- 正文指纹：" + shotBodyFingerprint(shot) + "（分镜正文改动后此行会变，重新整理即可更新）",
    "- 关键帧文件：" + keyframeLink,
    `- 目标视频存放目录：\`${mediaTargetDir}/\``,
    ...(useManualOverride ? ["- 提示词模式：已采用桌面端手工锁定提示词"] : []),
    "",
    "#### 可复制提示词",
    "",
    ...renderFencedCodeBlockLines(copyablePromptText),
    "",
    "#### 负面约束",
    "",
    ...baseNegatives,
    ...extraNegativeLines,
    "",
    "#### 平台执行设置",
    "",
    "| 项目 | 值 |",
    "| --- | --- |",
    "| 默认视频平台 | " + PLATFORM_DISPLAY_NAMES[platform] + "（" + platform + "） |",
    "| 执行模型 | " + videoModel + " |",
    "| 参考模式 | " + referenceModeText + " |",
    "| 输入方式 | " + inputModeText + " |",
    "| 目标时长 | " + targetDuration + " |",
    "| 画幅 | " + aspectRatio + " |",
    "| 参考素材 | " +
      (hasOverrideRefs
        ? tableCell(uploadOrder)
        : assets.length > 0
          ? assets.map((token) => token.token).join("、")
          : "无额外参考素材") +
      " |",
    "| 素材上传顺序 | " + uploadOrderText + " |",
    "| 负面约束 | 见上方「负面约束」区块，逐条粘贴到平台 |",
    `| 目标视频存放目录 | \`${mediaTargetDir}/\` |`,
    ...(overrideParamText ? [`| 覆写参数 | \`${overrideParamText}\` |`] : []),
    ...(styleLimitText ? [`| 风格限制 | ${tableCell(styleLimitText)} |`] : []),
    ...(tailStyleText ? [`| 风格与收束覆写 | ${tableCell(tailStyleText)} |`] : []),
    "",
    "#### 参考素材映射",
    "",
    hasOverrideRefs
      ? overrideRefOrder
          .map((slot, idx) => {
            const title =
              (typeof slot.title === "string" && slot.title) ||
              (typeof slot.id === "string" && slot.id) ||
              `参考图 ${idx + 1}`;
            const safeLink = safeOverrideSlotLink(sheetRelPath, slot.path);
            return safeLink
              ? `- ${title}：${safeLink} — 按上传顺序绑定。`
              : `- ${title}：按上传顺序绑定。`;
          })
          .join("\n")
      : assets.length > 0
        ? assets
            .map((token) => {
              const mediaPath = getTokenMapValue(index.tokenFilePaths, token.token);
              if (mediaPath) {
                return (
                  "- " +
                  token.token +
                  "：[" +
                  path.posix.basename(mediaPath) +
                  "](" +
                  relativeLink(sheetRelPath, mediaPath) +
                  ") — 按上传顺序绑定到本镜对应主体或场景。"
                );
              }
              const pendingNote = getTokenMapValue(index.tokenPendingNotes, token.token);
              if (pendingNote) {
                return "- " + token.token + "：预留槽位（" + pendingNote + "）— 按上传顺序绑定到本镜对应主体或场景。";
              }
              return "- " + token.token + "：按上传顺序绑定到本镜对应主体或场景。";
            })
            .join("\n")
        : "本镜只使用项目内已登记的角色三视图与场景图，无额外参考素材。",
    "",
    "#### 画布执行卡",
    "",
    ...canvasSlotRows,
    "",
    "- **画布对话自生关键帧**：" +
      (canvasCard.selfGenKeyframeNotes.length > 0
        ? canvasCard.selfGenKeyframeNotes.join("；")
        : "无（本镜无需画布对话临时自生关键帧）"),
    ...(canvasCard.negativeConstraints.length > 0
      ? ["- **专属负面约束（可直接复制给画布对话）**：" + canvasCard.negativeConstraints.join("；")]
      : ["- **专属负面约束（可直接复制给画布对话）**：按上方「负面约束」基础条执行"]),
    ...(platform === "dreamina"
      ? [
          "- **即梦画布节点映射**：将上述顺序中的本地素材上传并挂为画布节点后，优先以 `--ref node:<id>` 与执行提示词内的 `{{node:<id>}}` 关联（保留上游连线）；节点 ID 仅限执行期使用，不写回事实源。"
        ]
      : []),
    "",
    ...mediaPreviewBlock(
      index,
      mediaIdentityCanonicalKey({ category: "video", objectId: shot.shotId, purpose: videoPurpose }),
      sheetRelPath,
      "镜头视频预览",
      "####"
    ),
    "",
    `> 素材状态：${videoStatusText(index, shot)}。本段由 \`content assemble\` 自动汇总，改提示词请改 \`03_分镜与镜头/\` 对应分镜或桌面端 Step 5 工作台。`,
    "<!-- avw:dispatch:end -->"
  ];
  return lines.join("\n");
}

/** 渲染 `04_关键帧生成/00_图片发片提示词总单.md`（只读总单，确定性排序）。 */
export function renderStep4PromptSheet(
  tree: ContentTree,
  config: ProjectConfig | null,
  index: MaterialIndex,
  overrides?: ShotOverridesForAssemble | null
): string {
  const platforms = platformDefaults(config);
  const keyframeMode = effectiveKeyframeMode(config);
  const pathConflicts = step4PathConflicts(tree);
  const sections: string[] = [];
  const skippedNotes: string[] = [];

  const shotsMap = overrides && isPlainObject(overrides.shots) ? overrides.shots : undefined;
  for (const shot of orderedShots(tree)) {
    const rawShotOverride = shotsMap ? shotsMap[shot.shotId] : undefined;
    const shotOverride: ShotOverrideEntryForAssemble | undefined = isPlainObject(rawShotOverride) ? rawShotOverride : undefined;
    if (shotOverride?.skipKeyframes === true) {
      skippedNotes.push(`- ${shotLabel(shot)}：已跳过关键帧（桌面端覆写 \`skipKeyframes: true\`）`);
      continue;
    }
    const deletedSet = new Set(
      Array.isArray(shotOverride?.deletedKeyframeIds)
        ? shotOverride.deletedKeyframeIds.filter((id): id is string => typeof id === "string")
        : []
    );
    const kfOverrides = new Map(
      (Array.isArray(shotOverride?.keyframes) ? shotOverride.keyframes : [])
        .filter((entry): entry is Step4KeyframeOverrideForAssemble => isPlainObject(entry) && typeof entry.id === "string")
        .map((entry) => [entry.id, entry])
    );

    for (const storyboard of shot.storyboards) {
      for (const keyframe of storyboard.document.keyframes) {
        if (deletedSet.has(keyframe.id)) continue;
        const conflictKey = `${STEP4_PROMPT_SHEET_REL_PATH}#${shot.shotId}-${keyframe.id}`;
        if (pathConflicts.has(conflictKey)) continue;
        const rendered = renderStep4Section(shot, storyboard.relPath, keyframe.id, platforms.image, index, {
          aspectRatio: platforms.aspectRatio,
          stylize: platforms.stylize,
          imageModel: platforms.imageModel,
          override: kfOverrides.get(keyframe.id)
        });
        if (rendered) {
          sections.push(rendered);
        }
      }
    }
  }

  const lines: string[] = [
    "# 图片发片提示词总单",
    "",
    "> 本文档由 `content assemble` 自动生成，仅供发片查阅与复制；修改提示词请编辑 `03_分镜与镜头/` 对应分镜或桌面端 Step 4 工作台。",
    `> 当前关键帧模式：\`${keyframeMode}\` · 默认图片平台：${PLATFORM_DISPLAY_NAMES[platforms.image]}（\`${platforms.image}\`） · 画幅：\`${platforms.aspectRatio ?? "16:9"}\``,
    ""
  ];

  if (skippedNotes.length > 0) {
    lines.push("## 已跳过关键帧的镜头", "", ...skippedNotes, "");
  }

  if (sections.length === 0) {
    lines.push(
      keyframeMode === "skip"
        ? "> 当前项目处于跳过独立关键帧模式（`workflow.keyframe_mode: skip`），暂无计划关键帧。"
        : keyframeMode === "on_demand"
          ? "> 当前项目处于按需关键帧模式（`workflow.keyframe_mode: on_demand`），暂无计划关键帧。"
          : "> 当前尚无已声明的关键帧提示词；请在 `03_分镜与镜头/` 分镜文件中补充后重新运行 `content assemble`。",
      ""
    );
  } else {
    lines.push("## 关键帧发片清单", "", sections.join("\n\n---\n\n"), "");
  }

  return lines.join("\n");
}

/** 渲染 `05_视频生成/00_视频发片提示词总单.md`（只读总单，确定性排序）。 */
export function renderStep5PromptSheet(
  tree: ContentTree,
  config: ProjectConfig | null,
  index: MaterialIndex,
  overrides?: ShotOverridesForAssemble | null
): string {
  const platforms = platformDefaults(config);
  const sections: string[] = [];

  const shotsMap = overrides && isPlainObject(overrides.shots) ? overrides.shots : undefined;
  for (const shot of orderedShots(tree)) {
    if (shot.storyboards.length === 0) continue;
    const rawShotOverride = shotsMap ? shotsMap[shot.shotId] : undefined;
    const shotOverride: ShotOverrideEntryForAssemble | undefined = isPlainObject(rawShotOverride) ? rawShotOverride : undefined;
    const videoOverride = shotOverride && isPlainObject(shotOverride.video) ? shotOverride.video : undefined;
    sections.push(
      renderStep5Section(shot, platforms.video, index, {
        aspectRatio: platforms.aspectRatio,
        videoModel: platforms.videoModel,
        override: videoOverride,
        shotOverride
      })
    );
  }

  const lines: string[] = [
    "# 视频发片提示词总单",
    "",
    "> 本文档由 `content assemble` 自动生成，仅供发片查阅与复制；修改提示词请编辑 `03_分镜与镜头/` 对应镜头/分镜或桌面端 Step 5 工作台。",
    `> 默认视频平台：${PLATFORM_DISPLAY_NAMES[platforms.video]}（\`${platforms.video}\`） · 执行模型：${platforms.videoModel ?? "—"} · 画幅：\`${platforms.aspectRatio ?? "16:9"}\``,
    ""
  ];

  if (sections.length === 0) {
    lines.push("> 当前尚无已包含分镜的镜头；补齐 `03_分镜与镜头/` 分镜文件后重新运行 `content assemble`。", "");
  } else {
    lines.push("## 镜头视频发片清单", "", sections.join("\n\n---\n\n"), "");
  }

  return lines.join("\n");
}

/**
 * @deprecated D64 起已改为写入 `05_视频生成/00_视频发片提示词总单.md`，本函数仅保留供桌面端 Wave 3 过渡编译。
 * 单镜的 05 完整执行文件正文（可复制提示词与镜头汇总逐字一致）。
 */
export function renderStep5File(
  shot: ContentTreeShot,
  platform: Platform,
  index: MaterialIndex,
  options?: { aspectRatio?: string; videoModel?: string }
): string {
  const relPath = step5FileRelPath(shot);
  const previewKey = mediaIdentityCanonicalKey({ category: "video", objectId: shot.shotId, purpose: videoPurpose });
  const assets = shotReferenceAssets(shot, index);
  const displayName = singleLine(shot.document.displayName) || shotLabel(shot);
  const creative = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
  const targetDuration = creative.complete && creative.seconds !== null ? creative.seconds + " 秒" : shot.document.targetDuration ?? "15 秒";
  const aspectRatio = options?.aspectRatio?.trim() || "16:9";
  const videoModel = defaultVideoModelLabel(platform, options?.videoModel);
  const referenceModeText =
    platform === "dreamina"
      ? "全能参考模式（即梦画布 m2v；支持首尾帧 first_last_frame）"
      : "全能参考模式";
  const keyframeIds = shotKeyframeIds(shot);
  const keyframeLink =
    keyframeIds.length > 0
      ? keyframeIds
          .map((id) => "[" + "关键帧 " + keyframeLabel(id) + "](" + relativeLink(relPath, step4FileRelPath(shot, id)) + ")")
          .join("、")
      : "无独立关键帧";
  const uploadOrder = [
    ...assets.map((token) => token.token.replace(/^@/u, "")),
    ...keyframeIds.map((id) => shotLabel(shot) + " 关键帧 " + keyframeLabel(id))
  ].join("、");
  const inputModeText =
    keyframeIds.length === 0 ? "多图参考直驱 + 文字提示词（无独立关键帧）" : "关键帧图片 + 文字提示词";
  const uploadOrderText =
    assets.length === 0 && keyframeIds.length === 0
      ? "无额外参考素材"
      : uploadOrder || "无额外参考素材，只上传本镜关键帧";

  const baseNegatives = [
    "- 无配乐、无字幕。",
    "- 画面里不要出现文字、字幕条、水印或平台角标。",
    "- 不得把本镜「" + displayName + "」拍成与分镜描述无关的场景或动作。",
    "- 不得改变角色三视图已定的脸型、发型与服装主色。",
    "- 不得超过 " + targetDuration + "。",
    "- 不得超过 6 个连续编号的镜头段。"
  ];
  const seenNegKeys = new Set(baseNegatives.map((line) => normalizeNegativeKey(line)));
  const shotNegatives = collectShotNegativeConstraints(shot, index);
  const extraNegativeLines: string[] = [];
  for (const item of shotNegatives.merged) {
    const key = normalizeNegativeKey(item);
    if (!key || seenNegKeys.has(key)) continue;
    seenNegKeys.add(key);
    const formatted = hasExplicitProhibition(item) ? `- ${item}` : `- 排除：${item}`;
    extraNegativeLines.push(formatted);
  }

  const canvasCard = buildCanvasExecutionCard(shot, index);
  const canvasSlotRows =
    canvasCard.uploadSlots.length > 0
      ? [
          "| 上传顺序 | 槽位占位 | 素材 / 关键帧 | 文件路径 / 状态 |",
          "| --- | --- | --- | --- |",
          ...canvasCard.uploadSlots.map((slot) => {
            const pathOrStatus = slot.filePath
              ? `[${path.posix.basename(slot.filePath)}](${relativeLink(relPath, slot.filePath)})`
              : slot.pendingNote
                ? `预留槽位：${slot.pendingNote}`
                : slot.isKeyframe
                  ? "见上方关键帧链接"
                  : "待绑定本地文件";
            return `| ${String(slot.index)} | \`${slot.mixedPlaceholder}\` | ${tableCell(slot.token)} | ${tableCell(pathOrStatus)} |`;
          })
        ]
      : ["> 本镜无需上传额外图片参考素材，直接使用文字提示词。"];

  const lines: string[] = [
    "# " + shotLabel(shot) + "：" + displayName,
    "",
    "## 元信息",
    "",
    "- 镜头组：" + shotGroupDirectoryName(shot.groupId),
    "- 镜头编号：" + shotLabel(shot),
    "- 场景事件范围：" + sceneDirectoryName(shot.sceneId) + " / " + shotGroupDirectoryName(shot.groupId),
    "- 目标时长：" + targetDuration,
    "- 分镜数量：" + String(shot.storyboards.length) + "（1—6 段）",
    "- 正文指纹：" + shotBodyFingerprint(shot) + "（分镜正文改动后此行会变，重新整理即可更新）",
    "- 关键帧文件：" + keyframeLink,
    "",
    "## 可复制提示词",
    "",
    ...renderFencedCodeBlockLines(stripTrailingNewlines(shot.assembly.text ?? "（分镜视频提示词片段还没写齐，暂不能生成整镜正文。）")),
    "",
    "## 负面约束",
    "",
    ...baseNegatives,
    ...extraNegativeLines,
    "",
    "## 平台执行设置",
    "",
    "| 项目 | 值 |",
    "| --- | --- |",
    "| 默认视频平台 | " + PLATFORM_DISPLAY_NAMES[platform] + "（" + platform + "） |",
    "| 执行模型 | " + videoModel + " |",
    "| 参考模式 | " + referenceModeText + " |",
    "| 输入方式 | " + inputModeText + " |",
    "| 目标时长 | " + targetDuration + " |",
    "| 画幅 | " + aspectRatio + " |",
    "| 参考素材 | " + (assets.length > 0 ? assets.map((token) => token.token).join("、") : "无额外参考素材") + " |",
    "| 素材上传顺序 | " + uploadOrderText + " |",
    "| 负面约束 | 见上方「负面约束」区块，逐条粘贴到平台 |",
    "",
    "## 参考素材映射",
    "",
    assets.length > 0
      ? assets
          .map((token) => {
            const mediaPath = getTokenMapValue(index.tokenFilePaths, token.token);
            if (mediaPath) {
              return (
                "- " +
                token.token +
                "：[" +
                path.posix.basename(mediaPath) +
                "](" +
                relativeLink(relPath, mediaPath) +
                ") — 按上传顺序绑定到本镜对应主体或场景。"
              );
            }
            const pendingNote = getTokenMapValue(index.tokenPendingNotes, token.token);
            if (pendingNote) {
              return "- " + token.token + "：预留槽位（" + pendingNote + "）— 按上传顺序绑定到本镜对应主体或场景。";
            }
            return "- " + token.token + "：按上传顺序绑定到本镜对应主体或场景。";
          })
          .join("\n")
      : "本镜只使用项目内已登记的角色三视图与场景图，无额外参考素材。",
    "",
    "## 画布执行卡",
    "",
    ...canvasSlotRows,
    "",
    "- **画布对话自生关键帧**：" +
      (canvasCard.selfGenKeyframeNotes.length > 0
        ? canvasCard.selfGenKeyframeNotes.join("；")
        : "无（本镜无需画布对话临时自生关键帧）"),
    ...(canvasCard.negativeConstraints.length > 0
      ? ["- **专属负面约束（可直接复制给画布对话）**：" + canvasCard.negativeConstraints.join("；")]
      : ["- **专属负面约束（可直接复制给画布对话）**：按上方「负面约束」基础条执行"]),
    ...(platform === "dreamina"
      ? [
          "- **即梦画布节点映射**：将上述顺序中的本地素材上传并挂为画布节点后，优先以 `--ref node:<id>` 与执行提示词内的 `{{node:<id>}}` 关联（保留上游连线）；节点 ID 仅限执行期使用，不写回事实源。"
        ]
      : []),
    "",
    "## 自检",
    "",
    "- [ ] 上面「可复制提示词」与镜头汇总文件里的整镜正文逐字一致。",
    "- [ ] 镜头 1 到镜头 " + String(shot.storyboards.length) + " 的段落数量与分镜数一致。",
    "- [ ] 参考素材按上传顺序排列，且与分镜里的 @ 引用一致。",
    "- [ ] 已写明无配乐、无字幕。",
    "",
    ...mediaPreviewBlock(index, previewKey, relPath, "镜头视频预览"),
    "",
    "> 素材状态：" + videoStatusText(index, shot) + "。本文件由内容树生成，改提示词请改对应的分镜文件。"
  ];
  return lines.join("\n") + "\n";
}

/**
 * @deprecated D64 起已不再生成 `03_分镜脚本/00_内容树索引.md`。
 */
export function renderContentIndex(tree: ContentTree): string {
  const indexRelPath = contentIndexRelPath();
  const lines: string[] = [
    "# 内容树索引",
    "",
    "> 本文件只是索引。正文唯一事实源在「" + CONTENT_ROOT_DIRECTORY + "/」，这里不复制正文，避免出现两套原文。",
    "",
    "## 总表",
    "",
    "- [镜头总表](" + relativeLink(indexRelPath, tree.shotOverviewRelPath) + ")",
    "- [分镜总表](" + relativeLink(indexRelPath, tree.storyboardOverviewRelPath) + ")",
    "",
    "## 场与镜头组",
    ""
  ];
  for (const scene of tree.scenes) {
    lines.push("### " + (scene.directoryName ?? sceneDirectoryName(scene.sceneId)));
    lines.push("");
    lines.push("- [场总览](" + relativeLink(indexRelPath, scene.overviewRelPath) + ")");
    for (const group of scene.groups) {
      const groupLabel = group.directoryName ?? shotGroupDirectoryName(group.groupId);
      lines.push("- [" + groupLabel + "](" + relativeLink(indexRelPath, group.overviewRelPath) + ")");
    }
    lines.push("");
  }
  lines.push("## 镜头与分镜");
  lines.push("");
  for (const shot of orderedShots(tree)) {
    lines.push("### " + shotLabel(shot));
    lines.push("");
    lines.push("- [镜头汇总](" + relativeLink(indexRelPath, shot.relPath) + ")");
    for (const storyboard of shot.storyboards) {
      lines.push("- [" + storyboardLabel(storyboard.document.storyboardId) + "](" + relativeLink(indexRelPath, storyboard.relPath) + ")");
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

/* ------------------------------ 区块合并与写盘 ------------------------------ */

export interface BlockSpec {
  name: string;
  body: string;
}

export interface FileAssemblyResult {
  relPath: string;
  content: string;
  changed: boolean;
  created: boolean;
  /** 因手改而未覆盖的区块名。 */
  skippedBlocks: string[];
}

function blockOrder(content: string, names: readonly string[]): string[] {
  const present = names.filter((name) => getContentBlockBody(content, name) !== null);
  return present;
}

/**
 * 把一批自动区块合并进一份文件。
 *
 * - 区块已存在且未被手改：替换为新内容（幂等）。
 * - 区块已存在但哈希不符（被人手改）：默认保留原内容并记 skippedBlocks；force 时覆盖。
 * - 区块不存在：追加到文件末尾。
 */
function mergeAutoBlocks(
  content: string,
  specs: readonly BlockSpec[],
  force: boolean,
  relPath: string,
  issues: VerificationIssue[]
): FileAssemblyResult {
  const parsed = parseContentBlocks(content, relPath);
  if (parsed.issues.length > 0) {
    issues.push(...parsed.issues);
    return {
      relPath,
      content,
      changed: false,
      created: false,
      skippedBlocks: []
    };
  }

  let next = content;
  const skippedBlocks: string[] = [];
  const changedBlocks: string[] = [];

  for (const spec of specs) {
    const existingBody = getContentBlockBody(next, spec.name, "auto");
    if (existingBody === null) {
      const eol = next.includes("\r\n") ? "\r\n" : "\n";
      const trimmed = next.replace(/[\r\n]+$/u, "");
      const rendered = renderHashedAutoBlock(spec.name, spec.body).replace(/\r\n/gu, "\n").replace(/\n/gu, eol);
      next = trimmed.length > 0 ? trimmed + eol + eol + rendered + eol : rendered + eol;
      changedBlocks.push(spec.name);
      continue;
    }
    const driftState = inspectAutoBlockDrift(existingBody);
    const normalizedExisting = stripTrailingNewlines(stripBlockHash(existingBody));
    const normalizedExpected = stripTrailingNewlines(spec.body);
    if (driftState === "drifted" && !force) {
      skippedBlocks.push(spec.name);
      issues.push({
        code: "content-summary-manual-drift",
        message:
          "「" + relPath + "」的自动区块「" + spec.name + "」被手工改过；刷新默认不覆盖。要覆盖请显式加 --force（覆盖前会备份到 .tmp/）。",
        path: relPath
      });
      continue;
    }
    if (
      driftState === "missing-hash" &&
      !force &&
      !isUnhashedAutoBlockPlaceholder(existingBody) &&
      normalizedExisting !== normalizedExpected
    ) {
      skippedBlocks.push(spec.name);
      issues.push({
        code: "content-summary-manual-drift",
        message:
          "「" + relPath + "」的自动区块「" + spec.name + "」缺少防篡改哈希且正文与当前拼装结果不一致；刷新默认不覆盖。要覆盖请显式加 --force（覆盖前会备份到 .tmp/）。",
        path: relPath
      });
      continue;
    }
    if (driftState === "clean" && normalizedExisting === normalizedExpected) {
      continue;
    }
    const replaced = replaceContentBlockBody(next, spec.name, spec.body, "auto");
    if (replaced === null) continue;
    if (replaced !== next) changedBlocks.push(spec.name);
    next = replaced;
  }

  return {
    relPath,
    content: next,
    changed: changedBlocks.length > 0,
    created: false,
    skippedBlocks
  };
}

interface WritePlan {
  relPath: string;
  content: string;
  /** true = 整份生成文件（带文件级哈希）。 */
  generated: boolean;
}

function ensureTrailingNewline(value: string): string {
  return value.endsWith("\n") ? value : value + "\n";
}

async function readIfExists(projectRoot: string, absPath: string, label = "内容整理读取路径"): Promise<string | null> {
  const safePath = await assertSafeInteriorProjectPath(projectRoot, absPath, label);
  const stat = await fs.lstat(safePath).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CliUserError(`${label}不是普通非符号链接文件，已拒绝读取：${absPath}`);
  }
  return await fs.readFile(safePath, "utf8");
}

/**
 * 清掉文件的只读位（Windows 的只读属性表现为无写位），让覆盖与重试可行。
 * 只在缺写位时补写位，不动其他权限；绝不跟随符号链接修改外部文件权限。
 */
async function ensureWritable(projectRoot: string, absPath: string): Promise<void> {
  const safePath = await assertSafeInteriorProjectPath(projectRoot, absPath, "内容整理写入路径");
  const stat = await fs.lstat(safePath).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CliUserError(`内容整理拒绝修改符号链接或非普通文件权限：${absPath}`);
  }
  if (stat.mode & 0o200) return;
  await fs.chmod(safePath, stat.mode | 0o200);
}

async function backupFile(projectRoot: string, relPath: string, backupRoot: string): Promise<void> {
  const absPath = path.join(projectRoot, relPath);
  const safeSource = await assertSafeInteriorProjectPath(projectRoot, absPath, "内容整理备份源文件");
  const sourceStat = await fs.lstat(safeSource).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  });
  if (!sourceStat) return;
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new CliUserError(`内容整理拒绝备份符号链接或非普通文件：${absPath}`);
  }
  const target = path.join(projectRoot, backupRoot, relPath);
  const safeTarget = await assertSafeInteriorProjectPath(projectRoot, target, "内容整理备份目标路径");
  await fs.ensureDir(path.dirname(safeTarget));
  await assertSafeInteriorProjectPath(projectRoot, target, "内容整理备份目标路径");
  // 旧备份可能带着只读位（上一轮失败的遗留），先清掉再覆盖；
  // 源文件只读时 copyFile 的产物也会只读，备份完成后同样清掉，保证失败后可直接重试。
  await ensureWritable(projectRoot, target);
  await fs.copyFile(safeSource, safeTarget);
  await ensureWritable(projectRoot, target);
}

/* ------------------------------ 骨架（仅在文件不存在时使用） ------------------------------ */

export function shotOverviewSkeleton(): string {
  return [
    "# 镜头总表",
    "",
    "> 一行一个镜头，用来看故事的连续顺序、时长与材料情况。下面的表是自动生成的；要补自己的话，写在「人工摘要」区块里。",
    "",
    renderAutoBlock(BLOCK.shotOverview, "| 顺序 | 镜头 | 所属场与组 | 内容 | 目标时长 | 分镜数 | 关键帧 | 视频 | 本轮待看事项 | 打开 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"),
    "",
    renderManualBlock(BLOCK.manualSummary, "（这里写你自己对整片节奏的判断，自动刷新不会覆盖。）"),
    ""
  ].join("\n");
}

export function storyboardOverviewSkeleton(): string {
  return [
    "# 分镜总表",
    "",
    "> 一行一个分镜，用来看每一段画面、关键帧与视频提示词的状态。下面的表是自动生成的；要补自己的话，写在「人工摘要」区块里。",
    "",
    renderAutoBlock(BLOCK.storyboardOverview, "| 顺序 | 分镜 | 所属镜头 | 景别与拍法 | 本段摘要 | 关键帧 | 视频提示词 | 打开 |\n| --- | --- | --- | --- | --- | --- | --- | --- |"),
    "",
    renderManualBlock(BLOCK.manualSummary, "（这里写你自己对分镜节奏的判断，自动刷新不会覆盖。）"),
    ""
  ].join("\n");
}

/** 场总览骨架：新建与旧项目迁移共用这一份，保证迁移项目符合内容树契约。 */
export function sceneOverviewSkeleton(sceneId: string): string {
  return [
    "# " + sceneDirectoryName(sceneId) + " 场总览",
    "",
    "> 这一场包含哪些镜头组、观看顺序如何。下面的表是自动生成的。",
    "",
    "## 这一场讲什么",
    "",
    "（写这一场在故事里的位置与作用。）",
    "",
    "## 对应剧本",
    "",
    "- 剧本文件：`01_概念策划/剧本.md`",
    "- 片段范围：<待补充>",
    "",
    "## 所属镜头组",
    "",
    renderAutoBlock(BLOCK.sceneGroups, "| 镜头组 | 内容 | 镜头数 | 打开 |\n| --- | --- | --- | --- |"),
    ""
  ].join("\n");
}

export function groupOverviewSkeleton(groupId: string): string {
  return [
    "# " + shotGroupDirectoryName(groupId) + " 镜头组总览",
    "",
    "> 这一组包含哪些镜头、观看顺序如何。下面的表是自动生成的。",
    "",
    "## 这一组讲什么",
    "",
    "（写这一组在故事里的位置与作用。）",
    "",
    "## 所属镜头",
    "",
    renderAutoBlock(BLOCK.groupShots, "| 顺序 | 镜头 | 内容 | 分镜数 | 打开 |\n| --- | --- | --- | --- | --- |"),
    ""
  ].join("\n");
}

/** 新建镜头汇总骨架：自动区块交给整理填写；空镜头是合法未完成结构。 */
export function shotSummarySkeleton(shotNumber: number, name: string): string {
  const shotLabelText = "镜头-" + String(shotNumber).padStart(3, "0");
  return [
    "# 镜头 " + String(shotNumber).padStart(3, "0") + "：" + name,
    "",
    "> 所属场与组：待补充",
    "",
    "- 目标时长：15 秒",
    "",
    "## 一、下辖分镜速览",
    "",
    renderAutoBlock(BLOCK.shotSegmentDigest, "| 顺序 | 分镜 | 动作与拍法（一句话） | 关键帧 | 打开 |\n| --- | --- | --- | --- | --- |"),
    "",
    "## 二、图片提示词",
    "",
    renderAutoBlock(BLOCK.shotImagePrompts, "（还没有关键帧。）"),
    "",
    "## 三、完整视频提示词",
    "",
    renderManualBlock(BLOCK.shotIntroduction, "（一句话写清这一镜从哪里开始、到哪里结束；生成整镜时作为总体生成任务使用一次。）"),
    "",
    renderManualBlock(BLOCK.shotPromptBefore, "（整镜共用部分：素材与主体绑定、全局视听风格要求等。整镜介绍不要重复写在这里。）"),
    "",
    renderAutoBlock(BLOCK.shotSegments, "（分镜视频提示词片段还没写齐，暂不能拼装整镜正文。）"),
    "",
    renderManualBlock(BLOCK.shotPromptAfter, "（整镜收束部分：全局风格收束与「无配乐、无字幕」等硬性要求。）"),
    "",
    "### 完整视频提示词预览（自动生成）",
    "",
    renderAutoBlock(BLOCK.shotVideoPromptPreview, "（暂无分镜，补齐分镜后会自动拼装完整视频提示词预览。）"),
    "",
    "## 四、参考图与当前结果",
    "",
    "| 用途 | 版本与候选 | 状态 | 位置 |",
    "| --- | --- | --- | --- |",
    "| 本镜关键帧 | 待补充 | 待补充 | 待补充 |",
    "",
    "## 五、对应剧本片段与必要设定",
    "",
    "- 对应剧本：`01_概念策划/剧本.md`（<片段范围>）",
    "- 人物设定：待补充",
    "- 场景设定：待补充",
    "",
    "## 六、共同要求与生成设置",
    "",
    "**全镜共同要求**",
    "",
    "- 待补充",
    "",
    "## 七、维护信息",
    "",
    "- 稳定标识：待补充",
    "- 分镜标识：待补充",
    "- 关键帧对应：待补充",
    "- 来源：待补充",
    "",
    `> 新建镜头 ${shotLabelText}：补齐分镜前不能进入生成。`
  ].join("\n");
}

/** 新建分镜骨架：固定三段结构，字段用可读命名项。 */
export function storyboardSkeleton(number: number, name: string): string {
  const pad = String(number).padStart(2, "0");
  return [
    `# 分镜-${pad}${name.length > 0 ? `：${name}` : ""}`,
    "",
    "> 所属镜头：待补充 ｜ 顺序：第 " + String(number) + " 段",
    "",
    "## 一、本段画面与动作",
    "",
    "- 景别：待补充",
    "- 机位与角度：待补充",
    "- 画面与动作：待补充",
    "- 运镜类型：固定",
    "- 运镜描述：待补充",
    "- 声音：待补充",
    "- 分镜时长：15 秒",
    "",
    "## 二、本段关键帧",
    "",
    "本段没有独立关键帧。",
    "",
    "## 三、视频提示词",
    "",
    "```text",
    `镜头${number}：待补充本段画面与动作、机位运动与声音。`,
    "```",
    "",
    "## 四、对应剧本、必要设定与前后衔接",
    "",
    "- 剧本：`01_概念策划/剧本.md`（<片段范围>）",
    "- 必要设定：待补充",
    "- 进入本段的状态：待补充",
    "- 离开本段的状态：待补充",
    ""
  ].join("\n");
}

/* ------------------------------ 整理入口 ------------------------------ */

export interface AssembleOptions {
  /** 覆盖被手改过的自动区块（覆盖前备份到 backupDir）。 */
  force?: boolean;
  /** 只计算不写盘（迁移预览与 dry-run 用）。 */
  dryRun?: boolean;
  /** 备份目录，默认 .tmp/content-backup。 */
  backupDir?: string;
  /** 不写备份（新建项目首次整理时没有旧内容可备份）。 */
  skipBackup?: boolean;
  /** 可选目标白名单：提供时仅允许落盘集合内命中的相对路径（不传时 100% 保持原全量行为）。 */
  onlyRelPaths?: ReadonlySet<string>;
}

export interface AssembleChange {
  relPath: string;
  kind: "create" | "update" | "unchanged";
  /** 变动的区块名（整份生成文件为 ["（整份文件）"]）。 */
  blocks: string[];
}

export interface AssembleWriteFailure {
  relPath: string;
  message: string;
}

export interface AssembleResult {
  ok: boolean;
  mode: ContentMode;
  changes: AssembleChange[];
  issues: VerificationIssue[];
  /** 写盘失败清单：多文件整理中途失败时逐项报告，失败后可直接重试。dry-run 恒为空。 */
  writeFailures: AssembleWriteFailure[];
  /** 桌面端 `.cranefilm/shot-overrides.json` 手工锁定提示词镜头摘要（非空时提供，绝不写入 issues）。 */
  lockedOverrides?: LockedShotOverrideSummary[];
}

export interface ExecutionPlatformOptions {
  image: Platform;
  video: Platform;
  aspectRatio?: string;
  imageModel?: string;
  videoModel?: string;
  stylize?: number;
}

export function platformDefaults(
  config: {
    aspect_ratio?: string;
    platforms?: {
      image: { default: Platform; model?: string; stylize?: number };
      video: { default: Platform; model?: string };
    };
  } | null
): ExecutionPlatformOptions {
  const image = config?.platforms?.image.default ?? "gpt-image-2";
  const video = config?.platforms?.video.default ?? "seedance";
  const imageModel = config?.platforms?.image?.model?.trim();
  const stylize = config?.platforms?.image?.stylize;
  return {
    image,
    video,
    aspectRatio: config?.aspect_ratio?.trim() || "16:9",
    ...(imageModel ? { imageModel } : {}),
    videoModel: defaultVideoModelLabel(video, config?.platforms?.video?.model),
    ...(stylize !== undefined ? { stylize } : {})
  };
}

/**
 * 从内容树整理出两张总表、场／组总览、镜头汇总自动区块（含完整视频提示词预览）、
 * `02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、
 * `05_视频生成/00_视频发片提示词总单.md` 与 `06_执行计划/03_剪映后期剪辑清单.md`。
 *
 * 幂等：同样输入重复整理，文件内容逐字不变。
 */
function isVideoPromptAssemblyIssue(issue: VerificationIssue): boolean {
  return (
    issue.code === "content-identity-invalid" &&
    (issue.message.includes("缺少「视频提示词」") ||
      issue.message.includes("「视频提示词」区块里没有代码块") ||
      issue.message.includes("缺少视频提示词代码块") ||
      issue.message.includes("没有视频提示词正文片段"))
  );
}

function isDuplicateIdentityIssue(issue: VerificationIssue): boolean {
  return (
    issue.code === "duplicate-shot-id" ||
    (issue.code === "content-identity-invalid" &&
      (issue.message.includes("对应了多个场目录") || issue.message.includes("对应了多个目录")))
  );
}

export async function assembleContentTree(projectRoot: string, options: AssembleOptions = {}): Promise<AssembleResult> {
  const issues: VerificationIssue[] = [];
  const changes: AssembleChange[] = [];
  const backupDir = options.backupDir ?? path.join(".tmp", "content-backup");
  const force = options.force === true;
  const dryRun = options.dryRun === true;
  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
  const normalizeRelKey = (rel: string): string => {
    const norm = rel.trim().replace(/\\/gu, "/").replace(/\/+/gu, "/").replace(/^\.\//u, "");
    return caseInsensitiveOs ? norm.toLowerCase() : norm;
  };
  const allowedWriteKeys =
    options.onlyRelPaths !== undefined
      ? new Set([...options.onlyRelPaths].map((rel) => normalizeRelKey(rel)))
      : null;
  const isAllowedRelPath = (relPath: string): boolean =>
    allowedWriteKeys === null || allowedWriteKeys.has(normalizeRelKey(relPath));

  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree") {
    return { ok: false, mode: resolution.mode, changes, issues: resolution.issues, writeFailures: [] };
  }
  if (!resolution.contentRootExists) {
    return { ok: false, mode: resolution.mode, changes, issues: resolution.issues, writeFailures: [] };
  }

  const tree = await buildContentTree(projectRoot);
  // 镜内关键帧编号重复（J1）、镜头时长超限、分镜前缀/序号错误、视频提示词缺段、
  // 以及重复镜头/场/镜头组编号冲突随整理输出；
  // 指定 onlyRelPaths 时仅转发落在目标集合内的问题，避免无关未完成草稿阻塞定向对齐/编辑。
  // 其余结构问题仍由 verify 负责（整理会重建骨架，「文件缺失」这类问题在重建后不成立，不能照搬）。
  const isForwardedTreeIssue = (issue: VerificationIssue): boolean =>
    (issue.code === "invalid-keyframe-mapping" && issue.message.includes("重复使用")) ||
    issue.code === "shot-duration-exceeded" ||
    issue.code === "content-segment-prefix-mismatch" ||
    issue.code === "invalid-storyboard-segment-count" ||
    isVideoPromptAssemblyIssue(issue) ||
    isDuplicateIdentityIssue(issue);
  issues.push(
    ...tree.issues.filter(
      (issue) =>
        isForwardedTreeIssue(issue) &&
        (allowedWriteKeys === null || (issue.path !== undefined && isAllowedRelPath(issue.path)))
    )
  );
  const index = await loadMaterialIndex(projectRoot);
  for (const conflict of index.identityConflicts) {
    issues.push({
      code: "media-identity-conflict",
      message:
        "同一对象的素材记录存在多套编号身份（" +
        conflict.identityKeys.join(" 与 ") +
        "）；两套编号并用会让素材状态显示错位，请保留一套（状态暂取最后一条）。",
      path: conflict.canonicalKey
    });
  }
  const { config } = await readProjectConfig(projectRoot);
  const keyframeMode = effectiveKeyframeMode(config);
  const overrides = await readShotOverridesForAssemble(projectRoot);
  const lockedOverrides = collectLockedPromptOverrides(overrides, {
    existingShotIds: new Set(tree.shots.map((shot) => shot.shotId))
  });

  const plans: WritePlan[] = [];
  const blockPlans: Array<{ relPath: string; skeleton: string; specs: BlockSpec[] }> = [];

  blockPlans.push({
    relPath: tree.shotOverviewRelPath,
    skeleton: shotOverviewSkeleton(),
    specs: [{ name: BLOCK.shotOverview, body: renderShotOverviewBody(tree, index, { keyframeMode }) }]
  });
  blockPlans.push({
    relPath: tree.storyboardOverviewRelPath,
    skeleton: storyboardOverviewSkeleton(),
    specs: [{ name: BLOCK.storyboardOverview, body: renderStoryboardOverviewBody(tree, index) }]
  });
  for (const scene of tree.scenes) {
    blockPlans.push({
      relPath: scene.overviewRelPath,
      skeleton: sceneOverviewSkeleton(scene.sceneId),
      specs: [{ name: BLOCK.sceneGroups, body: renderSceneGroupTable(scene, tree) }]
    });
    for (const group of scene.groups) {
      blockPlans.push({
        relPath: group.overviewRelPath,
        skeleton: groupOverviewSkeleton(group.groupId),
        specs: [{ name: BLOCK.groupShots, body: renderGroupShotTable(group, tree) }]
      });
    }
  }
  for (const shot of tree.shots) {
    const allSpecs: BlockSpec[] = [
      { name: BLOCK.shotSegmentDigest, body: renderShotSegmentDigest(shot) },
      { name: BLOCK.shotImagePrompts, body: renderShotImagePrompts(shot) },
      { name: BLOCK.shotSegments, body: renderShotSegments(shot) },
      { name: BLOCK.shotVideoPromptPreview, body: renderShotVideoPromptPreview(shot) }
    ];
    if (shot.document.isSingleFile) {
      const presentSpecs = allSpecs.filter((spec) => getContentBlockBody(shot.document.raw, spec.name, "auto") !== null);
      if (presentSpecs.length > 0) {
        blockPlans.push({
          relPath: shot.relPath,
          skeleton: "",
          specs: presentSpecs
        });
      }
      continue;
    }
    blockPlans.push({
      relPath: shot.relPath,
      skeleton: "",
      specs: allSpecs
    });
  }

  for (const plan of blockPlans) {
    if (!isAllowedRelPath(plan.relPath)) {
      continue;
    }
    const absPath = path.join(projectRoot, plan.relPath);
    const existing = await readIfExists(projectRoot, absPath);
    if (existing === null) {
      if (plan.skeleton.length === 0) {
        issues.push({
          code: "content-tree-incomplete",
          message: "「" + plan.relPath + "」不存在，无法刷新它的自动区块。",
          path: plan.relPath
        });
        continue;
      }
      let content = plan.skeleton;
      for (const spec of plan.specs) {
        const replaced = replaceContentBlockBody(content, spec.name, spec.body, "auto");
        if (replaced !== null) content = replaced;
      }
      plans.push({ relPath: plan.relPath, content: ensureTrailingNewline(content), generated: false });
      changes.push({ relPath: plan.relPath, kind: "create", blocks: plan.specs.map((spec) => spec.name) });
      continue;
    }

    const merged = mergeAutoBlocks(existing, plan.specs, force, plan.relPath, issues);
    if (merged.changed) {
      plans.push({ relPath: plan.relPath, content: ensureTrailingNewline(merged.content), generated: false });
      changes.push({
        relPath: plan.relPath,
        kind: "update",
        blocks: plan.specs.map((spec) => spec.name).filter((name) => !merged.skippedBlocks.includes(name))
      });
    } else {
      changes.push({ relPath: plan.relPath, kind: "unchanged", blocks: [] });
    }
  }

  // 同镜跨分镜关键帧同号时显式报错并跳过冲突条目，避免静默择一。
  const pathConflicts = step4PathConflicts(tree);
  for (const [conflictRelPath, sources] of pathConflicts) {
    issues.push({
      code: "content-identity-invalid",
      message:
        "「" + conflictRelPath + "」被 " + sources.join("、") +
        " 的关键帧声明争用（同一镜头里的关键帧编号重复）；关键帧编号必须整镜连续、跨分镜不重启。改好编号后重新整理。",
      path: conflictRelPath
    });
  }

  const settingRelPath = settingOverviewRelPath();
  if (isAllowedRelPath(settingRelPath)) {
    plans.push({
      relPath: settingRelPath,
      content: stampGeneratedFile(await renderSettingOverview(projectRoot)),
      generated: true
    });
  }
  const step4RelPath = step4PromptSheetRelPath();
  if (isAllowedRelPath(step4RelPath)) {
    plans.push({
      relPath: step4RelPath,
      content: stampGeneratedFile(renderStep4PromptSheet(tree, config, index, overrides)),
      generated: true
    });
  }
  const step5RelPath = step5PromptSheetRelPath();
  if (isAllowedRelPath(step5RelPath)) {
    plans.push({
      relPath: step5RelPath,
      content: stampGeneratedFile(renderStep5PromptSheet(tree, config, index, overrides)),
      generated: true
    });
  }
  const step6RelPath = step6EdlRelPath();
  if (isAllowedRelPath(step6RelPath)) {
    const edlEntries = await extractEdlEntries(projectRoot, tree);
    plans.push({
      relPath: step6RelPath,
      content: stampGeneratedFile(renderJianyingEdlMarkdown(edlEntries)),
      generated: true
    });
  }

  // 硬护栏：整理只允许写 Markdown 文件，拒绝 _媒体/，且拒绝在 04_关键帧生成/ 或 05_视频生成/ 任意子目录内写入。
  for (const plan of plans) {
    const segments = plan.relPath.split(/[\\/]/u).filter(Boolean);
    if (!plan.relPath.toLowerCase().endsWith(".md")) {
      throw new Error("content assemble 拒绝写入非 Markdown 文件：" + plan.relPath);
    }
    if (segments.includes("_媒体")) {
      throw new Error("content assemble 拒绝写入 _媒体/ 目录：" + plan.relPath);
    }
    if (
      (segments[0] === STEP_DIR_BY_NUMBER[4] || segments[0] === STEP_DIR_BY_NUMBER[5]) &&
      segments.length > 2
    ) {
      throw new Error("content assemble 拒绝在发片目录子目录内写入文件：" + plan.relPath);
    }
  }

  for (const plan of plans) {
    if (plan.generated) {
      const absPath = path.join(projectRoot, plan.relPath);
      const existing = await readIfExists(projectRoot, absPath);
      if (existing === null) {
        changes.push({ relPath: plan.relPath, kind: "create", blocks: ["（整份文件）"] });
        continue;
      }
      const recorded = readGeneratedFileHash(existing);
      const current = stripGeneratedFileHash(existing);
      const next = stripGeneratedFileHash(plan.content);
      const normalizedCurrent = stripTrailingNewlines(current);
      const normalizedNext = stripTrailingNewlines(next);
      if (recorded === null) {
        if (normalizedCurrent === normalizedNext) {
          changes.push({ relPath: plan.relPath, kind: "unchanged", blocks: [] });
          continue;
        }
        if (!force) {
          issues.push({
            code: "content-summary-manual-drift",
            message:
              "「" + plan.relPath + "」没有生成标记，像是人工写的；刷新默认不覆盖。要覆盖请显式加 --force（覆盖前会备份到 .tmp/）。",
            path: plan.relPath
          });
          changes.push({ relPath: plan.relPath, kind: "unchanged", blocks: [] });
          continue;
        }
        changes.push({ relPath: plan.relPath, kind: "update", blocks: ["（整份文件）"] });
        continue;
      }
      if (recorded !== sha256(normalizedCurrent)) {
        if (!force) {
          issues.push({
            code: "content-summary-manual-drift",
            message:
              "「" + plan.relPath + "」生成后被手工改过；刷新默认不覆盖。要覆盖请显式加 --force（覆盖前会备份到 .tmp/）。",
            path: plan.relPath
          });
          changes.push({ relPath: plan.relPath, kind: "unchanged", blocks: [] });
          continue;
        }
        changes.push({ relPath: plan.relPath, kind: "update", blocks: ["（整份文件）"] });
        continue;
      }
      if (normalizedCurrent === normalizedNext) {
        changes.push({ relPath: plan.relPath, kind: "unchanged", blocks: [] });
        continue;
      }
      changes.push({ relPath: plan.relPath, kind: "update", blocks: ["（整份文件）"] });
      continue;
    }
    changes.push({ relPath: plan.relPath, kind: "create", blocks: [] });
  }

  // 逐项写盘：一项失败（如只读文件的 EPERM）记录原因并继续写其余文件，
  // 不再半途中断；目标与备份的只读位在写前已清，失败后可直接重试。
  const writeFailures: AssembleWriteFailure[] = [];
  if (!dryRun) {
    const changedPlans = plans.filter((plan) => {
      if (!isAllowedRelPath(plan.relPath)) {
        return false;
      }
      const change = changes.find((entry) => entry.relPath === plan.relPath);
      return change !== undefined && change.kind !== "unchanged";
    });
    if (changedPlans.length > 0 && !options.skipBackup) {
      await assertSafeInteriorProjectPath(projectRoot, path.join(projectRoot, backupDir), "内容整理备份目录");
    }
    for (const plan of changedPlans) {
      const absPath = path.join(projectRoot, plan.relPath);
      try {
        if (!options.skipBackup) {
          await backupFile(projectRoot, plan.relPath, backupDir);
        }
        await assertSafeInteriorProjectPath(projectRoot, absPath, "内容整理写入路径");
        await fs.ensureDir(path.dirname(absPath));
        await ensureWritable(projectRoot, absPath);
        await atomicWriteUtf8WithRetry(projectRoot, absPath, plan.content);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeFailures.push({ relPath: plan.relPath, message });
        issues.push({
          code: "content-write-failed",
          message: "「" + plan.relPath + "」写入失败：" + message + "。其余文件已照常写入；处理后可直接重新整理。",
          path: plan.relPath
        });
      }
    }
  }

  // 汇总 changes 里重复登记的项合并成一条（同一文件只保留最具体的一次）。
  const merged = new Map<string, AssembleChange>();
  for (const change of changes) {
    const existing = merged.get(change.relPath);
    if (!existing || (existing.kind === "unchanged" && change.kind !== "unchanged")) {
      merged.set(change.relPath, change);
    }
  }

  const isBlockingAssemblyIssue = (issue: VerificationIssue): boolean =>
    issue.code === "content-tree-incomplete" ||
    issue.code === "content-block-marker-invalid" ||
    issue.code === "content-segment-prefix-mismatch" ||
    issue.code === "invalid-storyboard-segment-count" ||
    (issue.code === "invalid-keyframe-mapping" && issue.message.includes("重复使用")) ||
    (issue.code === "content-identity-invalid" && issue.message.includes("关键帧声明争用")) ||
    issue.code === "shot-duration-exceeded" ||
    isVideoPromptAssemblyIssue(issue) ||
    isDuplicateIdentityIssue(issue);

  return {
    ok: issues.every((issue) => !isBlockingAssemblyIssue(issue)) && writeFailures.length === 0,
    mode: resolution.mode,
    changes: [...merged.values()].sort((left, right) => compareDeterministic(left.relPath, right.relPath)),
    issues,
    writeFailures,
    ...(lockedOverrides.length > 0 ? { lockedOverrides } : {})
  };
}

/* ------------------------------ 一致性检查 ------------------------------ */

export interface ConsistencyCheckResult {
  issues: VerificationIssue[];
}

function extractCopyablePrompt(content: string): string | null {
  return extractCopyablePromptFromMarkdown(content);
}

/**
 * 04／05 执行文件整份新鲜度：执行文件是内容树的整份渲染产物（带文件级哈希），
 * 正文改动后（如画面与动作、展示名、提示词、素材状态）若没有重新整理，这里与
 * 当前渲染逐字比对就能发现，不再只盯提示词区块。
 *
 * 两类文件跳过：没有生成标记的（像是人工写的）；生成标记与正文不符的（被人手改过，
 * 覆盖与否由 assemble --force 决定，不在这里替用户下判断）。
 */
export interface ExecutionFreshnessScope {
  includeStep2?: boolean;
  includeStep4?: boolean;
  includeStep5?: boolean;
  includeStep6?: boolean;
  config?: ProjectConfig | null;
  overrides?: ShotOverridesForAssemble | null;
}

export async function checkExecutionFileFreshness(
  projectRoot: string,
  tree: ContentTree,
  index: MaterialIndex,
  _platforms: ExecutionPlatformOptions,
  issues: VerificationIssue[],
  /** 保留向后兼容参数位置（争用报错由调用方显式给出）。 */
  _pathConflicts?: ReadonlyMap<string, unknown>,
  scope?: ExecutionFreshnessScope
): Promise<void> {
  const includeStep2 = scope?.includeStep2 !== false;
  const includeStep4 = scope?.includeStep4 !== false;
  const includeStep5 = scope?.includeStep5 !== false;
  const includeStep6 = scope?.includeStep6 !== false;
  const config = scope?.config !== undefined ? scope.config : (await readProjectConfig(projectRoot)).config;
  const overrides = scope?.overrides !== undefined ? scope.overrides : await readShotOverridesForAssemble(projectRoot);
  const rendered: Array<{ relPath: string; content: string }> = [];

  if (includeStep2) {
    rendered.push({
      relPath: settingOverviewRelPath(),
      content: await renderSettingOverview(projectRoot)
    });
  }
  if (includeStep4) {
    rendered.push({
      relPath: step4PromptSheetRelPath(),
      content: renderStep4PromptSheet(tree, config, index, overrides)
    });
  }
  if (includeStep5) {
    rendered.push({
      relPath: step5PromptSheetRelPath(),
      content: renderStep5PromptSheet(tree, config, index, overrides)
    });
  }
  if (includeStep6) {
    const edlEntries = await extractEdlEntries(projectRoot, tree);
    rendered.push({
      relPath: step6EdlRelPath(),
      content: renderJianyingEdlMarkdown(edlEntries)
    });
  }

  for (const plan of rendered) {
    const absPath = path.join(projectRoot, plan.relPath);
    const existing = await readIfExists(projectRoot, absPath, "发片总单新鲜度检查路径");
    if (existing === null) continue;
    const recorded = readGeneratedFileHash(existing);
    if (recorded === null) continue;
    const body = stripGeneratedFileHash(existing);
    if (recorded !== sha256(stripTrailingNewlines(body))) continue;
    if (stripTrailingNewlines(body) !== stripTrailingNewlines(stripGeneratedFileHash(plan.content))) {
      issues.push({
        code: "content-execution-stale",
        message:
          "「" + plan.relPath + "」与内容树当前正文不一致（正文或素材状态改过之后没有重新整理）；请重新整理（content assemble）。自动区块被手改时需 content assemble --force（覆盖前会备份到 .tmp/），不要手改总单文件。",
        path: plan.relPath
      });
    }
  }
}

function parseDispatchSectionsFromSheet(sheetContent: string): Map<string, string> {
  const byShotId = new Map<string, string>();
  const lines = normalizeLf(sheetContent).split("\n");
  let activeShotId: string | null = null;
  let buffer: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (const line of lines) {
    if (activeShotId === null) {
      const startMatch = line.match(/^<!--\s*avw:dispatch:start\s+([^>]+?)\s*-->\s*$/u);
      if (!startMatch) continue;
      const shotMatch = (startMatch[1] ?? "").match(/\bshot=([^\s>]+)/u);
      activeShotId = shotMatch?.[1] ?? "";
      buffer = [];
      fence = null;
      continue;
    }
    const updated = updateCodeFenceState(line, fence);
    fence = updated.next;
    if (updated.isFenceLine) {
      buffer.push(line);
      continue;
    }
    if (fence === null && /^<!--\s*avw:dispatch:end\s*-->\s*$/u.test(line)) {
      if (activeShotId) {
        byShotId.set(activeShotId, buffer.join("\n"));
      }
      activeShotId = null;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  return byShotId;
}

/**
 * 内容树、汇总、设定总表与发片总单的一致性检查。
 *
 * 只报差异，不写盘；用于 verify 与整理后的自检。
 */
export async function checkContentConsistency(projectRoot: string): Promise<ConsistencyCheckResult> {
  const issues: VerificationIssue[] = [];
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree") return { issues: resolution.issues };
  issues.push(...resolution.issues);
  if (!resolution.contentRootExists) return { issues };

  const tree = await buildContentTree(projectRoot);
  // 内容树结构缺陷（缺镜头汇总文件、非法文件名、重复编号、块标记异常等）与关键帧编号重复都在 content check 显式报错。
  const structuralCheckCodes = new Set([
    "content-tree-missing",
    "content-tree-incomplete",
    "content-identity-invalid",
    "content-block-marker-invalid",
    "content-segment-prefix-mismatch",
    "duplicate-shot-id",
    "shot-duration-exceeded"
  ]);
  issues.push(
    ...tree.issues.filter(
      (issue) =>
        structuralCheckCodes.has(issue.code) ||
        (issue.code === "invalid-keyframe-mapping" && issue.message.includes("重复使用"))
    )
  );
  const index = await loadMaterialIndex(projectRoot);
  for (const conflict of index.identityConflicts) {
    issues.push({
      code: "media-identity-conflict",
      message:
        "同一对象的素材记录存在多套编号身份（" +
        conflict.identityKeys.join(" 与 ") +
        "）；两套编号并用会让素材状态显示错位，请保留一套（状态暂取最后一条）。",
      path: conflict.canonicalKey
    });
  }
  const { config } = await readProjectConfig(projectRoot);
  const keyframeMode = effectiveKeyframeMode(config);
  const overrides = await readShotOverridesForAssemble(projectRoot);
  // 同镜关键帧同号的争用路径无法唯一渲染：跳过逐字比对，改报可读的冲突错误。
  const pathConflicts = step4PathConflicts(tree);
  for (const [conflictRelPath, sources] of pathConflicts) {
    issues.push({
      code: "content-identity-invalid",
      message:
        "「" + conflictRelPath + "」被 " + sources.join("、") +
        " 的关键帧声明争用（同一镜头里的关键帧编号重复）；关键帧编号必须整镜连续、跨分镜不重启。改好编号后重新整理。",
      path: conflictRelPath
    });
  }
  await checkExecutionFileFreshness(projectRoot, tree, index, platformDefaults(config), issues, pathConflicts, {
    config,
    overrides
  });

  const overviewSpecs: Array<{ relPath: string; name: string; body: string }> = [
    { relPath: tree.shotOverviewRelPath, name: BLOCK.shotOverview, body: renderShotOverviewBody(tree, index, { keyframeMode }) },
    { relPath: tree.storyboardOverviewRelPath, name: BLOCK.storyboardOverview, body: renderStoryboardOverviewBody(tree, index) }
  ];
  for (const scene of tree.scenes) {
    overviewSpecs.push({ relPath: scene.overviewRelPath, name: BLOCK.sceneGroups, body: renderSceneGroupTable(scene, tree) });
    for (const group of scene.groups) {
      overviewSpecs.push({ relPath: group.overviewRelPath, name: BLOCK.groupShots, body: renderGroupShotTable(group, tree) });
    }
  }
  for (const shot of tree.shots) {
    overviewSpecs.push({ relPath: shot.relPath, name: BLOCK.shotSegmentDigest, body: renderShotSegmentDigest(shot) });
    overviewSpecs.push({ relPath: shot.relPath, name: BLOCK.shotImagePrompts, body: renderShotImagePrompts(shot) });
    overviewSpecs.push({ relPath: shot.relPath, name: BLOCK.shotSegments, body: renderShotSegments(shot) });
    overviewSpecs.push({ relPath: shot.relPath, name: BLOCK.shotVideoPromptPreview, body: renderShotVideoPromptPreview(shot) });
  }

  const checkedMarkerPaths = new Set<string>();
  const shotRelPaths = new Set(tree.shots.map((shot) => shot.relPath));
  for (const spec of overviewSpecs) {
    const absPath = path.join(projectRoot, spec.relPath);
    const content = await readIfExists(projectRoot, absPath, "内容一致性检查路径");
    if (content === null) continue;
    if (!shotRelPaths.has(spec.relPath) && !checkedMarkerPaths.has(spec.relPath)) {
      checkedMarkerPaths.add(spec.relPath);
      const parsedBlocks = parseContentBlocks(content, spec.relPath);
      issues.push(...parsedBlocks.issues);
    }
    const body = getContentBlockBody(content, spec.name, "auto");
    if (body === null) continue;
    const expected = stripTrailingNewlines(spec.body);
    const actual = stripTrailingNewlines(stripBlockHash(body));
    if (actual !== expected) {
      issues.push({
        code: "content-summary-stale",
        message:
          "「" + spec.relPath + "」的自动区块「" + spec.name + "」与内容树不一致；正文改过之后要重新整理（content assemble）。",
        path: spec.relPath
      });
    }
  }

  const shotsWithStoryboards = tree.shots.filter((shot) => shot.storyboards.length > 0);
  if (shotsWithStoryboards.length > 0) {
    const sheetRelPath = step5PromptSheetRelPath();
    const sheetAbsPath = path.join(projectRoot, ...sheetRelPath.split("/"));
    const sheetContent = await readIfExists(projectRoot, sheetAbsPath, "视频发片总单检查路径");
    if (sheetContent === null) {
      issues.push({
        code: "content-execution-stale",
        message: "缺少视频发片提示词总单「" + sheetRelPath + "」；请重新整理（content assemble）。",
        path: sheetRelPath
      });
    } else {
      const sectionsByShot = parseDispatchSectionsFromSheet(sheetContent);
      for (const shot of shotsWithStoryboards) {
        const section = sectionsByShot.get(shot.shotId);
        if (section === undefined) {
          issues.push({
            code: "content-execution-stale",
            message: "镜头 " + shotLabel(shot) + " 在「" + sheetRelPath + "」中缺少发片分段；请重新整理（content assemble）。",
            path: `${sheetRelPath}#${shot.shotId}`
          });
          continue;
        }
        if (isManualPromptOverrideActive(overrides?.shots?.[shot.shotId]?.video)) {
          continue;
        }
        const copyable = extractCopyablePrompt(section);
        const expected = shot.assembly.text;
        if (copyable === null) {
          issues.push({
            code: "content-summary-execution-mismatch",
            message: "「" + sheetRelPath + "#" + shot.shotId + "」没有「#### 可复制提示词」区块；请运行 content assemble --force 恢复。",
            path: `${sheetRelPath}#${shot.shotId}`
          });
          continue;
        }
        if (expected !== null && stripTrailingNewlines(copyable) !== stripTrailingNewlines(expected)) {
          issues.push({
            code: "content-summary-execution-mismatch",
            message:
              "「" + sheetRelPath + "#" + shot.shotId + "」的可复制提示词与镜头汇总的整镜正文不是逐字一致；请重新整理（content assemble）。",
            path: `${sheetRelPath}#${shot.shotId}`
          });
        }
      }
    }
  }

  return { issues };
}

/** 整理结果的可读摘要（命令行输出用）。 */
export function renderAssembleSummary(result: AssembleResult): string {
  const lines: string[] = [];
  const created = result.changes.filter((change) => change.kind === "create");
  const updated = result.changes.filter((change) => change.kind === "update");
  const unchanged = result.changes.filter((change) => change.kind === "unchanged");
  lines.push("内容树整理结果");
  lines.push("  新增 " + String(created.length) + " 个文件，更新 " + String(updated.length) + " 个文件，未变 " + String(unchanged.length) + " 个文件。");
  for (const change of created) lines.push("  + " + change.relPath);
  for (const change of updated) lines.push("  * " + change.relPath);
  if (result.writeFailures.length > 0) {
    lines.push("  写入成功 " + String(result.changes.length - result.writeFailures.length) + " 个，未写 " + String(result.writeFailures.length) + " 个：");
    for (const failure of result.writeFailures) {
      lines.push("  x " + failure.relPath + "（" + failure.message + "）");
    }
  }
  if (result.issues.length > 0) {
    lines.push("  需要注意 " + String(result.issues.length) + " 条：");
    for (const issue of result.issues) {
      lines.push("  ! [" + issue.code + "] " + issue.message);
    }
  }
  if (result.lockedOverrides && result.lockedOverrides.length > 0) {
    lines.push(
      "  提示：以下 " +
        String(result.lockedOverrides.length) +
        " 个镜头已在桌面端手工锁定提示词（.cranefilm/shot-overrides.json），上游分镜修改不会自动覆盖锁定文案，如需同步请在桌面端核对合并或解锁："
    );
    for (const item of result.lockedOverrides) {
      const parts: string[] = [];
      if (item.lockedKeyframeIds.length > 0) {
        parts.push("关键帧 " + item.lockedKeyframeIds.join("、"));
      }
      if (item.videoPromptLocked) {
        parts.push("视频提示词");
      }
      lines.push("  * " + item.shotId + "：" + parts.join("；"));
    }
  }
  return lines.join("\n");
}
