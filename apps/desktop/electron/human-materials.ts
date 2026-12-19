import { AVW_PROPOSALS_REL_DIR } from "../src/service/persist/avw-paths.js";
import { rebuildProposalProjections } from "../src/service/persist/proposal-store.js";
import { safeProjectPath, type ProjectionReceipt } from "../src/service/persist/human-projection.js";
import { rebuildTaskProjection, taskProjectionPath } from "../src/service/tasks/task-projection.js";
import { rebuildLedgerProjection, ledgerProjectionPath } from "../src/service/tasks/ledger-projection.js";

const destinations = { proposals: AVW_PROPOSALS_REL_DIR, tasks: taskProjectionPath, ledger: ledgerProjectionPath } as const;
export type MaterialKind = keyof typeof destinations;

export function materialKind(url: string): MaterialKind | null {
  return (Object.keys(destinations) as MaterialKind[]).find((key) => url === `avw-material://${key}` || url === `avw-material://${key}/`) ?? null;
}

export async function prepareHumanMaterial(projectRoot: string, kind: MaterialKind): Promise<{ target: string | null; receipts: ProjectionReceipt[] }> {
  const receipts = kind === "proposals" ? await rebuildProposalProjections(projectRoot) : [await (kind === "tasks" ? rebuildTaskProjection(projectRoot) : rebuildLedgerProjection(projectRoot))];
  if (receipts.length === 0 || receipts.some((receipt) => !receipt.ok)) return { target: null, receipts };
  return { target: await safeProjectPath(projectRoot, destinations[kind]), receipts };
}
