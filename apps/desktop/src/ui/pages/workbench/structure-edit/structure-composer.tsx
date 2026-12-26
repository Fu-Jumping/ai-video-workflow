import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { STRUCTURE_ACTIONS, STRUCTURE_COPY, nodeLabel } from "../../../lib/structure-edit-view.js";
import type { StructureAction } from "../../../lib/structure-edit-view.js";
import type { StructureEditorController } from "./use-structure-editor.js";

const fieldClassName = "structure-edit__field";
const labelClassName = "structure-edit__label";
const controlClassName = "structure-edit__control";
const hintClassName = "structure-edit__hint";

/** 操作表单：一次只组装一个结构操作；影响范围、备份与写入都由服务端计算，界面不自行改写结构。 */
export function StructureComposer({ controller }: { controller: StructureEditorController }) {
  const { form, updateForm, nodesById, busy, readOnly } = controller;
  const locked = busy || readOnly;
  const noTargets = controller.targets.length === 0;
  return (
    <div className="structure-edit__composer" data-testid="structure-composer">
      <div className={fieldClassName}>
        <label className={labelClassName} htmlFor="structure-edit-target">{STRUCTURE_COPY.objectLabel}</label>
        <select
          id="structure-edit-target"
          className={controlClassName}
          value={form.targetId}
          onChange={(event) => controller.setTargetId(event.target.value)}
          disabled={locked}
        >
          {noTargets ? <option value="">暂无可调整对象</option> : null}
          {controller.targets.map((node) => (
            <option key={node.id} value={node.id}>{nodeLabel(nodesById, node.id)}</option>
          ))}
        </select>
      </div>
      <div className={fieldClassName}>
        <label className={labelClassName} htmlFor="structure-edit-action">{STRUCTURE_COPY.actionLabel}</label>
        <select
          id="structure-edit-action"
          className={controlClassName}
          value={form.action}
          onChange={(event) => controller.setAction(event.target.value as StructureAction)}
          disabled={locked}
        >
          {STRUCTURE_ACTIONS.map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </select>
      </div>
      {form.action === "rename" ? (
        <div className={fieldClassName}>
          <label className={labelClassName} htmlFor="structure-edit-name">{STRUCTURE_COPY.nameLabel}</label>
          <Input
            id="structure-edit-name"
            value={form.name}
            placeholder="镜头-02 特写"
            onChange={(event) => updateForm({ name: event.target.value })}
            disabled={locked}
          />
        </div>
      ) : null}
      {form.action === "set-settings" ? (
        <div className={fieldClassName}>
          <label className={labelClassName} htmlFor="structure-edit-settings">{STRUCTURE_COPY.settingsLabel}</label>
          <Input
            id="structure-edit-settings"
            value={form.settings}
            placeholder="角色/沈安、场景/修伞铺"
            onChange={(event) => updateForm({ settings: event.target.value })}
            disabled={locked}
          />
          <p className={hintClassName}>留空则清空引用</p>
        </div>
      ) : null}
      {form.action === "set-context" ? (
        <div className={fieldClassName}>
          <label className={labelClassName} htmlFor="structure-edit-context">{STRUCTURE_COPY.contextLabel}</label>
          <textarea
            id="structure-edit-context"
            className={controlClassName + " structure-edit__textarea"}
            value={form.context}
            placeholder="说明或要求（留空清空）"
            onChange={(event) => updateForm({ context: event.target.value })}
            disabled={locked}
          />
        </div>
      ) : null}
      {form.action === "add" ? (
        <>
          <div className={fieldClassName}>
            <label className={labelClassName} htmlFor="structure-edit-add-name">{STRUCTURE_COPY.nameLabel}</label>
            <Input
              id="structure-edit-add-name"
              value={form.name}
              placeholder="分镜-03 收尾"
              onChange={(event) => updateForm({ name: event.target.value })}
              disabled={locked}
            />
          </div>
          <div className={fieldClassName}>
            <label className={labelClassName} htmlFor="structure-edit-content">{STRUCTURE_COPY.contentLabel}</label>
            <textarea
              id="structure-edit-content"
              className={controlClassName + " structure-edit__textarea structure-edit__textarea--storyboard"}
              value={form.content}
              placeholder={"【画面】\n\n【台词】\n\n【声音】\n"}
              onChange={(event) => updateForm({ content: event.target.value })}
              disabled={locked}
            />
          </div>
          <div className={fieldClassName}>
            <label className={labelClassName} htmlFor="structure-edit-position">{STRUCTURE_COPY.positionLabel}</label>
            <Input
              id="structure-edit-position"
              type="number"
              min={1}
              value={form.position}
              onChange={(event) => updateForm({ position: event.target.value === "" ? "" : Number(event.target.value) })}
              disabled={locked}
            />
          </div>
        </>
      ) : null}
      {form.action === "move" ? (
        <>
          <div className={fieldClassName}>
            <label className={labelClassName} htmlFor="structure-edit-target-shot">{STRUCTURE_COPY.targetShotLabel}</label>
            <select
              id="structure-edit-target-shot"
              className={controlClassName}
              value={form.targetShotId}
              onChange={(event) => updateForm({ targetShotId: event.target.value })}
              disabled={locked}
            >
              {controller.moveTargets.map((node) => (
                <option key={node.id} value={node.id}>{nodeLabel(nodesById, node.id)}</option>
              ))}
            </select>
          </div>
          <div className={fieldClassName}>
            <label className={labelClassName} htmlFor="structure-edit-move-position">{STRUCTURE_COPY.positionLabel}</label>
            <Input
              id="structure-edit-move-position"
              type="number"
              min={1}
              value={form.position}
              onChange={(event) => updateForm({ position: event.target.value === "" ? "" : Number(event.target.value) })}
              disabled={locked}
            />
          </div>
          <p className={hintClassName}>仅改归属与顺序，每镜保留 1–6 个分镜</p>
        </>
      ) : null}
      {form.action === "delete" ? (
        <p className={hintClassName}>
          删除后不自动重绑或复审既有素材与审核记录
        </p>
      ) : null}
      <div className="structure-edit__actions">
        <Button
          type="button"
          onClick={() => { void controller.previewOperation(); }}
          disabled={!controller.canPreview}
        >
          {controller.stage === "previewing" ? STRUCTURE_COPY.previewingAction : STRUCTURE_COPY.previewAction}
        </Button>
      </div>
    </div>
  );
}
