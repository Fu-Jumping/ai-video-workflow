// Shared i18n locale definitions and BCP-47 resolution.
// Zero DOM / Electron dependencies: safely shared across renderer UI, Electron main process, and local service.

export const SUPPORTED_LOCALES = ["zh-CN", "zh-TW", "en", "ja", "fr", "es"] as const;
export type ResolvedLocale = (typeof SUPPORTED_LOCALES)[number];

export const TARGET_LOCALES = ["zh-TW", "en", "ja", "fr", "es"] as const;
export type TargetLocale = (typeof TARGET_LOCALES)[number];

export const LOCALE_MODES = ["system", ...SUPPORTED_LOCALES] as const;
export type LocaleMode = (typeof LOCALE_MODES)[number];

export interface LocaleMeta {
  readonly code: ResolvedLocale;
  readonly htmlLang: string;
  readonly intlLocale: string;
  /** Native language autonym — always rendered as-is so users can always recover their own language. */
  readonly autonym: string;
  /** Compact 2-character badge for narrow toolbars / rail buttons. */
  readonly shortBadge: string;
  readonly direction: "ltr";
}

export const LOCALE_METADATA: Readonly<Record<ResolvedLocale, LocaleMeta>> = {
  "zh-CN": {
    code: "zh-CN",
    htmlLang: "zh-CN",
    intlLocale: "zh-CN",
    autonym: "简体中文",
    shortBadge: "简",
    direction: "ltr",
  },
  "zh-TW": {
    code: "zh-TW",
    htmlLang: "zh-TW",
    intlLocale: "zh-TW",
    autonym: "繁體中文",
    shortBadge: "繁",
    direction: "ltr",
  },
  en: {
    code: "en",
    htmlLang: "en",
    intlLocale: "en-US",
    autonym: "English",
    shortBadge: "EN",
    direction: "ltr",
  },
  ja: {
    code: "ja",
    htmlLang: "ja",
    intlLocale: "ja-JP",
    autonym: "日本語",
    shortBadge: "日",
    direction: "ltr",
  },
  fr: {
    code: "fr",
    htmlLang: "fr",
    intlLocale: "fr-FR",
    autonym: "Français",
    shortBadge: "FR",
    direction: "ltr",
  },
  es: {
    code: "es",
    htmlLang: "es",
    intlLocale: "es-ES",
    autonym: "Español",
    shortBadge: "ES",
    direction: "ltr",
  },
};

export const LOCALE_LIST: readonly LocaleMeta[] = SUPPORTED_LOCALES.map((code) => LOCALE_METADATA[code]);

export function isLocaleMode(value: unknown): value is LocaleMode {
  return typeof value === "string" && (LOCALE_MODES as readonly string[]).includes(value);
}

export function isResolvedLocale(value: unknown): value is ResolvedLocale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/** Match a single BCP-47 / POSIX language tag to a supported locale, or null if unsupported. */
export function matchLanguageTag(rawTag: string): ResolvedLocale | null {
  const normalized = rawTag.trim().toLowerCase().replace(/_/gu, "-");
  if (!normalized) return null;
  const subtags = normalized.split("-");
  const primary = subtags[0] ?? "";
  if (primary === "zh") {
    // Distinguish Traditional Chinese (Hant / TW / HK / MO / CHT) from Simplified Chinese (Hans / CN / SG / CHS).
    // BCP-47 script subtags take precedence over region subtags (e.g. zh-Hans-TW -> zh-CN, zh-Hant-SG -> zh-TW).
    if (subtags.includes("hant")) return "zh-TW";
    if (subtags.includes("hans")) return "zh-CN";
    if (
      subtags.includes("tw") ||
      subtags.includes("hk") ||
      subtags.includes("mo") ||
      subtags.includes("cht")
    ) {
      return "zh-TW";
    }
    return "zh-CN";
  }
  if (primary === "ja") return "ja";
  if (primary === "fr") return "fr";
  if (primary === "es") return "es";
  if (primary === "en") return "en";
  return null;
}

/** Read ordered OS/browser preferred languages when available. */
export function readRuntimePreferredLanguages(): string[] {
  if (typeof navigator === "undefined") return ["zh-CN"];
  const list: string[] = [];
  if (typeof navigator.language === "string" && navigator.language.trim().length > 0) {
    list.push(navigator.language);
  }
  if (Array.isArray(navigator.languages)) {
    for (const entry of navigator.languages) {
      if (typeof entry === "string" && entry.trim().length > 0 && !list.includes(entry)) {
        list.push(entry);
      }
    }
  }
  return list.length > 0 ? list : ["en"];
}

/**
 * Resolve the effective UI locale from a persisted mode and optional preferred language tag(s).
 * Supports BCP-47 preference lists: first supported language wins; falls back to "en".
 */
export function resolveEffectiveLocale(
  mode: LocaleMode,
  preferred?: string | readonly string[],
): ResolvedLocale {
  if (mode !== "system") return mode;
  const candidates: readonly string[] =
    typeof preferred === "string"
      ? [preferred]
      : Array.isArray(preferred)
        ? preferred
        : readRuntimePreferredLanguages();
  for (const tag of candidates) {
    const matched = matchLanguageTag(tag);
    if (matched !== null) return matched;
  }
  return "en";
}

export function getIntlLocale(locale: ResolvedLocale): string {
  return LOCALE_METADATA[locale].intlLocale;
}
