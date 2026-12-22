import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "ai-video-workflow/lib/init";

import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import { findExternalPathLeaksInDocumentContent } from "../src/service/project/external-path-leak.js";
import { executeProposalWrite } from "../src/service/project/write-executor.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `avw-leak-${prefix}-`));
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

describe("external-path-leak · 正式 .md 文稿盘符与本机路径防泄露校验", () => {
  it("拦截 Windows 盘符、设备前缀及常见 Unix 家目录/挂载根路径，并过滤尾部标点", () => {
    const winProjectRoot = ["E:", "studio", "my-film"].join("\\");
    const winLeakBack = ["D:", "archive", "参考图.png"].join("\\");
    const winLeakFwd = ["C:", "temp", "notes.md"].join("/");
    const winDevLeak = ["\\\\?", "D:", "secret", "outline.md"].join("\\");
    const winDotLeak = ["//.", "D:", "secret", "shot.md"].join("/");
    const winUncDevLeak = ["\\\\?", "UNC", "fileserver", "share", "ref.md"].join("\\");
    const winPlainUncLeak = ["\\\\nas01", "assets", "moodboard.png"].join("\\");
    const winPlainUncEqLeak = ["\\\\nas02", "studio", "shot.mp4"].join("\\");
    const unixUsersLeak = ["", "Users", "example", "Documents", "剧本.md"].join("/");
    const unixHomeLeak = ["", "home", "example", "clips", "ref.png"].join("/");
    const unixMntLeak = ["", "mnt", "drive", "audio.wav"].join("/");
    const unixVolumesLeak = ["", "Volumes", "SSD", "board.md"].join("/");
    const unixAdjacentCnLeak = ["", "Users", "example", "tight", "scene.md"].join("/");
    const unixEqLeak = ["", "home", "example", "eq", "prop.png"].join("/");
    const tildeLeak = ["~", "Documents", "draft.md"].join("/");

    const content = [
      `主参考：${winLeakBack}。`,
      `补充：[链接](${winLeakFwd})`,
      `设备路径：${winDevLeak}）`,
      `点设备路径：${winDotLeak}`,
      `UNC 路径：${winUncDevLeak}`,
      `普通内网共享${winPlainUncLeak}，请核对`,
      `share=${winPlainUncEqLeak};`,
      `Mac 路径：${unixUsersLeak}；`,
      `Linux 路径：${unixHomeLeak}`,
      `挂载路径：${unixMntLeak}`,
      `外接盘：${unixVolumesLeak}`,
      `紧邻汉字${unixAdjacentCnLeak}”`,
      `path=${unixEqLeak},`,
      `家目录缩写：${tildeLeak}）`,
    ].join("\n");

    const leaks = findExternalPathLeaksInDocumentContent(content, winProjectRoot);
    expect(leaks).toContain(winLeakBack);
    expect(leaks).toContain(winLeakFwd);
    expect(leaks).toContain(["D:", "secret", "outline.md"].join("\\"));
    expect(leaks).toContain(["D:", "secret", "shot.md"].join("/"));
    expect(leaks).toContain(["\\\\fileserver", "share", "ref.md"].join("\\"));
    expect(leaks).toContain(winPlainUncLeak);
    expect(leaks).toContain(winPlainUncEqLeak);
    expect(leaks).toContain(unixUsersLeak);
    expect(leaks).toContain(unixHomeLeak);
    expect(leaks).toContain(unixMntLeak);
    expect(leaks).toContain(unixVolumesLeak);
    expect(leaks).toContain(unixAdjacentCnLeak);
    expect(leaks).toContain(unixEqLeak);
    expect(leaks).toContain(tildeLeak);
  });

  it("放行合法相对路径、网页 URL、时间写法与指向 projectRoot 内部的子路径（含中文引号/书名号与尾部标点），不误放行同前缀兄弟目录", () => {
    const winProjectRoot = ["E:", "studio", "my-film"].join("\\");
    const insideBack = ["E:", "studio", "my-film", "01_概念策划", "剧本.md"].join("\\");
    const insideFwd = ["E:", "studio", "my-film", "assets", "library", "references", "ref-01.png"].join("/");
    const insideDevice = ["\\\\?", "E:", "studio", "my-film", "02_世界设定", "角色.md"].join("\\");
    const siblingLeak = ["E:", "studio", "my-film-copy", "01_概念策划", "剧本.md"].join("\\");
    const unixLeakAfterUrl = ["", "Users", "example", "after-url", "leak.md"].join("/");

    const cleanContent = [
      "# 场景说明",
      "- 相对链接：[林栖](../02_世界设定/角色/林栖/00_林栖.md)",
      "- 素材库引用：assets/library/references/ref-01.png",
      "- 网页参考：https://example.com/Users/example/page 与 http://example.org/home/demo 与 [外链](https://cdn.example.net/mnt/preview/01.jpg)",
      "- 含中文符号的网页参考：https://example.com/Users/example/guide。",
      "- 时间戳：12:30/14:00",
      `- 项目内绝对路径：${insideBack}`,
      `- 引号与书名号包裹项目内路径：“${insideBack}”、「${insideFwd}」、『${insideBack}』、《${insideFwd}》、‘${insideBack}’`,
      `- 英文标点结尾项目内路径：${insideBack}, ${insideFwd}; ${insideBack}.`,
      `- 项目内设备前缀路径：${insideDevice}`,
    ].join("\n");

    expect(findExternalPathLeaksInDocumentContent(cleanContent, winProjectRoot)).toEqual([]);
    expect(findExternalPathLeaksInDocumentContent(`兄弟目录：${siblingLeak}`, winProjectRoot)).toEqual([siblingLeak]);

    // 网页 URL 屏蔽不吞掉其后紧跟中文标点的真实本地路径
    const mixedUrlAndLocal = `参考网页https://example.com/Users/example/doc，本地草稿${unixLeakAfterUrl}。`;
    expect(findExternalPathLeaksInDocumentContent(mixedUrlAndLocal, winProjectRoot)).toEqual([unixLeakAfterUrl]);

    // 普通 UNC 路径：projectRoot 为 UNC 时内部放行、外部拦截
    const uncRoot = ["\\\\fileserver", "studio", "my-film"].join("\\");
    const uncInside = ["\\\\fileserver", "studio", "my-film", "01_概念策划", "剧本.md"].join("\\");
    const uncOutside = ["\\\\fileserver", "studio", "other-film", "剧本.md"].join("\\");
    expect(findExternalPathLeaksInDocumentContent(`内部：“${uncInside}”。`, uncRoot)).toEqual([]);
    expect(findExternalPathLeaksInDocumentContent(`外部：${uncOutside}`, uncRoot)).toEqual([uncOutside]);

    // POSIX 项目根内子路径同样放行（含引号与尾部标点），外部路径照常拦截
    const posixRoot = ["", "Users", "example", "films", "rain"].join("/");
    const posixInside = ["", "Users", "example", "films", "rain", "01_概念策划", "剧本.md"].join("/");
    const posixOutside = ["", "Users", "example", "films", "other", "剧本.md"].join("/");
    expect(findExternalPathLeaksInDocumentContent(`内部：“${posixInside}”, 「${posixInside}」; ${posixInside}.`, posixRoot)).toEqual([]);
    expect(findExternalPathLeaksInDocumentContent(`外部：${posixOutside}`, posixRoot)).toEqual([posixOutside]);

    // ~/ 若展开后落在当前 projectRoot 内则放行
    const homeSubProj = path.join(os.homedir(), "avw-leak-virtual-proj");
    expect(findExternalPathLeaksInDocumentContent("内部：~/avw-leak-virtual-proj/01_概念策划/剧本.md", homeSubProj)).toEqual([]);
  });

  it("write-executor 写入 .md 前严格拦截含项目外路径的提案（code: external-path-in-document），合法相对路径可正常落盘", async () => {
    const tempParent = makeTempDir("exec");
    const projectRoot = await createProject({
      targetRoot: tempParent,
      projectName: "盘符保护测试片",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001\n\n> 所属场与组：场-001 ｜ 镜头组-001\n\n- 目标时长：5秒\n",
      "utf8",
    );
    const sbRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const sbAbs = path.join(projectRoot, sbRel);
    const sbBefore = [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 画面与动作：雨夜街头撑伞行走。",
      "",
    ].join("\n");
    writeFileSync(sbAbs, sbBefore, "utf8");

    const store = createFileProposalStore(projectRoot);
    const extWinPath = ["D:", "external-notes", "moodboard.png"].join("\\");
    const winLeakProposal = await store.save({
      title: "误写入 Windows 盘符路径",
      origin: { userMessage: "加上参考图", agentRestatement: "写入外部路径" },
      targets: [
        {
          relPath: sbRel,
          anchor: { oldText: "- 画面与动作：雨夜街头撑伞行走。" },
          newText: `- 画面与动作：雨夜街头撑伞行走，参考 ${extWinPath}`,
          reason: "测试 Windows 盘符拦截",
          baselineSha256: sha256Of(sbBefore),
        },
      ],
      requirements: { original: ["加参考"], newGoal: "写入外部路径", candidateKeeps: [], conflicts: [] },
    });
    const blockedWin = await executeProposalWrite({ projectRoot, store }, winLeakProposal, { auto: true });
    expect(blockedWin).toMatchObject({ ok: false, code: "external-path-in-document" });
    expect(readFileSync(sbAbs, "utf8")).toBe(sbBefore);

    const extUnixPath = ["", "Users", "example", "Desktop", "ref.png"].join("/");
    const unixLeakProposal = await store.save({
      title: "误写入 Unix 路径",
      origin: { userMessage: "加上参考图", agentRestatement: "写入 Unix 路径" },
      targets: [
        {
          relPath: sbRel,
          anchor: { oldText: "- 画面与动作：雨夜街头撑伞行走。" },
          newText: `- 画面与动作：雨夜街头撑伞行走，参考 ${extUnixPath}`,
          reason: "测试 Unix 路径拦截",
          baselineSha256: sha256Of(sbBefore),
        },
      ],
      requirements: { original: ["加参考"], newGoal: "写入外部路径", candidateKeeps: [], conflicts: [] },
    });
    const blockedUnix = await executeProposalWrite({ projectRoot, store }, unixLeakProposal, { auto: true });
    expect(blockedUnix).toMatchObject({ ok: false, code: "external-path-in-document" });
    expect(readFileSync(sbAbs, "utf8")).toBe(sbBefore);

    const safeProposal = await store.save({
      title: "合法相对路径更新",
      origin: { userMessage: "引用项目内参考图", agentRestatement: "写入项目内相对链接" },
      targets: [
        {
          relPath: sbRel,
          anchor: { oldText: "- 画面与动作：雨夜街头撑伞行走。" },
          newText: "- 画面与动作：雨夜街头撑伞行走（参考：../../../../assets/library/references/ref-01.png）。",
          reason: "测试合法相对路径放行",
          baselineSha256: sha256Of(sbBefore),
        },
      ],
      requirements: { original: ["加参考"], newGoal: "写入合法相对路径", candidateKeeps: [], conflicts: [] },
    });
    const allowed = await executeProposalWrite({ projectRoot, store }, safeProposal, { auto: true });
    expect(allowed.ok).toBe(true);
    expect(readFileSync(sbAbs, "utf8")).toContain("assets/library/references/ref-01.png");
  });
});
