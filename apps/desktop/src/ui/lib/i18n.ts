// Renderer-side reactive i18n store and hooks backed by shared/i18n.
import { useSyncExternalStore } from "react";

import { translateUiText } from "../../shared/i18n/engine.js";
import {
  formatDurationLocalized,
  formatMessage,
  formatRelativeOpenedAt,
  formatShortDate,
  formatTimestampLocalized,
  type MessageParams,
} from "../../shared/i18n/formatter.js";
import {
  getIntlLocale,
  isLocaleMode,
  isResolvedLocale,
  LOCALE_LIST,
  LOCALE_METADATA,
  LOCALE_MODES,
  matchLanguageTag,
  readRuntimePreferredLanguages,
  resolveEffectiveLocale,
  SUPPORTED_LOCALES,
  TARGET_LOCALES,
  type LocaleMeta,
  type LocaleMode,
  type ResolvedLocale,
  type TargetLocale,
} from "../../shared/i18n/locales.js";

export {
  formatDurationLocalized,
  formatMessage,
  formatRelativeOpenedAt,
  formatShortDate,
  formatTimestampLocalized,
  getIntlLocale,
  isLocaleMode,
  isResolvedLocale,
  LOCALE_LIST,
  LOCALE_METADATA,
  LOCALE_MODES,
  matchLanguageTag,
  readRuntimePreferredLanguages,
  resolveEffectiveLocale,
  SUPPORTED_LOCALES,
  TARGET_LOCALES,
  type LocaleMeta,
  type LocaleMode,
  type MessageParams,
  type ResolvedLocale,
  type TargetLocale,
};

export const LOCALE_CHANGE_EVENT = "cranefilm-locale-change";

let currentLocaleMode: LocaleMode = "system";
const listeners = new Set<() => void>();

export function getLocaleMode(): LocaleMode {
  return currentLocaleMode;
}

export function getEffectiveLocale(): ResolvedLocale {
  return resolveEffectiveLocale(currentLocaleMode);
}

export function applyDocumentLocale(
  mode: LocaleMode,
  preferred?: string | readonly string[],
): ResolvedLocale {
  const effective = resolveEffectiveLocale(mode, preferred);
  if (typeof document !== "undefined") {
    const meta = LOCALE_METADATA[effective];
    document.documentElement.lang = meta.htmlLang;
    document.documentElement.dataset.locale = effective;
    document.documentElement.dir = meta.direction;
    if (document.title === "" || document.title === "AVW 桌面" || document.title.startsWith("CraneFilm")) {
      document.title = "CraneFilm";
    }
  }
  return effective;
}

function emitLocaleChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setLocaleMode(mode: LocaleMode): ResolvedLocale {
  const changed = currentLocaleMode !== mode;
  currentLocaleMode = mode;
  const effective = applyDocumentLocale(mode);
  if (changed) {
    emitLocaleChange();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(LOCALE_CHANGE_EVENT, { detail: { localeMode: mode, locale: effective } }),
      );
    }
  }
  return effective;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function bindLocaleListener(mode: LocaleMode | null): () => void {
  if (mode === null) return () => undefined;
  const changed = currentLocaleMode !== mode;
  currentLocaleMode = mode;
  applyDocumentLocale(mode);
  if (changed) {
    emitLocaleChange();
  }
  if (mode !== "system" || typeof window === "undefined") {
    return () => undefined;
  }
  const onLanguageChange = (): void => {
    applyDocumentLocale("system");
    emitLocaleChange();
  };
  window.addEventListener("languagechange", onLanguageChange);
  return () => {
    window.removeEventListener("languagechange", onLanguageChange);
  };
}

export function useLocaleMode(): LocaleMode {
  return useSyncExternalStore(subscribeLocale, getLocaleMode, getLocaleMode);
}

export function useLocale(): ResolvedLocale {
  return useSyncExternalStore(subscribeLocale, getEffectiveLocale, getEffectiveLocale);
}

export function translateText(
  zhText: string,
  locale: ResolvedLocale = getEffectiveLocale(),
): string {
  return translateUiText(zhText, locale);
}

export function useT(): {
  locale: ResolvedLocale;
  localeMode: LocaleMode;
  t: (zhText: string, params?: MessageParams) => string;
  pick: <T>(byLocale: Record<ResolvedLocale, T>) => T;
} {
  const locale = useLocale();
  const localeMode = useLocaleMode();
  return {
    locale,
    localeMode,
    t: (zhText: string, params?: MessageParams) => {
      const translated = translateText(zhText, locale);
      return params ? formatMessage(translated, params, locale) : translated;
    },
    pick: <T,>(byLocale: Record<ResolvedLocale, T>) => byLocale[locale],
  };
}

/** Test isolation helper: reset locale mode back to system default cleanly. */
export function resetLocaleForTests(): void {
  currentLocaleMode = "system";
  applyDocumentLocale("system");
  emitLocaleChange();
}
