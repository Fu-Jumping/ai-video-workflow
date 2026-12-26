import { createHash } from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import type { IssueCode, PromptLintRuleId, VerificationIssue } from "./types.js";
import { sharedAgentDocsDir, sharedAgentEntryMergeBlock } from "./agent-workspace.js";
import {
  CONTENT_ROOT_DIRECTORY,
  DECISION_LOG_FILE,
  SCRIPT_FILE,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  STEP_DIR_BY_NUMBER,
  STORY_KERNEL_FILE
} from "./constants.js";
import { hasMigrationSnapshot } from "./content-tree.js";
import { projectionManifestPath } from "./obsidian/manifest.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import { PROMPT_LINT_SUGGESTIONS } from "./prompt-linter.js";
import { declaredReferenceAssetTokens, extractDeclaredTokenFileLinks } from "./reference-assets.js";
import { listStep2SettingDocuments, parseSettingDocument } from "./setting-models.js";

export const ISSUE_GROUPS: Record<IssueCode, string> = {
  "missing-project-root": "Project Root",
  "project-root-not-directory": "Project Root",
  "invalid-sync-target": "Project Root",
  "nested-project": "Project Root",
  "missing-step0-file": "Step 0 Research",
  "invalid-research-source-id": "Step 0 Research",
  "research-sensitive-auth-material": "Step 0 Research",
  "missing-step6-file": "Structure",
  "missing-step7-file": "Structure",
  "missing-step7-source-highlights": "Step 7 Contract",
  "missing-step7-platform-section": "Step 7 Contract",
  "missing-step7-avoid-section": "Step 7 Contract",
  "invalid-step7-overview": "Step 7 Contract",
  "missing-config": "Structure",
  "invalid-project-config": "Configuration",
  "invalid-project-config-yaml": "Configuration",
  "invalid-export-project": "Obsidian Projection",
  "missing-image-default-platform": "Configuration",
  "missing-video-default-platform": "Configuration",
  "missing-step4-section": "Step 4 Contract",
  "step4-forbidden-text": "Step 4 Contract",
  "step4-avoid-double-prefix": "Step 4 Contract",
  "step4-quick-guide-meta-language": "Step 4 Contract",
  "missing-step4-platform-execution-setting": "Step 4 Midjourney",
  "invalid-step4-midjourney-parameter": "Step 4 Midjourney",
  "step4-midjourney-prompt-too-long": "Step 4 Midjourney",
  "invalid-step4-midjourney-style-parameter": "Step 4 Midjourney",
  "invalid-step4-midjourney-stylize-range": "Step 4 Midjourney",
  "invalid-step4-midjourney-chinese-length": "Step 4 Midjourney",
  "invalid-step4-midjourney-copyable-language": "Step 4 Midjourney",
  "missing-step4-gpt-image-2-platform-setting": "Step 4 GPT Image 2",
  "invalid-step4-gpt-image-2-parameter": "Step 4 GPT Image 2",
  "invalid-step4-gpt-image-2-copyable-language": "Step 4 GPT Image 2",
  "missing-step4-dreamina-platform-setting": "Step 4 Dreamina",
  "invalid-step4-dreamina-parameter": "Step 4 Dreamina",
  "invalid-step4-dreamina-copyable-language": "Step 4 Dreamina",
  "step5-generic-negative-only": "Step 5 Contract",
  "step5-forbidden-image-platform-parameter": "Step 5 Contract",
  "missing-step5-platform-execution-setting": "Step 5 Contract",
  "invalid-step5-contract": "Step 5 Contract",
  "missing-shot-group": "Shot Graph",
  "duplicate-shot-id": "Shot Graph",
  "shot-group-mismatch": "Shot Graph",
  "invalid-storyboard-segment-count": "Shot Graph",
  "invalid-keyframe-mapping": "Shot Graph",
  "invalid-shot-duration": "Shot Graph",
  "absolute-path-link": "Links",
  "broken-relative-link": "Links",
  "missing-ide-runtime": "IDE Runtime",
  "missing-shared-agent-entry": "Shared Agent Workspace",
  "invalid-shared-agent-entry": "Shared Agent Workspace",
  "shared-agent-entry-needs-merge": "Shared Agent Workspace",
  "missing-shared-agent-doc": "Shared Agent Workspace",
  "invalid-shared-agent-doc": "Shared Agent Workspace",
  "agent-runtime-conflict": "Shared Agent Workspace",
  "missing-step3-step4-link": "Traceability",
  "broken-step3-step4-link": "Traceability",
  "undeclared-reference-asset": "Traceability",
  "missing-character-triview": "Traceability",
  "missing-scene-reference-image": "Traceability",
  "missing-storyboard-reference-assets": "Traceability",
  "missing-step4-reference-asset": "Traceability",
  "missing-step5-reference-asset": "Traceability",
  "invalid-reference-asset-token": "Traceability",
  "missing-obsidian-dashboard": "Obsidian Projection",
  "invalid-obsidian-dashboard": "Obsidian Projection",
  "missing-obsidian-base": "Obsidian Projection",
  "missing-obsidian-base-view": "Obsidian Projection",
  "invalid-obsidian-base-yaml": "Obsidian Projection",
  "invalid-obsidian-canvas-json": "Obsidian Projection",
  "invalid-obsidian-shot-review": "Obsidian Projection",
  "invalid-obsidian-agent-handoff": "Obsidian Projection",
  "invalid-obsidian-ui-config": "Obsidian Projection",
  "missing-obsidian-source-path": "Obsidian Projection",
  "broken-obsidian-source-path": "Obsidian Projection",
  "invalid-obsidian-frontmatter": "Obsidian Projection",
  "obsidian-absolute-link": "Obsidian Projection",
  "broken-obsidian-markdown-link": "Obsidian Projection",
  "broken-obsidian-markdown-anchor": "Obsidian Projection",
  "missing-obsidian-manifest": "Obsidian Projection",
  "invalid-obsidian-manifest": "Obsidian Projection",
  "missing-obsidian-manifest-file": "Obsidian Projection",
  "obsidian-manifest-hash-mismatch": "Obsidian Projection",
  "obsidian-manifest-source-mismatch": "Obsidian Projection",
  "obsidian-view-stale": "Obsidian Projection",
  "obsidian-vault-not-directory": "Obsidian Projection",
  "unsafe-obsidian-force-target": "Obsidian Projection",
  "step1-assumption-markers": "Step 1 Decisions",
  "step1-decision-log-missing": "Step 1 Decisions",
  "step1-decision-log-unconfirmed": "Step 1 Decisions",
  "step1-interview-log-empty": "Step 1 Decisions",
  "invalid-deviations-yaml": "Deviations",
  "invalid-deviation-entry": "Deviations",
  "invalid-media-record": "Media Records",
  "duplicate-media-record": "Media Records",
  "media-record-identity-mismatch": "Media Records",
  "duplicate-media-version": "Media Records",
  "media-record-missing-file": "Media Records",
  "media-record-empty-file": "Media Records",
  "media-record-size-mismatch": "Media Records",
  "media-record-hash-mismatch": "Media Records",
  "media-record-unsafe-path": "Media Records",
  "media-record-selection-missing": "Media Records",
  "media-identity-conflict": "Media Records",
  "media-pack-conflict": "Media Records",
  "unsupported-content-format": "Content Tree",
  "content-tree-missing": "Content Tree",
  "content-tree-incomplete": "Content Tree",
  "content-tree-pending": "Content Tree",
  "content-block-marker-invalid": "Content Tree",
  "content-index-missing": "Content Tree",
  "content-index-stale": "Content Tree",
  "content-legacy-and-tree-coexist": "Content Tree",
  "content-identity-invalid": "Content Tree",
  "content-segment-prefix-mismatch": "Content Tree",
  "content-summary-stale": "Content Tree",
  "content-execution-stale": "Content Tree",
  "content-summary-execution-mismatch": "Content Tree",
  "content-summary-manual-drift": "Content Tree",
  "content-write-failed": "Content Tree",
  "missing-setting-id": "Setting IDs",
  "invalid-setting-id": "Setting IDs",
  "duplicate-setting-id": "Setting IDs",
  "wrong-setting-id-kind": "Setting IDs",
  "roughcut-plan-mismatch": "Rough-Cut & Delivery",
  "roughcut-missing-material": "Rough-Cut & Delivery",
  "jianying-draft-error": "Rough-Cut & Delivery",
  "jianying-draft-skip": "Rough-Cut & Delivery",
  "shot-duration-exceeded": "Step 5 Contract",
  "prompt-compass-word": "Prompt Lint",
  "prompt-meta-language": "Prompt Lint",
  "prompt-negative-in-positive": "Prompt Lint",
  "prompt-slot-overload": "Prompt Lint",
  "dialogue-coverage-check": "Prompt Lint",
  "prompt-body-drift": "Prompt Lint",
  "dialect-reminder-check": "Prompt Lint",
  "stale-downstream-document": "Freshness"
};

function ideForRuntimeIssue(issue: VerificationIssue): string {
  const marker = `${issue.path ?? ""} ${issue.message}`;
  if (marker.includes(".cursor/")) {
    return "cursor";
  }
  if (marker.includes(".claude/") || marker.includes("CLAUDE.md") || marker.includes("Claude Code")) {
    return "claude-code";
  }
  if (marker.includes(".trae/") || marker.includes("Trae")) {
    return "trae";
  }
  return "codex";
}

export interface IssueExplanation {
  group: string;
  advice: string[];
}

export interface ExplainIssueOptions {
  defaultVideoPlatform?: string;
  defaultVideoModel?: string;
}

export interface DoctorReportIssueItem extends VerificationIssue {
  advice: string[];
}

export interface DoctorReportGroup {
  group: string;
  items: DoctorReportIssueItem[];
}

export interface DoctorReportSummary {
  issueCount: number;
  warningCount: number;
  acceptedDeviationCount: number;
  groupCount: number;
  staleCount?: number;
}

export interface DoctorReport {
  ok: boolean;
  projectRoot?: string;
  summary: DoctorReportSummary;
  groups: DoctorReportGroup[];
  acceptedDeviations?: VerificationIssue[];
  warnings?: VerificationIssue[];
  freshness?: FreshnessReport;
}

export interface BuildDoctorReportInput {
  issues: VerificationIssue[];
  warnings?: VerificationIssue[];
  acceptedDeviations?: VerificationIssue[];
  projectRoot?: string;
  defaultVideoPlatform?: string;
  defaultVideoModel?: string;
  freshness?: FreshnessReport;
}

export function explainIssue(
  issue: VerificationIssue,
  options?: ExplainIssueOptions
): IssueExplanation {
  const defaultVideoPlatform = options?.defaultVideoPlatform ?? "seedance";
  const defaultVideoModel = options?.defaultVideoModel;
  const group = ISSUE_GROUPS[issue.code] ?? "Other";
  const advice: string[] = [];

  if (issue.code === "missing-project-root") {
    advice.push("Choose an existing creative project directory, or create one first with `cranefilm init` from a clean parent directory.");
  }
  if (issue.code === "project-root-not-directory") {
    advice.push("Pass the project directory path, not a file path.");
  }
  if (issue.code === "invalid-sync-target") {
    advice.push("Run `sync` only on an existing cranefilm creative project, not the tool repository or source tree.");
  }
  if (issue.code === "nested-project") {
    advice.push("Move the nested project out to its own parent directory. Do not keep one cranefilm project inside another.");
  }
  if (issue.code === "missing-config") {
    advice.push("If this is a new project, create it in a clean parent directory with `cranefilm init`. If files already exist here, inspect them before initializing.");
  }
  if (issue.code === "invalid-project-config" || issue.code === "invalid-project-config-yaml") {
    advice.push("Fix `project.config.yaml` so it uses the official pack, a supported IDE, supported default platforms, and `workflow.enhanced_flow.enabled: true` or `false`.");
  }
  if (issue.code === "invalid-export-project") {
    advice.push("Restore the missing project Step directories, then run `verify` before exporting or verifying the Obsidian projection.");
  }
  if (issue.code === "missing-image-default-platform") {
    advice.push("Add `platforms.image.default` to `project.config.yaml`.");
  }
  if (issue.code === "missing-video-default-platform") {
    advice.push("Add `platforms.video.default` to `project.config.yaml`.");
  }
  if (issue.code === "absolute-path-link") {
    advice.push("Replace the link with a relative path.");
  }
  if (issue.code === "broken-relative-link") {
    advice.push("Fix the Markdown link so its target exists relative to the referencing file, or use a backtick path text instead of a Markdown link.");
  }
  if (issue.code === "undeclared-reference-asset") {
    advice.push("Align the Step 3/4/5 reference asset name with the Step 2 declaration (02_世界设定/{角色,场景,道具,风格}/<实体>/00_<实体>.md): rename the @xx三视图/@xx场景图 token or update Step 2 to declare the same name.");
  }
  if (issue.code === "missing-step6-file") {
    advice.push("Restore the missing Step 6 execution plan file.");
  }
  if (issue.code === "missing-step7-file") {
    advice.push("Restore the missing Step 7 publish material file, or remove the 07_发布物料 directory if this project does not do multi-platform publishing.");
  }
  if (issue.code === "missing-step7-source-highlights") {
    advice.push("在 Step 7 物料文件补 `## 来源亮点`，用相对路径引用 Step 1 故事内核与 Step 3 分镜高光。");
  }
  if (issue.code === "missing-step7-platform-section") {
    advice.push("在 Step 7 物料文件补至少一个 `## 平台名` 区块（抖音/快手、B站、小红书、视频号、YouTube）。");
  }
  if (issue.code === "missing-step7-avoid-section") {
    advice.push("在 Step 7 物料文件末尾补 `## 避免:` / `## 避免：`，列出不得出现的内部代号与编造卖点。");
  }
  if (issue.code === "invalid-step7-overview") {
    advice.push("在 `00_发布总表.md` 补齐 `## 一、平台清单与规格` 与 `## 四、发布前核对清单`。");
  }
  if (issue.code === "missing-step0-file") {
    advice.push("Restore the missing Step 0 research template file, or set `workflow.research_step.enabled: false` only if this project starts from a complete script.");
  }
  if (issue.code === "invalid-research-source-id") {
    advice.push("Rename the research source directory to the stable `SRC-0001` format.");
  }
  if (issue.code === "research-sensitive-auth-material") {
    advice.push("Remove cookies, tokens, account data, private messages, or browser login state from project text files. Keep them only in ignored local runtime/profile storage.");
  }
  if (issue.code === "missing-step4-section") {
    advice.push("恢复步骤四必需段落：`快速导读`、`中文完整版本`、`可复制提示词`，并补齐 `避免：`。");
  }
  if (issue.code === "step4-forbidden-text") {
    advice.push("Replace inherited or context-dependent wording with a self-contained visual prompt.");
  }
  if (issue.code === "step4-avoid-double-prefix") {
    advice.push("移除 Step 4 负面约束中重复出现的 `避免：避免：` 前缀，仅保留单次 `避免：`。");
  }
  if (issue.code === "step4-quick-guide-meta-language") {
    advice.push("清理 Step 4 `快速导读` 中的导演元语言（如“导演意图”“本镜目的”），改为画面可见描述。");
  }
  if (issue.code === "missing-step4-gpt-image-2-platform-setting") {
    advice.push("在 Step 4 文件补齐 `## 平台执行参数`，并显式写入 `gpt-image-2`（可执行 `content assemble` 自动生成）。");
  }
  if (issue.code === "invalid-step4-gpt-image-2-parameter") {
    advice.push("从 Step 4 GPT Image 2 可复制提示词和平台执行参数中移除 Midjourney 专属参数（如 `--v 8.2`、`--ar`、`--style raw`、`--stylize`、`--oref` 等）。");
  }
  if (issue.code === "invalid-step4-gpt-image-2-copyable-language") {
    advice.push("将 Step 4 GPT Image 2 `可复制提示词` 改为清晰自然语言描述并保持与 `中文完整版本` 一致。");
  }
  if (issue.code === "missing-step4-platform-execution-setting") {
    advice.push("在 Step 4 文件补齐 `## 平台执行参数`，并显式写入 `midjourney`、`--v 8.2`、`--ar` 及 `--style raw`。");
  }
  if (issue.code === "invalid-step4-midjourney-parameter") {
    advice.push("从 Step 4 可复制提示词和平台执行参数中移除 V8 不支持的参数：`--cref`、`--cw`、`--q`、`::`。");
  }
  if (issue.code === "step4-midjourney-prompt-too-long") {
    advice.push("将 Step 4 可复制提示词正文（去掉 `避免` 段后）压缩到 1024 字符以内。");
  }
  if (issue.code === "invalid-step4-midjourney-style-parameter") {
    advice.push("在 Step 4 `平台执行参数` 的 `风格参数` 使用 `--style raw`（工作区统一写法），不要写 `--style rawx` 等变体。");
  }
  if (issue.code === "invalid-step4-midjourney-stylize-range") {
    advice.push("将 Step 4 `平台执行参数` 的 stylize 数值调整到 0-1000 范围内。");
  }
  if (issue.code === "invalid-step4-midjourney-chinese-length") {
    advice.push("将 Step 4 `中文完整版本` 正文扩充到至少 180 个非空白字符。");
  }
  if (issue.code === "invalid-step4-midjourney-copyable-language") {
    advice.push("将 Step 4 `可复制提示词` 改为英文正文；中文完整版本保留中文，二者语义保持一致。");
  }
  if (issue.code === "missing-step4-dreamina-platform-setting") {
    advice.push("在 Step 4 文件补齐 `## 平台执行参数`，并显式写入 `dreamina`（可执行 `content assemble` 自动生成，公开参数见 `workflow/indexes/platform-dreamina-canvas.md`）。");
  }
  if (issue.code === "invalid-step4-dreamina-copyable-language") {
    advice.push("将 Step 4 `可复制提示词` 改为中文自然语言正文；即梦画布支持中文提示词，无需另写英文。");
  }
  if (issue.code === "invalid-step4-dreamina-parameter") {
    advice.push("从 Step 4 可复制提示词和平台执行参数中移除 Midjourney 参数（如 `--v 8.2`、`--ar`、`--style raw`、`--stylize`、`--oref` 等）。");
  }
  if (issue.code === "step5-generic-negative-only") {
    advice.push("在 Step 5 `## 负面约束` 中补充本镜头专属的画面避雷项，不要只重复模板通用条目。");
  }
  if (issue.code === "step5-forbidden-image-platform-parameter") {
    advice.push("从 Step 5 文件中移除图片平台参数（如 `--v 8.2`、`--ar`、`--style raw`、`--stylize`）；Step 5 只写视频平台执行设置。");
  }
  if (issue.code === "missing-step5-platform-execution-setting") {
    if (defaultVideoPlatform === "seedance") {
      const seedanceModelLabel = defaultVideoModel?.trim() || "Seedance 2.0";
      advice.push(`在对应 Step 5 文件的 \`平台执行设置\` 补齐 ${seedanceModelLabel} 全能参考模式、目标时长、画幅、参考素材、素材上传顺序和负面约束，并与 \`project.config.yaml\` 的默认视频平台 \`platforms.video.default\` 保持一致；不要写密钥、账号、绝对路径或平台缓存。`);
    } else {
      advice.push(`在对应 Step 5 文件的 \`平台执行设置\` 补齐默认视频平台名（${defaultVideoPlatform}，与 \`project.config.yaml\` 的 \`platforms.video.default\` 一致）、目标时长、画幅、参考素材、素材上传顺序和负面约束；非 seedance 平台不需要写 \`Seedance 2.0\` 或 \`全能参考模式\`。不要写密钥、账号、绝对路径或平台缓存。`);
    }
  }
  if (issue.code === "invalid-step5-contract") {
    advice.push("按 `元信息 / 平台执行设置 / 参考素材映射 / 可复制提示词 / 负面约束` 重建文件；镜头段从 `镜头1：` 连续编号，并在全局收束中显式写 `无配乐、无字幕`。");
  }
  if (issue.code === "missing-shot-group") {
    advice.push(`把镜头与分镜整理到内容树匹配的 \`${CONTENT_ROOT_DIRECTORY}/场-001/镜头组-001/\` 目录及对应的 \`00_镜头组总览.md\` 下。`);
  }
  if (issue.code === "duplicate-shot-id" || issue.code === "shot-group-mismatch") {
    advice.push("保证镜头编号在项目内全局唯一，并让同一镜头的 Step 3/4/5 文件位于同一个镜头组。");
  }
  if (issue.code === "invalid-storyboard-segment-count") {
    advice.push("在 Step 3 使用 1-6 个从 `分镜 1` 开始连续编号的分镜；默认 1-2 个，复杂内容最多 6 个。");
  }
  if (issue.code === "invalid-keyframe-mapping") {
    advice.push(
      `在 \`${CONTENT_ROOT_DIRECTORY}/场-XXX/镜头组-XXX/镜头-NNN/分镜-NN.md\` 的 \`## 二、本段关键帧\` 中按 \`#### 关键帧 01\` 整镜连续编号，写清关键时刻与提示词，再运行 \`cranefilm content assemble --project <path>\` 刷新 \`${STEP4_PROMPT_SHEET_REL_PATH}\`。`
    );
  }
  if (issue.code === "missing-ide-runtime") {
    const ide = ideForRuntimeIssue(issue);
    advice.push(`Run \`cranefilm sync --project <path> --ide ${ide}\` to restore the IDE runtime files.`);
  }
  if (issue.code === "missing-shared-agent-entry" || issue.code === "missing-shared-agent-doc") {
    advice.push("Run `cranefilm sync --project <path> --ide <id>` to create the shared agent workspace files.");
  }
  if (issue.code === "invalid-shared-agent-entry" || issue.code === "invalid-shared-agent-doc") {
    advice.push("Merge the shared cranefilm markers into the existing user-owned file; do not overwrite local instructions blindly.");
  }
  if (issue.code === "shared-agent-entry-needs-merge") {
    advice.push("Keep the existing `AGENTS.md`; merge this cranefilm block into it:");
    advice.push("");
    advice.push("```md");
    for (const line of sharedAgentEntryMergeBlock().split("\n")) {
      advice.push(line);
    }
    advice.push("```");
    advice.push("Do not copy Cherry Studio private memory, tokens, local paths, or platform caches into project truth.");
  }
  if (issue.code === "agent-runtime-conflict") {
    advice.push(`Regenerate the platform runtime mirror with \`cranefilm sync --project <path> --ide <id>\`, then keep platform-specific rules aligned with \`AGENTS.md\` and \`${sharedAgentDocsDir}/\`.`);
  }
  if (issue.code === "missing-step3-step4-link") {
    advice.push("Add a relative link from the storyboard card to the matching Step 4 image prompt.");
  }
  if (issue.code === "broken-step3-step4-link") {
    advice.push("Fix the Step 4 link target or create the referenced image prompt file.");
  }
  if (issue.code === "missing-character-triview") {
    advice.push("在 `02_世界设定/角色/<角色名>/00_<角色名>.md` 中补齐 `@角色名三视图` 声明。");
  }
  if (issue.code === "missing-scene-reference-image") {
    advice.push("在 `02_世界设定/场景/<场景名>/00_<场景名>.md` 中补齐 `@场景名场景图` 声明。");
  }
  if (issue.code === "missing-storyboard-reference-assets") {
    advice.push("在分镜文件的 `## 参考资产要求` 段落补齐所需 `@角色三视图` / `@场景场景图` 声明。");
  }
  if (issue.code === "missing-step4-reference-asset") {
    advice.push(`在对应的 \`${CONTENT_ROOT_DIRECTORY}/\` 分镜源文件中补齐要求的 \`@\` 参考资产，然后重跑 \`content assemble\` 刷新 \`${STEP4_PROMPT_SHEET_REL_PATH}\`。`);
  }
  if (issue.code === "missing-step5-reference-asset") {
    advice.push(`在对应的 \`${CONTENT_ROOT_DIRECTORY}/\` 镜头与分镜源文件中补齐关键帧与参考资产引用，然后重跑 \`content assemble\` 刷新 \`${STEP5_PROMPT_SHEET_REL_PATH}\`。`);
  }
  if (issue.code === "invalid-reference-asset-token") {
    advice.push("检查 `[@名称](ref:id)` 或 `@资产` 标记，确保引用的实体编号与名称在 `02_世界设定/` 或内容树中已正确声明。");
  }
  if (issue.code === "invalid-shot-duration") {
    advice.push("调整镜头或分镜时长，使其不超过当前生效的单镜时长上限（默认 30 秒创作上限；可在 `project.config.yaml` 的 `platforms.video.max_shot_seconds` 显式配置超过 30 秒、最高 120 秒）。");
  }
  if (issue.code === "step1-assumption-markers") {
    advice.push("逐项确认 `01_概念策划/` 中的 `[assumption]` 待确认判断，并将定稿结论记录到 `01_概念策划/00_决策记录.md`。");
  }
  if (issue.code === "step1-decision-log-missing" || issue.code === "step1-decision-log-unconfirmed" || issue.code === "step1-interview-log-empty") {
    advice.push("先完成 Step 1 决策访谈并补齐 `01_概念策划/00_决策记录.md`（确认全部 P0 决策项）。");
  }
  if (issue.code === "broken-obsidian-markdown-link" || issue.code === "broken-obsidian-markdown-anchor") {
    advice.push("运行 `cranefilm export-obsidian --project <path> --in-project-view --force` 重建 Obsidian 投影并修复内部链接与锚点。");
  }
  if (issue.code === "obsidian-vault-not-directory") {
    advice.push("将 Obsidian 输出路径指向一个目录而非文件，然后重新运行 `export-obsidian`。");
  }
  if (issue.code === "invalid-deviations-yaml" || issue.code === "invalid-deviation-entry") {
    advice.push("检查并修复 `deviations.yaml` 的 YAML 语法与字段格式，或改用 `cranefilm deviation add` 规范登记偏离。");
  }
  if (
    issue.code === "invalid-media-record" ||
    issue.code === "duplicate-media-record" ||
    issue.code === "media-record-identity-mismatch" ||
    issue.code === "duplicate-media-version" ||
    issue.code === "media-record-missing-file" ||
    issue.code === "media-record-empty-file" ||
    issue.code === "media-record-size-mismatch" ||
    issue.code === "media-record-hash-mismatch" ||
    issue.code === "media-record-unsafe-path" ||
    issue.code === "media-record-selection-missing" ||
    issue.code === "media-identity-conflict" ||
    issue.code === "media-pack-conflict"
  ) {
    advice.push("检查 `素材记录/` 与对应媒体目录（`02_世界设定/<类别>/<实体>/`、`04_关键帧生成/<场>/<组>/<镜>/`、`05_视频生成/<场>/<组>/<镜>/`）的一致性：使用 `cranefilm media ingest` / `media import-batch` 重新规范入库，移除重复或损坏记录后重跑 `verify`。");
  }
  if (issue.code === "unsupported-content-format") {
    advice.push("检查 `project.config.yaml` 的 `formatVersion`、`minAppVersion` 与 `content.format_version`；若为新版项目请先升级工具后再打开。");
  }
  if (
    issue.code === "content-tree-missing" ||
    issue.code === "content-tree-incomplete" ||
    issue.code === "content-tree-pending" ||
    issue.code === "content-identity-invalid" ||
    issue.code === "content-segment-prefix-mismatch"
  ) {
    advice.push(`按内容树结构（\`${CONTENT_ROOT_DIRECTORY}/场-XXX/镜头组-XXX/镜头-NNN/\` 及 \`分镜-NN.md\`、\`镜头N：\` 前缀）补齐或修正命名后，运行 \`cranefilm content assemble --project <path>\`。`);
  }
  if (
    issue.code === "content-index-missing" ||
    issue.code === "content-index-stale" ||
    issue.code === "content-summary-stale" ||
    issue.code === "content-execution-stale" ||
    issue.code === "content-summary-execution-mismatch"
  ) {
    advice.push(`运行 \`cranefilm content assemble --project <path>\` 刷新 \`${SETTING_OVERVIEW_REL_PATH}\`、内容树总表、\`${STEP4_PROMPT_SHEET_REL_PATH}\`、\`${STEP5_PROMPT_SHEET_REL_PATH}\` 与 \`06_执行计划/03_剪映后期剪辑清单.md\`（不要直接手改派生总单文件）。`);
  }
  if (issue.code === "content-block-marker-invalid" || issue.code === "content-summary-manual-drift") {
    advice.push(`自动区块标记损坏或被手改：请将改动写入 \`${CONTENT_ROOT_DIRECTORY}/\` 对应的分镜源文件，再运行 \`cranefilm content assemble --project <path> --force\` 恢复自动区块（覆盖前会备份到 \`.tmp/\`）。`);
  }
  if (issue.code === "content-legacy-and-tree-coexist") {
    advice.push(`内容树模式下请勿保留旧版 \`03_分镜脚本\`/\`04_图片提示词\`/\`05_视频提示词\`/\`内容\` 镜头正文：将其迁入 \`已迁移/\` 只读快照目录并保留 \`${CONTENT_ROOT_DIRECTORY}/\` 为唯一事实源。`);
  }
  if (issue.code === "content-write-failed") {
    advice.push("检查目标文件是否被外部程序占用或权限受限，关闭占用后重试 `cranefilm content assemble --project <path>`。");
  }
  if (
    issue.code === "missing-setting-id" ||
    issue.code === "invalid-setting-id" ||
    issue.code === "duplicate-setting-id" ||
    issue.code === "wrong-setting-id-kind"
  ) {
    advice.push("核对 `02_世界设定/{角色,场景,道具,风格}/<实体>/00_<实体>.md` 中各条目的稳定 `- ID：` 字段，确保前缀（`chr-`/`scn-`/`sta-`/`ang-`/`prop-`/`sty-`）正确且全局唯一。");
  }
  if (
    issue.code === "roughcut-plan-mismatch" ||
    issue.code === "roughcut-missing-material" ||
    issue.code === "jianying-draft-error" ||
    issue.code === "jianying-draft-skip"
  ) {
    advice.push("检查粗剪计划与已选用视频/音频素材文件是否齐全，确认每个镜头均已收编并通过审核后再重新导出粗剪或剪映草稿。");
  }
  if (issue.code === "missing-obsidian-dashboard" || issue.code === "missing-obsidian-base") {
    advice.push("Rerun `cranefilm export-obsidian --project <path> --in-project-view --force`, or export again to the external vault with `--out <vault>`.");
  }
  if (issue.code === "invalid-obsidian-dashboard" || issue.code === "missing-obsidian-base-view") {
    advice.push("Regenerate the Obsidian projection with `cranefilm export-obsidian --project <path> --in-project-view` so the review dashboards and Bases views match the current exporter.");
  }
  if (issue.code === "invalid-obsidian-canvas-json") {
    advice.push("Regenerate the Obsidian projection with `cranefilm export-obsidian --project <path> --in-project-view`; do not hand-edit generated Canvas JSON.");
  }
  if (issue.code === "invalid-obsidian-shot-review") {
    advice.push("Regenerate the Obsidian projection with `cranefilm export-obsidian --project <path> --in-project-view` so each `02_按镜头联查/单镜头/` page and `02_按镜头联查/逐镜头审阅画布/` canvas matches the current single-shot review format.");
  }
  if (issue.code === "invalid-obsidian-agent-handoff") {
    advice.push("Regenerate the Obsidian projection with `cranefilm export-obsidian --project <path> --in-project-view` so `03_审阅工具/01_智能体交接.md` and each `02_按镜头联查/单镜头/` page expose copy-ready agent context. Edit source Step files, not generated projection files.");
  }
  if (issue.code === "invalid-obsidian-ui-config") {
    advice.push("Delete or regenerate `.obsidian/cranefilm-suggested/`; these files are optional UI suggestions, not project truth.");
  }
  if (issue.code === "invalid-obsidian-base-yaml") {
    advice.push("Regenerate the Obsidian projection with `cranefilm export-obsidian --project <path> --in-project-view`; do not hand-edit generated `.base` YAML.");
  }
  if (
    issue.code === "missing-obsidian-source-path" ||
    issue.code === "broken-obsidian-source-path" ||
    issue.code === "invalid-obsidian-frontmatter"
  ) {
    advice.push("Regenerate the projection with `cranefilm export-obsidian --project <path> --in-project-view` so each generated note has valid YAML frontmatter and a relative `源文件路径`.");
  }
  if (issue.code === "obsidian-absolute-link") {
    advice.push("Replace the Obsidian projection link with a vault-relative path or regenerate the projection with `cranefilm export-obsidian --project <path> --in-project-view`.");
  }
  if (issue.code === "missing-obsidian-manifest" || issue.code === "invalid-obsidian-manifest" || issue.code === "missing-obsidian-manifest-file") {
    advice.push("Rerun `cranefilm export-obsidian --project <path> --in-project-view` to refresh the projection manifest, or use `--out <vault>` for an external vault.");
  }
  if (issue.code === "obsidian-manifest-hash-mismatch") {
    advice.push("Review the modified generated file, move user notes into `04_个人笔记/`, then rerun `cranefilm export-obsidian --project <path> --in-project-view` or use `--force` for a clean rebuild.");
  }
  if (issue.code === "obsidian-manifest-source-mismatch") {
    advice.push("Regenerate the projection with `cranefilm export-obsidian --project <path> --in-project-view` and confirm each manifest `sourcePath` points to a project-relative Step file.");
  }
  if (issue.code === "obsidian-view-stale") {
    advice.push("Rerun `cranefilm export-obsidian --project <path> --in-project-view` or export again to the external vault path.");
  }
  if (issue.code === "unsafe-obsidian-force-target") {
    advice.push("Do not use `--force` on an Obsidian output directory that contains `.git`. Use incremental export, or remove the nested repository manually only if that repository is intentional and backed up.");
  }
  if (issue.code === "shot-duration-exceeded") {
    advice.push("缩减本镜时长或拆分镜头，或在 `project.config.yaml` 的 `platforms.video.max_shot_seconds` 提高单镜时长上限（如 30）。");
  }
  if (issue.code in PROMPT_LINT_SUGGESTIONS) {
    advice.push(PROMPT_LINT_SUGGESTIONS[issue.code as PromptLintRuleId]);
  }
  if (issue.code === "stale-downstream-document") {
    advice.push("上游设定或剧本已更新，请按提示刷新对应下游产物（如运行 `content assemble` 或 `export-obsidian --in-project-view`）。");
  }

  return { group, advice };
}

export function buildDoctorReport({
  issues,
  warnings,
  acceptedDeviations,
  projectRoot,
  defaultVideoPlatform = "seedance",
  defaultVideoModel,
  freshness
}: BuildDoctorReportInput): DoctorReport {
  const byGroup = new Map<string, DoctorReportIssueItem[]>();
  const explainOptions: ExplainIssueOptions = {
    defaultVideoPlatform,
    defaultVideoModel
  };
  for (const issue of issues) {
    const explained = explainIssue(issue, explainOptions);
    const bucket = byGroup.get(explained.group) ?? [];
    bucket.push({ ...issue, advice: explained.advice });
    byGroup.set(explained.group, bucket);
  }
  const reportGroups: DoctorReportGroup[] = [...byGroup.entries()].map(([group, items]) => ({
    group,
    items
  }));
  const summary: DoctorReportSummary = {
    issueCount: issues.length,
    warningCount: warnings?.length ?? 0,
    acceptedDeviationCount: acceptedDeviations?.length ?? 0,
    groupCount: reportGroups.length,
    ...(freshness ? { staleCount: freshness.staleItems.length } : {})
  };
  return {
    ok: issues.length === 0,
    ...(projectRoot ? { projectRoot } : {}),
    summary,
    groups: reportGroups,
    ...(acceptedDeviations && acceptedDeviations.length > 0 ? { acceptedDeviations } : {}),
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
    ...(freshness ? { freshness } : {})
  };
}

export async function diagnoseProject({
  issues,
  warnings,
  acceptedDeviations,
  defaultVideoPlatform = "seedance",
  defaultVideoModel
}: {
  issues: VerificationIssue[];
  warnings?: VerificationIssue[];
  acceptedDeviations?: VerificationIssue[];
  defaultVideoPlatform?: string;
  defaultVideoModel?: string;
}): Promise<string> {
  const report = buildDoctorReport({
    issues,
    warnings,
    acceptedDeviations,
    defaultVideoPlatform,
    defaultVideoModel
  });
  const lines: string[] = ["# Doctor Report", ""];
  if (report.groups.length === 0) {
    lines.push("未发现阻塞性问题（0 个错误）。", "");
  }
  for (const { group, items } of report.groups) {
    lines.push(`## ${group}`, "");
    for (const item of items) {
      lines.push(`- ${item.message}${item.path ? ` (${item.path})` : ""}`);
      for (const adviceLine of item.advice) {
        lines.push(adviceLine.length === 0 ? "" : `  ${adviceLine}`);
      }
    }
    lines.push("");
  }
  if (acceptedDeviations && acceptedDeviations.length > 0) {
    lines.push("## 已登记偏离（不阻塞 verify）", "");
    for (const deviation of acceptedDeviations) {
      lines.push(`- [${deviation.code}] ${deviation.message}${deviation.path ? ` (${deviation.path})` : ""}`);
    }
    lines.push("");
  }
  const step1Warnings = (warnings ?? []).filter((warning) => warning.code.startsWith("step1-"));
  const lintWarnings = (warnings ?? []).filter((warning) => !warning.code.startsWith("step1-"));
  if (step1Warnings.length > 0) {
    lines.push("## Step 1 决策提醒（软警告，不阻塞 verify）", "");
    for (const warning of step1Warnings) {
      lines.push(`- ${warning.message}${warning.path ? ` (${warning.path})` : ""}`);
    }
    lines.push("  下一步：先完成 Step 1 决策访谈（`01_概念策划/00_决策记录.md`），再进入 Step 2。", "");
  }
  if (lintWarnings.length > 0) {
    lines.push("## Prompt Linter 提示（软警告，不阻塞 verify）", "");
    for (const warning of lintWarnings) {
      lines.push(`- [${warning.code}] ${warning.message}${warning.path ? ` (${warning.path})` : ""}`);
    }
    lines.push("  下一步：按需优化提示词；可在 `project.config.yaml` 通过 `lint.rules.<ruleId>` 调整为 `off` 或 `error`。", "");
  }
  return lines.join("\n");
}

export interface FreshnessItem {
  downstreamPath: string;
  upstreamPath: string;
  reason: string;
  suggestion: string;
  upstreamMtimeMs?: number;
  downstreamMtimeMs?: number;
}

export interface FreshnessReport {
  ok: boolean;
  checkedAt: string;
  thresholdSeconds: number;
  staleItems: FreshnessItem[];
  issues: VerificationIssue[];
}

export interface CheckProjectFreshnessOptions {
  thresholdSeconds?: number;
}

export const DEFAULT_FRESHNESS_THRESHOLD_SECONDS = 2;

function normalizePosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function safeLstatFileInsideRoot(projectRoot: string, absPath: string): Promise<fs.Stats | null> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, absPath, "Freshness scan target");
  } catch {
    return null;
  }
  const stat = await fs.lstat(absPath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  return stat;
}

async function listMarkdownRecursive(projectRoot: string, root: string, current = root): Promise<string[]> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, current, "Freshness scan directory");
  } catch {
    return [];
  }
  const dirStat = await fs.lstat(current).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  const entries = await fs.readdir(current, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.name === "_媒体" || entry.name === ".git" || entry.name === ".tmp" || entry.name === "已迁移") {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listMarkdownRecursive(projectRoot, root, fullPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      results.push(normalizePosix(path.relative(root, fullPath)));
    }
  }
  return results.sort();
}

interface UpstreamSourceMeta {
  relPath: string;
  fileName: string;
  mtimeMs: number;
  tokens: string[];
  refIds: string[];
}

interface CollectedUpstreamSources {
  scriptSource: UpstreamSourceMeta | null;
  storyKernelSource: UpstreamSourceMeta | null;
  step2Sources: UpstreamSourceMeta[];
  allSources: UpstreamSourceMeta[];
}

function contentReferencesUpstreamSource(content: string, source: UpstreamSourceMeta): boolean {
  if (content.includes(source.fileName) || content.includes(source.relPath)) {
    return true;
  }
  if (source.tokens.some((token) => content.includes(token))) {
    return true;
  }
  if (source.refIds.some((refId) => content.includes(refId))) {
    return true;
  }
  return false;
}

async function collectUpstreamSources(projectRoot: string): Promise<CollectedUpstreamSources> {
  let scriptSource: UpstreamSourceMeta | null = null;
  const scriptRelPath = normalizePosix(path.posix.join(STEP_DIR_BY_NUMBER[1], SCRIPT_FILE));
  const scriptAbsPath = path.join(projectRoot, ...scriptRelPath.split("/"));
  const scriptStat = await safeLstatFileInsideRoot(projectRoot, scriptAbsPath);
  if (scriptStat) {
    scriptSource = {
      relPath: scriptRelPath,
      fileName: SCRIPT_FILE,
      mtimeMs: scriptStat.mtimeMs,
      tokens: [],
      refIds: []
    };
  }

  let storyKernelSource: UpstreamSourceMeta | null = null;
  const kernelRelPath = normalizePosix(path.posix.join(STEP_DIR_BY_NUMBER[1], STORY_KERNEL_FILE));
  const kernelAbsPath = path.join(projectRoot, ...kernelRelPath.split("/"));
  const kernelStat = await safeLstatFileInsideRoot(projectRoot, kernelAbsPath);
  if (kernelStat) {
    storyKernelSource = {
      relPath: kernelRelPath,
      fileName: STORY_KERNEL_FILE,
      mtimeMs: kernelStat.mtimeMs,
      tokens: [],
      refIds: []
    };
  }

  const step2Sources: UpstreamSourceMeta[] = [];
  const step2Docs = await listStep2SettingDocuments(projectRoot);
  for (const doc of step2Docs) {
    const relPath = normalizePosix(doc.relPath);
    const fileName = path.posix.basename(relPath);
    if (fileName === SETTING_OVERVIEW_FILE) continue;
    const absPath = path.join(projectRoot, ...relPath.split("/"));
    const stat = await safeLstatFileInsideRoot(projectRoot, absPath);
    if (!stat) continue;

    const tokenSet = new Set<string>();
    for (const asset of declaredReferenceAssetTokens(doc.content, { relPath })) {
      tokenSet.add(asset.token);
    }
    for (const token of extractDeclaredTokenFileLinks(doc.content, relPath).keys()) {
      tokenSet.add(token);
    }
    const refIdSet = new Set<string>();
    const parsed = parseSettingDocument(doc.content, relPath);
    for (const item of parsed.items) {
      if (item.id.length > 0) refIdSet.add(`ref:${item.id}`);
      for (const child of item.children) {
        if (child.id.length > 0) refIdSet.add(`ref:${child.id}`);
      }
    }

    step2Sources.push({
      relPath,
      fileName,
      mtimeMs: stat.mtimeMs,
      tokens: [...tokenSet],
      refIds: [...refIdSet]
    });
  }
  step2Sources.sort((left, right) => right.mtimeMs - left.mtimeMs);

  const allSources = [
    ...(scriptSource ? [scriptSource] : []),
    ...(storyKernelSource ? [storyKernelSource] : []),
    ...step2Sources
  ].sort((left, right) => right.mtimeMs - left.mtimeMs);
  return { scriptSource, storyKernelSource, step2Sources, allSources };
}

export async function checkProjectFreshness(
  projectRoot: string,
  options?: CheckProjectFreshnessOptions
): Promise<FreshnessReport> {
  const rawThreshold = options?.thresholdSeconds;
  const thresholdSeconds =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold) && rawThreshold >= 0
      ? rawThreshold
      : DEFAULT_FRESHNESS_THRESHOLD_SECONDS;
  const skewMs = thresholdSeconds * 1000;

  const staleItems: FreshnessItem[] = [];
  const issues: VerificationIssue[] = [];
  const recordedDownstreams = new Set<string>();
  const { scriptSource, step2Sources, allSources } = await collectUpstreamSources(projectRoot);
  const newestAllUpstream = allSources[0];
  const newestStep2Upstream = step2Sources[0];

  const recordStale = (item: FreshnessItem): void => {
    if (recordedDownstreams.has(item.downstreamPath)) {
      return;
    }
    recordedDownstreams.add(item.downstreamPath);
    staleItems.push(item);
    issues.push({
      code: "stale-downstream-document",
      message: `${item.downstreamPath} 落后于上游 ${item.upstreamPath}（${item.reason}）；建议：${item.suggestion}`,
      path: item.downstreamPath
    });
  };

  // 1) Step 1 同级与 Step 0 简报只以 Step 1《剧本.md》为上游，绝不把 Step 2 设定反向判为 Step 1 上游。
  if (scriptSource) {
    const scriptDownstreamRelPaths: Array<{ relPath: string; suggestion: string }> = [
      {
        relPath: normalizePosix(path.posix.join(STEP_DIR_BY_NUMBER[1], STORY_KERNEL_FILE)),
        suggestion: "核对并同步更新故事内核.md，使其与最新剧本保持一致"
      },
      {
        relPath: normalizePosix(path.posix.join(STEP_DIR_BY_NUMBER[1], DECISION_LOG_FILE)),
        suggestion: "核对并补充 00_决策记录.md，确保关键剧本变更已留痕"
      },
      {
        relPath: normalizePosix(path.posix.join(STEP_DIR_BY_NUMBER[0], "04_创作简报.md")),
        suggestion: "核对 04_创作简报.md 是否需要与最新剧本结论同步"
      }
    ];

    for (const target of scriptDownstreamRelPaths) {
      const absTarget = path.join(projectRoot, ...target.relPath.split("/"));
      const targetStat = await safeLstatFileInsideRoot(projectRoot, absTarget);
      if (!targetStat) continue;
      if (scriptSource.mtimeMs - targetStat.mtimeMs > skewMs) {
        const diffSec = Math.round((scriptSource.mtimeMs - targetStat.mtimeMs) / 1000);
        recordStale({
          downstreamPath: target.relPath,
          upstreamPath: scriptSource.relPath,
          reason: `修改时间晚于下游 ${diffSec} 秒`,
          suggestion: target.suggestion,
          upstreamMtimeMs: scriptSource.mtimeMs,
          downstreamMtimeMs: targetStat.mtimeMs
        });
      }
    }
  }

  // 2) Obsidian 投影清单（_views/obsidian/）独立执行哈希/软链/越界校验，不依赖剧本或 Step 2 文件是否存在。
  const obsidianRoot = path.join(projectRoot, "_views", "obsidian");
  if (await fs.pathExists(obsidianRoot)) {
    const manifestCandidates = [projectionManifestPath, "manifest.json"];
    for (const candidate of manifestCandidates) {
      const manifestAbs = path.join(obsidianRoot, candidate);
      if (!(await fs.pathExists(manifestAbs))) continue;
      const manifestRel = normalizePosix(path.posix.join("_views", "obsidian", candidate));
      try {
        await assertNoSymlinkInsideRoot(projectRoot, manifestAbs, "Obsidian projection manifest");
      } catch (error) {
        recordStale({
          downstreamPath: manifestRel,
          upstreamPath: newestAllUpstream?.relPath ?? "上游文档",
          reason: error instanceof Error ? error.message : "manifest 路径包含符号链接，已拒绝读取",
          suggestion: "移除符号链接后重新运行 export-obsidian 生成普通文件清单",
          upstreamMtimeMs: newestAllUpstream?.mtimeMs,
          downstreamMtimeMs: 0
        });
        continue;
      }
      const manifestStat = await fs.lstat(manifestAbs).catch(() => null);
      if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
        recordStale({
          downstreamPath: manifestRel,
          upstreamPath: newestAllUpstream?.relPath ?? "上游文档",
          reason: manifestStat?.isSymbolicLink() ? "manifest 是符号链接，已拒绝读取" : "manifest 不是普通文件",
          suggestion: "重新运行 export-obsidian 生成普通文件清单",
          upstreamMtimeMs: newestAllUpstream?.mtimeMs,
          downstreamMtimeMs: 0
        });
        continue;
      }
      let staleReason: string | null = null;
      let staleUpstream = newestAllUpstream?.relPath ?? "上游文档";
      let parsed: { files?: Array<{ sourcePath?: string; sourceContentHash?: string }> } | null = null;
      try {
        parsed = (await fs.readJson(manifestAbs)) as {
          files?: Array<{ sourcePath?: string; sourceContentHash?: string }>;
        };
      } catch {
        staleReason = "manifest JSON 无法解析";
      }
      if (!staleReason && parsed && Array.isArray(parsed.files)) {
        const resolvedProjectRoot = path.resolve(projectRoot);
        const normProjectRoot = process.platform === "win32" ? resolvedProjectRoot.toLowerCase() : resolvedProjectRoot;
        const realProjectRoot = await fs.realpath(resolvedProjectRoot).catch(() => null);
        const normRealProjectRoot =
          realProjectRoot && process.platform === "win32" ? realProjectRoot.toLowerCase() : realProjectRoot;
        for (const entry of parsed.files) {
          if (!entry || typeof entry !== "object" || typeof entry.sourcePath !== "string" || typeof entry.sourceContentHash !== "string") {
            continue;
          }
          if (!entry.sourcePath || !entry.sourceContentHash) continue;
          const normEntryPath = normalizePosix(entry.sourcePath);
          const srcAbs = path.resolve(resolvedProjectRoot, ...normEntryPath.split("/").filter(Boolean));
          const normSrcAbs = process.platform === "win32" ? srcAbs.toLowerCase() : srcAbs;
          const rel = path.relative(normProjectRoot, normSrcAbs);
          if (
            normEntryPath.startsWith("/") ||
            /^[A-Za-z]:/u.test(normEntryPath) ||
            normEntryPath.includes("\0") ||
            !rel ||
            rel === ".." ||
            rel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(rel)
          ) {
            staleReason = "manifest 引用的源文件路径越出项目目录";
            staleUpstream = normEntryPath;
            break;
          }
          const srcStat = await fs.lstat(srcAbs).catch(() => null);
          if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
            staleReason = srcStat && (srcStat.isSymbolicLink() || !srcStat.isFile())
              ? "manifest 引用的源文件不是普通文件"
              : "manifest 引用的源文件已不存在";
            staleUpstream = normEntryPath;
            break;
          }
          const realSrcAbs = await fs.realpath(srcAbs).catch(() => null);
          const normRealSrcAbs = realSrcAbs && process.platform === "win32" ? realSrcAbs.toLowerCase() : realSrcAbs;
          const realRel = normRealProjectRoot && normRealSrcAbs ? path.relative(normRealProjectRoot, normRealSrcAbs) : "..";
          if (
            !realRel ||
            realRel === ".." ||
            realRel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(realRel)
          ) {
            staleReason = "manifest 引用的源文件路径解析后越出项目目录";
            staleUpstream = normEntryPath;
            break;
          }
          try {
            const currentHash = sha256Text(await fs.readFile(srcAbs, "utf8"));
            if (currentHash !== entry.sourceContentHash) {
              staleReason = "manifest 记录的源文件内容哈希已过期";
              staleUpstream = normEntryPath;
              break;
            }
          } catch {
            staleReason = "manifest 引用的源文件无法读取";
            staleUpstream = normEntryPath;
            break;
          }
        }
      }
      if (!staleReason && newestAllUpstream && newestAllUpstream.mtimeMs - manifestStat.mtimeMs > skewMs) {
        const diffSec = Math.round((newestAllUpstream.mtimeMs - manifestStat.mtimeMs) / 1000);
        staleReason = `投影清单时间落后上游 ${diffSec} 秒`;
      }
      if (staleReason) {
        recordStale({
          downstreamPath: manifestRel,
          upstreamPath: staleUpstream,
          reason: staleReason,
          suggestion: `cranefilm export-obsidian --project "${projectRoot}" --in-project-view`,
          upstreamMtimeMs: newestAllUpstream?.mtimeMs,
          downstreamMtimeMs: manifestStat.mtimeMs
        });
      }
      break;
    }
  }

  // 3) Step 2 设定总表（02_世界设定/00_设定总表.md）相对 Step 2 实体文档的新鲜度。
  if (newestStep2Upstream) {
    const overviewAbs = path.join(projectRoot, ...SETTING_OVERVIEW_REL_PATH.split("/"));
    const overviewStat = await safeLstatFileInsideRoot(projectRoot, overviewAbs);
    if (overviewStat && newestStep2Upstream.mtimeMs - overviewStat.mtimeMs > skewMs) {
      const diffSec = Math.round((newestStep2Upstream.mtimeMs - overviewStat.mtimeMs) / 1000);
      recordStale({
        downstreamPath: SETTING_OVERVIEW_REL_PATH,
        upstreamPath: newestStep2Upstream.relPath,
        reason: `修改时间晚于下游 ${diffSec} 秒`,
        suggestion: `运行 cranefilm content assemble --project "${projectRoot}" 刷新 02_世界设定/00_设定总表.md`,
        upstreamMtimeMs: newestStep2Upstream.mtimeMs,
        downstreamMtimeMs: overviewStat.mtimeMs
      });
    }
  }

  // 4) 对外合作文档相对 Step 1/2 上游的新鲜度。
  if (newestAllUpstream) {
    const coopDir = path.join(projectRoot, "对外合作");
    for (const rel of await listMarkdownRecursive(projectRoot, coopDir)) {
      const relPath = normalizePosix(path.posix.join("对外合作", rel));
      const absTarget = path.join(projectRoot, ...relPath.split("/"));
      const targetStat = await safeLstatFileInsideRoot(projectRoot, absTarget);
      if (!targetStat) continue;
      if (newestAllUpstream.mtimeMs - targetStat.mtimeMs > skewMs) {
        const diffSec = Math.round((newestAllUpstream.mtimeMs - targetStat.mtimeMs) / 1000);
        recordStale({
          downstreamPath: relPath,
          upstreamPath: newestAllUpstream.relPath,
          reason: `修改时间晚于下游 ${diffSec} 秒`,
          suggestion: "重新核对对外合作说明与最新设定/剧本一致性",
          upstreamMtimeMs: newestAllUpstream.mtimeMs,
          downstreamMtimeMs: targetStat.mtimeMs
        });
      }
    }
  }

  // 5) Step 3 内容树（03_分镜与镜头/）镜头汇总（00_镜头-*.md / 镜头-*.md）与分镜正文（分镜-*.md）新鲜度。
  let newestContentSource: { relPath: string; mtimeMs: number } | null = null;
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  const contentFiles = await listMarkdownRecursive(projectRoot, contentRoot);
  for (const rel of contentFiles) {
    const baseName = path.posix.basename(rel);
    if (!/^(?:(?:00_)?镜头-|分镜-).*\.md$/u.test(baseName)) continue;
    const shotRelPath = normalizePosix(path.posix.join(CONTENT_ROOT_DIRECTORY, rel));
    if (await hasMigrationSnapshot(projectRoot, shotRelPath)) continue;
    const shotAbsPath = path.join(contentRoot, ...rel.split("/"));
    const shotStat = await safeLstatFileInsideRoot(projectRoot, shotAbsPath);
    if (!shotStat) continue;
    if (!newestContentSource || shotStat.mtimeMs > newestContentSource.mtimeMs) {
      newestContentSource = { relPath: shotRelPath, mtimeMs: shotStat.mtimeMs };
    }
    if (allSources.length === 0) continue;
    const shotContent = await fs.readFile(shotAbsPath, "utf8");
    const newerReferenced = allSources.find(
      (source) =>
        contentReferencesUpstreamSource(shotContent, source) &&
        source.mtimeMs - shotStat.mtimeMs > skewMs
    );
    if (newerReferenced) {
      const diffSec = Math.round((newerReferenced.mtimeMs - shotStat.mtimeMs) / 1000);
      recordStale({
        downstreamPath: shotRelPath,
        upstreamPath: newerReferenced.relPath,
        reason: `直接引用的上游文档较新 ${diffSec} 秒`,
        suggestion: `先复核并按需更新 ${shotRelPath}（及对应分镜正文）以同步 ${newerReferenced.relPath} 的变更；确认更新后再运行 cranefilm content assemble --project "${projectRoot}" 刷新发片提示词总单（仅执行 content assemble 在自动区块无变化时不会刷新本镜头文件时间）`,
        upstreamMtimeMs: newerReferenced.mtimeMs,
        downstreamMtimeMs: shotStat.mtimeMs
      });
    }
  }

  // 6) Step 4 / Step 5 发片提示词总单相对 Step 3 内容树及直接引用 Step 2 设定的新鲜度。
  const dispatchSheetUpstreams: Array<{ relPath: string; mtimeMs: number }> = [];
  for (const sheetRelPath of [STEP4_PROMPT_SHEET_REL_PATH, STEP5_PROMPT_SHEET_REL_PATH]) {
    if (await hasMigrationSnapshot(projectRoot, sheetRelPath)) continue;
    const sheetAbsPath = path.join(projectRoot, ...sheetRelPath.split("/"));
    const sheetStat = await safeLstatFileInsideRoot(projectRoot, sheetAbsPath);
    if (!sheetStat) continue;
    dispatchSheetUpstreams.push({ relPath: sheetRelPath, mtimeMs: sheetStat.mtimeMs });

    let bestUpstream: { relPath: string; mtimeMs: number } | null = null;
    if (newestContentSource && newestContentSource.mtimeMs - sheetStat.mtimeMs > skewMs) {
      bestUpstream = newestContentSource;
    }
    if (step2Sources.length > 0) {
      const sheetContent = await fs.readFile(sheetAbsPath, "utf8");
      const newerStep2 = step2Sources.find(
        (source) =>
          contentReferencesUpstreamSource(sheetContent, source) &&
          source.mtimeMs - sheetStat.mtimeMs > skewMs
      );
      if (newerStep2 && (!bestUpstream || newerStep2.mtimeMs > bestUpstream.mtimeMs)) {
        bestUpstream = { relPath: newerStep2.relPath, mtimeMs: newerStep2.mtimeMs };
      }
    }
    if (bestUpstream) {
      const diffSec = Math.round((bestUpstream.mtimeMs - sheetStat.mtimeMs) / 1000);
      recordStale({
        downstreamPath: sheetRelPath,
        upstreamPath: bestUpstream.relPath,
        reason: `修改时间晚于下游 ${diffSec} 秒`,
        suggestion: `运行 cranefilm content assemble --project "${projectRoot}" 刷新 ${sheetRelPath}`,
        upstreamMtimeMs: bestUpstream.mtimeMs,
        downstreamMtimeMs: sheetStat.mtimeMs
      });
    }
  }

  // 7) Step 6 执行计划与 Step 7 发布物料相对 Step 1–5 上游的新鲜度。
  const lateStageUpstreams: Array<{ relPath: string; mtimeMs: number }> = [
    ...allSources.map((s) => ({ relPath: s.relPath, mtimeMs: s.mtimeMs })),
    ...(newestContentSource ? [newestContentSource] : []),
    ...dispatchSheetUpstreams
  ].sort((left, right) => right.mtimeMs - left.mtimeMs);
  const newestLateStageUpstream = lateStageUpstreams[0];
  if (newestLateStageUpstream) {
    for (const [stepDir, suggestion] of [
      [STEP_DIR_BY_NUMBER[6], "核对并更新 06_执行计划/，使其与最新分镜、设定及发片提示词保持一致"],
      [STEP_DIR_BY_NUMBER[7], "核对并更新 07_发布物料/，确保来源亮点与发布文案反映最新成片内容"]
    ] as const) {
      const dirAbs = path.join(projectRoot, stepDir);
      for (const rel of await listMarkdownRecursive(projectRoot, dirAbs)) {
        const relPath = normalizePosix(path.posix.join(stepDir, rel));
        if (await hasMigrationSnapshot(projectRoot, relPath)) continue;
        const absTarget = path.join(projectRoot, ...relPath.split("/"));
        const targetStat = await safeLstatFileInsideRoot(projectRoot, absTarget);
        if (!targetStat) continue;
        if (newestLateStageUpstream.mtimeMs - targetStat.mtimeMs > skewMs) {
          const diffSec = Math.round((newestLateStageUpstream.mtimeMs - targetStat.mtimeMs) / 1000);
          recordStale({
            downstreamPath: relPath,
            upstreamPath: newestLateStageUpstream.relPath,
            reason: `修改时间晚于下游 ${diffSec} 秒`,
            suggestion,
            upstreamMtimeMs: newestLateStageUpstream.mtimeMs,
            downstreamMtimeMs: targetStat.mtimeMs
          });
        }
      }
    }
  }

  return {
    ok: staleItems.length === 0,
    checkedAt: new Date().toISOString(),
    thresholdSeconds,
    staleItems,
    issues
  };
}

export function renderFreshnessReport(report: FreshnessReport): string {
  const lines: string[] = [
    "# 全仓新鲜度巡检报告（Freshness Report）",
    "",
    `> 时间差阈值：${report.thresholdSeconds} 秒（可通过 \`--threshold-seconds <秒数>\` 调整）`,
    ""
  ];
  if (report.staleItems.length === 0) {
    lines.push("全仓文档均处于最新状态（未检测到过期下游文件）。");
    return lines.join("\n");
  }
  lines.push(`共发现 ${report.staleItems.length} 处可能过期的下游文件：`, "");
  for (const item of report.staleItems) {
    lines.push(`- [过期] ${item.downstreamPath}`);
    lines.push(`  - 上游真源：${item.upstreamPath}（${item.reason}）`);
    lines.push(`  - 刷新建议：${item.suggestion}`);
  }
  return lines.join("\n");
}
