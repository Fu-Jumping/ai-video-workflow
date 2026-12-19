// E4 测试 —— 提案持久层：落盘路径与文件名合同、字段校验、状态流转、原子写痕迹、固定拒绝文案。
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  PROPOSAL_ID_PATTERN,
  PROPOSAL_REJECTED_NOTICE,
  createFileProposalStore,
  createMemoryProposalStore,
  proposalFileName,
  proposalRecordSchema,
  proposalRejectionFeedback,
  type ProposalRecord,
} from "../src/service/persist/proposal-store.js";
import { AVW_PROPOSALS_HANDLED_REL_DIR, AVW_PROPOSALS_PENDING_REL_DIR } from "../src/service/persist/avw-paths.js";

const FIXED_NOW = new Date("2026-10-27T10:00:00+08:00");

function makeDraft() {
  return {
    origin: { userMessage: "把开场两个镜头的节奏提上来", agentRestatement: "加快场-001 开场两镜节奏" },
    targets: [
      {
        relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        anchor: { oldText: "- 目标时长：10秒" },
        newText: "- 目标时长：6秒",
        reason: "开场节奏偏慢",
        baselineSha256: "b".repeat(64),
      },
    ],
    requirements: {
      original: ["开场有点拖"],
      newGoal: "10 秒内进入正题",
      candidateKeeps: ["保留蒸汽前景"],
      conflicts: [{ description: "时长压缩与保留项可能冲突", needsDecision: true }],
    },
  };
}

const createdRoots: string[] = [];

function makeProjectRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "e4-proposal-store-"));
  createdRoots.push(root);
  return root;
}

afterEach(() => {
  while (createdRoots.length > 0) {
    rmSync(createdRoots.pop() as string, { recursive: true, force: true });
  }
});

describe("文件提案仓 · 落盘合同", () => {
  it("save 后在 待确认/ 出现 <id>.proposal.json，id 与字段符合拍板合同", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });

    const record = await store.save(makeDraft());

    expect(record.id).toBe("prop-20261027-0001");
    expect(record.id).toMatch(PROPOSAL_ID_PATTERN);
    expect(record.status).toBe("pending");
    expect(record.version).toBe(1);
    expect(record.flags).toEqual([]);
    const filePath = path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposalFileName(record.id));
    expect(existsSync(filePath)).toBe(true);

    const raw = JSON.parse(readFileSync(filePath, "utf8")) as ProposalRecord;
    expect(raw.origin).toEqual({ userMessage: "把开场两个镜头的节奏提上来", agentRestatement: "加快场-001 开场两镜节奏" });
    expect(raw.targets[0]).toMatchObject({
      relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      anchor: { oldText: "- 目标时长：10秒" },
      newText: "- 目标时长：6秒",
      reason: "开场节奏偏慢",
      baselineSha256: "b".repeat(64),
      confirmation: { confirmed: false, at: null },
    });
    expect(raw.requirements).toEqual({
      original: ["开场有点拖"],
      newGoal: "10 秒内进入正题",
      candidateKeeps: ["保留蒸汽前景"],
      conflicts: [{ description: "时长压缩与保留项可能冲突", needsDecision: true }],
    });
    expect(raw.discussion).toEqual([]);
    expect(raw.writeResult).toBeNull();
    expect(raw.createdAt).toBeTruthy();
  });

  it("同日序号递增，跨目录计数（待确认与已处理一起扫）", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    const first = await store.save(makeDraft());
    const second = await store.save(makeDraft());
    expect([first.id, second.id]).toEqual(["prop-20261027-0001", "prop-20261027-0002"]);

    await store.transition(first.id, "archived");
    const third = await store.save(makeDraft());
    expect(third.id).toBe("prop-20261027-0003");
  });

  it("写入原子：目录里不留临时文件", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    await store.save(makeDraft());
    const names = readdirSync(path.join(root, AVW_PROPOSALS_PENDING_REL_DIR));
    expect(names.sort()).toEqual(["prop-20261027-0001.md", "prop-20261027-0001.proposal.json"]);
  });

  it("listPending 跳过坏文件不炸，get 命中坏文件报 invalid_record", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    await store.save(makeDraft());
    const pendingDir = path.join(root, AVW_PROPOSALS_PENDING_REL_DIR);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path.join(pendingDir, "prop-20261027-0009.proposal.json"), "{ 坏掉的 JSON", "utf8");

    expect((await store.listPending()).map((record) => record.id)).toEqual(["prop-20261027-0001"]);
    await expect(store.get("prop-20261027-0009")).rejects.toMatchObject({ code: "invalid_record" });
    await expect(store.get("prop-20990101-0001")).resolves.toBeNull();
    await expect(store.get("不是提案号")).resolves.toBeNull();
  });
});

describe("文件提案仓 · 状态流转", () => {
  it("pending → applying → archived，archived 迁移到 已处理/", async () => {
    const root = makeProjectRoot();
    let current = FIXED_NOW;
    const store = createFileProposalStore(root, { now: () => current });
    const record = await store.save(makeDraft());

    current = new Date("2026-10-27T11:00:00+08:00");
    const applying = await store.transition(record.id, "applying");
    expect(applying.status).toBe("applying");
    expect(applying.updatedAt).toBe("2026-10-27T03:00:00.000Z");
    expect(existsSync(path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposalFileName(record.id)))).toBe(true);

    current = new Date("2026-10-27T12:00:00+08:00");
    const archived = await store.transition(record.id, "archived");
    expect(archived.status).toBe("archived");
    expect(existsSync(path.join(root, AVW_PROPOSALS_PENDING_REL_DIR, proposalFileName(record.id)))).toBe(false);
    expect(existsSync(path.join(root, AVW_PROPOSALS_HANDLED_REL_DIR, proposalFileName(record.id)))).toBe(true);
    expect((await store.listHandled()).map((item) => item.id)).toEqual([record.id]);
    expect((await store.listPending()).map((item) => item.id)).toEqual([]);
  });

  it("拒绝路径：pending 直达 archived 合法", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    const record = await store.save(makeDraft());
    const archived = await store.transition(record.id, "archived");
    expect(archived.status).toBe("archived");
    expect(existsSync(path.join(root, AVW_PROPOSALS_HANDLED_REL_DIR, proposalFileName(record.id)))).toBe(true);
  });

  it("非法流转结构化报错：archived→任意（E5 起 applying→pending 为合法失败回退）", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    const record = await store.save(makeDraft());
    // E5：applying → pending 合法（写入中途失败如实回退）。
    await store.transition(record.id, "applying");
    const rolledBack = await store.transition(record.id, "pending");
    expect(rolledBack.status).toBe("pending");
    await store.transition(record.id, "archived");
    await expect(store.transition(record.id, "applying")).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(store.transition(record.id, "archived")).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(store.transition(record.id, "pending")).rejects.toMatchObject({ code: "invalid_transition" });
  });

  it("流转不存在的提案报 not_found", async () => {
    const root = makeProjectRoot();
    const store = createFileProposalStore(root, { now: () => FIXED_NOW });
    await expect(store.transition("prop-20261027-0042", "archived")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("记录 schema 与内存仓", () => {
  it("schema 拒绝缺字段/坏指纹/空目标的记录", () => {
    const base = {
      id: "prop-20261027-0001",
      version: 1,
      status: "pending",
      flags: [],
      origin: { userMessage: "x", agentRestatement: "" },
      targets: [
        {
          relPath: "a.md",
          anchor: { oldText: "锚" },
          newText: "新",
          reason: "r",
          baselineSha256: "b".repeat(64),
          confirmation: { confirmed: false, at: null },
        },
      ],
      requirements: { original: [], newGoal: "g", candidateKeeps: [], conflicts: [] },
      discussion: [],
      writeResult: null,
      createdAt: "2026-10-27T02:00:00.000Z",
      updatedAt: "2026-10-27T02:00:00.000Z",
    };
    expect(proposalRecordSchema.safeParse(base).success).toBe(true);
    expect(proposalRecordSchema.safeParse({ ...base, status: "done" }).success).toBe(false);
    expect(proposalRecordSchema.safeParse({ ...base, targets: [] }).success).toBe(false);
    expect(
      proposalRecordSchema.safeParse({
        ...base,
        targets: [{ ...base.targets[0], baselineSha256: "短指纹" }],
      }).success,
    ).toBe(false);
    expect(proposalRecordSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });

  it("内存仓同接口同语义（id/流转/迁移）", async () => {
    const store = createMemoryProposalStore({ now: () => FIXED_NOW });
    const first = await store.save(makeDraft());
    const second = await store.save(makeDraft());
    expect([first.id, second.id]).toEqual(["prop-20261027-0001", "prop-20261027-0002"]);
    await store.transition(first.id, "archived");
    expect((await store.listHandled()).map((item) => item.id)).toEqual([first.id]);
    expect((await store.get(first.id))?.status).toBe("archived");
  });
});

describe("拒绝语义", () => {
  it("固定文案不得改动，可携带提案 id", () => {
    expect(PROPOSAL_REJECTED_NOTICE).toBe("用户已拒绝该提案，文件未被修改");
    expect(proposalRejectionFeedback()).toEqual({
      proposalId: null,
      notice: "用户已拒绝该提案，文件未被修改",
    });
    expect(proposalRejectionFeedback("prop-20261027-0001")).toEqual({
      proposalId: "prop-20261027-0001",
      notice: "用户已拒绝该提案，文件未被修改",
    });
  });
});
