// Step 6 路线 3 —— 剪映原生草稿生成器（v3 安全加固版）。
// 改动要点：
// - 收紧 jycrypto.exe 子进程环境变量白名单（只允许 JY_DIR / SYSTEMROOT / PATH / TEMP / TMP，严禁整包透传 process.env）；
// - 支持 9:16 竖屏 / 16:9 横屏画幅继承；
// - 正确区分物理源素材时长与裁切区间，避免闪回复用与裁剪段出错；
// - 复用/闪回视频去重复制至 materials/video/，并生成唯一片段 id；
// - 写入双语字幕文本轨（materials.texts + text track）；
// - 索引 root_meta_info.json 改写采用同卷临时文件 + 原子改名，失败时删草稿目录并从 .cranefilm/root_meta_info.backup.json 恢复原索引。
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

import {
  buildDraftJson,
  defaultJianyingIndexFilePath,
  draftsRootFromIndex,
  resolveJianyingProfile,
  type DraftPlan,
} from "cranefilm/lib/jianying-draft";

const execFileAsync = promisify(execFile);

import type { ExportDraftGenerator, ExportDraftOutcome, ExportDraftRequest } from "./export.js";
import type { AudioTrackKind } from "../project/sequence-store.js";
import { resolveAspectRatioDimensions } from "../export/subtitles.js";
import { translateExportFsError, type ExportPlanAudioClip } from "../export/types.js";

/** 传给 jycrypto.exe 的严格环境变量白名单（杜绝 API 密钥等用户环境变量泄漏）。 */
export const JYCRYPTO_ENV_ALLOWLIST = ["SYSTEMROOT", "SystemRoot", "PATH", "Path", "TEMP", "TMP"] as const;

export function buildJycryptoEnv(
  jianyingDir: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = { JY_DIR: jianyingDir };
  for (const key of JYCRYPTO_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

export type JycryptoRunner = (
  jycryptoPath: string,
  jianyingDir: string,
  args: string[],
  signal?: AbortSignal,
) => { ok: boolean; output: string } | Promise<{ ok: boolean; output: string }>;

export interface JianyingRunnerDeps {
  discoverJianyingDir?: (signal?: AbortSignal) => string | null | Promise<string | null>;
  resolveJianyingProfile?: typeof resolveJianyingProfile;
  resolveJycryptoPath?: () => string | null;
  jianyingIsRunning?: (signal?: AbortSignal) => boolean | Promise<boolean>;
  defaultJianyingIndexFilePath?: () => string;
  draftsRootFromIndex?: (indexPath: string) => Promise<string | null>;
  runJycrypto?: JycryptoRunner;
  env?: NodeJS.ProcessEnv;
}

const REGISTRY_UNINSTALL_HIVES = [
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
] as const;

function decodeRegistryOutput(output: Buffer | string): string {
  if (typeof output === "string") return output;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } catch {
    try {
      return new TextDecoder("gbk").decode(output);
    } catch {
      return output.toString("utf8");
    }
  }
}

async function resolveLatestJianyingVersionDir(root: string): Promise<string | null> {
  const candidates: { version: number[]; dir: string; fromApps: boolean }[] = [];
  const searchDirs: Array<{ baseDir: string; fromApps: boolean }> = [
    { baseDir: path.join(root, "Apps"), fromApps: true },
    { baseDir: root, fromApps: false },
  ];
  for (const { baseDir, fromApps } of searchDirs) {
    try {
      const entries = await readdir(baseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+\.\d+\.\d+\.\d+$/u.test(entry.name)) continue;
        const dir = path.join(baseDir, entry.name);
        if (!existsSync(path.join(dir, "videoeditor.dll"))) continue;
        candidates.push({
          version: entry.name.split(".").map((part) => Number.parseInt(part, 10)),
          dir,
          fromApps,
        });
      }
    } catch {
      // 该候选目录不存在或不可读时继续探测下一目录。
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    for (let index = 0; index < 4; index += 1) {
      const diff = (left.version[index] ?? 0) - (right.version[index] ?? 0);
      if (diff !== 0) return diff;
    }
    return (left.fromApps ? 1 : 0) - (right.fromApps ? 1 : 0);
  });
  return candidates[candidates.length - 1]!.dir;
}

async function jianyingInstallRootFromRegistryAsync(signal?: AbortSignal): Promise<string | null> {
  for (const hive of REGISTRY_UNINSTALL_HIVES) {
    if (signal?.aborted) return null;
    try {
      const { stdout } = await execFileAsync("reg", ["query", hive, "/s", "/f", "JianyingPro", "/d"], {
        encoding: "buffer",
        windowsHide: true,
        timeout: 15000,
        ...(signal === undefined ? {} : { signal }),
      });
      const decoded = decodeRegistryOutput(stdout);
      for (const line of decoded.split("\n")) {
        const matched = line.match(/[A-Za-z]:\\[^"\r\n]*?JianyingPro\\uninst\.exe/iu);
        if (matched !== null) return path.dirname(matched[0]);
      }
    } catch {
      if (signal?.aborted) return null;
    }
  }
  return null;
}

async function discoverJianyingDirAsync(signal?: AbortSignal): Promise<string | null> {
  const fromEnv = process.env["AVW_JIANYING_DIR"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData !== undefined && localAppData !== "") {
    const localRoot = path.join(localAppData, "JianyingPro");
    if (existsSync(localRoot)) {
      const localMatch = await resolveLatestJianyingVersionDir(localRoot);
      if (localMatch !== null) return localMatch;
    }
  }
  const root = await jianyingInstallRootFromRegistryAsync(signal);
  if (root === null) return null;
  return resolveLatestJianyingVersionDir(root);
}

async function jianyingIsRunningAsync(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  try {
    const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
      encoding: "latin1",
      windowsHide: true,
      timeout: 15000,
      ...(signal === undefined ? {} : { signal }),
    });
    return String(stdout).toLowerCase().includes("jianying");
  } catch {
    return false;
  }
}

/** CLI 随包分发的加解密工具（apps/cli/vendor/win-x64/jycrypto.exe）；找不到即降级。 */
function defaultResolveJycryptoPath(): string | null {
  try {
    const libPath = createRequire(import.meta.url).resolve("cranefilm/lib/jianying-draft");
    const cliRoot = path.resolve(path.dirname(libPath), "..", "..");
    const exe = path.join(cliRoot, "vendor", "win-x64", "jycrypto.exe");
    return existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
}

export function createDefaultJycryptoRunner(sourceEnv: NodeJS.ProcessEnv = process.env): JycryptoRunner {
  return (jycryptoPath: string, jianyingDir: string, args: string[], signal?: AbortSignal) =>
    new Promise<{ ok: boolean; output: string }>((resolve) => {
      if (signal?.aborted) {
        resolve({ ok: false, output: "操作已取消" });
        return;
      }
      let settled = false;
      const finish = (outcome: { ok: boolean; output: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(jycryptoPath, args, {
          env: buildJycryptoEnv(jianyingDir, sourceEnv),
          windowsHide: true,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        resolve({ ok: false, output: String(error) });
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxOutputBytes = 4 * 1024 * 1024;
      const collect = (chunk: Buffer | string): void => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        if (totalBytes >= maxOutputBytes) return;
        const slice = buf.subarray(0, maxOutputBytes - totalBytes);
        chunks.push(slice);
        totalBytes += slice.length;
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
      const terminateChildAndFinish = (output: string): void => {
        if (settled) return;
        const triggerForceKill = (): void => {
          if (process.platform === "win32" && child.pid !== undefined) {
            try {
              const tk = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                shell: false,
                windowsHide: true,
                stdio: "ignore",
              });
              tk.on("error", () => undefined);
              tk.unref?.();
            } catch {
              // ignore kill error
            }
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore kill error
            }
          }
        };
        if (process.platform === "win32") {
          triggerForceKill();
        } else {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore kill error
          }
        }
        forceKillTimer = setTimeout(() => {
          if (settled) return;
          triggerForceKill();
          try {
            child.stdout?.destroy();
          } catch {
            // ignore
          }
          try {
            child.stderr?.destroy();
          } catch {
            // ignore
          }
          finish({ ok: false, output });
        }, 500);
        forceKillTimer.unref?.();
      };
      const onAbort = (): void => {
        terminateChildAndFinish("操作已取消");
      };
      const timer = setTimeout(() => {
        terminateChildAndFinish("加解密子进程执行超时（60s）");
      }, 60_000);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error) => {
        if (forceKillTimer !== null) clearTimeout(forceKillTimer);
        finish({ ok: false, output: String(error) });
      });
      child.once("close", (code) => {
        if (forceKillTimer !== null) clearTimeout(forceKillTimer);
        const output = Buffer.concat(chunks).toString("utf8").trim();
        finish({ ok: code === 0, output });
      });
    });
}

function degraded(reason: string): ExportDraftOutcome {
  return { generated: false, degraded: true, reason };
}

const AUDIO_LANE_ORDER: readonly AudioTrackKind[] = ["dubbing", "bgm", "sfx"];
const MAX_JIANYING_AUDIO_LOOP_TILES = 500;

function isSafeDraftMaterialFileName(base: string): boolean {
  return !(
    !base
    || path.basename(base) !== base
    || base.includes("\0")
    || base.includes("/")
    || base.includes("\\")
    || base.includes(":")
    || /^[a-zA-Z]:/u.test(base)
    || /[ .]$/u.test(base)
    || base === "."
    || base === ".."
  );
}

interface PlacedJianyingAudioSpan {
  startMicros: number;
  endMicros: number;
  segments: Record<string, unknown>[];
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

/**
 * 真跑生成器：前置逐项探测 → jycrypto 自检 → 加密写盘（支持 9:16、去重复制、字幕轨）→ 原子写索引。
 * 任何写盘/加密/索引写错均清理本次草稿目录并尽量从备份恢复索引。
 */
export function createRealJianyingDraftGenerator(deps: JianyingRunnerDeps = {}): ExportDraftGenerator {
  const findDir = deps.discoverJianyingDir ?? discoverJianyingDirAsync;
  const resolveProfile = deps.resolveJianyingProfile ?? resolveJianyingProfile;
  const findJycrypto = deps.resolveJycryptoPath ?? defaultResolveJycryptoPath;
  const checkRunning = deps.jianyingIsRunning ?? jianyingIsRunningAsync;
  const findIndexFile = deps.defaultJianyingIndexFilePath ?? defaultJianyingIndexFilePath;
  const findDraftsRoot = deps.draftsRootFromIndex ?? draftsRootFromIndex;
  const execCrypto = deps.runJycrypto ?? createDefaultJycryptoRunner(deps.env);

  return async (request: ExportDraftRequest): Promise<ExportDraftOutcome> => {
    const signal = request.signal;
    if (signal?.aborted) {
      return degraded("导出已取消，已跳过剪映草稿生成。");
    }
    const jianyingDir = await findDir(signal);
    if (jianyingDir === null) {
      return degraded(
        "未找到剪映安装目录（注册表无 JianyingPro 或版本目录里没有 videoeditor.dll）；可用环境变量 AVW_JIANYING_DIR 指定剪映版本目录后重试。",
      );
    }
    const { profile, issues: profileIssues } = await resolveProfile(jianyingDir);
    if (profileIssues.length > 0) {
      return degraded(profileIssues.map((issue) => issue.message).join("；"));
    }
    const jycryptoPath = findJycrypto();
    if (jycryptoPath === null) {
      return degraded("找不到加解密工具 jycrypto.exe；已降级输出跨平台素材包与粗剪顺序说明。");
    }
    if (await checkRunning(signal)) {
      return degraded("剪映正在运行（检测到进程）。运行中的剪映会锁住并重写草稿目录；请先完全退出剪映（含托盘）后重试导出。");
    }
    if (signal?.aborted) {
      return degraded("导出已取消，已跳过剪映草稿生成。");
    }
    const indexFilePath = findIndexFile();
    if (indexFilePath === "" || !existsSync(indexFilePath)) {
      return degraded("找不到剪映草稿索引 root_meta_info.json（" + indexFilePath + "）；请确认本机剪映已初始化过草稿目录。");
    }
    const draftsRoot = await findDraftsRoot(indexFilePath);
    if (draftsRoot === null) {
      return degraded("无法从剪映草稿索引推断草稿根目录；请先在剪映里任意保存一个草稿后重试。");
    }
    const draftDir = path.join(draftsRoot, request.draftName);
    if (existsSync(draftDir)) {
      return degraded("草稿目录已存在：" + draftDir + "；为不覆盖任何已有内容，本次未生成。请稍后重试。");
    }

    const dims = resolveAspectRatioDimensions(request.aspectRatio ?? "16:9");
    const canvas = { width: dims.width, height: dims.height };
    const plan: DraftPlan = {
      draftName: request.draftName,
      segments: request.segments.map((item) => item.segment),
      skipped: request.skipped,
      totalDurationMicros: request.segments.reduce((sum, item) => sum + item.segment.durationMicros, 0),
      issues: [],
    };
    const warnings: string[] = [...(request.skippedSubtitleNotes ?? [])];
    const nowMicros = Date.now() * 1000;
    const ctx: Parameters<typeof buildDraftJson>[1] = {
      ids: {
        draftId: randomUUID().toUpperCase(),
        timelineId: randomUUID().toUpperCase(),
        projectId: randomUUID().toUpperCase(),
        trackId: randomUUID().toUpperCase(),
      },
      nowMicros,
      canvas,
      profile,
      draftDir,
      draftsRoot,
      draftName: request.draftName,
      totalDurationMicros: plan.totalDurationMicros,
      materialsSizeBytes: 0,
    };

    // 先分配去重后的草稿内部素材复制目标名（支持同文件闪回复用去重复制）。
    const normKey = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
    const copiedBySource = new Map<string, string>();
    const usedVideoFileNames = new Set<string>();
    const copiedTargetNames: string[] = [];
    const copyTasks: Array<{ source: string; targetName: string }> = [];
    for (const [idx, item] of request.segments.entries()) {
      const src = item.segment.sourceAbsolutePath;
      const srcKey = normKey(src);
      const existingName = copiedBySource.get(srcKey);
      if (existingName !== undefined) {
        copiedTargetNames.push(existingName);
        continue;
      }
      const base = item.segment.row.videoFile ?? path.basename(src);
      if (!isSafeDraftMaterialFileName(base)) {
        return degraded(`视频素材文件名包含非法路径字符：${base}`);
      }
      let targetName = base;
      let prefixIdx = idx + 1;
      while (usedVideoFileNames.has(targetName.toLowerCase())) {
        targetName = `${String(prefixIdx).padStart(2, "0")}_${base}`;
        prefixIdx += 1;
      }
      usedVideoFileNames.add(targetName.toLowerCase());
      copiedBySource.set(srcKey, targetName);
      copiedTargetNames.push(targetName);
      copyTasks.push({ source: src, targetName });
    }

    const json = buildDraftJson(plan, ctx);
    const contentObj = json.content as Record<string, unknown>;
    const materialsObj = contentObj.materials as Record<string, unknown>;
    const tracks = contentObj.tracks as Array<Record<string, unknown>>;
    const videoMaterials = (materialsObj.videos as Array<Record<string, unknown>>) ?? [];
    const metaMaterials = ((json.meta as Record<string, unknown>).draft_materials as Array<Record<string, unknown>>) ?? [];
    const timelineSegments = (tracks[0]?.segments as Array<Record<string, unknown>>) ?? [];

    request.segments.forEach((item, index) => {
      const mat = videoMaterials[index];
      const copiedName = copiedTargetNames[index]!;
      const localMaterialPath = toPosix(path.join(draftDir, "materials", "video", copiedName));
      if (mat !== undefined) {
        mat.path = localMaterialPath;
        mat.material_name = copiedName;
        if (item.sourceDurationMicros !== undefined && item.sourceDurationMicros > 0) {
          mat.duration = item.sourceDurationMicros;
        }
      }
      const target = timelineSegments[index] as { source_timerange?: { start: number; duration: number } } | undefined;
      if (target?.source_timerange !== undefined) {
        target.source_timerange.start = item.trimStartMicros;
        target.source_timerange.duration = item.segment.durationMicros;
      }
      const metaGroup = metaMaterials[0] as { value?: Array<Record<string, unknown>> } | undefined;
      const metaItem = metaGroup?.value?.[index];
      if (metaItem !== undefined) {
        metaItem.file_Path = localMaterialPath;
        metaItem.extra_info = copiedName;
        if (item.sourceDurationMicros !== undefined && item.sourceDurationMicros > 0) {
          metaItem.duration = item.sourceDurationMicros;
        }
      }
    });

    // 若携带导出字幕，则写入剪映文字素材与独立 text 字幕轨（防御性夹紧到草稿视频总时长范围内）。
    const subtitles = request.subtitles ?? [];
    if (subtitles.length > 0 && plan.totalDurationMicros > 0) {
      const textMaterials: Record<string, unknown>[] = [];
      const textSegments: Record<string, unknown>[] = [];
      let outOfRangeCount = 0;
      for (const cue of subtitles) {
        const display = cue.secondaryText.trim().length > 0
          ? `${cue.primaryText}\n${cue.secondaryText}`
          : cue.primaryText;
        if (display.trim().length === 0) continue;
        const startMicros = Math.max(0, Math.round(cue.startSeconds * 1_000_000));
        if (startMicros >= plan.totalDurationMicros) {
          outOfRangeCount += 1;
          continue;
        }
        const rawEndMicros = Math.min(plan.totalDurationMicros, Math.round(cue.endSeconds * 1_000_000));
        const durMicros = Math.min(
          plan.totalDurationMicros - startMicros,
          Math.max(200_000, rawEndMicros - startMicros),
        );
        if (durMicros <= 0) {
          outOfRangeCount += 1;
          continue;
        }
        const textId = randomUUID().toUpperCase();
        textMaterials.push({
          id: textId,
          type: "subtitle",
          content: JSON.stringify({
            text: display,
            styles: [{ fill: { content: { solid: { color: [1, 1, 1] } } }, size: 8, range: [0, display.length] }],
          }),
          font_size: 8.0,
          text_color: "#ffffff",
          alignment: 1,
        });
        textSegments.push({
          id: randomUUID().toUpperCase(),
          material_id: textId,
          target_timerange: { start: startMicros, duration: durMicros },
          render_index: 14000,
          track_render_index: 1,
        });
      }
      if (outOfRangeCount > 0) {
        warnings.push(`有 ${outOfRangeCount} 条字幕超出剪映视频总时长范围，已在写入草稿时跳过。`);
      }
      if (textSegments.length > 0) {
        materialsObj.texts = textMaterials;
        tracks.push({
          type: "text",
          id: randomUUID().toUpperCase(),
          attribute: 0,
          flag: 0,
          segments: textSegments,
        });
      }
    }

    // 若携带多轨活跃音频，写入剪映 materials.audios + audio_fades + audio tracks（去重复制至 materials/audio/）。
    const audioCopyTasks: Array<{ source: string; targetName: string }> = [];
    const requestedAudioClips: ExportPlanAudioClip[] = (request.audioClips ?? []).filter((clip) => !clip.muted);
    if (requestedAudioClips.length > 0 && plan.totalDurationMicros > 0) {
      const audioMaterials: Record<string, unknown>[] = [];
      const audioFades: Record<string, unknown>[] = [];
      const metaAudioMaterials: Record<string, unknown>[] = [];
      const speedsArr = Array.isArray(materialsObj.speeds) ? (materialsObj.speeds as Record<string, unknown>[]) : [];
      const copiedAudioBySource = new Map<string, string>();
      const usedAudioNames = new Set<string>();
      const normKey = (val: string): string => (process.platform === "win32" ? val.toLowerCase() : val);
      const laneSpansByKind = new Map<AudioTrackKind, PlacedJianyingAudioSpan[]>(
        AUDIO_LANE_ORDER.map((kind) => [kind, []]),
      );
      let outOfRangeAudioCount = 0;

      for (const [idx, clip] of requestedAudioClips.entries()) {
        const src = clip.stagedMediaAbsolutePath ?? clip.absolutePath;
        if (!src || !existsSync(src)) {
          warnings.push(`音频素材缺失（${clip.label || clip.id}），已在写入剪映草稿时跳过。`);
          continue;
        }
        const startMicros = Math.max(0, Math.round((Number.isFinite(clip.startSeconds) ? clip.startSeconds : 0) * 1_000_000));
        if (startMicros >= plan.totalDurationMicros) {
          outOfRangeAudioCount += 1;
          continue;
        }
        const rawDurMicros = Math.round((Number.isFinite(clip.effectiveSeconds) ? clip.effectiveSeconds : 0) * 1_000_000);
        if (rawDurMicros <= 0) {
          warnings.push(`音频片段时长为 0（${clip.label || clip.id}），已在写入剪映草稿时跳过。`);
          continue;
        }
        const targetDurMicros = Math.min(rawDurMicros, plan.totalDurationMicros - startMicros);
        if (targetDurMicros <= 0) {
          outOfRangeAudioCount += 1;
          continue;
        }

        const trimStartMicros = Math.max(0, Math.round((Number.isFinite(clip.trimStartSeconds) ? clip.trimStartSeconds : 0) * 1_000_000));
        const hasKnownSourceDur =
          typeof clip.sourceDurationSeconds === "number"
          && Number.isFinite(clip.sourceDurationSeconds)
          && clip.sourceDurationSeconds > 0;
        const sourceDurationMicros = hasKnownSourceDur
          ? Math.round(clip.sourceDurationSeconds! * 1_000_000)
          : trimStartMicros + targetDurMicros;

        // 先计算裁切/循环分片（循环 BGM 平铺多个连续片段且严格有界；非循环截断至源可用长度），避免无效片段触发多余文件复制。
        const tiles: Array<{ targetStart: number; sourceStart: number; duration: number }> = [];
        if (clip.loop && hasKnownSourceDur && sourceDurationMicros > 0) {
          let cursorTarget = startMicros;
          let remaining = targetDurMicros;
          const firstSourceStart = trimStartMicros % sourceDurationMicros;
          let tileCount = 0;
          while (remaining > 0 && tileCount < MAX_JIANYING_AUDIO_LOOP_TILES) {
            const tileSourceStart = tileCount === 0 ? firstSourceStart : 0;
            const tileAvail = Math.max(1, sourceDurationMicros - tileSourceStart);
            const tileDur = Math.min(remaining, tileAvail);
            tiles.push({ targetStart: cursorTarget, sourceStart: tileSourceStart, duration: tileDur });
            cursorTarget += tileDur;
            remaining -= tileDur;
            tileCount += 1;
          }
        } else {
          const availableFromTrim = hasKnownSourceDur
            ? Math.max(0, sourceDurationMicros - trimStartMicros)
            : targetDurMicros;
          const actualDur = Math.min(targetDurMicros, availableFromTrim);
          if (actualDur <= 0) {
            warnings.push(`音频入点超出源时长范围（${clip.label || clip.id}），已在写入剪映草稿时跳过。`);
            continue;
          }
          tiles.push({ targetStart: startMicros, sourceStart: trimStartMicros, duration: actualDur });
        }

        if (tiles.length === 0) continue;

        const sourceKey = normKey(path.resolve(src));
        let copiedName = copiedAudioBySource.get(sourceKey);
        if (copiedName === undefined) {
          const base = clip.fileName || path.basename(src);
          if (!isSafeDraftMaterialFileName(base)) {
            warnings.push(`音频文件名包含非法路径字符（${base}），已在写入剪映草稿时跳过。`);
            continue;
          }
          let targetName = base;
          if (usedAudioNames.has(targetName.toLowerCase())) {
            targetName = `${String(idx + 1).padStart(2, "0")}_${base}`;
            let collisionSuffix = 2;
            while (usedAudioNames.has(targetName.toLowerCase())) {
              const ext = path.extname(base);
              const stem = base.slice(0, base.length - ext.length);
              targetName = `${String(idx + 1).padStart(2, "0")}_${stem}_${collisionSuffix}${ext}`;
              collisionSuffix += 1;
            }
          }
          usedAudioNames.add(targetName.toLowerCase());
          copiedAudioBySource.set(sourceKey, targetName);
          copiedName = targetName;
          audioCopyTasks.push({ source: src, targetName });
        }

        const audioMaterialId = randomUUID().toUpperCase();
        const localAudioPath = toPosix(path.join(draftDir, "materials", "audio", copiedName));
        const displayName = clip.label.trim().length > 0 ? clip.label.trim() : copiedName;
        audioMaterials.push({
          id: audioMaterialId,
          type: clip.kind === "sfx" ? "sound" : "music",
          path: localAudioPath,
          name: displayName,
          duration: sourceDurationMicros,
          category_name: "local",
          local_material_id: "",
          music_id: "",
          source_platform: 0,
        });
        metaAudioMaterials.push({
          ai_group_type: "",
          create_time: -1,
          duration: sourceDurationMicros,
          enter_from: 0,
          extra_info: copiedName,
          file_Path: localAudioPath,
          height: 0,
          id: randomUUID().toUpperCase(),
          import_time: -1,
          import_time_ms: -1,
          item_source: 1,
          material_color_tag: "",
          md5: "",
          metetype: "music",
          roughcut_time_range: { duration: -1, start: -1 },
          sub_time_range: { duration: -1, start: -1 },
          type: 1,
          width: 0,
        });

        const totalPlacedMicros = tiles.reduce((sum, tile) => sum + tile.duration, 0);
        const maxFadeMicros = Math.floor(totalPlacedMicros / 2);
        const fadeInMicros = Math.min(
          maxFadeMicros,
          Math.max(0, Math.round((Number.isFinite(clip.fadeInSeconds) ? clip.fadeInSeconds : 0) * 1_000_000)),
        );
        const fadeOutMicros = Math.min(
          maxFadeMicros,
          Math.max(0, Math.round((Number.isFinite(clip.fadeOutSeconds) ? clip.fadeOutSeconds : 0) * 1_000_000)),
        );
        const volume = Number.isFinite(clip.volume) ? Math.min(2, Math.max(0, clip.volume)) : 1;

        const spanSegments: Record<string, unknown>[] = [];
        for (const [tileIdx, tile] of tiles.entries()) {
          const speedId = randomUUID().toUpperCase();
          speedsArr.push({ id: speedId, type: "speed", mode: 0, speed: 1.0 });
          const extraRefs: string[] = [speedId];
          const tileFadeIn = tileIdx === 0 ? Math.min(fadeInMicros, tile.duration) : 0;
          const tileFadeOut = tileIdx === tiles.length - 1 ? Math.min(fadeOutMicros, tile.duration) : 0;
          if (tileFadeIn > 0 || tileFadeOut > 0) {
            const fadeId = randomUUID().toUpperCase();
            audioFades.push({
              id: fadeId,
              type: "audio_fade",
              fade_in_duration: tileFadeIn,
              fade_out_duration: tileFadeOut,
              fade_type: 0,
            });
            extraRefs.push(fadeId);
          }
          spanSegments.push({
            id: randomUUID().toUpperCase(),
            material_id: audioMaterialId,
            target_timerange: { start: tile.targetStart, duration: tile.duration },
            source_timerange: { start: tile.sourceStart, duration: tile.duration },
            volume,
            extra_material_refs: extraRefs,
            render_index: 0,
            track_render_index: 0,
            enable_adjust: false,
          });
        }

        const spanEndMicros = tiles[tiles.length - 1]!.targetStart + tiles[tiles.length - 1]!.duration;
        laneSpansByKind.get(clip.kind)?.push({
          startMicros,
          endMicros: spanEndMicros,
          segments: spanSegments,
        });
      }

      if (outOfRangeAudioCount > 0) {
        warnings.push(`有 ${outOfRangeAudioCount} 条音频片段超出剪映视频总时长范围，已在写入草稿时跳过。`);
      }

      if (audioMaterials.length > 0) {
        materialsObj.audios = audioMaterials;
        materialsObj.speeds = speedsArr;
        if (audioFades.length > 0) {
          materialsObj.audio_fades = audioFades;
        }
        metaMaterials.push({ type: 1, value: metaAudioMaterials });

        let audioTrackRenderIndex = 0;
        for (const kind of AUDIO_LANE_ORDER) {
          const spans = (laneSpansByKind.get(kind) ?? []).sort(
            (a, b) => a.startMicros - b.startMicros || a.endMicros - b.endMicros,
          );
          const subTracks: Array<{ endMicros: number; segments: Record<string, unknown>[] }> = [];
          for (const span of spans) {
            let targetLane = subTracks.find((lane) => lane.endMicros <= span.startMicros);
            if (targetLane === undefined) {
              targetLane = { endMicros: 0, segments: [] };
              subTracks.push(targetLane);
            }
            targetLane.segments.push(...span.segments);
            targetLane.endMicros = span.endMicros;
          }
          for (const subTrack of subTracks) {
            for (const seg of subTrack.segments) {
              seg.track_render_index = audioTrackRenderIndex;
            }
            tracks.push({
              type: "audio",
              id: randomUUID().toUpperCase(),
              attribute: 0,
              flag: 0,
              segments: subTrack.segments,
            });
            audioTrackRenderIndex += 1;
          }
        }
      }
    }

    const selfCheck = await execCrypto(jycryptoPath, jianyingDir, ["self"], signal);
    if (!selfCheck.ok || !selfCheck.output.includes("match=1")) {
      return degraded("加解密引擎自检失败（" + selfCheck.output + "）；请确认剪映目录完整且版本未变。");
    }

    const cleanup = (): Promise<void> => rm(draftDir, { recursive: true, force: true }).catch(() => undefined);
    let backupContent: string | null = null;
    try {
      const plainDir = path.join(draftDir, ".cranefilm");
      await mkdir(plainDir, { recursive: true });
      await mkdir(path.join(draftDir, "Timelines", ctx.ids.timelineId), { recursive: true });
      await mkdir(path.join(draftDir, "materials", "video"), { recursive: true });
      if (audioCopyTasks.length > 0) {
        await mkdir(path.join(draftDir, "materials", "audio"), { recursive: true });
      }
      await mkdir(path.join(draftDir, "common_attachment"), { recursive: true });
      await mkdir(path.join(draftDir, ".backup", ctx.ids.timelineId), { recursive: true });
      await mkdir(path.join(draftDir, ".backup", "projectBackUp"), { recursive: true });

      const contentText = JSON.stringify(json.content);
      const metaText = JSON.stringify(json.meta);
      const templateText = JSON.stringify({ ...json.content, is_minimal_draft: false });
      const plainContentPath = path.join(plainDir, "draft_content.plain.json");
      const plainMetaPath = path.join(plainDir, "draft_meta_info.plain.json");
      await writeFile(plainContentPath, contentText, "utf8");
      await writeFile(plainMetaPath, metaText, "utf8");

      const encContent = await execCrypto(
        jycryptoPath,
        jianyingDir,
        ["enc", plainContentPath, path.join(draftDir, "draft_content.json")],
        signal,
      );
      if (!encContent.ok || !encContent.output.includes("roundtrip=1")) {
        await cleanup();
        return degraded("草稿正文加密失败：" + encContent.output);
      }
      const encMeta = await execCrypto(
        jycryptoPath,
        jianyingDir,
        ["enc", plainMetaPath, path.join(draftDir, "draft_meta_info.json")],
        signal,
      );
      if (!encMeta.ok || !encMeta.output.includes("roundtrip=1")) {
        await cleanup();
        return degraded("草稿元信息加密失败：" + encMeta.output);
      }
      await copyFile(path.join(draftDir, "draft_content.json"), path.join(draftDir, "draft_content.json.bak"));
      await copyFile(path.join(draftDir, "draft_content.json"), path.join(draftDir, "template-2.tmp"));
      await writeFile(path.join(draftDir, "Timelines", ctx.ids.timelineId, "template.json"), templateText, "utf8");
      await writeFile(path.join(draftDir, "template.json"), templateText, "utf8");
      await writeFile(path.join(draftDir, "Timelines", "project.json"), JSON.stringify(json.project), "utf8");
      await copyFile(path.join(draftDir, "Timelines", "project.json"), path.join(draftDir, "Timelines", "project.json.bak"));

      const materialsVideoDir = path.resolve(draftDir, "materials", "video");
      for (const task of copyTasks) {
        const dest = path.resolve(materialsVideoDir, task.targetName);
        const relDest = path.relative(materialsVideoDir, dest);
        if (!relDest || relDest === ".." || relDest.startsWith(`..${path.sep}`) || path.isAbsolute(relDest)) {
          await cleanup();
          return degraded(`素材目标路径越界：${task.targetName}`);
        }
        await copyFile(task.source, dest);
      }

      if (audioCopyTasks.length > 0) {
        const materialsAudioDir = path.resolve(draftDir, "materials", "audio");
        for (const task of audioCopyTasks) {
          const dest = path.resolve(materialsAudioDir, task.targetName);
          const relDest = path.relative(materialsAudioDir, dest);
          if (!relDest || relDest === ".." || relDest.startsWith(`..${path.sep}`) || path.isAbsolute(relDest)) {
            await cleanup();
            return degraded(`音频素材目标路径越界：${task.targetName}`);
          }
          await copyFile(task.source, dest);
        }
      }

      const nowSeconds = Math.floor(nowMicros / 1_000_000);
      await writeFile(
        path.join(draftDir, "draft_settings"),
        "[General]\ndraft_create_time=" + nowSeconds + "\ndraft_last_edit_time=" + nowSeconds +
          "\nreal_edit_seconds=0\nreal_edit_keys=0\ncloud_last_modify_platform=\n",
        "utf8",
      );
      await writeFile(
        path.join(draftDir, "timeline_layout.json"),
        JSON.stringify({
          activeTimeline: ctx.ids.timelineId,
          dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: [ctx.ids.timelineId], timelineNames: ["时间线01"] }],
          layoutOrientation: 1,
        }),
        "utf8",
      );
      await writeFile(
        path.join(draftDir, "draft_virtual_store.json"),
        JSON.stringify({
          draft_materials: [],
          draft_virtual_store: [
            { type: 0, value: [] },
            { type: 1, value: [] },
            { type: 2, value: [{ id: "", is_encrypted: true, is_hidden: true, path: "draft_content.json" }] },
          ],
        }),
        "utf8",
      );
      await writeFile(path.join(draftDir, "key_value.json"), "{}", "utf8");
      await writeFile(path.join(draftDir, "performance_opt_info.json"), '{"open":false,"tasks":[]}', "utf8");
      await writeFile(
        path.join(draftDir, "draft_agency_config.json"),
        '{"is_auto_agency_enabled":false,"is_auto_agency_popup":false,"is_single_agency_mode":false,"marterials":null,"use_converter":false,"video_resolution":720}',
        "utf8",
      );
      await writeFile(path.join(draftDir, "draft_biz_config.json"), "", "utf8");
      await writeFile(
        path.join(draftDir, "attachment_pc_common.json"),
        '{"ai_packaging_infos":[],"ai_packaging_report_info":{"caption_id_list":[],"commercial_material":"","material_source":"","method":"","page_from":"","style":"","task_id":"","text_style":"","tos_id":"","video_category":""},"broll":{"ai_packaging_infos":[],"ai_packaging_report_info":{"caption_id_list":[],"commercial_material":"","material_source":"","method":"","page_from":"","style":"","task_id":"","text_style":"","tos_id":"","video_category":""}},"commercial_music_category_ids":[],"pc_feature_flag":0,"recognize_tasks":[],"template_item_infos":[],"unlock_template_ids":[]}',
        "utf8",
      );
      await writeFile(
        path.join(draftDir, "common_attachment", "attachment_id_mapping.json"),
        '{"id_mapping":{"mapping":[],"next_index":1000,"version":"1.0.0"}}',
        "utf8",
      );
      await writeFile(
        path.join(draftDir, "common_attachment", "attachment_pc_timeline.json"),
        '{"reference_lines_config":{"horizontal_lines":[],"is_lock":false,"is_visible":false,"vertical_lines":[]},"safe_area_type":0}',
        "utf8",
      );
      for (const name of ["attachment_action_scene.json", "attachment_plugin_draft.json", "attachment_script_video.json"]) {
        await writeFile(path.join(draftDir, "common_attachment", name), "", "utf8");
      }

      // 索引注册：原索引先备份到 .cranefilm/root_meta_info.backup.json，再同卷临时文件 + rename 原子替换。
      const indexRaw = await readFile(indexFilePath, "utf8");
      backupContent = indexRaw;
      const backupPath = path.join(plainDir, "root_meta_info.backup.json");
      await writeFile(backupPath, indexRaw, "utf8");

      let parsedIndex: unknown;
      try {
        parsedIndex = JSON.parse(indexRaw);
      } catch {
        warnings.push("剪映草稿索引不是合法 JSON（" + indexFilePath + "）；草稿目录已生成，需在剪映里手工导入登记。");
        return {
          generated: true,
          draftDir,
          draftName: request.draftName,
          draftId: ctx.ids.draftId,
          timelineId: ctx.ids.timelineId,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      if (parsedIndex === null || typeof parsedIndex !== "object" || Array.isArray(parsedIndex)) {
        warnings.push("剪映草稿索引顶层不是对象（" + indexFilePath + "）；已保留原索引未覆盖，草稿目录已生成，需在剪映里手工导入登记。");
        return {
          generated: true,
          draftDir,
          draftName: request.draftName,
          draftId: ctx.ids.draftId,
          timelineId: ctx.ids.timelineId,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      const rootIndex = parsedIndex as { all_draft_store?: unknown[]; draft_ids?: number };
      const entries = Array.isArray(rootIndex.all_draft_store) ? (rootIndex.all_draft_store as Record<string, unknown>[]) : [];
      entries.unshift({
        cloud_draft_cover: false,
        cloud_draft_sync: false,
        draft_cloud_last_action_download: false,
        draft_cloud_purchase_info: "",
        draft_cloud_template_id: "",
        draft_cloud_tutorial_info: "",
        draft_cloud_videocut_purchase_info: "",
        draft_cover: toPosix(draftDir) + "/draft_cover.jpg",
        draft_fold_path: toPosix(draftDir),
        draft_id: ctx.ids.draftId,
        draft_is_ai_shorts: false,
        draft_is_cloud_temp_draft: false,
        draft_is_infinite_canvas_draft: false,
        draft_is_invisible: false,
        draft_is_pippit_draft: false,
        draft_is_web_article_video: false,
        draft_json_file: toPosix(draftDir) + "/draft_content.json",
        draft_name: request.draftName,
        draft_new_version: "",
        draft_root_path: toPosix(draftsRoot),
        draft_timeline_materials_size: 0,
        draft_type: "",
        draft_web_article_video_enter_from: "",
        pippit_avatar_url: "",
        pippit_extra_info: "",
        pippit_id: "",
        pippit_user_name: "",
        streaming_edit_draft_ready: true,
        tm_draft_cloud_completed: "",
        tm_draft_cloud_entry_id: -1,
        tm_draft_cloud_modified: 0,
        tm_draft_cloud_parent_entry_id: -1,
        tm_draft_cloud_space_id: -1,
        tm_draft_cloud_user_id: -1,
        tm_draft_create: nowMicros,
        tm_draft_modified: nowMicros,
        tm_draft_removed: 0,
        tm_duration: plan.totalDurationMicros,
      });
      rootIndex.all_draft_store = entries;
      rootIndex.draft_ids = entries.length;
      const indexTmpPath = path.join(path.dirname(indexFilePath), `.tmp-root_meta_${process.pid}_${Date.now()}.json`);
      await writeFile(indexTmpPath, JSON.stringify(rootIndex), "utf8");
      try {
        await rename(indexTmpPath, indexFilePath);
      } catch (renameError) {
        await unlink(indexTmpPath).catch(() => undefined);
        throw renameError;
      }

      return {
        generated: true,
        draftDir,
        draftName: request.draftName,
        draftId: ctx.ids.draftId,
        timelineId: ctx.ids.timelineId,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error: unknown) {
      if (backupContent !== null) {
        const restoreTmp = path.join(path.dirname(indexFilePath), `.restore-root_meta_${process.pid}_${Date.now()}.json`);
        try {
          await writeFile(restoreTmp, backupContent, "utf8");
          await rename(restoreTmp, indexFilePath);
        } catch {
          await unlink(restoreTmp).catch(() => undefined);
        }
      }
      await cleanup();
      return degraded("剪映草稿落盘出现意外（已安全清除半成品并保留备份）：" + translateExportFsError(error, draftDir).message);
    }
  };
}
