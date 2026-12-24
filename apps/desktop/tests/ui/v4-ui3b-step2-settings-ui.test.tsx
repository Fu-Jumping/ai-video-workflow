// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Step2SettingsWorkspaceView } from "../../src/service/project/setting-entities-service.js";
import { setSettingEntityHandoff } from "../../src/ui/lib/overview-generation-client.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { installDesktopStub, okBody, resetUiState } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const CHR_1 = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const STA_1 = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
const SCN_1 = "scn-aaaaaaaaaaaaaaaaaaaaaaaa";
const ANG_1 = "ang-aaaaaaaaaaaaaaaaaaaaaaaa";
const PROP_1 = "prop-aaaaaaaaaaaaaaaaaaaaaaaa";
const STY_1 = "sty-aaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_PROP_ID = "prop-bbbbbbbbbbbbbbbbbbbbbbbb";
const NEW_STA_ID = "sta-bbbbbbbbbbbbbbbbbbbbbbbb";

function cloneWorkspace(ws: Step2SettingsWorkspaceView): Step2SettingsWorkspaceView {
  return JSON.parse(JSON.stringify(ws)) as Step2SettingsWorkspaceView;
}

function makeWorkspace(projectRoot = "/virtual-project-a"): Step2SettingsWorkspaceView {
  return {
    projectRoot,
    groups: [
      {
        category: "character",
        label: "角色",
        relPath: "02_世界设定/角色设定.md",
        entities: [
          {
            entityId: CHR_1,
            category: "character",
            name: "沈安",
            relPath: "02_世界设定/角色设定.md",
            startLine: 5,
            endLine: 14,
            fileSha256: "1".repeat(64),
            sectionSha256: "2".repeat(64),
            fields: [
              { label: "核心身份", value: "早市修伞匠", line: 7 },
              { label: "主角色", value: "是", line: 8 },
              { label: "三视图引用", value: "@沈安三视图", line: 9 },
              { label: "外观特征", value: "左手旧皮指套", line: 10 },
              { label: "关键道具", value: "黄铜修伞钳", line: 11 },
            ],
            overview: "早市修伞匠",
            basePrompt: "沈安三视图，清冷胶片光影",
            referenceToken: "@沈安三视图",
            isMain: true,
            media: {
              identityKey: `character:${CHR_1}/foundation`,
              kind: "foundation",
              selected: {
                version: 1,
                candidate: 1,
                fileName: "shenan_base_v1.png",
                relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan_base_v1.png`,
                sha256: "a".repeat(64),
                readable: true,
              },
              candidateCount: 2,
              acceptedCount: 1,
              recheckCount: 0,
              unreviewedCount: 1,
              candidates: [
                {
                  version: 1,
                  candidate: 1,
                  fileName: "shenan_base_v1.png",
                  relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan_base_v1.png`,
                  sha256: "a".repeat(64),
                  fileFound: true,
                  selected: true,
                  reviewStatus: "approved",
                  humanState: "accepted",
                },
                {
                  version: 1,
                  candidate: 2,
                  fileName: "shenan_base_v2.png",
                  relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan_base_v2.png`,
                  sha256: "b".repeat(64),
                  fileFound: true,
                  selected: false,
                  reviewStatus: "unreviewed",
                  humanState: "waiting",
                },
              ],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [
              {
                entityId: STA_1,
                category: "state",
                name: "雨夜外出",
                parentId: CHR_1,
                parentName: "沈安",
                relPath: "02_世界设定/角色设定.md",
                startLine: 15,
                endLine: 20,
                fileSha256: "1".repeat(64),
                sectionSha256: "3".repeat(64),
                fields: [{ label: "外观特征", value: "黑蓑衣加旧油布伞", line: 17 }],
                overview: "黑蓑衣加旧油布伞",
                basePrompt: "沈安雨夜外出造型",
                media: {
                  identityKey: `character:${STA_1}/state`,
                  kind: "state",
                  selected: null,
                  candidateCount: 0,
                  acceptedCount: 0,
                  recheckCount: 0,
                  unreviewedCount: 0,
                  candidates: [],
                  base: {
                    version: 1,
                    candidate: 1,
                    fileName: "shenan_base_v1.png",
                    relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan_base_v1.png`,
                    sha256: "a".repeat(64),
                  },
                  blocker: null,
                  history: [],
                },
                linkedShots: [],
              },
            ],
            linkedShots: [
              {
                shotId: "shot-001",
                label: "第 1 镜 · 早市推门",
                matchReason: "镜头引用角色三视图",
                relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
              },
            ],
          },
        ],
      },
      {
        category: "scene",
        label: "场景",
        relPath: "02_世界设定/场景设定.md",
        entities: [
          {
            entityId: SCN_1,
            category: "scene",
            name: "临河修伞铺",
            relPath: "02_世界设定/场景设定.md",
            startLine: 4,
            endLine: 10,
            fileSha256: "4".repeat(64),
            sectionSha256: "5".repeat(64),
            fields: [{ label: "空间位置", value: "早市东口临河木屋", line: 6 }],
            overview: "早市东口临河木屋",
            basePrompt: "江南早市临河木屋修伞铺",
            referenceToken: "@临河修伞铺场景图",
            needsImage: true,
            media: {
              identityKey: `scene:${SCN_1}/scene-foundation`,
              kind: "scene-foundation",
              selected: null,
              candidateCount: 0,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [
              {
                entityId: ANG_1,
                category: "angle",
                name: "檐下仰视",
                parentId: SCN_1,
                parentName: "临河修伞铺",
                relPath: "02_世界设定/场景设定.md",
                startLine: 11,
                endLine: 15,
                fileSha256: "4".repeat(64),
                sectionSha256: "6".repeat(64),
                fields: [{ label: "景别与视角", value: "低机位仰视木屋门楣", line: 13 }],
                overview: "低机位仰视木屋门楣",
                basePrompt: "木屋门楣仰拍机位",
                media: {
                  identityKey: `scene:${ANG_1}/angle`,
                  kind: "angle",
                  selected: null,
                  candidateCount: 0,
                  acceptedCount: 0,
                  recheckCount: 0,
                  unreviewedCount: 0,
                  candidates: [],
                  base: null,
                  blocker: null,
                  history: [],
                },
                linkedShots: [],
              },
            ],
            linkedShots: [],
          },
        ],
      },
      {
        category: "prop",
        label: "道具",
        relPath: "02_世界设定/道具设定.md",
        entities: [
          {
            entityId: PROP_1,
            category: "prop",
            name: "黄铜修伞钳",
            relPath: "02_世界设定/道具设定.md",
            startLine: 3,
            endLine: 8,
            fileSha256: "7".repeat(64),
            sectionSha256: "8".repeat(64),
            fields: [{ label: "道具概述", value: "传家老式弯嘴钳", line: 5 }],
            overview: "传家老式弯嘴钳",
            basePrompt: "氧化黄铜弯嘴钳",
            referenceToken: "",
            media: {
              identityKey: `prop:${PROP_1}/prop`,
              kind: "prop",
              selected: null,
              candidateCount: 0,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [],
            linkedShots: [],
          },
        ],
      },
      {
        category: "style",
        label: "风格",
        relPath: "02_世界设定/风格设定.md",
        entities: [
          {
            entityId: STY_1,
            category: "style",
            name: "青灰胶片影调",
            relPath: "02_世界设定/风格设定.md",
            startLine: 3,
            endLine: 8,
            fileSha256: "9".repeat(64),
            sectionSha256: "0".repeat(64),
            fields: [{ label: "风格基调", value: "低饱和青灰散射光", line: 5 }],
            overview: "低饱和青灰散射光",
            basePrompt: "35mm cyan overcast natural lighting",
            referenceToken: "",
            media: {
              identityKey: `style:${STY_1}/style`,
              kind: "style",
              selected: null,
              candidateCount: 0,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [],
            linkedShots: [],
          },
        ],
      },
    ],
    documents: [
      { relPath: "02_世界设定/角色设定.md", title: "角色设定", content: "# 角色设定\n\n## 沈安\n", sha256: "1".repeat(64), defaultCategory: "character" },
      { relPath: "02_世界设定/场景设定.md", title: "场景设定", content: "# 场景设定\n\n## 临河修伞铺\n", sha256: "4".repeat(64), defaultCategory: "scene" },
    ],
    entityCount: 4,
    variantCount: 2,
    warnings: [],
  };
}

function visibleTextExcludingDetails(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details").forEach((el) => el.remove());
  return clone.textContent ?? "";
}

beforeEach(() => {
  resetUiState();
  window.location.hash = "#/settings";
  window.scrollTo = vi.fn();
  installZeroExternalProbe();
});

afterEach(() => {
  cleanup();
  resetUiState();
  expectNoExternalCalls();
  restoreZeroExternalProbe();
});

describe("UI-3B 第 2 步三栏工作台完整交互验证", () => {
  it("呈现 4 类目录与嵌套状态/角度树，完成新建道具、增删状态、未保存与直写冲突解决、安全改名及隐私口径检查", async () => {
    const state = {
      ws: makeWorkspace(),
      conflictOnce: true,
    };
    const recordedCalls: Array<{ method: string; path: string; body?: unknown }> = [];

    const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      recordedCalls.push({ method, path: reqPath, body });
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        return okBody(cloneWorkspace(state.ws));
      }
      if (method === "GET" && reqPath === "/api/generation/platform-status") {
        return okBody({
          activePlatform: "mock",
          effectivePlatform: "mock",
          libtvReady: false,
          configured: false,
          message: "本地模拟测试渠道",
        });
      }
      if (method === "GET" && reqPath === "/api/project/generation-config") {
        return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      }
      if (method === "GET" && reqPath === "/api/project/references") {
        return okBody({ items: [], counts: {}, orphans: [] });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) {
        const query = new URLSearchParams(reqPath.slice(reqPath.indexOf("?") + 1));
        const kind = query.get("kind") ?? "foundation";
        const stableId = query.get("stableId") ?? CHR_1;
        for (const group of state.ws.groups) {
          for (const ent of group.entities) {
            if (ent.entityId === stableId) {
              return okBody({
                kind,
                stableId,
                identityKey: ent.media.identityKey,
                baseIdentityKey: null,
                base: null,
                own: {
                  identityKey: ent.media.identityKey,
                  selected: ent.media.selected ? { ...ent.media.selected, absolutePath: ent.media.selected.relativePath } : null,
                  candidates: ent.media.candidates,
                },
                history: [],
                blocker: null,
              });
            }
          }
        }
        return okBody({ kind, stableId, identityKey: `${kind}:${stableId}`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/create") {
        const req = body as { category: "prop"; name: string; overview?: string };
        state.ws.groups[2]!.entities.push({
          entityId: NEW_PROP_ID,
          category: "prop",
          name: req.name,
          relPath: "02_世界设定/道具设定.md",
          startLine: 10,
          endLine: 15,
          fileSha256: "7".repeat(64),
          sectionSha256: "c".repeat(64),
          fields: [{ label: "道具概述", value: req.overview ?? "", line: 12 }],
          overview: req.overview ?? "",
          basePrompt: req.name,
          referenceToken: "",
          media: {
            identityKey: `prop:${NEW_PROP_ID}/prop`,
            kind: "prop",
            selected: null,
            candidateCount: 0,
            acceptedCount: 0,
            recheckCount: 0,
            unreviewedCount: 0,
            candidates: [],
            base: null,
            blocker: null,
            history: [],
          },
          variants: [],
          linkedShots: [],
        });
        return okBody({
          entityId: NEW_PROP_ID,
          category: req.category,
          name: req.name,
          relPath: "02_世界设定/道具设定.md",
          sha256: "c".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-create.json",
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/variant/add") {
        const req = body as { parentId: string; kind: "state"; name: string; overview?: string };
        const parent = state.ws.groups[0]!.entities.find((e) => e.entityId === req.parentId)!;
        parent.variants.push({
          entityId: NEW_STA_ID,
          category: "state",
          name: req.name,
          parentId: parent.entityId,
          parentName: parent.name,
          relPath: parent.relPath,
          startLine: 22,
          endLine: 26,
          fileSha256: "1".repeat(64),
          sectionSha256: "d".repeat(64),
          fields: [{ label: "外观特征", value: req.overview ?? "", line: 24 }],
          overview: req.overview ?? "",
          basePrompt: req.name,
          media: {
            identityKey: `character:${NEW_STA_ID}/state`,
            kind: "state",
            selected: null,
            candidateCount: 0,
            acceptedCount: 0,
            recheckCount: 0,
            unreviewedCount: 0,
            candidates: [],
            base: null,
            blocker: null,
            history: [],
          },
          linkedShots: [],
        });
        return okBody({
          entityId: NEW_STA_ID,
          parentId: req.parentId,
          category: "state",
          name: req.name,
          relPath: parent.relPath,
          fileSha256: "1".repeat(64),
          sectionSha256: "d".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-var-add.json",
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/variant/delete") {
        const req = body as { entityId: string };
        for (const ent of state.ws.groups[0]!.entities) {
          ent.variants = ent.variants.filter((v) => v.entityId !== req.entityId);
        }
        return okBody({
          deletedEntityId: req.entityId,
          parentId: CHR_1,
          relPath: "02_世界设定/角色设定.md",
          fileSha256: "1".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-var-del.json",
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/save") {
        const req = body as { entityId: string; resolution?: "check" | "overwrite"; overview?: string };
        if (state.conflictOnce && req.resolution !== "overwrite") {
          state.conflictOnce = false;
          return {
            status: 409,
            body: {
              ok: false,
              error: {
                code: "setting-conflict",
                message: "磁盘内容已被外部更新",
                details: {
                  entityId: req.entityId,
                  relPath: "02_世界设定/角色设定.md",
                  expectedSectionSha256: "2".repeat(64),
                  currentSectionSha256: "e".repeat(64),
                  expectedFileSha256: null,
                  currentFileSha256: "1".repeat(64),
                  diskSectionText: "## 沈安\n- 概述：外部版本描述",
                  diskFields: [],
                  proposedSectionText: `## 沈安\n- 概述：${req.overview ?? ""}`,
                },
              },
            },
          };
        }
        const ent = state.ws.groups[0]!.entities[0]!;
        if (req.overview !== undefined) ent.overview = req.overview;
        return okBody({
          entityId: req.entityId,
          relPath: "02_世界设定/角色设定.md",
          fileSha256: "f".repeat(64),
          sectionSha256: "e".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-save.json",
          sectionText: `## 沈安\n- 概述：${req.overview ?? ""}`,
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings/rename-preview") {
        const req = body as { entityId: string; newName: string };
        return okBody({
          previewId: "srp-ui3b-1",
          entityId: req.entityId,
          category: "character",
          oldName: "沈安",
          newName: req.newName,
          totalReplacements: 2,
          skippedAutoMatches: 3,
          files: [
            {
              relPath: "02_世界设定/角色设定.md",
              beforeSha256: "1".repeat(64),
              afterSha256: "2".repeat(64),
              occurrenceCount: 2,
              isStep2Declaration: true,
              snippets: [],
            },
          ],
          notes: [],
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings/rename-apply") {
        const req = body as { previewId?: string; expectedFingerprints?: Record<string, string> };
        expect(req.previewId).toBe("srp-ui3b-1");
        expect(req.expectedFingerprints).toEqual({ "02_世界设定/角色设定.md": "1".repeat(64) });
        state.ws.groups[0]!.entities[0]!.name = "沈墨安";
        return okBody({
          previewId: "srp-ui3b-1",
          snapshotId: "snap-rename-1",
          snapshotRelPath: ".cranefilm/snapshots/setting-rename/snap-rename-1.json",
          entityId: CHR_1,
          oldName: "沈安",
          newName: "沈墨安",
          updatedFiles: [{ relPath: "02_世界设定/角色设定.md", occurrenceCount: 2, beforeSha256: "1".repeat(64), afterSha256: "2".repeat(64) }],
          skippedAutoMatches: 3,
          assembledOk: true,
          assembleIssues: [],
          notes: [],
        });
      }
      return okBody({});
    });

    installDesktopStub({ apiRequest });
    const { container } = render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // 1. 4 类目录与左栏子状态节点均正确呈现，无任何裸露 24 位 hex ID / shot-001 / .md 路径、无 src=""
    expect(screen.getByTestId("settings-group-character")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-scene")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-prop")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-style")).toBeInTheDocument();
    expect(screen.getByTestId(`settings-variant-${STA_1}`)).toBeInTheDocument();

    const cleanText = visibleTextExcludingDetails(container);
    expect(cleanText).not.toMatch(/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/u);
    expect(cleanText).not.toMatch(/\bshot-\d{3}\b/u);
    expect(cleanText).not.toMatch(/\.md\b/u);
    container.querySelectorAll("img").forEach((img) => {
      expect(img.getAttribute("src")).not.toBe("");
    });

    // 2. 新建道具
    fireEvent.click(screen.getByTestId("settings-create-prop"));
    fireEvent.change(await screen.findByTestId("settings-create-name"), { target: { value: "黄铜袖扣" } });
    fireEvent.click(screen.getByTestId("settings-create-submit"));
    expect(await screen.findByTestId(`settings-entry-${NEW_PROP_ID}`)).toBeInTheDocument();

    // 3. 切回沈安，新增与删除子状态（支持 Escape 关闭测试）
    fireEvent.click(screen.getByTestId(`settings-entry-${CHR_1}`));
    fireEvent.click(await screen.findByTestId("settings-variant-add-open"));
    expect(await screen.findByTestId("settings-variant-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("settings-variant-dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("settings-variant-add-open"));
    fireEvent.change(await screen.findByTestId("settings-variant-name-input"), { target: { value: "早市摆摊" } });
    fireEvent.click(screen.getByTestId("settings-variant-add-submit"));
    expect(await screen.findByTestId(`settings-variant-${NEW_STA_ID}`)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`settings-variant-del-${NEW_STA_ID}`));
    fireEvent.click(await screen.findByTestId("settings-variant-delete-confirm"));
    await waitFor(() => expect(screen.queryByTestId(`settings-variant-${NEW_STA_ID}`)).not.toBeInTheDocument());

    // 4. 修改概述触发未保存 dot & 离开拦截 -> 直接保存遇 409 三方冲突 -> 强制覆盖保存成功
    fireEvent.change(screen.getByLabelText("概述"), { target: { value: "新版手艺人概述" } });
    expect(screen.getByTestId("settings-edit-status")).toHaveTextContent("未保存");
    fireEvent.click(screen.getByTestId("settings-write-formal"));

    const conflictDlg = await screen.findByTestId("settings-conflict-dialog");
    expect(conflictDlg).toHaveTextContent("外部版本描述");
    expect(conflictDlg).toHaveTextContent("新版手艺人概述");
    fireEvent.click(screen.getByTestId("settings-conflict-overwrite"));
    await waitFor(() => expect(screen.queryByTestId("settings-conflict-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已保存");

    // 5. 安全改名弹窗与防误伤说明
    fireEvent.click(screen.getByTestId("settings-rename-open"));
    const renameDlg = await screen.findByTestId("settings-rename-dialog");
    fireEvent.change(within(renameDlg).getByTestId("settings-rename-input"), { target: { value: "沈墨安" } });
    fireEvent.click(within(renameDlg).getByTestId("settings-rename-preview-btn"));
    expect(await within(renameDlg).findByTestId("settings-rename-preview-list")).toHaveTextContent("跳过同名 3 处");
    fireEvent.click(within(renameDlg).getByTestId("settings-rename-apply-btn"));
    await waitFor(() => expect(screen.queryByTestId("settings-rename-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("settings-write-status")).toHaveTextContent("沈墨安");

    // 6. 右栏灯箱预览（含 Escape 关闭）与关联镜头直达 Step 3
    fireEvent.click(screen.getByTestId("settings-image-人物基底图"));
    expect(await screen.findByTestId("settings-zoom-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("settings-zoom-dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("settings-jump-shot-shot-001"));
    expect(window.location.hash).toBe("#/storyboard?shot=shot-001");
  });

  it("跨页交接自动定位角度并可在候选面板设为定妆", async () => {
    const ws = makeWorkspace();
    ws.groups[0]!.entities[0]!.variants[0]!.media.candidates = [...ws.groups[0]!.entities[0]!.media.candidates];
    let platformMode: "libtv" | "mock" = "libtv";
    const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];

    const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      apiCalls.push({ method, path: reqPath, body });
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        return okBody(cloneWorkspace(ws));
      }
      if (method === "GET" && reqPath === "/api/generation/platform-status") {
        return okBody({
          activePlatform: platformMode,
          effectivePlatform: platformMode,
          libtvReady: platformMode === "libtv",
          configured: platformMode === "libtv",
          message: platformMode === "libtv" ? "LibTV 已绑定" : "测试模拟渠道",
        });
      }
      if (method === "GET" && reqPath === "/api/project/generation-config") {
        return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      }
      if (method === "GET" && reqPath === "/api/project/references") {
        return okBody({ items: [], counts: {}, orphans: [] });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) {
        return okBody({
          kind: "foundation",
          stableId: CHR_1,
          identityKey: `character:${CHR_1}/foundation`,
          baseIdentityKey: null,
          base: null,
          own: {
            identityKey: `character:${CHR_1}/foundation`,
            selected: null,
            candidates: ws.groups[0]!.entities[0]!.media.candidates,
          },
          history: [],
          blocker: null,
        });
      }
      if (method === "POST" && reqPath === "/api/project/references/ref-pad-1/crop") {
        const latestCrop = {
          id: "crop-latest-1",
          rect: { x: 0, y: 0, width: 256, height: 256 },
          relativePath: ".cranefilm/cache/crops/cropped-final.png",
          sha256: "d".repeat(64),
          createdAt: "2026-12-09T00:00:00.000Z",
        };
        return okBody({
          crop: latestCrop,
          item: {
            id: "ref-pad-1",
            fileName: `${CHR_1}_v001_c09.png`,
            relativePath: "outputs/references/library/pad_cloak.png",
            sha256: "c".repeat(64),
            width: 512,
            height: 512,
            mime: "image/png",
            intent: "outfit",
            strength: "balanced",
            crops: [latestCrop],
          },
        });
      }
      if (method === "POST" && reqPath === "/api/project/setting-generation/plan") {
        return okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, model: "lib-image-2", prompt: "ok", params: {}, references: [], expectedCount: 1 });
      }
      if (method === "POST" && reqPath === "/api/generation/batches/prepare") {
        return okBody({
          id: "batch-ui3b",
          createdAt: "2026-12-09T00:00:00.000Z",
          fingerprint: "f".repeat(64),
          items: [{ objectId: CHR_1, category: "character", purpose: "foundation", prompt: "test", count: 1, platform: platformMode, model: "lib-image-2", references: [] }],
          totalCount: 1,
          estimatedAmount: platformMode === "libtv" ? 5 : 0,
          batchLimit: 50,
          concurrencyLimit: 4,
          costKind: platformMode === "libtv" ? "credits" : "simulated",
          costDescription: platformMode === "libtv" ? "真实点数" : "模拟不扣费",
        });
      }
      if (method === "POST" && reqPath === "/api/media/select") {
        return okBody({});
      }
      if (method === "POST" && reqPath === "/api/media/review") {
        return okBody({});
      }
      return okBody({});
    });

    installDesktopStub({ apiRequest });
    setSettingEntityHandoff(ANG_1);

    render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // 跨步交接应自动定位父场景与对应角度 ANG_1 并高亮
    expect(screen.getByTestId(`settings-state-tab-${ANG_1}`)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId(`settings-variant-${ANG_1}`)).toHaveClass("avw-ref-pulse");

    // 切换到人物 CHR_1，验证待挑选候选面板（设为定妆 / 当作垫图）
    fireEvent.click(screen.getByTestId(`settings-entry-${CHR_1}`));
    expect(await screen.findByTestId("settings-candidates-panel")).toBeInTheDocument();
    const adoptBtns = screen.getAllByTestId("settings-candidate-adopt");
    fireEvent.click(adoptBtns[1]!);
    await waitFor(() => expect(apiCalls.some((c) => c.path === "/api/project/setting-media/adopt")).toBe(true));
  });

  it("切换 projectRoot 时保持加载占位并丢弃旧项目在途延迟响应（防竞态闪烁）", async () => {
    let resolveProjectA: ((val: ReturnType<typeof okBody>) => void) | null = null;
    const apiRequest = vi.fn((method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        if (!resolveProjectA) {
          return new Promise((resolve) => {
            resolveProjectA = resolve;
          });
        }
        return Promise.resolve(okBody(makeWorkspace("/virtual-project-b")));
      }
      return Promise.resolve(okBody({ items: [], counts: {}, orphans: [], model: "lib-image-2", settings: {}, targets: {} }));
    });

    installDesktopStub({ apiRequest });
    const { rerender } = render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(screen.getByTestId("settings-loading")).toBeInTheDocument();

    // 中途切换到项目 B
    rerender(<SettingsWorkspace projectRoot="/virtual-project-b" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // 迟到的项目 A 响应若到达（哪怕带不同角色名称），绝不能覆盖项目 B 当前视图
    const staleWs = makeWorkspace("/virtual-project-a");
    staleWs.groups[0]!.entities[0]!.name = "过期项目A人物";
    await act(async () => {
      resolveProjectA?.(okBody(staleWs));
      await Promise.resolve();
    });
    expect(screen.queryByText("过期项目A人物")).not.toBeInTheDocument();
  });

  it("Blocker 1 & Major 3 & Minor 1/2/6 回归：提示词保存不被旧 basePrompt 覆盖、子项改名走安全改名、警告展示、防误切换与新增属性", async () => {
    const ws = makeWorkspace();
    ws.warnings = ["检测到一条设定提醒"];
    ws.groups[0]!.entities[0]!.fields.push({
      label: "基础外观提示词",
      value: "沈安三视图，清冷胶片光影",
      line: 12,
    });
    const saveCalls: Array<{ entityId: string; name?: string; basePrompt?: string; fields?: Array<{ label: string; value: string }> }> = [];
    const renamePreviews: Array<{ entityId: string; newName: string }> = [];

    const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        return okBody(cloneWorkspace(ws));
      }
      if (method === "GET" && reqPath === "/api/generation/platform-status") {
        return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" });
      }
      if (method === "GET" && reqPath === "/api/project/generation-config") {
        return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      }
      if (method === "GET" && reqPath === "/api/project/references") {
        return okBody({ items: [], counts: {}, orphans: [] });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) {
        return okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/save") {
        const req = body as { entityId: string; name?: string; basePrompt?: string; fields?: Array<{ label: string; value: string }> };
        saveCalls.push(req);
        const charEnt = ws.groups[0]!.entities[0]!;
        if (req.entityId === CHR_1 && req.fields) {
          for (const upd of req.fields) {
            const existing = charEnt.fields.find((f) => f.label === upd.label);
            if (existing) existing.value = upd.value;
            else charEnt.fields.push({ label: upd.label, value: upd.value, line: 99 });
            if (upd.label === "基础外观提示词") charEnt.basePrompt = upd.value;
          }
        }
        return okBody({
          entityId: req.entityId,
          relPath: "02_世界设定/角色设定.md",
          fileSha256: "f".repeat(64),
          sectionSha256: "e".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-save.json",
          sectionText: "",
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings/rename-preview") {
        const req = body as { entityId: string; newName: string };
        renamePreviews.push(req);
        return okBody({
          previewId: "srp-var-1",
          entityId: req.entityId,
          category: "state",
          oldName: "工作时",
          newName: req.newName,
          totalReplacements: 1,
          skippedAutoMatches: 0,
          files: [{ relPath: "02_世界设定/角色设定.md", beforeSha256: "1".repeat(64), afterSha256: "2".repeat(64), occurrenceCount: 1, isStep2Declaration: true, snippets: [] }],
          notes: [],
        });
      }
      return okBody({});
    });

    installDesktopStub({ apiRequest });
    render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // Minor 1: 展示 warnings 文本
    expect(screen.getByTestId("settings-warnings")).toHaveTextContent("检测到一条设定提醒");

    // Blocker 1 & Minor 6: 修改主实体提示词 + 新增基础属性/子属性后直写保存
    fireEvent.change(screen.getByLabelText("基础外观提示词"), { target: { value: "新修改外观提示词：雨夜执伞三视图" } });
    fireEvent.click(screen.getByTestId("settings-add-base-field"));
    const customBase = screen.getByLabelText(/^补充特征/u);
    fireEvent.change(customBase, { target: { value: "左眉梢小疤痕" } });

    fireEvent.click(screen.getByTestId("settings-add-sub-field"));
    const customSub = screen.getByLabelText(/补充细节/u);
    fireEvent.change(customSub, { target: { value: "袖口沾少量泥渍" } });

    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已保存"));

    const parentSave = saveCalls.find((c) => c.entityId === CHR_1);
    expect(parentSave?.basePrompt).toBeUndefined();
    expect(parentSave?.fields).toEqual(expect.arrayContaining([
      { label: "基础外观提示词", value: "新修改外观提示词：雨夜执伞三视图" },
      expect.objectContaining({ value: "左眉梢小疤痕" }),
    ]));
    const subSave = saveCalls.find((c) => c.entityId === STA_1);
    expect(subSave?.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: "袖口沾少量泥渍" }),
    ]));
    expect(screen.getByLabelText("基础外观提示词")).toHaveValue("新修改外观提示词：雨夜执伞三视图");

    // Minor 2: 未保存切左侧目录树点取消时，不提前展开目标或修改选中状态
    fireEvent.change(screen.getByLabelText("概述"), { target: { value: "待取消未保存改动" } });
    fireEvent.click(screen.getByTestId(`settings-entry-${SCN_1}`));
    expect(await screen.findByTestId("settings-leave-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("settings-leave-continue"));
    await waitFor(() => expect(screen.queryByTestId("settings-leave-dialog")).not.toBeInTheDocument());
    expect(screen.queryByTestId(`settings-variant-${ANG_1}`)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("settings-discard"));

    // Major 3: 修改子状态名称点保存，不走静默 save 改名，必须触发「安全改名」弹窗预览
    saveCalls.length = 0;
    fireEvent.change(screen.getByLabelText("状态名称"), { target: { value: "雨水打湿后" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    const renameDlg = await screen.findByTestId("settings-rename-dialog");
    expect(renameDlg).toHaveTextContent("雨夜外出");
    expect(saveCalls.some((c) => c.name !== undefined)).toBe(false);
    expect(renamePreviews).toEqual([{ entityId: STA_1, newName: "雨水打湿后" }]);
  });

  it("Major 1 & Major 2 & Minor 4/5 回归：基底+垫图序号 {{Image 2}}、全量模型参数透传、切条目清快照且不露 24 位 hex 文件名", async () => {
    const ws = makeWorkspace();
    const hexBaseName = `${CHR_1}_v001_c01.png`;
    ws.groups[0]!.entities[0]!.media.selected = {
      version: 1,
      candidate: 1,
      fileName: hexBaseName,
      relativePath: `outputs/references/角色/${CHR_1}/foundation/${hexBaseName}`,
      sha256: "a".repeat(64),
      readable: true,
    };
    ws.groups[0]!.entities[0]!.media.candidates = [
      {
        version: 1,
        candidate: 1,
        fileName: hexBaseName,
        relativePath: `outputs/references/角色/${CHR_1}/foundation/${hexBaseName}`,
        sha256: "a".repeat(64),
        fileFound: true,
        selected: true,
        reviewStatus: "approved",
        humanState: "accepted",
      },
    ];
    ws.groups[0]!.entities[0]!.variants[0]!.media = {
      identityKey: `character:${STA_1}/state`,
      kind: "state",
      selected: null,
      candidateCount: 1,
      acceptedCount: 0,
      recheckCount: 0,
      unreviewedCount: 1,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: `${STA_1}_v001_c01.png`,
          relativePath: `outputs/references/角色/${STA_1}/state/${STA_1}_v001_c01.png`,
          sha256: "b".repeat(64),
          fileFound: true,
          selected: false,
          reviewStatus: "unreviewed",
          humanState: "waiting",
        },
      ],
      base: ws.groups[0]!.entities[0]!.media.selected,
      blocker: null,
      history: [],
    };

    const planCalls: Array<Record<string, unknown>> = [];
    const prepareCalls: Array<Record<string, unknown>> = [];

    const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        return okBody(cloneWorkspace(ws));
      }
      if (method === "GET" && reqPath === "/api/generation/platform-status") {
        return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" });
      }
      if (method === "GET" && reqPath === "/api/project/generation-config") {
        return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/references")) {
        return okBody({
          items: [
            {
              id: "ref-pad-1",
              fileName: `${CHR_1}_v001_c09.png`,
              relativePath: "outputs/references/library/pad_cloak.png",
              sha256: "c".repeat(64),
              width: 512,
              height: 512,
              mime: "image/png",
              intent: "outfit",
              strength: "balanced",
              crops: [],
            },
          ],
          counts: {},
          orphans: [],
        });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) {
        const q = new URLSearchParams(reqPath.slice(reqPath.indexOf("?") + 1));
        const kind = q.get("kind") ?? "foundation";
        const stableId = q.get("stableId") ?? CHR_1;
        if (stableId === STA_1) {
          return okBody({
            kind: "state",
            stableId: STA_1,
            identityKey: `character:${STA_1}/state`,
            baseIdentityKey: `character:${CHR_1}/foundation`,
            base: ws.groups[0]!.entities[0]!.media.selected,
            own: {
              identityKey: `character:${STA_1}/state`,
              selected: null,
              candidates: ws.groups[0]!.entities[0]!.variants[0]!.media.candidates,
            },
            history: [],
            blocker: null,
          });
        }
        return okBody({
          kind,
          stableId,
          identityKey: `${kind}:${stableId}`,
          baseIdentityKey: null,
          base: null,
          own: { identityKey: `${kind}:${stableId}`, selected: null, candidates: stableId === CHR_1 ? ws.groups[0]!.entities[0]!.media.candidates : [] },
          history: [],
          blocker: null,
        });
      }
      if (method === "POST" && reqPath === "/api/project/references/ref-pad-1/crop") {
        const latestCrop = {
          id: "crop-latest-1",
          rect: { x: 0, y: 0, width: 256, height: 256 },
          relativePath: ".cranefilm/cache/crops/cropped-final.png",
          sha256: "d".repeat(64),
          createdAt: "2026-12-09T00:00:00.000Z",
        };
        return okBody({
          crop: latestCrop,
          item: {
            id: "ref-pad-1",
            fileName: `${CHR_1}_v001_c09.png`,
            relativePath: "outputs/references/library/pad_cloak.png",
            sha256: "c".repeat(64),
            width: 512,
            height: 512,
            mime: "image/png",
            intent: "outfit",
            strength: "balanced",
            crops: [latestCrop],
          },
        });
      }
      if (method === "POST" && reqPath === "/api/project/setting-generation/plan") {
        planCalls.push(body as Record<string, unknown>);
        return okBody({ kind: "state", stableId: STA_1, identityKey: `character:${STA_1}/state`, baseIdentityKey: `character:${CHR_1}/foundation`, model: "lib-image-2", prompt: "ok", params: {}, references: [], expectedCount: 1 });
      }
      if (method === "POST" && reqPath === "/api/generation/batches/prepare") {
        prepareCalls.push(body as Record<string, unknown>);
        return okBody({
          id: "batch-major12",
          createdAt: "2026-12-09T00:00:00.000Z",
          fingerprint: "f".repeat(64),
          items: [{ objectId: STA_1, category: "character", purpose: "state", prompt: "test", count: 1, platform: "mock", model: "lib-image-2", references: [] }],
          totalCount: 1,
          estimatedAmount: 0,
          batchLimit: 50,
          concurrencyLimit: 4,
          costKind: "simulated",
          costDescription: "模拟不扣费",
        });
      }
      return okBody({});
    });

    installDesktopStub({ apiRequest });
    const { container } = render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // Minor 5: 右栏主卡与正文（<details>外）绝不直接露出含 24 位 hex 的技术文件名，但排错区保留
    expect(visibleTextExcludingDetails(container)).not.toContain(hexBaseName);
    expect(screen.getByTestId("settings-tech-details")).toHaveTextContent(hexBaseName);

    // F-03: 折叠左栏目录使用统一 is-collapsed-desktop 并保持 toggle 可再次展开
    fireEvent.click(screen.getByTestId("settings-directory-toggle"));
    expect(screen.getByTestId("settings-list")).toHaveClass("is-collapsed-desktop");
    expect(screen.getByTestId("settings-directory-toggle")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByTestId("settings-directory-toggle"));
    expect(screen.getByTestId("settings-list")).not.toHaveClass("is-collapsed-desktop");
  });

  it("Minor 1 & Minor 3 & Minor 6 回归：同时改主名与子名清暂存并排队依次安全改名；空状态呈现 warnings 与完整弹窗；窄窗跨步交接自动下钻", async () => {
    // Minor 3: 空状态渲染 warnings + 完整弹窗
    const emptyWs: Step2SettingsWorkspaceView = {
      projectRoot: "/virtual-empty",
      groups: [
        { category: "character", label: "角色", relPath: "02_世界设定/角色设定.md", entities: [] },
        { category: "scene", label: "场景", relPath: "02_世界设定/场景设定.md", entities: [] },
        { category: "prop", label: "道具", relPath: "02_世界设定/道具设定.md", entities: [] },
        { category: "style", label: "风格", relPath: "02_世界设定/风格设定.md", entities: [] },
      ],
      documents: [],
      entityCount: 0,
      variantCount: 0,
      warnings: ["空目录解析提醒"],
    };
    const emptyReq = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") return okBody(emptyWs);
      if (method === "GET" && reqPath === "/api/generation/platform-status") return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "" });
      if (method === "GET" && reqPath === "/api/project/generation-config") return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      return okBody({ items: [], counts: {}, orphans: [] });
    });

    installDesktopStub({ apiRequest: emptyReq });
    render(<SettingsWorkspace projectRoot="/virtual-empty" />);
    expect(await screen.findByTestId("settings-warnings")).toHaveTextContent("空目录解析提醒");
    fireEvent.click(screen.getByTestId("settings-create-character"));
    const createDlg = await screen.findByTestId("settings-create-dialog");
    expect(within(createDlg).getByText("主角色")).toBeInTheDocument();
    expect(within(createDlg).getByLabelText("新建设定提示词")).toBeInTheDocument();

    // Minor 1: 同时修改主实体名与子状态名，保存后先清热退暂存再依次排队安全改名
    cleanup();
    resetUiState();
    const ws = makeWorkspace();
    const multiReq = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") return okBody(cloneWorkspace(ws));
      if (method === "GET" && reqPath === "/api/generation/platform-status") return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "" });
      if (method === "GET" && reqPath === "/api/project/generation-config") return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      if (method === "GET" && reqPath.startsWith("/api/project/references")) return okBody({ items: [], counts: {}, orphans: [] });
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) return okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
      if (method === "POST" && reqPath === "/api/project/settings/rename-preview") {
        const req = body as { entityId: string; newName: string };
        return okBody({
          previewId: `srp-${req.entityId}`,
          entityId: req.entityId,
          category: req.entityId === CHR_1 ? "character" : "state",
          oldName: req.entityId === CHR_1 ? "沈安" : "雨夜外出",
          newName: req.newName,
          totalReplacements: 1,
          skippedAutoMatches: 0,
          files: [{ relPath: "02_世界设定/角色设定.md", beforeSha256: "1".repeat(64), afterSha256: "2".repeat(64), occurrenceCount: 1, isStep2Declaration: true, snippets: [] }],
          notes: [],
        });
      }
      if (method === "POST" && reqPath === "/api/project/settings/rename-apply") {
        const req = body as { previewId: string };
        const isChar = req.previewId === `srp-${CHR_1}`;
        if (isChar) ws.groups[0]!.entities[0]!.name = "沈安新版";
        else ws.groups[0]!.entities[0]!.variants[0]!.name = "雨夜新状态";
        return okBody({
          entityId: isChar ? CHR_1 : STA_1,
          oldName: isChar ? "沈安" : "雨夜外出",
          newName: isChar ? "沈安新版" : "雨夜新状态",
          totalReplacements: 1,
          skippedAutoMatches: 0,
          updatedFiles: ["02_世界设定/角色设定.md"],
          snapshotRelPath: ".cranefilm/snapshots/rename/r1.json",
        });
      }
      return okBody({});
    });
    installDesktopStub({ apiRequest: multiReq });
    render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    await screen.findByTestId("settings-workspace");
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "沈安新版" } });
    fireEvent.change(screen.getByLabelText("状态名称"), { target: { value: "雨夜新状态" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));

    const firstDlg = await screen.findByTestId("settings-rename-dialog");
    expect(firstDlg).toHaveTextContent("沈安");
    expect(screen.queryByText(/已恢复未正式保存的本地草稿/u)).not.toBeInTheDocument();
    fireEvent.click(within(firstDlg).getByTestId("settings-rename-apply-btn"));

    await waitFor(() => {
      const dlg = screen.getByTestId("settings-rename-dialog");
      expect(dlg).toHaveTextContent("雨夜外出");
    });
    fireEvent.click(within(screen.getByTestId("settings-rename-dialog")).getByTestId("settings-rename-apply-btn"));
    await waitFor(() => expect(screen.queryByTestId("settings-rename-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("settings-write-status")).toHaveTextContent("雨夜新状态");

    // Minor 6: 窄窗模式下跨步交接自动下钻详情页
    cleanup();
    resetUiState();
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockNarrowResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 600 } as DOMRectReadOnly } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    };
    try {
      const narrowWs = makeWorkspace();
      const narrowReq = vi.fn(async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath === "/api/project/settings-entities") return okBody(narrowWs);
        if (method === "GET" && reqPath === "/api/generation/platform-status") return okBody({ mounted: false, available: false, providerId: null, displayName: "外部创作模式", statusMessage: "" });
        if (method === "GET" && reqPath === "/api/project/generation-config") return okBody({ model: "lib-image-2", settings: {}, targets: {} });
        return okBody({ items: [], counts: {}, orphans: [] });
      });
      installDesktopStub({ apiRequest: narrowReq });
      setSettingEntityHandoff(SCN_1);
      render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
      const panes = await screen.findByTestId("settings-panes");
      await waitFor(() => {
        expect(panes).toHaveAttribute("data-narrow", "true");
        expect(panes).toHaveAttribute("data-drilled", "true");
      });
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("V6-R1B F-P0-04 UI 回归：带括号提示词原地保存不发旧 basePrompt、多概述仅改命中项不覆写空间位置、嵌套括号键名正确拆分并原样写回", async () => {
    const ws = makeWorkspace();
    ws.groups[0]!.entities[0]!.fields = [
      { label: "核心身份与概述（简版）", value: "早市修伞匠", line: 7 },
      { label: "主角色", value: "是", line: 8 },
      { label: "三视图引用", value: "@沈安三视图", line: 9 },
      { label: "随身物件（示例：折扇）", value: "竹骨折扇", line: 10 },
      { label: "服装（日常（春季））与配饰", value: "深灰布衫配旧皮指套", line: 11 },
      { label: "基础外观提示词（中文）", value: "旧外观提示词", line: 12 },
    ];
    ws.groups[0]!.entities[0]!.overview = "早市修伞匠";
    ws.groups[0]!.entities[0]!.basePrompt = "旧外观提示词";

    ws.groups[1]!.entities[0]!.fields = [
      { label: "空间概述", value: "二层临河木结构修伞铺", line: 6 },
      { label: "空间位置", value: "早市东口青石桥头", line: 7 },
    ];
    ws.groups[1]!.entities[0]!.overview = "二层临河木结构修伞铺";

    const saveCalls: Array<{
      entityId: string;
      overview?: string;
      basePrompt?: string;
      fields?: Array<{ label: string; value: string }>;
    }> = [];

    const apiRequest = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      if (method === "GET" && reqPath === "/api/project/settings-entities") {
        return okBody(cloneWorkspace(ws));
      }
      if (method === "GET" && reqPath === "/api/generation/platform-status") {
        return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" });
      }
      if (method === "GET" && reqPath === "/api/project/generation-config") {
        return okBody({ model: "lib-image-2", settings: {}, targets: {} });
      }
      if (method === "GET" && reqPath === "/api/project/references") {
        return okBody({ items: [], counts: {}, orphans: [] });
      }
      if (method === "GET" && reqPath.startsWith("/api/project/setting-media")) {
        return okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
      }
      if (method === "POST" && reqPath === "/api/project/settings-entities/save") {
        const req = body as {
          entityId: string;
          overview?: string;
          basePrompt?: string;
          fields?: Array<{ label: string; value: string }>;
        };
        saveCalls.push(req);
        const allEntities = ws.groups.flatMap((g) => g.entities);
        const target = allEntities.find((e) => e.entityId === req.entityId);
        if (target && req.fields) {
          for (const upd of req.fields) {
            const existing = target.fields.find((f) => f.label === upd.label);
            if (existing) existing.value = upd.value;
            else target.fields.push({ label: upd.label, value: upd.value, line: 99 });
            if (upd.label === "基础外观提示词（中文）") target.basePrompt = upd.value;
          }
        }
        if (target && req.overview !== undefined) target.overview = req.overview;
        return okBody({
          entityId: req.entityId,
          relPath: target?.relPath ?? "02_世界设定/角色设定.md",
          fileSha256: "f".repeat(64),
          sectionSha256: "e".repeat(64),
          snapshotRelPath: ".cranefilm/snapshots/settings/set-p0-04.json",
          sectionText: "",
        });
      }
      return okBody({});
    });

    installDesktopStub({ apiRequest });
    render(<SettingsWorkspace projectRoot="/virtual-project-a" />);
    expect(await screen.findByTestId("settings-workspace")).toBeInTheDocument();

    // 1. 嵌套括号标签拆分为主标签「服装与配饰」与完整括号说明「日常（春季）」
    const outfitInput = screen.getByLabelText("服装与配饰");
    expect(outfitInput).toHaveAttribute("placeholder", "日常（春季）");
    expect(outfitInput).toHaveValue("深灰布衫配旧皮指套");
    const propInput = screen.getByLabelText("随身物件");
    expect(propInput).toHaveAttribute("placeholder", "示例：折扇");
    expect(propInput).toHaveValue("竹骨折扇");

    // 2. 编辑带括号后缀的提示词并保存：payload 保留原始带括号键名且不再发送旧 basePrompt
    const promptInput = screen.getByLabelText("基础外观提示词");
    expect(promptInput).toHaveValue("旧外观提示词");
    fireEvent.change(promptInput, { target: { value: "新外观提示词" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已保存"));

    const chrSave = saveCalls.find((c) => c.entityId === CHR_1)!;
    expect(chrSave.basePrompt).toBeUndefined();
    expect(chrSave.fields).toEqual(expect.arrayContaining([
      { label: "基础外观提示词（中文）", value: "新外观提示词" },
      { label: "随身物件（示例：折扇）", value: "竹骨折扇" },
      { label: "服装（日常（春季））与配饰", value: "深灰布衫配旧皮指套" },
    ]));
    expect(screen.getByLabelText("基础外观提示词")).toHaveValue("新外观提示词");

    // 3. 切到同时拥有「空间概述」与「空间位置」的场景，仅编辑顶部概述并保存：空间位置必须保持原值
    fireEvent.click(screen.getByTestId(`settings-entry-${SCN_1}`));
    await waitFor(() => expect(screen.getByLabelText("概述")).toHaveValue("二层临河木结构修伞铺"));
    expect(screen.getByLabelText("空间位置")).toHaveValue("早市东口青石桥头");

    fireEvent.change(screen.getByLabelText("概述"), { target: { value: "翻修后的临河木铺" } });
    expect(screen.getByLabelText("空间位置")).toHaveValue("早市东口青石桥头");
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(saveCalls.some((c) => c.entityId === SCN_1)).toBe(true));

    const scnSave = saveCalls.find((c) => c.entityId === SCN_1)!;
    expect(scnSave.overview).toBe("翻修后的临河木铺");
    expect(scnSave.fields).toEqual(expect.arrayContaining([
      { label: "空间概述", value: "翻修后的临河木铺" },
      { label: "空间位置", value: "早市东口青石桥头" },
    ]));
    expect(screen.getByLabelText("空间位置")).toHaveValue("早市东口青石桥头");
  });
});
