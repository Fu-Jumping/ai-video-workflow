import frCatalogJson from "./fr.json" with { type: "json" };
import type { CatalogKey } from "./en.js";
import type { StrictLocaleDictionary } from "./types.js";

export const FR_CATALOG: StrictLocaleDictionary<CatalogKey> = frCatalogJson;
