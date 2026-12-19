// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createRequestHandler } from "../../src/service/main.js";
import { createProjectSession } from "../../src/service/project/session.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { resetHotExitForTests } from "../../src/ui/lib/hot-exit-stash.js";
import { sequenceFilePath, writeSequenceTable } from "../../src/service/project/sequence-store.js";
import { createE8Fixture } from "../helpers/e8-fixture.js";
import { installDesktopStub, resetUiState } from "./helpers.js";

it("真实本地链：热退出暂存恢复 → 直接保存正式版本 → 预演/绑定版本导出 → 外部并发冲突保护", async () => {
  const fixture = await createE8Fixture("vs-ui-local");
  const createLocalSession = () => createProjectSession({ env: {}, exportDraftGenerator: async () => ({ generated: false, degraded: true, reason: "本地降级模拟" }) });
  let session = createLocalSession();
  let server = createServer(createRequestHandler({ token: "vs-ui", allowedOrigins: [] }, session));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const localOrigins = new Set([base]);
  const originalFetch = globalThis.fetch;
  const guard = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) => {
    if (![...localOrigins].some((origin) => String(url).startsWith(`${origin}/`))) throw new Error("禁止外呼");
    return originalFetch(url, options);
  });
  const xhrSpy = vi.fn();
  const socketSpy = vi.fn();
  const eventsSpy = vi.fn();
  const openSpy = vi.fn();
  const originalWindowOpen = window.open;
  vi.stubGlobal("XMLHttpRequest", xhrSpy);
  vi.stubGlobal("WebSocket", socketSpy);
  vi.stubGlobal("EventSource", eventsSpy);
  window.open = openSpy as unknown as typeof window.open;
  const calls: Array<{ method: string; route: string; body: unknown }> = [];
  const request = async (method: string, route: string, body?: unknown) => {
    calls.push({ method, route, body });
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: "Bearer vs-ui", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    resetUiState();
    resetHotExitForTests();
    const opened = await request("POST", "/api/project/open", { path: fixture.projectRoot });
    setOpenSummary(opened.body.data);
    installDesktopStub({ apiRequest: vi.fn(request) });
    const first = render(<SequencePage loadDocuments={async () => ({ documents: [] })} />);
    await waitFor(() => expect(screen.queryByTestId("sequence-loading")).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId("step6-rough-cut-toggle"));
    await waitFor(() => expect(screen.getByTestId("step6-rough-cut-timeline")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("tree-add-shot-001"));
    const end = screen.getByTestId("segment-trim-end");
    fireEvent.change(end, { target: { value: "2" } });
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(existsSync(sequenceFilePath(fixture.projectRoot))).toBe(false);
    first.unmount();
    await session.tasks!.whenSettled();
    await session.close();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

    session = createLocalSession();
    server = createServer(createRequestHandler({ token: "vs-ui", allowedOrigins: [] }, session));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    localOrigins.add(base);
    await request("POST", "/api/project/open", { path: fixture.projectRoot });
    render(<SequencePage loadDocuments={async () => ({ documents: [] })} />);
    await waitFor(() => expect(screen.getByTestId("sequence-stash-restored")).toBeInTheDocument());
    expect(screen.getByTestId("segment-trim-end")).toHaveValue(2);
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    fireEvent.click(screen.getByTestId("sequence-save"));
    await waitFor(() => expect(screen.getByTestId("sequence-saved-notice")).toBeInTheDocument());
    expect(screen.getByTestId("route-cross-platform")).toBeChecked();
    expect(screen.getByTestId("route-ffmpeg-mp4")).toBeChecked();
    // 测试环境未随附 ffmpeg.exe，取消直出 MP4 后应立即允许导出跨平台交付包
    fireEvent.click(screen.getByTestId("route-ffmpeg-mp4"));
    await waitFor(() => expect(screen.getByTestId("export-trigger")).toBeEnabled());
    expect(existsSync(sequenceFilePath(fixture.projectRoot))).toBe(true);

    fireEvent.click(screen.getByTestId("export-trigger"));
    await waitFor(() => expect(calls.filter((call) => call.route === "/api/export")).toHaveLength(1));
    await session.tasks!.whenSettled();
    await waitFor(() => expect(screen.getByTestId("export-receipt")).toBeInTheDocument(), { timeout: 5000 });
    const exported = calls.filter((call) => call.route === "/api/export").at(-1)!;
    expect(exported.body).toMatchObject({ sequenceFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(screen.getByTestId("export-receipt-version")).toHaveTextContent((exported.body as { sequenceFingerprint: string }).sequenceFingerprint);
    const receipt = session.tasks!.listTasks().find((task) => task.type === "export" && task.state === "finished");
    expect(receipt?.result).toMatchObject({ ok: true, data: { sequenceFingerprint: (exported.body as { sequenceFingerprint: string }).sequenceFingerprint } });
    if (!receipt?.result?.ok) throw new Error("缺少本地导出回执");
    const snapshotFile = path.join((receipt.result.data as { exportDir: string }).exportDir, "顺序表快照.json");
    const snapshotBytes = readFileSync(snapshotFile, "utf8");
    expect(JSON.parse(snapshotBytes).sequenceFingerprint).toBe((exported.body as { sequenceFingerprint: string }).sequenceFingerprint);

    // 外部写入修改正式顺序表后，旧指纹保存必须被并发冲突拒绝且不覆盖外部内容。
    const external = await writeSequenceTable(fixture.projectRoot, { segments: [{ shotId: "shot-002", storyboardIds: [] }] });
    expect(external.ok).toBe(true);
    const formalBytes = readFileSync(sequenceFilePath(fixture.projectRoot), "utf8");
    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "4" } });
    fireEvent.click(screen.getByTestId("sequence-save"));
    await waitFor(() => expect(screen.getByTestId("sequence-save-error")).toBeInTheDocument());
    expect(readFileSync(sequenceFilePath(fixture.projectRoot), "utf8")).toBe(formalBytes);
    expect(readFileSync(snapshotFile, "utf8")).toBe(snapshotBytes);

    fireEvent.click(screen.getByTestId("sequence-discard"));
    fireEvent.click(screen.getByTestId("sequence-reload"));
    await waitFor(() => expect(screen.getByTestId("sequence-row")).toHaveAttribute("data-shot-id", "shot-002"));
    await waitFor(() => expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("已保存，可导出"));

    expect(guard.mock.calls.length).toBeGreaterThan(0);
    expect(guard.mock.calls.every(([url]) => [...localOrigins].some((origin) => String(url).startsWith(`${origin}/`)))).toBe(true);
    expect([...localOrigins].every((origin) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/u.test(origin))).toBe(true);
    expect(calls.some((call) => call.route === "/api/generate" || call.route === "/api/chat")).toBe(false);
    expect(screen.queryByTestId("delivery-release-materials")).not.toBeInTheDocument();
    expect(screen.getByTestId("sequence-goto-publish")).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("已发布");
    expect(document.body.textContent ?? "").not.toContain("发布通过");
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(socketSpy).not.toHaveBeenCalled();
    expect(eventsSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  } finally {
    cleanup();
    resetHotExitForTests();
    resetUiState();
    guard.mockRestore();
    window.open = originalWindowOpen;
    vi.unstubAllGlobals();
    await session.close();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    fixture.cleanup();
  }
});
