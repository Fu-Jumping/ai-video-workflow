// @vitest-environment jsdom
// 模块 2B 前端 UI 测试：
// 1. 跨文件独立勾选态（两份文件共享同名 fieldKey 时互不碰撞）；
// 2. 取消勾选至少 1 处且仍留至少 1 处时，主按钮切为「应用勾选（保留 X 处 / 撤回 Y 处）」并附带「全选」恢复按钮，点击调用 POST /api/review/external/partial；
// 3. 全部取消勾选时展示清晰引导提示，点击「全选」立即恢复整文件「保留」按钮；
// 4. 自动区块字段复选框禁用并标注「自动区只读」；
// 5. partialCapable === false 的文件隐藏复选框并显示柔和降级提示；
// 6. resolution === "partially-kept" 渲染「已局部保留（留 X / 撤 Y）」徽标；
// 7. 严守 external-checks-bar 按钮数（3）与零外呼红线。
import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ExternalReviewBatchView } from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const FILE_A = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
const FILE_B = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";
const FILE_BLOCKED = "04_关键帧生成/00_图片发片提示词总单.md";

function makePartialBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-2b-ui-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-21T10:00:00.000Z",
    title: "调整双镜参数与汇总单",
    summary: "修改两镜时长与顺序，并同步图片提示词总单",
    checks: {
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: [],
    },
    files: [
      {
        relPath: FILE_A,
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        partialCapable: true,
        editableFieldKeys: ["kv:观看顺序", "kv:目标时长"],
        autoBlockFieldKeys: ["section:完整视频提示词预览"],
        fieldDiffs: [
          { fieldKey: "kv:观看顺序", fieldLabel: "观看顺序", before: "1", after: "2" },
          { fieldKey: "kv:目标时长", fieldLabel: "目标时长", before: "10秒", after: "6秒" },
          { fieldKey: "section:完整视频提示词预览", fieldLabel: "完整视频提示词预览", before: "旧预览", after: "新预览" },
        ],
        lineDiffSummary: { added: 3, removed: 3 },
      },
      {
        relPath: FILE_B,
        changeType: "modified",
        baselineSha256: "c".repeat(64),
        currentSha256: "d".repeat(64),
        partialCapable: true,
        editableFieldKeys: ["kv:观看顺序", "kv:目标时长"],
        autoBlockFieldKeys: [],
        fieldDiffs: [
          { fieldKey: "kv:观看顺序", fieldLabel: "观看顺序", before: "2", after: "3" },
          { fieldKey: "kv:目标时长", fieldLabel: "目标时长", before: "10秒", after: "8秒" },
        ],
        lineDiffSummary: { added: 2, removed: 2 },
      },
      {
        relPath: FILE_BLOCKED,
        changeType: "modified",
        baselineSha256: "e".repeat(64),
        currentSha256: "f".repeat(64),
        partialCapable: false,
        partialBlockedReason: "整份自动生成的汇总总单不支持按字段局部保留，请直接整份保留或撤销。",
        editableFieldKeys: [],
        autoBlockFieldKeys: [],
        fieldDiffs: [
          { fieldKey: "kv:镜头1", fieldLabel: "镜头1", before: "旧词", after: "新词" },
          { fieldKey: "kv:镜头2", fieldLabel: "镜头2", before: "旧词2", after: "新词2" },
        ],
        lineDiffSummary: { added: 2, removed: 2 },
      },
    ],
    ...overrides,
  };
}

describe("模块 2B：ExternalReviewCard 字段级局部勾选与降级 UI", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    try {
      expectNoExternalCalls();
    } finally {
      cleanup();
      restoreZeroExternalProbe();
    }
  });

  it("跨文件独立维护勾选态、自动区只读禁用、切换主按钮调用 /partial、全部取消勾选引导与全选恢复", async () => {
    const user = userEvent.setup();
    const partialRequests: unknown[] = [];
    const updatedCalls: Array<{ action: string; info?: unknown }> = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/review/external/partial",
          respond: (_m, _p, body) => {
            partialRequests.push(body);
            return okBody({
              batchId: "batch-2b-ui-001",
              relPath: FILE_A,
              mode: "partially-kept",
              keptFieldKeys: ["kv:观看顺序"],
              revertedFieldKeys: ["kv:目标时长"],
              reassembled: true,
              updatedBatchIds: ["batch-2b-ui-001"],
              resolvedBatchIds: [],
            });
          },
        },
      ]),
    });

    render(
      <ExternalReviewCard
        batch={makePartialBatch()}
        onBatchUpdated={(action, info) => {
          updatedCalls.push({ action, info });
        }}
      />,
    );

    // 守住 external-checks-bar 按钮数 === 3
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(3);

    const fileCards = screen.getAllByTestId("external-review-file");
    expect(fileCards).toHaveLength(3);
    const cardA = fileCards[0]!;
    const cardB = fileCards[1]!;
    const cardBlocked = fileCards[2]!;

    // 1. 初始全选状态：两份可拆文件均保留原有「保留」「撤销」按钮
    expect(within(cardA).getByTestId(`external-file-keep-${FILE_A}`)).toBeInTheDocument();
    expect(within(cardB).getByTestId(`external-file-keep-${FILE_B}`)).toBeInTheDocument();

    // 不可局部合并的文件（总单）不显示复选框，并渲染柔和降级说明
    expect(within(cardBlocked).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(cardBlocked).getByTestId(`external-file-partial-blocked-${FILE_BLOCKED}`)).toHaveTextContent(
      "整份自动生成的汇总总单不支持按字段局部保留",
    );

    // 2. 文件 A 的自动区复选框禁用并标注「自动区只读」
    const autoCheckboxA = within(cardA).getByRole("checkbox", { name: /完整视频提示词预览.*自动区只读/u });
    expect(autoCheckboxA).toBeDisabled();
    expect(within(cardA).getByTestId("field-autoblock-tag-section:完整视频提示词预览")).toHaveTextContent("自动区只读");

    // 3. 在文件 A 取消勾选同名字段「目标时长」（kv:目标时长），验证文件 B 的「目标时长」保持勾选（零跨文件碰撞）
    const durationCheckA = within(cardA).getByRole("checkbox", { name: /目标时长/u });
    const durationCheckB = within(cardB).getByRole("checkbox", { name: /目标时长/u });
    expect(durationCheckA).toBeChecked();
    expect(durationCheckB).toBeChecked();

    await user.click(durationCheckA);
    expect(durationCheckA).not.toBeChecked();
    expect(durationCheckB).toBeChecked();

    // 文件 A 切换到高亮主按钮「应用勾选（保留 1 处 / 撤回 1 处）」+「全选」；文件 B 仍保持「保留」
    const partialBtnA = within(cardA).getByTestId(`external-file-partial-apply-${FILE_A}`);
    expect(partialBtnA).toHaveTextContent("应用勾选（保留 1 处 / 撤回 1 处）");
    expect(within(cardA).getByTestId(`external-file-select-all-${FILE_A}`)).toBeInTheDocument();
    expect(within(cardA).queryByTestId(`external-file-keep-${FILE_A}`)).not.toBeInTheDocument();
    expect(within(cardB).getByTestId(`external-file-keep-${FILE_B}`)).toBeInTheDocument();

    // 4. 在文件 A 再取消勾选「观看顺序」-> 全部取消勾选：显示引导提示，点「全选」后恢复「保留」
    const orderCheckA = within(cardA).getByRole("checkbox", { name: /观看顺序/u });
    await user.click(orderCheckA);
    expect(within(cardA).getByTestId(`external-file-all-unchecked-hint-${FILE_A}`)).toHaveTextContent(
      "已取消全部勾选",
    );
    expect(within(cardA).queryByTestId(`external-file-partial-apply-${FILE_A}`)).not.toBeInTheDocument();

    await user.click(within(cardA).getByTestId(`external-file-select-all-${FILE_A}`));
    expect(orderCheckA).toBeChecked();
    expect(durationCheckA).toBeChecked();
    expect(within(cardA).getByTestId(`external-file-keep-${FILE_A}`)).toBeInTheDocument();

    // 5. 再次取消勾选文件 A 的「目标时长」并点击「应用勾选」 -> 调用 POST /api/review/external/partial
    await user.click(durationCheckA);
    await user.click(within(cardA).getByTestId(`external-file-partial-apply-${FILE_A}`));

    await waitFor(() => expect(partialRequests).toHaveLength(1));
    expect(partialRequests[0]).toEqual({
      batchId: "batch-2b-ui-001",
      relPath: FILE_A,
      keepFieldKeys: ["kv:观看顺序"],
      revertFieldKeys: ["kv:目标时长"],
      expectedBaselineSha256: "a".repeat(64),
      expectedDiskSha256: "b".repeat(64),
    });
    expect(updatedCalls).toEqual([
      {
        action: "partially-kept",
        info: { batchId: "batch-2b-ui-001", batchResolved: false },
      },
    ]);
    expect(screen.getByTestId("external-review-op-notice")).toHaveTextContent("已局部保留（留 1 / 撤 1）");
  });

  it("已处理文件中的 resolution === 'partially-kept' 展示「已局部保留（留 X / 撤 Y）」徽标且不渲染复选框", () => {
    installDesktopStub({ apiRequest: routingApiRequest([]) });
    const resolvedBatch = makePartialBatch({
      status: "resolved",
      files: [
        {
          relPath: FILE_A,
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          resolution: "partially-kept",
          partialDetail: {
            keptFieldKeys: ["kv:观看顺序", "kv:镜头前段"],
            revertedFieldKeys: ["kv:目标时长"],
          },
          fieldDiffs: [
            { fieldKey: "kv:观看顺序", fieldLabel: "观看顺序", before: "1", after: "2" },
            { fieldKey: "kv:目标时长", fieldLabel: "目标时长", before: "10秒", after: "6秒" },
          ],
          lineDiffSummary: { added: 2, removed: 2 },
        },
      ],
    });

    render(<ExternalReviewCard batch={resolvedBatch} readOnly={true} />);
    expect(screen.getByTestId(`external-file-partial-badge-${FILE_A}`)).toHaveTextContent("已局部保留（留 2 / 撤 1）");
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });
});
