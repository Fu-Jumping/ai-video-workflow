// E8 导出任务测试（任务层直测）—— 素材包 + 剪映草稿全链可磁盘断言：
// 顺序快照 → 片段目录按成片顺序编号复制 → D-514 顶层清单逐项（片段/来源镜头分镜/文件版本/
// 对白字幕/裁切/缺项/检查状态）→ 顺序说明 → 剪映草稿（接缝注入假生成器，断言收到的计划含裁切与
// 目标起点）→ 任务记录 export 类型行序；三口径：导出快照独立（拍板二：导出后改顺序表/换选用，
// 已导出快照不变）、剪映不可用降级并回执明示、与 CLI 顺序表互不读写（不触 06_执行计划/）。
// 剪映真跑生成器只测降级前置（AVW_JIANYING_DIR 指向无效目录，绝探测本机真剪映）；
// 成功路径经假生成器测（真环境生成由主对话在真机另行验收）。
// 夹具：系统临时目录经 CLI init 生成（两个镜头 + 最小合法 mp4 素材），不写 examples 与仓库路径。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createTaskManager, type TaskManager } from "../src/service/tasks/manager.js";
import { readTaskRecords } from "../src/service/tasks/jsonl.js";
import type { TaskRecordLine, TaskView } from "../src/service/tasks/types.js";
import { buildSequenceTableView, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import {
  createE8Fixture,
  createFakeDraftGenerator,
  writeVideoCandidate,
  type E8Fixture,
  type FakeDraftGenerator,
} from "./helpers/e8-fixture.js";

const fixtures: E8Fixture[] = [];

async function makeFixture(name: string): Promise<string> {
  const fixture = await createE8Fixture(`export-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

afterAll(() => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFinished(manager: TaskManager, id: string): Promise<TaskView> {
  await waitFor(() => manager.getTask(id)?.state === "finished", `任务 ${id} 到终态`);
  return manager.getTask(id)!;
}

/** 06_执行计划/ 的文件清单快照（目录不存在记为 []）。 */
function planDirState(projectRoot: string): string[] {
  const dir = path.join(projectRoot, "06_执行计划");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** 找到项目 导出/ 下唯一（或最新）的素材包目录。 */
function singleExportDir(projectRoot: string): string {
  const root = path.join(projectRoot, "导出");
  const entries = readdirSync(root).filter((name) => name.startsWith("成片交付-")).sort();
  expect(entries.length).toBeGreaterThan(0);
  return path.join(root, entries.at(-1)!);
}

/** 两镜头标准铺场：001 accepted 4 秒；002 未审试用 6 秒；顺序 002(裁1–3) → 001(全长)。 */
async function seedStandardScene(projectRoot: string): Promise<void> {
  await writeVideoCandidate(projectRoot, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
  await writeVideoCandidate(projectRoot, "镜头-002", { version: 1, seconds: 6, reviewStatus: "unreviewed" });
  await writeSequenceTable(projectRoot, sequencePutInputSchema.parse({ segments: [
    { shotId: "shot-002", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 3 },
    { shotId: "shot-001", storyboardIds: ["storyboard-01"] },
  ] }));
}

async function triggerConfirmedExport(manager: TaskManager, projectRoot: string) {
  const sequence = await buildSequenceTableView(projectRoot);
  if (!sequence.ok) throw new Error(sequence.error.message);
  const sequenceFingerprint = sequence.view.sequenceFingerprint;
  expect(sequenceFingerprint).toMatch(/^[0-9a-f]{64}$/u);
  return manager.triggerExport({ sequenceFingerprint: sequenceFingerprint! });
}

/* ---------------- 导出全链 ---------------- */

describe("导出全链：顺序快照 → 素材包 → 剪映草稿 → 回执与行序", () => {
  let projectRoot = "";
  let manager: TaskManager;
  let fake: FakeDraftGenerator;
  let finished: TaskView;
  let exportDir: string;
  let planBefore: string[] = [];

  beforeAll(async () => {
    projectRoot = await makeFixture("full-chain");
    planBefore = planDirState(projectRoot);
    await seedStandardScene(projectRoot);
    fake = createFakeDraftGenerator();
    manager = await createTaskManager({ projectRoot, exportDraftGenerator: fake.generator });
    const submitted = await triggerConfirmedExport(manager, projectRoot);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) throw new Error("导出触发失败");
    expect(submitted.data.type).toBe("export");
    expect(submitted.data.stages.map((stage) => stage.name)).toEqual(["sequence-snapshot", "media-pack", "jianying-draft"]);
    finished = await waitFinished(manager, submitted.data.id);
    exportDir = singleExportDir(projectRoot);
  }, 60000);

  it("任务终态 ok：三阶段全 done，回执带产物路径与段落统计", () => {
    expect(finished.flags).toEqual([]);
    expect(finished.stages.map((stage) => stage.status)).toEqual(["done", "done", "done"]);
    expect(finished.result?.ok).toBe(true);
    const summary = (finished.result as { ok: true; data: Record<string, unknown> & {
      exportDir: string; manifestPath: string; instructionsPath: string;
      segments: { total: number; copied: number; missing: number; unreviewed: number };
      totalDurationSeconds: number;
      jianying: { generated: boolean };
    } }).data;
    expect(summary.exportDir).toBe(exportDir);
    expect(summary.manifestPath).toBe(path.join(exportDir, "00_素材包清单.md"));
    expect(summary.instructionsPath).toBe(path.join(exportDir, "01_粗剪顺序说明.md"));
    expect(summary.segments).toEqual({ total: 2, copied: 2, missing: 0, unreviewed: 1 });
    // 002 裁切后 2 秒 + 001 全长 4 秒。
    expect(summary.totalDurationSeconds).toBe(6);
    expect(summary.jianying.generated).toBe(true);
  });

  it("素材包磁盘断言：片段目录按成片顺序编号，选用文件按「那一刻」复制", () => {
    const first = path.join(exportDir, "01_镜头-002");
    const second = path.join(exportDir, "02_镜头-001");
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
    expect(existsSync(path.join(first, "镜头-002_v001_c01.mp4"))).toBe(true);
    expect(existsSync(path.join(second, "镜头-001_v001_c01.mp4"))).toBe(true);
    // 复制的是快照字节（与项目内选用文件一致）。
    expect(readFileSync(path.join(first, "镜头-002_v001_c01.mp4"))).toEqual(
      readFileSync(path.join(projectRoot, "outputs", "video", "镜头-002", "镜头-002_v001_c01.mp4")),
    );
  });

  it("D-514 清单逐项：片段/来源镜头分镜/文件版本/对白字幕/裁切/状态/检查状态，快照口径写明不追踪", () => {
    const manifest = readFileSync(path.join(exportDir, "00_素材包清单.md"), "utf8");
    expect(manifest).toContain("| 片段 | 来源镜头 | 分镜 | 文件版本 | 对白/字幕 | 裁切 | 时长与成片起止 | 状态 | 检查状态 |");
    expect(manifest).toContain("01_镜头-002/");
    expect(manifest).toContain("场-001/镜头组-001/镜头-002");
    expect(manifest).toContain("分镜-01");
    expect(manifest).toContain("镜头-002_v001_c01.mp4");
    expect(manifest).toContain("无记录");
    expect(manifest).toContain("1.0s–3.0s（源 6.0s）");
    expect(manifest).toContain("⚠️ 未审试用");
    expect(manifest).toContain("02_镜头-001/");
    expect(manifest).toContain("镜头-001_v001_c01.mp4");
    expect(manifest).toContain("不裁切");
    expect(manifest).toContain("✅ 已审可用");
    expect(manifest).toContain("不自动更新、也不标记过期");
  });

  it("顺序说明随包：正常路径标注草稿已生成并要求人工核对", () => {
    const instructions = readFileSync(path.join(exportDir, "01_粗剪顺序说明.md"), "utf8");
    expect(instructions).toContain("剪映草稿已由程序生成");
    expect(instructions).toContain("人工确认前产物按未验证对待");
    expect(instructions).toContain("01_镜头-002/");
  });

  it("剪映草稿计划断言：裁切后时长与源内入点、目标起点按顺序累计，skipped 如实带回", () => {
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.segments).toHaveLength(2);
    const [first, second] = request.segments;
    expect(first?.segment.row.shotKey).toBe("场-001/镜头组-001/镜头-002");
    expect(first?.segment.durationMicros).toBe(2_000_000); // 裁切 1–3 秒
    expect(first?.trimStartMicros).toBe(1_000_000);
    expect(first?.segment.targetStartMicros).toBe(0);
    expect(second?.segment.row.shotKey).toBe("场-001/镜头组-001/镜头-001");
    expect(second?.segment.durationMicros).toBe(4_000_000); // 全长
    expect(second?.trimStartMicros).toBe(0);
    expect(second?.segment.targetStartMicros).toBe(2_000_000); // 接在 002 之后
    expect(request.skipped).toEqual([]);
  });

  it("任务记录行序：首行 queued、中间 running、末行 finished；三阶段逐一点亮；类型 export", async () => {
    const { lines } = await readTaskRecords(projectRoot);
    const own: TaskRecordLine[] = lines.filter((line) => line.id === finished.id);
    expect(own.length).toBeGreaterThanOrEqual(5);
    expect(own.every((line) => line.type === "export")).toBe(true);
    expect(own[0]?.state).toBe("queued");
    expect(own[0]?.stages?.map((stage) => stage.status)).toEqual(["pending", "pending", "pending"]);
    expect(own.slice(1, -1).every((line) => line.state === "running")).toBe(true);
    expect(own.at(-1)?.state).toBe("finished");
    expect(own.at(-1)?.result?.ok).toBe(true);
    for (let index = 0; index < 3; index += 1) {
      expect(own.some((line) => line.stages?.[index]?.status === "running")).toBe(true);
    }
    expect(own.at(-1)?.stages?.map((stage) => stage.status)).toEqual(["done", "done", "done"]);
  });

  it("与 CLI 顺序表互不读写：全程不触 06_执行计划/（拍板一）", () => {
    expect(planDirState(projectRoot)).toEqual(planBefore);
    expect(planBefore.includes("00_粗剪顺序表.md")).toBe(false);
  });
});

/* ---------------- 快照独立（拍板二） ---------------- */

describe("导出快照独立：导出后改顺序表/换选用版本，已导出快照不变", () => {
  let projectRoot = "";
  let exportDir: string;
  let manifestBefore: string;
  let fileBefore: Buffer;

  beforeAll(async () => {
    projectRoot = await makeFixture("independence");
    await seedStandardScene(projectRoot);
    const fake = createFakeDraftGenerator();
    const manager = await createTaskManager({ projectRoot, exportDraftGenerator: fake.generator });
    const submitted = await triggerConfirmedExport(manager, projectRoot);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) throw new Error("导出触发失败");
    await waitFinished(manager, submitted.data.id);
    exportDir = singleExportDir(projectRoot);
    manifestBefore = readFileSync(path.join(exportDir, "00_素材包清单.md"), "utf8");
    fileBefore = readFileSync(path.join(exportDir, "02_镜头-001", "镜头-001_v001_c01.mp4"));

    // 导出后两路变化：① 选用版本换成 v002；② 顺序表整表重写（换序 + 改裁切）。
    await writeVideoCandidate(projectRoot, "镜头-001", { version: 2, seconds: 9, reviewStatus: "accepted" });
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse({ segments: [
      { shotId: "shot-001", storyboardIds: [], trimStartSeconds: 2, trimEndSeconds: 4 },
      { shotId: "shot-002", storyboardIds: [] },
    ] }));
  }, 60000);

  it("已导出清单与片段文件逐字节不变；旧选用文件仍留在包里", () => {
    expect(readFileSync(path.join(exportDir, "00_素材包清单.md"), "utf8")).toBe(manifestBefore);
    expect(readFileSync(path.join(exportDir, "02_镜头-001", "镜头-001_v001_c01.mp4"))).toEqual(fileBefore);
    expect(existsSync(path.join(exportDir, "02_镜头-001", "镜头-001_v002_c01.mp4"))).toBe(false);
  });

  it("再导出一次：新包按新顺序表与新选用出快照（各出各的，互不追踪）", async () => {
    const fake = createFakeDraftGenerator();
    const manager = await createTaskManager({ projectRoot, exportDraftGenerator: fake.generator });
    const submitted = await triggerConfirmedExport(manager, projectRoot);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    await waitFinished(manager, submitted.data.id);
    // 导出/ 下现在有两个包；最新的一个按新表（001 在前、裁 2–4 秒、文件版本 v002）。
    const root = path.join(projectRoot, "导出");
    const entries = readdirSync(root).filter((name) => name.startsWith("成片交付-")).sort();
    expect(entries.length).toBe(2);
    const latest = path.join(root, entries.at(-1)!);
    const manifest = readFileSync(path.join(latest, "00_素材包清单.md"), "utf8");
    expect(manifest.indexOf("01_镜头-001")).toBeGreaterThanOrEqual(0);
    expect(manifest).toContain("镜头-001_v002_c01.mp4");
    expect(manifest).toContain("2.0s–4.0s（源 9.0s）");
    // 旧包不受新导出影响。
    expect(readFileSync(path.join(exportDir, "00_素材包清单.md"), "utf8")).toBe(manifestBefore);
  });
});

/* ---------------- 降级路径 ---------------- */

describe("降级：剪映能力不可用 → 素材包 + 顺序说明，回执明示原因（不算失败）", () => {
  it("真跑生成器前置探测：AVW_JIANYING_DIR 指向无效目录，DLL 缺失原因如实带回", async () => {
    const projectRoot = await makeFixture("degraded-real");
    await seedStandardScene(projectRoot);
    const before = planDirState(projectRoot);
    vi.stubEnv("AVW_JIANYING_DIR", path.join(projectRoot, "不存在的剪映目录"));
    try {
      const manager = await createTaskManager({ projectRoot }); // 不注入 → 真跑生成器
      const submitted = await triggerConfirmedExport(manager, projectRoot);
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const finished = await waitFinished(manager, submitted.data.id);
      expect(finished.result?.ok).toBe(true);
      expect(finished.stages.map((stage) => stage.status)).toEqual(["done", "done", "done"]);
      const summary = (finished.result as { ok: true; data: {
        exportDir: string; jianying: { generated: boolean; degraded: boolean; reason: string };
      } }).data;
      expect(summary.jianying.generated).toBe(false);
      expect(summary.jianying.degraded).toBe(true);
      expect(summary.jianying.reason).toContain("videoeditor.dll");
      // 降级交付物：素材包 + 顺序说明（说明里明示降级与原因）。
      const instructions = readFileSync(path.join(summary.exportDir, "01_粗剪顺序说明.md"), "utf8");
      expect(instructions).toContain("剪映草稿未生成");
      expect(instructions).toContain("已降级");
      expect(instructions).toContain("videoeditor.dll");
      expect(existsSync(path.join(summary.exportDir, "00_素材包清单.md"))).toBe(true);
      expect(planDirState(projectRoot)).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60000);

  it("接缝降级剧本 + 缺素材镜头：占位目录与缺素材说明如实标注，skipped 带回原因", async () => {
    const projectRoot = await makeFixture("degraded-missing");
    // 只给 001 素材；002 缺素材占位；假生成器回降级。
    await writeVideoCandidate(projectRoot, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse({ segments: [
      { shotId: "shot-002", storyboardIds: [] },
      { shotId: "shot-001", storyboardIds: [] },
    ] }));
    const fake = createFakeDraftGenerator();
    fake.outcome = { degradedReason: "测试剧本：剪映运行中" };
    const manager = await createTaskManager({ projectRoot, exportDraftGenerator: fake.generator });
    const submitted = await triggerConfirmedExport(manager, projectRoot);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);
    expect(finished.result?.ok).toBe(true);
    const summary = (finished.result as { ok: true; data: {
      exportDir: string;
      segments: { total: number; copied: number; missing: number };
      jianying: { generated: boolean; reason: string };
    } }).data;
    expect(summary.segments).toEqual({ total: 2, copied: 1, missing: 1, unreviewed: 0 });
    expect(summary.jianying.generated).toBe(false);
    expect(summary.jianying.reason).toContain("测试剧本");
    // 缺素材段：占位目录 + 缺素材说明；可进草稿的段正常复制。
    expect(existsSync(path.join(summary.exportDir, "01_镜头-002_缺素材", "缺素材说明.md"))).toBe(true);
    expect(existsSync(path.join(summary.exportDir, "02_镜头-001", "镜头-001_v001_c01.mp4"))).toBe(true);
    // 草稿计划只收 001，skipped 带回 002 的原因。
    expect(fake.requests[0]?.segments).toHaveLength(1);
    expect(fake.requests[0]?.skipped[0]?.shotKey).toBe("场-001/镜头组-001/镜头-002");
    expect(fake.requests[0]?.skipped[0]?.reason).toContain("缺素材");
  }, 60000);
});

/* ---------------- 写队列串行与空表守卫 ---------------- */

describe("写队列串行与空表守卫", () => {
  it("导出执行中（假生成器挂起）：同队列的体检不越道，放行后依次完成", async () => {
    const projectRoot = await makeFixture("serial");
    await seedStandardScene(projectRoot);
    const fake = createFakeDraftGenerator();
    let holdRelease!: () => void;
    fake.hold = new Promise<void>((resolve) => {
      holdRelease = resolve;
    });
    let healthStarted = 0;
    const manager = await createTaskManager({
      projectRoot,
      exportDraftGenerator: fake.generator,
      runHealthCheckImpl: async () => {
        healthStarted += 1;
        return { ok: true, data: { note: "测试体检" } };
      },
    });
    const exportTask = await triggerConfirmedExport(manager, projectRoot);
    expect(exportTask.ok).toBe(true);
    const healthTask = await manager.triggerHealthCheck();
    expect(healthTask.ok).toBe(true);
    if (!exportTask.ok || !healthTask.ok) return;
    // 等导出进入草稿阶段（生成器已收到请求并挂起）；此刻体检不应已开始。
    await waitFor(() => fake.requests.length === 1, "进入剪映草稿阶段");
    expect(healthStarted).toBe(0);
    expect(manager.getTask(healthTask.data.id)!.state).not.toBe("running");
    holdRelease();
    await manager.whenSettled();
    expect(healthStarted).toBe(1);
    expect(manager.getTask(exportTask.data.id)!.state).toBe("finished");
    expect(manager.getTask(healthTask.data.id)!.state).toBe("finished");
  }, 60000);

  it("顺序表为空：结构化失败 export-empty-sequence，不建 导出/ 目录", async () => {
    const projectRoot = await makeFixture("empty");
    await writeSequenceTable(projectRoot, sequencePutInputSchema.parse({ segments: [] }));
    const fake = createFakeDraftGenerator();
    const manager = await createTaskManager({ projectRoot, exportDraftGenerator: fake.generator });
    const submitted = await triggerConfirmedExport(manager, projectRoot);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);
    expect(finished.result?.ok).toBe(false);
    const failure = (finished.result as { ok: false; error: { code: string; message: string } }).error;
    expect(failure.code).toBe("export-empty-sequence");
    expect(finished.stages.map((stage) => stage.status)).toEqual(["failed", "pending", "pending"]);
    expect(existsSync(path.join(projectRoot, "导出"))).toBe(false);
    expect(fake.requests).toHaveLength(0);
  }, 60000);
});
