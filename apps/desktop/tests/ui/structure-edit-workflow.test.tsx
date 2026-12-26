// @vitest-environment jsdom
// V2′ 结构编辑 · 界面工作流桩测试（jsdom + 显式端点桩）：
// 覆盖折叠/展开、当前镜头绑定、预览加载态、影响与删除清单、确认门禁、回执矩阵、
// 按备份恢复、未确认草稿恢复、读取失败重试、窄窗口与零外呼。
// 桩只替换桌面桥的 apiRequest，组件仍走真实调用链（api-client → 桥 → 桩）。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { StructureEditPanel } from "../../src/ui/pages/workbench/structure-edit-panel.js";
import {
  BOARD_ONE_ID,
  PREVIEW_ID,
  RECEIPT_ID,
  SHOT_NODE_ID,
  SHOT_REL,
  SHOT_TWO_NODE_ID,
  restoreConflictReceiptFixture,
  restoredReceiptFixture,
  structureDeletionPreviewFixture,
  structureDraftFixture,
  structurePreviewFixture,
  structureReceiptFixture,
  structureSnapshotFixture,
} from "./structure-edit-fixtures.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
  type RoutingApiRequest,
} from "./helpers.js";

/** 生成 / 对话 / 导出 / LibTV 一律不允许经渲染层发出。 */
const EXTERNAL_ROUTE = /^\/api\/(generate|chat|export|libtv)/u;
const SNAPSHOT_PATH = "/api/project/structure";
const DRAFT_PATH = "/api/project/structure/draft";
const PREVIEW_PATH = "/api/project/structure/preview";

function noExternal(api: RoutingApiRequest): void {
  expect(api.mock.calls.filter(([, route]) => EXTERNAL_ROUTE.test(String(route)))).toEqual([]);
}

function routesWithSnapshot(extra: Parameters<typeof routingApiRequest>[0] = []): Parameters<typeof routingApiRequest>[0] {
  return [
    { method: "GET", path: SNAPSHOT_PATH, respond: () => okBody(structureSnapshotFixture()) },
    { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
    ...extra,
  ];
}

function renderPanel(shotId = "shot-001", props: { onApplied?: () => void; contextLabel?: string } = {}) {
  setOpenSummary(SUMMARY_FIXTURE);
  return render(<StructureEditPanel shotId={shotId} {...props} />);
}

/** 展开入口，等到快照读取完成（名称输入可用）。 */
async function expand(user: ReturnType<typeof userEvent.setup>): Promise<HTMLInputElement> {
  await user.click(screen.getByRole("button", { name: "展开调整结构" }));
  const nameInput = await screen.findByLabelText<HTMLInputElement>("名称");
  await waitFor(() => expect(nameInput).toBeEnabled());
  return nameInput;
}

async function previewRename(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const nameInput = await expand(user);
  await user.type(nameInput, "·修订");
  const previewButton = screen.getByRole("button", { name: "预览影响" });
  await waitFor(() => expect(previewButton).toBeEnabled());
  await user.click(previewButton);
  return screen.findByTestId("structure-preview");
}

/** 勾选「我已核对本次范围」并确认写入，返回逐项回执。 */
async function confirmAndWrite(user: ReturnType<typeof userEvent.setup>, preview: HTMLElement): Promise<HTMLElement> {
  const writeButton = within(preview).getByRole("button", { name: "确认写入" });
  expect(writeButton).toBeDisabled();
  await user.click(within(preview).getByRole("checkbox", { name: "确认范围" }));
  await waitFor(() => expect(writeButton).toBeEnabled());
  await user.click(writeButton);
  return screen.findByTestId("structure-receipt");
}

/** 回执主视图文本：排除「技术明细」，用于断言路径/JSON/内部标识没有漏到主界面。 */
function mainViewText(panel: HTMLElement): string {
  return Array.from(panel.children)
    .filter((child) => child.tagName !== "DETAILS")
    .map((child) => child.textContent ?? "")
    .join(" ");
}

/** 技术明细展开区：原始错误只允许出现在这里。 */
function technicalDetails(panel: HTMLElement): HTMLElement {
  const details = panel.querySelector("details");
  expect(details).not.toBeNull();
  return details as HTMLElement;
}

const LEAKED_PATH = "E:\\项目\\桌面智能体\\结构编辑\\" + RECEIPT_ID + ".json";
const LEAKED_FINGERPRINT = "d".repeat(64);
const LEAKED_JSON = JSON.stringify({ previewId: PREVIEW_ID, fingerprint: LEAKED_FINGERPRINT });
const RAW_RECEIPT_ERROR = "write-failed " + LEAKED_PATH + " " + LEAKED_JSON + " receiptId=" + RECEIPT_ID + " nodeId=" + SHOT_NODE_ID + " 文件校验不一致";
const RAW_FILE_REASON = "failed " + SHOT_REL + " " + LEAKED_PATH + " write-failed " + LEAKED_JSON;
const RAW_RESTORE_ERROR = "conflict " + LEAKED_PATH + " " + LEAKED_JSON + " receiptId=" + RECEIPT_ID + " 恢复前文件已被外部修改";
const RAW_RESTORE_FILE_REASON = "failed " + SHOT_REL + " write-failed " + LEAKED_JSON;

beforeEach(() => {
  resetUiState();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetUiState();
});

describe("V2′ 结构编辑 · 入口与当前对象", () => {
  it("折叠时先显示当前镜头入口，展开后才读取结构并绑定当前镜头", async () => {
    const user = userEvent.setup();
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<ApiRequestResult>((resolve) => {
      releaseSnapshot = () => resolve(okBody(structureSnapshotFixture()));
    });
    const api = routingApiRequest([
      { method: "GET", path: SNAPSHOT_PATH, respond: () => snapshotGate },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });
    renderPanel("shot-001");

    const entry = screen.getByTestId("structure-edit-entry");
    expect(entry).toHaveTextContent("调整结构");
    expect(entry).toHaveTextContent("开场推门");
    expect(screen.getByTestId("structure-edit-panel")).toHaveAttribute("data-open", "false");
    // 懒加载：收起时不读取结构快照与草稿。
    expect(api.calls("GET", SNAPSHOT_PATH)).toBe(0);
    expect(api.calls("GET", DRAFT_PATH)).toBe(0);

    await user.click(screen.getByRole("button", { name: "展开调整结构" }));
    expect(await screen.findByTestId("structure-edit-loading")).toHaveTextContent("加载中…");
    releaseSnapshot();

    expect(await screen.findByTestId("structure-edit-status")).toHaveTextContent("待预览");
    const nameInput = await screen.findByLabelText("名称");
    await waitFor(() => expect(nameInput).toHaveValue("镜头-001"));
    expect(screen.getByLabelText("对象")).toHaveValue(SHOT_NODE_ID);
    expect(api.calls("GET", SNAPSHOT_PATH)).toBe(1);
    expect(api.calls("GET", DRAFT_PATH)).toBe(1);
    noExternal(api);
  });

  it("切换镜头后表单对象跟随新镜头，不沿用上一镜", async () => {
    const api = routingApiRequest(routesWithSnapshot());
    installDesktopStub({ apiRequest: api });
    const view = renderPanel("shot-001");
    const nameInput = await expand(userEvent.setup());
    await waitFor(() => expect(nameInput).toHaveValue("镜头-001"));

    view.rerender(<StructureEditPanel shotId="shot-002" />);
    await waitFor(() => expect(screen.getByTestId("structure-edit-entry")).toHaveTextContent("热气特写"));
    await waitFor(() => expect(screen.getByLabelText("名称")).toHaveValue("镜头-002"));
    expect(screen.getByLabelText("对象")).toHaveValue(SHOT_TWO_NODE_ID);
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 预览影响", () => {
  it("预览显示加载态、影响与待重看、备份范围；未勾选不能写入", async () => {
    const user = userEvent.setup();
    const basePreview = structurePreviewFixture();
    const preview = structurePreviewFixture({
      impact: { ...basePreview.impact, needsRecheck: [{ nodeId: BOARD_ONE_ID, reason: "settings" }] },
    });
    let releasePreview!: () => void;
    const previewGate = new Promise<ApiRequestResult>((resolve) => {
      releasePreview = () => resolve(okBody(preview));
    });
    let previewBody: unknown;
    const api = routingApiRequest(routesWithSnapshot([
      {
        method: "POST",
        path: PREVIEW_PATH,
        respond: (_method, _path, body) => {
          previewBody = body;
          return previewGate;
        },
      },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const nameInput = await expand(user);
    await waitFor(() => expect(nameInput).toBeEnabled());
    await user.type(nameInput, "·新");

    await user.click(screen.getByRole("button", { name: "预览影响" }));
    const busyButton = await screen.findByRole("button", { name: "预览中…" });
    expect(busyButton).toBeDisabled();
    releasePreview();

    const previewPanel = await screen.findByTestId("structure-preview");
    expect(previewPanel).toHaveTextContent("影响预览");
    expect(previewPanel).toHaveTextContent("改 1 个文件 · 影响 1 项 · 待重看 1 项");
    expect(within(previewPanel).getByTestId("structure-preview-files")).toHaveTextContent("00_镜头-001.md");
    expect(within(previewPanel).getByTestId("structure-preview-files")).toHaveTextContent("将备份");
    expect(within(previewPanel).getByTestId("structure-preview-impact")).toHaveTextContent("开场推门·改名");
    expect(within(previewPanel).getByTestId("structure-preview-impact")).toHaveTextContent("镜头");
    expect(previewPanel).toHaveTextContent("另有 2 个下级节点受影响");
    expect(within(previewPanel).getByTestId("structure-preview-recheck")).toHaveTextContent("分镜-01");
    expect(within(previewPanel).getByTestId("structure-preview-recheck")).toHaveTextContent("继承设定变化");
    expect(within(previewPanel).getByTestId("structure-preview-backup")).toHaveTextContent("00_镜头-001.md");
    expect(within(previewPanel).getByTestId("structure-not-written")).toHaveTextContent("预览中，尚未写入");
    expect(screen.getByTestId("structure-edit-status")).toHaveTextContent("待确认");
    // 主视图不暴露指纹 / 预览编号 / 内部字段名。
    expect(previewPanel.textContent).not.toContain("fingerprint");
    expect(previewPanel.textContent).not.toContain("previewId");
    expect(previewPanel.textContent).not.toContain("d".repeat(64));

    const writeButton = within(previewPanel).getByRole("button", { name: "确认写入" });
    expect(writeButton).toBeDisabled();
    const confirmBox = within(previewPanel).getByRole("checkbox", { name: "确认范围" });
    expect(confirmBox).not.toBeChecked();
    await user.click(confirmBox);
    await waitFor(() => expect(writeButton).toBeEnabled());

    expect(previewBody).toMatchObject({ operations: [{ type: "rename", nodeId: SHOT_NODE_ID, name: "镜头-001·新" }] });
    noExternal(api);
  });

  it("删除分镜的预览展示删除清单、备份范围与不自动删除说明", async () => {
    const user = userEvent.setup();
    let previewBody: unknown;
    const api = routingApiRequest(routesWithSnapshot([
      {
        method: "POST",
        path: PREVIEW_PATH,
        respond: (_method, _path, body) => {
          previewBody = body;
          return okBody(structureDeletionPreviewFixture());
        },
      },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    await expand(user);

    await user.selectOptions(screen.getByLabelText("操作"), "delete");
    await waitFor(() => expect(screen.getByLabelText("对象")).toHaveValue(BOARD_ONE_ID));
    const previewButton = screen.getByRole("button", { name: "预览影响" });
    await waitFor(() => expect(previewButton).toBeEnabled());
    await user.click(previewButton);

    const previewPanel = await screen.findByTestId("structure-preview");
    const deletion = within(previewPanel).getByTestId("structure-preview-deletion");
    expect(deletion).toHaveTextContent("分镜-02");
    expect(deletion).toHaveTextContent("所列节点退出当前内容树；关联草稿与既有审核、素材保留为历史，不自动重绑或复审。");
    expect(within(previewPanel).getByTestId("structure-not-written")).toHaveTextContent("预览中，尚未写入");
    expect(within(previewPanel).getByTestId("structure-preview-recheck")).toHaveTextContent("对象已删除");
    expect(within(previewPanel).getByTestId("structure-preview-backup")).toHaveTextContent("02_分镜-02.md");
    expect(previewPanel).toHaveTextContent("仅删除（见下方清单）");
    expect(previewBody).toMatchObject({ operations: [{ type: "delete", nodeId: BOARD_ONE_ID }] });
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 逐项回执", () => {
  const CASES = [
    ["success", "已完成", "已写入", true],
    ["partial", "部分完成", "写入失败", true],
    ["conflict", "有冲突", "待写入", false],
    ["write-failed", "写入失败", "写入失败", true],
    ["self-check-failed", "自检未通过", "写入失败", true],
    ["backup-failed", "备份失败", "写入失败", false],
  ] as const;

  it.each(CASES)("回执 %s 按服务真实状态显示，恢复入口只在该状态可恢复时出现", async (status, label, fileLabel, hasRestore) => {
    const user = userEvent.setup();
    const receipt = structureReceiptFixture(status);
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(receipt) },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);

    expect(receiptPanel).toHaveTextContent(label);
    expect(receiptPanel).toHaveTextContent("写入结果");
    const files = within(receiptPanel).getAllByTestId("structure-receipt-file");
    expect(files.length).toBeGreaterThan(0);
    expect(receiptPanel).toHaveTextContent(fileLabel);
    if (status === "partial") {
      expect(receiptPanel).toHaveTextContent("共 3 项，已写入 1 项，未完成 2 项：写入失败 1 项 · 已跳过 1 项");
    }
    if (status === "conflict") {
      expect(receiptPanel).toHaveTextContent("有冲突 · 已写入 0 / 1 项");
    }
    if (status === "write-failed" || status === "self-check-failed" || status === "backup-failed") {
      expect(within(receiptPanel).getByRole("alert")).toHaveTextContent(status === "backup-failed" ? "备份校验失败。" : "写后文件校验不一致。");
    }
    if (hasRestore) {
      expect(within(receiptPanel).getByTestId("structure-restore")).toBeInTheDocument();
    } else {
      expect(within(receiptPanel).queryByTestId("structure-restore")).toBeNull();
    }
    noExternal(api);
  });

  it("写入成功后回执展示待重看与草稿失效提示，并刷新快照、通知宿主", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const receipt = structureReceiptFixture("success", {
      impact: {
        affectedNodes: [SHOT_NODE_ID, BOARD_ONE_ID],
        needsRecheck: [{ nodeId: BOARD_ONE_ID, reason: "settings" }],
        invalidatedDraftIds: ["draft-1"],
        shots: [],
      },
    });
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(receipt) },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel("shot-001", { onApplied });
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);

    expect(within(receiptPanel).getByTestId("structure-receipt-impact")).toHaveTextContent("涉及 2 个节点");
    expect(within(receiptPanel).getByTestId("structure-receipt-recheck")).toHaveTextContent("分镜-01");
    expect(within(receiptPanel).getByTestId("structure-receipt-recheck")).toHaveTextContent("继承设定变化");
    expect(receiptPanel).toHaveTextContent("1 份关联草稿已失效");
    expect(screen.getByTestId("structure-edit-status")).toHaveTextContent("已完成");
    // 写入后预览区不再说“尚未写入”，改为指向回执。
    expect(screen.queryByTestId("structure-not-written")).toBeNull();
    expect(within(screen.getByTestId("structure-preview")).getByText("已写入")).toBeInTheDocument();
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    await waitFor(() => expect(api.calls("GET", SNAPSHOT_PATH)).toBeGreaterThanOrEqual(2));
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 按备份恢复", () => {
  async function runSuccessThenRestore(restoreReceipt: unknown) {
    const user = userEvent.setup();
    let restoreBody: unknown;
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(structureReceiptFixture("success")) },
      {
        method: "POST",
        path: "/api/project/structure/edits/" + RECEIPT_ID + "/restore",
        respond: (_method, _path, body) => {
          restoreBody = body;
          return okBody(restoreReceipt);
        },
      },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);
    const restoreBlock = within(receiptPanel).getByTestId("structure-restore");
    const restoreButton = within(restoreBlock).getByRole("button", { name: "恢复备份" });
    expect(restoreButton).toBeDisabled();
    await user.click(within(restoreBlock).getByRole("checkbox", { name: "确认恢复" }));
    await waitFor(() => expect(restoreButton).toBeEnabled());
    await user.click(restoreButton);
    const restoreReceiptPanel = await screen.findByTestId("structure-restore-receipt");
    return { api, restoreReceiptPanel, restoreBody, restoreBlock };
  }

  it("恢复成功展示恢复回执与逐项结果，恢复入口随之收起", async () => {
    const { api, restoreReceiptPanel, restoreBody } = await runSuccessThenRestore(restoredReceiptFixture());
    expect(restoreReceiptPanel).toHaveTextContent("已按备份恢复");
    expect(restoreReceiptPanel).toHaveTextContent("已恢复 1 项");
    const restoreFiles = within(restoreReceiptPanel).getAllByTestId("structure-restore-file");
    expect(restoreFiles).toHaveLength(1);
    expect(restoreFiles[0]).toHaveTextContent("已恢复");
    expect(screen.queryByTestId("structure-restore")).toBeNull();
    expect(restoreBody).toMatchObject({ fingerprint: "d".repeat(64), confirmationScope: [SHOT_REL] });
    noExternal(api);
  });

  it("恢复冲突时保留可恢复入口并说明原因，可再次勾选重试", async () => {
    const { api, restoreReceiptPanel, restoreBlock } = await runSuccessThenRestore(restoreConflictReceiptFixture());
    expect(restoreReceiptPanel).toHaveTextContent("恢复冲突");
    expect(within(restoreReceiptPanel).getByRole("alert")).toHaveTextContent("恢复前文件已被外部修改");
    // 冲突后回执仍可恢复，但确认勾选被重置，必须重新核对范围。
    expect(restoreBlock).toBeInTheDocument();
    expect(within(restoreBlock).getByRole("checkbox", { name: "确认恢复" })).not.toBeChecked();
    expect(within(restoreBlock).getByRole("button", { name: "恢复备份" })).toBeDisabled();
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 草稿恢复与读取失败", () => {
  it("未确认草稿可恢复并重新预览，恢复不直接写入", async () => {
    const user = userEvent.setup();
    const draft = structureDraftFixture();
    let previewBody: unknown;
    const api = routingApiRequest([
      { method: "GET", path: SNAPSHOT_PATH, respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(draft) },
      {
        method: "POST",
        path: PREVIEW_PATH,
        respond: (_method, _path, body) => {
          previewBody = body;
          return okBody(structurePreviewFixture());
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "展开调整结构" }));

    const recovery = await screen.findByTestId("structure-draft-recovery");
    expect(recovery).toHaveTextContent("有未写入的草稿");
    expect(recovery).toHaveTextContent("1 项未写入，恢复后需重新预览");
    await user.click(within(recovery).getByRole("button", { name: "恢复草稿" }));

    const previewPanel = await screen.findByTestId("structure-preview");
    expect(previewPanel).toBeInTheDocument();
    expect(previewBody).toMatchObject({ operations: draft.operations });
    expect(screen.queryByTestId("structure-draft-recovery")).toBeNull();
    expect(screen.getByRole("button", { name: "确认写入" })).toBeDisabled();
    // 恢复只重新预览：没有任何 apply 请求。
    expect(api.mock.calls.filter(([, route]) => String(route).endsWith("/apply"))).toEqual([]);
    noExternal(api);
  });

  it("结构读取失败时给出中文原因与重新读取，绝对路径不进入主视图", async () => {
    const user = userEvent.setup();
    let structureCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: SNAPSHOT_PATH,
        respond: () => {
          structureCalls += 1;
          if (structureCalls === 1) {
            return errorBody("structure-read-failed", "读取结构失败：E:\\项目\\桌面智能体\\结构.json");
          }
          return okBody(structureSnapshotFixture());
        },
      },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "展开调整结构" }));

    const loadError = await screen.findByTestId("structure-edit-load-error");
    expect(loadError).toHaveTextContent("结构读取失败");
    expect(loadError).toHaveTextContent("结构.json");
    expect(loadError.textContent).not.toContain("E:\\项目");
    expect(screen.queryByTestId("structure-composer")).toBeNull();

    await user.click(within(loadError).getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("structure-composer")).toBeInTheDocument();
    expect(api.calls("GET", SNAPSHOT_PATH)).toBe(2);
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 主视图错误文本边界", () => {
  it("回执错误与逐项写入原因只在技术明细保留原始路径、JSON 与内部标识", async () => {
    const user = userEvent.setup();
    const receipt = structureReceiptFixture("write-failed", {
      error: RAW_RECEIPT_ERROR,
      files: [{
        relPath: SHOT_REL,
        action: "update",
        beforeSha256: "a".repeat(64),
        afterSha256: "b".repeat(64),
        status: "failed",
        reason: RAW_FILE_REASON,
      }],
    });
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(receipt) },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);

    const main = mainViewText(receiptPanel);
    expect(main).toContain("写入失败，未修改原文件");
    expect(main).toContain("写入失败，见技术明细");
    for (const leaked of [SHOT_REL, "内容/", "E:\\项目", "结构编辑", ".json", RECEIPT_ID, PREVIEW_ID, LEAKED_FINGERPRINT, "write-failed", "previewId", "nodeId", "receiptId"]) {
      expect(main).not.toContain(leaked);
    }
    expect(main).not.toContain("{");
    expect(main).not.toContain("}");

    const fileRow = within(receiptPanel).getByTestId("structure-receipt-file");
    expect(fileRow).toHaveTextContent("00_镜头-001.md");
    expect(fileRow).toHaveTextContent("写入失败");
    expect(fileRow).toHaveTextContent("写入失败，见技术明细");
    expect(fileRow.textContent).not.toContain("结构编辑");
    expect(fileRow.textContent).not.toContain(".json");

    const details = technicalDetails(receiptPanel);
    expect(details.textContent).toContain(RAW_RECEIPT_ERROR);
    expect(details.textContent).toContain(RAW_FILE_REASON);
    noExternal(api);
  });

  it("恢复错误与逐项恢复失败原因也只进技术明细，恢复状态语义保持中文", async () => {
    const user = userEvent.setup();
    const restoreReceipt = structureReceiptFixture("success", {
      restore: {
        at: "2026-10-28T09:10:00.000Z",
        status: "conflict",
        files: [{ relPath: SHOT_REL, status: "failed", reason: RAW_RESTORE_FILE_REASON }],
        error: RAW_RESTORE_ERROR,
      },
    });
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(structureReceiptFixture("success")) },
      { method: "POST", path: "/api/project/structure/edits/" + RECEIPT_ID + "/restore", respond: () => okBody(restoreReceipt) },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);
    const restoreBlock = within(receiptPanel).getByTestId("structure-restore");
    const restoreButton = within(restoreBlock).getByRole("button", { name: "恢复备份" });
    await user.click(within(restoreBlock).getByRole("checkbox", { name: "确认恢复" }));
    await waitFor(() => expect(restoreButton).toBeEnabled());
    await user.click(restoreButton);

    const restorePanel = await screen.findByTestId("structure-restore-receipt");
    expect(restorePanel).toHaveTextContent("恢复冲突");
    expect(restorePanel).toHaveTextContent("恢复前文件已被外部修改");
    const restoreMain = restorePanel.textContent ?? "";
    for (const leaked of [SHOT_REL, "内容/", "E:\\项目", "结构编辑", ".json", RECEIPT_ID, PREVIEW_ID, LEAKED_FINGERPRINT, "conflict", "write-failed", "previewId", "receiptId"]) {
      expect(restoreMain).not.toContain(leaked);
    }
    expect(restoreMain).not.toContain("{");
    expect(restoreMain).not.toContain("}");
    const restoreFileRow = within(restorePanel).getByTestId("structure-restore-file");
    expect(restoreFileRow).toHaveTextContent("00_镜头-001.md");
    expect(restoreFileRow).toHaveTextContent("恢复失败");
    expect(restoreFileRow).toHaveTextContent("恢复失败，见技术明细");
    expect(restoreFileRow.textContent).not.toContain("结构编辑");
    expect(restoreFileRow.textContent).not.toContain(".json");

    const details = technicalDetails(receiptPanel);
    expect(details.textContent).toContain(RAW_RESTORE_ERROR);
    expect(details.textContent).toContain(RAW_RESTORE_FILE_REASON);
    noExternal(api);
  });
});

describe("V2′ 结构编辑 · 窄窗口与样式", () => {
  it("窄窗口下入口、预览与确认写入仍可操作，样式包含窄窗断点", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 650px"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    const user = userEvent.setup();
    const api = routingApiRequest(routesWithSnapshot([
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: PREVIEW_PATH + "/" + PREVIEW_ID + "/apply", respond: () => okBody(structureReceiptFixture("success")) },
    ]));
    installDesktopStub({ apiRequest: api });
    renderPanel();
    const previewPanel = await previewRename(user);
    const receiptPanel = await confirmAndWrite(user, previewPanel);
    expect(receiptPanel).toHaveTextContent("已完成");

    const entryCss = readFileSync(path.resolve(process.cwd(), "src/ui/app.css"), "utf8");
    expect(entryCss).toContain("views-shared.css");
    const css = readFileSync(path.resolve(process.cwd(), "src/ui/design/v5/views-shared.css"), "utf8");
    expect(css).toContain(".structure-edit");
    expect(css).toContain("@media (max-width: 1050px)");
    expect(css).toContain("@media (max-width: 650px)");
    noExternal(api);
  });
});