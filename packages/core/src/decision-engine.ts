import weights from "./policy-weights.v1.json" with { type: "json" };
import { evaluateReleaseGate, type ReleaseGateInput, type ReleaseGateResult } from "./release-gate.js";

const { version, w1, w2, beta, gamma, minExploreSteps, maxSameFailureStreak } = Object.freeze(weights);
export type DecisionPolicy = "fixed" | "adaptive";
type InferenceAction = "EXPLORE_TARGETED" | "PATCH_IMPLEMENT" | "EXPAND_VERIFY" | "BOUNDED_REPAIR";
type Candidate = InferenceAction | "FINISH_OR_HANDOFF" | "ESCALATE_HUMAN";
type Action = Candidate | "SUSPEND_FOR_RECOVERY" | "RUN_REQUIRED_VERIFY";
type Route = "R1" | "R2" | "R3" | "R4" | "R5";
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
  unlocatedClauses: number;
  locatedTargetFiles: number;
  untestedModifiedModules: number;
  runnableOptionalChecks: number;
  expandPrompted?: boolean;
  allocatableRequests: number;
  allocatableWallSec: number;
  estimates?: Partial<Record<InferenceAction, Estimate>>;
}

/** No runner strings, user text, paths or free-form target names in the persisted vector. */
export class TestTimeDecisionEngine {
  static readonly minExploreSteps = minExploreSteps;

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
    const stateVector = {
      ...signals, weightsVersion: version, estimates, specVersion: gateInput.specVersion,
      workspaceTreeSha: gateInput.workspaceTreeSha, hasCodeEdits, unrunRequiredTargets,
      failedRequiredTargets, allRequiredTargetsGreen, evidenceIntegrity, effectiveNoGainWindow,
    };
    const { allocatableRequests: requests, allocatableWallSec: wall, sameFailureStreak: streak,
      untestedModifiedModules: risk, runnableOptionalChecks: checks, unlocatedClauses } = input;
    const pressure = (a: InferenceAction) => estimates[a].requests / Math.max(1, requests)
      + 0.5 * estimates[a].wallSec / Math.max(1, wall);
    const utilities: Record<Candidate, number> = {
      EXPLORE_TARGETED: 1.6 * Math.min(3, unlocatedClauses) + 0.8 * Number(failedRequiredTargets > 0 && streak >= 1)
        - 1.1 * effectiveNoGainWindow - beta * pressure("EXPLORE_TARGETED"),
      PATCH_IMPLEMENT: 2.4 * Number(unlocatedClauses === 0) + 0.6 * Number(input.locatedTargetFiles > 0)
        - beta * pressure("PATCH_IMPLEMENT"),
      EXPAND_VERIFY: w1 * Math.min(3, checks) + w2 * Math.min(3, risk) - beta * pressure("EXPAND_VERIFY"),
      FINISH_OR_HANDOFF: 2 - gamma * Math.min(3, risk),
      BOUNDED_REPAIR: 2.2 * Math.min(2, failedRequiredTargets) - 1.5 * streak - beta * pressure("BOUNDED_REPAIR"),
      ESCALATE_HUMAN: 0.8 + 0.9 * effectiveNoGainWindow + streak,
    };
    function select(route: Route, legalActions: Action[], deterministic?: Action) {
      const scores: Partial<Record<Candidate, number>> = {};
      let chosenAction = deterministic ?? legalActions[0]!;
      let best = -Infinity;
      for (const action of legalActions) {
        if (action === "SUSPEND_FOR_RECOVERY" || action === "RUN_REQUIRED_VERIFY") continue;
        const score = scores[action] = utilities[action];
        if (!deterministic && score > best) { best = score; chosenAction = action; }
      }
      const actualExecutedAction: Action | ReleaseGateResult["deliveryAction"] =
        chosenAction === "FINISH_OR_HANDOFF" ? gate.deliveryAction : chosenAction;
      return { decisionSeq, policy, route, stateVector, legalActions, scores, chosenAction, actualExecutedAction };
    }

    if (input.hasUnclosedIntent || gateInput.executionState === "awaiting_recovery_decision")
      return select("R1", ["SUSPEND_FOR_RECOVERY"]);
    if (input.writeBlocked) return select("R1", ["ESCALATE_HUMAN"]);
    if (hasCodeEdits && unrunRequiredTargets) return select("R2", ["RUN_REQUIRED_VERIFY"]);
    if (failedRequiredTargets || evidenceIntegrity !== "passed") {
      const actions: Candidate[] = [];
      if (streak < maxSameFailureStreak && requests > 0 &&
          (policy === "fixed" || requests >= estimates.BOUNDED_REPAIR.requests)) actions.push("BOUNDED_REPAIR");
      if (policy === "adaptive" && requests > 0 && requests >= estimates.EXPLORE_TARGETED.requests)
        actions.push("EXPLORE_TARGETED");
      actions.push("ESCALATE_HUMAN");
      return select("R3", actions, policy === "fixed" ? actions[0] : undefined);
    }
    // Never end localization on vacuously green rows or an unsigned clause.
    if (hasCodeEdits) {
      const expand = !input.expandPrompted && allRequiredTargetsGreen && policy === "adaptive" && requests > 0 && (checks > 0 || risk > 0);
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
