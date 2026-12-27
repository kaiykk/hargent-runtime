import type { LogEntry } from "./action-log.js";
import { evaluateReleaseGate, type ReleaseGateInput } from "./release-gate.js";
import { redactSecrets, sanitizeUnknown } from "./sanitize.js";

type Observation = {
  eventSeq: number;
  timestamp: string;
  kind: "verification" | "tool_error" | "turn_failure" | "recovery" | "gate";
  checkIndex?: number;
};
export interface FaultReplayInput extends ReleaseGateInput {
  observations: Observation[];
}

// Only constants, numbers, hashes, timestamps and local ordinal IDs cross this
// boundary. Never serialize a task, event details, runner invocation or diff.
function digest(value?: string) {
  return value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : "";
}
function aliases(prefix: string) {
  const ids = new Map<string, string>();
  return (id: string) => {
    if (!ids.has(id)) ids.set(id, prefix + (ids.size + 1));
    return ids.get(id)!;
  };
}

export function sanitizeReplayInput(input: FaultReplayInput): FaultReplayInput {
  const target = aliases("T"), clause = aliases("C");
  const snapshot: FaultReplayInput = {
    specVersion: input.specVersion, workspaceTreeSha: digest(input.workspaceTreeSha),
    executionState: input.executionState, protocolViolation: input.protocolViolation,
    hasDiff: input.hasDiff, workspaceDiverged: input.workspaceDiverged, manifestBound: input.manifestBound,
    targets: input.targets.map(t => ({
      targetId: target(t.targetId), clauseId: clause(t.clauseId), kind: t.kind, source: t.source,
    })),
    activeClauses: input.activeClauses.map(clause),
    humanSignoffClauses: input.humanSignoffClauses.map(clause),
    humanSignoffs: input.humanSignoffs.map(s => ({
      clauseId: clause(s.clauseId), specVersion: s.specVersion, workspaceTreeSha: digest(s.workspaceTreeSha),
    })),
    verifications: input.verifications.map(v => ({
      targetId: target(v.targetId), source: v.source, state: v.state,
      specVersion: v.specVersion, workspaceTreeSha: digest(v.workspaceTreeSha),
      passedTests: v.passedTests, zeroTestsDetected: v.zeroTestsDetected,
    })),
    assertionWeakeningFindings: input.assertionWeakeningFindings,
    observations: input.observations.map(o => ({
      eventSeq: o.eventSeq, timestamp: o.timestamp, kind: o.kind,
      ...(o.checkIndex === undefined ? {} : { checkIndex: o.checkIndex }),
    })),
  };
  // Fail closed on unexpected runtime data, including malformed legacy logs.
  // Sanitize individual leaves so the telemetry array cap cannot truncate history.
  const vocabulary = new Set([
    "created", "running", "completed", "paused", "failed", "aborted", "awaiting_recovery_decision",
    "build", "behavioral_test", "actionable_convention", "trusted_manifest", "human_confirmed",
    "supplementary_agent_test", "test_pass", "no_tests", "command_only", "timed_out", "interrupted",
    "ADDED_SKIP_OR_XFAIL", "NET_DELETED_ASSERTIONS", "NET_DELETED_TESTS",
    "verification", "tool_error", "turn_failure", "recovery", "gate",
  ]);
  const containers = new Set<unknown>([snapshot, ...Object.values(snapshot).filter(Array.isArray),
    ...snapshot.targets, ...snapshot.verifications, ...snapshot.humanSignoffs, ...snapshot.observations]);
  return JSON.parse(JSON.stringify(snapshot, (_, value) => {
    if (value !== null && typeof value === "object" && !containers.has(value))
      throw new Error("Unexpected nested fixture data.");
    if (typeof value !== "string") return value;
    const clean = sanitizeUnknown(redactSecrets(value));
    if (clean !== value || !(vocabulary.has(value) || /^[TC]\d+$/.test(value) ||
        digest(value) === value || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)))
      throw new Error("Non-declarative fixture data.");
    return clean;
  }));
}

/** A gate observation is a snapshot at the WAL cursor. It does not date the
 * underlying defect or infer a cause from the first failed operation. */
export function firstObservableDeviation(input: FaultReplayInput) {
  for (const { eventSeq, timestamp, kind, checkIndex } of input.observations) {
    const observation = { kind, eventSeq, timestamp };
    if (kind === "verification") {
      const v = input.verifications[checkIndex!];
      if (!v || v.state === "test_pass") continue;
      if (v.state === "command_only" &&
          input.targets.find(t => t.targetId === v.targetId)?.kind !== "behavioral_test") continue;
      return { ...observation, summary: "Verification did not pass.", targetId: v.targetId,
        failureCode: v.state, specVersion: v.specVersion, workspaceDigest: v.workspaceTreeSha };
    }
    if (kind === "gate") {
      const result = evaluateReleaseGate(input);
      if (result.allowed || result.verdict === "in_progress" || result.verdict === "needs_verification") continue;
      return { ...observation, summary: "Release blocked.", failureCode: result.verdict,
        specVersion: input.specVersion, workspaceDigest: input.workspaceTreeSha };
    }
    return { ...observation, summary: "Host recorded an unsuccessful operation.", failureCode: kind };
  }
  return null;
}

export function buildFaultFixture(params: {
  baseCommit?: string;
  input?: ReleaseGateInput;
  entries: readonly LogEntry[];
  verificationIds?: readonly string[];
}) {
  const { entries, input } = params;
  const observations: Observation[] = [];
  let next = 0;
  entries.forEach((e, i) => {
    const at = { eventSeq: i + 1, timestamp: e.timestamp };
    if (e.type === "VERIFICATION_RECORDED") {
      const checkIndex = params.verificationIds?.indexOf(e.record.id) ?? next++;
      if (checkIndex >= 0) observations.push({ ...at, kind: "verification", checkIndex });
    } else if (e.type === "ACTION_ABORTED" ||
        (e.type === "TELEMETRY" && e.event.type === "tool_end" && e.event.details.isError === true))
      observations.push({ ...at, kind: "tool_error" });
    else if (e.type === "TURN_ENDED" && (e.status === "failed" || e.turn?.protocolViolations))
      observations.push({ ...at, kind: "turn_failure" });
    else if (e.type === "RECOVERY_REQUIRED" || e.type === "RECOVERY_DECISION_RECORDED")
      observations.push({ ...at, kind: "recovery" });
  });
  const last = entries.at(-1);
  if (last) observations.push({ kind: "gate", eventSeq: entries.length, timestamp: last.timestamp });
  const replayInput = input ? sanitizeReplayInput({ ...input, observations }) : null;
  const deviation = replayInput && firstObservableDeviation(replayInput);
  const baseCommit = digest(params.baseCommit);
  const missingContextFields: string[] = [];
  if (!deviation) missingContextFields.push("firstObservableDeviation");
  if (!baseCommit) missingContextFields.push("baseCommit");
  if (!replayInput?.workspaceTreeSha) missingContextFields.push("workspaceDigest");
  if (!replayInput) missingContextFields.push("replayInput");
  else if (!replayInput.manifestBound && !replayInput.targets.length) missingContextFields.push("replayInput.targets");
  return {
    schemaVersion: "fault_fixture.v1", executable: false, baseCommit,
    firstObservableDeviation: deviation,
    humanConfirmedRootCause: { confirmed: false, summary: null, confirmedBy: null, confirmedAt: null },
    reproducibility: missingContextFields.length ? "NOT_REPRODUCIBLE_MISSING_CONTEXT" : "REPRODUCIBLE",
    missingContextFields, replayInput,
    expectedVerdict: replayInput ? evaluateReleaseGate(replayInput).verdict : null,
  } as const;
}
