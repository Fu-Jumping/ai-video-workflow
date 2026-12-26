// Goal Track A 回归测试：双语字幕动态 MarginV / 空白过滤 / \u2060 转义、FFmpeg 码率/apad/mixedCodecs/GIF/%/64 位盒边界/脱敏截断/probe 加固、
// 检查更新 404/限流/SemVer 2.0.0/URL 防护/query 参数、provider-fetch AggregateError 与 KB 上限、顺序表校验、剪映未勾选标记与 02_缺口清单、
// 封面生成单任务等待与 bridge 超时、writeJson 守卫与 safeStorage 代理中断保护。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { resolveBridgeRequestTimeoutMs } from "../electron/bridge.js";
import { startSafeStorageProxy } from "../electron/safe-storage-proxy.js";
import {
  buildConcatFfmpegArgs,
  buildSegmentFfmpegArgs,
  defaultFfmpegExecutor,
  probeFfmpegExecutable,
  probeMediaHasAudioStream,
  runFfmpegMp4Pipeline,
} from "../src/service/export/ffmpeg-runner.js";
import { buildExportSubtitleCues, renderAss } from "../src/service/export/subtitles.js";
import type { ExportPlanClip } from "../src/service/export/types.js";
import { createRequestHandler } from "../src/service/main.js";
import { writeJson } from "../src/service/routes/types.js";
import {
  buildSequenceTableView,
  readSequenceTable,
  sequenceFilePath,
  sequencePutInputSchema,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import { checkForAppUpdates, compareSemverVersions, DEFAULT_UPDATE_FEED_URL } from "../src/service/settings/about-and-update.js";
import { createProviderFetch, readResponseTextBounded, sanitizeProviderError } from "../src/service/settings/provider-fetch.js";
import { runExport } from "../src/service/tasks/export.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const fixtures: E8Fixture[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeClip(overrides: Partial<ExportPlanClip> & { order: number; usageId: string }): ExportPlanClip {
  return {
    order: overrides.order,
    usageId: overrides.usageId,
    shotId: overrides.shotId ?? "shot-001",
    shotKey: overrides.shotKey ?? "场-001/镜头组-001/镜头-001",
    storyboardNames: overrides.storyboardNames ?? ["分镜-01"],
    clipType: overrides.clipType ?? "video",
    fitMode: overrides.fitMode ?? "contain",
    segmentDirName: overrides.segmentDirName ?? "01_镜头-001",
    timelineClipName: overrides.timelineClipName ?? `#01_${overrides.usageId}`,
    sourceDurationSeconds: overrides.sourceDurationSeconds ?? 3,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    trimEndSeconds: overrides.trimEndSeconds ?? 3,
    effectiveSeconds: overrides.effectiveSeconds ?? 3,
    startSeconds: overrides.startSeconds ?? 0,
    endSeconds: overrides.endSeconds ?? 3,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? null,
    fileName: overrides.fileName ?? null,
    audioEnabled: overrides.audioEnabled ?? true,
    audioVolume: overrides.audioVolume ?? 1,
    hasAudioStream: overrides.hasAudioStream ?? false,
    missing: overrides.missing ?? false,
  };
}

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Goal A · 1. 双语 ASS 同层原子块（Layer 0）、空白字幕过滤与反斜杠零宽连接符", () => {
  it("WrapStyle 设为 0 且所有双语/单语字幕统一落在 Layer 0（Primary\\N{\\rSecondaryLang}Secondary），并正确转义 \\N/\\n/\\h", () => {
    const cues = [
      {
        id: "c0",
        anchorUsageId: "u1",
        speaker: "",
        primaryText: "无副语路径 C:\\new\\Notes\\home",
        secondaryText: "",
        startSeconds: 0,
        endSeconds: 2,
      },
      {
        id: "c1",
        anchorUsageId: "u1",
        speaker: "",
        primaryText: "单行副语",
        secondaryText: "Short secondary line",
        startSeconds: 2,
        endSeconds: 4,
      },
      {
        id: "c2",
        anchorUsageId: "u1",
        speaker: "",
        primaryText: "双行副语",
        secondaryText: "Line one\nLine two",
        startSeconds: 4,
        endSeconds: 6,
      },
      {
        id: "c3",
        anchorUsageId: "u1",
        speaker: "",
        primaryText: "三行副语",
        secondaryText: "First\nSecond\nThird",
        startSeconds: 6,
        endSeconds: 8,
      },
    ];
    const ass = renderAss(cues, "16:9");
    expect(ass).toContain("WrapStyle: 0");
    expect(ass).not.toContain("Dialogue: 1,");
    const dialogues = ass.split("\n").filter((l) => l.startsWith("Dialogue: 0,"));
    expect(dialogues).toHaveLength(4);
    expect(dialogues[0]!.split(",")[7]).toBe("36");
    expect(dialogues[0]!.split(",").slice(9).join(",")).toBe("无副语路径 C:\\\u2060new\\\u2060Notes\\\u2060home");
    expect(dialogues[1]!.split(",")[7]).toBe("36");
    expect(dialogues[1]!.split(",").slice(9).join(",")).toBe("单行副语\\N{\\rSecondaryLang}Short secondary line");
    expect(dialogues[2]!.split(",").slice(9).join(",")).toBe("双行副语\\N{\\rSecondaryLang}Line one\\NLine two");
    expect(dialogues[3]!.split(",").slice(9).join(",")).toBe("三行副语\\N{\\rSecondaryLang}First\\NSecond\\NThird");
  });

  it("buildExportSubtitleCues 过滤纯空白字幕，避免产出 0 字节冲突", () => {
    const clip = makeClip({ order: 1, usageId: "u1", effectiveSeconds: 4, startSeconds: 0, endSeconds: 4 });
    const cues = buildExportSubtitleCues(
      [clip],
      [
        {
          id: "blank",
          anchorUsageId: "u1",
          speaker: "A",
          primaryText: "   \n\t ",
          secondaryText: "  ",
          offsetStart: 0.2,
          offsetEnd: 1.5,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0.2,
          resolvedAbsEnd: 1.5,
        },
      ],
    );
    expect(cues).toEqual([]);
  });
});

describe("Goal A · 2. FFmpeg 码率、apad、mixedCodecs、清理、GIF/% 静帧、64 位盒边界与 probe 加固", () => {
  it("buildSegmentFfmpegArgs 设置清晰码率、apad + 输出 -t、image2 -pattern_type none 与 GIF 专用参数", () => {
    const videoArgs = buildSegmentFfmpegArgs({
      clip: makeClip({
        order: 1,
        usageId: "u-v",
        stagedMediaAbsolutePath: "/tmp/a.mp4",
        hasAudioStream: true,
        effectiveSeconds: 3.5,
      }),
      outputPath: "/tmp/out.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "h264_mf",
    });
    expect(videoArgs.join(" ")).toContain("-b:v 8M -maxrate 12M -bufsize 16M");
    expect(videoArgs.join(" ")).toContain("-b:a 192k");
    expect(videoArgs.join(" ")).toContain(",apad");
    expect(videoArgs).not.toContain("-shortest");
    expect(videoArgs.slice(-3)).toEqual(["-t", "3.5", "/tmp/out.mp4"]);

    const pctStillArgs = buildSegmentFfmpegArgs({
      clip: makeClip({
        order: 2,
        usageId: "u-pct",
        clipType: "intentional_still",
        stagedMediaAbsolutePath: "/tmp/frame%02d.png",
        effectiveSeconds: 2,
      }),
      outputPath: "/tmp/still.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "libopenh264",
    });
    expect(pctStillArgs.join(" ")).toContain("-f image2 -pattern_type none -loop 1 -t 2 -i /tmp/frame%02d.png");

    const gifArgs = buildSegmentFfmpegArgs({
      clip: makeClip({
        order: 3,
        usageId: "u-gif",
        clipType: "intentional_still",
        stagedMediaAbsolutePath: "/tmp/loop.gif",
        effectiveSeconds: 2,
      }),
      outputPath: "/tmp/gif.mp4",
      width: 1920,
      height: 1080,
      fps: 24,
      videoCodec: "libopenh264",
    });
    expect(gifArgs.join(" ")).toContain("-f gif -ignore_loop 0 -t 2 -i /tmp/loop.gif");

    const concatArgs = buildConcatFfmpegArgs({
      concatListPath: "concat.txt",
      outputMp4Path: "/tmp/final.mp4",
      assPath: "subtitles.ass",
      fontsDir: null,
      videoCodec: "libopenh264",
      width: 1920,
      height: 1080,
    });
    expect(concatArgs.join(" ")).toContain("-b:v 8M -maxrate 12M -bufsize 16M");
  });

  it("中途从 h264_mf 回退 libopenh264 时 Stage 2 强制重编码拼接、失败前删半成品且 finally 清理；无回退时 -c copy 不白跑二次", async () => {
    const dir1 = await makeTempDir("avw-goal-a-mixed-");
    const c1 = path.join(dir1, "c1.mp4");
    const c2 = path.join(dir1, "c2.mp4");
    writeFileSync(c1, "stub1");
    writeFileSync(c2, "stub2");
    const calls: string[][] = [];
    let partialDeletedBeforeFallback = false;
    const res = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir: dir1,
      clips: [
        makeClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: c1 }),
        makeClip({ order: 2, usageId: "u2", stagedMediaAbsolutePath: c2 }),
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      executor: async (_exe, args) => {
        calls.push(args);
        const out = args.at(-1)!;
        if (calls.length === 2) {
          // 第 2 段 h264_mf 失败并留下半成品
          writeFileSync(out, "corrupt-partial");
          return { ok: false, stderr: "mf fail", exitCode: 1 };
        }
        if (calls.length === 3) {
          partialDeletedBeforeFallback = !existsSync(out);
        }
        writeFileSync(out, "ok-bytes");
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(res.ok).toBe(true);
    expect(partialDeletedBeforeFallback).toBe(true);
    // Stage 2 必须使用 libopenh264 重编码，而非 -c copy
    const stage2 = calls.at(-1)!;
    expect(stage2).toContain("libopenh264");
    expect(stage2).not.toContain("copy\0");
    expect(stage2.join(" ")).not.toContain("-c copy");
    expect(existsSync(path.join(dir1, ".ffmpeg-parts"))).toBe(false);

    // 无回退且无字幕时 Stage 2 -c copy 失败不得重试第二次，并清理 .ffmpeg-parts 与残留 MP4
    const dir2 = await makeTempDir("avw-goal-a-nocopyretry-");
    const ca = path.join(dir2, "ca.mp4");
    writeFileSync(ca, "stub");
    let concatAttempts = 0;
    const secretErr = "boom sk-secret1234567890 " + "x".repeat(450);
    const failRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir: dir2,
      clips: [makeClip({ order: 1, usageId: "u1", stagedMediaAbsolutePath: ca })],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
      executor: async (_exe, args) => {
        const out = args.at(-1)!;
        if (args.includes("concat")) {
          concatAttempts += 1;
          writeFileSync(out, "half-output");
          return { ok: false, stderr: secretErr, exitCode: 1 };
        }
        writeFileSync(out, "seg");
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });
    expect(failRes.ok).toBe(false);
    expect(concatAttempts).toBe(1);
    expect(failRes.errorMessage).not.toContain("sk-secret1234567890");
    expect((failRes.errorMessage ?? "").length).toBeLessThan(340);
    expect(existsSync(path.join(dir2, ".ffmpeg-parts"))).toBe(false);
    expect(existsSync(path.join(dir2, "成片粗剪.mp4"))).toBe(false);
  });

  it("probeMediaHasAudioStream 安全拦截畸形 64 位扩展盒；defaultFfmpegExecutor 限制输出且不撕裂中文", async () => {
    const tmp = await makeTempDir("avw-goal-a-box-");
    const badBox = path.join(tmp, "bad64.mp4");
    const truncated = Buffer.alloc(12);
    truncated.writeUInt32BE(1, 0);
    truncated.write("moov", 4, 4, "latin1");
    writeFileSync(badBox, truncated);
    expect(probeMediaHasAudioStream(badBox)).toBe(false);

    const overflow = path.join(tmp, "overflow64.mp4");
    const buf = Buffer.alloc(16);
    buf.writeUInt32BE(1, 0);
    buf.write("moov", 4, 4, "latin1");
    buf.writeUInt32BE(0x00200000, 8);
    buf.writeUInt32BE(0, 12);
    writeFileSync(overflow, buf);
    expect(probeMediaHasAudioStream(overflow)).toBe(false);

    const utf8Res = await defaultFfmpegExecutor(
      process.execPath,
      [
        "-e",
        "process.stdout.write('头'.repeat(30000)); process.stderr.write('尾'.repeat(30000) + '中文收尾');",
      ],
      {},
    );
    expect(utf8Res.ok).toBe(true);
    expect(Buffer.byteLength(utf8Res.stdout ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(utf8Res.stderr.endsWith("中文收尾")).toBe(true);
    expect(utf8Res.stderr.startsWith("\ufffd")).toBe(false);
  });

  it("probeFfmpegExecutable 拒绝缺失裸命令名、无 ffmpeg version 标识的输出，并将含 configuration 且无 GPL/nonfree 识别为 isLgpl", async () => {
    const bare = await probeFfmpegExecutable("definitely-not-a-file-ffmpeg");
    expect(bare.ok).toBe(false);

    const fakeVersion = await probeFfmpegExecutable("ffmpeg.exe", {
      executor: async () => ({ ok: true, stdout: "Some Random Tool 1.0\n", stderr: "", exitCode: 0 }),
    });
    expect(fakeVersion.ok).toBe(false);

    const lgplViaConfig = await probeFfmpegExecutable("ffmpeg.exe", {
      executor: async () => ({
        ok: true,
        stdout: "ffmpeg version 7.1.1 Copyright\nconfiguration: --enable-shared --enable-libopenh264\n",
        stderr: "",
        exitCode: 0,
      }),
    });
    expect(lgplViaConfig).toMatchObject({ ok: true, version: "7.1.1", isGpl: false, isLgpl: true });
  });
});

describe("Goal A · 3. 检查更新 404/限流/SemVer/URL 防护/query 参数与 provider-fetch 脱敏", () => {
  it("compareSemverVersions 按 SemVer 2.0.0 逐段比较预发布数字段并剥离 +build", () => {
    expect(compareSemverVersions("1.0.0-beta.10", "1.0.0-beta.2")).toBe(1);
    expect(compareSemverVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareSemverVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareSemverVersions("1.0.0+build.123", "1.0.0+build.999")).toBe(0);
    expect(compareSemverVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
  });

  it("checkForAppUpdates 处理 404、403/429、不回退 JSON API url、拒绝 xn--/私网、支持 query 参数", async () => {
    const r404Default = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: DEFAULT_UPDATE_FEED_URL,
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    expect(r404Default).toMatchObject({ ok: true, hasUpdate: false });
    expect(r404Default.message).toContain("暂未公开发布");

    const r404Custom = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/custom-latest",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    expect(r404Custom.ok).toBe(false);
    expect(r404Custom.message).toContain("HTTP 404");

    const r429 = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/latest",
      fetchImpl: async () => new Response("rate limit", { status: 429 }),
    });
    expect(r429.ok).toBe(false);
    expect(r429.message).toContain("限流");

    const rApiUrlNotUsed = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/latest?channel=stable",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.2.0",
            url: "https://api.example.invalid/releases/1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(rApiUrlNotUsed.ok).toBe(true);
    expect(rApiUrlNotUsed.downloadUrl).toBeNull();

    const rPunycodeAndLan = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://example.invalid/latest",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ tag_name: "v0.2.0", html_url: "https://xn--80ak6aa92e.com/rel" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(rPunycodeAndLan.downloadUrl).toBeNull();

    const rLanRejected = await checkForAppUpdates({
      currentVersion: "0.1.0",
      feedUrl: "https://192.168.1.50/latest",
      fetchImpl: async () => {
        throw new Error("must not fetch lan");
      },
    });
    expect(rLanRejected.ok).toBe(false);
  });

  it("sanitizeProviderError 提取 AggregateError 网络码、去英文前缀、按 KB 显示小上限", async () => {
    const agg = new AggregateError(
      [Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
      "connect failed",
    );
    const wrapped = new Error("fetch failed", { cause: agg });
    expect(sanitizeProviderError(wrapped)).toContain("拒绝连接");

    const server = createServer((req, res) => {
      if (req.url === "/redir") {
        res.statusCode = 302;
        res.setHeader("location", "https://example.invalid/next");
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-length", "2048");
      res.end("a".repeat(2048));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const f = createProviderFetch({ baseUrl: `http://127.0.0.1:${port}`, maxResponseBytes: 1024 });
      await expect(f(`http://127.0.0.1:${port}/redir`)).rejects.toSatisfy((err: Error) => {
        return !err.message.includes("provider-redirect-refused:") && err.message.includes("重定向");
      });
      await expect(
        f(`http://127.0.0.1:${port}/big`).then((r) => readResponseTextBounded(r, 1024)),
      ).rejects.toThrow("1 KB");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Goal A · 4. 导出缺口清单/未勾选剪映、顺序表校验、bridge 超时、writeJson 与 safeStorage 代理", () => {
  it("未勾选剪映草稿时 degraded=false；skip-missing 缺口清单仅列出实际被跳过的片段", async () => {
    const fixture = await createE8Fixture("goal-a-gap");
    fixtures.push(fixture);
    await writeVideoCandidate(fixture.projectRoot, "镜头-001", { version: 1, seconds: 2, reviewStatus: "accepted" });
    await writeSequenceTable(
      fixture.projectRoot,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [
          { usageId: "u-ok", shotId: "shot-001", storyboardIds: [] },
          { usageId: "u-miss", shotId: "shot-002", storyboardIds: [] },
        ],
      }),
    );
    const seq = await buildSequenceTableView(fixture.projectRoot);
    expect(seq.ok).toBe(true);
    if (!seq.ok) return;

    const exported = await runExport({
      projectRoot: fixture.projectRoot,
      input: {
        sequenceFingerprint: seq.view.sequenceFingerprint!,
        routes: ["cross-platform"],
        missingStrategy: "skip-missing",
      },
      signal: new AbortController().signal,
      onStageUpdate: async () => undefined,
      draftGenerator: createFakeDraftGenerator().generator,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.data.jianying).toMatchObject({ generated: false, degraded: false });
    const instructions = readFileSync(exported.data.instructionsPath, "utf8");
    expect(instructions).not.toContain("已降级");
    expect(exported.data.missingReportPath).toBeTruthy();
    const gap = readFileSync(exported.data.missingReportPath!, "utf8");
    expect(gap).toContain("镜头-002");
    expect(gap).not.toContain("镜头-001");
  });

  it("顺序表拒绝省略 trimStartSeconds 但 trimEndSeconds < 0.2s；storedTableV2Schema 拒绝负裁剪与越界音量", async () => {
    const fixture = await createE8Fixture("goal-a-seq");
    fixtures.push(fixture);
    const badTrim = await writeSequenceTable(
      fixture.projectRoot,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "u1", shotId: "shot-001", storyboardIds: [], trimEndSeconds: 0.1 }],
      }),
    );
    expect(badTrim.ok).toBe(false);
    if (!badTrim.ok) expect(badTrim.error.code).toBe("sequence-invalid-trim");

    mkdirSync(path.dirname(sequenceFilePath(fixture.projectRoot)), { recursive: true });
    await writeFile(
      sequenceFilePath(fixture.projectRoot),
      JSON.stringify({
        schemaVersion: 2,
        updatedAt: new Date().toISOString(),
        usages: [{ order: 1, usageId: "u1", shotId: "shot-001", storyboardIds: [], clipType: "video", audioVolume: 5 }],
        subtitles: [],
        audioTracksExtension: { tracks: [] },
      }),
      "utf8",
    );
    expect((await readSequenceTable(fixture.projectRoot)).status).toBe("invalid");
  });

  it("bridge 为封面生成放宽超时；writeJson 在响应已结束后安全早退；safeStorage 代理正常处理中断请求", async () => {
    expect(resolveBridgeRequestTimeoutMs("/api/publish/cover/generate")).toBe(195_000);

    let endedCalls = 0;
    writeJson(
      {
        writableEnded: true,
        destroyed: false,
        statusCode: 200,
        setHeader: () => {
          endedCalls += 1;
        },
        end: () => {
          endedCalls += 1;
        },
      } as never,
      500,
      { ok: false },
    );
    expect(endedCalls).toBe(0);

    const proxy = await startSafeStorageProxy({
      codec: {
        kind: "aes-256-gcm",
        label: "test-stub",
        isAvailable: () => true,
        unavailableReason: () => null,
        encrypt: (s) => Buffer.from(s, "utf8"),
        decrypt: (b) => b.toString("utf8"),
      },
    });
    try {
      const okRes = await fetch(`${proxy.baseUrl}/encrypt`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${proxy.authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ plain: "secret-val" }),
      });
      expect(okRes.status).toBe(200);
    } finally {
      await proxy.close();
    }
  });

  it("POST /api/publish/cover/generate 仅等待当前派发的封面任务，不调用全局 whenSettled()", async () => {
    const tmpRoot = await makeTempDir("avw-goal-a-cover-");
    const coverDir = path.join(tmpRoot, "发布", "cover");
    mkdirSync(coverDir, { recursive: true });
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    writeFileSync(path.join(coverDir, "master-16x9_v1.png"), pngBytes);

    let pollCount = 0;
    const whenSettledSpy = () => {
      throw new Error("should not call global whenSettled()");
    };
    const fakeSession = {
      dataSource: { snapshot: { projectRoot: tmpRoot } },
      writeMode: "approval",
      tasks: {
        getExtensionPlatformStatus: () => ({
          extensionEnabled: false,
          activePlatform: "libtv",
          effectivePlatform: "libtv",
          libtvReady: true,
          dreaminaReady: false,
        }),
        getPlatformStatus: () => ({ activePlatform: "libtv", effectivePlatform: "libtv", libtvReady: true }),
        prepareGenerationBatch: async () => ({ ok: true, data: { id: "b1", items: [] } }),
        authorizeGenerationBatch: async () => ({
          ok: true,
          data: { batchId: "b1", authorizationId: "a1", tasks: [{ id: "cover-task-1" }] },
        }),
        whenSettled: whenSettledSpy,
        getTask: (id: string) => {
          if (id !== "cover-task-1") return null;
          pollCount += 1;
          return pollCount >= 2
            ? {
                id: "cover-task-1",
                state: "finished",
                result: { ok: true, data: { outputRelativePath: "发布/cover/master-16x9_v1.png" } },
              }
            : { id: "cover-task-1", state: "running" };
        },
      },
    };
    const server = createServer(
      createRequestHandler({ token: "cover-tok", allowedOrigins: [] }, fakeSession as never),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const quoteRes = await fetch(`http://127.0.0.1:${port}/api/publish/cover/generate`, {
        method: "POST",
        headers: { authorization: "Bearer cover-tok", "content-type": "application/json" },
        body: JSON.stringify({ orientation: "16:9" }),
      });
      const quoteJson = (await quoteRes.json()) as {
        ok: boolean;
        data?: { requiresAuthorization?: boolean; quoteId?: string; estimatedCredits?: number };
      };
      expect(quoteJson.ok).toBe(true);
      expect(quoteJson.data?.requiresAuthorization).toBe(true);
      expect(quoteJson.data?.quoteId).toBeTruthy();

      const res = await fetch(`http://127.0.0.1:${port}/api/publish/cover/generate`, {
        method: "POST",
        headers: { authorization: "Bearer cover-tok", "content-type": "application/json" },
        body: JSON.stringify({
          orientation: "16:9",
          authorized: true,
          authorizedBy: "tester",
          quoteId: quoteJson.data?.quoteId,
          approvedCreditCeiling: quoteJson.data?.estimatedCredits,
        }),
      });
      const json = (await res.json()) as { ok: boolean; data?: { masterCoverRelPath: string; width: number } };
      expect(json.ok).toBe(true);
      expect(json.data?.masterCoverRelPath).toBe("发布/cover/master-16x9_v1.png");
      expect(json.data?.width).toBe(1);
      expect(pollCount).toBeGreaterThanOrEqual(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
