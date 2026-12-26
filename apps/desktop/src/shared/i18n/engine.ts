// Unified multilingual translation engine for CraneFilm Desktop.
// Single engine driving all target locales (en, ja, fr, es) with:
// 1. O(1) exact dictionary lookup (strictly typed across all 4 target locales)
// 2. Shared structured dynamic pattern rules (parse once, format per-locale with ICU plural & native word order)
// 3. Safe compound delimiter decomposition (" · ", "：", "（...）", React split count suffixes)
// Zero DOM / Electron dependencies.

import { EN_CATALOG } from "./catalogs/en.js";
import { ES_CATALOG } from "./catalogs/es.js";
import { FR_CATALOG } from "./catalogs/fr.js";
import { JA_CATALOG } from "./catalogs/ja.js";
import { ZH_TW_CATALOG } from "./catalogs/zh-TW.js";
import type { TranslationDictionary } from "./catalogs/types.js";
import { formatMessage } from "./formatter.js";
import type { ResolvedLocale, TargetLocale } from "./locales.js";
import { normalizePatternOutput, SHARED_PATTERN_RULES } from "./patterns.js";

const CJK_RE = /[\u4e00-\u9fff]/u;

/**
 * Field labels whose value half (`标签：值`) represents user-authored content
 * (project/character/scene/prop/shot names, file paths, subtitles, titles).
 * For these labels, translate only the label prefix and preserve the user value verbatim.
 */
const USER_CONTENT_COLON_LABELS: ReadonlySet<string> = new Set([
  "项目",
  "文件",
  "名称",
  "路径",
  "角色",
  "场景",
  "道具",
  "字幕",
  "标题",
  "镜头",
  "文件名",
  "目录",
  "文稿",
  "展示名",
  "源路径",
  "目标路径",
  "别名",
  "对象",
  "素材",
  "人物",
  "地点",
]);

export const LOCALE_CATALOGS: Readonly<Record<TargetLocale, TranslationDictionary>> = {
  "zh-TW": ZH_TW_CATALOG,
  en: EN_CATALOG,
  ja: JA_CATALOG,
  fr: FR_CATALOG,
  es: ES_CATALOG,
};

/**
 * React sometimes splits `<span>{count} 场</span>` into separate DOM text nodes (`count`, `" 场"`).
 * Map standalone leading-whitespace Chinese counters to clean target-locale suffixes.
 */
const SPLIT_SUFFIX_MAP: Readonly<Record<string, Readonly<Record<TargetLocale, { one: string; other: string }>>>> = {
  场: {
    "zh-TW": { one: "場", other: "場" },
    en: { one: "scene", other: "scenes" },
    ja: { one: "シーン", other: "シーン" },
    fr: { one: "scène", other: "scènes" },
    es: { one: "escena", other: "escenas" },
  },
  镜: {
    "zh-TW": { one: "鏡頭", other: "鏡頭" },
    en: { one: "shot", other: "shots" },
    ja: { one: "カット", other: "カット" },
    fr: { one: "plan", other: "plans" },
    es: { one: "plano", other: "planos" },
  },
  镜头: {
    "zh-TW": { one: "鏡頭", other: "鏡頭" },
    en: { one: "shot", other: "shots" },
    ja: { one: "カット", other: "カット" },
    fr: { one: "plan", other: "plans" },
    es: { one: "plano", other: "planos" },
  },
  段: {
    "zh-TW": { one: "段", other: "段" },
    en: { one: "beat", other: "beats" },
    ja: { one: "パート", other: "パート" },
    fr: { one: "segment", other: "segments" },
    es: { one: "segmento", other: "segmentos" },
  },
  张: {
    "zh-TW": { one: "張", other: "張" },
    en: { one: "image", other: "images" },
    ja: { one: "枚", other: "枚" },
    fr: { one: "image", other: "images" },
    es: { one: "imagen", other: "imágenes" },
  },
  项: {
    "zh-TW": { one: "項", other: "項" },
    en: { one: "item", other: "items" },
    ja: { one: "件", other: "件" },
    fr: { one: "élément", other: "éléments" },
    es: { one: "elemento", other: "elementos" },
  },
  个: {
    "zh-TW": { one: "個", other: "個" },
    en: { one: "item", other: "items" },
    ja: { one: "件", other: "件" },
    fr: { one: "élément", other: "éléments" },
    es: { one: "elemento", other: "elementos" },
  },
  份: {
    "zh-TW": { one: "份", other: "份" },
    en: { one: "file", other: "files" },
    ja: { one: "件", other: "件" },
    fr: { one: "fichier", other: "fichiers" },
    es: { one: "archivo", other: "archivos" },
  },
  处: {
    "zh-TW": { one: "處", other: "處" },
    en: { one: "item", other: "items" },
    ja: { one: "箇所", other: "箇所" },
    fr: { one: "élément", other: "éléments" },
    es: { one: "elemento", other: "elementos" },
  },
  条: {
    "zh-TW": { one: "則", other: "則" },
    en: { one: "item", other: "items" },
    ja: { one: "件", other: "件" },
    fr: { one: "élément", other: "éléments" },
    es: { one: "elemento", other: "elementos" },
  },
  组: {
    "zh-TW": { one: "組", other: "組" },
    en: { one: "group", other: "groups" },
    ja: { one: "グループ", other: "グループ" },
    fr: { one: "groupe", other: "groupes" },
    es: { one: "grupo", other: "grupos" },
  },
  行: {
    "zh-TW": { one: "行", other: "行" },
    en: { one: "line", other: "lines" },
    ja: { one: "行", other: "行" },
    fr: { one: "ligne", other: "lignes" },
    es: { one: "línea", other: "líneas" },
  },
  秒: {
    "zh-TW": { one: "秒", other: "秒" },
    en: { one: "s", other: "s" },
    ja: { one: "秒", other: "秒" },
    fr: { one: "s", other: "s" },
    es: { one: "s", other: "s" },
  },
  笔: {
    "zh-TW": { one: "筆", other: "筆" },
    en: { one: "run", other: "runs" },
    ja: { one: "件", other: "件" },
    fr: { one: "tâche", other: "tâches" },
    es: { one: "ejecución", other: "ejecuciones" },
  },
  点: {
    "zh-TW": { one: "點", other: "點" },
    en: { one: "credit", other: "credits" },
    ja: { one: "クレジット", other: "クレジット" },
    fr: { one: "crédit", other: "crédits" },
    es: { one: "crédito", other: "créditos" },
  },
};

const COLON_SEPARATOR: Readonly<Record<TargetLocale, string>> = {
  "zh-TW": "：",
  en: ": ",
  ja: "：",
  fr: " : ",
  es: ": ",
};

const PAREN_FORMAT: Readonly<Record<TargetLocale, [string, string]>> = {
  "zh-TW": ["（", "）"],
  en: [" (", ")"],
  ja: ["（", "）"],
  fr: [" (", ")"],
  es: [" (", ")"],
};

function joinWithEdgeWhitespace(leadingWs: string, translated: string, trailingWs: string): string {
  let body = translated;
  if (leadingWs.endsWith(" ") && body.startsWith(" ")) {
    body = body.replace(/^ +/u, "");
  }
  if (trailingWs.startsWith(" ") && body.endsWith(" ")) {
    body = body.replace(/ +$/u, "");
  }
  return `${leadingWs}${body}${trailingWs}`;
}

function translateInternal(raw: string, locale: TargetLocale, depth: number, precedingCount?: number): string {
  if (!raw || depth > 5 || !CJK_RE.test(raw)) return raw;

  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const startIdx = raw.indexOf(trimmed);
  const leadingWs = raw.slice(0, startIdx);
  const trailingWs = raw.slice(startIdx + trimmed.length);

  // 1. React split numeric suffix text nodes (e.g. `<span>{count} 场</span>` -> `" 场"`)
  //    Must run BEFORE exact dictionary lookup so `" 场"` renders as `" scenes"` / `" escenas"` instead of singular `" Scene"`!
  if (leadingWs.length > 0) {
    const suffix = SPLIT_SUFFIX_MAP[trimmed];
    if (suffix !== undefined) {
      const pair = suffix[locale];
      const useSingular =
        precedingCount !== undefined &&
        (locale === "fr" ? precedingCount === 0 || precedingCount === 1 : precedingCount === 1);
      const target = useSingular ? pair.one : pair.other;
      const lead = locale === "ja" && leadingWs === " " ? "" : leadingWs;
      return `${lead}${target}${trailingWs}`;
    }
  }

  // 2. Exact dictionary lookup (O(1))
  const catalog = LOCALE_CATALOGS[locale];
  const exact = catalog[trimmed];
  if (exact !== undefined) {
    return joinWithEdgeWhitespace(leadingWs, exact, trailingWs);
  }

  // 2.5 Exact "已知标签：值" decomposition before broad regex patterns so
  //     exact prefix labels like "新建画布失败：..." are never hijacked by "新建(.+)".
  const directColonIdx = trimmed.indexOf("：");
  if (directColonIdx > 0) {
    const directHead = trimmed.slice(0, directColonIdx).trim();
    const exactHead = catalog[directHead];
    if (exactHead !== undefined) {
      const directTail = trimmed.slice(directColonIdx + 1).trim();
      if (!directTail) {
        const sep = locale === "ja" || locale === "zh-TW" ? "：" : locale === "fr" ? " :" : ":";
        return joinWithEdgeWhitespace(leadingWs, `${exactHead}${sep}`, trailingWs);
      }
      const tailTranslated = USER_CONTENT_COLON_LABELS.has(directHead)
        ? directTail
        : translateInternal(directTail, locale, depth + 1);
      return joinWithEdgeWhitespace(leadingWs, `${exactHead}${COLON_SEPARATOR[locale]}${tailTranslated}`, trailingWs);
    }
  }

  // 3. Shared structured dynamic pattern rules (single regex parser -> locale-specific ICU template)
  const subTranslate = (sub: string): string => translateInternal(sub, locale, depth + 1);
  for (const rule of SHARED_PATTERN_RULES) {
    const match = trimmed.match(rule.pattern);
    if (match) {
      const hasEmptyCapture = match.slice(1).some((cap) => cap === undefined || cap === "");
      const params = rule.params(match, subTranslate);
      const formatted = normalizePatternOutput(
        formatMessage(rule.templates[locale], params, locale),
        hasEmptyCapture,
        locale,
      );
      return joinWithEdgeWhitespace(leadingWs, formatted, trailingWs);
    }
  }

  // 4. Safe decomposition for compound UI chrome joined by " · "
  if (trimmed.includes(" · ")) {
    const parts = trimmed.split(" · ");
    let changed = false;
    const mapped = parts.map((part) => {
      const next = translateInternal(part, locale, depth + 1);
      if (next !== part) changed = true;
      return next;
    });
    if (changed) {
      return joinWithEdgeWhitespace(leadingWs, mapped.join(" · "), trailingWs);
    }
  }

  // 5. Safe decomposition for "标签：值" pairs (only when head is a known catalog/pattern UI label)
  const colonIndex = trimmed.indexOf("：");
  if (colonIndex > 0) {
    const head = trimmed.slice(0, colonIndex).trim();
    const tail = trimmed.slice(colonIndex + 1).trim();
    const headTranslated =
      catalog[head] ??
      (head !== trimmed ? translateInternal(head, locale, depth + 1) : head);
    if (headTranslated !== head) {
      if (!tail) {
        const sep = locale === "ja" || locale === "zh-TW" ? "：" : locale === "fr" ? " :" : ":";
        return joinWithEdgeWhitespace(leadingWs, `${headTranslated}${sep}`, trailingWs);
      }
      const tailTranslated = USER_CONTENT_COLON_LABELS.has(head)
        ? tail
        : translateInternal(tail, locale, depth + 1);
      return joinWithEdgeWhitespace(leadingWs, `${headTranslated}${COLON_SEPARATOR[locale]}${tailTranslated}`, trailingWs);
    }
  }

  // 6. Safe decomposition for "主文案（补充说明）" or standalone "（补充说明）" when inner/outer matches a known UI phrase
  const parenMatch = trimmed.match(/^(.+?)（([^（）]+)）$/u);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const inner = parenMatch[2]!.trim();
    const baseT = translateInternal(base, locale, depth + 1);
    const innerT = translateInternal(inner, locale, depth + 1);
    if (baseT !== base || innerT !== inner) {
      const [openP, closeP] = PAREN_FORMAT[locale];
      return joinWithEdgeWhitespace(leadingWs, `${baseT}${openP}${innerT}${closeP}`, trailingWs);
    }
  }
  const standaloneParen = trimmed.match(/^（([^（）]+)）$/u);
  if (standaloneParen) {
    const inner = standaloneParen[1]!.trim();
    const innerT = translateInternal(inner, locale, depth + 1);
    if (innerT !== inner) {
      const openP = locale === "zh-TW" || locale === "ja" ? "（" : "(";
      const closeP = locale === "zh-TW" || locale === "ja" ? "）" : ")";
      return joinWithEdgeWhitespace(leadingWs, `${openP}${innerT}${closeP}`, trailingWs);
    }
  }

  // 7. Safe decomposition for newline-separated multi-line UI tooltips / receipts
  if (trimmed.includes("\n")) {
    const lines = trimmed.split("\n");
    let changed = false;
    const mapped = lines.map((line) => {
      const next = translateInternal(line, locale, depth + 1);
      if (next !== line) changed = true;
      return next;
    });
    if (changed) {
      return joinWithEdgeWhitespace(leadingWs, mapped.join("\n"), trailingWs);
    }
  }

  return raw;
}

/**
 * Translate a Simplified Chinese UI chrome string into any supported locale.
 * - Zero overhead in "zh-CN" mode.
 * - Preserves user-authored data (project names, scripts, file paths, IDs) when not a UI phrase.
 */
export function translateUiText(raw: string, locale: ResolvedLocale, precedingCount?: number): string {
  if (locale === "zh-CN" || !raw) return raw;
  return translateInternal(raw, locale, 0, precedingCount);
}
