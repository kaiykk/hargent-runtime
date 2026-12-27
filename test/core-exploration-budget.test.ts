import { describe, expect, it } from "vitest";
import {
  ExplorationBudgetStateMachine,
  classifyExplorationTool,
} from "../packages/core/src/index.js";

describe("Core exploration budget", () => {
  it("runs pure @hargent/core ExplorationBudgetStateMachine with zero CLI/Pi dependencies", () => {
    const events: Array<Record<string, unknown>> = [];
    let now = 0;
    const sm = new ExplorationBudgetStateMachine({
      wallTimeoutMs: 240_000,
      maxAgentTurns: 25,
      now: () => now,
      onEvent: (e) => events.push(e),
    });
    expect(classifyExplorationTool("bash", "go test ./...")).toBe("verify_or_build");
    expect(classifyExplorationTool("edit")).toBe("mutating");
    expect(classifyExplorationTool("read")).toBe("read_or_other");

    for (let t = 1; t <= 4; t += 1) {
      sm.onAgentTurnStart(t);
      expect(sm.beforeTool("read_or_other", "read").action).toBe("allow");
      expect(sm.afterTool("read_or_other", "read", 2_000)).toEqual({});
    }
    sm.onAgentTurnStart(5);
    expect(sm.beforeTool("read_or_other", "read").action).toBe("allow");
    expect(sm.afterTool("read_or_other", "read", 2_000).appendNotice).toContain("[HARGENT BUDGET NOTICE]");

    for (let t = 6; t <= 10; t += 1) {
      sm.onAgentTurnStart(t);
      expect(sm.beforeTool("read_or_other", "read").action).toBe("allow");
      sm.afterTool("read_or_other", "read", 2_000);
    }
    sm.onAgentTurnStart(11);
    const stop = sm.beforeTool("read_or_other", "bash");
    expect(stop.action).toBe("hard_stop");
    expect(sm.beforeTool("mutating", "edit").action).toBe("allow");
    now = 150_000;
    expect(sm.afterTool("mutating", "edit", 100).appendNotice).toContain("[HARGENT DELIVERY NOTICE]");
    expect(events.some((e) => e.stage === "hard_stop_refusal")).toBe(true);
  });
});
