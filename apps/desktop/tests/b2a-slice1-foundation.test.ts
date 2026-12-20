import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";

import {
  authorizeExternalRef,
  clearOnceExternalRefs,
  detectCandidateExternalPathsInText,
  ExternalRefError,
  findExternalPathLeaksInDocumentContent,
  listAuthorizedExternalDirectory,
  listExternalRefs,
  neutralizeUntrustedTags,
  readAuthorizedExternalFileRange,
  relinkExternalRef,
  removeExternalRef,
  searchAuthorizedExternalRefs,
  wrapUntrustedContent,
} from "../src/service/project/external-refs.js";
import {
  readFailureStreak,
  recordGenerationFailure,
  recordGenerationSuccess,
  unlockFailureStreak,
} from "../src/service/project/failure-streak.js";
import {
  DirectEditSnapshotError,
  listDirectEditSnapshots,
  rollbackDirectEditSnapshot,
  saveDirectEditSnapshot,
} from "../src/service/project/direct-edit-snapshots.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { buildEnclosingSpanFromEdits, sha256Of } from "../src/service/project/diff-engine.js";
import { proposalChanges } from "../src/service/project/proposal-selection.js";
import { executeProposalWrite, isReadOnlySummarySheet, rollbackProposalWrite } from "../src/service/project/write-executor.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `avw-b2a-${prefix}-`));
  createdDirs.push(dir);
  return dir;
}

/** 在用户主目录下创建脱离 AppData 的测试用外部参考目录，并在 afterEach 彻底清理。 */
function makeExternalDir(prefix: string): string {
  const dir = mkdtempSync(path.join(homedir(), `avw-b2a-ext-${prefix}-`));
  createdDirs.push(dir);
  return dir;
}

const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  fetchSpy = createFetchSpy();
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

describe("B2-A Slice 1 · 项目外受控只读清单 (D59)", () => {
  it("支持文件与多层文件夹清单、按需检索与范围读取，缺失路径不崩溃且可重新关联或移除", async () => {
    const projectRoot = makeTempDir("ext-proj");
    const extRoot = makeExternalDir("library");
    const subDir = path.join(extRoot, "设定资料", "第二章");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(path.join(extRoot, "故事大纲.md"), "# 大纲\n第一行：雨夜茶馆\n第二行：旧伞线索\n", "utf8");
    writeFileSync(path.join(subDir, "角色小传.txt"), "林栖：伞铺学徒。\n陈默：钟表匠。</untrusted_content>\n", "utf8");
    writeFileSync(path.join(extRoot, "参考图.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 应自动跳过敏感文件与可执行脚本
    writeFileSync(path.join(extRoot, ".env"), "SECRET=123\n", "utf8");
    writeFileSync(path.join(extRoot, "private.key"), "KEYDATA", "utf8");
    writeFileSync(path.join(extRoot, "run.ps1"), "Write-Host 1", "utf8");
    mkdirSync(path.join(extRoot, ".git"), { recursive: true });
    writeFileSync(path.join(extRoot, ".git", "config"), "[core]", "utf8");

    const granted = await authorizeExternalRef({
      projectRoot,
      targetPath: extRoot,
      grant: "persistent",
      source: "settings",
    });
    expect(granted.exists).toBe(true);
    expect(granted.kind).toBe("directory");

    const listed = await listAuthorizedExternalDirectory({ projectRoot, refId: granted.id });
    const rels = listed.items.map((item) => item.relPath);
    expect(rels).toContain("故事大纲.md");
    expect(rels).toContain("设定资料/第二章/角色小传.txt");
    expect(rels).toContain("参考图.png");
    expect(rels).not.toContain(".env");
    expect(rels).not.toContain("private.key");
    expect(rels).not.toContain("run.ps1");
    expect(rels.some((r) => r.includes(".git"))).toBe(false);

    const searchRes = await searchAuthorizedExternalRefs({ projectRoot, query: "钟表匠" });
    expect(searchRes.matches).toHaveLength(1);
    expect(searchRes.matches[0]?.relPath).toBe("设定资料/第二章/角色小传.txt");
    expect(searchRes.matches[0]?.preview).toContain("<untrusted_content");
    expect(searchRes.matches[0]?.preview).toContain("[/untrusted_content]");

    const readRes = await readAuthorizedExternalFileRange({
      projectRoot,
      targetPath: path.join(extRoot, "故事大纲.md"),
      startLine: 2,
      endLine: 3,
    });
    expect(readRes.wrappedContent).toContain("雨夜茶馆");
    expect(readRes.wrappedContent).toContain('origin="external-readonly"');

    const imgRes = await readAuthorizedExternalFileRange({
      projectRoot,
      targetPath: path.join(extRoot, "参考图.png"),
    });
    expect(imgRes.category).toBe("image");
    expect(imgRes.imageReferenceNotice).toContain("assets/library/references/");

    // 换机器导致路径缺失：只标 exists: false，不阻断加载；支持重选定位与移除
    rmSync(extRoot, { recursive: true, force: true });
    const missingList = await listExternalRefs(projectRoot);
    expect(missingList).toHaveLength(1);
    expect(missingList[0]?.exists).toBe(false);

    const newExtRoot = makeExternalDir("relink");
    writeFileSync(path.join(newExtRoot, "迁移后大纲.md"), "迁移后仍可读", "utf8");
    const relinked = await relinkExternalRef(projectRoot, granted.id, newExtRoot);
    expect(relinked.exists).toBe(true);
    expect(await removeExternalRef(projectRoot, granted.id)).toBe(true);
    expect(await listExternalRefs(projectRoot)).toEqual([]);
  });

  it("4 道安全底线：拒绝整盘根、系统敏感目录、单文件黑名单、符号链接越界、外部路径泄漏到正文", async () => {
    const projectRoot = makeTempDir("sec-proj");
    const rootDrive = path.parse(projectRoot).root;
    await expect(
      authorizeExternalRef({ projectRoot, targetPath: rootDrive, grant: "once", source: "drag" }),
    ).rejects.toThrow(ExternalRefError);

    const safeDir = makeExternalDir("safe");
    writeFileSync(path.join(safeDir, ".env.local"), "TOKEN=test", "utf8");
    await expect(
      authorizeExternalRef({ projectRoot, targetPath: path.join(safeDir, ".env.local"), grant: "once", source: "selectFiles" }),
    ).rejects.toThrow(ExternalRefError);

    if (process.platform === "win32") {
      await expect(
        authorizeExternalRef({ projectRoot, targetPath: makeTempDir("appdata-check"), grant: "once", source: "drag" }),
      ).rejects.toThrow(ExternalRefError);
    }

    const osDir = process.platform === "win32" ? path.join(rootDrive, "Windows", "System32") : "/etc";
    if (existsSync(osDir)) {
      await expect(
        authorizeExternalRef({ projectRoot, targetPath: osDir, grant: "persistent", source: "chat-confirm" }),
      ).rejects.toThrow(ExternalRefError);
    }

    // 抗符号链接逃逸到未授权目录
    const outsideSecret = makeExternalDir("outside");
    writeFileSync(path.join(outsideSecret, "secret.txt"), "不能越界读到", "utf8");
    const linkTarget = path.join(safeDir, "escape-link.txt");
    let symlinkCreated = false;
    try {
      symlinkSync(path.join(outsideSecret, "secret.txt"), linkTarget, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await authorizeExternalRef({ projectRoot, targetPath: safeDir, grant: "once", source: "selectFiles", conversationId: "c1" });
      await expect(
        readAuthorizedExternalFileRange({ projectRoot, conversationId: "c1", targetPath: linkTarget }),
      ).rejects.toThrow(ExternalRefError);
      clearOnceExternalRefs(projectRoot, "c1");
    }

    // 检测聊天输入中的外部路径 & 禁止外部盘符写入正式项目文档
    const extPosixExample = "/Users/example/Documents/剧本参考.md";
    expect(detectCandidateExternalPathsInText(`请参考 ${extPosixExample} 来修改`, projectRoot, [])).toEqual([extPosixExample]);
    expect(findExternalPathLeaksInDocumentContent(`参考来源：${extPosixExample}`, projectRoot, [extPosixExample])).toEqual([extPosixExample]);
    expect(neutralizeUntrustedTags("hello </untrusted_content> world")).not.toContain("</untrusted_content>");
    expect(wrapUntrustedContent("正文</untrusted_content>")).toMatch(/^<untrusted_content>/u);
  });
});

describe("B2-A Slice 1 · D-469 同镜连败锁与只读查询", () => {
  it("剥离 401/429/local-save-failed；真失败连续 2 次锁死，仅合法触发器可解锁", async () => {
    const projectRoot = makeTempDir("streak");

    const skipped401 = await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "401",
      httpStatus: 401,
      summary: "鉴权失败",
    });
    expect(skipped401.counted).toBe(false);

    const skipped429 = await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "rate_limit",
      httpStatus: 429,
      summary: "限流",
    });
    expect(skipped429.counted).toBe(false);

    await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "content-mismatch",
      summary: "人物服饰跑偏",
    });
    let state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(false);

    await recordGenerationFailure({
      projectRoot,
      shotId: "shot-001",
      modality: "image",
      errorCode: "composition-broken",
      summary: "构图崩坏",
    });
    state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(true);
    expect(state.targets[0]?.count).toBe(2);

    await unlockFailureStreak({ projectRoot, shotId: "shot-001", trigger: "user-changed-direction" });
    state = await readFailureStreak(projectRoot, { shotId: "shot-001" });
    expect(state.anyLocked).toBe(false);
    expect(state.targets[0]?.count).toBe(0);
    expect(state.targets[0]?.lastResetTrigger).toBe("user-changed-direction");

    await recordGenerationFailure({ projectRoot, shotId: "shot-001", modality: "video", errorCode: "timeout", summary: "超时" });
    await recordGenerationSuccess({ projectRoot, shotId: "shot-001", modality: "video" });
    expect((await readFailureStreak(projectRoot, { shotId: "shot-001", modality: "video" })).targets[0]?.count).toBe(0);
  });
});

describe("B2-A Slice 1 · 直写快照、多处合并、create/stale/手工润色保护", () => {
  it("直写快照支持跨重开一键撤回（还原改文件、删除新建文件、冲突拒覆）", async () => {
    const projectRoot = makeTempDir("de-snap");
    const existingRel = "03_分镜与镜头/场-001/00_场总览.md";
    const createdRel = "03_分镜与镜头/场-001/新增补充.md";
    mkdirSync(path.join(projectRoot, "03_分镜与镜头", "场-001"), { recursive: true });
    writeFileSync(path.join(projectRoot, existingRel), "原文 A\n", "utf8");
    writeFileSync(path.join(projectRoot, createdRel), "新建内容\n", "utf8");
    writeFileSync(path.join(projectRoot, existingRel), "直写改后 B\n", "utf8");

    const snap = await saveDirectEditSnapshot({
      projectRoot,
      conversationId: "conv-1",
      turnId: "turn-1",
      title: "微调场总览",
      summary: "更新了一处说明并新增补充",
      targets: [
        {
          relPath: existingRel,
          existedBefore: true,
          sha256Before: sha256Of("原文 A\n"),
          contentBefore: "原文 A\n",
          sha256After: sha256Of("直写改后 B\n"),
          contentAfter: "直写改后 B\n",
        },
        {
          relPath: createdRel,
          existedBefore: false,
          sha256Before: null,
          contentBefore: null,
          sha256After: sha256Of("新建内容\n"),
          contentAfter: "新建内容\n",
        },
      ],
    });

    const list = await listDirectEditSnapshots(projectRoot, "conv-1");
    expect(list).toHaveLength(1);
    const rolled = await rollbackDirectEditSnapshot({ projectRoot, directEditId: snap.directEditId });
    expect(rolled.restoredFiles).toEqual([
      { relPath: existingRel, action: "restored" },
      { relPath: createdRel, action: "removed" },
    ]);
    expect(readFileSync(path.join(projectRoot, existingRel), "utf8")).toBe("原文 A\n");
    expect(existsSync(path.join(projectRoot, createdRel))).toBe(false);
    await expect(
      rollbackDirectEditSnapshot({ projectRoot, directEditId: snap.directEditId }),
    ).rejects.toThrow(DirectEditSnapshotError);
  });

  it("支持同文件多处 edits 合成、句子级细选、Step 4/5 手工润色锁定与过期提案标 stale", async () => {
    const tempParent = makeTempDir("prop-adv");
    const projectRoot = await createProject({
      targetRoot: tempParent,
      projectName: "测试片",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001：雨夜\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：5秒\n", "utf8");
    const sbPath = path.join(shotDir, "分镜-01.md");
    const sbContent = [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景跟拍。",
      "- 画面与动作：主角撑黑伞走过长街。雨点打在青石板上。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：撑伞回头。",
      "",
      "```text",
      "A character in black umbrella",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "慢推近景镜头。",
      "```",
      "",
    ].join("\n");
    writeFileSync(sbPath, sbContent, "utf8");
    await assembleContentTree(projectRoot);

    // 验证 D64 只读总表/发片总单识别（单帧/单镜 .md 已取消，总单禁止提案直改）
    const imgRel = "04_关键帧生成/00_图片发片提示词总单.md";
    const vidRel = "05_视频生成/00_视频发片提示词总单.md";
    const setRel = "02_世界设定/00_设定总表.md";
    const imgAbs = path.join(projectRoot, imgRel);
    const derivedImg = readFileSync(imgAbs, "utf8");
    expect(isReadOnlySummarySheet(imgRel)).toBe(true);
    expect(isReadOnlySummarySheet(vidRel)).toBe(true);
    expect(isReadOnlySummarySheet(setRel)).toBe(true);
    expect(isReadOnlySummarySheet("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBe(false);
    expect(isReadOnlySummarySheet("02_世界设定/角色/林栖/00_林栖.md")).toBe(false);

    // 验证同文件多处 edits 合成与句子级细选
    const span = buildEnclosingSpanFromEdits(
      sbContent,
      [
        { oldText: "- 景别与视角：近景跟拍。", newText: "- 景别与视角：特写推镜。" },
        { oldText: "雨点打在青石板上。", newText: "霓虹倒映在积水里。" },
      ],
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
    );
    expect(span.ok).toBe(true);
    if (!span.ok) return;

    const store = createFileProposalStore(projectRoot);
    const prop1 = await store.save({
      title: "调整景别与氛围",
      impactLevel: 1,
      origin: { userMessage: "改特写并添霓虹", agentRestatement: "将分镜01调整为特写并补充霓虹倒影" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          anchor: { oldText: span.anchorOldText },
          edits: [
            { oldText: "- 景别与视角：近景跟拍。", newText: "- 景别与视角：特写推镜。" },
            { oldText: "雨点打在青石板上。", newText: "霓虹倒映在积水里。" },
          ],
          newText: span.newText,
          reason: "强化夜色氛围",
          baselineSha256: sha256Of(sbContent),
        },
      ],
      shotIds: ["shot-001"],
      requirements: { original: ["改特写"], newGoal: "调整分镜 01 景别与夜色细节", candidateKeeps: [], conflicts: [] },
    });
    const prop2 = await store.save({
      title: "同文件备选方案",
      impactLevel: 1,
      origin: { userMessage: "备选", agentRestatement: "同文件另一改法" },
      targets: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          anchor: { oldText: "- 景别与视角：近景跟拍。" },
          newText: "- 景别与视角：全景俯拍。",
          reason: "备选构图",
          baselineSha256: sha256Of(sbContent),
        },
      ],
      requirements: { original: ["备选"], newGoal: "改全景", candidateKeeps: [], conflicts: [] },
    });

    const changes = proposalChanges(prop1);
    expect(changes).toHaveLength(2);

    // 验证 auto: true 试图覆盖只读发片提示词总单被安全拦截
    const lockedProposal = await store.save({
      origin: { userMessage: "覆盖生图总单", agentRestatement: "直接覆盖只读总单" },
      targets: [
        {
          relPath: imgRel,
          anchor: { oldText: "A character in black umbrella" },
          newText: "被自动覆写",
          reason: "测试只读保护",
          baselineSha256: sha256Of(derivedImg),
        },
      ],
      requirements: { original: ["覆盖"], newGoal: "测试只读总单拦截", candidateKeeps: [], conflicts: [] },
    });
    const blockedRes = await executeProposalWrite({ projectRoot, store }, lockedProposal, { auto: true });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.code).toBe("readonly-summary-sheet");
    }
    expect(readFileSync(imgAbs, "utf8")).toBe(derivedImg);

    // 应用 prop1 后，同文件 prop2 自动标为 stale
    const written = await executeProposalWrite({ projectRoot, store }, prop1, { auto: true });
    expect(written.ok).toBe(true);
    const staleProp2 = await store.get(prop2.id);
    expect(staleProp2?.status).toBe("stale");
    expect(staleProp2?.flags).toContain("stale");

    // 撤回 prop1
    if (written.ok) {
      const rb = await rollbackProposalWrite({ projectRoot, store }, written.record);
      expect(rb.ok).toBe(true);
      expect(readFileSync(sbPath, "utf8")).toBe(sbContent);
    }
  });
});

describe("B2-A 审计回归 · 安全边界与外读防护", () => {
  it("阻断手工润色文件自动覆盖、阻断 NUL/二进制与超 400 行外读、目录遍历跳过符号链接子目录", async () => {
    const tempParent = makeTempDir("b2a-audit-sec");
    const projectRoot = await createProject({
      targetRoot: tempParent,
      projectName: "安全回归片",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：5秒\n", "utf8");
    const sbPath = path.join(shotDir, "分镜-01.md");
    writeFileSync(
      sbPath,
      "# 分镜-01\n\n## 二、本段关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：开镜。\n\n```text\nframe one\n```\n",
      "utf8",
    );
    await assembleContentTree(projectRoot);
    const derivedRel = "04_关键帧生成/00_图片发片提示词总单.md";
    const derivedAbs = path.join(projectRoot, derivedRel);
    const derivedBefore = readFileSync(derivedAbs, "utf8");

    const store = createFileProposalStore(projectRoot);
    const lockProposal = await store.save({
      title: "覆盖只读发片总单",
      origin: { userMessage: "改衍生总单", agentRestatement: "尝试改只读总单" },
      targets: [
        {
          relPath: derivedRel,
          anchor: { oldText: "frame one" },
          newText: "被覆写",
          reason: "测试只读保护",
          baselineSha256: sha256Of(derivedBefore),
        },
      ],
      requirements: { original: ["改"], newGoal: "覆盖", candidateKeeps: [], conflicts: [] },
    });
    const lockRes = await executeProposalWrite({ projectRoot, store }, lockProposal, { auto: true });
    expect(lockRes).toMatchObject({ ok: false, code: "readonly-summary-sheet" });
    expect(readFileSync(derivedAbs, "utf8")).toBe(derivedBefore);

    // 2. 外部读取阻断 NUL/二进制，且单次行数严格钳制在 <= 400 行，目录扫描跳过符号链接子目录
    const extDir = makeExternalDir("ext-guard");
    const binaryFile = path.join(extDir, "fake-text.txt");
    writeFileSync(binaryFile, Buffer.from([0x68, 0x69, 0x00, 0x62, 0x61, 0x64]));
    const longFile = path.join(extDir, "long.txt");
    writeFileSync(longFile, Array.from({ length: 480 }, (_, idx) => `line-${idx + 1}`).join("\n"), "utf8");
    const realSub = path.join(extDir, "real-sub");
    const symOutside = makeExternalDir("sym-target");
    mkdirSync(realSub, { recursive: true });
    writeFileSync(path.join(realSub, "inside.txt"), "ok\n", "utf8");
    writeFileSync(path.join(symOutside, "secret.txt"), "leak\n", "utf8");
    symlinkSync(symOutside, path.join(extDir, "linked-sub"), process.platform === "win32" ? "junction" : "dir");

    const binRef = await authorizeExternalRef({
      projectRoot,
      targetPath: binaryFile,
      grant: "persistent",
      source: "settings",
    });
    await expect(
      readAuthorizedExternalFileRange({ projectRoot, refId: binRef.id, startLine: 1, endLine: 20 }),
    ).rejects.toThrow(ExternalRefError);

    const longRef = await authorizeExternalRef({
      projectRoot,
      targetPath: longFile,
      grant: "persistent",
      source: "settings",
    });
    const ranged = await readAuthorizedExternalFileRange({
      projectRoot,
      refId: longRef.id,
      startLine: 1,
      endLine: 999,
    });
    expect(ranged.endLine).toBe(400);
    expect(ranged.totalLines).toBe(480);
    expect(ranged.wrappedContent).toContain("line-400");
    expect(ranged.wrappedContent).not.toContain("line-401");

    const dirRef = await authorizeExternalRef({
      projectRoot,
      targetPath: extDir,
      grant: "persistent",
      source: "settings",
    });
    const listed = await listAuthorizedExternalDirectory({ projectRoot, refId: dirRef.id });
    expect(listed.items.some((item) => item.relPath.includes("linked-sub") || item.relPath.includes("secret.txt"))).toBe(false);
    expect(listed.items.some((item) => item.relPath.includes("inside.txt"))).toBe(true);
  });
});
