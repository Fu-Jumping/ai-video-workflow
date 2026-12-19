/** 策划页阅读状态：同一应用会话内按项目记住模式、文件与各自位置；不落盘，重启回默认。 */
export type ScriptViewMode = "review" | "document" | "draft";

interface ScriptMemory {
  mode: ScriptViewMode;
  fileId: string | null;
  positions: Record<string, { top: number; key: string | null; offset: number; anchor: string | null }>;
  filesOpen: boolean;
  directoryOpen: boolean;
}

const memories = new Map<string, ScriptMemory>();

export function getScriptMemory(projectRoot: string): ScriptMemory {
  const existing = memories.get(projectRoot);
  if (existing !== undefined) return existing;
  const created: ScriptMemory = { mode: "review", fileId: null, positions: {}, filesOpen: true, directoryOpen: true };
  memories.set(projectRoot, created);
  return created;
}

export function rememberScriptView(projectRoot: string, mode: ScriptViewMode): void {
  getScriptMemory(projectRoot).mode = mode;
}

export function rememberScriptFile(projectRoot: string, fileId: string): void {
  getScriptMemory(projectRoot).fileId = fileId;
}

export function rememberScriptPosition(projectRoot: string, fileId: string, mode: ScriptViewMode, position: ScriptMemory["positions"][string]): void {
  const memory = getScriptMemory(projectRoot);
  memory.positions[`${fileId}\u0000${mode}`] = position;
}

export function scriptPosition(projectRoot: string, fileId: string, mode: ScriptViewMode): ScriptMemory["positions"][string] | undefined {
  return getScriptMemory(projectRoot).positions[`${fileId}\u0000${mode}`];
}

export function rememberScriptPanels(projectRoot: string, filesOpen: boolean, directoryOpen: boolean): void {
  const memory = getScriptMemory(projectRoot);
  memory.filesOpen = filesOpen;
  memory.directoryOpen = directoryOpen;
}

export function resetScriptMemories(): void {
  memories.clear();
}
