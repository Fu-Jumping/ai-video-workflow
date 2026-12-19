import { useEffect, useState } from "react";

export function isViewportNarrow(breakpointPx = 920): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(`(max-width: ${breakpointPx}px)`).matches;
}

export function useNarrowViewport(breakpointPx = 920): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => isViewportNarrow(breakpointPx));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setNarrow(false);
      return;
    }
    const mq = window.matchMedia(`(max-width: ${breakpointPx}px)`);
    const sync = (): void => setNarrow(mq.matches);
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener?.(sync);
    return () => mq.removeListener?.(sync);
  }, [breakpointPx]);

  return narrow;
}
