import { useEffect, useState, type ReactNode } from "react";
import type {
  GenerationDispatchView,
  GenerationExtensionReferenceInput,
} from "../../lib/generation-extension-client.js";
import type { GenerateCategory } from "../../lib/types.js";

export type GenerationSlotId =
  | "step2-setting"
  | "step4-keyframe"
  | "step5-video"
  | "library-freeform"
  | "darkroom-batch";

export interface GenerationSlotActionProps {
  slotId: GenerationSlotId;
  modality: "image" | "video";
  targetId?: string;
  prompt?: string;
  modelKey?: string;
  category?: GenerateCategory;
  purpose?: string;
  aspect?: string;
  duration?: string | number;
  title?: string;
  modeType?: string;
  targetOutputDir?: string;
  references?: readonly GenerationExtensionReferenceInput[];
  keyframeGate?: {
    passed: boolean;
    total: number;
    accepted: number;
    unreviewedKeyframeIds: string[];
    message?: string;
  };
  onDispatched?: (receipt: GenerationDispatchView) => void;
}

export interface UiGenerationExtension {
  readonly id: string;
  readonly displayName: string;
  renderAction?(props: GenerationSlotActionProps): ReactNode;
}

let currentUiGenerationExtension: UiGenerationExtension | null = null;
const listeners = new Set<() => void>();

export function registerUiGenerationExtension(ext: UiGenerationExtension | null): void {
  currentUiGenerationExtension = ext;
  for (const listener of listeners) {
    listener();
  }
}

export function useUiGenerationExtension(): UiGenerationExtension | null {
  const [extension, setExtension] = useState<UiGenerationExtension | null>(() => currentUiGenerationExtension);

  useEffect(() => {
    setExtension(currentUiGenerationExtension);
    const onUpdate = (): void => {
      setExtension(currentUiGenerationExtension);
    };
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);

  return extension;
}

export function GenerationExtensionSlot(
  props: GenerationSlotActionProps & {
    fallback?: ReactNode;
  },
): ReactNode {
  const extension = useUiGenerationExtension();
  if (!extension || !extension.renderAction) {
    return props.fallback ?? null;
  }
  const actionProps: GenerationSlotActionProps = {
    slotId: props.slotId,
    modality: props.modality,
    ...(props.targetId !== undefined ? { targetId: props.targetId } : {}),
    ...(props.prompt !== undefined ? { prompt: props.prompt } : {}),
    ...(props.modelKey !== undefined ? { modelKey: props.modelKey } : {}),
    ...(props.category !== undefined ? { category: props.category } : {}),
    ...(props.purpose !== undefined ? { purpose: props.purpose } : {}),
    ...(props.aspect !== undefined ? { aspect: props.aspect } : {}),
    ...(props.duration !== undefined ? { duration: props.duration } : {}),
    ...(props.title !== undefined ? { title: props.title } : {}),
    ...(props.modeType !== undefined ? { modeType: props.modeType } : {}),
    ...(props.targetOutputDir !== undefined ? { targetOutputDir: props.targetOutputDir } : {}),
    ...(props.references !== undefined ? { references: props.references } : {}),
    ...(props.keyframeGate !== undefined ? { keyframeGate: props.keyframeGate } : {}),
    ...(props.onDispatched !== undefined ? { onDispatched: props.onDispatched } : {}),
  };
  const rendered = extension.renderAction(actionProps);
  return rendered ?? props.fallback ?? null;
}
