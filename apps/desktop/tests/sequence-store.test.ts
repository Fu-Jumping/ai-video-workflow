// E8 顺序表存储层测试 —— 数据文件合同 + 整表写校验 + 选用版本联动 + 零写入纪律 + 不触 06_执行计划。
// 联动口径：素材记录实时派生三态（accepted / unreviewed / missing），与 CLI currentVideoForShot 同款判定。
// 夹具：系统临时目录经 CLI init 生成（两个镜头），素材写入走 CLI media-records 原语，不写 examples 与仓库路径。
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSequenceTableView,
  readSequenceTable,
  sequenceFilePath,
  sequencePutInputSchema,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import { createE8Fixture, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";
import { listDirectory } from "./helpers/project-fixture.js";

const fixtures: E8Fixture[] = [];

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`seq-store-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

afterAll(() => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

/** 经 schema 解析后的合法整表入参（顺序 = 数组位置）。 */
function tableInput(segments: unknown[]): { segments: unknown[] } {
  return { segments };
}

describe("顺序表存储：文件合同与零写入", () => {
  let projectRoot = "";

  beforeAll(async () => {
    projectRoot = await makeFixture("contract");
  }, 60000);

  it("未写入前：整表视图为空、文件不存在、.cranefilm/ 目录不产生（打开/读取零写入）", async () => {
    rmSync(path.join(projectRoot, ".cranefilm"), { recursive: true, force: true });
    const view = await buildSequenceTableView(projectRoot);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.fileExists).toBe(false);
    expect(view.view.segments).toEqual([]);
    expect(view.view.updatedAt).toBeNull();
    expect(existsSync(sequenceFilePath(projectRoot))).toBe(false);
    expect(existsSync(path.join(projectRoot, ".cranefilm"))).toBe(false);
  });

  it("整表写：落 .cranefilm/sequence.json，order 按数组位置 1..N，UTF-8、行尾 LF、以换行收尾", async () => {
    const written = await writeSequenceTable(projectRoot, sequencePutInputSchema.parse(tableInput([
      { shotId: "shot-002", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 3 },
      { shotId: "shot-001", storyboardIds: ["storyboard-01"] },
    ])));
    expect(written.ok).toBe(true);
    const filePath = sequenceFilePath(projectRoot);
    expect(existsSync(filePath)).toBe(true);
    const raw = readFileSync(filePath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.includes("\r")).toBe(false);
    const parsed = JSON.parse(raw) as { schemaVersion: number; usages: Array<{ order: number; shotId: string }> };
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.usages.map((usage) => [usage.order, usage.shotId])).toEqual([[1, "shot-002"], [2, "shot-001"]]);

    // 读取守卫：文件读得回。
    const read = await readSequenceTable(projectRoot);
    expect(read.status).toBe("ok");
    expect(read.table?.usages).toHaveLength(2);
  });

  it("文件被手改成坏 JSON：整表视图回结构化错误（不裸崩）", async () => {
    const filePath = sequenceFilePath(projectRoot);
    const original = readFileSync(filePath, "utf8");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(filePath, "{ 不是 JSON", "utf8");
    const view = await buildSequenceTableView(projectRoot);
    expect(view.ok).toBe(false);
    if (view.ok) return;
    expect(view.error.code).toBe("sequence-file-invalid");
    await writeFile(filePath, original, "utf8");
  });

  it("整表写语义校验：未知镜头 / 重复镜头 / 分镜不属于该镜头 / 裁切入点不早于出点，逐项结构化拒绝", async () => {
    const before = readFileSync(sequenceFilePath(projectRoot), "utf8");
    const cases: Array<{ body: unknown; code: string }> = [
      { body: tableInput([{ shotId: "shot-999", storyboardIds: [] }]), code: "sequence-unknown-shot" },
      { body: tableInput([
        { shotId: "shot-001", storyboardIds: [] },
        { shotId: "shot-001", storyboardIds: [] },
      ]), code: "sequence-duplicate-shot" },
      { body: tableInput([{ shotId: "shot-001", storyboardIds: ["storyboard-99"] }]), code: "sequence-unknown-storyboard" },
      { body: tableInput([{ shotId: "shot-001", storyboardIds: [], trimStartSeconds: 5, trimEndSeconds: 5 }]), code: "sequence-invalid-trim" },
    ];
    for (const item of cases) {
      const parsed = sequencePutInputSchema.safeParse(item.body);
      expect(parsed.success, JSON.stringify(item.body)).toBe(true);
      if (!parsed.success) continue;
      const outcome = await writeSequenceTable(projectRoot, parsed.data);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) continue;
      expect(outcome.error.code).toBe(item.code);
    }
    // 拒绝写不落盘：文件保持原样。
    expect(readFileSync(sequenceFilePath(projectRoot), "utf8")).toBe(before);
  });

  it("形状校验：多余键、负数裁切、非数组 segments 都过不了 schema", () => {
    expect(sequencePutInputSchema.safeParse({ segments: [{ shotId: "shot-001", storyboardIds: [], extra: 1 }] }).success).toBe(false);
    expect(sequencePutInputSchema.safeParse({ segments: [{ shotId: "shot-001", storyboardIds: [], trimStartSeconds: -1 }] }).success).toBe(false);
    expect(sequencePutInputSchema.safeParse({ segments: "nope" }).success).toBe(false);
    expect(sequencePutInputSchema.safeParse({ segments: [], other: true }).success).toBe(false);
  });
});

describe("顺序表联动：各片段当前选用文件信息（素材记录实时派生）", () => {
  let projectRoot = "";

  beforeAll(async () => {
    projectRoot = await makeFixture("linkage");
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse(tableInput([
      { shotId: "shot-001", storyboardIds: ["storyboard-01"] },
      { shotId: "shot-002", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 3 },
    ])));
  }, 60000);

  it("无素材记录：三态 missing，视图带回人读镜头键与分镜名", async () => {
    const view = await buildSequenceTableView(projectRoot);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.segments.map((segment) => segment.shotKey)).toEqual([
      "场-001/镜头组-001/镜头-001",
      "场-001/镜头组-001/镜头-002",
    ]);
    expect(view.view.segments.every((segment) => segment.storyboardNames)).toEqual(true);
    expect(view.view.segments[0]?.storyboardNames).toEqual(["分镜-01"]);
    for (const segment of view.view.segments) {
      expect(segment.selection.status).toBe("missing");
      expect(segment.selection.fileName).toBeNull();
    }
  });

  it("落 accepted 候选后：状态 accepted、文件可读、时长可探，裁切联动出有效时长", async () => {
    await writeVideoCandidate(projectRoot, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    await writeVideoCandidate(projectRoot, "镜头-002", { version: 1, seconds: 6, reviewStatus: "unreviewed" });
    const view = await buildSequenceTableView(projectRoot);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const first = view.view.segments[0]!;
    expect(first.selection.status).toBe("accepted");
    expect(first.selection.fileName).toBe("镜头-001_v001_c01.mp4");
    expect(first.selection.version).toBe(1);
    expect(first.selection.fileExists).toBe(true);
    expect(first.selection.durationSeconds).toBe(4);
    expect(first.selection.effectiveSeconds).toBe(4); // 不裁切 = 全长
    const second = view.view.segments[1]!;
    expect(second.selection.status).toBe("unreviewed"); // 未审试用（不改审核状态）
    expect(second.selection.effectiveSeconds).toBe(2); // 裁切 1–3 秒
    expect(second.trimStartSeconds).toBe(1);
    expect(second.trimEndSeconds).toBe(3);
  });

  it("当前选用换成新版本后：视图立刻跟随（不落盘、实时派生）", async () => {
    await writeVideoCandidate(projectRoot, "镜头-001", { version: 2, seconds: 5, reviewStatus: "accepted" });
    const view = await buildSequenceTableView(projectRoot);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.segments[0]?.selection.fileName).toBe("镜头-001_v002_c01.mp4");
    expect(view.view.segments[0]?.selection.durationSeconds).toBe(5);
    // 顺序表文件本身没变（选用不落盘）。
    const stored = await readSequenceTable(projectRoot);
    expect(stored.table?.usages[0]?.shotId).toBe("shot-001");
  });

  it("当前选用是已审拒绝版本：算缺素材（缺项如实标注）", async () => {
    const root = await makeFixture("rejected");
    await writeSequenceTable(root, sequencePutInputSchema.parse(tableInput([
      { shotId: "shot-001", storyboardIds: [] },
    ])));
    await writeVideoCandidate(root, "镜头-001", { version: 1, seconds: 3, reviewStatus: "rejected" });
    const view = await buildSequenceTableView(root);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.segments[0]?.selection.status).toBe("missing");
  });
});

describe("与 CLI 顺序表互不读写（拍板一）", () => {
  it("顺序表读写全程不产生也不改动 06_执行计划/ 下的任何文件", async () => {
    const projectRoot = await makeFixture("isolation");
    const planDir = path.join(projectRoot, "06_执行计划");
    const before = existsSync(planDir) ? listDirectory(planDir) : [];
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse(tableInput([
      { shotId: "shot-001", storyboardIds: ["storyboard-01"] },
      { shotId: "shot-002", storyboardIds: [], trimStartSeconds: 0.5, trimEndSeconds: 2 },
    ])));
    await writeVideoCandidate(projectRoot, "镜头-001", { version: 1, seconds: 4 });
    await buildSequenceTableView(projectRoot);
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse(tableInput([
      { shotId: "shot-002", storyboardIds: [] },
    ])));
    const after = existsSync(planDir) ? listDirectory(planDir) : [];
    expect(after).toEqual(before);
    expect(after.includes("00_粗剪顺序表.md")).toBe(false);
  });
});
