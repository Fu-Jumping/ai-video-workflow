import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AVW_DIR_NAME,
  AVW_GENERATION_LEDGER_MD_REL_PATH,
  AVW_PROPOSALS_HANDLED_REL_DIR,
  AVW_PROPOSALS_PENDING_REL_DIR,
  AVW_TASKS_MD_REL_PATH,
  TASKS_JSONL_FILE_NAME,
} from "../src/service/persist/avw-paths.js";
import { createFileProposalStore, rebuildProposalProjections, type ProposalDraftInput } from "../src/service/persist/proposal-store.js";
import { humanText, writeProjection, type ProjectionReceipt } from "../src/service/persist/human-projection.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { rebuildTaskProjection } from "../src/service/tasks/task-projection.js";
import { createGenerationFacts, type LedgerRow } from "../src/service/tasks/generation-facts.js";
import { rebuildLedgerProjection } from "../src/service/tasks/ledger-projection.js";

const roots: string[] = [];
async function project() { const root = await mkdtemp(path.join(tmpdir(), "avw-v4-projection-")); roots.push(root); return root; }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const draft: ProposalDraftInput = { origin: { userMessage: "修改画面", agentRestatement: "调整光线" }, targets: [{ relPath: "03_分镜/镜头.md", anchor: { oldText: "原画面" }, newText: "新画面", reason: "更清晰", baselineSha256: "a".repeat(64) }], requirements: { original: ["修改画面"], newGoal: "调整光线", candidateKeeps: [], conflicts: [] } };

describe("V4′ 机器事实的人读投影", () => {
  it("启动和读取不生成投影或目录", async () => {
    const root = await project();
    const store = createFileProposalStore(root);
    await store.listPending();
    await createTaskManager({ projectRoot: root });
    expect(await readdir(root)).toEqual([]);
    expect((await rebuildTaskProjection(root)).code).toBe("source-missing");
    expect(await readdir(root)).toEqual([]);
  });

  it("提案同步待确认、部分完成、恢复、归档；重建不读取 Markdown", async () => {
    const root = await project(); const receipts: ProjectionReceipt[] = [];
    const store = createFileProposalStore(root, { onProjection: (receipt) => receipts.push(receipt) });
    const proposal = await store.save(draft);
    const pending = path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposal.id + ".md");
    expect(await readFile(pending, "utf8")).toContain("待确认");
    await store.update(proposal.id, (record) => ({ ...record, writeResult: { at: record.updatedAt, mode: "content-tree", status: "failed", files: [{ relPath: draft.targets[0]!.relPath, status: "written" }, { relPath: "其他.md", status: "failed", reason: "写入失败" }] } }));
    expect(await readFile(pending, "utf8")).toContain("部分完成");
    await store.update(proposal.id, (record) => ({ ...record, writeResult: { ...record.writeResult!, rolledBack: { at: record.updatedAt, files: ["材料.md"], verified: true } } }));
    expect(await readFile(pending, "utf8")).toContain("已恢复");
    await store.transition(proposal.id, "archived");
    const handled = path.join(root, AVW_PROPOSALS_HANDLED_REL_DIR, proposal.id + ".md");
    await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(handled, "伪造业务状态：发布成功");
    expect((await rebuildProposalProjections(root)).every((receipt) => receipt.ok)).toBe(true);
    expect(await readFile(handled, "utf8")).not.toContain("发布成功");
    expect((await store.get(proposal.id))?.writeResult?.status).toBe("failed");
    expect(receipts.every((receipt) => receipt.ok)).toBe(true);
  });

  it("损坏机器文件不被投影覆盖，回执结构化且不泄露原始内容", async () => {
    const root = await project(); const store = createFileProposalStore(root); const proposal = await store.save(draft);
    const source = path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposal.id + ".proposal.json");
    await writeFile(source, "坏文件 token=secret-value");
    const receipts = await rebuildProposalProjections(root);
    expect(receipts).toEqual([expect.objectContaining({ ok: false, code: "source-invalid" })]);
    expect(await readFile(source, "utf8")).toBe("坏文件 token=secret-value");
    expect(JSON.stringify(receipts)).not.toContain("secret-value");
  });

  it("任务自动同步并从同一机器历史重建取消和恢复事实", async () => {
    const root = await project();
    const manager = await createTaskManager({ projectRoot: root, runHealthCheckImpl: async () => ({ ok: true, data: {} }) });
    const started = await manager.triggerHealthCheck(); expect(started.ok).toBe(true);
    await vi.waitFor(() => expect(manager.listTasks()[0]?.state).toBe("finished"));
    await vi.waitFor(async () => expect(await readFile(path.join(root, AVW_TASKS_MD_REL_PATH), "utf8")).toContain("执行完成"));
    const source = path.join(root, AVW_DIR_NAME, TASKS_JSONL_FILE_NAME);
    const line = { id: "cancelled-task", at: "2026-11-03T00:00:00Z", type: "generation", state: "finished", flags: ["abandoned", "interrupted"], recovery: "accepted-interrupted", stages: [], result: { ok: false, error: { code: "x", message: "token=unsafe" } } };
    await writeFile(source, (await readFile(source, "utf8")) + JSON.stringify(line) + "\n{invalid\n");
    expect(await rebuildTaskProjection(root)).toMatchObject({ ok: false, code: "partial", sourceIssues: 1 });
    const text = await readFile(path.join(root, AVW_TASKS_MD_REL_PATH), "utf8");
    expect(text).toContain("放弃跟踪"); expect(text).toContain("已受理但未安全恢复"); expect(text).not.toContain("unsafe");
  });

  it("账本逐笔、镜头和类型汇总同步，未知结算不伪造；可重建", async () => {
    const root = await project(); const facts = await createGenerationFacts(root);
    const row: LedgerRow = { taskId: "task-1", batchId: "batch", snapshotFingerprint: "a".repeat(64), objectId: "镜头-001", category: "image", authorizedBy: "用户", platform: "mock", model: "mock", status: "abandoned", costKind: "simulated", estimatedAmount: 2, simulatedAmount: 0, settlement: "unknown", at: "2026-11-03T00:00:00Z" };
    await facts.append({ kind: "ledger", row });
    const target = path.join(root, AVW_GENERATION_LEDGER_MD_REL_PATH);
    const text = await readFile(target, "utf8");
    expect(text).toContain("未知结算笔数：1"); expect(text).toContain("按镜头汇总"); expect(text).toContain("按类型汇总"); expect(text).toContain("CSV"); expect(text).toContain("不是真实价格");
    await rm(target); expect((await rebuildLedgerProjection(root)).ok).toBe(true); expect(await readFile(target, "utf8")).toBe(text);
  });

  it("写失败不撤销 JSON，投影异常可观察", async () => {
    const root = await project(); const receipts: ProjectionReceipt[] = []; const store = createFileProposalStore(root, { onProjection: (receipt) => receipts.push(receipt) });
    const proposal = await store.save(draft); const target = path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposal.id + ".md");
    await rm(target); await mkdir(target);
    await store.update(proposal.id, (record) => ({ ...record, origin: { ...record.origin, userMessage: "已经更新" } }));
    expect((await store.get(proposal.id))?.origin.userMessage).toBe("已经更新");
    expect(receipts.at(-1)).toMatchObject({ ok: false, code: "write-failed" });
  });

  it("拒绝目录逃逸、目录链接和悬空链接，外部文件不变", async () => {
    const root = await project(); const outside = await project();
    await symlink(outside, path.join(root, "链接"), "junction");
    expect((await writeProjection(root, "链接/越界.md", "内容")).code).toBe("path-unsafe");
    expect((await writeProjection(root, "../越界.md", "内容")).code).toBe("path-unsafe");
    expect(await readdir(outside)).toEqual([]);
  });

  it("自由文本中的令牌、凭据、绝对路径和堆栈脱敏", () => {
    const text = humanText('token=secret-a api_key="secret-b" Bearer secret-c sk-secret-d\nC:\\Users\\someone\\private.txt\n/home/user/private.txt\npath="/home/user/private.txt" root=/secrets\nhttps://example.com/path\n    at functionName (C:\\source\\index.ts:4:1)');
    for (const value of ["secret-a", "secret-b", "secret-c", "sk-secret-d", "someone", "/home/user", "/secrets", "functionName"]) expect(text).not.toContain(value);
    expect(text).toContain("https://example.com/path");
  });
});
