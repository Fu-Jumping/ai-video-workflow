/** Step 2 新格式素材身份：基底按人物/场景 ID，状态图按状态 ID，角度图按角度 ID，道具/风格按对应 ID。 */

import {
  deriveProcessMediaDirectory,
  mediaIdentityKey,
  parseMediaIdentityKey,
  type MediaCategory,
  type MediaIdentity
} from "./media-records.js";
import { resolveSettingEntityDir } from "./setting-models.js";

export type SettingMediaKind = "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style";

const SETTING_MEDIA_SPEC: Record<SettingMediaKind, { category: MediaCategory; pattern: RegExp }> = {
  foundation: { category: "character", pattern: /^chr-[0-9a-f]{24}$/u },
  state: { category: "character", pattern: /^sta-[0-9a-f]{24}$/u },
  angle: { category: "scene", pattern: /^ang-[0-9a-f]{24}$/u },
  "scene-foundation": { category: "scene", pattern: /^scn-[0-9a-f]{24}$/u },
  prop: { category: "prop", pattern: /^prop-[0-9a-f]{24}$/u },
  style: { category: "style", pattern: /^sty-[0-9a-f]{24}$/u },
};

export function settingMediaIdentity(
  kind: SettingMediaKind,
  stableId: string,
  options?: { entityDirectory?: string; mediaDir?: string }
): MediaIdentity | null {
  const spec = SETTING_MEDIA_SPEC[kind];
  if (!spec.pattern.test(stableId)) return null;
  const mediaDir = options?.mediaDir
    ? options.mediaDir
    : options?.entityDirectory
      ? deriveProcessMediaDirectory({ category: spec.category, entityDirectory: options.entityDirectory })
      : undefined;
  return {
    category: spec.category,
    objectId: stableId,
    purpose: kind,
    ...(mediaDir ? { mediaDir } : {}),
  };
}

/** 解析稳定 ID 对应的 Step 2 单实体目录，并把 `mediaDir` 绑定到该主实体目录。 */
export async function resolveSettingMediaIdentity(
  projectRoot: string,
  kind: SettingMediaKind,
  stableId: string
): Promise<MediaIdentity | null> {
  const base = settingMediaIdentity(kind, stableId);
  if (!base) return null;
  const resolved = await resolveSettingEntityDir(projectRoot, stableId);
  if (!resolved) return base;
  if (resolved.category !== base.category) return null;
  return {
    ...base,
    mediaDir: resolved.relDir,
  };
}

export function settingMediaIdentityKey(kind: SettingMediaKind, stableId: string): string | null {
  const identity = settingMediaIdentity(kind, stableId);
  return identity === null ? null : mediaIdentityKey(identity);
}

/** 只接受本功能约定的新格式身份，不按名称或路径回退。 */
export function parseSettingMediaIdentity(key: string): { kind: SettingMediaKind; stableId: string } | null {
  const identity = parseMediaIdentityKey(key);
  if (identity === undefined) return null;
  const kind = identity.purpose as SettingMediaKind;
  if (!(kind in SETTING_MEDIA_SPEC)) return null;
  const spec = SETTING_MEDIA_SPEC[kind];
  if (identity.category !== spec.category) return null;
  if (!spec.pattern.test(identity.objectId)) return null;
  return { kind, stableId: identity.objectId };
}
