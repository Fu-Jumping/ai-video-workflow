// @vitest-environment jsdom
// Step 2 写回页面→真实服务集成测试：不替换服务端目标，页面按钮直接驱动 D25 提案；
// 覆盖同文件父项+多状态+多处下游引用合并为一个 target，以及冲突时原文与草稿保留。
import "@testing-library/jest-dom/vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createRequestHandler, type AccessConfig } from "../../src/service/main.js";
import { createProjectSession } from "../../src/service/project/session.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { installDesktopStub, okBody, resetUiState } from "./helpers.js";
import type { StoryboardReviewView } from "../../src/ui/lib/workbench-contracts.js";
import { createProject } from "ai-video-workflow/lib/init";

const CHARACTER = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "chr-bbbbbbbbbbbbbbbbbbbbbbbb";
const STATE_A = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
const STATE_B = "sta-bbbbbbbbbbbbbbbbbbbbbbbb";
const OVERVIEW_REL = "02_世界设定/00_设定总表.md";
const ROLE_REL = "02_世界设定/角色/沈安/00_沈安.md";
const OTHER_ROLE_REL = "02_世界设定/角色/沈安-2/00_沈安-2.md";
const RENAMED_ROLE_REL = "02_世界设定/角色/沈安改名/00_沈安改名.md";
const SCENE_REL = "02_世界设定/场景/空场景/00_空场景.md";
const DOWNSTREAM_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";

let projectRoot = "";
let base = "";
let server: Server;
const token = "token-ui-writeback-integration";
let calls: Array<[string, string, unknown?]> = [];

const roleDoc = [
  "# 沈安",
  `- ID：${CHARACTER}`, "- 核心身份：小镇修伞匠。", "- 三视图引用：@沈安三视图", "- 基础外观提示词：修伞匠沈安三视图，旧版提示词。",
  `### 状态：工作时`, `- ID：${STATE_A}`, "- 外观特征：浅灰短衫。", "- 关键道具：黄铜钥匙。",
  `### 状态：出门`, `- ID：${STATE_B}`, "- 外观特征：加一件披肩。", "- 关键道具：竹伞。",
  "",
].join("\n");

const otherRoleDoc = [
  "# 沈安", `- ID：${OTHER}`, "- 核心身份：渡口修伞匠，同名。", "- 三视图引用：@同名乙三视图", "",
].join("\n");

const overviewDoc = [
  "# 世界设定总表", "",
  "| 类别 | 名称 | 主文档 |",
  "| --- | --- | --- |",
  `| 角色 | 沈安 | \`${ROLE_REL}\` |`,
  `| 角色 | 沈安 | \`${OTHER_ROLE_REL}\` |`,
  `| 场景 | 空场景 | \`${SCENE_REL}\` |`,
  "",
].join("\n");

const downstreamDoc = `# 镜头 001\n\n- 关联角色：[@沈安](ref:${CHARACTER}) 与普通同名文本 沈安 互不误伤。\n`;

/** 只桩读侧证据：写回端点仍全部走真实服务。 */
function reviewEvidence(): StoryboardReviewView {
  const shot = (shotId: string, relPath: string) => ({
    shotId, sceneId: "scene-001", groupId: "group-001", name: shotId, title: null,
    summaryRelPath: relPath, summarySha256: "a".repeat(64),
    sceneOverviewRelPath: "内容/场-001/00_场总览.md", sceneOverviewSha256: "b".repeat(64),
    groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", groupOverviewSha256: "c".repeat(64),
    status: "complete" as const, introduction: null, introductionSource: null, targetDuration: null,
    duration: { seconds: 10, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 10, source: "segments" as const },
    segments: [], script: null, referenceTokens: ["@沈安三视图"], referenceCategories: [],
    settingReferences: [{ identityKey: "declared:@沈安三视图", category: "character" as const, categoryLabel: "人物", name: "沈安", token: "@沈安三视图", objectId: null, version: 1, candidate: 1, fileName: "沈安-三视图.png", stateLabel: "已审可用", missingImage: true, absolutePath: undefined }],
    keyframeSkipped: false, boundSettingPreviews: [],
    imagePromptFiles: [], notes: [],
  });
  return {
    projectRoot, projectName: "写回页面项目", mode: "content-tree",
    scenes: [{ sceneId: "scene-001", name: "场", overviewRelPath: "内容/场-001/00_场总览.md", groupCount: 1, pendingCount: 0, groups: [{ groupId: "group-001", sceneId: "scene-001", name: "组", overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", shotCount: 2, pendingCount: 0, shots: [shot("shot-001", DOWNSTREAM_REL), shot("shot-002", DOWNSTREAM_REL)] }] }],
    shotCount: 2, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-11-28T00:00:00.000Z",
  };
}

beforeAll(async () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "avw-ui-writeback-integration-"));
  projectRoot = path.join(sandbox, "写回页面项目");
  await createProject({ targetRoot: sandbox, projectName: "写回页面项目", pack: "official-ai-video", ide: "codex", imagePlatform: "openai", videoPlatform: "seedance" });
  for (const [rel, content] of [
    [OVERVIEW_REL, overviewDoc],
    [ROLE_REL, roleDoc],
    [OTHER_ROLE_REL, otherRoleDoc],
    [SCENE_REL, "# 空场景\n"],
    [DOWNSTREAM_REL, downstreamDoc],
  ] as const) {
    const abs = path.join(projectRoot, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }

  const session = createProjectSession();
  const config: AccessConfig = { token, allowedOrigins: [] };
  server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  base = `http://127.0.0.1:${port}`;
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
});

afterAll(async () => {
  await new Promise<void>((resolve) => { if (!server?.listening) { resolve(); return; } server.closeAllConnections(); server.close(() => resolve()); });
  rmSync(path.dirname(projectRoot), { recursive: true, force: true });
});

beforeEach(() => {
  resetUiState();
  calls = [];
  const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
    calls.push([method, reqPath, body]);
    if (method === "GET" && reqPath.startsWith("/api/project/storyboard")) return okBody(reviewEvidence());
    const response = await fetch(`${base}${reqPath}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as unknown };
  });
  installDesktopStub({ apiRequest });
});

afterEach(() => { cleanup(); resetUiState(); });

async function editStructuredFields(): Promise<void> {
  fireEvent.click(await screen.findByTestId(`settings-entry-${CHARACTER}`));
  fireEvent.change(screen.getByLabelText("概述"), { target: { value: "改名后的概述" } });
  fireEvent.change(screen.getByLabelText("工作时 · 外观特征"), { target: { value: "新外观" } });
  fireEvent.change(screen.getByLabelText("工作时 · 关键道具"), { target: { value: "新道具" } });
  fireEvent.click(screen.getByTestId("settings-state-tab-sta-bbbbbbbbbbbbbbbbbbbbbbbb"));
  fireEvent.change(screen.getByLabelText("出门 · 外观特征"), { target: { value: "新披肩" } });
}

describe("Step 2 页面→服务写回集成", () => {
  it("直写保存父项+两个状态写入磁盘且 ID 不变；安全改名同步更新下游引用与快照", async () => {
    render(<SettingsWorkspace projectRoot={projectRoot} />);
    await screen.findByTestId("settings-workspace");
    await editStructuredFields();
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已保存"), { timeout: 15000 });

    const saveCalls = calls.filter((call) => call[0] === "POST" && call[1] === "/api/project/settings-entities/save");
    expect(saveCalls.length).toBeGreaterThanOrEqual(3);

    const roleAfterDirectSave = readFileSync(path.join(projectRoot, ROLE_REL), "utf8");
    expect(roleAfterDirectSave).toContain("- 核心身份：改名后的概述");
    expect(roleAfterDirectSave).toContain("- 关键道具：新道具");
    expect(roleAfterDirectSave).toContain("- 外观特征：新披肩");
    expect(roleAfterDirectSave).toContain(`- ID：${CHARACTER}`);
    expect(roleAfterDirectSave).toContain(`- ID：${STATE_A}`);
    expect(roleAfterDirectSave).toContain(`- ID：${STATE_B}`);

    fireEvent.click(screen.getByTestId("settings-rename-open"));
    const dialog = await screen.findByTestId("settings-rename-dialog");
    fireEvent.change(screen.getByTestId("settings-rename-input"), { target: { value: "沈安改名" } });
    fireEvent.click(screen.getByTestId("settings-rename-preview-btn"));
    expect(await screen.findByTestId("settings-rename-preview-list")).toHaveTextContent("替换");
    fireEvent.click(screen.getByTestId("settings-rename-apply-btn"));
    await waitFor(() => expect(dialog).not.toBeInTheDocument(), { timeout: 15000 });

    const roleAfterRename = readFileSync(path.join(projectRoot, RENAMED_ROLE_REL), "utf8");
    expect(roleAfterRename).toContain("# 沈安改名");
    expect(roleAfterRename).toContain("- 三视图引用：@沈安改名三视图");
    expect(roleAfterRename).toContain(`- ID：${CHARACTER}`);
    const otherAfterRename = readFileSync(path.join(projectRoot, OTHER_ROLE_REL), "utf8");
    expect(otherAfterRename).toContain("# 沈安");
    expect(otherAfterRename).toContain(`- ID：${OTHER}`);
    const downstreamAfter = readFileSync(path.join(projectRoot, DOWNSTREAM_REL), "utf8");
    expect(downstreamAfter).toContain(`[@沈安改名](ref:${CHARACTER})`);
    expect(downstreamAfter).toContain("普通同名文本 沈安");
  });

  it("保存前磁盘发生外部改动时弹出三方冲突弹窗保留原文与草稿，不谎称写回成功", async () => {
    render(<SettingsWorkspace projectRoot={projectRoot} />);
    await screen.findByTestId("settings-workspace");
    fireEvent.click(await screen.findByTestId(`settings-entry-${CHARACTER}`));
    fireEvent.change(screen.getByLabelText("概述"), { target: { value: "冲突用概述" } });

    const target = path.join(projectRoot, RENAMED_ROLE_REL);
    writeFileSync(target, readFileSync(target, "utf8").replace("改名后的概述", "外部改动：独立证据。"), "utf8");

    fireEvent.click(screen.getByTestId("settings-write-formal"));
    const conflictDlg = await screen.findByTestId("settings-conflict-dialog");
    expect(conflictDlg).toHaveTextContent("外部改动：独立证据。");
    expect(conflictDlg).toHaveTextContent("冲突用概述");
    expect(readFileSync(target, "utf8")).toContain("外部改动：独立证据。");
    expect(screen.getByLabelText("概述")).toHaveValue("冲突用概述");
  });

  it("Minor 4 真端集成回归：修改主实体提示词后保存并重新挂载仍持久保留新提示词（不被旧 basePrompt 覆盖）", async () => {
    const view = render(<SettingsWorkspace projectRoot={projectRoot} />);
    await screen.findByTestId("settings-workspace");
    fireEvent.click(await screen.findByTestId(`settings-entry-${CHARACTER}`));
    const promptInput = screen.getByLabelText("基础外观提示词");
    fireEvent.change(promptInput, { target: { value: "修伞匠沈安三视图，雨夜灯笼新提示词。" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已保存"), { timeout: 15000 });

    const roleDisk = readFileSync(path.join(projectRoot, RENAMED_ROLE_REL), "utf8");
    expect(roleDisk).toContain("- 基础外观提示词：修伞匠沈安三视图，雨夜灯笼新提示词。");
    expect(roleDisk).not.toContain("旧版提示词");

    view.unmount();
    render(<SettingsWorkspace projectRoot={projectRoot} />);
    await screen.findByTestId("settings-workspace");
    fireEvent.click(await screen.findByTestId(`settings-entry-${CHARACTER}`));
    expect(screen.getByLabelText("基础外观提示词")).toHaveValue("修伞匠沈安三视图，雨夜灯笼新提示词。");
  });
});
