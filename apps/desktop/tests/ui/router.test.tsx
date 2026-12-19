// @vitest-environment jsdom
// 轮 B 界面测试 —— 哈希路由参数：workbench 页 shot 定位参数的解析与生成，open/overview 不消费参数。
// UI 打磨轮补测 —— overview 页 focus=tasks（任务中心聚焦入口）的解析与生成。
import "@testing-library/jest-dom/vitest";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { currentRoute, navigate, resolveRoute } from "../../src/ui/lib/router.js";

beforeEach(() => {
  window.location.hash = "";
});

afterEach(() => {
  window.location.hash = "";
});

describe("哈希路由参数", () => {
  it("resolveRoute：#/workbench?shot=x 解析页名与参数（URL 编码还原）", () => {
    window.location.hash = "#/workbench?shot=shot-001";
    expect(resolveRoute()).toEqual({ name: "workbench", params: { shot: "shot-001" } });
    window.location.hash = "#/workbench?shot=%E9%95%9C%E5%A4%B4-001";
    expect(resolveRoute()).toEqual({ name: "workbench", params: { shot: "镜头-001" } });
  });

  it("resolveRoute：无参数 / 未知参数 / 其他页均正常回退", () => {
    window.location.hash = "#/workbench";
    expect(resolveRoute()).toEqual({ name: "workbench", params: {} });
    window.location.hash = "#/workbench?foo=bar";
    expect(resolveRoute()).toEqual({ name: "workbench", params: {} });
    window.location.hash = "#/overview?shot=shot-001";
    expect(resolveRoute()).toEqual({ name: "overview", params: {} });
    window.location.hash = "#/nope";
    expect(resolveRoute().name).toBe("open");
    expect(currentRoute()).toBe("open");
  });

  it("navigate：workbench 带参生成编码查询串；不带参保持裸哈希", () => {
    navigate("workbench", { shot: "镜头-001" });
    expect(window.location.hash).toBe("#/workbench?shot=%E9%95%9C%E5%A4%B4-001");
    navigate("workbench");
    expect(window.location.hash).toBe("#/workbench");
    navigate("overview");
    expect(window.location.hash).toBe("#/overview");
  });
});

describe("哈希路由参数 · overview 聚焦（UI 打磨轮）", () => {
  it("resolveRoute：#/overview?focus=tasks 解析出聚焦参数", () => {
    window.location.hash = "#/overview?focus=tasks";
    expect(resolveRoute()).toEqual({ name: "overview", params: { focus: "tasks" } });
  });

  it("resolveRoute：未知聚焦值与 workbench 页的 focus 参数一律忽略", () => {
    window.location.hash = "#/overview?focus=other";
    expect(resolveRoute()).toEqual({ name: "overview", params: {} });
    window.location.hash = "#/workbench?focus=tasks";
    expect(resolveRoute()).toEqual({ name: "workbench", params: {} });
  });

  it("navigate：overview 带聚焦生成查询串；不带参保持裸哈希", () => {
    navigate("overview", { focus: "tasks" });
    expect(window.location.hash).toBe("#/overview?focus=tasks");
    navigate("overview");
    expect(window.location.hash).toBe("#/overview");
  });
});

describe("哈希路由参数 · review 审核屏（V1）", () => {
  it("resolveRoute：#/review?proposal=… 与 #/review?shot=… 解析页名与参数（URL 编码还原）", () => {
    window.location.hash = "#/review?proposal=prop-20261028-0001";
    expect(resolveRoute()).toEqual({ name: "review", params: { proposal: "prop-20261028-0001" } });
    window.location.hash = "#/review?shot=%E9%95%9C%E5%A4%B4-001";
    expect(resolveRoute()).toEqual({ name: "review", params: { shot: "镜头-001" } });
    window.location.hash = "#/review?proposal=prop-20261028-0001&shot=shot-002";
    expect(resolveRoute()).toEqual({ name: "review", params: { proposal: "prop-20261028-0001", shot: "shot-002" } });
  });

  it("resolveRoute：#/review 裸哈希与无关参数正常回退；其他页的 review 参数一律忽略", () => {
    window.location.hash = "#/review";
    expect(resolveRoute()).toEqual({ name: "review", params: {} });
    window.location.hash = "#/review?foo=bar";
    expect(resolveRoute()).toEqual({ name: "review", params: {} });
    window.location.hash = "#/workbench?proposal=prop-20261028-0001";
    expect(resolveRoute()).toEqual({ name: "workbench", params: {} });
  });

  it("navigate：review 带提案/镜头参数生成查询串；不带参保持裸哈希", () => {
    navigate("review", { proposal: "prop-20261028-0001" });
    expect(window.location.hash).toBe("#/review?proposal=prop-20261028-0001");
    navigate("review", { shot: "镜头-001" });
    expect(window.location.hash).toBe("#/review?shot=%E9%95%9C%E5%A4%B4-001");
    navigate("review");
    expect(window.location.hash).toBe("#/review");
  });
});

describe("哈希路由参数 · publish / production / project-config（UI-1A）", () => {
  it("resolveRoute / navigate：#/publish 可正确解析与跳转", () => {
    window.location.hash = "#/publish";
    expect(resolveRoute()).toEqual({ name: "publish", params: {} });
    navigate("publish");
    expect(window.location.hash).toBe("#/publish");
  });

  it("canonicalRoute：旧路由 delivery / sequence 统一规范化到 production 并保留 shot / view", async () => {
    const { canonicalRoute } = await import("../../src/ui/lib/router.js");
    window.location.hash = "#/delivery?view=delivery&shot=shot-001";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "production", params: { view: "delivery", shot: "shot-001" } });
    window.location.hash = "#/sequence?shot=shot-002";
    expect(canonicalRoute(resolveRoute())).toEqual({ name: "production", params: { shot: "shot-002" } });
  });

  it("resolveRoute / navigate：project-config 浮层路由支持可选 tab 参数", () => {
    window.location.hash = "#/project-config?tab=style";
    expect(resolveRoute()).toEqual({ name: "project-config", params: { tab: "style" } });
    window.location.hash = "#/project-config?tab=invalid";
    expect(resolveRoute()).toEqual({ name: "project-config", params: {} });
    navigate("project-config", { tab: "video" });
    expect(window.location.hash).toBe("#/project-config?tab=video");
    navigate("project-config");
    expect(window.location.hash).toBe("#/project-config");
  });
});
