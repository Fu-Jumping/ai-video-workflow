import path from "node:path";

import { updateCodeFenceState, type CodeFenceState } from "./markdown-fence.js";

export type ReferenceAssetKind =
  | "character-triview"
  | "scene-image"
  | "prop-image"
  | "style-image"
  | "reference-image"
  | "transition-frame";

export type EntityRefCategory =
  | "character"
  | "scene"
  | "state"
  | "angle"
  | "prop"
  | "style"
  | "shot"
  | "scene-unit"
  | "group"
  | "segment"
  | "unknown";

export interface EntityRefToken {
  raw: string;
  displayName: string;
  label: string;
  entityId: string;
  prefix: string;
  category: EntityRefCategory;
}

export interface ReferenceAssetToken {
  token: string;
  name: string;
  kind: ReferenceAssetKind;
}

export interface MissingReferenceAsset {
  code: "missing-character-triview" | "missing-scene-reference-image";
  name: string;
  expectedToken: string;
}

interface MarkdownSection {
  heading: string;
  body: string;
}

const referenceAssetPattern = /@([^@\s，。、；;：:（）()【】\[\]<>《》"'`]+?)(三视图|场景图|道具图|风格图|参考图|衔接帧)/gu;
const entityRefPattern = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
const levelOneHeadingPattern = /^#\s+(.+?)\s*#*\s*$/u;
const singleEntityRelPathPattern = /^02_世界设定\/(?:角色|场景|道具|风格)\/[^/]+\//u;
const variantHeadingPattern = /^(?:状态|角度)\s*[：:]/u;
const structuralBodyHeadingSet = new Set([
  "基本信息", "外观特征", "外观", "参考资产", "参考图版式与用途", "连续性规则",
  "角色清单", "场景清单", "道具清单", "道具总表", "道具说明", "风格说明",
  "画风基调", "美术风格", "摄影与光线", "材质与色彩", "参考与禁忌", "资产清单",
  "文件用途", "场景图用途", "下游继承规则", "核心道具详述", "关键道具", "重要道具",
  "核心道具", "道具与载体", "声音与台词", "台词与口音", "性格与动机", "备注", "说明"
]);
const mainCharacterPattern = /^\s*[-*]?\s*\*{0,2}(?:主角色|角色类型|类型)\*{0,2}\s*[：:]\s*\*{0,2}(?:是|主角色)\*{0,2}\s*$/mu;
const specialScenePattern = /^\s*[-*]?\s*\*{0,2}(?:需要场景(?:设定)?图|特殊场景|特殊区域|特殊布景)\*{0,2}\s*[：:]\s*\*{0,2}是\*{0,2}\s*$/mu;
const specialPropPattern = /^\s*[-*]?\s*\*{0,2}(?:需要道具(?:设定|参考)?图|核心道具|关键道具)\*{0,2}\s*[：:]\s*\*{0,2}是\*{0,2}\s*$/mu;
const illustrativePlaceholderNamePattern =
  /^(?:x+|X+|某+|名称|示例[^\s]*|(?:角色|场景|道具|风格|参考|衔接|衔接帧)示例|角色名(?:_.*)?|场景名(?:_.*)?|道具名(?:_.*)?|参考名(?:_.*)?|衔接名(?:_.*)?|衔接帧名(?:_.*)?|角色|场景|道具|参考|衔接|衔接帧)$/u;

/** 解包行内反引号里的 `@...` 标记（兼容 Step 2 官方模板 `` `@角色名_日常装束三视图` `` 与单反引号写法）。 */
export function unwrapInlineCodeAtTokens(text: string): string {
  return text.replace(/`+([^`\r\n]*@[^`\r\n]*)`+/gu, "$1");
}
// Self-check blocks carry illustrative tokens such as `@xx三视图` that must not be read as
// declared reference assets. Strip them before extraction so templates can keep a self-check.
const selfCheckHeadingPattern = /^#{2,4}\s*(?:中文?)?自检(?:\s|#|$|[：:])/u;
const excludedBindingHeadingPattern = /^#{2,4}\s*(?:(?:六、\s*)?共同要求|负面约束|(?:中文?)?自检)(?:\s|#|$|[：:])/u;
const negatedFullWidthParenPattern =
  /（[^（）\r\n]*(?:不绑定|禁用|勿绑|严禁[^（）\r\n]*(?:绑定|带入)|绝不[^（）\r\n]*带入|不出现|排除)[^（）\r\n]*）/gu;
const negatedAsciiParenPattern =
  /\([^()\r\n]*(?:不绑定|禁用|勿绑|严禁[^()\r\n]*(?:绑定|带入)|绝不[^()\r\n]*带入|不出现|排除)[^()\r\n]*\)/gu;
const clauseSeparatorPattern = /[。；;，,\r\n]+/u;
const negatedBindingClausePattern =
  /(?:不绑定|禁用|勿绑|严禁[^\n。；;，,]*(?:绑定|带入)|绝不[^\n。；;，,]*带入|不出现|排除)/u;
const transitionFrameNameHintPattern = /(?:尾帧|首帧|过渡帧)/u;

function stripMarkdownSections(content: string, headingPattern: RegExp): string {
  const lines = content.split(/\r?\n/u);
  const kept: string[] = [];
  let skipLevel: number | null = null;
  let fence: CodeFenceState | null = null;
  for (const line of lines) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      if (skipLevel === null) {
        kept.push(line);
      }
      continue;
    }
    const headingMatch = line.match(/^(#{1,6})\s+/u);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (skipLevel !== null && level <= skipLevel) {
        skipLevel = null;
      }
      if (skipLevel === null && headingPattern.test(line)) {
        skipLevel = level;
        continue;
      }
    }
    if (skipLevel === null) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

const entityRefCategoryByPrefix: Record<string, EntityRefCategory> = {
  chr: "character",
  scn: "scene",
  sta: "state",
  ang: "angle",
  prop: "prop",
  sty: "style",
  shot: "shot",
  scene: "scene-unit",
  group: "group",
  seg: "segment",
};

export function classifyEntityRefPrefix(entityId: string): { prefix: string; category: EntityRefCategory } {
  const prefix = entityId.split("-")[0] ?? "";
  return {
    prefix,
    category: entityRefCategoryByPrefix[prefix] ?? "unknown",
  };
}

export function extractEntityRefs(content: string): EntityRefToken[] {
  const searchable = stripMarkdownSections(content, selfCheckHeadingPattern);
  const refs: EntityRefToken[] = [];
  for (const match of searchable.matchAll(entityRefPattern)) {
    const raw = match[0];
    const rawDisplayName = match[1] ?? "";
    const displayName = rawDisplayName.startsWith("@") ? rawDisplayName.slice(1) : rawDisplayName;
    const entityId = match[2] ?? "";
    const { prefix, category } = classifyEntityRefPrefix(entityId);
    refs.push({
      raw,
      displayName,
      label: `@${displayName}`,
      entityId,
      prefix,
      category,
    });
  }
  return refs;
}

export function stripEntityRefSyntax(text: string): string {
  return text.replace(entityRefPattern, (_full, rawDisplayName: string) => (
    rawDisplayName.startsWith("@") ? rawDisplayName : `@${rawDisplayName}`
  ));
}

function uniqueReferenceAssets(tokens: ReferenceAssetToken[]): ReferenceAssetToken[] {
  const seen = new Set<string>();
  const unique: ReferenceAssetToken[] = [];
  for (const token of tokens) {
    if (seen.has(token.token)) {
      continue;
    }
    seen.add(token.token);
    unique.push(token);
  }
  return unique;
}

function isStructuralOrVariantHeading(heading: string): boolean {
  const trimmed = heading.trim();
  if (variantHeadingPattern.test(trimmed)) return true;
  if (structuralBodyHeadingSet.has(trimmed)) return true;
  const stem = trimmed.replace(/[（(][^（）()]*[）)]/gu, "").trim();
  return structuralBodyHeadingSet.has(stem);
}

function markdownSections(content: string, options?: { relPath?: string }): MarkdownSection[] {
  const normalizedRelPath = options?.relPath?.replace(/\\/gu, "/").replace(/^\.\//u, "") ?? "";
  const isSingleEntityPath = normalizedRelPath.length > 0 && singleEntityRelPathPattern.test(normalizedRelPath);

  const rawLines = content.split("\n");
  const h2Matches: Array<{ heading: string; lineStart: number; bodyStart: number }> = [];
  let h1Heading: string | null = null;
  let fence: CodeFenceState | null = null;
  let cursor = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const lineStart = cursor;
    const lineEnd = cursor + rawLine.length;
    cursor = lineEnd + 1;
    const withoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const line = i === 0 && withoutCr.charCodeAt(0) === 0xfeff ? withoutCr.slice(1) : withoutCr;

    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }

    if (h1Heading === null) {
      const h1 = line.match(levelOneHeadingPattern);
      if (h1) {
        h1Heading = (h1[1] ?? "").trim();
        continue;
      }
    }

    const h2 = line.match(/^##\s+(.+?)\s*#*\s*$/u);
    if (h2) {
      h2Matches.push({
        heading: (h2[1] ?? "").trim(),
        lineStart,
        bodyStart: lineEnd
      });
    }
  }

  const hasOnlyStructuralOrVariantH2 = h2Matches.every((match) => {
    const rawLine = `## ${match.heading}`;
    return excludedBindingHeadingPattern.test(rawLine) || isStructuralOrVariantHeading(match.heading);
  });

  if (h1Heading !== null && (isSingleEntityPath || hasOnlyStructuralOrVariantH2)) {
    const bodyWithoutExcluded = stripMarkdownSections(content, excludedBindingHeadingPattern);
    return [
      {
        heading: h1Heading,
        body: bodyWithoutExcluded
      }
    ];
  }

  return h2Matches.map((match, index) => {
    const bodyEnd = h2Matches[index + 1]?.lineStart ?? content.length;
    return {
      heading: match.heading,
      body: content.slice(match.bodyStart, bodyEnd)
    };
  });
}

function classifyReferenceAssetKind(
  name: string,
  suffix: string,
  options?: { step?: number }
): ReferenceAssetKind {
  if (suffix === "三视图") return "character-triview";
  if (suffix === "衔接帧") return "transition-frame";
  if (suffix === "场景图") return "scene-image";
  if (suffix === "风格图") return "style-image";
  if (suffix === "参考图") {
    // 保留 `@...同帧参考图` 向后兼容为场景/通用参考图；Step 5 显式尾帧/首帧/过渡帧归为衔接帧；其余通用 `@...参考图` 独立归类为 `reference-image`。
    if (name.endsWith("同帧")) return "scene-image";
    if (options?.step === 5 && transitionFrameNameHintPattern.test(name)) return "transition-frame";
    return "reference-image";
  }
  return "prop-image";
}

export function extractReferenceAssets(content: string, options?: { step?: number }): ReferenceAssetToken[] {
  const searchable = stripMarkdownSections(content, selfCheckHeadingPattern);
  const tokens = [...searchable.matchAll(referenceAssetPattern)].map((match) => {
    const name = match[1] ?? "";
    const suffix = match[2] ?? "";
    const kind = classifyReferenceAssetKind(name, suffix, options);
    return {
      token: `@${name}${suffix}`,
      name,
      kind
    } satisfies ReferenceAssetToken;
  });
  return uniqueReferenceAssets(tokens);
}

/**
 * 抽取真正绑定的 `@` 参考资产（全仓唯一规范实现）：
 * 1. 当 `options?.excludeSections` 为 true 时，先剥离 `## 六、共同要求`、`## 负面约束`、`## 自检`/`## 中文自检`；
 * 2. 在切分前剥离含否定/禁绑关键词的中英文括号说明（如 `绑定 @老陈三视图（不绑定 @烧纸灰堆道具图）`）；
 * 3. 按子句（`[。；;，,\n]`）切分并跳过含否定/禁绑语境的子句，保护同一行后续有效子句里的绑定。
 */
export function extractBoundReferenceAssets(
  content: string,
  options?: { step?: number; excludeSections?: boolean }
): ReferenceAssetToken[] {
  let searchable = stripMarkdownSections(
    content,
    options?.excludeSections ? excludedBindingHeadingPattern : selfCheckHeadingPattern
  );
  searchable = searchable
    .replace(negatedFullWidthParenPattern, "")
    .replace(negatedAsciiParenPattern, "");
  const tokens: ReferenceAssetToken[] = [];
  for (const clause of searchable.split(clauseSeparatorPattern)) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    if (negatedBindingClausePattern.test(trimmed)) continue;
    tokens.push(...extractReferenceAssets(trimmed, options));
  }
  return uniqueReferenceAssets(tokens);
}

const ENTITY_CATEGORY_TO_REFERENCE_KIND: Partial<Record<EntityRefCategory, ReferenceAssetKind>> = {
  character: "character-triview",
  state: "character-triview",
  scene: "scene-image",
  angle: "scene-image",
  prop: "prop-image",
  style: "style-image"
};

const ENTITY_CATEGORY_DEFAULT_SUFFIX: Partial<Record<EntityRefCategory, string>> = {
  character: "三视图",
  state: "三视图",
  scene: "场景图",
  angle: "场景图",
  prop: "道具图",
  style: "风格图"
};

const REFERENCE_ASSET_SUFFIX_END_PATTERN = /(?:三视图|场景图|道具图|风格图|参考图|衔接帧)$/u;

/**
 * 合并参考资产列表时，若同一主体与类别已存在带后缀的规范引用（如 `@老陈三视图`），
 * 自动折叠同主体无后缀裸实体引用（如 `@老陈`），避免重复占槽；
 * 未声明后缀图的裸实体引用保持原样，不伪造未声明的 `@名称道具图` / `@名称三视图`。
 */
export function deduplicateReferenceAssetsWithBareEntityRefs(
  tokens: readonly ReferenceAssetToken[]
): ReferenceAssetToken[] {
  const suffixedByNameAndKind = new Set<string>();
  for (const item of tokens) {
    if (REFERENCE_ASSET_SUFFIX_END_PATTERN.test(item.token)) {
      suffixedByNameAndKind.add(`${item.kind}::${item.name}`);
    }
  }
  const filtered = tokens.filter(
    (item) =>
      REFERENCE_ASSET_SUFFIX_END_PATTERN.test(item.token) ||
      !suffixedByNameAndKind.has(`${item.kind}::${item.name}`)
  );
  return uniqueReferenceAssets(filtered);
}

/**
 * 在 `extractBoundReferenceAssets` 基础上合并二合一实体引用 `[@名称](ref:id)`（含无后缀 `[@老陈](ref:chr-001)`）：
 * - 当调用方传入 Step 2 已声明集合 `declaredTokens` 且对应规范后缀标记（三视图/场景图/道具图/风格图/参考图）真实存在时，
 *   将无后缀实体引用归一到已声明标记，确保能命中本地文件与已知瑕疵；
 * - 未在 Step 2 声明后缀图的实体保持无后缀 `@名称`，避免向生成总单伪造未声明的 `@名称道具图` 导致校验误报；
 * - 若同一文本中已同时出现同主体带后缀引用（如 `@老陈三视图`），无后缀 `[@老陈]` 自动去重折叠不重复占槽。
 */
export function extractBoundReferenceAssetsWithEntityRefs(
  content: string,
  options?: { step?: number; excludeSections?: boolean; declaredTokens?: ReadonlySet<string> }
): ReferenceAssetToken[] {
  let searchable = stripMarkdownSections(
    content,
    options?.excludeSections ? excludedBindingHeadingPattern : selfCheckHeadingPattern
  );
  searchable = searchable
    .replace(negatedFullWidthParenPattern, "")
    .replace(negatedAsciiParenPattern, "");
  const declaredTokens = options?.declaredTokens;
  const tokens: ReferenceAssetToken[] = [];
  for (const clause of searchable.split(clauseSeparatorPattern)) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    if (negatedBindingClausePattern.test(trimmed)) continue;
    tokens.push(...extractReferenceAssets(trimmed, options));
    for (const ref of extractEntityRefs(trimmed)) {
      const kind = ENTITY_CATEGORY_TO_REFERENCE_KIND[ref.category];
      if (!kind) continue;
      const hasExplicitSuffix = REFERENCE_ASSET_SUFFIX_END_PATTERN.test(ref.displayName);
      if (hasExplicitSuffix) {
        tokens.push({
          token: `@${ref.displayName}`,
          name: ref.displayName.replace(REFERENCE_ASSET_SUFFIX_END_PATTERN, ""),
          kind
        });
        continue;
      }
      const defaultSuffix = ENTITY_CATEGORY_DEFAULT_SUFFIX[ref.category] ?? "";
      const candidateDefault = defaultSuffix ? `@${ref.displayName}${defaultSuffix}` : "";
      const candidateGeneric = `@${ref.displayName}参考图`;
      let resolvedToken = `@${ref.displayName}`;
      if (declaredTokens) {
        if (candidateDefault && declaredTokens.has(candidateDefault)) {
          resolvedToken = candidateDefault;
        } else if (declaredTokens.has(candidateGeneric)) {
          resolvedToken = candidateGeneric;
        }
      }
      tokens.push({
        token: resolvedToken,
        name: ref.displayName,
        kind
      });
    }
  }
  return deduplicateReferenceAssetsWithBareEntityRefs(tokens);
}

export function formatReferenceAssets(tokens: readonly ReferenceAssetToken[]): string {
  return tokens.length > 0 ? tokens.map((token) => token.token).join("、") : "未声明";
}

export function missingReferenceAssets(required: readonly ReferenceAssetToken[], actual: readonly ReferenceAssetToken[]): ReferenceAssetToken[] {
  const actualTokens = new Set(actual.map((token) => token.token));
  return required.filter((token) => !actualTokens.has(token.token));
}

export function hasReferenceAssetRequirementSection(content: string): boolean {
  let fence: CodeFenceState | null = null;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.replace(/^\uFEFF/u, "");
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) continue;
    if (/^##\s+参考资产要求\s*$/u.test(line)) {
      return true;
    }
  }
  return false;
}

export function findMissingCharacterTriViews(
  content: string,
  options?: { relPath?: string }
): MissingReferenceAsset[] {
  const missing: MissingReferenceAsset[] = [];
  for (const section of markdownSections(content, options)) {
    if (!mainCharacterPattern.test(section.body)) {
      continue;
    }
    const expectedToken = `@${section.heading}三视图`;
    if (!section.body.includes(expectedToken)) {
      missing.push({
        code: "missing-character-triview",
        name: section.heading,
        expectedToken
      });
    }
  }
  return missing;
}

export function findMissingSceneReferenceImages(
  content: string,
  options?: { relPath?: string }
): MissingReferenceAsset[] {
  const missing: MissingReferenceAsset[] = [];
  for (const section of markdownSections(content, options)) {
    if (!specialScenePattern.test(section.body)) {
      continue;
    }
    const expectedToken = `@${section.heading}场景图`;
    if (!section.body.includes(expectedToken)) {
      missing.push({
        code: "missing-scene-reference-image",
        name: section.heading,
        expectedToken
      });
    }
  }
  return missing;
}

// Reference assets a Step 2 file genuinely declares: main characters (主角色：是), special
// scenes (需要场景图：是), and props (either flat `## <道具名>` with `需要道具图：是` or explicit
// `@<道具名>道具图` tokens registered in a Step 2 prop document such as `02_世界设定/道具/<道具名>/00_<道具名>.md`).
// Seeded template placeholders (主角色：是 / 否 or `@xxx道具图`) never match.
export function declaredReferenceAssetTokens(
  content: string,
  options?: { relPath?: string }
): ReferenceAssetToken[] {
  const declared: ReferenceAssetToken[] = [];
  for (const section of markdownSections(content, options)) {
    const isMainCharacter = mainCharacterPattern.test(section.body);
    const isSpecialScene = specialScenePattern.test(section.body);
    const isSpecialProp = specialPropPattern.test(section.body);
    if (isMainCharacter) {
      declared.push({
        token: `@${section.heading}三视图`,
        name: section.heading,
        kind: "character-triview"
      });
    }
    if (isSpecialScene) {
      declared.push({
        token: `@${section.heading}场景图`,
        name: section.heading,
        kind: "scene-image"
      });
    }
    if (isSpecialProp) {
      declared.push({
        token: `@${section.heading}道具图`,
        name: section.heading,
        kind: "prop-image"
      });
    }
    // Within an active character / scene / prop section, allow fine-grained 1-to-1 sub-tokens
    // (such as `@老陈家院落_院内北侧正房场景图` or `@老陈_出行鸭舌帽夹克三视图`) so multi-angle scenes
    // and multi-outfit characters can bind each concrete reference image unambiguously.
    if (isMainCharacter || isSpecialScene || isSpecialProp) {
      const sectionWithUnwrappedTokens = unwrapInlineCodeAtTokens(section.body);
      for (const token of extractBoundReferenceAssets(sectionWithUnwrappedTokens, { excludeSections: true })) {
        if (!illustrativePlaceholderNamePattern.test(token.name)) {
          declared.push(token);
        }
      }
    }
  }
  // Allow prop documents in Step 2 (e.g. `02_世界设定/道具/<道具名>/00_<道具名>.md`) to declare `@<道具名>道具图`
  // directly (with or without backticks) without forcing 20+ flat H2 sections, while filtering template placeholders.
  const unwrappedContent = unwrapInlineCodeAtTokens(content);
  for (const token of extractBoundReferenceAssets(unwrappedContent, { excludeSections: true })) {
    if (
      (token.kind === "prop-image" ||
        token.kind === "style-image" ||
        token.kind === "transition-frame" ||
        token.token.endsWith("参考图")) &&
      !illustrativePlaceholderNamePattern.test(token.name)
    ) {
      declared.push(token);
    }
  }
  return uniqueReferenceAssets(declared);
}

const markdownLinkInnerPattern = /\[[^\]\r\n]*\]\((<[^>\r\n]+>(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?|[^)\r\n]+)\)/gu;
const imageExtensionPattern = /\.(?:jpg|jpeg|png|webp|gif|bmp)$/iu;
const inlineCodeImageFilePathPattern = /`([^`\r\n]+?\.(?:jpg|jpeg|png|webp|gif|bmp))`/giu;
const plainRelativeImagePathPattern =
  /(?:^|[\s|→:：])((?:\.\.?\/)?[^\s|()（）\[\]`"'<>→:：、，。；;*?]+?\.(?:png|jpg|jpeg|webp|gif|bmp))(?=$|[\s|，。；;）)\],])/giu;
const pendingSlotNotePattern = /(?:预留槽位|预留位置)[：:]\s*([^\r\n|]+)/u;

/** 解析 CommonMark 链接目标：支持 `<含空格路径>`、末尾标题后缀（"title"/'title'/(title)），并剥离 `?query` 与 `#fragment`。 */
export function parseMarkdownLinkDestination(rawInner: string): string {
  const trimmed = rawInner.trim();
  if (!trimmed) {
    return "";
  }
  let target: string;
  if (trimmed.startsWith("<")) {
    const closeIndex = trimmed.indexOf(">");
    target = closeIndex > 1 ? trimmed.slice(1, closeIndex).trim() : trimmed.slice(1).trim();
  } else {
    target = trimmed
      .replace(/\s+(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|\([^)\r\n]*\))\s*$/u, "")
      .trim();
  }
  return target.split(/[?#]/u, 1)[0]?.trim() ?? "";
}

/** 按路径段安全解码 URL 百分号编码（如 `%20` 或 UTF-8 中文编码），遇到非法 `%` 时原样保留该段。 */
export function safeDecodeUriPath(target: string): string {
  return target
    .split("/")
    .map((segment) => {
      if (!segment.includes("%")) {
        return segment;
      }
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

const STEP2_PROJECT_ROOT_PREFIXES: readonly string[] = [
  "02_世界设定/",
  "04_关键帧生成/",
  "05_视频生成/",
  "outputs/",
  "assets/library/"
];

function normalizeStep2MediaTarget(rawTarget: string, baseDir: string): string | null {
  const parsed = parseMarkdownLinkDestination(rawTarget);
  if (!parsed) {
    return null;
  }
  const decoded = safeDecodeUriPath(parsed).replace(/\\/gu, "/");
  if (
    !decoded ||
    decoded.includes("\0") ||
    /^(?:[a-z][a-z0-9+.-]*:|\/|[A-Za-z]:)/iu.test(decoded)
  ) {
    return null;
  }
  const decodedCompare = process.platform === "win32" ? decoded.toLowerCase() : decoded;
  const hasProjectRootPrefix = STEP2_PROJECT_ROOT_PREFIXES.some((prefix) =>
    decodedCompare.startsWith(process.platform === "win32" ? prefix.toLowerCase() : prefix)
  );
  const basePrefix = baseDir && baseDir !== "." ? `${baseDir}/` : "";
  const hasBasePrefix =
    basePrefix.length > 0 &&
    (process.platform === "win32"
      ? decodedCompare.startsWith(basePrefix.toLowerCase())
      : decoded.startsWith(basePrefix));
  const joined = hasProjectRootPrefix || hasBasePrefix ? decoded : path.posix.join(baseDir, decoded);
  const normalized = path.posix.normalize(joined);
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

/**
 * Extracts 1-to-1 `@token -> projectRelativeMediaPath` mappings from a Step 2 Markdown file.
 * Supports bare or backtick-wrapped `@...(三视图|场景图|道具图|参考图|衔接帧)` tokens alongside:
 * 1) Markdown links `[label](path.ext)`, `[label](<path with spaces.ext> "title")`, or percent-encoded URLs,
 * 2) backtick-wrapped relative paths `` `02_世界设定/道具/<道具名>/....png` `` (or entity-relative paths), or
 * 3) plain relative image paths in tables or after `→` (e.g. `| @旧铁皮手电筒道具图 | 旧铁皮手电筒_道具图_v001_c01.png |`).
 */
export function extractDeclaredTokenFileLinks(content: string, step2FileRelPath: string): Map<string, string> {
  const result = new Map<string, string>();
  const baseDir = path.posix.dirname(step2FileRelPath.replace(/\\/gu, "/"));
  for (const rawLine of content.split(/\r?\n/u)) {
    const lineWithTokens = unwrapInlineCodeAtTokens(rawLine);
    const tokens = extractReferenceAssets(lineWithTokens).filter(
      (item) => !illustrativePlaceholderNamePattern.test(item.name)
    );
    if (tokens.length !== 1) continue;
    const imageLinks: string[] = [];
    for (const match of rawLine.matchAll(markdownLinkInnerPattern)) {
      const destination = parseMarkdownLinkDestination(match[1] ?? "");
      const decodedDest = safeDecodeUriPath(destination);
      if (!imageExtensionPattern.test(decodedDest)) continue;
      const normalized = normalizeStep2MediaTarget(match[1] ?? "", baseDir);
      if (normalized && !imageLinks.includes(normalized)) {
        imageLinks.push(normalized);
      }
    }
    if (imageLinks.length === 0) {
      for (const match of rawLine.matchAll(inlineCodeImageFilePathPattern)) {
        const normalized = normalizeStep2MediaTarget(match[1] ?? "", baseDir);
        if (normalized && !imageLinks.includes(normalized)) {
          imageLinks.push(normalized);
        }
      }
    }
    if (imageLinks.length === 0) {
      for (const match of rawLine.matchAll(plainRelativeImagePathPattern)) {
        const normalized = normalizeStep2MediaTarget(match[1] ?? "", baseDir);
        if (normalized && !imageLinks.includes(normalized)) {
          imageLinks.push(normalized);
        }
      }
    }
    if (imageLinks.length === 1 && !result.has(tokens[0].token)) {
      result.set(tokens[0].token, imageLinks[0]);
    }
  }
  return result;
}

/**
 * Extracts `@token -> pendingNote` mappings for reserved reference slots declared in Step 2
 * (e.g. `- `@镜头006尾帧_同帧参考图` → 预留槽位：待镜头-006视频生成后截取尾帧存入 ...`).
 */
export function extractDeclaredTokenPendingNotes(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/u)) {
    const lineWithTokens = unwrapInlineCodeAtTokens(rawLine);
    const tokens = extractReferenceAssets(lineWithTokens).filter(
      (item) => !illustrativePlaceholderNamePattern.test(item.name)
    );
    if (tokens.length !== 1 || result.has(tokens[0].token)) continue;
    const noteMatch = rawLine.match(pendingSlotNotePattern);
    if (!noteMatch) continue;
    const note = (noteMatch[1] ?? "").trim().replace(/[。；;]+$/u, "");
    if (note.length > 0) {
      result.set(tokens[0].token, note);
    }
  }
  return result;
}
