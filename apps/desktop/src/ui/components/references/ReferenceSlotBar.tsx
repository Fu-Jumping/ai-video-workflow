// 参考图槽位排序条（支持拖拽与左右按钮重排，同步重映射提示词 {{Image N}}/{{Mixed N}} 占位符、意图标签与写实人脸轻提醒）。
import { useState } from "react";
import { ArrowLeft, ArrowRight, Crop, GripVertical, Lock, X } from "lucide-react";
import { mediaFileUrl } from "../../lib/media-files.js";
import { UserText } from "../user-text.js";
import type {
  CharacterReferenceSubtype,
  ReferenceAdherenceStrength,
  ReferenceIntentTag,
} from "../../lib/references-client.js";

export interface AttachedReferenceSlot {
  id: string;
  referenceId?: string;
  cropId?: string;
  path: string;
  sha256: string;
  title: string;
  intent: ReferenceIntentTag;
  characterSubtype?: CharacterReferenceSubtype;
  strength: ReferenceAdherenceStrength;
  realisticFaceNotice?: boolean;
}

const INTENT_OPTIONS: ReadonlyArray<{ value: ReferenceIntentTag; label: string }> = [
  { value: "character", label: "人物" },
  { value: "outfit", label: "服装" },
  { value: "scene_mood", label: "场景" },
  { value: "object_shape", label: "道具" },
  { value: "composition", label: "构图" },
  { value: "color_style", label: "色调" },
];

const STRENGTH_OPTIONS: ReadonlyArray<{ value: ReferenceAdherenceStrength; label: string }> = [
  { value: "light", label: "轻度" },
  { value: "balanced", label: "均衡" },
  { value: "strict", label: "严格" },
];

/** 槽位顺序调换后同步改写提示词里的 {{Image N}} 与 {{Mixed N}} 序号，绝不让编号与图文错位。 */
export function remapPromptPlaceholders(
  prompt: string,
  slotCount: number,
  oldIndex: number,
  newIndex: number,
  indexOffset = 0,
): string {
  if (oldIndex === newIndex || oldIndex < 0 || newIndex < 0 || oldIndex >= slotCount || newIndex >= slotCount) {
    return prompt;
  }
  const order = Array.from({ length: slotCount }, (_, idx) => idx);
  const [moved] = order.splice(oldIndex, 1);
  if (moved === undefined) return prompt;
  order.splice(newIndex, 0, moved);

  const oldSlotToNewSlot = new Map<number, number>();
  order.forEach((origIdx, nextIdx) => {
    oldSlotToNewSlot.set(origIdx + 1 + indexOffset, nextIdx + 1 + indexOffset);
  });

  return prompt.replace(/\{\{\s*(Image|Mixed)\s+(\d+)\s*\}\}/gu, (full, kind: string, numStr: string) => {
    const oldSlot = Number.parseInt(numStr, 10);
    const nextSlot = oldSlotToNewSlot.get(oldSlot);
    return nextSlot === undefined ? full : `{{${kind} ${nextSlot}}}`;
  });
}

/** 移除某个槽位后同步收紧并重排提示词占位符序号，并清理残余括号与顿号。 */
export function reindexPromptAfterRemoval(prompt: string, removedIndex: number, indexOffset = 0): string {
  const removedSlot = removedIndex + 1 + indexOffset;
  return prompt
    .replace(
      /\{\{\s*(Image|Mixed)\s+(\d+)\s*\}\}(?:\s*[（(](?:(?!\{\{|\}\})[^）)])*[）)])?/gu,
      (full, kind: string, numStr: string) => {
        const slot = Number.parseInt(numStr, 10);
        if (!Number.isFinite(slot)) return full;
        if (slot === removedSlot) return "";
        if (slot > removedSlot) {
          return full.replace(/\{\{\s*(?:Image|Mixed)\s+\d+\s*\}\}/u, `{{${kind} ${slot - 1}}}`);
        }
        return full;
      },
    )
    .replace(/、(?:\s*、)+/gu, "、")
    .replace(/,(?:\s*,)+/gu, ",")
    .replace(/((?:参考|对应|：|:)\s*)[、,]+[\s、,]*/gu, "$1")
    .replace(/(^|\n)[ 、,]+(?=\{\{)/gu, "$1")
    .replace(/(Reference)[,\s]+(?=\{\{)/gu, "$1 ")
    .replace(/[ 、,]+(?=[。.\n]|$)/gu, "")
    .trim();
}

export function ReferenceSlotBar({
  slots,
  projectRoot,
  onChangeSlots,
  onPromptRemap,
  indexOffset = 0,
  frames2VideoLock = false,
  placeholderKind = "Image",
  aspectRatio,
  onCropSlot,
  cropBtnTestIdPrefix,
  readOnly = false,
  disabled = false,
}: {
  slots: AttachedReferenceSlot[];
  projectRoot?: string | null;
  onChangeSlots: (next: AttachedReferenceSlot[]) => void;
  onPromptRemap?: (transform: (currentPrompt: string) => string) => void;
  indexOffset?: number;
  frames2VideoLock?: boolean;
  placeholderKind?: "Image" | "Mixed";
  aspectRatio?: string;
  onCropSlot?: (slot: AttachedReferenceSlot, index: number) => void;
  cropBtnTestIdPrefix?: string;
  readOnly?: boolean;
  disabled?: boolean;
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const isLocked = Boolean(readOnly || disabled);

  const moveSlot = (from: number, to: number): void => {
    if (isLocked) return;
    if (to < 0 || to >= slots.length || from === to) return;
    const next = slots.slice();
    const [moved] = next.splice(from, 1);
    if (moved === undefined) return;
    next.splice(to, 0, moved);
    onChangeSlots(next);
    onPromptRemap?.((curr) => remapPromptPlaceholders(curr, slots.length, from, to, indexOffset));
  };

  const removeSlot = (index: number): void => {
    if (isLocked) return;
    const next = slots.filter((_, idx) => idx !== index);
    onChangeSlots(next);
    onPromptRemap?.((curr) => reindexPromptAfterRemoval(curr, index, indexOffset));
  };

  const patchSlot = (index: number, patch: Partial<AttachedReferenceSlot>): void => {
    if (isLocked) return;
    const next = slots.map((item, idx) => {
      if (idx !== index) return item;
      const merged = { ...item, ...patch };
      if (merged.intent !== "character") delete merged.characterSubtype;
      return merged;
    });
    onChangeSlots(next);
  };

  if (slots.length === 0) {
    return (
      <div
        className="py-1 text-xs text-[var(--wb-ink-3)]"
        data-testid="reference-slot-empty"
      >
        暂无参考图
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="reference-slot-bar">
      {frames2VideoLock ? (
        <div
          className="rounded border border-[var(--wb-warn-border,var(--wb-warning-border))] bg-[var(--wb-warn-bg,var(--wb-warning-bg))] px-2.5 py-1.5 text-[11px] text-[var(--wb-warn,var(--wb-warning))]"
          data-testid="frames2video-lock-hint"
        >
          {`#1 首帧、#2 尾帧，建议保持 ${aspectRatio || "当前"} 比例`}
        </div>
      ) : null}
      {(() => {
        const seenKeys = new Map<string, number>();
        return slots.map((slot, index) => {
          const baseKey = slot.cropId ? `${slot.id}:${slot.cropId}` : `${slot.id}:${slot.path}`;
          const dupCount = seenKeys.get(baseKey) ?? 0;
          seenKeys.set(baseKey, dupCount + 1);
          const slotKey = dupCount === 0 ? baseKey : `${baseKey}#${dupCount}`;
          const previewSrc = mediaFileUrl(slot.path, projectRoot);
          const lockRole =
            frames2VideoLock && index === 0
              ? "#1 首帧"
              : frames2VideoLock && index === 1
                ? "#2 尾帧"
                : null;
          return (
            <div
              key={slotKey}
              draggable={!isLocked}
              onDragStart={() => {
                if (!isLocked) setDragIndex(index);
              }}
              onDragEnd={() => setDragIndex(null)}
              onDragOver={(e) => {
                if (!isLocked && dragIndex !== null) e.preventDefault();
              }}
              onDrop={(e) => {
                if (!isLocked && dragIndex !== null) {
                  e.preventDefault();
                  if (dragIndex !== index) {
                    moveSlot(dragIndex, index);
                  }
                }
                setDragIndex(null);
              }}
              data-testid={`reference-slot-${index + 1}`}
              className="flex min-w-0 flex-col gap-2 rounded-md border border-[var(--wb-hairline)] bg-[var(--wb-panel-2)] p-2.5 text-xs text-[var(--wb-ink)]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-3)] px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                  <GripVertical className="h-3 w-3 text-[var(--wb-ink-3)]" aria-hidden />
                  {`{{${placeholderKind} ${index + 1 + indexOffset}}}`}
                </span>
                {lockRole !== null ? (
                  <span
                    className="inline-flex items-center gap-1 rounded border border-[var(--wb-accent)]/40 bg-[var(--wb-accent-wash)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--wb-accent)]"
                    data-testid={index === 0 ? "ref-role-first-frame" : "ref-role-last-frame"}
                  >
                    <Lock className="h-3 w-3" aria-hidden />
                    {lockRole}
                  </span>
                ) : null}
                {previewSrc ? (
                  <img
                    src={previewSrc}
                    alt={slot.title}
                    draggable={false}
                    className="h-9 w-9 shrink-0 rounded object-cover"
                  />
                ) : null}
                <UserText as="span" className="min-w-0 flex-1 truncate font-medium text-[var(--wb-ink)]">{slot.title}</UserText>
                <div className="flex flex-wrap justify-end gap-1">
                  {onCropSlot && (slot.referenceId || slot.id) ? (
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => onCropSlot(slot, index)}
                      data-testid={cropBtnTestIdPrefix ? `${cropBtnTestIdPrefix}${slot.id}` : `crop-slot-${index + 1}`}
                      aria-label={`裁切第${index + 1}张`}
                      className="btn btn-sm btn-soft"
                    >
                      <Crop className="h-3 w-3" aria-hidden />
                      <span>裁切</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={isLocked || index === 0}
                    onClick={() => moveSlot(index, index - 1)}
                    aria-label={`前移第${index + 1}张`}
                    className="btn btn-sm btn-soft"
                  >
                    <ArrowLeft className="h-3 w-3" aria-hidden />
                    <span>左移</span>
                  </button>
                  <button
                    type="button"
                    disabled={isLocked || index === slots.length - 1}
                    onClick={() => moveSlot(index, index + 1)}
                    aria-label={`后移第${index + 1}张`}
                    className="btn btn-sm btn-soft"
                  >
                    <ArrowRight className="h-3 w-3" aria-hidden />
                    <span>右移</span>
                  </button>
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => removeSlot(index)}
                    aria-label={`移除第${index + 1}张`}
                    className="btn btn-sm btn-soft"
                  >
                    <X className="h-3 w-3" aria-hidden />
                    <span>移除</span>
                  </button>
                </div>
              </div>

              <div className="grid min-w-0 gap-2 [grid-template-columns:repeat(auto-fit,minmax(88px,1fr))]">
                <label className="flex min-w-0 flex-col gap-1 text-[11px] text-[var(--wb-ink-2)]">
                  <span>意图</span>
                  <select
                    value={slot.intent}
                    disabled={isLocked}
                    onChange={(e) => patchSlot(index, { intent: e.target.value as ReferenceIntentTag })}
                    className="field-select min-w-0 text-xs"
                  >
                    {INTENT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>

                {slot.intent === "character" ? (
                  <label className="flex min-w-0 flex-col gap-1 text-[11px] text-[var(--wb-ink-2)]">
                    <span>范围</span>
                    <select
                      value={slot.characterSubtype ?? "full_outfit"}
                      disabled={isLocked}
                      onChange={(e) => patchSlot(index, { characterSubtype: e.target.value as CharacterReferenceSubtype })}
                      className="field-select min-w-0 text-xs"
                    >
                      <option value="face_only">仅五官</option>
                      <option value="full_outfit">全身穿搭</option>
                    </select>
                  </label>
                ) : null}

                <label className="flex min-w-0 flex-col gap-1 text-[11px] text-[var(--wb-ink-2)]">
                  <span>强度</span>
                  <select
                    value={slot.strength}
                    disabled={isLocked}
                    onChange={(e) => patchSlot(index, { strength: e.target.value as ReferenceAdherenceStrength })}
                    className="field-select min-w-0 text-xs"
                  >
                    {STRENGTH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>
              </div>

              {slot.realisticFaceNotice ? (
                <div
                  className="rounded border border-[var(--wb-warning-border)] bg-[var(--wb-warning-bg)] px-2 py-1 text-[11px] text-[var(--wb-warning)]"
                  data-testid="realistic-face-notice"
                >
                  写实人脸可能受平台限制，建议选轻度或风格化图
                </div>
              ) : null}
            </div>
          );
        });
      })()}
    </div>
  );
}
