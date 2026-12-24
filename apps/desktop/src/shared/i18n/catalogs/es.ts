import esCatalogJson from "./es.json" with { type: "json" };
import type { CatalogKey } from "./en.js";
import type { StrictLocaleDictionary } from "./types.js";

export const ES_CATALOG: StrictLocaleDictionary<CatalogKey> = esCatalogJson;
