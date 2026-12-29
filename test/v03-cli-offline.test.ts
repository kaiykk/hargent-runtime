import fs from "node:fs";
import path from "node:path";
import { expect, it, describe } from "vitest";
import { TaskStore, readLogPrefix, projectTaskState } from "../packages/core/src/index.js";
import { exportCheckpoint, restoreCheckpoint } from "../packages/cli/src/checkpoint.js";
import { postCheckCommand } from "../packages/cli/src/post-check-command.js";
import { AuthorizedWriter } from "../packages/cli/src/authorized-writer.js";
import { TurnDecisions } from "../packages/cli/src/turn-decisions.js";
import { type Call, run, change, denial, protectedWrite, complete, signoff, summary, temp, priorUsage,
  admissionRun, unexpectedRun, spoolRun } from "./v03-cli-fixture.js";

it("keeps literal inspections and runners distinct from opaque commands", () => {
  for (const command of ["git status --short", "git diff --stat", "git log -n 2", "git show HEAD", "pwd",
    "git ls-files -z", "git rev-parse HEAD", "git branch --show-current", "cd src && ls -la",
    "wc -l src/a", "head -n 2 src/a", "tail -5 src/a", "cat src/a"])
    expect(postCheckCommand(command), command).toBe("inspection");
  for (const command of ["node --test", "pytest tests/a.py", "python3 -m unittest", "go test ./pkg", "vitest run"])
    expect(postCheckCommand(command), command).toBe("test");
  for (const command of ["git status > file", "ls && pwd", "git diff --output=file", "git checkout src",
    "node --test && echo ok", "echo text", "cat file | head", "ls; node --test"])
    expect(postCheckCommand(command), command).toBeUndefined();
});

it("keeps human sign-off separate from completion even after a denied write", async () => {
  const r = await run([change, denial], 200, "pass", true);
  expect(r.lastDecision?.actualExecutedAction).toBe("HANDOFF_FOR_HUMAN_SIGNOFF");
  expect(r.payloads.at(-1)?.tool_choice).toBe("none");
  expect(r.payloads.at(-1)?.messages.at(-1)?.content).toEqual([{ type: "text", text: signoff }]);
  expect(JSON.stringify(r.payloads)).not.toContain("The fix is complete and ready for review.");
});

it.each([429, 502])("suppresses Pi provider and session retries on pending HTTP %i", async status => {
  const r = await run([], status);
  expect(r.requests).toBe(1);
  expect(r.reservedRequestsCount).toBe(1);
});

it("forks before Pi truncation, meters the serialized batch and serves a host slice", async () => {
  const r = await spoolRun();
  const results = r.events.filter(e => e.type === "tool_end" && e.details.agentTurn === 1);
  expect(results).toHaveLength(5);
  for (const { details } of results.slice(0, 4)) {
    expect(details.rawOutputBytes).toBeGreaterThan(69000);
    expect(details).toMatchObject({ streamComplete: true, passed: true, passedTests: 2 });
  }
  const messages = fs.readFileSync(r.task.piSessionFile, "utf8").trim().split("\n").map(l => JSON.parse(l).message)
    .filter(m => m?.role === "toolResult").map(m => m.content[0].text as string);
  expect(messages[0]).toContain("SP_REF:tool_1_0");
  expect(results.map(e => e.details.truncated)).toEqual([true, false, false, false, false]);
  expect(messages[1]).toContain("DUPLICATE_OF:tool_1_0");
  expect(messages[5]).toContain("TAP version 13");
  expect(messages.slice(0, 5).reduce((n, text) => n + Buffer.byteLength(text), 0)).toBeLessThanOrEqual(24576);
  expect(r.authorizations.size).toBe(2);
  expect(r.events.some(e => e.details.chosenAction === "EXPAND_VERIFY")).toBe(false);
  expect(r.task.dynamicDecision).toBe(true);
  expect(r.task.verifications.map(v => v.targetSource)).toEqual(["trusted_manifest", "host_supplementary"]);
});

it("restores only a still-valid explicit read on the exact same task, version and tree", async () => {
  const read: Call = ["read", { path: "app.js" }];
  const r = await run([[read], [read]]);
  expect(r.explicitReads.size).toBe(1);
  expect(r.authorizations.size).toBe(1);
  expect(r.events.filter(e => e.type === "tool_end")[1]!.details.duplicateOf).toBe("tool_1_0");
  const lock = r.store.acquireTaskLock(r.taskId, "turn");
  try {
    const attempt = () => {
      const writer = new AuthorizedWriter(r.store, r.task, () => { throw new Error("reached write boundary"); });
      writer.onRead = () => false;
      return writer.tools().find(t => t.name === "write")!.execute("resume", { path: "app.js", content: "new" },
        undefined, undefined, {} as never);
    };
    await expect(attempt()).rejects.toThrow("reached write boundary");
    fs.writeFileSync(path.join(r.task.workspacePath, "other.js"), "tree changed");
    await expect(attempt()).rejects.toThrow("READ_REQUIRED");
  } finally { r.store.releaseTaskLock(lock); }
});

it("leaves the intent open and immediately routes to R1 when the supplementary stop is unconfirmed", async () => {
  const r = await run([change], 200, "unconfirmed");
  expect(r.awaitingRecoveryDecision).toBe(true);
  expect(r.pendingIntent?.toolName).toBe("verify");
  expect(r.lastDecision).toMatchObject({ route: "R1", actualExecutedAction: "SUSPEND_FOR_RECOVERY" });
  expect(r.requests).toBe(1);
});
it("persists an inconclusive execution and automatically re-runs only required checks", async () => {
  const r = await run([change], 200, "zero");
  expect(r.task.verifications.map(v => v.checkOutcome ?? v.outcome)).toEqual(["passed", "INCONCLUSIVE_ZERO_TESTS", "passed"]);
  expect(r.lastDecision?.actualExecutedAction).toBe("COMPLETE_DELIVER");
  expect(r.events.filter(e => e.type === "host_verification_recorded").map(e => e.details.targetSource))
    .toEqual(["host_required", "host_supplementary", "host_required"]);
});
it("charges only one supplementary repair across different trees and required green", async () => {
  const r = await run([change, [["authorized_write", { path: "app.js", content: "repair" }]]], 200, "fail");
  expect([...r.supplementaryRepairRoundsBySignature.values()]).toEqual([1]);
  expect(r.hostSupplementaryCheckedTrees.size).toBe(2);
  expect(r.lastDecision?.actualExecutedAction).toBe("ESCALATE_HUMAN");
  expect(r.task.verifications.map(v => v.checkOutcome)).toEqual([undefined, "FAILED_ASSERTION", undefined, "FAILED_ASSERTION"]);
});

it.each(["churn", "reserve"])("blocks shell before intent but admits reads and writes under %s", async kind => {
  const { r, blockedTurn, churn } = await admissionRun(kind);
  const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
  const decisions = entries.filter(e => e.type === "DECISION_RECORDED");
  const prior = decisions[blockedTurn - 2]!;
  expect(prior.chosenAction).toBe(churn ? "TARGETED_LOCATE_OR_PATCH" : "PATCH_IMPLEMENT");
  expect(prior.legalActions).not.toContain("EXPLORE_TARGETED");
  if (!churn) expect(prior.stateVector.remainingRequests).toBe(2);
  const ends = r.events.filter(e => e.type === "tool_end" && e.details.agentTurn === blockedTurn);
  expect(ends[0]?.details).toMatchObject({ errorCode: "ADMISSION_NARROWED", progressTier: "zero", isError: true });
  expect(ends.slice(1).map(e => e.details.isError)).toEqual([false, false, false]);
  expect(ends.at(-1)?.details.writeOutcome).toBe("committed");
  expect(entries.some(e => e.type === "ACTION_INTENT" && e.toolCallId === ends[0]!.details.callId)).toBe(false);
  expect(r.shellCount).toBe(churn ? 3 : 0);
  expect(r.awaitingRecoveryDecision).toBe(false);
  expect(r.lastDecision?.actualExecutedAction).toBe("COMPLETE_DELIVER");
  expect(ends[0]!.details.exitCode).toBe(126);
});

describe("v0.3.1 single-shot finalization", () => {
  it.each(["READ_REQUIRED", "WRITE_DENIED"])("steers once after green %s and replays the WAL", async code => {
    const r = await run([change, [code === "WRITE_DENIED" ? protectedWrite : denial[1]!]], 200, "pass", false, 20, false, { summary });
    const end = r.events.findLast(e => e.type === "tool_end")!;
    expect(end.details).toMatchObject({ isError: true, errorCode: code, writeOutcome: "denied_pre_write" });
    expect(r.payloads.map(p => p.tool_choice)).toEqual([undefined, undefined, "none"]);
    const last = r.payloads.at(-1)!;
    expect(last.tools.length).toBeGreaterThan(0);
    expect(last.messages[0]?.role).toBe("system");
    for (const p of r.payloads.slice(0, 2)) {
      expect(JSON.stringify(p.tools)).toBe(JSON.stringify(last.tools));
      expect(JSON.stringify(p.messages[0])).toBe(JSON.stringify(last.messages[0]));
    }
    expect(last.messages.at(-1)?.content).toEqual([{ type: "text", text: complete }]);
    expect(JSON.stringify(last.messages)).not.toContain("Call the dedicated read tool");
    expect(r.task.turns.at(-1)).toMatchObject({ stopReason: "completed", assistantSummary: summary });
    expect(r.lastDecision?.actualExecutedAction).toBe("COMPLETE_DELIVER");
    const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
    const start = entries.findLastIndex(e => e.type === "TELEMETRY" && e.event.type === "tool_start");
    const stop = entries.findLastIndex(e => e.type === "TELEMETRY" && e.event.type === "tool_end");
    const pending = entries.slice(0, stop + 1);
    expect(projectTaskState(entries.slice(0, start)).finalization).toMatchObject({
      priorDeliverableR4OnTree: "COMPLETE_DELIVER", finalizeOnlyArmedOnTree: false });
    expect(projectTaskState(pending).finalization).toMatchObject({ specVersion: 1,
      workspaceTreeSha: end.details.preWorkspaceDigest, finalizeOnlyArmedOnTree: true });
    expect(entries.filter(e => e.type === "REQUEST_RESERVED" && e.consumeFinalization)).toHaveLength(1);
    expect(r.finalization).toMatchObject({ consumed: true, finalizeOnlyArmedOnTree: false });
    expect(entries.some(e => e.type === "ACTION_INTENT" && e.toolCallId === end.details.callId)).toBe(false);
  });
});

it("keeps the step-9 pre-green denial outside finalization", async () => {
  const r = await run([[protectedWrite], change]);
  expect(r.events.find(e => e.type === "tool_end")?.details)
    .toMatchObject({ writeOutcome: "denied_pre_write", errorCode: "WRITE_DENIED" });
  expect(r.payloads.every(p => p.tool_choice !== "none")).toBe(true);
  expect(r.finalization).toMatchObject({ finalizeOnlyArmedOnTree: false, consumed: false });
});

it("waits for the first clean R4 even with a denial in the edit batch and a skipped sibling", async () => {
  const r = await run([[...change, denial[1]!], [denial[1]!]], 200, "skip");
  expect(r.task.verifications.map(v => v.targetSource)).toEqual(["trusted_manifest"]);
  expect(r.hostSupplementaryCheckedTrees.has(r.task.lastKnownWorkspaceFingerprint!)).toBe(true);
  expect(r.payloads.map(p => p.tool_choice)).toEqual([undefined, undefined, "none"]);
  expect(JSON.stringify(r.payloads[1]?.messages)).not.toContain("Call the dedicated read tool");
  expect(r.payloads[2]?.messages.at(-1)?.content).toEqual([{ type: "text", text: complete }]);
});

it("keeps both denial kinds in repair when the supplementary check failed", async () => {
  const r = await run([change, [protectedWrite, denial[1]!]], 200, "fail");
  expect(r.task.verifications.at(-1)?.checkOutcome).toBe("FAILED_ASSERTION");
  expect(r.events.filter(e => e.type === "tool_end" && e.details.agentTurn === 2).map(e => e.details.errorCode))
    .toEqual(["WRITE_DENIED", "READ_REQUIRED"]);
  expect(r.finalization).toBeUndefined();
  expect(JSON.stringify(r.payloads)).not.toContain("The fix is complete and ready for review.");
  expect(r.payloads.every(p => p.tool_choice !== "none")).toBe(true);
  expect(r.lastDecision?.actualExecutedAction).toBe("ESCALATE_HUMAN");
});

it.each(["fixed", "unflagged"])("preserves v1 steering and payloads in the %s case", async variant => {
  const r = await run([change, [denial[1]!]], 200, "pass", false, 20, false, {
    policy: variant === "fixed" ? "fixed" : "adaptive", unflagged: variant === "unflagged" });
  expect(r.lastDecision?.stateVector.weightsVersion).toBe("v1");
  expect(r.finalization).toBeUndefined();
  expect(r.payloads.every(p => p.tool_choice !== "none")).toBe(true);
  expect(JSON.stringify(r.payloads.at(-1)?.messages)).toContain("Call the dedicated read tool");
});

it.each(["writes", "bash", "authorized_delete", "read", "unknown", "empty"])(
  "escalates without another request or intent for unexpected %s", async kind => {
    const { r, calls } = await unexpectedRun(kind);
    expect(r.requests).toBe(3);
    expect(r.payloads.at(-1)?.tool_choice).toBe("none");
    expect(r.shellCount).toBe(0);
    expect(r.task.turns.at(-1)).toMatchObject({ stopReason: "paused_escalation", assistantSummary: "" });
    expect(r.awaitingRecoveryDecision).toBe(false);
    expect(fs.readFileSync(path.join(r.task.workspacePath, "app.js"), "utf8")).toBe("updated");
    const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
    const spent = entries.findIndex(e => e.type === "REQUEST_RESERVED" && e.consumeFinalization);
    expect(spent).toBeGreaterThan(0);
    expect(entries.slice(spent).some(e => e.type === "ACTION_INTENT")).toBe(false);
    const ends = r.events.filter(e => (e.type === "tool_end" || e.type === "finalize_blocked") && e.details.agentTurn === 3);
    if (kind !== "writes" && kind !== "empty") {
      expect(ends[0]).toMatchObject({ type: "finalize_blocked", details: { tool: kind, callId: "tool_3_0" } });
      expect(r.events.some(e => e.type === "tool_start" && e.details.agentTurn === 3)).toBe(false);
    }
    expect(ends).toHaveLength(kind === "empty" ? 0 : calls.length);
    for (const { details } of ends) {
      expect(details.isError).toBe(true);
      expect(details.exitCode).toBeUndefined();
      if (kind === "writes") {
        expect(details.writeOutcome).toBe("denied_pre_write");
        expect(details.preWorkspaceDigest).toBe(details.postWorkspaceDigest);
        expect(details.preCodeTreeDigest).toBe(details.postCodeTreeDigest);
      }
    }
  });

it("restores an armed WAL from disk once and discards it after drift, spec changes or lost verification", async () => {
  const r = await run([change, [protectedWrite]]);
  const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
  const pending = entries.slice(0, entries.findIndex(e => e.type === "REQUEST_RESERVED" && e.consumeFinalization));
  const { taskId } = r;
  const store = new TaskStore(temp());
  const lock = store.acquireTaskLock(taskId, "turn");
  try {
    fs.writeFileSync(store.getLogPath(taskId), pending.map(e => JSON.stringify(e) + "\n").join(""));
    const decisions = (wall = 120) => new TurnDecisions({ store, taskId, policy: "adaptive", dynamic: true,
      wallLeft: () => wall, remainingRequests: () => 1, verify: async () => undefined });
    expect(decisions().pendingFinalization()?.prompt).toBe(complete);
    for (const wall of [120, 0]) {
      const result = await decisions(wall).next({ hasTools: false, reads: [], bashOnly: false, verifications: new Map(),
        readRequiredError: false, writeBlocked: false, summary: false,
        signal: wall ? AbortSignal.abort() : new AbortController().signal });
      expect(result).toEqual({ end: true, paused: wall ? "paused_signal" : "paused_timeout" });
      expect(store.project(taskId).lastDecision?.stateVector.allRequiredTargetsGreen).toBe(true);
      expect(decisions().pendingFinalization()?.prompt).toBe(complete);
    }
    const { specVersion, workspaceTreeSha } = decisions().pendingFinalization()!;
    // Old standalone consumption records must still disarm exactly once.
    const old = { type: "FINALIZE_ONLY_CONSUMED" as const, specVersion, workspaceTreeSha };
    store.append(taskId, old);
    expect(decisions().pendingFinalization()).toBeUndefined();
    expect(() => store.append(taskId, old)).toThrow("Invalid finalization scope");
  } finally { store.releaseTaskLock(lock); }

  const timestamp = pending.at(-1)!.timestamp;
  const workspaceTreeSha = r.task.lastKnownWorkspaceFingerprint!;
  const after = (event: typeof entries[number]) => projectTaskState([...pending, event]).finalization;
  expect(after({ type: "REQUIREMENT_SUPERSEDED", requirementId: "R1", timestamp })).toBeUndefined();
  expect(after({ type: "PROGRESS_RECORDED", timestamp, specVersion: 1, workspaceTreeSha,
    facts: { tools: [{ tool: "write", treeChanged: true }] } })).toBeUndefined();
  expect(after({ type: "VERIFICATION_RECORDED", timestamp,
    record: { ...r.task.verifications[0]!, id: "failed", outcome: "failed", failedTests: 1 } })).toBeUndefined();
  expect(after({ type: "VERIFICATION_RECORDED", timestamp,
    record: { ...r.task.verifications[1]!, id: "veto", checkOutcome: "FAILED_ASSERTION" } })).toBeUndefined();
  const stop = pending.findLastIndex(e => e.type === "TELEMETRY" && e.event.type === "tool_end");
  const start = pending.findLastIndex(e => e.type === "TELEMETRY" && e.event.type === "tool_start");
  const beforeEnd = pending.slice(0, stop), receipt = pending[stop]!;
  if (receipt.type !== "TELEMETRY") throw new Error("Missing paired denial.");
  for (const delta of [{ postWorkspaceDigest: "changed" }, { postCodeTreeDigest: "changed" },
      { errorCode: "STALE_READ" }, { callId: "different" }, { agentTurn: 99 }, { specVersion: 2 }, { writeOutcome: "unconfirmed" }]) {
    const event = { ...receipt.event, details: { ...receipt.event.details, ...delta } };
    expect(projectTaskState([...beforeEnd, { ...receipt, event }]).finalization?.finalizeOnlyArmedOnTree).not.toBe(true);
  }
  expect(projectTaskState([...pending.slice(0, start), receipt]).finalization).toBeUndefined();
  expect(projectTaskState([...beforeEnd, { ...receipt, event: { ...receipt.event, turn: 99 } }]).finalization).toBeUndefined();
  const duplicate = structuredClone(pending);
  for (const i of [start, stop]) {
    const e = duplicate[i]!;
    if (e.type === "TELEMETRY") e.event.details.callId = "tool_1_1";
  }
  expect(projectTaskState(duplicate.slice(0, stop + 1)).finalization).toBeUndefined();
  // The subsequent R4 can establish another preview, never retroactively arm this denial.
  expect(projectTaskState(duplicate).finalization?.finalizeOnlyArmedOnTree).toBe(false);
  expect(projectTaskState([...beforeEnd, { type: "ACTION_INTENT", timestamp, actionSeq: r.lastActionSeq + 1,
    actionKey: "interrupted", toolCallId: String(receipt.event.details.callId), toolName: "write",
    sideEffectClass: "workspace_write", preWorkspaceDigest: workspaceTreeSha }, receipt]).finalization).toBeUndefined();
  const noR4 = beforeEnd.filter(e => e.type !== "DECISION_RECORDED" || e.route !== "R4");
  expect(projectTaskState([...noR4, receipt]).finalization).toBeUndefined();
});

it.each(["pass", "skip"])("resumes the unsent FINALIZE_ONLY request across CLI processes after supplementary %s", async mode => {
  for (const unexpected of [true, false]) {
    const batches: Call[][] = [change, [denial[3]!]];
    // A fresh read in the same batch would authorize the overwrite under ordinary admission.
    if (unexpected) batches.push([change[0]!, ["authorized_write", { path: "app.js", content: "second write" }]]);
    const r = await run(batches, 200, mode, false, 20, false, { maxTurns: 2, escalated: true, summary });
    expect(r.task.turns.at(-1)?.stopReason).toBe("paused_max_turns");
    expect(r.payloads).toHaveLength(2);
    expect(r.events.findLast(e => e.type === "tool_end")?.details).toMatchObject({
      tool: "authorized_write", errorCode: "READ_REQUIRED", writeOutcome: "denied_pre_write" });
    const log = () => readLogPrefix(r.store.getLogPath(r.taskId)).entries;
    const paused = log();
    expect(paused.some(e => e.type === "DECISION_RECORDED" && e.checkOutcome ===
      (mode === "pass" ? "PASSED" : "SKIPPED_NO_CANDIDATE"))).toBe(true);
    expect(paused.some(e => e.type === "DECISION_RECORDED" && e.reasonCode === "FINALIZE_ONLY")).toBe(true);
    expect(paused.some(e => e.type === "REQUEST_RESERVED" && e.consumeFinalization)).toBe(false);
    expect(r.lastDecision).toMatchObject({ route: "R4", reasonCode: "FINALIZE_ONLY" });
    expect(r.finalization).toMatchObject({ finalizeOnlyArmedOnTree: true, consumed: false });
    const result = await r.resume();
    const after = r.store.project(r.taskId);
    const suffix = log().slice(paused.length);
    expect(r.payloads[2]?.tool_choice).toBe("none");
    expect(r.payloads).toHaveLength(3);
    expect(suffix.filter(e => e.type === "ACTION_INTENT")).toHaveLength(0);
    expect(fs.readFileSync(path.join(r.task.workspacePath, "app.js"), "utf8")).toBe("updated");
    expect(suffix.filter(e => e.type === "REQUEST_RESERVED" && e.consumeFinalization)).toHaveLength(1);
    expect(after.specVersion).toBe(r.specVersion);
    expect(after.lastCommittedWorkspaceDigest).toBe(r.lastCommittedWorkspaceDigest);
    expect(after.task.staleVerificationIds ?? []).toEqual([]);
    expect(JSON.stringify(r.payloads[2]?.messages[0])).toBe(JSON.stringify(r.payloads[0]?.messages[0]));
    expect(JSON.stringify(r.payloads[2]?.tools)).toBe(JSON.stringify(r.payloads[0]?.tools));
    expect(r.payloads[2]?.messages.at(-1)?.content).toEqual([
      { type: "text", text: expect.stringContaining("\n" + complete) },
    ]);
    expect(result.code, result.stderr).toBe(unexpected ? 3 : 0);
    expect(after.task.turns.at(-1)).toMatchObject({ kind: "resume",
      stopReason: unexpected ? "paused_escalation" : "completed", assistantSummary: unexpected ? "" : summary });
    if (unexpected) {
      expect(after.events.findLast(e => e.type === "tool_end")?.details).toMatchObject({
        callId: "tool_3_1", tool: "authorized_write", isError: true, writeOutcome: "denied_pre_write" });
    } else {
      expect(after.lastDecision?.actualExecutedAction).toBe("COMPLETE_DELIVER");
      expect(JSON.parse(result.stdout).assessment.releaseGate.allowed).toBe(true);
    }
  }
});

describe("v0.3.2 Pi end-to-end budget enforcement", () => {
  const detail = "TASK_BUDGET_EXCEEDED[run]: committed($0.0656) + reserve($0.1351) > cap($0.2000)";
  for (const policy of ["fixed", "adaptive"] as const) {
    for (const length of [undefined, "compact"] as const) {
      it.each([
        ["TASK_BUDGET_EXCEEDED", "TASK_BUDGET_EXCEEDED"],
        ["STAGE_BUDGET_EXCEEDED", "STAGE_BUDGET_EXCEEDED"],
        ["RUN_REQUEST_LIMIT_EXCEEDED", "RUN_REQUEST_LIMIT_EXCEEDED"],
        ["HTTP 429 JSON message", { message: "HTTP 429: " + detail }],
        ["429 plain text", { message: "429: " + detail, plain: true }],
      ] as const)(
        policy + " " + (length ?? "normal") + " stops after one %s", async (_, reject) => {
          const r = await run(length ? [[["read", { path: "app.js" }]]] : [], 200, "pass", false, 20, false,
            { policy, reject, length, expectedCode: 1, padding: length ? 150000 : 0 });
          expect(r.requests, JSON.stringify(r.task.turns[0]?.errorMessage)).toBe(length ? 3 : 1);
          if (length) expect(JSON.stringify(r.payloads[2]?.messages)).toMatch(/summar|compaction/i);
          expect(r.task.turns.at(-1)).toMatchObject({ stopReason: "error", errorCategory: "upstream_budget_exceeded" });
          const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
          expect(entries.filter(e => e.type === "REQUEST_SETTLED" && e.httpStatus === 429))
            .toMatchObject([{ budgetOutcome: "zero_charge", actualCostUsd: 0 }]);
          expect(r.reservedRequestsCount).toBe(r.requests);
        });
    }
    it(policy + " retries a transient 429", async () => {
      const r = await run([], 200, "pass", false, 20, false, { policy, reject: "RATE_LIMIT" });
      expect(r.requests).toBe(2);
      expect(r.task.turns[0]?.stopReason).toBe("completed");
    });
  }
  it("settles a length stop before finally aborts active sockets", async () => {
    const r = await run([], 200, "pass", false, 20, false, { length: "drain", expectedCode: 1, maxUsd: .2 });
    expect(r.requests).toBe(1);
    expect(readLogPrefix(r.store.getLogPath(r.taskId)).entries.filter(e => e.type === "REQUEST_SETTLED"))
      .toMatchObject([{ budgetOutcome: "settled", actualCostUsd: .0000042 }]);
  });
  it("maps a spent dynamic budget explicitly and refuses resume before container startup", async () => {
    const r = await run([[["read", { path: "app.js" }]]], 200, "pass", false, 51, false,
      { maxUsd: .06, firstUsage: priorUsage(6000000), expectedCode: 3 });
    expect(r.lastDecision).toMatchObject({ chosenAction: "PAUSED", reasonCode: "LOCAL_BUDGET_EXHAUSTED" });
    expect(r.task.turns[0]).toMatchObject({ stopReason: "paused_budget_limit", errorCategory: "local_budget_limit" });
    const cursor = readLogPrefix(r.store.getLogPath(r.taskId)).entries.length;
    const retry = await r.resume("--max-cost-usd", "1", "--max-output-tokens", "384000");
    expect(retry.code, retry.stderr).toBe(3);
    const after = r.store.project(r.taskId);
    expect(after.task.turns.at(-1)).toMatchObject({ stopReason: "paused_budget_limit", agentTurns: 0 });
    expect(after.lastPiCheckpointOffset).toBe(r.lastPiCheckpointOffset);
    expect(readLogPrefix(r.store.getLogPath(r.taskId)).entries.slice(cursor).some(e =>
      e.type === "CONTAINER_STARTED" || e.type === "REQUEST_RESERVED" || e.type === "TURN_STARTED")).toBe(false);
    expect(r.payloads).toHaveLength(1);
  });

  it("narrows bash before intent with fifty requests and a valid write grant", async () => {
    const r = await run([[["read", { path: "app.js" }]], [["bash", { command: "pwd" }]]],
      200, "pass", false, 51, false, { maxUsd: .06 });
    const entries = readLogPrefix(r.store.getLogPath(r.taskId)).entries;
    expect(entries.find(e => e.type === "DECISION_RECORDED")).toMatchObject({
      chosenAction: "PATCH_IMPLEMENT", stateVector: { hasValidWriteGrant: true, remainingRequests: 50,
        allocatableBudgetUsd: 0, allocatableRequests: 48 } });
    expect(r.events.find(e => e.type === "tool_end" && e.details.tool === "bash")?.details)
      .toMatchObject({ errorCode: "ADMISSION_NARROWED", exitCode: 126 });
    expect(entries.filter(e => e.type === "ACTION_INTENT" && e.toolName === "bash")).toHaveLength(0);
    expect(r.shellCount).toBe(0);
  });

  it("exports and restores a first read followed by a preflight pause", async () => {
    const r = await run([[["read", { path: "app.js" }]]], 200, "pass", false, 51, false,
      { maxUsd: .06, padding: 90000, expectedCode: 3 });
    expect(r.task.turns[0]?.stopReason).toBe("paused_budget_limit");
    expect(r.lastPiCheckpointOffset).toBeGreaterThan(0);
    const out = path.join(temp(), "checkpoint"), target = path.join(temp(), "restored");
    exportCheckpoint(r.store, r.taskId, out);
    const restored = restoreCheckpoint(out, target, "copy");
    expect(restored.piCheckpointOffset).toBe(r.lastPiCheckpointOffset);
    expect(restored.task.localBudget).toEqual(r.task.localBudget);
    expect(new TaskStore(target).project("copy").committedCostNano).toBe(r.committedCostNano);
  });
});
