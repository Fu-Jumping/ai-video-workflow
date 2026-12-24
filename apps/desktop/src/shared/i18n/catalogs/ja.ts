import jaCatalogJson from "./ja.json" with { type: "json" };
import type { CatalogKey } from "./en.js";
import type { StrictLocaleDictionary } from "./types.js";

export const JA_CATALOG: StrictLocaleDictionary<CatalogKey> = jaCatalogJson;
