// @vitest-environment jsdom
// V2′ 结构编辑 · 真实服务集成（jsdom + 真实 timers）：
// 同进程起真实请求处理器（随机端口 + 令牌），用真实界面链路走完整流程：
// 展开入口（懒加载结构快照）→ 改名称 → 预览影响（只落交互草稿）→ 勾选确认 → 备份写入 → 逐项回执。
// 第二条用例验证未确认草稿能在重新渲染后恢复并重新预览，且恢复不写正式文件。
// 断言只看界面文案、真实文件内容与请求路径；不追具体耗时数值，不做任何外呼。
import "@testing-library/jest-dom/vitest";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server, type RequestListener } from "node:http";
import path from "node:path";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";

import { createRequestHandler, type AccessConfig } from "../../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../../src/service/project/session.js";
import { StructureEditPanel } from "../../src/ui/pages/workbench/structure-edit-panel.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "../helpers/project-fixture.js";

const TOKEN = "v2-ui-token";
const SHOT_ONE_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
const SHOT_TWO_REL = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";
/** 生成 / 对话 / 导出 / LibTV 一律不允许经渲染层发出。 */
const EXTERNAL_ROUTE = /^\/api\/(generate|chat|export|libtv)/u;
/** 结构编辑相关端点（懒加载断言用）。 */
const STRUCTURE_ROUTE = /^\/api\/project\/structure/u;

let fixture: HealthCheckFixture;
let server: Server;
let base = "";
/** 渲染层经桥发出的所有请求路径（令牌只在桥里附加，渲染层拿不到）。 */
let requests: string[] = [];

/** 桌面桥桩：apiRequest 直连真实服务的授权 fetch 代理。 */
function realFetchBridge(baseUrl: string): DesktopBridge {
  return {
    apiRequest: async (method: string, route: string, body?: unknown) => {
      requests.push(route);
      // 不传 signal：jsdom 的 AbortSignal 与 Node fetch（undici）不同 realm，会被拒；
      // 超时兜底交给用例级 timeout 与 waitFor 上限。
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = (await response.json()) as unknown;
      return { status: response.status, body: json };
    },
  } as unknown as DesktopBridge;
}

/**
 * 共享夹具默认只种镜头-001；这里补一个镜头-002 供「未确认草稿恢复」用例使用。
 * 只改这份测试自建的临时项目，不动共享夹具文件。
 */
async function seedSecondShot(projectRoot: string): Promise<void> {
  const firstDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  const secondDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
  await mkdir(secondDir, { recursive: true });
  const shotText = await readFile(path.join(firstDir, "00_镜头-001.md"), "utf8");
  await writeFile(path.join(secondDir, "00_镜头-002.md"), shotText.replace("镜头 001", "镜头 002"), "utf8");
  await writeFile(path.join(secondDir, "分镜-01.md"), await readFile(path.join(firstDir, "分镜-01.md"), "utf8"), "utf8");
  const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
  expect(assembled.ok).toBe(true);
}

beforeAll(async () => {
  fixture = await createHealthCheckFixture("v2-ui");
  await seedSecondShot(fixture.projectRoot);
  const session = createProjectSession();
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const config: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  server = createServer(createRequestHandler(config, session as ProjectSession) as RequestListener);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 60000);

afterAll(async () => {
  cleanup();
  await new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.closeAllConnections();
    server.close(() => resolve());
  });
  fixture?.cleanup();
});

beforeEach(() => {
  requests = [];
  window.desktop = realFetchBridge(base);
});

afterEach(() => {
  cleanup();
});

/** 展开面板并等到快照读取完成（名称输入可用即视为读取完成）。 */
async function expandPanel(user: ReturnType<typeof userEvent.setup>): Promise<HTMLInputElement> {
  await user.click(screen.getByRole("button", { name: "展开调整结构" }));
  const nameInput = await screen.findByLabelText<HTMLInputElement>("名称");
  await waitFor(() => expect(nameInput).toBeEnabled(), { timeout: 15000 });
  return nameInput;
}

describe("V2′ 结构编辑 · 真实服务集成", () => {
  it("改名全流程：懒加载 → 预览影响 → 勾选确认 → 备份写入回执，正式文件才改名", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const shotAbs = path.join(fixture.projectRoot, SHOT_ONE_REL);
    const newName = "界面确认的新镜头名";

    render(<StructureEditPanel shotId="shot-001" onApplied={onApplied} />);
    // 懒加载：展开前不请求结构端点。
    expect(requests.filter((route) => STRUCTURE_ROUTE.test(route))).toEqual([]);

    const nameInput = await expandPanel(user);
    await waitFor(() => expect(requests.some((route) => STRUCTURE_ROUTE.test(route))).toBe(true));
    await user.clear(nameInput);
    await user.type(nameInput, newName);

    const previewButton = screen.getByRole("button", { name: "预览影响" });
    await waitFor(() => expect(previewButton).toBeEnabled(), { timeout: 15000 });
    await user.click(previewButton);

    const preview = await screen.findByTestId("structure-preview", {}, { timeout: 15000 });
    expect(within(preview).getByText("无需重看")).toBeInTheDocument();
    expect(within(preview).getByTestId("structure-preview-files")).toBeInTheDocument();
    expect(within(preview).getByTestId("structure-preview-impact")).toBeInTheDocument();
    expect(within(preview).getByTestId("structure-preview-backup")).toBeInTheDocument();
    // 预览只产草稿，不写正式文件。
    expect(await readFile(shotAbs, "utf8")).not.toContain(newName);

    const writeButton = within(preview).getByRole("button", { name: "确认写入" });
    expect(writeButton).toBeDisabled();
    await user.click(within(preview).getByRole("checkbox", { name: "确认范围" }));
    await waitFor(() => expect(writeButton).toBeEnabled());
    await user.click(writeButton);

    const receipt = await screen.findByTestId("structure-receipt", {}, { timeout: 15000 });
    expect(receipt).toHaveTextContent("已完成");
    expect(receipt).toHaveTextContent("已写入");
    const receiptFiles = within(receipt).getAllByTestId("structure-receipt-file");
    expect(receiptFiles.length).toBeGreaterThan(0);
    for (const file of receiptFiles) expect(file).toHaveTextContent("已写入");

    expect(await readFile(shotAbs, "utf8")).toContain(newName);
    // 写入成功后界面先刷新快照再通知宿主，回调晚于回执出现。
    await waitFor(() => expect(onApplied).toHaveBeenCalled(), { timeout: 15000 });
    // 写入后确认区被回执说明替换：未写入提示不再出现。
    expect(screen.queryByTestId("structure-not-written")).toBeNull();
    expect(screen.queryByText("预览中，尚未写入")).toBeNull();
    // 全程只走本机回环，没有生成 / 对话 / 导出 / LibTV 外呼。
    expect(requests.filter((route) => EXTERNAL_ROUTE.test(route))).toEqual([]);
  }, 60000);

  it("未确认草稿在重新渲染后可恢复并重新预览，恢复不写正式文件", async () => {
    const user = userEvent.setup();
    const shotAbs = path.join(fixture.projectRoot, SHOT_TWO_REL);
    const draftName = "草稿里的新镜头名";

    const first = render(<StructureEditPanel shotId="shot-002" />);
    const nameInput = await expandPanel(user);
    await user.clear(nameInput);
    await user.type(nameInput, draftName);
    const previewButton = screen.getByRole("button", { name: "预览影响" });
    await waitFor(() => expect(previewButton).toBeEnabled(), { timeout: 15000 });
    await user.click(previewButton);
    await screen.findByTestId("structure-preview", {}, { timeout: 15000 });
    expect(await readFile(shotAbs, "utf8")).not.toContain(draftName);
    // 不勾选、不写入，直接卸载：草稿由服务端留在项目里。
    first.unmount();

    render(<StructureEditPanel shotId="shot-002" />);
    await user.click(screen.getByRole("button", { name: "展开调整结构" }));
    const recovery = await screen.findByTestId("structure-draft-recovery", {}, { timeout: 15000 });
    expect(recovery).toHaveTextContent("有未写入的草稿");
    await user.click(within(recovery).getByRole("button", { name: "恢复草稿" }));

    const preview = await screen.findByTestId("structure-preview", {}, { timeout: 15000 });
    expect(within(preview).getByText("无需重看")).toBeInTheDocument();
    // 恢复只重新预览一次，正式文件仍不带草稿里的新名。
    expect(await readFile(shotAbs, "utf8")).not.toContain(draftName);
  }, 60000);
});
