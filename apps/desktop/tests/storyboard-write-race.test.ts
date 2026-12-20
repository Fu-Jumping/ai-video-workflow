import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";

const fixtures: HealthCheckFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup(); });

const checkpoints = vi.hoisted(() => ({ afterBackup: null as null | (() => Promise<void>) }));
vi.mock("../src/service/project/atomic-write.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/service/project/atomic-write.js")>();
  return {
    ...real,
    async atomicWriteFile(...args: Parameters<typeof real.atomicWriteFile>) {
      await real.atomicWriteFile(...args);
      if (args[0].includes("backups") && args[0].endsWith("分镜-01.md") && checkpoints.afterBackup !== null) {
        const callback = checkpoints.afterBackup;
        checkpoints.afterBackup = null;
        await callback();
      }
    },
  };
});

async function setupTwoSegments() {
  const fixture = await createHealthCheckFixture("storyboard-write-race");
  fixtures.push(fixture);
  const first = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
  const second = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md";
  const firstText = await readFile(path.join(fixture.projectRoot, first), "utf8");
  await writeFile(path.join(fixture.projectRoot, second), firstText.replaceAll("分镜-01", "分镜-02").replace("镜头1：", "镜头2：").replaceAll("关键帧 01", "关键帧 02"), "utf8");
  const assemble = await import("ai-video-workflow/lib/content-assemble");
  await assemble.assembleContentTree(fixture.projectRoot, { force: true });
  const source = await createCliProjectDataSource(fixture.projectRoot);
  const view = await readStoryboardReview(fixture.projectRoot, source.snapshot);
  const shot = view.scenes[0]!.groups[0]!.shots[0]!;
  const baseline = { summarySha256: shot.summarySha256, segments: shot.segments.map((segment) => ({ relPath: segment.relPath, sha256: segment.sha256 })) };
  return { ...fixture, source, view, shot, baseline, first, second };
}

describe("分镜写回目标再核对", () => {
  it("备份后多目标中的第二个被外部改写：第一个写入，第二个保留外部内容，回执逐项区分", async () => {
    const { projectRoot, source, shot, baseline, first, second } = await setupTwoSegments();
    const secondPath = path.join(projectRoot, second);
    const external = (await readFile(secondPath, "utf8")) + "\n外部编辑器在备份后补的记录。\n";
    checkpoints.afterBackup = async () => { await writeFile(secondPath, external, "utf8"); };
    const result = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [
        { relPath: first, fields: { action: "桌面第一段。" } },
        { relPath: second, fields: { action: "桌面第二段。" } },
      ],
    });

    expect(result.receipt.status).toBe("partial");
    expect(result.receipt.files.map((file) => file.status)).toEqual(["written", "failed"]);
    expect(result.receipt.files[1]?.reason).toContain("外部修改");
    const firstAfter = await readFile(path.join(projectRoot, first), "utf8");
    const secondAfter = await readFile(secondPath, "utf8");
    expect(firstAfter).toContain("桌面第一段。");
    expect(secondAfter).toContain("外部编辑器在备份后补的记录。");
    expect(secondAfter).not.toContain("桌面第二段。");
  });
});
