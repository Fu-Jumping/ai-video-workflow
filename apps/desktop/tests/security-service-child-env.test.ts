// B0-B —— C-23 方式乙子进程启动时立即抹除 process.env 中口令环境变量，防止下游派生进程继承。
import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SAFE_STORAGE_TOKEN_ENV_VAR,
  SAFE_STORAGE_URL_ENV_VAR,
  SERVICE_PORT_ENV_VAR,
} from "../electron/service-child-protocol.js";
import { TOKEN_ENV_VAR } from "../src/service/main.js";

const captured = vi.hoisted(() => ({
  startCalls: [] as Array<{
    options: Record<string, unknown>;
    envDesktopTokenDuringStart: string | undefined;
    envSafeStorageTokenDuringStart: string | undefined;
  }>,
  probeEnvSafeStorageToken: undefined as string | undefined,
  probeEnvDesktopToken: undefined as string | undefined,
}));

vi.mock("../src/service/main.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/service/main.js")>();
  return {
    ...actual,
    startDesktopService: vi.fn(async (options: Record<string, unknown> = {}) => {
      captured.startCalls.push({
        options,
        envDesktopTokenDuringStart: process.env[actual.TOKEN_ENV_VAR],
        envSafeStorageTokenDuringStart: process.env["AVW_SAFE_STORAGE_TOKEN"],
      });
      return {
        port: 49152,
        tokenSource: options.tokenSource ?? "env",
        close: async () => undefined,
      };
    }),
  };
});

vi.mock("../src/service/settings/secret-codec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/service/settings/secret-codec.js")>();
  return {
    ...actual,
    createRemoteSecretCodec: vi.fn((opts: { baseUrl: string; authToken: string }) => {
      const inner = actual.createRemoteSecretCodec(opts);
      return {
        ...inner,
        probeAvailability: async () => {
          captured.probeEnvSafeStorageToken = process.env["AVW_SAFE_STORAGE_TOKEN"];
          captured.probeEnvDesktopToken = process.env["AVW_DESKTOP_TOKEN"];
          return false;
        },
      };
    }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("electron/service-child 环境变量口令清除（C-23）", () => {
  it("启动时将 AVW_DESKTOP_TOKEN 与 AVW_SAFE_STORAGE_TOKEN 读入局部变量后立即从 process.env 清除", async () => {
    vi.resetModules();
    captured.startCalls.length = 0;
    captured.probeEnvSafeStorageToken = "UNSET";
    captured.probeEnvDesktopToken = "UNSET";

    vi.stubEnv(TOKEN_ENV_VAR, "desktop-startup-secret-01");
    vi.stubEnv(SAFE_STORAGE_URL_ENV_VAR, "http://127.0.0.1:54321");
    vi.stubEnv(SAFE_STORAGE_TOKEN_ENV_VAR, "safe-storage-secret-02");
    vi.stubEnv(SERVICE_PORT_ENV_VAR, "");

    const events = ["SIGTERM", "SIGINT", "disconnect", "message"] as const;
    const processEmitter = process as unknown as EventEmitter;
    const beforeListeners = events.map((event) => processEmitter.listeners(event));
    const originalSend = process.send;
    const fakeSend = vi.fn();
    Object.defineProperty(process, "send", { value: fakeSend, configurable: true, writable: true });
    try {
      await import("../electron/service-child.js");
      await vi.waitFor(() => expect(captured.startCalls).toHaveLength(1));
    } finally {
      Object.defineProperty(process, "send", { value: originalSend, configurable: true, writable: true });
      for (const [index, event] of events.entries()) {
        for (const listener of processEmitter.listeners(event)) {
          if (!beforeListeners[index]?.includes(listener)) {
            processEmitter.removeListener(event, listener as (...args: unknown[]) => void);
          }
        }
      }
    }

    expect(captured.probeEnvSafeStorageToken).toBeUndefined();
    expect(captured.probeEnvDesktopToken).toBeUndefined();

    expect(captured.startCalls).toHaveLength(1);
    const call = captured.startCalls[0]!;
    expect(call.envDesktopTokenDuringStart).toBeUndefined();
    expect(call.envSafeStorageTokenDuringStart).toBeUndefined();
    expect(call.options.token).toBe("desktop-startup-secret-01");
    expect(call.options.tokenSource).toBe("env");

    expect(process.env[TOKEN_ENV_VAR]).toBeUndefined();
    expect(process.env[SAFE_STORAGE_TOKEN_ENV_VAR]).toBeUndefined();
  });
});
