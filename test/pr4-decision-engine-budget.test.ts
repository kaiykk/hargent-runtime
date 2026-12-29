import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TestTimeDecisionEngine, TaskStore, buildReleaseGateInput, evaluateReleaseGate, readLogPrefix, validateUpstreamConfig,
  type DecisionState, type GateCheck, type ReleaseGateInput, type TrustedAcceptanceTarget,
} from "../packages/core/src/index.js";
import { CliRestrictedGateway } from "../packages/cli/src/restricted-gateway.js";
import { runBuiltCli } from "./cli-offline-fixture.js";

const required: TrustedAcceptanceTarget = { targetId: "unit", clauseId: "R1", source: "trusted_manifest",
  kind: "behavioral_test", command: "node --test suite.test.js", expectedOutcome: "pass" };
const green: GateCheck = { targetId: "unit", workspaceTreeSha: "tree", specVersion: 1, source: required.source,
  state: "test_pass", passedTests: 1, zeroTestsDetected: false };
function decide(changes: Partial<DecisionState> = {}, gate: Partial<ReleaseGateInput> = {}) {
  return TestTimeDecisionEngine.decide({
    decisionSeq: 1, policy: "adaptive", hasUnclosedIntent: false, writeBlocked: false,
    hasValidWriteGrant: true, readOnlyTurn: false, steps: 0, noGainWindow: 0, sameFailureStreak: 0,
    unlocatedClauses: 0, locatedTargetFiles: 1, runnableOptionalChecks: 0, untestedModifiedModules: 0,
    allocatableWallSec: 30, allocatableRequests: 15,
    releaseGateInput: {
      specVersion: 1, workspaceTreeSha: "tree", executionState: "completed", protocolViolation: false,
      hasDiff: true, workspaceDiverged: false, targets: [required], manifestBound: true, activeClauses: ["R1"],
      humanSignoffClauses: [], humanSignoffs: [], verifications: [green], assertionWeakeningFindings: [], ...gate,
    }, ...changes,
  });
}

describe("PR4 deterministic routing and legal-set utilities", () => {
  it.each([
    ["A", 15, 30, 2, 1, 1.96, 1.10, "EXPAND_VERIFY"],
    ["A", 3, 30, 2, 1, 1.00, 1.10, "FINISH_OR_HANDOFF"],
    ["B", 6, 120, 1, 0, -0.15, 2.00, "FINISH_OR_HANDOFF"],
    ["B", 6, 120, 1, 2, 3.05, 0.20, "EXPAND_VERIFY"],
  ] as const)("R4 example %s requests=%i wall=%i checks=%i risk=%i: %f vs %f -> %s",
    (_, requests, wall, checks, risk, expand, finish, chosenAction) => {
      const decision = decide({ allocatableRequests: requests, allocatableWallSec: wall,
        runnableOptionalChecks: checks, untestedModifiedModules: risk });
      expect(decision).toMatchObject({ route: "R4", legalActions: ["EXPAND_VERIFY", "FINISH_OR_HANDOFF"],
        chosenAction, stateVector: { allRequiredTargetsGreen: true, evidenceIntegrity: "passed",
          estimates: { EXPAND_VERIFY: { requests: 3, wallSec: 30 } } } });
      expect(decision.scores.EXPAND_VERIFY).toBeCloseTo(expand, 10);
      expect(decision.scores.FINISH_OR_HANDOFF).toBeCloseTo(finish, 10);
      expect(decide({ policy: "fixed", allocatableRequests: requests, allocatableWallSec: wall,
        runnableOptionalChecks: checks, untestedModifiedModules: risk }).legalActions).toEqual(["FINISH_OR_HANDOFF"]);
    });

  it.each(["fixed", "adaptive"] as const)("R1 and R2 beat all scores and human clauses under %s", policy => {
    const pending = { humanSignoffClauses: ["legal"], verifications: [] };
    expect(decide({ policy, hasUnclosedIntent: true }, pending)).toMatchObject({ route: "R1", chosenAction: "SUSPEND_FOR_RECOVERY" });
    expect(decide({ policy }, { executionState: "awaiting_recovery_decision" }).route).toBe("R1");
    expect(decide({ policy, writeBlocked: true }, pending)).toMatchObject({ route: "R1", chosenAction: "ESCALATE_HUMAN" });
    expect(decide({ policy, allocatableRequests: 0 }, { ...pending, targets: [required, { ...required, targetId: "other" }],
      verifications: [{ ...green, state: "failed" }, { ...green, targetId: "other", specVersion: 0 },
        { ...green, targetId: "other", workspaceTreeSha: "old" }, { ...green, targetId: "other", source: "supplementary_agent_test" }] }))
      .toMatchObject({ route: "R2", legalActions: ["RUN_REQUIRED_VERIFY"], chosenAction: "RUN_REQUIRED_VERIFY",
        stateVector: { unrunRequiredTargets: 1, failedRequiredTargets: 1, allRequiredTargetsGreen: false } });
    expect(decide({ policy }, { ...pending, hasDiff: false }).route).toBe("R5");
    expect(decide({ policy }).actualExecutedAction).toBe("COMPLETE_DELIVER");
    expect(decide({ policy }, { humanSignoffClauses: ["legal"] }).actualExecutedAction).toBe("HANDOFF_FOR_HUMAN_SIGNOFF");
    expect(decide({ policy }, { assertionWeakeningFindings: ["ADDED_SKIP_OR_XFAIL"] }).route).toBe("R3");
    expect(decide({ policy }, { protocolViolation: true }).actualExecutedAction).toBe("BLOCKED");
  });

  it.each(["failed", "timed_out", "interrupted", "no_tests", "command_only"] as const)(
    "R3 uses latest trusted result %s and maximum two repairs", state => {
      const failed = { verifications: [green, { ...green, state }, { ...green, source: "supplementary_agent_test" as const }] };
      expect(decide({ sameFailureStreak: 2 }, failed)).toMatchObject({ route: "R3",
        legalActions: ["ESCALATE_HUMAN"], chosenAction: "ESCALATE_HUMAN",
        stateVector: { failedRequiredTargets: 1, unrunRequiredTargets: 0 } });
      expect(decide({ sameFailureStreak: 1, policy: "fixed", allocatableRequests: 1 }, failed).chosenAction).toBe("BOUNDED_REPAIR");
      expect(decide({ sameFailureStreak: 2, policy: "fixed" }, failed).chosenAction).toBe("ESCALATE_HUMAN");
      expect(decide({ allocatableRequests: 1, estimates: { BOUNDED_REPAIR: { requests: 2, wallSec: 2 },
        EXPLORE_TARGETED: { requests: 2, wallSec: 1 } } }, failed).legalActions).toEqual(["ESCALATE_HUMAN"]);
      const scores = decide({ sameFailureStreak: 1, noGainWindow: 1, unlocatedClauses: 4 }, failed).scores;
      expect(scores.BOUNDED_REPAIR).toBeCloseTo(2.2 - 1.5 - 1.2 * (1 / 15 + 0.5));
      expect(scores.EXPLORE_TARGETED).toBeUndefined();
      expect(decide({ sameFailureStreak: 1, noGainWindow: 0, unlocatedClauses: 4 }, failed).scores.EXPLORE_TARGETED)
        .toBeCloseTo(4.8 + 2.2 - 1.2 * (1 / 15 + 5 / 30));
      expect(scores.ESCALATE_HUMAN).toBeCloseTo(2.7);
    });

  it("R5 exempts exactly two steps, gates writes and excludes all paid actions at zero", () => {
    const pre = { hasDiff: false, verifications: [] };
    for (const steps of [0, 1]) {
      const d = decide({ steps, noGainWindow: 10 }, pre);
      expect(d.stateVector.effectiveNoGainWindow).toBe(0);
      expect(d.legalActions).toEqual(["EXPLORE_TARGETED", "PATCH_IMPLEMENT"]);
      expect(d.scores.PATCH_IMPLEMENT).toBeCloseTo(3 - 1.2 * (1 / 15 + 0.25));
      expect(d.chosenAction).toBe("PATCH_IMPLEMENT");
      for (const signals of [{ hasValidWriteGrant: false }, { readOnlyTurn: true }])
        expect(decide({ steps, ...signals }, pre).legalActions).toEqual(["EXPLORE_TARGETED"]);
    }
    expect(decide({ steps: 2, noGainWindow: 10 }, pre).chosenAction).toBe("ESCALATE_HUMAN");
    for (const allocatableRequests of [0, -1]) {
      expect(decide({ allocatableRequests }, pre).legalActions).toEqual(["ESCALATE_HUMAN"]);
      expect(decide({ allocatableRequests }, { workspaceDiverged: true }).legalActions).toEqual(["ESCALATE_HUMAN"]);
      expect(decide({ allocatableRequests, runnableOptionalChecks: 3 }).legalActions).toEqual(["FINISH_OR_HANDOFF"]);
    }
  });
});

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
type Reply = "abort" | "retry" | "done" | { name: string; args: object }[];
async function loopback(...replies: Reply[]) {
  const bodies: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    bodies.push(body);
    const reply = replies.shift() ?? "done";
    if (reply === "abort") return;
    if (reply === "retry") { res.writeHead(503); res.end("temporary"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    const tools = reply === "done" ? undefined : reply.map(({ name, args }, index) => ({
      index, id: "tool_" + bodies.length + "_" + index, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
    send({ role: "assistant", reasoning_content: "local", ...(tools ? { tool_calls: tools } : { content: "Done." }) }, null);
    send({}, tools ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No mock server.");
  const url = "http://127.0.0.1:" + address.port;
  const upstream = validateUpstreamConfig({ upstreamUrl: url, apiKey: "local-dummy", allowLocalUpstream: true });
  return { bodies, upstream, url };
}

const wire = (gw: CliRestrictedGateway) => fetch(gw.getOpenAIBaseUrl() + "/chat/completions", {
  method: "POST", headers: { authorization: "Bearer " + gw.getBridgeToken() },
  body: JSON.stringify({ model: "deepseek-flash", thinking: { type: "enabled" }, reasoning_effort: "max", messages: [] }),
});

it.each([{ maxRequests: 0 }, { maxWallSec: 0 }, { maxWallSec: -1 }])("refuses gateway launch at %j", async limits => {
  const { upstream, bodies } = await loopback();
  const gw = new CliRestrictedGateway({ upstream, ...limits });
  await expect(gw.start()).rejects.toThrow(/LOCAL_(REQUEST|WALL)_CAP_EXCEEDED/);
  expect(gw.getPort()).toBe(0);
  expect(bodies).toHaveLength(0);
  await gw.stop();
});

it.each(["paused_request_limit", "paused_timeout"] as const)("rejects %s synchronously before fetch with 422", async reason => {
  const { upstream, bodies } = await loopback();
  const onLocalCapReached = vi.fn();
  const gw = new CliRestrictedGateway({ upstream, reserveRequest: () => reason, onLocalCapReached });
  await gw.start();
  try {
    const response = await wire(gw);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: {
      code: reason === "paused_timeout" ? "LOCAL_WALL_CAP_EXCEEDED" : "LOCAL_REQUEST_CAP_EXCEEDED",
    } });
    expect(onLocalCapReached).toHaveBeenCalledWith(reason);
    expect(bodies).toHaveLength(0);
  } finally { await gw.stop(); }
});

async function fixture(...replies: Reply[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr4-"));
  cleanup.push(() => fs.rmSync(root, { force: true, recursive: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "original");
  for (const file of ["a.js", "b.js"]) fs.writeFileSync(path.join(repo, file), file);
  fs.writeFileSync(path.join(repo, "suite.test.js"), "require('node:test')('works', () => {});");
  fs.writeFileSync(path.join(repo, "sibling.test.js"), "require('node:test')('sibling', () => {});");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const { bodies, url } = await loopback(...replies);
  const store = new TaskStore(root);
  const env = { HARGENT_UPSTREAM_URL: url, HARGENT_API_KEY: "local-dummy", HARGENT_ALLOW_LOCAL_UPSTREAM: "1" };
  const start = ["start", "--repo", repo, "--task", "Implement the update", "--image", image];
  const flags = ["--state-dir", root, "--json"];
  const run = async (args: string[], code = 0) => {
    const result = await runBuiltCli([...args, ...flags], env);
    expect(result.code, result.stderr + result.stdout.slice(-600)).toBe(code);
    return JSON.parse(result.stdout);
  };
  return { start, flags, env, run, bodies, store, root };
}

it.each([["--max-requests", "paused_request_limit"], ["--timeout-sec", "paused_timeout"]])(
  "persists zero %s, refuses launch on start and resume including larger flags", async (flag, reason) => {
    const f = await fixture();
    const first = await f.run([...f.start, flag!, "0"], 3);
    const id = first.task.taskId;
    const again = await f.run(["resume", id, flag!, "100"], 3);
    expect(again.task.turns.map((t: { stopReason: string }) => t.stopReason)).toEqual([reason, reason]);
    expect(again.task.status).toBe("paused");
    expect(f.bodies).toHaveLength(0);
    expect(readLogPrefix(f.store.getLogPath(id)).entries.some(e => e.type === "REQUEST_RESERVED" ||
      e.type === "CONTAINER_STARTED" || e.type === "TURN_STARTED")).toBe(false);
  });

it("charges prior elapsed wall even when task.json is deleted and higher limits are requested", async () => {
  const f = await fixture();
  const { task } = await f.run([...f.start, "--timeout-sec", "20"]);
  const id = task.taskId;
  const lock = f.store.acquireTaskLock(id, "turn");
  const at = Date.now();
  try {
    f.store.append(id, { type: "TURN_STARTED", pid: process.pid, upstreamMode: "local_test_gateway" }, new Date(at).toISOString());
    f.store.append(id, { type: "TURN_ENDED", status: "paused" }, new Date(at + 20000).toISOString());
  } finally { f.store.releaseTaskLock(lock); }
  fs.unlinkSync(f.store.getTaskFilePath(id));
  const result = await f.run(["resume", id, "--timeout-sec", "500"], 3);
  expect(result.task.turns.at(-1).stopReason).toBe("paused_timeout");
  expect(f.store.project(id).consumedWallMs).toBeGreaterThan(20000);
  expect(f.bodies).toHaveLength(1);
});

it.each(["fixed", "adaptive"])("conserves %s reservations through SIGKILL, retry, continue and resume", async policy => {
  const f = await fixture("abort", "retry", "done", "done");
  const child = spawn(process.execPath, ["dist/packages/cli/src/bin.js", ...f.start,
    "--policy", policy, "--max-requests", "4", ...f.flags], { env: { ...process.env, ...f.env }, stdio: "ignore" });
  const closed = once(child, "close");
  try {
    await vi.waitFor(() => expect(f.bodies).toHaveLength(1), { timeout: 30000, interval: 20 });
  } finally { child.kill("SIGKILL"); await closed; }
  const id = f.store.list()[0]!.taskId;
  const crash = f.store.project(id);
  expect(crash).toMatchObject({ reservedRequestsCount: 1, unsettledRequestsCount: 1 });
  expect(crash.consumedWallMs).toBeGreaterThan(0);
  fs.unlinkSync(f.store.getTaskFilePath(id));
  await f.run(["resume", id, "--policy", policy]);
  expect(f.bodies).toHaveLength(3);
  await f.run(["continue", id, "--message", "Add detail", "--policy", policy, "--max-requests", "99"]);
  const exhausted = await f.run(["resume", id, "--policy", policy], 3);
  expect(exhausted.task.turns.at(-1).stopReason).toBe("paused_request_limit");
  expect(f.bodies).toHaveLength(4);
  const state = f.store.project(id);
  expect(state).toMatchObject({ reservedRequestsCount: 4, unsettledRequestsCount: 1 });
  expect(state.reservedRequests).toEqual(crash.reservedRequests);
  const { entries } = readLogPrefix(f.store.getLogPath(id));
  const reserved = entries.filter(e => e.type === "REQUEST_RESERVED");
  const settled = entries.filter(e => e.type === "REQUEST_SETTLED");
  expect(reserved.map(r => r.requestSeq)).toEqual([1, 2, 3, 4]);
  expect(settled.map(r => r.requestId)).toEqual(reserved.slice(1).map(r => r.requestId));
  expect(settled.map(r => r.httpStatus)).toEqual([503, 200, 200]);
  expect(state.consumedWallMs).toBeGreaterThanOrEqual(crash.consumedWallMs + settled.reduce((a, s) => a + s.durationMs!, 0));
  expect(state.activeContainers.size).toBe(0);
});

const changes = [
  { name: "read", args: { path: "app.js" } },
  { name: "authorized_write", args: { path: "app.js", content: "changed" } },
  { name: "write", args: { path: "second.js", content: "second" } },
];
const manifest = (root: string, targets: TrustedAcceptanceTarget[]) => {
  const file = path.join(root, "required.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, targets }));
  return ["--manifest", file];
};

it.each(["default", "fixed", "adaptive"])("executes %s with shared real isolation, grants, ordered required checks and WAL", async mode => {
  const f = await fixture([
    { name: "write", args: { path: "suite.test.js", content: "bad" } },
    { name: "bash", args: { command: "echo escape > side-effect" } },
  ], changes, mode === "adaptive" ? [{ name: "bash", args: { command: "node --test sibling.test.js" } }] : "done", "done");
  const policy = mode === "default" ? "fixed" : mode;
  const args = mode === "default" ? [] : ["--policy", policy];
  const targets = [{ ...required, kind: "build" as const, targetId: "build", command: "node --version" }, required];
  const { task, assessment } = await f.run([...f.start, ...args, ...manifest(f.root, targets)]);
  expect(task.trustedManifest.targets).toEqual(targets);
  expect(task.turns[0].toolErrors).toBe(1);
  expect(task.verifications.map((v: { targetId: string }) => v.targetId)).toEqual(["build", "unit"]);
  expect(assessment.releaseGate.allowed).toBe(true);
  expect(fs.existsSync(path.join(task.workspacePath, "side-effect"))).toBe(false);
  expect(fs.readFileSync(path.join(task.workspacePath, "suite.test.js"), "utf8")).toContain("works");
  const { entries } = readLogPrefix(f.store.getLogPath(task.taskId));
  const writes = entries.filter(e => e.type === "ACTION_INTENT" && e.sideEffectClass === "workspace_write");
  expect(writes).toHaveLength(2);
  for (const write of writes) expect(write).toHaveProperty("grantId", expect.any(String));
  const commits = entries.filter(e => e.type === "ACTION_COMMITTED");
  expect(commits).toHaveLength(policy === "adaptive" ? 6 : 5);
  const decisions = entries.filter(e => e.type === "DECISION_RECORDED");
  const events = fs.readFileSync(f.store.getEventsFilePath(task.taskId), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(e => e.type === "decision_recorded").map(e => e.details);
  expect(events).toHaveLength(decisions.length);
  decisions.forEach(({ type, turn, timestamp, ...decision }, i) => {
    expect(decision).toMatchObject({ decisionSeq: i + 1, policy, legalActions: expect.any(Array),
      stateVector: expect.any(Object), scores: expect.any(Object), chosenAction: expect.any(String),
      actualExecutedAction: expect.any(String) });
    expect(events[i]).toEqual(decision);
  });
  expect(JSON.stringify(events)).not.toMatch(/local-dummy|suite.test.js|side-effect|node --test/);
  expect(decisions.filter(d => d.actualExecutedAction === "RUN_REQUIRED_VERIFY")).toHaveLength(2);
  expect(decisions.some(d => d.actualExecutedAction === "EXPAND_VERIFY")).toBe(policy === "adaptive");
  expect(decisions.at(-1)?.actualExecutedAction).toBe("COMPLETE_DELIVER");
  expect(f.bodies).toHaveLength(policy === "adaptive" ? 4 : 3);
  expect(f.bodies[2]).toContain(policy === "adaptive" ? "supplementary check" : "Required check");
  if (policy === "adaptive") {
    const prompt = entries.findIndex(e => e.type === "DECISION_RECORDED" && e.actualExecutedAction === "EXPAND_VERIFY_PROMPTED");
    expect(entries.slice(0, prompt).filter(e => e.type === "ACTION_COMMITTED")).toHaveLength(5);
    expect(entries.indexOf(commits[5]!)).toBeLessThan(entries.findIndex(e =>
      e.type === "DECISION_RECORDED" && e.actualExecutedAction === "EXPAND_VERIFY"));
  }
});

it("runs local required checks even after the final available inference request", async () => {
  const f = await fixture(changes);
  const result = await f.run([...f.start, ...manifest(f.root, [required]), "--max-requests", "1"], 3);
  expect(result.task.turns[0].stopReason).toBe("paused_request_limit");
  expect(result.task.verifications[0].outcome).toBe("passed");
  expect(f.bodies).toHaveLength(1);
});

it("uses exactly two fixed repair prompts then escalates an unchanged failure", async () => {
  const f = await fixture(changes, "done", "done");
  const result = await f.run([...f.start, ...manifest(f.root, [{ ...required, command: "node --test missing.test.js" }])], 3);
  const { events } = f.store.project(result.task.taskId);
  const actions = events.filter(e => e.type === "decision_recorded").map(e => e.details.actualExecutedAction);
  expect(actions).toEqual(["RUN_REQUIRED_VERIFY", "BOUNDED_REPAIR", "BOUNDED_REPAIR", "ESCALATE_HUMAN"]);
  expect(result.task.turns[0].stopReason).toBe("paused_escalation");
  expect(result.assessment).toMatchObject({ executionState: "paused", reviewReadiness: "paused" });
  expect(f.bodies).toHaveLength(3);
  expect(result.assessment.releaseGate.allowed).toBe(false);
});

it("refuses a failed durable reservation and never reaches the upstream", async () => {
  const { upstream, bodies } = await loopback();
  const gw = new CliRestrictedGateway({ upstream, reserveRequest: () => { throw new Error("storage failure"); } });
  await gw.start();
  try {
    expect((await wire(gw)).status).toBe(422);
    expect((await wire(gw)).status).toBe(422);
    expect(gw.getRequestCount()).toBe(0);
    expect(bodies).toEqual([]);
  } finally { await expect(gw.stop()).rejects.toThrow(/task log/); }
});

it("checks the live wall again after synchronous reservation, before fetch", async () => {
  const { upstream, bodies } = await loopback();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const settleRequest = vi.fn();
  const gw = new CliRestrictedGateway({ upstream, maxWallSec: 1, settleRequest,
    reserveRequest: () => { clock.mockReturnValue(now + 1001); return undefined; } });
  try {
    await gw.start();
    const response = await wire(gw);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "LOCAL_WALL_CAP_EXCEEDED" } });
    expect(bodies).toHaveLength(0);
    expect(settleRequest).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); await gw.stop(); }
});

it("runs the trusted manifest after real Pi edits and waits until the final boundary for human signoff", async () => {
  const f = await fixture(changes, "done");
  const result = await f.run([...f.start, ...manifest(f.root, [{ ...required, clauseId: "behavior" }])]);
  expect(f.bodies).toHaveLength(2);
  expect(result.assessment.releaseGate).toMatchObject({ verdict: "awaiting_human_signoff", pendingHumanSignoffClauses: ["R1"] });
  expect(fs.readFileSync(path.join(result.task.workspacePath, "app.js"), "utf8")).toBe("changed");
  const records = f.store.project(result.task.taskId).events.filter(e => e.type === "decision_recorded");
  expect(records.map(d => d.details.actualExecutedAction)).toEqual([
    "RUN_REQUIRED_VERIFY", "AWAIT_TURN_END", "HANDOFF_FOR_HUMAN_SIGNOFF",
  ]);
});

it("runs every remaining required target before repairing a failure, in manifest order", async () => {
  const f = await fixture(changes, "done", "done");
  const targets = [{ ...required, targetId: "first", command: "node --test missing.test.js" }, required];
  const result = await f.run([...f.start, ...manifest(f.root, targets)], 3);
  expect(result.task.verifications.map((v: { outcome: string }) => v.outcome)).toEqual(["failed", "passed"]);
  expect(result.assessment.releaseGate).toMatchObject({ verdict: "paused", allowed: false,
    rows: { buildAndBehavioral: { status: "failed" } } });
  const input = buildReleaseGateInput(result.task, result.task.turns[0].workspaceDigestAfter, true, "");
  expect(evaluateReleaseGate({ ...input, executionState: "completed" })).toMatchObject({ verdict: "failed", allowed: false });
  const records = f.store.project(result.task.taskId).events.filter(e => e.type === "decision_recorded");
  expect(records.map(d => d.details.route)).toEqual(["R2", "R2", "R3", "R3", "R3"]);
  expect(records[1]?.details.stateVector).toMatchObject({ failedRequiredTargets: 1, unrunRequiredTargets: 1 });
});

describe("R1 audit on the compiled CLI", () => {
  it.each(["attached", "standalone", "required", "continue"])("shares the task deadline with %s verification across replay", async mode => {
    const f = await fixture(mode === "required" ? changes : "done");
    const command = "sleep 7";
    const budget = mode === "continue" ? 7 : 5;
    const flags = mode === "required" ? manifest(f.root, [{ ...required, command }])
      : mode === "attached" ? ["--verify", command] : [];
    const standalone = mode === "standalone";
    const first = await f.run([...f.start, "--timeout-sec", String(budget), ...flags], standalone || mode === "continue" ? 0 : 3);
    const id = first.task.taskId;
    const result = standalone ? await f.run(["verify", id, "--cmd", command], 3) :
      mode === "continue" ? await f.run(["continue", id, "--message", "Check again", "--verify", command], 3) : first;
    expect(result.task).toMatchObject({ status: "paused", pauseReason: "paused_timeout" });
    expect(result.task.verifications.at(-1)).toMatchObject({ outcome: "timeout", timedOut: true });
    const { consumedWallMs, activeContainers } = f.store.project(id);
    expect(consumedWallMs).toBeGreaterThanOrEqual(budget * 1000);
    if (mode === "required") expect(consumedWallMs).toBeLessThan(first.task.turns[0].durationMs + 500);
    expect(activeContainers.size).toBe(0);
    fs.unlinkSync(f.store.getTaskFilePath(id));
    const resumed = await f.run(["resume", id], 3);
    expect(resumed.task.status).toBe("paused");
    expect(resumed.task.turns.at(-1).stopReason).toBe("paused_timeout");
    expect(f.bodies).toHaveLength(mode === "continue" ? 2 : 1);
    await f.run(["verify", id, "--cmd", command], 3);
    expect(f.store.project(id).task.verifications).toHaveLength(1);
  });

  it("charges an abandoned verification through lock takeover, before any command intent", async () => {
    const f = await fixture();
    const { task: { taskId: id } } = await f.run([...f.start, "--timeout-sec", "30"]);
    const lock = f.store.acquireTaskLock(id, "verify");
    try {
      f.store.append(id, { type: "VERIFICATION_STARTED", pid: process.pid }, new Date(Date.now() - 30000).toISOString());
    } finally { f.store.releaseTaskLock(lock); }
    fs.unlinkSync(f.store.getTaskFilePath(id));
    const resumed = await f.run(["resume", id], 3);
    expect(resumed.task.turns.at(-1).stopReason).toBe("paused_timeout");
    expect(f.store.project(id).consumedWallMs).toBeGreaterThan(30000);
    expect(f.bodies).toHaveLength(1);
  });

  const reads = ["a.js", "b.js", "app.js"].map(path => [{ name: "read", args: { path } }]);
  it.each(["adaptive", "fixed"])("pre-authorizes three localized reads before the fourth %s step writes", async policy => {
    const f = await fixture(...reads, [changes[1]!], "done");
    const { task } = await f.run([...f.start, "--policy", policy]);
    const { entries } = readLogPrefix(f.store.getLogPath(task.taskId));
    const decisions = entries.filter(e => e.type === "DECISION_RECORDED");
    expect(decisions[2]).toMatchObject({ chosenAction: "PATCH_IMPLEMENT", legalActions: expect.arrayContaining(["PATCH_IMPLEMENT"]),
      stateVector: { hasValidWriteGrant: true, noGainWindow: 0, locatedTargetFiles: 3 } });
    const write = entries.find(e => e.type === "ACTION_INTENT" && e.sideEffectClass === "workspace_write");
    expect(write).toMatchObject({ grantId: expect.any(String) });
    expect(entries.slice(0, entries.indexOf(decisions[2]!))).toContainEqual(expect.objectContaining({
      type: "AUTH_GRANTED", grant: expect.objectContaining({ grantId: (write as { grantId: string }).grantId }),
    }));
    expect(decisions.some(d => d.chosenAction === "ESCALATE_HUMAN")).toBe(false);
    expect(task.turns[0].stopReason).toBe("completed");
    expect(fs.readFileSync(path.join(task.workspacePath, "app.js"), "utf8")).toBe("changed");
    expect(f.bodies).toHaveLength(5);
  });

  it("pauses for human escalation when the host denies every localized path", async () => {
    const f = await fixture(...reads, [changes[1]!]);
    const { task, assessment } = await f.run([...f.start, "--policy", "adaptive", "--deny-write", "**"], 3);
    expect(f.store.project(task.taskId).authorizations.size).toBe(0);
    expect(task.status).toBe("paused");
    expect(task.turns[0].stopReason).toBe("paused_escalation");
    expect(assessment).toMatchObject({ executionState: "paused", releaseGate: { allowed: false } });
    expect(f.bodies).toHaveLength(3);
  });

  it.each([
    { mode: "ignored", command: "", executed: false, passed: false },
    { mode: "checked", command: "node --test sibling.test.js", executed: true, passed: true },
    { mode: "required repeat", command: required.command, executed: false, passed: false },
    { mode: "failed", command: "node --test missing.test.js", executed: true, passed: false },
    { mode: "unrelated", command: "echo hello", executed: false, passed: false },
    { mode: "short-circuited", command: "false && node --test suite.test.js", executed: false, passed: false },
  ])("records observed optional verification when $mode", async ({ command, executed, passed }) => {
    const f = await fixture(changes, command ? [{ name: "bash", args: { command } }] : "done", "done");
    const { task } = await f.run([...f.start, "--policy", "adaptive", ...manifest(f.root, [required])], executed && !passed ? 3 : 0);
    const { entries } = readLogPrefix(f.store.getLogPath(task.taskId));
    const records = entries.filter(e => e.type === "DECISION_RECORDED");
    const events = fs.readFileSync(f.store.getEventsFilePath(task.taskId), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(e => e.type === "decision_recorded").map(e => e.details);
    expect(events).toEqual(records.map(({ type, timestamp, turn, ...d }) => d));
    const expansion = records.filter(d => d.chosenAction === "EXPAND_VERIFY");
    expect(expansion.map(d => d.actualExecutedAction)).toEqual(["EXPAND_VERIFY_PROMPTED",
      executed ? "EXPAND_VERIFY" : "EXPAND_VERIFY_SKIPPED"]);
    if (executed) expect(expansion[1]?.checkPassed).toBe(passed);
    expect(expansion[0]?.stateVector.untestedModifiedModules).toBe(2);
    expect(records.at(-1)).toMatchObject({ actualExecutedAction: executed && !passed ? "ESCALATE_HUMAN" : "COMPLETE_DELIVER",
      stateVector: { untestedModifiedModules: passed ? 0 : 2 } });
    expect(f.bodies).toHaveLength(command ? 3 : 2);
    expect(f.bodies[1]).toContain("supplementary check");
  });
});

it("routes free checks and clean delivery before exhaustion, and exhaustion before escalation", () => {
  const empty = { remainingRequests: 50, wallLeft: 600, estimatedNextReserveUsd: .13, remainingBudgetUsd: 0 };
  const tools = { executionState: "running" as const };
  const failed = { ...tools, verifications: [{ ...green, state: "failed" as const }] };
  const locate = { ...tools, hasDiff: false, targets: [], verifications: [] };
  expect(decide({ ...empty, writeBlocked: true }).route).toBe("R1");
  expect(decide(empty, { ...tools, verifications: [] }).chosenAction).toBe("RUN_REQUIRED_VERIFY");
  expect(decide({ ...empty, supplementaryDue: true }, tools).chosenAction).toBe("HOST_SUPPLEMENTARY_VERIFY");
  expect(decide(empty).chosenAction).toBe("FINISH_OR_HANDOFF");
  for (const input of [tools, failed, locate])
    expect(decide({ ...empty, sameFailureStreak: 3, noGainWindow: 8 }, input))
      .toMatchObject({ chosenAction: "PAUSED", reasonCode: "LOCAL_BUDGET_EXHAUSTED" });
  const tight = { ...empty, remainingBudgetUsd: .11, sameFailureStreak: 1 };
  expect(decide(tight, failed).chosenAction).toBe("BOUNDED_REPAIR");
  expect(decide({ ...tight, hasValidWriteGrant: false }, locate).chosenAction).toBe("TARGETED_LOCATE_OR_PATCH");
  expect(decide(tight, locate)).toMatchObject({ chosenAction: "PATCH_IMPLEMENT", stateVector: { allocatableBudgetUsd: 0 } });
  expect(decide({ ...tight, remainingBudgetUsd: .16000001 }, locate).stateVector.allocatableBudgetUsd).toBe(.00000001);
  expect(decide().stateVector).not.toHaveProperty("allocatableBudgetUsd");
});
