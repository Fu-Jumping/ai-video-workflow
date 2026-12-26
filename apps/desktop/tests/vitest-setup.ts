// Vitest global setup for Desktop tests:
// 1. Provide a compliant in-memory WebStorage shim when Node 25+/26+ experimental webstorage overrides jsdom's localStorage.
// 2. Default jsdom navigator.language to "zh-CN" (configurable) so legacy Chinese UI suites stay deterministic
//    while bilingual i18n tests can freely mock navigator.language to any OS locale ("en-US", "ja-JP", etc.).
// 3. Stub jsdom's unimplemented HTMLMediaElement.prototype.{pause,load,play} as configurable/writable no-ops
//    so UI media tests avoid stderr noise while preserving vi.spyOn overrides and mockRestore.
if (typeof window !== "undefined") {
  const needsStorageShim =
    typeof window.localStorage === "undefined" ||
    typeof window.localStorage.getItem !== "function" ||
    typeof window.localStorage.setItem !== "function";

  if (needsStorageShim) {
    const createMemoryStorage = (): Storage => {
      const store = new Map<string, string>();
      return {
        get length() {
          return store.size;
        },
        clear() {
          store.clear();
        },
        getItem(key: string) {
          return store.has(key) ? store.get(key)! : null;
        },
        key(index: number) {
          return Array.from(store.keys())[index] ?? null;
        },
        removeItem(key: string) {
          store.delete(key);
        },
        setItem(key: string, value: string) {
          store.set(String(key), String(value));
        },
      };
    };

    const memLocal = createMemoryStorage();
    const memSession = createMemoryStorage();
    Object.defineProperty(window, "localStorage", { value: memLocal, configurable: true, writable: true });
    Object.defineProperty(globalThis, "localStorage", { value: memLocal, configurable: true, writable: true });
    Object.defineProperty(window, "sessionStorage", { value: memSession, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: memSession, configurable: true, writable: true });
  }

  if (typeof navigator !== "undefined") {
    Object.defineProperty(navigator, "language", {
      value: "zh-CN",
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "languages", {
      value: ["zh-CN", "zh", "en"],
      configurable: true,
      writable: true,
    });
  }

  if (typeof HTMLMediaElement !== "undefined") {
    const proto = HTMLMediaElement.prototype;
    Object.defineProperty(proto, "pause", {
      value: function pause() {
        // jsdom does not implement media playback.
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(proto, "load", {
      value: function load() {
        // jsdom does not implement media loading.
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(proto, "play", {
      value: function play() {
        return Promise.resolve();
      },
      configurable: true,
      writable: true,
    });
  }
}
