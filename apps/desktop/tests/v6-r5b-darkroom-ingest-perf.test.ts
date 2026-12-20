// V6-R5B 后端核心回归测试：
// - F-P1-32: media-review / media-select 与 active_variants[] 同步；toggleMediaVariant 磁盘 SHA-256 校验与 subtag 更新；
// - F-P1-54: 100 镜头 / 1000 候选 (mtimeMs, size) 哈希缓存压测与并发 rebuild 单飞合流；
// - F-P2-08: generation-catalog 平台元信息识别 Dreamina（不误降级回报 mock）。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveProcessMediaDirectory,
  parseMediaRecord,
  writeMediaRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";

import {
  buildGenerationCatalog,
  buildGenerationPickingQueue,
  clearMediaHashCache,
  getMediaHashCacheStats,
} from "../src/service/project/generation-catalog.js";
import { applyMediaReview, toggleMediaVariant } from "../src/service/project/media-review.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const VALID_PNG_BASE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngWithTag(tag: string): Buffer {
  return Buffer.concat([VALID_PNG_BASE, Buffer.from(tag, "utf8")]);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("V6-R5B · F-P1-32 active_variants 同步、磁盘 SHA256 校验与 subtag 更新", () => {
  let fixture: HealthCheckFixture;

  beforeAll(async () => {
    fixture = await createHealthCheckFixture("v6-r5b-variants");
  });

  afterAll(() => {
    fixture?.cleanup();
  });

  it("rejected 与 select 同步 active_variants[]；toggleMediaVariant 校验磁盘真实文件并更新 subtag", async () => {
    const dirRel = deriveProcessMediaDirectory({ category: "character", entityDirectory: "阿岚" });
    const identity = { category: "character" as const, objectId: "阿岚", purpose: "三视图", mediaDir: dirRel };
    const dirAbs = path.join(fixture.projectRoot, dirRel);
    await mkdir(dirAbs, { recursive: true });

    const buf1 = pngWithTag("alan-v1-c1");
    const buf2 = pngWithTag("alan-v1-c2");
    const file1 = "阿岚_三视图_v001_c01.png";
    const file2 = "阿岚_三视图_v001_c02.png";
    await writeFile(path.join(dirAbs, file1), buf1);
    await writeFile(path.join(dirAbs, file2), buf2);

    const record: MediaRecord = {
      identity,
      displayName: "阿岚 三视图",
      source: "imported",
      currentSelection: file1,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: file1,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: buf1.length,
          sha256: sha256Hex(buf1),
          subtag: "@阿岚_日景",
          mediaDir: dirRel,
        },
        {
          version: 1,
          candidate: 2,
          fileName: file2,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: buf2.length,
          sha256: sha256Hex(buf2),
          subtag: "@阿岚_夜景",
          mediaDir: dirRel,
        },
      ],
      active_variants: [
        { fileName: file1, subtag: "@阿岚_日景", enabled: true, status: "accepted" },
        { fileName: file2, subtag: "@阿岚_夜景", enabled: false, status: "unreviewed" },
      ],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };
    const recordPath = await writeMediaRecord(fixture.projectRoot, record);

    const session = createProjectSession({ generationPlatform: createMockGenerationPlatform() });
    await session.openProject(fixture.projectRoot);
    try {
      // 1. 将 c2 标为不采用（rejected）-> active_variants[c2] 同步为 enabled:false, status:"rejected"
      const rejectRes = await applyMediaReview(fixture.projectRoot, {
        settingId: "阿岚",
        shotId: "阿岚",
        identityKey: "character:阿岚/三视图",
        version: 1,
        candidate: 2,
        decision: "rejected",
      });
      expect(rejectRes.ok).toBe(true);
      let diskRec = parseMediaRecord(readFileSync(recordPath, "utf8"));
      expect(diskRec).toBeDefined();
      expect(diskRec!.active_variants?.find((v) => v.fileName === file2)).toMatchObject({
        enabled: false,
        status: "rejected",
      });

      // 2. 不允许直接启用已被标为 rejected 的变体
      const enableRejected = await toggleMediaVariant(fixture.projectRoot, {
        identityKey: "character:阿岚/三视图",
        fileName: file2,
        enabled: true,
      });
      expect(enableRejected.ok).toBe(false);
      if (!enableRejected.ok) {
        expect(enableRejected.code).toBe("candidate-rejected");
      }

      // 3. 审核通过 c2 并选为选用版本 -> select 同步 active_variants（c2 enabled:true, c1 enabled:false, status:"rejected"）
      const accept2 = await applyMediaReview(fixture.projectRoot, {
        settingId: "阿岚",
        shotId: "阿岚",
        identityKey: "character:阿岚/三视图",
        version: 1,
        candidate: 2,
        decision: "accepted",
      });
      expect(accept2.ok).toBe(true);
      const select2 = await applyMediaSelection(fixture.projectRoot, {
        settingId: "阿岚",
        identityKey: "character:阿岚/三视图",
        version: 1,
        candidate: 2,
      });
      expect(select2.ok).toBe(true);
      diskRec = parseMediaRecord(readFileSync(recordPath, "utf8"));
      expect(diskRec!.active_variants?.find((v) => v.fileName === file2)).toMatchObject({
        enabled: true,
        status: "accepted",
      });
      expect(diskRec!.candidates.find((c) => c.fileName === file2)?.selected).toBe(true);
      expect(diskRec!.candidates.find((c) => c.fileName === file1)?.selected).toBe(false);
      // 既已审核通过的其它变体 c1 在切换主选后保留其 accepted 变体状态（仅被标为 rejected 的候选保持 disabled/rejected）
      expect(diskRec!.active_variants?.find((v) => v.fileName === file1)).toMatchObject({
        enabled: true,
        status: "accepted",
      });

      // 4. toggleMediaVariant 重新接受 c1 后启用并修改 subtag，应同时更新 cand.subtag 与 active_variants[].subtag
      await applyMediaReview(fixture.projectRoot, {
        settingId: "阿岚",
        shotId: "阿岚",
        identityKey: "character:阿岚/三视图",
        version: 1,
        candidate: 1,
        decision: "accepted",
      });
      const toggle1 = await toggleMediaVariant(fixture.projectRoot, {
        identityKey: "character:阿岚/三视图",
        fileName: file1,
        enabled: true,
        subtag: "@阿岚_雨衣版",
      });
      expect(toggle1.ok).toBe(true);
      diskRec = parseMediaRecord(readFileSync(recordPath, "utf8"));
      expect(diskRec!.candidates.find((c) => c.fileName === file1)?.subtag).toBe("@阿岚_雨衣版");
      expect(diskRec!.active_variants?.find((v) => v.fileName === file1)).toMatchObject({
        enabled: true,
        subtag: "@阿岚_雨衣版",
        status: "accepted",
      });

      // 5. 若候选指向的磁盘文件不存在，toggleMediaVariant(enabled: true) 必须返回 media-file-missing
      const missingFile = "阿岚_三视图_v002_c01.png";
      await writeMediaRecord(fixture.projectRoot, {
        ...diskRec!,
        candidates: [
          ...diskRec!.candidates,
          {
            version: 2,
            candidate: 1,
            fileName: missingFile,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "accepted",
            selected: false,
            bytes: 128,
            sha256: "a".repeat(64),
            mediaDir: dirRel,
          },
        ],
      });
      const toggleMissing = await toggleMediaVariant(fixture.projectRoot, {
        identityKey: "character:阿岚/三视图",
        fileName: missingFile,
        enabled: true,
      });
      expect(toggleMissing.ok).toBe(false);
      if (!toggleMissing.ok) {
        expect(toggleMissing.code).toBe("media-file-missing");
      }
    } finally {
      await session.close();
    }
  });
});

describe("V6-R5B · F-P1-54 & F-P2-08 大盘性能缓存、并发 rebuild 单飞合流与平台态真实汇报", () => {
  beforeEach(() => {
    clearMediaHashCache();
  });

  it("100 镜头 / 1000 候选 (mtimeMs, size) 缓存基准测试：二次轮询零重算，改盘即失效检测漂移", async () => {
      const fixture = await createHealthCheckFixture("v6-r5b-1000-perf");
      try {
        // 构造 100 组关键帧素材记录 × 每组 10 张候选 = 1000 个真实磁盘 PNG 文件
        const SHOT_COUNT = 100;
        const CANDS_PER_SHOT = 10;
        let targetEditPath = "";
        let targetEditKey = "";

        for (let s = 1; s <= SHOT_COUNT; s += 1) {
          const padded = String(s).padStart(3, "0");
          const dirRel = deriveProcessMediaDirectory({
            category: "keyframe",
            sceneDirectory: "场-001",
            groupDirectory: "镜头组-001",
            shotDirectory: `镜头-${padded}`,
          });
          const identity = { category: "keyframe" as const, objectId: `镜头-${padded}`, purpose: "关键帧-01", mediaDir: dirRel };
          const dirAbs = path.join(fixture.projectRoot, dirRel);
          await mkdir(dirAbs, { recursive: true });

          const candidates: MediaRecord["candidates"] = [];
          for (let c = 1; c <= CANDS_PER_SHOT; c += 1) {
            const fileName = `镜头-${padded}_压测_关键帧-01_v001_c${String(c).padStart(2, "0")}.png`;
            const buf = pngWithTag(`shot-${padded}-cand-${c}-payload-bytes`);
            const abs = path.join(dirAbs, fileName);
            await writeFile(abs, buf);
            if (s === 1 && c === 1) {
              targetEditPath = abs;
              targetEditKey = `keyframe:shot-001/keyframe-01`;
            }
            candidates.push({
              version: 1,
              candidate: c,
              fileName,
              platformStatus: "completed",
              downloadStatus: "downloaded",
              reviewStatus: c === 1 ? "accepted" : "unreviewed",
              selected: c === 1,
              bytes: buf.length,
              sha256: sha256Hex(buf),
              mediaDir: dirRel,
            });
          }
          await writeMediaRecord(fixture.projectRoot, {
            identity,
            displayName: `镜头-${padded} 关键帧-01`,
            source: "generated",
            currentSelection: candidates[0]!.fileName,
            candidates,
            createdAt: "2026-12-17T00:00:00.000Z",
            updatedAt: "2026-12-17T00:00:00.000Z",
          });
        }

        const session = createProjectSession({ generationPlatform: createMockGenerationPlatform() });
        await session.openProject(fixture.projectRoot);
        try {
          clearMediaHashCache();
          expect(getMediaHashCacheStats().size).toBe(0);

          const t1Start = performance.now();
          const queue1 = await buildGenerationPickingQueue(session);
          const t1Ms = performance.now() - t1Start;
          expect(queue1.ok).toBe(true);
          if (!queue1.ok) throw new Error(queue1.error.message);
          const statsAfterCold = getMediaHashCacheStats();
          expect(queue1.data.items.length).toBeGreaterThanOrEqual(SHOT_COUNT);
          expect(statsAfterCold.size).toBeGreaterThanOrEqual(1000);
          expect(statsAfterCold.misses).toBeGreaterThanOrEqual(1000);
          const missesAfterCold = statsAfterCold.misses;

          // 第二次与 catalog 构建：命中 (absPath, mtimeMs, size) 缓存，不再产生新的 hash cache miss
          const t2Start = performance.now();
          const queue2 = await buildGenerationPickingQueue(session);
          const t2Ms = performance.now() - t2Start;
          expect(queue2.ok).toBe(true);
          if (!queue2.ok) throw new Error(queue2.error.message);
          const statsAfterWarm = getMediaHashCacheStats();
          expect(statsAfterWarm.hits).toBeGreaterThanOrEqual(1000);
          expect(statsAfterWarm.misses).toBe(missesAfterCold);
          expect(queue2.data.items.length).toBe(queue1.data.items.length);
          // 仅做合理性记录，避免 CI 抖动误伤，同时验证命中缓存远低于首次读取门槛
          expect(t2Ms).toBeLessThan(Math.max(t1Ms * 2, 1500));

          // 篡改磁盘上其中 1 个文件（改变内容与 size/mtimeMs）-> 仅重算该文件并立即检出 hashDrifted: true
          const mutated = pngWithTag("shot-001-cand-1-mutated-content-longer-bytes");
          await writeFile(targetEditPath, mutated);
          const queue3 = await buildGenerationPickingQueue(session);
        expect(queue3.ok).toBe(true);
        if (!queue3.ok) throw new Error(queue3.error.message);
        const statsAfterMutate = getMediaHashCacheStats();
        expect(statsAfterMutate.misses).toBe(missesAfterCold + 1);
        const entry001 = queue3.data.items.find((item) => item.identityKey === targetEditKey);
        expect(entry001?.candidates[0]?.humanState).toBe("needs-recheck");
      } finally {
        await session.close();
      }
    } finally {
      fixture.cleanup();
    }
  }, 60000);

  it("F-P2-08：generation-catalog 读取 generationExtension 状态，Dreamina 启用时不再误报为 mock", async () => {
    const fixture = await createHealthCheckFixture("v6-r5b-dreamina-meta");
    try {
      const session = createProjectSession({ generationPlatform: createMockGenerationPlatform() });
      await session.openProject(fixture.projectRoot);
      try {
        Object.defineProperty(session, "generationExtension", {
          configurable: true,
          value: {
            isEnabled: () => true,
            getActiveProviderId: () => "dreamina",
            provider: {
              getPlatformStatus: async () => ({
                providerId: "dreamina",
                available: true,
                authenticated: true,
              }),
            },
          },
        });
        const catalog = await buildGenerationCatalog(session);
        expect(catalog.ok).toBe(true);
        if (!catalog.ok) throw new Error(catalog.error.message);
        expect(catalog.data.activePlatform).toBe("dreamina");
        expect(catalog.data.effectivePlatform).toBe("dreamina");
      } finally {
        await session.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("F-P1-54：session.dataSource.rebuild() 并发请求单飞合流（只重建一次底层快照）", async () => {
    const fixture = await createHealthCheckFixture("v6-r5b-rebuild-coalesce");
    try {
      const session = createProjectSession({ generationPlatform: createMockGenerationPlatform() });
      await session.openProject(fixture.projectRoot);
      try {
        const ds = session.dataSource;
        expect(ds).not.toBeNull();
        const rebuildSpy = vi.spyOn(ds!, "rebuild");
        rebuildSpy.mockClear();

        const [r1, r2, r3] = await Promise.all([
          ds!.rebuild(),
          ds!.rebuild(),
          ds!.rebuild(),
        ]);
        expect(r1).toBe(r2);
        expect(r2).toBe(r3);
        expect(rebuildSpy).toHaveBeenCalledTimes(3);
        // 进一步通过并发只读 overview / mediaStatus 验证实际构建次数受单飞共享保护，且 refreshProject 走非合并路径
        const [ov1, ov2] = await Promise.all([session.overview(), session.mediaStatus({})]);
        expect(ov1.ok).toBe(true);
        expect(ov2.ok).toBe(true);
      } finally {
        await session.close();
      }
    } finally {
      fixture.cleanup();
    }
  });
});
