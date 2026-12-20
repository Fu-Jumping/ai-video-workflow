// UI 收尾轮 —— 截图自证装置（Electron 主进程侧，.mjs；由 capture.mjs 经 Playwright 启动）。
// 职责收敛为三件：起「按冻结合同喂状态」的桩服务（内存态，不写真实项目）、注册桥 ipc 代理、
// 用 harness-preload.cjs 开窗加载构建产物 out/renderer/ui/index.html。
// 界面驱动与截图在 capture.mjs（Playwright _electron：真实点击/输入/等待/截图）。
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow, ipcMain } from "electron";

if (process.env.AVW_LAYOUT_USER_DATA) app.setPath("userData", process.env.AVW_LAYOUT_USER_DATA);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_ENTRY = path.join(__dirname, "..", "..", "..", "out", "renderer", "ui", "index.html");
const PROJECT_ROOT = process.env.AVW_SCREENSHOT_PROJECT_ROOT ?? path.join(tmpdir(), "avw-screenshot-fixture");

/* ================= 桩数据（对齐冻结合同；任务经轮询计数推进） ================= */

const NOW = "2026-10-28T10:00:00.000Z";

const OPEN_SUMMARY = {
  projectName: "云端早市",
  projectRoot: PROJECT_ROOT,
  mode: "content-tree",
  formatVersion: 1,
  contentRootExists: true,
  overviewTables: {
    shotOverview: { relPath: "03_分镜与镜头/00_镜头总表.md", exists: true },
    storyboardOverview: { relPath: "03_分镜与镜头/01_分镜总表.md", exists: true },
  },
  shotCount: 2,
  scenes: [
    {
      sceneId: "scene-001",
      directoryRelPath: "03_分镜与镜头/场-001",
      overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
      overviewName: "云上早市的清晨",
      groups: [
        {
          groupId: "group-001",
          overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
          overviewName: "入场与热气",
          shots: [
            { shotId: "shot-001", displayName: "开场推门", pendingCount: 1 },
            { shotId: "shot-002", displayName: "热气特写", pendingCount: 0 },
          ],
        },
      ],
    },
  ],
};

const SHOT_CONTEXT = {
  shotId: "shot-001",
  scene: "场-001",
  description: "开场推门：主角推开工作室的门，阳光切进来。",
  storyboard: "分镜-01：近景，手持跟拍，主角推门。\n分镜-02：特写，门缝的光变宽，尘埃浮动。",
};

const GEN_STAGES = ["authorize", "submit-platform", "await-platform", "download", "archive"];

function genStagesAt(doneCount) {
  return GEN_STAGES.map((name, index) => ({
    name,
    status: index < doneCount ? "done" : index === doneCount ? "running" : "pending",
  }));
}

const GENERATION_SUMMARY = {
  platform: "mock",
  platformTaskId: "mock-7f21",
  scenario: "success",
  identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" },
  authorizedBy: "桌面用户",
  version: 1,
  candidate: 1,
  fileName: "镜头-001_关键帧-01_v001_c01.png",
  relativePath: "04_关键帧生成/场-001/镜头组-001/镜头-001/镜头-001_关键帧-01_v001_c01.png",
  bytes: 45_821,
  sha256: "9a1f".padEnd(64, "0"),
  reviewStatus: "unreviewed",
  humanState: "waiting",
  mediaRecordPath: "素材记录/镜头-001_关键帧-01.md",
  batchRecordPath: "素材记录/镜头-001_关键帧-01_v001.md",
};

let genPollCount = 0;

function generationTask() {
  // 提交时点 running（提交平台阶段），此后每轮轮询推进两格，到 finished。
  const step = Math.min(2 + genPollCount * 2, 5);
  if (step >= 5) {
    return { id: "task-gen-1", type: "generation", state: "finished", flags: [], stages: genStagesAt(5), createdAt: NOW, updatedAt: NOW, result: { ok: true, data: GENERATION_SUMMARY } };
  }
  const hints = ["正在校验授权（授权人：桌面用户）", "等待平台生成（平台任务 mock-7f21）", "正在下载生成结果", "正在归档并标记待审核"];
  return { id: "task-gen-1", type: "generation", state: "running", flags: [], stages: genStagesAt(step), progressHint: hints[Math.min(Math.floor(step / 2), hints.length - 1)], createdAt: NOW, updatedAt: NOW };
}

function segmentOf(shotId, order, options = {}) {
  const humanKey = shotId === "shot-001" ? "镜头-001" : "镜头-002";
  const accepted = {
    status: "accepted",
    identity: { category: "video", objectId: humanKey, purpose: "视频" },
    fileName: `${humanKey}_v001_c01.mp4`,
    version: 1,
    candidate: 1,
    reviewStatus: "accepted",
    fileExists: true,
    durationSeconds: 4,
    absolutePath: `${PROJECT_ROOT}\\05_视频生成\\场-001\\镜头组-001\\${humanKey}\\${humanKey}_v001_c01.mp4`,
    effectiveSeconds: options.trimEnd === undefined || options.trimEnd === null ? 4 : Math.max(0, options.trimEnd - (options.trimStart ?? 0)),
  };
  const missing = {
    status: "missing",
    identity: null,
    fileName: null,
    version: null,
    candidate: null,
    reviewStatus: null,
    fileExists: false,
    durationSeconds: null,
    absolutePath: null,
    effectiveSeconds: null,
  };
  return {
    order,
    shotId,
    shotKey: `场-001/镜头组-001/${humanKey}`,
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: shotId === "shot-001" ? ["storyboard-01"] : [],
    storyboardNames: shotId === "shot-001" ? ["分镜-01"] : [],
    trimStartSeconds: options.trimStart ?? 0,
    trimEndSeconds: options.trimEnd ?? null,
    selection: options.missing === true ? missing : accepted,
  };
}

let sequenceView = { fileExists: false, version: 1, updatedAt: null, segments: [] };

let exportPollCount = 0;
const EXPORT_STAGES = ["sequence-snapshot", "media-pack", "jianying-draft"];

function exportTask() {
  const step = Math.min(exportPollCount, 3);
  if (step >= 3) {
    return {
      id: "task-exp-1",
      type: "export",
      state: "finished",
      flags: [],
      stages: EXPORT_STAGES.map((name) => ({ name, status: "done" })),
      createdAt: NOW,
      updatedAt: NOW,
      result: {
        ok: true,
        data: {
          exportedAt: NOW,
          exportDir: `${PROJECT_ROOT}\\导出\\素材包-20261028-100802-517`,
          exportRelPath: "导出/素材包-20261028-100802-517",
          manifestPath: `${PROJECT_ROOT}\\导出\\素材包-20261028-100802-517\\00_素材包清单.md`,
          instructionsPath: `${PROJECT_ROOT}\\导出\\素材包-20261028-100802-517\\01_粗剪顺序说明.md`,
          segments: { total: 2, copied: 1, missing: 1, unreviewed: 0 },
          totalDurationSeconds: 1.5,
          jianying: { generated: false, degraded: true, reason: "未找到剪映安装目录（环境变量 AVW_JIANYING_DIR 未设置且常规路径探测失败）。" },
        },
      },
    };
  }
  return {
    id: "task-exp-1",
    type: "export",
    state: "running",
    flags: [],
    stages: EXPORT_STAGES.map((name, index) => ({ name, status: index < step ? "done" : index === step ? "running" : "pending" })),
    progressHint: ["正在读取顺序表并快照当前选用版本", "正在落盘素材包（独立快照）", "正在生成剪映草稿"][Math.min(step, 2)],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/* ================= 桩服务（主进程内 HTTP；apiRequest 由本进程 fetch，无 CORS） ================= */

function json(res, body) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  if (req.method === "GET" && pathname === "/api/chat/models") return json(res, {ok:true,data:{providers:[{providerId:"mock",label:"内置模拟",apiFormat:null,models:[{modelId:"mock-local"}],available:true,message:null}]}});
  if (req.method === "GET" && pathname === "/api/chat/session") return json(res, {ok:true,data:{recovery:"empty",notice:"",drafts:[],conversation:null}});
  if (req.method === "GET" && pathname === "/api/chat/conversations") return json(res, {ok:true,data:{summaries:[],selectedConversationId:null,catalogRevision:0,nextCursor:null,issues:[],migrationConflicts:[],pendingDeletions:[],stale:false}});

  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
  });
  req.on("end", () => {
    const body = raw.trim().length > 0 ? JSON.parse(raw) : undefined;
    if (req.method === "POST" && pathname === "/api/project/open") return json(res, { ok: true, data: OPEN_SUMMARY });
    if (req.method === "POST" && pathname === "/api/project/refresh") return json(res, { ok: true, data: OPEN_SUMMARY });
    if (req.method === "GET" && pathname === "/api/project/overview") {
      return json(res, { ok: true, data: { projectName: "云端早市", logline: "一位年轻摊主在云端市集的一日经营与治愈。", currentStep: "04_关键帧生成", shotCount: 2, issues: [], warnings: [], pendingProposals: [] } });
    }
    if (req.method === "GET" && pathname === "/api/project/media-status") {
      return json(res, { ok: true, data: { totalAssets: 1, readyAssets: 0, pending: ["关键帧·镜头-001·关键帧-01 候选1：等你看"] } });
    }
    if (req.method === "GET" && pathname === "/api/project/shots/shot-001") return json(res, { ok: true, data: SHOT_CONTEXT });
    if (req.method === "GET" && pathname === "/api/proposals") return json(res, { ok: true, data: { proposals: [] } });
    if (req.method === "GET" && pathname === "/api/settings/write-mode") {
      return json(res, { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } });
    }
    if (req.method === "POST" && pathname === "/api/generate") return json(res, { ok: true, data: generationTask() });
    if (req.method === "GET" && pathname === "/api/tasks/task-gen-1") {
      genPollCount += 1;
      return json(res, { ok: true, data: generationTask() });
    }
    if (req.method === "GET" && pathname === "/api/tasks") return json(res, { ok: true, data: { tasks: [] } });
    if (req.method === "GET" && pathname === "/api/sequence") return json(res, { ok: true, data: sequenceView });
    if (req.method === "PUT" && pathname === "/api/sequence") {
      // 回读入参按数组位置补 order：shot-001 已审可用（带裁切）、shot-002 缺素材——三态齐活。
      sequenceView = {
        fileExists: true,
        version: 1,
        updatedAt: "2026-10-28T10:07:41.000Z",
        segments: body.segments.map((segment, index) =>
          segmentOf(segment.shotId, index + 1, {
            trimStart: segment.trimStartSeconds,
            trimEnd: segment.trimEndSeconds,
            missing: segment.shotId !== "shot-001",
          }),
        ),
      };
      return json(res, { ok: true, data: sequenceView });
    }
    if (req.method === "POST" && pathname === "/api/export") {
      exportPollCount = 0;
      return json(res, { ok: true, data: exportTask() });
    }
    if (req.method === "GET" && pathname === "/api/tasks/task-exp-1") {
      exportPollCount += 1;
      return json(res, { ok: true, data: exportTask() });
    }
    return json(res, { ok: false, error: { code: "stub-endpoint-missing", message: `截图桩未配置：${req.method} ${pathname}` } });
  });
});

app.whenReady().then(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  ipcMain.handle("harness-api", (_event, method, reqPath, reqBody) =>
    fetch(base + reqPath, {
      method,
      headers: { "content-type": "application/json" },
      body: reqBody === undefined ? undefined : JSON.stringify(reqBody),
    })
      .then((response) => response.json().catch(() => null))
      .then((jsonBody) => ({ status: 200, body: jsonBody })),
  );
  ipcMain.handle("harness-select-dir", () => PROJECT_ROOT);

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: true,
    webPreferences: { preload: path.join(__dirname, "harness-preload.cjs"), contextIsolation: false, backgroundThrottling: false },
  });
  if (process.env.AVW_LAYOUT_USER_DATA) {
    globalThis.__layoutExternalRequests = [];
    win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      const external = new URL(details.url).hostname !== "127.0.0.1";
      if (external) globalThis.__layoutExternalRequests.push(new URL(details.url).origin);
      callback({ cancel: external });
    });
  }
  await win.loadFile(RENDERER_ENTRY);
});
