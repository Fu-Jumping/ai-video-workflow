// 开发演示挂载 —— 仅 import.meta.env.DEV 且 URL 带 ?demo=1 时由 main.tsx 装入。
// 内存桌面桥桩 + 固定夹具（与 tests/ui/helpers 的路由桩同思路，但不依赖 vitest），
// 供浏览器直接打开 dev server 截图验收；生产构建不含本模块。
import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import type {
  AudioTrackExtensionItemStored,
  AudioTrackKind,
  ExportPreflightIssue,
  ProjectAudioAssetItem,
  SequenceAudioTrackView,
  SequenceSegmentView,
} from "./lib/delivery-client.js";
import type { DesktopBridge } from "./lib/desktop.js";
import type { HealthCheckSummary, MediaStatus, OpenProjectSummary, ProjectOverview, TaskView } from "./lib/types.js";

/** 打开摘要夹具（与测试夹具同构：两场三镜头、总表入口齐全）。 */
const SUMMARY: OpenProjectSummary = {
  projectName: "云上早市（演示）",
  projectRoot: "E:/演示/云上早市",
  mode: "content-tree",
  formatVersion: 1,
  contentRootExists: true,
  overviewTables: {
    shotOverview: { relPath: "03_分镜与镜头/00_镜头总表.md", exists: true },
    storyboardOverview: { relPath: "03_分镜与镜头/01_分镜总表.md", exists: true },
  },
  shotCount: 3,
  scenes: [
    {
      sceneId: "scene-001",
      directoryRelPath: "03_分镜与镜头/场-001",
      overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
      overviewName: "开市清晨",
      groups: [
        {
          groupId: "group-001",
          overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
          overviewName: "入场与热气",
          shots: [
            { shotId: "shot-001", displayName: "开场推门", pendingCount: 2 },
            { shotId: "shot-002", displayName: "热气特写", pendingCount: 0 },
          ],
        },
        {
          groupId: "group-002",
          overviewRelPath: "03_分镜与镜头/场-001/镜头组-002/00_镜头组总览.md",
          shots: [{ shotId: "shot-003", pendingCount: 1 }],
        },
      ],
    },
    { sceneId: "scene-002", directoryRelPath: "03_分镜与镜头/场-002", overviewRelPath: "03_分镜与镜头/场-002/00_场总览.md", groups: [] },
  ],
};

const OVERVIEW: ProjectOverview = {
  projectName: SUMMARY.projectName,
  logline: "一位年轻摊主在云端市集的一日经营与治愈。",
  currentStep: "04_关键帧生成",
  shotCount: 3,
  issues: [{ code: "missing-table-row", message: "镜头 shot-001 未列入镜头总表。" }],
  warnings: ["素材记录「assets/library/关键帧/记录.md」声明的记录版本是 1，本工具按版本 2 解析。"],
  pendingProposals: [".cranefilm/proposals/pending/2026-10-27-开场修订.md"],
  libtv: {
    available: true,
    keyframes: { total: 3, approved: 2, pending: 1, failed: 0, generating: 0 },
    videos: { total: 1, generated: 1, failed: 0, generating: 0 },
  },
};

const MEDIA: MediaStatus = {
  totalAssets: 4,
  readyAssets: 2,
  pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"],
  byShot: [
    { shotId: "shot-001", totalAssets: 2, readyAssets: 1, pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"] },
    { shotId: "shot-002", totalAssets: 2, readyAssets: 2, pending: [] },
  ],
};

const TASKS: TaskView[] = [];

const INITIAL_DEMO_AUDIO_ASSETS: ProjectAudioAssetItem[] = [
  {
    fileName: "dubbing_opening_a1b2c3d4.wav",
    relativePath: "assets/library/audio/dubbing_opening_a1b2c3d4.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 403244,
    sha256: "1".repeat(64),
    durationSeconds: 4.2,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-10-27T08:10:00.000Z",
  },
  {
    fileName: "bgm_morning_market_e5f6a7b8.mp3",
    relativePath: "assets/library/audio/bgm_morning_market_e5f6a7b8.mp3",
    extension: ".mp3",
    format: "mp3",
    mimeType: "audio/mpeg",
    sizeBytes: 384000,
    sha256: "2".repeat(64),
    durationSeconds: 16.0,
    sampleRate: 44100,
    channels: 2,
    bitrateKbps: 192,
    updatedAt: "2026-10-27T08:12:00.000Z",
  },
  {
    fileName: "sfx_door_chime_c9d0e1f2.wav",
    relativePath: "assets/library/audio/sfx_door_chime_c9d0e1f2.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 153644,
    sha256: "3".repeat(64),
    durationSeconds: 1.6,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-10-27T08:14:00.000Z",
  },
  {
    fileName: "sfx_steam_hiss_11223344.wav",
    relativePath: "assets/library/audio/sfx_steam_hiss_11223344.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 230444,
    sha256: "4".repeat(64),
    durationSeconds: 2.4,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-10-27T08:15:00.000Z",
  },
];

const INITIAL_DEMO_AUDIO_TRACKS: AudioTrackExtensionItemStored[] = [
  {
    id: "audio_dub_01",
    kind: "dubbing",
    relativePath: "assets/library/audio/dubbing_opening_a1b2c3d4.wav",
    startSeconds: 0.2,
    endSeconds: 4.4,
    trimStartSeconds: 0,
    sourceDurationSeconds: 4.2,
    volume: 1.15,
    muted: false,
    fadeInSeconds: 0.1,
    fadeOutSeconds: 0.2,
    loop: false,
    label: "开场旁白",
  },
  {
    id: "audio_bgm_01",
    kind: "bgm",
    relativePath: "assets/library/audio/bgm_morning_market_e5f6a7b8.mp3",
    startSeconds: 0,
    endSeconds: 12,
    trimStartSeconds: 0,
    sourceDurationSeconds: 16.0,
    volume: 0.35,
    muted: false,
    fadeInSeconds: 0.8,
    fadeOutSeconds: 1.2,
    loop: true,
    label: "清晨市集配乐",
  },
  {
    id: "audio_sfx_01",
    kind: "sfx",
    relativePath: "assets/library/audio/sfx_door_chime_c9d0e1f2.wav",
    startSeconds: 0.4,
    endSeconds: 2.0,
    trimStartSeconds: 0,
    sourceDurationSeconds: 1.6,
    volume: 0.9,
    muted: false,
    fadeInSeconds: 0,
    fadeOutSeconds: 0.15,
    loop: false,
    label: "推门风铃",
  },
  {
    id: "audio_sfx_02",
    kind: "sfx",
    relativePath: "assets/library/audio/sfx_steam_hiss_11223344.wav",
    startSeconds: 4.5,
    endSeconds: 6.9,
    trimStartSeconds: 0,
    sourceDurationSeconds: 2.4,
    volume: 0.85,
    muted: false,
    fadeInSeconds: 0.1,
    fadeOutSeconds: 0.3,
    loop: false,
    label: "蒸汽热气",
  },
];

function demoAudioExt(fileName: string): { ext: string; format: ProjectAudioAssetItem["format"]; mime: string } {
  const matched = fileName.toLowerCase().match(/(\.[a-z0-9]+)$/u);
  const ext = matched ? matched[1]! : ".wav";
  if (ext === ".mp3") return { ext, format: "mp3", mime: "audio/mpeg" };
  if (ext === ".m4a") return { ext, format: "m4a", mime: "audio/mp4" };
  if (ext === ".aac") return { ext, format: "aac", mime: "audio/aac" };
  if (ext === ".ogg") return { ext, format: "ogg", mime: "audio/ogg" };
  if (ext === ".flac") return { ext, format: "flac", mime: "audio/flac" };
  return { ext: ".wav", format: "wav", mime: "audio/wav" };
}

const HEALTH_SUMMARY: HealthCheckSummary = {
  checkedAt: "2026-10-27T08:30:00.000Z",
  projectName: SUMMARY.projectName,
  projectRoot: SUMMARY.projectRoot,
  mode: "content-tree",
  headline: "先看镜头 shot-001 的内容与执行对不上，其余两件按顺序处理。",
  buckets: {
    mismatches: [{ code: "content-execution-mismatch", message: "镜头 shot-001 的分镜描述与执行文件对不上。", shotIds: ["shot-001"] }],
    needsRecheck: [{ code: "content-stale", message: "镜头组总览改完还没有重新整理。", shotIds: [] }],
    todos: [{ code: "keyframe-missing", message: "镜头 shot-003 还缺一张关键帧。", shotIds: ["shot-003"] }],
  },
  affectedShots: ["shot-001", "shot-003"],
  stats: { issueCount: 3, acceptedDeviationCount: 1, shotCount: 3, durationMs: 1200 },
};

/** 按端点返回夹具的内存桥桩；装到 window.desktop 供页面走真实调用链。 */
export function installDemoBridge(): void {
  const ok = <T,>(data: T): ApiRequestResult => ({ status: 200, body: { ok: true, data } });
  const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const rawLang = params?.get("lang");
  const initialLocale =
    rawLang === "en" ||
    rawLang === "ja" ||
    rawLang === "fr" ||
    rawLang === "es" ||
    rawLang === "zh-CN" ||
    rawLang === "zh-TW" ||
    rawLang === "system"
      ? rawLang
      : rawLang === "zh"
        ? "zh-CN"
        : rawLang === "tw" || rawLang === "zh-tw" || rawLang === "zh-Hant"
          ? "zh-TW"
          : "system";
  let settings = {
    writeMode: {
      value: "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "来自默认值（确认后写）：文件写入必须经提案确认。",
    },
    themeMode: "dark",
    localeMode: initialLocale,
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    generationExtension: {
      enabled: false,
      provider: "dreamina",
      dreaminaCliPath: null,
      dreaminaProfile: "default",
      libtvAccountBaseUrl: "https://api2.liblib.art",
      libtvCanvasBaseUrl: "https://api.liblib.tv",
      libtvCanvasId: null,
      libtvAllowInsecureLocalHttp: false,
      libtvCredentialsConfigured: false,
    },
    savedAt: null,
    storage: { persistent: false },
    notes: [],
  };

  let roughCutEnabled = true;
  let demoAudioAssets: ProjectAudioAssetItem[] = INITIAL_DEMO_AUDIO_ASSETS.map((a) => ({ ...a }));
  let demoFingerprintSeq = 1;
  let demoSequenceUpdatedAt = "2026-10-27T08:20:00.000Z";
  let demoUsages: SequenceSegmentView[] = [
    {
      order: 1,
      usageId: "usage-001",
      shotId: "shot-001",
      shotKey: "场-001/镜头组-001/镜头-001",
      sceneId: "scene-001",
      groupId: "group-001",
      shotExists: true,
      storyboardIds: ["storyboard-01"],
      storyboardNames: ["分镜-01"],
      clipType: "video" as const,
      draftRelativePath: null as string | null,
      trimStartSeconds: 0,
      trimEndSeconds: 4 as number | null,
      availableDurationSnapshot: 4 as number | null,
      audioEnabled: true,
      audioVolume: 1,
      fitModeOverride: null as "contain" | "cover" | null,
      note: "推门入画" as string | null,
      stillImage: { status: "missing" as const, fileName: null, absolutePath: null, selectionStatus: "missing" as const },
      selection: {
        status: "accepted" as const,
        identity: { category: "video" as const, objectId: "镜头-001", purpose: "视频" },
        fileName: "镜头-001_v001_c01.mp4",
        version: 1,
        candidate: 1,
        reviewStatus: "accepted",
        fileExists: true,
        durationSeconds: 4,
        absolutePath: `${SUMMARY.projectRoot}/05_视频生成/场-001/镜头-001_v001_c01.mp4`,
        effectiveSeconds: 4,
      },
      recalculation: null,
      recalculationBlocked: false,
    },
    {
      order: 2,
      usageId: "usage-002",
      shotId: "shot-002",
      shotKey: "场-001/镜头组-001/镜头-002",
      sceneId: "scene-001",
      groupId: "group-001",
      shotExists: true,
      storyboardIds: ["storyboard-02"],
      storyboardNames: ["分镜-02"],
      clipType: "video" as const,
      draftRelativePath: null as string | null,
      trimStartSeconds: 0,
      trimEndSeconds: 4 as number | null,
      availableDurationSnapshot: 4 as number | null,
      audioEnabled: true,
      audioVolume: 1,
      fitModeOverride: null as "contain" | "cover" | null,
      note: "热气特写" as string | null,
      stillImage: { status: "missing" as const, fileName: null, absolutePath: null, selectionStatus: "missing" as const },
      selection: {
        status: "accepted" as const,
        identity: { category: "video" as const, objectId: "镜头-002", purpose: "视频" },
        fileName: "镜头-002_v001_c01.mp4",
        version: 1,
        candidate: 1,
        reviewStatus: "accepted",
        fileExists: true,
        durationSeconds: 4,
        absolutePath: `${SUMMARY.projectRoot}/05_视频生成/场-001/镜头-002_v001_c01.mp4`,
        effectiveSeconds: 4,
      },
      recalculation: null,
      recalculationBlocked: false,
    },
    {
      order: 3,
      usageId: "usage-003",
      shotId: "shot-003",
      shotKey: "场-001/镜头组-002/镜头-003",
      sceneId: "scene-001",
      groupId: "group-002",
      shotExists: true,
      storyboardIds: ["storyboard-03"],
      storyboardNames: ["分镜-03"],
      clipType: "placeholder_still" as const,
      draftRelativePath: null as string | null,
      trimStartSeconds: 0,
      trimEndSeconds: 4 as number | null,
      availableDurationSnapshot: null as number | null,
      audioEnabled: true,
      audioVolume: 1,
      fitModeOverride: null as "contain" | "cover" | null,
      note: "雾中街景暂代静图" as string | null,
      stillImage: { status: "missing" as const, fileName: null, absolutePath: null, selectionStatus: "missing" as const },
      selection: {
        status: "missing" as const,
        identity: null,
        fileName: null,
        version: null,
        candidate: null,
        reviewStatus: null,
        fileExists: false,
        durationSeconds: null,
        absolutePath: null,
        effectiveSeconds: 4,
      },
      recalculation: null,
      recalculationBlocked: false,
    },
  ];
  let demoSubtitles = [
    {
      id: "sub-001",
      primaryText: "清晨六点，云上早市准时开张。",
      secondaryText: "At 6 a.m., the cloud market opens on time.",
      speaker: "旁白",
      anchorUsageId: "usage-001" as string | null,
      offsetStart: 0.2,
      offsetEnd: 3.4,
      absStart: null as null,
      absEnd: null as null,
      resolvedAbsStart: 0.2 as number | null,
      resolvedAbsEnd: 3.4 as number | null,
    },
    {
      id: "sub-002",
      primaryText: "第一笼热气升起，街巷渐渐醒来。",
      secondaryText: "Steam rises as the alley slowly wakes.",
      speaker: "旁白",
      anchorUsageId: "usage-002" as string | null,
      offsetStart: 0.3,
      offsetEnd: 3.5,
      absStart: null as null,
      absEnd: null as null,
      resolvedAbsStart: 4.3 as number | null,
      resolvedAbsEnd: 7.5 as number | null,
    },
  ];
  let demoAudioTracks: AudioTrackExtensionItemStored[] = INITIAL_DEMO_AUDIO_TRACKS.map((tr) => ({ ...tr }));
  const demoEdlItems = [
    {
      id: "edl-01",
      watchOrder: 1,
      shotId: "shot-001",
      sceneId: "scene-001",
      category: "转场/叠化" as const,
      description: "开场推门切至热气特写，保留 0.3 秒柔和叠化。",
      sourcePath: "06_执行计划/03_剪映后期剪辑清单.md",
      checked: false,
      checkedAt: null as string | null,
    },
  ];
  const demoTasks: TaskView[] = [...TASKS];

  const resolveDemoAudioViews = (): SequenceAudioTrackView[] => {
    return demoAudioTracks.map((tr) => {
      const asset = tr.relativePath ? demoAudioAssets.find((a) => a.relativePath === tr.relativePath) : undefined;
      const availability = !tr.relativePath ? "unbound" : asset ? "ready" : "missing";
      const sourceDuration = tr.sourceDurationSeconds ?? asset?.durationSeconds ?? null;
      const trimStart = tr.trimStartSeconds ?? 0;
      const endSeconds =
        tr.endSeconds ??
        (sourceDuration !== null ? Number((tr.startSeconds + Math.max(0.2, sourceDuration - trimStart)).toFixed(3)) : null);
      return {
        id: tr.id,
        kind: tr.kind,
        label: tr.label?.trim() || asset?.fileName.replace(/\.[^.]+$/u, "") || tr.id,
        relativePath: tr.relativePath ?? null,
        absolutePath: asset ? `${SUMMARY.projectRoot}/${asset.relativePath}` : null,
        extension: asset?.extension ?? null,
        availability,
        fileExists: Boolean(asset),
        startSeconds: tr.startSeconds,
        endSeconds,
        hasExplicitEnd: tr.endSeconds !== undefined,
        trimStartSeconds: trimStart,
        sourceDurationSeconds: sourceDuration,
        effectiveDurationSeconds: endSeconds !== null ? Math.max(0, endSeconds - tr.startSeconds) : null,
        volume: tr.volume ?? 1,
        muted: tr.muted === true,
        fadeInSeconds: tr.fadeInSeconds ?? 0,
        fadeOutSeconds: tr.fadeOutSeconds ?? 0,
        loop: tr.loop === true,
        issueMessage: availability === "missing" ? "音频文件已从项目素材库移除" : availability === "unbound" ? "尚未绑定音频文件" : null,
      };
    });
  };

  const buildDemoSequenceView = () => ({
    fileExists: true,
    version: 1 as const,
    schemaVersion: 2 as const,
    fps: 24,
    aspectRatio: "16:9",
    sequenceFingerprint: `demo-seq-${String(demoFingerprintSeq).padStart(8, "0")}`.padEnd(64, "0"),
    updatedAt: demoSequenceUpdatedAt,
    segments: demoUsages,
    usages: demoUsages,
    subtitles: demoSubtitles,
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: demoAudioTracks },
    audioTracks: resolveDemoAudioViews(),
    recalculationAlerts: [],
  });

  const buildDemoAudioPreflight = () => {
    const views = resolveDemoAudioViews();
    const byKind: Record<AudioTrackKind, number> = { dubbing: 0, bgm: 0, sfx: 0 };
    const audioWarnings: ExportPreflightIssue[] = [];
    const missingAudioTrackIds: string[] = [];
    let active = 0;
    let muted = 0;
    let missing = 0;
    for (const v of views) {
      byKind[v.kind] += 1;
      if (v.muted) {
        muted += 1;
      } else if (v.availability === "ready") {
        active += 1;
      } else {
        missing += 1;
        missingAudioTrackIds.push(v.id);
        audioWarnings.push({
          id: `audio-warn-${v.id}`,
          level: "warning",
          code: "preflight-audio-missing",
          message: `音轨「${v.label}」文件缺失，导出时将自动跳过。`,
          audioTrackId: v.id,
          audioKind: v.kind,
        });
      }
    }
    return {
      audioWarnings,
      missingAudioTrackIds,
      audioSummary: {
        total: views.length,
        active,
        muted,
        missing,
        unreadable: 0,
        byKind,
      },
    };
  };
  const bridge: Pick<DesktopBridge, "apiRequest" | "selectDirectory" | "getStatus"> = {
    apiRequest: async (method, path, body): Promise<ApiRequestResult> => {
      if (method === "GET" && path === "/api/settings") return ok(settings);
      if (method === "PUT" && path === "/api/settings") {
        const patch = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        if (typeof patch.themeMode === "string") settings = { ...settings, themeMode: patch.themeMode };
        if (typeof patch.localeMode === "string") settings = { ...settings, localeMode: patch.localeMode };
        if (typeof patch.writeMode === "string") {
          settings = { ...settings, writeMode: { ...settings.writeMode, value: patch.writeMode, source: "settings" } };
        }
        return ok(settings);
      }
      if (method === "GET" && path === "/api/settings/write-mode") {
        return ok({ mode: settings.writeMode.value, source: settings.writeMode.source, envVar: settings.writeMode.envVar });
      }
      if (method === "POST" && (path === "/api/project/open" || path === "/api/project/refresh")) return ok(SUMMARY);
      if (method === "GET" && path === "/api/project/refresh") return ok(SUMMARY);
      if (method === "GET" && path === "/api/project/overview") return ok(OVERVIEW);
      if (method === "GET" && path === "/api/project/overview-dashboard") {
        return ok({
          projectName: SUMMARY.projectName,
          logline: OVERVIEW.logline,
          sceneCount: 2,
          shotCount: 3,
          totalDurationSec: 28,
          keyframes: { ready: 2, total: 3 },
          videos: { ready: 1, total: 3 },
          workflowProfile: "standard",
          keyframeMode: "on_demand",
          maxShotSeconds: 30,
          promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
          freshnessSummary: { staleCount: 0, items: [] },
          steps: [
            { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
            { index: 2, key: "settings", title: "世界设定", status: "done", statusText: "已完成", route: "settings" },
            { index: 3, key: "storyboard", title: "分镜与镜头", status: "done", statusText: "3 镜头", route: "storyboard" },
            { index: 4, key: "images", title: "关键帧生成", status: "active", statusText: "2/3", route: "images" },
            { index: 5, key: "videos", title: "视频生成", status: "idle", statusText: "1/3", route: "videos" },
            { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
            { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
          ],
          nextAction: { route: "generation", label: "去暗房选片" },
          todos: [
            {
              id: "todo-kf-001",
              kind: "media",
              title: "开场推门 · 关键帧待选片",
              summary: "1 张候选图等你看",
              locateLabel: "第 1 镜",
              sceneId: "scene-001",
              shotId: "shot-001",
              route: "generation",
              severity: "normal",
            },
            {
              id: "todo-vid-003",
              kind: "media",
              title: "雾中街景 · 待补关键帧",
              summary: "尚未生成关键帧",
              locateLabel: "第 3 镜",
              sceneId: "scene-001",
              shotId: "shot-003",
              route: "images",
              severity: "normal",
            },
          ],
          scenes: [
            {
              sceneId: "scene-001",
              number: 1,
              title: "开市清晨",
              readyUnits: 3,
              totalUnits: 6,
              readyPct: 50,
              shots: [
                { shotId: "shot-001", number: 1, name: "开场推门", durationSec: 10, kf: "pending", vid: "ok", todoCount: 1 },
                { shotId: "shot-002", number: 2, name: "热气特写", durationSec: 8, kf: "ok", vid: "todo", todoCount: 0 },
                { shotId: "shot-003", number: 3, name: "雾中街景", durationSec: 10, kf: "todo", vid: "todo", todoCount: 1 },
              ],
            },
          ],
        });
      }
      if (method === "POST" && path === "/api/project/auto-health-check") {
        return ok({
          checkedAt: new Date().toISOString(),
          writeMode: settings.writeMode.value,
          ok: true,
          issueCount: 0,
          issues: [],
          repaired: [],
        });
      }
      if (method === "GET" && path === "/api/project/media-status") return ok(MEDIA);
      if (method === "GET" && path === "/api/project/config") {
        return ok({ roughCutEnabled, aspectRatio: "16:9", fps: 24 });
      }
      if (method === "PUT" && path === "/api/project/config") {
        const patch = (body && typeof body === "object" ? body : {}) as { roughCutEnabled?: boolean };
        if (typeof patch.roughCutEnabled === "boolean") roughCutEnabled = patch.roughCutEnabled;
        return ok({ roughCutEnabled, aspectRatio: "16:9", fps: 24 });
      }
      if (method === "GET" && path === "/api/delivery/edl-checklist") {
        return ok({
          roughCutEnabled,
          edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
          edlFileExists: true,
          updatedAt: demoSequenceUpdatedAt,
          totalCount: demoEdlItems.length,
          checkedCount: demoEdlItems.filter((it) => it.checked).length,
          items: demoEdlItems,
        });
      }
      if (method === "POST" && path === "/api/delivery/edl-checklist/toggle") {
        const input = (body && typeof body === "object" ? body : {}) as { itemId?: string; checked?: boolean };
        const found = demoEdlItems.find((it) => it.id === input.itemId);
        const now = new Date().toISOString();
        if (found && typeof input.checked === "boolean") {
          found.checked = input.checked;
          found.checkedAt = now;
        }
        return ok({ itemId: input.itemId ?? "", checked: Boolean(input.checked), updatedAt: now });
      }
      if (method === "GET" && path === "/api/project/recheck") {
        return ok({ derivedAt: demoSequenceUpdatedAt, shots: [] });
      }
      if (method === "GET" && path.startsWith("/api/project/references")) {
        return ok({
          items: [
            {
              id: "ref-draft-demo-1",
              fileName: "cloud-market-broll.mp4",
              relativePath: "assets/library/drafts/cloud-market-broll.mp4",
              mediaKind: "video",
              creatorView: { title: "云端集市空镜草稿" },
            },
          ],
        });
      }
      if (method === "GET" && path === "/api/sequence") {
        return ok(buildDemoSequenceView());
      }
      if (method === "PUT" && path === "/api/sequence") {
        const payload = (body && typeof body === "object" ? body : {}) as {
          usages?: Array<{
            usageId: string;
            shotId: string;
            storyboardIds?: string[];
            clipType?: "video" | "placeholder_still" | "intentional_still" | "missing_placeholder";
            draftRelativePath?: string;
            trimStartSeconds?: number;
            trimEndSeconds?: number;
            audioEnabled?: boolean;
            audioVolume?: number;
            fitModeOverride?: "contain" | "cover";
            note?: string;
          }>;
          subtitles?: Array<{
            id: string;
            primaryText: string;
            secondaryText: string;
            speaker: string;
            anchorUsageId: string | null;
            offsetStart: number;
            offsetEnd: number;
          }>;
          audioTracksExtension?: { tracks?: AudioTrackExtensionItemStored[] };
        };
        if (Array.isArray(payload.usages)) {
          demoUsages = payload.usages.map((u, idx) => {
            const existing = demoUsages.find((item) => item.usageId === u.usageId) ?? demoUsages.find((item) => item.shotId === u.shotId);
            const start = u.trimStartSeconds ?? 0;
            const end = u.trimEndSeconds ?? 4;
            return {
              order: idx + 1,
              usageId: u.usageId,
              shotId: u.shotId,
              shotKey: existing?.shotKey ?? u.shotId,
              sceneId: existing?.sceneId ?? "scene-001",
              groupId: existing?.groupId ?? "group-001",
              shotExists: true,
              storyboardIds: u.storyboardIds ?? [],
              storyboardNames: existing?.storyboardNames ?? [],
              clipType: u.clipType ?? "video",
              draftRelativePath: u.draftRelativePath ?? null,
              trimStartSeconds: start,
              trimEndSeconds: u.trimEndSeconds ?? null,
              availableDurationSnapshot: existing?.availableDurationSnapshot ?? 4,
              audioEnabled: u.audioEnabled ?? true,
              audioVolume: u.audioVolume ?? 1,
              fitModeOverride: u.fitModeOverride ?? null,
              note: u.note ?? null,
              stillImage: existing?.stillImage ?? { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
              selection: existing
                ? { ...existing.selection, effectiveSeconds: Math.max(0.2, end - start) }
                : {
                    status: "missing",
                    identity: null,
                    fileName: null,
                    version: null,
                    candidate: null,
                    reviewStatus: null,
                    fileExists: false,
                    durationSeconds: null,
                    absolutePath: null,
                    effectiveSeconds: Math.max(0.2, end - start),
                  },
              recalculation: null,
              recalculationBlocked: false,
            };
          });
        }
        if (Array.isArray(payload.subtitles)) {
          demoSubtitles = payload.subtitles.map((s) => ({
            ...s,
            absStart: null,
            absEnd: null,
            resolvedAbsStart: s.offsetStart,
            resolvedAbsEnd: s.offsetEnd,
          }));
        }
        if (payload.audioTracksExtension && Array.isArray(payload.audioTracksExtension.tracks)) {
          demoAudioTracks = payload.audioTracksExtension.tracks.map((tr) => ({ ...tr }));
        }
        demoFingerprintSeq += 1;
        demoSequenceUpdatedAt = new Date().toISOString();
        return ok(buildDemoSequenceView());
      }
      if (method === "GET" && path === "/api/sequence/audio/assets") {
        return ok({ assets: demoAudioAssets });
      }
      if (method === "POST" && path === "/api/sequence/audio/import") {
        const input = (body && typeof body === "object" ? body : {}) as {
          sourcePath?: string;
          fileName?: string;
          contentBase64?: string;
        };
        const rawName = input.fileName || input.sourcePath?.split(/[\\/]/u).pop() || "demo_clip.wav";
        const { ext, format, mime } = demoAudioExt(rawName);
        const safeStem = rawName.replace(/\.[^.]+$/u, "").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/gu, "_") || "audio";
        const safeFileName = `${safeStem}_${String(demoAudioAssets.length + 1).padStart(2, "0")}${ext}`;
        const relPath = `assets/library/audio/${safeFileName}`;
        const existing = demoAudioAssets.find((a) => a.fileName === rawName || a.relativePath === relPath);
        if (existing) {
          return ok({ deduplicated: true, asset: existing });
        }
        const byteCount = input.contentBase64 ? Math.max(1024, Math.floor((input.contentBase64.length * 3) / 4)) : 192000;
        const created: ProjectAudioAssetItem = {
          fileName: safeFileName,
          relativePath: relPath,
          extension: ext,
          format,
          mimeType: mime,
          sizeBytes: byteCount,
          sha256: `${demoAudioAssets.length + 1}`.padStart(64, "a"),
          durationSeconds: 5.0,
          sampleRate: 48000,
          channels: 2,
          bitrateKbps: 192,
          updatedAt: new Date().toISOString(),
        };
        demoAudioAssets = [created, ...demoAudioAssets];
        return ok({ deduplicated: false, asset: created });
      }
      if (method === "POST" && path === "/api/sequence/audio/assets/delete") {
        const input = (body && typeof body === "object" ? body : {}) as { relativePath?: string };
        const rel = input.relativePath ?? "";
        demoAudioAssets = demoAudioAssets.filter((a) => a.relativePath !== rel);
        return ok({ relativePath: rel, moved: true, method: "avw-trash" });
      }
      if (method === "POST" && path === "/api/export/preflight") {
        const seq = buildDemoSequenceView();
        const audioPre = buildDemoAudioPreflight();
        const readyVideoCount = demoUsages.filter((u) => u.clipType === "video" && u.selection.status !== "missing").length;
        const stillCount = demoUsages.filter((u) => u.clipType === "placeholder_still" || u.clipType === "intentional_still").length;
        return ok({
          canProceed: true,
          sequenceFingerprint: seq.sequenceFingerprint,
          totalUsages: demoUsages.length,
          missingCount: 0,
          unreviewedCount: 0,
          needsRecheckCount: 0,
          placeholderStillCount: stillCount,
          intentionalStillCount: 0,
          needsMissingStrategyChoice: false,
          blockers: [],
          warnings: [],
          audioWarnings: audioPre.audioWarnings,
          missingAudioTrackIds: audioPre.missingAudioTrackIds,
          audioSummary: audioPre.audioSummary,
          summary: {
            readyVideoCount,
            stillCount,
            totalDurationSeconds: 12,
            aspectRatio: "16:9",
            fps: 24,
            activeAudioClipCount: audioPre.audioSummary.active,
          },
        });
      }
      if (method === "POST" && path === "/api/export") {
        const audioPre = buildDemoAudioPreflight();
        const now = new Date().toISOString();
        const taskId = `demo-export-${demoTasks.length + 1}`;
        const exportTask: TaskView = {
          id: taskId,
          type: "export",
          state: "finished",
          flags: [],
          stages: [
            { name: "sequence-snapshot", status: "done" },
            { name: "media-pack", status: "done" },
            { name: "jianying-draft", status: "done" },
          ],
          result: {
            ok: true,
            data: {
              exportedAt: now,
              sequenceFingerprint: buildDemoSequenceView().sequenceFingerprint,
              exportDir: `${SUMMARY.projectRoot}/导出/demo-pack`,
              exportRelPath: "导出/demo-pack",
              manifestPath: `${SUMMARY.projectRoot}/导出/demo-pack/00_素材包清单.md`,
              instructionsPath: `${SUMMARY.projectRoot}/导出/demo-pack/01_粗剪顺序说明.md`,
              otioPath: `${SUMMARY.projectRoot}/导出/demo-pack/sequence.otio`,
              mp4Path: `${SUMMARY.projectRoot}/导出/demo-pack/成片.mp4`,
              segments: { total: demoUsages.length, copied: demoUsages.length, missing: 0, unreviewed: 0 },
              totalDurationSeconds: 12,
              jianying: { generated: false, degraded: false, reason: "未勾选剪映草稿" },
              audioTracks: {
                total: audioPre.audioSummary.total,
                active: audioPre.audioSummary.active,
                muted: audioPre.audioSummary.muted,
                skipped: audioPre.audioSummary.missing,
                byKind: audioPre.audioSummary.byKind,
                mixedIntoMp4: true,
                stagedDirRelPath: "音频素材",
              },
            },
          },
          createdAt: now,
          updatedAt: now,
        };
        demoTasks.unshift(exportTask);
        return ok(exportTask);
      }
      if (method === "GET" && path === "/api/tasks") return ok({ tasks: demoTasks });
      if (method === "GET" && path.startsWith("/api/tasks/")) {
        const taskId = path.slice("/api/tasks/".length);
        const found = demoTasks.find((tk) => tk.id === taskId);
        if (found) return ok(found);
      }
      if (method === "GET" && (path === "/api/proposals" || path.startsWith("/api/proposals?"))) return ok({ proposals: [] });
      if (method === "GET" && path.startsWith("/api/review/external/queue")) {
        return ok({ batches: [], totalPendingCount: 0, totalResolvedCount: 0, archivedCount: 0, baselineInitialized: true });
      }
      if (method === "GET" && path === "/api/health-check/latest") return ok(HEALTH_SUMMARY);
      if (method === "GET" && path === "/api/diagnostics/preview") {
        return ok({ ok: true, fileName: "cranefilm-diag-demo.zip", generatedAt: new Date().toISOString(), entries: [], checks: [] });
      }
      if (method === "GET" && path === "/api/settings/about") {
        return ok({
          appName: "CraneFilm",
          version: "0.1.0",
          ffmpegNotice: "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
          ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库。",
          isolationLayers: [],
          ffmpeg: { mode: "bundled-lgpl", available: true, source: "bundled", configuredPath: null, activeLabel: "bundled", fontsAvailable: true, message: "ok" },
          licenses: [],
        });
      }
      return { status: 200, body: { ok: false, error: { code: "service-unreachable", message: "演示桩未配置该端点" } } };
    },
    selectDirectory: async (): Promise<string | null> => SUMMARY.projectRoot,
    getStatus: async () => ({ health: { ok: true } }),
  };
  window.desktop = bridge as unknown as DesktopBridge;
  console.info("[demo] 已装演示桥桩：夹具数据驱动，?demo=1 生效。");
}
