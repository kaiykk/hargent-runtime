import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  TaskStore, TestTimeDecisionEngine, projectTaskState, readLogPrefix, type DecisionPolicy, type DecisionState,
  type TaskRecord, type TrustedAcceptanceTarget, type VerificationRecord,
} from "../packages/core/src/index.js";
import * as driver from "../packages/cli/src/agent-driver.js";
import * as sandbox from "../packages/cli/src/docker-sandbox.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { WorkspaceGuardError } from "../packages/cli/src/workspace-manager.js";
import * as workspace from "../packages/cli/src/workspace-manager.js";
import { createNonExecutingDockerDouble, FAKE_IMAGE, runBuiltCli, suiteManifest } from "./cli-offline-fixture.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("bounded teardown", () => {
  function clock() {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const wait = vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, ms) => {
      now += ms!;
      return "timed-out";
    });
    return { wait, advance(ms: number) { now += ms; } };
  }
  const ok = { status: 0, stdout: "", stderr: "" };
  const absent = { ...ok, status: 1, stderr: "No such container: test" };
  const inspect = ["inspect", "--format", "{{.State.Running}}", "test"];
  it.each([{ ...ok, stdout: "false\n" }, absent])("does not retry a stopped or absent container ($status)", result => {
    const { wait } = clock();
    const run = vi.fn().mockReturnValueOnce(ok).mockReturnValueOnce(result).mockReturnValueOnce(ok);
    sandbox.quiesceContainer("test", run);
    expect(run.mock.calls).toEqual([[["kill", "test"], 45000], [inspect, 45000], [["rm", "-f", "test"], 45000]]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("retries kill once, then requires absence on a competing removal", () => {
    clock();
    const running = { ...ok, stdout: "true" };
    const run = vi.fn().mockReturnValueOnce(ok).mockReturnValueOnce(running).mockReturnValueOnce(running)
      .mockReturnValueOnce(ok).mockReturnValueOnce({ ...ok, stdout: "false" })
      .mockReturnValueOnce({ ...ok, status: 1, stderr: "removal in progress" }).mockReturnValueOnce(absent);
    sandbox.quiesceContainer("test", run);
    const kill = ["kill", "test"];
    expect(run.mock.calls).toEqual([[kill, 45000], [inspect, 45000], [inspect, 44980], [kill, 44980], [inspect, 44940],
      [["rm", "-f", "test"], 44940], [inspect, 10000]]);
  });

  it("recovers a transient inspect error and shares the deadline through the removal probe", () => {
    const { advance } = clock();
    const run = vi.fn().mockImplementationOnce(() => { advance(40000); return ok; })
      .mockReturnValueOnce({ ...ok, stdout: "false", error: new Error("disconnected") })
      .mockReturnValueOnce({ ...ok, stdout: "false" })
      .mockImplementationOnce(() => { advance(4900); return { ...ok, status: 1 }; })
      .mockReturnValueOnce(absent);
    sandbox.quiesceContainer("test", run);
    expect(run.mock.calls).toEqual([[["kill", "test"], 45000], [inspect, 5000], [inspect, 4980],
      [["rm", "-f", "test"], 4980], [inspect, 80]]);
  });

  it.each([false, true])("stops before the next probe when the shared deadline expires, removal=%s", removal => {
    const { wait, advance } = clock();
    const run = vi.fn(([cmd]: string[], ms?: number) => {
      if (cmd === "kill") advance(44990);
      if (cmd === "rm") return { ...ok, status: 1, stderr: "busy" };
      return { ...ok, stdout: removal ? "false" : "true" };
    });
    expect(() => sandbox.quiesceContainer("test", run)).toThrow(removal ? /remove stopped/ : /Cannot prove/);
    expect(run.mock.calls.map(([[cmd], ms]) => [cmd, ms])).toEqual([
      ["kill", 45000], ["inspect", 10], ...(removal ? [["rm", 10], ["inspect", 10]] : []),
    ]);
    expect(wait.mock.calls.map(c => c[3])).toEqual([10]);
    expect(Date.now()).toBe(45000);
  });

  it.each(["true", "unknown", "error"])("refuses takeover after bounded %s probes", state => {
    clock();
    const run = vi.fn((_args: string[]) => ({ ...ok, stdout: state, status: state === "error" ? 1 : 0 }));
    expect(() => sandbox.quiesceContainer("test", run)).toThrow("Cannot prove container test stopped. Refusing takeover.");
    const commands = run.mock.calls.map(([args]) => args[0]);
    expect(commands.filter(cmd => cmd === "inspect")).toHaveLength(6);
    expect(commands.filter(cmd => cmd === "kill")).toHaveLength(state === "true" ? 2 : 1);
    expect(commands).not.toContain("rm");
  });
});

const target: TrustedAcceptanceTarget = { targetId: "suite", clauseId: "R1", source: "trusted_manifest",
  kind: "behavioral_test", command: "node --test suite.test.js", expectedOutcome: "pass" };
function decide(policy: DecisionPolicy, failed: boolean, changes: Partial<DecisionState>) {
  return TestTimeDecisionEngine.decide({
    policy, decisionSeq: 1, hasUnclosedIntent: false, writeBlocked: false, readOnlyTurn: false,
    hasValidWriteGrant: true, steps: 2, noGainWindow: 0, sameFailureStreak: 0,
    unlocatedClauses: 0, locatedTargetFiles: 1, untestedModifiedModules: 1, runnableOptionalChecks: 0,
    allocatableRequests: 50, allocatableWallSec: 600,
    releaseGateInput: { specVersion: 1, workspaceTreeSha: "tree", executionState: "completed",
      protocolViolation: false, hasDiff: true, workspaceDiverged: false, targets: [target], manifestBound: true,
      activeClauses: ["R1"], humanSignoffClauses: [], humanSignoffs: [], assertionWeakeningFindings: [],
      verifications: [{ targetId: target.targetId, workspaceTreeSha: "tree", specVersion: 1, source: target.source,
        state: failed ? "failed" : "test_pass", passedTests: failed ? 0 : 1, zeroTestsDetected: false }] },
    ...changes,
  });
}

it.each([
  [0, 0, "BOUNDED_REPAIR"], [1, 0, "EXPLORE_TARGETED"], [1, 1, "ESCALATE_HUMAN"],
  [1, 3, "ESCALATE_HUMAN"], [2, 0, "ESCALATE_HUMAN"], [3, 0, "ESCALATE_HUMAN"],
] as const)("R3 streak %i no gain %i selects %s", (sameFailureStreak, noGainWindow, chosenAction) => {
  const signals = { sameFailureStreak, noGainWindow };
  const adaptive = decide("adaptive", true, signals);
  expect(adaptive).toMatchObject({ route: "R3", chosenAction, stateVector: { failedRequiredTargets: 1 } });
  if (chosenAction === "EXPLORE_TARGETED")
    expect(adaptive.scores.EXPLORE_TARGETED).toBeGreaterThan(Math.max(adaptive.scores.BOUNDED_REPAIR!, adaptive.scores.ESCALATE_HUMAN!));
  expect(decide("fixed", true, signals)).toMatchObject({ route: "R3",
    chosenAction: sameFailureStreak < 2 ? "BOUNDED_REPAIR" : "ESCALATE_HUMAN" });
});

it.each([
  [1, 0, 50, 600, true], [1, 0, 15, 180, true], [1, 0, 4, 600, false], [1, 0, 50, 25, false],
  [0, 0, 50, 600, false], [0, 1, 50, 600, false], [0, 3, 50, 600, false],
] as const)("R4 risk %i checks %i requests %i wall %i expands=%s", (
  untestedModifiedModules, runnableOptionalChecks, allocatableRequests, allocatableWallSec, expand,
) => {
  const signals = { untestedModifiedModules, runnableOptionalChecks, allocatableRequests, allocatableWallSec };
  const adaptive = decide("adaptive", false, signals);
  expect(adaptive).toMatchObject({ route: "R4", chosenAction: expand ? "EXPAND_VERIFY" : "FINISH_OR_HANDOFF" });
  if (allocatableWallSec < 30) {
    expect(adaptive.legalActions).toEqual(["FINISH_OR_HANDOFF"]);
    expect(adaptive.scores.EXPAND_VERIFY).toBeUndefined();
  } else if (untestedModifiedModules || runnableOptionalChecks) {
    expect(adaptive.legalActions).toEqual(["EXPAND_VERIFY", "FINISH_OR_HANDOFF"]);
    const delta = adaptive.scores.EXPAND_VERIFY! - adaptive.scores.FINISH_OR_HANDOFF!;
    expect(expand ? delta : -delta).toBeGreaterThan(0);
  }
  expect(decide("fixed", false, signals)).toMatchObject({ route: "R4", legalActions: ["FINISH_OR_HANDOFF"] });
});

it.each([[2, 0], [1, 1]])("R3 excludes exploration with three unlocated clauses at streak %i stall %i",
  (sameFailureStreak, noGainWindow) => {
    const d = decide("adaptive", true, { sameFailureStreak, noGainWindow, unlocatedClauses: 3 });
    expect(d).toMatchObject({ route: "R3", chosenAction: "ESCALATE_HUMAN" });
    expect(d.legalActions).toEqual(sameFailureStreak === 2 ? ["ESCALATE_HUMAN"] : ["BOUNDED_REPAIR", "ESCALATE_HUMAN"]);
    expect(d.scores.EXPLORE_TARGETED).toBeUndefined();
  });

it.each([[2, 600], [50, 29]])("R4 excludes expansion for two files at %i requests and %i seconds",
  (allocatableRequests, allocatableWallSec) => {
    const d = decide("adaptive", false, { untestedModifiedModules: 2, allocatableRequests, allocatableWallSec });
    expect(d).toMatchObject({ route: "R4", chosenAction: "FINISH_OR_HANDOFF", legalActions: ["FINISH_OR_HANDOFF"] });
    expect(d.scores.EXPAND_VERIFY).toBeUndefined();
  });

function fixture(large = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-v02-"));
  onTestFinished(() => fs.rmSync(root, { force: true, recursive: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "original\n");
  fs.writeFileSync(path.join(repo, "other.js"), "other\n");
  if (large) for (let i = 0; i < 11; i++)
    fs.writeFileSync(path.join(repo, `sample${i}.txt`), ("x".repeat(119) + "\n").repeat(100));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const service = new HargentTaskService(root);
  const local = { apiKey: "local-dummy", upstreamUrl: "http://127.0.0.1:1", allowLocalUpstream: true };
  const start = { ...local, repoPath: repo, taskPrompt: "Implement the update", dockerImage: FAKE_IMAGE };
  return { root, repo, service, local, start, store: new TaskStore(root) };
}

it.each([true, false])("projects a bounded recovery event, keyed=%s", async keyed => {
  const { service, start, store } = fixture();
  const { task: { taskId } } = await service.startTask({ ...start, maxRequests: 0 });
  const lock = store.acquireTaskLock(taskId, "turn");
  const timestamp = new Date().toISOString();
  const turn = store.load(taskId).turns.length;
  const diagnostics = { unconfirmedReason: "STOP_UNKNOWN", errorCode: "GUARD", containerStopConfirmed: false, snapshotCleaned: true };
  try {
    if (keyed) {
      store.append(taskId, { type: "TURN_STARTED", upstreamMode: "local_test_gateway", pid: process.pid });
      store.append(taskId, { type: "ACTION_INTENT", actionSeq: 1, actionKey: "verify", toolName: "verify",
        sideEffectClass: "external_cmd", preWorkspaceDigest: "tree" });
      const long = "Bearer synthetic012345 " + "x".repeat(1200) + " end";
      store.append(taskId, { type: "RECOVERY_REQUIRED", actionSeq: 1, actionKey: "verify",
        isError: true, ...diagnostics, errorMessage: long, cleanupError: long }, timestamp);
    } else store.append(taskId, { type: "RECOVERY_REQUIRED", actionSeq: 1 }, timestamp);
    const state = store.project(taskId);
    expect(state.recoverySeq).toBe(1);
    expect(state.awaitingRecoveryDecision).toBe(true);
    expect(state.pendingIntent?.actionKey).toBe(keyed ? "verify" : undefined);
    const events = state.events.filter(e => e.type === "recovery_required");
    expect(events).toEqual([{ type: "recovery_required", timestamp, turn: turn + Number(keyed),
      details: { actionSeq: 1, ...(keyed && { ...diagnostics, errorMessage: expect.any(String), cleanupError: expect.any(String) }) } }]);
    if (keyed) for (const field of ["errorMessage", "cleanupError"]) {
      const text = String(events[0]!.details[field]);
      expect(text.length).toBeLessThanOrEqual(600);
      expect(text).toContain("[REDACTED]");
      expect(text).toContain("[truncated");
      expect(text).not.toContain("synthetic012345");
    }
  } finally { store.releaseTaskLock(lock); }
});

it.each([false, true])("rethrows the guard error and marks recovery only after verify intent, executing=%s", async executing => {
  const { service, start, store } = fixture();
  const { task: { taskId } } = await service.startTask({ ...start, maxRequests: 0 });
  const error = new WorkspaceGuardError("COPY_GUARD", "synthetic-literal " + "x".repeat(1200));
  const docker = vi.spyOn(sandbox, "verifyDockerEnvironment").mockImplementation(() => {});
  const verify = vi.spyOn(sandbox, "runVerificationInSandbox").mockImplementation(async options => {
    if (executing) options.beforeCommand!();
    throw error;
  });
  try {
    const input = { taskId, command: target.command, extraSecrets: ["synthetic-literal"] };
    await expect(service.verifyTask(input)).rejects.toBe(error);
    const { entries } = readLogPrefix(store.getLogPath(taskId));
    expect(JSON.stringify(entries)).not.toContain("synthetic-literal");
    expect(entries.filter(e => e.type === "RECOVERY_REQUIRED")).toMatchObject(executing ? [{
      errorCode: "COPY_GUARD", errorMessage: expect.stringMatching(/\[REDACTED\].*\n.*truncated/),
      unconfirmedReason: "VERIFY_TEARDOWN_FAILED",
    }] : []);
    expect(store.project(taskId).awaitingRecoveryDecision).toBe(executing);
  } finally { verify.mockRestore(); docker.mockRestore(); }
});

it("records recovery once when publishing the durable verify ACTION_INTENT throws", async () => {
  const { service, start, store } = fixture();
  const { task: { taskId } } = await service.startTask({ ...start, maxRequests: 0 });
  vi.spyOn(sandbox, "verifyDockerEnvironment").mockImplementation(() => {});
  vi.spyOn(sandbox, "runVerificationInSandbox").mockImplementation(async options => {
    options.beforeCommand!();
    throw new Error("Unexpected execution after publish failure");
  });
  const error = new Error("one-shot publish failure");
  const proto = TaskStore.prototype as unknown as { publish(id: string, state: ReturnType<TaskStore["project"]>): void };
  const publish = proto.publish;
  let injected = false;
  vi.spyOn(proto, "publish").mockImplementation(function (this: TaskStore, id, state) {
    if (!injected && state.pendingIntent?.toolName === "verify") {
      injected = true;
      throw error;
    }
    publish.call(this, id, state);
  });
  await expect(service.verifyTask({ taskId, command: target.command })).rejects.toBe(error);
  const state = store.project(taskId);
  expect(state.awaitingRecoveryDecision).toBe(true);
  const { actionKey, actionSeq } = state.pendingIntent!;
  const { entries } = readLogPrefix(store.getLogPath(taskId));
  expect(entries.filter(e => e.type === "RECOVERY_REQUIRED")).toMatchObject([
    { actionKey, actionSeq, isError: true, errorMessage: String(error), unconfirmedReason: "VERIFY_TEARDOWN_FAILED" },
  ]);
  expect(state.events.filter(e => e.type === "recovery_required")).toMatchObject([
    { details: { actionSeq, unconfirmedReason: "VERIFY_TEARDOWN_FAILED" } },
  ]);
});

it.each(["timeout", "124", "interrupt", "digest", "result", "commit", "published", "wall"] as const)(
  "accounts exactly once for a verify intent at %s", async fault => {
    const { service, start, store } = fixture();
    const { task: { taskId } } = await service.startTask({ ...start, maxRequests: 0 });
    const error = new Error("Bearer synthetic012345 persist failed");
    vi.spyOn(sandbox, "verifyDockerEnvironment").mockImplementation(() => {});
    vi.spyOn(sandbox, "runVerificationInSandbox").mockImplementation(async options => {
      options.beforeCommand!();
      if (fault === "wall") vi.spyOn(Date, "now").mockReturnValue(options.deadlineMs! + 1);
      if (fault === "digest") vi.spyOn(workspace, "computeWorkspaceDigest").mockImplementationOnce(() => { throw error; });
      if (fault === "result") fs.writeFileSync(path.join(store.getTaskDir(taskId), "action-results"), "occupied");
      if (fault === "commit" || fault === "published") {
        const append = TaskStore.prototype.append;
        vi.spyOn(TaskStore.prototype, "append").mockImplementation(function (this: TaskStore, id, event, at) {
          if (event.type === "ACTION_COMMITTED" && fault === "commit") throw error;
          const task = append.call(this, id, event, at);
          if (event.type === "ACTION_COMMITTED") throw error;
          return task;
        });
      }
      const timeout = fault === "timeout" || fault === "124";
      const result: VerificationRecord = {
        id: options.verificationId, timestamp: new Date().toISOString(), command: options.command,
        workspaceDigest: options.workspaceDigest, requirementsDigest: options.requirementsDigest,
        verificationKind: "test_suite", durationMs: 10, outputSnippet: "", zeroTestsDetected: false, passedTests: null, failedTests: null,
        timedOut: fault === "timeout", exitCode: fault === "124" ? 124 : fault === "interrupt" ? 130 : 0,
        outcome: timeout ? "timeout" : fault === "interrupt" ? "interrupted" : "passed",
        ...(fault === "interrupt" && { interrupted: true, interruptedSignal: "SIGINT" as const }),
      };
      return result;
    });
    const verify = service.verifyTask({ taskId, command: target.command });
    const normal = ["timeout", "124", "interrupt", "wall"].includes(fault);
    if (normal) expect((await verify).verification?.outcome).toBe(fault === "interrupt" ? "interrupted" : "timeout");
    else if (fault === "result") await expect(verify).rejects.toThrow(/EEXIST/);
    else await expect(verify).rejects.toBe(error);
    const { entries } = readLogPrefix(store.getLogPath(taskId));
    expect(entries.filter(e => e.type === "VERIFICATION_RECORDED")).toHaveLength(Number(normal));
    const markers = entries.filter(e => e.type === "RECOVERY_REQUIRED");
    const state = store.project(taskId);
    if (fault === "wall" || fault === "published") {
      expect(entries.some(e => e.type === (fault === "wall" ? "ACTION_ABORTED" : "ACTION_COMMITTED"))).toBe(true);
      expect(markers).toHaveLength(0);
      expect(state.awaitingRecoveryDecision).toBe(false);
      return;
    }
    const reason = fault === "interrupt" ? "VERIFY_INTERRUPTED" : normal ? "VERIFY_TIMEOUT" : "VERIFY_PERSIST_FAILED";
    expect(state.awaitingRecoveryDecision).toBe(true);
    expect(markers).toMatchObject([{ unconfirmedReason: reason, actionKey: state.pendingIntent!.actionKey,
      actionSeq: state.pendingIntent!.actionSeq, isError: true,
      ...(normal && { errorCode: fault === "interrupt" ? "SIGINT" : "VERIFY_TIMEOUT" }) }]);
    expect(JSON.stringify(markers)).not.toContain("synthetic012345");
    expect(state.events.filter(e => e.type === "recovery_required")).toMatchObject([{ details: { unconfirmedReason: reason } }]);
  });

it.each(["fixed", "adaptive"] as const)("passes governor opt-in only on %s start and continuation", async policy => {
  const { root, service, local, start } = fixture();
  const env = createNonExecutingDockerDouble(root).envWithFakeDocker();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const turn = vi.spyOn(driver, "runPiAgentTurn").mockResolvedValue({ stopReason: "paused_signal",
    agentTurns: 0, toolCalls: 0, toolErrors: 0, assistantSummary: "", protocolViolations: 0, durationMs: 1 });
  try {
    for (const opt of [{}, { enableExplorationGovernor: true }]) {
      const { task } = await service.startTask({ ...start, policy, ...opt });
      await service.continueTask({ ...local, taskId: task.taskId, kind: "resume", message: "", ...opt });
    }
    expect(turn.mock.calls.map(([input]) => [input.decisions.policy, input.enableExplorationGovernor]))
      .toEqual([false, false, true, true].map(enabled => [policy, enabled]));
  } finally { turn.mockRestore(); vi.unstubAllEnvs(); }
});

type Batch = { name: string; args: Record<string, string | boolean> }[];
const write = (content: string): Batch => [
  { name: "read", args: { path: "app.js" } },
  { name: "authorized_write", args: { path: "app.js", content } },
];
const check = (file: string): Batch => [{ name: "bash", args: { command: "pytest " + file } }];

// Script only the mock responses. The compiled CLI owns the gateway, tool loop, verification and WAL.
async function loopback(replies: Batch[], mode: "pass" | "fail", large = false) {
  const f = fixture(large);
  const { root } = f;
  const docker = createNonExecutingDockerDouble(root);
  const bin = path.join(docker.binDir, "docker");
  fs.renameSync(bin, bin + "-double");
  // Supply test runner output and a stuck verification container. Never evaluate shell input.
  fs.writeFileSync(bin, `#!/bin/sh
case "$1:$2:$4:$5" in
  inspect:--format:*-verify-*) if [ "$STUCK_VERIFY" = 1 ]; then echo true; exit 0; fi ;;
  exec:*-bash-*:*"pytest "*"edge_fail.py"*)
    if [ ! -f "$FAKE_DOCKER_STATE_DIR/retry" ]; then
      touch "$FAKE_DOCKER_STATE_DIR/retry"; echo '1 failed'; exit 1
    fi
    echo '1 passed'; exit 0 ;;
  exec:*-bash-*:*"pytest "*"edge_next.py"*) echo '1 failed'; exit 1 ;;
  exec:*-bash-*:*"pytest "*"edge_pass.py") echo '1 passed'; exit 0 ;;
  exec:*-bash-*:*"ruff check .") echo 'All checks passed!'; exit 0 ;;
esac
exec "$0-double" "$@"
`, { mode: 0o755 });
  const prompts: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    prompts.push(JSON.stringify(request.messages.at(-1)));
    const calls = replies.shift()?.map(({ name, args }, index) => ({
      index, id: "tool_" + prompts.length + "_" + index, type: "function",
      function: { name, arguments: JSON.stringify(args) },
    }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    send({ role: "assistant", reasoning_content: "local", ...(calls ? { tool_calls: calls } : { content: "Done." }) }, null);
    send({}, calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing loopback server");
  const env = docker.envWithFakeDocker({ HARGENT_UPSTREAM_URL: "http://127.0.0.1:" + addr.port,
    HARGENT_ALLOW_LOCAL_UPSTREAM: "1", HARGENT_API_KEY: "local-dummy", FAKE_DOCKER_VERIFY_MODE: mode,
    HARGENT_CONTROL_PLANE: "1", HARGENT_EXPLORATION_GOVERNOR: "1", STUCK_VERIFY: "0" });
  const flags = ["--state-dir", root, "--json"];
  return { ...f, env, flags, prompts };
}

async function smoke(policy: DecisionPolicy, replies: Batch[], mode: "pass" | "fail" = "pass", budget = 50,
  expectedCode = mode === "fail" ? 3 : 0) {
  const { root, repo, store, env, flags, prompts } = await loopback(replies, mode);
  const result = await runBuiltCli(["start", "--repo", repo, "--image", FAKE_IMAGE, "--task", "Implement the update", "--policy", policy,
    "--manifest", suiteManifest(root, target.command), "--max-requests", String(budget), "--timeout-sec", "600", ...flags], env);
  expect(result.code, result.stderr + result.stdout.slice(-400)).toBe(expectedCode);
  const task: TaskRecord = JSON.parse(result.stdout).task;
  const id = task.taskId;
  const state = store.project(id);
  expect(task.protocolViolationsTotal).toBe(0);
  expect(state.activeContainers.size).toBe(0);
  expect(replies).toHaveLength(0);
  expect(state.events.filter(e => e.type === "exploration_governor")).toHaveLength(0);
  const decisions = readLogPrefix(store.getLogPath(id)).entries.filter(e => e.type === "DECISION_RECORDED");
  expect(decisions.length).toBeGreaterThan(0);
  expect(decisions.every(d => d.policy === policy)).toBe(true);
  const route = (name: "R3" | "R4") => decisions.filter(d => d.route === name);
  console.log(policy, "governor=0", "requests=" + prompts.length,
    decisions.map(d => d.route + "/" + d.actualExecutedAction).join(" -> "));
  return { prompts, route, task, store, id, env, flags, root, assessment: JSON.parse(result.stdout).assessment };
}

function longReads(): Batch[] {
  return Array.from({ length: 11 }, (_, i) => [{ name: "read", args: { path: `sample${i}.txt` } }]);
}

it.each([["fixed", false], ["adaptive", false], ["adaptive", true]] as const)(
  "above-threshold service control on %s, governor=%s", async (policy, enabled) => {
    const replies = longReads();
    const { service, start, local, env, store } = await loopback(replies, "pass", true);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const options = { ...local, upstreamUrl: env.HARGENT_UPSTREAM_URL, policy, enableExplorationGovernor: enabled };
    const { task } = await service.startTask({ ...start, ...options });
    expect(replies).toHaveLength(0);
    replies.push(...longReads());
    await service.continueTask({ ...options, taskId: task.taskId, kind: "followup", message: "Implement the next update" });
    expect(replies).toHaveLength(0);
    const events = store.readEvents(task.taskId);
    for (const turn of [1, 2]) {
      const batch = events.filter(e => e.turn === turn);
      expect(batch.filter(e => e.type === "tool_end" && e.details.tool === "read" && !e.details.isError)).toHaveLength(11);
      const nudges = batch.filter(e => e.type === "exploration_governor");
      if (enabled) expect(nudges.some(e => e.details.stage === "soft_nudge")).toBe(true);
      else expect(nudges).toHaveLength(0);
      console.log(policy, "service", "turn=" + turn, "enabled=" + enabled, "governor=" + nudges.length);
    }
});

it.each(["fixed", "adaptive"] as const)("real %s wrapper keeps governor off above threshold and enforces writes", async policy => {
  const replies: Batch[] = [];
  const { root, repo, env, flags, store } = await loopback(replies, "pass", true);
  const run = async (args: string[]) => {
    const result = await promisify(execFile)(path.resolve("scripts/hargent-" + policy + ".sh"), [...args, ...flags],
      { env: { ...env, HOME: root, PI_SKIP_VERSION_CHECK: "1" }, maxBuffer: 4_000_000 });
    return JSON.parse(result.stdout).task as TaskRecord;
  };
  let id = "";
  for (const turn of [1, 2]) {
    const content = "updated-" + turn;
    replies.push(...longReads(), [{ name: "authorized_write", args: { path: "app.js", content: "denied", createOnly: false } }],
      write(content));
    const task = await run(turn === 1 ? ["start", "--repo", repo, "--image", FAKE_IMAGE, "--task", "Implement the update",
      "--manifest", suiteManifest(root, target.command)] : ["continue", id, "--message", "Implement the next update"]);
    id = task.taskId;
    expect(task.policy).toBe(policy);
    expect(replies).toHaveLength(0);
    const events = store.readEvents(id);
    expect(events.filter(e => e.type === "exploration_governor")).toHaveLength(0);
    const ends = events.filter(e => e.turn === turn && e.type === "tool_end");
    expect(ends.slice(0, 11).every(e => e.details.tool === "read" && !e.details.isError)).toBe(true);
    expect(new Set(ends.slice(0, 11).map(e => e.details.agentTurn)).size).toBe(11);
    const readBytes = fs.readFileSync(task.piSessionFile, "utf8").trim().split("\n")
      .map(line => JSON.parse(line).message).filter(m => m?.role === "toolResult" && m.toolName === "read")
      .slice(-12, -1).reduce((n, m) => n + Buffer.byteLength(m.content[0].text), 0);
    expect(readBytes).toBeGreaterThan(120_000);
    expect(ends.filter(e => e.details.tool === "authorized_write").map(e => e.details)).toMatchObject([
      { isError: true, errorCode: "READ_REQUIRED" }, { isError: false },
    ]);
    expect(fs.readFileSync(path.join(task.workspacePath, "app.js"), "utf8")).toBe(content);
    console.log(policy, turn === 1 ? "start" : "continue", "readTurns=11", "readBytes=" + readBytes,
      "governor=0", "READ_REQUIRED -> read -> write");
  }
  replies.push(write("blocked"));
  await expect(run(["continue", id, "--message", "Inspect only", "--read-only"])).rejects.toMatchObject({ code: 3 });
  expect(store.readEvents(id).some(e => e.turn === 3 && e.type === "tool_end" && e.details.errorCode === "READ_ONLY_TURN")).toBe(true);
  expect(fs.readFileSync(path.join(store.getWorkspacePath(id), "app.js"), "utf8")).toBe("updated-2");
});

describe("compiled CLI loopback activity", () => {
  it.each(["fixed", "adaptive"] as const)("R4 single-file edit on %s", async policy => {
    const adaptive = policy === "adaptive";
    const { route, prompts, task } = await smoke(policy, [write("change"), ...(adaptive ? [check("edge_pass.py")] : [])]);
    expect(task.turns[0]?.changedFiles).toEqual(["app.js"]);
    const r4 = route("R4");
    expect(r4[0]?.stateVector).toMatchObject({ untestedModifiedModules: 1, runnableOptionalChecks: 0 });
    expect(r4.map(d => d.actualExecutedAction)).toEqual([
      ...(adaptive ? ["EXPAND_VERIFY_PROMPTED", "EXPAND_VERIFY"] : []), "AWAIT_TURN_END", "COMPLETE_DELIVER",
    ]);
    expect(r4.slice(-2).every(d => d.chosenAction === "FINISH_OR_HANDOFF")).toBe(true);
    if (adaptive) {
      expect(r4[1]?.checkPassed).toBe(true);
      expect(prompts[1]).toMatch(/one focused supplementary check/i);
      for (const name of ["pytest", "python3 tests/runtests.py", "python3 -m unittest", "vitest", "go test"])
        expect(prompts[1]).toContain(name);
      expect(prompts[1]).toMatch(/Do not use python -c, ruff, python bin\/test, or ad-hoc shell scripts/);
      expect(prompts[1]).toContain("Do not weaken or replace required checks");
    }
  });

  it.each(["fixed", "adaptive"] as const)("R3 repeated failed required check on %s", async policy => {
    const { route, task } = await smoke(policy, [write("first"), write("second"), write("third")], "fail");
    expect(task.verifications.map(v => v.outcome)).toEqual(["failed", "failed", "failed"]);
    expect(new Set(task.verifications.map(v => v.workspaceDigest)).size).toBe(3);
    const r3 = route("R3");
    expect(r3.map(d => d.actualExecutedAction)).toEqual(["BOUNDED_REPAIR",
      policy === "adaptive" ? "EXPLORE_TARGETED" : "BOUNDED_REPAIR", "ESCALATE_HUMAN"]);
    expect(r3[1]?.stateVector).toMatchObject({ sameFailureStreak: 1, noGainWindow: 0, unlocatedClauses: 0 });
    expect(r3[2]?.stateVector).toMatchObject({ sameFailureStreak: 2, noGainWindow: 0, unlocatedClauses: 0 });
  });

  it("R4 backs off with two modified files and two remaining requests", async () => {
    const batch = [...write("first"), { name: "read", args: { path: "other.js" } },
      { name: "authorized_write", args: { path: "other.js", content: "second" } }];
    const { task, route } = await smoke("adaptive", [batch], "pass", 3);
    expect(task.turns[0]?.changedFiles).toEqual(["app.js", "other.js"]);
    expect(route("R4")[0]).toMatchObject({ chosenAction: "FINISH_OR_HANDOFF", legalActions: ["FINISH_OR_HANDOFF"],
      stateVector: { untestedModifiedModules: 2, allocatableRequests: 2 } });
    expect(route("R4").map(d => d.actualExecutedAction)).toEqual(["AWAIT_TURN_END", "COMPLETE_DELIVER"]);
  });

  it.each(["fail then stop", "ruff check .", "pytest edge_pass.py", "pass then fail", "last request"])(
    "blocks plain export after supplementary failure: %s", async scenario => {
      const before = scenario === "pass then fail" ? [check("edge_pass.py")] : [];
      const after = scenario === "ruff check ." || scenario === "pytest edge_pass.py"
        ? [[{ name: "bash", args: { command: scenario } }]] : [];
      const exhausted = scenario === "last request";
      const steps = [write("change"), ...before, check("edge_fail.py"), ...after];
      if (exhausted) while (steps.length < 8) steps.push([{ name: "read", args: { path: "app.js" } }]);
      const { task, route, store, id, env, flags, root, prompts, assessment } =
        await smoke("adaptive", steps, "pass", exhausted ? 9 : 50, 3);
      const r4 = route("R4");
      const tree = r4[0]!.stateVector.workspaceTreeSha;
      expect(task.verifications.map(v => v.outcome)).toEqual(["passed"]);
      expect(task.status).toBe("paused");
      if (exhausted) expect(prompts).toHaveLength(9);
      expect(task.turns.at(-1)?.stopReason).toBe(exhausted ? "paused_request_limit" : "paused_escalation");
      expect(assessment.releaseGate.allowed).toBe(false);
      const patch = path.join(root, "unsafe.patch");
      const result = await runBuiltCli(["export-patch", id, "--out", patch, ...flags], env);
      expect(result.code).toBe(2);
      expect(result.stderr + result.stdout).toContain("NOT_READY_FOR_REVIEW");
      expect(fs.existsSync(patch)).toBe(false);
      const checks = r4.filter(d => d.actualExecutedAction === "EXPAND_VERIFY");
      expect(checks.map(d => d.checkPassed)).toEqual([...before.map(() => true), false,
        ...(scenario === "pytest edge_pass.py" ? [true] : [])]);
      expect(r4.at(-1)?.actualExecutedAction).toBe(exhausted ? "PAUSED" : "ESCALATE_HUMAN");
      expect(r4.some(d => d.actualExecutedAction === "COMPLETE_DELIVER")).toBe(false);
      const state = store.project(id);
      expect(state.expandedTrees.has(tree)).toBe(false);
      expect(state.failedExpansionTrees.get(tree)).toEqual(new Set([checks.find(d => !d.checkPassed)!.checkDigest]));
      expect(prompts.at(-1)).toContain("fix the failing supplementary check");
      expect(prompts.at(-1)).not.toContain("ready for review");
    });

  it("keeps distinct failed digests in one batch beyond the command preview", async () => {
    const prefix = "sample/".repeat(50);
    const one = check(prefix + "edge_fail.py " + prefix + "shared.py");
    const two = check(prefix + "edge_next.py " + prefix + "shared.py");
    const { route, store, id } = await smoke("adaptive", [write("change"), [...one, ...two], one], "pass", 50, 3);
    const checks = route("R4").filter(d => d.actualExecutedAction === "EXPAND_VERIFY");
    expect(checks.map(d => d.checkPassed)).toEqual([false, false, true]);
    const digests = checks.map(d => d.checkDigest);
    for (const digest of digests) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digests[0]).toBe(digests[2]);
    expect(digests[0]).not.toBe(digests[1]);
    expect(JSON.stringify(route("R4"))).not.toMatch(/sample\/|edge_fail|edge_next|pytest/);
    const tree = checks[0]!.stateVector.workspaceTreeSha;
    const state = store.project(id);
    const previews = state.events.filter(e => e.type === "tool_start" && e.details.tool === "bash")
      .map(e => (e.details.args as { command: string }).command);
    expect(previews).toHaveLength(3);
    expect(previews[0]).toContain("[truncated");
    expect(new Set(previews).size).toBe(1);
    expect(state.failedExpansionTrees.get(tree)).toEqual(new Set([digests[1]]));
  });

  it.each(["edit", "pass", "stop"])("steers repair on a failed supplementary check until %s", async mode => {
    const read: Batch = [{ name: "read", args: { path: "app.js" } }];
    const retry = mode === "stop" ? [] : [mode === "edit" ? write("fixed") : check("edge_fail.py")];
    const { route, task, prompts } = await smoke("adaptive", [write("change"), check("edge_fail.py"), read, ...retry],
      "pass", 10, mode === "stop" ? 3 : 0);
    expect(route("R4")[1]).toMatchObject({ actualExecutedAction: "EXPAND_VERIFY", checkPassed: false });
    for (const prompt of prompts.slice(2, 4)) {
      expect(prompt).toMatch(/fix.*failing supplementary check/i);
      expect(prompt).not.toContain("Stop calling tools");
      expect(prompt).not.toContain("All required host checks passed");
    }
    expect(task.verifications.map(v => v.outcome)).toEqual(mode === "edit" ? ["passed", "passed"] : ["passed"]);
    expect(prompts).toHaveLength(mode === "stop" ? 4 : 5);
    if (mode !== "stop") expect(prompts.at(-1)).toContain("All required host checks passed");
    expect(route("R4").at(-1)?.actualExecutedAction).toBe(mode === "stop" ? "ESCALATE_HUMAN" : "COMPLETE_DELIVER");
    if (mode === "edit") {
      expect(task.verifications[0]!.workspaceDigest).not.toBe(task.verifications[1]!.workspaceDigest);
      expect(prompts.at(-1)).toContain("Required check suite: passed");
      expect(route("R4").at(-1)?.stateVector.evidenceIntegrity).toBe("passed");
    }
  });

  it.each(["ignore", "repeat", "mixed"])("does not credit %s as supplementary evidence", async mode => {
    const next = mode === "ignore" ? [] : [mode === "repeat" ? [{ name: "bash", args: { command: target.command } }]
      : [...check("edge_pass.py"), ...write("different")]];
    const { route, task } = await smoke("adaptive", [write("change"), ...next], "pass", 9);
    const expansion = route("R4").filter(d => d.chosenAction === "EXPAND_VERIFY");
    expect(expansion.map(d => d.actualExecutedAction)).toEqual(["EXPAND_VERIFY_PROMPTED", "EXPAND_VERIFY_SKIPPED"]);
    expect(expansion[1]).not.toHaveProperty("checkPassed");
    expect(task.verifications.map(v => v.outcome)).toEqual(mode === "mixed" ? ["passed", "passed"] : ["passed"]);
    if (mode === "mixed") {
      expect(task.verifications[0]!.workspaceDigest).not.toBe(task.verifications[1]!.workspaceDigest);
      expect(route("R4").at(-1)?.stateVector.workspaceTreeSha).toBe(task.verifications[1]!.workspaceDigest);
    }
  });

  it("keeps repair steering across resume until the same failed command passes", async () => {
    const replies = [write("change"), check("edge_fail.py")];
    const { id, store, env, flags, prompts, route } = await smoke("adaptive", replies, "pass", 50, 3);
    const tree = route("R4")[0]!.stateVector.workspaceTreeSha;
    expect(store.project(id).failedExpansionTrees.has(tree)).toBe(true);
    expect(route("R4").at(-1)?.actualExecutedAction).toBe("ESCALATE_HUMAN");
    const { entries } = readLogPrefix(store.getLogPath(id));
    const timestamp = new Date().toISOString();
    const failed = new Set([route("R4")[1]!.checkDigest]);
    const added = [...entries, { type: "REQUIREMENT_ADDED", timestamp,
      requirement: { id: "R2", turn: 2, kind: "constraint", status: "active", text: "New scope", addedAt: timestamp } } as const];
    for (const state of [projectTaskState(added), projectTaskState([...added,
      { type: "REQUIREMENT_SUPERSEDED", requirementId: "R2", timestamp }])]) {
      expect(state.failedExpansionTrees.get(tree)).toEqual(failed);
      expect(state.expandPromptedTrees.size).toBe(0);
      expect(state.expandedTrees.size).toBe(0);
    }
    expect(projectTaskState([...added, { type: "EXTERNAL_CHANGE_ADOPTED", timestamp,
      adoptedAt: timestamp, previousDigest: tree, adoptedDigest: "external" }]).failedExpansionTrees.size).toBe(0);
    replies.push([{ name: "read", args: { path: "app.js" } }], check("edge_pass.py"), check("edge_fail.py"));
    const result = await runBuiltCli(["resume", id, ...flags], env);
    expect(result.code, result.stderr).toBe(0);
    expect(prompts.at(-2)).toContain("fix the failing supplementary check");
    expect(prompts.at(-2)).not.toContain("ready for review");
    expect(prompts.at(-1)).toContain("All required host checks passed");
    const restored = store.project(id);
    expect(restored.failedExpansionTrees.has(tree)).toBe(false);
    expect(restored.expandedTrees.has(tree)).toBe(true);
    const checks = restored.events.filter(e => e.details.actualExecutedAction === "EXPAND_VERIFY");
    expect(checks.map(e => e.details.checkPassed)).toEqual([false, true, true]);
    expect(checks[0]!.details.checkDigest).not.toBe(checks[1]!.details.checkDigest);
    expect(checks[0]!.details.checkDigest).toBe(checks[2]!.details.checkDigest);
  });

  it.each([["same command", 50], ["edit and reverify", 50], ["same command", 10]] as const)(
    "blocks plain export across a zero-tool resume --message until %s (budget %i)", async (repair, budget) => {
      const replies = [write("change"), check("edge_fail.py")];
      const { root, repo, store, flags, env } = await loopback(replies, "pass");
      const manifest = path.join(root, "two-clauses.json");
      const second = { ...target, targetId: "second", clauseId: "R2", command: "node --test second.test.js" };
      fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, targets: [target, second] }));
      const run = (...args: string[]) => runBuiltCli([...args, ...flags], env);
      const start = await run("start", "--repo", repo, "--image", FAKE_IMAGE, "--task", "Implement the update",
        "--policy", "adaptive", "--manifest", manifest, "--max-requests", String(budget), "--timeout-sec", "600");
      expect(start.code, start.stderr).toBe(3);
      const id = JSON.parse(start.stdout).task.taskId;
      const initial = store.project(id);
      const tree = initial.task.lastKnownWorkspaceFingerprint;
      expect(initial.failedExpansionTrees.get(tree)?.size).toBe(1);
      expect(initial.task.verifications.map(v => v.outcome)).toEqual(["passed", "passed"]);
      expect(replies).toHaveLength(0);

      const resume = await run("resume", id, "--message", "Continue the same task.");
      const patch = path.join(root, "result.patch");
      const exportPatch = () => run("export-patch", id, "--out", patch);
      const denied = await exportPatch();
      expect(denied.code, denied.stderr).toBe(2);
      expect(denied.stderr).toContain("NOT_READY_FOR_REVIEW");
      expect(fs.existsSync(patch)).toBe(false);
      expect(resume.code, resume.stderr).toBe(3);
      expect(JSON.parse(resume.stdout).assessment.releaseGate.allowed).toBe(false);
      const paused = store.project(id);
      expect(paused.task.turns.at(-1)).toMatchObject({ toolCalls: 0, stopReason: "paused_escalation" });
      expect(paused.task.requirements.at(-1)).toMatchObject({ id: "R2", text: "Continue the same task." });
      expect(paused.task.lastKnownWorkspaceFingerprint).toBe(tree);
      expect(paused.failedExpansionTrees.get(tree)).toEqual(initial.failedExpansionTrees.get(tree));
      if (budget === 10) expect(paused.expandPromptedTrees.has(tree)).toBe(false);
      expect(paused.task.verifications.slice(-2)).toMatchObject(["suite", "second"].map(targetId =>
        ({ targetId, specVersion: 2, outcome: "passed", workspaceDigest: tree })));

      replies.push(repair === "same command" ? check("edge_fail.py") : write("fixed"));
      const fixed = await run("resume", id);
      expect(fixed.code, fixed.stderr).toBe(0);
      expect(replies).toHaveLength(0);
      const final = store.project(id);
      const current = final.task.lastKnownWorkspaceFingerprint;
      expect(final.failedExpansionTrees.has(current)).toBe(false);
      if (repair === "same command") {
        expect(current).toBe(tree);
        const retry = final.events.findLast(e => e.details.actualExecutedAction === "EXPAND_VERIFY");
        expect(retry?.details.checkPassed).toBe(true);
        expect(initial.failedExpansionTrees.get(tree)).toEqual(new Set([retry?.details.checkDigest]));
        expect(final.task.verifications).toHaveLength(paused.task.verifications.length);
      } else {
        expect(current).not.toBe(tree);
        expect(final.task.verifications.slice(-2)).toMatchObject(["suite", "second"].map(targetId =>
          ({ targetId, specVersion: 2, outcome: "passed", workspaceDigest: current })));
      }
      const ready = await exportPatch();
      expect(ready.code, ready.stderr).toBe(0);
      expect(JSON.parse(ready.stdout).deliveryStatus).toBe("READY_FOR_REVIEW");
      expect(fs.statSync(patch).size).toBeGreaterThan(0);
      console.log(repair, "zero tools, same tree, export=2 NOT_READY_FOR_REVIEW -> export=0 READY_FOR_REVIEW");
    });

  it.each(["progress", "stall"])("allows one investigation across tool batches after a single failure, %s", async mode => {
    const read = [{ name: "read", args: { path: "other.js" } }];
    const after = mode === "progress" ? [check("edge_pass.py"), check("edge_pass.py")] : [read];
    const { route, task, store, id } = await smoke("adaptive", [write("first"), read, ...after], "fail");
    expect(task.verifications.map(v => v.outcome)).toEqual(["failed"]);
    const r3 = route("R3");
    expect(r3.map(d => d.actualExecutedAction)).toEqual(["BOUNDED_REPAIR", "EXPLORE_TARGETED",
      ...(mode === "progress" ? ["BOUNDED_REPAIR"] : []), "ESCALATE_HUMAN"]);
    expect(r3[2]!.stateVector).toMatchObject({ failureExplored: true, noGainWindow: mode === "progress" ? 0 : 1 });
    expect(store.project(id).exploredFailureTree).toBe(r3[1]!.stateVector.workspaceTreeSha);
    for (const d of r3.slice(2)) expect(d.legalActions).not.toContain("EXPLORE_TARGETED");
  });

  it.each(["fixed", "adaptive"] as const)("bounds R3 on %s across fresh reads and successful bash", async policy => {
    const next = policy === "adaptive" ? [[{ name: "read", args: { path: "other.js" } }]] : [];
    const { route, task } = await smoke(policy, [write("first"), write("second"), ...next, check("edge_pass.py")], "fail");
    expect(task.verifications.map(v => v.outcome)).toEqual(["failed", "failed"]);
    const r3 = route("R3");
    expect(r3.map(d => d.actualExecutedAction)).toEqual(["BOUNDED_REPAIR",
      ...(policy === "adaptive" ? ["EXPLORE_TARGETED"] : []), "BOUNDED_REPAIR", "ESCALATE_HUMAN"]);
    expect(r3.every(d => d.stateVector.noGainWindow === 0)).toBe(true);
    if (policy === "adaptive") for (const d of r3.slice(2)) expect(d.legalActions).not.toContain("EXPLORE_TARGETED");
  });

  it("keeps verify intent open and projects VERIFY_TEARDOWN_FAILED when inspect stays true", async () => {
    const { id, store, env, flags } = await smoke("fixed", []);
    // A clean zero-diff start has already completed one trusted host check.
    const initial = store.project(id);
    const prefix = readLogPrefix(store.getLogPath(id)).entries;
    const first = prefix.filter(e => e.type === "ACTION_INTENT");
    expect(first).toMatchObject([{ toolName: "verify" }]);
    expect(prefix.filter(e => e.type === "ACTION_COMMITTED")).toMatchObject([
      { actionSeq: first[0]!.actionSeq, actionKey: first[0]!.actionKey },
    ]);
    expect(initial.pendingIntent).toBeUndefined();
    expect(initial.task.verifications).toMatchObject([
      { targetId: target.targetId, targetSource: "trusted_manifest", outcome: "passed" },
    ]);

    const result = await runBuiltCli(["verify", id, "--target", target.targetId, ...flags], { ...env, STUCK_VERIFY: "1" });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Cannot prove container .* stopped/);
    const { entries } = readLogPrefix(store.getLogPath(id));
    const appended = entries.slice(prefix.length);
    const next = appended.filter(e => e.type === "ACTION_INTENT");
    expect(next).toMatchObject([{ toolName: "verify", actionSeq: first[0]!.actionSeq + 1 }]);
    const intent = next[0]!;
    expect(intent.actionKey).not.toBe(first[0]!.actionKey);
    const state = store.project(id);
    expect(state.pendingIntent?.actionKey).toBe(intent.actionKey);
    expect(state.awaitingRecoveryDecision).toBe(true);
    expect(state.activeContainers.size).toBe(1);
    expect(appended.filter(e => e.type === "VERIFICATION_RECORDED")).toHaveLength(0);
    expect(state.task.verifications).toEqual(initial.task.verifications);
    const details = { unconfirmedReason: "VERIFY_TEARDOWN_FAILED", actionSeq: intent.actionSeq,
      errorMessage: expect.stringContaining("Cannot prove container") };
    expect(entries.filter(e => e.type === "RECOVERY_REQUIRED")).toMatchObject([{ ...details, actionKey: intent.actionKey, isError: true }]);
    expect(state.events.filter(e => e.type === "recovery_required")).toMatchObject([{ details }]);
    console.log("verify", "recovery_required", "VERIFY_TEARDOWN_FAILED", "pending=true");
  });
});
