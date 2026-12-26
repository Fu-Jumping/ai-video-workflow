// 第 2 步「世界设定」三栏暗房工作台：4 类目录树 + 状态/角度 CRUD + 直写保存（含三方冲突对比）+ 安全改名 + 平台动态生图与四态选图。
import {
  AlertCircle, ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Copy, Crop,
  FileText, Image as ImageIcon, Layers, MoreHorizontal, Package, Palette,
  PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Plus, RotateCcw, Save,
  Search, ShieldAlert, Trash2, UserRound, X, ZoomIn,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  extractSettingFieldLabelParts,
  findPrimarySettingField,
  matchesSettingFieldLabel,
  parseSettingDocument as parseFormalSetting,
} from "cranefilm/lib/setting-models-core";
import type { HumanReviewState } from "cranefilm/lib/media-human-state";
import type { ProjectDocument } from "../../../service/project/project-documents.js";
import { GenerationExtensionSlot } from "../../components/extensions/generation-extension-slot.js";
import type { GenerationExtensionReferenceInput } from "../../lib/generation-extension-client.js";
import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { UserText } from "../../components/user-text.js";
import { CropDialog } from "../../components/references/CropDialog.js";
import { ReferenceSlotBar, type AttachedReferenceSlot } from "../../components/references/ReferenceSlotBar.js";
import { Button } from "../../components/ui/button.js";
import { MarkdownView } from "../../components/ui/markdown-view.js";
import {
  consumePendingRefJump,
  findRefPulseTarget,
  pulseRefElement,
  useMarkdownRefPulse,
} from "../../components/ui/ref-pulse.js";
import { desktopClient, type SettingMediaChainView } from "../../lib/api-client.js";
import { getDesktopBridge } from "../../lib/desktop.js";
import {
  clearHotExitStash,
  computeHotExitBaseHash,
  isPlainObject,
  readHotExitStash,
  registerUnsavedSource,
  saveHotExitStash,
} from "../../lib/hot-exit-stash.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  useExternalWorkspaceSync,
} from "../../components/workspace/external-files-changed-banner.js";
import { ExternalHandoffButton } from "../../components/workspace/external-handoff-button.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { consumeSettingEntityHandoff } from "../../lib/overview-generation-client.js";
import { referencesClient, type ReferenceViewItem } from "../../lib/references-client.js";
import { navigate, registerNavigationGuard } from "../../lib/router.js";
import { useWriteMode } from "../../lib/shell-status.js";
import { useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";
import {
  step2SettingsClient,
  Step2ApiError,
  type SettingConflictDetails,
  type Step2EntityMediaCandidate,
  type Step2LinkedShotSummary,
  type Step2SettingsWorkspaceView,
  type Step2WorkspaceEntity,
  type Step2WorkspaceVariant,
} from "../../lib/step2-settings-client.js";
import type { StoryboardReviewView } from "../../lib/workbench-contracts.js";
import {
  getSettingsMemory,
  rememberSettingsView,
  type SettingsAssetFilter,
  type SettingsCategoryFilter,
  type SettingsMode,
} from "./settings-memory.js";

type Category = "character" | "scene" | "prop" | "style";
type AssetStatus = "ready" | "missing" | "unbound";
type ExtendedSettingMediaKind = "foundation" | "state" | "scene-foundation" | "angle" | "prop" | "style";
type ExtendedSettingMediaChainView = Omit<SettingMediaChainView, "kind"> & { kind: ExtendedSettingMediaKind };
type EntitySourceMode = "live" | "fallback-documents";
type SettingsSelection = { kind: "entity"; entityId: string } | null;

interface SettingField {
  label: string;
  value: string;
  line: number;
}

interface SettingState {
  id: string;
  name: string;
  kind: "state" | "angle";
  fields: SettingField[];
  startLine: number;
  endLine: number;
  raw: string;
  sectionSha256?: string;
}

interface SettingImage {
  fileName: string;
  absolutePath?: string;
  relativePath?: string;
  version?: number;
  candidate?: number;
  fromShot?: string;
}

interface SettingUse {
  shotId: string;
  name: string;
  relPath: string;
  matchReason?: string;
}

interface SettingEntry {
  id: string;
  category: Category;
  name: string;
  overview: string;
  basePrompt: string;
  documentId: string;
  relPath: string;
  startLine: number;
  endLine: number;
  raw: string;
  fileSha256?: string;
  sectionSha256?: string;
  isMain?: boolean;
  needsImage?: boolean;
  fields: SettingField[];
  states: SettingState[];
  token: string | null;
  distinct: string[];
  status: AssetStatus;
  issue: string | null;
  image: SettingImage | null;
  uses: SettingUse[];
}

interface DraftEntry {
  name?: string;
  overview?: string;
  basePrompt?: string;
  isMain?: boolean;
  needsImage?: boolean;
  fields?: Record<string, string>;
  addedFields?: Array<{ label: string; value: string }>;
  states?: Record<string, { name?: string; fields?: Record<string, string>; addedFields?: Array<{ label: string; value: string }> }>;
}

type SettingsDraft = Record<string, DraftEntry>;

interface SettingsStashPayload {
  baseSha256?: string;
  draft: SettingsDraft;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === "string");
}

function isAddedFieldsList(value: unknown): value is Array<{ label: string; value: string }> {
  return Array.isArray(value) && value.every((item) => isPlainObject(item) && typeof item.label === "string" && typeof item.value === "string");
}

function isSettingsStashPayload(value: unknown): value is SettingsStashPayload {
  if (!isPlainObject(value)) return false;
  if (value.baseSha256 !== undefined && typeof value.baseSha256 !== "string") return false;
  if (!isPlainObject(value.draft)) return false;
  for (const entry of Object.values(value.draft)) {
    if (!isPlainObject(entry)) return false;
    if (entry.name !== undefined && typeof entry.name !== "string") return false;
    if (entry.overview !== undefined && typeof entry.overview !== "string") return false;
    if (entry.basePrompt !== undefined && typeof entry.basePrompt !== "string") return false;
    if (entry.isMain !== undefined && typeof entry.isMain !== "boolean") return false;
    if (entry.needsImage !== undefined && typeof entry.needsImage !== "boolean") return false;
    if (entry.fields !== undefined && !isStringRecord(entry.fields)) return false;
    if (entry.addedFields !== undefined && !isAddedFieldsList(entry.addedFields)) return false;
    if (entry.states !== undefined) {
      if (!isPlainObject(entry.states)) return false;
      for (const st of Object.values(entry.states)) {
        if (!isPlainObject(st)) return false;
        if (st.name !== undefined && typeof st.name !== "string") return false;
        if (st.fields !== undefined && !isStringRecord(st.fields)) return false;
        if (st.addedFields !== undefined && !isAddedFieldsList(st.addedFields)) return false;
      }
    }
  }
  return true;
}

function mergeSettingsStash(base: SettingsDraft, stashedDraft: SettingsDraft): SettingsDraft {
  const merged: SettingsDraft = clone(base);
  for (const [entityId, stashedEntry] of Object.entries(stashedDraft)) {
    if (merged[entityId] === undefined) continue;
    const baseEntry = merged[entityId]!;
    const mergedStates = { ...(baseEntry.states ?? {}) };
    if (stashedEntry.states) {
      for (const [stId, stPatch] of Object.entries(stashedEntry.states)) {
        if (mergedStates[stId] !== undefined) {
          mergedStates[stId] = {
            ...mergedStates[stId],
            ...stPatch,
            ...(stPatch.fields ? { fields: { ...(mergedStates[stId]!.fields ?? {}), ...stPatch.fields } } : {}),
          };
        }
      }
    }
    merged[entityId] = {
      ...baseEntry,
      ...stashedEntry,
      ...(stashedEntry.fields ? { fields: { ...(baseEntry.fields ?? {}), ...stashedEntry.fields } } : {}),
      states: mergedStates,
    };
  }
  return merged;
}

interface SettingRenamePreviewData {
  previewId: string;
  entityId: string;
  category: string;
  oldName: string;
  newName: string;
  totalReplacements: number;
  skippedAutoMatches: number;
  dirRename?: {
    fromDirRel: string;
    toDirRel: string;
    fromFileRel: string;
    toFileRel: string;
  };
  files: Array<{
    relPath: string;
    beforeSha256: string;
    afterSha256: string;
    occurrenceCount: number;
    isStep2Declaration: boolean;
    snippets: Array<{ line: number; before: string; after: string }>;
  }>;
  notes: string[];
}

const CATEGORY_ORDER: readonly Category[] = ["character", "scene", "prop", "style"];
const CATEGORY_META: Record<Category, { label: string; icon: typeof UserRound; createLabel: string }> = {
  character: { label: "人物", icon: UserRound, createLabel: "角色" },
  scene: { label: "场景", icon: Layers, createLabel: "场景" },
  prop: { label: "道具", icon: Package, createLabel: "道具" },
  style: { label: "风格", icon: Palette, createLabel: "风格" },
};

const OVERVIEW_FIELDS = ["核心身份与概述", "核心身份", "空间概述", "空间位置", "道具概述", "风格基调", "概述"];
const PROMPT_FIELDS = ["基础外观提示词", "基础场景提示词", "外观与材质提示词", "风格提示词", "生图提示词", "参考图提示词", "空间提示词", "提示词"];
const STRUCTURAL_HIDDEN_LABELS = new Set(["ID", "三视图引用", "场景图引用", "主角色", "需要场景图"]);
// 视觉禁区：禁止变化 / 禁止出现类字段独占醒目分区呈现
const RESTRICTED_FIELD_LABELS = new Set(["禁止变化", "禁止出现", "禁止元素", "视觉禁区", "避免出现元素"]);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isFormalEntityId(id: string): boolean {
  return /^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u.test(id);
}

function switchLabel(name: string): string {
  return name.replace(/^(?:状态|角度)\s*/u, "");
}

function tokenFrom(text: string): string | null {
  const matched = text.match(/@[^\s，,；;）)]+(?:三视图|场景图)/u);
  return matched?.[0] ?? null;
}

function fieldValue(fields: readonly SettingField[], label: string): string {
  return fields.find((field) => field.label === label)?.value.trim() ?? "";
}

function friendlyDocLabel(relPath: string): string {
  const norm = relPath.replace(/\\/gu, "/");
  if (norm === ".cranefilm/shot-overrides.json") return "单镜微调配置";
  if (norm === "02_世界设定/00_设定总表.md") return "世界设定总表";
  const entityDocMatch = norm.match(/^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\/00_[^/]+\.md$/u);
  if (entityDocMatch) return `${entityDocMatch[1]} · ${entityDocMatch[2]}`;
  const entityAnyMatch = norm.match(/^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\//u);
  if (entityAnyMatch) return `${entityAnyMatch[1]} · ${entityAnyMatch[2]}`;
  if (norm === "04_关键帧生成/00_图片发片提示词总单.md") return "图片发片提示词总单";
  if (norm.startsWith("04_关键帧生成/")) return "第 4 步关键帧生成";
  if (norm === "05_视频生成/00_视频发片提示词总单.md") return "视频发片提示词总单";
  if (norm.startsWith("05_视频生成/")) return "第 5 步视频生成";
  if (norm.startsWith("03_分镜与镜头/")) {
    const seg = norm.split("/").pop() ?? norm;
    const cleaned = seg.replace(/\.md$/iu, "").replace(/^\d+_/u, "");
    return cleaned ? `分镜与镜头 · ${cleaned}` : "分镜与镜头文档";
  }
  if (norm.includes("剧本")) return "故事剧本";
  const seg = norm.split("/").pop() ?? norm;
  return seg.replace(/\.md$/iu, "") || "相关文稿";
}

function mediaKeyOf(kind: ExtendedSettingMediaKind, id: string): string {
  if (kind === "angle" || kind === "scene-foundation") return `scene:${id}/${kind}`;
  if (kind === "prop") return `prop:${id}/prop`;
  if (kind === "style") return `style:${id}/style`;
  return `character:${id}/${kind}`;
}

function mapWorkspaceEntityToEntry(item: Step2WorkspaceEntity): SettingEntry {
  const states: SettingState[] = item.variants.map((variant: Step2WorkspaceVariant) => ({
    id: variant.entityId,
    name: variant.name,
    kind: variant.category,
    fields: variant.fields.filter((f) => f.label !== "ID"),
    startLine: variant.startLine,
    endLine: variant.endLine,
    raw: "",
    sectionSha256: variant.sectionSha256,
  }));
  const sel = item.media.selected;
  const image: SettingImage | null =
    sel && sel.readable
      ? {
          fileName: sel.fileName,
          relativePath: sel.relativePath,
          version: sel.version,
          candidate: sel.candidate,
        }
      : null;
  const hasToken = item.referenceToken.length > 0 || item.category === "prop" || item.category === "style";
  const status: AssetStatus = image !== null ? "ready" : hasToken ? "missing" : "unbound";
  const issue =
    status === "ready"
      ? null
      : status === "unbound"
        ? "未启用参考图"
        : item.media.candidateCount > 0
          ? "待定妆"
          : "缺参考图";
  const uses: SettingUse[] = item.linkedShots.map((shot: Step2LinkedShotSummary) => ({
    shotId: shot.shotId,
    name: shot.label,
    relPath: shot.relPath,
    matchReason: shot.matchReason,
  }));
  const distinct = [item.overview, fieldValue(item.fields, "空间位置"), fieldValue(item.fields, "风格基调")]
    .filter((v) => v.length > 0)
    .slice(0, 2);

  return {
    id: item.entityId,
    category: item.category,
    name: item.name,
    overview: item.overview,
    basePrompt: item.basePrompt,
    documentId: item.relPath,
    relPath: item.relPath,
    startLine: item.startLine,
    endLine: item.endLine,
    raw: "",
    fileSha256: item.fileSha256,
    sectionSha256: item.sectionSha256,
    isMain: item.isMain,
    needsImage: item.needsImage,
    fields: item.fields.filter((f) => f.label !== "ID"),
    states,
    token: item.referenceToken || null,
    distinct,
    status,
    issue,
    image,
    uses,
  };
}

function parseSettingDocument(doc: ProjectDocument, fallbackCategory?: Category): { entries: SettingEntry[]; issues: string[] } {
  const parsed = parseFormalSetting(doc.content, doc.relPath);
  const issues = parsed.issues.map((issue) => `${doc.relPath}${issue.line > 0 ? `:${issue.line}` : ""}：${issue.message}`);
  const entries = parsed.items
    .filter((item) => item.id.length > 0 && !item.name.includes("角色一") && !item.name.includes("场景一"))
    .map((item) => {
      const category: Category = item.kind ?? fallbackCategory ?? "character";
      const fields = item.fields.filter((field) => field.label !== "ID");
      const states: SettingState[] = item.children
        .filter((child) => child.id.length > 0)
        .map((child) => ({
          id: child.id,
          name: child.name,
          kind: child.kind,
          fields: child.fields.filter((field) => field.label !== "ID"),
          startLine: child.startLine,
          endLine: child.endLine,
          raw: child.raw,
        }));
      const token = tokenFrom(fieldValue(fields, "三视图引用") || fieldValue(fields, "场景图引用"));
      const overview = findPrimarySettingField(fields, OVERVIEW_FIELDS)?.value.trim() ?? "";
      const basePrompt = findPrimarySettingField(fields, PROMPT_FIELDS)?.value.trim() ?? "";
      const distinct = [overview, fieldValue(fields, "空间位置")].filter((value) => value.length > 0).slice(0, 2);
      const isMain = category === "character" ? fieldValue(fields, "主角色") !== "否" : undefined;
      const needsImage = category === "scene" ? fieldValue(fields, "需要场景图") !== "否" : undefined;
      return {
        id: item.id,
        category,
        name: item.name,
        overview,
        basePrompt,
        documentId: doc.relPath,
        relPath: doc.relPath,
        startLine: item.startLine,
        endLine: item.endLine,
        raw: item.raw,
        isMain,
        needsImage,
        fields,
        states,
        token,
        distinct,
        status: token === null ? "unbound" : "missing",
        issue: token === null ? "未声明参考资产引用" : "未找到可读的选用参考图",
        image: null,
        uses: [],
      } satisfies SettingEntry;
    });
  return { entries, issues };
}

function collectEvidence(review: StoryboardReviewView | null): {
  images: Map<string, SettingImage>;
  uses: Map<string, SettingUse[]>;
  other: SettingEntry[];
} {
  const images = new Map<string, SettingImage>();
  const uses = new Map<string, SettingUse[]>();
  const other: SettingEntry[] = [];
  const seen = new Set<string>();
  for (const scene of review?.scenes ?? []) {
    for (const group of scene.groups) {
      for (const shot of group.shots) {
        for (const ref of shot.settingReferences) {
          const token = ref.token;
          if (token !== null) {
            const list = uses.get(token) ?? [];
            if (!list.some((item) => item.shotId === shot.shotId)) {
              list.push({ shotId: shot.shotId, name: shot.name || "关联镜头", relPath: shot.summaryRelPath });
            }
            uses.set(token, list);
          }
          if (!ref.missingImage && ref.absolutePath !== undefined) {
            const image: SettingImage = {
              fileName: ref.fileName ?? "参考图",
              absolutePath: ref.absolutePath,
              version: ref.version ?? undefined,
              candidate: ref.candidate ?? undefined,
              fromShot: shot.shotId,
            };
            if (token !== null) {
              const old = images.get(token);
              if (old === undefined || (image.version ?? 0) >= (old.version ?? 0)) images.set(token, image);
            } else if ((ref.category === "prop" || ref.category === "style") && !seen.has(ref.identityKey)) {
              seen.add(ref.identityKey);
              other.push({
                id: `ref:${ref.identityKey}`,
                category: ref.category,
                name: ref.name,
                overview: "镜头引用中的参考项",
                basePrompt: "",
                documentId: "",
                relPath: "",
                startLine: 0,
                endLine: 0,
                raw: "",
                fields: [],
                states: [],
                token: null,
                distinct: [],
                status: "ready",
                issue: null,
                image,
                uses: [{ shotId: shot.shotId, name: shot.name || "关联镜头", relPath: shot.summaryRelPath }],
              });
            }
          }
        }
      }
    }
  }
  return { images, uses, other };
}

function draftFrom(entries: readonly SettingEntry[]): SettingsDraft {
  const result: SettingsDraft = {};
  for (const entry of entries) {
    const fields: Record<string, string> = {};
    for (const field of entry.fields) fields[field.label] = field.value;
    const states: Record<string, { name?: string; fields?: Record<string, string> }> = {};
    for (const state of entry.states) {
      const stateFields: Record<string, string> = {};
      for (const field of state.fields) stateFields[field.label] = field.value;
      states[state.id] = { name: state.name, fields: stateFields };
    }
    result[entry.id] = {
      name: entry.name,
      overview: entry.overview,
      basePrompt: entry.basePrompt,
      ...(entry.isMain !== undefined ? { isMain: entry.isMain } : {}),
      ...(entry.needsImage !== undefined ? { needsImage: entry.needsImage } : {}),
      fields,
      states,
    };
  }
  return result;
}

function withDraft(entries: readonly SettingEntry[], draft: SettingsDraft | null): SettingEntry[] {
  if (draft === null) return [...entries];
  return entries.map((entry) => {
    const item = draft[entry.id];
    if (item === undefined) return entry;
    const baseFields = entry.fields.map((field) => ({
      ...field,
      value: item.fields?.[field.label] ?? field.value,
    }));
    const extraFields: SettingField[] = (item.addedFields ?? []).map((f, idx) => ({
      label: f.label,
      value: f.value,
      line: -1 - idx,
    }));
    const fields = [...baseFields, ...extraFields];
    const states = entry.states.map((state) => {
      const st = item.states?.[state.id];
      if (st === undefined) return state;
      const baseStFields = state.fields.map((field) => ({
        ...field,
        value: st.fields?.[field.label] ?? field.value,
      }));
      const extraStFields: SettingField[] = (st.addedFields ?? []).map((f, idx) => ({
        label: f.label,
        value: f.value,
        line: -1 - idx,
      }));
      return {
        ...state,
        name: st.name ?? state.name,
        fields: [...baseStFields, ...extraStFields],
      };
    });
    return {
      ...entry,
      name: item.name ?? entry.name,
      overview: item.overview ?? entry.overview,
      basePrompt: item.basePrompt ?? entry.basePrompt,
      isMain: item.isMain ?? entry.isMain,
      needsImage: item.needsImage ?? entry.needsImage,
      fields,
      states,
    };
  });
}

function statusMatches(entry: SettingEntry, filter: SettingsAssetFilter): boolean {
  if (filter === "all") return true;
  if (filter === "ready") return entry.status === "ready";
  return entry.status === filter;
}

const SETTING_FIELD_SHORT_ALIAS: Record<string, string> = {
  "语音合成同音字映射表": "同音字映射",
  "画面中必须避免的内容": "画面避免项",
  "多装束参考映射": "多装束参考",
  "多机位 / 多状态参考映射": "多机位参考",
};

export function splitSettingFieldLabel(rawLabel: string): { shortLabel: string; hint: string } {
  const { stem, hints } = extractSettingFieldLabelParts(rawLabel);
  const parenHint = hints.join("；");
  const alias = SETTING_FIELD_SHORT_ALIAS[stem];
  if (alias !== undefined) {
    const combinedHint = parenHint.length > 0 ? `${stem}（${parenHint}）` : stem;
    return { shortLabel: alias, hint: combinedHint };
  }
  return { shortLabel: stem, hint: parenHint };
}

function CategoryIcon({ category, size = 15 }: { category: Category; size?: number }) {
  const Icon = CATEGORY_META[category].icon;
  return <Icon aria-hidden size={size} />;
}

function AutoTextarea({
  label,
  value,
  onChange,
  className = "",
  placeholder,
  readOnly = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  placeholder?: string;
  readOnly?: boolean;
}) {
  const rows = Math.max(2, Math.min(8, value.split(/\r?\n/u).length + (value.length > 48 ? 1 : 0)));
  return (
    <textarea
      aria-label={label}
      className={`m3-set-textarea ${className}`}
      rows={rows}
      value={value}
      placeholder={placeholder}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function DarkroomPlaceholderSvg() {
  return (
    <svg viewBox="0 0 160 90" width="120" height="68" aria-hidden="true">
      <rect x="22" y="14" width="116" height="62" rx="6" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="2" />
      <circle cx="58" cy="36" r="7" fill="none" stroke="currentColor" strokeOpacity="0.32" strokeWidth="2" />
      <path d="M36 66 L68 44 L92 59 L110 47 L126 66" fill="none" stroke="currentColor" strokeOpacity="0.32" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SafeMediaImage({
  src,
  alt,
  className = "",
}: {
  src: string | null;
  alt: string;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [src]);
  if (!src || broken) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-ink-muted">
        <DarkroomPlaceholderSvg />
      </div>
    );
  }
  return <img src={src} alt={alt} className={className} onError={() => setBroken(true)} />;
}

function hasHexEntityFilename(fileName: string): boolean {
  return /(?:chr|sta|scn|ang|prop|sty)-[0-9a-f]{24}/iu.test(fileName);
}

function displayFriendlyMediaTitle(
  fileName: string,
  fallbackLabel: string,
  version?: number,
  candidate?: number,
): string {
  if (!hasHexEntityFilename(fileName)) {
    return fileName;
  }
  if (version !== undefined && candidate !== undefined) {
    return `${fallbackLabel} v${version} · #${candidate}`;
  }
  const verMatch = fileName.match(/_v(\d+)_c(\d+)/iu);
  if (verMatch) {
    return `${fallbackLabel} v${Number(verMatch[1])} · #${Number(verMatch[2])}`;
  }
  return fallbackLabel;
}

function buildSettingExtensionRefs(
  slots: readonly AttachedReferenceSlot[],
  baseImage?: SettingImage | null,
  baseLabel?: string,
  baseIntent?: string,
): GenerationExtensionReferenceInput[] {
  const result: GenerationExtensionReferenceInput[] = [];
  const basePath = baseImage?.relativePath?.trim();
  if (basePath) {
    result.push({
      path: basePath,
      label: baseLabel ?? baseImage?.fileName ?? "基底图",
      ...(baseIntent ? { intent: baseIntent } : {}),
    });
  }
  for (const slot of slots) {
    const p = slot.path?.trim();
    if (!p || (basePath && p === basePath)) continue;
    result.push({
      path: p,
      ...(slot.sha256 ? { sha256: slot.sha256 } : {}),
      ...(slot.title ? { label: slot.title } : {}),
      ...(slot.intent ? { intent: slot.intent } : {}),
      ...(slot.strength ? { strength: slot.strength } : {}),
      ...(slot.referenceId ? { referenceId: slot.referenceId } : {}),
      ...(slot.cropId ? { cropId: slot.cropId } : {}),
    });
  }
  return result;
}

function ReferenceTile({
  label,
  image,
  emptyHint,
  projectRoot,
  onOpen,
  onAdopt,
  adoptTestId,
  adoptDisabled = false,
  extensionSlot,
}: {
  label: string;
  image: SettingImage | null;
  emptyHint: string;
  projectRoot: string;
  onOpen: (trigger: HTMLElement | null) => void;
  onAdopt: (trigger: HTMLElement | null) => void;
  adoptTestId?: string;
  adoptDisabled?: boolean;
  extensionSlot?: ReactNode;
}) {
  const srcPath = image?.relativePath ?? image?.absolutePath;
  const imgUrl = srcPath ? mediaFileUrl(srcPath, projectRoot) : null;
  const filled = image !== null && imgUrl !== null;
  const displayName = image !== null ? displayFriendlyMediaTitle(image.fileName, label, image.version, image.candidate) : label;
  const footLabel = image !== null && hasHexEntityFilename(image.fileName) ? displayName : `${label} · ${displayName}`;
  return (
    <section className="settings-ref-card" aria-label={label}>
      <div className="settings-ref-card__head">
        <span className="settings-ref-card__title">{label}</span>
        <span className={`status-mini${filled ? " status-mini--ok" : ""}`}>{filled ? "已选定" : "待选"}</span>
      </div>
      {filled ? (
        <button
          type="button"
          className="settings-ref-art"
          onClick={(event) => onOpen(event.currentTarget)}
          aria-label={`放大查看${label}`}
          data-testid={`settings-image-${label}`}
        >
          <SafeMediaImage src={imgUrl} alt={displayName} />
          <span className="settings-ref-art__foot">
            <span className="settings-ref-art__name" title={footLabel}>{footLabel}</span>
          </span>
        </button>
      ) : (
        <div className="settings-ref-art settings-ref-art--empty" data-testid={`settings-image-empty-${label}`}>
          <DarkroomPlaceholderSvg />
          <span className="settings-ref-art__hint">{emptyHint}</span>
        </div>
      )}
      <div className="settings-ref-card__ops">
        {extensionSlot}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={adoptDisabled}
          onClick={(event) => onAdopt(event.currentTarget)}
          data-testid={adoptTestId ?? `settings-adopt-${label}`}
        >
          设为定妆
        </Button>
      </div>
    </section>
  );
}

export function SettingsWorkspace({
  projectRoot,
}: {
  projectRoot: string;
  fallbackView?: ReactNode;
}) {
  const memory = getSettingsMemory(projectRoot);
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [loading, setLoading] = useState(true);
  const [entitySource, setEntitySource] = useState<EntitySourceMode>("fallback-documents");
  const [workspaceView, setWorkspaceView] = useState<Step2SettingsWorkspaceView | null>(null);
  const [view, setView] = useState<{ documents: ProjectDocument[]; entries: SettingEntry[]; warnings: string[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<SettingsMode>(memory.mode);
  const [category, setCategory] = useState<SettingsCategoryFilter>(memory.category);
  const [asset, setAsset] = useState<SettingsAssetFilter>(memory.asset);
  const [query, setQuery] = useState(memory.query);
  const [selection, setSelection] = useState<SettingsSelection>(() => (memory.entryId ? { kind: "entity", entityId: memory.entryId } : null));
  const currentId = selection?.kind === "entity" ? selection.entityId : null;
  const [stateByEntry, setStateByEntry] = useState<Record<string, string>>({ ...memory.stateIdByEntry });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ ...memory.expanded });

  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [baseline, setBaseline] = useState<SettingsDraft | null>(null);
  const [hydratedStashKey, setHydratedStashKey] = useState<string | null>(null);
  const [leave, setLeave] = useState<{ proceed: () => void; isRouter?: boolean } | null>(null);
  const allowLeaveRef = useRef(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [source, setSource] = useState<{ title: string; relPath: string; content: string; focus: string; trigger: HTMLElement | null } | null>(null);
  const [compare, setCompare] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [zoom, setZoom] = useState<{ src: string; caption: string; trigger: HTMLElement | null } | null>(null);

  const [settingMedia, setSettingMedia] = useState<Record<string, ExtendedSettingMediaChainView>>({});
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaFocusByEntry, setMediaFocusByEntry] = useState<Record<string, "base" | "sub">>({});
  const [mediaReloadNonce, setMediaReloadNonce] = useState(0);

  const [pendingHighlightId, setPendingHighlightId] = useState<string | null>(null);
  const [libraryItems, setLibraryItems] = useState<ReferenceViewItem[]>([]);
  const [refSlotsByScope, setRefSlotsByScope] = useState<Record<string, AttachedReferenceSlot[]>>({});
  const [cropTarget, setCropTarget] = useState<ReferenceViewItem | null>(null);

  const [renameQueue, setRenameQueue] = useState<Array<{ entityId: string; oldName: string; newName: string }>>([]);
  const [renameDialog, setRenameDialog] = useState<{
    entityId: string;
    oldName: string;
    newName: string;
    preview: SettingRenamePreviewData | null;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [createDialog, setCreateDialog] = useState<{
    category: Category;
    name: string;
    overview: string;
    basePrompt: string;
    isMain: boolean;
    needsImage: boolean;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [variantDialog, setVariantDialog] = useState<{
    parentId: string;
    parentName: string;
    kind: "state" | "angle";
    name: string;
    overview: string;
    basePrompt: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [deleteConfirm, setDeleteConfirm] = useState<{
    entityId: string;
    parentId: string;
    name: string;
    kind: "state" | "angle";
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [conflictDialog, setConflictDialog] = useState<{
    entityId: string;
    details: SettingConflictDetails;
    localText: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const [writePreview, setWritePreview] = useState<{ targets: Array<{ relPath: string; oldText: string; newText: string; reason: string }>; downstream: Array<{ relPath: string; oldText: string; newText: string; occurrence?: number }>; changes: string[] } | null>(null);
  const [writeStatus, setWriteStatus] = useState<{ text: string; snapshotPath?: string } | null>(null);
  const [stashedConflict, setStashedConflict] = useState<{ stashKey: string; merged: SettingsDraft } | null>(null);
  const [saving, setSaving] = useState(false);

  const [drilled, setDrilled] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [rightOpen, setRightOpen] = useState(true);
  const [leftDrawer, setLeftDrawer] = useState(false);
  const [rightDrawer, setRightDrawer] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const narrowViewport = useNarrowViewport(920);
  const [narrowContainer, setNarrowContainer] = useState(false);
  const narrow = narrowViewport || narrowContainer;
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreToggleRef = useRef<HTMLButtonElement | null>(null);
  const sourceTriggerRef = useRef<HTMLElement | null>(null);
  const zoomTriggerRef = useRef<HTMLElement | null>(null);
  const restoreRef = useRef<{ trigger: HTMLElement | null; entryId: string | null; scroll: number; page: number } | null>(null);
  const loadSeqRef = useRef(0);
  const editSeqRef = useRef(0);
  const savedEntityIdsRef = useRef<Set<string>>(new Set());
  const externalSyncControlRef = useRef<{ markUnsavedConflict: () => void } | null>(null);
  const renamePreviewSeqRef = useRef(0);
  const adoptBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const quotaWarnedRef = useRef(false);
  const rootRef = useRef(projectRoot);
  const dirtyRef = useRef(false);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const stashKey = useMemo(() => `settings:${projectRoot}`, [projectRoot]);
  const applyMemory = useCallback((patch: Partial<typeof memory>) => { rememberSettingsView(projectRoot, patch); }, [projectRoot]);
  useMarkdownRefPulse({
    rootRef: workspaceRef,
    currentStep: "settings",
  });

  const triggerTargetPulse = useCallback((targetId: string) => {
    setPendingHighlightId(targetId);
    const applyPulse = () => {
      const node = findRefPulseTarget(targetId, workspaceRef.current);
      if (node !== null) {
        pulseRefElement(node);
      }
      if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => {
        setPendingHighlightId((prev) => (prev === targetId ? null : prev));
      }, 2200);
    };
    window.requestAnimationFrame(applyPulse);
  }, []);

  const load = useCallback(async (
    preferredEntityId?: string | null,
    options?: { preserveDirtyDraft?: boolean; keepLocalDraft?: boolean; expectedEditSeq?: number; ignoreStash?: boolean },
  ): Promise<boolean> => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    const requestedRoot = projectRoot;
    setLoadError(null);
    try {
      const [wsRes, refRes] = await Promise.all([
        step2SettingsClient.fetchWorkspace(),
        referencesClient.list().catch(() => ({ items: [] as ReferenceViewItem[], counts: {}, orphans: [] })),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq || rootRef.current !== requestedRoot) return false;
      const nextLibraryItems = Array.isArray(refRes?.items) ? refRes.items : [];

      let nextEntries: SettingEntry[] = [];
      let nextDocuments: ProjectDocument[] = [];
      let nextWarnings: string[] = [];
      let nextEntitySource: EntitySourceMode;
      let nextWorkspaceView: Step2SettingsWorkspaceView | null;

      if (wsRes.supported) {
        nextEntitySource = "live";
        nextWorkspaceView = wsRes.view;
        nextWarnings = [...wsRes.view.warnings];
        nextDocuments = wsRes.view.documents.map((doc) => ({
          id: doc.relPath,
          title: doc.title,
          relPath: doc.relPath,
          content: doc.content,
        }));
        nextEntries = wsRes.view.groups.flatMap((group) => group.entities.map(mapWorkspaceEntityToEntry));
      } else {
        nextEntitySource = "fallback-documents";
        nextWorkspaceView = null;
        const [documentsView, reviewView] = await Promise.all([
          desktopClient.projectDocuments("settings"),
          desktopClient.storyboardReview().catch(() => null),
        ]);
        if (loadSeqRef.current !== seq || rootRef.current !== requestedRoot) return false;
        const evidence = collectEvidence(reviewView);
        const docByRel = new Map<string, ProjectDocument>();
        for (const doc of documentsView.documents) {
          docByRel.set(doc.relPath, doc);
        }
        const extraStep2Docs = (reviewView as { step2Documents?: ProjectDocument[] } | null)?.step2Documents ?? [];
        for (const doc of extraStep2Docs) {
          if (doc && typeof doc.relPath === "string" && typeof doc.content === "string" && !docByRel.has(doc.relPath)) {
            docByRel.set(doc.relPath, {
              id: doc.id || doc.relPath,
              title: doc.title || doc.relPath,
              relPath: doc.relPath,
              content: doc.content,
            });
          }
        }
        nextDocuments = [...docByRel.values()];
        nextWarnings = [...(documentsView.warnings ?? [])];
        const parsed = nextDocuments
          .filter((doc) => doc.relPath.replace(/\\/gu, "/") !== "02_世界设定/00_设定总表.md")
          .map((doc) => {
            const normPath = doc.relPath.replace(/\\/gu, "/");
            const dirCatMatch = normPath.match(/^02_世界设定\/(角色|场景|道具|风格)\//u);
            const dirCat = dirCatMatch?.[1];
            const hint: Category | undefined =
              dirCat === "场景"
                ? "scene"
                : dirCat === "道具"
                  ? "prop"
                  : dirCat === "风格"
                    ? "style"
                    : dirCat === "角色"
                      ? "character"
                      : undefined;
            return parseSettingDocument(doc, hint);
          });
        for (const item of parsed) nextWarnings.push(...item.issues);
        nextEntries = parsed.flatMap((item) => item.entries).map((entry) => {
          const image = entry.token === null ? entry.image : evidence.images.get(entry.token) ?? entry.image;
          const uses = entry.token === null ? entry.uses : evidence.uses.get(entry.token) ?? entry.uses;
          const status: AssetStatus = entry.token === null ? "unbound" : image !== null ? "ready" : "missing";
          return {
            ...entry,
            image,
            uses,
            status,
            issue: status === "ready" ? null : entry.issue,
          };
        });
        for (const extra of evidence.other) {
          if (!nextEntries.some((entry) => entry.category === extra.category && entry.name === extra.name)) {
            nextEntries.push(extra);
          }
        }
      }

      const categoryRank = (cat: Category): number => CATEGORY_ORDER.indexOf(cat);
      nextEntries.sort((a, b) => categoryRank(a.category) - categoryRank(b.category));
      const base = draftFrom(nextEntries);
      const keepLocal = Boolean(options?.keepLocalDraft && dirtyRef.current);
      const preserveDirty = Boolean(options?.preserveDirtyDraft && dirtyRef.current);
      if (preserveDirty && !keepLocal) {
        externalSyncControlRef.current?.markUnsavedConflict();
        return false;
      }
      if (options?.expectedEditSeq !== undefined && editSeqRef.current !== options.expectedEditSeq) {
        return false;
      }
      if (!keepLocal) {
        savedEntityIdsRef.current.clear();
      }
      setLibraryItems(nextLibraryItems);
      setEntitySource(nextEntitySource);
      setWorkspaceView(nextWorkspaceView);
      setView({ documents: nextDocuments, entries: nextEntries, warnings: [...new Set(nextWarnings)] });
      setBaseline(base);
      if (keepLocal) {
        // U-083: 内部定妆/生图派发刷新媒体与素材库时，完整保留当前内存未保存草稿，不触发外部冲突横幅或误报草稿恢复。
        setDraft((prev) => {
          if (!prev) return clone(base);
          const merged = clone(base);
          for (const [entityId, localEntry] of Object.entries(prev)) {
            if (merged[entityId] !== undefined) {
              merged[entityId] = clone(localEntry);
            }
          }
          return merged;
        });
      } else {
        const diskBaseSha = computeHotExitBaseHash(base);
        const stashed = options?.ignoreStash ? null : readHotExitStash(stashKey, isSettingsStashPayload);
        if (stashed !== null) {
          const merged = mergeSettingsStash(base, stashed.draft);
          if (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha) {
            setDraft(clone(base));
            setStashedConflict({ stashKey, merged });
          } else {
            setStashedConflict(null);
            setDraft(merged);
            setBanner("已恢复未保存草稿");
          }
        } else {
          setStashedConflict(null);
          setDraft(clone(base));
        }
      }
      setHydratedStashKey(stashKey);

      const handoffId = preferredEntityId ?? consumeSettingEntityHandoff() ?? consumePendingRefJump();
      let selectedEntryId: string | null = null;
      let selectedVariantId: string | null = null;
      if (handoffId) {
        const directMatch = nextEntries.find((item) => item.id === handoffId);
        if (directMatch) {
          selectedEntryId = directMatch.id;
        } else {
          const parentMatch = nextEntries.find((item) => item.states.some((st) => st.id === handoffId));
          if (parentMatch) {
            selectedEntryId = parentMatch.id;
            selectedVariantId = handoffId;
          }
        }
      }
      const nextCurrent = selectedEntryId ?? (nextEntries.some((item) => item.id === memory.entryId) ? memory.entryId : nextEntries[0]?.id ?? null);
      setSelection(nextCurrent !== null ? { kind: "entity", entityId: nextCurrent } : null);
      if (selectedVariantId && selectedEntryId) {
        setStateByEntry((prev) => ({ ...prev, [selectedEntryId]: selectedVariantId! }));
      } else if (nextCurrent) {
        const targetEntry = nextEntries.find((item) => item.id === nextCurrent);
        if (targetEntry && targetEntry.states.length > 0 && memory.stateIdByEntry[nextCurrent] === undefined) {
          setStateByEntry((prev) => ({ ...prev, [nextCurrent]: targetEntry.states[0]!.id }));
        }
      }
      if (handoffId && (selectedEntryId !== null || selectedVariantId !== null)) {
        if (selectedEntryId) {
          setExpanded((prev) => ({ ...prev, [selectedEntryId!]: true }));
        }
        if (narrowRef.current) {
          setDrilled(true);
          setLeftDrawer(false);
        }
        triggerTargetPulse(handoffId);
      }
      return true;
    } catch (error: unknown) {
      if (loadSeqRef.current !== seq || rootRef.current !== requestedRoot) return false;
      setLoadError(error instanceof Error ? error.message : "未能读取第 2 步设定数据。");
      return false;
    } finally {
      if (loadSeqRef.current === seq && rootRef.current === requestedRoot) {
        setLoading(false);
      }
    }
  }, [projectRoot, stashKey, triggerTargetPulse]);

  // 项目切换竞态清理：保持 loading=true 并立即丢弃旧项目界面状态，避免闪烁旧内容或空白假象
  useEffect(() => {
    rootRef.current = projectRoot;
    dirtyRef.current = false;
    loadSeqRef.current += 1;
    editSeqRef.current += 1;
    savedEntityIdsRef.current.clear();
    renamePreviewSeqRef.current += 1;
    adoptBusyRef.current = false;
    savingRef.current = false;
    quotaWarnedRef.current = false;
    setLoading(true);
    setSaving(false);
    setView(null);
    setWorkspaceView(null);
    setDraft(null);
    setBaseline(null);
    setHydratedStashKey(null);
    setLoadError(null);
    setWriteStatus(null);
    setBanner(null);
    setStashedConflict(null);
    setRenameDialog(null);
    setRenameQueue([]);
    setCreateDialog(null);
    setVariantDialog(null);
    setDeleteConfirm(null);
    setConflictDialog(null);
    setZoom(null);
    setSource(null);
    setCompareOpen(false);
    setLeave(null);
    allowLeaveRef.current = false;
    setWritePreview(null);
    setSettingMedia({});
    setMediaError(null);
    setMediaFocusByEntry({});
    setLibraryItems([]);
    setPendingHighlightId(null);
    setCropTarget(null);
    setRefSlotsByScope({});
    setMoreOpen(false);

    const nextMemory = getSettingsMemory(projectRoot);
    setMode(nextMemory.mode);
    setCategory(nextMemory.category);
    setAsset(nextMemory.asset);
    setQuery(nextMemory.query);
    setSelection(nextMemory.entryId ? { kind: "entity", entityId: nextMemory.entryId } : null);
    setStateByEntry({ ...nextMemory.stateIdByEntry });
    setExpanded({ ...nextMemory.expanded });

    void load();
  }, [projectRoot, load]);

  // 路由聚焦与跨步交接消费
  useEffect(() => {
    const consumeHandoff = () => {
      const targetId = consumeSettingEntityHandoff() ?? consumePendingRefJump();
      if (!targetId || view === null) return;
      const direct = view.entries.find((e) => e.id === targetId);
      const parent = direct ?? view.entries.find((e) => e.states.some((st) => st.id === targetId));
      if (!parent) return;
      setSelection({ kind: "entity", entityId: parent.id });
      setExpanded((prev) => ({ ...prev, [parent.id]: true }));
      if (direct === undefined) {
        setStateByEntry((prev) => ({ ...prev, [parent.id]: targetId }));
      }
      if (narrowRef.current) {
        setDrilled(true);
        setLeftDrawer(false);
      }
      triggerTargetPulse(targetId);
    };
    window.addEventListener("hashchange", consumeHandoff);
    return () => window.removeEventListener("hashchange", consumeHandoff);
  }, [view, triggerTargetPulse]);

  // 容器宽度监听（适配窄窗切换抽屉模式，与 920px 媒体查询对齐并保留窄容器测试钩子）
  useEffect(() => {
    const node = workspaceRef.current;
    if (node === null || typeof ResizeObserver === "undefined") {
      setNarrowContainer(false);
      return;
    }
    const observer = new ResizeObserver((items) => {
      const width = items[0]?.contentRect.width ?? 0;
      setNarrowContainer(width > 0 && width < 720);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setLeftDrawer(false);
    setRightDrawer(false);
  }, [narrow]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (moreMenuRef.current !== null && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [moreOpen]);

  // 仅处理非模态菜单与窄屏抽屉的 Escape 关闭；所有模态弹窗统一由 FocusTrapDialog 独占处理
  useEffect(() => {
    if (!moreOpen && !(narrow && (leftDrawer || rightDrawer))) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      if (moreOpen) { setMoreOpen(false); return; }
      if (narrowRef.current && (leftDrawer || rightDrawer)) {
        setLeftDrawer(false);
        setRightDrawer(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moreOpen, narrow, leftDrawer, rightDrawer]);

  useEffect(() => () => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current);
  }, []);

  const entries = useMemo(() => (view === null ? [] : withDraft(view.entries, draft)), [view, draft]);
  const dirty = useMemo(
    () => draft !== null && baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline),
    [draft, baseline],
  );
  dirtyRef.current = dirty;

  useEffect(() => {
    if (draft === null || baseline === null || hydratedStashKey !== stashKey) return;
    if (stashedConflict !== null && stashedConflict.stashKey === stashKey) return;
    if (dirty) {
      const ok = saveHotExitStash(
        stashKey,
        { baseSha256: computeHotExitBaseHash(baseline), draft },
        { protectPrefix: `settings:${projectRoot}` },
      );
      if (ok) {
        quotaWarnedRef.current = false;
      } else if (!quotaWarnedRef.current) {
        quotaWarnedRef.current = true;
        setBanner("本地暂存空间已满，请尽快保存");
      }
    } else {
      clearHotExitStash(stashKey);
    }
  }, [dirty, draft, baseline, hydratedStashKey, stashKey, stashedConflict, projectRoot]);

  useEffect(() => {
    if (!dirty) {
      allowLeaveRef.current = false;
      return;
    }
    const unregisterSource = registerUnsavedSource("settings-workspace", "第 2 步世界设定工作台");
    const unregisterGuard = registerNavigationGuard((proceed) => {
      if (allowLeaveRef.current) {
        allowLeaveRef.current = false;
        proceed();
        return;
      }
      setLeave({ proceed, isRouter: true });
    });
    return () => {
      unregisterSource();
      unregisterGuard();
    };
  }, [dirty]);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => {
    return entries.filter((entry) => {
      if (category !== "all" && entry.category !== category) return false;
      if (!statusMatches(entry, asset)) return false;
      if (needle.length === 0) return true;
      return `${entry.name} ${entry.overview} ${entry.fields.map((f) => `${f.label} ${f.value}`).join(" ")} ${entry.states.map((s) => `${s.name} ${s.fields.map((f) => f.value).join(" ")}`).join(" ")}`.toLowerCase().includes(needle);
    });
  }, [entries, category, asset, needle]);

  const grouped = useMemo(() => {
    return CATEGORY_ORDER.map((cat) => ({
      category: cat,
      label: CATEGORY_META[cat].label,
      entries: visible.filter((item) => item.category === cat),
    }));
  }, [visible]);

  const current = useMemo(
    () => entries.find((entry) => entry.id === currentId) ?? visible[0] ?? entries[0] ?? null,
    [entries, visible, currentId],
  );
  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => dirtyRef.current,
    isBusy: () => saving || loading,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["02_世界设定/"],
      }),
    onSilentRefresh: () => {
      void load(current?.id ?? null, { preserveDirtyDraft: true });
      setMediaReloadNonce((n) => n + 1);
    },
    onDiscardAndReload: () => {
      clearHotExitStash(stashKey);
      dirtyRef.current = false;
      editSeqRef.current += 1;
      savedEntityIdsRef.current.clear();
      setDraft(clone(baseline));
      void load(current?.id ?? null);
      setMediaReloadNonce((n) => n + 1);
    },
  });
  externalSyncControlRef.current = {
    markUnsavedConflict: externalSync.markUnsavedConflict,
  };
  const currentBaseline = useMemo(
    () => (current === null || view === null ? null : view.entries.find((entry) => entry.id === current.id) ?? null),
    [current, view],
  );
  const currentVariants = useMemo(() => {
    if (current === null) return [];
    if (current.category === "character") return current.states.filter((s) => s.kind === "state");
    if (current.category === "scene") return current.states.filter((s) => s.kind === "angle");
    return current.states;
  }, [current]);

  const activeVariant = useMemo(() => {
    if (current === null || currentVariants.length === 0) return null;
    const savedId = stateByEntry[current.id];
    return currentVariants.find((item) => item.id === savedId) ?? currentVariants[0]!;
  }, [current, currentVariants, stateByEntry]);
  const currentState = current?.category === "character" ? activeVariant : null;
  const currentAngle = current?.category === "scene" ? activeVariant : null;

  const mediaEntitySnapshot = useMemo(() => {
    if (!workspaceView || !current) return null;
    for (const grp of workspaceView.groups) {
      const hit = grp.entities.find((item) => item.entityId === current.id);
      if (hit) return hit;
    }
    return null;
  }, [workspaceView, current]);

  // 切换实体时加载对应媒体链（实盘数据与旧测试桩双兼容）
  useEffect(() => {
    if (current === null || !isFormalEntityId(current.id)) return;
    const requests: Array<{ key: string; request: { kind: ExtendedSettingMediaKind; stableId: string; baseStableId?: string } }> = [];
    if (current.category === "character") {
      requests.push({ key: mediaKeyOf("foundation", current.id), request: { kind: "foundation", stableId: current.id } });
      if (currentState !== null) requests.push({ key: mediaKeyOf("state", currentState.id), request: { kind: "state", stableId: currentState.id, baseStableId: current.id } });
    } else if (current.category === "scene") {
      requests.push({ key: mediaKeyOf("scene-foundation", current.id), request: { kind: "scene-foundation", stableId: current.id } });
      if (currentAngle !== null) requests.push({ key: mediaKeyOf("angle", currentAngle.id), request: { kind: "angle", stableId: currentAngle.id, baseStableId: current.id } });
    } else if (current.category === "prop") {
      requests.push({ key: mediaKeyOf("prop", current.id), request: { kind: "prop", stableId: current.id } });
    } else if (current.category === "style") {
      requests.push({ key: mediaKeyOf("style", current.id), request: { kind: "style", stableId: current.id } });
    }
    let active = true;
    setMediaError(null);
    Promise.all(
      requests.map(async ({ key, request }) => {
        try {
          const data = await step2SettingsClient.settingMedia(request);
          return { key, data: data as ExtendedSettingMediaChainView, error: null as string | null };
        } catch (error: unknown) {
          return {
            key,
            data: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    ).then((results) => {
      if (!active) return;
      const validEntries = results
        .filter((item): item is { key: string; data: ExtendedSettingMediaChainView; error: null } => item.data !== null)
        .map((item) => [item.key, item.data] as const);
      if (validEntries.length > 0) {
        setSettingMedia((prev) => ({
          ...prev,
          ...Object.fromEntries(validEntries),
        }));
      }
      const firstErr = results.find((item) => item.error !== null)?.error ?? null;
      setMediaError(firstErr ? `参考图状态读取失败：${firstErr}` : null);
    });
    return () => { active = false; };
  }, [current?.id, current?.category, currentState?.id, currentAngle?.id, mediaReloadNonce]);

  const formalImageOf = (chain: ExtendedSettingMediaChainView | undefined, fallback?: SettingImage | null): SettingImage | null => {
    const selected = chain?.own?.selected;
    if (selected !== undefined && selected !== null && selected.readable) {
      return {
        fileName: selected.fileName,
        absolutePath: selected.absolutePath,
        relativePath: selected.relativePath,
        version: selected.version,
        candidate: selected.candidate,
      };
    }
    return fallback ?? null;
  };

  const activeMediaTarget = useMemo((): { kind: ExtendedSettingMediaKind; stableId: string; label: string } | null => {
    if (current === null) return null;
    if (current.category === "character") {
      if (currentState !== null && mediaFocusByEntry[current.id] !== "base") {
        return { kind: "state", stableId: currentState.id, label: `当前状态图 · ${currentState.name}` };
      }
      return { kind: "foundation", stableId: current.id, label: "人物基底图" };
    }
    if (current.category === "scene") {
      if (currentAngle !== null && mediaFocusByEntry[current.id] !== "base") {
        return { kind: "angle", stableId: currentAngle.id, label: `场景角度图 · ${currentAngle.name}` };
      }
      return { kind: "scene-foundation", stableId: current.id, label: "场景基底图" };
    }
    if (current.category === "prop") return { kind: "prop", stableId: current.id, label: "道具图" };
    return { kind: "style", stableId: current.id, label: "风格图" };
  }, [current, currentState, currentAngle, mediaFocusByEntry]);

  const activeSlotScopeKey = activeMediaTarget
    ? `${activeMediaTarget.kind}:${activeMediaTarget.stableId}`
    : current !== null
      ? `entry:${current.id}`
      : "__none__";
  const refSlots = refSlotsByScope[activeSlotScopeKey] ?? [];
  const baseRefSlots = current === null
    ? []
    : current.category === "character"
      ? (refSlotsByScope[`foundation:${current.id}`] ?? [])
      : current.category === "scene"
        ? (refSlotsByScope[`scene-foundation:${current.id}`] ?? [])
        : refSlots;
  const subRefSlots = current === null
    ? []
    : current.category === "character" && currentState !== null
      ? (refSlotsByScope[`state:${currentState.id}`] ?? [])
      : current.category === "scene" && currentAngle !== null
        ? (refSlotsByScope[`angle:${currentAngle.id}`] ?? [])
        : [];
  const setRefSlots = useCallback(
    (nextOrUpdater: AttachedReferenceSlot[] | ((prev: AttachedReferenceSlot[]) => AttachedReferenceSlot[])) => {
      setRefSlotsByScope((prevMap) => {
        const prevList = prevMap[activeSlotScopeKey] ?? [];
        const nextList = typeof nextOrUpdater === "function" ? nextOrUpdater(prevList) : nextOrUpdater;
        return { ...prevMap, [activeSlotScopeKey]: nextList };
      });
    },
    [activeSlotScopeKey],
  );

  function requestSwitch(proceed: () => void): void {
    if (!dirty) { proceed(); return; }
    setLeave({ proceed });
  }

  function patchDraft(entryId: string, patch: DraftEntry): void {
    if (isReadOnly) return;
    editSeqRef.current += 1;
    savedEntityIdsRef.current.delete(entryId);
    setDraft((previous) => ({ ...(previous ?? {}), [entryId]: { ...(previous?.[entryId] ?? {}), ...patch } }));
  }

  function patchState(entryId: string, stateId: string, patch: { name?: string; fields?: Record<string, string>; addedFields?: Array<{ label: string; value: string }> }): void {
    if (isReadOnly) return;
    editSeqRef.current += 1;
    savedEntityIdsRef.current.delete(stateId);
    setDraft((previous) => {
      const states = previous?.[entryId]?.states ?? {};
      const currentPatch = states[stateId] ?? {};
      return {
        ...(previous ?? {}),
        [entryId]: {
          ...(previous?.[entryId] ?? {}),
          states: { ...states, [stateId]: { ...currentPatch, ...patch } },
        },
      };
    });
  }

  function addBaseCustomField(): void {
    if (isReadOnly || !current) return;
    editSeqRef.current += 1;
    savedEntityIdsRef.current.delete(current.id);
    const existingLabels = new Set(current.fields.map((f) => f.label));
    let idx = current.fields.filter((f) => !STRUCTURAL_HIDDEN_LABELS.has(f.label)).length + 1;
    let label = `补充特征 ${idx}`;
    while (existingLabels.has(label)) {
      idx += 1;
      label = `补充特征 ${idx}`;
    }
    setDraft((previous) => {
      const curEntry = previous?.[current.id] ?? {};
      const nextAdded = [...(curEntry.addedFields ?? []), { label, value: "" }];
      return {
        ...(previous ?? {}),
        [current.id]: { ...curEntry, addedFields: nextAdded },
      };
    });
  }

  function addSubCustomField(): void {
    if (isReadOnly || !current || !activeVariant) return;
    editSeqRef.current += 1;
    savedEntityIdsRef.current.delete(activeVariant.id);
    const existingLabels = new Set(activeVariant.fields.map((f) => f.label));
    let idx = activeVariant.fields.length + 1;
    let label = `补充细节 ${idx}`;
    while (existingLabels.has(label)) {
      idx += 1;
      label = `补充细节 ${idx}`;
    }
    setDraft((previous) => {
      const curEntry = previous?.[current.id] ?? {};
      const curStates = curEntry.states ?? {};
      const curSt = curStates[activeVariant.id] ?? {};
      const nextAdded = [...(curSt.addedFields ?? []), { label, value: "" }];
      return {
        ...(previous ?? {}),
        [current.id]: {
          ...curEntry,
          states: {
            ...curStates,
            [activeVariant.id]: { ...curSt, addedFields: nextAdded },
          },
        },
      };
    });
  }

  function updateBaseField(field: SettingField, val: string): void {
    if (isReadOnly || !current) return;
    const curEntry = draft?.[current.id];
    if (curEntry?.addedFields?.some((af) => af.label === field.label)) {
      patchDraft(current.id, {
        addedFields: (curEntry.addedFields ?? []).map((af) => (
          af.label === field.label ? { ...af, value: val } : af
        )),
      });
      return;
    }
    const patch: DraftEntry = {
      fields: { ...(curEntry?.fields ?? {}), [field.label]: val },
    };
    const baseFieldsList = currentBaseline?.fields ?? current.fields;
    const activePromptLabel = findPrimarySettingField(baseFieldsList, PROMPT_FIELDS)?.label ?? null;
    const activeOverviewLabel = findPrimarySettingField(baseFieldsList, OVERVIEW_FIELDS)?.label ?? null;
    if (
      field.label === activePromptLabel
      || (activePromptLabel === null && matchesSettingFieldLabel(field.label, PROMPT_FIELDS))
    ) {
      patch.basePrompt = val;
    }
    if (field.label === activeOverviewLabel) {
      patch.overview = val;
    }
    patchDraft(current.id, patch);
  }

  function updateVariantField(variant: SettingState, field: SettingField, val: string): void {
    if (isReadOnly || !current) return;
    const curSt = draft?.[current.id]?.states?.[variant.id];
    if (curSt?.addedFields?.some((af) => af.label === field.label)) {
      patchState(current.id, variant.id, {
        addedFields: (curSt.addedFields ?? []).map((af) => (
          af.label === field.label ? { ...af, value: val } : af
        )),
      });
      return;
    }
    patchState(current.id, variant.id, {
      fields: {
        ...(curSt?.fields ?? {}),
        [field.label]: val,
      },
    });
  }

  function selectEntry(entry: SettingEntry, trigger: HTMLElement | null, afterProceed?: () => void): void {
    const proceed = (): void => {
      if (entry.id !== currentId) {
        loadSeqRef.current += 1;
        setLoading(false);
      }
      restoreRef.current = { trigger, entryId: entry.id, scroll: listRef.current?.scrollTop ?? 0, page: window.scrollY };
      setSelection({ kind: "entity", entityId: entry.id });
      applyMemory({ entryId: entry.id });
      if (narrowRef.current) {
        setDrilled(true);
        setLeftDrawer(false);
      }
      if (entry.states.length > 0 && stateByEntry[entry.id] === undefined) {
        const stateId = entry.states[0]!.id;
        setStateByEntry((previous) => ({ ...previous, [entry.id]: stateId }));
      }
      afterProceed?.();
    };
    if (entry.id === currentId) { proceed(); return; }
    requestSwitch(proceed);
  }

  function selectVariant(entryId: string, variantId: string): void {
    setStateByEntry((prev) => {
      const next = { ...prev, [entryId]: variantId };
      applyMemory({ stateIdByEntry: next });
      return next;
    });
    setMediaFocusByEntry((prev) => ({ ...prev, [entryId]: "sub" }));
  }

  function backToList(): void {
    setDrilled(false);
    if (narrowRef.current) {
      setLeftDrawer(true);
    } else {
      setDirectoryOpen(true);
    }
    window.requestAnimationFrame(() => {
      const point = restoreRef.current;
      if (point === null) return;
      if (listRef.current !== null) listRef.current.scrollTop = point.scroll;
      window.scrollTo({ top: point.page });
      const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-entry]") ?? []);
      const sameRow = rows.find((row) => row.getAttribute("data-entry-id") === point.entryId);
      (point.trigger?.isConnected === true ? point.trigger : sameRow ?? rows[0])?.focus({ preventScroll: true });
    });
  }

  function changeFilter(next: { category?: SettingsCategoryFilter; asset?: SettingsAssetFilter }): void {
    requestSwitch(() => {
      if (next.category !== undefined) { setCategory(next.category); applyMemory({ category: next.category }); }
      if (next.asset !== undefined) { setAsset(next.asset); applyMemory({ asset: next.asset }); }
    });
  }

  function nextMode(next: SettingsMode, trigger?: HTMLElement | null): void {
    requestSwitch(() => {
      if (trigger) restoreRef.current = { trigger, entryId: current?.id ?? null, scroll: listRef.current?.scrollTop ?? 0, page: window.scrollY };
      setMode(next);
      applyMemory({ mode: next });
    });
  }

  // ===== 保存（实盘走直写 save + 三方冲突对比 + 安全改名；旧文档桩兼容 D25 preview） =====
  function buildLocalSnapshotLines(entry: SettingEntry): string {
    const lines = [`## ${entry.name}`];
    if (entry.isMain !== undefined) lines.push(`- 主角色：${entry.isMain ? "是" : "否"}`);
    if (entry.needsImage !== undefined) lines.push(`- 需要场景图：${entry.needsImage ? "是" : "否"}`);
    if (entry.overview) lines.push(`- 概述：${entry.overview}`);
    for (const f of entry.fields) {
      if (STRUCTURAL_HIDDEN_LABELS.has(f.label)) continue;
      lines.push(`- ${f.label}：${f.value}`);
    }
    return lines.join("\n");
  }

  async function saveCurrentDirectly(
    overwriteEntityIds: ReadonlySet<string> = new Set(),
  ): Promise<"saved" | "needs-rename" | "conflict" | "error" | "concurrent-edit"> {
    if (isReadOnly || !current || !currentBaseline || !draft) return "error";
    const reqRoot = rootRef.current;
    const editSeqAtStart = editSeqRef.current;
    const itemDraft = draft[current.id];
    const baseItem = baseline?.[current.id];
    if (!itemDraft || !baseItem) return "error";

    setSaving(true);
    try {
      const nameChanged = (itemDraft.name ?? current.name).trim() !== currentBaseline.name;
      const fieldsPayload: Array<{ label: string; value: string }> = [];
      for (const f of current.fields) {
        if (STRUCTURAL_HIDDEN_LABELS.has(f.label)) continue;
        fieldsPayload.push({ label: f.label, value: f.value });
      }
      const hasPromptFieldInPayload = fieldsPayload.some((f) => matchesSettingFieldLabel(f.label, PROMPT_FIELDS));
      const hasAddedFields = (itemDraft.addedFields?.length ?? 0) > 0;
      const parentChanged =
        (itemDraft.overview ?? "") !== (baseItem.overview ?? "")
        || (itemDraft.basePrompt ?? "") !== (baseItem.basePrompt ?? "")
        || itemDraft.isMain !== baseItem.isMain
        || itemDraft.needsImage !== baseItem.needsImage
        || JSON.stringify(itemDraft.fields ?? {}) !== JSON.stringify(baseItem.fields ?? {})
        || hasAddedFields;
      const anyVariantChanged = current.states.some((st) => {
        const stDraft = itemDraft.states?.[st.id];
        const stBase = baseItem.states?.[st.id];
        if (!stDraft || !stBase) return false;
        return JSON.stringify(stDraft.fields ?? {}) !== JSON.stringify(stBase.fields ?? {}) || (stDraft.addedFields?.length ?? 0) > 0;
      });
      const anyVariantRename = current.states.some((st) => {
        const stDraftName = (itemDraft.states?.[st.id]?.name ?? st.name).trim();
        const stBaseName = baseItem.states?.[st.id]?.name ?? st.name;
        return stDraftName.length > 0 && stDraftName !== stBaseName;
      });

      let latestSnapPath = "";
      const parentAlreadySaved = savedEntityIdsRef.current.has(current.id);
      if (!parentAlreadySaved && (parentChanged || (!nameChanged && !anyVariantRename && !anyVariantChanged && activeVariant === null))) {
        const savedOverview = itemDraft.overview ?? baseItem.overview;
        const savedBasePrompt = !hasPromptFieldInPayload && itemDraft.basePrompt !== undefined ? itemDraft.basePrompt : baseItem.basePrompt;
        const savedIsMain = itemDraft.isMain ?? baseItem.isMain;
        const savedNeedsImage = itemDraft.needsImage ?? baseItem.needsImage;
        const savedFields = { ...(baseItem.fields ?? {}), ...(itemDraft.fields ?? {}) };
        const res = await step2SettingsClient.saveEntity({
          entityId: current.id,
          fields: fieldsPayload,
          ...(itemDraft.overview !== undefined ? { overview: itemDraft.overview } : {}),
          ...(!hasPromptFieldInPayload && itemDraft.basePrompt !== undefined ? { basePrompt: itemDraft.basePrompt } : {}),
          ...(itemDraft.isMain !== undefined ? { isMain: itemDraft.isMain } : {}),
          ...(itemDraft.needsImage !== undefined ? { needsImage: itemDraft.needsImage } : {}),
          ...(currentBaseline.sectionSha256 ? { baseSectionSha256: currentBaseline.sectionSha256 } : {}),
          resolution: overwriteEntityIds.has(current.id) ? "overwrite" : "check",
        });
        if (rootRef.current !== reqRoot) return "error";
        latestSnapPath = res.snapshotRelPath;
        setView((prev) => prev === null ? prev : {
          ...prev,
          entries: prev.entries.map((entry) => entry.id === current.id
            ? { ...entry, fileSha256: res.fileSha256, sectionSha256: res.sectionSha256 }
            : entry),
        });
        setBaseline((prev) => {
          if (prev === null || prev[current.id] === undefined) return prev;
          const prevItem = prev[current.id]!;
          return {
            ...prev,
            [current.id]: {
              ...prevItem,
              ...(savedOverview !== undefined ? { overview: savedOverview } : {}),
              ...(savedBasePrompt !== undefined ? { basePrompt: savedBasePrompt } : {}),
              ...(savedIsMain !== undefined ? { isMain: savedIsMain } : {}),
              ...(savedNeedsImage !== undefined ? { needsImage: savedNeedsImage } : {}),
              fields: savedFields,
            },
          };
        });
        if (editSeqRef.current === editSeqAtStart) {
          savedEntityIdsRef.current.add(current.id);
        }
      }

      // 同时保存有变动的子状态/角度非名称字段；全部改名统一进入「安全改名」队列同步下游引用
      const pendingRenames: Array<{ entityId: string; oldName: string; newName: string }> = [];
      if (nameChanged) {
        pendingRenames.push({
          entityId: current.id,
          oldName: currentBaseline.name,
          newName: (itemDraft.name ?? current.name).trim(),
        });
      }
      for (const st of current.states) {
        const stDraft = itemDraft.states?.[st.id];
        const stBase = baseItem.states?.[st.id];
        if (!stDraft || !stBase) continue;
        const stFieldsChanged = JSON.stringify(stDraft.fields ?? {}) !== JSON.stringify(stBase.fields ?? {});
        const stHasAdded = (stDraft.addedFields?.length ?? 0) > 0;
        const nextStName = (stDraft.name ?? st.name).trim();
        const prevStName = stBase.name ?? st.name;
        const stNameChanged = nextStName.length > 0 && nextStName !== prevStName;
        if (stNameChanged) {
          pendingRenames.push({ entityId: st.id, oldName: prevStName, newName: nextStName });
        }
        if ((!stFieldsChanged && !stHasAdded) || savedEntityIdsRef.current.has(st.id)) continue;
        const savedStFields = { ...(stBase.fields ?? {}), ...(stDraft.fields ?? {}) };
        const stFields = st.fields.filter((f) => f.label !== "ID").map((f) => ({
          label: f.label,
          value: f.value,
        }));
        const res = await step2SettingsClient.saveEntity({
          entityId: st.id,
          fields: stFields,
          ...(st.sectionSha256 ? { baseSectionSha256: st.sectionSha256 } : {}),
          resolution: overwriteEntityIds.has(st.id) ? "overwrite" : "check",
        });
        if (rootRef.current !== reqRoot) return "error";
        latestSnapPath = res.snapshotRelPath;
        setView((prev) => prev === null ? prev : {
          ...prev,
          entries: prev.entries.map((entry) => entry.id === current.id
            ? {
                ...entry,
                fileSha256: res.fileSha256,
                states: entry.states.map((state) => state.id === st.id ? { ...state, sectionSha256: res.sectionSha256 } : state),
              }
            : entry),
        });
        setBaseline((prev) => {
          if (prev === null || prev[current.id] === undefined) return prev;
          const prevItem = prev[current.id]!;
          const prevStates = prevItem.states ?? {};
          const prevSt = prevStates[st.id];
          if (prevSt === undefined) return prev;
          return {
            ...prev,
            [current.id]: {
              ...prevItem,
              states: {
                ...prevStates,
                [st.id]: { ...prevSt, fields: savedStFields },
              },
            },
          };
        });
        if (editSeqRef.current === editSeqAtStart) {
          savedEntityIdsRef.current.add(st.id);
        }
      }

      const hasConcurrentEdit = editSeqRef.current !== editSeqAtStart;
      if (pendingRenames.length > 0) {
        const [firstRename, ...restRenames] = pendingRenames;
        setRenameQueue(restRenames);
        if (!hasConcurrentEdit) {
          setBanner(null);
          const reloaded = await load(current.id, { expectedEditSeq: editSeqAtStart, ignoreStash: true });
          if (rootRef.current !== reqRoot) return "error";
          if (reloaded && editSeqRef.current === editSeqAtStart) {
            clearHotExitStash(stashKey);
          }
        }
        setWriteStatus({
          text: pendingRenames.length > 1
            ? `其余字段已保存；检测到 ${pendingRenames.length} 项名称变更，请通过「安全改名」同步`
            : "其余字段已保存；请通过「安全改名」同步引用",
          ...(latestSnapPath ? { snapshotPath: latestSnapPath } : {}),
        });
        await openRenameDialog(firstRename!.entityId, firstRename!.oldName, firstRename!.newName);
        if (rootRef.current !== reqRoot) return "error";
        return "needs-rename";
      }

      if (hasConcurrentEdit) {
        setWriteStatus({
          text: "已保存",
          ...(latestSnapPath ? { snapshotPath: latestSnapPath } : {}),
        });
        return "concurrent-edit";
      }
      const reloaded = await load(current.id, { expectedEditSeq: editSeqAtStart, ignoreStash: true });
      if (rootRef.current !== reqRoot) return "error";
      if (!reloaded || editSeqRef.current !== editSeqAtStart) {
        setWriteStatus({
          text: "已保存",
          ...(latestSnapPath ? { snapshotPath: latestSnapPath } : {}),
        });
        return "concurrent-edit";
      }
      clearHotExitStash(stashKey);
      setWriteStatus({
        text: "已保存",
        ...(latestSnapPath ? { snapshotPath: latestSnapPath } : {}),
      });
      return "saved";
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return "error";
      if (error instanceof Step2ApiError && error.code === "setting-conflict" && error.details) {
        const details = error.details as unknown as SettingConflictDetails;
        setConflictDialog({
          entityId: details.entityId || current.id,
          details,
          localText: details.proposedSectionText || buildLocalSnapshotLines(current),
          busy: false,
          error: null,
        });
        return "conflict";
      }
      setWriteStatus({ text: `保存失败：${error instanceof Error ? error.message : String(error)}` });
      return "error";
    } finally {
      if (rootRef.current === reqRoot) setSaving(false);
    }
  }

  // ===== 旧测试桩 D25 回退写回逻辑 =====
  function buildWritePreview(extraContent: Record<string, string> = {}): {
    targets: Array<{ relPath: string; oldText: string; newText: string; reason: string }>;
    downstream: Array<{ relPath: string; oldText: string; newText: string; occurrence?: number }>;
    changes: string[];
  } {
    if (view === null || draft === null || baseline === null) return { targets: [], downstream: [], changes: [] };
    const docByRel = new Map(view.documents.map((doc) => [doc.relPath, doc.content]));
    for (const [relPath, text] of Object.entries(extraContent)) docByRel.set(relPath, text);
    const changes: string[] = [];
    const targetLines = new Map<string, string[]>();
    const downstream: Array<{ relPath: string; oldText: string; newText: string; occurrence?: number }> = [];
    const linesOf = (relPath: string): string[] | null => {
      const cached = targetLines.get(relPath);
      if (cached !== undefined) return cached;
      const content = docByRel.get(relPath);
      if (content === undefined) return null;
      const lines = content.split(/\r?\n/u);
      targetLines.set(relPath, lines);
      return lines;
    };
    for (const entry of view.entries) {
      const item = draft[entry.id];
      const baseItem = baseline[entry.id];
      if (item === undefined || baseItem === undefined || entry.relPath.length === 0) continue;
      const lines = linesOf(entry.relPath);
      if (lines === null) continue;
      if (item.name !== undefined && item.name !== baseItem.name) {
        const nextName = item.name;
        lines[entry.startLine - 1] = lines[entry.startLine - 1]!.replace(entry.name, () => nextName);
        changes.push(`${entry.id} 名称：${entry.name} → ${nextName}`);
        if (entry.token !== null) {
          const suffix = entry.category === "scene" ? "场景图" : "三视图";
          const nextToken = `@${nextName}${suffix}`;
          const tokenField = entry.fields.find((field) => field.value.includes(entry.token!));
          if (tokenField !== undefined) lines[tokenField.line - 1] = lines[tokenField.line - 1]!.replaceAll(entry.token, () => nextToken);
          for (const use of entry.uses) {
            const dl = linesOf(use.relPath);
            if (dl !== null) {
              const occurrences = dl.filter((line) => line.includes(entry.token!)).length;
              dl.forEach((line, idx) => { if (line.includes(entry.token!)) dl[idx] = line.replaceAll(entry.token!, () => nextToken); });
              if (occurrences > 0) downstream.push({ relPath: use.relPath, oldText: entry.token, newText: nextToken, occurrence: occurrences });
            }
          }
        }
      }
      if (item.overview !== undefined && item.overview !== baseItem.overview) {
        const targetField = findPrimarySettingField(entry.fields, OVERVIEW_FIELDS);
        if (targetField !== null) {
          lines[targetField.line - 1] = `- ${targetField.label}：${item.overview}`;
          changes.push(`${entry.id} 概述：${entry.overview}`);
        }
      }
      for (const field of entry.fields) {
        const nextValue = item.fields?.[field.label];
        if (nextValue !== undefined && nextValue !== baseItem.fields?.[field.label]) {
          lines[field.line - 1] = `- ${field.label}：${nextValue}`;
          changes.push(`${field.label}：${field.value} → ${nextValue}`);
        }
      }
      for (const state of entry.states) {
        const nextState = item.states?.[state.id];
        const baseState = baseItem.states?.[state.id];
        if (nextState === undefined || baseState === undefined) continue;
        if (nextState.name !== undefined && nextState.name !== baseState.name) {
          lines[state.startLine - 1] = `${state.kind === "angle" ? "### 角度：" : "### 状态："}${nextState.name}`;
          changes.push(`${state.id} 名称：${state.name} → ${nextState.name}`);
        }
        for (const field of state.fields) {
          const nextValue = nextState.fields?.[field.label];
          if (nextValue !== undefined && nextValue !== baseState.fields?.[field.label]) {
            lines[field.line - 1] = `- ${field.label}：${nextValue}`;
            changes.push(`${field.label}：${field.value} → ${nextValue}`);
          }
        }
      }
    }
    const targets = [...targetLines.entries()]
      .map(([relPath, lines]) => {
        const oldText = docByRel.get(relPath) ?? "";
        const eol = oldText.includes("\r\n") ? "\r\n" : "\n";
        return { relPath, oldText, newText: lines.join(eol), reason: `更新 ${friendlyDocLabel(relPath)}` };
      })
      .filter((t) => t.newText !== t.oldText);
    return { targets, downstream, changes };
  }

  async function prepareWritePreview() {
    const relPaths = new Set<string>();
    for (const entry of view?.entries ?? []) {
      if (draft?.[entry.id]?.name === undefined || draft[entry.id]?.name === baseline?.[entry.id]?.name) continue;
      for (const use of entry.uses) relPaths.add(use.relPath);
    }
    const known = new Set((view?.documents ?? []).map((doc) => doc.relPath));
    const extra: Record<string, string> = {};
    for (const relPath of relPaths) {
      if (!known.has(relPath)) extra[relPath] = (await desktopClient.documentContent(relPath)).content;
    }
    return buildWritePreview(extra);
  }

  async function executeFormalWriteTargets(preview: { targets: Array<{ relPath: string; oldText: string; newText: string; reason: string }> }): Promise<boolean> {
    if (isReadOnly || savingRef.current) return false;
    const startedRoot = rootRef.current;
    const startedStashKey = stashKey;
    savingRef.current = true;
    setSaving(true);
    try {
      setWriteStatus({ text: "正在生成修改提案并校验锚点…" });
      const record = await desktopClient.proposeSettings({ userMessage: "第 2 步设定写回正式文档", targets: preview.targets });
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      const confirmed = await desktopClient.confirmProposal(record.id, [...new Set(record.targets.map((t) => t.relPath))]);
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      const applied = confirmed.selectionToken !== undefined
        ? await desktopClient.applyProposal(record.id, { version: confirmed.version, selectionToken: confirmed.selectionToken })
        : await desktopClient.applyProposal(record.id);
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      const written = applied.writeResult?.files.filter((file) => file.status === "written") ?? [];
      const failed = applied.writeResult?.files.filter((file) => file.status !== "written") ?? [];
      setWriteStatus({
        text: `已保存 ${written.length} 项${failed.length > 0 ? `，未写 ${failed.map((f) => f.status).join("、")}` : ""}`,
      });
      if (written.length > 0 && failed.length === 0) {
        clearHotExitStash(startedStashKey);
        setStashedConflict(null);
        return true;
      }
      return false;
    } catch (error: unknown) {
      if (!mountedRef.current || rootRef.current !== startedRoot) return false;
      setWriteStatus({ text: `保存失败：${error instanceof Error ? error.message : String(error)}` });
      return false;
    } finally {
      if (rootRef.current === startedRoot) {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }

  async function handlePrimarySave(): Promise<void> {
    if (isReadOnly || !dirty) return;
    if (entitySource === "live") {
      await saveCurrentDirectly();
      return;
    }
    setWriteStatus(null);
    try {
      setWritePreview(await prepareWritePreview());
    } catch (error: unknown) {
      setWriteStatus({ text: `下游引用读取失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }

  // ===== 安全改名（预览全项目各受影响文件与防误伤说明） =====
  async function openRenameDialog(entityId: string, oldName: string, prefillNewName?: string): Promise<void> {
    if (isReadOnly) return;
    renamePreviewSeqRef.current += 1;
    const nextName = (prefillNewName ?? oldName).trim();
    setRenameDialog({
      entityId,
      oldName,
      newName: nextName,
      preview: null,
      busy: false,
      error: null,
    });
    if (nextName.length > 0 && nextName !== oldName) {
      await runRenamePreview(entityId, nextName);
    }
  }

  async function runRenamePreview(entityId: string, nextName: string): Promise<void> {
    const trimmed = nextName.trim();
    if (!trimmed) {
      renamePreviewSeqRef.current += 1;
      setRenameDialog((prev) => (prev ? { ...prev, preview: null, busy: false, error: "请输入新的设定名称。" } : null));
      return;
    }
    const reqRoot = rootRef.current;
    const seq = ++renamePreviewSeqRef.current;
    setRenameDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const preview = await step2SettingsClient.renamePreview({ entityId, newName: trimmed }) as SettingRenamePreviewData;
      if (rootRef.current !== reqRoot || seq !== renamePreviewSeqRef.current) return;
      setRenameDialog((prev) => (prev ? { ...prev, busy: false, preview, error: null } : null));
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot || seq !== renamePreviewSeqRef.current) return;
      setRenameDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    }
  }

  async function applySafeRename(): Promise<void> {
    if (isReadOnly || !renameDialog) return;
    const reqRoot = rootRef.current;
    let preview = renameDialog.preview;
    if (!preview || preview.newName !== renameDialog.newName.trim()) {
      await runRenamePreview(renameDialog.entityId, renameDialog.newName);
      return;
    }
    setRenameDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const expectedFingerprints = Object.fromEntries(
        preview.files.map((file) => [file.relPath, file.beforeSha256]),
      );
      const receipt = await step2SettingsClient.renameApply({
        previewId: preview.previewId,
        expectedFingerprints,
      });
      if (rootRef.current !== reqRoot) return;
      const finishedEntityId = renameDialog.entityId;
      renamePreviewSeqRef.current += 1;
      setRenameDialog(null);
      clearHotExitStash(stashKey);
      setBanner(null);
      setWriteStatus({
        text: `已改名为「${receipt.newName}」，更新 ${receipt.updatedFiles.length} 个文件${receipt.skippedAutoMatches > 0 ? `，跳过同名 ${receipt.skippedAutoMatches} 处` : ""}`,
        snapshotPath: receipt.snapshotRelPath,
      });
      const reloaded = await load(finishedEntityId);
      if (rootRef.current !== reqRoot || !reloaded) return;
      if (renameQueue.length > 0) {
        const [nextRename, ...rest] = renameQueue;
        setRenameQueue(rest);
        await openRenameDialog(nextRename!.entityId, nextRename!.oldName, nextRename!.newName);
      }
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setRenameDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    }
  }

  // ===== 4 类新建 + 状态/角度增删 =====
  async function handleCreateEntitySubmit(): Promise<void> {
    if (isReadOnly || !createDialog) return;
    const trimmed = createDialog.name.trim();
    if (!trimmed) {
      setCreateDialog((prev) => (prev ? { ...prev, error: "请输入设定名称。" } : null));
      return;
    }
    const reqRoot = rootRef.current;
    const targetCategory = createDialog.category;
    setCreateDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const created = await step2SettingsClient.createEntity({
        category: targetCategory,
        name: trimmed,
        ...(createDialog.overview.trim() ? { overview: createDialog.overview.trim() } : {}),
        ...(createDialog.basePrompt.trim() ? { basePrompt: createDialog.basePrompt.trim() } : {}),
        ...(targetCategory === "character" ? { isMain: createDialog.isMain } : {}),
        ...(targetCategory === "scene" ? { needsImage: createDialog.needsImage } : {}),
      });
      if (rootRef.current !== reqRoot) return;
      setCreateDialog(null);
      setWriteStatus({
        text: `已新增${CATEGORY_META[targetCategory].createLabel}「${created.name}」`,
        snapshotPath: created.snapshotRelPath,
      });
      await load(created.entityId);
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setCreateDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    }
  }

  async function handleAddVariantSubmit(): Promise<void> {
    if (isReadOnly || !variantDialog) return;
    const trimmed = variantDialog.name.trim();
    if (!trimmed) {
      setVariantDialog((prev) => (prev ? { ...prev, error: "请输入子项名称。" } : null));
      return;
    }
    const reqRoot = rootRef.current;
    const targetKind = variantDialog.kind;
    setVariantDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const res = await step2SettingsClient.addVariant({
        parentId: variantDialog.parentId,
        kind: targetKind,
        name: trimmed,
        ...(variantDialog.overview.trim() ? { overview: variantDialog.overview.trim() } : {}),
        ...(variantDialog.basePrompt.trim() ? { basePrompt: variantDialog.basePrompt.trim() } : {}),
      });
      if (rootRef.current !== reqRoot) return;
      setVariantDialog(null);
      setWriteStatus({
        text: `已新增${targetKind === "state" ? "状态" : "角度"}「${res.name}」`,
        snapshotPath: res.snapshotRelPath,
      });
      await load(res.entityId);
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setVariantDialog((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    }
  }

  async function handleDeleteVariantConfirm(): Promise<void> {
    if (isReadOnly || !deleteConfirm) return;
    const reqRoot = rootRef.current;
    const targetKind = deleteConfirm.kind;
    const targetName = deleteConfirm.name;
    setDeleteConfirm((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const res = await step2SettingsClient.deleteVariant({ entityId: deleteConfirm.entityId });
      if (rootRef.current !== reqRoot) return;
      setDeleteConfirm(null);
      setWriteStatus({
        text: `已删除${targetKind === "state" ? "状态" : "角度"}「${targetName}」`,
        snapshotPath: res.snapshotRelPath,
      });
      await load(res.parentId);
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setDeleteConfirm((prev) => (prev ? { ...prev, busy: false, error: error instanceof Error ? error.message : String(error) } : null));
    }
  }

  // ===== 自带参考图选定 =====
  async function adoptSelfSuppliedImage(
    kind: ExtendedSettingMediaKind,
    stableId: string,
    label: string,
    directRelativePath?: string,
  ): Promise<void> {
    if (isReadOnly || adoptBusyRef.current) return;
    const reqRoot = rootRef.current;
    const currentEntryId = current?.id ?? null;
    adoptBusyRef.current = true;
    try {
      let sourceRelativePath = directRelativePath;
      if (!sourceRelativePath) {
        const picked = await getDesktopBridge().selectFiles({
          title: `选择${label}定妆图`,
          multiple: false,
          filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
        });
        if (rootRef.current !== reqRoot || picked.length === 0) return;
        const imported = await referencesClient.importAsset({
          sourceFilePath: picked[0]!,
          origin: "external",
          intent: kind === "scene-foundation" || kind === "angle" ? "scene_mood" : kind === "prop" ? "object_shape" : kind === "style" ? "color_style" : "character",
          sourceNote: `第 2 步定妆图：${label}`,
        });
        if (rootRef.current !== reqRoot) return;
        sourceRelativePath = imported.item.relativePath;
      }
      await referencesClient.adoptAsSetting({
        kind,
        stableId,
        sourceRelativePath,
        note: `自带图设为定妆（${label}，0 额度免二审）`,
      });
      if (rootRef.current !== reqRoot) return;
      if (currentEntryId !== null) {
        setMediaFocusByEntry((prev) => ({
          ...prev,
          [currentEntryId]: kind === "state" || kind === "angle" ? "sub" : "base",
        }));
      }
      setMediaReloadNonce((n) => n + 1);
      setWriteStatus({
        text: `已设为${label}定妆图`,
      });
      await load(currentEntryId, { keepLocalDraft: true });
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setWriteStatus({ text: `设为定妆失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      if (rootRef.current === reqRoot) adoptBusyRef.current = false;
    }
  }

  async function addCandidateAsRefSlot(relPath: string, title: string, openCropAfter = false): Promise<void> {
    if (isReadOnly) return;
    const reqRoot = rootRef.current;
    const friendlyTitle = displayFriendlyMediaTitle(title, "定妆候选");
    try {
      const promoted = await referencesClient.promoteAttachment({
        attachmentRelativePath: relPath,
        fileName: title,
        sourceNote: `第 2 步候选晋升垫图：${friendlyTitle}`,
      });
      if (rootRef.current !== reqRoot) return;
      setLibraryItems((prev) => [promoted.item, ...prev.filter((item) => item.id !== promoted.item.id)]);
      if (openCropAfter) {
        setCropTarget(promoted.item);
        return;
      }
      const slotTitle = displayFriendlyMediaTitle(promoted.item.fileName || title, "定妆候选");
      setRefSlots((prev) => [
        ...prev,
        {
          id: `${promoted.item.id}-${Date.now().toString(36)}`,
          referenceId: promoted.item.id,
          path: promoted.item.relativePath,
          sha256: promoted.item.sha256,
          title: slotTitle,
          intent: promoted.item.intent ?? "character",
          strength: promoted.item.strength ?? "balanced",
          realisticFaceNotice: promoted.item.realisticFaceNotice,
        },
      ]);
      setWriteStatus({ text: `已设为参考` });
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setWriteStatus({ text: `设为参考失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }

  async function promoteCandidateToLibrary(relPath: string, title: string): Promise<void> {
    if (isReadOnly) return;
    const reqRoot = rootRef.current;
    const friendlyTitle = displayFriendlyMediaTitle(title, "定妆候选");
    try {
      const promoted = await referencesClient.promoteAttachment({
        attachmentRelativePath: relPath,
        fileName: title,
        sourceNote: `第 2 步候选收进参考图库：${friendlyTitle}`,
      });
      if (rootRef.current !== reqRoot) return;
      setLibraryItems((prev) => [promoted.item, ...prev.filter((item) => item.id !== promoted.item.id)]);
      setWriteStatus({ text: `已存至素材库` });
    } catch (error: unknown) {
      if (rootRef.current !== reqRoot) return;
      setWriteStatus({ text: `存素材失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }

  function openZoom(image: SettingImage | null, caption: string, trigger: HTMLElement | null): void {
    const rawPath = image?.relativePath ?? image?.absolutePath;
    const url = rawPath ? mediaFileUrl(rawPath, projectRoot) : null;
    if (!url) return;
    zoomTriggerRef.current = trigger;
    setZoom({ src: url, caption, trigger });
  }

  function openSource(trigger: HTMLElement | null): void {
    if (view === null || current === null) return;
    const doc = view.documents.find((item) => item.relPath === current.relPath);
    if (!doc) return;
    sourceTriggerRef.current = trigger;
    setSource({ title: current.name, relPath: doc.relPath, content: doc.content, focus: current.overview || current.name, trigger });
  }

  // 右栏主预览 + 候选列表
  const activeChain = activeMediaTarget ? settingMedia[mediaKeyOf(activeMediaTarget.kind, activeMediaTarget.stableId)] : undefined;
  const activeCandidates = useMemo((): Step2EntityMediaCandidate[] => {
    if (mediaEntitySnapshot && activeMediaTarget) {
      if (activeMediaTarget.stableId === mediaEntitySnapshot.entityId) {
        return mediaEntitySnapshot.media.candidates;
      }
      const vHit = mediaEntitySnapshot.variants.find((v) => v.entityId === activeMediaTarget.stableId);
      if (vHit) return vHit.media.candidates;
    }
    return (activeChain?.own?.candidates ?? []).map((cand) => ({
      version: cand.version,
      candidate: cand.candidate,
      fileName: cand.fileName,
      relativePath: (cand as { relativePath?: string }).relativePath ?? "",
      fileFound: true,
      selected: cand.selected,
      reviewStatus: cand.reviewStatus,
      humanState: (cand.reviewStatus === "approved" || cand.reviewStatus === "accepted"
        ? "accepted"
        : cand.reviewStatus === "rejected"
          ? "not-ready"
          : "waiting") as HumanReviewState,
    }));
  }, [mediaEntitySnapshot, activeMediaTarget, activeChain]);

  return (
    <div className="pg-settings" ref={workspaceRef}>
      {loading && view === null ? (
        <div className="flex flex-1 items-center justify-center p-8 text-body-sm text-ink-secondary" data-testid="settings-loading">
          加载中…
        </div>
      ) : loadError !== null ? (
        <div className="p-6 text-body-sm text-destructive" role="alert">{loadError}</div>
      ) : view === null || (entries.length === 0 && view.documents.length === 0) ? (
        <div className="set-root" data-testid="settings-workspace">
          <div className="ws-toolbar set-toolbar">
            <div className="ws-toolbar-left">
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                data-testid="settings-directory-toggle"
                aria-label={(narrow ? leftDrawer : directoryOpen) ? "收起设定目录" : "展开设定目录"}
                aria-expanded={narrow ? leftDrawer : directoryOpen}
                title={(narrow ? leftDrawer : directoryOpen) ? "收起设定目录" : "展开设定目录"}
                onClick={() => {
                  if (narrow) {
                    setLeftDrawer((open) => {
                      const next = !open;
                      if (next) setRightDrawer(false);
                      return next;
                    });
                    return;
                  }
                  setDirectoryOpen((open) => !open);
                }}
              >
                {(narrow ? leftDrawer : directoryOpen) ? <PanelLeftClose aria-hidden size={16} /> : <PanelLeftOpen aria-hidden size={16} />}
              </button>
              <h1 className="toolbar-section-title">第 2 步 设定</h1>
            </div>
            <div className="ws-toolbar-right">
              <ExternalHandoffButton target="step2" testId="settings-handoff-btn" />
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                data-testid="settings-right-toggle"
                title={narrow ? (rightDrawer ? "收起参考图" : "展开参考图") : rightOpen ? "收起参考图" : "展开参考图"}
                aria-label={narrow ? (rightDrawer ? "收起参考图" : "展开参考图") : rightOpen ? "收起参考图" : "展开参考图"}
                aria-expanded={narrow ? rightDrawer : rightOpen}
                onClick={() => {
                  if (narrow) {
                    setRightDrawer((open) => {
                      const next = !open;
                      if (next) setLeftDrawer(false);
                      return next;
                    });
                    return;
                  }
                  setRightOpen((open) => !open);
                }}
              >
                {(narrow ? rightDrawer : rightOpen) ? <PanelRightClose aria-hidden size={16} /> : <PanelRightOpen aria-hidden size={16} />}
              </button>
              <div className="set-more" ref={moreMenuRef}>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  data-testid="settings-more-toggle"
                  aria-label="更多操作"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  title="更多操作"
                  onClick={() => setMoreOpen((open) => !open)}
                >
                  <MoreHorizontal aria-hidden size={16} />
                </button>
                <div className="popover-menu set-more-menu" role="menu" aria-label="更多操作" hidden={!moreOpen}>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    disabled={entitySource !== "live" || isReadOnly}
                    onClick={() => {
                      setMoreOpen(false);
                      requestSwitch(() => {
                        setCreateDialog({ category: "character", name: "", overview: "", basePrompt: "", isMain: true, needsImage: true, busy: false, error: null });
                      });
                    }}
                  >
                    <Plus aria-hidden size={14} />
                    新建人物
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                aria-label="下一步"
                title="下一步"
                onClick={() => { navigate("storyboard"); }}
              >
                <ArrowRight aria-hidden size={16} />
              </button>
            </div>
          </div>
          {(isReadOnly || (view !== null && view.warnings && view.warnings.length > 0)) && (
            <div className="set-notice-strip">
              {isReadOnly && (
                <div className="set-notice-warn" role="status" data-testid="settings-readonly-banner">
                  <ShieldAlert aria-hidden size={13} />
                  <span>只读模式：仅可查看，不可修改</span>
                </div>
              )}
              {view !== null && view.warnings && view.warnings.length > 0 && (
                <div className="set-notice-warn" role="status" data-testid="settings-warnings">
                  <AlertCircle aria-hidden size={13} />
                  <span>{view.warnings.join("；")}</span>
                </div>
              )}
            </div>
          )}
          <div className="ws-body set-body" data-testid="settings-panes" data-narrow={String(narrow)} data-drilled={String(drilled)} data-catalog-collapsed={String(narrow ? !leftDrawer : !directoryOpen)}>
            {narrow && (leftDrawer || rightDrawer) && (
              <button
                type="button"
                className="m3-drawer-backdrop is-open"
                data-testid="settings-backdrop"
                aria-label="关闭抽屉"
                onClick={() => {
                  setLeftDrawer(false);
                  setRightDrawer(false);
                }}
              />
            )}
            <aside className={cn("ws-left-rail set-rail", !narrow && !directoryOpen && "is-collapsed-desktop", narrow && leftDrawer && "is-drawer-open")} data-testid="settings-list">
              <div className="panel-head">
                <h2 className="panel-head__title">设定</h2>
                <div className="m3-inline-actions">
                  <span className="ws-subtle m3-sans-num">0</span>
                  {narrow && (
                    <button type="button" className="icon-btn icon-btn--sm" aria-label="收起设定目录" title="收起设定目录" onClick={() => setLeftDrawer(false)}>
                      <X aria-hidden size={15} />
                    </button>
                  )}
                </div>
              </div>
              <div className="panel-body set-rail-body">
                {CATEGORY_ORDER.map((cat) => (
                  <section key={cat} className="tree-folder set-group" data-testid={`settings-group-${cat}`}>
                    <div className="set-group-head">
                      <span className="set-group-label"><CategoryIcon category={cat} size={13} /><span>{CATEGORY_META[cat].label}</span></span>
                      {entitySource === "live" && !isReadOnly && (
                        <button type="button" className="icon-btn icon-btn--sm icon-btn--quiet" data-testid={`settings-create-${cat}`} aria-label={`新建${CATEGORY_META[cat].createLabel}`} title={`新建${CATEGORY_META[cat].createLabel}`} onClick={() => requestSwitch(() => setCreateDialog({ category: cat, name: "", overview: "", basePrompt: "", isMain: true, needsImage: true, busy: false, error: null }))}>
                          <Plus aria-hidden size={13} />
                        </button>
                      )}
                    </div>
                    <p className="set-empty">暂无</p>
                  </section>
                ))}
              </div>
            </aside>
            <section className="ws-center set-center">
              <div className="panel-head">
                <h2 className="panel-head__title">设定</h2>
              </div>
              <div className="panel-body set-center-empty">
                <p className="set-empty">暂无设定</p>
              </div>
            </section>
            <aside className={cn("ws-right-rail set-right-rail", !narrow && !rightOpen && "is-collapsed-desktop", narrow && rightDrawer && "is-drawer-open")} aria-label="参考图">
              <div className="panel-head">
                <h2 className="panel-head__title">参考图</h2>
                {narrow && (
                  <button type="button" className="icon-btn icon-btn--sm" aria-label="收起参考图" title="收起参考图" onClick={() => setRightDrawer(false)}>
                    <X aria-hidden size={15} />
                  </button>
                )}
              </div>
              <div className="panel-body set-inspector">
                <p className="set-empty">暂无参考图</p>
              </div>
            </aside>
          </div>
        </div>
      ) : (() => {
        const compareEntries = compare.map((id) => entries.find((item) => item.id === id)).filter((item): item is SettingEntry => item !== undefined);
        const primaryOverviewLabel = current === null
          ? null
          : (findPrimarySettingField(currentBaseline?.fields ?? current.fields, OVERVIEW_FIELDS)?.label ?? null);
        const baseFields = current === null
          ? []
          : current.fields.filter((field) => !STRUCTURAL_HIDDEN_LABELS.has(field.label)
            && !RESTRICTED_FIELD_LABELS.has(field.label)
            && field.label !== primaryOverviewLabel);
        const restrictedFields = current === null
          ? []
          : current.fields.filter((field) => RESTRICTED_FIELD_LABELS.has(field.label));

        return (
          <div className="set-root" data-testid="settings-workspace">
            {/* ===== 顶部精简工作栏：折叠 + 标题 + 状态灯 + 编辑/文档 + 写回/更多/下一步 ===== */}
            <div className="ws-toolbar set-toolbar">
              <div className="ws-toolbar-left">
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  data-testid="settings-directory-toggle"
                  aria-label={(narrow ? leftDrawer : directoryOpen) ? "收起设定目录" : "展开设定目录"}
                  aria-expanded={narrow ? leftDrawer : directoryOpen}
                  title={(narrow ? leftDrawer : directoryOpen) ? "收起设定目录" : "展开设定目录"}
                  onClick={() => {
                    if (narrow) {
                      setLeftDrawer((open) => {
                        const next = !open;
                        if (next) setRightDrawer(false);
                        return next;
                      });
                      return;
                    }
                    setDirectoryOpen((open) => !open);
                  }}
                >
                  {(narrow ? leftDrawer : directoryOpen) ? <PanelLeftClose aria-hidden size={16} /> : <PanelLeftOpen aria-hidden size={16} />}
                </button>
                <h1 className="toolbar-section-title">第 2 步 设定</h1>
                <span className={cn("status-mini", dirty ? "status-mini--warn" : "status-mini--ok")} data-testid="settings-edit-status">
                  {dirty ? "未保存" : "已保存"}
                </span>
                <div className="seg-control" role="tablist" aria-label="设定视图">
                  <button type="button" role="tab" className="seg-btn" aria-selected={mode === "review"} onClick={() => nextMode("review")}>
                    编辑
                  </button>
                  <button type="button" role="tab" className="seg-btn" aria-selected={mode === "document"} data-testid="settings-mode-review" onClick={() => nextMode("document")}>
                    文档
                  </button>
                </div>
              </div>
              <div className="ws-toolbar-right">
                <ExternalHandoffButton target="step2" testId="settings-handoff-btn" />
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title="放弃改动"
                  aria-label="放弃改动"
                  data-testid="settings-discard"
                  disabled={isReadOnly || !dirty || saving}
                  onClick={() => {
                    clearHotExitStash(stashKey);
                    setDraft(clone(baseline));
                  }}
                >
                  <RotateCcw aria-hidden size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title="保存草稿"
                  aria-label="保存草稿"
                  data-testid="settings-save-draft"
                  disabled={isReadOnly || !dirty || saving}
                  onClick={() => {
                    if (draft === null) return;
                    saveHotExitStash(stashKey, { draft });
                    setBanner("草稿已保存");
                  }}
                >
                  <Save aria-hidden size={15} />
                </button>
                <Button
                  type="button"
                  size="sm"
                  className="btn-primary"
                  disabled={isReadOnly || !dirty || saving}
                  onClick={() => void handlePrimarySave()}
                  data-testid="settings-write-formal"
                >
                  {saving ? "保存中…" : "保存"}
                </Button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  data-testid="settings-right-toggle"
                  title={narrow ? (rightDrawer ? "收起参考图" : "展开参考图") : rightOpen ? "收起参考图" : "展开参考图"}
                  aria-label={narrow ? (rightDrawer ? "收起参考图" : "展开参考图") : rightOpen ? "收起参考图" : "展开参考图"}
                  aria-expanded={narrow ? rightDrawer : rightOpen}
                  onClick={() => {
                    if (narrow) {
                      setRightDrawer((open) => {
                        const next = !open;
                        if (next) setLeftDrawer(false);
                        return next;
                      });
                      return;
                    }
                    setRightOpen((open) => !open);
                  }}
                >
                  {(narrow ? rightDrawer : rightOpen) ? <PanelRightClose aria-hidden size={16} /> : <PanelRightOpen aria-hidden size={16} />}
                </button>
                <div className="set-more" ref={moreMenuRef}>
                  <button ref={moreToggleRef} type="button" className="icon-btn icon-btn--sm" data-testid="settings-more-toggle" aria-label="更多操作" aria-haspopup="menu" aria-expanded={moreOpen} title="更多操作" onClick={() => setMoreOpen((open) => !open)}>
                    <MoreHorizontal aria-hidden size={16} />
                  </button>
                  <div className="popover-menu set-more-menu" role="menu" aria-label="更多操作" hidden={!moreOpen}>
                    {current !== null && (
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        data-testid="settings-rename-open"
                        disabled={isReadOnly}
                        onClick={() => {
                          setMoreOpen(false);
                          const targetId = current.id;
                          const oldName = currentBaseline?.name ?? current.name;
                          requestSwitch(() => {
                            void openRenameDialog(targetId, oldName, oldName);
                          });
                        }}
                      >
                        <Pencil aria-hidden size={14} />
                        安全改名
                      </button>
                    )}
                    {current !== null && (
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        data-testid="settings-source"
                        onClick={(event) => {
                          setMoreOpen(false);
                          openSource(moreToggleRef.current ?? event.currentTarget);
                        }}
                      >
                        <FileText aria-hidden size={14} />
                        原文
                      </button>
                    )}
                    {current !== null && (
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        data-testid="settings-pin"
                        aria-pressed={compare.includes(current.id)}
                        onClick={() => {
                          setMoreOpen(false);
                          setCompare((prev) => (prev.includes(current.id) ? prev.filter((id) => id !== current.id) : [...prev, current.id].slice(-2)));
                        }}
                      >
                        <Copy aria-hidden size={14} />
                        {compare.includes(current.id) ? "取消对照" : "加入对照"}
                      </button>
                    )}
                    {current !== null && (
                      <details className="set-more-tech" data-testid="settings-tech-details">
                        <summary>技术信息</summary>
                        <div className="set-tech-body">
                          <div>实体标识：<code>{current.id}</code></div>
                          {activeVariant !== null && <div>当前子项：<code>{activeVariant.id}</code></div>}
                          <div>所属文件：<code>{current.relPath}</code></div>
                          {current.image?.fileName && <div>当前主图文件：<code>{current.image.fileName}</code></div>}
                          {activeCandidates.map((cand) => (
                            <div key={`rtech-${cand.version}-${cand.candidate}-${cand.fileName}`}>
                              候选文件 v{cand.version}#{cand.candidate}：<code>{cand.fileName}</code>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  aria-label="下一步"
                  title="下一步"
                  onClick={() => { navigate("storyboard"); }}
                >
                  <ArrowRight aria-hidden size={16} />
                </button>
              </div>
            </div>

            {/* ===== 通知带：横幅 / 解析提醒 / 写回回执 / 并排对照 ===== */}
            <ExternalFilesChangedBanner
              notice={externalSync.notice}
              onKeepLocal={externalSync.dismissNotice}
              onRefresh={externalSync.applyRefresh}
              onDiscardAndReload={externalSync.discardAndReload}
            />
            {(isReadOnly || banner !== null || stashedConflict !== null || writeStatus !== null || compare.length >= 2 || (view.warnings && view.warnings.length > 0)) && (
              <div className="set-notice-strip">
                {isReadOnly && (
                  <div className="set-notice-warn" role="status" data-testid="settings-readonly-banner">
                    <ShieldAlert aria-hidden size={13} />
                    <span>只读模式：仅可查看，不可修改</span>
                  </div>
                )}
                {stashedConflict !== null && (
                  <div className="set-notice-warn flex flex-wrap items-center gap-2" role="status" data-testid="settings-stash-conflict-banner">
                    <span>磁盘文件已更新，检测到旧未保存草稿</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="settings-stash-keep-disk"
                      onClick={() => {
                        clearHotExitStash(stashedConflict.stashKey);
                        setStashedConflict(null);
                      }}
                    >
                      保留新版
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      data-testid="settings-stash-restore-draft"
                      onClick={() => {
                        setDraft(stashedConflict.merged);
                        setStashedConflict(null);
                        setBanner("已恢复未保存草稿");
                      }}
                    >
                      恢复草稿
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="settings-stash-discard-draft"
                      onClick={() => {
                        clearHotExitStash(stashedConflict.stashKey);
                        setStashedConflict(null);
                      }}
                    >
                      丢弃草稿
                    </Button>
                  </div>
                )}
                {banner !== null && <span className="set-notice-text">{banner}</span>}
                {view.warnings && view.warnings.length > 0 && (
                  <div className="set-notice-warn" role="status" data-testid="settings-warnings">
                    <AlertCircle aria-hidden size={13} />
                    <span>{view.warnings.join("；")}</span>
                  </div>
                )}
                {writeStatus !== null && (
                  <div className="set-write-status" role="status" data-testid="settings-write-status">
                    <span>{writeStatus.text}</span>
                    {writeStatus.snapshotPath && (
                      <details className="set-write-snapshot">
                        <summary>备份路径</summary>
                        <code>{writeStatus.snapshotPath}</code>
                      </details>
                    )}
                  </div>
                )}
                {compare.length >= 2 && (
                  <Button type="button" size="sm" variant="outline" onClick={() => setCompareOpen(true)} data-testid="settings-compare-button">
                    对照 {compare.length}
                  </Button>
                )}
              </div>
            )}

            <div
              className="ws-body set-body"
              data-testid="settings-panes"
              data-narrow={String(narrow)}
              data-drilled={String(drilled)}
              data-catalog-collapsed={String(narrow ? !leftDrawer : !directoryOpen)}
            >
              {narrow && (leftDrawer || rightDrawer) && (
                <button
                  type="button"
                  className="m3-drawer-backdrop is-open"
                  data-testid="settings-backdrop"
                  aria-label="关闭抽屉"
                  onClick={() => {
                    setLeftDrawer(false);
                    setRightDrawer(false);
                  }}
                />
              )}

              {/* ===== 左栏：设定目录树（分类分组 + 状态子项 + 计数徽标） ===== */}
              <aside className={cn("ws-left-rail set-rail", !narrow && !directoryOpen && "is-collapsed-desktop", narrow && leftDrawer && "is-drawer-open")} data-testid="settings-list">
                  <div className="panel-head">
                    <h2 className="panel-head__title">设定</h2>
                    <div className="m3-inline-actions">
                      <span className="ws-subtle m3-sans-num" data-testid="settings-filter-result">{visible.length} 项</span>
                      {narrow && (
                        <button type="button" className="icon-btn icon-btn--sm" aria-label="收起设定目录" title="收起设定目录" onClick={() => setLeftDrawer(false)}>
                          <X aria-hidden size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="panel-body set-rail-body">
                    <div className="set-rail-filters">
                      <div className="set-search-box">
                        <Search aria-hidden size={13} />
                        <input
                          className="field-input set-search-input"
                          placeholder="搜索设定…"
                          aria-label="搜索设定"
                          value={query}
                          onChange={(event) => {
                            const val = event.target.value;
                            setQuery(val);
                            applyMemory({ query: val });
                          }}
                          data-testid="settings-search"
                        />
                      </div>
                      <div className="set-filter-grid">
                        <select
                          className="cc-select"
                          aria-label="类型筛选"
                          value={category}
                          onChange={(event) => changeFilter({ category: event.target.value as SettingsCategoryFilter })}
                        >
                          <option value="all">全类型</option>
                          <option value="character">人物</option>
                          <option value="scene">场景</option>
                          <option value="prop">道具</option>
                          <option value="style">风格</option>
                        </select>
                        <select
                          className="cc-select"
                          aria-label="状态筛选"
                          value={asset}
                          onChange={(event) => changeFilter({ asset: event.target.value as SettingsAssetFilter })}
                        >
                          <option value="all">全状态</option>
                          <option value="ready">已定妆</option>
                          <option value="missing">缺参考图</option>
                        </select>
                      </div>
                    </div>

                    <div className="set-tree" ref={listRef}>
                      {grouped.map((group) => {
                        const collapsed = collapsedGroups[group.category] ?? false;
                        return (
                          <section key={group.category} className="tree-folder set-group" data-testid={`settings-group-${group.category}`}>
                            <div className="set-group-head">
                              <button
                                type="button"
                                className="set-group-toggle"
                                aria-expanded={!collapsed}
                                onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.category]: !collapsed }))}
                              >
                                <ChevronRight aria-hidden size={12} className="set-group-chevron" />
                                <CategoryIcon category={group.category} size={13} />
                                <span className="set-group-label">{group.label}</span>
                                <span className="set-group-count m3-sans-num">{group.entries.length}</span>
                              </button>
                              {entitySource === "live" && !isReadOnly && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn--sm icon-btn--quiet"
                                  data-testid={`settings-create-${group.category}`}
                                  aria-label={`新建${CATEGORY_META[group.category].createLabel}`}
                                  title={`新建${CATEGORY_META[group.category].createLabel}`}
                                  onClick={() => requestSwitch(() => setCreateDialog({
                                    category: group.category,
                                    name: "",
                                    overview: "",
                                    basePrompt: "",
                                    isMain: true,
                                    needsImage: true,
                                    busy: false,
                                    error: null,
                                  }))}
                                >
                                  <Plus aria-hidden size={13} />
                                </button>
                              )}
                            </div>
                            <div className="tree-children" data-collapsed={collapsed ? "true" : "false"}>
                              {group.entries.length === 0 ? (
                                <p className="set-empty">暂无</p>
                              ) : (
                                <div className="set-entry-list" role="group" aria-label={`${group.label}列表`}>
                                  {group.entries.map((entry) => {
                                    const selected = current?.id === entry.id;
                                    const isExpanded = expanded[entry.id] ?? selected;
                                    const isPulsing = pendingHighlightId === entry.id;
                                    return (
                                      <div key={entry.id} className="set-entry-wrap">
                                        <button
                                          type="button"
                                          data-entry
                                          data-entry-id={entry.id}
                                          data-ref-target={entry.id}
                                          data-setting-id={entry.id}
                                          data-active={selected ? "true" : "false"}
                                          data-testid={`settings-entry-${entry.id}`}
                                          className={cn("tree-row set-entry-row", selected && "is-selected", isPulsing && "avw-ref-pulse avw-target-pulse")}
                                          onClick={(event) => {
                                            selectEntry(entry, event.currentTarget, () => {
                                              setExpanded((prev) => ({ ...prev, [entry.id]: true }));
                                            });
                                          }}
                                        >
                                          <span className="set-entry-main">
                                            <UserText as="span" className="wb-tree-title">{entry.name}</UserText>
                                            {entry.overview.length > 0 && <UserText as="span" className="set-entry-overview">{entry.overview}</UserText>}
                                          </span>
                                          <span className="wb-tree-meta-group">
                                            {entry.states.length > 0 && (
                                              <span className="wb-tree-meta m3-sans-num">{entry.states.length}</span>
                                            )}
                                            {entry.status === "ready" ? (
                                              <span className="wb-tree-meta wb-tree-meta--accent">已定妆</span>
                                            ) : entry.category === "style" ? (
                                              <span className="wb-tree-meta">可选</span>
                                            ) : (
                                              <span className="wb-tree-meta wb-tree-meta--warn">缺图</span>
                                            )}
                                          </span>
                                        </button>

                                        {entry.states.length > 0 && isExpanded && (
                                          <div className="wb-tree-sublist set-sub-list" role="group" aria-label={`${entry.name}子项`}>
                                            {entry.states.map((st) => {
                                              const stActive = selected && activeVariant?.id === st.id;
                                              const variantPulsing = pendingHighlightId === st.id;
                                              return (
                                                <div key={st.id} className="set-sub-line">
                                                  <button
                                                    type="button"
                                                    data-ref-target={st.id}
                                                    data-active={stActive ? "true" : "false"}
                                                    data-testid={`settings-variant-${st.id}`}
                                                    className={cn("tree-row wb-tree-sub set-sub-row", stActive && "is-selected", variantPulsing && "avw-ref-pulse avw-target-pulse")}
                                                    onClick={() => {
                                                      if (current?.id !== entry.id) {
                                                        selectEntry(entry, null, () => {
                                                          selectVariant(entry.id, st.id);
                                                        });
                                                        return;
                                                      }
                                                      selectVariant(entry.id, st.id);
                                                      if (narrowRef.current) {
                                                        setDrilled(true);
                                                        setLeftDrawer(false);
                                                      }
                                                    }}
                                                  >
                                                    <span className="set-sub-dot" data-active={stActive ? "true" : "false"} aria-hidden />
                                                    <UserText as="span" className="wb-tree-title">{switchLabel(st.name)}</UserText>
                                                  </button>
                                                  {entitySource === "live" && !isReadOnly && (
                                                    <button
                                                      type="button"
                                                      className="icon-btn icon-btn--sm icon-btn--quiet set-sub-del"
                                                      aria-label={`删除${st.kind === "state" ? "状态" : "角度"} ${st.name}`}
                                                      data-testid={`settings-variant-del-${st.id}`}
                                                      onClick={() => requestSwitch(() => setDeleteConfirm({
                                                        entityId: st.id,
                                                        parentId: entry.id,
                                                        name: st.name,
                                                        kind: st.kind,
                                                        busy: false,
                                                        error: null,
                                                      }))}
                                                    >
                                                      <Trash2 aria-hidden size={12} />
                                                    </button>
                                                  )}
                                                </div>
                                              );
                                            })}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          </section>
                        );
                      })}
                    </div>
                  </div>
                </aside>

              {/* ===== 中栏：设定信息 / 生成（N）/ 文档阅读 ===== */}
              <section className="ws-center set-center">
                <div className="panel-head">
                  <h2 className="panel-head__title">
                    {mode === "document"
                      ? "设定原文"
                      : current === null
                        ? "设定"
                        : <UserText>{current.name}</UserText>}
                  </h2>
                  <div className="m3-inline-actions">
                    {mode === "review" && current !== null && (
                      <span className="status-chip">{CATEGORY_META[current.category].label}</span>
                    )}
                    {narrow && (
                      <Button type="button" size="sm" variant="outline" onClick={backToList} data-testid="settings-back">
                        <ArrowLeft aria-hidden size={14} />
                        返回
                      </Button>
                    )}
                  </div>
                </div>
                <div className="panel-body set-center-body" ref={detailRef}>
                  {mode === "document" ? (
                    <div className="set-doc-view" data-testid="settings-document-view">
                      <div className="set-doc-head">
                        <h2 className="set-doc-title">设定原文</h2>
                        <Button type="button" size="sm" onClick={() => nextMode("review")}>返回</Button>
                      </div>
                      {view.documents.map((doc) => (
                        <section key={doc.relPath} className="set-doc-section">
                          <h3 className="set-doc-section-title">{friendlyDocLabel(doc.relPath)}</h3>
                          <article className="document-prose">
                            <MarkdownView content={doc.content} lineNumbers />
                          </article>
                        </section>
                      ))}
                    </div>
                  ) : current === null ? (
                    <div className="set-center-empty">
                      <p className="set-empty">未选择条目</p>
                    </div>
                  ) : (
                    <div className="set-review" data-ref-target={current.id}>
                      <div className="set-meta-row">
                            <code className="set-token">@{current.name}</code>
                            {current.category === "character" && (
                              <label className="set-check">
                                <input
                                  type="checkbox"
                                  checked={current.isMain !== false}
                                  disabled={isReadOnly}
                                  onChange={(e) => patchDraft(current.id, { isMain: e.target.checked })}
                                  aria-label="主角色"
                                />
                                <span>主角色</span>
                              </label>
                            )}
                            {current.category === "scene" && (
                              <label className="set-check">
                                <input
                                  type="checkbox"
                                  checked={current.needsImage !== false}
                                  disabled={isReadOnly}
                                  onChange={(e) => patchDraft(current.id, { needsImage: e.target.checked })}
                                  aria-label="需要场景图"
                                />
                                <span>需要场景图</span>
                              </label>
                            )}
                          </div>

                          {/* 名称 / 概述：两列平铺 */}
                          <div className="set-title-grid">
                            <div className="settings-review-name">
                              <span className="settings-review-fact-name">名称</span>
                              <span className="set-field-ctrl">
                                <input
                                  aria-label="设定名称"
                                  className="field-input"
                                  value={current.name}
                                  readOnly={isReadOnly}
                                  onChange={(e) => patchDraft(current.id, { name: e.target.value })}
                                />
                              </span>
                            </div>
                            <label className="settings-review-fact">
                              <span className="settings-review-fact-name">概述</span>
                              <span className="set-field-ctrl">
                                <AutoTextarea
                                  label="概述"
                                  value={current.overview}
                                  readOnly={isReadOnly}
                                  onChange={(val) => {
                                    if (primaryOverviewLabel !== null) {
                                      const nextFields: Record<string, string> = {
                                        ...(draft?.[current.id]?.fields ?? {}),
                                        [primaryOverviewLabel]: val,
                                      };
                                      patchDraft(current.id, { overview: val, fields: nextFields });
                                    } else {
                                      patchDraft(current.id, { overview: val });
                                    }
                                  }}
                                />
                              </span>
                            </label>
                          </div>

                          {/* 角色状态 / 场景角度并列区 */}
                          {(current.category === "character" || current.category === "scene") && (
                            <section className="cc-sec" aria-label={current.category === "character" ? "角色状态管理" : "场景角度管理"}>
                              <div className="cc-sec__head">
                                <h3 className="cc-sec__title">
                                  {current.category === "character" ? "状态" : "角度"}
                                  {currentVariants.length > 0 && <span className="cc-sec__count">{currentVariants.length}</span>}
                                </h3>
                                <div className="cc-sec__actions">
                                  {activeVariant !== null && (
                                    <>
                                      <button
                                        type="button"
                                        className="set-head-icon"
                                        aria-label="安全改名"
                                        title="安全改名"
                                        disabled={isReadOnly}
                                        onClick={() => {
                                          const stId = activeVariant.id;
                                          const baseStName = currentBaseline?.states.find((s) => s.id === stId)?.name ?? activeVariant.name;
                                          requestSwitch(() => {
                                            void openRenameDialog(stId, baseStName, baseStName);
                                          });
                                        }}
                                        data-testid="settings-state-rename-open"
                                      >
                                        <Pencil aria-hidden size={13} />
                                      </button>
                                      {entitySource === "live" && !isReadOnly && (
                                        <button
                                          type="button"
                                          className="set-head-icon set-head-icon--danger"
                                          aria-label={`删除${activeVariant.kind === "angle" ? "角度" : "状态"}`}
                                          title={`删除${activeVariant.kind === "angle" ? "角度" : "状态"}`}
                                          data-testid="settings-variant-delete-open"
                                          onClick={() => requestSwitch(() => setDeleteConfirm({
                                            entityId: activeVariant.id,
                                            parentId: current.id,
                                            name: activeVariant.name,
                                            kind: activeVariant.kind,
                                            busy: false,
                                            error: null,
                                          }))}
                                        >
                                          <Trash2 aria-hidden size={13} />
                                        </button>
                                      )}
                                    </>
                                  )}
                                  {entitySource === "live" && !isReadOnly && (
                                    <button
                                      type="button"
                                      className="set-head-icon"
                                      aria-label={current.category === "character" ? "新增状态" : "新增角度"}
                                      title={current.category === "character" ? "新增状态" : "新增角度"}
                                      data-testid="settings-variant-add-open"
                                      onClick={() => requestSwitch(() => setVariantDialog({
                                        parentId: current.id,
                                        parentName: current.name,
                                        kind: current.category === "character" ? "state" : "angle",
                                        name: "",
                                        overview: "",
                                        basePrompt: "",
                                        busy: false,
                                        error: null,
                                      }))}
                                    >
                                      <Plus aria-hidden size={14} />
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="cc-sec__body">
                                {currentVariants.length === 0 ? (
                                  <p className="set-empty-hint" data-testid="settings-angle-empty">
                                    {current.category === "scene" ? "暂无角度" : "暂无状态"}
                                  </p>
                                ) : (
                                  <>
                                    <div className="set-sub-tabs-row">
                                      <div
                                        className="set-sub-tabs"
                                        role="tablist"
                                        aria-label={current.category === "character" ? "状态并列" : "角度并列"}
                                      >
                                        {currentVariants.map((st) => (
                                          <button
                                            key={st.id}
                                            type="button"
                                            role="tab"
                                            aria-selected={activeVariant?.id === st.id}
                                            data-testid={`settings-state-tab-${st.id}`}
                                            className="set-sub-pill"
                                            onClick={() => selectVariant(current.id, st.id)}
                                          >
                                            <span>{switchLabel(st.name)}</span>
                                          </button>
                                        ))}
                                      </div>
                                      {narrow && currentVariants.length > 8 && (
                                        <select
                                          aria-label="当前状态"
                                          className="cc-select set-sub-select"
                                          data-testid="settings-state-select"
                                          value={activeVariant?.id ?? ""}
                                          onChange={(e) => selectVariant(current.id, e.target.value)}
                                        >
                                          {currentVariants.map((st, idx) => (
                                            <option key={st.id} value={st.id} title={st.name}>{switchLabel(st.name) || `状态 ${idx + 1}`}</option>
                                          ))}
                                        </select>
                                      )}
                                    </div>

                                    {activeVariant !== null && (
                                      <div className="set-sub-detail" data-ref-target={activeVariant.id} aria-label="当前状态">
                                        <div className="set-fields-grid">
                                          <label className="settings-review-fact is-full">
                                            <span className="settings-review-fact-name">
                                              {activeVariant.kind === "angle" ? "角度名称" : "状态名称"}
                                            </span>
                                            <span className="set-field-ctrl">
                                              <input
                                                aria-label={activeVariant.kind === "angle" ? "角度名称" : "状态名称"}
                                                className="field-input"
                                                value={activeVariant.name}
                                                readOnly={isReadOnly}
                                                onChange={(e) => patchState(current.id, activeVariant.id, { name: e.target.value })}
                                              />
                                            </span>
                                          </label>
                                          {activeVariant.fields.map((field) => {
                                            const { shortLabel, hint } = splitSettingFieldLabel(field.label);
                                            return (
                                              <div key={field.label} className="settings-review-fact">
                                                <span className="settings-review-fact-name" title={hint || undefined}>{shortLabel}</span>
                                                <div className="set-field-ctrl">
                                                  <AutoTextarea
                                                    label={`${activeVariant.name} · ${shortLabel}`}
                                                    value={field.value}
                                                    placeholder={hint || undefined}
                                                    readOnly={isReadOnly}
                                                    onChange={(val) => updateVariantField(activeVariant, field, val)}
                                                  />
                                                </div>
                                              </div>
                                            );
                                          })}
                                        </div>
                                        <button type="button" className="set-add-field" disabled={isReadOnly} onClick={addSubCustomField} data-testid="settings-add-sub-field">
                                          <Plus aria-hidden size={12} />
                                          新增子属性
                                        </button>
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            </section>
                          )}

                          {/* 基础属性：无外框双列网格 */}
                          <section className="cc-sec" aria-label="基础属性">
                            <div className="cc-sec__head">
                              <h3 className="cc-sec__title">属性{baseFields.length > 0 && <span className="cc-sec__count">{baseFields.length}</span>}</h3>
                              <div className="cc-sec__actions">
                                <button
                                  type="button"
                                  className="set-head-icon"
                                  aria-label="新增基础属性"
                                  title="新增基础属性"
                                  disabled={isReadOnly}
                                  onClick={addBaseCustomField}
                                  data-testid="settings-add-base-field"
                                >
                                  <Plus aria-hidden size={14} />
                                </button>
                              </div>
                            </div>
                            {baseFields.length > 0 && (
                              <div className="cc-sec__body">
                                <div className="set-fields-grid">
                                  {baseFields.map((field) => {
                                    const { shortLabel, hint } = splitSettingFieldLabel(field.label);
                                    return (
                                      <div key={field.label} className="settings-review-fact">
                                        <span className="settings-review-fact-name" title={hint || undefined}>{shortLabel}</span>
                                        <div className="set-field-ctrl">
                                          <AutoTextarea
                                            label={shortLabel}
                                            value={field.value}
                                            placeholder={hint || undefined}
                                            readOnly={isReadOnly}
                                            onChange={(val) => updateBaseField(field, val)}
                                          />
                                          {field.label === "行动习惯" && (
                                            <button
                                              type="button"
                                              className="set-accent-link"
                                              onClick={(e) => openSource(e.currentTarget)}
                                              data-testid="settings-habit-source"
                                            >
                                              <FileText aria-hidden size={11} />
                                              回查原文
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </section>

                          {/* 视觉禁区：禁止变化类字段独占醒目分区 */}
                          {restrictedFields.length > 0 && (
                            <section className="cc-sec set-guard-sec" aria-label="视觉禁区">
                              <div className="cc-sec__head">
                                <h3 className="cc-sec__title">
                                  <ShieldAlert aria-hidden size={13} />
                                  视觉禁区
                                </h3>
                              </div>
                              <div className="cc-sec__body">
                                {restrictedFields.map((field) => {
                                  const { shortLabel, hint } = splitSettingFieldLabel(field.label);
                                  return (
                                    <div key={field.label} className="settings-review-fact">
                                      <span className="settings-review-fact-name" title={hint || undefined}>{shortLabel}</span>
                                      <div className="set-field-ctrl">
                                        <AutoTextarea
                                          label={shortLabel}
                                          value={field.value}
                                          placeholder={hint || undefined}
                                          readOnly={isReadOnly}
                                          onChange={(val) => updateBaseField(field, val)}
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </section>
                          )}
                        </div>
                  )}
                </div>
              </section>

              {/* ===== 右栏：参考图暗房预览 + 垫图 + 候选 + 关联镜头 ===== */}
              <aside className={cn("ws-right-rail set-right-rail", !narrow && !rightOpen && "is-collapsed-desktop", narrow && rightDrawer && "is-drawer-open")} aria-label="参考图">
                <div className="panel-head">
                  <h2 className="panel-head__title">参考图</h2>
                  <div className="m3-inline-actions">
                    {narrow && (
                      <button type="button" className="icon-btn icon-btn--sm" aria-label="收起参考图" title="收起参考图" onClick={() => setRightDrawer(false)}>
                        <X aria-hidden size={15} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="panel-body set-inspector">
                  {current === null ? (
                    <p className="set-empty">未选择条目</p>
                  ) : (
                    <>
                      {mediaError ? (
                        <p role="status" data-testid="settings-media-error" className="mb-2 rounded border border-[var(--wb-warn)]/40 bg-[var(--wb-panel-2)] px-2 py-1 text-[11px] text-[var(--wb-warn)]">
                          {mediaError}
                        </p>
                      ) : null}
                      {((current.category === "character" && currentState !== null) || (current.category === "scene" && currentAngle !== null)) && (
                        <div className="seg-control mb-2" role="tablist" aria-label="候选与参考图视角" data-testid="settings-media-focus-switch">
                          <button
                            type="button"
                            role="tab"
                            className="seg-btn"
                            aria-selected={mediaFocusByEntry[current.id] === "base"}
                            data-testid="settings-media-focus-base"
                            onClick={() => setMediaFocusByEntry((prev) => ({ ...prev, [current.id]: "base" }))}
                          >
                            基底图
                          </button>
                          <button
                            type="button"
                            role="tab"
                            className="seg-btn"
                            aria-selected={mediaFocusByEntry[current.id] !== "base"}
                            data-testid="settings-media-focus-sub"
                            onClick={() => setMediaFocusByEntry((prev) => ({ ...prev, [current.id]: "sub" }))}
                          >
                            {current.category === "character" ? "当前状态图" : "当前角度图"}
                          </button>
                        </div>
                      )}
                      {current.category === "character" && (
                        <>
                          <ReferenceTile
                            label="人物基底图"
                            image={formalImageOf(settingMedia[mediaKeyOf("foundation", current.id)], current.image)}
                            emptyHint="未定妆"
                            projectRoot={projectRoot}
                            adoptDisabled={isReadOnly}
                            onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("foundation", current.id)], current.image), `${current.name} · 人物基底图`, trigger)}
                            onAdopt={() => void adoptSelfSuppliedImage("foundation", current.id, "人物基底图")}
                            extensionSlot={isReadOnly ? undefined : (
                              <GenerationExtensionSlot
                                slotId="step2-setting"
                                modality="image"
                                category="character"
                                targetId={current.id}
                                purpose="foundation"
                                title={`${current.name} · 人物基底图`}
                                prompt={current.basePrompt || `${current.name}，三视图设定，统一角色外观与服装特征。`}
                                references={buildSettingExtensionRefs(baseRefSlots)}
                                onDispatched={() => {
                                  setMediaReloadNonce((n) => n + 1);
                                  void load(current.id, { keepLocalDraft: true });
                                }}
                              />
                            )}
                          />
                          {currentState !== null && (
                            <ReferenceTile
                              label="当前状态图"
                              image={formalImageOf(settingMedia[mediaKeyOf("state", currentState.id)])}
                              emptyHint="未定妆"
                              projectRoot={projectRoot}
                              adoptDisabled={isReadOnly}
                              onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("state", currentState.id)]), `${current.name} · ${currentState.name}`, trigger)}
                              onAdopt={() => void adoptSelfSuppliedImage("state", currentState.id, `状态 ${currentState.name}`)}
                              extensionSlot={isReadOnly ? undefined : (
                                <GenerationExtensionSlot
                                  slotId="step2-setting"
                                  modality="image"
                                  category="character"
                                  targetId={currentState.id}
                                  purpose="state"
                                  title={`${current.name} · ${currentState.name}`}
                                  prompt={fieldValue(currentState.fields, "生图提示词") || `${current.name}（${currentState.name}）。在 {{Image 1}} 的基底上保持人物长相一致，体现当前状态变化。`}
                                  references={buildSettingExtensionRefs(
                                    subRefSlots,
                                    formalImageOf(settingMedia[mediaKeyOf("foundation", current.id)], current.image),
                                    `${current.name} 人物基底图`,
                                    "character",
                                  )}
                                  onDispatched={() => {
                                    setMediaReloadNonce((n) => n + 1);
                                    void load(current.id, { keepLocalDraft: true });
                                  }}
                                />
                              )}
                            />
                          )}
                        </>
                      )}

                      {current.category === "scene" && (
                        <>
                          <ReferenceTile
                            label="场景基底图"
                            image={formalImageOf(settingMedia[mediaKeyOf("scene-foundation", current.id)], current.image)}
                            emptyHint="未定妆"
                            projectRoot={projectRoot}
                            adoptDisabled={isReadOnly}
                            onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("scene-foundation", current.id)], current.image), `${current.name} · 场景主图`, trigger)}
                            onAdopt={() => void adoptSelfSuppliedImage("scene-foundation", current.id, "场景基底图")}
                            extensionSlot={isReadOnly ? undefined : (
                              <GenerationExtensionSlot
                                slotId="step2-setting"
                                modality="image"
                                category="scene"
                                targetId={current.id}
                                purpose="scene-foundation"
                                title={`${current.name} · 场景基底图`}
                                prompt={current.basePrompt || `${current.name}，电影级空间环境设定，突出材质与光线。`}
                                references={buildSettingExtensionRefs(baseRefSlots)}
                                onDispatched={() => {
                                  setMediaReloadNonce((n) => n + 1);
                                  void load(current.id, { keepLocalDraft: true });
                                }}
                              />
                            )}
                          />
                          {currentAngle !== null && (
                            <ReferenceTile
                              label="场景角度图"
                              image={formalImageOf(settingMedia[mediaKeyOf("angle", currentAngle.id)])}
                              emptyHint="未定妆"
                              projectRoot={projectRoot}
                              adoptDisabled={isReadOnly}
                              onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("angle", currentAngle.id)]), `${current.name} · ${currentAngle.name}`, trigger)}
                              onAdopt={() => void adoptSelfSuppliedImage("angle", currentAngle.id, `角度 ${currentAngle.name}`)}
                              extensionSlot={isReadOnly ? undefined : (
                                <GenerationExtensionSlot
                                  slotId="step2-setting"
                                  modality="image"
                                  category="scene"
                                  targetId={currentAngle.id}
                                  purpose="angle"
                                  title={`${current.name} · ${currentAngle.name}`}
                                  prompt={fieldValue(currentAngle.fields, "空间提示词") || `${current.name}（${currentAngle.name} 视角），保持同一空间材质与光线统一。`}
                                  references={buildSettingExtensionRefs(
                                    subRefSlots,
                                    formalImageOf(settingMedia[mediaKeyOf("scene-foundation", current.id)], current.image),
                                    `${current.name} 场景基底图`,
                                    "scene_mood",
                                  )}
                                  onDispatched={() => {
                                    setMediaReloadNonce((n) => n + 1);
                                    void load(current.id, { keepLocalDraft: true });
                                  }}
                                />
                              )}
                            />
                          )}
                        </>
                      )}

                      {current.category === "prop" && (
                        <ReferenceTile
                          label="道具图"
                          image={formalImageOf(settingMedia[mediaKeyOf("prop", current.id)], current.image)}
                          emptyHint="未定妆"
                          projectRoot={projectRoot}
                          adoptTestId="settings-adopt-prop"
                          adoptDisabled={isReadOnly}
                          onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("prop", current.id)], current.image), `${current.name} · 道具图`, trigger)}
                          onAdopt={() => void adoptSelfSuppliedImage("prop", current.id, "道具图")}
                          extensionSlot={isReadOnly ? undefined : (
                            <GenerationExtensionSlot
                              slotId="step2-setting"
                              modality="image"
                              category="prop"
                              targetId={current.id}
                              purpose="prop"
                              title={`${current.name} · 道具图`}
                              prompt={current.basePrompt || `${current.name}，独立道具参考图，突出质感、结构与细节。`}
                              references={buildSettingExtensionRefs(refSlots)}
                              onDispatched={() => {
                                setMediaReloadNonce((n) => n + 1);
                                void load(current.id, { keepLocalDraft: true });
                              }}
                            />
                          )}
                        />
                      )}

                      {current.category === "style" && (
                        <ReferenceTile
                          label="风格图"
                          image={formalImageOf(settingMedia[mediaKeyOf("style", current.id)], current.image)}
                          emptyHint="未定妆"
                          projectRoot={projectRoot}
                          adoptTestId="settings-adopt-style"
                          adoptDisabled={isReadOnly}
                          onOpen={(trigger) => openZoom(formalImageOf(settingMedia[mediaKeyOf("style", current.id)], current.image), `${current.name} · 风格图`, trigger)}
                          onAdopt={() => void adoptSelfSuppliedImage("style", current.id, "风格图")}
                          extensionSlot={isReadOnly ? undefined : (
                            <GenerationExtensionSlot
                              slotId="step2-setting"
                              modality="image"
                              category="style"
                              targetId={current.id}
                              purpose="style"
                              title={`${current.name} · 风格图`}
                              prompt={current.basePrompt || `${current.name}，电影色彩与光影基调参考画面。`}
                              references={buildSettingExtensionRefs(refSlots)}
                              onDispatched={() => {
                                setMediaReloadNonce((n) => n + 1);
                                void load(current.id, { keepLocalDraft: true });
                              }}
                            />
                          )}
                        />
                      )}

                      {refSlots.length > 0 && (
                        <section className="cc-sec set-refslot-sec" aria-label="参考图">
                          <div className="cc-sec__head">
                            <h3 className="cc-sec__title">参考图<span className="cc-sec__count">{refSlots.length}</span></h3>
                          </div>
                          <div className="cc-sec__body">
                            <ReferenceSlotBar
                              slots={refSlots}
                              projectRoot={projectRoot}
                              indexOffset={activeChain?.base ? 1 : 0}
                              readOnly={isReadOnly}
                              disabled={isReadOnly}
                              onChangeSlots={isReadOnly ? () => {} : setRefSlots}
                            />
                          </div>
                        </section>
                      )}

                      {activeMediaTarget !== null && activeCandidates.length > 0 && (
                        <section className="cc-sec set-cand-sec" data-testid="settings-candidates-panel">
                          <div className="cc-sec__head">
                            <h3 className="cc-sec__title">待挑选候选<span className="cc-sec__count">{activeCandidates.length}</span></h3>
                            <span className="ws-subtle set-cand-target">{activeMediaTarget.label}</span>
                          </div>
                          <div className="cc-sec__body set-cand-list">
                            {activeCandidates.map((cand) => {
                              const relPath = cand.relativePath;
                              const candTitle = displayFriendlyMediaTitle(cand.fileName, activeMediaTarget.label, cand.version, cand.candidate);
                              return (
                                <div key={`${cand.version}-${cand.candidate}-${cand.fileName}`} className="set-cand-item" data-testid="settings-candidate-item">
                                  <div className="set-cand-head">
                                    <span className="set-cand-name" title={candTitle}>{candTitle}</span>
                                    <span className="set-cand-ver m3-sans-num">v{String(cand.version).padStart(3, "0")} c{String(cand.candidate).padStart(2, "0")}</span>
                                  </div>
                                  <div className="set-cand-ops">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={isReadOnly}
                                      data-testid="settings-candidate-adopt"
                                      onClick={() => { if (relPath) void adoptSelfSuppliedImage(activeMediaTarget.kind, activeMediaTarget.stableId, candTitle, relPath); }}
                                    >
                                      设为定妆
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={isReadOnly}
                                      data-testid="settings-candidate-pad"
                                      onClick={() => { if (relPath) void addCandidateAsRefSlot(relPath, cand.fileName); }}
                                    >
                                      设为参考
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={isReadOnly}
                                      data-testid="settings-candidate-promote"
                                      onClick={() => { if (relPath) void promoteCandidateToLibrary(relPath, cand.fileName); }}
                                    >
                                      存素材
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={isReadOnly}
                                      data-testid="settings-candidate-crop"
                                      onClick={() => { if (relPath) void addCandidateAsRefSlot(relPath, cand.fileName, true); }}
                                    >
                                      <Crop aria-hidden size={12} />
                                      裁切
                                    </Button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      )}

                      {/* 关联镜头快捷跳转列表 */}
                      <details open className="set-side-card" data-testid="settings-uses">
                        <summary className="set-side-summary">下游引用 {current.uses.length} 处</summary>
                        {current.uses.length === 0 ? (
                          <p className="set-empty">暂无引用</p>
                        ) : (
                          <div className="set-shot-list" data-testid="settings-linked-shots">
                            {current.uses.map((use) => (
                              <button
                                key={`${use.shotId}-${use.relPath}`}
                                type="button"
                                className="set-shot-row"
                                data-testid={`settings-jump-shot-${use.shotId}`}
                                onClick={() => navigate("storyboard", { shot: use.shotId })}
                              >
                                <span className="set-shot-main">
                                  <span className="set-shot-name">{use.name}</span>
                                  {use.matchReason && <span className="set-shot-meta">{use.matchReason}</span>}
                                </span>
                                <ArrowRight aria-hidden size={13} />
                              </button>
                            ))}
                          </div>
                        )}
                      </details>
                    </>
                  )}
                </div>
              </aside>
            </div>

      {/* ===== 弹窗组（全部支持 Escape） ===== */}

      {variantDialog !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label={`为「${variantDialog.parentName}」新增${variantDialog.kind === "state" ? "状态" : "角度"}`}
            onClose={() => !variantDialog.busy && setVariantDialog(null)}
            className="m3-set-modal"
            testId="settings-variant-dialog"
          >
            <h3 className="text-base font-semibold">
              新增{variantDialog.kind === "state" ? "角色状态" : "场景角度"}
            </h3>
            <label className="block text-body-sm">
              {variantDialog.kind === "state" ? "状态名称" : "角度名称"}
              <input
                className="m3-set-input mt-1"
                value={variantDialog.name}
                onChange={(e) => setVariantDialog((p) => (p ? { ...p, name: e.target.value } : null))}
                placeholder={variantDialog.kind === "state" ? "雨夜斗笠" : "高空俯视"}
                data-testid="settings-variant-name-input"
              />
            </label>
            <label className="block text-body-sm">
              {variantDialog.kind === "state" ? "外观特征" : "景别与视角"}
              <AutoTextarea
                label="子项说明"
                value={variantDialog.overview}
                onChange={(v) => setVariantDialog((p) => (p ? { ...p, overview: v } : null))}
              />
            </label>
            <label className="block text-body-sm">
              提示词
              <AutoTextarea
                label="子项提示词"
                value={variantDialog.basePrompt}
                onChange={(v) => setVariantDialog((p) => (p ? { ...p, basePrompt: v } : null))}
              />
            </label>
            {variantDialog.error && <p role="alert" className="text-body-sm text-destructive">{variantDialog.error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={variantDialog.busy} onClick={() => setVariantDialog(null)}>取消</Button>
              <Button type="button" disabled={variantDialog.busy} onClick={() => void handleAddVariantSubmit()} data-testid="settings-variant-add-submit">
                {variantDialog.busy ? "新增中…" : "新增"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {deleteConfirm !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label="确认删除子项"
            onClose={() => !deleteConfirm.busy && setDeleteConfirm(null)}
            className="m3-set-modal"
            testId="settings-variant-delete-dialog"
          >
            <h3 className="text-base font-semibold">删除{deleteConfirm.kind === "state" ? "状态" : "角度"}「{deleteConfirm.name}」</h3>
            <p className="text-body-sm text-ink-secondary">
              删除前自动备份，不影响主设定。
            </p>
            {deleteConfirm.error && <p role="alert" className="text-body-sm text-destructive">{deleteConfirm.error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={deleteConfirm.busy} onClick={() => setDeleteConfirm(null)}>取消</Button>
              <Button type="button" variant="destructive" disabled={deleteConfirm.busy} onClick={() => void handleDeleteVariantConfirm()} data-testid="settings-variant-delete-confirm">
                {deleteConfirm.busy ? "删除中…" : "删除"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {renameDialog !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label="安全改名预览"
            onClose={() => { if (!renameDialog.busy) { renamePreviewSeqRef.current += 1; setRenameDialog(null); setRenameQueue([]); } }}
            className="m3-set-modal"
            testId="settings-rename-dialog"
          >
            <h3 className="text-base font-semibold">安全改名</h3>
            <p className="text-body-sm text-ink-secondary">
              跨步骤精准替换「{renameDialog.oldName}」的引用，跳过普通同名文字，改前自动备份。
            </p>
            <label className="block text-body-sm">
              新名称
              <input
                className="m3-set-input mt-1"
                value={renameDialog.newName}
                onChange={(e) => {
                  renamePreviewSeqRef.current += 1;
                  setRenameDialog((prev) => (prev ? { ...prev, newName: e.target.value, preview: null, busy: false, error: null } : null));
                }}
                data-testid="settings-rename-input"
              />
            </label>
            {renameDialog.error !== null && (
              <p role="alert" className="text-body-sm text-destructive" data-testid="settings-rename-error">{renameDialog.error}</p>
            )}
            {renameDialog.preview !== null && (
              <div className="space-y-2 rounded-md bg-[var(--wb-panel-2)] p-3" data-testid="settings-rename-preview-list">
                <p className="text-body-sm font-medium">
                  涉及 {renameDialog.preview.files.length} 个文件、{renameDialog.preview.totalReplacements} 处替换
                  {renameDialog.preview.skippedAutoMatches > 0 ? `，跳过同名 ${renameDialog.preview.skippedAutoMatches} 处` : ""}
                </p>
                {renameDialog.preview.dirRename &&
                  (renameDialog.preview.dirRename.fromDirRel !== renameDialog.preview.dirRename.toDirRel ||
                    renameDialog.preview.dirRename.fromFileRel !== renameDialog.preview.dirRename.toFileRel) && (
                    <div
                      className="rounded-md bg-[var(--wb-panel)] p-2 text-[12px]"
                      data-testid="settings-rename-dir-preview"
                    >
                      <div className="font-medium">
                        目录更名：{renameDialog.preview.dirRename.fromDirRel.split("/").pop() ?? renameDialog.preview.dirRename.fromDirRel}
                        {" → "}
                        {renameDialog.preview.dirRename.toDirRel.split("/").pop() ?? renameDialog.preview.dirRename.toDirRel}
                      </div>
                      <details className="mt-1 text-[11px] text-ink-muted">
                        <summary className="cursor-pointer">目录路径</summary>
                        <div>原目录：<code>{renameDialog.preview.dirRename.fromDirRel}</code></div>
                        <div>新目录：<code>{renameDialog.preview.dirRename.toDirRel}</code></div>
                        <div>原主档：<code>{renameDialog.preview.dirRename.fromFileRel}</code></div>
                        <div>新主档：<code>{renameDialog.preview.dirRename.toFileRel}</code></div>
                      </details>
                    </div>
                  )}
                <div className="max-h-52 space-y-2 overflow-y-auto">
                  {renameDialog.preview.files.map((file) => (
                    <div key={file.relPath} className="rounded-md bg-[var(--wb-panel)] p-2 text-[12px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">{friendlyDocLabel(file.relPath)}</span>
                        <span className="text-ink-muted">{file.occurrenceCount} 处</span>
                      </div>
                      <details className="mt-1 text-[11px] text-ink-muted">
                        <summary className="cursor-pointer">文件路径</summary>
                        <code>{file.relPath}</code>
                      </details>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={renameDialog.busy} onClick={() => { renamePreviewSeqRef.current += 1; setRenameDialog(null); setRenameQueue([]); }}>取消</Button>
              <Button
                type="button"
                variant="outline"
                disabled={renameDialog.busy || renameDialog.newName.trim().length === 0}
                onClick={() => void runRenamePreview(renameDialog.entityId, renameDialog.newName)}
                data-testid="settings-rename-preview-btn"
              >
                预览影响
              </Button>
              <Button
                type="button"
                disabled={renameDialog.busy || renameDialog.newName.trim().length === 0}
                onClick={() => void applySafeRename()}
                data-testid="settings-rename-apply-btn"
              >
                {renameDialog.busy ? "改名中…" : "确认改名"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {conflictDialog !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label="检测到磁盘冲突"
            onClose={() => !conflictDialog.busy && setConflictDialog(null)}
            className="m3-set-modal m3-set-modal--wide"
            testId="settings-conflict-dialog"
          >
            <h3 className="flex items-center gap-2 text-base font-semibold text-[var(--wb-warn)]">
              <AlertCircle aria-hidden size={18} />
              <span>文件已被外部修改</span>
            </h3>
            <div className="m3-set-conflict-grid">
              <div>
                <p className="mb-1 text-body-sm font-medium">当前修改</p>
                <div className="m3-set-conflict-pane" data-testid="settings-conflict-local">{conflictDialog.localText}</div>
              </div>
              <div>
                <p className="mb-1 text-body-sm font-medium">磁盘最新版</p>
                <div className="m3-set-conflict-pane" data-testid="settings-conflict-disk">{conflictDialog.details.diskSectionText}</div>
              </div>
            </div>
            <details className="text-[11px] text-ink-muted">
              <summary className="cursor-pointer">技术信息</summary>
              <div>文件：<code>{conflictDialog.details.relPath}</code></div>
            </details>
            {conflictDialog.error !== null && (
              <p role="alert" className="text-body-sm text-destructive" data-testid="settings-conflict-error">
                {conflictDialog.error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" disabled={conflictDialog.busy} onClick={() => setConflictDialog(null)}>继续编辑</Button>
              <Button
                type="button"
                variant="outline"
                disabled={conflictDialog.busy}
                onClick={async () => {
                  const entityId = conflictDialog.entityId;
                  setConflictDialog(null);
                  clearHotExitStash(stashKey);
                  await load(entityId);
                  setWriteStatus({ text: "已用磁盘最新版" });
                }}
                data-testid="settings-conflict-use-disk"
              >
                用磁盘版
              </Button>
              <Button
                type="button"
                disabled={conflictDialog.busy}
                onClick={async () => {
                  const targetEntityId = conflictDialog.entityId;
                  setConflictDialog((p) => (p ? { ...p, busy: true, error: null } : null));
                  try {
                    const outcome = await saveCurrentDirectly(new Set([targetEntityId]));
                    if (outcome === "saved" || outcome === "needs-rename" || outcome === "concurrent-edit") {
                      setConflictDialog(null);
                    } else if (outcome === "error") {
                      setConflictDialog((p) => (
                        p
                          ? { ...p, busy: false, error: "覆盖保存失败，请重试" }
                          : null
                      ));
                    }
                  } catch (error: unknown) {
                    setConflictDialog((p) => (
                      p
                        ? { ...p, busy: false, error: error instanceof Error ? error.message : String(error) }
                        : null
                    ));
                  }
                }}
                data-testid="settings-conflict-overwrite"
              >
                <Check aria-hidden size={14} />
                覆盖保存
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {writePreview !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label="确认保存"
            onClose={() => {
              if (!savingRef.current && !saving) setWritePreview(null);
            }}
            className="m3-set-modal"
            testId="settings-write-preview"
          >
            <h3 className="text-base font-semibold">确认保存</h3>
            <ul className="list-disc space-y-1 pl-5 text-body-sm">
              {writePreview.changes.map((c, idx) => <li key={idx}>{c}</li>)}
            </ul>
            {writePreview.downstream.length > 0 && (
              <p className="text-body-sm text-ink-secondary">
                同步更新下游引用 {writePreview.downstream.reduce((n, d) => n + (d.occurrence ?? 1), 0)} 处
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={saving} onClick={() => setWritePreview(null)}>取消</Button>
              <Button
                type="button"
                disabled={isReadOnly || saving}
                onClick={async () => {
                  const reqRoot = rootRef.current;
                  const ok = await executeFormalWriteTargets(writePreview);
                  if (!mountedRef.current || rootRef.current !== reqRoot) return;
                  setWritePreview(null);
                  if (ok) await load(current?.id ?? null, { ignoreStash: true });
                }}
                data-testid="settings-write-confirm"
              >
                {saving ? "保存中…" : "确认保存"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {leave !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog label="有未保存的修改" onClose={() => setLeave(null)} className="m3-set-modal" testId="settings-leave-dialog">
            <h3 className="text-base font-semibold">有未保存的修改</h3>
            <p className="text-body-sm text-ink-secondary">离开后当前修改不会写入文件。</p>
            {isReadOnly && (
              <p className="text-body-sm text-ink-secondary" role="status" data-testid="settings-leave-readonly-notice">
                只读模式：仅可查看，不可修改
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" onClick={() => setLeave(null)} data-testid="settings-leave-continue">留在此页</Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  clearHotExitStash(stashKey);
                  editSeqRef.current += 1;
                  savedEntityIdsRef.current.clear();
                  setDraft(clone(baseline));
                  const pending = leave;
                  setLeave(null);
                  if (pending.isRouter) allowLeaveRef.current = true;
                  pending.proceed();
                }}
                data-testid="settings-leave-discard"
              >
                不保存
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isReadOnly || saving}
                onClick={async () => {
                  const pending = leave;
                  const reqRoot = rootRef.current;
                  setLeave(null);
                  if (entitySource === "live") {
                    const outcome = await saveCurrentDirectly();
                    if (outcome === "saved" && rootRef.current === reqRoot) {
                      if (pending.isRouter) allowLeaveRef.current = true;
                      pending.proceed();
                    }
                    return;
                  }
                  try {
                    const preview = await prepareWritePreview();
                    if (rootRef.current !== reqRoot) return;
                    if (preview.targets.length === 0) {
                      clearHotExitStash(stashKey);
                      if (pending.isRouter) allowLeaveRef.current = true;
                      pending.proceed();
                      return;
                    }
                    const ok = await executeFormalWriteTargets(preview);
                    if (!mountedRef.current || rootRef.current !== reqRoot) return;
                    if (ok) {
                      await load(current?.id ?? null, { ignoreStash: true });
                      if (!mountedRef.current || rootRef.current !== reqRoot) return;
                      if (pending.isRouter) allowLeaveRef.current = true;
                      pending.proceed();
                    }
                  } catch (error: unknown) {
                    if (rootRef.current !== reqRoot) return;
                    setWriteStatus({ text: `保存失败：${error instanceof Error ? error.message : String(error)}` });
                  }
                }}
                data-testid="settings-leave-save"
              >
                保存离开
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {zoom !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog label={zoom.caption} onClose={() => { setZoom(null); zoomTriggerRef.current?.focus({ preventScroll: true }); }} className="m3-set-modal m3-set-modal--wide" testId="settings-zoom-dialog">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-base font-semibold"><ZoomIn aria-hidden size={16} />{zoom.caption}</h3>
              <button type="button" className="icon-btn icon-btn--sm" onClick={() => { setZoom(null); zoomTriggerRef.current?.focus({ preventScroll: true }); }} aria-label="关闭放大">
                <X aria-hidden size={16} />
              </button>
            </div>
            <div className="flex max-h-[70vh] items-center justify-center overflow-hidden rounded-md bg-[var(--wb-stage)] p-2">
              <img src={zoom.src} alt={zoom.caption} className="max-h-[66vh] max-w-full object-contain" />
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {source !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog label={`${source.title} · 原文`} onClose={() => { setSource(null); sourceTriggerRef.current?.focus({ preventScroll: true }); }} className="m3-set-modal m3-set-modal--wide" testId="settings-source-dialog">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">{source.title}</h3>
              <button type="button" className="icon-btn icon-btn--sm" onClick={() => { setSource(null); sourceTriggerRef.current?.focus({ preventScroll: true }); }} aria-label="关闭原文">
                <X aria-hidden size={16} />
              </button>
            </div>
            <pre className="max-h-[55vh] overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--wb-panel-2)] p-3 text-body-sm">{source.content}</pre>
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" onClick={() => { setSource(null); nextMode("document"); }} data-testid="settings-source-full">文档模式</Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {compareOpen && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog label="并排对照" onClose={() => setCompareOpen(false)} className="m3-set-modal m3-set-modal--wide" testId="settings-compare-dialog">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">并排对照</h3>
              <button type="button" className="icon-btn icon-btn--sm" onClick={() => setCompareOpen(false)} aria-label="关闭对照">
                <X aria-hidden size={16} />
              </button>
            </div>
            <div className="m3-set-conflict-grid">
              {compareEntries.map((entry) => (
                <div key={entry.id} className="m3-set-conflict-pane space-y-1">
                  <div className="font-semibold">{CATEGORY_META[entry.category].label} · {entry.name}</div>
                  <div className="text-ink-secondary">{entry.overview || "暂无概述"}</div>
                  {entry.fields.slice(0, 6).map((f) => (
                    <div key={f.label} className="text-[11.5px]"><strong>{splitSettingFieldLabel(f.label).shortLabel}：</strong>{f.value}</div>
                  ))}
                </div>
              ))}
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {cropTarget !== null && (
        <CropDialog
          item={cropTarget}
          projectRoot={projectRoot}
          onClose={() => setCropTarget(null)}
          onCropped={(updatedItem) => {
            const latestCrop = updatedItem.crops.at(-1);
            setLibraryItems((prev) => {
              const exists = prev.some((item) => item.id === updatedItem.id);
              return exists ? prev.map((item) => (item.id === updatedItem.id ? updatedItem : item)) : [updatedItem, ...prev];
            });
            if (latestCrop) {
              const friendlyTitle = `${displayFriendlyMediaTitle(updatedItem.fileName, "参考图")}（裁切）`;
              setRefSlots((prev) => [
                ...prev.filter((s) => !(s.referenceId === updatedItem.id && s.cropId === latestCrop.id)),
                {
                  id: `${updatedItem.id}-${latestCrop.id}`,
                  referenceId: updatedItem.id,
                  cropId: latestCrop.id,
                  path: latestCrop.relativePath,
                  sha256: latestCrop.sha256,
                  title: friendlyTitle,
                  intent: updatedItem.intent ?? "character",
                  ...(updatedItem.characterSubtype ? { characterSubtype: updatedItem.characterSubtype } : {}),
                  strength: updatedItem.strength ?? "balanced",
                  realisticFaceNotice: updatedItem.realisticFaceNotice,
                },
              ]);
              setWriteStatus({ text: `已设为参考` });
            } else {
              setWriteStatus({ text: "已刷新图库" });
            }
            setCropTarget(null);
          }}
        />
      )}
          </div>
        );
      })()}

      {createDialog !== null && (
        <div className="m3-set-modal-backdrop" role="presentation">
          <FocusTrapDialog
            label={`新建${CATEGORY_META[createDialog.category].createLabel}`}
            onClose={() => !createDialog.busy && setCreateDialog(null)}
            className="m3-set-modal"
            testId="settings-create-dialog"
          >
            <h3 className="text-base font-semibold">新建{CATEGORY_META[createDialog.category].createLabel}</h3>
            <label className="block text-body-sm">
              名称
              <input
                className="m3-set-input mt-1"
                value={createDialog.name}
                onChange={(e) => setCreateDialog((p) => (p ? { ...p, name: e.target.value } : null))}
                placeholder="名称"
                data-testid="settings-create-name"
              />
            </label>
            {createDialog.category === "character" && (
              <label className="flex items-center gap-2 text-body-sm">
                <input
                  type="checkbox"
                  checked={createDialog.isMain}
                  onChange={(e) => setCreateDialog((p) => (p ? { ...p, isMain: e.target.checked } : null))}
                />
                <span>主角色</span>
              </label>
            )}
            {createDialog.category === "scene" && (
              <label className="flex items-center gap-2 text-body-sm">
                <input
                  type="checkbox"
                  checked={createDialog.needsImage}
                  onChange={(e) => setCreateDialog((p) => (p ? { ...p, needsImage: e.target.checked } : null))}
                />
                <span>需要场景图</span>
              </label>
            )}
            <label className="block text-body-sm">
              概述
              <AutoTextarea
                label="新建设定概述"
                value={createDialog.overview}
                onChange={(v) => setCreateDialog((p) => (p ? { ...p, overview: v } : null))}
              />
            </label>
            <label className="block text-body-sm">
              基础提示词
              <AutoTextarea
                label="新建设定提示词"
                value={createDialog.basePrompt}
                onChange={(v) => setCreateDialog((p) => (p ? { ...p, basePrompt: v } : null))}
              />
            </label>
            {createDialog.error && <p role="alert" className="text-body-sm text-destructive">{createDialog.error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={createDialog.busy} onClick={() => setCreateDialog(null)}>取消</Button>
              <Button type="button" disabled={createDialog.busy} onClick={() => void handleCreateEntitySubmit()} data-testid="settings-create-submit">
                {createDialog.busy ? "新建中…" : "新建"}
              </Button>
            </div>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}
