// Step 6 导出预检与三条零转场路线选择面板：
// - 分级展示红灯阻断 vs 黄灯确认；
// - 缺视频策略选项（静图顶位完整粗剪 vs 跳过缺片仅拼已有视频并输出缺口清单）严格仅在 missingCount > 0 时渲染；
// - 纯未审或待重看时不冗余展示缺片处理选项；
// - 动作按钮 <= 4 汉字右对齐。
import { AlertTriangle, CheckCircle2, Film, XCircle } from "lucide-react";

import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Input } from "../../components/ui/input.js";
import type { ExportPreflightReport, ExportRouteId, MissingClipStrategy } from "../../lib/delivery-client.js";
import { useT } from "../../lib/i18n.js";

export interface ExportRouteSelection {
  routes: ExportRouteId[];
  missingStrategy: MissingClipStrategy;
  burnSubtitles: boolean;
  ffmpegPath: string;
}

export function ExportPreflightPanel({
  selection,
  onChangeSelection,
  preflight,
  preflightLoading,
  preflightError = null,
  onRunPreflight,
  onTriggerExport,
  exportDisabled,
  triggerTitle,
}: {
  selection: ExportRouteSelection;
  onChangeSelection: (next: ExportRouteSelection) => void;
  preflight: ExportPreflightReport | null;
  preflightLoading: boolean;
  preflightError?: string | null;
  onRunPreflight: () => void;
  onTriggerExport: () => void;
  exportDisabled: boolean;
  triggerTitle?: string;
}) {
  const { t } = useT();
  const toggleRoute = (route: ExportRouteId) => {
    const exists = selection.routes.includes(route);
    const nextRoutes = exists ? selection.routes.filter((r) => r !== route) : [...selection.routes, route];
    if (nextRoutes.length === 0) return;
    onChangeSelection({ ...selection, routes: nextRoutes });
  };

  const blockedByPreflight =
    preflightLoading || preflightError !== null || (preflight !== null && !preflight.canProceed);
  const audioWarnings = preflight?.audioWarnings ?? [];
  const audioWarningIds = new Set(audioWarnings.map((w) => w.id));
  const generalWarnings = (preflight?.warnings ?? []).filter((w) => !audioWarningIds.has(w.id));
  const audioSummary = preflight?.audioSummary;
  const audioIssueCount = (audioSummary?.missing ?? 0) + (audioSummary?.unreadable ?? 0);

  return (
    <div className="space-y-3" data-testid="export-preflight-panel">
      {/* 三路线勾选 */}
      <div className="flex flex-wrap items-center gap-3 text-body-sm">
        <label
          className="flex items-center gap-1.5"
          title={
            selection.routes.includes("cross-platform") && selection.routes.length <= 1
              ? "至少保留一条导出路线"
              : "包含通用剪辑工程（OTIO / FCP7 XML）与双语字幕"
          }
        >
          <input
            checked={selection.routes.includes("cross-platform")}
            data-testid="route-cross-platform"
            disabled={selection.routes.includes("cross-platform") && selection.routes.length <= 1}
            onChange={() => toggleRoute("cross-platform")}
            type="checkbox"
          />
          <span>跨平台交付包</span>
        </label>
        <label
          className="flex items-center gap-1.5"
          title={selection.routes.includes("ffmpeg-mp4") && selection.routes.length <= 1 ? "至少保留一条导出路线" : undefined}
        >
          <input
            checked={selection.routes.includes("ffmpeg-mp4")}
            data-testid="route-ffmpeg-mp4"
            disabled={selection.routes.includes("ffmpeg-mp4") && selection.routes.length <= 1}
            onChange={() => toggleRoute("ffmpeg-mp4")}
            type="checkbox"
          />
          <span>直出 MP4</span>
        </label>
        <label
          className="flex items-center gap-1.5"
          title={selection.routes.includes("jianying-draft") && selection.routes.length <= 1 ? "至少保留一条导出路线" : undefined}
        >
          <input
            checked={selection.routes.includes("jianying-draft")}
            data-testid="route-jianying-draft"
            disabled={selection.routes.includes("jianying-draft") && selection.routes.length <= 1}
            onChange={() => toggleRoute("jianying-draft")}
            type="checkbox"
          />
          <span>剪映草稿</span>
        </label>
      </div>

      {/* 路线 2 专属：字幕烧录与外部 FFmpeg 路径指认 */}
      {selection.routes.includes("ffmpeg-mp4") && (
        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-[var(--wb-hairline)] text-label-xs">
          <label className="flex items-center gap-1.5">
            <input
              checked={selection.burnSubtitles}
              data-testid="ffmpeg-burn-subtitles"
              onChange={(e) => onChangeSelection({ ...selection, burnSubtitles: e.target.checked })}
              type="checkbox"
            />
            <span>烧录双语字幕</span>
          </label>
          <div className="flex flex-1 items-center gap-1.5 min-w-52">
            <Film aria-hidden className="text-ink-muted shrink-0" size={14} />
            <Input
              aria-label="自定义 FFmpeg 可执行路径"
              className="h-7 text-label-xs"
              data-testid="ffmpeg-path-input"
              onChange={(e) => onChangeSelection({ ...selection, ffmpegPath: e.target.value })}
              placeholder="留空使用内置 FFmpeg"
              value={selection.ffmpegPath}
            />
          </div>
        </div>
      )}

      {/* 预检分级结果 */}
      {preflight !== null && (
        <div className="space-y-2 border-t border-[var(--wb-hairline)] pt-2 text-body-sm" data-testid="preflight-report">
          <div className="flex flex-wrap items-center gap-2">
            {preflight.canProceed ? (
              <Badge variant="secondary" data-testid="preflight-status-badge">
                <CheckCircle2 aria-hidden className="mr-1 inline" size={12} />
                可导出
              </Badge>
            ) : (
              <Badge variant="destructive" data-testid="preflight-status-badge">
                <XCircle aria-hidden className="mr-1 inline" size={12} />
                有阻断
              </Badge>
            )}
            <span className="text-ink-secondary text-label-xs">
              {preflight.totalUsages} 段 · 视频 {preflight.summary?.readyVideoCount ?? 0} · 静图 {preflight.summary?.stillCount ?? 0} · 缺片 {preflight.missingCount}
            </span>
          </div>

          {audioSummary !== undefined && audioSummary.total > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-label-xs text-ink-secondary" data-testid="preflight-audio-summary">
              <span>{t("音轨 {active}/{total}", { active: audioSummary.active, total: audioSummary.total })}</span>
              <span>
                {t("配音 {dubbing} · 配乐 {bgm} · 音效 {sfx}", {
                  dubbing: audioSummary.byKind.dubbing,
                  bgm: audioSummary.byKind.bgm,
                  sfx: audioSummary.byKind.sfx,
                })}
              </span>
              {audioSummary.muted > 0 && <span>{t("静音 {count}", { count: audioSummary.muted })}</span>}
              {audioIssueCount > 0 && (
                <span className="text-[var(--wb-warn)]">{t("异常 {count}", { count: audioIssueCount })}</span>
              )}
            </div>
          )}

          {preflight.blockers.length > 0 && (
            <ul className="space-y-1" data-testid="preflight-blockers">
              {preflight.blockers.map((b) => (
                <li className="text-destructive flex items-start gap-1.5 text-body-sm" key={b.id}>
                  <XCircle className="mt-0.5 shrink-0" size={14} />
                  <span>{b.message}</span>
                </li>
              ))}
            </ul>
          )}

          {generalWarnings.length > 0 && (
            <ul className="space-y-1" data-testid="preflight-warnings">
              {generalWarnings.map((w) => (
                <li className="flex items-start gap-1.5 text-[var(--wb-warn)] text-body-sm" key={w.id}>
                  <AlertTriangle className="mt-0.5 shrink-0" size={14} />
                  <span>{w.message}</span>
                </li>
              ))}
            </ul>
          )}

          {audioWarnings.length > 0 && (
            <div className="space-y-1 border-t border-[var(--wb-hairline)] pt-1.5" data-testid="preflight-audio-warnings">
              <p className="text-label-xs font-medium text-[var(--wb-warn)]">{t("音轨提醒")}</p>
              <ul className="space-y-1">
                {audioWarnings.map((w) => (
                  <li className="flex items-start gap-1.5 text-[var(--wb-warn)] text-body-sm" key={w.id}>
                    <AlertTriangle className="mt-0.5 shrink-0" size={14} />
                    <span>{w.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 严格门槛：只有确实存在缺视频时才展示缺片处理选择；无缺片仅未审/待重看不冗余展示 */}
          {preflight.needsMissingStrategyChoice && (
            <div className="space-y-1.5 border-t border-[var(--wb-hairline)] pt-2" data-testid="preflight-missing-strategy">
              <p className="text-label-xs font-medium">缺视频处理</p>
              <div className="flex flex-wrap gap-4 text-body-sm">
                <label className="flex items-center gap-1.5">
                  <input
                    checked={selection.missingStrategy === "still-placeholder"}
                    data-testid="strategy-still-placeholder"
                    name="missingStrategy"
                    onChange={() => onChangeSelection({ ...selection, missingStrategy: "still-placeholder" })}
                    type="radio"
                  />
                  <span>静图/黑卡占位</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    checked={selection.missingStrategy === "skip-missing"}
                    data-testid="strategy-skip-missing"
                    name="missingStrategy"
                    onChange={() => onChangeSelection({ ...selection, missingStrategy: "skip-missing" })}
                    type="radio"
                  />
                  <span>跳过缺片并列清单</span>
                </label>
              </div>
            </div>
          )}
        </div>
      )}

      {preflightError !== null && (
        <div
          className="rounded-md border border-[var(--wb-danger)]/40 bg-[var(--diff-del-bg)] px-2.5 py-2 text-[11.5px] text-[var(--wb-danger)]"
          data-testid="preflight-error"
          role="alert"
        >
          预检失败：{preflightError}
        </div>
      )}

      {/* 右对齐操作钮（<= 4 汉字） */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button data-testid="export-preflight-btn" disabled={preflightLoading} onClick={onRunPreflight} size="sm" variant="outline">
          {preflightLoading ? "预检中…" : "导出预检"}
        </Button>
        <Button
          data-testid="export-trigger"
          disabled={exportDisabled || blockedByPreflight}
          onClick={onTriggerExport}
          size="sm"
          title={triggerTitle}
          variant="default"
        >
          开始导出
        </Button>
      </div>
    </div>
  );
}
