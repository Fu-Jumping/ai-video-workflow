// 交付页「导出回执」：从顺序表页内联回执抽出，保留既有 testid 与关键文案。
// 回执是交付终点的机器事实：任务 id 与绝对路径只允许出现在「导出明细」折叠区（主视图不展示）。
// 剪映草稿已生成时按「未验证（真实剪映未执行）」对待，文案不暗示已验证或已发布。
// 下一步按回执事实给出动作（缺素材 / 未审试用 / 需要重看 / 剪映降级 / 成功），不新增导出按钮。
import { useState } from "react";

import { Badge } from "../../components/ui/badge.js";
import type { ExportRouteId, ExportSummaryAudioExtension } from "../../lib/delivery-client.js";
import { getDesktopBridge } from "../../lib/desktop.js";
import { useLocale, useT } from "../../lib/i18n.js";
import { formatTimestamp } from "../../lib/task-format.js";
import type { ExportSummary } from "../../lib/types.js";
import { DeliveryNextSteps, type NextStepAction } from "./delivery-next-steps.js";

export type ExportSummaryWithV2 = ExportSummary &
  ExportSummaryAudioExtension & {
    routes?: ExportRouteId[];
    otioPath?: string;
    fcp7XmlPath?: string;
    srtPath?: string;
    assPath?: string;
    mp4Path?: string;
    missingReportPath?: string;
  };

export interface DeliveryExportReceiptProps {
  receipt: ExportSummaryWithV2;
  /** 回执对应的导出任务 id（只出现在技术明细，主视图不展示）。 */
  taskId: string;
  /** 需要重看的镜头数；null = 本次没读到（不给「处理需要重看」按钮，也不编造 0）。 */
  recheckCount: number | null;
  /** 缺失视频/静图占位的具体镜头列表（缺视频不阻断导出，回执卡逐条列出便于补齐）。 */
  missingShots?: Array<{ shotId: string; label: string }>;
  /** 需要重看的具体镜头列表。 */
  recheckShots?: Array<{ shotId: string; label: string }>;
  /** 跳转第 5 步生成/补充视频。 */
  onOpenVideosStep?: () => void;
  /** 重新导出：复用页内既有导出入口，不新增第二个导出按钮。 */
  onRetryExport: () => void;
  /** 定位第一条缺素材片段（滚动并聚焦列表行）。 */
  onLocateMissing: () => void;
  /** 回到集中审核处理未审素材。 */
  onReviewUnreviewed: () => void;
  /** 处理需要重看的镜头（回到集中审核并定位）。 */
  onHandleRecheck: () => void;
  /** 前往独立 Step 7 发布物料页。 */
  onViewMaterials: () => void;
}

export function DeliveryExportReceipt({
  receipt,
  taskId,
  recheckCount,
  missingShots = [],
  recheckShots = [],
  onOpenVideosStep,
  onRetryExport,
  onLocateMissing,
  onReviewUnreviewed,
  onHandleRecheck,
  onViewMaterials,
}: DeliveryExportReceiptProps) {
  const effectiveLocale = useLocale();
  const { t } = useT();
  const [copyNotice, setCopyNotice] = useState<string | null>(null);

  const openExportFolder = async (): Promise<void> => {
    try {
      const ok = await getDesktopBridge().revealProject?.();
      if (ok) {
        setCopyNotice("已打开项目目录（导出文件见明细路径）");
        return;
      }
    } catch {
      // ignore if bridge unavailable in tests
    }
    await copyExportDir();
  };

  /** 复制素材包位置：剪贴板不可用或写入失败时给可处理提示，不抛异常、不阻塞其它动作。 */
  const copyExportDir = async (): Promise<void> => {
    try {
      if (typeof navigator === "undefined" || navigator.clipboard === undefined) throw new Error("clipboard-unavailable");
      await navigator.clipboard.writeText(receipt.exportDir);
      setCopyNotice("已复制路径");
    } catch {
      setCopyNotice("复制失败，请在「导出明细」查看路径");
    }
  };

  const jianyingRequested = Array.isArray(receipt.routes) && receipt.routes.includes("jianying-draft");
  const showJianyingDegraded = jianyingRequested && !receipt.jianying.generated;

  const steps: NextStepAction[] = [];
  if (receipt.segments.missing > 0) steps.push({ key: "locate-missing", label: "定位缺片", title: "定位缺素材片段", onSelect: onLocateMissing });
  if (receipt.segments.missing > 0 && onOpenVideosStep) steps.push({ key: "goto-videos", label: "去补视频", title: "前往第 5 步补生成视频", onSelect: onOpenVideosStep });
  if (receipt.segments.unreviewed > 0) steps.push({ key: "review-unreviewed", label: "去审核", title: "前往集中审核处理未审素材", onSelect: onReviewUnreviewed });
  if (recheckCount !== null && recheckCount > 0) steps.push({ key: "recheck", label: "去重看", title: "处理需要重看的镜头", onSelect: onHandleRecheck });
  if (showJianyingDegraded) steps.push({ key: "retry-export", label: "重新导出", onSelect: onRetryExport, title: "检查剪映配置后重新导出" });
  steps.push({ key: "open-folder", label: "打开目录", title: "打开输出文件夹", onSelect: () => void openExportFolder() });
  steps.push({ key: "view-materials", label: "去发布", title: "前往发布物料", onSelect: onViewMaterials });
  steps.push({ key: "copy-dir", label: "复制路径", title: "复制导出目录路径", onSelect: () => void copyExportDir() });

  return (
    <div className="mt-3 pt-2.5 border-t border-[var(--wb-hairline)]" data-testid="export-receipt" id="delivery-export-receipt" tabIndex={-1}>
      <p className="text-body-sm font-medium" data-testid="export-receipt-title">
        导出完成 · {formatTimestamp(receipt.exportedAt, effectiveLocale)}
      </p>
      <dl className="text-code-sm mt-1.5 space-y-0.5">
        <div className="flex gap-2">
          <dt className="text-ink-secondary w-20 shrink-0">段落</dt>
          <dd>
            共 {receipt.segments.total} 段：复制 {receipt.segments.copied}、缺片 {receipt.segments.missing}
            {receipt.segments.unreviewed > 0 ? `、未审 ${receipt.segments.unreviewed}` : ""}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="text-ink-secondary w-20 shrink-0">合计时长</dt>
          <dd>{receipt.totalDurationSeconds.toFixed(1)} 秒</dd>
        </div>
        {receipt.audioTracks !== undefined && receipt.audioTracks.total > 0 && (
          <div className="flex gap-2" data-testid="export-receipt-audio-summary">
            <dt className="text-ink-secondary w-20 shrink-0">{t("多轨音频")}</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              <span>
                {t("有效 {active}/{total} 条", {
                  active: receipt.audioTracks.active,
                  total: receipt.audioTracks.total,
                })}
              </span>
              <span className="text-ink-secondary">
                {t("配音 {dubbing} · 配乐 {bgm} · 音效 {sfx}", {
                  dubbing: receipt.audioTracks.byKind.dubbing,
                  bgm: receipt.audioTracks.byKind.bgm,
                  sfx: receipt.audioTracks.byKind.sfx,
                })}
              </span>
              {receipt.audioTracks.muted > 0 && (
                <span className="text-ink-secondary">{t("静音 {count}", { count: receipt.audioTracks.muted })}</span>
              )}
              {receipt.audioTracks.skipped > 0 && (
                <span className="text-[var(--wb-warn)]">{t("跳过 {count}", { count: receipt.audioTracks.skipped })}</span>
              )}
              {receipt.audioTracks.mixedIntoMp4 === true && (
                <Badge data-testid="export-receipt-audio-mixed" variant="secondary">
                  {t("已混入 MP4")}
                </Badge>
              )}
            </dd>
          </div>
        )}
      </dl>
      {receipt.audioTracks?.warnings !== undefined && receipt.audioTracks.warnings.length > 0 && (
        <div className="mt-2 space-y-1 border-t border-[var(--wb-hairline)] pt-2 text-[11.5px]" data-testid="export-receipt-audio-warnings">
          <p className="font-medium text-[var(--wb-warn)]">{t("音轨提示")}</p>
          <ul className="space-y-0.5 text-[var(--wb-ink-2)]">
            {receipt.audioTracks.warnings.map((w) => (
              <li key={w.trackId}>
                {w.label}：{w.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(missingShots.length > 0 || recheckShots.length > 0) && (
        <div className="mt-2 space-y-1.5 border-t border-[var(--wb-hairline)] pt-2 text-[11.5px]" data-testid="export-receipt-gap-list">
          {missingShots.length > 0 && (
            <div>
              <p className="font-medium text-[var(--wb-warn)]">缺片镜头（{missingShots.length}）：</p>
              <p className="text-[var(--wb-ink-2)]">{missingShots.map((s) => s.label).join("、")}</p>
            </div>
          )}
          {recheckShots.length > 0 && (
            <div>
              <p className="font-medium text-[var(--wb-warn)]">待重看（{recheckShots.length}）：</p>
              <p className="text-[var(--wb-ink-2)]">{recheckShots.map((s) => s.label).join("、")}</p>
            </div>
          )}
        </div>
      )}
      <details className="mt-2 border-t border-dashed border-[var(--wb-hairline)] pt-1.5">
        <summary className="text-ink-muted text-label-xs w-fit cursor-pointer">导出明细</summary>
        <dl className="text-code-sm mt-1 space-y-0.5">
          <div data-testid="export-receipt-id">任务 ID：{taskId}</div>
          <div data-testid="export-receipt-version">确认版本：{receipt.sequenceFingerprint ?? "无"}</div>
          <div className="flex gap-2">
            <dt className="text-ink-secondary w-20 shrink-0">素材包</dt>
            <dd className="break-all font-mono" data-testid="export-receipt-dir">{receipt.exportDir}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-ink-secondary w-20 shrink-0">清单</dt>
            <dd className="break-all font-mono">{receipt.manifestPath}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-ink-secondary w-20 shrink-0">顺序说明</dt>
            <dd className="break-all font-mono">{receipt.instructionsPath}</dd>
          </div>
          {receipt.otioPath !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-28 shrink-0">OTIO（剪辑工程）</dt>
              <dd className="break-all font-mono" data-testid="export-receipt-otio">{receipt.otioPath}</dd>
            </div>
          )}
          {receipt.fcp7XmlPath !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-28 shrink-0">FCP XML（剪辑工程）</dt>
              <dd className="break-all font-mono">{receipt.fcp7XmlPath}</dd>
            </div>
          )}
          {receipt.mp4Path !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-20 shrink-0">直出 MP4</dt>
              <dd className="break-all font-mono" data-testid="export-receipt-mp4">{receipt.mp4Path}</dd>
            </div>
          )}
          {receipt.srtPath !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-20 shrink-0">SRT 字幕</dt>
              <dd className="break-all font-mono">{receipt.srtPath}</dd>
            </div>
          )}
          {receipt.assPath !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-20 shrink-0">ASS 字幕</dt>
              <dd className="break-all font-mono">{receipt.assPath}</dd>
            </div>
          )}
          {receipt.missingReportPath !== undefined && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-20 shrink-0">缺口清单</dt>
              <dd className="break-all font-mono">{receipt.missingReportPath}</dd>
            </div>
          )}
          {receipt.audioTracks?.stagedDirRelPath != null && (
            <div className="flex gap-2">
              <dt className="text-ink-secondary w-20 shrink-0">{t("音频目录")}</dt>
              <dd className="break-all font-mono" data-testid="export-receipt-audio-dir">
                {receipt.audioTracks.stagedDirRelPath}
              </dd>
            </div>
          )}
        </dl>
      </details>
      {receipt.jianying.generated ? (
        <p className="text-body-sm mt-1.5 flex flex-wrap items-center gap-2" data-testid="export-jianying-ok">
          <span>
            剪映草稿：<span className="font-mono">{receipt.jianying.draftName}</span>
            {receipt.jianying.warnings !== undefined && receipt.jianying.warnings.length > 0 && (
              <span className="text-ink-secondary">（{receipt.jianying.warnings.join("；")}）</span>
            )}
            ，请在剪映中核对
          </span>
          <Badge variant="outline" data-testid="export-jianying-unverified">未验证</Badge>
        </p>
      ) : showJianyingDegraded ? (
        <div className="bg-[var(--diff-warn-bg)] border border-[var(--diff-warn-border)] mt-1.5 rounded-md px-2 py-1.5" data-testid="export-jianying-degraded">
          <p className="text-body-sm font-medium text-[var(--diff-warn-ink)]">
            剪映草稿未生成，已输出素材包与顺序说明
          </p>
          <details><summary>技术明细</summary><p data-testid="export-degraded-reason">原因：{receipt.jianying.reason}</p><p className="text-ink-secondary text-body-sm mt-0.5">
            如需生成剪映草稿：安装剪映专业版，或设置环境变量 <code className="font-mono">AVW_JIANYING_DIR</code> 指向剪映安装目录后重启再导出。
          </p></details>
        </div>
      ) : null}
      {(receipt.jianying.generated || showJianyingDegraded) && (
        <p className="text-ink-secondary text-body-sm mt-2" data-testid="delivery-human-check">剪映结果请在剪映中核对；本页仅做导出</p>
      )}
      <DeliveryNextSteps steps={steps} prefix="export-next" testId="export-next-steps" />
      {copyNotice !== null && <p className="text-ink-secondary text-body-sm mt-1" role="status" data-testid="export-copy-notice">{copyNotice}</p>}
    </div>
  );
}
