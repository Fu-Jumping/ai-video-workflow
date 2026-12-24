import { useSyncExternalStore } from "react";

import { translateUiTextToEn } from "./i18n-catalog-en.js";

export const LOCALE_MODES = ["system", "zh-CN", "en"] as const;
export type LocaleMode = (typeof LOCALE_MODES)[number];
export type ResolvedLocale = "zh-CN" | "en";

export const LOCALE_CHANGE_EVENT = "cranefilm-locale-change";

let currentLocaleMode: LocaleMode = "system";
const listeners = new Set<() => void>();

function readNavigatorLanguage(): string {
  if (typeof navigator === "undefined") return "zh-CN";
  const primary = typeof navigator.language === "string" && navigator.language.trim().length > 0
    ? navigator.language
    : Array.isArray(navigator.languages) && typeof navigator.languages[0] === "string"
      ? navigator.languages[0]
      : "en";
  return primary;
}

export function resolveEffectiveLocale(mode: LocaleMode, navigatorLang?: string): ResolvedLocale {
  if (mode === "zh-CN") return "zh-CN";
  if (mode === "en") return "en";
  const lang = (navigatorLang ?? readNavigatorLanguage()).trim().toLowerCase();
  if (lang === "zh" || lang.startsWith("zh-") || lang.startsWith("zh_")) {
    return "zh-CN";
  }
  return "en";
}

export function getLocaleMode(): LocaleMode {
  return currentLocaleMode;
}

export function getEffectiveLocale(): ResolvedLocale {
  return resolveEffectiveLocale(currentLocaleMode);
}

export function applyDocumentLocale(mode: LocaleMode, navigatorLang?: string): ResolvedLocale {
  const effective = resolveEffectiveLocale(mode, navigatorLang);
  if (typeof document !== "undefined") {
    document.documentElement.lang = effective;
    document.documentElement.dataset.locale = effective;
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
      window.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, { detail: { localeMode: mode, locale: effective } }));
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

export function translateText(zhText: string, locale: ResolvedLocale = getEffectiveLocale()): string {
  if (locale === "zh-CN" || !zhText) return zhText;
  return translateUiTextToEn(zhText);
}

export function useT(): {
  locale: ResolvedLocale;
  localeMode: LocaleMode;
  t: (zhText: string) => string;
  pick: <T>(zh: T, en: T) => T;
} {
  const locale = useLocale();
  const localeMode = useLocaleMode();
  return {
    locale,
    localeMode,
    t: (zhText: string) => translateText(zhText, locale),
    pick: <T,>(zh: T, en: T) => (locale === "en" ? en : zh),
  };
}

/** Test isolation helper: reset locale mode back to system default cleanly. */
export function resetLocaleForTests(): void {
  currentLocaleMode = "system";
  applyDocumentLocale("system");
  emitLocaleChange();
}
