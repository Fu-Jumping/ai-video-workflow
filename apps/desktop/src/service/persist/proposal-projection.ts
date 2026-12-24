import type { ProposalRecord } from "./proposal-store.js";
import { humanText, projectionNotice } from "./human-projection.js";

export function renderProposal(record: ProposalRecord): string {
  const result = record.writeResult;
  const written = result?.files.filter((file) => file.status === "written").length ?? 0;
  const state = result?.rolledBack ? "已恢复（撤回写入）" : written > 0 && result?.status !== "written" ? "部分完成" : result?.status === "conflict" ? "存在冲突" : result?.status === "failed" ? "写入失败" : result?.status === "written" ? "已应用" : record.status === "archived" ? "已拒绝或归档（未应用）" : record.status === "applying" ? "正在写入" : record.status === "stale" ? "已过期" : "待确认";
  const lines = ["# 修改提案", "", projectionNotice, "状态：" + state, ...(record.staleReason ? ["过期原因：" + record.staleReason] : []), "版本：" + record.version, "创建：" + record.createdAt, "更新：" + record.updatedAt, "", "## 创作诉求", "", record.origin.userMessage, "", record.origin.agentRestatement, "", "目标：" + record.requirements.newGoal];
  for (const conflict of record.requirements.conflicts) lines.push("", "冲突：" + conflict.description + (conflict.needsDecision ? "（待确认）" : ""));
  lines.push("", "## 逐项确认与回执", "");
  const status = { written: "已写入", conflict: "存在冲突", failed: "失败", skipped: "未写入" };
  record.targets.forEach((target, index) => {
    const receipt = result?.files.find((file) => file.relPath === target.relPath);
    lines.push("### 修改 " + (index + 1), "", "材料：" + target.relPath, "确认：" + (target.confirmation.confirmed ? "已确认" : "待确认"), "回执：" + (receipt ? status[receipt.status] : "尚未写入"), "原因：" + target.reason, "", "原文：", "", target.anchor.oldText, "", "建议改为：", "", target.newText);
    if (receipt?.reason) lines.push("", "说明：" + receipt.reason);
  });
  if (result?.rolledBack) lines.push("", "恢复时间：" + result.rolledBack.at, "恢复核验：" + (result.rolledBack.verified ? "已核验" : "未验证"));
  if (result?.refresh) lines.push("", "写后检查：" + (result.refresh.assemble.ok && result.refresh.verify.ok ? "通过" : "需要重看"));
  if (record.discussion.length) lines.push("", "## 讨论", "", ...record.discussion.map((entry) => entry.at + "：" + entry.text));
  lines.push("", "## 技术明细", "", "提案定位：" + record.id, "机器文件：" + record.id + ".proposal.json", "历史标记：" + (record.flags.join("、") || "无"), "", "阅读与审核以应用内当前机器事实为准。", "");
  return humanText(lines.join("\n"));
}
