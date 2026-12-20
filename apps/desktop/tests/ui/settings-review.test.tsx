// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StoryboardReviewView, StoryboardSettingReference } from "../../src/ui/lib/workbench-contracts.js";
import type { ProjectDocument } from "../../src/service/project/project-documents.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const OVERVIEW = "02_世界设定/00_设定总表.md";
const CHARACTERS = "02_世界设定/角色/沈安/00_沈安.md";
const CHARACTER_B = "02_世界设定/角色/沈安-2/00_沈安-2.md";
const SCENES = "02_世界设定/场景/云上早市/00_云上早市.md";

const overviewDoc: ProjectDocument = {
  id: OVERVIEW, title: "世界设定总表", relPath: OVERVIEW,
  content: [
    "# 世界设定总表",
    "",
    "| 类别 | 名称 | 主文档 |",
    "| --- | --- | --- |",
    `| 角色 | 沈安 | \`${CHARACTERS}\` |`,
    `| 角色 | 沈安 | \`${CHARACTER_B}\` |`,
    `| 场景 | 云上早市 | \`${SCENES}\` |`,
    "",
  ].join("\n"),
};

const characterDoc: ProjectDocument = {
  id: CHARACTERS, title: "沈安", relPath: CHARACTERS,
  content: [
    "# 沈安",
    "",
    "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
    "- 核心身份：小镇修伞匠，常在铺口整理伞骨。",
    "- 主角色：是",
    "- 三视图引用：@沈安三视图",
    "- 参考图用途：识别用",
    "- 说话方式：语速慢，句子短。",
    "- 行动习惯：收伞前先把伞面抖干。",
    "- 禁止变化：左耳缺角。",
    "### 状态：工作时",
    "- ID：sta-aaaaaaaaaaaaaaaaaaaaaaaa",
    "- 外观特征：浅灰短衫，袖口卷起。",
    "- 常见服装：浅灰短衫与深色围裙。",
    "- 关键道具：黄铜钥匙。",
    "### 状态：出门",
    "- ID：sta-bbbbbbbbbbbbbbbbbbbbbbbb",
    "- 外观特征：加一件旧披肩。",
    "- 常见服装：浅灰短衫外罩旧披肩。",
    "- 关键道具：竹伞。",
    "### 状态：雨停后",
    "- ID：sta-cccccccccccccccccccccccc",
    "- 外观特征：衣襟仍潮。",
    "- 常见服装：浅灰短衫，衣襟潮湿。",
    "- 关键道具：湿伞。",
    "",
    "## 连续性规则",
    "- 不能随镜头改变的特征：左耳缺角。",
    "",
  ].join("\n"),
};

const characterDocB: ProjectDocument = {
  id: CHARACTER_B, title: "沈安（同名）", relPath: CHARACTER_B,
  content: [
    "# 沈安",
    "",
    "- ID：chr-bbbbbbbbbbbbbbbbbbbbbbbb",
    "- 核心身份：渡口修伞匠，与铺口修伞匠同名。",
    "- 主角色：否",
    "- 三视图引用：@同名乙三视图",
    "- 说话方式：声音低。",
    "",
  ].join("\n"),
};

const sceneDoc: ProjectDocument = {
  id: SCENES, title: "云上早市", relPath: SCENES,
  content: [
    "# 云上早市",
    "",
    "- ID：scn-aaaaaaaaaaaaaaaaaaaaaaaa",
    "- 空间位置：镇中心街口。",
    "- 需要场景图：是",
    "- 场景图引用：@云上早市场景图",
    "- 空间结构：两排摊位夹一条窄路。",
    "### 角度：入口",
    "- ID：ang-aaaaaaaaaaaaaaaaaaaaaaaa",
    "- 前景元素：竹筐与布幡。",
    "",
  ].join("\n"),
};

function reference(overrides: Partial<StoryboardSettingReference> = {}): StoryboardSettingReference {
  return {
    identityKey: "declared:@沈安三视图", category: "character", categoryLabel: "人物", name: "沈安",
    token: "@沈安三视图", objectId: null, version: 1, candidate: 1, fileName: "沈安-三视图.png",
    stateLabel: "已审可用", missingImage: false, absolutePath: "/virtual-project/素材/沈安-三视图.png",
    ...overrides,
  };
}

function reviewFixture(): StoryboardReviewView {
  return {
    projectRoot: "/virtual-project/夹具项目", projectName: "夹具项目", mode: "content-tree",
    scenes: [{
      sceneId: "scene-001", name: "云上早市", overviewRelPath: "内容/场-001/00_场总览.md", groupCount: 1, pendingCount: 0,
      groups: [{
        groupId: "group-001", sceneId: "scene-001", name: "开场", overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", shotCount: 2, pendingCount: 0,
        shots: [
          {
            shotId: "shot-001", sceneId: "scene-001", groupId: "group-001", name: "开场推门", title: null,
            summaryRelPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", summarySha256: "a".repeat(64),
            sceneOverviewRelPath: "内容/场-001/00_场总览.md", sceneOverviewSha256: "b".repeat(64),
            groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", groupOverviewSha256: "c".repeat(64),
            status: "complete", introduction: null, introductionSource: null, targetDuration: null,
            duration: { seconds: 10, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 10, source: "segments" },
            segments: [], script: null, referenceTokens: ["@沈安三视图"], referenceCategories: [],
            settingReferences: [reference()], keyframeSkipped: false, boundSettingPreviews: [], imagePromptFiles: [], notes: [],
          },
        ],
      }],
    }],
    shotCount: 1, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-11-27T00:00:00.000Z",
  };
}

function install(overrides: { width?: number; draftRevision?: number; review?: StoryboardReviewView | null; characterDoc?: ProjectDocument } = {}) {
  const saved: Array<{ path: string; body: unknown }> = [];
  let savedConfig: unknown = null;
  const api = routingApiRequest([
    { method: "GET", path: /^\/api\/project\/documents\?step=settings/u, respond: () => okBody({ documents: [overviewDoc, overrides.characterDoc ?? characterDoc, characterDocB, sceneDoc], warnings: [] }) },
    { method: "GET", path: "/api/project/storyboard", respond: () => okBody(overrides.review === null ? { scenes: [] } : reviewFixture()) },
    { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: overrides.draftRevision ?? 0, updatedAt: "", drafts: [] }) },
    { method: "GET", path: /^\/api\/project\/document-content\?/u, respond: () => okBody({ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", content: "# 镜头 001\n\n- 参考资产：@沈安三视图\n" }) },
    { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ model: "lib-image-2", settings: {}, targets: {} }) },
    { method: "PUT", path: "/api/project/generation-config", respond: (_method, _path, body) => { savedConfig = body; return okBody({ model: "lib-image-2", settings: {}, targets: {} }); } },
    { method: "POST", path: "/api/generation/batches/prepare", respond: () => okBody({ id: "batch-1", createdAt: "2026-11-28T00:00:00.000Z", fingerprint: "f".repeat(64), items: [{ objectId: "sta-aaaaaaaaaaaaaaaaaaaaaaaa", category: "character", purpose: "state", prompt: " {{Image 1}} ", count: 4, platform: "mock", model: "mj-v8.2", references: [] }], totalCount: 4, estimatedAmount: 40, batchLimit: 50, concurrencyLimit: 4, costKind: "simulated", costDescription: "模拟点数，不产生扣费。" }) },
    { method: "POST", path: "/api/generation/batches/authorize", respond: () => okBody({ batchId: "batch-1", tasks: [{ id: "task-1" }] }) },
    { method: "POST", path: "/api/project/settings/propose", respond: () => okBody({ id: "prop-20261128-0001", version: 1, status: "pending", targets: [{ relPath: CHARACTERS }] }) },
    { method: "POST", path: /\/api\/proposals\/prop-20261128-0001\/confirm$/u, respond: () => okBody({ id: "prop-20261128-0001", version: 1, confirmedRelPaths: [CHARACTERS], targets: [{ relPath: CHARACTERS, confirmed: true }], changeIds: [] }) },
    { method: "POST", path: /\/api\/proposals\/prop-20261128-0001\/apply$/u, respond: () => okBody({ id: "prop-20261128-0001", status: "applied", writeResult: { status: "success", files: [{ relPath: CHARACTERS, status: "written" }], notes: [] } }) },
    { method: "PUT", path: "/api/drafts", respond: (_method, path, body) => { saved.push({ path, body }); return okBody({ schemaVersion: 1, revision: (overrides.draftRevision ?? 0) + 1, updatedAt: "", drafts: [] }); } },
    { method: "GET", path: /^\/api\/project\/setting-media\?/u, respond: (_method, path) => {
      const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      const kind = query.get("kind") as "foundation" | "state" | "angle";
      const stableId = query.get("stableId") ?? "";
      return okBody({
        kind, stableId,
        identityKey: `${kind === "angle" ? "scene" : "character"}:${stableId}/${kind}`,
        baseIdentityKey: kind === "foundation" ? null : `character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation`,
        base: kind === "foundation" ? null : { version: 1, candidate: 1, fileName: "甲_v001_c01.png", relativePath: "outputs/references/角色/chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation/甲_v001_c01.png", sha256: "a".repeat(64) },
        own: null, history: [], blocker: null,
      });
    } },
    { method: "POST", path: "/api/project/setting-generation/plan", respond: (_method, _path, body) => {
      const input = body as { model: string; prompt: string; params: Record<string, unknown>; kind: string; stableId: string };
      return okBody({
        ...input,
        identityKey: `character:${input.stableId}/${input.kind}`,
        baseIdentityKey: `character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation`,
        references: [{ order: 1, fileName: "甲_v001_c01.png", purpose: "基底 v001c01" }],
        expectedCount: input.model === "mj-v8.2" ? 4 : 1,
      });
    } },
    { method: "POST", path: "/api/project/setting-generation/submit", respond: (_method, _path, body) => {
      const input = body as { model: string; kind: string; stableId: string };
      const count = input.model === "mj-v8.2" ? 4 : 1;
      return okBody({
        identityKey: `character:${input.stableId}/${input.kind}`, version: 1, taskId: "stub-test",
        candidates: Array.from({ length: count }, (_, index) => ({ version: 1, candidate: index + 1, fileName: `候选${index + 1}.png`, selected: false })),
      });
    } },
    { method: "POST", path: "/api/project/setting-generation/select", respond: () => okBody({ identityKey: "character:sta-aaaaaaaaaaaaaaaaaaaaaaaa/state", currentSelection: "候选3.png", candidates: [] }) },
  ]);
  installDesktopStub({ apiRequest: api });
  if (overrides.width !== undefined) {
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(): void { this.callback([{ contentRect: { width: overrides.width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      unobserve(): void { /* noop */ }
      disconnect(): void { /* noop */ }
    });
    vi.stubGlobal("scrollTo", () => undefined);
  }
  return { api, saved, config: () => savedConfig };
}

beforeEach(() => {
  resetUiState();
  window.scrollTo = vi.fn();
  installZeroExternalProbe();
});

afterEach(() => {
  cleanup();
  resetUiState();
  expectNoExternalCalls();
  restoreZeroExternalProbe();
});

describe("第 2 步设定查阅工作区", () => {
  it("四类同层按序、多状态只出一条父行、同名按身份区分，状态字段随切换变化", async () => {
    install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-character")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-scene")).toBeInTheDocument();
    const groups = screen.getAllByTestId(/^settings-group-/u).map((node) => node.getAttribute("data-testid"));
    expect(groups).toEqual(["settings-group-character", "settings-group-scene", "settings-group-prop", "settings-group-style"]);

    const personId = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
    expect(screen.getByTestId(`settings-entry-${personId}`)).toHaveTextContent("3");
    fireEvent.click(screen.getByTestId("settings-entry-chr-bbbbbbbbbbbbbbbbbbbbbbbb"));
    expect(screen.getByLabelText("概述")).toHaveValue("渡口修伞匠，与铺口修伞匠同名。");
    fireEvent.click(screen.getByTestId(`settings-entry-${personId}`));
    await waitFor(() => expect(screen.getByLabelText("当前状态")).toBeInTheDocument());
    expect(screen.getByLabelText("工作时 · 外观特征")).toHaveValue("浅灰短衫，袖口卷起。");
    fireEvent.click(screen.getByTestId("settings-state-tab-sta-bbbbbbbbbbbbbbbbbbbbbbbb"));
    expect(screen.getByLabelText("出门 · 外观特征")).toHaveValue("加一件旧披肩。");
    expect(screen.getByTestId("settings-habit-source")).toHaveTextContent("回查原文");
  });

  it("窄窗再次点当前项能进入详情，返回恢复筛选与列表位置", async () => {
    install({ width: 600 });
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-list");
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "沈安" } });
    const first = screen.getAllByTestId(/^settings-entry-/u)[0]!;
    fireEvent.click(first);
    expect(screen.getByTestId("settings-panes")).toHaveAttribute("data-drilled", "true");
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "未保存改名" } });
    fireEvent.click(screen.getByTestId("settings-back"));
    expect(screen.getByTestId("settings-panes")).toHaveAttribute("data-drilled", "false");
    expect(screen.getByTestId("settings-search")).toHaveValue("沈安");
    await waitFor(() => expect(screen.getAllByTestId(/^settings-entry-/u)[0]!).toHaveFocus());
    // 原型在此处因提前返回无法再次进入；带着未保存草稿再次点击当前条目也不该弹离开提示。
    fireEvent.click(screen.getAllByTestId(/^settings-entry-/u)[0]!);
    expect(screen.queryByTestId("settings-leave-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-panes")).toHaveAttribute("data-drilled", "true");
  });

  it("看原文定位匹配段并回到完整文档；对照最多两条且下游引用可定位", async () => {
    install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    fireEvent.click(screen.getByTestId("settings-source"));
    expect(screen.getByTestId("settings-source-dialog")).toHaveTextContent("沈安");
    fireEvent.click(screen.getByTestId("settings-source-full"));
    expect(screen.getByTestId("settings-document-view")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("settings-mode-review"));

    expect(screen.getByTestId("settings-uses")).toHaveTextContent("下游引用 1 处");
    expect(screen.getByTestId("settings-uses")).toHaveTextContent("开场推门");

    const characters = screen.getAllByTestId(/^settings-entry-/u);
    fireEvent.click(characters[0]!);
    fireEvent.click(screen.getByTestId("settings-pin"));
    fireEvent.click(characters[1]!);
    fireEvent.click(screen.getByTestId("settings-pin"));
    fireEvent.click(characters[2]!);
    fireEvent.click(screen.getByTestId("settings-pin"));
    expect(screen.getByTestId("settings-compare-button")).toHaveTextContent("对照 2");
    fireEvent.click(screen.getByTestId("settings-compare-button"));
    expect(screen.getByTestId("settings-compare-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("关闭对照"));
  });

  it("原位编辑走本地热退出暂存，离开提示可放弃后切换；正式写回走逐处预览", async () => {
    const { saved } = install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    expect(screen.getByTestId("settings-write-formal")).toBeDisabled();
    expect(screen.getByTestId("settings-discard")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "沈安（改）" } });
    expect(screen.getByTestId("settings-edit-status")).toHaveTextContent("未保存");
    expect(screen.getByTestId("settings-write-formal")).toBeEnabled();
    expect(screen.getByTestId("settings-discard")).toBeEnabled();
    expect(window.localStorage.getItem("avw.hot-exit.v1:settings:/virtual-project/夹具项目")).toContain("沈安（改）");
    expect(saved).toHaveLength(0);

    fireEvent.click(screen.getAllByTestId(/^settings-entry-/u)[1]!);
    expect(await screen.findByTestId("settings-leave-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("settings-leave-continue"));
    expect(screen.queryByTestId("settings-leave-dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("设定名称")).toHaveValue("沈安（改）");

    fireEvent.click(screen.getAllByTestId(/^settings-entry-/u)[1]!);
    expect(await screen.findByTestId("settings-leave-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("settings-leave-discard"));
    await waitFor(() => expect(screen.queryByTestId("settings-leave-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("settings-edit-status")).toHaveTextContent("已保存");
    expect(saved.some((item) => item.path.includes("storyboard/save"))).toBe(false);
  });

  it("正式写回走逐处预览、提案确认与应用，不把本地提示当落盘证据", async () => {
    const { api } = install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "沈安改名" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    const preview = await screen.findByTestId("settings-write-preview");
    expect(preview).toHaveTextContent("沈安改名");
    fireEvent.click(screen.getByTestId("settings-write-confirm"));
    await waitFor(() => expect(screen.getByTestId("settings-edit-status")).toHaveTextContent("已保存"));
    const proposeCall = api.mock.calls.find((call) => call[0] === "POST" && call[1] === "/api/project/settings/propose");
    expect(proposeCall).toBeDefined();
    const targets = (proposeCall![2] as { targets: Array<{ relPath: string }> }).targets;
    expect(new Set(targets.map((target) => target.relPath)).size).toBe(targets.length);
    expect(api.mock.calls.some((call) => call[0] === "POST" && String(call[1]).endsWith("/confirm"))).toBe(true);
    expect(api.mock.calls.some((call) => call[0] === "POST" && String(call[1]).endsWith("/apply"))).toBe(true);
  });

  it("只改概述、同名之一、状态名加多个属性都按稳定 ID 逐处预览", async () => {
    install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    fireEvent.change(screen.getByLabelText("概述"), { target: { value: "只改概述" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    expect(await screen.findByTestId("settings-write-preview")).toHaveTextContent("chr-aaaaaaaaaaaaaaaaaaaaaaaa 概述");
    expect(screen.queryByText(/名称：/u)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByTestId("settings-discard"));

    fireEvent.click(screen.getByTestId("settings-entry-chr-bbbbbbbbbbbbbbbbbbbbbbbb"));
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "同名乙改名" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    expect(await screen.findByTestId("settings-write-preview")).toHaveTextContent("chr-bbbbbbbbbbbbbbbbbbbbbbbb 名称");
    expect(screen.getByTestId("settings-write-preview")).not.toHaveTextContent("chr-aaaaaaaaaaaaaaaaaaaaaaaa 名称");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByTestId("settings-discard"));

    fireEvent.click(screen.getByTestId("settings-entry-chr-aaaaaaaaaaaaaaaaaaaaaaaa"));
    fireEvent.change(screen.getByLabelText("状态名称"), { target: { value: "工作改名" } });
    fireEvent.change(screen.getByLabelText("工作改名 · 外观特征"), { target: { value: "新外观" } });
    fireEvent.change(screen.getByLabelText("工作改名 · 关键道具"), { target: { value: "新道具" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    const preview = await screen.findByTestId("settings-write-preview");
    expect(preview).toHaveTextContent("sta-aaaaaaaaaaaaaaaaaaaaaaaa 名称");
    expect(preview).toHaveTextContent("外观特征：浅灰短衫，袖口卷起。 → 新外观");
    expect(preview).toHaveTextContent("关键道具：黄铜钥匙。 → 新道具");
  });

  it("侧栏补齐筛选结果、条目副信息与折叠窄轨，详情属性按左名称右值排布", async () => {
    install();
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    expect(screen.getByTestId("settings-filter-result")).toHaveTextContent(/3 项/u);
    expect(screen.getByTestId("settings-entry-chr-aaaaaaaaaaaaaaaaaaaaaaaa")).toHaveTextContent("小镇修伞匠，常在铺口整理伞骨。");

    const fact = document.querySelector(".settings-review-fact");
    expect(fact).not.toBeNull();
    expect(fact?.querySelector(".settings-review-fact-name")).not.toBeNull();
    expect(fact?.querySelector("textarea")).not.toBeNull();

    fireEvent.click(screen.getByTestId("settings-directory-toggle"));
    expect(screen.getByTestId("settings-panes")).toHaveAttribute("data-catalog-collapsed", "true");
    expect(screen.getByTestId("settings-list")).toHaveClass("is-collapsed-desktop");
    expect(screen.queryByTestId("settings-catalog-rail")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("settings-directory-toggle"));
    expect(screen.getByTestId("settings-panes")).toHaveAttribute("data-catalog-collapsed", "false");
    expect(screen.getByTestId("settings-list")).not.toHaveClass("is-collapsed-desktop");

    fireEvent.click(screen.getByTestId("settings-more-toggle"));
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();
    fireEvent.click(screen.getByTestId("settings-more-toggle"));
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();
  });

  it("长括号字段名仅在展示层切分且写回保留原键，道具条目切换清空左侧选中并显示道具徽章且不渲染已退役道具清单总表入口", async () => {
    const parenDoc: ProjectDocument = {
      ...characterDoc,
      content: characterDoc.content
        .replace(
          "- 外观特征：浅灰短衫，袖口卷起。",
          "- 外观特征（绑定层细化，分镜层只用大门类中性词）：浅灰短衫，袖口卷起。",
        )
        .replace(
          "- 说话方式：语速慢，句子短。",
          "- 多装束参考映射（一图一标记，按需填写）：\n  - `` `@沈安_日常装束三视图` `` → `_媒体/...`（无额外文件时可留空或写 `预留槽位：待出图`）\n- 语音合成同音字映射表（方言/特殊读音写成模型可读同音字）：如 `客（qiě）→ 且`\n- 画面中必须避免的内容（参考图已知瑕疵，透传至 Step 5 负面约束）：水印\n- 说话方式（未闭合提示说明：语速慢，句子短。",
        ),
    };
    const propDoc: ProjectDocument = {
      id: "02_世界设定/道具/铜铃/00_铜铃.md",
      title: "铜铃",
      relPath: "02_世界设定/道具/铜铃/00_铜铃.md",
      content: "# 铜铃\n\n- ID：prop-aaaaaaaaaaaaaaaaaaaaaaaa\n- 道具概述：檐角旧铜铃。\n- 需要道具图：是\n- 道具图引用：@铜铃参考图\n",
    };
    const api = routingApiRequest([
      { method: "GET", path: /^\/api\/project\/documents\?step=settings/u, respond: () => okBody({ documents: [overviewDoc, parenDoc, characterDocB, sceneDoc, propDoc], warnings: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(reviewFixture()) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "POST", path: "/api/project/settings/propose", respond: () => okBody({ id: "prop-1", version: 1, status: "pending", targets: [] }) },
      { method: "POST", path: /\/api\/proposals\/prop-1\/confirm$/u, respond: () => okBody({ id: "prop-1", version: 1, confirmedRelPaths: [], targets: [], changeIds: [] }) },
      { method: "POST", path: /\/api\/proposals\/prop-1\/apply$/u, respond: () => okBody({ id: "prop-1", status: "applied", writeResult: { status: "success", files: [], notes: [] } }) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");

    // 仅显示短标签，不展示长括号说明；缩进子列表项不误拆为字段；写回预览仍保留完整键名
    const factName = document.querySelector(".set-sub-detail .settings-review-fact-name[title='绑定层细化，分镜层只用大门类中性词']");
    expect(factName).toHaveTextContent("外观特征");
    expect(factName?.textContent).not.toContain("绑定层细化");
    const allFactLabels = [...document.querySelectorAll(".settings-review-fact-name")].map((el) => el.textContent ?? "");
    expect(allFactLabels.some((t) => t.includes("预留槽位") || t.includes("（") || t.includes("）"))).toBe(false);
    expect(allFactLabels).toContain("说话方式");
    expect(allFactLabels).toContain("多装束参考");
    expect(allFactLabels).toContain("同音字映射");
    expect(allFactLabels).toContain("画面避免项");
    expect(document.querySelector(".settings-review-fact-name[title*='语音合成同音字映射表']")).toHaveTextContent("同音字映射");
    expect(document.querySelector(".settings-review-fact-name[title*='画面中必须避免的内容']")).toHaveTextContent("画面避免项");
    fireEvent.change(screen.getByLabelText("工作时 · 外观特征"), { target: { value: "新短衫" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    const preview = await screen.findByTestId("settings-write-preview");
    expect(preview).toHaveTextContent("外观特征（绑定层细化，分镜层只用大门类中性词）：浅灰短衫，袖口卷起。 → 新短衫");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByTestId("settings-discard"));

    // 已退役道具清单总表入口不再渲染，总表不误解析为条目；切换 D64 道具实体清除原条目选中态并显示「道具」徽章
    expect(screen.queryByTestId("settings-prop-inventory-nav")).not.toBeInTheDocument();
    expect(screen.getAllByTestId(/^settings-entry-/u)).toHaveLength(4);
    const charBtn = screen.getByTestId("settings-entry-chr-aaaaaaaaaaaaaaaaaaaaaaaa");
    const propBtn = screen.getByTestId("settings-entry-prop-aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(charBtn).toHaveAttribute("data-active", "true");
    fireEvent.click(propBtn);
    expect(propBtn).toHaveAttribute("data-active", "true");
    expect(charBtn).toHaveAttribute("data-active", "false");
    expect(charBtn).not.toHaveClass("is-selected");
    const centerHead = document.querySelector(".set-center > .panel-head");
    expect(centerHead).toHaveTextContent("铜铃");
    expect(centerHead).toHaveTextContent("道具");
    expect(centerHead).not.toHaveTextContent("人物");
  });

  it("窄窗逐个切换 12 个状态，字段随状态变化且返回后焦点回到条目", async () => {
    const marker = "## 连续性规则";
    const insertAt = characterDoc.content.indexOf(marker);
    const extra = Array.from({ length: 9 }, (_, index) => {
      const number = index + 4;
      return `### 状态：状态${number}\n- ID：sta-${String(number).padStart(24, "0")}\n- 外观特征：第${number}种外观。\n- 关键道具：第${number}件道具。\n`;
    }).join("\n");
    const twelveStates: ProjectDocument = { ...characterDoc, content: characterDoc.content.slice(0, insertAt) + extra + "\n" + characterDoc.content.slice(insertAt) };
    install({ width: 600, characterDoc: twelveStates });
    render(<SettingsWorkspace projectRoot="/virtual-project/夹具项目" />);
    await screen.findByTestId("settings-workspace");
    const trigger = screen.getByTestId("settings-entry-chr-aaaaaaaaaaaaaaaaaaaaaaaa");
    fireEvent.click(trigger);
    const select = await screen.findByTestId("settings-state-select");
    expect(select.querySelectorAll("option")).toHaveLength(12);
    expect(Array.from(select.querySelectorAll("option")).at(-1)?.textContent).toBe("12");
    for (let number = 4; number <= 12; number += 1) {
      fireEvent.change(select, { target: { value: `sta-${String(number).padStart(24, "0")}` } });
      expect(screen.getByLabelText(`状态${number} · 外观特征`)).toHaveValue(`第${number}种外观。`);
    }
    fireEvent.click(screen.getByTestId("settings-back"));
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("settings-entry-chr-aaaaaaaaaaaaaaaaaaaaaaaa"));
  });
});
