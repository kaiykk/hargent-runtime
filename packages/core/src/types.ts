import type { AcceptanceTargetKind, AcceptanceTargetSource, HumanSignoff, ReleaseGateResult, TrustedRequirementManifest } from "./release-gate.js";

export type CompletionPreview = Exclude<ReleaseGateResult["deliveryAction"], "BLOCKED">;

export interface Finalization {
  specVersion: number;
  workspaceTreeSha: string;
  priorDeliverableR4OnTree: CompletionPreview;
  finalizeOnlyArmedOnTree: boolean;
  consumed: boolean;
}

export type TaskLifecycleStatus =
  | "created"
  | "running"
  | "paused"
  | "awaiting_recovery_decision"
  | "awaiting_input"
  | "failed"
  | "aborted";

export type TurnKind = "initial" | "followup" | "review" | "resume";

export type TurnStopReason =
  | "completed"
  | "paused_signal"
  | "paused_max_turns"
  | "paused_escalation"
  | "paused_budget_limit"
  | "paused_request_limit"
  | "paused_timeout"
  | "aborted"
  | "protocol_violation"
  | "error";

export type TurnErrorCategory =
  | "upstream_budget_exceeded"
  | "local_budget_limit"
  | "local_request_limit"
  | "protocol_violation"
  | "upstream_auth"
  | "upstream_rate_limit"
  | "upstream_server"
  | "upstream_stream_error"
  | "upstream_unreachable"
  | "upstream_http_error"
  | "model_error"
  | "model_aborted"
  | "runtime_error";

export type RequirementKind = "initial" | "constraint" | "review";

export interface TaskRequirement {
  id: string;
  turn: number;
  kind: RequirementKind;
  text: string;
  status: "active" | "addressed" | "superseded";
  addedAt: string;
  addressedAt?: string;
}

export type VerificationOutcome = "passed" | "failed" | "timeout" | "no_tests" | "interrupted" | "error";

export type VerificationKind = "test_suite" | "command_only";

export type VerificationInterruptSignal = "SIGINT" | "SIGTERM" | "ABORT";

export interface VerificationRecord {
  streamComplete?: boolean;
  rawOutputBytes?: number;
  rawOutputDigest?: string;
  assertionErrorDetected?: boolean;
  checkOutcome?: SupplementaryOutcome;
  checkDigest?: string;
  failureSignature?: string;
  postWorkspaceDigest?: string;
  postCodeTreeDigest?: string;
  containerStopConfirmed?: boolean;
  snapshotCleaned?: boolean;
  targetId?: string;
  targetKind?: AcceptanceTargetKind;
  targetSource?: AcceptanceTargetSource;
  workspaceTreeSha?: string;
  specVersion?: number;
  id: string;
  timestamp: string;
  command: string;
  workspaceDigest: string;
  /** Trace fingerprint of the isolated verification tree before command execution. */
  codeTreeDigest?: string;
  /** Pre-copy expected workspace digest recorded when copied snapshot diverged before execution. */
  expectedWorkspaceDigest?: string;
  /** True when the copied verification snapshot digest did not match the pre-copy workspace digest. */
  snapshotMismatch?: boolean;
  /** Digest of active requirements at verification time; absent on legacy records. */
  requirementsDigest?: string;
  /** Distinguishes recognized test-suite pass from generic exit-0 command execution. */
  verificationKind?: VerificationKind;
  exitCode: number | null;
  timedOut: boolean;
  interrupted?: boolean;
  interruptedSignal?: VerificationInterruptSignal;
  durationMs: number;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests?: number;
  zeroTestsDetected: boolean;
  outcome: VerificationOutcome;
  outputSnippet: string;
}

export interface TurnRecord {
  turnNumber: number;
  kind: TurnKind;
  userPrompt: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stopReason: TurnStopReason;
  errorCategory?: TurnErrorCategory;
  agentTurns: number;
  toolCalls: number;
  toolErrors: number;
  workspaceDigestBefore: string;
  workspaceDigestAfter: string;
  changedFiles: string[];
  assistantSummary: string;
  protocolViolations: number;
  errorMessage?: string;
}

export interface SourceRepoSnapshot {
  repoPath: string;
  baseCommit: string;
  dirtyAtStart: boolean;
  dirtyFilesAtStart: string[];
  initMode: "head" | "snapshot_dirty";
}

export interface SourceDriftInfo {
  currentHead: string | null;
  headChanged: boolean;
  currentDirtyFiles: string[];
  overlappingDirtyFiles: string[];
  warning?: string;
}

export interface TaskRecord {
  /** Source provenance may belong to a different machine after restore. */
  detachedSource?: boolean;
  dynamicDecision?: boolean;
  /** Derived from the ordered WAL, not from final workspace bytes. */
  staleVerificationIds?: string[];
  policy?: import("./decision-engine.js").DecisionPolicy;
  localBudget?: { maxRequests: number; maxWallSec: number; maxCostUsd?: number; maxOutputTokens?: number };
  trustedManifest?: TrustedRequirementManifest;
  humanSignoffs?: HumanSignoff[];
  specVersion?: number;
  readOnlyTurn?: boolean;
  workspaceRoot?: { dev: string; ino: string };
  writePolicy?: import("./write-authorization.js").HostWritePolicy;
  schemaVersion: 1;
  taskId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: TaskLifecycleStatus;
  pauseReason?: string;
  source: SourceRepoSnapshot;
  workspacePath: string;
  workspaceBaseCommit: string;
  lastKnownWorkspaceFingerprint: string;
  dockerImage: string;
  containerWorkdir: string;
  model: string;
  requiredEffort: string;
  upstreamMode: "production" | "local_test_gateway";
  copyDeps: boolean;
  activePid?: number;
  requirements: TaskRequirement[];
  turns: TurnRecord[];
  verifications: VerificationRecord[];
  protocolViolationsTotal: number;
  excludedSensitiveFiles: string[];
  /** Structured record of the most recent explicitly adopted external workspace change (never raw notes). */
  lastAdoptedExternalChange?: {
    adoptedAt: string;
    previousDigest: string;
    adoptedDigest: string;
  };
  piSessionFile: string;
  notes: string[];
}

export type ExecutionState =
  | "created"
  | "running"
  | "completed"
  | "paused"
  | "awaiting_recovery_decision"
  | "failed"
  | "aborted";

export type VerificationState =
  | "unverified"
  | "verified_current"
  | "command_only"
  | "stale"
  | "failed"
  | "timed_out"
  | "no_tests"
  | "interrupted";

export type ReviewReadiness = ReleaseGateResult["verdict"] | "awaiting_recovery_decision";

export type VerificationApplicability =
  | "applicable_current_tests"
  | "applicable_command_only"
  | "stale"
  | "not_applicable_failed"
  | "not_applicable_timed_out"
  | "not_applicable_no_tests"
  | "not_applicable_interrupted"
  | "unverified"
  | "unknown";

export type VerificationInvalidationReason =
  | "workspace_changed"
  | "requirements_changed"
  | "missing_requirements_digest"
  | "workspace_diverged"
  | "command_only_no_test_summary"
  | "verification_failed"
  | "verification_timed_out"
  | "verification_no_tests"
  | "verification_interrupted"
  | "snapshot_mismatch"
  | "no_verification_recorded"
  | "current_digest_unavailable";

export interface VerificationRecordSummary {
  id: string;
  timestamp: string;
  command: string;
  recordedOutcome: VerificationOutcome;
  verificationKind: VerificationKind | "legacy";
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  interruptedSignal?: VerificationInterruptSignal;
  snapshotMismatch?: boolean;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests?: number;
  zeroTestsDetected: boolean;
  workspaceDigest: string;
  requirementsDigest?: string;
  matchesCurrentWorkspace: boolean | null;
  matchesCurrentRequirements: boolean | null;
}

export interface VerificationEvidenceSummary {
  currentState: VerificationState | "unknown";
  appliesToCurrentState: boolean;
  applicability: VerificationApplicability;
  invalidationReasons: VerificationInvalidationReason[];
  applicabilitySummary: string;
  needsReverification: boolean;
  reproducibleCommand?: string;
  latestRecord?: VerificationRecordSummary;
  latestPriorPassRecord?: VerificationRecordSummary;
  repeatedCommandAfterRequirementChange: boolean;
  coverageBoundaryNote?: string;
}

export interface RepoConventionsStatus {
  /** Workspace-relative paths of discoverable convention files inside the controlled workspace (never auto-loaded). */
  discoverableFiles: string[];
  /** Subset of discoverableFiles actually read via the sandbox read tool in this task's session. */
  inspectedFiles: string[];
  /** Subset of discoverableFiles not yet read via the sandbox read tool. */
  uninspectedFiles: string[];
}

export interface DeliveryAssessment {
  releaseGate: ReleaseGateResult;
  executionState: ExecutionState;
  verificationState: VerificationState;
  verifiedByTests: boolean;
  reviewReadiness: ReviewReadiness;
  hasDiff: boolean;
  changedFiles: string[];
  currentWorkspaceDigest: string;
  currentRequirementsDigest: string;
  workspaceDiverged: boolean;
  latestVerification?: VerificationRecord;
  latestPassedVerification?: VerificationRecord;
  /** Single-source structured verification applicability & historical-vs-current evidence summary. */
  verificationEvidence: VerificationEvidenceSummary;
  /** Active (non-superseded) requirements with origin turn and kind. */
  activeRequirements: TaskRequirement[];
  /** Discoverable vs inspected repository convention entry files inside the controlled workspace. */
  repoConventions?: RepoConventionsStatus;
  reasons: string[];
  uncoveredItems: string[];
  limitations: string[];
  sourceDrift?: SourceDriftInfo;
}

export interface SanitizedTaskEvent {
  timestamp: string;
  type: string;
  turn?: number;
  details: Record<string, unknown>;
}

export interface ClauseWorkingSet {
  clauseId: string;
  candidateFileIds: string[];
  readUnits: string[];
  hasValidWriteGrant: boolean;
  behaviorHypothesis: string;
  expectedDistinguishingBehavior: string;
  authorizedPublicCheckRef?: string;
  gapStatus: "COVERED_BY_REQUIRED" | "UNCOVERED_WITH_AUTHORIZED_SIBLING" | "UNCOVERED_NO_AUTHORIZED_CHECK";
}

export type SupplementaryOutcome = "PASSED" | "FAILED_ASSERTION" | "INCONCLUSIVE_TIMEOUT" |
  "INCONCLUSIVE_ZERO_TESTS" | "SKIPPED_NO_CANDIDATE" | "SKIPPED_UNSUPPORTED_RUNNER" |
  "SKIPPED_WALL_BUDGET" | "RECOVERY_REQUIRED";
