export const HOT_EXIT_STASH_PREFIX = "avw.hot-exit.v1:";

const unsavedSources = new Map<string, string>();
const listeners = new Set<() => void>();
let beforeUnloadInstalled = false;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  if (unsavedSources.size === 0) return;
  event.preventDefault();
  event.returnValue = "";
}

function ensureBeforeUnload(): void {
  if (beforeUnloadInstalled || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  beforeUnloadInstalled = true;
  window.addEventListener("beforeunload", handleBeforeUnload);
}

function localStorageSafe(): Storage | null {
  try {
    const storage = typeof window === "undefined" ? null : window.localStorage;
    if (
      !storage ||
      typeof storage.getItem !== "function" ||
      typeof storage.setItem !== "function" ||
      typeof storage.removeItem !== "function"
    ) {
      return null;
    }
    return storage;
  } catch {
    return null;
  }
}

export function registerUnsavedSource(sourceId: string, label = sourceId): () => void {
  ensureBeforeUnload();
  unsavedSources.set(sourceId, label);
  notify();
  return () => {
    if (unsavedSources.delete(sourceId)) {
      notify();
    }
  };
}

export function hasUnsavedChanges(): boolean {
  return unsavedSources.size > 0;
}

export function listUnsavedSources(): ReadonlyArray<{ id: string; label: string }> {
  return [...unsavedSources.entries()].map(([id, label]) => ({ id, label }));
}

export function subscribeUnsavedChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function saveHotExitStash(key: string, payload: unknown): void {
  const store = localStorageSafe();
  if (store === null) return;
  try {
    store.setItem(`${HOT_EXIT_STASH_PREFIX}${key}`, JSON.stringify({ savedAt: new Date().toISOString(), payload }));
  } catch {
    // 浏览器配额满或隐私模式时忽略本地暂存失败，不阻断编辑。
  }
}

export function readHotExitStash<T>(key: string): T | null {
  const store = localStorageSafe();
  if (store === null) return null;
  try {
    const raw = store.getItem(`${HOT_EXIT_STASH_PREFIX}${key}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { payload?: T };
    return parsed?.payload ?? null;
  } catch {
    return null;
  }
}

export function clearHotExitStash(key: string): void {
  const store = localStorageSafe();
  if (store === null) return;
  try {
    store.removeItem(`${HOT_EXIT_STASH_PREFIX}${key}`);
  } catch {
    // 静默清理失败
  }
}

export function resetHotExitForTests(): void {
  unsavedSources.clear();
  const store = localStorageSafe();
  if (store !== null) {
    try {
      if (typeof store.length === "number" && typeof store.key === "function") {
        const keys: string[] = [];
        for (let index = 0; index < store.length; index += 1) {
          const key = store.key(index);
          if (key !== null && key.startsWith(HOT_EXIT_STASH_PREFIX)) keys.push(key);
        }
        for (const key of keys) {
          try {
            store.removeItem(key);
          } catch {
            // 测试桩存储异常时忽略单项清理失败
          }
        }
      }
    } catch {
      // 测试桩存储异常时忽略遍历失败
    }
  }
  notify();
}
