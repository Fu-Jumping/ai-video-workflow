import { getOpenSummary } from "../../lib/session-store.js";
import type { RouteParams } from "../../lib/router.js";
import { ContentTree } from "./content-tree.js";
import { DocumentReader } from "./document-reader.js";
import type { DocumentLoader, DocumentStep, WorkspaceDocument } from "./document-source.js";
import { useWorkspaceSelection, type WorkspaceSelection } from "./workspace-selection.js";

interface Props {
  step: DocumentStep;
  params?: RouteParams;
  documents?: readonly WorkspaceDocument[];
  loadDocuments?: DocumentLoader;
  selection?: WorkspaceSelection;
}
function SelectedDocuments({ selection }: { selection: WorkspaceSelection }) {
  const summary = getOpenSummary();
  if (summary === null) return <p className="document-empty">请先打开项目</p>;
  const { current, step, projectRoot } = selection;
  const scope = `${projectRoot}\u0000${step}`;
  return (
    <div className="workspace-documents" data-testid="workspace-documents">
      <ContentTree key={scope} summary={summary} documents={selection.documents} selectedDocument={current?.id ?? null} onSelectDocument={selection.selectDocument} onSelectShot={selection.selectShot} />
      <div className="workspace-document-body">
        {selection.error !== null && <p className="document-empty text-destructive" role="alert">{selection.error}</p>}
        {selection.warnings.map((warning) => <p key={warning} className="text-body-sm text-ink-secondary">{warning}</p>)}
        {current !== null ? <DocumentReader key={`${scope}\u0000${current.id}`} documentKey={`${scope}\u0000${current.id}`} content={current.content} title={current.title} /> : (
          <p className="document-empty">{selection.loading ? "加载中…" : "暂无材料"}</p>
        )}
      </div>
    </div>
  );
}
function LoadedDocuments(props: Props) {
  const selection = useWorkspaceSelection(props);
  return <SelectedDocuments selection={selection} />;
}
/** 页面可把同一解析结果同时交给文档、媒体、生成和聊天。 */
export function WorkspaceDocuments(props: Props) {
  return props.selection ? <SelectedDocuments selection={props.selection} /> : <LoadedDocuments {...props} />;
}
