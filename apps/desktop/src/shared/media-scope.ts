// Pure shared project media scope token helper (zero DOM / zero Node fs deps).
// Used by both renderer (mediaFileUrl) and Electron main (avw-media:// protocol)
// to prevent cross-project media collisions and stale in-flight cache/stream reads.

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:(?:[\\/]|$)/u;
const MEDIA_SCOPE_QUERY_PREFIX_RE = /^\?v=(p[0-9a-f]{8})(?:_|$)/u;

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hash ^= code & 0xff;
    hash = Math.imul(hash, 0x01000193);
    if (code > 0xff) {
      hash ^= (code >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function normalizeRootForMediaScope(rawRoot: string): string {
  const normalized = rawRoot.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (!normalized || normalized.includes("\0")) return "";
  return WINDOWS_DRIVE_PREFIX_RE.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Compute a stable 9-character project scope token (`p<8 lowercase hex FNV-1a>`)
 * from a project root path. Returns empty string when the root is empty or invalid.
 */
export function computeProjectMediaScopeToken(rawRoot: string | null | undefined): string {
  if (typeof rawRoot !== "string") return "";
  const normalized = normalizeRootForMediaScope(rawRoot);
  if (!normalized) return "";
  return `p${fnv1a32Hex(normalized)}`;
}

/**
 * Extract the `p<8hex>` scope token from a URL query string such as `?v=p1a2b3c4d`
 * or `?v=p1a2b3c4d_rev2`. Returns null when no project scope token prefix is present.
 */
export function extractMediaQueryScopeToken(search: string): string | null {
  const match = MEDIA_SCOPE_QUERY_PREFIX_RE.exec(search);
  return match?.[1] ?? null;
}
