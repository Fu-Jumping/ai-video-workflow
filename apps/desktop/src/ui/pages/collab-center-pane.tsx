// 项目配置第 5 页签「外部 AI 协作」：
// 1. 4 家宿主编辑器规则同步与主用切换 + 通用开放标准入口状态；
// 2. 11 家外部 AI 客户端 MCP 一键复制配置（5 枚常用快捷切换 + 更多下拉，随包免安装 / 全局命令行）；
// 3. 12 场景全步骤交接指令实时预览与一键复制。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Braces,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Code2,
  Command,
  Cpu,
  FileCode2,
  FolderSync,
  Gem,
  ListChecks,
  Loader2,
  Lock,
  Orbit,
  Plug,
  RefreshCw,
  Send,
  Sparkles,
  Star,
  Terminal,
  Wind,
  type LucideIcon,
} from "lucide-react";

import {
  COLLAB_HANDOFF_OPTIONS,
  collabClient,
  copyTextToClipboard,
  type CollabHandoffTarget,
  type CollabHandoffView,
  type CollabMcpClientId,
  type CollabMcpFields,
  type CollabMcpMode,
  type CollabStatusView,
  type Ide,
} from "../lib/collab-client.js";
import { getOpenSummary } from "../lib/session-store.js";
import { refreshShellStatus } from "../lib/shell-status.js";
import "./collab-center-pane.css";

export interface CollabCenterPaneProps {
  isReadOnly: boolean;
  onPrimaryIdeUpdated?: (nextIde: Ide) => void;
  onSyncingChange?: (syncing: boolean) => void;
}

type CopyKey = "snippet" | "cli" | "fields" | "handoff";
type CopyScope = "mcp" | "handoff";

const CLIENT_ICONS: Record<CollabMcpClientId, LucideIcon> = {
  cursor: Code2,
  "claude-code": Bot,
  codex: Terminal,
  trae: Cpu,
  antigravity: Orbit,
  windsurf: Wind,
  cline: Command,
  "gemini-cli": Gem,
  "vscode-copilot": FileCode2,
  opencode: Braces,
  "cherry-studio": Sparkles,
};

function formatCherryFieldsForCopy(fields: CollabMcpFields): string {
  const lines = [
    `名称：${fields.name}`,
    `类型：${fields.type}`,
    `命令：${fields.command}`,
    `参数：${fields.args.join(" ")}`,
  ];
  if (fields.env && Object.keys(fields.env).length > 0) {
    const envLines = Object.entries(fields.env).map(([k, v]) => `${k}=${v}`);
    lines.push(`环境变量：${envLines.join("; ")}`);
  }
  return lines.join("\n");
}

function defaultCheckedIdes(status: CollabStatusView): Ide[] {
  const synced = status.ideSync.ides.filter((item) => item.synced).map((item) => item.ide);
  const next = new Set<Ide>(synced);
  next.add(status.ideSync.primaryIde);
  return [...next];
}

function defaultClientForPrimaryIde(status: CollabStatusView): CollabMcpClientId {
  const matched = status.mcp.clients.find((item) => item.ideSyncId === status.ideSync.primaryIde);
  return matched?.client ?? status.mcp.clients[0]?.client ?? "cursor";
}

export function CollabCenterPane({ isReadOnly, onPrimaryIdeUpdated, onSyncingChange }: CollabCenterPaneProps) {
  const [status, setStatus] = useState<CollabStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedIdes, setSelectedIdes] = useState<Ide[]>([]);
  const [primaryIdeDraft, setPrimaryIdeDraft] = useState<Ide>("codex");
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [activeClient, setActiveClient] = useState<CollabMcpClientId>("cursor");
  const [activeMode, setActiveMode] = useState<CollabMcpMode>("bundled");
  const [copiedKey, setCopiedKey] = useState<CopyKey | null>(null);
  const [copyError, setCopyError] = useState<{ scope: CopyScope; message: string } | null>(null);

  const [handoffTarget, setHandoffTarget] = useState<CollabHandoffTarget>("onboarding");
  const [handoff, setHandoff] = useState<CollabHandoffView | null>(null);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const syncingRef = useRef(false);
  const statusSeqRef = useRef(0);
  const handoffSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initializedRef = useRef(false);
  const selectedIdesRef = useRef<Ide[]>(selectedIdes);
  selectedIdesRef.current = selectedIdes;
  const primaryIdeDraftRef = useRef<Ide>(primaryIdeDraft);
  primaryIdeDraftRef.current = primaryIdeDraft;
  const onSyncingChangeRef = useRef(onSyncingChange);
  onSyncingChangeRef.current = onSyncingChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (syncingRef.current) {
        onSyncingChangeRef.current?.(false);
      }
    };
  }, []);

  const resetCopyFeedback = useCallback((scope: CopyScope) => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedKey(null);
    setCopyError((prev) => (prev && prev.scope === scope ? null : prev));
  }, []);

  const flashCopied = useCallback((key: CopyKey) => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    const scope: CopyScope = key === "handoff" ? "handoff" : "mcp";
    setCopyError((prev) => (prev && prev.scope === scope ? null : prev));
    setCopiedKey(key);
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedKey(null);
      copyTimerRef.current = null;
    }, 2000);
  }, []);

  const loadHandoff = useCallback(async (target: CollabHandoffTarget) => {
    const seq = ++handoffSeqRef.current;
    setHandoffLoading(true);
    setHandoffError(null);
    try {
      const view = await collabClient.getHandoff({ target });
      if (!mountedRef.current || seq !== handoffSeqRef.current) return;
      setHandoff(view);
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== handoffSeqRef.current) return;
      setHandoff(null);
      setHandoffError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && seq === handoffSeqRef.current) {
        setHandoffLoading(false);
      }
    }
  }, []);

  const loadStatus = useCallback(async (preserveSelection = false) => {
    const seq = ++statusSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await collabClient.getStatus();
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      const nextChecked = defaultCheckedIdes(next);
      selectedIdesRef.current = nextChecked;
      primaryIdeDraftRef.current = next.ideSync.primaryIde;
      setStatus(next);
      setSelectedIdes(nextChecked);
      setPrimaryIdeDraft(next.ideSync.primaryIde);
      if (!preserveSelection || !initializedRef.current) {
        setActiveClient(defaultClientForPrimaryIde(next));
        setActiveMode(next.mcp.launcher.recommendedMode);
        initializedRef.current = true;
      }
    } catch (cause: unknown) {
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && seq === statusSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  useEffect(() => {
    if (status === null) return;
    void loadHandoff(handoffTarget);
  }, [status, handoffTarget, loadHandoff]);

  const toggleIdeChecked = useCallback(
    (ide: Ide, checked: boolean) => {
      setSyncNotice(null);
      setSyncError(null);
      const currentSelected = selectedIdesRef.current;
      const nextSelected = checked
        ? currentSelected.includes(ide)
          ? currentSelected
          : [...currentSelected, ide]
        : currentSelected.filter((item) => item !== ide);
      selectedIdesRef.current = nextSelected;
      setSelectedIdes(nextSelected);
      if (!checked && ide === primaryIdeDraftRef.current) {
        const serverPrimary = status?.ideSync.primaryIde ?? primaryIdeDraftRef.current;
        const fallbackPrimary = nextSelected.includes(serverPrimary)
          ? serverPrimary
          : (nextSelected[0] ?? serverPrimary);
        primaryIdeDraftRef.current = fallbackPrimary;
        setPrimaryIdeDraft(fallbackPrimary);
      }
    },
    [status],
  );

  const handleSelectPrimaryIde = useCallback((ide: Ide) => {
    setSyncNotice(null);
    setSyncError(null);
    primaryIdeDraftRef.current = ide;
    setPrimaryIdeDraft(ide);
    const currentSelected = selectedIdesRef.current;
    const nextSelected = currentSelected.includes(ide) ? currentSelected : [...currentSelected, ide];
    selectedIdesRef.current = nextSelected;
    setSelectedIdes(nextSelected);
  }, []);

  const handleSyncIdes = useCallback(async () => {
    if (isReadOnly || loading || syncingRef.current || syncing || selectedIdes.length === 0 || status === null) return;
    syncingRef.current = true;
    statusSeqRef.current += 1;
    setLoading(false);
    setSyncing(true);
    onSyncingChangeRef.current?.(true);
    setSyncNotice(null);
    setSyncError(null);
    const startedProjectRoot = getOpenSummary()?.projectRoot ?? null;
    try {
      const next = await collabClient.syncIdes({
        ides: selectedIdes,
        ...(primaryIdeDraft !== status.ideSync.primaryIde ? { primaryIde: primaryIdeDraft } : {}),
      });
      statusSeqRef.current += 1;
      if ((getOpenSummary()?.projectRoot ?? null) !== startedProjectRoot) return;
      onPrimaryIdeUpdated?.(next.ideSync.primaryIde);
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { ide: next.ideSync.primaryIde } }));
      refreshShellStatus();
      if (!mountedRef.current) return;
      const nextChecked = defaultCheckedIdes(next);
      selectedIdesRef.current = nextChecked;
      primaryIdeDraftRef.current = next.ideSync.primaryIde;
      setStatus(next);
      setLoadError(null);
      setSelectedIdes(nextChecked);
      setPrimaryIdeDraft(next.ideSync.primaryIde);
      setSyncNotice("已同步所选编辑器规则");
    } catch (cause: unknown) {
      if (!mountedRef.current) return;
      setSyncError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      syncingRef.current = false;
      onSyncingChangeRef.current?.(false);
      if (mountedRef.current) setSyncing(false);
    }
  }, [isReadOnly, loading, onPrimaryIdeUpdated, primaryIdeDraft, selectedIdes, status, syncing]);

  const handleCopy = useCallback(
    async (text: string, key: CopyKey) => {
      if (!text.trim()) return;
      const scope: CopyScope = key === "handoff" ? "handoff" : "mcp";
      const ok = await copyTextToClipboard(text);
      if (!mountedRef.current) return;
      if (ok) {
        flashCopied(key);
      } else {
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
        setCopiedKey(null);
        setCopyError({ scope, message: "无法写入剪贴板，请手动选中复制" });
      }
    },
    [flashCopied],
  );

  const { primaryClients, moreClients } = useMemo(() => {
    if (!status) return { primaryClients: [], moreClients: [] };
    const hasTier = status.mcp.clients.some((item) => item.tier !== undefined);
    if (!hasTier) {
      return { primaryClients: status.mcp.clients, moreClients: [] };
    }
    return {
      primaryClients: status.mcp.clients.filter((item) => item.tier !== "more"),
      moreClients: status.mcp.clients.filter((item) => item.tier === "more"),
    };
  }, [status]);

  const activeClientConfig = useMemo(() => {
    if (!status) return null;
    return status.mcp.clients.find((item) => item.client === activeClient) ?? status.mcp.clients[0] ?? null;
  }, [activeClient, status]);

  const activeVariant = useMemo(() => {
    if (!activeClientConfig) return null;
    return activeMode === "bundled" ? activeClientConfig.bundled : activeClientConfig.globalCli;
  }, [activeClientConfig, activeMode]);

  const activeMoreClientId = useMemo<CollabMcpClientId | "">(() => {
    if (!activeClientConfig) return "";
    return moreClients.some((item) => item.client === activeClientConfig.client) ? activeClientConfig.client : "";
  }, [activeClientConfig, moreClients]);

  if (loading && status === null) {
    return (
      <div className="p-2 text-sm text-[var(--wb-ink-secondary)]" data-testid="collab-loading">
        正在读取协作配置…
      </div>
    );
  }

  if (loadError !== null && status === null) {
    return (
      <div className="space-y-3" data-testid="collab-load-error">
        <p className="settings-error" role="alert">{loadError}</p>
        <button
          type="button"
          className="settings-btn inline-flex items-center gap-1.5"
          data-testid="collab-retry"
          onClick={() => void loadStatus(false)}
        >
          <RefreshCw aria-hidden size={14} />
          <span>重试</span>
        </button>
      </div>
    );
  }

  if (status === null) return null;

  const { ideSync, mcp, overview } = status;
  const openStandardReady =
    ideSync.sharedWorkspaceReady
    && ideSync.agentSkillsReady !== false
    && ideSync.extraHostPointersReady !== false;
  const pendingChangesCount = overview.pendingBatchCount + overview.unpushedFileCount;

  return (
    <div className="collab-pane" data-testid="project-config-pane-collab">
      {/* 区 1：编辑器与规则同步 */}
      <section className="collab-section" aria-label="编辑器与规则同步" data-testid="collab-section-ide">
        <div className="collab-section__head">
          <h2 className="collab-section__title">
            <FolderSync aria-hidden size={14} />
            <span>编辑器与规则同步</span>
          </h2>
          <button
            type="button"
            className="settings-btn inline-flex items-center gap-1.5"
            disabled={loading || syncing}
            data-testid="collab-refresh-status"
            onClick={() => void loadStatus(true)}
          >
            <RefreshCw aria-hidden size={13} className={loading ? "animate-spin" : undefined} />
            <span>刷新</span>
          </button>
        </div>

        {loadError !== null && (
          <p className="collab-inline-error m-0" role="alert" data-testid="collab-refresh-error">
            刷新失败：{loadError}
          </p>
        )}

        <div className="collab-ide-grid" data-testid="collab-ide-grid">
          {ideSync.ides.map((item) => {
            const checked = selectedIdes.includes(item.ide);
            const isPrimaryDraft = primaryIdeDraft === item.ide;
            return (
              <div
                key={item.ide}
                className="collab-ide-card"
                data-selected={checked ? "true" : "false"}
                data-testid={`collab-ide-card-${item.ide}`}
              >
                <div className="collab-ide-card__top">
                  <label className="collab-ide-card__check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isReadOnly || loading || syncing}
                      data-testid={`collab-ide-check-${item.ide}`}
                      onChange={(event) => toggleIdeChecked(item.ide, event.target.checked)}
                    />
                    <span>{item.label}</span>
                  </label>
                  <button
                    type="button"
                    className="collab-primary-btn"
                    aria-pressed={isPrimaryDraft}
                    disabled={isReadOnly || loading || syncing}
                    data-testid={`collab-ide-primary-${item.ide}`}
                    onClick={() => handleSelectPrimaryIde(item.ide)}
                  >
                    <Star aria-hidden size={11} />
                    <span>{isPrimaryDraft ? "主用" : "设为主用"}</span>
                  </button>
                </div>

                <div className="collab-ide-card__bottom">
                  <span
                    className={`collab-pill ${item.synced ? "collab-pill--ok" : "collab-pill--warn"}`}
                    data-testid={`collab-ide-status-${item.ide}`}
                  >
                    {item.synced ? "已同步" : "未同步"}
                  </span>
                  {!item.synced && item.missingRelPaths.length > 0 && (
                    <span className="collab-ide-card__meta" data-testid={`collab-ide-missing-${item.ide}`}>
                      缺 {item.missingRelPaths.length} 项文件
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="collab-action-row">
          <div className="collab-action-group">
            <button
              type="button"
              className="settings-btn settings-btn--primary inline-flex items-center gap-1.5"
              disabled={isReadOnly || loading || syncing || selectedIdes.length === 0}
              data-testid="collab-sync-submit"
              onClick={() => void handleSyncIdes()}
            >
              {syncing ? <Loader2 aria-hidden size={14} className="animate-spin" /> : <FolderSync aria-hidden size={14} />}
              <span>{syncing ? "同步中…" : "同步所选编辑器"}</span>
            </button>
            {isReadOnly && (
              <span className="collab-pill collab-pill--warn" data-testid="collab-readonly-sync-hint">
                <Lock aria-hidden size={11} />
                <span>只读模式已禁写</span>
              </span>
            )}
            {syncNotice !== null && (
              <span className="collab-inline-status" role="status" data-testid="collab-sync-notice">
                {syncNotice}
              </span>
            )}
            {syncError !== null && (
              <span className="collab-inline-error" role="alert" data-testid="collab-sync-error">
                {syncError}
              </span>
            )}
          </div>
        </div>

        <p
          className={`collab-shared-note${openStandardReady ? "" : " collab-shared-note--warn"}`}
          data-ready={openStandardReady ? "true" : "false"}
          data-testid="collab-shared-entry-status"
        >
          {openStandardReady ? (
            <CheckCircle2 aria-hidden size={13} data-testid="collab-shared-entry-icon-ok" />
          ) : (
            <AlertTriangle aria-hidden size={13} data-testid="collab-shared-entry-icon-warn" />
          )}
          <span>
            通用开放标准入口（AGENTS.md、.agents/skills/ 与轻量宿主引导）：
            {openStandardReady ? "已就绪" : "待同步"}
          </span>
        </p>
      </section>

      {/* 区 2：一键复制 MCP 外部工具配置 */}
      <section className="collab-section" aria-label="一键复制 MCP 外部工具配置" data-testid="collab-section-mcp">
        <div className="collab-section__head">
          <h2 className="collab-section__title">
            <Plug aria-hidden size={14} />
            <span>MCP 外部工具配置</span>
          </h2>
          <div className="collab-btn-group" role="group" aria-label="启动方式" data-testid="collab-mcp-modes">
            <button
              type="button"
              className="collab-chip-btn"
              aria-pressed={activeMode === "bundled"}
              data-testid="collab-mcp-mode-bundled"
              onClick={() => {
                setActiveMode("bundled");
                resetCopyFeedback("mcp");
              }}
            >
              <span>随包免安装</span>
              <span className={`collab-pill ${mcp.launcher.bundled.available ? "collab-pill--ok" : "collab-pill--warn"}`}>
                {mcp.launcher.bundled.available ? "可用" : "未就绪"}
              </span>
            </button>
            <button
              type="button"
              className="collab-chip-btn"
              aria-pressed={activeMode === "global-cli"}
              data-testid="collab-mcp-mode-global-cli"
              onClick={() => {
                setActiveMode("global-cli");
                resetCopyFeedback("mcp");
              }}
            >
              <span>全局命令行</span>
              <span className={`collab-pill ${mcp.launcher.globalCli.available ? "collab-pill--ok" : "collab-pill--warn"}`}>
                {mcp.launcher.globalCli.available ? "可用" : "未安装"}
              </span>
            </button>
          </div>
        </div>

        <div className="collab-client-bar" role="group" aria-label="选择客户端" data-testid="collab-mcp-clients">
          {primaryClients.map((item) => {
            const Icon = CLIENT_ICONS[item.client] ?? Plug;
            return (
              <button
                key={item.client}
                type="button"
                className="collab-chip-btn"
                aria-pressed={activeClientConfig?.client === item.client}
                data-testid={`collab-mcp-client-${item.client}`}
                onClick={() => {
                  setActiveClient(item.client);
                  resetCopyFeedback("mcp");
                }}
              >
                <Icon aria-hidden size={13} />
                <span>{item.label}</span>
              </button>
            );
          })}
          {moreClients.length > 0 && (
            <select
              className={`collab-more-select${activeMoreClientId !== "" ? " is-active" : ""}`}
              aria-label="更多客户端"
              data-testid="collab-more-clients"
              value={activeMoreClientId}
              onChange={(event) => {
                const next = event.target.value as CollabMcpClientId | "";
                if (!next) return;
                setActiveClient(next);
                resetCopyFeedback("mcp");
              }}
            >
              <option value="">更多客户端 ({moreClients.length})</option>
              {moreClients.map((item) => (
                <option key={item.client} value={item.client}>
                  {item.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {activeVariant !== null && (
          <>
            {!activeVariant.available && (
              <div className="collab-hint-bar collab-hint-bar--warn" role="status" data-testid="collab-mcp-unavailable-hint">
                <AlertTriangle aria-hidden size={13} />
                <span>
                  {activeMode === "bundled"
                    ? "当前未检测到随包入口，可切换「全局命令行」或使用正式打包版。"
                    : "未检测到全局命令行，推荐改用「随包免安装」或先安装命令行工具。"}
                </span>
              </div>
            )}

            <div className="collab-hint-bar" data-testid="collab-mcp-path-hint">
              <span>粘贴位置：{activeVariant.configPathHint}</span>
            </div>

            {activeVariant.fields && (
              <dl className="collab-fields-grid" data-testid="collab-mcp-cherry-fields">
                <dt>名称</dt>
                <dd>{activeVariant.fields.name}</dd>
                <dt>类型</dt>
                <dd>{activeVariant.fields.type}</dd>
                <dt>命令</dt>
                <dd>{activeVariant.fields.command}</dd>
                <dt>参数</dt>
                <dd>{activeVariant.fields.args.join(" ")}</dd>
                {activeVariant.fields.env && Object.keys(activeVariant.fields.env).length > 0 && (
                  <>
                    <dt>环境变量</dt>
                    <dd>
                      {Object.entries(activeVariant.fields.env)
                        .map(([k, v]) => `${k}=${v}`)
                        .join("；")}
                    </dd>
                  </>
                )}
              </dl>
            )}

            <pre className="collab-code-box" data-testid="collab-mcp-snippet">
              <code>{activeVariant.snippet}</code>
            </pre>

            <div className="collab-action-row">
              <div className="collab-action-group">
                <button
                  type="button"
                  className="settings-btn settings-btn--primary inline-flex items-center gap-1.5"
                  data-testid="collab-mcp-copy-snippet"
                  onClick={() => void handleCopy(activeVariant.snippet, "snippet")}
                >
                  {copiedKey === "snippet" ? <Check aria-hidden size={14} /> : <ClipboardCopy aria-hidden size={14} />}
                  <span>{copiedKey === "snippet" ? "已复制配置" : "一键复制配置"}</span>
                </button>
                {activeVariant.cliCommand && (
                  <button
                    type="button"
                    className="settings-btn inline-flex items-center gap-1.5"
                    data-testid="collab-mcp-copy-cli"
                    onClick={() => void handleCopy(activeVariant.cliCommand!, "cli")}
                  >
                    {copiedKey === "cli" ? <Check aria-hidden size={13} /> : <Terminal aria-hidden size={13} />}
                    <span>{copiedKey === "cli" ? "已复制命令" : "复制终端命令"}</span>
                  </button>
                )}
                {activeVariant.fields && (
                  <button
                    type="button"
                    className="settings-btn inline-flex items-center gap-1.5"
                    data-testid="collab-mcp-copy-fields"
                    onClick={() => void handleCopy(formatCherryFieldsForCopy(activeVariant.fields!), "fields")}
                  >
                    {copiedKey === "fields" ? <Check aria-hidden size={13} /> : <ListChecks aria-hidden size={13} />}
                    <span>{copiedKey === "fields" ? "已复制字段" : "复制逐项字段"}</span>
                  </button>
                )}
              </div>
              {copyError !== null && copyError.scope === "mcp" && (
                <span className="collab-inline-error" role="alert" data-testid="collab-copy-error">
                  {copyError.message}
                </span>
              )}
            </div>
          </>
        )}
      </section>

      {/* 区 3：全步骤交接指令 */}
      <section className="collab-section" aria-label="全步骤交接指令" data-testid="collab-section-handoff">
        <div className="collab-section__head">
          <h2 className="collab-section__title">
            <Send aria-hidden size={14} />
            <span>全步骤交接指令</span>
          </h2>
          <div className="collab-badges-row" data-testid="collab-overview-badges">
            <span
              className={`collab-pill ${overview.openAnnotationCount > 0 ? "collab-pill--warn" : ""}`}
              data-testid="collab-badge-annotations"
            >
              未解决返修 {overview.openAnnotationCount}
            </span>
            <span
              className={`collab-pill ${pendingChangesCount > 0 ? "collab-pill--warn" : ""}`}
              title={`待审批次 ${overview.pendingBatchCount} · 漏推文件 ${overview.unpushedFileCount}`}
              data-testid="collab-badge-pending"
            >
              待审外部改动 {pendingChangesCount}
            </span>
            <span
              className={`collab-pill ${overview.lockedShotCount > 0 ? "collab-pill--accent" : ""}`}
              data-testid="collab-badge-locked"
            >
              手工锁定镜头 {overview.lockedShotCount}
            </span>
          </div>
        </div>

        {overview.baselineStatus === "missing" && (
          <div className="collab-hint-bar collab-hint-bar--warn" role="status" data-testid="collab-baseline-missing-hint">
            <AlertTriangle aria-hidden size={13} />
            <span>尚未建立对照原稿，交接指令已自动附带初始化命令。</span>
          </div>
        )}

        <div className="collab-handoff-bar">
          <select
            className="collab-handoff-select"
            aria-label="选择交接场景"
            value={handoffTarget}
            data-testid="collab-handoff-select"
            onChange={(event) => {
              setHandoffTarget(event.target.value as CollabHandoffTarget);
              resetCopyFeedback("handoff");
            }}
          >
            {COLLAB_HANDOFF_OPTIONS.map((option) => (
              <option key={option.target} value={option.target}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="settings-btn settings-btn--primary inline-flex items-center gap-1.5"
            disabled={handoffLoading || handoff === null}
            data-testid="collab-handoff-copy"
            onClick={() => {
              if (handoff) void handleCopy(handoff.promptText, "handoff");
            }}
          >
            {copiedKey === "handoff" ? <Check aria-hidden size={14} /> : <ClipboardCopy aria-hidden size={14} />}
            <span>{copiedKey === "handoff" ? "已复制指令" : "复制交接指令"}</span>
          </button>
          {copyError !== null && copyError.scope === "handoff" && (
            <span className="collab-inline-error" role="alert" data-testid="collab-handoff-copy-error">
              {copyError.message}
            </span>
          )}
        </div>

        {handoffLoading && (
          <div className="text-xs text-[var(--wb-ink-2)]" data-testid="collab-handoff-loading">
            正在生成交接指令…
          </div>
        )}

        {handoffError !== null && (
          <div className="collab-action-group" data-testid="collab-handoff-error">
            <span className="collab-inline-error" role="alert">{handoffError}</span>
            <button
              type="button"
              className="settings-btn inline-flex items-center gap-1"
              onClick={() => void loadHandoff(handoffTarget)}
            >
              <RefreshCw aria-hidden size={12} />
              <span>重试</span>
            </button>
          </div>
        )}

        {!handoffLoading && handoff !== null && (
          <pre className="collab-code-box collab-code-box--prompt" data-testid="collab-handoff-preview">
            {handoff.promptText}
          </pre>
        )}
      </section>
    </div>
  );
}
