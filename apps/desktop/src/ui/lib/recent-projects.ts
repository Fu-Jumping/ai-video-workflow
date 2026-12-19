// 项目记忆 —— 渲染层的「最近打开项目」清单，只记项目根路径 / 项目名 / 打开时间。
// 落在渲染层 localStorage：下次启动应用仍在；不新增 IPC、服务端端点或项目数据持久化合同。
// 设计取舍：清单是「快速入口」而非事实来源，损坏、配额不足、隐私模式一律静默降级，绝不阻断打开项目。
import type { OpenProjectSummary } from "./types.js";

export const RECENT_PROJECTS_STORAGE_KEY = "avw.recent-projects.v1";
export const MAX_RECENT_PROJECTS = 6;

export interface RecentProject {
  projectRoot: string;
  projectName: string;
  /** ISO 时间字符串；老数据或异常值为空串，排序时排到最后。 */
  openedAt: string;
}

const listeners = new Set<() => void>();
/** useSyncExternalStore 要求快照引用稳定，所以读盘结果只缓存一份，写操作再整体替换。 */
let cache: RecentProject[] | null = null;

/** Windows 分隔符、尾斜杠与大小写差异都视为同一个项目；仅用于比较，不改写入的原始路径。 */
function normalized(root: string): string {
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function directoryName(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).at(-1) ?? root.trim();
}

function validEntry(value: unknown): RecentProject | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  const root = typeof item.projectRoot === "string" ? item.projectRoot.trim() : "";
  if (root.length === 0) return null;
  return {
    projectRoot: root,
    projectName: typeof item.projectName === "string" && item.projectName.trim() !== "" ? item.projectName.trim() : directoryName(root),
    openedAt: typeof item.openedAt === "string" ? item.openedAt : "",
  };
}

function sortAndLimit(items: RecentProject[]): RecentProject[] {
  const seen = new Set<string>();
  return [...items]
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt))
    .filter((item) => {
      const key = normalized(item.projectRoot);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_RECENT_PROJECTS);
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function read(): RecentProject[] {
  const store = storage();
  if (store === null) return [];
  try {
    const raw = store.getItem(RECENT_PROJECTS_STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortAndLimit(parsed.map(validEntry).filter((item): item is RecentProject => item !== null));
  } catch {
    return [];
  }
}

/** 稳定的快照引用，供 useSyncExternalStore 订阅。 */
export function getRecentProjects(): RecentProject[] {
  if (cache === null) cache = read();
  return cache;
}

export function subscribeRecentProjects(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function commit(items: RecentProject[]): RecentProject[] {
  const next = sortAndLimit(items);
  cache = next;
  try {
    storage()?.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 配额不足 / 隐私模式：本次会话仍可一键打开，只是不再跨启动保留。
  }
  listeners.forEach((listener) => listener());
  return next;
}

/** 成功打开（或重载后成功恢复）项目时调用：同项目去重并置顶，超出上限丢最旧的一条。 */
export function rememberRecentProject(summary: Pick<OpenProjectSummary, "projectRoot" | "projectName">): RecentProject[] {
  const root = summary.projectRoot.trim();
  if (root.length === 0) return getRecentProjects();
  const entry: RecentProject = {
    projectRoot: root,
    projectName: summary.projectName.trim() || directoryName(root),
    openedAt: new Date().toISOString(),
  };
  const key = normalized(root);
  return commit([entry, ...getRecentProjects().filter((item) => normalized(item.projectRoot) !== key)]);
}

/** 重新定位失效的最近项目路径，保留原位置替换语义并去重。 */
export function relinkRecentProject(
  oldProjectRoot: string,
  summary: Pick<OpenProjectSummary, "projectRoot" | "projectName">,
): RecentProject[] {
  const oldKey = normalized(oldProjectRoot.trim());
  const nextRoot = summary.projectRoot.trim();
  if (nextRoot.length === 0) return getRecentProjects();
  const entry: RecentProject = {
    projectRoot: nextRoot,
    projectName: summary.projectName.trim() || directoryName(nextRoot),
    openedAt: new Date().toISOString(),
  };
  const nextKey = normalized(nextRoot);
  return commit([
    entry,
    ...getRecentProjects().filter((item) => {
      const key = normalized(item.projectRoot);
      return key !== oldKey && key !== nextKey;
    }),
  ]);
}

/** 只删清单里的入口，不动项目文件，也不影响当前已打开的项目。 */
export function forgetRecentProject(projectRoot: string): RecentProject[] {
  const key = normalized(projectRoot);
  return commit(getRecentProjects().filter((item) => normalized(item.projectRoot) !== key));
}

export function clearRecentProjects(): void {
  cache = [];
  try {
    storage()?.removeItem(RECENT_PROJECTS_STORAGE_KEY);
  } catch {
    // 同上：清不掉磁盘也不该影响界面。
  }
  listeners.forEach((listener) => listener());
}

/** 相对时间只用于展示，不参与排序或持久化。 */
export function formatOpenedAt(openedAt: string): string {
  const at = Date.parse(openedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days <= 7) return `${days} 天前`;
  return new Date(at).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

// 同机多窗口：另一个窗口写入清单时让本地缓存失效并刷新订阅者。
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== RECENT_PROJECTS_STORAGE_KEY) return;
    cache = null;
    listeners.forEach((listener) => listener());
  });
}
