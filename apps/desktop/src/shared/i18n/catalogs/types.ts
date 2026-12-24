import type { ResolvedLocale, TargetLocale } from "../locales.js";

/** Flat exact dictionary from canonical Simplified Chinese UI string to target locale translation. */
export type TranslationDictionary = Readonly<Record<string, string>>;

/** Strictly typed translation dictionary anchored to the canonical English key set. */
export type StrictLocaleDictionary<TKeys extends string> = Readonly<Record<TKeys, string>>;

export type TranslateSubText = (text: string, locale: TargetLocale) => string;

/**
 * Shared dynamic sentence pattern definition.
 * One regex parses parameters once; every target locale supplies its own natural word-order / ICU plural template.
 */
export interface SharedPatternRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly params: (match: RegExpMatchArray, translate: (sub: string) => string) => Record<string, string | number>;
  readonly templates: Readonly<Record<TargetLocale, string>>;
}

export type LocalizedStringMap = Readonly<Record<ResolvedLocale, string>>;
