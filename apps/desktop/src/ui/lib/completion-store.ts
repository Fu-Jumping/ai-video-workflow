import { getOpenSummary, subscribeOpenSummary } from "./session-store.js";

export interface CompletionReceipt {
  key: number;
  kind: "proposal" | "shot";
  id: string;
  title?: string;
  ok: boolean;
  text: string;
}
const MAX_RECEIPTS_PER_PROJECT = 30;
const MAX_CACHED_PROJECTS = 5;
const projects = new Map<string, readonly CompletionReceipt[]>();
const listeners = new Set<() => void>();
const empty: readonly CompletionReceipt[] = [];
let serial = 0;
let activeProjectRoot: string | null = getOpenSummary()?.projectRoot ?? null;

subscribeOpenSummary(() => {
  const nextRoot = getOpenSummary()?.projectRoot ?? null;
  if (nextRoot !== activeProjectRoot) {
    if (activeProjectRoot !== null) {
      projects.clear();
      listeners.forEach((listener) => listener());
    }
    activeProjectRoot = nextRoot;
  }
});

export const subscribeCompletions = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function getCompletions(): readonly CompletionReceipt[] { return projects.get(getOpenSummary()?.projectRoot ?? "") ?? empty; }
export function recordCompletion(input: Omit<CompletionReceipt, "key">, projectRoot = getOpenSummary()?.projectRoot): void {
  if (!projectRoot) return;
  const previous = projects.get(projectRoot) ?? [];
  // 同一对象的重复刷新/自动接续只保留最新真实回执，避免常驻区把一次处理显示成多项完成。
  const nextList = [{ ...input, key: ++serial }, ...previous.filter((item) => !(item.kind === input.kind && item.id === input.id))].slice(0, MAX_RECEIPTS_PER_PROJECT);
  if (projects.has(projectRoot)) {
    projects.delete(projectRoot);
  }
  projects.set(projectRoot, nextList);
  while (projects.size > MAX_CACHED_PROJECTS) {
    const oldestKey = projects.keys().next().value;
    if (oldestKey === undefined) break;
    projects.delete(oldestKey);
  }
  listeners.forEach((listener) => listener());
}
export function dismissCompletion(key: number, projectRoot = getOpenSummary()?.projectRoot): void {
  if (!projectRoot) return;
  const previous = projects.get(projectRoot);
  if (!previous) return;
  const nextList = previous.filter((item) => item.key !== key);
  if (nextList.length === previous.length) return;
  if (nextList.length === 0) {
    projects.delete(projectRoot);
  } else {
    projects.set(projectRoot, nextList);
  }
  listeners.forEach((listener) => listener());
}
export function clearCompletions(projectRoot = getOpenSummary()?.projectRoot): void {
  if (!projectRoot) return;
  if (!projects.delete(projectRoot)) return;
  listeners.forEach((listener) => listener());
}
export function resetCompletions(): void { projects.clear(); listeners.forEach((listener) => listener()); }
