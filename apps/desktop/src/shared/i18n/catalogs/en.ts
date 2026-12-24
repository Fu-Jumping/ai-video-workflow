import enCatalogJson from "./en.json" with { type: "json" };
import type { TranslationDictionary } from "./types.js";

export const EN_CATALOG: TranslationDictionary = enCatalogJson;
export type CatalogKey = keyof typeof enCatalogJson;
