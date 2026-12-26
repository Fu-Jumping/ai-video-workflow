import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { assertNonSymlinkDirectoryIfExists, assertNoSymlinkInsideRoot } from "./fs-utils.js";

import { mp4VideoTrackSize } from "./media-duration.js";
import { primaryMediaCandidate } from "./media-human-state.js";
import { candidateMediaDirectory, listMediaRecords, mediaIdentityCanonicalKey, mediaOutputDirectory, resolveMediaFilePath, videoPurpose, type MediaRecord } from "./media-records.js";
import { validateSafeDirectoryName } from "./name-validation.js";
import { checkRoughCutPlan, type RoughCutRow } from "./roughcut.js";
import type { VerificationIssue } from "./types.js";

/* ------------------------------------------------------------------ *
 * 剪映原生草稿生成（D3，D17 决策 2026-10-25）。
 *
 * 路线：程序构造明文草稿 JSON → 用自带 jycrypto（调剪映 videoeditor.dll
 * 的 EncryptUtils）加密 → 全新目录落盘 → 注册 root_meta_info.json 索引。
 * 经真实剪映 11.6.0.14552 验证（avw-d4-fresh 实验，2026-10-25 用户确认）。
 *
 * 铁律：
 * - 全新身份：每次生成全部 id 新造，绝不复用已有草稿的 id（云草稿按 id
 *   匹配，复用会被云端旧版本覆盖——D0 阶段「幽灵恢复」的真相）。
 * - 写入前剪映必须完全退出（运行时锁文件并重写草稿目录）。
 * - videoeditor.dll 按版本指纹绑定；不匹配明确报错，不静默降级。
 * - 文件写成功不算结论：命令输出必须提示用户在真实剪映里打开核对。
 * ------------------------------------------------------------------ */

/** 已验证的剪映版本指纹（videoeditor.dll SHA-256 → 草稿结构版本）。 */
export interface JianyingVersionProfile {
  jianying: string;
  sha256: string;
  newVersion: string;
  appVersion: string;
}

export const SUPPORTED_JIANYING_VERSIONS: readonly JianyingVersionProfile[] = [
  {
    jianying: "11.6.0.14552",
    sha256: "8CFCBB612CCD946DF974428977B1902736C1DE0AE561E20C26CBD4EA86099CB1",
    newVersion: "189.0.0",
    appVersion: "11.6.0"
  }
];

/** 剪映草稿索引（root_meta_info.json）的默认位置。 */
export function defaultJianyingIndexFilePath(): string {
  const localAppData = process.env["LOCALAPPDATA"];
  if (!localAppData) return "";
  return path.join(localAppData, "JianyingPro", "User Data", "Projects", "com.lveditor.draft", "root_meta_info.json");
}

/** 传给 jycrypto.exe 的严格环境变量白名单（避免透传密钥等敏感环境变量）。 */
export const JYCRYPTO_ENV_ALLOWLIST = ["SYSTEMROOT", "SystemRoot", "PATH", "Path", "TEMP", "TMP"] as const;

export function buildJycryptoEnv(
  jianyingDir: string,
  sourceEnv: NodeJS.ProcessEnv = process.env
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

/** 解码 Windows `reg query` 原始字节：优先严格 UTF-8，回退 GBK/GB18030，避免中文用户名乱码。 */
export function decodeRegistryOutput(raw: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    for (const encoding of ["gbk", "gb18030"] as const) {
      try {
        return new TextDecoder(encoding).decode(raw);
      } catch {
        // 运行时不支持该编码时尝试下一个回退。
      }
    }
    return raw.toString("utf8");
  }
}

/** 从注册表 uninstall 项找剪映安装根（含 uninst.exe 的 JianyingPro 目录）。 */
function jianyingInstallRootFromRegistry(): string | null {
  const hives = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
  ];
  for (const hive of hives) {
    try {
      const rawOutput = execFileSync("reg", ["query", hive, "/s", "/f", "JianyingPro", "/d"], {
        windowsHide: true, timeout: 15000
      });
      const output = decodeRegistryOutput(rawOutput);
      for (const line of output.split("\n")) {
        // 匹配 DisplayIcon/UninstallString 数据里的 …\JianyingPro\uninst.exe（忽略大小写，兼容引号）。
        const match = line.match(/[A-Za-z]:\\[^"\r\n]*?JianyingPro\\uninst\.exe/iu);
        if (match !== null) return path.dirname(match[0]);
      }
    } catch {
      // 该 hive 不存在或 reg 失败：继续下一个。
    }
  }
  return null;
}

function latestJianyingVersionDir(root: string): string | null {
  const candidates: { version: number[]; dir: string; fromApps: boolean }[] = [];
  const searchDirs: Array<{ baseDir: string; fromApps: boolean }> = [
    { baseDir: path.join(root, "Apps"), fromApps: true },
    { baseDir: root, fromApps: false }
  ];
  for (const { baseDir, fromApps } of searchDirs) {
    try {
      const entries = fs.readdirSync(baseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+\.\d+\.\d+\.\d+$/u.test(entry.name)) continue;
        const dir = path.join(baseDir, entry.name);
        if (!fs.existsSync(path.join(dir, "videoeditor.dll"))) continue;
        candidates.push({
          version: entry.name.split(".").map((part) => Number.parseInt(part, 10)),
          dir,
          fromApps
        });
      }
    } catch {
      // 该目录不存在或不可读时继续探测下一候选目录。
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

/**
 * 自动发现剪映版本目录（含 videoeditor.dll）：环境变量 AVW_JIANYING_DIR →
 * %LOCALAPPDATA%\JianyingPro（含标准 Apps\<版本号> 与直接 <版本号>）→ 注册表安装根下版本号最大的子目录。
 */
export function discoverJianyingDir(): string | null {
  const fromEnv = process.env["AVW_JIANYING_DIR"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData !== undefined && localAppData !== "") {
    const defaultRoot = path.join(localAppData, "JianyingPro");
    if (fs.existsSync(defaultRoot)) {
      const found = latestJianyingVersionDir(defaultRoot);
      if (found !== null) return found;
    }
  }
  const root = jianyingInstallRootFromRegistry();
  if (root === null) return null;
  return latestJianyingVersionDir(root);
}

/** 从索引内容推断草稿根目录（任一条目的 draft_root_path 或 draft_fold_path 的父目录）。 */
export async function draftsRootFromIndex(indexFilePath: string): Promise<string | null> {
  try {
    const index = JSON.parse(await fs.readFile(indexFilePath, "utf8")) as {
      all_draft_store?: { draft_root_path?: string; draft_fold_path?: string }[];
    };
    const first = index.all_draft_store?.[0];
    if (first?.draft_root_path !== undefined && first.draft_root_path !== "") return first.draft_root_path;
    if (first?.draft_fold_path !== undefined && first.draft_fold_path !== "") return path.dirname(first.draft_fold_path);
  } catch {
    // 索引读不了：返回 null，由调用方要求 --drafts-root。
  }
  return null;
}

export interface DraftSegment {
  row: RoughCutRow;
  /** 项目内素材绝对路径。 */
  sourceAbsolutePath: string;
  durationMicros: number;
  targetStartMicros: number;
  videoSize: { width: number; height: number } | undefined;
}

export interface DraftPlan {
  draftName: string;
  segments: DraftSegment[];
  /** 被跳过的镜头及原因（缺素材/文件缺失/时长未知）。 */
  skipped: { shotKey: string; reason: string }[];
  totalDurationMicros: number;
  issues: VerificationIssue[];
}

export interface GenerateDraftOptions {
  projectRoot: string;
  /** 剪映版本目录（含 videoeditor.dll 与自带 CRT）。 */
  jianyingDir: string;
  /** jycrypto 可执行文件路径（apps/cli/vendor/win-x64/jycrypto.exe）。 */
  jycryptoPath: string;
  /** 剪映草稿根目录（<draftsRoot>/<draftName> 将被创建）。 */
  draftsRoot: string;
  /** root_meta_info.json 全路径。 */
  indexFilePath: string;
  draftName?: string;
  canvasWidth?: number;
  canvasHeight?: number;
}

export interface DraftResult {
  ok: boolean;
  plan: DraftPlan | null;
  draftDir: string | null;
  draftId: string | null;
  timelineId: string | null;
  /** 草稿是否已成功注册到剪映 root_meta_info.json 索引。 */
  indexRegistered?: boolean;
  issues: VerificationIssue[];
}

function uuidUpper(): string {
  return randomUUID().toUpperCase();
}

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

/** 计划阶段：从顺序表挑出可生成的段（已审可用/未审试用、文件在、时长可探）。 */
export async function buildDraftPlan(projectRoot: string, draftName?: string): Promise<DraftPlan> {
  const issues: VerificationIssue[] = [];
  const checked = await checkRoughCutPlan(projectRoot);
  const blocking = checked.issues.filter((issue) => issue.code !== "roughcut-missing-material");
  if (blocking.length > 0) {
    return { draftName: draftName ?? defaultDraftName(), segments: [], skipped: [], totalDurationMicros: 0, issues: [...checked.issues] };
  }
  // 缺素材提示照常带回（不阻塞），其他异常都在上面拦截。
  issues.push(...checked.issues.filter((issue) => issue.code === "roughcut-missing-material"));

  const records = new Map<string, MediaRecord>();
  for (const record of await listMediaRecords(projectRoot)) {
    records.set(mediaIdentityCanonicalKey(record.identity), record);
  }
  const segments: DraftSegment[] = [];
  const skipped: { shotKey: string; reason: string }[] = [];
  let cursorMicros = 0;
  for (const row of checked.rows) {
    if (row.videoFile === null) {
      skipped.push({ shotKey: row.shotKey, reason: "缺素材（顺序表已标占位）" });
      continue;
    }
    // 先校验项目内物理文件是否存在，再判断时长探测，避免缺文件误报为「容器缺 moov/mvhd」；
    // 符号链接与越界防护仍由 copyDraftVideosDedup 在实际复制阶段严格拦截。
    const fallbackObjectId = row.shotKey.split("/")[2] ?? row.shotKey;
    const identity =
      row.videoIdentity ?? { category: "video" as const, objectId: fallbackObjectId, purpose: videoPurpose };
    const record = records.get(mediaIdentityCanonicalKey(identity));
    const candidate = record ? primaryMediaCandidate(record) : undefined;
    const absPath = candidate
      ? await resolveMediaFilePath(projectRoot, identity, candidate, record?.candidates ?? [])
      : path.join(projectRoot, mediaOutputDirectory(identity), row.videoFile);
    let sourceExists = false;
    if (absPath) {
      try {
        const st = await fs.stat(absPath);
        sourceExists = st.isFile();
      } catch {
        sourceExists = false;
      }
    }
    if (!absPath || !sourceExists) {
      const expectedDir = candidate ? candidateMediaDirectory(identity, candidate) : mediaOutputDirectory(identity);
      skipped.push({ shotKey: row.shotKey, reason: "选用文件在项目里不存在（" + expectedDir + "）" });
      issues.push({
        code: "jianying-draft-skip",
        message: "镜头「" + row.shotKey + "」的选用文件「" + row.videoFile + "」不存在，本轮跳过。",
        path: row.videoFile
      });
      continue;
    }
    if (row.durationSeconds === undefined) {
      skipped.push({ shotKey: row.shotKey, reason: "视频时长探测失败（容器缺 moov/mvhd？）" });
      issues.push({
        code: "jianying-draft-skip",
        message: "镜头「" + row.shotKey + "」的视频「" + row.videoFile + "」时长无法探测，本轮跳过；请检查文件是否为有效 mp4。",
        path: row.videoFile
      });
      continue;
    }
    segments.push({
      row,
      sourceAbsolutePath: absPath,
      durationMicros: Math.round(row.durationSeconds * 1_000_000),
      targetStartMicros: cursorMicros,
      videoSize: mp4VideoTrackSize(absPath)
    });
    cursorMicros += Math.round(row.durationSeconds * 1_000_000);
  }
  return { draftName: draftName ?? defaultDraftName(), segments, skipped, totalDurationMicros: cursorMicros, issues };
}

export function defaultDraftName(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return "avw-draft-" + String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes());
}

/* ------------------------- 明文草稿 JSON 构造 ------------------------- */

interface DraftIds {
  draftId: string;
  timelineId: string;
  projectId: string;
  trackId: string;
}

interface BuildJsonContext {
  ids: DraftIds;
  nowMicros: number;
  canvas: { width: number; height: number };
  profile: JianyingVersionProfile;
  draftDir: string;
  draftsRoot: string;
  draftName: string;
  totalDurationMicros: number;
  materialsSizeBytes: number;
}

export function buildDraftJson(plan: DraftPlan, ctx: BuildJsonContext): { content: Record<string, unknown>; meta: Record<string, unknown>; project: Record<string, unknown> } {
  const videoMaterials: Record<string, unknown>[] = [];
  const speeds: Record<string, unknown>[] = [];
  const canvases: Record<string, unknown>[] = [];
  const soundChannelMappings: Record<string, unknown>[] = [];
  const segments: Record<string, unknown>[] = [];
  const metaMaterials: Record<string, unknown>[] = [];

  for (const segment of plan.segments) {
    const materialId = uuidUpper();
    const fileName = segment.row.videoFile!;
    const video: Record<string, unknown> = {
      type: "video",
      id: materialId,
      path: toPosix(segment.sourceAbsolutePath),
      material_name: fileName,
      duration: segment.durationMicros,
      crop: {
        lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1,
        upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0
      },
      crop_ratio: "free",
      crop_scale: 1.0,
      extra_type_option: 0,
      local_material_id: "",
      material_id: "",
      category_name: "local",
      check_flag: 63487,
      reverse_int: 0,
      is_unified_beauty_mode: true,
      unique_id: uuidUpper(),
      is_ai_generate_content: false
    };
    if (segment.videoSize !== undefined) {
      video["width"] = segment.videoSize.width;
      video["height"] = segment.videoSize.height;
    }
    videoMaterials.push(video);

    const speedId = uuidUpper();
    const canvasId = uuidUpper();
    const scmId = uuidUpper();
    speeds.push({ id: speedId, type: "speed", mode: 0, speed: 1.0 });
    canvases.push({
      id: canvasId, type: "canvas_color", album_image: "", color: "#000000",
      image: "", image_id: "", image_name: "", source_platform: 0
    });
    soundChannelMappings.push({
      id: scmId, type: "none", audio_channel_mapping: 0, is_config_open: false, output_channel_layout: 0
    });
    segments.push({
      id: uuidUpper(),
      material_id: materialId,
      target_timerange: { start: segment.targetStartMicros, duration: segment.durationMicros },
      source_timerange: { start: 0, duration: segment.durationMicros },
      render_timerange: { start: 0, duration: segment.durationMicros },
      clip: { scale: { x: 1.0, y: 1.0 }, transform: { x: 0.0, y: 0.0 }, flip: {} },
      uniform_scale: {},
      extra_material_refs: [speedId, canvasId, scmId],
      render_index: 0,
      track_render_index: 0,
      enable_lut: false,
      enable_adjust: false,
      enable_hsl: false,
      responsive_layout: {},
      enable_adjust_mask: false,
      hdr_settings: { intensity: 1.0, mode: 1, lce_gain: 0.5, lce_threshold: 0.05 },
      source: "segmentsourcenormal"
    });
    metaMaterials.push({
      ai_group_type: "", create_time: -1, duration: segment.durationMicros, enter_from: 0,
      extra_info: fileName, file_Path: toPosix(segment.sourceAbsolutePath),
      height: segment.videoSize?.height ?? 0, id: uuidUpper(),
      import_time: -1, import_time_ms: -1, item_source: 1,
      material_color_tag: "", md5: "", metetype: "none",
      roughcut_time_range: { duration: -1, start: -1 },
      sub_time_range: { duration: -1, start: -1 }, type: 0,
      width: segment.videoSize?.width ?? 0
    });
  }

  const platform = {
    os: "windows", app_id: 3704, device_id: "", hard_disk_id: "", mac_address: "",
    os_version: "10.0.26300", app_version: ctx.profile.appVersion, app_version_channel: "local",
    language: "zh-Hans", s_version: "", resolution: ctx.canvas.width + "x" + ctx.canvas.height
  };
  const content = {
    id: ctx.ids.timelineId,
    version: 360000,
    new_version: ctx.profile.newVersion,
    duration: ctx.totalDurationMicros,
    config: {},
    canvas_config: { width: ctx.canvas.width, height: ctx.canvas.height },
    tracks: [{ type: "mixed", id: ctx.ids.trackId, attribute: 0, flag: 0, segments }],
    materials: {
      videos: videoMaterials,
      texts: [],
      speeds,
      canvases,
      sound_channel_mappings: soundChannelMappings,
      material_animations: [],
      beats: [],
      placeholder_infos: [],
      material_colors: [],
      loudnesses: [],
      vocal_separations: []
    },
    keyframes: {},
    platform,
    last_modified_platform: platform,
    mixed_track_mode_on: true,
    render_index_track_mode_on: true,
    path: "",
    uneven_animation_template_info: {},
    smart_ads_info: {},
    function_assistant_info: { enabled: false }
  };
  const meta = {
    cloud_draft_cover: false,
    cloud_draft_sync: false,
    cloud_package_completed_time: "",
    draft_cloud_capcut_purchase_info: "",
    draft_cloud_last_action_download: false,
    draft_cloud_package_type: "",
    draft_cloud_purchase_info: "",
    draft_cloud_template_id: "",
    draft_cloud_tutorial_info: "",
    draft_cloud_videocut_purchase_info: "",
    draft_cover: "draft_cover.jpg",
    draft_deeplink_url: "",
    draft_enterprise_info: { draft_enterprise_extra: "", draft_enterprise_id: "", draft_enterprise_name: "", enterprise_material: [] },
    draft_fold_path: toPosix(ctx.draftDir),
    draft_has_unfinished_aigc_video_effect: false,
    draft_id: ctx.ids.draftId,
    draft_is_ae_produce: false,
    draft_is_ai_packaging_used: false,
    draft_is_ai_shorts: false,
    draft_is_ai_translate: false,
    draft_is_article_video_draft: false,
    draft_is_cloud_temp_draft: false,
    draft_is_from_deeplink: "false",
    draft_is_infinite_canvas_draft: false,
    draft_is_invisible: false,
    draft_is_pippit_draft: false,
    draft_is_web_article_video: false,
    draft_materials: [{ type: 0, value: metaMaterials }],
    draft_materials_copied_info: [],
    draft_name: ctx.draftName,
    draft_need_rename_folder: false,
    draft_new_version: "",
    draft_removable_storage_device: "",
    draft_root_path: toPosix(ctx.draftsRoot),
    draft_segment_extra_info: [],
    draft_timeline_materials_size_: ctx.materialsSizeBytes,
    draft_type: "",
    draft_web_article_video_enter_from: "",
    pippit_avatar_url: "", pippit_extra_info: "", pippit_id: "", pippit_user_name: "",
    tm_draft_cloud_completed: "", tm_draft_cloud_entry_id: -1, tm_draft_cloud_modified: 0,
    tm_draft_cloud_parent_entry_id: -1, tm_draft_cloud_space_id: -1, tm_draft_cloud_user_id: -1,
    tm_draft_create: ctx.nowMicros,
    tm_draft_modified: ctx.nowMicros,
    tm_draft_removed: 0,
    tm_duration: ctx.totalDurationMicros
  };
  const project = {
    config: { color_space: -1, hdr_vivid: false, mixed_track_mode_on: false, render_index_track_mode_on: false, use_float_render: false },
    create_time: ctx.nowMicros,
    id: ctx.ids.projectId,
    main_timeline_id: ctx.ids.timelineId,
    timelines: [{ create_time: ctx.nowMicros, id: ctx.ids.timelineId, is_marked_delete: false, name: "时间线01", update_time: ctx.nowMicros }],
    update_time: ctx.nowMicros,
    version: 0
  };
  return { content, meta, project };
}

/* ------------------------------ 引擎调用 ------------------------------ */

async function sha256File(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex").toUpperCase()));
    stream.on("error", reject);
  });
}

/** 校验剪映版本目录：videoeditor.dll 存在且指纹在支持表内。 */
export async function resolveJianyingProfile(jianyingDir: string): Promise<{ profile: JianyingVersionProfile; issues: VerificationIssue[] }> {
  const issues: VerificationIssue[] = [];
  const dllPath = path.join(jianyingDir, "videoeditor.dll");
  if (!(await fs.pathExists(dllPath))) {
    issues.push({
      code: "jianying-draft-error",
      message: "目录「" + jianyingDir + "」里没有 videoeditor.dll；请用 --jianying-dir 指定剪映的版本目录（形如 …\\JianyingPro\\11.6.0.14552）。",
      path: jianyingDir
    });
    return { profile: SUPPORTED_JIANYING_VERSIONS[0]!, issues };
  }
  const digest = await sha256File(dllPath);
  const profile = SUPPORTED_JIANYING_VERSIONS.find((entry) => entry.sha256 === digest);
  if (profile === undefined) {
    issues.push({
      code: "jianying-draft-error",
      message: "videoeditor.dll 指纹（SHA-256 " + digest + "）不在已验证支持表内（当前支持剪映 " +
        SUPPORTED_JIANYING_VERSIONS.map((entry) => entry.jianying).join("、") + "）。剪映可能升级了，请勿继续生成；需先按 vendor/README.md 重新适配。",
      path: dllPath
    });
    return { profile: SUPPORTED_JIANYING_VERSIONS[0]!, issues };
  }
  return { profile, issues };
}

/** 剪映是否在运行（写入前必须完全退出）。 */
export function jianyingIsRunning(): boolean {
  try {
    const output = execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "latin1", windowsHide: true, timeout: 15000 }).toLowerCase();
    return output.includes("jianying");
  } catch {
    // tasklist 本身失败时按「未知」处理为不运行，避免误伤；真正写锁冲突会被后续步骤暴露。
    return false;
  }
}

function isStrictlyInsideDir(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normCandidate = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const relative = path.relative(normRoot, normCandidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function atomicWriteFileWithRetry(filePath: string, content: string, tag: string): Promise<void> {
  const existingStat = await fs.lstat(filePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`目标文件不是普通非符号链接文件，已拒绝写入：${filePath}`);
  }
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${tag}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  const buffer = Buffer.from(content, "utf8");
  const handle = await open(tmpPath, "wx", 0o666);
  try {
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        break;
      }
      await sleepMs(50 * (attempt + 1));
    }
  }
  await fs.unlink(tmpPath).catch(() => undefined);
  throw lastError;
}

export function formatJycryptoProcessOutput(result: {
  stdout?: string | null;
  stderr?: string | null;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error | null;
}): string {
  const parts: string[] = [];
  const stdio = ((result.stdout ?? "") + (result.stderr ?? "")).trim();
  if (stdio.length > 0) parts.push(stdio);
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    parts.push(code ? `error=${code}: ${result.error.message}` : `error=${result.error.message}`);
  }
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  }
  if (result.status !== 0 && result.status !== null && result.status !== undefined) {
    parts.push(`exit=${String(result.status)}`);
  }
  return parts.join(" | ");
}

function runJycrypto(jycryptoPath: string, jianyingDir: string, args: string[]): { ok: boolean; output: string } {
  try {
    const result = spawnSync(jycryptoPath, args, {
      env: buildJycryptoEnv(jianyingDir),
      windowsHide: true,
      timeout: 60000,
      encoding: "utf8"
    });
    const ok = result.status === 0 && !result.error && !result.signal;
    const output = ok
      ? ((result.stdout ?? "") + (result.stderr ?? "")).trim()
      : formatJycryptoProcessOutput(result);
    return { ok, output };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

/* ------------------------------ 主流程 ------------------------------ */

function validateDraftTargetDir(
  draftsRoot: string,
  draftName: string
): { ok: true; draftDir: string; resolvedDraftsRoot: string } | { ok: false; issue: VerificationIssue } {
  try {
    validateSafeDirectoryName(draftName, "草稿名称");
  } catch (error) {
    return {
      ok: false,
      issue: {
        code: "jianying-draft-error",
        message: error instanceof Error ? error.message : String(error),
        path: draftName
      }
    };
  }
  const resolvedDraftsRoot = path.resolve(draftsRoot);
  const draftDir = path.resolve(resolvedDraftsRoot, draftName);
  if (!isStrictlyInsideDir(draftDir, resolvedDraftsRoot)) {
    return {
      ok: false,
      issue: {
        code: "jianying-draft-error",
        message: "草稿目录超出 draftsRoot 边界：" + draftDir,
        path: draftDir
      }
    };
  }
  return { ok: true, draftDir, resolvedDraftsRoot };
}

/** 校验剪映根索引文本为合法的 JSON 普通对象（拒绝 null、数组和基本类型）。 */
export function parseJianyingRootIndex(indexRaw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(indexRaw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not a plain object");
  }
  return parsed as Record<string, unknown>;
}

/** 将草稿视频复制到 materials/video/：相同源路径去重，不同源路径同名自动加后缀防覆盖。 */
export async function copyDraftVideosDedup(
  segments: readonly Pick<DraftSegment, "sourceAbsolutePath" | "row">[],
  videoDir: string,
  projectRoot?: string
): Promise<string[]> {
  await fs.ensureDir(videoDir);
  const copiedBySource = new Set<string>();
  const usedVideoNames = new Set<string>();
  const copiedFiles: string[] = [];
  for (const segment of segments) {
    const sourceKey = process.platform === "win32"
      ? path.resolve(segment.sourceAbsolutePath).toLowerCase()
      : path.resolve(segment.sourceAbsolutePath);
    if (copiedBySource.has(sourceKey)) continue;
    copiedBySource.add(sourceKey);
    const rawBase = path.basename(segment.row.videoFile!);
    const ext = path.extname(rawBase);
    const stem = rawBase.slice(0, rawBase.length - ext.length);
    let targetName = rawBase;
    let suffix = 2;
    while (usedVideoNames.has(process.platform === "win32" ? targetName.toLowerCase() : targetName)) {
      targetName = `${stem}_${suffix}${ext}`;
      suffix += 1;
    }
    usedVideoNames.add(process.platform === "win32" ? targetName.toLowerCase() : targetName);
    if (projectRoot !== undefined) {
      await assertNoSymlinkInsideRoot(projectRoot, segment.sourceAbsolutePath, "草稿视频源文件");
    }
    const sourceStat = await fs.lstat(segment.sourceAbsolutePath);
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new Error(`草稿视频源文件不是普通非符号链接文件：${segment.sourceAbsolutePath}`);
    }
    const destPath = path.resolve(videoDir, targetName);
    if (!isStrictlyInsideDir(destPath, videoDir)) {
      throw new Error(`草稿视频目标路径越界：${destPath}`);
    }
    await assertNoSymlinkInsideRoot(videoDir, destPath, "草稿视频目标路径");
    await fs.copyFile(segment.sourceAbsolutePath, destPath);
    copiedFiles.push(targetName);
  }
  return copiedFiles;
}

function isProcessAliveForLock(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function withJianyingIndexLock<T>(indexFilePath: string, fn: () => Promise<T>): Promise<T> {
  const indexDir = path.dirname(path.resolve(indexFilePath));
  const lockPath = path.join(indexDir, ".root_meta_info.cranefilm.lock");
  const timeoutMs = 10_000;
  const staleMs = 60_000;
  const deadline = Date.now() + timeoutMs;
  const localHost = os.hostname();
  const payload = JSON.stringify({
    pid: process.pid,
    hostname: localHost,
    createdAt: new Date().toISOString()
  });

  let acquired = false;
  let attempt = 0;
  while (!acquired) {
    const existingLockStat = await fs.lstat(lockPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (existingLockStat && (existingLockStat.isSymbolicLink() || !existingLockStat.isFile())) {
      throw new Error(`剪映索引锁文件不是普通非符号链接文件，已拒绝写入：${lockPath}`);
    }
    try {
      const handle = await open(lockPath, "wx", 0o666);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
      break;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw error;
      }
      // 仅在持锁进程已退出或锁陈旧时回收，防止并发生成草稿互相覆盖 root_meta_info.json。
      const lockStat = await fs.lstat(lockPath).catch(() => null);
      if (lockStat) {
        if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
          throw new Error(`剪映索引锁文件不是普通非符号链接文件，已拒绝写入：${lockPath}`);
        }
        let stale = Date.now() - lockStat.mtimeMs > staleMs;
        try {
          const raw = await fs.readFile(lockPath, "utf8");
          const parsed = JSON.parse(raw) as { pid?: unknown; hostname?: unknown };
          if (
            typeof parsed.pid === "number" &&
            (typeof parsed.hostname !== "string" || parsed.hostname === localHost) &&
            !isProcessAliveForLock(parsed.pid)
          ) {
            stale = true;
          }
        } catch {
          // 锁文件正在写入或内容不完整时等待下一次重试。
        }
        if (stale) {
          const recoverPath = `${lockPath}.recover-${process.pid}-${randomUUID().slice(0, 8)}`;
          const recoverStat = await fs.lstat(recoverPath).catch(() => null);
          if (!recoverStat) {
            const moved = await fs.rename(lockPath, recoverPath).then(() => true, () => false);
            if (moved) {
              await fs.unlink(recoverPath).catch(() => undefined);
              continue;
            }
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待剪映索引锁超时（${lockPath}）；请确认没有另一个草稿生成任务正在运行。`);
      }
      attempt += 1;
      await sleepMs(Math.min(80, 20 * attempt));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.unlink(lockPath).catch(() => undefined);
  }
}

async function verifyEncryptedDraftOutput(filePath: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const stat = await fs.lstat(filePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!stat) {
    return { ok: false, reason: "加密后未生成目标密文文件" };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, reason: "目标密文输出不是普通非符号链接文件" };
  }
  if (stat.size <= 0) {
    return { ok: false, reason: "目标密文输出为空文件（0 字节）" };
  }
  return { ok: true };
}

/**
 * 生成剪映原生草稿（D3）：明文构造 → jycrypto 加密 → 全新目录落盘 → 注册索引。
 * 落盘前拒绝覆盖任何已存在内容；索引改动前把原文件备份进草稿目录的 .cranefilm/。
 */
export async function generateJianyingDraft(options: GenerateDraftOptions): Promise<DraftResult> {
  const issues: VerificationIssue[] = [];
  const fail = (plan: DraftPlan | null): DraftResult => ({
    ok: false,
    plan,
    draftDir: null,
    draftId: null,
    timelineId: null,
    indexRegistered: false,
    issues
  });

  // 最先拦截非法草稿名与目录越界（无副作用，即使没有匹配的剪映 DLL 也立即报错）。
  if (options.draftName !== undefined) {
    const earlyTarget = validateDraftTargetDir(options.draftsRoot, options.draftName);
    if (!earlyTarget.ok) {
      issues.push(earlyTarget.issue);
      return fail(null);
    }
  }

  if (jianyingIsRunning()) {
    issues.push({
      code: "jianying-draft-error",
      message: "剪映正在运行（检测到进程）。运行中的剪映会锁住并重写草稿目录；请先完全退出剪映（含托盘）再生成。",
      path: options.draftsRoot
    });
    return fail(null);
  }
  if (!(await fs.pathExists(options.jycryptoPath))) {
    issues.push({
      code: "jianying-draft-error",
      message: "找不到加解密工具「" + options.jycryptoPath + "」；工具随 CLI 分发（apps/cli/vendor/win-x64/jycrypto.exe），缺失请重新安装或用 --jycrypto 指定路径。",
      path: options.jycryptoPath
    });
    return fail(null);
  }
  const { profile, issues: profileIssues } = await resolveJianyingProfile(options.jianyingDir);
  issues.push(...profileIssues);
  if (profileIssues.length > 0) return fail(null);

  const plan = await buildDraftPlan(options.projectRoot, options.draftName);
  const blocking = plan.issues.filter((issue) => issue.code !== "roughcut-missing-material" && issue.code !== "jianying-draft-skip");
  if (blocking.length > 0) {
    issues.push(...blocking);
    return fail(plan);
  }
  if (plan.segments.length === 0) {
    issues.push({
      code: "jianying-draft-error",
      message: "没有任何可生成的时间线段（全部镜头缺素材或不可用）；先补齐素材或刷新顺序表（roughcut plan）。",
      path: options.projectRoot
    });
    return fail(plan);
  }
  issues.push(...plan.issues);

  const targetCheck = validateDraftTargetDir(options.draftsRoot, plan.draftName);
  if (!targetCheck.ok) {
    issues.push(targetCheck.issue);
    return fail(plan);
  }
  const { draftDir, resolvedDraftsRoot } = targetCheck;
  try {
    await assertNonSymlinkDirectoryIfExists(resolvedDraftsRoot, "剪映草稿根目录");
  } catch (error) {
    issues.push({
      code: "jianying-draft-error",
      message: error instanceof Error ? error.message : String(error),
      path: resolvedDraftsRoot
    });
    return fail(plan);
  }
  const safeRemoveDraftDir = async (): Promise<void> => {
    if (isStrictlyInsideDir(draftDir, resolvedDraftsRoot)) {
      await fs.remove(draftDir).catch(() => undefined);
    }
  };
  const draftDirStat = await fs.lstat(draftDir).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (draftDirStat !== null) {
    issues.push({
      code: "jianying-draft-error",
      message: draftDirStat.isSymbolicLink()
        ? "草稿目标路径是符号链接（含悬空软链），已拒绝写入：" + draftDir
        : "草稿目录已存在：" + draftDir + "；为不覆盖任何已有内容，本次未生成。请换 --name 或先在剪映里删掉旧草稿。",
      path: draftDir
    });
    return fail(plan);
  }
  try {
    await assertNoSymlinkInsideRoot(resolvedDraftsRoot, draftDir, "剪映草稿目录");
  } catch (error) {
    issues.push({
      code: "jianying-draft-error",
      message: error instanceof Error ? error.message : String(error),
      path: draftDir
    });
    return fail(plan);
  }
  const indexStat = await fs.lstat(options.indexFilePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!indexStat) {
    issues.push({
      code: "jianying-draft-error",
      message: "找不到剪映草稿索引「" + options.indexFilePath + "」；请确认剪映草稿位置（root_meta_info.json）后用 --index-file 指定。",
      path: options.indexFilePath
    });
    return fail(plan);
  }
  if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
    issues.push({
      code: "jianying-draft-error",
      message: "剪映草稿索引不是普通非符号链接文件（" + options.indexFilePath + "）；已拒绝读写。",
      path: options.indexFilePath
    });
    return fail(plan);
  }
  const indexRaw = await fs.readFile(options.indexFilePath, "utf8");
  let rootIndex: Record<string, unknown>;
  try {
    rootIndex = parseJianyingRootIndex(indexRaw);
    if (rootIndex.all_draft_store !== undefined && !Array.isArray(rootIndex.all_draft_store)) {
      throw new Error("all_draft_store must be an array");
    }
  } catch {
    issues.push({
      code: "jianying-draft-error",
      message: "剪映草稿索引不是合法 JSON 对象或 all_draft_store 不是数组（" + options.indexFilePath + "）；为不破坏索引，本次未生成草稿。",
      path: options.indexFilePath
    });
    return fail(plan);
  }

  const materialsSize = plan.segments.reduce(async (sumPromise, segment) => {
    const sum = await sumPromise;
    try {
      return sum + (await fs.stat(segment.sourceAbsolutePath)).size;
    } catch {
      return sum;
    }
  }, Promise.resolve(0));
  const ctx: BuildJsonContext = {
    ids: { draftId: uuidUpper(), timelineId: uuidUpper(), projectId: uuidUpper(), trackId: uuidUpper() },
    nowMicros: Date.now() * 1000,
    canvas: { width: options.canvasWidth ?? 1920, height: options.canvasHeight ?? 1080 },
    profile,
    draftDir,
    draftsRoot: resolvedDraftsRoot,
    draftName: plan.draftName,
    totalDurationMicros: plan.totalDurationMicros,
    materialsSizeBytes: await materialsSize
  };
  const json = buildDraftJson(plan, ctx);
  const contentText = JSON.stringify(json.content);
  const metaText = JSON.stringify(json.meta);
  const templateText = JSON.stringify({ ...json.content, is_minimal_draft: false });

  // 加密自检先行：引擎不可用就不动任何文件。
  const selfCheck = runJycrypto(options.jycryptoPath, options.jianyingDir, ["self"]);
  if (!selfCheck.ok || !selfCheck.output.includes("match=1")) {
    issues.push({
      code: "jianying-draft-error",
      message: "加解密引擎自检失败（" + selfCheck.output + "）；请确认剪映目录完整且版本未变。",
      path: options.jianyingDir
    });
    return fail(plan);
  }

  // 落盘：明文副本与索引备份都收进草稿目录的 .cranefilm/，便于排查与回滚。
  const plainDir = path.join(draftDir, ".cranefilm");
  try {
    await fs.ensureDir(plainDir);
    await fs.ensureDir(path.join(draftDir, "Timelines", ctx.ids.timelineId));
    await fs.ensureDir(path.join(draftDir, "materials", "video"));
    await fs.ensureDir(path.join(draftDir, "common_attachment"));
    await fs.ensureDir(path.join(draftDir, ".backup", ctx.ids.timelineId));
    await fs.ensureDir(path.join(draftDir, ".backup", "projectBackUp"));

    const plainContentPath = path.join(plainDir, "draft_content.plain.json");
    const plainMetaPath = path.join(plainDir, "draft_meta_info.plain.json");
    await fs.writeFile(plainContentPath, contentText, "utf8");
    await fs.writeFile(plainMetaPath, metaText, "utf8");

    const draftContentPath = path.join(draftDir, "draft_content.json");
    const encContent = runJycrypto(options.jycryptoPath, options.jianyingDir, ["enc", plainContentPath, draftContentPath]);
    if (!encContent.ok || !encContent.output.includes("roundtrip=1")) {
      issues.push({ code: "jianying-draft-error", message: "草稿正文加密失败：" + encContent.output, path: draftDir });
      await safeRemoveDraftDir();
      return fail(plan);
    }
    const contentCheck = await verifyEncryptedDraftOutput(draftContentPath);
    if (!contentCheck.ok) {
      issues.push({
        code: "jianying-draft-error",
        message: "草稿正文加密校验失败（" + contentCheck.reason + "）：" + draftContentPath,
        path: draftContentPath
      });
      await safeRemoveDraftDir();
      return fail(plan);
    }
    const draftMetaPath = path.join(draftDir, "draft_meta_info.json");
    const encMeta = runJycrypto(options.jycryptoPath, options.jianyingDir, ["enc", plainMetaPath, draftMetaPath]);
    if (!encMeta.ok || !encMeta.output.includes("roundtrip=1")) {
      issues.push({ code: "jianying-draft-error", message: "草稿元信息加密失败：" + encMeta.output, path: draftDir });
      await safeRemoveDraftDir();
      return fail(plan);
    }
    const metaCheck = await verifyEncryptedDraftOutput(draftMetaPath);
    if (!metaCheck.ok) {
      issues.push({
        code: "jianying-draft-error",
        message: "草稿元信息加密校验失败（" + metaCheck.reason + "）：" + draftMetaPath,
        path: draftMetaPath
      });
      await safeRemoveDraftDir();
      return fail(plan);
    }
    await fs.copy(path.join(draftDir, "draft_content.json"), path.join(draftDir, "draft_content.json.bak"));
    await fs.copy(path.join(draftDir, "draft_content.json"), path.join(draftDir, "template-2.tmp"));
    await fs.writeFile(path.join(draftDir, "Timelines", ctx.ids.timelineId, "template.json"), templateText, "utf8");
    await fs.writeFile(path.join(draftDir, "template.json"), templateText, "utf8");
    await fs.writeFile(path.join(draftDir, "Timelines", "project.json"), JSON.stringify(json.project), "utf8");
    await fs.copy(path.join(draftDir, "Timelines", "project.json"), path.join(draftDir, "Timelines", "project.json.bak"));

    await copyDraftVideosDedup(plan.segments, path.join(draftDir, "materials", "video"), options.projectRoot);

    const nowSeconds = Math.floor(ctx.nowMicros / 1_000_000);
    await fs.writeFile(
      path.join(draftDir, "draft_settings"),
      "[General]\ndraft_create_time=" + nowSeconds + "\ndraft_last_edit_time=" + nowSeconds +
      "\nreal_edit_seconds=0\nreal_edit_keys=0\ncloud_last_modify_platform=\n",
      "utf8"
    );
    await fs.writeFile(path.join(draftDir, "timeline_layout.json"), JSON.stringify({
      activeTimeline: ctx.ids.timelineId,
      dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: [ctx.ids.timelineId], timelineNames: ["时间线01"] }],
      layoutOrientation: 1
    }), "utf8");
    await fs.writeFile(path.join(draftDir, "draft_virtual_store.json"), JSON.stringify({
      draft_materials: [],
      draft_virtual_store: [
        { type: 0, value: [] },
        { type: 1, value: [] },
        { type: 2, value: [{ id: "", is_encrypted: true, is_hidden: true, path: "draft_content.json" }] }
      ]
    }), "utf8");
    await fs.writeFile(path.join(draftDir, "key_value.json"), "{}", "utf8");
    await fs.writeFile(path.join(draftDir, "performance_opt_info.json"), '{"open":false,"tasks":[]}', "utf8");
    await fs.writeFile(path.join(draftDir, "draft_agency_config.json"),
      '{"is_auto_agency_enabled":false,"is_auto_agency_popup":false,"is_single_agency_mode":false,"marterials":null,"use_converter":false,"video_resolution":720}', "utf8");
    await fs.writeFile(path.join(draftDir, "draft_biz_config.json"), "", "utf8");
    await fs.writeFile(path.join(draftDir, "attachment_pc_common.json"),
      '{"ai_packaging_infos":[],"ai_packaging_report_info":{"caption_id_list":[],"commercial_material":"","material_source":"","method":"","page_from":"","style":"","task_id":"","text_style":"","tos_id":"","video_category":""},"broll":{"ai_packaging_infos":[],"ai_packaging_report_info":{"caption_id_list":[],"commercial_material":"","material_source":"","method":"","page_from":"","style":"","task_id":"","text_style":"","tos_id":"","video_category":""}},"commercial_music_category_ids":[],"pc_feature_flag":0,"recognize_tasks":[],"template_item_infos":[],"unlock_template_ids":[]}', "utf8");
    await fs.writeFile(path.join(draftDir, "common_attachment", "attachment_id_mapping.json"),
      '{"id_mapping":{"mapping":[],"next_index":1000,"version":"1.0.0"}}', "utf8");
    await fs.writeFile(path.join(draftDir, "common_attachment", "attachment_pc_timeline.json"),
      '{"reference_lines_config":{"horizontal_lines":[],"is_lock":false,"is_visible":false,"vertical_lines":[]},"safe_area_type":0}', "utf8");
    for (const name of ["attachment_action_scene.json", "attachment_plugin_draft.json", "attachment_script_video.json"]) {
      await fs.writeFile(path.join(draftDir, "common_attachment", name), "", "utf8");
    }
    await fs.writeFile(path.join(plainDir, "root_meta_info.backup.json"), indexRaw, "utf8");
  } catch (error) {
    await safeRemoveDraftDir();
    issues.push({
      code: "jianying-draft-error",
      message: "草稿目录写入失败（已清除半成品）：" + (error instanceof Error ? error.message : String(error)),
      path: draftDir
    });
    return fail(plan);
  }

  // 索引注册：在跨进程索引锁内重读最新 root_meta_info.json、更新备份并单调递增 draft_ids 后原子替换。
  const newStoreEntry: Record<string, unknown> = {
    cloud_draft_cover: false,
    cloud_draft_sync: false,
    draft_cloud_last_action_download: false,
    draft_cloud_purchase_info: "",
    draft_cloud_template_id: "",
    draft_cloud_tutorial_info: "",
    draft_cloud_videocut_purchase_info: "",
    draft_cover: toPosix(path.join(draftDir, "draft_cover.jpg")),
    draft_fold_path: toPosix(draftDir),
    draft_id: ctx.ids.draftId,
    draft_is_ai_shorts: false,
    draft_is_cloud_temp_draft: false,
    draft_is_infinite_canvas_draft: false,
    draft_is_invisible: false,
    draft_is_pippit_draft: false,
    draft_is_web_article_video: false,
    draft_json_file: toPosix(path.join(draftDir, "draft_content.json")),
    draft_name: plan.draftName,
    draft_new_version: "",
    draft_root_path: toPosix(resolvedDraftsRoot),
    draft_timeline_materials_size: ctx.materialsSizeBytes,
    draft_type: "",
    draft_web_article_video_enter_from: "",
    pippit_avatar_url: "", pippit_extra_info: "", pippit_id: "", pippit_user_name: "",
    streaming_edit_draft_ready: true,
    tm_draft_cloud_completed: "",
    tm_draft_cloud_entry_id: -1,
    tm_draft_cloud_modified: 0,
    tm_draft_cloud_parent_entry_id: -1,
    tm_draft_cloud_space_id: -1,
    tm_draft_cloud_user_id: -1,
    tm_draft_create: ctx.nowMicros,
    tm_draft_modified: ctx.nowMicros,
    tm_draft_removed: 0,
    tm_duration: ctx.totalDurationMicros
  };
  try {
    await withJianyingIndexLock(options.indexFilePath, async () => {
      const latestStat = await fs.lstat(options.indexFilePath);
      if (latestStat.isSymbolicLink() || !latestStat.isFile()) {
        throw new Error(`剪映草稿索引不是普通非符号链接文件（${options.indexFilePath}）；已拒绝读写。`);
      }
      const latestIndexRaw = await fs.readFile(options.indexFilePath, "utf8");
      const latestRootIndex = parseJianyingRootIndex(latestIndexRaw);
      if (latestRootIndex.all_draft_store !== undefined && !Array.isArray(latestRootIndex.all_draft_store)) {
        throw new Error("all_draft_store must be an array");
      }
      await fs.writeFile(path.join(plainDir, "root_meta_info.backup.json"), latestIndexRaw, "utf8");
      const entries = Array.isArray(latestRootIndex.all_draft_store)
        ? (latestRootIndex.all_draft_store as Record<string, unknown>[])
        : [];
      entries.unshift(newStoreEntry);
      const prevDraftIds =
        typeof latestRootIndex.draft_ids === "number" && Number.isFinite(latestRootIndex.draft_ids)
          ? Math.trunc(latestRootIndex.draft_ids)
          : 0;
      latestRootIndex.all_draft_store = entries;
      latestRootIndex.draft_ids = Math.max(prevDraftIds, entries.length);
      try {
        await atomicWriteFileWithRetry(options.indexFilePath, JSON.stringify(latestRootIndex), "tmp-root_meta");
      } catch (writeError) {
        await atomicWriteFileWithRetry(options.indexFilePath, latestIndexRaw, "restore-root_meta").catch(() => undefined);
        throw writeError;
      }
    });
  } catch (error) {
    issues.push({
      code: "jianying-draft-error",
      message: "剪映草稿索引写入失败（已尝试恢复原索引）：" + (error instanceof Error ? error.message : String(error)),
      path: options.indexFilePath
    });
    return { ok: false, plan, draftDir, draftId: ctx.ids.draftId, timelineId: ctx.ids.timelineId, indexRegistered: false, issues };
  }

  // 缺素材/跳过是信息性提示（交付物里如实标注），不算失败；其余 issue 一律压低 ok。
  const failed = issues.some((issue) => issue.code !== "roughcut-missing-material" && issue.code !== "jianying-draft-skip");
  return { ok: !failed, plan, draftDir, draftId: ctx.ids.draftId, timelineId: ctx.ids.timelineId, indexRegistered: true, issues };
}

/** 命令行摘要；结尾固定提示人工终审（文件写成功不等于结论）。 */
export function renderJianyingDraftSummary(result: DraftResult): string {
  const lines: string[] = [];
  if (result.plan === null) {
    lines.push("剪映草稿生成未开始：前置条件不满足。");
  } else {
    lines.push("草稿名：" + result.plan.draftName);
    for (const segment of result.plan.segments) {
      lines.push(
        "  " + String(segment.row.cutOrder).padStart(2, " ") + ". " + segment.row.shotKey + "｜" + segment.row.videoFile +
        "｜" + (segment.durationMicros / 1_000_000).toFixed(1) + " 秒"
      );
    }
    lines.push("合计 " + (result.plan.totalDurationMicros / 1_000_000).toFixed(1) + " 秒（" + result.plan.segments.length + " 段）");
    if (result.plan.skipped.length > 0) {
      lines.push("跳过 " + result.plan.skipped.length + " 个镜头：");
      for (const skip of result.plan.skipped) {
        lines.push("  - " + skip.shotKey + "：" + skip.reason);
      }
    }
  }
  if (result.draftDir !== null) {
    const isRegistered = result.indexRegistered ?? result.ok;
    lines.push("草稿目录：" + result.draftDir);
    if (isRegistered) {
      lines.push("已注册剪映索引（原索引备份在草稿目录 .cranefilm/ 下）。");
      lines.push("下一步（必做）：打开剪映 → 首页应出现「" + (result.plan?.draftName ?? "") + "」→ 打开核对顺序、时长与素材；这一步人工确认之前，产物按未验证对待。");
    } else {
      lines.push("草稿目录已写入但未注册到剪映索引（root_meta_info.json 写入失败）；请排查原因后清理半成品目录再重试。");
    }
  }
  if (result.issues.length > 0) {
    lines.push("需要注意 " + String(result.issues.length) + " 条：");
    for (const issue of result.issues) {
      lines.push("  ! [" + issue.code + "] " + issue.message);
    }
  }
  return lines.join("\n");
}
