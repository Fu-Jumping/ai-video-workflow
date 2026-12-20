// @vitest-environment jsdom
// UI-1A 导航契约：50px 左侧图标轨（工作流 + 4 项目入口 + 项目配置 + 主题切换 + 应用设置）与严格 7 步底栏。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ProjectNavigation, resetNavigationMemory } from "../../src/ui/components/project-navigation.js";
import { canonicalRoute, navigate, resolveRoute } from "../../src/ui/lib/router.js";
import { deriveShellStatus } from "../../src/ui/lib/shell-status.js";

afterEach(() => {
  cleanup();
  resetNavigationMemory();
  window.location.hash = "";
});

const projectEntries = () => within(screen.getByRole("navigation", { name: "项目导航" }));
const stepEntries = () => within(screen.getByRole("navigation", { name: "工作流步骤" }));

describe("App Shell · 左侧项目导航与底部 7 步工作流条", () => {
  it("侧栏置顶工作流，后接总览/审核/任务/素材库/项目配置与底部主题/设置；彻底移除旧交付重复入口与生产清单", () => {
    render(<ProjectNavigation current="overview" />);

    const sidebar = screen.getByRole("navigation", { name: "项目导航" });
    const sideLinks = projectEntries().getAllByRole("link");
    expect(sideLinks).toHaveLength(6);
    expect(sidebar.firstElementChild).toBe(sideLinks[0]);
    expect(sideLinks[0]).toHaveAttribute("aria-label", "工作流");
    expect(sidebar.children[1]).toHaveClass("app-sidebar__rule");
    expect(sideLinks.map((link) => link.getAttribute("href"))).toEqual([
      expect.stringMatching(/^#\/(planning|settings|storyboard|images|videos|production|publish)$/),
      "#/overview",
      "#/review",
      "#/generation",
      "#/library",
      "#/app-settings",
    ]);
    expect(sideLinks.map((link) => link.getAttribute("aria-label"))).toEqual([
      "工作流",
      "项目总览",
      "集中审核",
      "暗房选片",
      "素材库",
      "应用设置",
    ]);
    // 侧栏同时提供项目配置与主题切换两个按钮，彻底移除旧「成片预演与交付」「交付」侧栏链接
    expect(projectEntries().getByTestId("sidebar-project-config")).toHaveAttribute("aria-label", "项目配置");
    expect(projectEntries().getByTestId("sidebar-theme-toggle")).toHaveAttribute("aria-label", "切换深色与浅色主题");
    expect(projectEntries().queryByRole("link", { name: /成片预演与交付|^交付$/ })).toBeNull();

    // 侧栏纯图标：不渲染可见文字
    for (const link of sideLinks) {
      expect(link.querySelector(".app-sidebar__text")).toBeNull();
      expect(String(link.textContent ?? "").replace(/\s/g, "")).toBe("");
      expect(link.getAttribute("title")).toBe(link.getAttribute("aria-label"));
    }

    // 底部严格 7 步
    const bar = screen.getByRole("navigation", { name: "工作流步骤" });
    const stepLinks = stepEntries().getAllByRole("link");
    expect(stepLinks).toHaveLength(7);
    expect((bar.textContent ?? "").replace(/\s/g, "")).toBe("");
    expect(bar.querySelectorAll(".app-stepbar__node")).toHaveLength(7);
    expect(stepLinks.map((link) => link.getAttribute("href"))).toEqual([
      "#/planning",
      "#/settings",
      "#/storyboard",
      "#/images",
      "#/videos",
      "#/production",
      "#/publish",
    ]);
    expect(stepLinks.map((link) => link.getAttribute("aria-label"))).toEqual([
      "策划与剧本",
      "世界设定",
      "分镜与镜头",
      "关键帧生成",
      "视频生成",
      "成片制作与导出",
      "发布物料",
    ]);
    expect(screen.queryByRole("link", { name: /生产清单|工作台|配音与音乐|音频/ })).not.toBeInTheDocument();
  });

  it("底栏根据真实项目概览点亮完成态，且当前步骤高亮为 current", () => {
    const status = deriveShellStatus({
      overview: { projectName: "测试短片", logline: "", currentStep: "04_关键帧生成", shotCount: 3 },
      reviewQueue: { derivedAt: "2026-12-09T00:00:00Z", proposals: [], shots: [] },
      tasks: [],
      settings: null,
    });
    render(<ProjectNavigation current="images" status={status} />);
    const bar = screen.getByRole("navigation", { name: "工作流步骤" });
    const progress = [...bar.querySelectorAll<HTMLElement>(".app-stepbar__link")].map((link) => link.dataset.progress);
    expect(progress).toEqual(["done", "done", "done", "current", "idle", "idle", "idle"]);
  });

  it("侧栏底部应用设置入口：真链接指向 #/app-settings", () => {
    render(<ProjectNavigation current="overview" />);
    const sidebar = screen.getByRole("navigation", { name: "项目导航" });
    const gear = screen.getByTestId("sidebar-settings");
    expect(sidebar.lastElementChild?.contains(gear)).toBe(true);
    expect(gear.tagName).toBe("A");
    expect(gear).toHaveAttribute("aria-label", "应用设置");
    expect(gear).toHaveAttribute("href", "#/app-settings");
    fireEvent.click(gear);
    window.location.hash = gear.getAttribute("href") ?? "";
    expect(resolveRoute().name).toBe("app-settings");
  });

  it("未提供概览状态时七步保持 idle，不伪造进度", () => {
    render(<ProjectNavigation current="overview" />);
    const bar = screen.getByRole("navigation", { name: "工作流步骤" });
    expect([...bar.querySelectorAll<HTMLElement>(".app-stepbar__link")].map((link) => link.dataset.progress)).toEqual(
      Array(7).fill("idle"),
    );
  });

  it("当前页只有一个 aria-current=page，且指向当前路由", () => {
    const view = render(<ProjectNavigation current="images" />);
    const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("href", "#/images");
    expect(current[0]).toHaveAttribute("aria-label", "关键帧生成");

    view.rerender(<ProjectNavigation current="review" />);
    const next = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
    expect(next).toHaveLength(1);
    expect(next[0]).toHaveAttribute("href", "#/review");
  });

  it("进入任一步骤界面时「工作流」入口选中，且不与当前步骤的 page 态冲突", () => {
    render(<ProjectNavigation current="storyboard" />);
    const workflow = projectEntries().getByRole("link", { name: "工作流" });
    expect(workflow).toHaveAttribute("aria-current", "true");
    expect(workflow).toHaveAttribute("data-active", "true");
    expect(workflow).not.toHaveAttribute("aria-current", "page");
    expect(stepEntries().getByRole("link", { name: "分镜与镜头" })).toHaveAttribute("aria-current", "page");
  });

  it("旧工作台、顺序表、交付与任务聚焦链接统一规范化导向新路由并保留对象参数", () => {
    window.location.hash = "#/workbench?shot=shot-002";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "storyboard", params: { shot: "shot-002" } });
    window.location.hash = "#/sequence?shot=shot-001";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "production", params: { shot: "shot-001" } });
    window.location.hash = "#/delivery?view=delivery";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "production", params: { view: "delivery" } });
    window.location.hash = "#/overview?focus=tasks";
    expect(canonicalRoute(resolveRoute()).name).toBe("generation");
    navigate("images", { shot: "镜头-002", document: "内容/提示词.md" });
    expect(resolveRoute()).toEqual({ name: "images", params: { shot: "镜头-002", document: "内容/提示词.md" } });
  });

  it("切换当前页后导航高亮随之移动", () => {
    const view = render(<ProjectNavigation current="planning" />);
    fireEvent.click(projectEntries().getByRole("link", { name: "集中审核" }));
    view.rerender(<ProjectNavigation current="review" />);
    expect(projectEntries().getByRole("link", { name: "集中审核" })).toHaveAttribute("aria-current", "page");
    expect(projectEntries().getByRole("link", { name: "工作流" })).not.toHaveAttribute("data-active", "true");
  });
});
