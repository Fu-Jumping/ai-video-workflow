/** 第 2 步界面记忆：同一应用会话内按项目记住模式、对象、筛选与滚动；不落盘，重启回默认。 */

export type SettingsMode = "review" | "document";
export type SettingsCategoryFilter = "all" | "character" | "scene" | "prop" | "style";
export type SettingsAssetFilter = "all" | "ready" | "missing" | "unbound";

export interface SettingsMemory {
  mode: SettingsMode;
  entryId: string | null;
  stateIdByEntry: Record<string, string>;
  category: SettingsCategoryFilter;
  asset: SettingsAssetFilter;
  query: string;
  scrollByMode: Partial<Record<SettingsMode, number>>;
  expanded: Record<string, boolean>;
}

const memories = new Map<string, SettingsMemory>();

export function getSettingsMemory(projectRoot: string): SettingsMemory {
  const existing = memories.get(projectRoot);
  if (existing !== undefined) return existing;
  const created: SettingsMemory = {
    mode: "review", entryId: null, stateIdByEntry: {}, category: "all", asset: "all", query: "",
    scrollByMode: {}, expanded: {},
  };
  memories.set(projectRoot, created);
  return created;
}

export function rememberSettingsView(projectRoot: string, patch: Partial<SettingsMemory>): void {
  Object.assign(getSettingsMemory(projectRoot), patch);
}

export function resetSettingsMemories(): void {
  memories.clear();
}
