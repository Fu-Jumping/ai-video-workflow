import { sha256HexSync } from "./steps13-client.js";

export const HOT_EXIT_STASH_PREFIX = "avw.hot-exit.v1:";
const MAX_HOT_EXIT_ENTRIES = 64;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function computeHotExitBaseHash(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return sha256HexSync(serialized ?? "");
}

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

function collectEvictableStashKeys(
  store: Storage,
  excludeFullKey: string,
  protectPrefix?: string,
): string[] {
  if (typeof store.length !== "number" || typeof store.key !== "function") return [];
  const entries: Array<{ fullKey: string; savedAtMs: number; isProtected: boolean }> = [];
  const protectedFullPrefix = protectPrefix ? `${HOT_EXIT_STASH_PREFIX}${protectPrefix}` : null;
  for (let index = 0; index < store.length; index += 1) {
    const k = store.key(index);
    if (k === null || !k.startsWith(HOT_EXIT_STASH_PREFIX) || k === excludeFullKey) continue;
    let savedAtMs = Number.NEGATIVE_INFINITY;
    try {
      const raw = store.getItem(k);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as { savedAt?: unknown };
        if (typeof parsed?.savedAt === "string") {
          const ts = Date.parse(parsed.savedAt);
          if (Number.isFinite(ts)) savedAtMs = ts;
        }
      }
    } catch {
      savedAtMs = Number.NEGATIVE_INFINITY;
    }
    const isProtected = protectedFullPrefix !== null && k.startsWith(protectedFullPrefix);
    entries.push({ fullKey: k, savedAtMs, isProtected });
  }
  // 优先淘汰非当前项目的最旧暂存，再淘汰同项目最旧暂存。
  entries.sort((a, b) => {
    if (a.isProtected !== b.isProtected) return a.isProtected ? 1 : -1;
    return a.savedAtMs - b.savedAtMs;
  });
  return entries.map((entry) => entry.fullKey);
}

export function saveHotExitStash(
  key: string,
  payload: unknown,
  options?: { protectPrefix?: string },
): boolean {
  const store = localStorageSafe();
  if (store === null) return false;
  const fullKey = `${HOT_EXIT_STASH_PREFIX}${key}`;
  let serialized: string;
  try {
    serialized = JSON.stringify({ savedAt: new Date().toISOString(), payload });
  } catch {
    return false;
  }

  // 软条目上限：新增键前若超出配额上限，先按 LRU 淘汰最旧条目。
  try {
    if (store.getItem(fullKey) === null && typeof store.length === "number" && typeof store.key === "function") {
      const evictables = collectEvictableStashKeys(store, fullKey, options?.protectPrefix);
      const excess = evictables.length + 1 - MAX_HOT_EXIT_ENTRIES;
      for (let i = 0; i < excess; i += 1) {
        try {
          store.removeItem(evictables[i]!);
        } catch {
          // 忽略单项淘汰失败
        }
      }
    }
  } catch {
    // 忽略软上限预检失败，继续尝试直接写入
  }

  try {
    store.setItem(fullKey, serialized);
    return true;
  } catch {
    // QuotaExceededError 或配额不足时，按 LRU 逐条淘汰最旧暂存后重试。
    const evictables = collectEvictableStashKeys(store, fullKey, options?.protectPrefix);
    for (const candidate of evictables) {
      try {
        store.removeItem(candidate);
      } catch {
        continue;
      }
      try {
        store.setItem(fullKey, serialized);
        return true;
      } catch {
        // 继续淘汰下一条更旧的暂存
      }
    }
    return false;
  }
}

export function readHotExitStash<T>(
  key: string,
  validate?: (value: unknown) => value is T,
): T | null {
  const store = localStorageSafe();
  if (store === null) return null;
  try {
    const raw = store.getItem(`${HOT_EXIT_STASH_PREFIX}${key}`);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Object.prototype.hasOwnProperty.call(parsed, "payload")) {
      clearHotExitStash(key);
      return null;
    }
    const payload = parsed.payload;
    if (payload === undefined || payload === null) {
      clearHotExitStash(key);
      return null;
    }
    if (validate && !validate(payload)) {
      clearHotExitStash(key);
      return null;
    }
    return payload as T;
  } catch {
    clearHotExitStash(key);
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
