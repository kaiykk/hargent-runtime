import weights from "./policy-weights.v2.json" with { type: "json" };
import type { ClauseWorkingSet, Finalization } from "./types.js";

// Only called for serialized, WAL-paired pre-intent denials. A generic
// "denied" progress fact alone cannot authorize a finalization request.
export function armFinalization(state: Finalization, startCode: unknown, end: Record<string, unknown>) {
  if (end.specVersion !== state.specVersion || end.preWorkspaceDigest !== state.workspaceTreeSha ||
      typeof startCode !== "string" || !startCode || startCode !== end.preCodeTreeDigest || startCode !== end.postCodeTreeDigest)
    return undefined;
  if (state.consumed || end.isError !== true || (end.errorCode !== "READ_REQUIRED" && end.errorCode !== "WRITE_DENIED"))
    return state;
  return { ...state, finalizeOnlyArmedOnTree: true };
}

export const limits = Object.freeze(weights);
export interface ToolFact {
  tool: string;
  replayed?: boolean;
  readUnits?: string[];
  treeChanged?: boolean;
  outputDigest?: string;
  empty?: boolean;
  exitCode?: number | null;
  streamComplete?: boolean;
  denied?: boolean;
  tree?: string;
}

export interface ProgressTurn {
  tools: ToolFact[];
  legacy?: boolean;
  previousAction?: string;
  newVerificationOutcome?: boolean;
  newVerifiedHypothesisUpdate?: boolean;
  clauses?: ClauseWorkingSet[];
}

export function emptyProgress() {
  return {
    noStrongGainStreak: 0, noGainStreak: 0, weakOnlyStreak: 0, noEditDebt: 0,
    bashOnlyUnlocatedStreak: 0, postNarrowingNoStrongTurns: 0,
    readUnits: new Set<string>(), outputs: new Set<string>(), outcomes: new Set<string>(),
    resets: new Map<string, number>(), clauses: [] as ClauseWorkingSet[],
  };
}
export type Progress = ReturnType<typeof emptyProgress>;

export function classifyTurnProgress(turn: ProgressTurn, seen = emptyProgress()) {
  const tools = turn.tools.filter(t => !t.replayed);
  const strong = tools.some(t => t.treeChanged) ? "tree_changed" :
    tools.some(t => t.readUnits?.some(u => !seen.readUnits.has(u))) ? "new_read_unit" :
    turn.newVerificationOutcome ? "verification_changed" :
    turn.newVerifiedHypothesisUpdate ? "verified_hypothesis" : undefined;
  if (strong) return { progressTier: "strong", progressReason: strong } as const;
  const bash = tools.filter(t => t.tool === "bash");
  const known = (t: ToolFact) => t.streamComplete && Number.isInteger(t.exitCode) && t.outputDigest;
  if (bash.some(t => known(t) && !t.empty && !seen.outputs.has(t.outputDigest!)))
    return { progressTier: "weak", progressReason: "distinct_output" } as const;
  if (turn.legacy || bash.some(t => !known(t) && !t.denied))
    return { progressTier: "unknown", progressReason: turn.legacy ? "legacy" : "opaque" } as const;
  return { progressTier: "zero", progressReason: !tools.length ? "replayed" :
    tools.some(t => t.denied) ? "denied" : bash.some(t => t.empty) ? "empty" : "no_delta" } as const;
}

/** Never infer an output from a command, its return code or a recovery preview. */
export function advanceProgress(previous: Progress, turn: ProgressTurn): Progress {
  const { progressTier: tier } = classifyTurnProgress(turn, previous);
  const strong = tier === "strong";
  const p = { ...previous, readUnits: new Set(previous.readUnits), outputs: new Set(previous.outputs),
    resets: new Map(previous.resets), clauses: turn.clauses ?? previous.clauses };
  const freshFiles = new Set<string>();
  const files = new Set([...previous.readUnits].map(u => u.split(":")[0]));
  for (const t of turn.tools) {
    if (t.replayed) continue;
    for (const unit of t.readUnits ?? []) {
      p.readUnits.add(unit);
      const file = unit.split(":")[0]!;
      if (!files.has(file)) freshFiles.add(file);
    }
    if (t.tool === "bash" && t.streamComplete && t.outputDigest) p.outputs.add(t.outputDigest);
  }
  const reset = p.clauses.find(c => c.candidateFileIds.some(f => freshFiles.has(f)) &&
    (p.resets.get(c.clauseId) ?? 0) < limits.maxPreEditResets);
  if (reset) p.resets.set(reset.clauseId, (p.resets.get(reset.clauseId) ?? 0) + 1);
  p.noEditDebt = reset || turn.tools.some(t => !t.replayed && t.treeChanged) ? 0 :
    turn.previousAction === "PATCH_IMPLEMENT" ? previous.noEditDebt + 1 : 0;
  p.noGainStreak = tier === "zero" ? previous.noGainStreak + 1 : 0;
  p.weakOnlyStreak = tier === "weak" ? previous.weakOnlyStreak + 1 : 0;
  p.noStrongGainStreak = strong || turn.legacy ? 0 : previous.noStrongGainStreak + 1;
  p.postNarrowingNoStrongTurns = !strong && !turn.legacy && turn.previousAction === "TARGETED_LOCATE_OR_PATCH"
    ? previous.postNarrowingNoStrongTurns + 1 : 0;
  p.bashOnlyUnlocatedStreak = !p.readUnits.size && turn.tools.length && turn.tools.every(t => t.tool === "bash")
    ? previous.bashOnlyUnlocatedStreak + 1 : 0;
  return p;
}

export function progressSignals(p: Progress) {
  const { noStrongGainStreak, noGainStreak, weakOnlyStreak, noEditDebt, bashOnlyUnlocatedStreak,
    postNarrowingNoStrongTurns } = p;
  return { noStrongGainStreak, noGainWindow: noGainStreak, weakOnlyStreak, noEditDebt,
    bashOnlyUnlocatedStreak, postNarrowingNoStrongTurns };
}
