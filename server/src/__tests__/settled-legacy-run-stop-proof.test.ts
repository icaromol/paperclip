import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { agentExecutionStopBlocker, agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping settled legacy stop proof tests: ${recoveryPostgresSupport.reason}`);
}

const systemCancellation = (reason = "Execution stopped without a recorded cancellation request") => ({
  source: "control_plane", expected: true, initiator: { type: "system" },
  reason, recordedAt: new Date().toISOString(),
});

describePostgres("settled legacy runs lost stop proof", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: Db;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("settled-legacy-stop-");
    db = createDb(temporary.connectionString);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function seed(input: {
    errorCode?: string;
    startedAt?: Date | null;
    executionStage?: string | null;
    runtimeModeResolvedAt?: Date | null;
    adapterType?: string | null;
    sessionIdAfter?: string | null;
    resultJson?: Record<string, unknown> | null;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pause",
      issuePrefix: `P${randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Orquestrador", role: "ceo",
      adapterType: "opencode_local", status: "paused", lifecycleState: "pausing",
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "cancelled",
      errorCode: input.errorCode ?? "legacy_disposition_repair_suppressed",
      startedAt: input.startedAt === undefined ? new Date(Date.now() - 60_000) : input.startedAt,
      finishedAt: new Date(), runtimeMode: "legacy",
      executionStage: input.executionStage === undefined ? "settled" : input.executionStage,
      runtimeModeResolvedAt: input.runtimeModeResolvedAt ?? null,
      sessionIdAfter: input.sessionIdAfter ?? null,
      runnerProfileJson: input.adapterType === null ? null
        : { adapterDispatch: { adapterType: input.adapterType ?? "opencode_local" } },
      resultJson: input.resultJson === undefined
        ? { cancellation: systemCancellation() }
        : input.resultJson,
    });
    return { companyId, agentId, runId };
  }

  it("proves a settled run with no execution receipt and no adapter event", async () => {
    const { agentId } = await seed({});
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("proves a settled provider-limit wait that never reached the provider", async () => {
    const { agentId } = await seed({
      errorCode: "provider_limit_wait",
      resultJson: {
        retryAt: new Date().toISOString(),
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        cancellation: systemCancellation("Waiting for the agent's provider usage limit to reset"),
      },
    });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("proves a settled run whose preparation receipt says provider work never started", async () => {
    const { agentId } = await seed({
      errorCode: "cancelled",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false,
          preparationSettledAt: new Date().toISOString() },
        cancellation: systemCancellation(),
      },
    });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("blocks a settled run that an adapter invoke event proves began", async () => {
    const { companyId, agentId, runId } = await seed({});
    await db.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: 1,
      eventType: "adapter.invoke", stream: "system", level: "info", message: "Dispatched",
      payload: { adapterType: "opencode_local" },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run that reached a provider session", async () => {
    const { agentId } = await seed({ sessionIdAfter: `ses_${randomUUID().replaceAll("-", "")}` });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run that reports provider usage", async () => {
    const { agentId } = await seed({
      resultJson: { cancellation: systemCancellation(), num_turns: 5, total_cost_usd: 0.91 },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run whose cancellation came from the provider", async () => {
    const { agentId } = await seed({
      resultJson: {
        cancellation: { source: "provider", expected: false, initiator: { type: "provider" },
          reason: "Provider errored", recordedAt: new Date().toISOString() },
      },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run with an unknown error code and no receipt", async () => {
    const { agentId } = await seed({ errorCode: "workspace_git_scan_timeout" });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run that retains a local environment lease", async () => {
    const { companyId, agentId, runId } = await seed({});
    await db.insert(environmentLeases).values({
      id: randomUUID(), companyId, heartbeatRunId: runId,
      status: "active", leasePolicy: "ephemeral", provider: "local",
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("environment_lease_unreleased");
  });

  it("blocks a run that is not settled", async () => {
    const { agentId } = await seed({ executionStage: "preparing" });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("proves a settled run whose disposition repair was suppressed", async () => {
    const { agentId } = await seed({
      resultJson: {
        cancellation: { source: "unknown", expected: false, initiator: { type: "system" },
          reason: "Execution stopped without a recorded cancellation request: Disposition repair suppressed: recorded_disposition",
          recordedAt: new Date().toISOString() },
      },
    });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("proves a settled run whose disposition repair was suppressed on a durable wait", async () => {
    const { agentId } = await seed({
      resultJson: {
        cancellation: { source: "unknown", expected: false, initiator: { type: "system" },
          reason: "Execution stopped without a recorded cancellation request: Disposition repair suppressed: durable_wait",
          recordedAt: new Date().toISOString() },
      },
    });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("blocks a settled run whose controller lease was lost", async () => {
    const { agentId } = await seed({
      errorCode: "adapter_failed",
      resultJson: {
        cancellation: { source: "controller_lease", expected: false, initiator: { type: "system" },
          reason: "Legacy controller lease lost (renewal_deadline)", recordedAt: new Date().toISOString() },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false,
          preparationSettledAt: new Date().toISOString() },
      },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run that a board operator cancelled", async () => {
    const { agentId } = await seed({
      resultJson: {
        cancellation: { source: "operator", expected: true, initiator: { type: "user" },
          reason: "Cancelled by a board operator", recordedAt: new Date().toISOString() },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false,
          preparationSettledAt: new Date().toISOString() },
      },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });

  it("blocks a settled run that carries a required workspace recovery", async () => {
    const { agentId } = await seed({
      resultJson: {
        cancellation: systemCancellation(),
        workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" },
      },
    });
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("legacy_stop_unproven");
  });
});