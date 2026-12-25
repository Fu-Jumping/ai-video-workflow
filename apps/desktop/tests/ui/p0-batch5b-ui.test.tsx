// @vitest-environment jsdom
// Batch 5b UI 回归：Step 7 发布工作台合并服务端运行期凭据扫描告警并保持脱敏回显。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import type { PublishLeakHit } from "../../src/service/publish/leak-scan.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { installDesktopStub, okBody, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function metricsOf(bundle: ReturnType<typeof createEmptyPublishBundle>) {
  return {
    douyin: evaluatePlatformMetrics("douyin", bundle.platforms.douyin),
    kuaishou: evaluatePlatformMetrics("kuaishou", bundle.platforms.kuaishou),
    channels: evaluatePlatformMetrics("channels", bundle.platforms.channels),
    xiaohongshu: evaluatePlatformMetrics("xiaohongshu", bundle.platforms.xiaohongshu),
    bilibili: evaluatePlatformMetrics("bilibili", bundle.platforms.bilibili),
    youtube: evaluatePlatformMetrics("youtube", bundle.platforms.youtube),
  };
}

describe("Batch 5b UI · U-013 发布工作台合并服务端运行期密钥告警与脱敏展示", () => {
  it("展示服务端返回的脱敏运行期密钥命中并支持一键清理后消除横幅", async () => {
    const initial = createEmptyPublishBundle();
    initial.platforms.douyin.title = "正常标题";
    initial.platforms.douyin.body = "包含自定义运行期令牌";

    const maskedServerHit: PublishLeakHit = {
      id: "douyin-body-secret-1",
      platformId: "douyin",
      field: "body",
      token: "ut***9988",
      kind: "secret",
      message: "检测到敏感凭据或密钥「ut***9988」，严禁发布到对外文案。",
    };

    const cleanedBundle = structuredClone(initial);
    cleanedBundle.platforms.douyin.body = "已清理正文";

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/publish",
          respond: () => okBody({ bundle: initial, leaks: [maskedServerHit], metrics: metricsOf(initial) }),
        },
        {
          method: "POST",
          path: "/api/publish/clean-leaks",
          respond: () => okBody({ bundle: cleanedBundle, leaks: [], metrics: metricsOf(cleanedBundle) }),
        },
        {
          method: "PUT",
          path: "/api/publish",
          respond: (_m, _p, body) => {
            const next = body as typeof initial;
            return okBody({ bundle: next, leaks: [], metrics: metricsOf(next) });
          },
        },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const banner = await screen.findByTestId("publish-leak-banner");
    expect(banner).toHaveTextContent("检测到 1 处敏感信息或内部编号");
    expect(banner).toHaveTextContent("ut***9988");

    fireEvent.click(screen.getByTestId("publish-clean-leaks"));
    await waitFor(() => expect(screen.queryByTestId("publish-leak-banner")).not.toBeInTheDocument());
  });
});
