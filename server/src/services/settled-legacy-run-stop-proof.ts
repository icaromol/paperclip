import { and, eq } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { executionStartedEventPredicate, isPreDispatchResourceWait } from "./pre-dispatch-execution-evidence.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { readRunCancellation } from "./run-cancellation.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "status" | "finishedAt" | "runtimeMode" | "resultJson" | "runnerProfileJson" |
  "processPid" | "processGroupId" | "processStartedAt" | "sessionIdAfter" | "nativeIssueId" | "nativeSessionId" |
  "controllerLeaseExpiresAt" | "executionStage" | "errorCode">;
type Coordinator = typeof nativeRunFinalizations.$inferSelect;

const NATIVE_PROFILE_KEYS = ["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace",
  "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"] as const;

const PROVIDER_USAGE_KEYS = ["num_turns", "total_cost_usd", "modelUsage", "model_usage_since_last_result"] as const;

const SYSTEM_CANCELLATION_ERROR_CODES = new Set([
  "legacy_disposition_repair_suppressed",
  "cancelled",
  "provider_limit_wait",
]);

const SUPPRESSED_DISPOSITION_PREFIX = "Execution stopped without a recorded cancellation request: Disposition repair suppressed:";

function isRecordedSuppressedDisposition(cancellation: { reason?: unknown; initiator?: { type?: unknown } } | null): boolean {
  return cancellation?.initiator?.type === "system" &&
    typeof cancellation.reason === "string" && cancellation.reason.startsWith(SUPPRESSED_DISPOSITION_PREFIX);
}

function hasProviderUsageReceipt(result: Record<string, unknown> | null | undefined): boolean {
  if (!result) return false;
  return PROVIDER_USAGE_KEYS.some(key => result[key] != null);
}

export async function isSettledLegacyRunWithoutExecution(db: Db, run: Run, coordinator: Coordinator | undefined): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.finishedAt || coordinator) return false;
  if (run.executionStage !== "settled") return false;
  if (run.processPid || run.processGroupId || run.processStartedAt) return false;
  if (run.sessionIdAfter || run.nativeIssueId || run.nativeSessionId) return false;
  if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return false;
  if (hasWorkspaceRestoreFailure(run.resultJson) || hasRequiredWorkspaceRecovery(run.resultJson)) return false;
  if (NATIVE_PROFILE_KEYS.some(key => run.runnerProfileJson?.[key] != null)) return false;
  if (hasProviderUsageReceipt(run.resultJson)) return false;
  const cancellation = readRunCancellation(run.resultJson);
  const suppressedDisposition = isRecordedSuppressedDisposition(cancellation as { reason?: unknown; initiator?: { type?: unknown } } | null);
  if (cancellation?.expected !== true || cancellation.initiator.type !== "system") {
    if (!suppressedDisposition) return false;
  }
  const receipt = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  const preparationSettled = receipt?.kind === "bootstrap" && receipt.providerWorkStarted === false &&
    typeof receipt.preparationSettledAt === "string";
  const resourceWait = isPreDispatchResourceWait({
    runtimeMode: run.runtimeMode, status: run.status, errorCode: run.errorCode, resultJson: run.resultJson,
  });
  const noReceipt = receipt === undefined || receipt === null;
  if (!preparationSettled && !resourceWait && !noReceipt) return false;
  if (noReceipt && !SYSTEM_CANCELLATION_ERROR_CODES.has(run.errorCode ?? "")) return false;
  const [execution] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
    executionStartedEventPredicate(),
  )).limit(1);
  if (execution) return false;
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
  ));
  return !leases.some(lease => lease.provider === "local"
    ? !lease.releasedAt || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed"
    : !hasRemoteTerminationReceipt(lease));
}
