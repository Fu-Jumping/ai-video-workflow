// F-P0-08 回归测试：Step 6 粗剪导出 usageId 路径穿越/concat 注入防护 + Windows 单引号/分号路径 ASS 烧录 + ASS 发言人防错列与随包开源字体对齐。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  buildSequenceTableView,
  isSafeUsageId,
  readSequenceTable,
  sequenceFilePath,
  sequencePutInputSchema,
  sequenceSubtitleInputSchema,
  sequenceUsageInputSchema,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import {
  assertPartPathInsidePartsDir,
  buildConcatFfmpegArgs,
  buildSafeConcatList,
  runFfmpegMp4Pipeline,
} from "../src/service/export/ffmpeg-runner.js";
import {
  BUNDLED_SUBTITLE_FONT_FAMILY,
  escapeFfmpegFilterPath,
  renderAss,
  sanitizeAssSpeaker,
} from "../src/service/export/subtitles.js";
import type { ExportPlanClip } from "../src/service/export/types.js";
import { validateExportBinding } from "../src/service/tasks/export.js";
import { createE8Fixture, type E8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const fixtures: E8Fixture[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlanClip(overrides: Partial<ExportPlanClip> & { order: number; usageId: string }): ExportPlanClip {
  return {
    order: overrides.order,
    usageId: overrides.usageId,
    shotId: overrides.shotId ?? "shot-001",
    shotKey: overrides.shotKey ?? "场-001/镜头组-001/镜头-001",
    storyboardNames: overrides.storyboardNames ?? ["分镜-01"],
    clipType: overrides.clipType ?? "video",
    fitMode: overrides.fitMode ?? "contain",
    segmentDirName: overrides.segmentDirName ?? "01_镜头-001",
    timelineClipName: overrides.timelineClipName ?? `#01_镜头-001_${overrides.usageId}`,
    sourceDurationSeconds: overrides.sourceDurationSeconds ?? 2,
    trimStartSeconds: overrides.trimStartSeconds ?? 0,
    trimEndSeconds: overrides.trimEndSeconds ?? 2,
    effectiveSeconds: overrides.effectiveSeconds ?? 2,
    startSeconds: overrides.startSeconds ?? 0,
    endSeconds: overrides.endSeconds ?? 2,
    stagedMediaAbsolutePath: overrides.stagedMediaAbsolutePath ?? null,
    packageMediaRelativePath: overrides.packageMediaRelativePath ?? null,
    fileName: overrides.fileName ?? null,
    audioEnabled: overrides.audioEnabled ?? true,
    audioVolume: overrides.audioVolume ?? 1,
    hasAudioStream: overrides.hasAudioStream ?? false,
    missing: overrides.missing ?? false,
  };
}

/**
 * 严格复现 FFmpeg libavutil `av_get_token(buf, term)` 解析语义（含单引号内 `\` 不转义的特性），
 * 用于离线验证 `-vf` 参数经 Level 1（graphparser）和 Level 2（av_opt_set_from_string）解析后准确还原原路径。
 */
function ffmpegAvGetToken(input: string, startIndex: number, term: string): { token: string; nextIndex: number; unterminatedQuote: boolean } {
  let i = startIndex;
  while (i < input.length && " \t\r\n".includes(input[i]!)) i += 1;
  let out = "";
  let unterminatedQuote = false;
  while (i < input.length && !term.includes(input[i]!)) {
    const ch = input[i]!;
    i += 1;
    if (ch === "\\" && i < input.length) {
      out += input[i]!;
      i += 1;
    } else if (ch === "'") {
      while (i < input.length && input[i] !== "'") {
        out += input[i]!;
        i += 1;
      }
      if (i < input.length && input[i] === "'") {
        i += 1;
      } else {
        unterminatedQuote = true;
      }
    } else {
      out += ch;
    }
  }
  return { token: out, nextIndex: i, unterminatedQuote };
}

function parseAssFilterViaFfmpegRules(vfArg: string): {
  filename: string;
  fontsdir: string | null;
  level1Remainder: string;
  unterminatedQuote: boolean;
} {
  expect(vfArg.startsWith("ass=")).toBe(true);
  const rawArgs = vfArg.slice("ass=".length);
  // Level 1: avfilter graphparser reads filter args up to unescaped , ; [ ]
  const lvl1 = ffmpegAvGetToken(rawArgs, 0, ",;[]");
  const level1Remainder = rawArgs.slice(lvl1.nextIndex);

  // Level 2: av_opt_set_from_string splits options on ':'
  const firstOpt = ffmpegAvGetToken(lvl1.token, 0, ":");
  let fontsdir: string | null = null;
  let unterminated = lvl1.unterminatedQuote || firstOpt.unterminatedQuote;
  let idx = firstOpt.nextIndex;
  while (idx < lvl1.token.length) {
    if (lvl1.token[idx] === ":") idx += 1;
    const opt = ffmpegAvGetToken(lvl1.token, idx, ":");
    unterminated = unterminated || opt.unterminatedQuote;
    if (opt.token.startsWith("fontsdir=")) {
      fontsdir = opt.token.slice("fontsdir=".length);
    }
    idx = opt.nextIndex;
  }
  return {
    filename: firstOpt.token,
    fontsdir,
    level1Remainder,
    unterminatedQuote: unterminated,
  };
}

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("F-P0-08 · 1. usageId 严格字符白名单与持久化防篡改", () => {
  it("sequenceUsageInputSchema 与 sequenceSubtitleInputSchema 拒绝路径穿越与命令/concat 注入载荷，接受合法 usageId", () => {
    const rejectedPayloads = [
      "../../evil",
      "a\nb",
      "a\rb",
      "a\0b",
      "file '/etc/passwd'",
      "foo/bar",
      "foo\\bar",
      "clip'inject",
      "clip;v1",
      "clip 01",
      "镜头_01",
      "",
      "a".repeat(121),
    ];

    for (const badId of rejectedPayloads) {
      expect(isSafeUsageId(badId), `isSafeUsageId(${JSON.stringify(badId)})`).toBe(false);
      const usageRes = sequenceUsageInputSchema.safeParse({
        usageId: badId,
        shotId: "shot-001",
        storyboardIds: [],
      });
      expect(usageRes.success, `usageId=${JSON.stringify(badId)} 必须被拒绝`).toBe(false);

      const subRes = sequenceSubtitleInputSchema.safeParse({
        id: "sub-1",
        primaryText: "hello",
        anchorUsageId: badId,
        offsetStart: 0,
        offsetEnd: 1,
      });
      expect(subRes.success, `anchorUsageId=${JSON.stringify(badId)} 必须被拒绝`).toBe(false);
    }

    const acceptedIds = ["clip_01-a", "usage-001", "A_Z_09-x", "a".repeat(120)];
    for (const goodId of acceptedIds) {
      expect(isSafeUsageId(goodId), `isSafeUsageId(${goodId})`).toBe(true);
      const usageRes = sequenceUsageInputSchema.safeParse({
        usageId: goodId,
        shotId: "shot-001",
        storyboardIds: [],
      });
      expect(usageRes.success, `合法 usageId=${goodId} 必须通过`).toBe(true);

      const subRes = sequenceSubtitleInputSchema.safeParse({
        id: "sub-1",
        primaryText: "hello",
        anchorUsageId: goodId,
        offsetStart: 0,
        offsetEnd: 1,
      });
      expect(subRes.success, `合法 anchorUsageId=${goodId} 必须通过`).toBe(true);
    }

    // 省略 usageId 或字幕 anchorUsageId=null 保持合法
    expect(sequenceUsageInputSchema.safeParse({ shotId: "shot-001", storyboardIds: [] }).success).toBe(true);
    expect(
      sequenceSubtitleInputSchema.safeParse({
        id: "sub-null",
        primaryText: "orphan",
        anchorUsageId: null,
        offsetStart: 0,
        offsetEnd: 1,
      }).success,
    ).toBe(true);
  });

  it("绕过 Zod 直接调用 writeSequenceTable 或手工篡改 .cranefilm/sequence.json 均被拦截", async () => {
    const fixture = await createE8Fixture("p0-08-usageid");
    fixtures.push(fixture);

    // 1. 直接绕过 schema 调用 writeSequenceTable 必须返回 sequence-invalid-usage-id 且不落盘
    const bypassed = await writeSequenceTable(fixture.projectRoot, {
      schemaVersion: 2,
      usages: [{ usageId: "../../evil", shotId: "shot-001", storyboardIds: [] }],
    });
    expect(bypassed.ok).toBe(false);
    if (!bypassed.ok) {
      expect(bypassed.error.code).toBe("sequence-invalid-usage-id");
    }
    expect(existsSync(sequenceFilePath(fixture.projectRoot))).toBe(false);

    // 2. 正常写入合法 usageId
    const validWrite = await writeSequenceTable(
      fixture.projectRoot,
      sequencePutInputSchema.parse({
        schemaVersion: 2,
        usages: [{ usageId: "clip_01-a", shotId: "shot-001", storyboardIds: ["storyboard-01"] }],
      }),
    );
    expect(validWrite.ok).toBe(true);
    if (!validWrite.ok) return;

    // 3. 模拟攻击者手工篡改磁盘上的 .cranefilm/sequence.json 注入恶意 usageId
    const seqPath = sequenceFilePath(fixture.projectRoot);
    const tampered = JSON.parse(readFileSync(seqPath, "utf8")) as {
      schemaVersion: 2;
      updatedAt: string;
      usages: Array<{ usageId: string }>;
      subtitles: unknown[];
      audioTracksExtension: { tracks: unknown[] };
    };
    tampered.usages[0]!.usageId = "x'\nfile '/etc/passwd";
    await writeFile(seqPath, JSON.stringify(tampered, null, 2), "utf8");

    const diskRead = await readSequenceTable(fixture.projectRoot);
    expect(diskRead.status).toBe("invalid");

    const view = await buildSequenceTableView(fixture.projectRoot);
    expect(view.ok).toBe(false);
    if (!view.ok) expect(view.error.code).toBe("sequence-file-invalid");

    const binding = await validateExportBinding(fixture.projectRoot, {
      sequenceFingerprint: validWrite.view.sequenceFingerprint!,
    });
    expect(binding.ok).toBe(false);
    if (!binding.ok) expect(binding.error.code).toBe("export-sequence-error");
  });
});

describe("F-P0-08 · 2. FFmpeg 分段纯序号命名、concat.txt 防注入与 Windows 特殊路径字幕烧录", () => {
  it("正常导出分段文件名为纯序号 001.mp4 / 002.mp4（不含 usageId），concat.txt 仅含受控相对文件名且启用 -safe 1", async () => {
    const stagingDir = await makeTempDir("avw-p0-08-normal-");
    const clipA = path.join(stagingDir, "srcA.mp4");
    const clipB = path.join(stagingDir, "srcB.mp4");
    const assFile = path.join(stagingDir, "双语字幕.ass");
    writeFileSync(clipA, "mp4-a");
    writeFileSync(clipB, "mp4-b");
    writeFileSync(assFile, renderAss([], "16:9"), "utf8");

    const capturedCalls: Array<{ args: string[]; cwd?: string }> = [];
    let observedConcatTxt = "";
    let observedPartFiles: string[] = [];

    const result = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir,
      clips: [
        makePlanClip({ order: 1, usageId: "clip_01-a", stagedMediaAbsolutePath: clipA }),
        makePlanClip({ order: 2, usageId: "clip_02-b", stagedMediaAbsolutePath: clipB }),
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: assFile,
      fontsDir: null,
      executor: async (_exe, args, options) => {
        capturedCalls.push({ args, cwd: options.cwd });
        const outPath = args[args.length - 1]!;
        if (args.includes("concat")) {
          const partsDir = path.join(stagingDir, ".ffmpeg-parts");
          observedConcatTxt = readFileSync(path.join(partsDir, "concat.txt"), "utf8");
          expect(existsSync(path.join(partsDir, "subtitles.ass"))).toBe(true);
          expect(options.cwd).toBe(partsDir);
        } else {
          observedPartFiles.push(outPath);
        }
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, Buffer.from("fake-mp4-bytes"));
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });

    expect(result.ok).toBe(true);
    const partsDir = path.join(stagingDir, ".ffmpeg-parts");
    expect(observedPartFiles).toEqual([
      path.join(partsDir, "001.mp4"),
      path.join(partsDir, "002.mp4"),
    ]);
    // 绝不把用户 usageId 拼进临时分段文件名
    for (const part of observedPartFiles) {
      expect(part).not.toContain("clip_01-a");
      expect(part).not.toContain("clip_02-b");
    }
    expect(observedConcatTxt).toBe("file '001.mp4'\nfile '002.mp4'\n");

    const concatCall = capturedCalls.at(-1)!;
    const safeIdx = concatCall.args.indexOf("-safe");
    expect(safeIdx).toBeGreaterThan(-1);
    expect(concatCall.args[safeIdx + 1]).toBe("1");
    expect(concatCall.args).not.toContain("0");
    const vfIdx = concatCall.args.indexOf("-vf");
    expect(concatCall.args[vfIdx + 1]).toBe("ass=subtitles.ass");
    // 成功后清理 .ffmpeg-parts
    expect(existsSync(partsDir)).toBe(false);
  });

  it("绕过 schema 向 runFfmpegMp4Pipeline 传入恶意 usageId 时立即拒绝，不越界写盘、不向 concat.txt 注入指令", async () => {
    const outerDir = await makeTempDir("avw-p0-08-malicious-");
    const stagingDir = path.join(outerDir, "staging");
    mkdirSync(stagingDir, { recursive: true });

    const maliciousIds = [
      "../../evil",
      "clip'\nfile '/etc/passwd",
      "foo\\bar",
      "a\0b",
    ];

    for (const badId of maliciousIds) {
      const mockExec = vi.fn(async () => ({ ok: true, stderr: "", exitCode: 0 }));
      const res = await runFfmpegMp4Pipeline({
        ffmpegPath: "ffmpeg-mock",
        stagingDir,
        clips: [makePlanClip({ order: 1, usageId: badId, clipType: "missing_placeholder" })],
        aspectRatio: "16:9",
        fps: 24,
        assPath: null,
        executor: mockExec,
      });

      expect(res.ok, `恶意 usageId=${JSON.stringify(badId)} 必须被导出流水线拦截`).toBe(false);
      expect(res.outputMp4Path).toBeNull();
      expect(mockExec).not.toHaveBeenCalled();
      expect(existsSync(path.join(outerDir, "evil.mp4"))).toBe(false);
      expect(existsSync(path.join(stagingDir, ".ffmpeg-parts", "concat.txt"))).toBe(false);
    }

    // 直接测试 buildSafeConcatList / assertPartPathInsidePartsDir 边界防线
    const partsDir = path.join(stagingDir, ".ffmpeg-parts");
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "..", "..", "evil.mp4"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(outerDir, "outside.mp4"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "001.mp4\nfile '/etc/passwd'"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "001.mp4\r\nfile 'evil.mp4'"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "001\0.mp4"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "001'.mp4"))).toThrow();
    expect(() => assertPartPathInsidePartsDir(partsDir, path.join(partsDir, "sub", "001.mp4"))).toThrow();
    expect(() => buildSafeConcatList(partsDir, [])).toThrow();
  });

  it("含单引号与分号的 Windows 路径（Mike's Studio;v1）烧录 ASS：-vf 合法无提前闭合单引号、无未转义分号且双层还原精准", async () => {
    const rootTmp = await makeTempDir("avw-p0-08-tricky-");
    const trickyDir = path.join(rootTmp, "Mike's Studio;v1");
    const trickyFontsDir = path.join(trickyDir, "fonts;a'b");
    mkdirSync(trickyFontsDir, { recursive: true });

    const clipPath = path.join(trickyDir, "clip.mp4");
    const assPath = path.join(trickyDir, "双语字幕.ass");
    writeFileSync(clipPath, "mp4-stub");
    writeFileSync(assPath, renderAss([], "16:9"), "utf8");

    // 1. 通过 runFfmpegMp4Pipeline 在含 ' 与 ; 的暂存目录中执行
    let capturedConcatVf = "";
    let capturedConcatCwd = "";
    const pipelineRes = await runFfmpegMp4Pipeline({
      ffmpegPath: "ffmpeg-mock",
      stagingDir: trickyDir,
      clips: [makePlanClip({ order: 1, usageId: "clip_01-a", stagedMediaAbsolutePath: clipPath })],
      aspectRatio: "16:9",
      fps: 24,
      assPath,
      fontsDir: trickyFontsDir,
      executor: async (_exe, args, options) => {
        if (args.includes("concat")) {
          const vfIdx = args.indexOf("-vf");
          capturedConcatVf = args[vfIdx + 1] ?? "";
          capturedConcatCwd = options.cwd ?? "";
        }
        const outPath = args[args.length - 1]!;
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, "mp4-out");
        return { ok: true, stderr: "", exitCode: 0 };
      },
    });

    expect(pipelineRes.ok).toBe(true);
    expect(capturedConcatCwd).toBe(path.join(trickyDir, ".ffmpeg-parts"));
    // ass= 使用纯 ASCII 相对路径 subtitles.ass，不套外层单引号
    expect(capturedConcatVf.startsWith("ass=subtitles.ass:fontsdir=")).toBe(true);
    expect(capturedConcatVf).not.toContain("ass='");
    expect(capturedConcatVf).not.toContain("fontsdir='");
    // 不允许出现任何未转义分号 `;`
    expect(capturedConcatVf).not.toMatch(/(?<!\\);/u);
    // 经 FFmpeg 双层 av_get_token 规则解析后精确还原出 subtitles.ass 与原 fontsDir
    const parsedPipelineVf = parseAssFilterViaFfmpegRules(capturedConcatVf);
    expect(parsedPipelineVf.unterminatedQuote).toBe(false);
    expect(parsedPipelineVf.level1Remainder).toBe("");
    expect(parsedPipelineVf.filename).toBe("subtitles.ass");
    expect(parsedPipelineVf.fontsdir).toBe(trickyFontsDir.replace(/\\/gu, "/"));

    // 2. 直接测试 buildConcatFfmpegArgs + escapeFfmpegFilterPath 处理含盘符、单引号、分号、逗号、方括号、等号的 Windows 绝对路径
    const evilWinAss = "D:\\Mike's Studio;v1\\a,b[1]=c\\subtitles.ass";
    const evilWinFonts = "D:\\Mike's Studio;v1\\fonts;x'y";
    const directArgs = buildConcatFfmpegArgs({
      concatListPath: "concat.txt",
      outputMp4Path: path.join(trickyDir, "out.mp4"),
      assPath: evilWinAss,
      fontsDir: evilWinFonts,
      videoCodec: "h264_mf",
    });
    const directVf = directArgs[directArgs.indexOf("-vf") + 1]!;
    expect(directVf).not.toContain("ass='");
    expect(directVf).not.toContain("fontsdir='");
    expect(directVf).not.toMatch(/(?<!\\);/u);
    expect(directVf).not.toMatch(/(?<!\\),/u);
    expect(directVf).not.toMatch(/(?<!\\)\[/u);
    expect(directVf).not.toMatch(/(?<!\\)\]/u);
    expect(escapeFfmpegFilterPath(evilWinAss)).toContain("\\\\:");
    expect(escapeFfmpegFilterPath(evilWinAss)).toContain("\\\\\\'");
    expect(escapeFfmpegFilterPath(evilWinAss)).toContain("\\;");

    const parsedDirectVf = parseAssFilterViaFfmpegRules(directVf);
    expect(parsedDirectVf.unterminatedQuote).toBe(false);
    expect(parsedDirectVf.level1Remainder).toBe("");
    expect(parsedDirectVf.filename).toBe("D:/Mike's Studio;v1/a,b[1]=c/subtitles.ass");
    expect(parsedDirectVf.fontsdir).toBe("D:/Mike's Studio;v1/fonts;x'y");
  });
});

describe("F-P0-08 · 3. ASS 发言人防逗号/换行错列与随包开源字体对齐", () => {
  it("renderAss 传入含逗号与换行的 speaker 时，Dialogue 精确维持 9 个前导逗号、正文零截断", () => {
    expect(sanitizeAssSpeaker("角色A,角色B\n第二行")).toBe("角色A，角色B 第二行");
    expect(sanitizeAssSpeaker("甲,乙\r\n丙\0丁{style}\\x\\N\\n\\h")).toBe("甲，乙 丙丁\uFF5Bstyle\uFF5D\\x\\\u2060N\\\u2060n\\\u2060h");

    const ass = renderAss(
      [
        {
          id: "cue-1",
          anchorUsageId: "clip_01-a",
          speaker: "角色A,角色B\n第二行",
          primaryText: "这是完整台词正文不被截断",
          secondaryText: "Full secondary line intact",
          startSeconds: 0.5,
          endSeconds: 2.5,
        },
        {
          id: "cue-2",
          anchorUsageId: "clip_01-a",
          speaker: "旁白,合声\r\n第三行",
          primaryText: "带逗号的正文,依然保持完整",
          secondaryText: "",
          startSeconds: 2.5,
          endSeconds: 4.0,
        },
      ],
      "16:9",
    );

    const dialogueLines = ass.split("\n").filter((line) => line.startsWith("Dialogue:"));
    // cue-1 产出单条同层原子双语 Dialogue（Layer 0），cue-2 产出单条 PrimaryLang Dialogue，绝不被 speaker 里的 \n 劈裂
    expect(dialogueLines).toHaveLength(2);

    // 校验 cue-1（正文无逗号，整行精确只有 9 个 ASCII 逗号；主副语合并为原子块防止跨 Layer 叠字）
    const line0 = dialogueLines[0]!;
    expect(line0.split(",").length - 1).toBe(9);
    const parts0 = line0.split(",");
    expect(parts0[0]).toBe("Dialogue: 0");
    expect(parts0[3]).toBe("PrimaryLang");
    expect(parts0[4]).toBe("角色A，角色B 第二行");
    expect(parts0[5]).toBe("0");
    expect(parts0[6]).toBe("0");
    expect(parts0[7]).toBe("36");
    expect(parts0[8]).toBe("");
    expect(parts0[9]).toBe("这是完整台词正文不被截断\\N{\\rSecondaryLang}Full secondary line intact");

    // 校验 cue-2（无副语时 PrimaryLang 使用 secondaryMarginV=36；正文自身含逗号完整保留且无额外样式花括号）
    const line1 = dialogueLines[1]!;
    const firstNineFields = line1.split(",").slice(0, 9);
    const textField = line1.split(",").slice(9).join(",");
    expect(firstNineFields[0]).toBe("Dialogue: 0");
    expect(firstNineFields[4]).toBe("旁白，合声 第三行");
    expect(firstNineFields.slice(5, 9)).toEqual(["0", "0", "36", ""]);
    expect(textField).toBe("带逗号的正文,依然保持完整");
  });

  it("ASS [V4+ Styles] 字体名与随包 SIL OFL 1.1 开源字体 Noto Sans CJK SC 对齐，不再硬编码 Microsoft YaHei", () => {
    const ass = renderAss([], "16:9");
    expect(BUNDLED_SUBTITLE_FONT_FAMILY).toBe("Noto Sans CJK SC");
    expect(ass).toContain(`Style: PrimaryLang,${BUNDLED_SUBTITLE_FONT_FAMILY},`);
    expect(ass).toContain(`Style: SecondaryLang,${BUNDLED_SUBTITLE_FONT_FAMILY},`);
    expect(ass).not.toContain("Microsoft YaHei");
    expect(ass).not.toContain("Style: SecondaryLang,Arial,");
  });
});
