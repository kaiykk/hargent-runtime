import { TestTimeDecisionEngine, type DecisionState } from "../packages/core/src/index.js";
import { emptyProgress, progressSignals } from "../packages/core/src/working-set-progress.js";

export function decide(progress = emptyProgress(), overrides: Partial<DecisionState> = {}) {
  return TestTimeDecisionEngine.decide({
    decisionSeq: 1, policy: "adaptive", hasUnclosedIntent: false, writeBlocked: false,
    hasValidWriteGrant: true, readOnlyTurn: false, steps: 0, sameFailureStreak: 0, ...progressSignals(progress),
    unlocatedClauses: 0, locatedTargetFiles: 1, runnableOptionalChecks: 0, untestedModifiedModules: 0,
    allocatableWallSec: 600, allocatableRequests: 50, remainingRequests: 50, wallLeft: 600,
    releaseGateInput: { specVersion: 1, workspaceTreeSha: "tree", executionState: "running", protocolViolation: false,
      hasDiff: false, workspaceDiverged: false, targets: [], manifestBound: false, activeClauses: ["R1"],
      humanSignoffClauses: [], humanSignoffs: [], verifications: [], assertionWeakeningFindings: [] },
    ...overrides,
  });
}
