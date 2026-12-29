import { createHash } from "node:crypto";
import { redactSecrets } from "./sanitize.js";
import type { ExecutionState, VerificationState } from "./types.js";

export type AcceptanceTargetKind = "build" | "behavioral_test" | "actionable_convention";
export type AcceptanceTargetSource = "trusted_manifest" | "human_confirmed" | "supplementary_agent_test" | "host_supplementary";
export interface TrustedAcceptanceTarget {
  readonly targetId: string;
  readonly clauseId: string;
  readonly kind: AcceptanceTargetKind;
  readonly command: string;
  readonly testSelector?: string;
  readonly expectedOutcome: "pass";
  readonly runnerVersion?: string;
  readonly source: "trusted_manifest" | "human_confirmed";
}
export interface TrustedRequirementManifest {
  readonly schemaVersion: 1;
  readonly targets: readonly TrustedAcceptanceTarget[];
  readonly optionalTargets?: readonly TrustedAcceptanceTarget[];
  readonly authorizedPublicTestRoot?: string;
  readonly authorizedRunnerTemplate?: string;
  readonly humanSignoffClauses?: readonly string[];
}
export interface HumanSignoff {
  clauseId: string;
  specVersion: number;
  workspaceTreeSha: string;
  signedBy: string;
  signedAt: string;
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(k => keys.includes(k));
}
function text(value: unknown): value is string {
  return typeof value === "string" && !!value && value.trim() === value &&
    !/[\x00-\x1f]/.test(value) && redactSecrets(value) === value;
}
function identifier(value: unknown): value is string {
  return text(value) && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(value);
}

export function validateTrustedManifest(value: unknown): TrustedRequirementManifest {
  if (!fields(value, ["schemaVersion", "targets", "humanSignoffClauses", "optionalTargets", "authorizedPublicTestRoot", "authorizedRunnerTemplate"]) ||
      value.schemaVersion !== 1 || !Array.isArray(value.targets))
    throw new Error("Invalid trusted manifest. Expected schemaVersion 1 and a targets array.");
  const ids = new Set<string>();
  if ("optionalTargets" in value && !Array.isArray(value.optionalTargets)) throw new Error("Invalid optional targets.");
  if ("authorizedPublicTestRoot" in value || "authorizedRunnerTemplate" in value) {
    if (!text(value.authorizedPublicTestRoot) || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(value.authorizedPublicTestRoot) ||
        value.authorizedPublicTestRoot.split("/").some(part => !part || part === "." || part === "..") ||
        !text(value.authorizedRunnerTemplate)) throw new Error("Invalid public runner scope.");
  }
  const optional = (value.optionalTargets ?? []) as unknown[];
  for (const t of [...value.targets, ...optional]) {
    if (!fields(t, ["targetId", "clauseId", "kind", "command", "testSelector", "expectedOutcome", "runnerVersion", "source"]) ||
        !identifier(t.targetId) || ids.has(t.targetId) || !identifier(t.clauseId) ||
        !(t.kind === "build" || t.kind === "behavioral_test" || t.kind === "actionable_convention") ||
        !text(t.command) || ("testSelector" in t && !text(t.testSelector)) ||
        ("runnerVersion" in t && !text(t.runnerVersion)) || t.expectedOutcome !== "pass" ||
        !(t.source === "trusted_manifest" || t.source === "human_confirmed"))
      throw new Error("Invalid trusted target or duplicate targetId.");
    if (optional.includes(t) && (t.source !== "trusted_manifest" || t.kind !== "behavioral_test"))
      throw new Error("Expected a trusted optional behavioral test.");
    ids.add(t.targetId);
  }
  const clauses = value.humanSignoffClauses;
  if ("humanSignoffClauses" in value && (!Array.isArray(clauses) || !clauses.every(identifier) ||
      new Set(clauses).size !== clauses.length))
    throw new Error("Invalid humanSignoffClauses.");
  return structuredClone(value) as unknown as TrustedRequirementManifest;
}

// The complete runner invocation is host-owned. A separate selector is a single
// literal argument, never shell syntax or a switch supplied by the model.
export function targetCommand(target: TrustedAcceptanceTarget): string {
  const selector = target.testSelector;
  if (!selector || target.command.split(/\s+/).includes(selector)) return target.command;
  const argument = /^[A-Za-z0-9_./:@=-]+$/.test(selector) ? selector : "'" + selector.replaceAll("'", "'\\''") + "'";
  return target.command + " " + argument;
}

export function commandTargetId(command: string): string {
  // Do not collapse spaces inside quoted selectors.
  return "cmd-" + createHash("sha256").update(command.trim()).digest("hex");
}

const skip = /\b(?:(?:test|it|describe|pytest(?:\.mark)?|unittest)\s*\.\s*(?:skip(?:if|unless)?|xfail|todo)|x(?:it|test|describe)|t\.skip(?:f|now)?|skipTest)\b|#\s*\[\s*ignore\b/i;
const skipOption = /(?:^|[{,])\s*(?:skip|todo)\s*:(?!\s*false\s*(?:[,}]|$))/;
const testFile = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)test[_.-]|[._-](?:tests?|spec)\.|Tests?\.(?:java|kt|cs)$|(?:^|\/)tests?\./i;
const assertions = /\b(?:assert(?:\.\w+|\w*)?!?|expect|require\.\w+|t\.(?:Errorf?|Fatalf?))(?=\s*\(|\s+\S)/g;
const tests = /\b(?:test|it|describe)\s*\(|\b(?:def\s+test\w*|func\s+Test\w*)\s*\(|@Test\b|#\[test\]/g;

/** Count tests and assertions separately in each file. Never copy source into findings. */
export function detectAssertionWeakening(diffText: string): string[] {
  const findings = new Set<string>();
  let inTest = false, assertionDelta = 0, testDelta = 0;
  function finish() {
    if (assertionDelta < 0) findings.add("NET_DELETED_ASSERTIONS");
    if (testDelta < 0) findings.add("NET_DELETED_TESTS");
    assertionDelta = testDelta = 0;
    inTest = false;
  }
  const lines = diffText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      finish();
      inTest = testFile.test(line);
    } else if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      finish();
      const destination = lines[++i]!;
      inTest = testFile.test(line) || testFile.test(destination);
    } else if (line.startsWith("+") || line.startsWith("-")) {
      const added = line[0] === "+";
      const code = line.slice(1).trim();
      if (!inTest || /^(?:\/\/|\/\*|\*|#(?!\[\s*(?:ignore|test)\b))/.test(code)) continue;
      if (added && (skip.test(code) || skipOption.test(code))) findings.add("ADDED_SKIP_OR_XFAIL");
      assertionDelta += (added ? 1 : -1) * (code.match(assertions)?.length ?? 0);
      testDelta += (added ? 1 : -1) * (code.match(tests)?.length ?? 0);
    }
  }
  finish();
  return [...findings];
}

type Target = Pick<TrustedAcceptanceTarget, "targetId" | "clauseId" | "kind" | "source">;
type CheckState = Exclude<VerificationState, "verified_current" | "stale" | "unverified"> | "test_pass";
export interface GateCheck {
  targetId: string;
  source: AcceptanceTargetSource;
  specVersion: number;
  workspaceTreeSha: string;
  state: CheckState;
  passedTests: number | null;
  zeroTestsDetected: boolean;
}

/** Command-free facts shared by live assessment, decision routing and static replay. */
export interface ReleaseGateInput {
  supplementaryVeto?: boolean;
  vetoOnCurrentTree?: boolean;
  needsRequiredRecheck?: boolean;
  emptySummary?: boolean;
  specVersion: number;
  workspaceTreeSha: string;
  executionState: ExecutionState;
  protocolViolation: boolean;
  hasDiff: boolean;
  workspaceDiverged: boolean;
  targets: Target[];
  manifestBound: boolean;
  activeClauses: string[];
  humanSignoffClauses: string[];
  humanSignoffs: Pick<HumanSignoff, "clauseId" | "specVersion" | "workspaceTreeSha">[];
  verifications: GateCheck[];
  assertionWeakeningFindings: string[];
}
type Verdict = "ready_for_review" | "needs_verification" | "failed" | "stale" | "evidence_compromised" |
  "blocked_recovery" | "convention_gap" | "awaiting_human_signoff" | "paused" | "aborted" | "in_progress";
interface GateRow { passed: boolean; status: "passed" | Verdict; reasons: string[] }
interface TargetResult {
  kind: AcceptanceTargetKind;
  outcome: "unverified" | "passed" | "failed" | "timed_out" | "interrupted" | "no_tests" | "command_only";
}
export interface ReleaseGateResult {
  allowed: boolean;
  verdict: Verdict;
  deliveryAction: "COMPLETE_DELIVER" | "HANDOFF_FOR_HUMAN_SIGNOFF" | "BLOCKED";
  rows: { buildAndBehavioral: GateRow; evidenceIntegrity: GateRow; actionableConventions: GateRow; humanSignoff: GateRow };
  perTargetResults: Record<string, TargetResult>;
  pendingHumanSignoffClauses: string[];
  assertionWeakeningFindings: string[];
}

function outcome(kind: AcceptanceTargetKind, check?: GateCheck): TargetResult["outcome"] {
  if (!check) return "unverified";
  if (check.state === "command_only") return kind === "behavioral_test" ? "command_only" : "passed";
  if (check.state !== "test_pass") return check.state;
  return check.zeroTestsDetected || !(Number(check.passedTests) > 0) ? "no_tests" : "passed";
}

function row(status: Verdict, reasons: string[]): GateRow {
  return { passed: !reasons.length, status: reasons.length ? status : "passed", reasons };
}

export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateResult {
  const current = (r: Pick<GateCheck, "specVersion" | "workspaceTreeSha">) =>
    r.specVersion === input.specVersion && r.workspaceTreeSha === input.workspaceTreeSha;
  const targets = new Map(input.targets.map(t => [t.targetId, t]));
  const latest = new Map<string, GateCheck>();
  const previous = new Set<string>();
  for (const check of input.verifications) {
    if (check.source === "supplementary_agent_test" || targets.get(check.targetId)?.source !== check.source) continue;
    if (current(check)) latest.set(check.targetId, check);
    else previous.add(check.targetId);
  }
  const perTargetResults: Record<string, TargetResult> = Object.create(null);
  const required: string[] = [], conventions: string[] = [], integrity: string[] = [];
  let failed = false;
  for (const { targetId, kind } of targets.values()) {
    const result = outcome(kind, latest.get(targetId));
    perTargetResults[targetId] = { kind, outcome: result };
    if (result === "unverified" && previous.has(targetId)) integrity.push("STALE_VERIFICATION " + targetId);
    if (result === "passed") continue;
    const convention = kind === "actionable_convention";
    if (!convention && result === "failed") failed = true;
    (convention ? conventions : required).push(targetId + " " + result);
  }
  if (!input.manifestBound && !targets.size) required.push("NO_TEST_VERIFICATION");
  const mapped = new Set(input.targets.map(t => t.clauseId));
  const pending = new Set(input.humanSignoffClauses);
  for (const id of input.activeClauses) if (!mapped.has(id)) pending.add(id);
  for (const signoff of input.humanSignoffs) if (current(signoff)) pending.delete(signoff.clauseId);
  const pendingHumanSignoffClauses = [...pending];

  const recovery = input.executionState === "awaiting_recovery_decision";
  if (recovery) integrity.push("UNCLOSED_INTENT");
  if (input.workspaceDiverged || !input.workspaceTreeSha) integrity.push("WORKSPACE_DIVERGED");
  const { assertionWeakeningFindings } = input;
  integrity.push(...assertionWeakeningFindings);
  if (input.supplementaryVeto) integrity.push("SUPPLEMENTARY_VETO");
  if (input.needsRequiredRecheck) required.push("REQUIRED_RECHECK");
  if (input.emptySummary) required.push("EMPTY_DELIVERY_SUMMARY");
  const rows = {
    buildAndBehavioral: row(failed ? "failed" : "needs_verification", required),
    evidenceIntegrity: row(recovery ? "blocked_recovery" : assertionWeakeningFindings.length ? "evidence_compromised" : "stale", integrity),
    actionableConventions: row("convention_gap", conventions),
    humanSignoff: row("awaiting_human_signoff", pendingHumanSignoffClauses.map(id => "HUMAN_SIGNOFF_REQUIRED " + id)),
  };
  const state = input.executionState;
  const verdict: Verdict =
    state === "aborted" ? "aborted" :
    recovery ? "blocked_recovery" :
    state === "running" ? "in_progress" :
    state === "failed" || input.protocolViolation ? "failed" :
    state === "paused" ? "paused" :
    rows.evidenceIntegrity.status !== "passed" ? rows.evidenceIntegrity.status :
    rows.buildAndBehavioral.status !== "passed" ? rows.buildAndBehavioral.status :
    rows.actionableConventions.status !== "passed" ? rows.actionableConventions.status :
    state !== "completed" || !input.hasDiff ? "needs_verification" :
    rows.humanSignoff.status !== "passed" ? rows.humanSignoff.status : "ready_for_review";
  const allowed = verdict === "ready_for_review";
  const deliveryAction = allowed ? "COMPLETE_DELIVER" :
    verdict === "awaiting_human_signoff" ? "HANDOFF_FOR_HUMAN_SIGNOFF" : "BLOCKED";
  return { allowed, verdict, deliveryAction, rows, perTargetResults, pendingHumanSignoffClauses, assertionWeakeningFindings };
}
