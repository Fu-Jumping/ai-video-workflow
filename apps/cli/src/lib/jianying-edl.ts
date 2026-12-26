import fs from "fs-extra";
import path from "node:path";

import { CONTENT_ROOT_DIRECTORY, STEP6_EDL_FILE, STEP_DIR_BY_NUMBER } from "./constants.js";
import { shotSortKey, type ContentTree, type ContentTreeShot } from "./content-tree.js";
import { assertNoSymlinkInsideRoot, compareCodePoints } from "./fs-utils.js";
import type { EdlEntry } from "./types.js";

/* ------------------------------------------------------------------ *
 * 剪映后期剪辑清单（EDL）：从内容树自动提取后期剪辑、叠化、切黑、字幕等交接事项
 * ------------------------------------------------------------------ */

const EDL_MARKER_PATTERN =
  /剪映|后期剪辑|后期叠加|后期[^，。；;\n]{0,12}(?:添加|完成|制作|处理|软件|切黑|拼贴)|黑场渐亮|黑场[^。；;\n]{0,18}(?:渐亮|亮起)|渐亮过渡|叠化|日期字幕|日期小字|素白[^，。；;\n]{0,8}(?:字样|小字)|切黑|片名|拼贴|(?:剪映|后期|剪辑|成片)[^，。；;\n]{0,12}复用|复用(?!\s*(?:本段|本镜|上一镜|前序)?\s*关键帧)[^，。；;\n]{0,12}(?:片段|视频(?!模型)|成片|镜头)|不让[^，。；;\n]{0,8}模型(?:重复)?生成|模型(?:绝)?不(?:重复)?生成/u;

const SHOT_REF_PATTERN = /镜头[-_ ]?(\d{1,4})([a-z])?/iu;

const SKIPPED_H2_PATTERN =
  /^##\s+(?:文件用途|对应剧本|目前状态|内容顺序|本场[“"']?一图一标记|本场关键帧|二[、.．]?\s*关键帧|四[、.．]?\s*参考图|五[、.．]?\s*对应剧本|七[、.．]?\s*维护信息)/u;

const SHOT_PRIMARY_H2_PATTERN = /^##\s+(?:六[、.．]?\s*共同要求|.*(?:剪映|后期|剪辑))/u;
const OVERVIEW_DEDICATED_H2_PATTERN = /^##\s+.*(?:剪映|后期|剪辑|必须衔接)/u;

const IGNORED_BLOCKQUOTE_PATTERN =
  /^\s*>\s*(?:\*\*)?(?:所属镜头|目标时长|这一镜讲什么|严格遵循|本段没有单独关键帧|沿用哪一张关键帧|按需选点判定|当前结果|一场戏的入口|这一场|这一组|本文件由|素材版本)/u;

const IGNORED_TASK_CHECKBOX_PATTERN = /^\s*[-*]\s*\[[ xX]\]/u;

const IGNORED_METADATA_BULLET_PATTERN =
  /^\s*(?:[-*]|\d+\.)\s*(?:\*\*|`)?(?:(?:镜头组-\d+|镜头-\d+|分镜-\d+)(?:\*\*|`)?\s*[（(][^）)]*[）)]\s*(?:\*\*)?\s*[：:]|(?:对应剧本|剧本|来源|必要设定|人物设定|场景设定|道具设定|选择理由|进入本段的状态|离开本段的状态|进入这一组[^：:]*|离开这一组[^：:]*)(?:\*\*)?\s*[：:]|拍法(?:\*\*)?\s*[：:]\s*绝对静止)/u;

export function step6EdlRelPath(): string {
  return path.posix.join(STEP_DIR_BY_NUMBER[6], STEP6_EDL_FILE);
}

/** 仅用于关键字与类别匹配前剥离 Markdown 链接目标和文件名，避免文件名中的「叠化」等字触发误判。 */
function stripLinksAndFileNamesForMatch(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]+\)/gu, (_, label: string) =>
      /\.(?:md|png|jpg|jpeg|webp)$/iu.test(label.trim()) ? "" : label.trim()
    )
    .replace(/`[^`\r\n]*\.(?:md|png|jpg|jpeg|webp)`/giu, "")
    .replace(/(?:[A-Za-z0-9_\u4e00-\u9fa5./-]+\.(?:md|png|jpg|jpeg|webp))/giu, "");
}

function classifyEdlCategory(text: string): EdlEntry["category"] {
  const clean = stripLinksAndFileNamesForMatch(text);
  if (
    /拼贴|(?:剪映|后期|剪辑|成片)[^，。；;\n]{0,12}复用|复用(?!\s*(?:本段|本镜|上一镜|前序)?\s*关键帧)[^，。；;\n]{0,12}(?:片段|视频(?!模型)|成片|镜头)|不让[^，。；;\n]{0,8}模型(?:重复)?生成|模型(?:绝)?不(?:重复)?生成/u.test(
      clean
    )
  ) {
    return "片段拼贴复用";
  }
  if (/黑场|黑场[^。；;\n]{0,18}(?:渐亮|亮起)|渐亮过渡|切黑/u.test(clean)) {
    return "黑场/渐亮/切黑";
  }
  if (/日期字幕|日期小字|(?:素白[^，。；;\n]{0,8}|[“「][^”」]{1,12}[”」]\s*)(?:字样|小字)|片名|字幕/u.test(clean)) {
    return "日期/字幕/片名";
  }
  if (/叠化|转场/u.test(clean)) {
    return "转场/叠化";
  }
  return "后期包装";
}

function extractEditorialTopics(text: string): Set<string> {
  const clean = stripLinksAndFileNamesForMatch(text);
  const topics = new Set<string>();
  if (/叠化/u.test(clean)) topics.add("dissolve");
  if (/黑场|黑场[^。；;\n]{0,18}(?:渐亮|亮起)|渐亮过渡|切黑/u.test(clean)) topics.add("fade_black");
  if (/日期字幕|日期小字|(?:素白[^，。；;\n]{0,8}|[“「][^”」]{1,12}[”」]\s*)(?:字样|小字)|片名|字幕/u.test(clean)) {
    topics.add("subtitle");
  }
  if (/拼贴|回头|复用/u.test(clean)) topics.add("splice");
  if (/转场/u.test(clean)) topics.add("transition");
  return topics;
}

function extractQuotedSubtitles(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      found.push(trimmed);
    }
  };
  for (const m of text.matchAll(/《([^》]{1,20})》/gu)) {
    if (m[1]) add(m[1]);
  }
  for (const m of text.matchAll(/[“「]([^”」]{2,12})[”」]\s*(?:日期|素白)?(?:小字|字样|字幕|片名)/gu)) {
    if (m[1]) add(m[1]);
  }
  for (const m of text.matchAll(/(正月初[一二三四五六七八九十]|腊月[二三]十|次日(?:上午|清晨|早晨)|除夕)(?=(?:日期|素白)?(?:小字|字样|字幕))/gu)) {
    if (m[1]) add(m[1]);
  }
  return found;
}

function cleanDescription(text: string): string {
  return text
    .replace(/^\s*(?:>\s*)+(?:(?:[-*]|\d+\.)\s*)?/u, "")
    .replace(/^\s*(?:[-*]|\d+\.)\s*/u, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/gu, (_, label: string) => label.trim())
    .replace(/\*\*/gu, "")
    .replace(/`/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/[；;]+$/u, "")
    .trim();
}

function normalizeForDedup(text: string): string {
  return text.replace(/[\s，。；;：:、（）()“”"'《》]/gu, "").toLowerCase();
}

function splitByCharsOutsidePairs(text: string, breaks: ReadonlySet<string>, keepDelimiter: boolean): string[] {
  const parts: string[] = [];
  let buf = "";
  let parenDepth = 0;
  let quoteDepth = 0;
  for (const ch of text) {
    if (ch === "（" || ch === "(") {
      parenDepth += 1;
      buf += ch;
    } else if (ch === "）" || ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      buf += ch;
    } else if (ch === "“" || ch === "「" || ch === "『") {
      quoteDepth += 1;
      buf += ch;
    } else if (ch === "”" || ch === "」" || ch === "』") {
      quoteDepth = Math.max(0, quoteDepth - 1);
      buf += ch;
    } else if (parenDepth === 0 && quoteDepth === 0 && breaks.has(ch)) {
      if (keepDelimiter) buf += ch;
      const trimmed = buf.trim();
      if (trimmed.length > 0) parts.push(trimmed);
      buf = "";
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

const SENTENCE_BREAKS = new Set(["。", "；", ";"]);
const COMMA_BREAKS = new Set(["，", ","]);

function splitSentences(text: string): string[] {
  return splitByCharsOutsidePairs(text, SENTENCE_BREAKS, true);
}

function splitCommaClauses(text: string): string[] {
  return splitByCharsOutsidePairs(text, COMMA_BREAKS, false);
}

interface ScannedLine {
  text: string;
  sectionHeading: string;
}

interface CommonMarkFenceState {
  char: "`" | "~";
  len: number;
}

function stepCommonMarkFence(
  state: CommonMarkFenceState | null,
  line: string
): { state: CommonMarkFenceState | null; isFenceLine: boolean } {
  const matched = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (!matched) return { state, isFenceLine: false };
  const marker = matched[1]!;
  const char = marker[0] as "`" | "~";
  const len = marker.length;
  const rest = matched[2] ?? "";
  if (!state) {
    if (char === "`" && rest.includes("`")) {
      return { state, isFenceLine: false };
    }
    return { state: { char, len }, isFenceLine: true };
  }
  if (char === state.char && len >= state.len && rest.trim().length === 0) {
    return { state: null, isFenceLine: true };
  }
  return { state, isFenceLine: false };
}

const AUTO_SINGLE_LINE_RE = /^<!--\s*avw:auto:start\b[^>]*-->[\s\S]*<!--\s*avw:auto:end\b[^>]*-->$/u;
const AUTO_START_LINE_RE = /^<!--\s*avw:auto:start\b[^>]*-->$/u;
const AUTO_END_LINE_RE = /^<!--\s*avw:auto:end\b[^>]*-->$/u;
const MANUAL_NEG_SINGLE_LINE_RE = /^<!--\s*avw:manual:start\s+name=自定义负面约束\s*-->[\s\S]*<!--\s*avw:manual:end\b[^>]*-->$/u;
const MANUAL_NEG_START_LINE_RE = /^<!--\s*avw:manual:start\s+name=自定义负面约束\s*-->$/u;
const MANUAL_NEG_END_LINE_RE = /^<!--\s*avw:manual:end\s+name=自定义负面约束\s*-->$/u;

function stripNonManualBlocks(content: string): ScannedLine[] {
  const result: ScannedLine[] = [];
  let inAutoBlock = false;
  let inSkippedManualBlock = false;
  let fenceState: CommonMarkFenceState | null = null;
  let inSkippedSection = false;
  let currentH2 = "";

  const normalized = content.replace(/^\uFEFF/u, "");
  for (const rawLine of normalized.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    const wasInFence = fenceState !== null;
    const fenceStep = stepCommonMarkFence(fenceState, rawLine);
    fenceState = fenceStep.state;
    if (wasInFence || fenceStep.isFenceLine) {
      continue;
    }
    if (AUTO_SINGLE_LINE_RE.test(trimmed)) {
      continue;
    }
    if (AUTO_START_LINE_RE.test(trimmed)) {
      inAutoBlock = true;
      continue;
    }
    if (AUTO_END_LINE_RE.test(trimmed)) {
      inAutoBlock = false;
      continue;
    }
    if (inAutoBlock) continue;
    if (MANUAL_NEG_SINGLE_LINE_RE.test(trimmed)) {
      continue;
    }
    if (MANUAL_NEG_START_LINE_RE.test(trimmed)) {
      inSkippedManualBlock = true;
      continue;
    }
    if (MANUAL_NEG_END_LINE_RE.test(trimmed)) {
      inSkippedManualBlock = false;
      continue;
    }
    if (inSkippedManualBlock) continue;
    if (/^##\s+/u.test(trimmed)) {
      currentH2 = trimmed;
      inSkippedSection = SKIPPED_H2_PATTERN.test(trimmed);
      continue;
    }
    if (/^#{1,6}\s+/u.test(trimmed)) {
      if (/^#\s+/u.test(trimmed)) {
        currentH2 = "";
        inSkippedSection = false;
      }
      continue;
    }
    if (inSkippedSection) continue;
    if (trimmed.length === 0) continue;
    if (/^<!--[\s\S]*-->$/u.test(trimmed)) continue;
    // 跳过所有 Markdown 表格行（含表头、分隔行与数据行）
    if (/^\|/u.test(trimmed)) continue;
    // 跳过文件顶部（首个 `##` 之前）的引导性引用说明块
    if (currentH2 === "" && /^\s*>/u.test(rawLine)) continue;
    if (IGNORED_BLOCKQUOTE_PATTERN.test(rawLine)) continue;
    if (IGNORED_TASK_CHECKBOX_PATTERN.test(rawLine)) continue;
    if (IGNORED_METADATA_BULLET_PATTERN.test(rawLine)) continue;
    result.push({ text: rawLine, sectionHeading: currentH2 });
  }
  return result;
}

function findReferencedShotId(text: string): string | null {
  const matched = text.match(SHOT_REF_PATTERN);
  if (!matched) return null;
  const num = Number(matched[1]);
  const suffix = (matched[2] ?? "").toLowerCase();
  return `shot-${String(num).padStart(3, "0")}${suffix}`;
}

type TargetKind = "shot" | "storyboard" | "group-overview" | "scene-overview";

function computePriority(kind: TargetKind, sectionHeading: string): number {
  if (kind === "shot") {
    return SHOT_PRIMARY_H2_PATTERN.test(sectionHeading) ? 1 : 2;
  }
  if (kind === "storyboard") {
    return 2;
  }
  return OVERVIEW_DEDICATED_H2_PATTERN.test(sectionHeading) ? 3 : 4;
}

function extractCandidateTexts(line: string, priority: number): string[] {
  const trimmed = line.trim();
  const isBullet = /^(?:[-*]|\d+\.)\s+/u.test(trimmed);
  const sentences = splitSentences(trimmed);
  const matchedSentences = sentences.filter((s) => EDL_MARKER_PATTERN.test(stripLinksAndFileNamesForMatch(s)));
  if (matchedSentences.length === 0) return [];

  if (priority >= 4) {
    const concise: string[] = [];
    for (const sentence of matchedSentences) {
      if (sentence.length <= 90) {
        concise.push(sentence);
        continue;
      }
      const commaClauses = splitCommaClauses(sentence).filter((c) =>
        EDL_MARKER_PATTERN.test(stripLinksAndFileNamesForMatch(c))
      );
      if (commaClauses.length > 0) {
        concise.push(...commaClauses);
      } else {
        concise.push(sentence);
      }
    }
    return concise;
  }

  if (isBullet && matchedSentences.length > 1) {
    return [matchedSentences.join("")];
  }
  return matchedSentences;
}

interface RawEdlCandidate extends EdlEntry {
  priority: number;
  sortValue: number;
  explicitShotRef: boolean;
  topics: Set<string>;
  quotedSubtitles: string[];
  sequenceIndex: number;
}

export async function extractEdlEntries(projectRoot: string, tree: ContentTree): Promise<EdlEntry[]> {
  const shotById = new Map<string, ContentTreeShot>();
  const shotByRelPath = new Map<string, ContentTreeShot>();
  const firstShotByGroupOverview = new Map<string, ContentTreeShot>();
  const firstShotBySceneOverview = new Map<string, ContentTreeShot>();

  for (const scene of tree.scenes) {
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        shotById.set(shot.shotId, shot);
        shotByRelPath.set(shot.relPath, shot);
        for (const sb of shot.storyboards) {
          if (!shotByRelPath.has(sb.relPath)) {
            shotByRelPath.set(sb.relPath, shot);
          }
        }
        if (!firstShotByGroupOverview.has(group.overviewRelPath)) {
          firstShotByGroupOverview.set(group.overviewRelPath, shot);
        }
        if (!firstShotBySceneOverview.has(scene.overviewRelPath)) {
          firstShotBySceneOverview.set(scene.overviewRelPath, shot);
        }
      }
    }
  }

  const scanTargets: Array<{ relPath: string; sceneId: string; kind: TargetKind; ownerShot?: ContentTreeShot }> = [];
  const seenPaths = new Set<string>();
  const addTarget = (relPath: string, sceneId: string, kind: TargetKind, ownerShot?: ContentTreeShot): void => {
    if (seenPaths.has(relPath)) return;
    seenPaths.add(relPath);
    scanTargets.push({ relPath, sceneId, kind, ownerShot });
  };

  for (const scene of tree.scenes) {
    addTarget(scene.overviewRelPath, scene.sceneId, "scene-overview", firstShotBySceneOverview.get(scene.overviewRelPath));
    for (const group of scene.groups) {
      addTarget(group.overviewRelPath, scene.sceneId, "group-overview", firstShotByGroupOverview.get(group.overviewRelPath));
      for (const shot of group.shots) {
        addTarget(shot.relPath, scene.sceneId, "shot", shot);
        for (const sb of shot.storyboards) {
          addTarget(sb.relPath, scene.sceneId, "storyboard", shot);
        }
      }
    }
  }

  const rawCandidates: RawEdlCandidate[] = [];
  let sequenceIndex = 0;

  for (const target of scanTargets) {
    const absPath = path.join(projectRoot, ...target.relPath.split("/"));
    try {
      await assertNoSymlinkInsideRoot(projectRoot, absPath, "EDL 源文件");
    } catch {
      continue;
    }
    const stat = await fs.lstat(absPath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const content = await fs.readFile(absPath, "utf8");
    const lines = stripNonManualBlocks(content);

    for (const scanned of lines) {
      const matchText = stripLinksAndFileNamesForMatch(scanned.text);
      if (!EDL_MARKER_PATTERN.test(matchText)) continue;
      const priority = computePriority(target.kind, scanned.sectionHeading);
      const candidates = extractCandidateTexts(scanned.text, priority);

      for (const candidate of candidates) {
        const description = cleanDescription(candidate);
        if (!description) continue;

        const ownShot = shotByRelPath.get(target.relPath);
        const refShotId = ownShot ? null : findReferencedShotId(description);
        const resolvedShot = ownShot ?? (refShotId ? shotById.get(refShotId) : target.ownerShot);
        const shotId = resolvedShot?.shotId ?? refShotId ?? "—";
        const sceneId = resolvedShot?.sceneId ?? target.sceneId;
        const watchOrder = resolvedShot
          ? (resolvedShot.document.watchOrder ?? resolvedShot.document.shotNumber)
          : 0;
        const sortValue = resolvedShot
          ? (resolvedShot.document.watchOrder !== null
              ? resolvedShot.document.watchOrder * 100
              : shotSortKey(resolvedShot.shotId))
          : 0;

        const category = classifyEdlCategory(description);
        const topics = extractEditorialTopics(description);
        const quotedSubtitles = extractQuotedSubtitles(description);
        sequenceIndex += 1;

        rawCandidates.push({
          watchOrder,
          shotId,
          sceneId,
          category,
          description,
          sourcePath: target.relPath,
          priority,
          sortValue,
          explicitShotRef: Boolean(ownShot || refShotId),
          topics,
          quotedSubtitles,
          sequenceIndex
        });
      }
    }
  }

  // 按来源权威度从高到低筛选去重：镜头共同要求 > 分镜正文 > 总览专门剪辑节 > 总览叙事摘要
  rawCandidates.sort((a, b) => a.priority - b.priority || a.sequenceIndex - b.sequenceIndex);

  const accepted: RawEdlCandidate[] = [];
  const exactDedup = new Set<string>();
  const acceptedByShot = new Map<string, RawEdlCandidate[]>();
  const acceptedByScene = new Map<string, RawEdlCandidate[]>();

  for (const cand of rawCandidates) {
    const exactKey = `${cand.shotId}::${cand.category}::${normalizeForDedup(cand.description)}`;
    if (exactDedup.has(exactKey)) continue;

    const existingForShot = acceptedByShot.get(cand.shotId) ?? [];
    const existingForScene = acceptedByScene.get(cand.sceneId) ?? [];

    const hasNewSubtitleInShot =
      cand.quotedSubtitles.length > 0 &&
      cand.quotedSubtitles.some((q) => !existingForShot.some((e) => e.description.includes(q)));

    // 1) 同镜头去重：仅当已存在更高优先级（e.priority < cand.priority）条目覆盖了同类别或全部主题时跳过冗余；
    //    同一优先级来源（特别是 priority === 1 镜头共同要求）内的多条非重复同类指令全部保留（精确重复已由 exactDedup 过滤）。
    if (!hasNewSubtitleInShot) {
      const higherForShot = existingForShot.filter((e) => e.priority < cand.priority);
      if (higherForShot.some((e) => e.category === cand.category)) {
        continue;
      }
      if (higherForShot.length > 0) {
        if (
          cand.quotedSubtitles.length > 0 &&
          cand.quotedSubtitles.every((q) => higherForShot.some((e) => e.description.includes(q)))
        ) {
          continue;
        }
        if (cand.topics.size > 0) {
          const coveredTopics = new Set<string>();
          for (const e of higherForShot) {
            for (const t of e.topics) coveredTopics.add(t);
          }
          if ([...cand.topics].every((t) => coveredTopics.has(t))) {
            continue;
          }
        }
      }
    }

    // 2) 总览未指名镜头的叙事回退条目（priority >= 3 且无明确镜头编号）：
    //    若同场更高优先级条目已覆盖相同字幕/片名或相同后期类别/主题，则不再重复挂载到首镜。
    if (cand.priority >= 3 && !cand.explicitShotRef) {
      const higherInScene = existingForScene.filter((e) => e.priority < cand.priority);
      if (higherInScene.length > 0) {
        if (cand.quotedSubtitles.length > 0) {
          const allQuotedCovered = cand.quotedSubtitles.every((q) =>
            higherInScene.some((e) => e.description.includes(q))
          );
          if (allQuotedCovered) continue;
        } else {
          if (higherInScene.some((e) => e.category === cand.category)) {
            continue;
          }
          if (cand.topics.size > 0) {
            const sceneTopics = new Set<string>();
            for (const e of higherInScene) {
              for (const t of e.topics) sceneTopics.add(t);
            }
            if ([...cand.topics].every((t) => sceneTopics.has(t))) {
              continue;
            }
          }
        }
      }
    }

    exactDedup.add(exactKey);
    accepted.push(cand);
    existingForShot.push(cand);
    acceptedByShot.set(cand.shotId, existingForShot);
    existingForScene.push(cand);
    acceptedByScene.set(cand.sceneId, existingForScene);
  }

  accepted.sort(
    (left, right) =>
      left.sortValue - right.sortValue ||
      shotSortKey(left.shotId) - shotSortKey(right.shotId) ||
      compareCodePoints(left.sourcePath, right.sourcePath) ||
      left.sequenceIndex - right.sequenceIndex
  );

  return accepted.map(
    ({
      priority: _priority,
      sortValue: _sortValue,
      explicitShotRef: _explicitShotRef,
      topics: _topics,
      quotedSubtitles: _quotedSubtitles,
      sequenceIndex: _sequenceIndex,
      ...entry
    }) => entry
  );
}

function tableCell(value: string): string {
  return value.replace(/\|/gu, "／").replace(/\n+/gu, " ").trim() || "—";
}

function relativeLinkFromEdl(targetRelPath: string): string {
  const edlRelPath = step6EdlRelPath();
  const relative = path.posix.relative(path.posix.dirname(edlRelPath), targetRelPath);
  const withDot = relative.startsWith(".") ? relative : "./" + relative;
  const encoded = withDot.replace(/</gu, "%3C").replace(/>/gu, "%3E");
  return /[\s()[\]]/u.test(withDot) || encoded !== withDot ? `<${encoded}>` : encoded;
}

export function renderJianyingEdlMarkdown(entries: readonly EdlEntry[]): string {
  const categories: ReadonlyArray<EdlEntry["category"]> = [
    "转场/叠化",
    "黑场/渐亮/切黑",
    "日期/字幕/片名",
    "片段拼贴复用",
    "后期包装"
  ];
  const counts = categories
    .map((category) => {
      const count = entries.filter((entry) => entry.category === category).length;
      return count > 0 ? `${category} ${String(count)} 项` : null;
    })
    .filter((item): item is string => item !== null);

  const lines: string[] = [
    "# 剪映后期剪辑清单（EDL）",
    "",
    `> 本文件由 \`content assemble\` 从 \`${CONTENT_ROOT_DIRECTORY}/\` 自动汇总生成，请勿手工覆盖；如需新增后期剪辑事项，请在对应场总览或镜头文件的「六、共同要求」中写明后重新整理。`,
    "",
    "## 汇总概览",
    "",
    `- 后期条目总数：${String(entries.length)}`,
    ...(counts.length > 0 ? [`- 类别分布：${counts.join("、")}`] : []),
    "",
    "## 后期剪辑明细表",
    ""
  ];

  if (entries.length === 0) {
    lines.push(`> 暂未在「${CONTENT_ROOT_DIRECTORY}/」中检测到剪映后期剪辑、叠化、切黑、日期字幕或片段拼贴标记。`);
  } else {
    lines.push("| 观看顺序 | 场 | 镜头 | 类别 | 后期处理说明 | 来源 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of entries) {
      const shotText = entry.shotId === "—" ? "—" : entry.shotId.replace(/^shot-/u, "镜头-");
      const sceneText = entry.sceneId.replace(/^scene-/u, "场-");
      const orderText = entry.watchOrder > 0 ? String(entry.watchOrder) : "—";
      lines.push(
        `| ${orderText} | ${sceneText} | ${shotText} | ${entry.category} | ${tableCell(entry.description)} | [${path.posix.basename(entry.sourcePath)}](${relativeLinkFromEdl(entry.sourcePath)}) |`
      );
    }
  }

  lines.push("");
  lines.push("## 剪映核对清单");
  lines.push("");
  if (entries.length === 0) {
    lines.push("- [ ] 当前无额外后期标记，粗剪直接按 `00_粗剪顺序表.md` 顺序拼接即可。");
  } else {
    for (const entry of entries) {
      const shotText = entry.shotId === "—" ? entry.sceneId.replace(/^scene-/u, "场-") : entry.shotId.replace(/^shot-/u, "镜头-");
      lines.push(`- [ ] 【${entry.category}】${shotText}：${entry.description}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
