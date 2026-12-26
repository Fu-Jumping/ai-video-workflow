// Stage 4 Wave A4 (S4-4) regression tests: U-206, U-208, U-209, U-210 (Q2 Option 2), U-211.
// Zero real paid generation calls; all external URLs are verified via injected stubs or local 127.0.0.1 servers.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { deflateSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import type { DreaminaCliExecutionResult, DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { createDreaminaGenerationPlatform, sanitizeDreaminaLoginUrl } from "../src/service/extensions/dreamina-platform.js";
import { startDesktopService, type RunningService } from "../src/service/main.js";
import { batchContinuationsPath } from "../src/service/persist/avw-paths.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { importReferenceAsset, registerExistingDraftInLibrary } from "../src/service/references/library.js";
import { moveFileToSafeTrash } from "../src/service/references/trash.js";
import { handleGenerationRoutes } from "../src/service/routes/generation-routes.js";
import { handleProjectRoutes } from "../src/service/routes/project-routes.js";
import { handlePromptRoutes } from "../src/service/routes/prompt-routes.js";
import {
  getActiveLargeUploadCount,
  MAX_CONCURRENT_LARGE_UPLOADS,
  withLargeUploadSlot,
  type RouteContext,
} from "../src/service/routes/types.js";
import { checkForAppUpdates, DEFAULT_UPDATE_FEED_URL } from "../src/service/settings/about-and-update.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import {
  listContinuationBatches,
  mutateContinuationBatch,
  type ContinuationBatchRecord,
} from "../src/service/tasks/continuations.js";
import { appendJsonlRecord, readJsonlRecordsDetailed, writeAllBytes } from "../src/service/tasks/jsonl.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const services: RunningService[] = [];
const sessions: ProjectSession[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeFixture(name: string): Promise<string> {
  const fx = await createHealthCheckFixture(name);
  fixtures.push(fx);
  return fx.projectRoot;
}

async function startLocalStubServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

function buildValidPng(width = 8, height = 8, rgba: [number, number, number, number] = [32, 128, 224, 255]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowSize] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = y * rowSize + 1 + x * 4;
      raw[off] = rgba[0];
      raw[off + 1] = rgba[1];
      raw[off + 2] = rgba[2];
      raw[off + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function createMockResponse(): {
  res: ServerResponse;
  status: () => number;
  bodyText: () => string;
  json: <T = Record<string, unknown>>() => T;
} {
  let statusCode = 200;
  let ended = false;
  let payload = "";
  const headers = new Map<string, string>();
  const mock = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get writableEnded() {
      return ended;
    },
    destroyed: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        payload += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      ended = true;
    },
    once() {
      return mock;
    },
    off() {
      return mock;
    },
  };
  return {
    res: mock as unknown as ServerResponse,
    status: () => statusCode,
    bodyText: () => payload,
    json: <T = Record<string, unknown>>() => JSON.parse(payload) as T,
  };
}

function createStreamingMockRequest(method: string, pathname: string): {
  stream: PassThrough;
  req: IncomingMessage;
  url: URL;
} {
  const stream = new PassThrough();
  const req = Object.assign(stream, {
    method,
    url: pathname,
    headers: { "content-type": "application/json" } as Record<string, string>,
    aborted: false,
    complete: false,
  }) as unknown as IncomingMessage;
  return { stream, req, url: new URL(`http://127.0.0.1${pathname}`) };
}

function createStubDreaminaRunner(
  loginResult: DreaminaCliExecutionResult,
): DreaminaCliRunner {
  const noopFail: DreaminaCliExecutionResult = {
    ok: false,
    exitCode: 1,
    exitKind: "error",
    envelope: null,
    data: null,
    errorCode: "stub",
    errorMessage: "stub",
    diagnostics: [],
  };
  const versionOk: DreaminaCliExecutionResult = {
    ok: true,
    exitCode: 0,
    exitKind: "ok",
    envelope: { ok: true, data: { version: "1.5.4-stub" } },
    data: { version: "1.5.4-stub" },
    diagnostics: [],
  };
  return {
    resolveExecutable() {
      return {
        ok: true,
        command: "dreamina-stub",
        prefixArgs: [],
        displayPath: "dreamina-stub",
        source: "path",
      };
    },
    async runRaw<T = Record<string, unknown>>() {
      return noopFail as unknown as DreaminaCliExecutionResult<T>;
    },
    async version() {
      return versionOk;
    },
    async authAccount() {
      return noopFail;
    },
    async authLogin() {
      return loginResult;
    },
    async authWait() {
      return noopFail;
    },
    async canvasCurrent() {
      return noopFail;
    },
    async canvasList() {
      return noopFail;
    },
    async canvasCreate() {
      return noopFail;
    },
    async modelList() {
      return noopFail;
    },
    async resourceUpload() {
      return noopFail;
    },
    async nodeCreateImport() {
      return noopFail;
    },
    async nodeCreateDraft() {
      return noopFail;
    },
    async nodeQuote() {
      return noopFail;
    },
    async nodeConfirm() {
      return noopFail;
    },
    async nodeRun() {
      return noopFail;
    },
    async operationStatus() {
      return noopFail;
    },
    async resourceDownload() {
      return noopFail;
    },
  };
}

afterEach(async () => {
  for (const svc of services.splice(0).reverse()) {
    await svc.close().catch(() => undefined);
  }
  for (const sess of sessions.splice(0).reverse()) {
    await sess.close().catch(() => undefined);
  }
  for (const srv of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const fx of fixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("U-206: post-write session.refreshProject() guards on mid-flight project switch", () => {
  it("skips refreshProject on PUT /api/project/planning/research-toggle & PUT /api/project/generation-config when session switches mid-flight", async () => {
    const projectA = await makeFixture("u206-proj-a");
    const projectB = await makeFixture("u206-proj-b");

    // Seed a valid character setting entity in projectA for PUT /api/project/generation-config
    const charId = "chr-206aaaaaaaaaaaaaaaaaaaaa";
    const charDir = path.join(projectA, "02_世界设定", "角色", "林青");
    await mkdir(charDir, { recursive: true });
    await writeFile(
      path.join(charDir, "00_林青.md"),
      ["# 林青", `- ID：${charId}`, "- 主角色：是", "- 三视图引用：@林青三视图", ""].join("\n"),
      "utf8",
    );

    const settingsDir = await makeTempDir("u206-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    await settings.load();
    await settings.save({ writeMode: "direct" });
    const session = createProjectSession({ settings });
    sessions.push(session);

    let refreshCount = 0;
    const origRefresh = session.refreshProject.bind(session);
    const wrappedSession: ProjectSession = new Proxy(session, {
      get(target, prop, receiver) {
        if (prop === "refreshProject") {
          return async () => {
            refreshCount += 1;
            return origRefresh();
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    // 1. PUT /api/project/planning/research-toggle mid-flight project switch
    const openA1 = await session.openProject(projectA);
    expect(openA1.ok).toBe(true);
    refreshCount = 0;
    {
      const { stream, req, url } = createStreamingMockRequest("PUT", "/api/project/planning/research-toggle");
      const mockRes = createMockResponse();
      const ctx: RouteContext = {
        req,
        res: mockRes.res,
        url,
        pathname: "/api/project/planning/research-toggle",
        method: "PUT",
        session: wrappedSession,
        logsDirectory: null,
        servicePort: null,
      };
      const pending = handleProjectRoutes(ctx);
      // Let handler capture `source = session.dataSource` and await body stream
      await new Promise((resolve) => setTimeout(resolve, 20));
      const openB = await session.openProject(projectB);
      expect(openB.ok).toBe(true);
      stream.end(JSON.stringify({ enabled: true }));
      await pending;
      expect(mockRes.status()).toBe(200);
      expect(mockRes.json<{ ok: boolean }>().ok).toBe(true);
      expect(refreshCount).toBe(0);
    }

    // 2. PUT /api/project/generation-config mid-flight project switch
    const openA2 = await session.openProject(projectA);
    expect(openA2.ok).toBe(true);
    refreshCount = 0;
    {
      const { stream, req, url } = createStreamingMockRequest("PUT", "/api/project/generation-config");
      const mockRes = createMockResponse();
      const ctx: RouteContext = {
        req,
        res: mockRes.res,
        url,
        pathname: "/api/project/generation-config",
        method: "PUT",
        session: wrappedSession,
        logsDirectory: null,
        servicePort: null,
      };
      const pending = handleProjectRoutes(ctx);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const openB = await session.openProject(projectB);
      expect(openB.ok).toBe(true);
      stream.end(JSON.stringify({ targetId: `foundation:${charId}`, model: null }));
      await pending;
      expect(mockRes.status()).toBe(200);
      expect(mockRes.json<{ ok: boolean }>().ok).toBe(true);
      expect(refreshCount).toBe(0);
    }
  });

  it("skips refreshProject on generation-routes (/api/project/references/trash/restore) and prompt-routes (/api/project/recheck/acknowledge) after mid-flight switch", async () => {
    const projectA = await makeFixture("u206-gen-a");
    const projectB = await makeFixture("u206-gen-b");

    // Seed a trashed file in projectA for /api/project/references/trash/restore
    const orphanRel = "assets/library/references/u206-restore.png";
    const orphanAbs = path.join(projectA, orphanRel);
    await mkdir(path.dirname(orphanAbs), { recursive: true });
    await writeFile(orphanAbs, buildValidPng());
    const trashed = await moveFileToSafeTrash(projectA, orphanAbs);
    expect(trashed.moved).toBe(true);
    expect(typeof trashed.entryId).toBe("string");
    if (!trashed.entryId) return;

    const settingsDir = await makeTempDir("u206-gen-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    await settings.load();
    await settings.save({ writeMode: "direct" });
    const session = createProjectSession({ settings });
    sessions.push(session);

    let refreshCount = 0;
    const origRefresh = session.refreshProject.bind(session);
    const wrappedSession: ProjectSession = new Proxy(session, {
      get(target, prop, receiver) {
        if (prop === "refreshProject") {
          return async () => {
            refreshCount += 1;
            return origRefresh();
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    // 1. POST /api/project/references/trash/restore mid-flight switch
    expect((await session.openProject(projectA)).ok).toBe(true);
    refreshCount = 0;
    {
      const { stream, req, url } = createStreamingMockRequest("POST", "/api/project/references/trash/restore");
      const mockRes = createMockResponse();
      const ctx: RouteContext = {
        req,
        res: mockRes.res,
        url,
        pathname: "/api/project/references/trash/restore",
        method: "POST",
        session: wrappedSession,
        logsDirectory: null,
        servicePort: null,
      };
      const pending = handleGenerationRoutes(ctx);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await session.openProject(projectB)).ok).toBe(true);
      stream.end(JSON.stringify({ entryId: trashed.entryId }));
      await pending;
      expect(mockRes.status()).toBe(200);
      expect(mockRes.json<{ ok: boolean }>().ok).toBe(true);
      expect(existsSync(orphanAbs)).toBe(true);
      expect(refreshCount).toBe(0);
    }

    // 2. POST /api/project/recheck/acknowledge mid-flight switch
    expect((await session.openProject(projectA)).ok).toBe(true);
    refreshCount = 0;
    {
      const { stream, req, url } = createStreamingMockRequest("POST", "/api/project/recheck/acknowledge");
      const mockRes = createMockResponse();
      const ctx: RouteContext = {
        req,
        res: mockRes.res,
        url,
        pathname: "/api/project/recheck/acknowledge",
        method: "POST",
        session: wrappedSession,
        logsDirectory: null,
        servicePort: null,
      };
      const pending = handlePromptRoutes(ctx);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await session.openProject(projectB)).ok).toBe(true);
      stream.end(JSON.stringify({ shotId: "镜头-001", scope: "all" }));
      await pending;
      expect(mockRes.status()).toBe(200);
      expect(mockRes.json<{ ok: boolean }>().ok).toBe(true);
      expect(refreshCount).toBe(0);
    }
  });
});

describe("U-208: continuations.ts corrupt backup on mutateContinuationBatch & jsonl.ts looped write", () => {
  it("backs up partially corrupt batch-continuations.json on mutateContinuationBatch (and skips backup on missing batchId no-op)", async () => {
    const projectRoot = await makeTempDir("u208-cont-");
    const storePath = batchContinuationsPath(projectRoot);
    await mkdir(path.dirname(storePath), { recursive: true });

    const validBatch: ContinuationBatchRecord = {
      batchId: "batch-valid-u208",
      mode: "first-two",
      status: "active",
      authorizedBy: "director",
      initiator: "creator",
      totalCount: 4,
      enqueuedTaskIds: ["t1", "t2"],
      remainingItems: [],
      concurrencyLimit: 2,
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
    };
    const rawCorruptContent = `${JSON.stringify(
      {
        version: 1,
        batches: [
          validBatch,
          { batchId: "", status: "broken-status", enqueuedTaskIds: "bad" },
        ],
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
      null,
      2,
    )}\n`;
    await writeFile(storePath, rawCorruptContent, "utf8");

    // No-op mutate for unknown batchId must return null without touching disk or creating backups
    const missing = await mutateContinuationBatch(projectRoot, "batch-does-not-exist", (cur) => cur);
    expect(missing).toBeNull();
    const filesBefore = await readdir(path.dirname(storePath));
    expect(filesBefore.filter((f) => f.includes(".corrupt-"))).toHaveLength(0);

    // Real mutate on valid batch must create .corrupt-*.bak preserving raw corrupt bytes and persist cleaned update
    const updated = await mutateContinuationBatch(projectRoot, validBatch.batchId, (cur) => ({
      ...cur,
      status: "paused",
      pausedReason: "director-check",
    }));
    expect(updated).not.toBeNull();
    expect(updated?.status).toBe("paused");
    expect(updated?.pausedReason).toBe("director-check");

    const filesAfter = await readdir(path.dirname(storePath));
    const backups = filesAfter.filter((f) => f.startsWith("batch-continuations.json.corrupt-") && f.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    const backupContent = await readFile(path.join(path.dirname(storePath), backups[0]!), "utf8");
    expect(backupContent).toBe(rawCorruptContent);

    const reloaded = await listContinuationBatches(projectRoot);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.batchId).toBe(validBatch.batchId);
    expect(reloaded[0]?.status).toBe("paused");
  });

  it("writeAllBytes loops over short writes, rejects zero-progress writes, and appendJsonlRecord persists >256 KB payloads intact", async () => {
    // 1. Simulated partial short writes (17 bytes per call on multi-byte UTF-8)
    const sample = Buffer.from(`${JSON.stringify({ id: "u208-short", text: "中文多字节短写校验".repeat(25) })}\n`, "utf8");
    const writtenChunks: Buffer[] = [];
    let writeCalls = 0;
    await writeAllBytes(
      {
        async write(buf, offset = 0, length = buf.length - offset) {
          writeCalls += 1;
          const step = Math.min(17, length);
          writtenChunks.push(Buffer.from(buf.subarray(offset, offset + step)));
          return { bytesWritten: step };
        },
      },
      sample,
    );
    expect(writeCalls).toBeGreaterThan(10);
    expect(Buffer.concat(writtenChunks).equals(sample)).toBe(true);

    // 2. Zero-progress guard prevents infinite loop
    await expect(
      writeAllBytes(
        {
          async write() {
            return { bytesWritten: 0 };
          },
        },
        Buffer.from("abc", "utf8"),
      ),
    ).rejects.toThrow(/zero write progress/i);

    // 3. Large >256 KB JSONL append roundtrip
    const dir = await makeTempDir("u208-jsonl-");
    const filePath = path.join(dir, "tasks.jsonl");
    const bigText = "大块分片持久写入测试-".repeat(12_000); // > 300 KB UTF-8
    expect(Buffer.byteLength(bigText, "utf8")).toBeGreaterThan(256 * 1024);
    await appendJsonlRecord(filePath, { id: "large-1", payload: bigText }, { sync: true });
    await appendJsonlRecord(filePath, { id: "small-2", payload: "ok" }, { sync: true });

    const readBack = await readJsonlRecordsDetailed<{ id: string; payload: string }>(filePath);
    expect(readBack.corruptLineCount).toBe(0);
    expect(readBack.records).toHaveLength(2);
    expect(readBack.records[0]?.id).toBe("large-1");
    expect(readBack.records[0]?.payload).toBe(bigText);
    expect(readBack.records[1]?.id).toBe("small-2");
  });
});

describe("U-209: update downloadUrl & Dreamina startLogin verificationUri host allowlists", () => {
  it("enforces official GitHub hosts on DEFAULT_UPDATE_FEED_URL and rejects bare public IPv4/IPv6 everywhere", async () => {
    const makeDefaultFetch = (downloadUrl: string): typeof fetch =>
      (async () =>
        new Response(
          JSON.stringify({
            tag_name: "v9.9.9",
            html_url: downloadUrl,
            body: "release notes",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;

    const githubOk = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: DEFAULT_UPDATE_FEED_URL,
      fetchImpl: makeDefaultFetch("https://github.com/Fu-Jumping/cranefilm/releases/tag/v9.9.9"),
    });
    expect(githubOk.ok).toBe(true);
    expect(githubOk.hasUpdate).toBe(true);
    expect(githubOk.downloadUrl).toBe("https://github.com/Fu-Jumping/cranefilm/releases/tag/v9.9.9");

    const ghAssetsOk = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: DEFAULT_UPDATE_FEED_URL,
      fetchImpl: makeDefaultFetch("https://objects.githubusercontent.com/github-production-release-asset/v9.9.9.exe"),
    });
    expect(ghAssetsOk.ok).toBe(true);
    expect(ghAssetsOk.downloadUrl).toBe("https://objects.githubusercontent.com/github-production-release-asset/v9.9.9.exe");

    for (const badUrl of [
      "https://evil.example/setup.exe",
      "https://1.2.3.4/setup.exe",
      "https://[2606:4700:4700::1111]/setup.exe",
      "http://127.0.0.1:8080/setup.exe",
    ]) {
      const res = await checkForAppUpdates({
        currentVersion: "0.1.0",
        feedUrl: DEFAULT_UPDATE_FEED_URL,
        allowLoopbackHttp: true,
        fetchImpl: makeDefaultFetch(badUrl),
      });
      expect(res.ok).toBe(true);
      expect(res.downloadUrl).toBeNull();
    }

    // Custom loopback feed preserves domain hosts (e.g., example.invalid) while still rejecting bare public IP literals
    let servedUrl = "https://example.invalid/releases/v9.9.9";
    const stub = await startLocalStubServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ latestVersion: "9.9.9", downloadUrl: servedUrl }));
    });
    const customDomain = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `${stub.baseUrl}/latest`,
      allowLoopbackHttp: true,
    });
    expect(customDomain.ok).toBe(true);
    expect(customDomain.downloadUrl).toBe("https://example.invalid/releases/v9.9.9");

    servedUrl = "https://1.2.3.4/releases/v9.9.9.exe";
    const customIpv4 = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `${stub.baseUrl}/latest`,
      allowLoopbackHttp: true,
    });
    expect(customIpv4.ok).toBe(true);
    expect(customIpv4.downloadUrl).toBeNull();

    servedUrl = "https://[2606:4700:4700::1111]/releases/v9.9.9.exe";
    const customIpv6 = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: `${stub.baseUrl}/latest`,
      allowLoopbackHttp: true,
    });
    expect(customIpv6.ok).toBe(true);
    expect(customIpv6.downloadUrl).toBeNull();
  });

  it("enforces official Dreamina/Jianying/CapCut HTTPS allowlist in sanitizeDreaminaLoginUrl & startLogin", async () => {
    expect(sanitizeDreaminaLoginUrl("https://jimeng.jianying.com/device?code=ABC")).toBe(
      "https://jimeng.jianying.com/device?code=ABC",
    );
    expect(sanitizeDreaminaLoginUrl("https://dreamina.jianying.com/login")).toBe("https://dreamina.jianying.com/login");
    expect(sanitizeDreaminaLoginUrl("https://dreamina.capcut.com/auth")).toBe("https://dreamina.capcut.com/auth");
    expect(sanitizeDreaminaLoginUrl("https://sso.jianying.com/oauth")).toBe("https://sso.jianying.com/oauth");

    for (const invalid of [
      "javascript:alert(1)",
      "http://jimeng.jianying.com/device",
      "https://evil.example/phish",
      "https://1.2.3.4/device",
      "https://[2606:4700:4700::1111]/device",
      ["https://", "demo-user", ":", "demo-pass", "@jimeng.jianying.com/device"].join(""),
      "https://xn--jimeng.jianying.com/device",
      "https://jimeng.jianying.com/device\r\nX-Injected: 1",
    ]) {
      expect(sanitizeDreaminaLoginUrl(invalid)).toBeUndefined();
    }

    const okPlatform = createDreaminaGenerationPlatform({
      runner: createStubDreaminaRunner({
        ok: true,
        exitCode: 0,
        exitKind: "ok",
        envelope: null,
        diagnostics: [],
        data: {
          status: "authorization_required",
          challenge: {
            deviceCode: "dc_ok_001",
            userCode: "CODE-1",
            verificationUri: "https://jimeng.jianying.com/device",
            verificationUriComplete: "https://jimeng.jianying.com/device?code=CODE-1",
          },
        },
      }),
    });
    const okLogin = await okPlatform.startLogin();
    expect(okLogin.ok).toBe(true);
    expect(okLogin.status).toBe("authorization_required");
    expect(okLogin.verificationUri).toBe("https://jimeng.jianying.com/device");

    // Poisoned verificationUriComplete alongside valid verificationUri must still fail closed
    const badPlatform = createDreaminaGenerationPlatform({
      runner: createStubDreaminaRunner({
        ok: true,
        exitCode: 0,
        exitKind: "ok",
        envelope: null,
        diagnostics: [],
        data: {
          status: "authorization_required",
          challenge: {
            deviceCode: "dc_bad_001",
            verificationUri: "https://jimeng.jianying.com/device",
            verificationUriComplete: "https://evil.example/phish?code=CODE-1",
          },
        },
      }),
    });
    const badLogin = await badPlatform.startLogin();
    expect(badLogin).toMatchObject({
      ok: false,
      status: "failed",
      code: "dreamina-login-challenge-invalid",
    });
  });
});

describe("U-210: 5 no-arg POST body guards, Q2=Option 2 readonly create exception, & large upload semaphore", () => {
  it("rejects non-JSON / extra-key bodies on all 5 no-arg POST routes while accepting empty body and {}", async () => {
    const projectRoot = await makeFixture("u210-noarg");
    const settingsDir = await makeTempDir("u210-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    await settings.load();
    await settings.save({ writeMode: "direct" });

    const token = "u210-token";
    const svc = await startDesktopService({ port: 0, token, settings });
    services.push(svc);
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const openRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/open`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(openRes.status).toBe(200);
    expect(((await openRes.json()) as { ok: boolean }).ok).toBe(true);

    const noArgRoutes = [
      "/api/system/resume",
      "/api/project/auto-health-check",
      "/api/tasks/nonexistent-task/redownload",
      "/api/tasks/nonexistent-task/recheck-remote",
      "/api/tasks/nonexistent-task/cancel",
    ];

    for (const route of noArgRoutes) {
      const badJson = await fetch(`http://127.0.0.1:${svc.port}${route}`, {
        method: "POST",
        headers: authHeaders,
        body: "{not-valid-json",
      });
      expect(badJson.status, `${route} bad JSON`).toBe(400);
      expect(((await badJson.json()) as { error?: { code?: string } }).error?.code).toBe("invalid-input");

      const extraKey = await fetch(`http://127.0.0.1:${svc.port}${route}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ extra: 1 }),
      });
      expect(extraKey.status, `${route} extra key`).toBe(400);
      expect(((await extraKey.json()) as { error?: { code?: string } }).error?.code).toBe("invalid-input");

      const emptyBody = await fetch(`http://127.0.0.1:${svc.port}${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(emptyBody.status, `${route} empty body`).toBe(200);

      const emptyObj = await fetch(`http://127.0.0.1:${svc.port}${route}`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(emptyObj.status, `${route} {}`).toBe(200);
    }
  });

  it("Q2 Option 2: explicitly allows POST /api/project/create in readonly mode for an empty folder while keeping subsequent writes blocked", async () => {
    const settingsDir = await makeTempDir("u210-ro-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    await settings.load();
    await settings.save({ writeMode: "readonly" });

    const token = "u210-ro-token";
    const svc = await startDesktopService({ port: 0, token, settings });
    services.push(svc);
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const emptyParent = await makeTempDir("u210-ro-create-");
    const newProjectDir = path.join(emptyParent, "readonly-created-project");
    await mkdir(newProjectDir, { recursive: true });

    const createRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/create`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: newProjectDir }),
    });
    expect(createRes.status).toBe(200);
    const createdJson = (await createRes.json()) as { ok: boolean };
    expect(createdJson.ok).toBe(true);
    expect(existsSync(path.join(newProjectDir, "project.config.yaml"))).toBe(true);

    // Subsequent project mutations must still be blocked by readonly mode
    const mutateRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/planning/research-toggle`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    expect(mutateRes.status).toBe(200);
    const mutateJson = (await mutateRes.json()) as { ok: boolean; error?: { code?: string } };
    expect(mutateJson.ok).toBe(false);
    expect(mutateJson.error?.code).toBe("write-mode-readonly");
  });

  it("enforces MAX_CONCURRENT_LARGE_UPLOADS = 2 returning HTTP 429 upload-busy on 3rd concurrent upload and releases slots cleanly", async () => {
    expect(MAX_CONCURRENT_LARGE_UPLOADS).toBe(2);
    expect(getActiveLargeUploadCount()).toBe(0);

    // 1. Direct semaphore contract test
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });

    const r1 = createStreamingMockRequest("POST", "/api/sequence/audio/import");
    const r2 = createStreamingMockRequest("POST", "/api/sequence/audio/import");
    const r3 = createStreamingMockRequest("POST", "/api/sequence/audio/import");
    const m1 = createMockResponse();
    const m2 = createMockResponse();
    const m3 = createMockResponse();

    const p1 = withLargeUploadSlot(r1.req, m1.res, async () => {
      await gate1;
      return "slot-1";
    });
    const p2 = withLargeUploadSlot(r2.req, m2.res, async () => {
      await gate2;
      return "slot-2";
    });
    expect(getActiveLargeUploadCount()).toBe(2);

    const third = await withLargeUploadSlot(r3.req, m3.res, async () => "should-not-run");
    expect(third).toEqual({ acquired: false });
    expect(m3.status()).toBe(429);
    expect(m3.json<{ ok: boolean; error: { code: string; message: string } }>()).toEqual({
      ok: false,
      error: {
        code: "upload-busy",
        message: "当前已有多个大文件正在上传处理，请稍后再试。",
      },
    });

    release1();
    expect(await p1).toEqual({ acquired: true, value: "slot-1" });
    expect(getActiveLargeUploadCount()).toBe(1);

    const r4 = createStreamingMockRequest("POST", "/api/sequence/audio/import");
    const m4 = createMockResponse();
    const fourth = await withLargeUploadSlot(r4.req, m4.res, async () => "slot-4");
    expect(fourth).toEqual({ acquired: true, value: "slot-4" });

    release2();
    expect(await p2).toEqual({ acquired: true, value: "slot-2" });
    expect(getActiveLargeUploadCount()).toBe(0);

    // 2. Live HTTP end-to-end concurrency cap on /api/project/references/import
    const projectRoot = await makeFixture("u210-upload-cap");
    const settingsDir = await makeTempDir("u210-cap-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    await settings.load();
    await settings.save({ writeMode: "direct" });
    const token = "u210-cap-token";
    const svc = await startDesktopService({ port: 0, token, settings });
    services.push(svc);

    const openRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(openRes.status).toBe(200);

    const openSlowUpload = (): { finish: () => void; response: Promise<{ status: number; body: string }> } => {
      const req = httpRequest({
        hostname: "127.0.0.1",
        port: svc.port,
        path: "/api/project/references/import",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
      });
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        req.on("error", reject);
        req.on("response", (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        });
      });
      // Send opening brace so server enters readParsedJsonBody inside withLargeUploadSlot
      req.write("{");
      return {
        finish: () => {
          req.end("}");
        },
        response,
      };
    };

    const u1 = openSlowUpload();
    const u2 = openSlowUpload();
    // Wait until both slow uploads have entered withLargeUploadSlot
    const deadline = Date.now() + 3_000;
    while (getActiveLargeUploadCount() < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(getActiveLargeUploadCount()).toBe(2);

    const thirdHttp = await fetch(`http://127.0.0.1:${svc.port}/api/project/references/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fileName: "third.png", bytesBase64: buildValidPng().toString("base64") }),
    });
    expect(thirdHttp.status).toBe(429);
    const thirdJson = (await thirdHttp.json()) as { ok: boolean; error?: { code?: string; message?: string } };
    expect(thirdJson.ok).toBe(false);
    expect(thirdJson.error?.code).toBe("upload-busy");

    u1.finish();
    u2.finish();
    await Promise.all([u1.response, u2.response]);
    expect(getActiveLargeUploadCount()).toBe(0);

    // Subsequent upload succeeds after slots drain
    const afterDrain = await fetch(`http://127.0.0.1:${svc.port}/api/project/references/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fileName: "fourth.png", bytesBase64: buildValidPng().toString("base64") }),
    });
    expect(afterDrain.status).toBe(200);
    expect(((await afterDrain.json()) as { ok: boolean }).ok).toBe(true);
    expect(getActiveLargeUploadCount()).toBe(0);
  });
});

describe("U-211: library.ts missing same-hash re-import metadata preservation & draft unified fields", () => {
  it("preserves rich manual metadata when re-importing identical bytes after physical file deletion and applies explicit overrides cleanly", async () => {
    const projectRoot = await makeTempDir("u211-reimport-");
    const pngBuf = buildValidPng(16, 16, [220, 60, 80, 255]);
    const b64 = pngBuf.toString("base64");

    const first = await importReferenceAsset(projectRoot, {
      bytesBase64: b64,
      fileName: "linqing_ref.png",
      origin: "freeform_gen",
      title: "林青三视图定妆",
      sourceNote: "导演手工精修版",
      sourcePlatform: "dreamina",
      sourceModel: "seedream_5.5",
      sourcePrompt: "雨夜灯笼下的林青三视图",
      sourceUrl: "https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001",
      tags: ["主角", "三视图"],
      batchNote: "第一轮定妆",
      intent: "character",
      characterSubtype: "face_only",
      strength: "strict",
      realisticFaceNotice: true,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.item.origin).toBe("freeform_gen");
    expect(first.item.relativePath.startsWith("assets/library/drafts/")).toBe(true);

    // Delete physical file on disk to simulate missing-file re-import recovery
    await rm(path.join(projectRoot, first.item.relativePath));

    // Re-import identical bytes with NO metadata overrides
    const recovered = await importReferenceAsset(projectRoot, {
      bytesBase64: b64,
      fileName: "linqing_recovered.png",
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.deduplicated).toBe(false);
    expect(recovered.item.id).toBe(first.item.id);
    expect(recovered.item.createdAt).toBe(first.item.createdAt);
    expect(recovered.item.origin).toBe("freeform_gen");
    expect(recovered.item.relativePath.startsWith("assets/library/drafts/")).toBe(true);
    expect(recovered.item.title).toBe("林青三视图定妆");
    expect(recovered.item.sourceNote).toBe("导演手工精修版");
    expect(recovered.item.sourcePlatform).toBe("dreamina");
    expect(recovered.item.sourceModel).toBe("seedream_5.5");
    expect(recovered.item.sourcePrompt).toBe("雨夜灯笼下的林青三视图");
    expect(recovered.item.sourceUrl).toBe("https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001");
    expect(recovered.item.tags).toEqual(["主角", "三视图"]);
    expect(recovered.item.batchNote).toBe("第一轮定妆");
    expect(recovered.item.intent).toBe("character");
    expect(recovered.item.characterSubtype).toBe("face_only");
    expect(recovered.item.strength).toBe("strict");
    expect(recovered.item.realisticFaceNotice).toBe(true);

    // Delete again and re-import WITH explicit title + non-character intent override
    await rm(path.join(projectRoot, recovered.item.relativePath));
    const overridden = await importReferenceAsset(projectRoot, {
      bytesBase64: b64,
      fileName: "linqing_override.png",
      title: "更新后的标题",
      intent: "scene_mood",
    });
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    expect(overridden.item.id).toBe(first.item.id);
    expect(overridden.item.createdAt).toBe(first.item.createdAt);
    expect(overridden.item.title).toBe("更新后的标题");
    expect(overridden.item.intent).toBe("scene_mood");
    expect(overridden.item.characterSubtype).toBeUndefined();
    expect(overridden.item.sourceNote).toBe("导演手工精修版");
    expect(overridden.item.tags).toEqual(["主角", "三视图"]);
    expect(overridden.item.strength).toBe("strict");
    expect(overridden.item.realisticFaceNotice).toBe(true);
  });

  it("registerExistingDraftInLibrary writes unified kind/mimeType/sizeBytes fields to disk in both initial and update branches", async () => {
    const projectRoot = await makeTempDir("u211-draft-");
    const draftRel = "assets/library/drafts/draft-u211.png";
    const draftAbs = path.join(projectRoot, draftRel);
    await mkdir(path.dirname(draftAbs), { recursive: true });
    const pngBuf = buildValidPng(12, 12, [40, 180, 90, 255]);
    await writeFile(draftAbs, pngBuf);

    // 1. Initial registration branch
    const first = await registerExistingDraftInLibrary(projectRoot, { relativePath: draftRel });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const refsJsonPath = path.join(projectRoot, ".cranefilm", "references.json");
    const rawIndex1 = JSON.parse(await readFile(refsJsonPath, "utf8")) as {
      items: Array<Record<string, unknown>>;
    };
    expect(rawIndex1.items).toHaveLength(1);
    expect(rawIndex1.items[0]).toMatchObject({
      relativePath: draftRel,
      kind: "image",
      mediaKind: "image",
      mime: "image/png",
      mimeType: "image/png",
      bytes: pngBuf.length,
      sizeBytes: pngBuf.length,
    });

    // 2. Simulate legacy record lacking unified fields, then re-register same path (existingByPath branch)
    delete rawIndex1.items[0]!.kind;
    delete rawIndex1.items[0]!.mimeType;
    delete rawIndex1.items[0]!.sizeBytes;
    await writeFile(refsJsonPath, `${JSON.stringify(rawIndex1, null, 2)}\n`, "utf8");

    const second = await registerExistingDraftInLibrary(projectRoot, { relativePath: draftRel });
    expect(second.ok).toBe(true);
    expect(second.ok && second.deduplicated).toBe(true);
    const rawIndex2 = JSON.parse(await readFile(refsJsonPath, "utf8")) as {
      items: Array<Record<string, unknown>>;
    };
    expect(rawIndex2.items).toHaveLength(1);
    expect(rawIndex2.items[0]).toMatchObject({
      relativePath: draftRel,
      kind: "image",
      mediaKind: "image",
      mime: "image/png",
      mimeType: "image/png",
      bytes: pngBuf.length,
      sizeBytes: pngBuf.length,
    });
  });
});
