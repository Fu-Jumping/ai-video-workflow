import path from "node:path";

/**
 * Windows reserved device names including superscript COM¹⁻³ / LPT¹⁻³ (U+00B9/B2/B3).
 */
export const WINDOWS_RESERVED_DEVICE_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])[ ]*(?:\.|$)/iu;

export function toVaultPath(value: string): string {
  return value.replace(/\\/g, "/").split(path.sep).join("/");
}

/**
 * Sanitize a wikilink display alias so `|`, `[`, `]`, and line breaks cannot break `[[target|alias]]`.
 */
export function sanitizeWikiLinkAlias(value: string): string {
  return value
    .replace(/[\r\n]+/gu, " ")
    .replace(/\|/gu, "｜")
    .replace(/\[/gu, "［")
    .replace(/\]/gu, "］")
    .replace(/\s+/gu, " ")
    .trim();
}

export function sanitizeVaultFileName(value: string): string {
  let cleaned = value
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*\[\]#^]+/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[. ]+$/u, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "note";
  }
  if (WINDOWS_RESERVED_DEVICE_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

export function sourcePathToFsPath(projectRoot: string, sourcePath: string): string {
  return path.join(projectRoot, ...sourcePath.split("/"));
}
