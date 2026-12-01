import { createDb } from "@paperclipai/db";
import { isSettledLegacyRunWithoutExecution } from "../src/services/settled-legacy-run-stop-proof.ts";
import { agentExecutionStopBlocker } from "../src/services/agent-execution-stop.ts";

// Diagnostic: run the stop proof over real settled runs and report what it certifies.
// Usage: tsx scripts/validate-stop-proof.mjs  (with PAPERCLIP_TEST_DATABASE_URL set)
// It imports the services from source: the package export maps point at .ts, so a
// plain `node` run cannot resolve them and `dist/` may lag behind source.

const db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);

const runs = await db.$client`
  select r.* from heartbeat_runs r
  where r.runtime_mode = 'legacy' and r.status = 'cancelled'
    and r.finished_at is not null and r.execution_stage = 'settled'
  order by r.finished_at desc
`;

const agents = await db.$client`select id, name, status, lifecycle_state from agents`;
const agentName = new Map(agents.map((a) => [a.id, `${a.name} [${a.status}/${a.lifecycle_state}]`]));

const proven = [];
const blocked = [];
const per = {};

for (const row of runs) {
  if (!row.result_json || typeof row.result_json !== "object") row.resultJson = null;
  const shape = {
    id: row.id, companyId: row.company_id, status: row.status, finishedAt: row.finished_at,
    runtimeMode: row.runtime_mode, resultJson: row.result_json, runnerProfileJson: row.runner_profile_json,
    processPid: row.process_pid, processGroupId: row.process_group_id, processStartedAt: row.process_started_at,
    sessionIdAfter: row.session_id_after, nativeIssueId: row.native_issue_id, nativeSessionId: row.native_session_id,
    controllerLeaseExpiresAt: row.controller_lease_expires_at, executionStage: row.execution_stage,
    errorCode: row.error_code,
  };
  const ok = await isSettledLegacyRunWithoutExecution(db, shape, undefined);
  const label = agentName.get(row.agent_id) ?? row.agent_id;
  const bucket = ok ? proven : blocked;
  bucket.push(`${row.id.slice(0, 8)} ${label}`);
  const k = label;
  per[k] ??= { proven: 0, blocked: 0, agents: new Set() };
  per[k][ok ? "proven" : "blocked"]++;
}

console.log(`\n=== isSettledLegacyRunWithoutExecution sobre ${runs.length} runs settled reais ===`);
console.log(`PROVE: ${proven.length}   BLOCK: ${blocked.length}\n`);
for (const [agent, c] of Object.entries(per)) {
  if (c.proven > 0) console.log(`  PROVE  ${agent}: ${c.proven}`);
}
console.log();

const agentsWithOnlyProven = new Set(
  Object.entries(per).filter(([, c]) => c.blocked === 0).map(([a]) => a));
console.log(`=== agentes que teriam TODAS as provas ===`);
for (const a of agentsWithOnlyProven) console.log(`  ${a}: ${per[a].proven} runs provados`);

console.log(`\n=== agentes que ainda bloqueiam ===`);
for (const [agent, c] of Object.entries(per)) {
  if (c.blocked > 0) console.log(`  BLOCK  ${agent}: ${c.blocked}`);
}

await db.$client.end();
