// Compatibility shim forwarding to the unified multilingual engine in src/shared/i18n.
import { EN_CATALOG } from "../../shared/i18n/catalogs/en.js";
import { translateUiText } from "../../shared/i18n/engine.js";

export const EXACT_ZH_TO_EN: ReadonlyMap<string, string> = new Map(Object.entries(EN_CATALOG));

export function translateUiTextToEn(raw: string): string {
  return translateUiText(raw, "en");
}
