import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { AVW_STRUCTURE_DRAFT_REL_PATH } from "../src/service/persist/avw-paths.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

async function setup(): Promise<HealthCheckFixture> {
  const fixture = await createHealthCheckFixture("v2-write");
  fixtures.push(fixture);
  return fixture;
}

describe("V2′ 结构确认写入", () => {
  it("预览只写独立草稿；确认后先备份、写入、自检并可重新读取回执", async () => {
    const fixture = await setup();
    const before = await readStructureSnapshot(fixture.projectRoot);
    const shot = before.nodes.find((node) => node.kind === "shot")!;
    const board = before.nodes.find((node) => node.kind === "storyboard")!;
    const oldBoard = await readFile(path.join(fixture.projectRoot, board.relPath), "utf8");
    const editor = createStructureEditor(fixture.projectRoot);
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "更新的镜头" }]);
    expect(await readFile(path.join(fixture.projectRoot, board.relPath), "utf8")).toBe(oldBoard);
    await access(path.join(fixture.projectRoot, AVW_STRUCTURE_DRAFT_REL_PATH));
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("success");
    expect(receipt.files.every((file) => file.status === "written")).toBe(true);
    expect(await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8")).toContain("更新的镜头");
    expect(await readFile(path.join(fixture.projectRoot, board.relPath), "utf8")).toMatch(/avw:desktop:structure-id=/u);
    expect((await readStructureSnapshot(fixture.projectRoot)).nodes.find((node) => node.kind === "storyboard")?.id).toMatch(/^storyboard:[0-9a-f-]{36}$/u);
    expect(await editor.receipt(receipt.id)).toEqual(receipt);
  });

  it("外部变化拒绝覆盖；失败回执可追溯且原文件保持外部字节", async () => {
    const fixture = await setup();
    const before = await readStructureSnapshot(fixture.projectRoot);
    const shot = before.nodes.find((node) => node.kind === "shot")!;
    const editor = createStructureEditor(fixture.projectRoot);
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "新名" }]);
    const absPath = path.join(fixture.projectRoot, shot.relPath);
    const external = `${await readFile(absPath, "utf8")}\n外部修改`;
    await writeFile(absPath, external);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("conflict");
    expect(await readFile(absPath, "utf8")).toBe(external);
    expect((await editor.receipt(receipt.id)).status).toBe("conflict");
  });

  it("备份失败不写正式文件；确认范围不一致直接拒绝", async () => {
    const fixture = await setup();
    const before = await readStructureSnapshot(fixture.projectRoot);
    const shot = before.nodes.find((node) => node.kind === "shot")!;
    const editor = createStructureEditor(fixture.projectRoot, { beforeBackup: async () => { throw new Error("模拟备份失败"); } });
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "新名" }]);
    const original = await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8");
    await expect(editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: [] })).rejects.toThrow("确认范围");
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("backup-failed");
    expect(await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8")).toBe(original);
  });

  it("跨镜头移动保留稳定身份与正文，只按目标镜头重排位置", async () => {
    const fixture = await setup();
    const first = path.join(fixture.projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
    const second = path.join(fixture.projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-002");
    await mkdir(second, { recursive: true });
    await writeFile(path.join(second, "00_镜头-002.md"), (await readFile(path.join(first, "00_镜头-001.md"), "utf8")).replace("镜头 001", "镜头 002"));
    await writeFile(path.join(second, "分镜-01.md"), await readFile(path.join(first, "分镜-01.md"), "utf8"));
    expect((await assembleContentTree(fixture.projectRoot, { skipBackup: true })).ok).toBe(true);
    const editor = createStructureEditor(fixture.projectRoot);
    const original = await readStructureSnapshot(fixture.projectRoot);
    const sourceShot = original.nodes.find((node) => node.kind === "shot" && node.relPath.includes("镜头-001/"))!;
    const targetShot = original.nodes.find((node) => node.kind === "shot" && node.relPath.includes("镜头-002/"))!;
    const content = (await readFile(path.join(first, "分镜-01.md"), "utf8")).replace("关键帧 01", "关键帧 02");
    const added = await editor.prepare([{ type: "add", kind: "storyboard", parentId: sourceShot.id, id: randomUUID(), name: "待移动分镜", content }]);
    const addReceipt = await editor.apply({ previewId: added.id, fingerprint: added.fingerprint, confirmationScope: added.confirmationScope });
    expect(addReceipt.status, addReceipt.error).toBe("success");
    const before = await readStructureSnapshot(fixture.projectRoot);
    const moved = before.nodes.find((node) => node.kind === "storyboard" && node.relPath.endsWith("镜头-001/分镜-02.md"))!;
    const oldText = await readFile(path.join(fixture.projectRoot, moved.relPath), "utf8");
    const preview = await editor.prepare([{ type: "move", nodeId: moved.id, targetParentId: targetShot.id, position: 2 }]);
    expect(preview.impact.needsRecheck).toContainEqual({ nodeId: moved.id, reason: "ownership" });
    expect(preview.impact.effectiveSettingDifferences).toEqual([]);
    expect(await readFile(path.join(fixture.projectRoot, moved.relPath), "utf8")).toBe(oldText);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    const after = await readStructureSnapshot(fixture.projectRoot);
    expect(after.nodes.find((node) => node.id === moved.id)).toMatchObject({ parentId: targetShot.id, position: 2 });
    const newText = await readFile(path.join(second, "分镜-02.md"), "utf8");
    expect(newText).toContain(`avw:desktop:structure-id=${moved.id.slice("storyboard:".length)}`);
    expect(newText).toContain("主角推开工作室的门");
    expect(newText).toContain("关键帧 02");
    expect((await assembleContentTree(fixture.projectRoot, { dryRun: true })).changes.every((change) => change.kind === "unchanged")).toBe(true);
  });

  it("恢复严格校验外部指纹、原确认范围和备份，成功后重读原始事实", async () => {
    const fixture = await setup();
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot = snapshot.nodes.find((node) => node.kind === "shot")!;
    const original = await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8");
    const editor = createStructureEditor(fixture.projectRoot);
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "可恢复的新名称" }]);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("success");
    await expect(editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: [] })).rejects.toThrow("确认范围");
    const target = path.join(fixture.projectRoot, shot.relPath);
    const external = `${await readFile(target, "utf8")}\n外部变动`;
    await writeFile(target, external);
    const conflicted = await editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope });
    expect(conflicted.restore?.status).toBe("conflict");
    expect(await readFile(target, "utf8")).toBe(external);
    await writeFile(target, external.slice(0, -"\n外部变动".length));
    const restored = await editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope });
    expect(restored.status, restored.restore?.error).toBe("rolled-back");
    expect(restored.restore?.files.some((file) => file.status === "restored")).toBe(true);
    expect(await readFile(target, "utf8")).toBe(original);
    expect((await readStructureSnapshot(fixture.projectRoot)).nodes.some((node) => node.id.startsWith("storyboard-file:"))).toBe(true);
    await expect(editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope })).rejects.toThrow("不能再次恢复");
  });

  it("第二项写入失败不伪称全有全无，逐项记载并可恢复已写入项", async () => {
    const fixture = await setup();
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot = snapshot.nodes.find((node) => node.kind === "shot")!;
    let writes = 0;
    const editor = createStructureEditor(fixture.projectRoot, { beforeWrite: async () => { if (++writes === 2) throw new Error("模拟第二项失败"); } });
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "部分成功" }]);
    expect(preview.confirmationScope.length).toBeGreaterThan(1);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("partial");
    expect(receipt.files.map((file) => file.status)).toEqual(expect.arrayContaining(["written", "failed"]));
    const restored = await editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope });
    expect(restored.status, restored.restore?.error).toBe("rolled-back");
  });

  it("有实际顺序差异的镜头重排更新观看顺序，但不派生 P4 重看", async () => {
    const fixture = await setup();
    const first = path.join(fixture.projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
    const second = path.join(fixture.projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-002");
    await mkdir(second, { recursive: true });
    await writeFile(path.join(second, "00_镜头-002.md"), (await readFile(path.join(first, "00_镜头-001.md"), "utf8")).replace("镜头 001", "镜头 002"));
    await writeFile(path.join(second, "分镜-01.md"), await readFile(path.join(first, "分镜-01.md"), "utf8"));
    expect((await assembleContentTree(fixture.projectRoot, { skipBackup: true })).ok).toBe(true);
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const group = snapshot.nodes.find((node) => node.kind === "group")!;
    const shots = snapshot.nodes.filter((node) => node.kind === "shot");
    const editor = createStructureEditor(fixture.projectRoot);
    const preview = await editor.prepare([{ type: "reorder", parentId: group.id, orderedIds: shots.map((node) => node.id).reverse() }]);
    expect(preview.impact.needsRecheck).toEqual([]);
    expect(preview.confirmationScope.some((relPath) => relPath.endsWith("00_镜头-002.md"))).toBe(true);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    const after = await readStructureSnapshot(fixture.projectRoot);
    expect(after.nodes.filter((node) => node.kind === "shot").map((node) => [node.id, node.position]).sort()).toEqual(
      [[shots[0]!.id, 2], [shots[1]!.id, 1]].sort());
  });

  it("分镜显式设定可写入及清除，自检重读与预览相符", async () => {
    const fixture = await setup();
    const editor = createStructureEditor(fixture.projectRoot);
    const board = (await readStructureSnapshot(fixture.projectRoot)).nodes.find((node) => node.kind === "storyboard")!;
    const first = await editor.prepare([{ type: "set-settings", nodeId: board.id, refs: ["人物-甲"] }]);
    const applied = await editor.apply({ previewId: first.id, fingerprint: first.fingerprint, confirmationScope: first.confirmationScope });
    expect(applied.status, applied.error).toBe("success");
    const updated = (await readStructureSnapshot(fixture.projectRoot)).nodes.find((node) => node.kind === "storyboard")!;
    expect(updated.settingRefs).toEqual(["人物-甲"]);
    const cleared = await editor.prepare([{ type: "set-settings", nodeId: updated.id, refs: [] }]);
    const receipt = await editor.apply({ previewId: cleared.id, fingerprint: cleared.fingerprint, confirmationScope: cleared.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    expect((await readStructureSnapshot(fixture.projectRoot)).nodes.find((node) => node.kind === "storyboard")?.settingRefs).toEqual([]);
  });

  it("同镜两分镜重排保持稳定身份及正文，位置编号重排触发待重看（U-062）", async () => {
    const fixture = await setup();
    const editor = createStructureEditor(fixture.projectRoot);
    const initial = await readStructureSnapshot(fixture.projectRoot);
    const first = initial.nodes.find((node) => node.kind === "storyboard")!;
    const source = (await readFile(path.join(fixture.projectRoot, first.relPath), "utf8")).replace("关键帧 01", "关键帧 02");
    const addition = await editor.prepare([{ type: "add", kind: "storyboard", parentId: first.parentId!, id: randomUUID(), name: "第二段", content: source }]);
    expect((await editor.apply({ previewId: addition.id, fingerprint: addition.fingerprint, confirmationScope: addition.confirmationScope })).status).toBe("success");
    const boards = (await readStructureSnapshot(fixture.projectRoot)).nodes.filter((node) => node.kind === "storyboard");
    const original = await readFile(path.join(fixture.projectRoot, boards[1]!.relPath), "utf8");
    const preview = await editor.prepare([{ type: "reorder", parentId: first.parentId!, orderedIds: [boards[1]!.id, boards[0]!.id] }]);
    expect(preview.impact.needsRecheck).toHaveLength(2);
    expect(preview.impact.needsRecheck).toEqual(
      expect.arrayContaining([
        { nodeId: boards[0]!.id, reason: "ownership" },
        { nodeId: boards[1]!.id, reason: "ownership" },
      ]),
    );
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status, receipt.error).toBe("success");
    const after = (await readStructureSnapshot(fixture.projectRoot)).nodes.filter((node) => node.kind === "storyboard");
    expect(after.find((node) => node.id === boards[1]!.id)?.position).toBe(1);
    expect(await readFile(path.join(fixture.projectRoot, after.find((node) => node.id === boards[1]!.id)!.relPath), "utf8")).toContain("主角推开工作室的门");
    expect(original).toContain(`avw:desktop:structure-id=${boards[1]!.id.slice("storyboard:".length)}`);
  });

  it("写后新增无效结构由自检报告，清理外部差异后可按备份恢复", async () => {
    const fixture = await setup();
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot = snapshot.nodes.find((node) => node.kind === "shot")!;
    const stray = path.join(path.dirname(path.join(fixture.projectRoot, shot.relPath)), "分镜-03.md");
    let introduced = false;
    const editor = createStructureEditor(fixture.projectRoot, { afterWrite: async () => {
      if (!introduced) { introduced = true; await writeFile(stray, "# 分镜-03\n"); }
    } });
    const preview = await editor.prepare([{ type: "rename", nodeId: shot.id, name: "写后异常" }]);
    const receipt = await editor.apply({ previewId: preview.id, fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope });
    expect(receipt.status).toBe("self-check-failed");
    expect(receipt.files.every((file) => file.status === "written")).toBe(true);
    await unlink(stray);
    const restored = await editor.restore({ receiptId: receipt.id, fingerprint: receipt.fingerprint, confirmationScope: receipt.confirmationScope });
    expect(restored.status, restored.restore?.error).toBe("rolled-back");
  });
});
