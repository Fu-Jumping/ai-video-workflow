import { Command } from "commander";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import {
  DEFAULT_ASPECT_RATIO,
  DEFAULT_FPS,
  DEFAULT_LIBTV_CONCURRENCY,
  DEFAULT_LIBTV_IMAGE_MODEL,
  DEFAULT_LIBTV_VIDEO_MODEL
} from "../src/lib/constants.js";
import { shortTitleFromTitle } from "../src/lib/content-tree.js";
import { LibTvApiClient } from "../src/lib/libtv/api.js";
import { readLibTvCredentials } from "../src/lib/libtv/credentials.js";
import { classifyLibTvHost, isBlockedDownloadHost, validateLibTvBaseUrl } from "../src/lib/libtv/host-safety.js";
import { assertSafeExternalCliArg, HttpLibTvBackend } from "../src/lib/libtv/http-backend.js";
import { MockLibTvBackend } from "../src/lib/libtv/mock-backend.js";
import {
  buildNormalizedParams,
  findModelByKey,
  validateModelSettings,
  validateModelSettingsForModel,
  type VideoCatalogModel
} from "../src/lib/libtv/model-catalog.js";
import {
  redactSensitiveLoginPayload,
  registerLibTvCommands,
  resolveLibTvLoginWebUrl
} from "../src/lib/libtv/register.js";
import { validateProjectConfigData } from "../src/lib/project-config.js";
import { extractReferenceAssets } from "../src/lib/reference-assets.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const packRoot = path.join(repoRoot, "packs", "official-ai-video");
const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe("U-201 (A04-18): login phone redaction & LIBTV_LOGIN_WEB_PATH origin safety", () => {
  test("resolveLibTvLoginWebUrl validates LIBTV_LOGIN_WEB_PATH against host/authority confusion while preserving LIBTV_LOGIN_WEB_URL", () => {
    expect(resolveLibTvLoginWebUrl({}).toString()).toBe("https://www.liblib.tv/zh");
    expect(resolveLibTvLoginWebUrl({ LIBTV_LOGIN_WEB_PATH: "/zh/login?from=cli" }).toString()).toBe(
      "https://www.liblib.tv/zh/login?from=cli"
    );
    expect(resolveLibTvLoginWebUrl({ LIBTV_LOGIN_WEB_URL: "https://login.example.com/auth" }).toString()).toBe(
      "https://login.example.com/auth"
    );

    const maliciousPaths = [
      "",
      "zh",
      ".evil.com/x",
      "//evil.com/x",
      "/\\evil.com/x",
      "\\evil.com/x",
      "@evil.com/x",
      ":8443/x",
      "/zh\ncalc",
      "/zh\"&calc"
    ];
    for (const badPath of maliciousPaths) {
      expect(
        () => resolveLibTvLoginWebUrl({ LIBTV_LOGIN_WEB_PATH: badPath }),
        `must reject LIBTV_LOGIN_WEB_PATH=${JSON.stringify(badPath)}`
      ).toThrow(CliUserError);
    }
  });

  test("redactSensitiveLoginPayload recursively scrubs camelCase secrets, bare JWT/Bearer/sk strings, and handles cycles", () => {
    const fakeJwt = ["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJzdWIiOiJ0ZXN0In0.", "mockSigValue1234"].join("");
    const fakeSk = ["sk-", "demo", "0123456789abcdef"].join("");
    const payload: Record<string, unknown> = {
      code: 0,
      msg: `ok Bearer ${fakeJwt}`,
      requestId: "req-u201-01",
      needCaptcha: false,
      data: {
        accessToken: "demo-access-val",
        refreshToken: "demo-refresh-val",
        sessionCookie: "sid=demo",
        "Set-Cookie": "s=demo",
        secretKey: "demo-secret",
        password: "demo-password",
        authInfo: { nested: "demo-auth" },
        note: `leak ${fakeSk} and ${fakeJwt}`,
        safeArray: ["ok", fakeJwt]
      }
    };
    payload.self = payload;

    const redacted = redactSensitiveLoginPayload(payload) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("demo-access-val");
    expect(serialized).not.toContain("demo-refresh-val");
    expect(serialized).not.toContain("sid=demo");
    expect(serialized).not.toContain("demo-secret");
    expect(serialized).not.toContain("demo-password");
    expect(serialized).not.toContain("demo-auth");
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).not.toContain(fakeSk);
    expect(redacted.requestId).toBe("req-u201-01");
    expect(redacted.needCaptcha).toBe(false);
    expect(redacted.self).toBe("[CIRCULAR]");
    expect((redacted.data as Record<string, unknown>).accessToken).toBe("[REDACTED]");
  });

  test("libtv login phone redacts unknown-schema credential payload, sets exitCode=1, and rejects whitespace-only tokens", async () => {
    const configDir = await makeTempDir("cranefilm-u201-creds-");
    setEnv("LIBTV_CONFIG_DIR", configDir);
    setEnv("LIBTV_TOKEN", undefined);

    const fakeJwt = ["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJzdWIiOiJ0ZXN0In0.", "mockSigValue1234"].join("");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. Unrecognized credential field name (`accessToken`) must be redacted and exitCode = 1.
    const spy = vi.spyOn(HttpLibTvBackend.prototype, "loginByPhoneCode").mockResolvedValueOnce({
      code: 0,
      requestId: "req-phone-1",
      data: {
        accessToken: "unrecognized-demo-token",
        sessionId: "sess-demo-99",
        detail: `wrapped ${fakeJwt}`
      }
    });

    const prog1 = new Command();
    prog1.exitOverride();
    registerLibTvCommands(prog1);
    await prog1.parseAsync(["node", "cli", "libtv", "login", "phone", "-p", "13800138000", "-c", "123456"]);

    expect(process.exitCode).toBe(1);
    const out1 = logs.join("\n");
    expect(out1).toContain("req-phone-1");
    expect(out1).toContain("[REDACTED]");
    expect(out1).not.toContain("unrecognized-demo-token");
    expect(out1).not.toContain("sess-demo-99");
    expect(out1).not.toContain(fakeJwt);
    expect(await readLibTvCredentials()).toBeNull();

    // 2. Whitespace-only token must NOT be saved.
    logs.length = 0;
    process.exitCode = undefined;
    spy.mockResolvedValueOnce({ token: "   \t  " });
    const prog2 = new Command();
    prog2.exitOverride();
    registerLibTvCommands(prog2);
    await prog2.parseAsync(["node", "cli", "libtv", "login", "phone", "-p", "13800138000", "-c", "123456"]);
    expect(process.exitCode).toBe(1);
    expect(await readLibTvCredentials()).toBeNull();

    // 3. Valid token with surrounding spaces is trimmed and saved cleanly.
    logs.length = 0;
    process.exitCode = undefined;
    spy.mockResolvedValueOnce({ data: { token: "  valid-phone-tok  " } });
    const prog3 = new Command();
    prog3.exitOverride();
    registerLibTvCommands(prog3);
    await prog3.parseAsync(["node", "cli", "libtv", "login", "phone", "-p", "13800138000", "-c", "123456"]);
    expect(process.exitCode).toBeUndefined();
    const saved = await readLibTvCredentials();
    expect(saved?.usertoken).toBe("valid-phone-tok");
  });
});

describe("U-202 (A04-19): HttpLibTvBackend & low-level CLI flag/argument boundaries", () => {
  test("HttpLibTvBackend.createGroup fails fast with CliUserError when run=true before calling batchNodes", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new LibTvApiClient({
      canvasBaseUrl: "https://api.liblib.tv",
      credentials: { usertoken: "stub-tok", useruuid: "", webid: "" },
      fetchImpl: fetchMock
    });
    const backend = new HttpLibTvBackend(client);

    await expect(
      backend.createGroup({ projectUuid: "proj-1", name: "组1", nodeKeys: ["n-1"], run: true })
    ).rejects.toMatchObject({
      name: "CliUserError",
      code: "libtv-group-run-unsupported"
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("libtv node [node] preserves coordinates on read-only query and wires --x/--y updates through backend.updateNode", async () => {
    const mockBackend = new MockLibTvBackend();
    const created = await mockBackend.createNode({
      projectUuid: "mock-project",
      name: "coord-node",
      type: "image",
      x: 42,
      y: 84
    });

    const origGetNode = MockLibTvBackend.prototype.getNode;
    const origUpdateNode = MockLibTvBackend.prototype.updateNode;
    vi.spyOn(MockLibTvBackend.prototype, "getNode").mockImplementation((p, ref) =>
      origGetNode.call(mockBackend, p, ref)
    );
    const updateSpy = vi
      .spyOn(MockLibTvBackend.prototype, "updateNode")
      .mockImplementation((input) => origUpdateNode.call(mockBackend, input));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. Read-only query `libtv --mock node coord-node` must NOT trigger updateNode or reset coords to 0.
    const progRead = new Command();
    progRead.exitOverride();
    registerLibTvCommands(progRead);
    await progRead.parseAsync(["node", "cli", "libtv", "--mock", "node", "coord-node", "-p", "mock-project"]);
    expect(process.exitCode).toBeUndefined();
    expect(updateSpy).not.toHaveBeenCalled();
    const afterRead = (await mockBackend.getProjectDetail("mock-project")).nodes.find((n) => n.id === created.nodeKey);
    expect(afterRead?.position).toEqual({ x: 42, y: 84 });

    // 2. Explicit `--x 120 --y 240` updates node position cleanly.
    const progWrite = new Command();
    progWrite.exitOverride();
    registerLibTvCommands(progWrite);
    await progWrite.parseAsync([
      "node",
      "cli",
      "libtv",
      "--mock",
      "node",
      "coord-node",
      "-p",
      "mock-project",
      "--x",
      "120",
      "--y",
      "240"
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0]?.[0]).toMatchObject({ nodeKey: created.nodeKey, x: 120, y: 240 });
    const afterWrite = (await mockBackend.getProjectDetail("mock-project")).nodes.find((n) => n.id === created.nodeKey);
    expect(afterWrite?.position).toEqual({ x: 120, y: 240 });

    // 3. HttpLibTvBackend.updateNode sends updated positionX / positionY in batchNodes payload.
    const batchPayloads: Array<Record<string, unknown>> = [];
    const fakeClient = {
      getProjectDetail: vi.fn(async () => ({
        projectUuid: "proj-http",
        nodes: [
          {
            id: "node-http-1",
            name: "n1",
            type: "image",
            position: { x: 10, y: 20 },
            data: { params: { prompt: "hello" } }
          }
        ],
        edges: []
      })),
      batchNodes: vi.fn(async (body: Record<string, unknown>) => {
        batchPayloads.push(body);
        return {};
      })
    } as unknown as LibTvApiClient;
    const httpBackend = new HttpLibTvBackend(fakeClient);
    await httpBackend.updateNode({ projectUuid: "proj-http", nodeKey: "node-http-1", x: 320, y: 640 });
    expect(batchPayloads).toHaveLength(1);
    const updatedRecords = (batchPayloads[0]?.nodes as { update?: Array<{ position?: unknown }> })?.update;
    expect(updatedRecords?.[0]?.position).toEqual({ positionX: "320", positionY: "640" });
  });

  test("libtv download -g/--group enforces group membership and disambiguates duplicate names across groups", async () => {
    const mockBackend = new MockLibTvBackend();
    const g1 = await mockBackend.createGroup({ projectUuid: "mock-project", name: "组A" });
    const g2 = await mockBackend.createGroup({ projectUuid: "mock-project", name: "组B" });
    const n1 = await mockBackend.uploadAsset({
      projectUuid: "mock-project",
      nodeName: "frame-a",
      filePath: "frame-a.png",
      kind: "image",
      groupNodeKey: g1.id
    });
    const n2 = await mockBackend.uploadAsset({
      projectUuid: "mock-project",
      nodeName: "frame-b",
      filePath: "frame-b.png",
      kind: "image",
      groupNodeKey: g2.id
    });
    const detail = await mockBackend.getProjectDetail("mock-project");
    // Give both nodes valid remote URLs and identical display names to prove group disambiguation.
    const d1 = await mockBackend.getNode("mock-project", n1.node!.nodeKey);
    const d2 = await mockBackend.getNode("mock-project", n2.node!.nodeKey);
    d1!.data = { url: ["https://cdn.example.invalid/from-group-a.png"] };
    d2!.data = { url: ["https://cdn.example.invalid/from-group-b.png"] };
    for (const s of detail.nodes) {
      if (s.id === n1.node!.nodeKey || s.id === n2.node!.nodeKey) s.name = "dup-frame";
    }
    d1!.name = "dup-frame";
    d2!.name = "dup-frame";

    const origListGroups = MockLibTvBackend.prototype.listGroups;
    const origListNodes = MockLibTvBackend.prototype.listNodes;
    const origGetNode = MockLibTvBackend.prototype.getNode;
    vi.spyOn(MockLibTvBackend.prototype, "listGroups").mockImplementation((p, pg) =>
      origListGroups.call(mockBackend, p, pg)
    );
    vi.spyOn(MockLibTvBackend.prototype, "listNodes").mockImplementation((p, g) =>
      origListNodes.call(mockBackend, p, g)
    );
    vi.spyOn(MockLibTvBackend.prototype, "getNode").mockImplementation((p, ref) =>
      origGetNode.call(mockBackend, p, ref)
    );

    const outDir = await makeTempDir("cranefilm-u202-dl-");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => logs.push(String(msg ?? "")));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. Download `dup-frame` scoped to `组B` resolves n2 (not n1).
    const progOk = new Command();
    progOk.exitOverride();
    registerLibTvCommands(progOk);
    await progOk.parseAsync([
      "node",
      "cli",
      "libtv",
      "--mock",
      "download",
      "-p",
      "mock-project",
      "-g",
      "组B",
      "-n",
      "dup-frame",
      "-o",
      outDir
    ]);
    expect(process.exitCode).toBeUndefined();
    const parsedOut = JSON.parse(logs.join("\n")) as { nodeKey: string; saved: string[] };
    expect(parsedOut.nodeKey).toBe(n2.node!.nodeKey);
    expect(parsedOut.saved).toHaveLength(1);
    expect(await fs.pathExists(parsedOut.saved[0]!)).toBe(true);

    // 2. Requesting n1's ID inside `组B` fails clearly.
    process.exitCode = undefined;
    const progWrongGroup = new Command();
    progWrongGroup.exitOverride();
    registerLibTvCommands(progWrongGroup);
    await progWrongGroup.parseAsync([
      "node",
      "cli",
      "libtv",
      "--mock",
      "download",
      "-p",
      "mock-project",
      "-g",
      "组B",
      "-n",
      n1.node!.nodeKey,
      "-o",
      outDir
    ]);
    expect(process.exitCode).toBe(1);

    // 3. Unknown group name fails clearly.
    process.exitCode = undefined;
    const progMissingGroup = new Command();
    progMissingGroup.exitOverride();
    registerLibTvCommands(progMissingGroup);
    await progMissingGroup.parseAsync([
      "node",
      "cli",
      "libtv",
      "--mock",
      "download",
      "-p",
      "mock-project",
      "-g",
      "不存在的分组",
      "-n",
      "dup-frame",
      "-o",
      outDir
    ]);
    expect(process.exitCode).toBe(1);
  });

  test("uploadAsset rejects leading-dash CLI args and warns + forwards custom baseUrl env to local binary", async () => {
    expect(() => assertSafeExternalCliArg("--help", "节点名称")).toThrow(CliUserError);
    expect(() => assertSafeExternalCliArg(" -f", "节点名称")).toThrow(CliUserError);
    expect(assertSafeExternalCliArg("normal-node", "节点名称")).toBe("normal-node");

    const tmpDir = await makeTempDir("cranefilm-u202-bin-");
    const helperScript = path.join(tmpDir, "stub-libtv.mjs");
    await fs.writeFile(
      helperScript,
      [
        "console.log(JSON.stringify({",
        "  nodeKey: 'stub-uploaded-1',",
        "  url: process.env.LIBTV_API_BASE_URL || '',",
        "  canvasUrl: process.env.LIBTV_CANVAS_API_BASE_URL || '',",
        "  argv: process.argv.slice(2)",
        "}));"
      ].join("\n"),
      "utf8"
    );
    const stubBin = path.join(tmpDir, process.platform === "win32" ? "libtv-stub.cmd" : "libtv-stub.sh");
    if (process.platform === "win32") {
      await fs.writeFile(stubBin, `@echo off\r\n"${process.execPath}" "${helperScript}" %*\r\n`, "utf8");
    } else {
      await fs.writeFile(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${helperScript}" "$@"\n`, "utf8");
      await fs.chmod(stubBin, 0o755);
    }
    setEnv("LIBTV_CLI_BINARY", stubBin);

    const backend = new HttpLibTvBackend(
      new LibTvApiClient({
        accountBaseUrl: "http://127.0.0.1:4321",
        canvasBaseUrl: "http://127.0.0.1:4322",
        allowInsecureLocalHttp: true,
        credentials: { usertoken: "stub-tok", useruuid: "", webid: "" }
      })
    );

    // Reject `-`-prefixed nodeName BEFORE running binary.
    await expect(
      backend.uploadAsset({
        projectUuid: "proj-1",
        nodeName: "--help",
        filePath: path.join(tmpDir, "ref.png"),
        kind: "image"
      })
    ).rejects.toMatchObject({ name: "CliUserError", code: "invalid-libtv-cli-arg" });

    // Valid upload forwards custom baseUrl env and emits stderr warning.
    const warnings: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg?: unknown) => warnings.push(String(msg ?? "")));
    const uploaded = (await backend.uploadAsset({
      projectUuid: "proj-1",
      nodeName: "anchor-ok",
      filePath: path.join(tmpDir, "ref.png"),
      kind: "image"
    })) as unknown as { nodeKey: string; url: string; canvasUrl: string; argv: string[] };

    expect(uploaded.nodeKey).toBe("stub-uploaded-1");
    expect(uploaded.url).toBe("http://127.0.0.1:4321");
    expect(uploaded.canvasUrl).toBe("http://127.0.0.1:4322");
    expect(uploaded.argv).toContain("upload");
    expect(uploaded.argv).toContain("anchor-ok");
    expect(warnings.some((w) => w.includes("--base-url"))).toBe(true);
  });
});

describe("U-203 (A04-20): model-catalog count/conflict edge cases & IPv6 fec0::/10 blocklist", () => {
  test("validateModelSettings and buildNormalizedParams reject boolean/null/empty count values", () => {
    for (const badCount of [true, false, null, "", "   ", 1.5, Number.NaN]) {
      expect(
        validateModelSettings("lib-image-2.6-s", "text2image", { count: badCount }).valid,
        `count=${String(badCount)} must be rejected`
      ).toBe(false);
    }
    expect(validateModelSettings("lib-image-2.6-s", "text2image", { count: 1 }).valid).toBe(true);
    expect(validateModelSettings("lib-image-2.6-s", "text2image", { count: "1" }).valid).toBe(true);

    const model = findModelByKey("lib-image-2.6-s");
    expect(model).toBeDefined();
    const normalizedBool = buildNormalizedParams(model, "text2image", { count: true });
    expect(normalizedBool.count).toBe(2);
    const normalizedEmpty = buildNormalizedParams(model, "text2image", { count: "" });
    expect(normalizedEmpty.count).toBe(2);
  });

  test("validateModelSettingsForModel respects rule.inputWhen.videoList === 'notEmpty' inside conflict rules", () => {
    const syntheticVideoModel: VideoCatalogModel = {
      key: "synthetic-video-conflict-test",
      name: "Synthetic Video",
      vendor: "Test",
      description: "Synthetic test video model",
      labels: [],
      modality: "video",
      supportedModes: ["mixed2video"],
      modeItems: { mixed2video: [0, 4] },
      counts: [1],
      fixedCount: false,
      settings: ["resolution", "duration"],
      advancedSettings: [],
      properties: {
        resolution: {
          key: "resolution",
          label: "清晰度",
          component: "select",
          default: "720P",
          enum: [
            { value: "720P", label: "720P" },
            { value: "1080P", label: "1080P" }
          ]
        },
        duration: {
          key: "duration",
          label: "时长",
          component: "select",
          default: 5,
          enum: [
            { value: 5, label: "5s" },
            { value: 10, label: "10s" }
          ]
        }
      },
      ratios: ["16:9"],
      ratioDefault: "16:9",
      resolution: ["720P", "1080P"],
      resolutionDefault: "720P",
      quality: [],
      qualityDefault: "",
      settingsRules: [
        {
          forModeTypes: ["mixed2video"],
          inputWhen: { videoList: "notEmpty" },
          conflict: [
            { field: "resolution", values: ["1080P"] },
            { field: "duration", values: [10] }
          ],
          message: "带视频参考时 1080P 与 10s 互斥"
        }
      ],
      kind: "discrete",
      values: [5, 10],
      platform: "test",
      label: "Synthetic"
    };

    // No video ref -> conflict rule gated by videoList: "notEmpty" does NOT fire.
    expect(
      validateModelSettingsForModel(
        syntheticVideoModel,
        "mixed2video",
        { resolution: "1080P", duration: 10 },
        { imageCount: 1, videoCount: 0 }
      ).valid
    ).toBe(true);

    // With video ref -> conflict rule MUST reject.
    expect(
      validateModelSettingsForModel(
        syntheticVideoModel,
        "mixed2video",
        { resolution: "1080P", duration: 10 },
        { imageCount: 1, videoCount: 1 }
      )
    ).toEqual({
      valid: false,
      reason: "带视频参考时 1080P 与 10s 互斥"
    });
  });

  test("host-safety blocks deprecated RFC 3879 site-local IPv6 fec0::/10 while allowing public IPv6", () => {
    for (const siteLocal of ["fec0::1", "[fec0::1]", "fed0::1", "[feff:ffff::1]"]) {
      expect(classifyLibTvHost(siteLocal), `classifyLibTvHost(${siteLocal})`).toBe("forbidden");
      expect(isBlockedDownloadHost(siteLocal), `isBlockedDownloadHost(${siteLocal})`).toBe(true);
    }
    expect(() => validateLibTvBaseUrl("https://[fec0::1]/api")).toThrow(CliUserError);
    expect(() => validateLibTvBaseUrl("https://[feff::1]/api", { allowInsecureLocalHttp: true })).toThrow(CliUserError);
    expect(classifyLibTvHost("[2001:4860:4860::8888]")).toBe("public");
    expect(isBlockedDownloadHost("[2001:4860:4860::8888]")).toBe(false);
  });
});

describe("U-217 (A12-12): official pack example-leak scrub, starter config parity, and template polish", () => {
  test("packs/official-ai-video contains zero leaked example shot or character names", async () => {
    const packFiles = await walkFiles(packRoot);
    const leakedNames = ["清晨前的邀请", "清晨邀约", "云上早市的黑伞", "翻牌后的远行", "沈安", "小满"];
    for (const filePath of packFiles) {
      const content = await fs.readFile(filePath, "utf8");
      for (const name of leakedNames) {
        expect(content, `${path.relative(repoRoot, filePath)} leaked example name ${name}`).not.toContain(name);
      }
    }
  });

  test("starter project.config.yaml includes full init.ts defaults and passes validateProjectConfigData", async () => {
    const starterPath = path.join(packRoot, "starters", "solo-director-project", "project.config.yaml");
    const parsed = parseYaml(await fs.readFile(starterPath, "utf8")) as Record<string, unknown>;
    const validated = validateProjectConfigData(parsed);
    expect(validated.issues).toEqual([]);
    expect(validated.config).not.toBeNull();
    expect(validated.config?.aspect_ratio).toBe(DEFAULT_ASPECT_RATIO);
    expect(validated.config?.fps).toBe(DEFAULT_FPS);
    expect(validated.config?.workflow?.research_step?.enabled).toBe(false);
    expect(validated.config?.workflow?.enhanced_flow?.enabled).toBe(true);
    expect(validated.config?.libtv?.image_model).toBe(DEFAULT_LIBTV_IMAGE_MODEL);
    expect(validated.config?.libtv?.video_model).toBe(DEFAULT_LIBTV_VIDEO_MODEL);
    expect(validated.config?.libtv?.concurrency).toBe(DEFAULT_LIBTV_CONCURRENCY);
  });

  test("scene overview H1 includes colon short-title, Step 2 templates use single backticks, and no template pre-checks [x]", async () => {
    const sceneOverview = await fs.readFile(
      path.join(packRoot, "templates", "03_分镜与镜头", "场-XXX", "00_场总览.md"),
      "utf8"
    );
    const firstLine = sceneOverview.split(/\r?\n/u)[0] ?? "";
    expect(firstLine).toBe("# 场 <场编号> 总览：<场名>");
    expect(shortTitleFromTitle(firstLine)).toBe("_场名_");
    expect(shortTitleFromTitle("# 场 001 总览：晨光街景")).toBe("晨光街景");

    const step2Templates = [
      path.join(packRoot, "templates", "02_世界设定", "角色", "角色示例", "00_角色示例.md"),
      path.join(packRoot, "templates", "02_世界设定", "场景", "场景示例", "00_场景示例.md"),
      path.join(packRoot, "templates", "02_世界设定", "道具", "道具示例", "00_道具示例.md"),
      path.join(packRoot, "templates", "02_世界设定", "风格", "风格示例", "00_风格示例.md")
    ];
    for (const filePath of step2Templates) {
      const content = await fs.readFile(filePath, "utf8");
      expect(content, `${path.basename(filePath)} still has double-backtick token`).not.toMatch(/``\s*`@[^`]+`\s*``/u);
      expect(extractReferenceAssets(content).length).toBeGreaterThan(0);
    }

    const templateFiles = await walkFiles(path.join(packRoot, "templates"));
    for (const filePath of templateFiles) {
      const content = await fs.readFile(filePath, "utf8");
      expect(content, `${path.relative(repoRoot, filePath)} has pre-checked checkbox`).not.toMatch(/^\s*-\s*\[[xX]\]/mu);
    }
  });
});
