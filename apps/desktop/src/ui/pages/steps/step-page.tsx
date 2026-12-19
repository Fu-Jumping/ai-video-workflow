// 工作流步骤页（策划与剧本 / 世界设定 / 分镜脚本 / 图片提示词 / 视频提示词 / 发布物料）：
import { useEffect, useRef } from "react";

import { Button } from "../../components/ui/button.js";
import { useMarkdownRefPulse } from "../../components/ui/ref-pulse.js";
import type { DocumentLoader, WorkspaceDocument } from "../../components/workspace/document-source.js";
import { rememberWorkspaceShot, useWorkspaceShot } from "../../components/workspace/workspace-selection.js";
import { setSettingEntityHandoff } from "../../lib/overview-generation-client.js";
import { parseShotIdFromRelPath } from "../../lib/review-peek-client.js";
import { navigate, type RouteParams, type StepRoute } from "../../lib/router.js";
import { getOpenSummary } from "../../lib/session-store.js";
import { ImagesWorkspace } from "./images-workspace.js";
import { PublishWorkspace } from "./publish-workspace.js";
import { ScriptWorkspace } from "./script-workspace.js";
import { SettingsWorkspace } from "./settings-workspace.js";
import { StoryboardWorkspace } from "./storyboard-workspace.js";
import { VideosWorkspace } from "./videos-workspace.js";

/** 按职责装配各工作流步骤工作台与材料区。 */
export function StepPage({
  step,
  params = {},
  documents,
  loadDocuments,
}: {
  step: StepRoute;
  params?: RouteParams;
  documents?: readonly WorkspaceDocument[];
  loadDocuments?: DocumentLoader;
}) {
  if (step === "publish") {
    return <StepPublishWorkspace />;
  }
  return <StepDocumentWorkspace step={step} params={params} documents={documents} loadDocuments={loadDocuments} />;
}

function StepPublishWorkspace() {
  const summary = getOpenSummary();

  return (
    <section className="step-page" data-testid="step-publish">
      {summary === null ? (
        <div className="document-empty">
          <p>请先打开项目</p>
          <Button onClick={() => navigate("open")}>打开项目</Button>
        </div>
      ) : (
        <PublishWorkspace projectRoot={summary.projectRoot} />
      )}
    </section>
  );
}

function StepDocumentWorkspace({
  step,
  params = {},
}: {
  step: Exclude<StepRoute, "publish">;
  params?: RouteParams;
  documents?: readonly WorkspaceDocument[];
  loadDocuments?: DocumentLoader;
}) {
  const summary = getOpenSummary();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const projectRoot = summary?.projectRoot ?? "__no-project__";
  useMarkdownRefPulse({ rootRef: workspaceRef, currentStep: step });

  const rememberedShot = useWorkspaceShot(projectRoot);
  const docShotId = params.document ? parseShotIdFromRelPath(params.document) : undefined;
  const resolvedShotId = params.shot ?? docShotId ?? rememberedShot;

  useEffect(() => {
    if (summary !== null && params.shot) {
      rememberWorkspaceShot(projectRoot, params.shot);
    }
  }, [params.shot, projectRoot, summary]);

  // 旧 ?document= 深链接收敛回对应专属工作台并清理冗余查询串
  useEffect(() => {
    if (params.document === undefined) return;
    const norm = params.document.replace(/\\/gu, "/");
    if (step === "settings" && norm.includes("道具清单")) {
      setSettingEntityHandoff("prop-inventory");
    }
    const nextParams: RouteParams = {};
    if (resolvedShotId !== undefined && (step === "storyboard" || step === "images" || step === "videos")) {
      nextParams.shot = resolvedShotId;
    }
    navigate(step, Object.keys(nextParams).length > 0 ? nextParams : undefined, { skipGuards: true });
  }, [params.document, resolvedShotId, step]);

  return (
    <section className="step-page" data-testid={`step-${step}`}>
      {summary === null ? (
        <div className="document-empty">
          <p>请先打开项目</p>
          <Button onClick={() => navigate("open")}>打开项目</Button>
        </div>
      ) : (
        <div ref={workspaceRef} className="step-workspace">
          <div className="step-materials">
            <div className="step-document-region">
              {step === "planning" ? (
                <ScriptWorkspace projectRoot={projectRoot} />
              ) : step === "settings" ? (
                <SettingsWorkspace projectRoot={projectRoot} />
              ) : step === "storyboard" ? (
                <StoryboardWorkspace
                  projectRoot={projectRoot}
                  {...(resolvedShotId !== undefined ? { initialShotId: resolvedShotId } : {})}
                  onShotChange={(id) => {
                    rememberWorkspaceShot(projectRoot, id);
                    navigate("storyboard", { shot: id }, { skipGuards: true });
                  }}
                />
              ) : step === "images" ? (
                <ImagesWorkspace
                  projectRoot={projectRoot}
                  {...(resolvedShotId !== undefined ? { initialShotId: resolvedShotId } : {})}
                  onShotChange={(id) => {
                    rememberWorkspaceShot(projectRoot, id);
                    navigate("images", { shot: id }, { skipGuards: true });
                  }}
                />
              ) : (
                <VideosWorkspace
                  projectRoot={projectRoot}
                  {...(resolvedShotId !== undefined ? { initialShotId: resolvedShotId } : {})}
                  onShotChange={(id) => {
                    rememberWorkspaceShot(projectRoot, id);
                    navigate("videos", { shot: id }, { skipGuards: true });
                  }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
