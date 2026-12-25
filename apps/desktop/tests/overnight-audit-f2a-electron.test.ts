// Overnight audit F2a regression tests (offline, zero credits, D08_electron_main_security_settings-01..13).
import { randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC, type ApiRequestResult } from "../electron/ipc-contract.js";
import { createNdjsonLineFeed } from "../electron/ndjson-line-feed.js";
import { auditUnpackedRuntime } from "../electron/packaging-audit-core.mjs";
import { MAX_PLAIN_SECRET_LENGTH, startSafeStorageProxy } from "../electron/safe-storage-proxy.js";
import { SERVICE_CHILD_ERROR, SERVICE_CHILD_SHUTDOWN } from "../electron/service-child-protocol.js";
import { startServiceChild } from "../electron/service-supervisor.js";
import { previewDiagnosticPack } from "../src/service/log/diagnostic-pack.js";
import { createRuntimeLog } from "../electron/runtime-log.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { createSessionLog, readSessionEvents, redactValue } from "../src/service/log/session-log.js";
import { testLibTvConnection } from "../src/service/settings/libtv-connection.js";
import { classifyProviderHost, validateProviderAddress } from "../src/service/settings/provider-address.js";
import { ProviderFetchError, createProviderFetch } from "../src/service/settings/provider-fetch.js";
import { createAesGcmSecretCodec, createRemoteSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";

const tempDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeTempDirAsync(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startStubHttpServer(handler: RequestListener): Promise<{ port: number; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address() as AddressInfo;
  return { port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function writeSyntheticAsar(
  asarPath: string,
  headerFiles: Record<string, unknown>,
  dataChunks: Buffer[] = [],
): Promise<void> {
  const headerJsonBuf = Buffer.from(JSON.stringify({ files: headerFiles }), "utf8");
  const alignedJsonLen = Math.ceil(headerJsonBuf.length / 4) * 4;
  const headerBuf = Buffer.alloc(8 + alignedJsonLen);
  headerBuf.writeUInt32LE(4 + alignedJsonLen, 0);
  headerBuf.writeUInt32LE(headerJsonBuf.length, 4);
  headerJsonBuf.copy(headerBuf, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  await writeFile(asarPath, Buffer.concat([sizeBuf, headerBuf, ...dataChunks]));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (closeCallbacks.length > 0) {
    const close = closeCallbacks.pop()!;
    await close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("F2a: safe-storage-proxy & store LibTV 凭据长度与同步解密错误", () => {
  it("D08-01: safe-storage-proxy 与 remote codec 支持多字段 LibTV 凭据 (>8192 字符) 往返加密并拦截超限总载荷", async () => {
    const settingsDir = makeTempDir("f2a-safe-proxy-");
    const mockCodec = createAesGcmSecretCodec(randomBytes(32));
    const proxy = await startSafeStorageProxy({ codec: mockCodec });
    closeCallbacks.push(() => proxy.close());

    const remoteCodec = createRemoteSecretCodec({ baseUrl: proxy.baseUrl, authToken: proxy.authToken });
    expect(await remoteCodec.probeAvailability?.()).toBe(true);

    const runtime = createSettingsRuntime({ directory: settingsDir, secretCodec: remoteCodec });
    const creds = {
      usertoken: "u".repeat(3500),
      useruuid: "d".repeat(3500),
      webid: "w".repeat(3500),
    };
    const saved = await runtime.saveLibTvCredentials(creds);
    expect(saved.ok).toBe(true);

    const reloaded = createSettingsRuntime({ directory: settingsDir, secretCodec: remoteCodec });
    await reloaded.load();
    expect(reloaded.generationPlatformCredential().credentials).toEqual(creds);
    expect(reloaded.generationExtension().libtvCredentialsConfigured).toBe(true);

    const oversized = await runtime.saveLibTvCredentials({
      usertoken: "u".repeat(MAX_PLAIN_SECRET_LENGTH),
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.code).toBe("libtv-credentials-invalid");
    }
  });

  it("D08-10: 同步编解码器启动解密损坏密文时记录 secret-decrypt-failed 且不误报已配置", () => {
    const settingsDir = makeTempDir("f2a-sync-corrupt-");
    const secretsDir = path.join(settingsDir, "secrets");
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(path.join(secretsDir, "generation-platform-libtv.bin"), Buffer.from("corrupt-ciphertext"));

    const syncCodec = createAesGcmSecretCodec(randomBytes(32));
    const runtime = createSettingsRuntime({ directory: settingsDir, secretCodec: syncCodec });

    expect(runtime.generationExtension().libtvCredentialsConfigured).toBe(false);
    expect(runtime.generationPlatformCredential().error?.code).toBe("secret-decrypt-failed");
  });
});

describe("F2a: secret-redactor 私钥变体脱敏与诊断包一致性", () => {
  it("D08-03: redactSecrets 清除 DSA / ENCRYPTED / PGP 私钥块及裸头，previewDiagnosticPack 通过无明文检查", async () => {
    const variants = ["DSA", "ENCRYPTED", "PGP"] as const;
    for (const kind of variants) {
      const fullBlock = `-----BEGIN ${kind} PRIVATE KEY-----\nSECRET_LINE\n-----END ${kind} PRIVATE KEY-----`;
      const bareHeader = `prefix -----BEGIN ${kind} PRIVATE KEY----- suffix`;
      expect(redactSecrets(fullBlock)).toBe("[凭据已隐藏]");
      expect(redactSecrets(bareHeader)).not.toContain(`BEGIN ${kind} PRIVATE KEY`);
    }

    const logsDir = await makeTempDirAsync("f2a-diag-logs-");
    const log = createRuntimeLog(logsDir);
    const pgpKind = "PGP";
    log.write("error", "key-error", `-----BEGIN ${pgpKind} PRIVATE KEY----- leaked-fragment`);
    await log.flush();

    const preview = await previewDiagnosticPack({ logsDirectory: logsDir });
    const secretCheck = preview.checks.find((check) => check.id === "no-plaintext-secrets");
    expect(secretCheck?.passed).toBe(true);
  });
});

describe("F2a: provider-address / provider-fetch / libtv-connection 安全校验", () => {
  it("D08-09: classifyProviderHost 拒绝 fec0::/10 与 Teredo 2001::/32，validateProviderAddress 阻断对应 HTTPS URL", () => {
    expect(classifyProviderHost("[fec0::1]")).toBe("forbidden");
    expect(classifyProviderHost("[2001:0:4136:e378:8000:63bf:3fff:fdd2]")).toBe("forbidden");
    expect(validateProviderAddress("https://[fec0::1]/v1").ok).toBe(false);
    expect(validateProviderAddress("https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v1").ok).toBe(false);
  });

  it("D08-04: createProviderFetch 仅解析 DNS 一次并固定 IP，DNS 重绑定第二次返回 127.0.0.1 时绝不连向本机", async () => {
    let localHits = 0;
    const localServer = await startStubHttpServer((_req, res) => {
      localHits += 1;
      res.statusCode = 200;
      res.end("should-not-hit");
    });

    let lookupCalls = 0;
    const fetcher = createProviderFetch({
      baseUrl: `https://rebind.example.com:${localServer.port}`,
      timeoutMs: 250,
      lookupImpl: async () => {
        lookupCalls += 1;
        return lookupCalls === 1
          ? [{ address: "198.51.100.1", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      },
    });

    await expect(fetcher(`https://rebind.example.com:${localServer.port}/v1`)).rejects.toThrow();
    expect(lookupCalls).toBe(1);
    expect(localHits).toBe(0);

    // 若首次解析即为 127.0.0.1，直接拒绝且不发包
    const blockedFetcher = createProviderFetch({
      baseUrl: `https://rebind-direct.example.com:${localServer.port}`,
      timeoutMs: 250,
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await expect(blockedFetcher(`https://rebind-direct.example.com:${localServer.port}/v1`)).rejects.toBeInstanceOf(
      ProviderFetchError,
    );
    expect(localHits).toBe(0);
  });

  it("CR2 #2: incomingMessageToBoundedResponse 对 HTTP 101 与 600 状态码抛 ProviderFetchError 而非 RangeError（0 由解析器拒绝且非 RangeError）", async () => {
    for (const rawStatusLine of ["HTTP/1.1 101 Switching Protocols", "HTTP/1.1 600 Out Of Range"]) {
      const server = createTcpServer((socket) => {
        socket.once("data", () => {
          socket.end(`${rawStatusLine}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      closeCallbacks.push(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      );
      const port = (server.address() as AddressInfo).port;
      const fetcher = createProviderFetch({ timeoutMs: 2000, allowInsecureLocalHttp: true });
      const err = await fetcher(`http://127.0.0.1:${port}/v1`).catch((e: unknown) => e);
      expect(err, rawStatusLine).toBeInstanceOf(ProviderFetchError);
      expect((err as ProviderFetchError).code, rawStatusLine).toBe("provider-request-refused");
      expect(err).not.toBeInstanceOf(RangeError);
    }
    const zeroServer = createTcpServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 0 Bad Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => zeroServer.listen(0, "127.0.0.1", resolve));
    closeCallbacks.push(
      () =>
        new Promise<void>((resolve, reject) => {
          zeroServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );
    const zeroPort = (zeroServer.address() as AddressInfo).port;
    const zeroFetcher = createProviderFetch({ timeoutMs: 2000, allowInsecureLocalHttp: true });
    const zeroErr = await zeroFetcher(`http://127.0.0.1:${zeroPort}/v1`).catch((e: unknown) => e);
    expect(zeroErr).toBeInstanceOf(Error);
    expect(zeroErr).not.toBeInstanceOf(RangeError);
  });

  it("D08-12: testLibTvConnection 保留反向代理 base URL 路径前缀", async () => {
    const requestedUrls: string[] = [];
    const result = await testLibTvConnection(
      {
        accountBaseUrl: "https://proxy.example.com/libtv/",
        canvasBaseUrl: "https://proxy.example.com/canvas",
        usertoken: "ut-prefix-test",
      },
      { credentials: null, error: null },
      {
        fetchImpl: async (input) => {
          const url = input instanceof Request ? input.url : input.toString();
          requestedUrls.push(url);
          if (url.endsWith("/api/www/account/list")) {
            return new Response(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 1, accountName: "Demo", isActive: true }] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ code: 0, data: { projectMetaList: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(requestedUrls).toEqual([
      "https://proxy.example.com/libtv/api/www/account/list",
      "https://proxy.example.com/canvas/api/canvas/project/list",
    ]);
  });
});

describe("F2a: service-supervisor 回收站仅允许普通文件", () => {
  it("D08-05: avw-service-trash-request 拒绝目录（含 .cranefilm），仅放行允许根目录内的普通文件", async () => {
    const tmp = await makeTempDirAsync("f2a-trash-");
    const allowedRoot = path.join(tmp, "project");
    const subDir = path.join(allowedRoot, "sub");
    const metaDir = path.join(allowedRoot, ".cranefilm");
    const regularFile = path.join(allowedRoot, "sample.png");
    await mkdir(subDir, { recursive: true });
    await mkdir(metaDir, { recursive: true });
    await writeFile(regularFile, "png-bytes", "utf8");

    const fakeChildScript = path.join(tmp, "fake-child.mjs");
    await writeFile(
      fakeChildScript,
      `
      import { createServer } from "node:http";
      const responses = [];
      process.on("message", (msg) => {
        if (msg?.type === "avw-service-child-shutdown") process.exit(0);
        if (msg?.type === "avw-service-trash-response") {
          responses.push(msg);
          if (responses.length === 3) {
            console.log(JSON.stringify(responses));
          }
        }
      });
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
      });
      srv.listen(0, "127.0.0.1", () => {
        const port = srv.address().port;
        process.send({ type: "avw-service-child-ready", port, tokenSource: "internal" });
        process.send({ type: "avw-service-trash-request", id: "dir", path: ${JSON.stringify(subDir)} });
        process.send({ type: "avw-service-trash-request", id: "meta", path: ${JSON.stringify(metaDir)} });
        process.send({ type: "avw-service-trash-request", id: "file", path: ${JSON.stringify(regularFile)} });
      });
      `,
      "utf8",
    );

    const trashed: string[] = [];
    const handle = await startServiceChild({
      childScript: fakeChildScript,
      getAllowedTrashRoot: () => allowedRoot,
      trashItem: async (absPath) => {
        trashed.push(absPath);
        return true;
      },
    });
    try {
      await vi.waitFor(() => expect(trashed).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(trashed).toEqual([realpathSync(regularFile)]);
    } finally {
      await handle.close();
    }
  });
});

describe("F2a: packaging-audit-core ASAR 符号链接与 __tests__ 检查", () => {
  it("D08-06 & D08-07: 检测 app.asar 内非文本符号链接以及 __tests__ 目录", async () => {
    const dir = await makeTempDirAsync("f2a-pkg-audit-");
    await mkdir(path.join(dir, "resources", "app.asar.unpacked", "out", "main"), { recursive: true });
    await writeFile(path.join(dir, "resources", "app.asar.unpacked", "out", "main", "service-child.mjs"), "export {};\n");
    await writeFile(path.join(dir, "resources", "app.asar.unpacked", "out", "main", "mcp-entry.mjs"), "export {};\n");
    await mkdir(path.join(dir, "foo", "__tests__"), { recursive: true });
    await writeFile(path.join(dir, "foo", "__tests__", "sample.js"), "export const x = 1;\n");

    await writeSyntheticAsar(path.join(dir, "resources", "app.asar"), {
      "evil.exe": { link: "../../outside.exe" },
      "bad.png": { link: "../secret.png" },
    });

    const audit = await auditUnpackedRuntime(dir);
    const joined = audit.problems.join("\n");
    expect(joined).toContain("resources/app.asar/evil.exe");
    expect(joined).toContain("resources/app.asar/bad.png");
    expect(joined).toContain("foo/__tests__/sample.js");
  });
});

describe("F2a: ndjson-line-feed 按单行而非整块检查缓冲区上限", () => {
  it("D08-08: 跨块与多行总长度超过上限时不误报，单行超上限仍抛出", () => {
    const feed = createNdjsonLineFeed({ maxBufferChars: 100 });
    expect(feed.push("a".repeat(80))).toEqual([]);
    expect(feed.push(`${"a".repeat(19)}\n${"b".repeat(50)}`)).toEqual(["a".repeat(99)]);
    expect(feed.flush()).toEqual(["b".repeat(50)]);

    const multi = createNdjsonLineFeed({ maxBufferChars: 100 });
    const manyShortLines = Array.from({ length: 10 }, () => "x".repeat(40)).join("\n") + "\n";
    expect(multi.push(manyShortLines)).toHaveLength(10);

    const overflow = createNdjsonLineFeed({ maxBufferChars: 100 });
    expect(() => overflow.push("c".repeat(101))).toThrow();
    expect(() => overflow.push(`${"d".repeat(101)}\n`)).toThrow();
  });
});

describe("F2a: session-log redactValue 深度/循环保护与 emit 永不抛错", () => {
  it("D08-13: 循环引用与超深嵌套安全省略且不抛出，合法敏感键仍被脱敏", async () => {
    const cyclic: Record<string, unknown> = { token: "raw-secret-token" };
    cyclic.self = cyclic;
    const redactedCyclic = redactValue(cyclic) as Record<string, unknown>;
    expect(redactedCyclic.token).toBe("[REDACTED]");
    expect(redactedCyclic.self).toBe("[内容已省略]");

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 25; i += 1) {
      deep = { child: deep };
    }
    expect(() => redactValue(deep)).not.toThrow();

    const projectRoot = makeTempDir("f2a-session-log-");
    const log = createSessionLog(projectRoot);
    // 不可序列化值（BigInt / 抛错 getter）也必须在 emit 内静默吞掉，绝不同步抛出
    expect(() => log.emit({ type: "loop.step", runId: "r1", step: 1n as unknown as number, toolNames: [] })).not.toThrow();
    const throwingEvent = {
      type: "ask.requested",
      askId: "ask-throw",
      get question(): string {
        throw new Error("getter-boom");
      },
    };
    expect(() => log.emit(throwingEvent as unknown as Parameters<typeof log.emit>[0])).not.toThrow();
    // 含循环引用的事件也不抛出且敏感键被脱敏
    const cyclicEvent = {
      type: "ask.requested",
      askId: "ask-cyclic",
      question: "Bearer cyclic-secret-value",
      extra: cyclic,
    };
    expect(() => log.emit(cyclicEvent as unknown as Parameters<typeof log.emit>[0])).not.toThrow();
    await log.flush();
    const cyclicRead = await readSessionEvents(projectRoot);
    expect(cyclicRead.lines).toHaveLength(1);
    const cyclicRaw = JSON.stringify(cyclicRead.lines[0]);
    expect(cyclicRaw).not.toContain("cyclic-secret-value");
    expect(cyclicRaw).not.toContain("raw-secret-token");
    expect(cyclicRaw).toContain("[内容已省略]");
  });
});

describe("F2a: service-child 令牌登记脱敏与 app.ts setWindowOpenHandler 销毁守卫", () => {
  it("D08-02: service-child 注册 safeStorageToken 与 startup.token，启动错误与关闭错误均不泄露原令牌", async () => {
    const rawSafeToken = "safe-token-secret-xyz-12345";
    const rawStartupToken = "startup-token-secret-abc-67890";
    const ipcMessages: Array<{ type?: string; message?: string }> = [];
    const errorCalls: unknown[][] = [];
    const prevExitCode = process.exitCode;
    const originalSend = process.send;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errorCalls.push(args);
    });

    const events = ["SIGTERM", "SIGINT", "disconnect", "uncaughtException", "unhandledRejection", "message"] as const;
    const emitter = process as unknown as EventEmitter;
    const beforeListeners = events.map((event) => emitter.listeners(event));

    try {
      vi.resetModules();
      vi.stubEnv("AVW_DESKTOP_TOKEN", rawStartupToken);
      vi.stubEnv("AVW_SAFE_STORAGE_URL", "http://127.0.0.1:55555");
      vi.stubEnv("AVW_SAFE_STORAGE_TOKEN", rawSafeToken);
      vi.stubEnv("AVW_SERVICE_PORT", "");

      Object.defineProperty(process, "send", {
        value: (msg: { type?: string; message?: string }) => {
          ipcMessages.push(msg);
          return true;
        },
        configurable: true,
        writable: true,
      });

      vi.doMock("../src/service/settings/secret-codec.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/settings/secret-codec.js")>();
        return {
          ...actual,
          createRemoteSecretCodec: (opts: { baseUrl: string; authToken: string }) => ({
            ...actual.createRemoteSecretCodec(opts),
            probeAvailability: async () => false,
          }),
        };
      });
      vi.doMock("../src/service/main.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/main.js")>();
        return {
          ...actual,
          startDesktopService: vi.fn(async () => {
            throw new Error(`startup failed ${rawSafeToken} ${rawStartupToken}`);
          }),
        };
      });

      await import("../electron/service-child.js");
      await vi.waitFor(() => expect(ipcMessages.some((msg) => msg.type === SERVICE_CHILD_ERROR)).toBe(true));

      const joinedErrors = JSON.stringify({ ipcMessages, errorCalls });
      expect(joinedErrors).not.toContain(rawSafeToken);
      expect(joinedErrors).not.toContain(rawStartupToken);

      // Clean listeners before testing close() error redaction
      for (const [index, event] of events.entries()) {
        for (const listener of emitter.listeners(event)) {
          if (!beforeListeners[index]?.includes(listener)) {
            emitter.removeListener(event, listener as (...args: unknown[]) => void);
          }
        }
      }

      ipcMessages.length = 0;
      errorCalls.length = 0;
      vi.resetModules();
      vi.stubEnv("AVW_DESKTOP_TOKEN", rawStartupToken);
      vi.stubEnv("AVW_SAFE_STORAGE_URL", "http://127.0.0.1:55555");
      vi.stubEnv("AVW_SAFE_STORAGE_TOKEN", rawSafeToken);
      vi.doMock("../src/service/main.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/service/main.js")>();
        return {
          ...actual,
          startDesktopService: vi.fn(async () => ({
            port: 49999,
            tokenSource: "env" as const,
            close: async () => {
              throw new Error(`close failed ${rawSafeToken} ${rawStartupToken}`);
            },
          })),
        };
      });
      await import("../electron/service-child.js");
      await vi.waitFor(() => expect(ipcMessages.some((msg) => msg.type === "avw-service-child-ready")).toBe(true));
      for (const listener of emitter.listeners("message")) {
        if (!beforeListeners[events.indexOf("message")]?.includes(listener)) {
          (listener as (msg: unknown) => void)({ type: SERVICE_CHILD_SHUTDOWN });
        }
      }
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      const closeLogs = JSON.stringify(errorCalls);
      expect(closeLogs).not.toContain(rawSafeToken);
      expect(closeLogs).not.toContain(rawStartupToken);
    } finally {
      Object.defineProperty(process, "send", { value: originalSend, configurable: true, writable: true });
      for (const [index, event] of events.entries()) {
        for (const listener of emitter.listeners(event)) {
          if (!beforeListeners[index]?.includes(listener)) {
            emitter.removeListener(event, listener as (...args: unknown[]) => void);
          }
        }
      }
      vi.doUnmock("../src/service/main.js");
      vi.doUnmock("../src/service/settings/secret-codec.js");
      vi.resetModules();
      consoleErrorSpy.mockRestore();
      exitSpy.mockRestore();
      process.exitCode = prevExitCode;
    }
  });

  it("D08-11: setWindowOpenHandler 在 prepareHumanMaterial 异步完成后发现窗口已销毁时不再调用 dialog.showMessageBox", async () => {
    const userData = await makeTempDirAsync("f2a-app-destroyed-");
    let destroyed = false;
    let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
    let resolveMaterial!: (value: { target: string | null; receipts: [] }) => void;
    const materialPromise = new Promise<{ target: string | null; receipts: [] }>((resolve) => {
      resolveMaterial = resolve;
    });

    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const ipcHandle = vi.fn();
    const appOn = vi.fn();
    const apiRequest = vi.fn(async () => ({
      status: 200,
      body: { ok: true, data: { projectRoot: path.join(userData, "proj") } },
    }) as ApiRequestResult);
    const windows: Array<{ webContents: { mainFrame: { url: string } } }> = [];

    const events = ["uncaughtException", "unhandledRejection"] as const;
    const emitter = process as unknown as EventEmitter;
    const beforeListeners = events.map((event) => emitter.listeners(event));

    try {
      vi.resetModules();
      vi.stubEnv("AVW_DESKTOP_SMOKE", "");
      vi.stubEnv("AVW_SERVICE_MODE", "in-process");
      vi.stubEnv("ELECTRON_RENDERER_URL", "");

      vi.doMock("../electron/human-materials.js", () => ({
        materialKind: (url: string) => (url === "avw-material://tasks" ? "tasks" : null),
        prepareHumanMaterial: () => materialPromise,
      }));
      vi.doMock("../electron/bridge.js", () => ({
        startShellBridge: async () => ({
          port: 41234,
          apiRequest,
          close: async () => undefined,
        }),
      }));
      vi.doMock("../electron/safe-storage-proxy.js", () => ({
        startSafeStorageProxy: async () => ({
          port: 41235,
          baseUrl: "http://127.0.0.1:41235",
          authToken: "proxy-token",
          close: async () => undefined,
        }),
      }));
      vi.doMock("../electron/service-supervisor.js", () => ({
        DEFAULT_RESTART_BACKOFF_MS: [1000],
        DEFAULT_STEADY_RESET_MS: 60000,
        SERVICE_MODE_ENV_VAR: "AVW_SERVICE_MODE",
        SERVICE_MODE_VALUE_CHILD: "child",
        resolveServiceMode: () => "甲-主进程内",
        startServiceChild: async () => {
          throw new Error("unused in mode A");
        },
      }));
      vi.doMock("electron", () => {
        class MockBrowserWindow {
          static getAllWindows() {
            return windows;
          }
          readonly webContents = {
            mainFrame: { url: "" },
            setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
              windowOpenHandler = handler;
            },
            on() {},
            send() {},
            session: { clearCache: async () => undefined },
          };
          constructor() {
            windows.push(this);
          }
          isDestroyed() {
            return destroyed;
          }
          removeMenu() {}
          setTitleBarOverlay() {}
          setBackgroundColor() {}
          on() {}
          async loadFile(filePath: string) {
            this.webContents.mainFrame.url = pathToFileURL(filePath).href;
          }
          async loadURL(url: string) {
            this.webContents.mainFrame.url = url;
          }
        }
        return {
          app: {
            getVersion: () => "0.3.0-test",
            getPath: () => userData,
            getAppPath: () => process.cwd(),
            whenReady: async () => undefined,
            commandLine: { hasSwitch: () => false, appendSwitch: () => undefined },
            on: appOn,
            requestSingleInstanceLock: () => true,
            quit: () => undefined,
            exit: () => undefined,
          },
          BrowserWindow: MockBrowserWindow,
          crashReporter: { start: () => undefined },
          dialog: { showMessageBox, showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showErrorBox: () => undefined },
          ipcMain: { handle: ipcHandle },
          nativeTheme: { shouldUseDarkColors: true, themeSource: "dark" },
          powerMonitor: { on: () => undefined },
          protocol: { registerSchemesAsPrivileged: () => undefined, handle: () => undefined },
          safeStorage: {},
          shell: { openPath: async () => "", openExternal: async () => undefined },
        };
      });

      await import("../electron/app.js");
      await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
      const apiHandler = ipcHandle.mock.calls.find(([channel]) => channel === IPC.apiRequest)?.[1] as
        | ((event: unknown, method: string, endpoint: string, body?: unknown) => Promise<ApiRequestResult>)
        | undefined;
      expect(apiHandler).toBeDefined();
      const win = windows[0]!;
      await apiHandler!({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, "POST", "/api/project/open", {
        path: path.join(userData, "proj"),
      });

      expect(windowOpenHandler).not.toBeNull();
      expect(windowOpenHandler!({ url: "avw-material://tasks" })).toEqual({ action: "deny" });
      destroyed = true;
      resolveMaterial({ target: null, receipts: [] });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(showMessageBox).not.toHaveBeenCalled();
      const logFile = path.join(userData, "application.jsonl");
      if (existsSync(logFile)) {
        const logText = await readFile(logFile, "utf8");
        expect(logText).not.toContain("material-open-failed");
      }
    } finally {
      for (const [index, event] of events.entries()) {
        for (const listener of emitter.listeners(event)) {
          if (!beforeListeners[index]?.includes(listener)) {
            emitter.removeListener(event, listener as (...args: unknown[]) => void);
          }
        }
      }
      vi.doUnmock("electron");
      vi.doUnmock("../electron/human-materials.js");
      vi.doUnmock("../electron/bridge.js");
      vi.doUnmock("../electron/safe-storage-proxy.js");
      vi.doUnmock("../electron/service-supervisor.js");
      vi.resetModules();
    }
  });
});
