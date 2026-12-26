// 工作流步骤页（策划与剧本 / 世界设定 / 分镜与镜头 / 关键帧生成 / 视频生成 / 发布物料）：
import { lazy, Suspense, useEffect, useRef } from "react";

import { Button } from "../../components/ui/button.js";
import { useMarkdownRefPulse } from "../../components/ui/ref-pulse.js";
import type { DocumentLoader, WorkspaceDocument } from "../../components/workspace/document-source.js";
import { rememberWorkspaceShot, useWorkspaceShot } from "../../components/workspace/workspace-selection.js";
import { parseShotIdFromRelPath } from "../../lib/review-peek-client.js";
import { navigate, type RouteParams, type StepRoute } from "../../lib/router.js";
import { getOpenSummary } from "../../lib/session-store.js";

// U-224: 各步骤重型工作台按需懒加载拆包，减轻首屏单包体积。
const ScriptWorkspace = lazy(() => import("./script-workspace.js").then((m) => ({ default: m.ScriptWorkspace })));
const SettingsWorkspace = lazy(() => import("./settings-workspace.js").then((m) => ({ default: m.SettingsWorkspace })));
const StoryboardWorkspace = lazy(() => import("./storyboard-workspace.js").then((m) => ({ default: m.StoryboardWorkspace })));
const ImagesWorkspace = lazy(() => import("./images-workspace.js").then((m) => ({ default: m.ImagesWorkspace })));
const VideosWorkspace = lazy(() => import("./videos-workspace.js").then((m) => ({ default: m.VideosWorkspace })));
const PublishWorkspace = lazy(() => import("./publish-workspace.js").then((m) => ({ default: m.PublishWorkspace })));

const stepSuspenseFallback = (
  <div
    className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
    role="status"
    aria-live="polite"
    data-testid="step-suspense-fallback"
  >
    加载中…
  </div>
);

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
        <Suspense fallback={stepSuspenseFallback}>
          <PublishWorkspace projectRoot={summary.projectRoot} />
        </Suspense>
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
              <Suspense fallback={stepSuspenseFallback}>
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
              </Suspense>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
