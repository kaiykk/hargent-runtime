import {
  TestTimeDecisionEngine, buildReleaseGateInput, checkWriteAuthorization, evaluateReleaseGate,
  type DecisionPolicy, type RecordedDecision, type TaskStore, type VerificationRecord,
} from "../../core/src/index.js";
import { computeWorkspaceDigest, getWorkspaceDiff } from "./workspace-manager.js";

export interface TurnDecisionOptions {
  store: TaskStore;
  taskId: string;
  policy: DecisionPolicy;
  remainingRequests(): number;
  wallLeft(): number;
  verify(targetId: string, signal: AbortSignal): Promise<VerificationRecord | undefined>;
}

export interface Boundary {
  hasTools: boolean;
  writeBlocked: boolean;
  readRequiredError: boolean;
  bashOnly: boolean;
  reads: string[];
  verifications: ReadonlyMap<string, boolean>;
  gainedEvidence: boolean;
  signal: AbortSignal;
}

const prompts = {
  EXPLORE_TARGETED: "Inspect the smallest relevant source or failing check before proceeding.",
  PATCH_IMPLEMENT: "Implement the localized change, subject to the existing write scope and read checks.",
  EXPAND_VERIFY: "Run a supplementary check covering changed modules. Do not weaken or replace required checks.",
  BOUNDED_REPAIR: "Repair only the reported failure. Do not weaken tests. The host will recheck the resulting tree.",
};

/** One awaited boundary per assistant message, after its whole batch of serialized tools. */
export class TurnDecisions {
  private readonly located = new Set<string>();
  private steps = 0;
  private bashExploreSteps = 0;
  private noGain = 0;
  private lastTree?: string;
  private pendingExpansion?: RecordedDecision;
  private failureExplored = false;

  constructor(private readonly options: TurnDecisionOptions) {}

  async next(boundary: Boundary): Promise<{ end?: boolean; escalated?: boolean; prompt?: string }> {
    const { store, taskId, policy, remainingRequests, wallLeft, verify } = this.options;
    const before = this.located.size;
    for (const file of boundary.reads) this.located.add(file);
    let state = store.project(taskId);
    const { workspacePath, workspaceBaseCommit, trustedManifest } = state.task;
    const tree = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);
    // A steering message is not evidence. Match a fresh, committed shell check
    // to both sides of the prompted tree, even within a mixed batch of tools.
    const pending = this.pendingExpansion;
    if (pending) {
      const sameTree = pending.stateVector.workspaceTreeSha === tree;
      const checks = [...state.committedByActionKey.values()].filter(c =>
        sameTree && c.intent.toolName === "bash" && c.intent.preWorkspaceDigest === tree &&
        c.postWorkspaceDigest === tree && boundary.verifications.has(c.resultRef));
      if (checks.length || !sameTree || !boundary.hasTools) {
        store.append(taskId, { type: "DECISION_RECORDED", turn: state.task.turns.length + 1,
          ...pending, decisionSeq: state.lastDecisionSeq + 1,
          actualExecutedAction: checks.length ? "EXPAND_VERIFY" : "EXPAND_VERIFY_SKIPPED",
          ...(checks.length && { checkPassed: checks.every(c => boundary.verifications.get(c.resultRef)) }) });
        this.pendingExpansion = undefined;
        state = store.project(taskId);
      }
    }
    const diff = getWorkspaceDiff(workspacePath, workspaceBaseCommit);
    const changed = this.lastTree !== undefined && tree !== this.lastTree;
    this.lastTree = tree;
    if (boundary.hasTools) {
      this.noGain = changed || boundary.gainedEvidence || before !== this.located.size ? 0 : this.noGain + 1;
    }
    if (!this.located.size && boundary.bashOnly) this.bashExploreSteps++;
    const steps = this.steps++;
    const feedback: string[] = [];
    if (boundary.readRequiredError)
      feedback.push("Call the dedicated read tool on the target file first to authorize edit/write; bash runs in a disposable copy.");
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
      const { decision, gate } = TestTimeDecisionEngine.evaluate({
        decisionSeq: state.lastDecisionSeq + 1, policy, releaseGateInput: input,
        hasUnclosedIntent: state.awaitingRecoveryDecision,
        // A rejected individual path does not revoke rights to all other paths.
        writeBlocked: localizationBlocked || (boundary.writeBlocked && (!!task.readOnlyTurn || allDenied)),
        readOnlyTurn: !!task.readOnlyTurn, hasValidWriteGrant, steps, noGainWindow: this.noGain,
        sameFailureStreak: state.repairRounds,
        unlocatedClauses: Math.max(0, input.activeClauses.length - this.located.size),
        locatedTargetFiles: this.located.size,
        expandPrompted: state.expandPromptedTrees.has(tree),
        untestedModifiedModules: gap ? diff.changedFiles.filter(file => !selectors.has(file)).length : 0,
        runnableOptionalChecks: gap ? new Set(task.verifications.filter(v =>
          v.targetSource === "supplementary_agent_test" && v.workspaceDigest !== tree).map(v => v.command)).size : 0,
        // Required checks run locally, costing zero inference requests. They have first claim
        // on remaining wall time, before any next provider request or optional action.
        allocatableRequests: remainingRequests(),
        allocatableWallSec: Math.max(0, wallLeft() - (input.hasDiff ? 0 : 30 * (trustedManifest?.targets.length ?? 0))),
      });
      const record = (actualExecutedAction: RecordedDecision["actualExecutedAction"]) =>
        store.append(taskId, { type: "DECISION_RECORDED", turn: task.turns.length + 1, ...decision, actualExecutedAction });
      const action = decision.chosenAction;
      if (action === "SUSPEND_FOR_RECOVERY") { record(action); return { end: true }; }
      if (boundary.signal.aborted || wallLeft() <= 0) { record("PAUSED"); return { end: true }; }
      if (action === "RUN_REQUIRED_VERIFY") {
        // A historical one-off human command is evidence, not authorization to run it again.
        const target = trustedManifest?.targets.find(t => gate.perTargetResults[t.targetId]?.outcome === "unverified");
        if (!target || input.workspaceDiverged) { record("REQUIRE_EXPLICIT_VERIFY"); return {}; }
        const result = await verify(target.targetId, boundary.signal);
        if (!result) { record("PAUSED"); return { end: true }; }
        record(action);
        feedback.push(`Required check ${target.targetId}: ${result.outcome}.`);
        if (result.snapshotMismatch || result.workspaceDigest !== tree ||
            computeWorkspaceDigest(workspacePath, workspaceBaseCommit) !== tree) return { end: true };
        state = store.project(taskId);
        continue;
      }
      if (action === "FINISH_OR_HANDOFF") {
        record(boundary.hasTools ? "AWAIT_TURN_END" : decision.actualExecutedAction);
        if (boundary.hasTools) {
          // Preview a clean stop for feedback only. The live turn is still running.
          const completionAction = evaluateReleaseGate({
            ...input,
            executionState: input.executionState === "running" ? "completed" : input.executionState,
          }).deliveryAction;
          if (completionAction === "COMPLETE_DELIVER") {
            feedback.push("All required host checks passed on the current workspace. Stop calling tools unless further code edits are needed, and reply with a concise final summary stating what was changed and that the fix is complete and ready for review.");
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
        if (task.readOnlyTurn || (action === "EXPLORE_TARGETED" && this.failureExplored && !boundary.hasTools)) {
          record("AWAIT_USER");
          return {};
        }
        this.failureExplored = action === "EXPLORE_TARGETED";
        for (const [id, result] of Object.entries(gate.perTargetResults))
          if (result.outcome !== "passed" && result.outcome !== "unverified") feedback.push(`${id}: ${result.outcome}.`);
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
