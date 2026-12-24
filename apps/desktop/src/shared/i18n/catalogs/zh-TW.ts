import zhTwCatalogJson from "./zh-TW.json" with { type: "json" };
import type { CatalogKey } from "./en.js";
import type { StrictLocaleDictionary } from "./types.js";

export const ZH_TW_CATALOG: StrictLocaleDictionary<CatalogKey> = zhTwCatalogJson;
