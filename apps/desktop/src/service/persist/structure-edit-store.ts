import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AVW_STRUCTURE_DRAFT_REL_PATH, AVW_STRUCTURE_EDITS_REL_DIR } from "./avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { structureOperationsSchema, type StructureOperation } from "../project/structure-impact.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const fileReceiptSchema = z.object({
  relPath: z.string().min(1), action: z.enum(["create", "update", "delete"]),
  beforeSha256: digest.nullable(), afterSha256: digest.nullable(),
  status: z.enum(["pending", "written", "failed", "skipped"]), reason: z.string().optional(),
}).strict();
export const structureReceiptSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().uuid(), createdAt: z.string(), updatedAt: z.string(),
  fingerprint: digest, confirmationScope: z.array(z.string()), backupDirectory: z.string().nullable(),
  status: z.enum(["applying", "success", "conflict", "backup-failed", "write-failed", "self-check-failed", "partial", "rolled-back"]),
  files: z.array(fileReceiptSchema), error: z.string().optional(),
  restore: z.object({
    at: z.string(), status: z.enum(["conflict", "partial", "self-check-failed", "success"]),
    files: z.array(z.object({ relPath: z.string(), status: z.enum(["restored", "unchanged", "failed", "skipped"]), reason: z.string().optional() }).strict()),
    error: z.string().optional(),
  }).strict().optional(),
  impact: z.object({
    affectedNodes: z.array(z.string()),
    needsRecheck: z.array(z.object({ nodeId: z.string(), reason: z.string() }).strict()),
    invalidatedDraftIds: z.array(z.string().uuid()).optional(),
    shots: z.array(z.object({ shotId: z.string(), nodeId: z.string(), reason: z.string() }).strict()).optional(),
  }).strict(),
  reviewedCandidates: z.array(z.string()).optional(),
}).strict();
export type StructureReceipt = z.infer<typeof structureReceiptSchema>;

const draftSchema = z.object({ schemaVersion: z.literal(1), updatedAt: z.string(), baselineFingerprint: digest, operations: structureOperationsSchema }).strict();
export type StructureDraft = z.infer<typeof draftSchema>;

export async function structureStorePath(root: string, relPath: string): Promise<string> {
  const realRoot = await realpath(root);
  const candidate = path.resolve(realRoot, relPath);
  const relative = path.relative(realRoot, candidate);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("结构持久化路径越出项目。");
  let current = realRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("结构持久化路径含符号链接，拒绝读写。");
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  return candidate;
}

const draftRelPath = AVW_STRUCTURE_DRAFT_REL_PATH;
const receiptDirectory = AVW_STRUCTURE_EDITS_REL_DIR;

export async function readStructureDraft(root: string): Promise<StructureDraft | null> {
  try {
    return draftSchema.parse(JSON.parse(await readFile(await structureStorePath(root, draftRelPath), "utf8")));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw new Error("结构编辑草稿损坏或不可读，保留原字节，不允许覆盖。");
  }
}

export async function saveStructureDraft(root: string, baselineFingerprint: string, operations: StructureOperation[]): Promise<StructureDraft> {
  await readStructureDraft(root);
  const value = draftSchema.parse({ schemaVersion: 1, updatedAt: new Date().toISOString(), baselineFingerprint, operations });
  const destination = await structureStorePath(root, draftRelPath);
  await atomicWriteFile(destination, `${JSON.stringify(value, null, 2)}\n`, { allowedRoot: await realpath(root) });
  return value;
}

export async function saveStructureReceipt(root: string, receipt: StructureReceipt): Promise<void> {
  const value = structureReceiptSchema.parse(receipt);
  const destination = await structureStorePath(root, `${receiptDirectory}/${receipt.id}.json`);
  await atomicWriteFile(destination, `${JSON.stringify(value, null, 2)}\n`, { allowedRoot: await realpath(root) });
}

export async function readStructureReceipt(root: string, id: string): Promise<StructureReceipt> {
  if (!z.string().uuid().safeParse(id).success) throw new Error("写入回执 ID 不合法。");
  try {
    return structureReceiptSchema.parse(JSON.parse(await readFile(await structureStorePath(root, `${receiptDirectory}/${id}.json`), "utf8")));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") throw new Error("结构写入回执不存在。");
    throw new Error("结构写入回执损坏或不可读，保留原字节。");
  }
}

export interface CorruptStructureReceiptInfo {
  fileName: string;
  reason: string;
}

export interface SafeStructureReceiptsResult {
  receipts: StructureReceipt[];
  corruptFiles: CorruptStructureReceiptInfo[];
}

export async function listStructureReceipts(root: string): Promise<StructureReceipt[]> {
  let names: string[];
  try { names = await readdir(await structureStorePath(root, receiptDirectory)); }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    if (error instanceof Error && error.message.includes("符号链接")) return [];
    throw error;
  }
  const results: StructureReceipt[] = [];
  for (const name of names.filter((item) => /^[0-9a-f-]{36}\.json$/u.test(item))) results.push(await readStructureReceipt(root, name.slice(0, -5)));
  return results;
}

/**
 * 容错枚举结构编辑回执（纯只读、零写入）：
 * 跳过损坏 JSON 或非法 UUID 文件并记录 corruptFiles，防止单份损坏回执阻断项目打开与读链路。
 */
export async function listStructureReceiptsSafe(root: string): Promise<SafeStructureReceiptsResult> {
  let names: string[];
  try {
    names = await readdir(await structureStorePath(root, receiptDirectory));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { receipts: [], corruptFiles: [] };
    if (error instanceof Error && error.message.includes("符号链接")) return { receipts: [], corruptFiles: [] };
    throw error;
  }
  const receipts: StructureReceipt[] = [];
  const corruptFiles: CorruptStructureReceiptInfo[] = [];
  for (const name of names.filter((item) => /^[0-9a-f-]{36}\.json$/iu.test(item))) {
    try {
      receipts.push(await readStructureReceipt(root, name.slice(0, -5)));
    } catch (error: unknown) {
      corruptFiles.push({
        fileName: name,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { receipts, corruptFiles };
}
