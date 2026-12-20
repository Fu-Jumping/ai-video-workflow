import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { previewStructureEdit } from "../src/service/project/structure-impact.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

async function setup(): Promise<HealthCheckFixture> {
  const fixture = await createHealthCheckFixture("v2-structure");
  fixtures.push(fixture);
  return fixture;
}

describe("V2′ 结构快照与影响", () => {
  it("只读投影四层结构，读取时不修改磁盘上的分镜文件", async () => {
    const fixture = await setup();
    const relPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const before = await readFile(path.join(fixture.projectRoot, relPath), "utf8");
    const beforeStat = await stat(path.join(fixture.projectRoot, relPath));
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    expect(snapshot.nodes.map((node) => node.kind)).toEqual(["scene", "group", "shot", "storyboard"]);
    expect(snapshot.nodes[3]).toMatchObject({ parentId: snapshot.nodes[2]?.id, relPath, position: 1, id: `storyboard-file:${relPath}` });
    expect(await readFile(path.join(fixture.projectRoot, relPath), "utf8")).toBe(before);
    expect((await stat(path.join(fixture.projectRoot, relPath))).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("纯改名和排序不冒充内容变化；删除先列清单不碰正式文件", async () => {
    const fixture = await setup();
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const shot = snapshot.nodes.find((node) => node.kind === "shot")!;
    const board = snapshot.nodes.find((node) => node.kind === "storyboard")!;
    const renamed = await previewStructureEdit(fixture.projectRoot, [{ type: "rename", nodeId: shot.id, name: "新版展示名" }]);
    expect(renamed.changes).toEqual(expect.arrayContaining([expect.objectContaining({ type: "rename", nodeId: shot.id })]));
    expect(renamed.impact.needsRecheck).toEqual([]);
    const sorted = await previewStructureEdit(fixture.projectRoot, [{ type: "reorder", parentId: shot.id, orderedIds: [board.id] }]);
    expect(sorted.impact.needsRecheck).toEqual([]);
    await expect(previewStructureEdit(fixture.projectRoot, [{ type: "delete", nodeId: board.id }])).rejects.toThrow("须保留 1—6 个分镜");
    expect((await readFile(path.join(fixture.projectRoot, board.relPath), "utf8"))).toContain("# 分镜-01");
  });

  it("继承设定和实际语境变化派生分镜重看，不在预览时写正式文件", async () => {
    const fixture = await setup();
    const before = await readStructureSnapshot(fixture.projectRoot);
    const shot = before.nodes.find((node) => node.kind === "shot")!;
    const board = before.nodes.find((node) => node.kind === "storyboard")!;
    const original = await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8");
    const settings = await previewStructureEdit(fixture.projectRoot, [{ type: "set-settings", nodeId: shot.id, refs: ["角色设定-A"] }]);
    expect(settings.impact.effectiveSettingDifferences).toContainEqual({ nodeId: board.id, before: [], after: ["角色设定-A"] });
    expect(settings.impact.needsRecheck).toContainEqual({ nodeId: board.id, reason: "settings" });
    const context = await previewStructureEdit(fixture.projectRoot, [{ type: "set-context", nodeId: shot.id, context: "场景由室内改为室外" }]);
    expect(context.impact.needsRecheck).toContainEqual({ nodeId: board.id, reason: "context" });
    expect(await readFile(path.join(fixture.projectRoot, shot.relPath), "utf8")).toBe(original);
  });

  it("分镜名称中的换行和标记不能绕过文件合同", async () => {
    const fixture = await setup();
    const snapshot = await readStructureSnapshot(fixture.projectRoot);
    const board = snapshot.nodes.find((node) => node.kind === "storyboard")!;
    const editor = (await import("../src/service/project/structure-editor.js")).createStructureEditor(fixture.projectRoot);
    await expect(editor.prepare([{ type: "rename", nodeId: board.id, name: "合法名称\n# 非法标题" }])).rejects.toThrow("只允许单行");
  });
});
