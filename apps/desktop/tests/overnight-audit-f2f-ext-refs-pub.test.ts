// 夜间全库审计修复 F2f（扩展 / 参考库 / Step 7 发布服务）离线回归测试套件。
// 全部使用 os.tmpdir() 临时项目与内存/本地桩 CLI，零真实外呼、零积分消耗、零个人盘符依赖。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { readMediaRecord, writeMediaRecord, type MediaIdentity, type MediaRecord } from "cranefilm/lib/media-records";

import {
  bindDreaminaCanvas,
  CorruptDreaminaBindingsError,
  dreaminaBindingsPath,
  readDreaminaBindings,
} from "../src/service/extensions/dreamina-bindings.js";
import { createDreaminaCliRunner, type DreaminaCliExecutionResult, type DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import {
  createGenerationExtensionRegistry,
  RELEASABLE_PRE_ENQUEUE_ERROR_CODES,
} from "../src/service/extensions/extension-registry.js";
import { libtvAssetCachePath, referencesIndexPath } from "../src/service/persist/avw-paths.js";
import { listCoverCandidateImages, renderCleanCoverPng } from "../src/service/publish/cover-crop.js";
import { decodeJpegPixels, decodeWebpPixels, parseMultiFormatDimensions } from "../src/service/publish/image-codecs.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import {
  draftPublishBundleFromStep1To3,
  PUBLISH_DIR_NAME,
  PUBLISH_MARKDOWN_FILES,
  readPublishWorkspace,
  writePublishWorkspace,
} from "../src/service/publish/store.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { checkOfflineAssetCacheHits, CorruptAssetCacheError, lookupAssetCacheEntry } from "../src/service/references/asset-cache.js";
import { assignReferenceToTarget } from "../src/service/references/assign.js";
import { inspectImageBuffer } from "../src/service/references/dedupe.js";
import {
  cleanOrphanReferences,
  CorruptReferencesIndexError,
  findOrphanReferenceFiles,
  importReferenceAsset,
  listReferences,
  readReferenceImageDataUrl,
  registerExistingDraftInLibrary,
  writeReferencesIndexUnsafe,
} from "../src/service/references/library.js";
import { TaskCancelledError } from "../src/service/tasks/health-check.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import type { TaskManager } from "../src/service/tasks/manager.js";
import { createE8Fixture, type E8Fixture } from "./helpers/e8-fixture.js";

// 由 libwebp 编码的 16x16 红色 VP8 WebP 离线固定样本（用于 ALPH 截断校验）。
const WEBP_RED_16X16 = Buffer.from(
  "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQABAAAUAmJaACdLoB+AADsAD+82mX/mwK5rn3+//pcH6XB+lwf+i4AAA=",
  "base64",
);

const tempDirs: string[] = [];
const e8Fixtures: E8Fixture[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeE8(name: string): Promise<string> {
  const fx = await createE8Fixture(`f2f-${name}`);
  e8Fixtures.push(fx);
  return fx.projectRoot;
}

afterEach(() => {
  for (const fx of e8Fixtures.splice(0).reverse()) fx.cleanup();
  for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function buildLsbBitWriter() {
  const bits: number[] = [];
  return {
    writeBits(value: number, count: number): void {
      for (let i = 0; i < count; i += 1) {
        bits.push((value >>> i) & 1);
      }
    },
    writeSimple1Huffman(sym: number): void {
      this.writeBits(1, 1); // isSimple
      this.writeBits(0, 1); // numSymbols = 1
      this.writeBits(1, 1); // isFirst8Bits = 1
      this.writeBits(sym & 0xff, 8);
    },
    toBuffer(): Buffer {
      const buf = Buffer.alloc(Math.ceil(bits.length / 8));
      for (let i = 0; i < bits.length; i += 1) {
        if (bits[i]) buf[i >> 3] = buf[i >> 3]! | (1 << (i & 7));
      }
      return buf;
    },
  };
}

function buildRiffWebp(chunks: Array<{ id: string; payload: Buffer }>): Buffer {
  const bodyParts: Buffer[] = [];
  for (const chunk of chunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(chunk.id, 0, "ascii");
    hdr.writeUInt32LE(chunk.payload.length, 4);
    bodyParts.push(hdr, chunk.payload);
    if (chunk.payload.length & 1) bodyParts.push(Buffer.from([0]));
  }
  const webpBody = Buffer.concat([Buffer.from("WEBP", "ascii"), ...bodyParts]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(webpBody.length, 4);
  return Buffer.concat([riff, webpBody]);
}

function extractWebpChunk(bytes: Buffer, targetId: string): Buffer {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.subarray(offset, offset + 4).toString("ascii");
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === targetId) return Buffer.from(bytes.subarray(start, start + size));
    offset = start + size + (size & 1);
  }
  throw new Error(`chunk ${targetId} not found`);
}

function buildCraftedVp8lWebp(buildBitstream: (w: ReturnType<typeof buildLsbBitWriter>) => void): Buffer {
  const w = buildLsbBitWriter();
  buildBitstream(w);
  const header = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00]); // 1x1, no alpha, version 0
  return buildRiffWebp([{ id: "VP8L", payload: Buffer.concat([header, w.toBuffer()]) }]);
}

function buildBaselineGrayJpeg(options: {
  fillBytesBeforeSof?: number;
  duplicateSof?: boolean;
  threeCompSingleScan?: boolean;
  dcSymbol?: number;
} = {}): Buffer {
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  const dhtDc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x00, 0x01]),
    Buffer.alloc(15, 0),
    Buffer.from([options.dcSymbol ?? 0x00]),
  ]);
  const dhtAc = Buffer.concat([
    Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x10, 0x01]),
    Buffer.alloc(15, 0),
    Buffer.from([0x00]),
  ]);
  const sof = options.threeCompSingleScan
    ? Buffer.from([
        0xff, 0xc0, 0x00, 0x11, 8, 0x00, 0x08, 0x00, 0x08, 3,
        1, 0x11, 0,
        2, 0x11, 0,
        3, 0x11, 0,
      ])
    : Buffer.from([0xff, 0xc0, 0x00, 0x0b, 8, 0x00, 0x08, 0x00, 0x08, 1, 1, 0x11, 0]);
  const fill = Buffer.alloc(options.fillBytesBeforeSof ?? 0, 0xff);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    dqt,
    dhtDc,
    dhtAc,
    fill,
    sof,
    ...(options.duplicateSof ? [sof] : []),
    sos,
    Buffer.from([0x00, 0xff, 0xd9]),
  ]);
}

function makeFakeDreaminaRunner(overrides: Partial<DreaminaCliRunner> = {}): DreaminaCliRunner {
  const ok = <T extends Record<string, unknown>>(data: T) => ({
    ok: true,
    exitCode: 0,
    exitKind: "ok" as const,
    envelope: { ok: true, data },
    data,
    diagnostics: [],
  });
  return {
    resolveExecutable: () => ({ ok: true, command: "dreamina-canvas", prefixArgs: [], displayPath: "dreamina-canvas", source: "path" }),
    runRaw: async <T = Record<string, unknown>>() => ok({} as Record<string, unknown>) as unknown as DreaminaCliExecutionResult<T>,
    version: async () => ok({ version: "1.5.4-fake" }),
    authAccount: async () => ok({ account: { displayName: "tester", accountId: "acc-1" } }),
    authLogin: async () => ok({ status: "logged_in" }),
    authWait: async () => ok({ status: "logged_in" }),
    canvasCurrent: async () => ok({}),
    canvasList: async () => ok({ items: [] }),
    canvasCreate: async (input) => ok({ project: { projectId: "canvas-created", title: input.title, webUrl: null } }),
    modelList: async () => ok({ items: [] }),
    resourceUpload: async () => ok({ resourceId: "res-1" }),
    nodeCreateImport: async () => ok({ node: { nodeId: "node-import-1" } }),
    nodeCreateDraft: async () => ok({ node: { nodeId: "draft-1" } }),
    nodeQuote: async () => ok({ estimatedCredits: 10, minimumCreditCeiling: 10, creditUnit: "积分", requiresConfirmation: true }),
    nodeConfirm: async () => ok({ creditToken: "tok-fake-secret" }),
    nodeRun: async (input) => ok({ submission: { submitId: input.submitId } }),
    operationStatus: async () => ok({ state: "pending" }),
    resourceDownload: async () => ok({}),
    ...overrides,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeSettingsForTest(dir: string) {
  return createSettingsRuntime({
    directory: dir,
    secretCodec: createAesGcmSecretCodec(Buffer.alloc(32, 7)),
  });
}

describe("F2f extensions fixes (D10c-01/03/04/07/08/13/14 + D10a-01)", () => {
  it("D10c-01: 派发期间动态切换生成平台时拦截跨平台派发，扩展卸载时可释放报价单", async () => {
    expect(RELEASABLE_PRE_ENQUEUE_ERROR_CODES.has("generation-extension-unmounted")).toBe(true);
    expect(RELEASABLE_PRE_ENQUEUE_ERROR_CODES.has("generation-provider-changed")).toBe(true);

    const settingsDir = makeTempDir("f2f-d10c01-settings-");
    const projectRoot = makeTempDir("f2f-d10c01-proj-");
    const settings = makeSettingsForTest(settingsDir);
    await settings.save({ generationExtension: { enabled: true, provider: "dreamina" } });
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-a", title: "画布 A", webUrl: null });

    const dispatchSpy = vi.fn(async () => ({
      ok: true as const,
      data: { id: "task-1", generation: { batchId: "batch-1" } },
    }));
    const fakeTasks = { dispatchExtensionTask: dispatchSpy } as unknown as TaskManager;

    let switchTo: "libtv" | "disabled" = "libtv";
    const dreaminaPlatform = createDreaminaGenerationPlatform({ runner: makeFakeDreaminaRunner() });
    const origGetCanvas = dreaminaPlatform.getProjectCanvas.bind(dreaminaPlatform);
    vi.spyOn(dreaminaPlatform, "getProjectCanvas").mockImplementation(async (root) => {
      const bound = await origGetCanvas(root);
      if (switchTo === "libtv") {
        await settings.save({ generationExtension: { enabled: true, provider: "libtv" } });
      } else {
        await settings.save({ generationExtension: { enabled: false, provider: "dreamina" } });
      }
      return bound;
    });

    const registry = createGenerationExtensionRegistry({
      settings,
      dreaminaPlatform,
      getProjectContext: () => ({ projectRoot, tasks: fakeTasks }),
    });

    const quote1 = await registry.provider.estimateBeforeAuthorize({
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街",
    });
    const quoteId1 = (quote1 as { quoteId?: string }).quoteId!;
    const receipt1 = await registry.provider.dispatchGeneration({
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街",
      authorized: true,
      authorizedBy: "导演",
      canvasId: quote1.canvasId,
      draftNodeId: quote1.draftNodeId,
      approvedCreditCeiling: 10,
      params: { quoteId: quoteId1 },
    });
    expect(receipt1.accepted).toBe(false);
    expect(receipt1.code).toBe("generation-provider-changed");
    expect(dispatchSpy).not.toHaveBeenCalled();

    // 恢复 dreamina 后验证切换到 disabled 时返回 generation-extension-unmounted 且报价锁已释放
    await settings.save({ generationExtension: { enabled: true, provider: "dreamina" } });
    switchTo = "disabled";
    const quote2 = await registry.provider.estimateBeforeAuthorize({
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "霓虹雨幕",
    });
    const quoteId2 = (quote2 as { quoteId?: string }).quoteId!;
    const receipt2 = await registry.provider.dispatchGeneration({
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "霓虹雨幕",
      authorized: true,
      authorizedBy: "导演",
      canvasId: quote2.canvasId,
      draftNodeId: quote2.draftNodeId,
      approvedCreditCeiling: 10,
      params: { quoteId: quoteId2 },
    });
    expect(receipt2.accepted).toBe(false);
    expect(receipt2.code).toBe("generation-extension-unmounted");
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(dreaminaPlatform.getIssuedQuote(quoteId2)?.consumed).toBe(false);
  });

  it("D10c-03: quoteGeneration 传入不同 canvasId 时不会改写 dreamina-bindings.json 或清空参考缓存", async () => {
    const projectRoot = makeTempDir("f2f-d10c03-");
    await bindDreaminaCanvas(projectRoot, {
      canvasId: "canvas-A",
      title: "主画布 A",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/canvas-A",
    });
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    const seed = await readDreaminaBindings(projectRoot);
    const fakeSha = "a".repeat(64);
    seed.references[fakeSha] = {
      sha256: fakeSha,
      canvasId: "canvas-A",
      resourceId: "res-keep",
      nodeId: "node-keep",
      mediaType: "image",
      relativePath: "assets/library/references/keep.png",
      uploadedAt: new Date().toISOString(),
    };
    writeFileSync(bindingsFile, `${JSON.stringify(seed, null, 2)}\n`, "utf8");

    const platform = createDreaminaGenerationPlatform({ runner: makeFakeDreaminaRunner() });
    const quote = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试不覆盖画布绑定",
      canvasId: "canvas-B",
    });
    expect(quote.ok).toBe(false);
    expect(quote.code).toBe("dreamina-canvas-mismatch");

    const after = await readDreaminaBindings(projectRoot);
    expect(after.canvas?.canvasId).toBe("canvas-A");
    expect(after.canvas?.title).toBe("主画布 A");
    expect(after.canvas?.webUrl).toBe("https://jimeng.jianying.com/ai-tool/canvas/canvas-A");
    expect(after.references[fakeSha]?.resourceId).toBe("res-keep");
  });

  it("D10c-04: 参考上传中止清理期间新来调用方会开启全新上传而不是复用已中止请求", async () => {
    const projectRoot = makeTempDir("f2f-d10c04-");
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-u", title: "上传测试", webUrl: null });
    const refDir = path.join(projectRoot, "assets", "library", "references");
    mkdirSync(refDir, { recursive: true });
    writeFileSync(path.join(refDir, "ref.png"), renderCleanCoverPng(8, 8));

    let uploadAttempt = 0;
    let releaseFirstAbort!: () => void;
    const firstAbortedGate = new Promise<void>((resolve) => {
      releaseFirstAbort = resolve;
    });
    let firstUploadStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => {
      firstUploadStarted = resolve;
    });

    const runner = makeFakeDreaminaRunner({
      resourceUpload: async (input) => {
        uploadAttempt += 1;
        const attempt = uploadAttempt;
        if (attempt === 1) {
          firstUploadStarted();
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener("abort", () => {
              void firstAbortedGate.then(resolve);
            }, { once: true });
          });
          return {
            ok: false,
            exitCode: null,
            exitKind: "incomplete",
            envelope: null,
            data: null,
            errorCode: "dreamina-aborted",
            errorMessage: "aborted",
            diagnostics: [],
          };
        }
        return {
          ok: true,
          exitCode: 0,
          exitKind: "ok",
          envelope: { ok: true, data: { resourceId: "res-fresh" } },
          data: { resourceId: "res-fresh" },
          diagnostics: [],
        };
      },
      nodeCreateImport: async () => ({
        ok: true,
        exitCode: 0,
        exitKind: "ok",
        envelope: { ok: true, data: { node: { nodeId: "node-fresh" } } },
        data: { node: { nodeId: "node-fresh" } },
        diagnostics: [],
      }),
    });

    const platform = createDreaminaGenerationPlatform({ runner });
    const ctrlA = new AbortController();
    const promiseA = platform.quoteGeneration(
      {
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "A",
        references: [{ path: "assets/library/references/ref.png" }],
      },
      ctrlA.signal,
    );
    await firstStartedGate;
    ctrlA.abort();

    // A 尚在异步收尾时立即发起 B，B 必须发起全新上传并成功。
    const aRejection = expect(promiseA).rejects.toThrow();
    const promiseB = platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "B",
      references: [{ path: "assets/library/references/ref.png" }],
    });
    await expect(promiseB).resolves.toMatchObject({ ok: true });
    releaseFirstAbort();
    await aRejection;
    expect(uploadAttempt).toBe(2);
  });

  it("CR2 #3: inFlightSubmits 引用计数隔离中止，A 取消不会传染给同键等待者 B；唯一等待者取消仍中止请求", async () => {
    const projectRoot = makeTempDir("f2f-cr2-submit-");
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-sub", title: "提交隔离", webUrl: null });

    let nodeRunCalls = 0;
    let firstSignalAborted = false;
    let releaseFirstRun!: () => void;
    const firstRunStarted = new Promise<void>((resolve) => {
      releaseFirstRun = () => undefined;
      void resolve;
    });
    void firstRunStarted;
    let signalFirstStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    const runReleaseGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });

    const runner = makeFakeDreaminaRunner({
      nodeRun: async (input) => {
        nodeRunCalls += 1;
        signalFirstStarted();
        input.signal?.addEventListener("abort", () => {
          firstSignalAborted = true;
        }, { once: true });
        await runReleaseGate;
        if (input.signal?.aborted) {
          return {
            ok: false,
            exitCode: null,
            exitKind: "incomplete",
            envelope: null,
            data: null,
            errorCode: "dreamina-aborted",
            errorMessage: "aborted",
            diagnostics: [],
          };
        }
        return {
          ok: true,
          exitCode: 0,
          exitKind: "ok",
          envelope: { ok: true, data: { submission: { submitId: input.submitId } } },
          data: { submission: { submitId: input.submitId } },
          diagnostics: [],
        };
      },
    });

    const platform = createDreaminaGenerationPlatform({ runner });
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const payload = {
      projectRoot,
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "同键并发提交",
      idempotencyKey: "idem-shared-key",
      extraParams: { approvedCreditCeiling: 20 },
    };

    const promiseA = platform.submit(payload, ctrlA.signal);
    const promiseB = platform.submit(payload, ctrlB.signal);
    await firstStartedGate;

    ctrlA.abort();
    await expect(promiseA).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });
    expect(firstSignalAborted).toBe(false);

    releaseFirstRun();
    const snapB = await promiseB;
    expect(snapB.platformTaskId).toContain("canvas-sub");
    expect(nodeRunCalls).toBe(1);

    // 唯一等待者中止时应触发共享 controller 中止（U-150: nodeRun 已发单后中止标为 submission-uncertain）
    let soleAborted = false;
    let signalSoleStarted!: () => void;
    const soleStartedGate = new Promise<void>((resolve) => {
      signalSoleStarted = resolve;
    });
    const solePlatform = createDreaminaGenerationPlatform({
      runner: makeFakeDreaminaRunner({
        nodeRun: async (input) => {
          signalSoleStarted();
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener("abort", () => {
              soleAborted = true;
              resolve();
            }, { once: true });
          });
          return {
            ok: false,
            exitCode: null,
            exitKind: "incomplete",
            envelope: null,
            data: null,
            errorCode: "dreamina-aborted",
            errorMessage: "aborted",
            diagnostics: [],
          };
        },
      }),
    });
    const soleCtrl = new AbortController();
    const solePromise = solePlatform.submit({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "唯一等待者中止",
      idempotencyKey: "idem-sole-key",
      extraParams: { approvedCreditCeiling: 20 },
    }, soleCtrl.signal);
    solePromise.catch(() => undefined);
    await soleStartedGate;
    soleCtrl.abort();
    await expect(solePromise).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });
    expect(soleAborted).toBe(true);
  });

  it("CR2 #4: quoteGeneration 遇到损坏 dreamina-bindings.json 时抛出 CorruptDreaminaBindingsError 且不落盘备份", async () => {
    const projectRoot = makeTempDir("f2f-cr2-corrupt-");
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    mkdirSync(path.dirname(bindingsFile), { recursive: true });
    writeFileSync(bindingsFile, "{corrupt-json", "utf8");

    const platform = createDreaminaGenerationPlatform({ runner: makeFakeDreaminaRunner() });
    await expect(
      platform.quoteGeneration({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "测试损坏绑定只读拦截",
      }),
    ).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);

    const avwEntries = readdirSync(path.dirname(bindingsFile));
    expect(avwEntries.filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("D10c-07: LibTV 报价哈希覆盖 ctx.params 中计费参数（enableSound / quality）", async () => {
    const settingsDir = makeTempDir("f2f-d10c07-settings-");
    const projectRoot = makeTempDir("f2f-d10c07-proj-");
    const settings = makeSettingsForTest(settingsDir);
    await settings.save({ generationExtension: { enabled: true, provider: "libtv" } });

    const registry = createGenerationExtensionRegistry({
      settings,
      getProjectContext: () => ({ projectRoot, tasks: null }),
    });

    const estimate = await registry.provider.estimateBeforeAuthorize({
      projectRoot,
      modality: "video",
      category: "video",
      targetId: "镜头-001",
      purpose: "成片",
      prompt: "雨夜街道",
      duration: "5",
      params: { enableSound: false, quality: "std" },
    });
    const quoteId = (estimate as { quoteId?: string }).quoteId!;
    const tamperedSound = await registry.provider.dispatchGeneration({
      projectRoot,
      modality: "video",
      category: "video",
      targetId: "镜头-001",
      purpose: "成片",
      prompt: "雨夜街道",
      duration: "5",
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: Math.max(100, estimate.minimumCreditCeiling ?? 0),
      params: { quoteId, enableSound: true, quality: "std" },
    });
    expect(tamperedSound.accepted).toBe(false);
    expect(tamperedSound.code).toBe("dreamina-quote-invalid");

    const tamperedQuality = await registry.provider.dispatchGeneration({
      projectRoot,
      modality: "video",
      category: "video",
      targetId: "镜头-001",
      purpose: "成片",
      prompt: "雨夜街道",
      duration: "5",
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: Math.max(100, estimate.minimumCreditCeiling ?? 0),
      params: { quoteId, enableSound: false, quality: "max" },
    });
    expect(tamperedQuality.accepted).toBe(false);
    expect(tamperedQuality.code).toBe("dreamina-quote-invalid");
  });

  it("D10c-08: Dreamina CLI 参数注入护栏、creditCeiling 有限数校验与 --prompt=--run 绑定", async () => {
    const dir = makeTempDir("f2f-d10c08-");
    const stubPath = path.join(dir, "echo-cli.mjs");
    writeFileSync(
      stubPath,
      "process.stdout.write(JSON.stringify({ ok: true, data: { argv: process.argv.slice(2) } }));\n",
      "utf8",
    );

    const badProfileRunner = createDreaminaCliRunner({
      getCliPath: () => stubPath,
      getProfile: () => "--evil",
    });
    const profileRes = await badProfileRunner.authAccount();
    expect(profileRes.ok).toBe(false);
    expect(profileRes.errorCode).toBe("dreamina-cli-profile-invalid");

    const runner = createDreaminaCliRunner({ getCliPath: () => stubPath });
    expect(() => runner.operationStatus({ submitId: "sub-1", projectId: "--bad-flag" })).toThrow();
    expect(() => runner.resourceDownload({ resourceId: "res-1", projectId: "--bad-flag", outputPath: "out.png" })).toThrow();
    expect(() => runner.resourceDownload({ resourceId: "res-1", projectId: "proj-1", outputPath: "--bad-out" })).toThrow();
    await expect(
      runner.nodeConfirm({ projectId: "proj-1", nodeId: "node-1", creditCeiling: Number.NaN }),
    ).rejects.toThrow();
    await expect(
      runner.nodeConfirm({ projectId: "proj-1", nodeId: "node-1", creditCeiling: -5 }),
    ).rejects.toThrow();

    const draftRes = await runner.nodeCreateDraft({
      mediaType: "image",
      projectId: "proj-1",
      mode: "t2i",
      prompt: "--run",
      title: "--title-inject",
    });
    expect(draftRes.ok).toBe(true);
    const argv = (draftRes.data as { argv: string[] }).argv;
    expect(argv).toContain("--prompt=--run");
    expect(argv).toContain("--title=--title-inject");
    expect(argv).not.toContain("--run");
  });

  it("D10c-13: 并发直调 Dreamina submit() 共用同一 idempotencyKey 时只创建一次草稿与确认", async () => {
    const projectRoot = makeTempDir("f2f-d10c13-");
    await bindDreaminaCanvas(projectRoot, { canvasId: "canvas-c", title: "并发", webUrl: null });

    let draftCalls = 0;
    let confirmCalls = 0;
    let runCalls = 0;
    const runner = makeFakeDreaminaRunner({
      nodeCreateDraft: async () => {
        draftCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, exitCode: 0, exitKind: "ok", envelope: { ok: true, data: { node: { nodeId: "draft-once" } } }, data: { node: { nodeId: "draft-once" } }, diagnostics: [] };
      },
      nodeConfirm: async () => {
        confirmCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { ok: true, exitCode: 0, exitKind: "ok", envelope: { ok: true, data: { creditToken: "tok-once" } }, data: { creditToken: "tok-once" }, diagnostics: [] };
      },
      nodeRun: async (input) => {
        runCalls += 1;
        return { ok: true, exitCode: 0, exitKind: "ok", envelope: { ok: true, data: { submission: { submitId: input.submitId } } }, data: { submission: { submitId: input.submitId } }, diagnostics: [] };
      },
    });
    const platform = createDreaminaGenerationPlatform({ runner });
    const req = {
      projectRoot,
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "并发幂等测试",
      idempotencyKey: "idem-concurrent-001",
      extraParams: { approvedCreditCeiling: 20 },
    };
    const [a, b] = await Promise.all([platform.submit(req), platform.submit(req)]);
    expect(a.platformTaskId).toBe(b.platformTaskId);
    expect(draftCalls).toBe(1);
    expect(confirmCalls).toBe(1);
    expect(runCalls).toBe(1);
  });

  it("D10c-14: CLI 返回相对 tempDir 的 outputPath 时 download() 可正确解析读取", async () => {
    const png = renderCleanCoverPng(8, 8);
    const runner = makeFakeDreaminaRunner({
      operationStatus: async () => ({
        ok: true,
        exitCode: 0,
        exitKind: "ok",
        envelope: { ok: true, data: { state: "succeeded", resources: [{ state: "succeeded", resourceId: "res-dl-1" }] } },
        data: { state: "succeeded", resources: [{ state: "succeeded", resourceId: "res-dl-1" }] },
        diagnostics: [],
      }),
      resourceDownload: async (input) => {
        writeFileSync(input.outputPath, png);
        return {
          ok: true,
          exitCode: 0,
          exitKind: "ok",
          envelope: { ok: true, data: { outputPath: path.basename(input.outputPath) } },
          data: { outputPath: path.basename(input.outputPath) },
          diagnostics: [],
        };
      },
    });
    const platform = createDreaminaGenerationPlatform({ runner });
    const artifact = await platform.download("canvas-1:11111111-2222-4333-8444-555555555555");
    expect(artifact.content.equals(png)).toBe(true);
    expect(artifact.extension).toBe(".png");
  });

  it("D10a-01: dreamina-bindings.json 损坏时只读路径绝不写 .corrupt-*.bak", async () => {
    const settingsDir = makeTempDir("f2f-d10a01-settings-");
    const projectRoot = makeTempDir("f2f-d10a01-proj-");
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    mkdirSync(path.dirname(bindingsFile), { recursive: true });
    writeFileSync(bindingsFile, "{corrupt-readonly", "utf8");

    const settings = makeSettingsForTest(settingsDir);
    await settings.save({ generationExtension: { enabled: true, provider: "dreamina" } });
    const platform = createDreaminaGenerationPlatform({ runner: makeFakeDreaminaRunner() });
    const registry = createGenerationExtensionRegistry({
      settings,
      dreaminaPlatform: platform,
      getProjectContext: () => ({ projectRoot, tasks: null }),
    });

    await expect(platform.getProjectCanvas(projectRoot)).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);
    const status = await registry.provider.getPlatformStatus();
    expect(status.mounted).toBe(true);
    expect(status.canvasId).toBeNull();
    await expect(platform.lookupByIdempotencyKey("k-1", undefined, { projectRoot })).rejects.toThrow();

    const bakFiles = readdirSync(path.dirname(bindingsFile)).filter((f) => f.includes(".corrupt-"));
    expect(bakFiles).toEqual([]);
  });
});

describe("F2f references fixes (D10c-02/09/10/11/12 + D10a-02)", () => {
  it("D10c-02: assignReferenceToTarget(keyframe) 保留 totalCredits、notes 与 active_variants", async () => {
    const projectRoot = await makeE8("d10c02");
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: renderCleanCoverPng(8, 8).toString("base64"),
      fileName: "kf-src.png",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const seededVariants = [{ fileName: "v1.png", subtag: "主视角", enabled: true, status: "accepted" as const }];
    const seeded: MediaRecord = {
      identity,
      displayName: "镜头-001·关键帧-01",
      source: "generated",
      candidates: [],
      totalCredits: 42,
      notes: "keep me",
      active_variants: seededVariants,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeMediaRecord(projectRoot, seeded);

    const res = await assignReferenceToTarget(projectRoot, {
      referenceId: imported.item.id,
      targetType: "keyframe",
      shotId: "镜头-001",
      purpose: "关键帧-01",
    });
    expect(res.ok).toBe(true);
    const reloaded = await readMediaRecord(projectRoot, identity);
    expect(reloaded?.totalCredits).toBe(42);
    expect(reloaded?.notes).toBe("keep me");
    expect(reloaded?.active_variants).toEqual(seededVariants);
  });

  it("D10c-09: asset-cache.json 损坏时只读查询绝不创建 .corrupt-*.bak", async () => {
    const projectRoot = makeTempDir("f2f-d10c09-");
    const cacheFile = libtvAssetCachePath(projectRoot);
    mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, "{broken-cache", "utf8");

    await expect(lookupAssetCacheEntry(projectRoot, "a".repeat(64), "mock")).rejects.toBeInstanceOf(CorruptAssetCacheError);
    await expect(
      checkOfflineAssetCacheHits(projectRoot, [{ path: "assets/a.png", sha256: "a".repeat(64) }], "mock"),
    ).rejects.toBeInstanceOf(CorruptAssetCacheError);

    const bakFiles = readdirSync(path.dirname(cacheFile)).filter((f) => f.includes(".corrupt-"));
    expect(bakFiles).toEqual([]);
  });

  it("D10c-10: registerExistingDraftInLibrary 在 Windows 大小写不敏感路径下去重", async () => {
    const projectRoot = makeTempDir("f2f-d10c10-");
    const draftsDir = path.join(projectRoot, "assets", "library", "drafts");
    mkdirSync(draftsDir, { recursive: true });
    const png = renderCleanCoverPng(8, 8);
    const draftPath = path.join(draftsDir, "DraftA.png");
    writeFileSync(draftPath, png);
    const lowerDraftPath = path.join(draftsDir, "drafta.png");
    if (!existsSync(lowerDraftPath)) {
      writeFileSync(lowerDraftPath, png);
    }

    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const first = await registerExistingDraftInLibrary(projectRoot, {
        relativePath: "assets/library/drafts/DraftA.png",
      });
      expect(first.ok).toBe(true);
      const second = await registerExistingDraftInLibrary(projectRoot, {
        relativePath: "assets/library/drafts/drafta.png",
      });
      expect(second.ok).toBe(true);
      if (second.ok) expect(second.deduplicated).toBe(true);
      const listed = await listReferences(projectRoot);
      expect(listed.items).toHaveLength(1);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("D10c-11: cleanOrphanReferences 不会删除与已引用或文档条目共享路径的文件与记录", async () => {
    const projectRoot = makeTempDir("f2f-d10c11-");
    const refsDir = path.join(projectRoot, "assets", "library", "references");
    mkdirSync(refsDir, { recursive: true });
    const png = renderCleanCoverPng(8, 8);
    const sha = createHash("sha256").update(png).digest("hex");
    const sharedFile = path.join(refsDir, "Shared.png");
    writeFileSync(sharedFile, png);

    const now = new Date().toISOString();
    await writeReferencesIndexUnsafe(projectRoot, {
      version: 1,
      schemaVersion: 1,
      updatedAt: now,
      items: [
        {
          id: "ref_keep",
          fileName: "Shared.png",
          relativePath: "assets/library/references/Shared.png",
          kind: "image",
          mediaKind: "image",
          mime: "image/png",
          mimeType: "image/png",
          sha256: sha,
          dHash: "0".repeat(16),
          width: 8,
          height: 8,
          bytes: png.length,
          origin: "external",
          sourceNote: "",
          crops: [],
          usages: [{ targetType: "shot", targetId: "镜头-001", mountedSha256: sha, boundAt: now }],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "ref_unused_alias",
          fileName: "shared.png",
          relativePath: "assets/library/references/shared.png",
          kind: "image",
          mediaKind: "image",
          mime: "image/png",
          mimeType: "image/png",
          sha256: sha,
          dHash: "0".repeat(16),
          width: 8,
          height: 8,
          bytes: png.length,
          origin: "external",
          sourceNote: "",
          crops: [],
          usages: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const cleaned = await cleanOrphanReferences(projectRoot, {
      confirmed: true,
      includeUnreferencedItems: true,
      trashItem: async () => undefined,
    });
    expect(cleaned.ok).toBe(true);
    expect(existsSync(sharedFile)).toBe(true);
    const listed = await listReferences(projectRoot);
    expect(listed.items.some((it) => it.id === "ref_keep")).toBe(true);
  });

  it("D10c-12: dedupe.inspectImageBuffer 支持 SOF0 前含连续 0xFF 填充字节的合法 JPEG", () => {
    const jpeg = buildBaselineGrayJpeg({ fillBytesBeforeSof: 1 });
    const info = inspectImageBuffer(jpeg);
    expect(info.format).toBe("jpeg");
    expect(info.width).toBe(8);
    expect(info.height).toBe(8);
  });

  it("D10a-02: references.json 损坏时 listReferences / readReferenceImageDataUrl / findOrphanReferenceFiles 零写盘", async () => {
    const projectRoot = makeTempDir("f2f-d10a02-");
    const indexFile = referencesIndexPath(projectRoot);
    mkdirSync(path.dirname(indexFile), { recursive: true });
    writeFileSync(indexFile, "{corrupt-refs", "utf8");

    await expect(listReferences(projectRoot)).rejects.toBeInstanceOf(CorruptReferencesIndexError);
    await expect(findOrphanReferenceFiles(projectRoot)).rejects.toBeInstanceOf(CorruptReferencesIndexError);
    const dataUrlRes = await readReferenceImageDataUrl(projectRoot, "ref_any");
    expect(dataUrlRes.ok).toBe(false);
    if (!dataUrlRes.ok) expect(dataUrlRes.code).toBe("references-index-corrupt");

    const bakFiles = readdirSync(path.dirname(indexFile)).filter((f) => f.includes(".corrupt-"));
    expect(bakFiles).toEqual([]);
  });
});

describe("F2f publish fixes (D05b-01/02/03/09/10/11/12/13/14/15)", () => {
  it("D05b-01 & D05b-11: VP8L 越界简单符号/colorCacheBits/重复 transform 与截断 WebP ALPH 均抛受控错误", () => {
    const badDist62 = buildCraftedVp8lWebp((w) => {
      w.writeBits(0, 1); // no transforms
      w.writeBits(0, 1); // no color cache
      w.writeBits(0, 1); // no huff meta
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(255);
      w.writeSimple1Huffman(62);
    });
    expect(() => decodeWebpPixels(badDist62)).toThrow(/越界/u);

    const badDist255 = buildCraftedVp8lWebp((w) => {
      w.writeBits(0, 1);
      w.writeBits(0, 1);
      w.writeBits(0, 1);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(255);
      w.writeSimple1Huffman(255);
    });
    expect(() => decodeWebpPixels(badDist255)).toThrow(/越界/u);

    const badCacheBits = buildCraftedVp8lWebp((w) => {
      w.writeBits(0, 1); // no transforms
      w.writeBits(1, 1); // useColorCache = 1
      w.writeBits(15, 4); // colorCacheBits = 15 (invalid, must be 1..11)
    });
    expect(() => decodeWebpPixels(badCacheBits)).toThrow(/colorCacheBits/u);

    const dupColorIndex = buildCraftedVp8lWebp((w) => {
      w.writeBits(1, 1); // transform 1
      w.writeBits(3, 2); // type 3 (color indexing)
      w.writeBits(0, 8); // colorMapSize = 1
      w.writeBits(0, 1); // sub-image no color cache
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeSimple1Huffman(0);
      w.writeBits(1, 1); // transform 2
      w.writeBits(3, 2); // duplicate type 3
    });
    expect(() => decodeWebpPixels(dupColorIndex)).toThrow(/重复.*transform/u);

    const vp8Payload = extractWebpChunk(WEBP_RED_16X16, "VP8 ");
    const truncatedAlph = Buffer.alloc(1 + 10, 0); // compression=0, needs 16*16=256 bytes
    const badAlphWebp = buildRiffWebp([
      { id: "ALPH", payload: truncatedAlph },
      { id: "VP8 ", payload: vp8Payload },
    ]);
    expect(() => decodeWebpPixels(badAlphWebp)).toThrow(/ALPH/u);
  });

  it("D05b-02 & D05b-03: JPEG 填充字节解析成功；非交错/重复 SOF/非法 dcLen 被拒绝", () => {
    const padded = buildBaselineGrayJpeg({ fillBytesBeforeSof: 3 });
    expect(parseMultiFormatDimensions(padded)).toEqual({ width: 8, height: 8, format: "jpeg" });
    const decoded = decodeJpegPixels(padded);
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(8);

    const nonInterleaved = buildBaselineGrayJpeg({ threeCompSingleScan: true });
    expect(() => decodeJpegPixels(nonInterleaved)).toThrow(/非交错|分量不完整/u);

    const dupSof = buildBaselineGrayJpeg({ duplicateSof: true });
    expect(() => decodeJpegPixels(dupSof)).toThrow(/重复.*SOF/u);

    const badDc = buildBaselineGrayJpeg({ dcSymbol: 32 });
    expect(() => decodeJpegPixels(badDc)).toThrow(/DC 霍夫曼码长非法/u);
  });

  it("D05b-09: 正文含标题样行/标签前缀以及标题含换行时往返不串段不丢失", async () => {
    const projectRoot = await makeE8("d05b09");
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "主标题\n## B站\n- 主推标题：劫持";
    bundle.platforms.douyin.body = "- 简介：雨夜追踪\n### 快手\n## 避免：";
    bundle.platforms.bilibili.title = "原生B站标题";
    bundle.platforms.bilibili.body = "原生B站正文";
    bundle.platforms.kuaishou.sameAsDouyin = false;
    bundle.platforms.kuaishou.body = "原生快手正文";

    await writePublishWorkspace(projectRoot, bundle);
    const reloaded = await readPublishWorkspace(projectRoot);
    expect(reloaded.platforms.douyin.body).toBe("- 简介：雨夜追踪\n### 快手\n## 避免：");
    expect(reloaded.platforms.bilibili.title).toBe("原生B站标题");
    expect(reloaded.platforms.bilibili.body).toBe("原生B站正文");
    expect(reloaded.platforms.kuaishou.body).toBe("原生快手正文");
    expect(reloaded.platforms.douyin.title).not.toContain("\n");
  });

  it("D05b-10: 发布物料文件为项目外符号链接时绝不读出外部内容", async () => {
    const projectRoot = await makeE8("d05b10");
    const outsideDir = makeTempDir("f2f-d05b10-out-");
    const secretFile = path.join(outsideDir, "secret.md");
    writeFileSync(secretFile, "- [x] external secret\n## 抖音/快手\n\nSECRET-BODY\n", "utf8");

    const pubDir = path.join(projectRoot, PUBLISH_DIR_NAME);
    mkdirSync(pubDir, { recursive: true });
    let usedJunction = false;
    try {
      rmSync(path.join(pubDir, PUBLISH_MARKDOWN_FILES.summary), { force: true });
      rmSync(path.join(pubDir, PUBLISH_MARKDOWN_FILES.bodies), { force: true });
      symlinkSync(secretFile, path.join(pubDir, PUBLISH_MARKDOWN_FILES.summary));
      symlinkSync(secretFile, path.join(pubDir, PUBLISH_MARKDOWN_FILES.bodies));
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        rmSync(pubDir, { recursive: true, force: true });
        writeFileSync(path.join(outsideDir, PUBLISH_MARKDOWN_FILES.summary), "- [x] external secret\n", "utf8");
        writeFileSync(path.join(outsideDir, PUBLISH_MARKDOWN_FILES.bodies), "## 抖音/快手\n\nSECRET-BODY\n", "utf8");
        symlinkSync(outsideDir, pubDir, "junction");
        usedJunction = true;
      } else {
        throw error;
      }
    }

    const readRes = await readPublishWorkspace(projectRoot);
    expect(JSON.stringify(readRes)).not.toContain("SECRET-BODY");
    expect(JSON.stringify(readRes)).not.toContain("external secret");
    await expect(writePublishWorkspace(projectRoot, createEmptyPublishBundle())).rejects.toThrow();
    if (usedJunction && existsSync(pubDir)) {
      rmSync(pubDir, { recursive: true, force: true });
    }
  });

  it("D05b-12: listCoverCandidateImages 跳过点前缀隐藏文件与 backups/已迁移 目录", async () => {
    const projectRoot = await makeE8("d05b12");
    const worldDir = path.join(projectRoot, "02_世界设定");
    mkdirSync(path.join(worldDir, "backups"), { recursive: true });
    mkdirSync(path.join(worldDir, "已迁移"), { recursive: true });
    writeFileSync(path.join(worldDir, ".hidden.png"), renderCleanCoverPng(8, 8));
    writeFileSync(path.join(worldDir, "backups", "old.png"), renderCleanCoverPng(8, 8));
    writeFileSync(path.join(worldDir, "已迁移", "migrated.png"), renderCleanCoverPng(8, 8));
    writeFileSync(path.join(worldDir, "valid.png"), renderCleanCoverPng(8, 8));

    const list = await listCoverCandidateImages(projectRoot);
    expect(list.some((item) => item.label === "valid.png")).toBe(true);
    expect(list.some((item) => item.label === ".hidden.png")).toBe(false);
    expect(list.some((item) => item.label === "old.png")).toBe(false);
    expect(list.some((item) => item.label === "migrated.png")).toBe(false);
  });

  it("D05b-13: leak-scan 检出并清除 style-/grp- 与扩展本地路径且不误伤 https URL", () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.body = [
      "style-0123456789abcdef01234567",
      "grp-01",
      "file://localhost/Users/user/a.png",
      "//?/C:/Users/user/a.png",
      "/private/var/folders/x",
      "/Volumes/Work/shot.mp4",
      "https://example.com/Users/user/page",
    ].join(" ");
    const hits = scanPublishBundleLeaks(bundle);
    const tokens = hits.map((h) => h.token);
    expect(tokens).toContain("style-0123456789abcdef01234567");
    expect(tokens).toContain("grp-01");
    expect(tokens).toContain("file://localhost/Users/user/a.png");
    expect(tokens).toContain("//?/C:/Users/user/a.png");
    expect(tokens).toContain("/private/var/folders/x");
    expect(tokens).toContain("/Volumes/Work/shot.mp4");
    expect(tokens.some((t) => t.startsWith("https://"))).toBe(false);

    const cleaned = cleanPublishBundleLeaks(bundle);
    expect(scanPublishBundleLeaks(cleaned)).toHaveLength(0);
    expect(cleaned.platforms.douyin.body).toContain("https://example.com/Users/user/page");
  });

  it("D05b-14: 04_封面文案.md 占位符尾部空格/0x0/越界裁剪区域正确归并与钳制", async () => {
    const projectRoot = await makeE8("d05b14");
    const pubDir = path.join(projectRoot, PUBLISH_DIR_NAME);
    mkdirSync(pubDir, { recursive: true });
    writeFileSync(
      path.join(pubDir, PUBLISH_MARKDOWN_FILES.coverCopy),
      [
        "# 封面文案与裁切清单",
        "",
        "- 主图路径：（未选定）   ",
        "- 主图尺寸：0x0",
        "- 当前裁切比例：16:9",
        "- 16:9：（未导出）   | 区域=0.8,0.8,0.9,0.9 | 像素=0x0",
        "",
      ].join("\n"),
      "utf8",
    );
    const parsed = await readPublishWorkspace(projectRoot);
    expect(parsed.cover.masterCoverRelPath).toBeNull();
    expect(parsed.cover.masterWidth).toBeNull();
    expect(parsed.cover.masterHeight).toBeNull();
    expect(parsed.cover.crops["16:9"].exportedRelPath).toBeNull();
    expect(parsed.cover.crops["16:9"].x + parsed.cover.crops["16:9"].width).toBeLessThanOrEqual(1);
    expect(parsed.cover.crops["16:9"].y + parsed.cover.crops["16:9"].height).toBeLessThanOrEqual(1);
  });

  it("D05b-15: Step 1–3 起草清理标题内内部编号且按码点截断不劈裂 emoji 代理对", async () => {
    const projectRoot = await makeE8("d05b15");
    const step1Dir = path.join(projectRoot, "01_概念策划");
    mkdirSync(step1Dir, { recursive: true });
    // 13 个中文字符 + emoji（占 2 个 UTF-16 单元，位置 13/14）+ 后续文字
    writeFileSync(
      path.join(step1Dir, "01_故事大纲.md"),
      "# 一二三四五六七八九十甲乙丙🎬剧场 chr-01\n\n主角在雨夜码头找回遗失信物 /Users/user/secret.txt 并揭开悬案。\n",
      "utf8",
    );
    const drafted = await draftPublishBundleFromStep1To3(projectRoot);
    expect(drafted.cover.coverTitles.main).not.toContain("chr-01");
    expect(drafted.platforms.douyin.body).not.toContain("/Users/user/secret.txt");
    // 检查无孤立 UTF-16 高/低代理项
    expect(hasLoneSurrogate(drafted.cover.coverTitles.main)).toBe(false);
    expect(hasLoneSurrogate(drafted.platforms.douyin.title)).toBe(false);
    expect(Array.from(drafted.cover.coverTitles.main).length).toBeLessThanOrEqual(14);
  });
});
