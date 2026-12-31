import { emptyProgress, limits, progressSignals, type ToolFact } from "../../core/src/working-set-progress.js";
import { selectSibling } from "./host-sibling-verify.js";
import { fileId } from "./tool-output-gate.js";
import type { ClauseWorkingSet, CompletionPreview, TrustedAcceptanceTarget } from "../../core/src/index.js";
import {
  TestTimeDecisionEngine, buildReleaseGateInput, checkWriteAuthorization, observeToolAction, readLogPrefix, targetCommand,
  type ActionIntent, type DecisionPolicy, type RecordedDecision, type TaskStore, type VerificationRecord,
} from "../../core/src/index.js";
import { computeWorkspaceDigest, getWorkspaceDiff } from "./workspace-manager.js";
import { actionKey, piRecords } from "./durable-actions.js";
import { readRegular } from "./pre-image.js";

export interface TurnDecisionOptions {
  dynamic?: boolean;
  maxCostUsd?: number;
  supplementary?(target: TrustedAcceptanceTarget, signal: AbortSignal): Promise<VerificationRecord | undefined>;
  store: TaskStore;
  taskId: string;
  policy: DecisionPolicy;
  remainingRequests(): number;
  wallLeft(): number;
  verify(targetId: string, signal: AbortSignal): Promise<VerificationRecord | undefined>;
}

export interface Boundary {
  hasTools: boolean;
  estimatedNextReserveUsd?: number;
  writeBlocked: boolean;
  readRequiredError: boolean;
  bashOnly: boolean;
  reads: string[];
  verifications: ReadonlyMap<string, boolean>;
  gainedEvidence?: boolean;
  facts?: ToolFact[];
  summary?: boolean;
  signal: AbortSignal;
}

const deliverySummary = 'Begin your reply with "The fix is complete and ready for review." Then concisely summarize what changed and which checks passed.';

const finalizePrompts: Record<CompletionPreview, string> = {
  COMPLETE_DELIVER: "All host checks passed on the current workspace and further writes to unauthorized/protected paths are blocked. Do not call any tools. " + deliverySummary,
  HANDOFF_FOR_HUMAN_SIGNOFF: "All host checks passed on the current workspace and further writes to unauthorized/protected paths are blocked. Do not call any tools; reply with a concise summary presenting the changes for human sign-off.",
};

const prompts = {
  TARGETED_LOCATE_OR_PATCH: "Use read on an unread relevant file or line range, or apply an authorized edit now. Do not continue open-ended shell exploration.",
  EXPLORE_TARGETED: "Inspect the smallest relevant source or failing check before proceeding.",
  PATCH_IMPLEMENT: "Implement the localized change, subject to the existing write scope and read checks.",
  EXPAND_VERIFY: "Run ONE focused supplementary check with pytest, python3 tests/runtests.py, python3 -m unittest, vitest, or go test. " +
    "Target an edge case, caller, or sibling test of the changed module. Do not use python -c, ruff, python bin/test, or ad-hoc shell scripts. " +
    "Do not repeat the required command. Do not weaken or replace required checks.",
  BOUNDED_REPAIR: "Repair only the reported failure. Do not weaken tests. The host will recheck the resulting tree.",
};

// Tool previews may be redacted or truncated. Accept only the exact input bound
// by DurableActions, falling back to the full Pi record when the preview differs.
function bashCommand(state: ReturnType<TaskStore["project"]>, intent: ActionIntent): string {
  const { turnNumber, specVersion, logicalStepIndex, preWorkspaceDigest, toolCallId } = intent;
  const matches = (cmd: unknown): cmd is string => typeof cmd === "string" &&
    actionKey("bash", [turnNumber, specVersion, logicalStepIndex, preWorkspaceDigest, cmd]) === intent.actionKey;
  const start = state.events.findLast(e => e.type === "tool_start" && e.details.tool === "bash" && e.details.callId === toolCallId);
  const preview = (start?.details.args as { command?: unknown })?.command;
  if (matches(preview)) return preview;
  for (const e of piRecords(readRegular(state.task.piSessionFile))) {
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    for (const b of e.message.content)
      if (b.type === "toolCall" && b.name === "bash" && matches(b.arguments.command)) return b.arguments.command;
  }
  throw new Error("Cannot identify committed supplementary check.");
}

/** One awaited boundary per assistant message, after its whole batch of serialized tools. */
export class TurnDecisions {
  private readonly located = new Set<string>();
  private readonly zeroDiffTried = new Set<string>();
  private steps = 0;
  private bashExploreSteps = 0;
  private noGain = 0;
  private lastTree?: string;
  private pendingExpansion?: RecordedDecision;

  constructor(private readonly options: TurnDecisionOptions) {}

  // Re-check the actual disk on resume and immediately before spending the one shot.
  pendingFinalization() {
    const { dynamic, policy, store, taskId } = this.options;
    if (!dynamic || policy !== "adaptive") return;
    const { task, finalization, awaitingRecoveryDecision } = store.project(taskId);
    if (!finalization?.finalizeOnlyArmedOnTree || awaitingRecoveryDecision) return;
    const { workspacePath, workspaceBaseCommit } = task;
    const tree = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    if (tree !== finalization.workspaceTreeSha) return;
    const diff = getWorkspaceDiff(workspacePath, workspaceBaseCommit);
    const preview = TestTimeDecisionEngine.completionPreview(
      buildReleaseGateInput(task, tree, diff.changedFiles.length > 0, diff.patch));
    if (preview !== "BLOCKED") return { prompt: finalizePrompts[preview], workspaceTreeSha: tree,
      specVersion: finalization.specVersion };
  }

  async next(boundary: Boundary): Promise<{ paused?: "paused_budget_limit" | "paused_timeout" | "paused_request_limit" | "paused_signal"; end?: boolean; escalated?: boolean; prompt?: string; finalizeOnly?: boolean }> {
    const { store, taskId, policy, remainingRequests, wallLeft, verify } = this.options;
    const dynamic = policy === "adaptive" && this.options.dynamic === true;
    const before = this.located.size;
    for (const file of boundary.reads) this.located.add(file);
    let state = store.project(taskId);
    const { workspacePath, workspaceBaseCommit, trustedManifest } = state.task;
    const tree = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    // A steering message is not evidence. Match a fresh, committed shell check
    // to both sides of the prompted tree, even within a mixed batch of tools.
    let prompt = dynamic ? undefined : state.expandPromptedTrees.get(tree);
    // A new requirement resets prompt eligibility. A retry still belongs to the
    // original failed check even if the budget prevents a fresh prompt.
    if (!dynamic && !prompt && boundary.verifications.size && state.failedExpansionTrees.has(tree)) {
      const prior = readLogPrefix(store.getLogPath(taskId)).entries.findLast(e =>
        e.type === "DECISION_RECORDED" && e.actualExecutedAction === "EXPAND_VERIFY_PROMPTED" &&
        e.stateVector.workspaceTreeSha === tree);
      if (prior?.type === "DECISION_RECORDED") {
        const { type, timestamp, turn, ...origin } = prior;
        prompt = origin;
      }
    }
    let seq = state.lastDecisionSeq;
    const turn = state.task.turns.length + 1;
    if (prompt && boundary.verifications.size) {
      for (const { intent, postWorkspaceDigest, resultRef } of state.committedByActionKey.values()) {
        const checkPassed = boundary.verifications.get(resultRef);
        if (checkPassed === undefined || intent.toolName !== "bash" ||
            intent.preWorkspaceDigest !== tree || postWorkspaceDigest !== tree) continue;
        const command = bashCommand(state, intent);
        if (!observeToolAction("bash", command).canReportTests ||
            trustedManifest?.targets.some(t => targetCommand(t).trim() === command.trim())) continue;
        // Preserve whitespace inside arguments. Only the stable digest enters the WAL decision.
        const checkDigest = actionKey("supplementary", command.trim());
        store.append(taskId, { type: "DECISION_RECORDED", turn, ...prompt, decisionSeq: ++seq,
          actualExecutedAction: "EXPAND_VERIFY", checkDigest, checkPassed });
      }
    }
    if (this.pendingExpansion) {
      const changedTree = this.pendingExpansion.stateVector.workspaceTreeSha !== tree;
      if (changedTree || (!boundary.hasTools && seq === state.lastDecisionSeq))
        store.append(taskId, { type: "DECISION_RECORDED", turn, ...this.pendingExpansion,
          decisionSeq: ++seq, actualExecutedAction: "EXPAND_VERIFY_SKIPPED" });
      if (seq !== state.lastDecisionSeq) this.pendingExpansion = undefined;
    }
    if (seq !== state.lastDecisionSeq) state = store.project(taskId);
    const diff = getWorkspaceDiff(workspacePath, workspaceBaseCommit);
    if (dynamic && boundary.hasTools) {
      // A read preceding an edit in the same batch belongs to the pre-edit tree.
      const groups = new Map<string, ToolFact[]>();
      for (const fact of boundary.facts ?? []) {
        const scope = fact.treeChanged ? tree : fact.tree ?? tree;
        if (!groups.has(scope)) groups.set(scope, []);
        groups.get(scope)!.push(fact);
      }
      if (!groups.size) groups.set(tree, []);
      for (const [scope, tools] of groups) {
        const prior = state.progressByTree.get(scope) ?? emptyProgress();
        const units = [...new Set([...prior.readUnits, ...tools.flatMap(t => t.readUnits ?? [])])].slice(-limits.maxReadUnits);
        const ids = [...new Set(units.map(u => u.split(":")[0]!))].slice(-limits.maxCandidates);
        const clauses = state.task.requirements.filter(r => r.status === "active").map<ClauseWorkingSet>(r => {
          const required = trustedManifest?.targets.find(t => t.clauseId === r.id && t.kind === "behavioral_test");
          const optional = trustedManifest?.optionalTargets?.find(t => t.clauseId === r.id);
          const hypothesis = r.text.trim().split(/\n/).filter(Boolean);
          const grant = [...state.authorizations.values()].some(g => g.effectiveAllowGlobs.some(a =>
            a.literal && ids.includes(fileId(taskId, a.pattern))));
          return { clauseId: r.id, candidateFileIds: ids, readUnits: units, hasValidWriteGrant: grant,
            behaviorHypothesis: hypothesis[0]?.slice(0, 160) ?? "",
            expectedDistinguishingBehavior: (hypothesis.find(line => /expect|should|when|must/i.test(line)) ??
              hypothesis.at(-1) ?? "").slice(0, 160),
            authorizedPublicCheckRef: (required ?? optional)?.targetId,
            gapStatus: required ? "COVERED_BY_REQUIRED" : optional ? "UNCOVERED_WITH_AUTHORIZED_SIBLING" : "UNCOVERED_NO_AUTHORIZED_CHECK" };
        });
        const localized = clauses.some(c => c.authorizedPublicCheckRef && c.candidateFileIds.length &&
          !prior.clauses.some(old => old.clauseId === c.clauseId && old.candidateFileIds.length && old.authorizedPublicCheckRef));
        store.append(taskId, { type: "PROGRESS_RECORDED", specVersion: state.specVersion, workspaceTreeSha: scope,
          facts: { tools, clauses, previousAction: state.lastDecision?.actualExecutedAction, newVerifiedHypothesisUpdate: localized } });
      }
      state = store.project(taskId);
    }
    const changed = this.lastTree !== undefined && tree !== this.lastTree;
    this.lastTree = tree;
    if (!dynamic && boundary.hasTools) {
      this.noGain = changed || boundary.gainedEvidence || before !== this.located.size ? 0 : this.noGain + 1;
    }
    if (!this.located.size && boundary.bashOnly) this.bashExploreSteps++;
    const steps = this.steps++;
    const feedback: string[] = [];
    const readHint = "Call the dedicated read tool on the target file first to authorize edit/write; bash runs in a disposable copy.";
    if (boundary.readRequiredError) feedback.push(readHint);
    let ranZeroDiffVerify = false;
    for (;;) {
      const { task, specVersion, authorizations } = state;
      const input = buildReleaseGateInput(task, tree, diff.changedFiles.length > 0, diff.patch);
      // Only route as completed at a clean, no-tools stop.
      if (!boundary.hasTools && input.executionState === "running") input.executionState = "completed";
      const context = { taskId, specVersion, authorizations, readOnlyTurn: !!task.readOnlyTurn,
        baseTreeSha: task.lastAdoptedExternalChange?.adoptedDigest ?? workspaceBaseCommit };
      const hasValidWriteGrant = [...authorizations.values()].some(grant => grant.effectiveAllowGlobs.some(g =>
        g.literal && grant.operations.some(op => checkWriteAuthorization(grant, g.pattern, op, context))));
      // No coverage instrumentation: count changed files without a direct selector
      // as candidates for one supplementary-check request per tree.
      const gap = !state.expandedTrees.has(tree) && !task.readOnlyTurn;
      const selectors = new Set(trustedManifest?.targets.map(t => t.testSelector));
      // A task-wide denial also prevents read-time localization grants. Respect
      // the initial exploration window before treating that as a hard block.
      const allDenied = task.writePolicy?.allowGlobs.length === 0 || !!task.writePolicy?.denyGlobs?.includes("**");
      const localizationBlocked = allDenied && !task.readOnlyTurn && !input.hasDiff && !hasValidWriteGrant &&
        this.located.size > 0 && steps >= TestTimeDecisionEngine.minExploreSteps;
      const progress = state.progressByTree.get(tree) ?? emptyProgress();
      const located = dynamic ? new Set([...progress.readUnits].map(u => u.split(":")[0])).size : this.located.size;
      const veto = input.supplementaryVeto ? task.verifications.findLast(v => v.specVersion === specVersion &&
        v.targetSource === "host_supplementary" && v.checkOutcome === "FAILED_ASSERTION") : undefined;
      const due = dynamic && !state.hostSupplementaryCheckedTrees.has(tree) && !task.readOnlyTurn &&
        (!veto || veto.workspaceDigest !== tree);
      const selection = due ? selectSibling(task, diff.changedFiles, progress.clauses, veto) : {};
      const requests = remainingRequests(), wall = wallLeft();
      const remainingBudgetUsd = dynamic && this.options.maxCostUsd !== undefined
        ? store.remainingBudget(taskId, { maxCostUsd: this.options.maxCostUsd }).remainingCostUsd : undefined;
      // A cancelled boundary can also reach this layer before Pi reports the
      // local pause. Evaluate genuine evidence changes, without a phantom reply.
      const interruptedFinalization = state.finalization?.finalizeOnlyArmedOnTree &&
        state.finalization.workspaceTreeSha === tree && (boundary.signal.aborted || wall <= 0);
      if (dynamic && !boundary.hasTools && boundary.summary === false && !interruptedFinalization) input.emptySummary = true;
      const { decision, gate } = TestTimeDecisionEngine.evaluate({
        decisionSeq: state.lastDecisionSeq + 1, policy, releaseGateInput: input,
        hasUnclosedIntent: state.awaitingRecoveryDecision,
        // A rejected individual path does not revoke rights to all other paths.
        writeBlocked: localizationBlocked || (boundary.writeBlocked && (!!task.readOnlyTurn || allDenied)),
        readOnlyTurn: !!task.readOnlyTurn, hasValidWriteGrant, steps, noGainWindow: this.noGain,
        sameFailureStreak: state.repairRounds, failureExplored: state.exploredFailureTree === tree,
        unlocatedClauses: Math.max(0, input.activeClauses.length - located),
        locatedTargetFiles: located,
        expandPrompted: state.expandPromptedTrees.has(tree),
        untestedModifiedModules: gap ? diff.changedFiles.filter(file => !selectors.has(file)).length : 0,
        runnableOptionalChecks: gap ? new Set(task.verifications.filter(v =>
          v.targetSource === "supplementary_agent_test" && v.workspaceDigest !== tree).map(v => v.command)).size : 0,
        // Required checks run locally, costing zero inference requests. They have first claim
        // on remaining wall time, before any next provider request or optional action.
        allocatableRequests: requests,
        allocatableWallSec: Math.max(0, wall - (input.hasDiff ? 0 : 30 * (trustedManifest?.targets.length ?? 0))),
        ...(dynamic && { ...progressSignals(progress), remainingRequests: requests, wallLeft: wall,
          ...(remainingBudgetUsd !== undefined && { remainingBudgetUsd, estimatedNextReserveUsd: boundary.estimatedNextReserveUsd }),
          supplementaryDue: due, supplementaryEligible: !!selection.target,
          supplementaryRepairs: state.supplementaryRepairRoundsBySignature.get(veto?.failureSignature ?? "") ?? 0 }),
      });
      const record = (actualExecutedAction: RecordedDecision["actualExecutedAction"],
        extra: Partial<RecordedDecision> = {}) =>
        store.append(taskId, { type: "DECISION_RECORDED", turn: task.turns.length + 1, ...decision, actualExecutedAction,
          ...(actualExecutedAction === "BOUNDED_REPAIR" && veto && { failureSignature: veto.failureSignature }), ...extra });
      const action = decision.chosenAction;
      if (action === "SUSPEND_FOR_RECOVERY") { record(action); return { end: true, paused: "paused_signal" }; }
      if (action === "PAUSED") {
        if (decision.reasonCode === "LOCAL_BUDGET_EXHAUSTED") {
          record(action);
          return { end: true, paused: "paused_budget_limit" };
        }
        record(action, input.needsRequiredRecheck ? { reasonCode: "UNVERIFIED_BEHAVIOR_GAP" } : {});
        return { end: true, paused: requests <= 0 ? "paused_request_limit" : "paused_timeout" };
      }
      if (boundary.signal.aborted || wallLeft() <= 0) {
        record("PAUSED");
        return { end: true, paused: boundary.signal.aborted ? "paused_signal" : "paused_timeout" };
      }
      if (action === "HOST_SUPPLEMENTARY_VERIFY") {
        const targetSource = "host_supplementary";
        const target = selection.target;
        if (!target || wall < limits.supplementaryWallSec) {
          record(action, { targetSource, checkOutcome: selection.skip ?? "SKIPPED_WALL_BUDGET",
            reasonCode: "UNCOVERED_BEHAVIOR_GAP" });
        } else {
          let result: VerificationRecord | undefined;
          try {
            if (!this.options.supplementary) throw new Error("Missing supplementary execution authority.");
            result = await this.options.supplementary(target, boundary.signal);
          } catch (error) {
            if (!store.project(taskId).awaitingRecoveryDecision) throw error;
          }
          const after = store.project(taskId);
          if (!result && !after.awaitingRecoveryDecision) {
            record("PAUSED", { reasonCode: "UNVERIFIED_BEHAVIOR_GAP" });
            return { end: true, paused: "paused_timeout" };
          }
          if (result && (result.targetSource !== targetSource || !result.checkOutcome ||
              !after.hostSupplementaryCheckedTrees.has(tree))) throw new Error("Missing supplementary receipt.");
          record(action, { targetSource, checkOutcome: result?.checkOutcome ?? "RECOVERY_REQUIRED",
            checkDigest: result?.checkDigest, checkPassed: result?.checkOutcome === "PASSED" });
        }
        state = store.project(taskId);
        continue;
      }
      // At a clean zero-diff stop, check each trusted target once. A failure may
      // change the engine route to R3, but must not start a model repair turn.
      const zeroDiff = !boundary.hasTools && !task.readOnlyTurn && !input.hasDiff && !input.workspaceDiverged &&
        !state.awaitingRecoveryDecision && !!trustedManifest?.targets.length &&
        ((decision.route === "R5" && action !== "ESCALATE_HUMAN") || ranZeroDiffVerify);
      if (zeroDiff || action === "RUN_REQUIRED_VERIFY") {
        // A historical one-off human command is evidence, not authorization to run it again.
        const key = (id: string) => `${specVersion}:${tree}:${id}`;
        const target = trustedManifest?.targets.find(t => gate.perTargetResults[t.targetId]?.outcome === "unverified" &&
          (!zeroDiff || !this.zeroDiffTried.has(key(t.targetId))));
        if (zeroDiff && !target) { record("AWAIT_USER"); return {}; }
        if (!target || input.workspaceDiverged) { record("REQUIRE_EXPLICIT_VERIFY"); return {}; }
        if (zeroDiff) {
          this.zeroDiffTried.add(key(target.targetId));
          ranZeroDiffVerify = true;
        }
        const result = await verify(target.targetId, boundary.signal);
        if (!result) { record("PAUSED"); return { end: true, paused: "paused_timeout" }; }
        record("RUN_REQUIRED_VERIFY", dynamic ? { targetSource: "host_required" } : {});
        if (!zeroDiff) feedback.push(`Required check ${target.targetId}: ${result.outcome}.`);
        if (result.snapshotMismatch || result.workspaceDigest !== tree ||
            computeWorkspaceDigest(workspacePath, workspaceBaseCommit) !== tree) return { end: true };
        state = store.project(taskId);
        continue;
      }
      if (action === "FINISH_OR_HANDOFF") {
        if (!dynamic && state.failedExpansionTrees.has(tree)) {
          feedback.push("Inspect and fix the failing supplementary check before delivery. Rerun it without weakening tests or replacing required checks.");
          if (boundary.hasTools) {
            record("AWAIT_TURN_END");
            return { prompt: feedback.join("\n") };
          }
          const escalated = remainingRequests() > 0;
          record(escalated ? "ESCALATE_HUMAN" : "PAUSED");
          // At zero requests the driver uses pending steering to distinguish a
          // budget pause from a clean final reply. It ends without sending it.
          return { end: true, escalated, ...(!escalated && { prompt: feedback.join("\n") }) };
        }
        if (dynamic && input.emptySummary) {
          record("PAUSED", { reasonCode: "EMPTY_DELIVERY_SUMMARY" });
          return { end: true, escalated: true };
        }
        const completionAction = TestTimeDecisionEngine.completionPreview(input);
        const deliverable = dynamic && decision.stateVector.allRequiredTargetsGreen && !input.supplementaryVeto &&
          state.hostSupplementaryCheckedTrees.has(tree) && completionAction !== "BLOCKED";
        const finalizeOnly = deliverable && boundary.hasTools && state.finalization?.workspaceTreeSha === tree &&
          state.finalization.finalizeOnlyArmedOnTree;
        record(boundary.hasTools ? "AWAIT_TURN_END" : decision.actualExecutedAction, {
          ...(deliverable && { completionPreview: completionAction }),
          ...(finalizeOnly && { reasonCode: "FINALIZE_ONLY" }),
        });
        if (finalizeOnly) return { prompt: finalizePrompts[completionAction], finalizeOnly: true };
        if (boundary.hasTools) {
          if (deliverable && feedback[0] === readHint) feedback.shift();
          if (completionAction === "COMPLETE_DELIVER") {
            feedback.push("All required host checks passed on the current workspace. Stop calling tools unless further code edits are needed. " + deliverySummary);
          } else if (completionAction === "HANDOFF_FOR_HUMAN_SIGNOFF") {
            feedback.push("All required host checks passed on the current workspace. Stop calling tools unless further code edits are needed, and present the changes for human sign-off.");
          }
        }
        return boundary.hasTools && feedback.length ? { prompt: feedback.join("\n") } : {};
      }
      if (decision.route === "R5" && !boundary.hasTools && (action !== "ESCALATE_HUMAN" || remainingRequests() <= 0)) {
        record("AWAIT_USER");
        return {};
      }
      if (action === "ESCALATE_HUMAN") {
        const escalated = remainingRequests() > 0 || !boundary.hasTools;
        record(escalated ? action : "PAUSED");
        return { end: true, escalated };
      }
      if (decision.route === "R3") {
        if (task.readOnlyTurn) {
          record("AWAIT_USER");
          return {};
        }
        for (const [id, result] of Object.entries(gate.perTargetResults))
          if (result.outcome !== "passed" && result.outcome !== "unverified") feedback.push(`${id}: ${result.outcome}.`);
        if (veto) feedback.push("Host supplementary check " + veto.targetId + " failed. Repair the behavior before delivery. " +
          veto.outputSnippet.slice(-600));
        feedback.push(...gate.rows.evidenceIntegrity.reasons);
      }
      if (action === "EXPAND_VERIFY") {
        this.pendingExpansion = decision;
        record("EXPAND_VERIFY_PROMPTED");
      } else record(action);
      if (boundary.writeBlocked) feedback.push("Do not repeat the denied write. Stay within the authorized scope.");
      feedback.push(prompts[action]);
      if (action === "EXPLORE_TARGETED" && !this.located.size && this.bashExploreSteps >= 4 && !boundary.readRequiredError)
        feedback.push("Use the dedicated read tool on candidate source files to inspect them and authorize edits.");
      return { prompt: feedback.join("\n") };
    }
  }
}
