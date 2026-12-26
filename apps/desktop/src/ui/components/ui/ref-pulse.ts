import { useEffect, useRef, type RefObject } from "react";
import { navigate, type StepRoute } from "../../lib/router.js";

export const AVW_MARKDOWN_REF_CLICK_EVENT = "avw:markdown-ref-click";
export const AVW_REF_PULSE_MS = 2200;

const SETTING_REF_ID_PATTERN = /^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/iu;
const SHOT_REF_ID_PATTERN = /^shot-[A-Za-z0-9_-]+$/u;
const SCENE_REF_ID_PATTERN = /^scene-[A-Za-z0-9_-]+$/u;
const PENDING_REF_JUMP_TTL_MS = 15_000;
const activeTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
const activeDoneCallbacks = new Map<HTMLElement, () => void>();

let pendingJumpRefId: string | null = null;
let pendingJumpExpiresAt = 0;

export interface MarkdownRefClickDetail {
  refId?: string;
  href?: string;
  stayInStep?: boolean;
}

export function isSettingRefId(refId: string): boolean {
  return SETTING_REF_ID_PATTERN.test(refId);
}

export function isShotRefId(refId: string): boolean {
  return SHOT_REF_ID_PATTERN.test(refId);
}

export function isSceneRefId(refId: string): boolean {
  return SCENE_REF_ID_PATTERN.test(refId);
}

export function setPendingRefJump(refId: string | null): void {
  const normalized = typeof refId === "string" ? refId.trim() : "";
  if (!normalized) {
    pendingJumpRefId = null;
    pendingJumpExpiresAt = 0;
    return;
  }
  pendingJumpRefId = normalized;
  pendingJumpExpiresAt = Date.now() + PENDING_REF_JUMP_TTL_MS;
}

export function peekPendingRefJump(): string | null {
  if (pendingJumpRefId !== null && Date.now() > pendingJumpExpiresAt) {
    pendingJumpRefId = null;
    pendingJumpExpiresAt = 0;
    return null;
  }
  return pendingJumpRefId;
}

export function consumePendingRefJump(): string | null {
  const current = peekPendingRefJump();
  pendingJumpRefId = null;
  pendingJumpExpiresAt = 0;
  return current;
}

export function clearPendingRefJump(): void {
  pendingJumpRefId = null;
  pendingJumpExpiresAt = 0;
}

function queryByAttrValue(root: ParentNode, attr: string, value: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>(`[${attr}]`);
  for (const node of nodes) {
    if (node.getAttribute(attr) === value) return node;
  }
  return null;
}

export function findRefPulseTarget(refId: string, root: ParentNode | null = null): HTMLElement | null {
  if (!refId || typeof document === "undefined") return null;
  const scope: ParentNode = root ?? document;
  return (
    queryByAttrValue(scope, "data-ref-target", refId) ??
    queryByAttrValue(scope, "data-setting-id", refId) ??
    queryByAttrValue(scope, "data-shot-id", refId) ??
    queryByAttrValue(scope, "data-scene-id", refId) ??
    queryByAttrValue(scope, "data-entity-id", refId) ??
    queryByAttrValue(scope, "data-markdown-ref", refId)
  );
}

export function clearPulseOnElement(element: HTMLElement): void {
  const existing = activeTimers.get(element);
  if (existing !== undefined) {
    clearTimeout(existing);
    activeTimers.delete(element);
  }
  const onDone = activeDoneCallbacks.get(element);
  if (onDone !== undefined) {
    activeDoneCallbacks.delete(element);
    onDone();
  }
  element.classList.remove("avw-target-pulse", "avw-ref-pulse");
  element.removeAttribute("data-ref-pulsing");
}

export function cancelAllRefPulses(): void {
  for (const [element, timer] of activeTimers.entries()) {
    clearTimeout(timer);
    element.classList.remove("avw-target-pulse", "avw-ref-pulse");
    element.removeAttribute("data-ref-pulsing");
  }
  activeTimers.clear();
  const callbacks = [...activeDoneCallbacks.values()];
  activeDoneCallbacks.clear();
  for (const onDone of callbacks) onDone();
}

export function pulseRefElement(
  element: HTMLElement,
  durationMs = AVW_REF_PULSE_MS,
  onDone?: () => void,
): () => void {
  clearPulseOnElement(element);
  void element.offsetWidth;
  element.classList.add("avw-target-pulse", "avw-ref-pulse");
  element.setAttribute("data-ref-pulsing", "true");
  if (typeof element.scrollIntoView === "function") {
    element.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  if (onDone !== undefined) {
    activeDoneCallbacks.set(element, onDone);
  }
  const timer = setTimeout(() => {
    activeTimers.delete(element);
    const done = activeDoneCallbacks.get(element);
    activeDoneCallbacks.delete(element);
    element.classList.remove("avw-target-pulse", "avw-ref-pulse");
    element.removeAttribute("data-ref-pulsing");
    done?.();
  }, durationMs);
  activeTimers.set(element, timer);
  return () => clearPulseOnElement(element);
}

export function triggerRefPulseById(refId: string, root: ParentNode | null = null, durationMs = AVW_REF_PULSE_MS): HTMLElement | null {
  const target = findRefPulseTarget(refId, root) ?? (root !== null ? findRefPulseTarget(refId, document) : null);
  if (target === null) return null;
  pulseRefElement(target, durationMs);
  return target;
}

export function handleMarkdownRefNavigation(
  refId: string,
  options: { currentStep?: StepRoute | string; root?: ParentNode | null; stayInStep?: boolean } = {},
): { pulsedElement: HTMLElement | null; navigatedTo: "settings" | "storyboard" | null } {
  const pulsedElement = triggerRefPulseById(refId, options.root ?? null);
  if (options.stayInStep) {
    return { pulsedElement, navigatedTo: null };
  }
  if (isSettingRefId(refId) && options.currentStep !== "settings") {
    const ok = navigate("settings", {}, { onProceed: () => setPendingRefJump(refId) });
    return { pulsedElement, navigatedTo: ok ? "settings" : null };
  }
  if (isShotRefId(refId) && options.currentStep !== "storyboard") {
    const ok = navigate("storyboard", { shot: refId }, { onProceed: () => setPendingRefJump(refId) });
    return { pulsedElement, navigatedTo: ok ? "storyboard" : null };
  }
  if (isSceneRefId(refId) && options.currentStep !== "storyboard") {
    const ok = navigate("storyboard", {}, { onProceed: () => setPendingRefJump(refId) });
    return { pulsedElement, navigatedTo: ok ? "storyboard" : null };
  }
  return { pulsedElement, navigatedTo: null };
}

const handledMarkdownRefEvents = new WeakSet<Event>();

export function useMarkdownRefPulse(options: {
  rootRef?: RefObject<HTMLElement | null>;
  currentStep?: StepRoute | string;
  onRefTarget?: (refId: string) => void;
  stayInStep?: boolean;
}): void {
  const onRefTargetRef = useRef(options.onRefTarget);
  onRefTargetRef.current = options.onRefTarget;
  const activeCleanupsRef = useRef<Set<() => void>>(new Set());

  useEffect(() => {
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<MarkdownRefClickDetail>).detail;
      const refId = typeof detail?.refId === "string" ? detail.refId.trim() : "";
      if (!refId) return;
      onRefTargetRef.current?.(refId);
      if (handledMarkdownRefEvents.has(event)) return;
      handledMarkdownRefEvents.add(event);
      const target = findRefPulseTarget(refId, options.rootRef?.current ?? null) ?? findRefPulseTarget(refId, document);
      if (target !== null) {
        let cleanup!: () => void;
        cleanup = pulseRefElement(target, AVW_REF_PULSE_MS, () => {
          activeCleanupsRef.current.delete(cleanup);
        });
        activeCleanupsRef.current.add(cleanup);
      }
      if (!detail?.stayInStep && !options.stayInStep) {
        if (isSettingRefId(refId) && options.currentStep !== "settings") {
          navigate("settings", {}, { onProceed: () => setPendingRefJump(refId) });
        } else if (isShotRefId(refId) && options.currentStep !== "storyboard") {
          navigate("storyboard", { shot: refId }, { onProceed: () => setPendingRefJump(refId) });
        } else if (isSceneRefId(refId) && options.currentStep !== "storyboard") {
          navigate("storyboard", {}, { onProceed: () => setPendingRefJump(refId) });
        }
      }
    };
    window.addEventListener(AVW_MARKDOWN_REF_CLICK_EVENT, listener);
    return () => {
      window.removeEventListener(AVW_MARKDOWN_REF_CLICK_EVENT, listener);
      for (const cleanup of activeCleanupsRef.current) cleanup();
      activeCleanupsRef.current.clear();
    };
  }, [options.currentStep, options.rootRef, options.stayInStep]);
}
