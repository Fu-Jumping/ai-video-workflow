// V6-M5 统一「生成报价与确认」弹窗：
// - 基于 FocusTrapDialog，支持即梦（Dreamina）、LibTV、本地模拟（Mock）三大扩展；
// - 强制先报价再确认闸门（quote 严格 0 扣费），确认时必须携带 authorized=true、approvedCreditCeiling 与 draftNodeId；
// - 即梦未登录时支持弹窗内一键浏览器授权并自动重算报价，不丢失已填提示词与参数；
// - 派发成功后展示任务编号与「前往暗房选片查看」快捷跳转。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Film,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";

import { FocusTrapDialog } from "../focus-trap-dialog.js";
import { ExternalLinkConfirmDialog } from "../ui/external-link-confirm-dialog.js";
import { ApiError } from "../../lib/api-client.js";
import {
  cancelDreaminaAuth,
  dispatchGenerationExtension,
  listGenerationExtensionModels,
  quoteGenerationExtension,
  startDreaminaAuth,
  waitDreaminaAuth,
  type DreaminaAuthStartView,
  type GenerationDispatchInput,
  type GenerationDispatchView,
  type GenerationExtensionModelItem,
  type GenerationExtensionReferenceInput,
  type GenerationExtensionStatusView,
  type GenerationQuoteInput,
  type GenerationQuoteView,
} from "../../lib/generation-extension-client.js";
import { navigate } from "../../lib/router.js";
import { useWriteMode } from "../../lib/shell-status.js";
import type { GenerateCategory } from "../../lib/types.js";
import type { GenerationSlotActionProps } from "./generation-extension-slot.js";

const ASPECT_OPTIONS: readonly string[] = ["16:9", "9:16", "1:1", "3:4", "4:3", "21:9"];
const IMAGE_RESOLUTIONS: readonly string[] = ["2K", "1K"];
const VIDEO_RESOLUTIONS: readonly string[] = ["720P", "1080P"];
const BASE_VIDEO_DURATIONS: readonly number[] = [5, 6, 8, 10, 12, 15, 20, 25, 30];

const DREAMINA_IMAGE_MODE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "t2i", label: "文生图" },
  { value: "i2i", label: "图生图" },
];

const LIBTV_IMAGE_MODE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "text2image", label: "文生图" },
  { value: "image2image", label: "图生图" },
];

const DREAMINA_VIDEO_MODE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "t2v", label: "文生视频" },
  { value: "first_last_frame", label: "首尾帧" },
  { value: "m2v", label: "全能参考" },
];

const LIBTV_VIDEO_MODE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "text2video", label: "文生视频" },
  { value: "image2video", label: "图生视频" },
  { value: "frames2video", label: "首尾帧" },
  { value: "mixed2video", label: "全能参考" },
];

const MODE_LABELS: Readonly<Record<string, string>> = {
  t2i: "文生图",
  i2i: "图生图",
  text2image: "文生图",
  image2image: "图生图",
  t2v: "文生视频",
  first_last_frame: "首尾帧",
  m2v: "全能参考",
  text2video: "文生视频",
  image2video: "图生视频",
  frames2video: "首尾帧",
  mixed2video: "全能参考",
};

const DREAMINA_TO_LIBTV_MODE: Readonly<Record<string, string>> = {
  t2i: "text2image",
  i2i: "image2image",
  t2v: "text2video",
  first_last_frame: "frames2video",
  m2v: "mixed2video",
};

const LIBTV_TO_DREAMINA_MODE: Readonly<Record<string, string>> = {
  text2image: "t2i",
  image2image: "i2i",
  text2video: "t2v",
  frames2video: "first_last_frame",
  image2video: "first_last_frame",
  mixed2video: "m2v",
};

function sanitizeReferences(
  raw: readonly GenerationExtensionReferenceInput[] | undefined,
): GenerationExtensionReferenceInput[] {
  if (!raw || raw.length === 0) return [];
  const cleaned: GenerationExtensionReferenceInput[] = [];
  for (const ref of raw) {
    const trimmedPath = ref.path?.trim();
    if (!trimmedPath) continue;
    cleaned.push({
      path: trimmedPath,
      ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
      ...(ref.version ? { version: ref.version } : {}),
      ...(ref.label ? { label: ref.label } : {}),
      ...(ref.intent ? { intent: ref.intent } : {}),
      ...(ref.strength ? { strength: ref.strength } : {}),
      ...(ref.referenceId ? { referenceId: ref.referenceId } : {}),
      ...(ref.cropId ? { cropId: ref.cropId } : {}),
    });
  }
  return cleaned;
}

function normalizeInitialMode(
  modality: "image" | "video",
  rawMode: string | undefined,
  refCount: number,
  providerId: string | null | undefined,
): string {
  const lower = rawMode?.trim().toLowerCase() ?? "";
  const isLibTv = providerId === "libtv";
  if (modality === "image") {
    if (lower === "i2i" || lower === "image2image" || lower === "multi_image" || lower === "image_edit") {
      return isLibTv ? "image2image" : "i2i";
    }
    if (lower === "t2i" || lower === "text2image") {
      return isLibTv ? "text2image" : "t2i";
    }
    if (isLibTv) return refCount > 0 ? "image2image" : "text2image";
    return refCount > 0 ? "i2i" : "t2i";
  }
  if (lower === "t2v" || lower === "text2video") {
    return isLibTv ? "text2video" : "t2v";
  }
  if (lower === "image2video") {
    return isLibTv ? "image2video" : "first_last_frame";
  }
  if (lower === "first_last_frame" || lower === "frames2video" || lower === "first_last") {
    return isLibTv ? "frames2video" : "first_last_frame";
  }
  if (lower === "m2v" || lower === "mixed2video" || lower === "multi_modal" || lower === "multimodal" || lower === "omni_reference" || lower === "reference2video") {
    return isLibTv ? "mixed2video" : "m2v";
  }
  if (refCount === 0) return isLibTv ? "text2video" : "t2v";
  if (isLibTv) {
    if (refCount === 1) return "image2video";
    return refCount <= 2 ? "frames2video" : "mixed2video";
  }
  return refCount <= 2 ? "first_last_frame" : "m2v";
}

function resolveModeForModel(
  currentMode: string,
  modelModes: readonly string[] | undefined,
  providerId: string | null | undefined,
): string {
  const allowed = (modelModes ?? []).map((mode) => mode.trim()).filter(Boolean);
  if (allowed.length === 0) return currentMode;
  if (allowed.includes(currentMode)) return currentMode;

  const preferredMap = providerId === "libtv" ? DREAMINA_TO_LIBTV_MODE : LIBTV_TO_DREAMINA_MODE;
  const fallbackMap = providerId === "libtv" ? LIBTV_TO_DREAMINA_MODE : DREAMINA_TO_LIBTV_MODE;
  const mapped = preferredMap[currentMode] ?? fallbackMap[currentMode];
  if (mapped && allowed.includes(mapped)) return mapped;

  if (
    (currentMode === "first_last_frame" || currentMode === "frames2video")
    && allowed.includes("image2video")
  ) {
    return "image2video";
  }
  if (currentMode === "image2video" && allowed.includes("frames2video")) {
    return "frames2video";
  }
  return allowed[0]!;
}

function normalizeInitialAspect(raw: string | undefined): string {
  const candidate = raw?.trim() ?? "";
  if (!candidate || candidate.toLowerCase() === "auto") return "16:9";
  return candidate;
}

function normalizeInitialDuration(raw: string | number | undefined): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(30, Math.max(5, Math.round(raw)));
  }
  if (typeof raw === "string") {
    const parsed = Number.parseFloat(raw.trim());
    if (Number.isFinite(parsed)) {
      return Math.min(30, Math.max(5, Math.round(parsed)));
    }
  }
  return 5;
}

function isDreaminaAuthIssue(code: string | undefined, message: string | undefined): boolean {
  const combined = `${code ?? ""} ${message ?? ""}`;
  return /auth|login|unauth|登录|授权/iu.test(combined);
}

export interface GenerationDispatchModalProps {
  request: GenerationSlotActionProps;
  status: GenerationExtensionStatusView;
  onClose: () => void;
  onStatusRefresh?: () => void;
}

export function GenerationDispatchModal({
  request,
  status,
  onClose,
  onStatusRefresh,
}: GenerationDispatchModalProps) {
  const references = useMemo(() => sanitizeReferences(request.references), [request.references]);
  const resolvedCategory: GenerateCategory = request.category ?? (request.modality === "video" ? "video" : "keyframe");
  const resolvedTargetOutputDir =
    request.targetOutputDir?.trim()
    || (request.slotId === "library-freeform" ? "assets/library/drafts" : undefined);
  const isFreeformLibrarySlot =
    request.slotId === "library-freeform" || resolvedTargetOutputDir === "assets/library/drafts";
  const requiresKeyframeSkipConfirm =
    request.modality === "video"
    && !isFreeformLibrarySlot
    && request.keyframeGate !== undefined
    && !request.keyframeGate.passed;
  const resolvedObjectId = request.targetId?.trim() || (isFreeformLibrarySlot ? "自由创作草稿" : "custom-target");
  const resolvedPurpose =
    request.purpose?.trim()
    || (request.modality === "video"
      ? "视频"
      : isFreeformLibrarySlot
        ? "自由创作"
        : resolvedCategory === "keyframe"
          ? "keyframe-01"
          : "foundation");
  const displayTarget = request.title?.trim() || resolvedObjectId;
  const isDreaminaProvider = status.providerId === "dreamina";
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";

  const [models, setModels] = useState<GenerationExtensionModelItem[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsReloadSeq, setModelsReloadSeq] = useState(0);
  const [modelKey, setModelKey] = useState<string>(request.modelKey?.trim() ?? "");
  const [modeType, setModeType] = useState<string>(() =>
    normalizeInitialMode(request.modality, request.modeType, references.length, status.providerId),
  );
  const [aspect, setAspect] = useState<string>(() => normalizeInitialAspect(request.aspect));
  const [resolution, setResolution] = useState<string>(() =>
    request.modality === "video" ? "720P" : "2K",
  );
  const [duration, setDuration] = useState<number>(() => normalizeInitialDuration(request.duration));
  const [prompt, setPrompt] = useState<string>(request.prompt ?? "");

  const [quote, setQuote] = useState<GenerationQuoteView | null>(null);
  const [quotedPayloadKey, setQuotedPayloadKey] = useState<string | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  const [authBusy, setAuthBusy] = useState(false);
  const [authChallenge, setAuthChallenge] = useState<DreaminaAuthStartView | null>(null);
  const [authMessage, setAuthMessage] = useState<string | null>(null);

  const [dispatching, setDispatching] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [dispatchReceipt, setDispatchReceipt] = useState<GenerationDispatchView | null>(null);
  const [skipKeyframeGateConfirmed, setSkipKeyframeGateConfirmed] = useState(false);

  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);
  const externalReturnFocusRef = useRef<HTMLElement | null>(null);

  const mountedRef = useRef(true);
  const referencesCountRef = useRef(references.length);
  referencesCountRef.current = references.length;
  const quoteSeqRef = useRef(0);
  const authWaitSeqRef = useRef(0);
  const activeDeviceCodeRef = useRef<string | null>(null);
  const lastQuotedPromptRef = useRef<string | null>(null);
  const prevPromptRef = useRef<string>(prompt.trim());
  const hasQuotedOnceRef = useRef(false);
  const dispatchingRef = useRef(false);
  const authBusyRef = useRef(false);

  const requestOpenExternal = useCallback((url: string | null | undefined, triggerEl?: HTMLElement | null): void => {
    if (!url) return;
    externalReturnFocusRef.current = triggerEl ?? null;
    setPendingExternalUrl(url);
  }, []);

  useEffect(() => {
    if (pendingExternalUrl === null) {
      externalReturnFocusRef.current = null;
    }
  }, [pendingExternalUrl]);

  const cancelInlineDreaminaAuth = useCallback(async (clearUi: boolean): Promise<void> => {
    authWaitSeqRef.current += 1;
    authBusyRef.current = false;
    const deviceCode = activeDeviceCodeRef.current;
    activeDeviceCodeRef.current = null;
    if (deviceCode) {
      await cancelDreaminaAuth({ deviceCode }).catch(() => undefined);
    }
    if (clearUi && mountedRef.current) {
      setAuthBusy(false);
      setAuthChallenge(null);
      setAuthMessage("已取消等待即梦授权。");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      authBusyRef.current = false;
      const pendingDeviceCode = activeDeviceCodeRef.current;
      activeDeviceCodeRef.current = null;
      if (pendingDeviceCode) {
        void cancelDreaminaAuth({ deviceCode: pendingDeviceCode }).catch(() => undefined);
      }
    };
  }, []);

  // 拉取当前平台对应模态的模型清单；平台热切换时清空旧状态，避免残留旧平台模型、枚举与报价
  useEffect(() => {
    let cancelled = false;
    quoteSeqRef.current += 1;
    hasQuotedOnceRef.current = false;
    lastQuotedPromptRef.current = null;
    prevPromptRef.current = (request.prompt ?? "").trim();
    const initialPlatformMode = normalizeInitialMode(
      request.modality,
      request.modeType,
      referencesCountRef.current,
      status.providerId,
    );
    setModels([]);
    setModelsError(null);
    setModelKey(request.modelKey?.trim() ?? "");
    setModeType(initialPlatformMode);
    setQuote(null);
    setQuotedPayloadKey(null);
    setQuoteError(null);
    setDispatchError(null);
    setDispatchReceipt(null);
    setModelsLoading(true);
    listGenerationExtensionModels(request.modality)
      .then((res) => {
        if (cancelled || !mountedRef.current) return;
        const items = Array.isArray(res.items) ? res.items : [];
        setModels(items);
        setModelsError(null);
        if (items.length > 0) {
          const requestedKey = request.modelKey?.trim() ?? "";
          const chosenModel =
            (requestedKey ? items.find((item) => item.key === requestedKey) : undefined) ?? items[0]!;
          setModelKey((prev) => {
            if (prev && items.some((item) => item.key === prev)) return prev;
            return chosenModel.key;
          });
          if (Array.isArray(chosenModel.modes) && chosenModel.modes.length > 0) {
            setModeType((prev) => resolveModeForModel(prev, chosenModel.modes, status.providerId));
          }
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled && mountedRef.current) {
          setModels([]);
          setModelsError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [modelsReloadSeq, request.modality, request.modeType, request.modelKey, status.providerId]);

  const activeModel = useMemo(
    () => models.find((item) => item.key === modelKey) ?? null,
    [models, modelKey],
  );

  // 模型或平台变化时，确保当前 modeType 始终落在 activeModel.modes 合法枚举内
  useEffect(() => {
    if (!activeModel || !Array.isArray(activeModel.modes) || activeModel.modes.length === 0) return;
    const nextMode = resolveModeForModel(modeType, activeModel.modes, status.providerId);
    if (nextMode !== modeType) {
      setModeType(nextMode);
    }
  }, [activeModel, modeType, status.providerId]);

  const aspectChoices = useMemo(() => {
    const merged = new Set<string>(ASPECT_OPTIONS);
    if (activeModel?.ratios) {
      for (const r of activeModel.ratios) {
        const cleaned = r.trim();
        if (cleaned && cleaned.toLowerCase() !== "auto") merged.add(cleaned);
      }
    }
    const cleanedAspect = aspect.trim();
    if (cleanedAspect && cleanedAspect.toLowerCase() !== "auto") merged.add(cleanedAspect);
    return [...merged];
  }, [activeModel, aspect]);

  const resolutionChoices = useMemo(() => {
    const base = request.modality === "video" ? VIDEO_RESOLUTIONS : IMAGE_RESOLUTIONS;
    const merged = new Set<string>(base);
    if (activeModel?.resolutions) {
      for (const r of activeModel.resolutions) {
        if (r.trim()) merged.add(r.trim());
      }
    }
    if (resolution.trim()) merged.add(resolution.trim());
    return [...merged];
  }, [activeModel, request.modality, resolution]);

  const durationChoices = useMemo(() => {
    const merged = new Set<number>(BASE_VIDEO_DURATIONS);
    if (activeModel?.durations) {
      for (const sec of activeModel.durations) {
        if (Number.isFinite(sec) && sec >= 5 && sec <= 30) merged.add(Math.round(sec));
      }
    }
    merged.add(Math.min(30, Math.max(5, duration)));
    return [...merged].sort((a, b) => a - b);
  }, [activeModel, duration]);

  const modeChoices = useMemo(() => {
    const modelModes = (Array.isArray(activeModel?.modes) ? activeModel.modes : [])
      .filter((raw): raw is string => typeof raw === "string")
      .map((raw) => raw.trim())
      .filter(Boolean);
    const map = new Map<string, string>();
    if (modelModes.length > 0) {
      for (const mode of modelModes) {
        if (!map.has(mode)) {
          map.set(mode, MODE_LABELS[mode] ?? mode);
        }
      }
    } else {
      const defaults =
        status.providerId === "libtv"
          ? (request.modality === "video" ? LIBTV_VIDEO_MODE_OPTIONS : LIBTV_IMAGE_MODE_OPTIONS)
          : (request.modality === "video" ? DREAMINA_VIDEO_MODE_OPTIONS : DREAMINA_IMAGE_MODE_OPTIONS);
      for (const item of defaults) {
        map.set(item.value, item.label);
      }
    }
    if (modeType && !map.has(modeType)) {
      map.set(modeType, MODE_LABELS[modeType] ?? modeType);
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [activeModel, modeType, request.modality, status.providerId]);

  const buildQuotePayload = useCallback((): GenerationQuoteInput => {
    return {
      modality: request.modality,
      category: resolvedCategory,
      objectId: resolvedObjectId,
      purpose: resolvedPurpose,
      prompt: prompt.trim(),
      ...(request.title?.trim() ? { title: request.title.trim() } : {}),
      ...(modelKey.trim() ? { modelKey: modelKey.trim() } : {}),
      ...(modeType.trim() ? { modeType: modeType.trim() } : {}),
      ...(aspect.trim() ? { aspect: aspect.trim() } : {}),
      ...(resolution.trim() ? { resolution: resolution.trim() } : {}),
      ...(request.modality === "video" ? { duration: String(duration) } : {}),
      ...(status.canvasId && status.providerId !== "mock" ? { canvasId: status.canvasId } : {}),
      ...(resolvedTargetOutputDir ? { targetOutputDir: resolvedTargetOutputDir } : {}),
      ...(references.length > 0 ? { references } : {}),
    };
  }, [
    aspect,
    duration,
    modeType,
    modelKey,
    prompt,
    references,
    request.modality,
    request.title,
    resolvedCategory,
    resolvedObjectId,
    resolvedPurpose,
    resolvedTargetOutputDir,
    resolution,
    status.canvasId,
    status.providerId,
  ]);

  const currentPayloadKey = useMemo(() => JSON.stringify(buildQuotePayload()), [buildQuotePayload]);
  const unreviewedKeyframeKey = request.keyframeGate?.unreviewedKeyframeIds?.join(",") ?? "";

  useEffect(() => {
    setSkipKeyframeGateConfirmed(false);
  }, [
    currentPayloadKey,
    request.keyframeGate?.passed,
    request.modality,
    request.slotId,
    request.targetId,
    unreviewedKeyframeKey,
  ]);

  const runQuote = useCallback(async (): Promise<void> => {
    if (isReadOnly) {
      quoteSeqRef.current += 1;
      hasQuotedOnceRef.current = false;
      lastQuotedPromptRef.current = null;
      setQuote(null);
      setQuotedPayloadKey(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length === 0) {
      quoteSeqRef.current += 1;
      hasQuotedOnceRef.current = false;
      lastQuotedPromptRef.current = null;
      setQuote(null);
      setQuotedPayloadKey(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    const seq = ++quoteSeqRef.current;
    const payload = buildQuotePayload();
    const payloadKey = JSON.stringify(payload);
    lastQuotedPromptRef.current = trimmedPrompt;
    setQuoteLoading(true);
    setQuoteError(null);
    setDispatchError(null);
    try {
      const result = await quoteGenerationExtension(payload);
      if (!mountedRef.current || seq !== quoteSeqRef.current) return;
      setQuote(result);
      setQuotedPayloadKey(result.supported ? payloadKey : null);
      if (result.supported) {
        hasQuotedOnceRef.current = true;
      } else {
        hasQuotedOnceRef.current = false;
        setQuoteError(result.message || "当前参数未能取得有效报价。");
      }
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== quoteSeqRef.current) return;
      hasQuotedOnceRef.current = false;
      setQuote(null);
      setQuotedPayloadKey(null);
      setQuoteError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && seq === quoteSeqRef.current) {
        setQuoteLoading(false);
      }
    }
  }, [buildQuotePayload, isDreaminaProvider, isReadOnly, prompt]);

  // 等模型列表加载完成后再发起首次自动报价，避免重复初始报价；
  // 独立于首次报价成功状态对所有提示词编辑做 250ms 防抖（杜绝首次或失败后逐字刷报价）；
  // 保留 SW-P1-25：首报失败后改词仍可防抖自动重报；即梦报价成功后改词不自动重报。
  useEffect(() => {
    if (isReadOnly) {
      quoteSeqRef.current += 1;
      hasQuotedOnceRef.current = false;
      lastQuotedPromptRef.current = null;
      prevPromptRef.current = prompt.trim();
      setQuote(null);
      setQuotedPayloadKey(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    if (dispatchReceipt !== null) return;
    if (modelsLoading) return;
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length === 0) {
      quoteSeqRef.current += 1;
      hasQuotedOnceRef.current = false;
      lastQuotedPromptRef.current = null;
      prevPromptRef.current = "";
      setQuote(null);
      setQuotedPayloadKey(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    const promptChanged = prevPromptRef.current !== trimmedPrompt;
    prevPromptRef.current = trimmedPrompt;
    if (isDreaminaProvider && hasQuotedOnceRef.current) {
      return;
    }
    if (!promptChanged) {
      void runQuote();
      return;
    }
    const timer = window.setTimeout(() => {
      void runQuote();
    }, 250);
    return () => {
      window.clearTimeout(timer);
    };
  }, [dispatchReceipt, isDreaminaProvider, isReadOnly, modelsLoading, prompt, runQuote]);

  const needsDreaminaAuth =
    status.providerId === "dreamina"
    && (
      (quote !== null && !quote.supported && isDreaminaAuthIssue(quote.code, quote.message))
      || (quoteError !== null && isDreaminaAuthIssue(undefined, quoteError))
      || (status.authRequired === true && (!quote || !quote.supported))
    );

  const handleInlineDreaminaAuth = async (): Promise<void> => {
    if (isReadOnly || authBusyRef.current) return;
    authBusyRef.current = true;
    const seq = ++authWaitSeqRef.current;
    activeDeviceCodeRef.current = null;
    setAuthBusy(true);
    setAuthMessage(null);
    setAuthChallenge(null);
    try {
      const started = await startDreaminaAuth();
      if (!mountedRef.current || authWaitSeqRef.current !== seq) {
        if (started.deviceCode) {
          void cancelDreaminaAuth({ deviceCode: started.deviceCode }).catch(() => undefined);
        }
        return;
      }
      if (started.status === "reused" || started.status === "logged_in") {
        setAuthMessage(started.message || "即梦已登录，正在自动重新计算报价…");
        onStatusRefresh?.();
        await runQuote();
        return;
      }
      if (started.status === "authorization_required" && started.deviceCode) {
        activeDeviceCodeRef.current = started.deviceCode;
        setAuthChallenge(started);
        const authUrl = started.verificationUriComplete ?? started.verificationUri;
        requestOpenExternal(authUrl);
        setAuthMessage("请核对并打开即梦官方授权页，授权完成后将自动重算报价…");
        const waited = await waitDreaminaAuth({ deviceCode: started.deviceCode });
        if (!mountedRef.current || authWaitSeqRef.current !== seq) return;
        activeDeviceCodeRef.current = null;
        if (waited.status === "logged_in") {
          setAuthChallenge(null);
          setAuthMessage(
            waited.accountLabel
              ? `即梦授权成功（${waited.accountLabel}），已自动重算报价。`
              : "即梦授权成功，已自动重算报价。",
          );
          onStatusRefresh?.();
          await runQuote();
        } else {
          setAuthMessage(waited.message || "授权未完成，请重试或重新打开授权链接。");
        }
        return;
      }
      setAuthMessage(started.message || "发起即梦浏览器授权失败。");
    } catch (cause: unknown) {
      if (mountedRef.current && authWaitSeqRef.current === seq) {
        setAuthMessage(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (authWaitSeqRef.current === seq) {
        activeDeviceCodeRef.current = null;
        authBusyRef.current = false;
        if (mountedRef.current) setAuthBusy(false);
      }
    }
  };

  const canConfirm =
    dispatchReceipt === null
    && !dispatching
    && !quoteLoading
    && prompt.trim().length > 0
    && quote !== null
    && quote.supported === true
    && quotedPayloadKey === currentPayloadKey
    && (!requiresKeyframeSkipConfirm || skipKeyframeGateConfirmed)
    && (status.providerId !== "dreamina" || Boolean(quote.draftNodeId));

  const handleConfirmDispatch = async (): Promise<void> => {
    if (isReadOnly || !canConfirm || quote === null || dispatchingRef.current) return;
    dispatchingRef.current = true;
    setDispatching(true);
    setDispatchError(null);
    try {
      const rawCeiling = quote.minimumCreditCeiling ?? quote.estimatedCredits ?? 0;
      const approvedCreditCeiling =
        typeof rawCeiling === "number" && Number.isFinite(rawCeiling) && rawCeiling >= 0 ? rawCeiling : 0;
      const payload: GenerationDispatchInput = {
        ...buildQuotePayload(),
        ...(quote.canvasId ? { canvasId: quote.canvasId } : {}),
        authorized: true,
        authorizedBy: "creator-ui",
        approvedCreditCeiling,
        ...(quote.quoteId ? { quoteId: quote.quoteId } : {}),
        ...(quote.draftNodeId ? { draftNodeId: quote.draftNodeId } : {}),
        ...(quote.requiresConfirmation !== undefined ? { requiresConfirmation: quote.requiresConfirmation } : {}),
        estimatedCredits: quote.estimatedCredits,
        ...(isDreaminaProvider && quote.canvasWebUrl !== undefined ? { canvasWebUrl: quote.canvasWebUrl } : {}),
        ...((isFreeformLibrarySlot && request.modality === "video") || (requiresKeyframeSkipConfirm && skipKeyframeGateConfirmed)
          ? { skipKeyframeGate: true }
          : {}),
      };
      const receipt = await dispatchGenerationExtension(payload);
      if (!mountedRef.current) return;
      if (!receipt.accepted) {
        quoteSeqRef.current += 1;
        hasQuotedOnceRef.current = false;
        setQuote(null);
        setQuotedPayloadKey(null);
        setQuoteError("当前报价已失效，请点击刷新报价后重试。");
        setDispatchError(receipt.message || "生成任务未能进入队列。");
        return;
      }
      setDispatchReceipt(receipt);
      request.onDispatched?.(receipt);
    } catch (cause: unknown) {
      if (mountedRef.current) {
        quoteSeqRef.current += 1;
        hasQuotedOnceRef.current = false;
        setQuote(null);
        setQuotedPayloadKey(null);
        const message = cause instanceof Error ? cause.message : String(cause);
        const code = cause instanceof ApiError ? cause.code : undefined;
        setQuoteError(
          isDreaminaProvider && isDreaminaAuthIssue(code, message)
            ? message
            : "当前报价已失效，请点击刷新报价后重试。",
        );
        setDispatchError(message);
      }
    } finally {
      dispatchingRef.current = false;
      if (mountedRef.current) setDispatching(false);
    }
  };

  const activeCanvasUrl = isDreaminaProvider
    ? (dispatchReceipt?.canvasWebUrl ?? quote?.canvasWebUrl ?? status.canvasWebUrl ?? status.canvas?.webUrl ?? null)
    : null;

  const isQuoteStale =
    isDreaminaProvider
    && dispatchReceipt === null
    && !quoteLoading
    && prompt.trim().length > 0
    && hasQuotedOnceRef.current
    && quotedPayloadKey !== null
    && quotedPayloadKey !== currentPayloadKey;

  const creditUnit = quote?.creditUnit?.trim() || "积分";
  const isMockProvider = status.providerId === "mock";

  return (
    <div
      className="gen-ext-overlay"
      data-testid="gen-ext-dispatch-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !dispatching) onClose();
      }}
    >
      <FocusTrapDialog
        label="确认生成"
        onClose={() => {
          if (!dispatching) onClose();
        }}
        className="gen-ext-dialog"
        testId="gen-ext-dispatch-modal"
      >
        <header className="gen-ext-dialog__head">
          <div className="gen-ext-dialog__head-main">
            <Sparkles size={15} aria-hidden />
            <h2 className="gen-ext-dialog__title">确认生成</h2>
          </div>
          <button
            type="button"
            className="gen-ext-icon-btn"
            aria-label="关闭"
            title="关闭"
            data-testid="gen-ext-modal-close"
            disabled={dispatching}
            onClick={onClose}
          >
            <X size={15} aria-hidden />
          </button>
        </header>

        <div className="gen-ext-dialog__body">
          {isReadOnly && (
            <p className="gen-ext-feedback" data-tone="warn" role="status" data-testid="gen-ext-readonly-banner">
              只读模式：不可报价与生成
            </p>
          )}
          <div className="gen-ext-target-strip" data-testid="gen-ext-target-strip">
            <span className="gen-ext-target-strip__name">{displayTarget}</span>
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--wb-ink-2)]">
              {request.modality === "video" ? <Film size={12} aria-hidden /> : <ImageIcon size={12} aria-hidden />}
              <span>{`${status.displayName} · ${request.modality === "video" ? "视频" : "图片"}`}</span>
            </span>
          </div>

          {dispatchReceipt !== null ? (
            <section className="gen-ext-success-card" data-testid="gen-ext-dispatch-success" role="status">
              <div className="gen-ext-success-card__title">
                <CheckCircle2 size={16} aria-hidden />
                <span>已提交生成</span>
              </div>
              <p className="gen-ext-quote-card__msg">{dispatchReceipt.message}</p>
              {dispatchReceipt.taskId && (
                <details className="gen-ext-details" data-testid="gen-ext-dispatch-tech-details">
                  <summary>技术详情</summary>
                  <div className="gen-ext-success-card__meta" data-testid="gen-ext-dispatch-task-id">
                    任务编号：{dispatchReceipt.taskId}
                  </div>
                </details>
              )}
              <div className="gen-ext-actions">
                <button
                  type="button"
                  className="gen-ext-btn gen-ext-btn--primary"
                  data-testid="gen-ext-goto-darkroom"
                  onClick={() => {
                    navigate("generation");
                    onClose();
                  }}
                >
                  <span>去暗房选片</span>
                  <ArrowRight size={13} aria-hidden />
                </button>
                {activeCanvasUrl && (
                  <button
                    type="button"
                    className="gen-ext-btn gen-ext-btn--ghost"
                    data-testid="gen-ext-success-open-canvas"
                    onClick={(event) => requestOpenExternal(activeCanvasUrl, event.currentTarget)}
                  >
                    <ExternalLink size={13} aria-hidden />
                    <span>打开画布</span>
                  </button>
                )}
              </div>
            </section>
          ) : (
            <>
              <div className="gen-ext-form-grid">
                <label className="gen-ext-field">
                  <span>模型</span>
                  <select
                    className="gen-ext-select"
                    data-testid="gen-ext-model-select"
                    disabled={isReadOnly || modelsLoading || dispatching}
                    value={modelKey}
                    onChange={(event) => {
                      const nextKey = event.target.value;
                      setModelKey(nextKey);
                      const matched = models.find((item) => item.key === nextKey);
                      if (matched && Array.isArray(matched.modes) && matched.modes.length > 0) {
                        setModeType((prev) => resolveModeForModel(prev, matched.modes, status.providerId));
                      }
                    }}
                  >
                    {models.length === 0 ? (
                      <option value={modelKey || ""}>
                        {modelsLoading ? "加载中…" : modelKey || "默认模型"}
                      </option>
                    ) : (
                      models.map((item) => (
                        <option key={item.key} value={item.key}>
                          {item.name}
                        </option>
                      ))
                    )}
                  </select>
                </label>

                <label className="gen-ext-field">
                  <span>模式</span>
                  <select
                    className="gen-ext-select"
                    data-testid="gen-ext-mode-select"
                    disabled={isReadOnly || dispatching}
                    value={modeType}
                    onChange={(event) => setModeType(event.target.value)}
                  >
                    {modeChoices.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="gen-ext-field">
                  <span>比例</span>
                  <select
                    className="gen-ext-select"
                    data-testid="gen-ext-aspect-select"
                    disabled={isReadOnly || dispatching}
                    value={aspect}
                    onChange={(event) => setAspect(event.target.value)}
                  >
                    {aspectChoices.map((ratio) => (
                      <option key={ratio} value={ratio}>
                        {ratio}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="gen-ext-field">
                  <span>清晰度</span>
                  <select
                    className="gen-ext-select"
                    data-testid="gen-ext-resolution-select"
                    disabled={isReadOnly || dispatching}
                    value={resolution}
                    onChange={(event) => setResolution(event.target.value)}
                  >
                    {resolutionChoices.map((resOpt) => (
                      <option key={resOpt} value={resOpt}>
                        {resOpt}
                      </option>
                    ))}
                  </select>
                </label>

                {request.modality === "video" && (
                  <label className="gen-ext-field">
                    <span>时长</span>
                    <select
                      className="gen-ext-select"
                      data-testid="gen-ext-duration-select"
                      disabled={isReadOnly || dispatching}
                      value={String(duration)}
                      onChange={(event) => setDuration(normalizeInitialDuration(event.target.value))}
                    >
                      {durationChoices.map((sec) => (
                        <option key={sec} value={String(sec)}>
                          {sec} 秒
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {modelsError !== null && (
                <div className="gen-ext-auth-banner" role="alert" data-testid="gen-ext-models-error">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-[var(--wb-danger)]">模型列表读取失败：{modelsError}</span>
                    <button
                      type="button"
                      className="gen-ext-btn gen-ext-btn--ghost shrink-0"
                      data-testid="gen-ext-models-retry"
                      disabled={modelsLoading || dispatching}
                      onClick={() => setModelsReloadSeq((n) => n + 1)}
                    >
                      <RefreshCw size={12} aria-hidden />
                      <span>重试</span>
                    </button>
                  </div>
                </div>
              )}

              <label className="gen-ext-field">
                <span>提示词</span>
                <textarea
                  className="gen-ext-textarea"
                  data-testid="gen-ext-prompt-input"
                  rows={4}
                  disabled={dispatching}
                  readOnly={isReadOnly}
                  placeholder="输入提示词…"
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                />
              </label>

              {references.length > 0 && (
                <div className="gen-ext-field" data-testid="gen-ext-ref-list">
                  <span>参考素材（{references.length}）</span>
                  <div className="gen-ext-ref-list">
                    {references.map((ref, idx) => (
                      <span
                        key={`${ref.path}-${idx}`}
                        className="gen-ext-ref-chip"
                        title={ref.path}
                        data-testid="gen-ext-ref-item"
                      >
                        <span className="gen-ext-ref-chip__idx">{`{{${request.modality === "video" && (modeType === "m2v" || modeType === "mixed2video") ? "Mixed" : "Image"} ${idx + 1}}}`}</span>
                        <span className="gen-ext-ref-chip__label">{ref.label || ref.path.split(/[\\/]/u).pop() || ref.path}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <section
                className={`gen-ext-quote-card ${
                  quoteError
                    ? "gen-ext-quote-card--danger"
                    : quote?.supported
                      ? "gen-ext-quote-card--ok"
                      : ""
                }`}
                data-testid="gen-ext-quote-box"
                aria-live="polite"
              >
                <div className="gen-ext-quote-card__head">
                  <span className="gen-ext-quote-card__credits" data-testid="gen-ext-quote-credits">
                    {isReadOnly
                      ? "只读模式不可报价"
                      : quoteLoading
                        ? "计算报价中…"
                        : prompt.trim().length === 0
                          ? "输入提示词后报价"
                          : quote?.supported
                            ? isMockProvider
                              ? "预计消耗：0 积分（本地模拟）"
                              : `预计消耗：${quote.estimatedCredits} ${creditUnit}`
                            : "暂无报价"}
                  </span>
                  <div className="gen-ext-actions">
                    {activeCanvasUrl && (
                      <button
                        type="button"
                        className="gen-ext-btn gen-ext-btn--ghost"
                        title="打开即梦画布"
                        data-testid="gen-ext-quote-open-canvas"
                        onClick={(event) => requestOpenExternal(activeCanvasUrl, event.currentTarget)}
                      >
                        <ExternalLink size={12} aria-hidden />
                        <span>打开画布</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="gen-ext-icon-btn"
                      aria-label="刷新报价"
                      title="刷新报价"
                      data-testid="gen-ext-requote-btn"
                      disabled={isReadOnly || quoteLoading || dispatching || prompt.trim().length === 0}
                      onClick={() => void runQuote()}
                    >
                      <RefreshCw size={14} aria-hidden />
                    </button>
                  </div>
                </div>

                {quote?.supported && !isMockProvider && (
                  <p className="gen-ext-quote-card__msg" data-testid="gen-ext-quote-message">
                    {quote.minimumCreditCeiling !== undefined
                      ? `${status.displayName} · 上限 ${quote.minimumCreditCeiling} ${creditUnit}`
                      : quote.message}
                  </p>
                )}

                {isQuoteStale && (
                  <p className="gen-ext-quote-card__msg" data-testid="gen-ext-quote-stale">
                    参数已改，请刷新报价
                  </p>
                )}

                {quoteError && (
                  <p className="gen-ext-quote-card__msg" role="alert" data-testid="gen-ext-quote-error">
                    {quoteError}
                  </p>
                )}

                {quote?.warnings && quote.warnings.length > 0 && (
                  <ul className="gen-ext-quote-warnings" data-testid="gen-ext-quote-warnings">
                    {quote.warnings.map((warning, idx) => (
                      <li key={`${warning}-${idx}`}>
                        <AlertTriangle size={12} aria-hidden className="inline mr-1" />
                        {warning}
                      </li>
                    ))}
                  </ul>
                )}

                {needsDreaminaAuth && (
                  <div className="gen-ext-auth-banner" data-testid="gen-ext-modal-auth-box">
                    <div className="gen-ext-actions">
                      <button
                        type="button"
                        className="gen-ext-btn gen-ext-btn--primary"
                        data-testid="gen-ext-modal-dreamina-auth"
                        disabled={isReadOnly || authBusy}
                        onClick={() => void handleInlineDreaminaAuth()}
                      >
                        {authBusy ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <KeyRound size={13} aria-hidden />}
                        <span>{authBusy ? "等待授权…" : "授权登录"}</span>
                      </button>
                      {authBusy && (
                        <button
                          type="button"
                          className="gen-ext-btn gen-ext-btn--ghost"
                          data-testid="gen-ext-modal-dreamina-cancel-wait"
                          onClick={() => void cancelInlineDreaminaAuth(true)}
                        >
                          <X size={13} aria-hidden />
                          <span>取消等待</span>
                        </button>
                      )}
                      {authChallenge?.userCode && (
                        <span className="gen-ext-auth-code" data-testid="gen-ext-modal-auth-code">
                          {authChallenge.userCode}
                        </span>
                      )}
                      {(authChallenge?.verificationUriComplete || authChallenge?.verificationUri) && (
                        <button
                          type="button"
                          className="gen-ext-btn gen-ext-btn--ghost"
                          data-testid="gen-ext-modal-auth-link"
                          onClick={(event) =>
                            requestOpenExternal(
                              authChallenge.verificationUriComplete ?? authChallenge.verificationUri,
                              event.currentTarget,
                            )
                          }
                        >
                          <ExternalLink size={12} aria-hidden />
                          <span>前往授权</span>
                        </button>
                      )}
                    </div>
                    {authMessage && <p className="gen-ext-quote-card__msg">{authMessage}</p>}
                  </div>
                )}
              </section>

              {dispatchError && (
                <p className="gen-ext-feedback" data-tone="danger" role="alert" data-testid="gen-ext-dispatch-error">
                  {dispatchError}
                </p>
              )}

              {requiresKeyframeSkipConfirm && (
                <div className="gen-ext-gate-warn" role="alert" data-testid="gen-ext-keyframe-gate-warn">
                  <label className="gen-ext-gate-warn__label">
                    <input
                      type="checkbox"
                      checked={skipKeyframeGateConfirmed}
                      data-testid="dispatch-skip-keyframe-gate"
                      onChange={(event) => setSkipKeyframeGateConfirmed(event.target.checked)}
                    />
                    <AlertTriangle size={14} aria-hidden className="shrink-0" />
                    <span>跳过第 4 步未审关键帧，直接按当前参考图生成视频</span>
                  </label>
                </div>
              )}
            </>
          )}
        </div>

        <footer className="gen-ext-dialog__foot">
          {dispatchReceipt !== null ? (
            <button
              type="button"
              className="gen-ext-btn gen-ext-btn--ghost"
              data-testid="gen-ext-close-after-dispatch"
              onClick={onClose}
            >
              关闭
            </button>
          ) : (
            <>
              <button
                type="button"
                className="gen-ext-btn gen-ext-btn--ghost"
                data-testid="gen-ext-cancel-dispatch"
                disabled={dispatching}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="button"
                className="gen-ext-btn gen-ext-btn--primary"
                data-testid="gen-ext-confirm-dispatch"
                disabled={!canConfirm || isReadOnly}
                onClick={() => void handleConfirmDispatch()}
              >
                {dispatching ? (
                  <>
                    <Loader2 size={13} className="animate-spin" aria-hidden />
                    <span>提交中…</span>
                  </>
                ) : (
                  <>
                    <Sparkles size={13} aria-hidden />
                    <span>确认生成</span>
                  </>
                )}
              </button>
            </>
          )}
        </footer>
      </FocusTrapDialog>
      <ExternalLinkConfirmDialog
        url={pendingExternalUrl}
        onClose={() => setPendingExternalUrl(null)}
        returnFocusRef={externalReturnFocusRef}
        dialogTestId="gen-ext-external-link-dialog"
        testIdPrefix="gen-ext-external"
      />
    </div>
  );
}
