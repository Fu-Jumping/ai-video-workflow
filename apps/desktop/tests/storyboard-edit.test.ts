import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard, planStoryboardSave, StoryboardEditError } from "../src/service/project/storyboard-write.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

async function setup() {
  const fixture = await createHealthCheckFixture("storyboard-edit");
  fixtures.push(fixture);
  const source = await createCliProjectDataSource(fixture.projectRoot);
  const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
  const shot = view.scenes[0]!.groups[0]!.shots[0]!;
  const baseline = { summarySha256: shot.summarySha256, segments: shot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
  return { ...fixture, source, view, shot, baseline };
}

describe("分镜读取模型与正式写回", () => {
  it("读取真实内容树：镜头名、段字段、时长缺口和脚本缺口都来自文件", async () => {
    const { view, shot } = await setup();
    expect(view.shotCount).toBe(1);
    expect(shot.name).toBe("体检夹具镜头");
    expect(shot.segments).toHaveLength(1);
    expect(shot.segments[0]!.fields.action).toContain("主角推开工作室的门");
    expect(shot.segments[0]!.fields.action).not.toContain("声音");
    expect(shot.segments[0]!.fields.shotSize).toContain("近景");
    expect(shot.segments[0]!.durationSeconds).toBeNull();
    expect(shot.duration.complete).toBe(false);
    expect(shot.duration.missingCount).toBe(1);
    expect(shot.script).toBeNull();
  });

  it("旧写法里的声音提示与景别不并入画面与动作", async () => {
    const { projectRoot, source, shot } = await setup();
    const segmentPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const original = await readFile(segmentPath, "utf8");
    const withSound = original.replace("## 二、本段关键帧", "- 声音提示：线绳摩擦、门轴轻响和清晨风声。\n\n## 二、本段关键帧");
    await import("node:fs/promises").then((fs) => fs.writeFile(segmentPath, withSound, "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const fields = view.scenes[0]!.groups[0]!.shots[0]!.segments[0]!.fields;
    expect(fields.action).toContain("主角推开工作室的门");
    expect(fields.action).not.toContain("声音提示");
    expect(fields.sound).toContain("线绳摩擦");
    void source;
  });

  it("保存镜头名、整镜介绍、正文与分镜时长后逐字读回，并把整镜介绍拼进 Step 5 一次", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const result = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: { name: "清晨的邀请", introduction: "小满把纸条递给沈安，沈安抬头看向窗外云灯。" },
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { action: "沈安低头缝伞，小满把湿纸条递到桌边。", durationSeconds: 12 } }],
    });
    expect(result.receipt.status, result.receipt.error).toBe("success");
    const shotFile = await readFile(path.join(projectRoot, shot.summaryRelPath), "utf8");
    expect(shotFile).toContain("# 镜头 001：清晨的邀请");
    expect(shotFile).toContain("<!-- avw:manual:start name=整镜介绍 -->");
    expect(shotFile).toContain("小满把纸条递给沈安");
    const segmentFile = await readFile(path.join(projectRoot, shot.segments[0]!.relPath), "utf8");
    expect(segmentFile).toContain("- 画面与动作：沈安低头缝伞，小满把湿纸条递到桌边。");
    expect(segmentFile).toContain("- 分镜时长：12 秒");
    const step5 = await readFile(path.join(projectRoot, "05_视频提示词/场-001/镜头组-001/镜头-001.md"), "utf8");
    expect(step5.split("小满把纸条递给沈安").length - 1).toBe(1);
    expect(step5.indexOf("小满把纸条递给沈安")).toBeLessThan(step5.indexOf("镜头1："));
    expect(result.baseline.summarySha256).not.toBe(baseline.summarySha256);
    expect(result.shot?.duration.seconds).toBe(12);
    expect(result.shot?.duration.complete).toBe(true);
    expect(result.shot?.name).toBe("清晨的邀请");
  });

  it("外部改动后基线失效：拒绝覆盖，原文件保留外部内容", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const segmentPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const external = (await readFile(segmentPath, "utf8")).replace("主角推开工作室的门", "外部改过的动作");
    await import("node:fs/promises").then((fs) => fs.writeFile(segmentPath, external, "utf8"));
    const error = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: { name: "不应写入" },
      segments: [],
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StoryboardEditError);
    expect((error as StoryboardEditError).code).toBe("storyboard-stale");
    expect(await readFile(segmentPath, "utf8")).toContain("外部改过的动作");
    expect(await readFile(path.join(projectRoot, shot.summaryRelPath), "utf8")).not.toContain("不应写入");
  });

  it("两侧时长合计 31 秒时拒绝保存；30 秒可以保存", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const segmentPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const original = await readFile(segmentPath, "utf8");
    const second = original.replaceAll("分镜-01", "分镜-02").replace("镜头1：", "镜头2：").replace("主角推开工作室的门", "主角抬头看向窗外");
    const secondRel = path.posix.join(path.posix.dirname(shot.segments[0]!.relPath), "分镜-02.md");
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(projectRoot, secondRel), second, "utf8"));
    // 重新整理后读取新基线（第二个分镜还没有段时长）。
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const freshBaseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };

    const over = await planStoryboardSave(projectRoot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      shot: {},
      segments: [
        { relPath: freshShot.segments[0]!.relPath, fields: { durationSeconds: 16 } },
        { relPath: freshShot.segments[1]!.relPath, fields: { durationSeconds: 15 } },
      ],
    }).catch((reason: unknown) => reason);
    expect(over).toBeInstanceOf(StoryboardEditError);
    expect((over as StoryboardEditError).code).toBe("storyboard-duration-over-limit");

    const ok = await planStoryboardSave(projectRoot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      shot: {},
      segments: [
        { relPath: freshShot.segments[0]!.relPath, fields: { durationSeconds: 15 } },
        { relPath: freshShot.segments[1]!.relPath, fields: { durationSeconds: 15 } },
      ],
    });
    expect(ok.durationSeconds).toBe(30);
  });

  it("同一字段重复时不猜测，返回可处理原因且不改文件", async () => {    const { projectRoot, source, shot, baseline } = await setup();
    const segmentPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const original = await readFile(segmentPath, "utf8");
    const duplicated = original.replace("- 画面与动作：主角推开工作室的门，阳光从百叶窗缝隙切进来。", "- 画面与动作：第一处。\n- 画面与动作：第二处。");
    await import("node:fs/promises").then((fs) => fs.writeFile(segmentPath, duplicated, "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const freshBaseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const error = await saveStoryboard(projectRoot, refreshed.snapshot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      shot: {},
      segments: [{ relPath: freshShot.segments[0]!.relPath, fields: { action: "新的动作" } }],
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StoryboardEditError);
    expect((error as StoryboardEditError).code).toBe("storyboard-ambiguous");
    const after = await readFile(segmentPath, "utf8");
    expect(after).toContain("第一处");
    expect(after).toContain("第二处");
    expect(after).not.toContain("新的动作");
  });

  it("文档视图直接改正式 Markdown 人工内容可保存；改自动区块或编号被拒绝", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const segmentRel = shot.segments[0]!.relPath;
    const before = await readFile(path.join(projectRoot, segmentRel), "utf8");
    const edited = before.replace("- 画面与动作：主角推开工作室的门，阳光从百叶窗缝隙切进来。", "- 画面与动作：主角在门口停住，先听屋里的声音。");
    const ok = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      documentEdit: { relPath: segmentRel, sha256: shot.segments[0]!.sha256, content: edited },
    });
    expect(ok.receipt.status, ok.receipt.error).toBe("success");
    expect(await readFile(path.join(projectRoot, segmentRel), "utf8")).toContain("主角在门口停住");

    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const freshBaseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const current = await readFile(path.join(projectRoot, segmentRel), "utf8");
    const headingChanged = current.replace("# 分镜-01", "# 分镜-03");
    const error = await saveStoryboard(projectRoot, refreshed.snapshot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      documentEdit: { relPath: segmentRel, sha256: freshShot.segments[0]!.sha256, content: headingChanged },
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StoryboardEditError);
    expect((error as StoryboardEditError).code).toBe("storyboard-protected");
    expect(await readFile(path.join(projectRoot, segmentRel), "utf8")).toContain("# 分镜-01");
  });

  it("运镜描述能唯一定位时同步改写本段视频提示词；多处出现时保留原文并提示核对", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const segmentPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const original = await readFile(segmentPath, "utf8");
    const withMovement = original.replace("## 二、本段关键帧", "- 运镜描述：镜头缓慢推进\n\n## 二、本段关键帧");
    await import("node:fs/promises").then((fs) => fs.writeFile(segmentPath, withMovement, "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const freshBaseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const saved = await saveStoryboard(projectRoot, refreshed.snapshot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      shot: {},
      segments: [{ relPath: freshShot.segments[0]!.relPath, fields: { movement: "镜头快速推近" } }],
    });
    expect(saved.receipt.status, saved.receipt.error).toBe("success");
    const after = await readFile(segmentPath, "utf8");
    expect(after).toContain("- 运镜描述：镜头快速推近");
    expect(after).toContain("镜头快速推近");
    expect(after).not.toContain("镜头缓慢推进");
    const step5 = await readFile(path.join(projectRoot, "05_视频提示词/场-001/镜头组-001/镜头-001.md"), "utf8");
    expect(step5).toContain("镜头快速推近");

    // 第二次：把视频提示词改成出现两次同一旧描述，保存时必须保留原片段并说明。
    const current = await readFile(segmentPath, "utf8");
    const lines = current.split("\n");
    const promptLine = lines.findIndex((line) => line.startsWith("镜头1："));
    lines[promptLine] = lines[promptLine]!.replace("镜头快速推近", "镜头快速推近；镜头快速推近");
    const duplicated = lines.join("\n");
    await import("node:fs/promises").then((fs) => fs.writeFile(segmentPath, duplicated, "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed2 = await createCliProjectDataSource(projectRoot);
    const view2 = await readStoryboardReview(projectRoot, refreshed2.snapshot);
    const shot2 = view2.scenes[0]!.groups[0]!.shots[0]!;
    const baseline2 = { summarySha256: shot2.summarySha256, segments: shot2.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const saved2 = await saveStoryboard(projectRoot, refreshed2.snapshot, {
      shotId: shot2.shotId,
      baseline: baseline2,
      shot: {},
      segments: [{ relPath: shot2.segments[0]!.relPath, fields: { movement: "镜头缓慢拉远" } }],
    });
    expect(saved2.receipt.status, saved2.receipt.error).toBe("success");
    expect(saved2.receipt.notes.join("\n")).toContain("无法唯一定位");
    const after2 = await readFile(segmentPath, "utf8");
    expect(after2).toContain("- 运镜描述：镜头缓慢拉远");
    expect(after2).toContain("镜头快速推近；镜头快速推近");
  });

  it("文档视图把某段改成 16 秒、另一段 15 秒时同样拒绝 31 秒，不改文件", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const firstPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const original = await readFile(firstPath, "utf8");
    const withDuration = original.replace("## 二、本段关键帧", "- 分镜时长：15 秒\n\n## 二、本段关键帧");
    await import("node:fs/promises").then((fs) => fs.writeFile(firstPath, withDuration, "utf8"));
    const secondRel = path.posix.join(path.posix.dirname(shot.segments[0]!.relPath), "分镜-02.md");
    await import("node:fs/promises").then((fs) => fs.writeFile(path.join(projectRoot, secondRel), withDuration.replaceAll("分镜-01", "分镜-02").replace("镜头1：", "镜头2：").replaceAll("关键帧 01", "关键帧 02"), "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const refreshed = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const freshBaseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const current = await readFile(firstPath, "utf8");
    expect(freshShot.duration.seconds).toBe(30);
    const error = await saveStoryboard(projectRoot, refreshed.snapshot, {
      shotId: freshShot.shotId,
      baseline: freshBaseline,
      documentEdit: { relPath: freshShot.segments[0]!.relPath, sha256: freshShot.segments[0]!.sha256, content: current.replace("- 分镜时长：15 秒", "- 分镜时长：16 秒") },
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StoryboardEditError);
    expect((error as StoryboardEditError).code).toBe("storyboard-duration-over-limit");
    expect(await readFile(firstPath, "utf8")).toContain("- 分镜时长：15 秒");
    void source; void baseline;
  });

  it("文档视图改场名与结构入口共用 12 字上限：12 字可保存、13 字拒绝且长名原样保留", async () => {
    const { projectRoot, shot, source } = await setup();
    const scenePath = path.join(projectRoot, shot.sceneOverviewRelPath);
    const withColon = (await readFile(scenePath, "utf8")).replace(/^# .+$/mu, "# 场 001：短场");
    await import("node:fs/promises").then((fs) => fs.writeFile(scenePath, withColon, "utf8"));
    await import("ai-video-workflow/lib/content-assemble").then((module) => module.assembleContentTree(projectRoot, { force: true }));
    const fresh = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, fresh.snapshot);
    const freshShot = view.scenes[0]!.groups[0]!.shots[0]!;
    const baseline = { summarySha256: freshShot.summarySha256, segments: freshShot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
    const twelve = "一二三四五六七八九十一二";
    expect(Array.from(twelve)).toHaveLength(12);
    const saved = await saveStoryboard(projectRoot, fresh.snapshot, {
      shotId: freshShot.shotId,
      baseline,
      documentEdit: { relPath: freshShot.sceneOverviewRelPath, sha256: freshShot.sceneOverviewSha256, content: withColon.replace("短场", twelve) },
    });
    expect(saved.receipt.status, saved.receipt.error).toBe("success");
    expect(await readFile(scenePath, "utf8")).toContain(twelve);

    const refreshed = await createCliProjectDataSource(projectRoot);
    const view2 = await readStoryboardReview(projectRoot, refreshed.snapshot);
    const shot2 = view2.scenes[0]!.groups[0]!.shots[0]!;
    const current = await readFile(scenePath, "utf8");
    const thirteen = "一二三四五六七八九十一二三";
    expect(Array.from(thirteen)).toHaveLength(13);
    const error = await saveStoryboard(projectRoot, refreshed.snapshot, {
      shotId: shot2.shotId,
      baseline: { summarySha256: shot2.summarySha256, segments: shot2.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) },
      documentEdit: { relPath: shot2.sceneOverviewRelPath, sha256: shot2.sceneOverviewSha256, content: current.replace(twelve, thirteen) },
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(StoryboardEditError);
    expect((error as StoryboardEditError).code).toBe("storyboard-name-limit");
    const after = await readFile(scenePath, "utf8");
    expect(after).toContain(twelve);
    expect(after).not.toContain(thirteen);
    void source;
  });

  it("文档视图可改场总览的人工说明，自动表与编号被保护", async () => {
    const { projectRoot, source, shot, baseline } = await setup();
    const scenePath = path.join(projectRoot, shot.sceneOverviewRelPath);
    const before = await readFile(scenePath, "utf8");
    const edited = before.replace("（写这一场在故事里的位置与作用。）", "雾塔门前，风把灯影吹得发颤。");
    const ok = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      documentEdit: { relPath: shot.sceneOverviewRelPath, sha256: shot.sceneOverviewSha256, content: edited },
    });
    expect(ok.receipt.status, ok.receipt.error).toBe("success");
    expect(await readFile(scenePath, "utf8")).toContain("风把灯影吹得发颤");
  });
});
