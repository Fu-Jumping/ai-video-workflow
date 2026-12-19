// B0-B —— C-23 安全门禁回归：providerAddress / providerFetch SSRF、HTTPS、LAN、redirect、2MB 上限、错误脱敏与 safeStorage 代理。
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { startSafeStorageProxy } from "../electron/safe-storage-proxy.js";
import { startDesktopService } from "../src/service/main.js";
import { assertResolvedHostSafe, validateProviderAddress } from "../src/service/settings/provider-address.js";
import {
  ProviderFetchError,
  createProviderFetch,
  readResponseTextBounded,
  registerForbiddenLocalPort,
  sanitizeProviderError,
  unregisterForbiddenLocalPort,
} from "../src/service/settings/provider-fetch.js";
import { createRemoteSecretCodec, createSafeStorageSecretCodec } from "../src/service/settings/secret-codec.js";

const closeCallbacks: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    const close = closeCallbacks.pop()!;
    await close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startStubHttpServer(
  handler: RequestListener,
): Promise<{ port: number; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  );
  const address = server.address() as AddressInfo;
  return { port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe("providerAddress 与 providerFetch 安全策略（C-23）", () => {
  it("绝不放行未指定地址、云元数据 IP、IPv4 映射 IPv6 与链路本地地址", () => {
    const forbiddenUrls = [
      "http://0.0.0.0:8080/v1",
      "https://0.0.0.0/v1",
      "http://[::]:8080/v1",
      "http://[::0]/v1",
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/latest/meta-data",
      "http://100.100.100.200/latest/meta-data",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://169.254.12.34/v1",
      "http://[::ffff:169.254.169.254]/v1",
      "http://[fe80::1]/v1",
      "http://100.64.0.1/v1",
      "https://100.127.255.254/v1",
      "http://224.0.0.1/v1",
      "https://239.255.255.250/v1",
      "http://240.0.0.1/v1",
      "http://[ff02::1]/v1",
    ];
    for (const url of forbiddenUrls) {
      const result = validateProviderAddress(url, { allowInsecureLan: true });
      expect(result.ok, `expected blocked: ${url}`).toBe(false);
    }
  });

  it("assertResolvedHostSafe 拦截解析到内网、CGNAT、组播与回环的 DNS 重绑定", async () => {
    for (const evilIp of ["127.0.0.1", "10.0.0.5", "192.168.1.10", "169.254.169.254", "100.64.0.10", "224.0.0.1", "::1", "fc00::1", "ff02::1"]) {
      await expect(
        assertResolvedHostSafe("https://rebind.example.com/v1", {
          allowLan: false,
          allowLoopback: false,
          lookupImpl: async () => [{ address: evilIp, family: evilIp.includes(":") ? 6 : 4 }],
        }),
      ).rejects.toThrow();
    }
    await expect(
      assertResolvedHostSafe("https://public.example.com/v1", {
        allowLan: false,
        allowLoopback: false,
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    ).resolves.toBeUndefined();
  });

  it("回环允许明文 http；局域网默认拒绝明文 http 并在确认后放行；公网强制 https", () => {
    expect(validateProviderAddress("http://127.0.0.1:11434/v1").ok).toBe(true);
    expect(validateProviderAddress("http://localhost:11434/v1").ok).toBe(true);
    expect(validateProviderAddress("http://[::1]:11434/v1").ok).toBe(true);

    for (const lanUrl of ["http://192.168.1.20:8000/v1", "http://10.1.2.3:8000/v1", "http://172.16.8.9:8000/v1"]) {
      const blocked = validateProviderAddress(lanUrl);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe("insecure-lan-confirmation-required");

      const allowed = validateProviderAddress(lanUrl, { allowInsecureLan: true });
      expect(allowed.ok).toBe(true);
    }
    expect(validateProviderAddress("https://192.168.1.20:8000/v1").ok).toBe(true);

    const publicHttp = validateProviderAddress("http://api.example.com/v1", { allowInsecureLan: true });
    expect(publicHttp.ok).toBe(false);
    if (!publicHttp.ok) expect(publicHttp.code).toBe("https-required");
    expect(validateProviderAddress("https://api.example.com/v1").ok).toBe(true);
  });

  it("登记的本地禁用端口不可访问，注销后恢复", async () => {
    const stub = await startStubHttpServer((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    });

    registerForbiddenLocalPort(stub.port);
    try {
      const fetcher = createProviderFetch({ baseUrl: stub.baseUrl });
      expect.unreachable(`expected forbidden port error for ${typeof fetcher}`);
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderFetchError);
      expect((err as ProviderFetchError).code).toBe("forbidden-local-port");
    } finally {
      unregisterForbiddenLocalPort(stub.port);
    }

    const fetcher = createProviderFetch({ baseUrl: stub.baseUrl });
    const res = await fetcher(`${stub.baseUrl}/ping`);
    expect(res.status).toBe(200);
  });

  it("启动 startDesktopService 后自动登记其监听端口，禁止供应商请求回打自身服务", async () => {
    const userData = mkdtempSync(path.join(tmpdir(), "avw-ssrf-service-"));
    tempDirs.push(userData);
    const service = await startDesktopService({
      env: { ...process.env, AVW_SETTINGS_DIR: userData },
      announce: false,
    });
    closeCallbacks.push(() => service.close());

    expect(() => createProviderFetch({ baseUrl: `http://127.0.0.1:${service.port}/v1` })).toThrowError(ProviderFetchError);
    try {
      createProviderFetch({ baseUrl: `http://127.0.0.1:${service.port}/v1` });
    } catch (err) {
      expect((err as ProviderFetchError).code).toBe("forbidden-local-port");
    }
  });

  it("redirect: manual 拒收 3xx 跳转且不追踪目标接口", async () => {
    let secretReached = false;
    const target = await startStubHttpServer((_req, res) => {
      secretReached = true;
      res.statusCode = 200;
      res.end("leaked");
    });
    const redirector = await startStubHttpServer((_req, res) => {
      res.statusCode = 307;
      res.setHeader("location", `${target.baseUrl}/secret`);
      res.end();
    });

    const fetcher = createProviderFetch({ baseUrl: redirector.baseUrl });
    await expect(fetcher(`${redirector.baseUrl}/models`)).rejects.toMatchObject({
      code: "redirect-refused",
      status: 307,
    });
    expect(secretReached).toBe(false);
  });

  it("响应体超过 2 MB（含 Content-Length 声明与无头流式块）立即中止并返回 response-too-large", async () => {
    const oversizeStub = await startStubHttpServer((req, res) => {
      if (req.url === "/declared") {
        res.statusCode = 200;
        res.setHeader("content-length", String(2 * 1024 * 1024 + 512));
        res.end("x");
        return;
      }
      res.statusCode = 200;
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let i = 0; i < 40; i += 1) {
        res.write(chunk);
      }
      res.end();
    });

    const fetcher = createProviderFetch({ baseUrl: oversizeStub.baseUrl });
    await expect(fetcher(`${oversizeStub.baseUrl}/declared`)).rejects.toMatchObject({
      code: "response-too-large",
    });

    const streamResponse = await fetcher(`${oversizeStub.baseUrl}/chunked`);
    await expect(readResponseTextBounded(streamResponse)).rejects.toMatchObject({
      code: "response-too-large",
    });
  });

  it("sanitizeProviderError 清除 URL、Bearer 令牌与密钥字符串", () => {
    const sanitized = sanitizeProviderError(
      new Error("request to https://user:pw@secret.invalid/v1?key=abc failed: Bearer eyJhbGciOiJIUzI1NiJ9 sk-abcdef123456"),
    );
    expect(sanitized).not.toContain("secret.invalid");
    expect(sanitized).not.toContain("user:pw");
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized).not.toContain("sk-abcdef123456");
  });
});

describe("safeStorage Linux basic_text 拒绝与方式乙主进程代管（C-23）", () => {
  it("Linux 仅提供 basic_text 后端时拒绝保存且绝不降级写明文", () => {
    const codec = createSafeStorageSecretCodec(
      {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "basic_text",
        encryptString: (v) => Buffer.from(v, "utf8"),
        decryptString: (b) => b.toString("utf8"),
      },
      "linux",
    );
    expect(codec.isAvailable()).toBe(false);
    expect(codec.unavailableReason()).toContain("basic_text");
    expect(() => codec.encrypt("sk-secret")).toThrow(/basic_text/);
  });

  it("safeStorage 代理校验 Bearer 令牌与 Origin，支持方式乙远端异步加解密往返", async () => {
    const inner = createSafeStorageSecretCodec(
      {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptString: (v) => Buffer.from(`enc:${v}`, "utf8"),
        decryptString: (b) => b.toString("utf8").replace(/^enc:/u, ""),
      },
      "linux",
    );
    const proxy = await startSafeStorageProxy({ codec: inner });
    closeCallbacks.push(() => proxy.close());

    // 鉴权失败与浏览器 Origin 头一律拒绝
    const unauth = await fetch(`${proxy.baseUrl}/status`);
    expect(unauth.status).toBe(401);

    const originBlocked = await fetch(`${proxy.baseUrl}/status`, {
      headers: {
        authorization: `Bearer ${proxy.authToken}`,
        origin: "http://evil.local",
      },
    });
    expect(originBlocked.status).toBe(403);

    const remote = createRemoteSecretCodec({
      baseUrl: proxy.baseUrl,
      authToken: proxy.authToken,
    });
    expect(await remote.probeAvailability?.()).toBe(true);
    expect(remote.isAvailable()).toBe(true);

    const blob = await remote.encryptAsync!("sk-remote-secret-999");
    expect(blob.toString("utf8")).not.toBe("sk-remote-secret-999");
    await expect(remote.decryptAsync!(blob)).resolves.toBe("sk-remote-secret-999");
  });
});
