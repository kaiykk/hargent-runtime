import { nanoToUsd, usdToNano } from "./budget-preflight.js";
import { limits } from "./working-set-progress.js";
import weights from "./policy-weights.v1.json" with { type: "json" };
import { evaluateReleaseGate, type ReleaseGateInput, type ReleaseGateResult } from "./release-gate.js";

const { version, w1, w2, beta, gamma, minExploreSteps, maxSameFailureStreak } = Object.freeze(weights);
export type DecisionPolicy = "fixed" | "adaptive";
type InferenceAction = "EXPLORE_TARGETED" | "PATCH_IMPLEMENT" | "EXPAND_VERIFY" | "BOUNDED_REPAIR";
type Candidate = InferenceAction | "FINISH_OR_HANDOFF" | "ESCALATE_HUMAN";
type Action = Candidate | "TARGETED_LOCATE_OR_PATCH" | "HOST_SUPPLEMENTARY_VERIFY" | "PAUSED" | "SUSPEND_FOR_RECOVERY" | "RUN_REQUIRED_VERIFY";
type Route = "R1" | "R2" | "R2_PLUS" | "R3" | "R4" | "R5";
type Estimate = { requests: number; wallSec: number };
const defaults: Record<InferenceAction, Estimate> = {
  EXPLORE_TARGETED: { requests: 1, wallSec: 10 },
  PATCH_IMPLEMENT: { requests: 1, wallSec: 15 },
  EXPAND_VERIFY: { requests: 3, wallSec: 30 },
  BOUNDED_REPAIR: { requests: 1, wallSec: 30 },
};

export interface DecisionState {
  decisionSeq: number;
  policy: DecisionPolicy;
  releaseGateInput: ReleaseGateInput;
  hasUnclosedIntent: boolean;
  writeBlocked: boolean;
  readOnlyTurn: boolean;
  hasValidWriteGrant: boolean;
  steps: number;
  noGainWindow: number;
  sameFailureStreak: number;
  failureExplored?: boolean;
  unlocatedClauses: number;
  locatedTargetFiles: number;
  untestedModifiedModules: number;
  runnableOptionalChecks: number;
  expandPrompted?: boolean;
  allocatableRequests: number;
  allocatableWallSec: number;
  // Supplying remaining (pre-reserve) resources selects v2 on adaptive only.
  remainingRequests?: number;
  remainingBudgetUsd?: number;
  estimatedNextReserveUsd?: number;
  wallLeft?: number;
  noStrongGainStreak?: number;
  noEditDebt?: number;
  weakOnlyStreak?: number;
  bashOnlyUnlocatedStreak?: number;
  postNarrowingNoStrongTurns?: number;
  supplementaryDue?: boolean;
  supplementaryEligible?: boolean;
  supplementaryRepairs?: number;
  estimates?: Partial<Record<InferenceAction, Estimate>>;
}

/** No runner strings, user text, paths or free-form target names in the persisted vector. */
export class TestTimeDecisionEngine {
  static readonly minExploreSteps = minExploreSteps;

  /** A running turn can preview delivery, but cannot itself attest to a final summary. */
  static completionPreview(input: ReleaseGateInput) {
    return evaluateReleaseGate({ ...input,
      executionState: input.executionState === "running" ? "completed" : input.executionState,
    }).deliveryAction;
  }

  static decide(input: DecisionState) {
    return this.evaluate(input).decision;
  }

  /** The host also needs the selected target and failure details. Keep those out of the decision log. */
  static evaluate(input: DecisionState) {
    const gate = evaluateReleaseGate(input.releaseGateInput);
    return { gate, decision: this.route(input, gate) };
  }

  private static route(input: DecisionState, gate: ReleaseGateResult) {
    const { policy, decisionSeq, releaseGateInput: gateInput, estimates: overrides, ...signals } = input;
    const results = Object.values(gate.perTargetResults);
    const unrunRequiredTargets = results.filter(r => r.outcome === "unverified").length;
    const failedRequiredTargets = results.filter(r => r.outcome !== "passed" && r.outcome !== "unverified").length;
    const allRequiredTargetsGreen = !unrunRequiredTargets && !failedRequiredTargets &&
      gate.rows.buildAndBehavioral.passed && gate.rows.actionableConventions.passed;
    const evidenceIntegrity = gate.rows.evidenceIntegrity.status;
    const hasCodeEdits = gateInput.hasDiff;
    const early = !hasCodeEdits && input.steps < minExploreSteps;
    const effectiveNoGainWindow = early ? 0 : input.noGainWindow;
    const estimates = structuredClone({ ...defaults, ...overrides });
    const dynamic = policy === "adaptive" && input.remainingRequests !== undefined;
    const remaining = input.remainingRequests ?? signals.allocatableRequests;
    const seconds = input.wallLeft ?? signals.allocatableWallSec;
    const verifyWallReserveSec = limits.requiredWallSec * gateInput.targets.length +
      (input.supplementaryEligible ? limits.supplementaryWallSec : 0);
    if (dynamic) {
      signals.allocatableRequests = Math.max(0, remaining - limits.closeoutRequestReserve);
      signals.allocatableWallSec = Math.max(0, seconds - verifyWallReserveSec);
    }
    const { remainingBudgetUsd, estimatedNextReserveUsd } = input;
    const allocatableBudgetUsd = !dynamic || remainingBudgetUsd === undefined || estimatedNextReserveUsd === undefined
      ? undefined : nanoToUsd(Math.max(0, usdToNano(Math.max(0, remainingBudgetUsd)) -
        usdToNano(estimatedNextReserveUsd) - usdToNano(limits.closeoutBudgetReserveUsd)));
    const stateVector = {
      ...(allocatableBudgetUsd !== undefined && { allocatableBudgetUsd }),
      ...signals, ...(dynamic && { verifyWallReserveSec }), weightsVersion: dynamic ? limits.version : version, estimates, specVersion: gateInput.specVersion,
      workspaceTreeSha: gateInput.workspaceTreeSha, hasCodeEdits, unrunRequiredTargets,
      failedRequiredTargets, allRequiredTargetsGreen, evidenceIntegrity, effectiveNoGainWindow,
    };
    const { allocatableRequests: requests, allocatableWallSec: wall, sameFailureStreak: streak,
      untestedModifiedModules: risk, runnableOptionalChecks: checks, unlocatedClauses } = input;
    const pressure = (a: InferenceAction) => estimates[a].requests / Math.max(1, requests)
      + 0.5 * estimates[a].wallSec / Math.max(1, wall);
    const utilities: Record<Candidate, number> = {
      EXPLORE_TARGETED: 1.6 * Math.min(3, unlocatedClauses)
        + 2.2 * Number(failedRequiredTargets > 0 && streak >= 1 && streak < maxSameFailureStreak)
        - 1.1 * effectiveNoGainWindow - beta * pressure("EXPLORE_TARGETED"),
      PATCH_IMPLEMENT: 2.4 * Number(unlocatedClauses === 0) + 0.6 * Number(input.locatedTargetFiles > 0)
        - beta * pressure("PATCH_IMPLEMENT"),
      EXPAND_VERIFY: w1 * Math.min(3, checks) + w2 * Math.min(3, risk) - beta * pressure("EXPAND_VERIFY"),
      FINISH_OR_HANDOFF: 2 - gamma * Math.min(3, risk),
      BOUNDED_REPAIR: 2.2 * Math.min(2, failedRequiredTargets) - 1.5 * streak
        + 1.4 * Number(!!input.failureExplored) - beta * pressure("BOUNDED_REPAIR"),
      ESCALATE_HUMAN: 0.8 + 0.9 * effectiveNoGainWindow + streak,
    };
    function select(route: Route, legalActions: Action[], deterministic?: Action, reasonCode?: string) {
      const scores: Partial<Record<Candidate, number>> = {};
      let chosenAction = deterministic ?? legalActions[0]!;
      let best = -Infinity;
      for (const action of legalActions) {
        if (action === "HOST_SUPPLEMENTARY_VERIFY" || action === "TARGETED_LOCATE_OR_PATCH" || action === "PAUSED" || action === "SUSPEND_FOR_RECOVERY" || action === "RUN_REQUIRED_VERIFY") continue;
        const score = scores[action] = utilities[action];
        if (!deterministic && score > best) { best = score; chosenAction = action; }
      }
      const actualExecutedAction: Action | ReleaseGateResult["deliveryAction"] =
        chosenAction === "FINISH_OR_HANDOFF" ? gate.deliveryAction : chosenAction;
      return { decisionSeq, policy, route, ...(reasonCode && { reasonCode }), stateVector, legalActions, scores, chosenAction, actualExecutedAction };
    }

    if (input.hasUnclosedIntent || gateInput.executionState === "awaiting_recovery_decision")
      return select("R1", ["SUSPEND_FOR_RECOVERY"]);
    if (input.writeBlocked) return select("R1", ["ESCALATE_HUMAN"]);
    if (dynamic && seconds <= 0) return select("R1", ["PAUSED"]);
    if (dynamic && hasCodeEdits && unrunRequiredTargets && gateInput.needsRequiredRecheck &&
        seconds < limits.requiredWallSec * unrunRequiredTargets) return select("R2", ["PAUSED"]);
    if (hasCodeEdits && unrunRequiredTargets) return select("R2", ["RUN_REQUIRED_VERIFY"]);
    if (dynamic) {
      if (hasCodeEdits && allRequiredTargetsGreen && input.supplementaryDue &&
          !gateInput.workspaceDiverged && !gateInput.assertionWeakeningFindings.length)
        return select("R2_PLUS", ["HOST_SUPPLEMENTARY_VERIFY"]);
      const repair = gateInput.supplementaryVeto || failedRequiredTargets || evidenceIntegrity !== "passed";
      // The host marks a clean no-tools boundary completed before evaluation.
      if (!repair && hasCodeEdits && gateInput.executionState === "completed")
        return select("R4", ["FINISH_OR_HANDOFF"]);
      if (remainingBudgetUsd !== undefined && remainingBudgetUsd <= 0)
        return select(repair ? "R3" : hasCodeEdits ? "R4" : "R5", ["PAUSED"], "PAUSED", "LOCAL_BUDGET_EXHAUSTED");
      if (gateInput.supplementaryVeto) {
        if (remaining <= 0) return select("R3", ["PAUSED"]);
        return select("R3", [(input.supplementaryRepairs ?? 0) >= limits.maxSupplementaryRepairs ||
          !gateInput.vetoOnCurrentTree ? "ESCALATE_HUMAN" : "BOUNDED_REPAIR"]);
      }
      if (failedRequiredTargets || evidenceIntegrity !== "passed") {
        if (remaining <= 0) return select("R3", ["PAUSED"]);
        if (allocatableBudgetUsd === 0) return select("R3", ["BOUNDED_REPAIR"]);
        if (streak >= limits.maxRequiredRepairs) return select("R3", ["ESCALATE_HUMAN"]);
        if (streak && !input.failureExplored && !input.noGainWindow && signals.allocatableRequests && signals.allocatableWallSec)
          return select("R3", ["EXPLORE_TARGETED", "BOUNDED_REPAIR"], "EXPLORE_TARGETED");
        return select("R3", ["BOUNDED_REPAIR"]);
      }
      if (hasCodeEdits) return select("R4", ["FINISH_OR_HANDOFF"]);
      if (remaining <= 0) return select("R5", ["PAUSED"]);
      const patch = input.hasValidWriteGrant && !input.readOnlyTurn;
      if (allocatableBudgetUsd === 0) return select("R5", [patch ? "PATCH_IMPLEMENT" : "TARGETED_LOCATE_OR_PATCH"]);
      if (input.noGainWindow >= limits.haltZero || ((input.noStrongGainStreak ?? 0) >= limits.haltNoStrong &&
          (input.postNarrowingNoStrongTurns ?? 0) >= limits.haltPostNarrow)) return select("R5", ["ESCALATE_HUMAN"]);
      if (!signals.allocatableRequests || !signals.allocatableWallSec)
        return select("R5", patch ? ["PATCH_IMPLEMENT", "ESCALATE_HUMAN"] : ["ESCALATE_HUMAN"],
          patch ? "PATCH_IMPLEMENT" : "ESCALATE_HUMAN");
      if ((input.noEditDebt ?? 0) >= limits.narrowDebt || (input.weakOnlyStreak ?? 0) >= limits.narrowWeak ||
          (input.bashOnlyUnlocatedStreak ?? 0) >= limits.narrowBash || input.postNarrowingNoStrongTurns ||
          (input.noStrongGainStreak ?? 0) >= limits.narrowWeak)
        return select("R5", ["TARGETED_LOCATE_OR_PATCH"]);
      return select("R5", patch ? ["PATCH_IMPLEMENT", "EXPLORE_TARGETED"] : ["EXPLORE_TARGETED"],
        patch && !unlocatedClauses ? "PATCH_IMPLEMENT" : "EXPLORE_TARGETED");
    }
    if (failedRequiredTargets || evidenceIntegrity !== "passed") {
      const actions: Candidate[] = [];
      if (streak < maxSameFailureStreak && requests > 0 &&
          (policy === "fixed" || requests >= estimates.BOUNDED_REPAIR.requests)) actions.push("BOUNDED_REPAIR");
      if (policy === "adaptive" && !input.failureExplored && streak < maxSameFailureStreak &&
          effectiveNoGainWindow === 0 && requests > 0 && requests >= estimates.EXPLORE_TARGETED.requests)
        actions.push("EXPLORE_TARGETED");
      actions.push("ESCALATE_HUMAN");
      const stalled = input.failureExplored && effectiveNoGainWindow >= 1;
      return select("R3", actions, policy === "fixed" ? actions[0] : stalled ? "ESCALATE_HUMAN" : undefined);
    }
    // Never end localization on vacuously green rows or an unsigned clause.
    if (hasCodeEdits) {
      const expand = !input.expandPrompted && allRequiredTargetsGreen && policy === "adaptive" && (checks > 0 || risk > 0) &&
        requests > 0 && requests >= estimates.EXPAND_VERIFY.requests && wall >= estimates.EXPAND_VERIFY.wallSec;
      return select("R4", expand ? ["EXPAND_VERIFY", "FINISH_OR_HANDOFF"] : ["FINISH_OR_HANDOFF"]);
    }
    const actions: Candidate[] = [];
    if (requests > 0) {
      actions.push("EXPLORE_TARGETED");
      if (input.hasValidWriteGrant && !input.readOnlyTurn) actions.push("PATCH_IMPLEMENT");
    }
    if ((!early && effectiveNoGainWindow >= 3) || !actions.length) actions.push("ESCALATE_HUMAN");
    const fixed = actions.includes("PATCH_IMPLEMENT") && !unlocatedClauses ? "PATCH_IMPLEMENT" : actions[0];
    return select("R5", actions, policy === "fixed" ? fixed : undefined);
  }
}

export type Decision = ReturnType<typeof TestTimeDecisionEngine.decide>;
