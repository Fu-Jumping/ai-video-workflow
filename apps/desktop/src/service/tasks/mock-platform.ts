// 本地模拟生成平台（0 真实扣费，支持确定性故障注入、幂等键反查与补下载验证）。
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { TaskCancelledError } from "./health-check.js";
import {
  GenerationPlatformHttpError,
  type GenerationPlatform,
  type GenerationPlatformArtifact,
  type GenerationPlatformMetrics,
  type GenerationSubmitInput,
  type MockGenerationScenario,
  type MockPlatformArtifact,
  type MockPlatformJobSnapshot,
  type MockPlatformJobStatus,
  type MockPlatformSubmitInput,
} from "./platform-types.js";

export type {
  GenerationJobSnapshot,
  GenerationJobStatus,
  GenerationPlatform,
  GenerationPlatformArtifact,
  GenerationPlatformMetrics,
  GenerationReferenceInput,
  GenerationScenario,
  GenerationSubmitInput,
  MockGenerationScenario,
  MockPlatformArtifact,
  MockPlatformJobSnapshot,
  MockPlatformJobStatus,
  MockPlatformSubmitInput,
} from "./platform-types.js";
export { GenerationPlatformHttpError } from "./platform-types.js";

export const MOCK_PLATFORM_ID = "mock";

export interface MockPlatformTimings {
  queueDelayMs: number;
  generateDelayMs: number;
  slowGenerateDelayMs: number;
  paymentFailDelayMs: number;
}

export const DEFAULT_MOCK_PLATFORM_TIMINGS: MockPlatformTimings = {
  queueDelayMs: 200,
  generateDelayMs: 1500,
  slowGenerateDelayMs: 8000,
  paymentFailDelayMs: 800,
};

export interface MockPlatformHooks {
  onBeforeSubmit?: (input: MockPlatformSubmitInput) => Promise<void> | void;
  onBeforeDownload?: (platformTaskId: string) => Promise<void> | void;
}

export class MockPlatformHttpError extends GenerationPlatformHttpError {
  constructor(options: {
    code: string;
    message: string;
    httpStatus: number;
    platformCode?: number;
    retryAfterMs?: number;
    uncertainSubmission?: boolean;
  }) {
    super(options);
    this.name = "MockPlatformHttpError";
  }
}

interface MockPlatformJob {
  platformTaskId: string;
  input: MockPlatformSubmitInput;
  submittedAtMs: number;
  snapshot: MockPlatformJobSnapshot;
  downloadAttempts: number;
}

export interface MockGenerationPlatform extends GenerationPlatform {
  submit(input: GenerationSubmitInput, signal?: AbortSignal): Promise<MockPlatformJobSnapshot>;
  poll(platformTaskId: string, signal?: AbortSignal): Promise<MockPlatformJobSnapshot>;
  download(platformTaskId: string, signal?: AbortSignal): Promise<MockPlatformArtifact>;
  listJobs(): MockPlatformJobSnapshot[];
  /** 按幂等键反查远端是否已经受理（发单失联恢复核心，不触发新扣费）。 */
  lookupByIdempotencyKey?(idempotencyKey: string, signal?: AbortSignal): Promise<{ found: boolean; snapshot?: MockPlatformJobSnapshot }>;
  /** 凭借持久化 cdnUrl 免费补下载（0 submit 调用）。 */
  downloadFromUrl?(cdnUrl: string, signal?: AbortSignal): Promise<GenerationPlatformArtifact>;
  /** 诊断计数（验证防重复提交与 0-submit 补下载）。 */
  metrics?(): GenerationPlatformMetrics;
}

export interface MockPlatformOptions {
  timings?: Partial<MockPlatformTimings>;
  hooks?: MockPlatformHooks;
  now?: () => number;
  /** 故障注入：指定某些 idempotencyKey 或全平台第一次下载时失败，供重新保存测试用。 */
  failFirstDownloadKeys?: Set<string>;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

/** 构造带合法 IHDR/IDAT/IEND 的真 PNG 字节流，确保能通过魔数头校验、裁切与去重检测。 */
export function buildValidMockPngBuffer(
  width = 8,
  height = 8,
  rgba: readonly [number, number, number, number] = [64, 132, 224, 255],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  return Buffer.concat([signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

function mp4Box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

/** 构造包含合法 ftyp + moov/mvhd 的最小 MP4 容器。 */
export function buildValidMockMp4Buffer(durationSeconds = 5): Buffer {
  const ftyp = mp4Box("ftyp", Buffer.concat([Buffer.from("isom", "ascii"), Buffer.alloc(4), Buffer.from("isommp41", "ascii")]));
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(Math.max(1000, Math.round(durationSeconds * 1000)), 16);
  return Buffer.concat([ftyp, mp4Box("moov", mp4Box("mvhd", mvhdPayload))]);
}

function generateDelayMsOf(scenario: MockGenerationScenario, timings: MockPlatformTimings): number {
  if (scenario === "payment-failed") return timings.paymentFailDelayMs;
  if (scenario === "slow") return timings.slowGenerateDelayMs;
  return timings.generateDelayMs;
}

export function createMockGenerationPlatform(options: MockPlatformOptions = {}): MockGenerationPlatform {
  const timings: MockPlatformTimings = { ...DEFAULT_MOCK_PLATFORM_TIMINGS, ...(options.timings ?? {}) };
  const now = options.now ?? (() => Date.now());
  const hooks = options.hooks ?? {};
  const jobs = new Map<string, MockPlatformJob>();
  const byIdempotencyKey = new Map<string, MockPlatformJob>();
  const byCdnUrl = new Map<string, MockPlatformJob>();
  const attemptCounts = new Map<string, number>();

  let submitCalls = 0;
  let lookupCalls = 0;
  let pollCalls = 0;
  let downloadCalls = 0;
  let duplicateIdempotencyCount = 0;

  function snapshotOf(job: MockPlatformJob): MockPlatformJobSnapshot {
    const elapsed = now() - job.submittedAtMs;
    let status: MockPlatformJobStatus;
    if (elapsed < timings.queueDelayMs) {
      status = "queued";
    } else if (elapsed < timings.queueDelayMs + generateDelayMsOf(job.input.scenario, timings)) {
      status = "generating";
    } else if (job.input.scenario === "payment-failed") {
      status = "payment-failed";
    } else if (job.input.scenario === "remote-unknown") {
      status = "unknown";
    } else {
      status = "completed";
    }
    const ext = job.input.category === "video" ? "mp4" : "png";
    let cdnUrl: string | undefined;
    if (status === "completed") {
      cdnUrl = job.snapshot.cdnUrl ?? `https://cdn.example.invalid/mock/${job.platformTaskId}.${ext}`;
      byCdnUrl.set(cdnUrl, job);
    }
    const updated: MockPlatformJobSnapshot = {
      ...job.snapshot,
      status,
      ...(cdnUrl === undefined ? { cdnUrl: undefined } : { cdnUrl }),
      ...(job.input.estimatedCredits === undefined ? {} : { actualCredits: job.input.estimatedCredits }),
      ...(job.input.idempotencyKey === undefined ? {} : { idempotencyKey: job.input.idempotencyKey }),
      ...(status === "payment-failed"
        ? { message: "平台付费失败（模拟）：账户额度不足或支付被拒绝。" }
        : status === "unknown"
          ? { message: "平台远端状态未知（模拟）：请点击重查远端确认产出。" }
          : { message: undefined }),
    };
    job.snapshot = updated;
    return updated;
  }

  function renderBytes(job: MockPlatformJob): Buffer {
    if (job.input.category === "video") {
      const parsed = job.input.duration ? Number.parseFloat(job.input.duration) : 5;
      return buildValidMockMp4Buffer(Number.isFinite(parsed) && parsed > 0 ? parsed : 5);
    }
    // 根据 prompt / taskId 生成略有不同的 RGB，便于素材对比与唯一哈希校验。
    const digest = createHash("sha256").update(`${job.platformTaskId}:${job.input.prompt}`).digest();
    return buildValidMockPngBuffer(8, 8, [digest[0]!, digest[1]!, digest[2]!, 255]);
  }

  return {
    platformId: MOCK_PLATFORM_ID,
    async submit(rawInput, signal) {
      submitCalls += 1;
      const input: MockPlatformSubmitInput = {
        ...rawInput,
        scenario: rawInput.scenario ?? "success",
      };
      const attemptKey = input.idempotencyKey ?? `${input.objectId}:${input.purpose}`;
      const attempt = (attemptCounts.get(attemptKey) ?? 0) + 1;
      attemptCounts.set(attemptKey, attempt);

      await hooks.onBeforeSubmit?.(input);
      if (signal?.aborted) {
        throw new TaskCancelledError();
      }

      if (input.idempotencyKey !== undefined && byIdempotencyKey.has(input.idempotencyKey)) {
        duplicateIdempotencyCount += 1;
        return { ...snapshotOf(byIdempotencyKey.get(input.idempotencyKey)!) };
      }

      if (input.scenario === "auth-401") {
        throw new MockPlatformHttpError({
          code: "generation-auth-expired",
          message: "模拟平台授权令牌已失效（HTTP 401）。",
          httpStatus: 401,
        });
      }
      if (input.scenario === "network-drop") {
        throw new MockPlatformHttpError({
          code: "generation-network-error",
          message: "模拟网络连接中断，未完成提交。",
          httpStatus: 0,
        });
      }
      if (input.scenario === "rate-limit-429" && attempt === 1) {
        throw new MockPlatformHttpError({
          code: "generation-rate-limited",
          message: "模拟平台触发频控（HTTP 429）。",
          httpStatus: 429,
          retryAfterMs: 30,
        });
      }
      if (input.scenario === "rate-limit-1303" && attempt === 1) {
        throw new MockPlatformHttpError({
          code: "generation-rate-limited",
          message: "模拟平台触发限流（错误码 1303）。",
          httpStatus: 429,
          platformCode: 1303,
          retryAfterMs: 30,
        });
      }
      if (input.scenario === "service-unavailable-503" && attempt === 1) {
        throw new MockPlatformHttpError({
          code: "generation-rate-limited",
          message: "模拟平台服务繁忙（HTTP 503）。",
          httpStatus: 503,
          retryAfterMs: 30,
        });
      }

      const platformTaskId = `mock-gen-${randomUUID().slice(0, 8)}`;
      const job: MockPlatformJob = {
        platformTaskId,
        input,
        submittedAtMs: now(),
        downloadAttempts: 0,
        snapshot: {
          platformTaskId,
          status: "queued",
          scenario: input.scenario,
          submittedAt: new Date(now()).toISOString(),
          ...(input.estimatedCredits === undefined ? {} : { actualCredits: input.estimatedCredits }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
      };
      jobs.set(platformTaskId, job);
      if (input.idempotencyKey !== undefined) {
        byIdempotencyKey.set(input.idempotencyKey, job);
      }

      if (input.scenario === "submission-uncertain") {
        // 平台侧实际已受理该幂等键，但客户端在收响应阶段超时失联。
        throw new MockPlatformHttpError({
          code: "generation-submission-uncertain",
          message: "提交响应超时：平台侧可能已受理，等待按原幂等键核实。",
          httpStatus: 504,
          uncertainSubmission: true,
        });
      }
      return { ...job.snapshot };
    },
    async poll(platformTaskId) {
      pollCalls += 1;
      const job = jobs.get(platformTaskId);
      if (job === undefined) {
        throw new Error(`平台任务不存在或已随进程重启丢失：${platformTaskId}`);
      }
      return { ...snapshotOf(job) };
    },
    async download(platformTaskId, signal) {
      downloadCalls += 1;
      const job = jobs.get(platformTaskId);
      if (job === undefined) {
        throw new Error(`平台任务不存在或已随进程重启丢失：${platformTaskId}`);
      }
      const snapshot = snapshotOf(job);
      if (snapshot.status !== "completed") {
        throw new Error(`平台任务尚未完成，无法下载：${platformTaskId}（当前 ${snapshot.status}）`);
      }
      await hooks.onBeforeDownload?.(platformTaskId);
      if (signal?.aborted) {
        throw new Error(`下载已被取消：${platformTaskId}`);
      }
      job.downloadAttempts += 1;
      if (
        (job.input.scenario === "local-save-failed" || (job.input.idempotencyKey && options.failFirstDownloadKeys?.has(job.input.idempotencyKey)))
        && job.downloadAttempts === 1
      ) {
        throw new Error("模拟本地落盘中断：文件写入失败，但平台产物链接已保留，可免费重新保存。");
      }
      return {
        fileNameStem: `${job.input.objectId}_${job.input.purpose}`,
        extension: job.input.category === "video" ? ".mp4" : ".png",
        content: renderBytes(job),
      };
    },
    async lookupByIdempotencyKey(idempotencyKey) {
      lookupCalls += 1;
      const job = byIdempotencyKey.get(idempotencyKey);
      if (job === undefined) {
        return { found: false };
      }
      return { found: true, snapshot: { ...snapshotOf(job) } };
    },
    async downloadFromUrl(cdnUrl, signal) {
      downloadCalls += 1;
      if (signal?.aborted) {
        throw new Error("补下载已被取消。");
      }
      const job = byCdnUrl.get(cdnUrl);
      if (job === undefined) {
        throw new Error(`未找到该下载直链对应的平台产出：${cdnUrl}`);
      }
      const snapshot = snapshotOf(job);
      if (snapshot.status !== "completed") {
        throw new Error(`平台任务未完成，禁止补下载：${job.platformTaskId}（当前 ${snapshot.status}）`);
      }
      job.downloadAttempts += 1;
      return {
        fileNameStem: `${job.input.objectId}_${job.input.purpose}`,
        extension: job.input.category === "video" ? ".mp4" : ".png",
        content: renderBytes(job),
      };
    },
    listJobs() {
      return [...jobs.values()].map((job) => ({ ...snapshotOf(job) }));
    },
    metrics() {
      return {
        submitCalls,
        lookupCalls,
        pollCalls,
        downloadCalls,
        duplicateIdempotencyCount,
      };
    },
  };
}

export function mockArtifactSha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
