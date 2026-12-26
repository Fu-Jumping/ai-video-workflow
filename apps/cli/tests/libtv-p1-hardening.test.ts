import { Command } from "commander";
import fs from "fs-extra";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { LibTvApiClient, LibTvApiError } from "../src/lib/libtv/api.js";
import { applyPlan, pullLibTvTargets, redownloadLibTvOutputs } from "../src/lib/libtv/apply.js";
import {
  libTvAuthHeaders,
  readLibTvCredentials,
  writeLibTvCredentials
} from "../src/lib/libtv/credentials.js";
import { LibTvGenerationError, runNodeGeneration } from "../src/lib/libtv/execution.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import { orderContractPath, writeOrderContracts } from "../src/lib/libtv/order.js";
import {
  readBinding,
  readState,
  writeBinding,
  writeState
} from "../src/lib/libtv/project-binding.js";
import { approveImageNode, recordReview, runRefine } from "../src/lib/libtv/refine.js";
import { registerLibTvCommands } from "../src/lib/libtv/register.js";
import type { LibTvNodeDetail } from "../src/lib/libtv/types.js";

const tempRoots: string[] = [];
const runningServers: http.Server[] = [];
const envBackup: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in envBackup)) {
    envBackup[key] = process.env[key];
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
    delete envBackup[key];
  }
  await Promise.all(
    runningServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        })
    )
  );
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; port: number; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  runningServers.push(server);
  return { baseUrl: `http://127.0.0.1:${port}`, port, server };
}

async function seedTwoShotLibTvProject(projectUuid = "mock-project"): Promise<string> {
  const projectRoot = await makeTempDir("cranefilm-libtv-p1-");
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "pack: official-ai-video",
      "ide: codex",
      "platforms:",
      "  image:",
      "    default: gpt-image-2",
      "  video:",
      "    default: seedance",
      "libtv:",
      "  image_model: mj-v8.2",
      "  video_model: star-video2",
      "  concurrency: 2",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "content:",
      "  format_version: 1"
    ].join("\n"),
    "utf8"
  );
  await writeBinding(projectRoot, { projectUuid });
  await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001：测试\n", "utf8");
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
    "# 镜头组-001：测试\n",
    "utf8"
  );
  for (const [shotNo, desc] of [
    ["001", "晨雾中人物推门而出"],
    ["002", "石阶上回眸远望"]
  ] as const) {
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNo}`);
    await fs.outputFile(
      path.join(shotDir, `00_镜头-${shotNo}.md`),
      `# 镜头-${shotNo}\n\n- 观看顺序：${Number(shotNo)}\n- 目标时长：10 秒\n`,
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        `- **画面与动作**：${desc}`,
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        `- 关键时刻：${desc}`,
        "",
        "```text",
        `中文关键帧提示词：${desc}`,
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        `镜头1：中景，${desc}。无配乐、无字幕。`,
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
  }
  return projectRoot;
}

const mockOkFetch = async () => ({
  ok: true,
  status: 200,
  statusText: "OK",
  arrayBuffer: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer
});

describe("U-046: libtv approve clears refine reviewDecision & enforces state/binding guards", () => {
  test("review(refine) -> refine -> approve unblocks video generation cleanly", async () => {
    const projectRoot = await seedTwoShotLibTvProject("mock-project");
    const backend = new MockLibTvBackend();

    const kfRes = await applyPlan(projectRoot, backend, {
      only: ["keyframes"],
      targets: ["shot-001"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000,
      fetchImpl: mockOkFetch
    });
    expect(kfRes.summary.keyframes.generated).toBe(1);

    await recordReview(projectRoot, "group-001/shot-001/keyframe-01", {
      decision: "refine",
      feedback: "调整袖口光影"
    });
    const refined = await runRefine(projectRoot, backend, "group-001/shot-001/keyframe-01", {
      allowGeneration: true,
      base: "first",
      instruction: "调整袖口光影",
      pollIntervalMs: 1,
      timeoutMs: 5000,
      fetchImpl: mockOkFetch
    });
    expect(refined.refineNodeId).toBeTruthy();

    // Approve via refine helper / CLI contract: clears reviewDecision="refine" -> "direct".
    const approved = await approveImageNode(projectRoot, "group-001/shot-001/keyframe-01");
    expect(approved.target.kind).toBe("keyframe");
    if (approved.target.kind === "keyframe") {
      expect(approved.target.item.status).toBe("final_approved");
      expect(approved.target.item.finalNodeId).toBe(refined.refineNodeId);
      expect(approved.target.item.reviewDecision).toBe("direct");
    }

    // Video generation for shot-001 is no longer deadlocked!
    const vidRes = await applyPlan(projectRoot, backend, {
      only: ["videos"],
      targets: ["shot-001"],
      allowGeneration: true,
      pollIntervalMs: 1,
      timeoutMs: 5000,
      fetchImpl: mockOkFetch
    });
    expect(vidRes.summary.videos.generated).toBe(1);
    expect(vidRes.summary.videos.skipped).toBe(0);
  });

  test("rejects approving failed/unknown/generating/queued keyframes and binding mismatch", async () => {
    const projectRoot = await makeTempDir("cranefilm-u046-guards-");
    await writeBinding(projectRoot, { projectUuid: "proj-A" });

    for (const badStatus of ["failed", "unknown", "generating", "queued"]) {
      await writeState(projectRoot, {
        version: 1,
        projectUuid: "proj-A",
        anchors: [],
        keyframes: [
          {
            groupId: "group-001",
            shotId: "shot-001",
            keyframeId: "keyframe-01",
            sourcePath: "x.md",
            prompt: "p",
            referenceTokens: [],
            nodeId: "kf-1",
            status: badStatus
          }
        ],
        videos: [],
        updatedAt: new Date().toISOString()
      });
      await expect(approveImageNode(projectRoot, "group-001/shot-001/keyframe-01")).rejects.toThrow(CliUserError);
      const after = await readState(projectRoot);
      expect(after?.keyframes[0]?.status).toBe(badStatus);
      expect(after?.keyframes[0]?.finalNodeId).toBeUndefined();
    }

    // Binding mismatch rejected even if status is generated.
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "proj-B",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "x.md",
          prompt: "p",
          referenceTokens: [],
          nodeId: "kf-1",
          status: "pending-approval"
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });
    await expect(approveImageNode(projectRoot, "group-001/shot-001/keyframe-01")).rejects.toThrow(/不一致/);
  });
});

describe("U-047: libtv login web callback CSRF nonce, Host check, method, blank token & single-use", () => {
  test("enforces random nonce path, GET-only, strict Host, non-blank token, security headers & single consume", async () => {
    const configDir = await makeTempDir("cranefilm-u047-creds-");
    setEnv("LIBTV_CONFIG_DIR", configDir);
    setEnv("LIBTV_TOKEN", undefined);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    let loginUrl = "";
    errorSpy.mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(" ");
      const match = text.match(/https:\/\/www\.liblib\.tv[^\s]+/u);
      if (match) loginUrl = match[0];
    });

    const program = new Command();
    program.exitOverride();
    registerLibTvCommands(program);
    const parsePromise = program.parseAsync(["node", "cli", "libtv", "login", "web", "--timeout", "10"]);

    for (let i = 0; i < 60 && !loginUrl; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(loginUrl).toContain("callback_url=");
    const callbackUrl = new URL(new URL(loginUrl).searchParams.get("callback_url")!);
    expect(callbackUrl.pathname).toMatch(/^\/callback\/[0-9a-f]{32}$/u);

    const rawRequest = (opts: {
      method?: string;
      path: string;
      hostHeader?: string;
    }): Promise<{ status: number; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(callbackUrl.port),
            path: opts.path,
            method: opts.method ?? "GET",
            headers: opts.hostHeader ? { host: opts.hostHeader } : undefined
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
          }
        );
        req.on("error", reject);
        req.end();
      });

    // 1. Fixed /callback path without nonce -> 404
    const noNonce = await rawRequest({ path: "/callback?token=mock-tok" });
    expect(noNonce.status).toBe(404);
    expect(noNonce.headers["cache-control"]).toBe("no-store");
    expect(noNonce.headers["referrer-policy"]).toBe("no-referrer");

    // 2. Wrong nonce -> 404
    const wrongNonce = await rawRequest({ path: `/callback/${"0".repeat(32)}?token=mock-tok` });
    expect(wrongNonce.status).toBe(404);

    // 3. DNS rebinding spoofed Host -> 403
    const badHost = await rawRequest({
      path: `${callbackUrl.pathname}?token=mock-tok`,
      hostHeader: `evil.example:${callbackUrl.port}`
    });
    expect(badHost.status).toBe(403);

    // 4. Non-GET method -> 405
    const postReq = await rawRequest({
      method: "POST",
      path: `${callbackUrl.pathname}?token=mock-tok`
    });
    expect(postReq.status).toBe(405);

    // 5. Whitespace-only token -> 400 (credentials not written)
    const blankTok = await rawRequest({ path: `${callbackUrl.pathname}?token=%20%20` });
    expect(blankTok.status).toBe(400);
    expect(await fs.pathExists(path.join(configDir, "credentials.json"))).toBe(false);

    // 6. Valid GET callback writes credentials once with security headers
    const valid = await rawRequest({ path: `${callbackUrl.pathname}?token=valid-login-tok-1` });
    expect(valid.status).toBe(200);
    expect(valid.headers["cache-control"]).toBe("no-store");
    expect(valid.headers["referrer-policy"]).toBe("no-referrer");
    await parsePromise;

    const saved = await readLibTvCredentials();
    expect(saved?.usertoken).toBe("valid-login-tok-1");
  });
});

describe("U-048: LIBTV_TOKEN cross-account isolation & account use activeAccountId persistence", () => {
  test("LIBTV_TOKEN never leaks file activeAccountId/useruuid into auth headers; LIBTV_ACCOUNT_ID overrides cleanly", async () => {
    const configDir = await makeTempDir("cranefilm-u048-env-");
    setEnv("LIBTV_CONFIG_DIR", configDir);
    await fs.writeJson(path.join(configDir, "credentials.json"), {
      usertoken: "file-tok-old",
      useruuid: "old-uuid-12345678",
      webid: "old-webid",
      activeAccountId: 777
    });

    setEnv("LIBTV_TOKEN", "env-tok-new");
    setEnv("LIBTV_ACCOUNT_ID", undefined);
    const creds = await readLibTvCredentials();
    expect(creds).toEqual({ usertoken: "env-tok-new", useruuid: "", webid: "" });
    const headers = libTvAuthHeaders(creds!);
    expect(headers.token).toBe("env-tok-new");
    expect(headers["x-account-id"]).toBeUndefined();

    setEnv("LIBTV_ACCOUNT_ID", "42");
    const credsWithAcct = await readLibTvCredentials();
    expect(credsWithAcct?.activeAccountId).toBe(42);
    expect(libTvAuthHeaders(credsWithAcct!)["x-account-id"]).toBe("42");

    setEnv("LIBTV_ACCOUNT_ID", "not-a-number");
    await expect(readLibTvCredentials()).rejects.toThrow(CliUserError);
  });

  test("libtv account use persists activeAccountId to credentials.json (and --mock does not)", async () => {
    const configDir = await makeTempDir("cranefilm-u048-acct-");
    setEnv("LIBTV_CONFIG_DIR", configDir);
    setEnv("LIBTV_TOKEN", undefined);
    setEnv("LIBTV_ACCOUNT_ID", undefined);
    setEnv("LIBTV_ALLOW_INSECURE_LOCAL_HTTP", "1");
    await writeLibTvCredentials("file-tok-1", { useruuid: "u-acct-1", activeAccountId: 101 });

    const { baseUrl } = await startLocalServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/api/www/account/activate")) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              accounts: [
                { accountId: 101, accountName: "Personal", isActive: false },
                { accountId: 202, accountName: "Studio", isActive: true }
              ]
            }
          })
        );
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    });
    setEnv("LIBTV_API_BASE_URL", baseUrl);
    setEnv("LIBTV_CANVAS_API_BASE_URL", baseUrl);

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Mock account use must NOT touch credentials.json
    const mockProg = new Command();
    mockProg.exitOverride();
    registerLibTvCommands(mockProg);
    await mockProg.parseAsync(["node", "cli", "libtv", "--mock", "account", "use", "999"]);
    expect((await readLibTvCredentials())?.activeAccountId).toBe(101);

    // Real account use persists activeAccountId=202
    const realProg = new Command();
    realProg.exitOverride();
    registerLibTvCommands(realProg);
    await realProg.parseAsync(["node", "cli", "libtv", "account", "use", "202"]);
    const updated = await readLibTvCredentials();
    expect(updated?.activeAccountId).toBe(202);
    expect(updated?.usertoken).toBe("file-tok-1");
    expect(libTvAuthHeaders(updated!)["x-account-id"]).toBe("202");
  });
});

describe("U-049 & U-044: Cross-process state locking, concurrent dedup, atomic order.ts & symlink guards", () => {
  test("concurrent applyPlan on different shots preserves both without lost updates", async () => {
    const projectRoot = await seedTwoShotLibTvProject("mock-project");
    const backend = new MockLibTvBackend();
    const origCreateGen = backend.createGeneration.bind(backend);
    vi.spyOn(backend, "createGeneration").mockImplementation(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, input.prompt.includes("推门") ? 40 : 15));
      return origCreateGen(input);
    });

    const [res1, res2] = await Promise.all([
      applyPlan(projectRoot, backend, {
        only: ["keyframes"],
        targets: ["shot-001"],
        allowGeneration: true,
        pollIntervalMs: 1,
        timeoutMs: 5000,
        fetchImpl: mockOkFetch
      }),
      applyPlan(projectRoot, backend, {
        only: ["keyframes"],
        targets: ["shot-002"],
        allowGeneration: true,
        pollIntervalMs: 1,
        timeoutMs: 5000,
        fetchImpl: mockOkFetch
      })
    ]);

    expect(res1.summary.keyframes.generated).toBe(1);
    expect(res2.summary.keyframes.generated).toBe(1);
    const finalState = await readState(projectRoot, { strict: true });
    expect(finalState?.keyframes.map((k) => k.shotId).sort()).toEqual(["shot-001", "shot-002"]);
    expect(finalState?.keyframes.every((k) => k.status === "pending-approval")).toBe(true);
  });

  test("concurrent applyPlan on the SAME target prevents duplicate createGeneration submission", async () => {
    const projectRoot = await seedTwoShotLibTvProject("mock-project");
    const backend = new MockLibTvBackend();
    const node = await backend.createNode({
      projectUuid: "mock-project",
      name: "group-001 shot-001 keyframe-01",
      type: "image",
      prompt: "p",
      params: { model: "mj-v8.2" },
      groupNodeKey: "group-001",
      run: false
    });
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "中文关键帧提示词：晨雾中人物推门而出",
          referenceTokens: [],
          modelKey: "mj-v8.2",
          nodeId: node.nodeKey,
          status: "queued",
          attempts: 0
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });

    const origCreateGen = backend.createGeneration.bind(backend);
    let genCalls = 0;
    vi.spyOn(backend, "createGeneration").mockImplementation(async (input) => {
      genCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return origCreateGen(input);
    });

    const [a, b] = await Promise.all([
      applyPlan(projectRoot, backend, {
        only: ["keyframes"],
        targets: ["shot-001"],
        allowGeneration: true,
        pollIntervalMs: 1,
        timeoutMs: 5000,
        fetchImpl: mockOkFetch
      }),
      applyPlan(projectRoot, backend, {
        only: ["keyframes"],
        targets: ["shot-001"],
        allowGeneration: true,
        pollIntervalMs: 1,
        timeoutMs: 5000,
        fetchImpl: mockOkFetch
      })
    ]);

    expect(genCalls).toBe(1);
    expect(a.summary.keyframes.generated + b.summary.keyframes.generated).toBe(1);
    expect(a.summary.keyframes.failed + b.summary.keyframes.failed).toBe(0);
    const finalState = await readState(projectRoot, { strict: true });
    expect(finalState?.keyframes[0]?.status).toBe("pending-approval");
  });

  test("writeOrderContracts writes atomically without temp leftovers, and readBinding/readState reject symlinks (U-044)", async () => {
    const projectRoot = await seedTwoShotLibTvProject("mock-project");
    const backend = new MockLibTvBackend();
    const contractFile = await writeOrderContracts(projectRoot, backend);
    expect(contractFile).toBe(orderContractPath(projectRoot));
    const entries = await fs.readdir(path.dirname(contractFile));
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // U-044: symlinked .libtv/state.json and .libtv/project.json must be rejected on read
    const symProject = await makeTempDir("cranefilm-u044-sym-");
    const outsideDir = await makeTempDir("cranefilm-u044-out-");
    const outsideFile = path.join(outsideDir, "secret.json");
    await fs.writeJson(outsideFile, { projectUuid: "evil", version: 1, anchors: [], keyframes: [], videos: [], updatedAt: "" });
    await fs.ensureDir(path.join(symProject, ".libtv"));
    const linkState = path.join(symProject, ".libtv", "state.json");
    const linkBinding = path.join(symProject, ".libtv", "project.json");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, linkState);
      await fs.symlink(outsideFile, linkBinding);
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode, file symlinks may fail with EPERM; test directory junction instead.
      await fs.remove(path.join(symProject, ".libtv"));
      await fs.symlink(outsideDir, path.join(symProject, ".libtv"), "junction");
      symlinkCreated = true;
    }
    if (symlinkCreated) {
      await expect(readState(symProject)).rejects.toThrow(CliUserError);
      await expect(readBinding(symProject)).rejects.toThrow(CliUserError);
    }
  });
});

describe("U-050: --mock mode complete isolation (zero credential writes & zero real network calls)", () => {
  test("libtv --mock login web, login phone, and logout never touch credentials.json", async () => {
    const configDir = await makeTempDir("cranefilm-u050-creds-");
    setEnv("LIBTV_CONFIG_DIR", configDir);
    setEnv("LIBTV_TOKEN", undefined);
    const credsPath = await writeLibTvCredentials("real-user-tok", { useruuid: "u-real" });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    for (const argv of [
      ["node", "cli", "libtv", "--mock", "login", "web"],
      ["node", "cli", "libtv", "--mock", "login", "phone", "-p", "13800138000", "-c", "123456"],
      ["node", "cli", "libtv", "--mock", "logout"]
    ]) {
      process.exitCode = undefined;
      const prog = new Command();
      prog.exitOverride();
      registerLibTvCommands(prog);
      await prog.parseAsync(argv);
      expect(process.exitCode).toBeUndefined();
    }

    expect(await fs.pathExists(credsPath)).toBe(true);
    const preserved = await readLibTvCredentials();
    expect(preserved?.usertoken).toBe("real-user-tok");
  });

  test("libtv --mock download, redownload, and pull never invoke globalThis.fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. --mock download
    const outDir = await makeTempDir("cranefilm-u050-dl-");
    const getNodeSpy = vi.spyOn(MockLibTvBackend.prototype, "getNode").mockResolvedValueOnce({
      nodeKey: "mock-n1",
      nodeType: "image",
      name: "mock-img",
      data: { url: ["https://cdn.example.invalid/mock-frame.png"] }
    });
    const dlProg = new Command();
    dlProg.exitOverride();
    registerLibTvCommands(dlProg);
    await dlProg.parseAsync(["node", "cli", "libtv", "--mock", "download", "-p", "mock-project", "-n", "mock-n1", "-o", outDir]);
    getNodeSpy.mockRestore();
    expect(process.exitCode).toBeUndefined();
    expect(await fs.pathExists(path.join(outDir, "mock-img.png"))).toBe(true);

    // 2. --mock redownload & --mock pull
    const projectRoot = await seedTwoShotLibTvProject("mock-project");
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p",
          referenceTokens: [],
          nodeId: "kf-1",
          status: "pending-approval",
          taskId: "t-kf-1",
          cdnUrl: "https://cdn.example.invalid/kf-01.png"
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    });

    const rdProg = new Command();
    rdProg.exitOverride();
    registerLibTvCommands(rdProg);
    await rdProg.parseAsync(["node", "cli", "libtv", "--mock", "redownload", "--project", projectRoot]);
    expect(process.exitCode).toBeUndefined();
    const afterRedownload = await readState(projectRoot);
    expect(afterRedownload?.keyframes[0]?.localOutput).toBeTruthy();

    // Remove downloaded file and verify --mock pull re-creates it offline too
    await fs.remove(afterRedownload!.keyframes[0]!.localOutput!);
    const pullProg = new Command();
    pullProg.exitOverride();
    registerLibTvCommands(pullProg);
    await pullProg.parseAsync(["node", "cli", "libtv", "--mock", "pull", "--project", projectRoot, "--target", "shot-001"]);
    expect(process.exitCode).toBeUndefined();

    // Direct helper smoke check (no real network)
    const directRd = await redownloadLibTvOutputs(projectRoot, { fetchImpl: mockOkFetch });
    expect(directRd.generationCalls).toBe(0);
    const directPull = await pullLibTvTargets(projectRoot, { fetchImpl: mockOkFetch });
    expect(directPull.generationCalls).toBe(0);

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("U-052: LibTvApiClient bounded read, non-JSON reject, redaction, idempotent retry, shape guards & poll tolerance", () => {
  test("rejects 2xx HTML/non-JSON body, enforces maxResponseBytes, and redacts/truncates error details", async () => {
    const secretVal = "mock-session-val-987654";
    const { baseUrl } = await startLocalServer((req, res) => {
      if (req.url?.includes("/api/www/account/list")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Gateway Security Challenge</body></html>");
        return;
      }
      if (req.url?.includes("/api/canvas/project/detail")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { padding: "x".repeat(1024) } }));
        return;
      }
      if (req.url?.includes("/api/canvas/project/create")) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`upstream failed token=${secretVal} Bearer another-secret-val ${"z".repeat(600)}`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = new LibTvApiClient({
      accountBaseUrl: baseUrl,
      canvasBaseUrl: baseUrl,
      allowInsecureLocalHttp: true,
      maxResponseBytes: 256,
      credentials: { usertoken: secretVal, useruuid: "", webid: "" }
    });

    // 1. 200 HTML -> LibTvApiError (libtv-invalid-json), never silently passes through
    await expect(client.listAccounts()).rejects.toMatchObject({
      code: "libtv-invalid-json"
    });

    // 2. Response > maxResponseBytes -> LibTvApiError (libtv-response-too-large)
    await expect(client.getProjectDetail("proj-1")).rejects.toMatchObject({
      code: "libtv-response-too-large"
    });

    // 3. 500 echoing secrets + huge text -> redacted & truncated (using default response byte cap)
    const redactionClient = new LibTvApiClient({
      accountBaseUrl: baseUrl,
      canvasBaseUrl: baseUrl,
      allowInsecureLocalHttp: true,
      credentials: { usertoken: secretVal, useruuid: "", webid: "" }
    });
    const err = await redactionClient.createProject({ name: "demo" }).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(err).toBeInstanceOf(LibTvApiError);
    const msg = (err as Error).message;
    expect(msg).not.toContain(secretVal);
    expect(msg).not.toContain("another-secret-val");
    expect(msg).toContain("[REDACTED]");
    expect(msg.length).toBeLessThan(400);
  });

  test("retries transient 429/503 ONLY on GET & getGenerationProgress; NEVER retries createGeneration", async () => {
    let accountHits = 0;
    let progressHits = 0;
    let createGenHits = 0;
    const { baseUrl } = await startLocalServer((req, res) => {
      if (req.url?.includes("/api/www/account/list")) {
        accountHits += 1;
        if (accountHits < 2) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ msg: "rate limited" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 1, accountName: "A", isActive: true }] } }));
        return;
      }
      if (req.url?.includes("/api/task/generation/progress")) {
        progressHits += 1;
        if (progressHits < 2) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ msg: "temporary unavailable" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: "t-1", status: 2, progressPercent: 100 }] } }));
        return;
      }
      if (req.url?.includes("/api/task/generation/create")) {
        createGenHits += 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ msg: "gateway busy" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = new LibTvApiClient({
      accountBaseUrl: baseUrl,
      canvasBaseUrl: baseUrl,
      allowInsecureLocalHttp: true
    });

    const accounts = await client.listAccounts();
    expect(accounts.accounts).toHaveLength(1);
    expect(accountHits).toBe(2);

    const progress = await client.getGenerationProgress({ taskIds: ["t-1"] });
    expect(progress[0]?.status).toBe(2);
    expect(progressHits).toBe(2);

    // Non-idempotent POST createGeneration MUST NOT retry!
    await expect(client.createGeneration({ projectUuid: "p1", nodeId: "n1" })).rejects.toBeInstanceOf(LibTvApiError);
    expect(createGenHits).toBe(1);
  });

  test("enforces runtime shape guards across API methods", async () => {
    const { baseUrl } = await startLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: "not-an-object" }));
    });
    const client = new LibTvApiClient({
      accountBaseUrl: baseUrl,
      canvasBaseUrl: baseUrl,
      passportBaseUrl: baseUrl,
      allowInsecureLocalHttp: true
    });

    await expect(client.listAccounts()).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
    await expect(client.activateAccount({ accountId: 1 })).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
    await expect(client.createProject({ name: "x" })).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
    await expect(client.listWorkspaces()).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
    await expect(client.createGeneration({ projectUuid: "p" })).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
    await expect(client.uploadThirdAssetCreate({})).rejects.toMatchObject({ code: "libtv-invalid-response-shape" });
  });

  test("runNodeGeneration tolerates up to 3 transient poll errors and preserves taskId on exhaustion", async () => {
    const backend = new MockLibTvBackend();
    const node: LibTvNodeDetail = await backend.createNode({
      projectUuid: "mock-project",
      name: "poll-test-node",
      type: "image",
      prompt: "test",
      params: { model: "mj-v8.2" },
      run: false
    });

    // 1. Survives 2 consecutive transient 503 poll errors and succeeds on 3rd
    let pollAttempts = 0;
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async (taskIds) => {
      pollAttempts += 1;
      if (pollAttempts <= 2) {
        throw new LibTvApiError("LibTV API 503 Service Unavailable", {
          code: "libtv-http-503",
          httpStatus: 503,
          retryable: true
        });
      }
      return [{ taskId: taskIds[0]!, status: 2, progressPercent: 100 }];
    });

    const ok = await runNodeGeneration(backend, {
      projectUuid: "mock-project",
      node,
      modelKey: "mj-v8.2",
      prompt: "test",
      taskType: "image",
      existingTaskId: "task-poll-survive",
      pollIntervalMs: 1,
      timeoutMs: 5000
    });
    expect(ok.taskId).toBe("task-poll-survive");
    expect(pollAttempts).toBe(3);

    // 2. Exceeds 3 consecutive transient errors -> fails cleanly as remote-unknown preserving taskId
    let failAttempts = 0;
    vi.spyOn(backend, "getGenerationProgress").mockImplementation(async () => {
      failAttempts += 1;
      throw new LibTvApiError("LibTV API 503 Service Unavailable", {
        code: "libtv-http-503",
        httpStatus: 503,
        retryable: true
      });
    });

    const caught = await runNodeGeneration(backend, {
      projectUuid: "mock-project",
      node,
      modelKey: "mj-v8.2",
      prompt: "test",
      taskType: "image",
      existingTaskId: "task-poll-exhaust",
      pollIntervalMs: 1,
      timeoutMs: 5000
    }).then(
      () => null,
      (error: unknown) => error
    );
    expect(caught).toBeInstanceOf(LibTvGenerationError);
    expect((caught as LibTvGenerationError).reason).toBe("remote-unknown");
    expect((caught as LibTvGenerationError).taskId).toBe("task-poll-exhaust");
    expect(failAttempts).toBe(4);
  });
});
