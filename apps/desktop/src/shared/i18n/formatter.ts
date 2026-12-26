// Standards-based Intl formatting and ICU-style message interpolation + pluralization.
// Zero DOM / Electron dependencies.

import { getIntlLocale, type ResolvedLocale } from "./locales.js";

export type MessageParamValue = string | number | boolean | null | undefined;
export type MessageParams = Record<string, MessageParamValue>;

const pluralRulesCache = new Map<string, Intl.PluralRules>();
const relativeTimeCache = new Map<string, Intl.RelativeTimeFormat>();

function getPluralRules(locale: ResolvedLocale): Intl.PluralRules {
  const intl = getIntlLocale(locale);
  let rules = pluralRulesCache.get(intl);
  if (!rules) {
    rules = new Intl.PluralRules(intl);
    pluralRulesCache.set(intl, rules);
  }
  return rules;
}

function getRelativeTimeFormat(locale: ResolvedLocale): Intl.RelativeTimeFormat {
  const intl = getIntlLocale(locale);
  let rtf = relativeTimeCache.get(intl);
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(intl, { numeric: "auto", style: "long" });
    relativeTimeCache.set(intl, rtf);
  }
  return rtf;
}

/**
 * Parse ICU plural block `{var, plural, =0 {...} one {...} other {...}}`.
 * Handles nested braces cleanly without fragile backtracking regexes.
 */
function resolvePluralBlocks(template: string, params: MessageParams, locale: ResolvedLocale): string {
  if (!template.includes(", plural,")) return template;
  const rules = getPluralRules(locale);
  let result = "";
  let i = 0;

  while (i < template.length) {
    const open = template.indexOf("{", i);
    if (open === -1) {
      result += template.slice(i);
      break;
    }
    result += template.slice(i, open);

    // Find matching closing brace for this expression
    let depth = 0;
    let close = -1;
    for (let j = open; j < template.length; j += 1) {
      if (template[j] === "{") depth += 1;
      else if (template[j] === "}") {
        depth -= 1;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close === -1) {
      result += template.slice(open);
      break;
    }

    const inner = template.slice(open + 1, close);
    const headerMatch = inner.match(/^\s*([A-Za-z0-9_]+)\s*,\s*plural\s*,([\s\S]+)$/u);
    if (!headerMatch) {
      result += template.slice(open, close + 1);
      i = close + 1;
      continue;
    }

    const varName = headerMatch[1]!;
    const body = headerMatch[2]!;
    const rawVal = params[varName];
    const numeric =
      typeof rawVal === "number"
        ? rawVal
        : typeof rawVal === "string" && rawVal.trim().length > 0
          ? Number(rawVal)
          : Number.NaN;
    const forms = new Map<string, string>();

    let pos = 0;
    while (pos < body.length) {
      while (pos < body.length && /\s/u.test(body[pos]!)) pos += 1;
      if (pos >= body.length) break;
      const keyStart = pos;
      while (pos < body.length && !/[\s{]/u.test(body[pos]!)) pos += 1;
      const formKey = body.slice(keyStart, pos);
      while (pos < body.length && /\s/u.test(body[pos]!)) pos += 1;
      if (body[pos] !== "{") break;
      let fDepth = 0;
      const fStart = pos + 1;
      let fEnd = -1;
      for (let k = pos; k < body.length; k += 1) {
        if (body[k] === "{") fDepth += 1;
        else if (body[k] === "}") {
          fDepth -= 1;
          if (fDepth === 0) {
            fEnd = k;
            break;
          }
        }
      }
      if (fEnd === -1) break;
      forms.set(formKey, body.slice(fStart, fEnd));
      pos = fEnd + 1;
    }

    const exactKey = Number.isFinite(numeric) ? `=${numeric}` : "";
    const category = Number.isFinite(numeric) ? rules.select(numeric) : "other";
    const chosen = forms.get(exactKey) ?? forms.get(category) ?? forms.get("other") ?? "";
    const numText = rawVal === undefined || rawVal === null ? "" : String(rawVal);
    result += chosen.replace(/#/gu, () => numText);
    i = close + 1;
  }

  return result;
}

/**
 * Format an ICU-style message template with named params and locale-aware plural rules.
 * Example: formatMessage("{n, plural, one {# shot} other {# shots}}", { n: 1 }, "en") -> "1 shot"
 */
export function formatMessage(template: string, params: MessageParams = {}, locale: ResolvedLocale = "en"): string {
  const afterPlural = resolvePluralBlocks(template, params, locale);
  return afterPlural.replace(/\{([A-Za-z0-9_]+)\}/gu, (full, key: string) => {
    const val = params[key];
    return val === undefined || val === null ? full : String(val);
  });
}

const JUST_NOW_BY_LOCALE: Readonly<Record<ResolvedLocale, string>> = {
  "zh-CN": "刚刚",
  "zh-TW": "剛剛",
  en: "Just now",
  ja: "たった今",
  fr: "À l'instant",
  es: "Ahora mismo",
};

/** Format a short localized calendar date (e.g., 2026/12/24, 12/24/2026, 24/12/2026). */
export function formatShortDate(timestampMs: number, locale: ResolvedLocale): string {
  if (!Number.isFinite(timestampMs)) return "";
  try {
    return new Intl.DateTimeFormat(getIntlLocale(locale), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toISOString().slice(0, 10);
  }
}

/** Format an ISO timestamp in local timezone with 24-hour clock for the active locale. */
export function formatTimestampLocalized(iso: string, locale: ResolvedLocale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(getIntlLocale(locale), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return iso;
  }
}

/** Format an ISO timestamp as localized short month/day + 24h time (MM/DD HH:mm). */
export function formatShortTimeLocalized(iso: string, locale: ResolvedLocale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(getIntlLocale(locale), {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return iso;
  }
}

/** Format a relative timestamp ("Just now", "5 minutes ago", or localized short date beyond 7 days). */
export function formatRelativeOpenedAt(openedAt: string, locale: ResolvedLocale, nowMs: number = Date.now()): string {
  const at = Date.parse(openedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((nowMs - at) / 60_000));
  if (minutes < 1) return JUST_NOW_BY_LOCALE[locale];
  if (locale === "zh-CN") {
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days <= 7) return `${days} 天前`;
    return formatShortDate(at, locale);
  }
  if (locale === "zh-TW") {
    if (minutes < 60) return `${minutes} 分鐘前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小時前`;
    const days = Math.floor(hours / 24);
    if (days <= 7) return `${days} 天前`;
    return formatShortDate(at, locale);
  }
  const rtf = getRelativeTimeFormat(locale);
  if (minutes < 60) return rtf.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return rtf.format(-hours, "hour");
  const days = Math.floor(hours / 24);
  if (days <= 7) return rtf.format(-days, "day");
  return formatShortDate(at, locale);
}

/** Format a raw millisecond duration for the active locale. */
export function formatDurationMs(ms: number, locale: ResolvedLocale): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) {
    if (locale === "zh-CN" || locale === "zh-TW") return `${ms} 毫秒`;
    if (locale === "ja") return `${ms}ミリ秒`;
    if (locale === "fr" || locale === "es") return `${ms} ms`;
    return `${ms} ms`;
  }
  if (ms < 60_000) {
    const sec = (ms / 1000).toFixed(1);
    if (locale === "zh-CN" || locale === "zh-TW") return `${sec} 秒`;
    if (locale === "ja") return `${sec}秒`;
    if (locale === "fr" || locale === "es") return `${sec.replace(".", ",")} s`;
    return `${sec}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const secPad = String(seconds).padStart(2, "0");
  if (locale === "zh-CN" || locale === "zh-TW") return `${minutes} 分 ${secPad} 秒`;
  if (locale === "ja") return `${minutes}分${secPad}秒`;
  if (locale === "fr" || locale === "es") return `${minutes} min ${secPad} s`;
  return `${minutes}m ${secPad}s`;
}

/** Format a task duration between two ISO timestamps for the active locale. */
export function formatDurationLocalized(
  startedAt: string | undefined,
  finishedAt: string | undefined,
  locale: ResolvedLocale,
): string | null {
  if (!startedAt || !finishedAt) return null;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) {
    if (locale === "zh-CN" || locale === "zh-TW") return "< 1 秒";
    if (locale === "ja") return "< 1秒";
    if (locale === "fr" || locale === "es") return "< 1 s";
    return "< 1s";
  }
  return formatDurationMs(ms, locale);
}
