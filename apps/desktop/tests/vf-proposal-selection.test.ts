import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRequestHandler } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createFileProposalStore, proposalAttachmentRoot } from "../src/service/persist/proposal-store.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import { withProjectWriteLock } from "../src/service/project/project-write-lock.js";
import { executeProposalWrite } from "../src/service/project/write-executor.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

interface Change { changeId: string; relPath: string; oldText: string; newText: string }
async function setup(text = "第一处旧文\r\n保持中段\r\n第二处旧文") {
  const fixture = await createHealthCheckFixture("vf-selection");
  fixtures.push(fixture);
  const relPath = "01_概念策划/镜头-001.md";
  await writeFile(path.join(fixture.projectRoot, relPath), text);
  const store = createFileProposalStore(fixture.projectRoot);
  const record = await store.save({
    origin: { userMessage: "只选一处", agentRestatement: "只选一处" },
    targets: [{ relPath, anchor: { oldText: text }, newText: text.replace("第一处旧文", "第一处新文").replace("第二处旧文", "第二处新文"), reason: "修订", baselineSha256: sha256Of(text) }],
    shotIds: ["shot-001", "shot-002"],
    requirements: { original: [], newGoal: "修订", candidateKeeps: [], conflicts: [] },
  });
  const session = createProjectSession();
  expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
  const server = createServer(createRequestHandler({ token: "vf-token", allowedOrigins: [] }, session));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function request(url: string, body?: unknown) {
    const response = await fetch(`${base}${url}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer vf-token", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return await response.json() as any;
  }
  const endpoint = `/api/proposals/${record.id}`;
  return { ...fixture, store, record, relPath, text, session, request, endpoint };
}

describe("D25 连续改动选择", () => {
  it.each(["第一处旧文\r\n保持中段\r\n第二处旧文", "第一处旧文\n保持中段\n第二处旧文\n"])("同文件两处只写一处并保持原始换行：%s", async (text) => {
    const h = await setup(text);
    const detail = await h.request(h.endpoint);
    expect(detail.data.changes).toHaveLength(2);
    const changes = detail.data.changes as Change[];
    const confirmed = await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [changes[0]!.changeId] });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.selectionToken).toEqual(expect.any(String));
    expect(confirmed.data.targets[0].confirmed).toBe(false);
    expect((await h.request(`${h.endpoint}/apply`, { version: 1, selectionToken: confirmed.data.selectionToken })).ok).toBe(true);
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe(text.replace("第一处旧文", "第一处新文"));
    const archived = (await h.store.get(h.record.id))!;
    expect(archived.status).toBe("archived");
    expect((await h.request(h.endpoint)).data.unappliedChangeIds).toEqual([changes[1]!.changeId]);
    expect(archived.writeResult?.impact?.affectedShotIds).toEqual(["shot-001"]);
    const backup = path.join(proposalAttachmentRoot(h.projectRoot, h.record.id, "archived"), archived.writeResult!.files[0]!.backupRelPath!);
    expect(await readFile(backup, "utf8")).toBe(text);
    expect((await h.request(`${h.endpoint}/rollback`, {})).ok).toBe(true);
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe(text);
  });

  it("旧记录只读展开全部确认，不迁移；旧确认不能覆盖细选", async () => {
    const h = await setup();
    await h.store.update(h.record.id, (record) => ({ ...record, targets: record.targets.map((target) => ({ ...target, confirmation: { confirmed: true, at: "old" } })) }));
    const before = await h.store.get(h.record.id);
    const detail = await h.request(h.endpoint);
    expect(detail.data.selection.changeIds).toHaveLength(2);
    expect((await h.store.get(h.record.id))).toEqual(before);
    const first = detail.data.changes[0].changeId;
    expect((await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [first] })).ok).toBe(true);
    const legacy = await h.request(`${h.endpoint}/confirm`, { confirmedRelPaths: [h.relPath] });
    expect(legacy.error.code).toBe("selection-protected");
    expect((await h.store.get(h.record.id))?.selection?.changeIds).toEqual([first]);
    expect((await h.request(`${h.endpoint}/apply`, {})).error.code).toBe("selection-token-required");
  });

  it("拒绝过期版本、未知改动、空选择应用和失效 token", async () => {
    const h = await setup();
    const changes = (await h.request(h.endpoint)).data.changes as Change[];
    expect((await h.request(`${h.endpoint}/confirm`, { version: 2, changeIds: [changes[0]!.changeId] })).error.code).toBe("proposal-version-stale");
    expect((await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: ["unknown"] })).error.code).toBe("unknown-change");
    const first = await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [changes[0]!.changeId] });
    await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [changes[1]!.changeId] });
    expect((await h.request(`${h.endpoint}/apply`, { version: 1, selectionToken: first.data.selectionToken })).error.code).toBe("selection-token-stale");
    const empty = await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [] });
    expect((await h.request(`${h.endpoint}/apply`, { version: 1, selectionToken: empty.data.selectionToken })).error.code).toBe("no-confirmed-targets");
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe(h.text);
  });

  it("content-tree 仅写选中改动；外部漂移时回滚整体拒绝", async () => {
    const h = await setup();
    const detail = await h.request(h.endpoint);
    const confirmed = await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [detail.data.changes[0].changeId] });
    expect((await h.request(`${h.endpoint}/apply`, { version: 1, selectionToken: confirmed.data.selectionToken })).ok).toBe(true);
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe(h.text.replace("第一处旧文", "第一处新文"));
    await writeFile(path.join(h.projectRoot, h.relPath), "外部修改");
    expect((await h.request(`${h.endpoint}/rollback`, {})).error.code).toBe("rollback-drift");
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe("外部修改");
  });

  it("未选 target 保持 skipped 不写入，不受支持配置格式时只读拒绝写入", async () => {
    const h = await setup("甲");
    const unselected = "01_概念策划/镜头-002.md";
    await mkdir(path.dirname(path.join(h.projectRoot, unselected)), { recursive: true });
    await writeFile(path.join(h.projectRoot, unselected), "甲");
    await h.store.update(h.record.id, (record) => ({ ...record, targets: [
      { relPath: h.relPath, anchor: { oldText: "甲" }, newText: "乙", reason: "选中改动", baselineSha256: sha256Of("甲"), confirmation: { confirmed: false, at: "fixture" } },
      { relPath: unselected, anchor: { oldText: "甲" }, newText: "丙", reason: "未选改动", baselineSha256: sha256Of("甲"), confirmation: { confirmed: false, at: "fixture" } },
    ] }));
    const changes = (await h.request(h.endpoint)).data.changes as Change[];
    const confirmed = await h.request(`${h.endpoint}/confirm`, { version: 1, changeIds: [changes.find((change) => change.relPath === h.relPath)!.changeId] });
    expect((await h.request(`${h.endpoint}/apply`, { version: 1, selectionToken: confirmed.data.selectionToken })).ok).toBe(true);
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe("乙");
    expect(await readFile(path.join(h.projectRoot, unselected), "utf8")).toBe("甲");
    const result = (await h.store.get(h.record.id))!.writeResult!;
    expect(result.files.map(({ relPath, status }) => ({ relPath, status }))).toEqual([
      { relPath: h.relPath, status: "written" }, { relPath: unselected, status: "skipped" },
    ]);
    expect((await h.request(`${h.endpoint}/rollback`, {})).ok).toBe(true);
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe("甲");

    // 配置降级或缺失 formatVersion 时写入执行器直接阻断。
    const configPath = path.join(h.projectRoot, "project.config.yaml");
    await writeFile(configPath, (await readFile(configPath, "utf8")).replace(/^formatVersion:.*$/mu, "formatVersion: 99"));
    const secondDraft = await h.store.save({
      origin: { userMessage: "二轮", agentRestatement: "二轮" },
      targets: [{ relPath: h.relPath, anchor: { oldText: "甲" }, newText: "乙", reason: "修订", baselineSha256: sha256Of("甲") }],
      requirements: { original: [], newGoal: "修订", candidateKeeps: [], conflicts: [] },
    });
    const blocked = await executeProposalWrite({ projectRoot: h.projectRoot, store: h.store }, secondDraft, { auto: true });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("unsupported-content-format");
  });

  it("项目锁内重读版本和token；直写不能扩大人工细选", async () => {
    const h = await setup();
    const detail = await h.request(h.endpoint);
    const first = await h.session.confirmProposal(h.record.id, { version: 1, changeIds: [detail.data.changes[0].changeId] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((await executeProposalWrite({ projectRoot: h.projectRoot, store: h.store }, h.record, { auto: true })).ok).toBe(false);
    let release!: () => void;
    let entered!: () => void;
    const lockEntered = new Promise<void>((resolve) => { entered = resolve; });
    const blocker = withProjectWriteLock(h.projectRoot, async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      await h.store.update(h.record.id, (record) => ({ ...record, version: 2 }));
    });
    await lockEntered;
    const applying = h.session.applyProposal(h.record.id, { version: 1, selectionToken: first.data.selectionToken });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    release();
    await blocker;
    expect(await applying).toMatchObject({ ok: false, error: { code: "proposal-version-stale" } });
    expect(await h.session.confirmProposal(h.record.id, { version: 1, changeIds: [] })).toMatchObject({ ok: false, error: { code: "proposal-version-stale" } });
    expect(await readFile(path.join(h.projectRoot, h.relPath), "utf8")).toBe(h.text);
  });

  it("跨文件部分失败重试拒绝，保留首份备份；上游项目材料保留声明作用域", async () => {
    const h = await setup();
    const scriptRelPath = "01_概念策划/剧本.md";
    const original = await readFile(path.join(h.projectRoot, scriptRelPath), "utf8");
    const brokenRelPath = "01_概念策划/错误.md";
    await writeFile(path.join(h.projectRoot, brokenRelPath), "没有锚点");
    const record = await h.store.save({ origin: h.record.origin, requirements: h.record.requirements, shotIds: ["shot-001"], targets: [
      { relPath: scriptRelPath, anchor: { oldText: original }, newText: `${original}\n新结尾`, reason: "改结尾", baselineSha256: sha256Of(original) },
      { relPath: brokenRelPath, anchor: { oldText: "不存在的锚点" }, newText: "新", reason: "错误", baselineSha256: sha256Of("没有锚点") },
    ] });
    await h.session.confirmProposal(record.id, [scriptRelPath, brokenRelPath]);
    expect((await h.session.applyProposal(record.id)).ok).toBe(false);
    const partial = (await h.store.get(record.id))!;
    const backupPath = path.join(proposalAttachmentRoot(h.projectRoot, record.id, "pending"), partial.writeResult!.files[0]!.backupRelPath!);
    expect(await readFile(backupPath, "utf8")).toBe(original);
    expect(await h.session.applyProposal(record.id)).toMatchObject({ ok: false, error: { code: "partial-write-needs-rollback" } });
    expect(await readFile(backupPath, "utf8")).toBe(original);
    expect((await h.session.rollbackProposal(record.id)).ok).toBe(true);
    const clean = await h.store.save({ origin: record.origin, requirements: record.requirements, shotIds: ["shot-001"], targets: [record.targets[0]!] });
    await h.session.confirmProposal(clean.id, [scriptRelPath]);
    expect((await h.session.applyProposal(clean.id)).ok).toBe(true);
    expect((await h.store.get(clean.id))!.writeResult!.impact!.affectedShotIds).toEqual(["shot-001"]);
  });
});
