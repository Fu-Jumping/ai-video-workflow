// A1-12 缓存代数竞态回归测试：慢查询 P1 在 invalidateExternalReviewCache 之后才完成，
// 绝不覆写新缓存，也绝不把新一代在途查询 P2 从 unpushedInFlight 误删。
import { describe, expect, it, vi } from "vitest";
import type { ExternalReviewBatch } from "ai-video-workflow/lib/review-queue";

const mockState = vi.hoisted(() => ({
  detectImpl: vi.fn((..._args: unknown[]) => Promise.resolve(null as ExternalReviewBatch | null)),
  listBatchesImpl: vi.fn(async (..._args: unknown[]) => [] as ExternalReviewBatch[]),
}));

vi.mock("ai-video-workflow/lib/review-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai-video-workflow/lib/review-queue")>();
  return {
    ...actual,
    detectUnpushedChanges: (...args: unknown[]) => mockState.detectImpl(...args),
    listExternalReviewBatches: (...args: unknown[]) => mockState.listBatchesImpl(...args),
  };
});

import {
  countPendingExternalReviewBatches,
  invalidateExternalReviewCache,
} from "../src/service/project/external-review-service.js";

function makeFakeUnpushedBatch(): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId: "__unpushed__",
    source: "unpushed-catchall",
    status: "pending",
    title: "未推送的直接改动",
    summary: "stale",
    createdAt: new Date().toISOString(),
    checks: {
      verifyIssueCount: 0,
      lintWarningCount: 0,
      staleCount: 0,
      verifyIssues: [],
      lintWarnings: [],
      staleItems: [],
    },
    files: [],
  };
}

describe("A1-12: detectUnpushedCached 缓存代数防竞态", () => {
  it("失效前的慢查询 P1 后返回时不污染新缓存、不误删在途新查询 P2", async () => {
    const projectRoot = process.platform === "win32" ? "E:\\virtual-a1-12-race\\proj" : "/tmp/virtual-a1-12-race/proj";
    invalidateExternalReviewCache(projectRoot);

    let resolveP1!: (val: ExternalReviewBatch | null) => void;
    let resolveP2!: (val: ExternalReviewBatch | null) => void;
    const p1Promise = new Promise<ExternalReviewBatch | null>((resolve) => {
      resolveP1 = resolve;
    });
    const p2Promise = new Promise<ExternalReviewBatch | null>((resolve) => {
      resolveP2 = resolve;
    });

    mockState.detectImpl
      .mockReturnValueOnce(p1Promise)
      .mockReturnValueOnce(p2Promise)
      .mockResolvedValue(null);

    // 1. 发起慢查询 P1（旧代数，准备返回过期的 1 条未推送）
    const caller1 = countPendingExternalReviewBatches(projectRoot);
    await vi.waitFor(() => expect(mockState.detectImpl).toHaveBeenCalledTimes(1));

    // 2. P1 尚未完成时，执行 keep/revert/refresh 触发缓存失效
    invalidateExternalReviewCache(projectRoot);

    // 3. 发起新代数查询 P2（同时发起 P2b 应复用 P2 在途 Promise）
    const caller2a = countPendingExternalReviewBatches(projectRoot);
    await vi.waitFor(() => expect(mockState.detectImpl).toHaveBeenCalledTimes(2));

    // 4. 慢查询 P1 此时才返回过期数据 -> 不得写入缓存、不得删掉 P2 的 in-flight 记录
    resolveP1(makeFakeUnpushedBatch());
    await expect(caller1).resolves.toBe(1);

    // 若 P1 误删了 unpushedInFlight，这里会触发第 3 次 detectImpl；正确实现应仍复用 P2（总计仅 2 次）
    const caller2b = countPendingExternalReviewBatches(projectRoot);
    expect(mockState.detectImpl).toHaveBeenCalledTimes(2);

    // 5. P2 返回最新空结果 0 -> caller2a/2b 均得 0，且后续查询命中新缓存仍得 0（未被 P1 污染）
    resolveP2(null);
    await expect(caller2a).resolves.toBe(0);
    await expect(caller2b).resolves.toBe(0);

    const caller3 = await countPendingExternalReviewBatches(projectRoot);
    expect(caller3).toBe(0);
    expect(mockState.detectImpl).toHaveBeenCalledTimes(2);
  });
});
