import { Button } from "../../../components/ui/button.js";
import { STRUCTURE_COPY, sanitizeVisibleMessage } from "../../../lib/structure-edit-view.js";

const OPERATION_FALLBACK = STRUCTURE_COPY.operationFailedTitle + "，请重试";
const LOAD_FALLBACK = "读取失败，请重试";

/** 操作级错误：只显示中文说明，不把错误码当主文案。 */
export function StructureError({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <p className="structure-edit__error" role="alert" data-testid="structure-error">
      {sanitizeVisibleMessage(message, OPERATION_FALLBACK)}
    </p>
  );
}

/** 结构读取失败：给出原因与一次重新读取，不白屏。 */
export function StructureLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="structure-edit__error-card" role="alert" data-testid="structure-edit-load-error">
      <p className="structure-edit__error-title">{STRUCTURE_COPY.loadFailedTitle}</p>
      <p className="structure-edit__error-body">{sanitizeVisibleMessage(message, LOAD_FALLBACK)}</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}
