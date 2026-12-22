import { lstatSync } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  SETTING_OVERVIEW_REL_PATH,
  STEP0_FILES,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP6_FILES,
  STEP7_FILES,
  STEP_DIR_BY_NUMBER,
  researchStepEnabled,
} from "ai-video-workflow/lib/constants";
import { listStep2SettingDocuments } from "ai-video-workflow/lib/setting-models";
import { readProjectConfig } from "ai-video-workflow/lib/project-config";
import type { ProjectSnapshot } from "./read-model.js";

export const projectStepSchema = z.enum(["planning", "settings", "storyboard", "images", "videos", "production", "delivery", "publish"]);
export type ProjectStepId = z.infer<typeof projectStepSchema>;
export interface ProjectDocument { id: string; title: string; relPath: string; content: string; shotId?: string }
export interface ProjectDocumentsView { documents: ProjectDocument[]; warnings?: string[]; researchEnabled?: boolean }

/** 只接受规范相对文件名；拒绝备份、运行日志、迁移快照与 .avw 运行目录。 */
export function isFormalDocumentPath(value: string): boolean {
  return value.length > 0 && !path.isAbsolute(value) && !/^[a-z]:/iu.test(value) && !value.includes("\\") &&
    value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && !part.startsWith(".") && !/^(?:backups?|logs?|versions?|已迁移|备份|工作记录|\.avw)$/iu.test(part)) &&
    value.endsWith(".md");
}

const OPTIONAL_PLANNING_FILES = [
  "01_概念策划/00_决策记录.md",
  "01_概念策划/01_自由抽卡沙盒.md",
  "01_概念策划/自由抽卡对比沙盒.md",
] as const;

function optionalFormalFilePresentSync(projectRoot: string, relPath: string): boolean {
  if (!projectRoot) return false;
  try {
    lstatSync(path.join(projectRoot, relPath));
    return true;
  } catch {
    return false;
  }
}

/** 固定正式文件 + 打开快照已识别的材料；不递归扫描项目目录。 */
export function documentCandidates(snapshot: ProjectSnapshot, step: ProjectStepId, researchEnabled = true): Array<{ relPath: string; shotId?: string }> {
  const candidates: Array<{ relPath: string; shotId?: string }> = [];
  const add = (relPath: string | undefined, shotId?: string) => {
    if (relPath !== undefined && isFormalDocumentPath(relPath)) candidates.push({ relPath, ...(shotId === undefined ? {} : { shotId }) });
  };
  const fixed = (number: number, names: readonly string[]) => names.forEach((name) => add(`${STEP_DIR_BY_NUMBER[number]}/${name}`));
  if (step === "planning") {
    // 研究关闭时 Step 0 不是必需材料，不再制造「文件缺失」告警；界面据此省略研究组。
    if (researchEnabled) fixed(0, STEP0_FILES);
    add(snapshot.concept.kernel.relPath);
    add(snapshot.concept.script.relPath);
    for (const relPath of OPTIONAL_PLANNING_FILES) {
      if (optionalFormalFilePresentSync(snapshot.projectRoot, relPath)) add(relPath);
    }
  } else if (step === "settings") {
    if (optionalFormalFilePresentSync(snapshot.projectRoot, SETTING_OVERVIEW_REL_PATH)) {
      add(SETTING_OVERVIEW_REL_PATH);
    }
    if (snapshot.settings.documents !== undefined) {
      for (const doc of snapshot.settings.documents) add(doc.relPath);
    } else {
      add(snapshot.settings.characters.relPath);
      add(snapshot.settings.scenes.relPath);
    }
  } else if (step === "storyboard") {
    add(snapshot.overviewTables.shotOverview?.relPath);
    add(snapshot.overviewTables.storyboardOverview?.relPath);
    for (const scene of snapshot.scenes) {
      add(scene.overviewRelPath);
      for (const group of scene.groups) add(group.overviewRelPath);
    }
    for (const shot of snapshot.shots) {
      add(shot.summaryRelPath, shot.shotId);
      for (const storyboard of shot.storyboards) add(storyboard.relPath, shot.shotId);
    }
  } else if (step === "images") {
    add(STEP4_PROMPT_SHEET_REL_PATH);
  } else if (step === "videos") {
    add(STEP5_PROMPT_SHEET_REL_PATH);
  } else if (step === "production" || step === "delivery") fixed(6, STEP6_FILES);
  else if (step === "publish") fixed(7, STEP7_FILES);
  return [...new Map(candidates.map((candidate) => [candidate.relPath, candidate])).values()];
}

/**
 * 「其他材料」的受控发现：只扫描项目内普通目录的 Markdown，沿用正式文档的全部读取门禁。
 * 过程目录、隐藏目录、正式步骤目录、内容树与软链都不进入；深度与数量设上限，避免大项目无界遍历。
 */
const MATERIAL_SKIP = /^(?:\.|\.avw$|00_|01_|02_|03_|04_|05_|06_|07_|内容|已迁移|备份|backups?|logs?|versions?|工作记录|素材记录|outputs?|node_modules|_views|\.git$|dist$|tmp$|temp$)/iu;

const ROOT_ONLY_AGENT_FILES = new Set(["gemini.md", "soul.md", "user.md"]);

/** 智能体协作镜像与入口说明不是创作材料，不进入「其他材料」候选。 */
function isAgentWorkspaceEntry(name: string, isDirectory: boolean, depth: number): boolean {
  const lower = name.toLowerCase();
  if (isDirectory) {
    return name === "智能体工作区" || (depth === 0 && lower === "assets");
  }
  if (lower === "agents.md" || lower === "claude.md") return true;
  return depth === 0 && ROOT_ONLY_AGENT_FILES.has(lower);
}

export async function discoverPlanningMaterials(projectRoot: string): Promise<{ relPaths: string[]; warnings: string[] }> {
  const root = await realpath(projectRoot);
  const relPaths: string[] = [];
  const warnings: string[] = [];
  const check = async (relativeDir: string, depth: number): Promise<void> => {
    if (depth > 4 || relPaths.length >= 200) return;
    let entries;
    try {
      entries = await readdir(path.join(root, relativeDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") || MATERIAL_SKIP.test(name)) continue;
      if (isAgentWorkspaceEntry(name, entry.isDirectory(), depth)) continue;
      const relPath = relativeDir.length === 0 ? name : `${relativeDir}/${name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await check(relPath, depth + 1); continue; }
      if (!entry.isFile() || !name.toLowerCase().endsWith(".md")) continue;
      if (isFormalDocumentPath(relPath)) relPaths.push(relPath);
    }
  };
  await check("", 0);
  try {
    const entries = await readdir(path.join(root, "工作记录"), { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))) {
      warnings.push("工作记录的 Markdown 属于过程记录，当前正式文档读取合同不覆盖，未作为其他材料展示。");
    }
  } catch {
    // 没有工作记录目录时无需提示。
  }
  return { relPaths: [...new Set(relPaths)].sort(), warnings };
}

async function readCandidates(root: string, candidates: readonly { relPath: string; shotId?: string }[], warnings: string[]): Promise<ProjectDocument[]> {
  const documents: ProjectDocument[] = [];
  for (const candidate of [...new Map(candidates.map((item) => [item.relPath, item])).values()]) {
    try {
      const absolute = await realpath(path.join(root, candidate.relPath));
      const relative = path.relative(root, absolute);
      if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
        warnings.push(`${candidate.relPath}：拒绝读取指向项目外的软链。`);
        continue;
      }
      const relativePosix = relative.split(path.sep).join("/");
      if (relative.length === 0 || !isFormalDocumentPath(relativePosix)) {
        warnings.push(`${candidate.relPath}：拒绝读取非正式文档或受保护路径。`);
        continue;
      }
      if (!(await stat(absolute)).isFile()) { warnings.push(`${candidate.relPath}：不是可读正式文件。`); continue; }
      const content = await readFile(absolute, "utf8");
      if (content.includes("\0")) { warnings.push(`${candidate.relPath}：拒绝读取二进制内容。`); continue; }
      const heading = content.match(/^#\s+(.+?)\s*\r?$/mu)?.[1];
      documents.push({ id: candidate.relPath, title: heading ?? path.posix.basename(candidate.relPath, ".md"), ...candidate, content });
    } catch (error: unknown) {
      const code = (error as { code?: string }).code;
      warnings.push(`${candidate.relPath}：${code === "ENOENT" ? "文件缺失" : "读取失败"}。`);
    }
  }
  return documents;
}

/**
 * 通用正式文档读取：只返回固定正式文件与快照已识别材料。
 * 聊天上下文、草稿指纹与创作草稿基线都走这里；自定义材料不得仅因被发现就进入这些基线。
 */
export async function readProjectDocuments(snapshot: ProjectSnapshot, step: ProjectStepId): Promise<ProjectDocumentsView> {
  const root = await realpath(snapshot.projectRoot);
  const warnings: string[] = [];
  const projectConfig = step === "planning" ? await readProjectConfig(snapshot.projectRoot).then((result) => result.config).catch(() => null) : null;
  const researchEnabled = projectConfig === null ? undefined : researchStepEnabled(projectConfig);
  let candidates = documentCandidates(snapshot, step, researchEnabled !== false);
  if (step === "settings") {
    const liveSettingDocs = await listStep2SettingDocuments(root).catch(() => []);
    const merged = new Map(candidates.map((item) => [item.relPath, item]));
    for (const doc of liveSettingDocs) {
      if (isFormalDocumentPath(doc.relPath) && !merged.has(doc.relPath)) {
        merged.set(doc.relPath, { relPath: doc.relPath });
      }
    }
    candidates = [...merged.values()];
  }
  const documents = await readCandidates(root, candidates, warnings);
  return { documents, ...(warnings.length === 0 ? {} : { warnings }), ...(researchEnabled === undefined ? {} : { researchEnabled }) };
}

/** 策划页专用读取：正式材料 + 受控发现的其他材料；只供 #/planning 阅读界面使用。 */
export async function readPlanningWorkspaceDocuments(snapshot: ProjectSnapshot): Promise<ProjectDocumentsView> {
  const base = await readProjectDocuments(snapshot, "planning");
  const discovered = await discoverPlanningMaterials(snapshot.projectRoot);
  const warnings = [...(base.warnings ?? []), ...discovered.warnings];
  const root = await realpath(snapshot.projectRoot);
  const custom = await readCandidates(root, discovered.relPaths.map((relPath) => ({ relPath })), warnings);
  const documents = [...base.documents, ...custom.filter((document) => !base.documents.some((item) => item.id === document.id))];
  return { ...base, documents, ...(warnings.length === 0 ? {} : { warnings }) };
}

/** 明确引用时按需读取一份可见材料；不参与任何自动基线。 */
export async function readExplicitProjectDocument(snapshot: ProjectSnapshot, documentId: string): Promise<ProjectDocument | null> {
  if (!isFormalDocumentPath(documentId)) return null;
  let root: string;
  try { root = await realpath(snapshot.projectRoot); } catch { return null; }
  const warnings: string[] = [];
  return (await readCandidates(root, [{ relPath: documentId }], warnings))[0] ?? null;
}
