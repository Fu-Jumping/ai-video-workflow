import fs from "fs-extra";
import path from "node:path";

import {
  DEFAULT_LINT_SLOT_LIMIT,
  SCRIPT_FILE,
  SETTING_OVERVIEW_FILE,
  STEP_DIR_BY_NUMBER,
  SUPPORTED_PROMPT_LINT_RULES,
  effectiveKeyframeMode
} from "./constants.js";
import {
  buildCanvasExecutionCard,
  isManualPromptOverrideActive,
  loadMaterialIndex,
  readShotOverridesForAssemble
} from "./content-assemble.js";
import { buildContentTree, hasMigrationSnapshot, resolveContentMode, unwrapFencedBlock } from "./content-tree.js";
import { extractFirstFencedBlock, updateCodeFenceState } from "./markdown-fence.js";
import {
  extractBoundReferenceAssets,
  extractBoundReferenceAssetsWithEntityRefs,
  extractReferenceAssets,
  stripEntityRefSyntax
} from "./reference-assets.js";
import { listStep2SettingDocuments, parseSettingDocument } from "./setting-models.js";
import type { LintLevel, ProjectConfig, PromptLintRuleId, VerificationIssue } from "./types.js";

export { extractBoundReferenceAssets } from "./reference-assets.js";

export interface PromptLintOptions {
  projectRoot: string;
  config: ProjectConfig | null;
  step?: number;
}

export interface PromptLintResult {
  issues: VerificationIssue[];
  warnings: VerificationIssue[];
}

export type PromptLintWarning = VerificationIssue & {
  code: PromptLintRuleId;
  suggestion?: string;
};

export const PROMPT_LINT_RULE_SET: ReadonlySet<string> = new Set<string>(SUPPORTED_PROMPT_LINT_RULES);

export const PROMPT_LINT_SUGGESTIONS: Record<PromptLintRuleId, string> = {
  "prompt-compass-word":
    "将提示词正文中的罗盘方位词（如朝东/南窗/北墙）替换为画面内可见参照物（如靠火炕一侧、大窗户方向），或在 `project.config.yaml` 配置 `lint.compass_whitelist`。",
  "prompt-meta-language":
    "移除提示词正文中的元语言与内部编号（如“参考图中”“承接014”“关键帧01”“切镜不复制”），改写为零上下文纯视觉动作描述。",
  "prompt-negative-in-positive":
    "移除正向提示词中的反向否定句式（如“不再有”“已经没有”“没有任何”），将排除项迁移到 `00_镜头-*.md` 的 `自定义负面约束` 区块与 `## 负面约束`。",
  "prompt-slot-overload":
    "精简本镜绑定的 `@` 参考素材与关键帧数量以控制在上传槽位上限内（默认 8 个），或在 `project.config.yaml` 调整 `lint.slot_limit`。",
  "dialogue-coverage-check":
    "核对 `01_概念策划/剧本.md` 中遗漏的台词，补入对应分镜的 `视频提示词片段` 后运行 `content assemble`。",
  "prompt-body-drift":
    "核对分镜正文 / 快速导读与提示词中的席位、方位和出场主要角色是否一致，修复后重新运行 `content assemble`。",
  "dialect-reminder-check":
    "在包含角色台词的提示词中补全 `02_世界设定/角色/<角色名>/00_<角色名>.md` 约定的说话方式/口音提醒词，或在 `lint.dialect_whitelist` 添加豁免项。"
};

const DEFAULT_COMPASS_WHITELIST = [
  "东北话",
  "东北腔",
  "东北风",
  "东北菜",
  "东北大炕",
  "东北虎",
  "东北口音",
  "东北普通话",
  "东北方言",
  "西北风",
  "西北面食",
  "西北面馆",
  "西北口音",
  "西北方言",
  "东南亚",
  "东南沿海",
  "东北亚",
  "西南边陲",
  "西南口音",
  "西南方言",
  "华南",
  "华北",
  "江南",
  "塞北",
  "岭南",
  "东西",
  "南北",
  "南方",
  "北方",
  "东方",
  "西方",
  "东边儿",
  "老东家"
];

const GUARDED_CARDINAL_DIRECTION_WHITELIST = new Set(["南方", "北方", "东方", "西方"]);
const GUARDED_AXIS_PAIR_WHITELIST = new Set(["东西", "南北"]);

const COMPASS_WORD_PATTERN =
  /(?:朝|向|偏)(?:东南|西南|东北|西北)(?:侧|方向|方|部|墙|面|端|角|头|门|窗|路|岸|边|屋|炕|院)?|(?:东南|西南|东北|西北)(?:侧|方向|方|部|墙|面|端|角|头|门|窗|路|岸|边|屋|炕|院)|(?:朝|向|偏)[东南西北](?:侧|方向|方|部|墙|面|端|角|头|门|窗|路|岸|边|屋|炕|院)?|[东南西北](?:侧|方向|方|部|墙|面|端|角|头|门|窗|路|岸|边|屋|炕|院)/gu;

const META_LANGUAGE_PATTERN =
  /参考图中|承接\s*\d+|关键帧\s*\d+|切镜不复制|不在本提示词中|前文所述|分镜\s*\d+/gu;

const NEGATIVE_IN_POSITIVE_PATTERN =
  /不再有|无停靠|已经没有|没有任何|绝对没有|不要出现|排除|去除|没有[^，。；\n]{0,12}(?:汽车|狗|鸡|香|背包带|肩带|人影|文字)/gu;

const BODY_DRIFT_CONFLICT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["西席", "南席"],
  ["北席", "南席"],
  ["东席", "西席"],
  ["东席", "南席"],
  ["东席", "北席"],
  ["西席", "北席"],
  ["靠左", "靠右"],
  ["画面左侧", "画面右侧"],
  ["左前方", "右前方"],
  ["左后方", "右后方"]
];

const AT_TOKEN_STRIP_PATTERN = /@[^\s，。、；;：:（）()【】\[\]<>《》"'`]+/gu;
const PARENTHETICAL_UNWRITTEN_PLACEHOLDER_PATTERN =
  /^[（(][^）)\n]*(?:本段(?:关键帧|视频)?(?:图片)?(?:可复制)?提示词|本镜(?:视频)?提示词)?尚未写[^）)\n]*[）)]$/u;
const CANVAS_SELF_GEN_PLACEHOLDER_PATTERN =
  /^[（(]?(?:交由)?画布(?:上传对话|对话)?(?:自行)?(?:直接)?(?:自生|生成)(?:[：:][^）)\n]*)?[）)。.]*$/u;
const GENERIC_STUB_PLACEHOLDER_PATTERN =
  /^[（(]?(?:待补充|按需生成|按需占位|分镜视频提示词片段还没写齐[^）)\n]*|暂无分镜[^）)\n]*)[）)。.]*$/u;

/**
 * 仅当整段提示词正文完全匹配系统占位模板句时跳过规则检查；
 * 真实提示词正文中自然出现“按需”“画面锚点”“尚未写完”等正常中文词汇绝不跳过硬门禁。
 */
function isPlaceholderPromptBody(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.includes("\n")) {
    return false;
  }
  return (
    PARENTHETICAL_UNWRITTEN_PLACEHOLDER_PATTERN.test(trimmed) ||
    CANVAS_SELF_GEN_PLACEHOLDER_PATTERN.test(trimmed) ||
    GENERIC_STUB_PLACEHOLDER_PATTERN.test(trimmed)
  );
}
const SPEECH_VERB_PREFIX_PATTERN =
  /(?:说道?|喊道?|问道?|答道?|应道?|开口|笑着说|接着说|画外音|人声|低声唤|轻声说|应声|补了一句)[^。\n“「]{0,24}[：:]?\s*$/u;
const NON_DIALOGUE_QUOTE_BEFORE_PATTERN = /(?:写着|贴着|印着|刻着|标着|字样|提示音|声响|响起)\s*$/u;
const NON_DIALOGUE_QUOTE_AFTER_PATTERN = /^(?:字样|的字|声|脚步声|运转声|提示音|音效)/u;
const ONOMATOPOEIA_ONLY_PATTERN = /^[嚓咯吱嗡咔哒啪嘀咚哗呼沙吱呀—…、\s]+$/u;

function normalizeRelPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sectionAfterHeading(content: string, headingText: string): string {
  const lines = content.split(/\r?\n/);
  let headingIndex = -1;
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }
    if (line.trim().replace(/#+\s*$/u, "").trim() === headingText) {
      headingIndex = i;
      break;
    }
  }
  if (headingIndex === -1) {
    return "";
  }
  const body: string[] = [];
  fence = null;
  for (const line of lines.slice(headingIndex + 1)) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (!updated.isFenceLine && !wasInFence && /^#{1,6}\s/u.test(line)) {
      break;
    }
    body.push(line);
  }
  return body.join("\n");
}

const TRAILING_AVOID_SECTION_PATTERN =
  /(?:^|\n)[ \t]*(?:[-*]\s*)?避免[：:][^\n]*(?:\n[ \t]*(?:[-*]\s*)?避免[：:][^\n]*)*\s*$/u;

function stripAvoidSuffix(text: string): string {
  return text.replace(/\r\n/gu, "\n").replace(TRAILING_AVOID_SECTION_PATTERN, "").trim();
}

function extractFencedOrPlainSection(content: string, headingText: string): string {
  const section = sectionAfterHeading(content, headingText);
  if (!section.trim()) {
    return "";
  }
  const fenced = extractFirstFencedBlock(section);
  const body = fenced !== null ? fenced : section;
  return stripAvoidSuffix(body);
}

async function listStepMarkdownRelPaths(projectRoot: string, stepDir: string): Promise<string[]> {
  const absRoot = path.join(projectRoot, stepDir);
  if (!(await fs.pathExists(absRoot))) {
    return [];
  }
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "_媒体" || entry.name === "_衔接帧" || entry.name === ".git" || entry.name === "已迁移") {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const relPath = normalizeRelPath(path.relative(projectRoot, fullPath));
        if (await hasMigrationSnapshot(projectRoot, relPath)) {
          continue;
        }
        results.push(relPath);
      }
    }
  }
  await walk(absRoot);
  return results.sort();
}

function ruleLevel(config: ProjectConfig | null, ruleId: PromptLintRuleId): LintLevel {
  if (config?.lint?.enabled === false) {
    return "off";
  }
  return config?.lint?.rules?.[ruleId] ?? "warn";
}

function emitRuleFinding(
  config: ProjectConfig | null,
  ruleId: PromptLintRuleId,
  message: string,
  relPath: string | undefined,
  issues: VerificationIssue[],
  warnings: VerificationIssue[]
): void {
  const level = ruleLevel(config, ruleId);
  if (level === "off") {
    return;
  }
  const finding: VerificationIssue = {
    code: ruleId,
    message,
    ...(relPath ? { path: relPath } : {})
  };
  if (level === "error") {
    issues.push(finding);
  } else {
    warnings.push(finding);
  }
}

function stripCompassWhitelistAndTokens(text: string, customWhitelist: string[]): string {
  const withoutAt = text.replace(AT_TOKEN_STRIP_PATTERN, " ");
  const customSet = new Set(customWhitelist.map((item) => item.trim()).filter((item) => item.length > 0));
  const whitelist = [...new Set([...DEFAULT_COMPASS_WHITELIST, ...customSet])]
    .filter((item) => item.length > 0)
    .sort((left, right) => right.length - left.length);
  if (whitelist.length === 0) {
    return withoutAt;
  }
  const branches = whitelist.map((item) => {
    const escaped = escapeRegExp(item);
    // Built-in regional terms like 南方/北方/东方/西方 must not swallow compound compass phrases such as 东南方向/西北方/朝东方/南方向.
    if (!customSet.has(item) && GUARDED_CARDINAL_DIRECTION_WHITELIST.has(item)) {
      return `(?<![东西朝向偏])${escaped}(?!向)`;
    }
    // Built-in idioms like 东西/南北 must not swallow explicit orientation phrases such as 东西方向/东西侧/南北墙.
    if (!customSet.has(item) && GUARDED_AXIS_PAIR_WHITELIST.has(item)) {
      return `${escaped}(?!方向|向|侧|墙)`;
    }
    return escaped;
  });
  const whitelistPattern = new RegExp(branches.join("|"), "gu");
  return withoutAt.replace(whitelistPattern, " ");
}

function uniqueMatches(text: string, pattern: RegExp): string[] {
  const matches = [...text.matchAll(pattern)].map((match) => match[0]).filter((item) => item.length > 0);
  return [...new Set(matches)];
}

function checkCompassWords(
  text: string,
  relPath: string,
  config: ProjectConfig | null,
  issues: VerificationIssue[],
  warnings: VerificationIssue[]
): void {
  if (ruleLevel(config, "prompt-compass-word") === "off") return;
  const cleaned = stripCompassWhitelistAndTokens(text, config?.lint?.compass_whitelist ?? []);
  const hits = uniqueMatches(cleaned, COMPASS_WORD_PATTERN);
  if (hits.length > 0) {
    emitRuleFinding(
      config,
      "prompt-compass-word",
      `可复制提示词包含罗盘方位词（${hits.join("、")}），建议改用画面内可见物体/家具作参照`,
      relPath,
      issues,
      warnings
    );
  }
}

function checkMetaLanguage(
  text: string,
  relPath: string,
  config: ProjectConfig | null,
  issues: VerificationIssue[],
  warnings: VerificationIssue[]
): void {
  if (ruleLevel(config, "prompt-meta-language") === "off") return;
  const hits = uniqueMatches(text, META_LANGUAGE_PATTERN);
  if (hits.length > 0) {
    emitRuleFinding(
      config,
      "prompt-meta-language",
      `可复制提示词包含创作者元语言或内部编号（${hits.join("、")}），请替换为零上下文纯视觉描述`,
      relPath,
      issues,
      warnings
    );
  }
}

function checkNegativeInPositive(
  text: string,
  relPath: string,
  config: ProjectConfig | null,
  issues: VerificationIssue[],
  warnings: VerificationIssue[]
): void {
  if (ruleLevel(config, "prompt-negative-in-positive") === "off") return;
  const hits = uniqueMatches(text, NEGATIVE_IN_POSITIVE_PATTERN);
  if (hits.length > 0) {
    emitRuleFinding(
      config,
      "prompt-negative-in-positive",
      `正向提示词包含反向否定句式（${hits.join("、")}），建议移至负面约束栏以免模型反向生成该元素`,
      relPath,
      issues,
      warnings
    );
  }
}

const BARE_AT_REF_PATTERN = /(?<![A-Za-z0-9._%+-])@([^@\s，。、；;：:（）()【】\[\]<>《》"'`|]+)/gu;
const NEGATED_REF_CLAUSE_PATTERN =
  /(?:不绑定|禁用|勿绑|严禁[^\n。；;，,]*(?:绑定|带入)|绝不[^\n。；;，,]*带入|不出现|排除)/u;

function collectExpandedAtTokens(text: string, filterNegatedClauses: boolean): Set<string> {
  const expanded = stripEntityRefSyntax(text).replace(/`+/gu, "");
  const tokens = new Set<string>();
  const chunks = filterNegatedClauses
    ? expanded
        .replace(/（[^（）\r\n]*(?:不绑定|禁用|勿绑|严禁[^（）\r\n]*(?:绑定|带入)|绝不[^（）\r\n]*带入|不出现|排除)[^（）\r\n]*）/gu, "")
        .replace(/\([^()\r\n]*(?:不绑定|禁用|勿绑|严禁[^()\r\n]*(?:绑定|带入)|绝不[^()\r\n]*带入|不出现|排除)[^()\r\n]*\)/gu, "")
        .split(/[。；;，,\r\n]+/u)
        .filter((clause) => {
          const trimmed = clause.trim();
          return trimmed.length > 0 && !NEGATED_REF_CLAUSE_PATTERN.test(trimmed);
        })
    : [expanded];

  for (const chunk of chunks) {
    for (const asset of extractReferenceAssets(chunk, { step: 5 })) {
      tokens.add(asset.token);
    }
    for (const match of chunk.matchAll(BARE_AT_REF_PATTERN)) {
      const name = (match[1] ?? "").trim();
      if (name.length > 0) {
        tokens.add(`@${name}`);
      }
    }
  }
  return tokens;
}

function countStep5UploadSlots(fileContent: string, copyPrompt: string): number {
  const execSection = sectionAfterHeading(fileContent, "## 平台执行设置");
  const assetRow = execSection
    .split(/\r?\n/)
    .find((line) => /^\|\s*参考素材\s*\|/u.test(line.trim()));
  let assetCount = 0;
  if (assetRow) {
    const cells = assetRow.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|");
    const valueCell = cells.slice(1).join(" ");
    assetCount = collectExpandedAtTokens(valueCell, false).size;
  } else {
    const tokens = new Set(
      extractBoundReferenceAssetsWithEntityRefs(copyPrompt, { step: 5, excludeSections: true }).map((item) => item.token)
    );
    for (const bareToken of collectExpandedAtTokens(copyPrompt, true)) {
      tokens.add(bareToken);
    }
    assetCount = tokens.size;
  }

  const metaSection = sectionAfterHeading(fileContent, "## 元信息");
  const keyframeLine = metaSection
    .split(/\r?\n/)
    .find((line) => /关键帧文件\s*[：:]/u.test(line));
  let keyframeCount = 0;
  if (keyframeLine && !/无独立关键帧|无关键帧|^\s*[-*]?\s*关键帧文件\s*[：:]\s*无\s*$/u.test(keyframeLine)) {
    const links = keyframeLine.match(/\[[^\]]+\]\([^)]+\)/gu);
    if (links) {
      keyframeCount = links.length;
    } else {
      const mentions = keyframeLine.match(/关键帧\s*\d+/gu);
      keyframeCount = mentions ? mentions.length : 0;
    }
  }
  return assetCount + keyframeCount;
}

function normalizeDialogueText(value: string): string {
  return value
    .replace(/（[^）]*）|\([^)]*\)/gu, "")
    .replace(/[\s，。！？、；;：:“”"'「」『』…—\-,.!?:;()（）]/gu, "");
}

function buildSentenceMatchRegex(sentence: string): RegExp | null {
  // Turn `汉字（pinyin）` into a regex matching either `汉字` or any 1 homophone char.
  const parts: string[] = [];
  let index = 0;
  const homophonePattern = /([\u4e00-\u9fff])(?:（[a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]+）|\([a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]+\))/gu;
  for (const match of sentence.matchAll(homophonePattern)) {
    const start = match.index ?? 0;
    const prefix = normalizeDialogueText(sentence.slice(index, start));
    if (prefix) {
      parts.push(escapeRegExp(prefix));
    }
    parts.push("[\u4e00-\u9fff]");
    index = start + match[0].length;
  }
  const tail = normalizeDialogueText(sentence.slice(index));
  if (tail) {
    parts.push(escapeRegExp(tail));
  }
  const source = parts.join("");
  if (source.length === 0) {
    return null;
  }
  return new RegExp(source, "u");
}

function extractScriptDialogueQuotes(scriptContent: string): string[] {
  const quotes: string[] = [];
  for (const rawLine of scriptContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(">")) {
      continue;
    }
    for (const match of line.matchAll(/[“「]([^”」]+)[”」]/gu)) {
      const quote = (match[1] ?? "").trim();
      if (quote.length > 0) {
        quotes.push(quote);
      }
    }
  }
  return quotes;
}

interface RoleSpeechProfile {
  name: string;
  isMain: boolean;
  dialectKeywords: string[];
}

function parseRoleProfiles(roleContent: string, dialectWhitelist: string[], relPath?: string): RoleSpeechProfile[] {
  const whitelistSet = new Set(dialectWhitelist.map((item) => item.trim()).filter(Boolean));
  const profiles: RoleSpeechProfile[] = [];
  const dialectPattern =
    /(?:东北|南方|北方|川渝|四川|湖北|湖南|河南|河北|山东|山西|陕西|广东|广西|福建|浙江|江苏|安徽|江西|云南|贵州|新疆|青海|甘肃|宁夏|内蒙古|海南|北京|天津|上海|重庆|台湾|香港|客家|粤语|闽南|吴语|湘语|赣语)[^\s，。、；;：:（）()]{0,4}(?:口音|普通话|方言|话|腔|音)|[\u4e00-\u9fff]{2,4}口音|大舌头/gu;

  if (relPath) {
    const parsed = parseSettingDocument(roleContent, relPath);
    if (parsed.items.length > 0) {
      for (const item of parsed.items) {
        const isMain = /^\s*[-*]?\s*\*{0,2}(?:主角色|角色类型|类型)\*{0,2}\s*[：:]\s*\*{0,2}(?:是|主角色)\*{0,2}\s*$/mu.test(item.raw);
        const speechLine =
          item.raw.match(/^\s*[-*]?\s*\*{0,2}说话方式(?:\s*[（(][^）)\r\n]*[）)])?\*{0,2}\s*[：:]\s*(.+)$/mu)?.[1] ?? "";
        const keywords = [...new Set([...speechLine.matchAll(dialectPattern)].map((m) => m[0]))].filter(
          (kw) => !whitelistSet.has(kw)
        );
        if (isMain || keywords.length > 0) {
          profiles.push({ name: item.name, isMain, dialectKeywords: keywords });
        }
      }
      if (profiles.length > 0) {
        return profiles;
      }
    }
  }

  const matches = [...roleContent.matchAll(/^##\s+(.+?)\s*#*\s*$/gmu)];
  for (let i = 0; i < matches.length; i += 1) {
    const name = (matches[i]?.[1] ?? "").trim();
    const start = (matches[i]?.index ?? 0) + (matches[i]?.[0]?.length ?? 0);
    const end = matches[i + 1]?.index ?? roleContent.length;
    const body = roleContent.slice(start, end);
    const isMain = /^\s*[-*]?\s*\*{0,2}(?:主角色|角色类型|类型)\*{0,2}\s*[：:]\s*\*{0,2}(?:是|主角色)\*{0,2}\s*$/mu.test(body);
    const speechLine =
      body.match(/^\s*[-*]?\s*\*{0,2}说话方式(?:\s*[（(][^）)\r\n]*[）)])?\*{0,2}\s*[：:]\s*(.+)$/mu)?.[1] ?? "";
    const keywords = [...new Set([...speechLine.matchAll(dialectPattern)].map((m) => m[0]))].filter(
      (kw) => !whitelistSet.has(kw)
    );
    if (isMain || keywords.length > 0) {
      profiles.push({ name, isMain, dialectKeywords: keywords });
    }
  }
  return profiles;
}

interface SpokenQuoteSpan {
  quote: string;
  before: string;
  isOffscreenOrOther: boolean;
}

function extractSpokenDialogueSpans(promptText: string): SpokenQuoteSpan[] {
  const spans: SpokenQuoteSpan[] = [];
  for (const match of promptText.matchAll(/[“「]([^”」]+)[”」]/gu)) {
    const quote = (match[1] ?? "").trim();
    const index = match.index ?? 0;
    const before = promptText.slice(Math.max(0, index - 40), index);
    const after = promptText.slice(index + match[0].length, index + match[0].length + 12);
    if (ONOMATOPOEIA_ONLY_PATTERN.test(quote)) continue;
    if (NON_DIALOGUE_QUOTE_BEFORE_PATTERN.test(before) || NON_DIALOGUE_QUOTE_AFTER_PATTERN.test(after)) continue;
    const hasSpeechVerb = SPEECH_VERB_PREFIX_PATTERN.test(before);
    if (!hasSpeechVerb && quote.length < 4) continue;
    // Ignore non-dialogue descriptive quotes like `“1段...切镜”` when no speech verb precedes it.
    if (!hasSpeechVerb && /\d+段|镜头|切镜/u.test(quote)) continue;
    const isOffscreenOrOther = /画外音|邻里/u.test(before);
    spans.push({ quote, before, isOffscreenOrOther });
  }
  return spans;
}

function extractManualPromptSegment(shotPrompt: string, storyboardNumber: number): string {
  const normalized = shotPrompt.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const pattern = new RegExp(
    `(?:^|\\n)\\s*镜头\\s*${String(storyboardNumber)}\\s*[：:]([\\s\\S]*?)(?=\\n\\s*镜头\\s*\\d+\\s*[：:]|$)`,
    "u"
  );
  const matched = normalized.match(pattern);
  return matched ? matched[0].trim() : shotPrompt;
}

function findBodyPromptConflicts(bodyText: string, promptText: string): string[] {
  const conflicts: string[] = [];
  for (const [left, right] of BODY_DRIFT_CONFLICT_PAIRS) {
    if (
      (bodyText.includes(left) && !bodyText.includes(right) && promptText.includes(right) && !promptText.includes(left)) ||
      (bodyText.includes(right) && !bodyText.includes(left) && promptText.includes(left) && !promptText.includes(right))
    ) {
      conflicts.push(`${left} vs ${right}`);
    }
  }
  return conflicts;
}

function activeBodyWithoutTransitions(bodySection: string): string {
  return bodySection
    .split(/\r?\n/)
    .filter((line) => !/^\s*[-*]?\s*\*{0,2}与前后衔接\*{0,2}\s*[：:]/u.test(line))
    .join("\n")
    .split(/[。\n；;]/)
    .filter((clause) => !/不在画面|画外|未出场|不出现|无人空镜/u.test(clause))
    .join("\n");
}

export async function lintProjectPrompts({
  projectRoot,
  config,
  step
}: PromptLintOptions): Promise<PromptLintResult> {
  const issues: VerificationIssue[] = [];
  const warnings: VerificationIssue[] = [];

  if (config?.lint?.enabled === false) {
    return { issues, warnings };
  }

  const step2Docs = await listStep2SettingDocuments(projectRoot);
  const roleDocs = step2Docs.filter(
    (doc) =>
      doc.category === "character" &&
      path.posix.basename(doc.relPath.replace(/\\/gu, "/")) !== SETTING_OVERVIEW_FILE
  );
  const roleProfiles: RoleSpeechProfile[] = [];
  for (const doc of roleDocs) {
    roleProfiles.push(
      ...parseRoleProfiles(doc.content, config?.lint?.dialect_whitelist ?? [], normalizeRelPath(doc.relPath))
    );
  }

  const contentMode = await resolveContentMode(projectRoot);
  const useContentTree = contentMode.mode === "content-tree" && contentMode.contentRootExists;
  const tree = useContentTree ? await buildContentTree(projectRoot) : null;
  const materialIndex = useContentTree ? await loadMaterialIndex(projectRoot) : null;
  const overrides = useContentTree ? await readShotOverridesForAssemble(projectRoot) : null;
  const keyframeMode = effectiveKeyframeMode(config);

  const step4PromptCorpus: string[] = [];
  if (step === undefined || step >= 4) {
    if (tree) {
      for (const shot of tree.shots) {
        const shotOverride = overrides?.shots?.[shot.shotId];
        if (shotOverride?.skipKeyframes === true) continue;
        const deletedSet = new Set(shotOverride?.deletedKeyframeIds ?? []);
        const kfOverrides = new Map((shotOverride?.keyframes ?? []).map((entry) => [entry.id, entry]));

        for (const storyboard of shot.storyboards) {
          for (const keyframe of storyboard.document.keyframes) {
            if (deletedSet.has(keyframe.id)) continue;
            if (keyframeMode === "skip" && !keyframe.prompt && !keyframe.copyablePrompt) continue;
            const override = kfOverrides.get(keyframe.id);
            const overrideActive = isManualPromptOverrideActive(override);
            const rawChineseBody = overrideActive
              ? ""
              : stripAvoidSuffix(stripEntityRefSyntax(unwrapFencedBlock(keyframe.prompt)));
            const rawCopyableBody = overrideActive
              ? stripAvoidSuffix(override!.manualPrompt!.trim())
              : stripAvoidSuffix(stripEntityRefSyntax(unwrapFencedBlock(keyframe.copyablePrompt ?? keyframe.prompt)));
            const chineseBody = isPlaceholderPromptBody(rawChineseBody) ? "" : rawChineseBody;
            const copyableBody = isPlaceholderPromptBody(rawCopyableBody) ? "" : rawCopyableBody;
            const combined = [chineseBody, copyableBody].filter((item) => item.length > 0).join("\n");
            if (!combined) {
              continue;
            }
            const sourceRelPath = normalizeRelPath(storyboard.relPath);
            step4PromptCorpus.push(combined);
            checkCompassWords(combined, sourceRelPath, config, issues, warnings);
            checkMetaLanguage(combined, sourceRelPath, config, issues, warnings);
            checkNegativeInPositive(combined, sourceRelPath, config, issues, warnings);

            if (ruleLevel(config, "prompt-body-drift") !== "off") {
              const guideText = [keyframe.moment ?? "", storyboard.document.bodySection].filter(Boolean).join("\n");
              if (guideText.trim()) {
                const conflicts = findBodyPromptConflicts(guideText, combined);
                if (conflicts.length > 0) {
                  emitRuleFinding(
                    config,
                    "prompt-body-drift",
                    `分镜关键帧 ${keyframe.id} 描述与提示词存在方位/席位冲突（${conflicts.join("；")}）`,
                    sourceRelPath,
                    issues,
                    warnings
                  );
                }
              }
            }
          }
        }
      }
    } else {
      const step4Files = await listStepMarkdownRelPaths(projectRoot, STEP_DIR_BY_NUMBER[4]);
      for (const relPath of step4Files) {
        const content = await fs.readFile(path.join(projectRoot, ...relPath.split("/")), "utf8");
        const rawChineseBody = extractFencedOrPlainSection(content, "## 中文完整版本");
        const rawCopyableBody = extractFencedOrPlainSection(content, "## 可复制提示词");
        const chineseBody = isPlaceholderPromptBody(rawChineseBody) ? "" : rawChineseBody;
        const copyableBody = isPlaceholderPromptBody(rawCopyableBody) ? "" : rawCopyableBody;
        const combined = [chineseBody, copyableBody].filter((item) => item.length > 0).join("\n");
        if (!combined) {
          continue;
        }
        step4PromptCorpus.push(combined);
        checkCompassWords(combined, relPath, config, issues, warnings);
        checkMetaLanguage(combined, relPath, config, issues, warnings);
        checkNegativeInPositive(combined, relPath, config, issues, warnings);

        if (ruleLevel(config, "prompt-body-drift") !== "off") {
          const quickGuide = sectionAfterHeading(content, "## 快速导读");
          if (quickGuide.trim()) {
            const conflicts = findBodyPromptConflicts(quickGuide, combined);
            if (conflicts.length > 0) {
              emitRuleFinding(
                config,
                "prompt-body-drift",
                `Step 4 快速导读与提示词存在方位/席位冲突（${conflicts.join("；")}）`,
                relPath,
                issues,
                warnings
              );
            }
          }
        }
      }
    }
  }

  const step5CopyPromptByShot = new Map<string, string>();
  const step5PromptCorpus: string[] = [];

  if (step === undefined || step >= 5) {
    if (tree && materialIndex) {
      for (const shot of tree.shots) {
        if (shot.storyboards.length === 0) continue;
        const shotOverride = overrides?.shots?.[shot.shotId];
        const videoOverride = shotOverride?.video;
        const copyPrompt = isManualPromptOverrideActive(videoOverride)
          ? videoOverride!.manualPrompt!.trim()
          : (shot.assembly.text ?? "").trim();
        if (isPlaceholderPromptBody(copyPrompt)) {
          continue;
        }
        const sourceRelPath = normalizeRelPath(shot.relPath);
        step5PromptCorpus.push(copyPrompt);
        step5CopyPromptByShot.set(shot.shotId, copyPrompt);

        checkCompassWords(copyPrompt, sourceRelPath, config, issues, warnings);
        checkMetaLanguage(copyPrompt, sourceRelPath, config, issues, warnings);
        checkNegativeInPositive(copyPrompt, sourceRelPath, config, issues, warnings);

        if (ruleLevel(config, "prompt-slot-overload") !== "off") {
          const slotLimit = config?.lint?.slot_limit ?? DEFAULT_LINT_SLOT_LIMIT;
          const canvasCard = buildCanvasExecutionCard(shot, materialIndex, shotOverride);
          const slotCount =
            videoOverride?.referenceOrder && videoOverride.referenceOrder.length > 0
              ? videoOverride.referenceOrder.length
              : canvasCard.uploadSlots.length;
          if (slotCount > slotLimit) {
            emitRuleFinding(
              config,
              "prompt-slot-overload",
              `本镜上传槽位总数 ${slotCount} 个（参考素材 + 关键帧），超过上限 ${slotLimit} 个，建议精简无关视角图或拆分镜头`,
              sourceRelPath,
              issues,
              warnings
            );
          }
        }

        if (ruleLevel(config, "dialect-reminder-check") !== "off" && roleProfiles.length > 0) {
          const spokenSpans = extractSpokenDialogueSpans(copyPrompt);
          if (spokenSpans.length > 0) {
            const boundTokens = extractBoundReferenceAssets(copyPrompt, { step: 5, excludeSections: true });
            for (const profile of roleProfiles) {
              if (profile.dialectKeywords.length === 0) continue;
              const roleIsBound =
                boundTokens.some((token) => token.name.startsWith(profile.name)) ||
                copyPrompt.includes(`@${profile.name}`);
              const roleExplicitlySpeaks = spokenSpans.some((span) => span.before.includes(profile.name));
              const hasUnattributedDialogue = spokenSpans.some((span) => !span.isOffscreenOrOther);
              if (!roleExplicitlySpeaks && !(roleIsBound && hasUnattributedDialogue)) {
                continue;
              }
              const missingKeywords = profile.dialectKeywords.filter((kw) => !copyPrompt.includes(kw));
              if (missingKeywords.length > 0) {
                emitRuleFinding(
                  config,
                  "dialect-reminder-check",
                  `提示词包含「${profile.name}」的台词，但缺失角色设定口音提醒词（${missingKeywords.join("、")}）`,
                  sourceRelPath,
                  issues,
                  warnings
                );
              }
            }
          }
        }
      }
    } else {
      const step5Files = await listStepMarkdownRelPaths(projectRoot, STEP_DIR_BY_NUMBER[5]);
      for (const relPath of step5Files) {
        const content = await fs.readFile(path.join(projectRoot, ...relPath.split("/")), "utf8");
        const copyPrompt = extractFencedOrPlainSection(content, "## 可复制提示词");
        if (isPlaceholderPromptBody(copyPrompt)) {
          continue;
        }
        step5PromptCorpus.push(copyPrompt);
        const shotMatch = path.posix.basename(relPath).match(/(?:镜头|shot)[-_ ]?(\d+[a-z]?)/iu);
        if (shotMatch?.[1]) {
          const shotKey = `shot-${shotMatch[1].replace(/^(\d+)([a-z]?)$/iu, (_, n: string, s: string) => n.padStart(3, "0") + s.toLowerCase())}`;
          step5CopyPromptByShot.set(shotKey, copyPrompt);
        }

        checkCompassWords(copyPrompt, relPath, config, issues, warnings);
        checkMetaLanguage(copyPrompt, relPath, config, issues, warnings);
        checkNegativeInPositive(copyPrompt, relPath, config, issues, warnings);

        // 4. prompt-slot-overload
        if (ruleLevel(config, "prompt-slot-overload") !== "off") {
          const slotLimit = config?.lint?.slot_limit ?? DEFAULT_LINT_SLOT_LIMIT;
          const slotCount = countStep5UploadSlots(content, copyPrompt);
          if (slotCount > slotLimit) {
            emitRuleFinding(
              config,
              "prompt-slot-overload",
              `本镜上传槽位总数 ${slotCount} 个（参考素材 + 关键帧），超过上限 ${slotLimit} 个，建议精简无关视角图或拆分镜头`,
              relPath,
              issues,
              warnings
            );
          }
        }

        // 7. dialect-reminder-check
        if (ruleLevel(config, "dialect-reminder-check") !== "off" && roleProfiles.length > 0) {
          const spokenSpans = extractSpokenDialogueSpans(copyPrompt);
          if (spokenSpans.length > 0) {
            const boundTokens = extractBoundReferenceAssets(copyPrompt, { step: 5, excludeSections: true });
            for (const profile of roleProfiles) {
              if (profile.dialectKeywords.length === 0) continue;
              const roleIsBound =
                boundTokens.some((token) => token.name.startsWith(profile.name)) ||
                copyPrompt.includes(`@${profile.name}`);
              const roleExplicitlySpeaks = spokenSpans.some((span) => span.before.includes(profile.name));
              const hasUnattributedDialogue = spokenSpans.some((span) => !span.isOffscreenOrOther);
              if (!roleExplicitlySpeaks && !(roleIsBound && hasUnattributedDialogue)) {
                continue;
              }
              const missingKeywords = profile.dialectKeywords.filter((kw) => !copyPrompt.includes(kw));
              if (missingKeywords.length > 0) {
                emitRuleFinding(
                  config,
                  "dialect-reminder-check",
                  `提示词包含「${profile.name}」的台词，但缺失角色设定口音提醒词（${missingKeywords.join("、")}）`,
                  relPath,
                  issues,
                  warnings
                );
              }
            }
          }
        }
      }
    }

    // Content-tree based checks: prompt-body-drift & storyboard prompt corpus for dialogue coverage
    const storyboardPromptCorpus: string[] = [];
    if (tree) {
      for (const shot of tree.shots) {
        const shotPrompt = step5CopyPromptByShot.get(shot.shotId);
        const videoOverrideActive = isManualPromptOverrideActive(overrides?.shots?.[shot.shotId]?.video);
        const activeBodies: string[] = [];
        for (const storyboard of shot.storyboards) {
          const segmentPrompt = unwrapFencedBlock(storyboard.document.videoPromptSegment);
          if (!videoOverrideActive && segmentPrompt) {
            storyboardPromptCorpus.push(segmentPrompt);
          }
          if (ruleLevel(config, "prompt-body-drift") !== "off" && storyboard.document.bodySection) {
            const promptToCompare = videoOverrideActive
              ? (shotPrompt ? extractManualPromptSegment(shotPrompt, storyboard.document.storyboardNumber) : "")
              : segmentPrompt;
            if (promptToCompare) {
              const conflicts = findBodyPromptConflicts(storyboard.document.bodySection, promptToCompare);
              if (conflicts.length > 0) {
                emitRuleFinding(
                  config,
                  "prompt-body-drift",
                  videoOverrideActive
                    ? `分镜正文与手工锁定视频提示词存在方位/席位冲突（${conflicts.join("；")}）`
                    : `分镜正文与视频提示词片段存在方位/席位冲突（${conflicts.join("；")}）`,
                  storyboard.relPath,
                  issues,
                  warnings
                );
              }
            }
          }
          if (storyboard.document.bodySection) {
            activeBodies.push(activeBodyWithoutTransitions(storyboard.document.bodySection));
          }
        }

        if (ruleLevel(config, "prompt-body-drift") !== "off" && shotPrompt && roleProfiles.length > 0) {
          const combinedActiveBody = activeBodies.join("\n");
          const missingMainRoles = roleProfiles
            .filter((profile) => profile.isMain)
            .map((profile) => profile.name)
            .filter((name) => combinedActiveBody.includes(name) && !shotPrompt.includes(name));
          if (missingMainRoles.length > 0) {
            emitRuleFinding(
              config,
              "prompt-body-drift",
              `镜头分镜正文出现的主要角色（${missingMainRoles.join("、")}）在 05 可复制提示词中完全缺失`,
              shot.relPath,
              issues,
              warnings
            );
          }
        }
      }
    }

    // 5. dialogue-coverage-check
    if (ruleLevel(config, "dialogue-coverage-check") !== "off") {
      const scriptRelPath = normalizeRelPath(path.posix.join(STEP_DIR_BY_NUMBER[1], SCRIPT_FILE));
      const scriptAbsPath = path.join(projectRoot, ...scriptRelPath.split("/"));
      if (await fs.pathExists(scriptAbsPath)) {
        const scriptContent = await fs.readFile(scriptAbsPath, "utf8");
        const scriptQuotes = extractScriptDialogueQuotes(scriptContent);
        const fullCorpus = [...step5PromptCorpus, ...storyboardPromptCorpus].join("\n");
        if (scriptQuotes.length > 0 && fullCorpus.trim().length > 0) {
          const normalizedCorpus = normalizeDialogueText(fullCorpus);
          const missingQuotes: string[] = [];
          for (const quote of scriptQuotes) {
            const rawSentences = quote
              .split(/[。！？!?]+/u)
              .map((item) => item.trim())
              .filter((item) => normalizeDialogueText(item).length >= 4);
            const sentencesToCheck = rawSentences.length > 0 ? rawSentences : [quote];
            let quoteCovered = true;
            for (const sentence of sentencesToCheck) {
              const regex = buildSentenceMatchRegex(sentence);
              const normalizedSentence = normalizeDialogueText(sentence);
              if (!normalizedSentence) continue;
              const matched = regex ? regex.test(normalizedCorpus) : normalizedCorpus.includes(normalizedSentence);
              if (!matched) {
                quoteCovered = false;
                break;
              }
            }
            if (!quoteCovered) {
              missingQuotes.push(quote.slice(0, 24) + (quote.length > 24 ? "…" : ""));
            }
          }
          if (missingQuotes.length > 0) {
            emitRuleFinding(
              config,
              "dialogue-coverage-check",
              `剧本中有 ${missingQuotes.length} 处台词未在分镜/视频提示词中覆盖（例如：「${missingQuotes.slice(0, 3).join("」「")}」）`,
              scriptRelPath,
              issues,
              warnings
            );
          }
        }
      }
    }
  }

  return { issues, warnings };
}
