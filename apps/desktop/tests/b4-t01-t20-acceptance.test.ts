import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import type { ExportPlanClip } from "../src/service/export/types.js";
import { startDesktopService } from "../src/service/main.js";
import { readFailureStreak, recordGenerationFailure, shouldStripFailureCode, unlockFailureStreak } from "../src/service/project/failure-streak.js";
import { openProject } from "../src/service/project/open-project.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(desktopRoot, "../..");
const cloudMarketExampleDir = path.join(repoRoot, "examples", "官方示例-云上早市");

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const realFetch = globalThis.fetch;
let restoreFetchSpy: (() => void) | null = null;

beforeEach(() => {
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);
    const parsed = new URL(raw);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      throw new Error(`T01-T20 严格禁止非本地出站外呼：${raw}`);
    }
    return realFetch(input as RequestInfo, init);
  });
  restoreFetchSpy = () => spy.mockRestore();
});

afterEach(async () => {
  restoreFetchSpy?.();
  restoreFetchSpy = null;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function copyCloudMarketExample(prefix = "avw-t-cloud-"): Promise<string> {
  const dir = await makeTempDir(prefix);
  await cp(cloudMarketExampleDir, dir, { recursive: true });
  return dir;
}

async function snapshotTreeDigests(rootDir: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".cranefilm") continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const buf = await readFile(full);
        const st = await stat(full);
        const hash = createHash("sha256").update(buf).digest("hex");
        map.set(path.relative(rootDir, full).replaceAll("\\", "/"), `${hash}:${st.mtimeMs}`);
      }
    }
  }
  await walk(rootDir);
  return map;
}

describe("B4 · 非对话合规与交付安全核心验收", () => {
  it("T-03 早期旧格式项目只读检查零静默写盘", async () => {
    const legacyDir = await makeTempDir("avw-t03-legacy-");
    await mkdir(path.join(legacyDir, "01_概念策划"), { recursive: true });
    await writeFile(path.join(legacyDir, "project.yaml"), "name: legacy-demo\n", "utf8");
    const beforeDigests = await snapshotTreeDigests(legacyDir);

    await expect(openProject(legacyDir)).rejects.toMatchObject({ code: "legacy-or-incomplete-project" });
    const svc = await startDesktopService({ announce: false });
    cleanups.push(() => svc.close());
    const recentRes = await fetch(`http://127.0.0.1:${svc.port}/api/project/check-recent`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ paths: [legacyDir] }),
    });
    const recentJson = (await recentRes.json()) as { ok: boolean; data: { items: Array<{ status: string }> } };
    expect(recentJson.ok).toBe(true);
    expect(recentJson.data.items[0]).toMatchObject({ status: "legacy-or-incomplete-project" });
    expect(await snapshotTreeDigests(legacyDir)).toEqual(beforeDigests);
  });

  it("T-14 D-469 故障剥离（local-save-failed/401/429 不计数）+ 实败 2 次锁定 + 显式解锁", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const dir = await copyCloudMarketExample(`avw-t14-${attempt}-`);
      expect(shouldStripFailureCode("local-save-failed")).toBe(true);
      expect(shouldStripFailureCode("auth-401")).toBe(true);
      expect(shouldStripFailureCode("rate-limit-429")).toBe(true);

      await recordGenerationFailure({ projectRoot: dir, shotId: "shot-002", modality: "image", errorCode: "local-save-failed", summary: "存盘失败" });
      await recordGenerationFailure({ projectRoot: dir, shotId: "shot-002", modality: "image", errorCode: "auth-401", summary: "登录失效" });
      await recordGenerationFailure({ projectRoot: dir, shotId: "shot-002", modality: "image", errorCode: "rate-limit-429", summary: "排队限流" });
      expect((await readFailureStreak(dir, { shotId: "shot-002", modality: "image" })).anyLocked).toBe(false);

      await recordGenerationFailure({ projectRoot: dir, shotId: "shot-002", modality: "image", errorCode: "remote-failed", summary: "主体穿帮1" });
      await recordGenerationFailure({ projectRoot: dir, shotId: "shot-002", modality: "image", errorCode: "remote-failed", summary: "主体穿帮2" });
      expect((await readFailureStreak(dir, { shotId: "shot-002", modality: "image" })).anyLocked).toBe(true);

      await unlockFailureStreak({ projectRoot: dir, shotId: "shot-002", modality: "image", trigger: "user-changed-direction" });
      expect((await readFailureStreak(dir, { shotId: "shot-002", modality: "image" })).anyLocked).toBe(false);
    }
  });

  it("T-20 第 6/7 步红线守门与防泄漏（无转场无配乐 + 剔除搜索关键词行与 chr-/scn- 内部编号）", () => {
    const clips: ExportPlanClip[] = [
      {
        order: 1,
        usageId: "u-1",
        shotId: "shot-001",
        shotKey: "镜头-001",
        storyboardNames: ["分镜-01"],
        clipType: "video",
        fitMode: "contain",
        segmentDirName: "01_镜头-001",
        timelineClipName: "#01_镜头-001_u-1",
        sourceDurationSeconds: 3,
        trimStartSeconds: 0,
        trimEndSeconds: 3,
        effectiveSeconds: 3,
        startSeconds: 0,
        endSeconds: 3,
        stagedMediaAbsolutePath: null,
        packageMediaRelativePath: "./01_镜头-001/001.mp4",
        fileName: "001.mp4",
        audioEnabled: true,
        audioVolume: 1,
        hasAudioStream: true,
        missing: false,
      },
      {
        order: 2,
        usageId: "u-2",
        shotId: "shot-002",
        shotKey: "镜头-002",
        storyboardNames: ["分镜-01"],
        clipType: "video",
        fitMode: "contain",
        segmentDirName: "02_镜头-002",
        timelineClipName: "#02_镜头-002_u-2",
        sourceDurationSeconds: 4,
        trimStartSeconds: 0,
        trimEndSeconds: 4,
        effectiveSeconds: 4,
        startSeconds: 3,
        endSeconds: 7,
        stagedMediaAbsolutePath: null,
        packageMediaRelativePath: "./02_镜头-002/002.mp4",
        fileName: "002.mp4",
        audioEnabled: true,
        audioVolume: 1,
        hasAudioStream: true,
        missing: false,
      },
    ];
    const otio = renderOtioTimeline({ name: "云上早市", fps: 24, aspectRatio: "16:9", clips, subtitles: [] });
    const fcp = renderFcp7Xml({ name: "云上早市", fps: 24, aspectRatio: "16:9", clips });
    expect(otio).not.toMatch(/"OTIO_SCHEMA"\s*:\s*"Transition/iu);
    expect(fcp).not.toContain("<transitionitem");

    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "云上早市修伞匠 chr-000000000000000000000001";
    bundle.platforms.douyin.body = [
      "搜索关键词：东方奇幻, 修伞, 早市",
      "场景：scn-000000000000000000000002",
      "正文：日出前的云上早市，一把黑伞引出往事。",
    ].join("\n");
    const leaks = scanPublishBundleLeaks(bundle);
    expect(leaks.length).toBeGreaterThanOrEqual(2);
    const cleaned = cleanPublishBundleLeaks(bundle);
    expect(cleaned.platforms.douyin.title).not.toContain("chr-000000000000000000000001");
    expect(cleaned.platforms.douyin.body).not.toContain("搜索关键词");
    expect(cleaned.platforms.douyin.body).not.toContain("scn-000000000000000000000002");
    expect(cleaned.platforms.douyin.body).toContain("日出前的云上早市");
  });
});
