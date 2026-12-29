import { describe, expect, it } from "vitest";
import { projectTaskState, type TaskRecord, type LogEntry } from "../packages/core/src/index.js";
import { advanceProgress, classifyTurnProgress, emptyProgress, type ToolFact } from "../packages/core/src/working-set-progress.js";

import { decide } from "./v03-decision-fixture.js";

const bash = (outputDigest: string): ToolFact => ({ tool: "bash", outputDigest, streamComplete: true, exitCode: 0, empty: !outputDigest });
describe("Suite 1B — admission and progress", () => {
  it.each(["", "same"])("stops confirmed repeats independently of arguments [%s]", digest => {
    let p = emptyProgress();
    for (let t = 0; t < (digest ? 4 : 3); t++) p = advanceProgress(p, { tools: [{ ...bash(digest || "empty"), empty: !digest }] });
    expect(p.noGainStreak).toBe(3);
    expect(decide(p).chosenAction).toBe("ESCALATE_HUMAN");
  });
  it.each(["distinct", "opaque"])("narrows %s churn, then requires two ignored pivots", mode => {
    let p = emptyProgress();
    for (let t = 1; t <= 6; t++) {
      const previousAction = decide(p, { hasValidWriteGrant: false }).chosenAction;
      p = advanceProgress(p, { tools: [mode === "distinct" ? bash(String(t)) : { tool: "bash" }], previousAction });
      expect(p.noGainStreak).toBe(0);
      if (t >= 3 && t < 6) expect(decide(p).legalActions).toEqual(["TARGETED_LOCATE_OR_PATCH"]);
    }
    expect(decide(p).chosenAction).toBe("ESCALATE_HUMAN");
  });
  it("survives 30 turns with real read deltas, edits and keeps replay/denial out of progress", () => {
    let p = emptyProgress(), patches = 0;
    for (let t = 1; t <= 40; t++) {
      const previousAction = decide(p).chosenAction;
      expect(previousAction).not.toBe("ESCALATE_HUMAN");
      if (previousAction === "PATCH_IMPLEMENT") patches++;
      const fact = t === 30 ? { tool: "edit", treeChanged: true } :
        previousAction === "TARGETED_LOCATE_OR_PATCH" || t % 3 === 0 ? { tool: "read", readUnits: ["file:" + t] } : bash(String(t));
      p = advanceProgress(p, { previousAction, tools: [fact] });
      if (t === 30) expect(p.noEditDebt).toBe(0);
    }
    expect(patches).toBeGreaterThanOrEqual(27);
    for (const fact of [{ ...bash("new"), replayed: true }, { tool: "write", denied: true }])
      expect(classifyTurnProgress({ tools: [fact] }, p).progressTier).toBe("zero");
    expect(classifyTurnProgress({ tools: [{ ...bash("diagnostic"), exitCode: 1 }] }).progressTier).toBe("weak");
  });
  it("reserves actual requests and wall before scoring, with fixed policy unchanged", () => {
    for (const remainingRequests of [0, 1, 2]) {
      const d = decide(emptyProgress(), { remainingRequests, supplementaryEligible: true });
      expect(d.legalActions).not.toContain("EXPLORE_TARGETED");
      expect(d.stateVector).toMatchObject({ weightsVersion: "v2", allocatableRequests: 0, allocatableWallSec: 540 });
    }
    expect(decide(emptyProgress(), { wallLeft: 0 }).chosenAction).toBe("PAUSED");
    expect(decide(emptyProgress(), { policy: "fixed", remainingRequests: 1 }).stateVector.weightsVersion).toBe("v1");
    expect(decide(emptyProgress(), { noEditDebt: 99 }).chosenAction).toBe("TARGETED_LOCATE_OR_PATCH");
  });
  it("rebuilds independent progress per tree and resets on specification mutation", () => {
    const timestamp = "2026-01-01T00:00:00Z";
    const task = { taskId: "t", requirements: [], turns: [], verifications: [], status: "created" } as unknown as TaskRecord;
    const entries: LogEntry[] = [{ type: "TASK_CREATED", task, timestamp }];
    for (const workspaceTreeSha of ["a", "b", "a"]) entries.push({ type: "PROGRESS_RECORDED", timestamp,
      workspaceTreeSha, specVersion: 1, facts: { tools: [bash("digest")], previousAction: "PATCH_IMPLEMENT" } });
    const state = projectTaskState(entries);
    expect(state.progressByTree.get("a")).toMatchObject({ noGainStreak: 1, noEditDebt: 2 });
    expect(state.progressByTree.get("b")).toMatchObject({ weakOnlyStreak: 1, noEditDebt: 1 });
    expect(projectTaskState(JSON.parse(JSON.stringify(entries))).progressByTree).toEqual(state.progressByTree);
    entries.push({ type: "REQUIREMENT_ADDED", timestamp, requirement: {
      id: "R2", turn: 2, text: "new", kind: "constraint", status: "active", addedAt: timestamp } });
    expect(projectTaskState(entries).progressByTree.size).toBe(0);
  });
});
