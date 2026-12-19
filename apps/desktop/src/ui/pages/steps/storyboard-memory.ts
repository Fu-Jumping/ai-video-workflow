/** 第 3 步界面记忆：同一应用会话内按项目记住模式、对象与滚动；不落盘，重启回默认。 */
export type StoryboardMode = "review" | "document";

interface StoryboardMemory {
  mode: StoryboardMode;
  shotId: string | null;
  segmentByShot: Record<string, number>;
  scrollByShot: Record<string, Partial<Record<StoryboardMode, number>>>;
}

const memories = new Map<string, StoryboardMemory>();

export function getStoryboardMemory(projectRoot: string): StoryboardMemory {
  const existing = memories.get(projectRoot);
  if (existing !== undefined) return existing;
  const created: StoryboardMemory = { mode: "review", shotId: null, segmentByShot: {}, scrollByShot: {} };
  memories.set(projectRoot, created);
  return created;
}

export function rememberStoryboardMode(projectRoot: string, mode: StoryboardMode): void {
  getStoryboardMemory(projectRoot).mode = mode;
}

export function rememberStoryboardShot(projectRoot: string, shotId: string | null): void {
  getStoryboardMemory(projectRoot).shotId = shotId;
}

export function rememberStoryboardSegment(projectRoot: string, shotId: string, segment: number): void {
  getStoryboardMemory(projectRoot).segmentByShot[shotId] = segment;
  getStoryboardMemory(projectRoot).shotId = shotId;
}

export function rememberStoryboardScroll(projectRoot: string, shotId: string, mode: StoryboardMode, top: number): void {
  const memory = getStoryboardMemory(projectRoot);
  memory.scrollByShot[shotId] = { ...memory.scrollByShot[shotId], [mode]: top };
}

export function resetStoryboardMemories(): void {
  memories.clear();
}
