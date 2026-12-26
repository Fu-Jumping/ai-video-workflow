// V1 审核屏纯函数测试 —— 行级 diff 的「只看改动段」阅读模型与提案目标按镜头分组。
// 覆盖：展平行号推算；改动段 ±2 行上下文与折叠计数；无改动文件出空段（全文模式兜底）；
// 组内整组勾选的数据面（组内 relPath 清单与改动合计）；未命中镜头的文件归「其他文件」。
import { describe, expect, it } from "vitest";

import { buildDiffHunks, flattenDiffEntries, DIFF_CONTEXT_LINES } from "../src/ui/lib/diff-hunks.js";
import { groupTargetsByShot } from "../src/ui/lib/proposal-grouping.js";
import { canonicalShotIdOf, shotKeyOf } from "../src/ui/lib/shot-label.js";
import { mediaFileUrl, projectMediaScopeToken } from "../src/ui/lib/media-files.js";
import type { LineDiffEntry } from "../src/ui/lib/workbench-contracts.js";
import type { OpenProjectSummary } from "../src/ui/lib/types.js";
import type { ProposalTargetDiff } from "../src/ui/lib/workbench-contracts.js";

function entry(kind: LineDiffEntry["kind"], text: string, beforeLine?: number, afterLine?: number): LineDiffEntry {
  const count = text.length === 0 ? 1 : text.split("\n").length;
  return {
    kind,
    text,
    count,
    ...(beforeLine === undefined ? {} : { beforeLine }),
    ...(afterLine === undefined ? {} : { afterLine }),
  };
}

describe("diff-hunks（只看改动段的阅读模型）", () => {
  // 10 行 context + 1 行 removed + 1 行 added + 10 行 context 的典型 diff。
  const contextBefore = Array.from({ length: 10 }, (_, index) => `旧文第 ${index + 1} 行`).join("\n");
  const contextAfter = Array.from({ length: 10 }, (_, index) => `旧文第 ${index + 12} 行`).join("\n");
  const entries: LineDiffEntry[] = [
    entry("context", contextBefore, 1, 1),
    entry("removed", "被删的那行", 11),
    entry("added", "换上的那行", undefined, 11),
    entry("context", contextAfter, 12, 12),
  ];

  it("flattenDiffEntries：行块展平成逐行，行号按块起始行推算", () => {
    const lines = flattenDiffEntries(entries);
    expect(lines).toHaveLength(22);
    expect(lines[0]?.beforeLine).toBe(1);
    expect(lines[10]?.kind).toBe("removed");
    expect(lines[10]?.beforeLine).toBe(11);
    expect(lines[11]?.kind).toBe("added");
    expect(lines[11]?.afterLine).toBe(11);
    expect(lines[21]?.afterLine).toBe(21);
  });

  it("buildDiffHunks：默认态只出改动段，前后带少量上下文，折叠行数如实", () => {
    const hunks = buildDiffHunks(flattenDiffEntries(entries));
    expect(hunks).toHaveLength(1);
    const hunk = hunks[0] as (typeof hunks)[number];
    // 改动 2 行（removed+added）+ 前后各 DIFF_CONTEXT_LINES 行上下文。
    expect(hunk.lines).toHaveLength(2 + DIFF_CONTEXT_LINES * 2);
    expect(hunk.hiddenBefore).toBe(10 - DIFF_CONTEXT_LINES);
    expect(hunk.hiddenAfter).toBe(10 - DIFF_CONTEXT_LINES);
  });

  it("buildDiffHunks：相邻改动区合并为一段（间隔 1 行上下文也并）", () => {
    const tight: LineDiffEntry[] = [
      entry("context", "a\nb", 1, 1),
      entry("removed", "x", 3),
      entry("context", "c", 4, 4),
      entry("added", "y", undefined, 5),
      entry("context", "d\ne", 5, 6),
    ];
    const hunks = buildDiffHunks(flattenDiffEntries(tight));
    expect(hunks).toHaveLength(1);
  });

  it("buildDiffHunks：无改动的 diff（纯 context）不出改动段（全文模式兜底）", () => {
    const onlyContext: LineDiffEntry[] = [entry("context", "a\nb\nc", 1, 1)];
    expect(buildDiffHunks(flattenDiffEntries(onlyContext))).toHaveLength(0);
  });

  it("U-212 buildDiffHunks：多段改动各自统计与相邻段之间的实际省略行数，不重复累加全文偏移", () => {
    // 25 行：索引 0..5 context (6), 6 removed, 7..17 context (11), 18 added, 19..24 context (6)
    const multi: LineDiffEntry[] = [
      entry("context", Array.from({ length: 6 }, (_, i) => `top-${i + 1}`).join("\n"), 1, 1),
      entry("removed", "old-7", 7),
      entry("context", Array.from({ length: 11 }, (_, i) => `mid-${i + 1}`).join("\n"), 8, 7),
      entry("added", "new-18", undefined, 18),
      entry("context", Array.from({ length: 6 }, (_, i) => `bot-${i + 1}`).join("\n"), 19, 19),
    ];
    const hunks = buildDiffHunks(flattenDiffEntries(multi), 2);
    expect(hunks).toHaveLength(2);
    // Hunk 0 covers [4..8] -> hiddenBefore = 4, hiddenAfter = 0 (gap belongs to Hunk 1's hiddenBefore)
    expect(hunks[0]!.hiddenBefore).toBe(4);
    expect(hunks[0]!.hiddenAfter).toBe(0);
    // Hunk 1 covers [16..20] -> gap [9..15] = 7 lines; trailing [21..24] = 4 lines
    expect(hunks[1]!.hiddenBefore).toBe(7);
    expect(hunks[1]!.hiddenAfter).toBe(4);
  });
});

describe("proposal-grouping（跨镜头大提案分组）", () => {
  const summary: OpenProjectSummary = {
    projectName: "夹具项目",
    projectRoot: "E:/夹具/夹具项目",
    mode: "content-tree",
    formatVersion: 1,
    contentRootExists: true,
    overviewTables: {},
    shotCount: 2,
    scenes: [
      {
        sceneId: "scene-001",
        directoryRelPath: "内容/场-001",
        overviewRelPath: "内容/场-001/00_场总览.md",
        overviewName: "云上早市的清晨",
        groups: [
          {
            groupId: "group-001",
            overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
            overviewName: "入场与热气",
            shots: [{ shotId: "shot-001", displayName: "开场推门", pendingCount: 0 }],
          },
        ],
      },
    ],
  };

  const diffOf = (relPath: string, added = 1, removed = 0): ProposalTargetDiff => ({
    relPath,
    diffStatus: "ok",
    added,
    removed,
    entries: [],
  });

  it("按镜头归组：镜头目录下的人读写法与内部 id 都能命中；组带展示名与场名", () => {
    const groups = groupTargetsByShot(
      [
        diffOf("内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
        diffOf("内容/场-001/镜头组-001/镜头-001/01_分镜-01.md", 3, 1),
      ],
      summary,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("shot-001");
    expect(groups[0]?.label).toBe("开场推门");
    expect(groups[0]?.sceneLabel).toBe("云上早市的清晨");
    expect(groups[0]?.diffs).toHaveLength(2);
    expect(groups[0]?.added).toBe(4);
    expect(groups[0]?.removed).toBe(1);
  });

  it("镜头组目录（镜头组-001）不会误命中镜头编号；命中不到的归「其他文件」组", () => {
    const groups = groupTargetsByShot(
      [diffOf("01_概念策划/故事内核.md"), diffOf("内容/场-001/镜头组-001/镜头-001/00_镜头-001.md")],
      summary,
    );
    expect(groups.map((group) => group.key)).toEqual(["__other__", "shot-001"]);
    expect(groups[0]?.label).toBe("其他文件");
  });

  it("summary 为 null（重载丢内存）时不报错，全部归「其他文件」", () => {
    const groups = groupTargetsByShot([diffOf("内容/场-001/镜头组-001/00_镜头-001.md")], null);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("__other__");
  });
});

describe("编号与本地文件地址小工具", () => {
  it("canonicalShotIdOf：人读镜头编号归一到内部 id；不匹配原样返回", () => {
    expect(canonicalShotIdOf("镜头-1")).toBe("shot-001");
    expect(canonicalShotIdOf("镜头-012")).toBe("shot-012");
    expect(canonicalShotIdOf("shot-003")).toBe("shot-003");
    expect(canonicalShotIdOf("角色-主角")).toBe("角色-主角");
  });

  it("shotKeyOf：内部 id 转人读写法（既有口径不回归）", () => {
    expect(shotKeyOf("shot-2")).toBe("镜头-002");
  });

  it("mediaFileUrl：生成 avw-media:// 安全地址并彻底拦截越界路径与非项目根路径", () => {
    expect(mediaFileUrl("outputs/a b.png")).toBe("avw-media://project/outputs/a%20b.png");
    const winScope = projectMediaScopeToken("E:\\项目 目录");
    const winUrl = mediaFileUrl("E:\\项目 目录\\outputs\\a b.png", "E:\\项目 目录");
    expect(winUrl).toBe(`avw-media://project/outputs/a%20b.png?v=${winScope}`);
    expect(winUrl).toMatch(/^avw-media:\/\/project\/outputs\/a%20b\.png\?v=p[0-9a-f]{8}$/);

    const posixScope = projectMediaScopeToken("/tmp/proj");
    const posixUrl = mediaFileUrl("/tmp/proj/outputs/y.png", "/tmp/proj");
    expect(posixUrl).toBe(`avw-media://project/outputs/y.png?v=${posixScope}`);
    expect(posixUrl).toMatch(/^avw-media:\/\/project\/outputs\/y\.png\?v=p[0-9a-f]{8}$/);

    // 越界、遍历、空字节、隐蔽敏区与无法映射的绝对路径一律返回空串，绝不退回 file://
    expect(mediaFileUrl("../secret.png")).toBe("");
    expect(mediaFileUrl("outputs/../../etc/passwd")).toBe("");
    expect(mediaFileUrl("outputs/a\0b.png")).toBe("");
    expect(mediaFileUrl(".git/config")).toBe("");
    expect(mediaFileUrl("/tmp/x/y.png")).toBe("");
    expect(mediaFileUrl("D:\\other\\x.png", "E:\\项目 目录")).toBe("");
    expect(mediaFileUrl("file:///etc/passwd")).toBe("");
  });
});
