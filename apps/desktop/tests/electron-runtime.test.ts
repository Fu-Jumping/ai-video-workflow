import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearRuntimeIncident, createRuntimeLog, readRuntimeIncident, recordRuntimeIncident } from "../electron/runtime-log.js";
import { auditUnpackedRuntime } from "../electron/packaging-audit.js";
import { materialKind, prepareHumanMaterial } from "../electron/human-materials.js";

const roots: string[] = [];
async function temporary() { const directory = await mkdtemp(path.join(tmpdir(), "avw-electron-runtime-")); roots.push(directory); return directory; }
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

describe("Electron 文件日志和崩溃回执", () => {
  it("材料导航不接受任意地址，重建失败不打开旧材料，读取不造空事实", async () => {
    const directory = await temporary();
    expect(materialKind("avw-material://tasks")).toBe("tasks");
    for (const url of ["file:///C:/private", "avw-material://tasks?path=secret", "avw-material://tasks/../../", "https://remote"]) expect(materialKind(url)).toBeNull();
    const absent = await prepareHumanMaterial(directory, "tasks");
    expect(absent.target).toBeNull(); expect(absent.receipts[0]?.code).toBe("source-missing");
    expect(await readdir(directory)).toEqual([]);
    await mkdir(path.join(directory, ".cranefilm"));
    await writeFile(path.join(directory, ".cranefilm/tasks.jsonl"), "invalid");
    await writeFile(path.join(directory, ".cranefilm/tasks.md"), "旧材料");
    expect((await prepareHumanMaterial(directory, "tasks")).target).toBeNull();
    expect(await readFile(path.join(directory, ".cranefilm/tasks.md"), "utf8")).toBe("旧材料");
  });

  it("超大及循环诊断不会突破单文件上限或阻断业务", async () => {
    const directory = await temporary(); const log = createRuntimeLog(directory, { maxBytes: 500 });
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    log.write("error", "large", { detail: "中".repeat(10000), cycle });
    await log.flush();
    expect((await stat(path.join(directory, "application.jsonl"))).size).toBeLessThanOrEqual(500);
    expect(JSON.parse((await readFile(path.join(directory, "application.jsonl"), "utf8")).trim()).event).toBe("large");
  });
  it("脱敏凭据、路径和堆栈，限制大小并轮转", async () => {
    const directory = await temporary(); const log = createRuntimeLog(directory, { maxBytes: 500, backups: 2 });
    log.addSecret("opaque-token-value");
    log.write("info", "test", { authorization: "Bearer credential-value", note: "opaque-token-value C:\\Users\\person\\project.txt" });
    log.write("error", "failure", new Error("failed\n    at confidentialFunction (C:\\repo\\private.ts:1:2)"));
    await log.flush();
    let content = await readFile(path.join(directory, "application.jsonl"), "utf8");
    for (const secret of ["opaque-token-value", "credential-value", "person", "confidentialFunction", "private.ts"]) expect(content).not.toContain(secret);
    for (let index = 0; index < 9; index++) { log.write("info", "rotation", { index, detail: "x".repeat(100) }); await log.flush(); }
    const rotated = await readdir(directory);
    expect(rotated).toContain("application.jsonl.1");
    expect(rotated).toContain("application.jsonl.2");
    expect(await stat(path.join(directory, "application.jsonl")).then((file) => file.size)).toBeLessThanOrEqual(500);
    for (const name of rotated.filter((item) => item.startsWith("application.jsonl"))) {
      content += await readFile(path.join(directory, name), "utf8");
    }
    expect(content).not.toContain("opaque-token-value");
  });

  it("持久化可读的异常事实而不暴露原始堆栈，读取会规范化提示", async () => {
    const directory = await temporary(); const log = createRuntimeLog(directory);
    const receipt = await recordRuntimeIncident(log, "unhandled-rejection", new Error("secret failure\n    at internal (C:\\repo\\main.ts:2:3)"), true);
    expect(receipt.recoverable).toBe(true);
    expect(await readRuntimeIncident(directory)).toMatchObject({ kind: "unhandled-rejection", recoverable: true, message: expect.stringContaining("已有回执") });
    const raw = await readFile(path.join(directory, "last-incident.json"), "utf8");
    expect(raw).not.toContain("internal"); expect(raw).not.toContain("main.ts");
  });

  it("P-3 关闭旧异常提示时保留弹窗期间发生的新异常", async () => {
    const directory = await temporary();
    const log = createRuntimeLog(directory);
    await recordRuntimeIncident(log, "renderer-gone", new Error("上次异常"), true);
    const shown = (await readRuntimeIncident(directory))!;
    await Promise.all([
      recordRuntimeIncident(log, "service-exit", new Error("本次异常"), true),
      clearRuntimeIncident(directory, shown),
    ]);
    expect(await readRuntimeIncident(directory)).toMatchObject({ kind: "service-exit" });
  });

  it("日志路径不可写时发射和 flush 仍不阻断", async () => {
    const directory = await temporary(); const blocker = path.join(directory, "not-a-directory"); await writeFile(blocker, "x");
    const log = createRuntimeLog(path.join(blocker, "logs"));
    expect(() => log.write("error", "unavailable", new Error("log unavailable"))).not.toThrow();
    await expect(log.flush()).resolves.toBeUndefined();
  });

  it("审计免安装目录：保留服务入口并指出源码、测试和调试页", async () => {
    const directory = await temporary();
    await mkdir(path.join(directory, "out/main"), { recursive: true });
    await mkdir(path.join(directory, "out/renderer/renderer"), { recursive: true });
    await mkdir(path.join(directory, "tests"), { recursive: true });
    await writeFile(path.join(directory, "out/main/service-child.mjs"), "child");
    await writeFile(path.join(directory, "out/main/app.js.map"), "map");
    await writeFile(path.join(directory, "out/renderer/renderer/index.html"), "debug");
    await writeFile(path.join(directory, "tests/fixture.ts"), "test");
    const audit = await auditUnpackedRuntime(directory);
    expect(audit.bytes).toBeGreaterThan(0);
    expect(audit.problems.join(" ")).toMatch(/\.map|renderer|tests/u);
    expect(audit.problems).not.toContain("缺少服务子进程入口");
    await rm(path.join(directory, "out/renderer/renderer"), { recursive: true });
    await rm(path.join(directory, "tests"), { recursive: true });
    await rm(path.join(directory, "out/main/app.js.map"));
    await rm(path.join(directory, "out/main/service-child.mjs"));
    expect((await auditUnpackedRuntime(directory)).problems).toContain("缺少服务子进程入口");
  });
});
