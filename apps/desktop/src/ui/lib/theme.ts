export type ThemeMode = "dark" | "light" | "system";

let latestRequestedMode: ThemeMode | null = null;

export function resolveEffectiveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function applyDocumentTheme(mode: ThemeMode): "dark" | "light" {
  latestRequestedMode = mode;
  const effective = resolveEffectiveTheme(mode);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = effective;
  }
  if (typeof window !== "undefined") {
    const pending = window.desktop?.setWindowTheme?.(mode);
    if (pending !== undefined && typeof pending.then === "function") {
      void pending
        .then(() => {
          if (mode === "system" && latestRequestedMode === "system" && typeof document !== "undefined") {
            document.documentElement.dataset.theme = resolveEffectiveTheme("system");
          }
        })
        .catch(() => undefined);
    }
  }
  return effective;
}

export function bindThemeListener(mode: ThemeMode | null): () => void {
  if (mode === null) {
    return () => undefined;
  }
  applyDocumentTheme(mode);
  if (mode !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const handler = (): void => {
    const effective = resolveEffectiveTheme("system");
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = effective;
    }
    const pending = window.desktop?.setWindowTheme?.("system");
    if (pending !== undefined && typeof pending.catch === "function") {
      void pending.catch(() => undefined);
    }
  };
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", handler);
    return () => media.removeEventListener("change", handler);
  }
  return () => undefined;
}
