// V6-M5 全局生成扩展挂载器（GenerationExtensionHost）：
// - 应用启动、打开/切换项目、以及监听 avw:generation-extension-changed 事件时实时拉取 /api/extensions/generation/status；
// - mounted=true 时向全局 GenerationExtensionSlot 注册紧凑醒目的动作按钮；mounted=false 时卸载（保持 100% 清爽外部模式）；
// - 点击任意插槽动作按钮后，打开全局唯一的「生成报价与确认」弹窗（GenerationDispatchModal）。
import { useCallback, useEffect, useRef, useState } from "react";
import { Film, Sparkles } from "lucide-react";

import {
  getGenerationExtensionStatus,
  type GenerationExtensionStatusView,
} from "../../lib/generation-extension-client.js";
import type { ProjectFilesChangedEvent } from "../../lib/desktop.js";
import { hasOpenModalDialog } from "../../lib/keyboard-guards.js";
import {
  eventMatchesWorkspacePaths,
  normalizeProjectRootForCompare,
  PROJECT_FILES_CHANGED_EVENT,
} from "../workspace/external-files-changed-banner.js";
import { GenerationDispatchModal } from "./generation-dispatch-modal.js";
import {
  registerUiGenerationExtension,
  type GenerationSlotActionProps,
} from "./generation-extension-slot.js";

export const GENERATION_EXTENSION_CHANGED_EVENT = "avw:generation-extension-changed";

export function notifyGenerationExtensionChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(GENERATION_EXTENSION_CHANGED_EVENT));
  }
}

function actionLabelFor(status: GenerationExtensionStatusView, modality: "image" | "video"): string {
  const provider = status.providerId;
  if (provider === "dreamina") {
    return modality === "video" ? "即梦生视频" : "即梦生图";
  }
  if (provider === "libtv") {
    return modality === "video" ? "LibTV 生视频" : "LibTV 生图";
  }
  if (provider === "mock") {
    return modality === "video" ? "模拟生视频" : "模拟生图";
  }
  return modality === "video" ? `${status.displayName} 生视频` : `${status.displayName} 生图`;
}

export function GenerationExtensionHost({ projectRoot }: { projectRoot?: string | null } = {}) {
  const [status, setStatus] = useState<GenerationExtensionStatusView | null>(null);
  const [activeRequest, setActiveRequest] = useState<GenerationSlotActionProps | null>(null);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const activeRequestRef = useRef<GenerationSlotActionProps | null>(null);
  activeRequestRef.current = activeRequest;
  const projectRootRef = useRef(projectRoot ?? null);
  projectRootRef.current = projectRoot ?? null;

  const refreshStatus = useCallback(async (): Promise<void> => {
    const seq = ++fetchSeqRef.current;
    try {
      const next = await getGenerationExtensionStatus();
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      if (next && next.mounted === true) {
        setStatus(next);
      } else {
        setStatus(null);
        setActiveRequest(null);
      }
    } catch {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      if (activeRequestRef.current !== null) return;
      setStatus(null);
      setActiveRequest(null);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      registerUiGenerationExtension(null);
    };
  }, []);

  useEffect(() => {
    setStatus(null);
    setActiveRequest(null);
    void refreshStatus();
  }, [projectRoot, refreshStatus]);

  useEffect(() => {
    const onChanged = (): void => {
      void refreshStatus();
    };
    const onProjectFilesChanged = (rawEvent: Event): void => {
      const detail = (rawEvent as CustomEvent<ProjectFilesChangedEvent | undefined>).detail;
      const currentRoot = projectRootRef.current;
      if (!detail || !currentRoot || !detail.projectRoot) return;
      if (normalizeProjectRootForCompare(detail.projectRoot) !== normalizeProjectRootForCompare(currentRoot)) {
        return;
      }
      if (
        !eventMatchesWorkspacePaths(detail, {
          exactRelPaths: [".cranefilm/dreamina-bindings.json"],
        })
      ) {
        return;
      }
      if (activeRequestRef.current !== null || hasOpenModalDialog()) return;
      void refreshStatus();
    };
    window.addEventListener(GENERATION_EXTENSION_CHANGED_EVENT, onChanged);
    window.addEventListener("avw-settings-updated", onChanged);
    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    return () => {
      window.removeEventListener(GENERATION_EXTENSION_CHANGED_EVENT, onChanged);
      window.removeEventListener("avw-settings-updated", onChanged);
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectFilesChanged);
    };
  }, [refreshStatus]);

  useEffect(() => {
    if (!status || status.mounted !== true) {
      registerUiGenerationExtension(null);
      return;
    }
    registerUiGenerationExtension({
      id: status.providerId ?? "generation-extension",
      displayName: status.displayName,
      renderAction: (actionProps) => {
        const label = actionLabelFor(status, actionProps.modality);
        return (
          <button
            type="button"
            className="gen-ext-trigger-btn"
            data-testid={`gen-ext-trigger-${actionProps.slotId}`}
            data-provider={status.providerId ?? ""}
            data-target={actionProps.targetId ?? ""}
            aria-label={actionProps.title ? `${label}：${actionProps.title}` : label}
            onClick={() => setActiveRequest(actionProps)}
          >
            {actionProps.modality === "video" ? <Film size={13} aria-hidden /> : <Sparkles size={13} aria-hidden />}
            <span>{label}</span>
          </button>
        );
      },
    });
  }, [status]);

  if (activeRequest === null || status === null || status.mounted !== true) {
    return null;
  }

  return (
    <GenerationDispatchModal
      key={`${projectRoot ?? ""}::${status.providerId ?? "none"}`}
      request={activeRequest}
      status={status}
      onClose={() => setActiveRequest(null)}
      onStatusRefresh={() => void refreshStatus()}
    />
  );
}
