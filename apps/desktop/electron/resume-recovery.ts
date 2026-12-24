export interface ResumeProbeOptions {
  port: number | (() => number);
  delayMs?: number;
  probeTimeoutMs?: number;
  probeHealth?: (port: number) => Promise<boolean>;
  restartService: () => Promise<void>;
  onLog?: (level: "info" | "warn" | "error", event: string, details?: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ResumeProbeOutcome {
  healthy: boolean;
  recovered: boolean;
  error?: string;
}

export async function defaultProbeHealth(port: number, timeoutMs = 2_000): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const payload = (await response.json().catch(() => null)) as { ok?: unknown; service?: unknown } | null;
    return payload?.ok === true && payload?.service === "cranefilm-desktop";
  } catch {
    return false;
  }
}

export async function probeAndRecoverAfterResume(options: ResumeProbeOptions): Promise<ResumeProbeOutcome> {
  const delayMs = options.delayMs ?? 1_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2_000;
  const wait = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (delayMs > 0) {
    await wait(delayMs);
  }
  const targetPort = typeof options.port === "function" ? options.port() : options.port;
  const probe = options.probeHealth ?? ((port: number) => defaultProbeHealth(port, probeTimeoutMs));
  const healthy = await probe(targetPort);
  if (healthy) {
    options.onLog?.("info", "power-resume-service-healthy", { port: targetPort });
    return { healthy: true, recovered: false };
  }
  options.onLog?.("warn", "power-resume-service-unhealthy", { port: targetPort });
  try {
    await options.restartService();
    options.onLog?.("info", "power-resume-service-restarted", { previousPort: targetPort });
    return { healthy: false, recovered: true };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    options.onLog?.("error", "power-resume-service-restart-failed", { error: message });
    return { healthy: false, recovered: false, error: message };
  }
}
