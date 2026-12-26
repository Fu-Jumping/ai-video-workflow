// F2d overnight audit regression tests (offline, zero network calls, zero generation credits).
// Covers D10a_svc_prompts_media_genroutes-01 through -14.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssembleResult } from "cranefilm/lib/content-assemble";
import {
  describeMediaFile,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord,
} from "cranefilm/lib/media-records";

let assembleHook: ((projectRoot: string, opts?: unknown) => Promise<AssembleResult>) | null = null;
const baselineSyncCalls: Array<{ projectRoot: string; relPaths: string[] }> = [];
let recordBaselineSync = false;

vi.mock("cranefilm/lib/content-assemble", async (importOriginal) => {
  const actual = await importOriginal<typeof import("cranefilm/lib/content-assemble")>();
  return {
    ...actual,
    assembleContentTree: async (projectRoot: string, opts?: Parameters<typeof actual.assembleContentTree>[1]) => {
      if (assembleHook !== null) {
        return assembleHook(projectRoot, opts);
      }
      return actual.assembleContentTree(projectRoot, opts);
    },
  };
});

vi.mock("../src/service/project/external-review-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/service/project/external-review-service.js")>();
  return {
    ...actual,
    syncBaselineAfterDesktopWrite: async (projectRoot: string, relPaths: readonly string[]) => {
      if (recordBaselineSync) {
        baselineSyncCalls.push({ projectRoot, relPaths: [...relPaths] });
      }
      return actual.syncBaselineAfterDesktopWrite(projectRoot, relPaths);
    },
  };
});

import { CorruptDreaminaBindingsError } from "../src/service/extensions/dreamina-bindings.js";
import {
  registerGenerationExtension,
  unregisterGenerationExtension,
} from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { markMediaNeedsRecheck } from "../src/service/persist/media-review-store.js";
import { saveStructureReceipt } from "../src/service/persist/structure-edit-store.js";
import {
  buildGenerationCatalog,
  buildGenerationPickingQueue,
} from "../src/service/project/generation-catalog.js";
import {
  applyMediaReview,
  toggleMediaVariant,
  updateCandidateDefects,
} from "../src/service/project/media-review.js";
import { applyMediaSelection } from "../src/service/project/media-select.js";
import {
  promoteCandidateAsset,
  readStep4Workspace,
  readStep5Workspace,
  resetShotPromptOverride,
  saveStep4Prompt,
  saveStep5Prompt,
} from "../src/service/project/prompt-workspace.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createStep2SettingEntity } from "../src/service/project/setting-entities-service.js";
import { assignReferenceToTarget } from "../src/service/references/assign.js";
import { encodeRgbaToPng } from "../src/service/references/dedupe.js";
import { importReferenceAsset } from "../src/service/references/library.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const TOKEN = "f2d-audit-token";

function makePng(tag: string): Buffer {
  const digest = createHash("sha256").update(tag, "utf8").digest();
  const rgba = Buffer.alloc(16);
  for (let i = 0; i < 4; i += 1) {
    rgba[i * 4] = digest[i * 3]!;
    rgba[i * 4 + 1] = digest[i * 3 + 1]!;
    rgba[i * 4 + 2] = digest[i * 3 + 2]!;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, 2, 2);
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function listFilesSafe(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  assembleHook = null;
  recordBaselineSync = false;
  baselineSyncCalls.length = 0;
  unregisterGenerationExtension();
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

async function createFixtureWithServer(
  name: string,
  options: { openProject?: boolean } = {},
): Promise<{
  fixture: HealthCheckFixture;
  session: ProjectSession;
  baseUrl: string;
  callApi: <T = unknown>(
    method: "GET" | "POST" | "PUT",
    reqPath: string,
    body?: unknown,
  ) => Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code?: string; message?: string } } }>;
}> {
  const fixture = await createHealthCheckFixture(name);
  const session = createProjectSession({ generationPlatform: createMockGenerationPlatform() });
  const cfg: AccessConfig = { token: TOKEN, allowedOrigins: [] };
  const server: Server = createServer(createRequestHandler(cfg, session) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  activeCleanups.push(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await session.close().catch(() => undefined);
    fixture.cleanup();
  });

  const callApi = async <T = unknown>(
    method: "GET" | "POST" | "PUT",
    reqPath: string,
    body?: unknown,
  ) => {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code?: string; message?: string } };
    return { status: res.status, json };
  };

  if (options.openProject !== false) {
    const opened = await callApi("POST", "/api/project/open", { path: fixture.projectRoot });
    expect(opened.json.ok).toBe(true);
  }
  return { fixture, session, baseUrl, callApi };
}

async function seedKeyframeCandidateFile(
  projectRoot: string,
  identity: MediaIdentity,
  fileName: string,
  tag: string,
): Promise<{ sha256: string; bytes: number; relPath: string }> {
  const dirRel = mediaOutputDirectory(identity);
  const dirAbs = path.join(projectRoot, dirRel);
  mkdirSync(dirAbs, { recursive: true });
  const buf = makePng(tag);
  const abs = path.join(dirAbs, fileName);
  writeFileSync(abs, buf);
  const desc = await describeMediaFile(abs);
  if (!desc) throw new Error(`failed to describe ${abs}`);
  return {
    sha256: desc.sha256,
    bytes: desc.bytes,
    relPath: `${dirRel}/${fileName}`.replaceAll("\\", "/"),
  };
}

describe("F2d overnight audit regressions (D10a-01 .. D10a-14)", () => {
  it("D10a-01: corrupt dreamina-bindings.json does not write .bak or crash GET status/canvas routes", async () => {
    const { fixture, session, callApi } = await createFixtureWithServer("f2d-d01");
    const avwDir = path.join(fixture.projectRoot, ".cranefilm");
    mkdirSync(avwDir, { recursive: true });
    const bindingsPath = path.join(avwDir, "dreamina-bindings.json");
    writeFileSync(bindingsPath, "{broken-dreamina-json", "utf8");
    const beforeFiles = listFilesSafe(avwDir);

    const corruptErr = new CorruptDreaminaBindingsError(bindingsPath, `${bindingsPath}.bak`, "invalid JSON");
    const extStub = session.generationExtension;
    vi.spyOn(extStub, "isEnabled").mockReturnValue(true);
    vi.spyOn(extStub, "getActiveProviderId").mockReturnValue("dreamina");
    vi.spyOn(extStub.provider, "getPlatformStatus").mockRejectedValue(corruptErr);
    vi.spyOn(extStub, "getDreaminaPlatform").mockReturnValue({
      ...extStub.getDreaminaPlatform(),
      getProjectCanvas: async () => {
        throw corruptErr;
      },
    });

    const statusRes = await callApi<{ bindingsCorrupt?: boolean }>("GET", "/api/extensions/generation/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.ok).toBe(true);
    expect(statusRes.json.data?.bindingsCorrupt).toBe(true);

    const platRes = await callApi<{ bindingsCorrupt?: boolean; effectivePlatform?: string }>(
      "GET",
      "/api/generation/platform-status",
    );
    expect(platRes.status).toBe(200);
    expect(platRes.json.ok).toBe(true);
    expect(platRes.json.data?.bindingsCorrupt).toBe(true);
    expect(platRes.json.data?.effectivePlatform).toBe("dreamina");

    const canvasRes = await callApi("GET", "/api/extensions/generation/dreamina/canvas");
    expect(canvasRes.status).toBe(409);
    expect(canvasRes.json.ok).toBe(false);
    expect(canvasRes.json.error?.code).toBe("dreamina-bindings-corrupt");

    const afterFiles = listFilesSafe(avwDir);
    expect(afterFiles).toEqual(beforeFiles);
    expect(afterFiles.some((f) => f.includes(".corrupt-") && f.endsWith(".bak"))).toBe(false);
  });

  it("D10a-02: corrupt references.json returns 409/safe response with zero new files in .cranefilm", async () => {
    const { fixture, callApi } = await createFixtureWithServer("f2d-d02");
    const avwDir = path.join(fixture.projectRoot, ".cranefilm");
    mkdirSync(avwDir, { recursive: true });
    writeFileSync(path.join(avwDir, "references.json"), "{broken-refs", "utf8");
    const beforeFiles = listFilesSafe(avwDir);

    const refsRes = await callApi("GET", "/api/project/references");
    expect(refsRes.status).toBe(409);
    expect(refsRes.json.error?.code).toBe("references-index-corrupt");

    const dataUrlRes = await callApi("GET", "/api/project/references/ref_test/data-url");
    expect(dataUrlRes.status).toBe(409);
    expect(dataUrlRes.json.error?.code).toBe("references-index-corrupt");

    const catalogRes = await callApi("GET", "/api/generation/catalog");
    expect([200, 409]).toContain(catalogRes.status);

    const queueRes = await callApi("GET", "/api/generation/picking-queue");
    expect([200, 409]).toContain(queueRes.status);

    const step4Res = await callApi("GET", "/api/project/prompts/step4");
    expect(step4Res.status).toBe(409);
    expect(step4Res.json.error?.code).toBe("references-index-corrupt");

    const step5Res = await callApi("GET", "/api/project/prompts/step5");
    expect(step5Res.status).toBe(409);
    expect(step5Res.json.error?.code).toBe("references-index-corrupt");

    const afterFiles = listFilesSafe(avwDir);
    expect(afterFiles).toEqual(beforeFiles);
    expect(afterFiles.some((f) => f.includes(".corrupt-") && f.endsWith(".bak"))).toBe(false);
  });

  it("D10a-03: buildSettingReferenceList matches foundation:<entityId> usages bound by assignReferenceToTarget", async () => {
    const { fixture, session } = await createFixtureWithServer("f2d-d03");
    const char = await createStep2SettingEntity(fixture.projectRoot, {
      category: "character",
      name: "林岚",
      overview: "主角",
      basePrompt: "青年女性",
    });
    const imported = await importReferenceAsset(fixture.projectRoot, {
      bytesBase64: makePng("linlan-ref").toString("base64"),
      fileName: "linlan-ref.png",
      intent: "character",
      strength: "balanced",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const assigned = await assignReferenceToTarget(fixture.projectRoot, {
      referenceId: imported.item.id,
      targetType: "setting",
      kind: "foundation",
      stableId: char.entityId,
    });
    expect(assigned.ok).toBe(true);

    // Mark the adopted setting image as needs-recheck so the entity appears in the generation catalog.
    const settingIdentityKey = `character:${char.entityId}/foundation`;
    const reviewRes = await applyMediaReview(fixture.projectRoot, {
      settingId: char.entityId,
      identityKey: settingIdentityKey,
      version: 1,
      candidate: 1,
      decision: "needs-recheck",
    });
    expect(reviewRes.ok).toBe(true);

    const catalog = await buildGenerationCatalog(session);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const item = catalog.data.items.find((entry) => entry.objectId === char.entityId);
    expect(item).toBeDefined();
    expect(item!.references.some((ref) => ref.referenceId === imported.item.id)).toBe(true);
    expect(item!.modeType).toBeDefined();
  });

  it("D10a-04: stale unselected historical candidate marked needs-recheck does not poison accepted primary", async () => {
    const { fixture, session } = await createFixtureWithServer("f2d-d04");
    const identity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "kf_v1_c1.png", "kf-v1-stale");
    const f2 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "kf_v2_c1.png", "kf-v2-clean");

    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "kf_v1_c1.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "kf_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
        {
          version: 2,
          candidate: 1,
          fileName: "kf_v2_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: f2.bytes,
          sha256: f2.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    await markMediaNeedsRecheck(fixture.projectRoot, {
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 1,
      candidate: 1,
      fileName: "kf_v1_c1.png",
      at: "2026-12-24T01:00:00.000Z",
    });

    const selectRes = await applyMediaSelection(fixture.projectRoot, {
      shotId: "shot-001",
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 2,
      candidate: 1,
    });
    expect(selectRes.ok).toBe(true);

    const catalog = await buildGenerationCatalog(session);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(catalog.data.items.some((item) => item.catalogKey === "keyframe:shot-001/keyframe-01")).toBe(false);
  });

  it("D10a-05: buildGenerationPickingQueue deduplicates dual records and picks primary over earlier selected flag", async () => {
    const { fixture, session } = await createFixtureWithServer("f2d-d05");
    const canonicalIdentity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const humanIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, canonicalIdentity, "kf_c1.png", "cand-1");
    const f2 = await seedKeyframeCandidateFile(fixture.projectRoot, canonicalIdentity, "kf_c2.png", "cand-2");

    await writeMediaRecord(fixture.projectRoot, {
      identity: canonicalIdentity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "kf_c2.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "kf_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
        {
          version: 1,
          candidate: 2,
          fileName: "kf_c2.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: false,
          bytes: f2.bytes,
          sha256: f2.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    await writeMediaRecord(fixture.projectRoot, {
      identity: humanIdentity,
      displayName: "镜头-001 关键帧-01 人读",
      source: "generated",
      currentSelection: "kf_c2.png",
      candidates: [
        {
          version: 1,
          candidate: 2,
          fileName: "kf_c2.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: f2.bytes,
          sha256: f2.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    const queue = await buildGenerationPickingQueue(session);
    expect(queue.ok).toBe(true);
    if (!queue.ok) return;
    const keys = queue.data.items.map((item) => item.entryKey);
    expect(new Set(keys).size).toBe(keys.length);
    const entry = queue.data.items.find((item) => item.entryKey === "keyframe:shot-001/keyframe-01");
    expect(entry).toBeDefined();
    expect(entry!.selectedCandidate?.fileName).toBe("kf_c2.png");
  });

  it("D10a-06: picking queue marks needsPick=false after accepting one winner from multi-candidate batch", async () => {
    const { fixture, session } = await createFixtureWithServer("f2d-d06");
    const identity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "batch_v1_c1.png", "batch-c1");
    const f2 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "batch_v1_c2.png", "batch-c2");

    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "batch_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
        {
          version: 1,
          candidate: 2,
          fileName: "batch_v1_c2.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: f2.bytes,
          sha256: f2.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    const selected = await applyMediaSelection(fixture.projectRoot, {
      shotId: "shot-001",
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 1,
      candidate: 1,
    });
    expect(selected.ok).toBe(true);

    const queue = await buildGenerationPickingQueue(session);
    expect(queue.ok).toBe(true);
    if (!queue.ok) return;
    const entry = queue.data.items.find((item) => item.entryKey === "keyframe:shot-001/keyframe-01");
    expect(entry).toBeDefined();
    expect(entry!.allReady).toBe(true);
    expect(entry!.upstreamChanged).toBe(false);
    expect(entry!.needsPick).toBe(false);
    expect(queue.data.counts.unpicked).toBe(0);
  });

  it("D10a-07: prompt workspaces reflect pending structure rechecks and keyframeGate uses primaryMediaCandidate", async () => {
    const { fixture } = await createFixtureWithServer("f2d-d07");
    const identity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "gate_v1_c1.png", "gate-v1");
    await seedKeyframeCandidateFile(fixture.projectRoot, identity, "gate_v2_c1.png", "gate-v2");

    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "gate_v1_c1.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "gate_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    await saveStructureReceipt(fixture.projectRoot, {
      schemaVersion: 1,
      id: randomUUID(),
      createdAt: "2026-12-24T01:00:00.000Z",
      updatedAt: "2026-12-24T01:00:00.000Z",
      fingerprint: sha256Hex("struct-fp"),
      confirmationScope: ["shot-001"],
      backupDirectory: null,
      status: "success",
      files: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          action: "update",
          beforeSha256: null,
          afterSha256: null,
          status: "written",
        },
      ],
      impact: {
        affectedNodes: ["shot-001"],
        needsRecheck: [],
        shots: [{ shotId: "shot-001", nodeId: "shot-001", reason: "结构变更" }],
      },
    });

    const step4AfterStruct = await readStep4Workspace(fixture.projectRoot);
    const kf1 = step4AfterStruct.shots.find((s) => s.shotId === "shot-001")?.keyframes[0];
    expect(kf1?.candidates[0]?.humanState).toBe("needs-recheck");

    const step5AfterStruct = await readStep5Workspace(fixture.projectRoot);
    const s5Shot = step5AfterStruct.shots.find((s) => s.shotId === "shot-001");
    expect(s5Shot?.keyframeGate.passed).toBe(false);

    // Part 2: currentSelection points to unreviewed v2 while v1 has selected:true & accepted -> gate must be false.
    const { fixture: fx2 } = await createFixtureWithServer("f2d-d07b");
    const g1 = await seedKeyframeCandidateFile(fx2.projectRoot, identity, "gate_v1_c1.png", "gate-v1");
    const g2 = await seedKeyframeCandidateFile(fx2.projectRoot, identity, "gate_v2_c1.png", "gate-v2");
    await writeMediaRecord(fx2.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "gate_v2_c1.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "gate_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: g1.bytes,
          sha256: g1.sha256,
        },
        {
          version: 2,
          candidate: 1,
          fileName: "gate_v2_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          bytes: g2.bytes,
          sha256: g2.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    const step5Primary = await readStep5Workspace(fx2.projectRoot);
    expect(step5Primary.shots.find((s) => s.shotId === "shot-001")?.keyframeGate.passed).toBe(false);
  });

  it("D10a-08: saving without referenceOrder does not shadow newly bound refs; reset drops frozen referenceOrder", async () => {
    const { fixture } = await createFixtureWithServer("f2d-d08");
    const save4 = await saveStep4Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      avoidMode: "override",
      avoidTerms: ["水印"],
    });
    expect(save4.keyframe.referenceOrder).toEqual([]);

    const save5 = await saveStep5Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      includeSegmentDuration: true,
    });
    expect(save5.shot.referenceOrder).toEqual([]);

    const imported = await importReferenceAsset(fixture.projectRoot, {
      bytesBase64: makePng("late-ref").toString("base64"),
      fileName: "late-ref.png",
      intent: "scene_mood",
      strength: "balanced",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const assigned = await assignReferenceToTarget(fixture.projectRoot, {
      referenceId: imported.item.id,
      targetType: "shot",
      targetId: "shot-001",
      slotIndex: 1,
    });
    expect(assigned.ok).toBe(true);

    const step4AfterBind = await readStep4Workspace(fixture.projectRoot);
    const kf4 = step4AfterBind.shots.find((s) => s.shotId === "shot-001")?.keyframes[0];
    expect(kf4?.referenceOrder.some((slot) => slot.referenceId === imported.item.id)).toBe(true);

    const step5AfterBind = await readStep5Workspace(fixture.projectRoot);
    const s5 = step5AfterBind.shots.find((s) => s.shotId === "shot-001");
    expect(s5?.referenceOrder.some((slot) => slot.referenceId === imported.item.id)).toBe(true);

    // Explicitly saving a frozen empty referenceOrder, then calling resetShotPromptOverride must unshadow it.
    await saveStep4Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      referenceOrder: [],
    });
    const resetRes = await resetShotPromptOverride(fixture.projectRoot, {
      shotId: "shot-001",
      step: "all",
    });
    const resetKf = resetRes.step4Shot?.keyframes[0];
    expect(resetKf?.referenceOrder.some((slot) => slot.referenceId === imported.item.id)).toBe(true);
  });

  it("D10a-09: structured Step 4/5 toggles keep syncState=auto and auto-update when Step 3 changes", async () => {
    const { fixture } = await createFixtureWithServer("f2d-d09");
    const saved4 = await saveStep4Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      avoidMode: "override",
      avoidTerms: ["水印"],
    });
    expect(saved4.keyframe.syncState).toBe("auto");

    const saved5 = await saveStep5Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      includeSegmentDuration: true,
    });
    expect(saved5.shot.syncState).toBe("auto");

    const sbPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const updatedSb = readFileSync(sbPath, "utf8")
      .replace("warm sunlight slicing through blinds", "cobalt moonlight washing across glass")
      .replace("阳光在画面中形成光束", "月光洒满工作室地面");
    writeFileSync(sbPath, updatedSb, "utf8");

    const step4After = await readStep4Workspace(fixture.projectRoot);
    const kf4 = step4After.shots.find((s) => s.shotId === "shot-001")?.keyframes[0];
    expect(kf4?.syncState).toBe("auto");
    expect(kf4?.assembledPrompt).toContain("cobalt moonlight washing across glass");

    const step5After = await readStep5Workspace(fixture.projectRoot);
    const s5 = step5After.shots.find((s) => s.shotId === "shot-001");
    expect(s5?.syncState).toBe("auto");
    expect(s5?.assembledPrompt).toContain("月光洒满工作室地面");
  });

  it("D10a-10: POST /api/project/recheck/acknowledge does not pause queued generation tasks", async () => {
    const { session, callApi } = await createFixtureWithServer("f2d-d10");
    const pauseSpy = vi.spyOn(session.tasks!, "pauseStaleBatchTasks");

    const res = await callApi("POST", "/api/project/recheck/acknowledge", {
      shotId: "shot-001",
      scope: "all",
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(pauseSpy).not.toHaveBeenCalled();
  });

  it("D10a-11: promoteCandidateAsset normalizes human-readable identityKey", async () => {
    const { fixture } = await createFixtureWithServer("f2d-d11");
    const identity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "promote_v1_c1.png", "promote-me");
    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "promote_v1_c1.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "promote_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    const promoted = await promoteCandidateAsset(fixture.projectRoot, {
      shotId: "shot-001",
      identityKey: "keyframe:镜头-001/关键帧-01",
      version: 1,
      candidate: 1,
      action: "attach-as-ref",
    });
    expect(promoted.item.id.length).toBeGreaterThan(0);
    expect(promoted.slot.sha256).toBe(f1.sha256);
  });

  it("D10a-12: /api/extensions/generation/quote checks project-open and returns 400 on invalid LibTV reference path", async () => {
    const { callApi: callClosed } = await createFixtureWithServer("f2d-d12-closed", { openProject: false });
    const enableRes = await callClosed("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "mock" },
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.json.ok).toBe(true);
    const closedRes = await callClosed("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "shot-001",
      purpose: "keyframe-01",
      prompt: "test quote",
    });
    expect(closedRes.status).toBe(200);
    expect(closedRes.json.ok).toBe(false);
    expect(closedRes.json.error?.code).toBe("not-open");

    const { callApi } = await createFixtureWithServer("f2d-d12-open");
    registerGenerationExtension({
      id: "libtv",
      displayName: "LibTV",
      getPlatformStatus: async () => ({
        mounted: true,
        available: true,
        providerId: "libtv",
        displayName: "LibTV",
        statusMessage: "ready",
      }),
      estimateBeforeAuthorize: async () => ({
        mounted: true,
        supported: true,
        estimatedCredits: 1,
        model: "libtv-img",
        mode: "text2image",
        message: "ok",
      }),
      dispatchGeneration: async () => ({
        accepted: false,
        code: "not-used",
        message: "not used in offline test",
      }),
    });

    const escapeRes = await callApi("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "shot-001",
      purpose: "keyframe-01",
      prompt: "test quote",
      references: [{ path: "../escape.png" }],
    });
    expect(escapeRes.status).toBe(400);
    expect(escapeRes.json.ok).toBe(false);
    expect(escapeRes.json.error?.code).toBe("media-ref-path-invalid");
  });

  it("D10a-13: platform-status and generation catalog agree on effectivePlatform='dreamina' when logged out", async () => {
    const { session, callApi } = await createFixtureWithServer("f2d-d13");
    const extStub = session.generationExtension;
    vi.spyOn(extStub, "isEnabled").mockReturnValue(true);
    vi.spyOn(extStub, "getActiveProviderId").mockReturnValue("dreamina");
    vi.spyOn(extStub.provider, "getPlatformStatus").mockResolvedValue({
      mounted: true,
      available: false,
      providerId: "dreamina",
      displayName: "即梦（Dreamina）",
      statusMessage: "未登录",
      authRequired: true,
      accountLabel: null,
      cliVersion: null,
      canvasId: null,
      canvasWebUrl: null,
    });

    const platRes = await callApi<{ effectivePlatform: string; dreaminaReady: boolean }>(
      "GET",
      "/api/generation/platform-status",
    );
    expect(platRes.status).toBe(200);
    expect(platRes.json.data?.effectivePlatform).toBe("dreamina");
    expect(platRes.json.data?.dreaminaReady).toBe(false);

    const catRes = await buildGenerationCatalog(session);
    expect(catRes.ok).toBe(true);
    if (!catRes.ok) return;
    expect(catRes.data.effectivePlatform).toBe("dreamina");
  });

  it("D10a-14: media-review filters writeFailures and content-summary-manual-drift before syncing baseline", async () => {
    const { fixture } = await createFixtureWithServer("f2d-d14");
    const identity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01" };
    const f1 = await seedKeyframeCandidateFile(fixture.projectRoot, identity, "rev_v1_c1.png", "rev-c1");
    await writeMediaRecord(fixture.projectRoot, {
      identity,
      displayName: "镜头-001 关键帧-01",
      source: "generated",
      currentSelection: "rev_v1_c1.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "rev_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: f1.bytes,
          sha256: f1.sha256,
        },
      ],
      active_variants: [
        { fileName: "rev_v1_c1.png", enabled: true, status: "accepted" },
      ],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });

    const failedPath = "04_关键帧生成/00_图片发片提示词总单.md";
    const driftedPath = "05_视频生成/00_视频发片提示词总单.md";
    const safePath = "03_分镜与镜头/00_分镜总单.md";
    assembleHook = async () => ({
      changes: [
        { relPath: failedPath, kind: "updated" },
        { relPath: driftedPath, kind: "updated" },
        { relPath: safePath, kind: "updated" },
      ],
      issues: [
        { code: "content-summary-manual-drift", path: driftedPath, message: "manual drift", severity: "warning" },
      ],
      writeFailures: [
        { relPath: failedPath, message: "EPERM" },
      ],
    } as unknown as AssembleResult);
    recordBaselineSync = true;

    baselineSyncCalls.length = 0;
    const revRes = await applyMediaReview(fixture.projectRoot, {
      shotId: "shot-001",
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 1,
      candidate: 1,
      decision: "accepted",
    });
    expect(revRes.ok).toBe(true);
    expect(baselineSyncCalls).toHaveLength(1);
    expect(baselineSyncCalls[0]!.relPaths).toEqual([safePath]);

    baselineSyncCalls.length = 0;
    const toggleRes = await toggleMediaVariant(fixture.projectRoot, {
      identityKey: "keyframe:shot-001/keyframe-01",
      fileName: "rev_v1_c1.png",
      enabled: true,
      subtag: "正面",
    });
    expect(toggleRes.ok).toBe(true);
    expect(baselineSyncCalls).toHaveLength(1);
    expect(baselineSyncCalls[0]!.relPaths).toEqual([safePath]);

    baselineSyncCalls.length = 0;
    const defectRes = await updateCandidateDefects(fixture.projectRoot, {
      identityKey: "keyframe:shot-001/keyframe-01",
      version: 1,
      candidate: 1,
      knownDefects: ["边缘轻微畸变"],
    });
    expect(defectRes.ok).toBe(true);
    expect(baselineSyncCalls).toHaveLength(1);
    expect(baselineSyncCalls[0]!.relPaths).toEqual([safePath]);
  });
});
