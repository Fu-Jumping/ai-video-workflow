// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { StoryboardCandidateView, StoryboardReferenceItem, StoryboardReviewView, StoryboardSegmentView, StoryboardSettingReference, StoryboardShotView } from "../../src/ui/lib/workbench-contracts.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";

const SUMMARY = "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md";
const SEGMENT_1 = "内容/场-001/镜头组-001/镜头-001/分镜-01.md";
const SEGMENT_2 = "内容/场-001/镜头组-001/镜头-001/分镜-02.md";

function segment(number: number, relPath: string, duration: number | null, action: string): StoryboardSegmentView {
  return {
    number, relPath, sha256: String(number).repeat(64).slice(0, 64), title: `分镜-0${number}`, name: `第 ${number} 段`,
    fields: { shotSize: "近中景", camera: "室内侧面低机位", action, movementType: "推镜头", movement: "镜头缓慢向木案推进", sound: "线绳摩擦", durationSeconds: duration },
    durationSeconds: duration,
    videoPrompt: "镜头1：动作。",
    keyframes: [{ id: "keyframe-01", number: 1, moment: "递纸条", mappedSegment: number, prompt: "关键帧提示词正文", copyablePrompt: null }],
    candidateKeyframe: "keyframe-01",
    candidates: [],
    notes: duration === null ? ["这一段还没有可计算的分镜时长，整镜合计不完整。"] : [],
  };
}

function candidateView(keyframe: string, fileName: string, selected: boolean, readable: boolean, humanState: StoryboardCandidateView["humanState"] = "waiting"): StoryboardCandidateView {
  const labels: Record<StoryboardCandidateView["humanState"], string> = {
    accepted: "已审可用", "needs-recheck": "文件已变化，需要重看", waiting: "未审", "not-ready": "不可用",
  };
  return {
    identityKey: `keyframe:shot-001/${keyframe}`, categoryLabel: "关键帧", objectId: "镜头-001", purpose: keyframe,
    displayName: keyframe, version: 1, candidate: 1, fileName, fileFound: readable,
    humanState, humanStateLabel: labels[humanState], reviewStatusLabel: humanState === "accepted" ? "已审可用" : humanState === "needs-recheck" ? "待重看" : "未审", selected, matchedKeyframe: keyframe,
    ...(readable ? { absolutePath: `E:/夹具/夹具项目/素材/${fileName}` } : {}),
  };
}

function shotFixture(overrides: Partial<StoryboardShotView> = {}): StoryboardShotView {
  const segments = [
    segment(1, SEGMENT_1, 15, "沈安低头缝伞，小满把湿纸条递到桌边。"),
    segment(2, SEGMENT_2, 15, "沈安接过纸条，慢慢抬头看向窗外云灯。"),
  ];
  return {
    shotId: "shot-001", sceneId: "scene-001", groupId: "group-001", name: "清晨前的邀请",
    title: "# 镜头 001：清晨前的邀请", summaryRelPath: SUMMARY, summarySha256: "a".repeat(64),
    sceneOverviewRelPath: "内容/场-001/00_场总览.md", sceneOverviewSha256: "f".repeat(64),
    groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", groupOverviewSha256: "e".repeat(64),
    status: "complete", introduction: "小满把纸条递给沈安，沈安抬头看向窗外云灯。", introductionSource: "block",
    targetDuration: "30 秒",
    duration: { seconds: 30, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 30, source: "segments" },
    segments, script: null, referenceTokens: ["@沈安三视图"], referenceCategories: [
      { category: "character", label: "人物", items: [], matchedCount: 0 },
      { category: "scene", label: "场景", items: [], matchedCount: 0 },
      { category: "prop", label: "道具", items: [], matchedCount: 0 },
      { category: "style", label: "风格", items: [], matchedCount: 0 },
    ],
    settingReferences: [{ identityKey: "declared:@沈安三视图", category: "character", categoryLabel: "人物", name: "沈安", token: "@沈安三视图", objectId: null, version: null, candidate: null, fileName: null, stateLabel: "图片缺失", missingImage: true }],
    keyframeSkipped: false,
    boundSettingPreviews: [],
    imagePromptFiles: [],
    notes: [],
    ...overrides,
  };
}

function reviewFixture(shot: StoryboardShotView): StoryboardReviewView {
  return {
    projectRoot: "E:/夹具/夹具项目", projectName: "夹具项目", mode: "content-tree",
    scenes: [{ sceneId: "scene-001", name: "云上早市", overviewRelPath: "内容/场-001/00_场总览.md", groupCount: 1, pendingCount: 0,
      groups: [{ groupId: "group-001", sceneId: "scene-001", name: "入场与热气", overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md", shotCount: 1, pendingCount: 0, shots: [shot] }] }],
    shotCount: 1, segmentCount: shot.segments.length, overallPending: 0, warnings: [], generatedAt: "2026-11-25T00:00:00.000Z",
  };
}

function install(review: StoryboardReviewView, saved?: { body: unknown }) {
  const api = routingApiRequest([
    { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
    { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [
      { id: SUMMARY, title: "镜头 001", relPath: SUMMARY, content: "# 镜头 001：清晨前的邀请\n\n## 三、完整视频提示词\n\n<!-- avw:manual:start name=整镜介绍 -->\n```text\n旧介绍\n```\n<!-- avw:manual:end name=整镜介绍 -->\n", shotId: "shot-001" },
      { id: SEGMENT_1, title: "分镜-01", relPath: SEGMENT_1, content: "# 分镜-01\n\n## 一、本段画面与动作\n\n- 画面与动作：原文\n", shotId: "shot-001" },
      { id: SEGMENT_2, title: "分镜-02", relPath: SEGMENT_2, content: "# 分镜-02\n\n## 一、本段画面与动作\n\n- 画面与动作：原文二\n", shotId: "shot-001" },
    ] }) },
    { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
    { method: "POST", path: "/api/media/select", respond: () => okBody({ selected: true }) },
    { method: "POST", path: "/api/project/storyboard/save", respond: (_method, _path, body) => {
      saved = { body };
      return okBody({ receipt: { status: "success", files: [], notes: ["已写回正式材料。"], error: undefined }, shot: review.scenes[0]!.groups[0]!.shots[0]!, baseline: { summarySha256: "c".repeat(64), segments: review.scenes[0]!.groups[0]!.shots[0]!.segments.map((s) => ({ relPath: s.relPath, sha256: "d".repeat(64) })) }, notes: ["已写回正式材料。"] });
    } },
    { method: "POST", path: "/api/project/refresh", respond: () => okBody({ projectName: "夹具项目", projectRoot: "E:/夹具/夹具项目", mode: "content-tree", formatVersion: 1, contentRootExists: true, overviewTables: {}, shotCount: 1, scenes: [] }) },
  ]);
  installDesktopStub({ apiRequest: api });
  return { api, saved: () => saved?.body };
}

beforeEach(() => { resetUiState(); });
afterEach(() => { cleanup(); resetUiState(); });

describe("分镜审阅工作区", () => {
  it("选镜头、段序、原位改字段与时长，保存发出结构化写回", async () => {
    const shot = shotFixture();
    const { saved } = install(reviewFixture(shot));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    expect(await screen.findByTestId("storyboard-workspace")).toBeInTheDocument();
    expect(await screen.findByDisplayValue("清晨前的邀请")).toBeInTheDocument();
    expect(screen.getByLabelText("整镜介绍")).toHaveValue("小满把纸条递给沈安，沈安抬头看向窗外云灯。");
    expect(screen.getByTestId("shot-duration-total")).toHaveTextContent("镜头时长 30 / 30 秒");

    fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "沈安接过纸条后先停住，再抬头。" } });
    // 第 2 段为 15s，动态滑条最大上限必须被约束在 30 - 15 = 15s
    const rangeSlider = screen.getByLabelText("分镜时长");
    expect(rangeSlider).toHaveAttribute("max", "15");
    // 数字输入超出 30s 硬限时触发错误提示并禁用保存
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "16" } });
    expect(await screen.findByTestId("storyboard-duration-error")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-save")).toBeDisabled();

    fireEvent.change(rangeSlider, { target: { value: "14" } });
    expect(screen.getByTestId("segment-duration")).toHaveTextContent("14 秒");
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();
    fireEvent.click(screen.getByTestId("storyboard-save"));
    await waitFor(() => expect(saved()).toBeTruthy());
    const body = saved() as any;
    expect(body.shotId).toBe("shot-001");
    expect(body.segments[0].fields.action).toContain("先停住");
    expect(body.segments[0].fields.durationSeconds).toBe(14);
    expect(body.baseline.summarySha256).toBe("a".repeat(64));
    expect(await screen.findByTestId("storyboard-banner")).toHaveTextContent("已写回正式材料");
  });

  it("有草稿时切段弹出离开确认；继续编辑保留，放弃后切换", async () => {
    install(reviewFixture(shotFixture()));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "未保存的动作" } });
    fireEvent.click(screen.getByRole("button", { name: "第 2 段" }));
    expect(screen.getByTestId("storyboard-leave-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect(screen.getByLabelText("画面与动作")).toHaveValue("未保存的动作");
    fireEvent.click(screen.getByRole("button", { name: "第 2 段" }));
    fireEvent.click(screen.getByRole("button", { name: "不保存" }));
    expect(screen.getByLabelText("画面与动作")).toHaveValue("沈安接过纸条，慢慢抬头看向窗外云灯。");
  });

  it("文档视图直接编辑正式 Markdown，保存提交 documentEdit", async () => {
    const shot = shotFixture();
    const { saved } = install(reviewFixture(shot));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/ }));
    const editor = await screen.findByLabelText("正式 Markdown 原文");
    expect(await screen.findByTestId("storyboard-document-view")).toBeInTheDocument();
    fireEvent.change(editor, { target: { value: `${(editor as HTMLTextAreaElement).value}\n- 新增人工说明\n` } });
    fireEvent.click(screen.getByTestId("storyboard-save"));
    await waitFor(() => expect(saved()).toBeTruthy());
    const body = saved() as any;
    expect(body.documentEdit.relPath).toBe(SEGMENT_1);
    expect(body.documentEdit.content).toContain("新增人工说明");
    expect(body.documentEdit.sha256).toBe("1".repeat(64));
  });

  it("审阅视图与文档视图共用热退出暂存，文档视图可恢复并放弃改动", async () => {
    install(reviewFixture(shotFixture()));
    const view = render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/ }));
    const editor = (await screen.findByLabelText("正式 Markdown 原文")) as HTMLTextAreaElement;
    const original = editor.value;
    fireEvent.change(editor, { target: { value: `${original}\n- 暂存人工备注\n` } });
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();
    expect(window.localStorage.getItem("avw.hot-exit.v1:storyboard:E:/夹具/夹具项目:shot-001")).toContain("暂存人工备注");

    view.unmount();
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    expect(await screen.findByTestId("storyboard-banner")).toHaveTextContent("已恢复未保存草稿");
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/ }));
    expect(await screen.findByLabelText("正式 Markdown 原文")).toHaveValue(`${original}\n- 暂存人工备注\n`);
    fireEvent.click(screen.getByRole("button", { name: "放弃改动" }));
    expect(screen.getByLabelText("正式 Markdown 原文")).toHaveValue(original);
  });

  it("目录可折叠与展开，折叠后不改变内容区宽度，并可拖宽目录", async () => {
    install(reviewFixture(shotFixture()));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-tree-body")).toBeInTheDocument();
    expect(screen.queryByLabelText("在云上早市下新增镜头组")).not.toBeInTheDocument();
    const directory = screen.getByTestId("storyboard-directory");
    fireEvent.keyDown(screen.getByTestId("storyboard-directory-resizer"), { key: "ArrowRight" });
    expect(directory).toHaveStyle({ width: "264px" });
    fireEvent.click(screen.getByRole("button", { name: "折叠分镜目录" }));
    expect(screen.queryByTestId("storyboard-tree-body")).not.toBeInTheDocument();
    expect(screen.getByTestId("storyboard-directory-collapsed-hint")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开分镜目录" })).toBeInTheDocument();
    expect(directory).toHaveClass("is-collapsed-desktop");
    expect(directory).toHaveStyle({ width: "264px" });
    fireEvent.click(screen.getByRole("button", { name: "展开分镜目录" }));
    expect(screen.getByTestId("storyboard-tree-body")).toBeInTheDocument();
    expect(screen.queryByTestId("storyboard-directory-collapsed-hint")).not.toBeInTheDocument();
    expect(directory).not.toHaveClass("is-collapsed-desktop");
    expect(directory).toHaveStyle({ width: "264px" });

    // 右栏关键帧预览也支持桌面端折叠与展开
    const previewPanel = screen.getByTestId("storyboard-preview-panel");
    fireEvent.click(screen.getByTestId("storyboard-right-toggle"));
    expect(previewPanel).toHaveClass("is-collapsed-desktop");
    fireEvent.click(screen.getByTestId("storyboard-right-toggle"));
    expect(previewPanel).not.toHaveClass("is-collapsed-desktop");

    // 更多菜单支持点击外部与 Escape 关闭
    fireEvent.click(screen.getByTestId("storyboard-more-toggle"));
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();
    fireEvent.click(screen.getByTestId("storyboard-more-toggle"));
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();
  });

  it("审阅视图与文档视图分别恢复滚动位置", async () => {
    install(reviewFixture(shotFixture()));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    const scroller = screen.getByTestId("storyboard-scroll") as HTMLElement;
    scroller.scrollTop = 120;
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/ }));
    await screen.findByLabelText("正式 Markdown 原文");
    await waitFor(() => expect(scroller.scrollTop).toBe(0));
    scroller.scrollTop = 240;
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("tab", { name: /审阅视图/ }));
    await waitFor(() => expect(scroller.scrollTop).toBe(120));
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/ }));
    await waitFor(() => expect(scroller.scrollTop).toBe(240));
  });

  it("同一段两帧时，候选、主画面与图片提示词按当前帧定位", async () => {
    const base = shotFixture();
    const segment = base.segments[0]!;
    const candidate = (keyframe: string, fileName: string): StoryboardCandidateView => ({
      identityKey: `keyframe:shot-001/${keyframe}`, categoryLabel: "关键帧", objectId: "镜头-001", purpose: keyframe,
      displayName: keyframe, version: 1, candidate: 1, fileName, fileFound: false, humanState: "waiting",
      humanStateLabel: "未审", reviewStatusLabel: "未审", selected: false, matchedKeyframe: keyframe,
    });
    const twoFrames: StoryboardSegmentView = {
      ...segment,
      candidateKeyframe: "keyframe-01",
      keyframes: [
        { id: "keyframe-01", number: 1, moment: "第一帧", mappedSegment: 1, prompt: "第一帧提示词", copyablePrompt: "第一帧可复制" },
        { id: "keyframe-02", number: 2, moment: "第二帧", mappedSegment: 1, prompt: "第二帧提示词", copyablePrompt: "第二帧可复制" },
      ],
      candidates: [candidate("keyframe-01", "frame-01.png"), candidate("keyframe-02", "frame-02.png")],
    };
    install(reviewFixture({ ...base, segments: [twoFrames] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByRole("button", { name: /候选图/ })).toHaveTextContent("候选图 1");
    fireEvent.click(screen.getByRole("tab", { name: "关键帧 keyframe-02" }));
    expect(screen.getByRole("button", { name: /候选图/ })).toHaveTextContent("候选图 1");
    fireEvent.click(screen.getByRole("button", { name: /候选图/ }));
    expect(await screen.findByTestId("storyboard-candidates")).toHaveTextContent("keyframe-02");
    fireEvent.click(screen.getByLabelText("关闭候选"));
    fireEvent.click(screen.getByTestId("storyboard-materials-toggle"));
    fireEvent.click(screen.getByRole("menuitem", { name: "图片提示词" }));
    const material = await screen.findByTestId("storyboard-material");
    expect(material).toHaveTextContent("当前关键帧：关键帧 02");
    expect(screen.getByLabelText("完整图片提示词")).toHaveValue("第二帧可复制");
  });

  it("审阅视图关键帧预览常驻桌面右栏，窄窗才保留开合入口", async () => {
    install(reviewFixture(shotFixture()));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.queryByTestId("storyboard-preview-toggle")).not.toBeInTheDocument();
    expect(screen.getByTestId("storyboard-preview-panel")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("待生成");
    expect(screen.getByTestId("storyboard-review-text")).toBeInTheDocument();
  });

  it("本镜设定按正式引用呈现缩略图与缺图名称，全部参考复用既有详情", async () => {
    setOpenSummary({ projectName: "夹具项目", projectRoot: "E:/夹具/夹具项目", mode: "content-tree", formatVersion: 1, contentRootExists: true, overviewTables: {}, shotCount: 1, scenes: [] });
    const base = shotFixture();
    const settingReferences: StoryboardSettingReference[] = [
      { identityKey: "character:角色-001/造型-01", category: "character", categoryLabel: "人物", name: "沈安", token: "@沈安三视图", objectId: "角色-001", version: 1, candidate: 1, fileName: "shen-an.png", stateLabel: "已审可用", missingImage: false, absolutePath: "E:/夹具/夹具项目/素材/shen-an.png" },
      { identityKey: "scene:场景-001/环境全景", category: "scene", categoryLabel: "场景", name: "小镇修伞铺", token: "@小镇修伞铺场景图", objectId: "场景-001", version: 1, candidate: 1, fileName: "town.png", stateLabel: "图片缺失", missingImage: true },
    ];
    const character: StoryboardReferenceItem = { identityKey: "character:角色-001/造型-01", category: "character", categoryLabel: "人物", displayName: "沈安", objectId: "角色-001", version: 1, candidate: 1, fileName: "shen-an.png", selected: true, fileFound: true, humanState: "accepted", stateLabel: "已审可用", absolutePath: "E:/夹具/夹具项目/素材/shen-an.png", matched: true, referenceToken: "@沈安三视图" };
    const categories = base.referenceCategories.map((category) => category.category === "character" ? { ...category, items: [character], matchedCount: 1 } : category);
    install(reviewFixture({ ...base, settingReferences, referenceCategories: categories }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    const summary = screen.getByTestId("storyboard-setting-summary");
    expect(summary).toHaveTextContent("沈安");
    expect(summary).toHaveTextContent("小镇修伞铺");
    expect(summary).toHaveTextContent("图片缺失");
    expect(within(summary).getByAltText("沈安")).toHaveAttribute("src", expect.stringContaining("shen-an.png"));
    fireEvent.click(within(summary).getByLabelText(/本镜设定 场景 小镇修伞铺/));
    const dialog = await screen.findByTestId("storyboard-references-dialog");
    expect(dialog).toHaveTextContent("小镇修伞铺");
    fireEvent.click(screen.getByLabelText("关闭参考"));
    expect(screen.queryByTestId("storyboard-references-dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("storyboard-all-references"));
    expect(await screen.findByTestId("storyboard-references-dialog")).toBeInTheDocument();
  });

  it("切段时常驻预览同步状态与候选，优先显示已选用版本", async () => {
    const base = shotFixture();
    const noFrame = { ...segment(1, SEGMENT_1, 15, "没有独立关键帧的一段"), keyframes: [], candidates: [], candidateKeyframe: null };
    const withFrame = {
      ...segment(2, SEGMENT_2, 15, "有已选用版本的一段"),
      keyframes: [{ id: "keyframe-01", number: 1, moment: "抬头", mappedSegment: 2, prompt: "提示词", copyablePrompt: null }],
      candidateKeyframe: "keyframe-01",
      candidates: [candidateView("keyframe-01", "frame-selected.png", true, true, "accepted"), candidateView("keyframe-01", "frame-missing.png", false, false)],
    };
    install(reviewFixture({ ...base, segments: [noFrame, withFrame] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("关键帧");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("无");
    fireEvent.click(screen.getByRole("button", { name: "第 2 段" }));
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("已选用");
    expect(screen.getByTestId("storyboard-preview-panel")).toBeInTheDocument();
    expect(screen.getByLabelText("放大候选图")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "第 1 段" }));
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("无");
  });

  it("可读候选未选用标候选预览，确认选用复用现有动作；文件缺失单独提示", async () => {
    const base = shotFixture();
    const readable = { ...base.segments[0]!, candidates: [candidateView("keyframe-01", "frame.png", false, true)] };
    const { api } = install(reviewFixture({ ...base, segments: [readable] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("候选预览");
    fireEvent.click(screen.getByTestId("storyboard-preview-candidates"));
    expect(await screen.findByTestId("storyboard-candidates")).toHaveTextContent("frame.png");
    fireEvent.click(screen.getByTestId("storyboard-select-candidate"));
    await waitFor(() => expect(api.calls("POST", "/api/media/select")).toBe(1));
    expect(await screen.findByTestId("storyboard-banner")).toHaveTextContent("已选用 v1c1");
  });

  it("候选记录有但文件读不到时预览区提示文件缺失", async () => {
    const base = shotFixture();
    const missing = { ...base.segments[0]!, candidates: [candidateView("keyframe-01", "gone.png", false, false)] };
    install(reviewFixture({ ...base, segments: [missing] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("文件缺失");
  });

  it("窄窗用同一入口打开临时预览，关闭后回到原分镜与编辑位置", async () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockNarrowResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 600 } as DOMRectReadOnly } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    };
    try {
      install(reviewFixture(shotFixture()));
      render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
      await screen.findByDisplayValue("清晨前的邀请");
      const toggle = await screen.findByTestId("storyboard-preview-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "未保存动作" } });
      fireEvent.click(toggle);
      expect(await screen.findByTestId("storyboard-preview-overlay")).toHaveTextContent("关键帧预览");
      expect(screen.getByLabelText("画面与动作")).toHaveValue("未保存动作");
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("storyboard-preview-overlay")).not.toBeInTheDocument());
      expect(screen.getByLabelText("画面与动作")).toHaveValue("未保存动作");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("长正文与多关键帧保留正文宽度与按帧候选计数", async () => {
    const base = shotFixture();
    const longAction = "镜头缓慢向木案推进。".repeat(40);
    const twoFrames = {
      ...base.segments[0]!,
      fields: { ...base.segments[0]!.fields, action: longAction },
      keyframes: [
        { id: "keyframe-01", number: 1, moment: "递纸条", mappedSegment: 1, prompt: "第一帧", copyablePrompt: null },
        { id: "keyframe-02", number: 2, moment: "抬头", mappedSegment: 1, prompt: "第二帧", copyablePrompt: null },
      ],
      candidateKeyframe: "keyframe-01",
      candidates: [candidateView("keyframe-01", "a.png", false, true), candidateView("keyframe-02", "b.png", false, true)],
    };
    install(reviewFixture({ ...base, segments: [twoFrames, base.segments[1]!] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByLabelText("画面与动作")).toHaveValue(longAction);
    expect(screen.getByTestId("storyboard-preview-candidates")).toHaveTextContent("候选图 1");
    fireEvent.click(screen.getByRole("tab", { name: "关键帧 keyframe-02" }));
    expect(screen.getByTestId("storyboard-preview-candidates")).toHaveTextContent("候选图 1");
    expect(screen.getByLabelText("画面与动作")).toHaveValue(longAction);
  });

  it("自动归档但未确认的候选不显示为已选用", async () => {
    const base = shotFixture();
    const autoArchived = { ...base.segments[0]!, candidates: [candidateView("keyframe-01", "auto.png", true, true, "waiting")] };
    install(reviewFixture({ ...base, segments: [autoArchived] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("候选预览");
    expect(screen.getByTestId("storyboard-preview-status")).not.toHaveTextContent("已选用");
  });

  it("已选用候选文件变化后显示待重看", async () => {
    const base = shotFixture();
    const changed = { ...base.segments[0]!, candidates: [candidateView("keyframe-01", "changed.png", true, true, "needs-recheck")] };
    install(reviewFixture({ ...base, segments: [changed] }));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("需重看");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("文件已变化，需要重看");
  });

  it("窄窗里 Esc 先关候选弹层，再关预览抽屉，焦点回到抽屉入口", async () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockNarrowResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 600 } as DOMRectReadOnly } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    };
    try {
      install(reviewFixture(shotFixture()));
      render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
      await screen.findByDisplayValue("清晨前的邀请");
      fireEvent.click(await screen.findByTestId("storyboard-preview-toggle"));
      const overlay = await screen.findByTestId("storyboard-preview-overlay");
      const entry = within(overlay).getByTestId("storyboard-preview-candidates");
      fireEvent.click(entry);
      expect(await screen.findByTestId("storyboard-candidates")).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("storyboard-candidates")).not.toBeInTheDocument();
      expect(screen.getByTestId("storyboard-preview-overlay")).toBeInTheDocument();
      expect(document.activeElement).toBe(entry);
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("storyboard-preview-overlay")).not.toBeInTheDocument());
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("新增场走结构预览与确认写入，空节点场景回到目录后可继续补齐", async () => {
    const shot = shotFixture();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(reviewFixture(shot)) },
      { method: "GET", path: /^\/api\/project\/documents/u, respond: () => okBody({ documents: [] }) },
      { method: "POST", path: "/api/project/structure/preview", respond: () => okBody({
        id: "11111111-1111-4111-8111-111111111111", fingerprint: "e".repeat(64), confirmationScope: ["内容/场-002/00_场总览.md"],
        impact: { directNodes: ["scene:x"], indirectNodes: [], formalMaterials: ["内容/场-002/00_场总览.md"], drafts: [], reviewFacts: [], needsRecheck: [], effectiveSettingDifferences: [], conflicts: [] },
        deletion: null, backupPaths: [], requiresOwnerConfirmation: true, oldSnapshot: { nodes: [] }, newSnapshot: { nodes: [] }, changes: [],
      }) },
      { method: "POST", path: /^\/api\/project\/structure\/preview\/.*\/apply$/u, respond: () => okBody({ status: "success", id: "22222222-2222-4222-8222-222222222222", fingerprint: "e".repeat(64), confirmationScope: ["内容/场-002/00_场总览.md"], backupDirectory: "桌面智能体/结构编辑/备份/x", createdAt: "", updatedAt: "", files: [{ relPath: "内容/场-002/00_场总览.md", action: "create", beforeSha256: null, afterSha256: "f".repeat(64), status: "written" }], impact: { affectedNodes: [], needsRecheck: [] } }) },
      { method: "POST", path: "/api/project/refresh", respond: () => okBody({ projectName: "夹具项目", projectRoot: "E:/夹具/夹具项目", mode: "content-tree", formatVersion: 1, contentRootExists: true, overviewTables: {}, shotCount: 1, scenes: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    fireEvent.click(screen.getByRole("button", { name: "新增场" }));
    fireEvent.change(screen.getByLabelText("新增名称"), { target: { value: "新场" } });
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect(await screen.findByTestId("storyboard-structure-confirm")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(api.calls("POST", "/api/project/structure/preview")).toBe(1));
    expect(await screen.findByTestId("storyboard-banner")).toHaveTextContent("已新增");
  });

  it("右栏视频状态显示真实服务端状态并支持缺省回落", async () => {
    install(reviewFixture(shotFixture({ videoStatus: { label: "已选用", tone: "ok" } })));
    render(<StoryboardWorkspace projectRoot="E:/夹具/夹具项目" />);
    await screen.findByDisplayValue("清晨前的邀请");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("视频已选用");
  });

  it("零镜头新项目即使存在第 3 步文档也保持三栏骨架，不回退旧文档阅读器", async () => {
    const emptyReview: StoryboardReviewView = {
      projectRoot: "E:/夹具/空项目",
      projectName: "空项目",
      mode: "content-tree",
      scenes: [],
      shotCount: 0,
      segmentCount: 0,
      overallPending: 0,
      warnings: [],
      generatedAt: "2026-12-17T00:00:00.000Z",
    };
    install(emptyReview);
    render(<StoryboardWorkspace projectRoot="E:/夹具/空项目" fallbackView={<div data-testid="workspace-documents">legacy</div>} />);
    expect(await screen.findByTestId("storyboard-empty")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-directory")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-preview-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-documents")).toBeNull();
  });
});
