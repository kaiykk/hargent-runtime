import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  TaskStore, computeRequirementsDigest, readLogPrefix,
  type TaskRecord, type TrustedAcceptanceTarget, type VerificationRecord,
} from "../packages/core/src/index.js";
import { TurnDecisions } from "../packages/cli/src/turn-decisions.js";
import { computeWorkspaceDigest } from "../packages/cli/src/workspace-manager.js";

const stop = "All required host checks passed on the current workspace. Stop calling tools unless further code edits are needed, and ";
const deliver = 'All required host checks passed on the current workspace. Stop calling tools unless further code edits are needed. Begin your reply with "The fix is complete and ready for review." Then concisely summarize what changed and which checks passed.';
const signoff = stop + "present the changes for human sign-off.";
const prefix = "Required check unit: passed.\n";

function fixture(options: {
  human?: boolean; failed?: boolean; convention?: boolean; unverified?: boolean; noDiff?: boolean;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr5a-deliver-"));
  const store = new TaskStore(root);
  const taskId = "delivery";
  const ws = store.getWorkspacePath(taskId);
  const lock = store.acquireTaskLock(taskId, "turn");
  onTestFinished(() => {
    store.releaseTaskLock(lock);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(ws, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
  git("init", "-q");
  const file = path.join(ws, "app.js");
  fs.writeFileSync(file, "original");
  git("add", "app.js");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  if (!options.noDiff) fs.writeFileSync(file, "updated");
  const tree = computeWorkspaceDigest(ws, base);
  const target: TrustedAcceptanceTarget = {
    targetId: "unit", clauseId: "R1", kind: options.convention ? "actionable_convention" : "behavioral_test",
    source: "trusted_manifest", command: "node --test", expectedOutcome: "pass",
  };
  const now = new Date().toISOString();
  const task: TaskRecord = {
    schemaVersion: 1, taskId, title: "Update app", createdAt: now, updatedAt: now, status: "created",
    source: { repoPath: ws, baseCommit: base, dirtyAtStart: false, dirtyFilesAtStart: [], initMode: "head" },
    workspacePath: ws, workspaceBaseCommit: base, lastKnownWorkspaceFingerprint: tree,
    dockerImage: "unused", containerWorkdir: "/workspace", model: "offline", requiredEffort: "max",
    upstreamMode: "local_test_gateway", copyDeps: false, piSessionFile: store.getPiSessionPath(taskId),
    requirements: [{ id: "R1", kind: "initial", text: "Update app", turn: 1, status: "active", addedAt: now }],
    trustedManifest: options.unverified ? undefined : {
      schemaVersion: 1, targets: [target], humanSignoffClauses: options.human ? ["review"] : [],
    },
    turns: [], verifications: [], protocolViolationsTotal: 0, excludedSensitiveFiles: [], notes: [],
  };
  store.append(taskId, { type: "TASK_CREATED", task });
  store.append(taskId, { type: "TURN_STARTED", pid: process.pid, upstreamMode: task.upstreamMode });
  const turns = new TurnDecisions({
    store, taskId, policy: "fixed", remainingRequests: () => 10, wallLeft: () => 120,
    // Supply host evidence for the real gate without invoking a runner.
    async verify(targetId) {
      const record: VerificationRecord = {
        id: "v1", timestamp: now, targetId, targetSource: target.source, targetKind: target.kind,
        command: target.command, specVersion: 1, requirementsDigest: computeRequirementsDigest(task.requirements),
        workspaceTreeSha: tree, workspaceDigest: tree, verificationKind: "test_suite",
        outcome: options.failed ? "failed" : "passed", exitCode: options.failed ? 1 : 0,
        failedTests: options.failed ? 1 : 0, passedTests: options.failed ? 0 : 1,
        timedOut: false, zeroTestsDetected: false, durationMs: 1, outputSnippet: "",
      };
      store.append(taskId, { type: "VERIFICATION_RECORDED", record });
      return record;
    },
  });
  const next = (hasTools = true) => turns.next({
    hasTools, reads: hasTools ? ["app.js"] : [], verifications: new Map(), gainedEvidence: false,
    writeBlocked: false, readRequiredError: false, bashOnly: false, signal: new AbortController().signal,
  });
  const decisions = () => readLogPrefix(store.getLogPath(taskId)).entries.filter(e => e.type === "DECISION_RECORDED");
  const actions = () => decisions().map(d => d.actualExecutedAction);
  return { next, decisions, actions, end: (status: "paused" | "aborted" | "failed") =>
    store.append(taskId, { type: "TURN_ENDED", status }) };
}

it("appends delivery guidance to the first pass without committing completion", async () => {
  const f = fixture();
  const result = await f.next();
  expect(f.actions()).toEqual(["RUN_REQUIRED_VERIFY", "AWAIT_TURN_END"]);
  expect(result).toEqual({ prompt: prefix + deliver });
});

it("repeats delivery guidance after another read without rechecking", async () => {
  const f = fixture();
  await f.next();
  const result = await f.next();
  expect(f.actions()).toEqual(["RUN_REQUIRED_VERIFY", "AWAIT_TURN_END", "AWAIT_TURN_END"]);
  expect(result).toEqual({ prompt: deliver });
});

it("requests only human sign-off on both tool batches when a clause remains", async () => {
  const f = fixture({ human: true });
  const results = [await f.next(), await f.next()];
  expect(f.actions()).toEqual(["RUN_REQUIRED_VERIFY", "AWAIT_TURN_END", "AWAIT_TURN_END"]);
  expect(results).toEqual([{ prompt: prefix + signoff }, { prompt: signoff }]);
});

it.each(["behavior", "convention"])("keeps a failed %s check on R3 repair", async kind => {
  const f = fixture({ failed: true, convention: kind === "convention" });
  const { prompt } = await f.next();
  expect(f.decisions().at(-1)).toMatchObject({ route: "R3", actualExecutedAction: "BOUNDED_REPAIR" });
  expect(prompt).toContain("Repair only the reported failure");
  expect(prompt).not.toMatch(/All required host checks passed|Stop calling tools|ready for review|human sign-off/);
});

it("does not steer an unverified diff even when routed to finish", async () => {
  const f = fixture({ unverified: true });
  expect(await f.next()).toEqual({});
  expect(await f.next(false)).toEqual({});
  expect(f.actions()).toEqual(["AWAIT_TURN_END", "BLOCKED"]);
});

it.each(["paused", "aborted", "failed"] as const)("does not project %s as completed", async status => {
  const f = fixture();
  await f.next();
  f.end(status);
  expect(await f.next()).toEqual({});
  expect(f.actions()).toEqual(["RUN_REQUIRED_VERIFY", "AWAIT_TURN_END", "AWAIT_TURN_END"]);
});

it("continues exploring without a diff", async () => {
  const f = fixture({ noDiff: true });
  const { prompt } = await f.next();
  expect(f.actions()).toEqual(["EXPLORE_TARGETED"]);
  expect(prompt).not.toMatch(/All required host checks passed|Stop calling tools|ready for review|human sign-off/);
});

it.each(["COMPLETE_DELIVER", "HANDOFF_FOR_HUMAN_SIGNOFF"])("records %s silently at a clean stop", async action => {
  const f = fixture({ human: action === "HANDOFF_FOR_HUMAN_SIGNOFF" });
  await f.next();
  expect(await f.next(false)).toEqual({});
  expect(f.actions()).toEqual(["RUN_REQUIRED_VERIFY", "AWAIT_TURN_END", action]);
});
