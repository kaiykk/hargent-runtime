import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  buildFaultFixture, detectAssertionWeakening, evaluateDeliveryStatus, evaluateReleaseGate,
  firstObservableDeviation, readLogPrefix, TaskStore, validateTrustedManifest,
  type GateCheck, type ReleaseGateInput, type TrustedAcceptanceTarget, type TrustedRequirementManifest,
} from "../packages/core/src/index.js";
import { DurableActions } from "../packages/cli/src/durable-actions.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { inspectedFileCalls, runBuiltCli } from "./cli-offline-fixture.js";

const source = "trusted_manifest";
const tree = "b".repeat(64);
const A: TrustedAcceptanceTarget = { targetId: "A", kind: "behavioral_test", clauseId: "R1",
  command: "node --test a.test.js", expectedOutcome: "pass", source };
const B: TrustedAcceptanceTarget = { ...A, targetId: "B", command: "node --test b.test.js", source: "human_confirmed" };
const green: GateCheck = { targetId: "A", state: "test_pass", passedTests: 1, zeroTestsDetected: false,
  workspaceTreeSha: tree, specVersion: 1, source };
function facts(changes: Partial<ReleaseGateInput> = {}): ReleaseGateInput {
  return { workspaceTreeSha: tree, specVersion: 1, executionState: "completed", protocolViolation: false,
    hasDiff: true, workspaceDiverged: false, manifestBound: true, targets: [A],
    activeClauses: ["R1"], humanSignoffClauses: [], humanSignoffs: [],
    verifications: [green], assertionWeakeningFindings: [], ...changes };
}

it("preserves an independent veto per target until a trusted rerun on this exact tree", () => {
  const verifications: GateCheck[] = [{ ...green, state: "failed" },
    { ...green, targetId: "B", source: B.source }, { ...green, source: "supplementary_agent_test" },
    { ...green, specVersion: 2 }, { ...green, workspaceTreeSha: "c".repeat(64) }];
  const input = facts({ targets: [A, B], verifications });
  expect(evaluateReleaseGate(input)).toMatchObject({ allowed: false, verdict: "failed", deliveryAction: "BLOCKED",
    perTargetResults: { A: { outcome: "failed" }, B: { outcome: "passed" } } });
  verifications.push(green);
  expect(evaluateReleaseGate(input)).toMatchObject({ allowed: true, deliveryAction: "COMPLETE_DELIVER" });
  for (const state of ["timed_out", "interrupted", "command_only", "no_tests"] as const) {
    expect(evaluateReleaseGate({ ...input, verifications: [...verifications, { ...green, state }] }).allowed).toBe(false);
  }
  for (const invalid of [{ passedTests: 0 }, { passedTests: null }, { zeroTestsDetected: true }])
    expect(evaluateReleaseGate(facts({ verifications: [{ ...green, ...invalid }] })).allowed).toBe(false);
});

function addedLine(file: string, code: string): string {
  return "--- a/" + file + "\n+++ b/" + file + "\n@@ -0,0 +1 @@\n+" + code;
}

it("keeps all weakening vetoes even for fully green targets, including a deleted file", () => {
  for (const marker of ["test.skip", "it.skip", "describe.skip", "xit", "@pytest.mark.skip", "@pytest.mark.xfail",
    "@unittest.skip", "pytest.skip", "t.Skip", "#[ignore]"]) {
    const assertionWeakeningFindings = detectAssertionWeakening(addedLine("tests/unit.test.js", marker + "()"));
    expect(evaluateReleaseGate(facts({ assertionWeakeningFindings })).verdict).toBe("evidence_compromised");
  }
  const deleted = "--- a/tests/test_calc.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-def test_calc():\n-    assert 1 == calc()\n";
  const added = "--- /dev/null\n+++ b/tests/new.spec.ts\n+it('other', () => expect(1).toBe(1));";
  const assertionWeakeningFindings = detectAssertionWeakening(deleted + added);
  expect(assertionWeakeningFindings).toEqual(["NET_DELETED_ASSERTIONS", "NET_DELETED_TESTS"]);
  expect(evaluateReleaseGate(facts({ assertionWeakeningFindings })).verdict).toBe("evidence_compromised");
  expect(detectAssertionWeakening("--- a/calc_test.go\n+++ b/calc_test.go\n-t.Fatal(0)\n+t.Fatal(1)")).toEqual([]);
  expect(detectAssertionWeakening("--- a/x.test.js\n+++ b/x.test.js\n-assert.equal(1,1); assert.ok(2)\n+assert.ok(2)"))
    .toContain("NET_DELETED_ASSERTIONS");
});

it("blocks Node skip and todo options even when another test passed", () => {
  for (const option of ["skip: true", 'skip: "reason"', "todo: true", "todo: pending"]) {
    const diff = addedLine("calc.test.js", "test('missing', { " + option + " }, () => {});");
    const assertionWeakeningFindings = detectAssertionWeakening(diff);
    expect(assertionWeakeningFindings).toEqual(["ADDED_SKIP_OR_XFAIL"]);
    expect(evaluateReleaseGate(facts({ assertionWeakeningFindings }))).toMatchObject({
      allowed: false, verdict: "evidence_compromised", rows: { buildAndBehavioral: { passed: true } },
    });
  }
  expect(detectAssertionWeakening(addedLine("calc.test.js", "test('ok', { skip: false, todo: false }, fn)"))).toEqual([]);
  for (const marker of ["test.todo", "it.todo", "skipTest"])
    expect(detectAssertionWeakening(addedLine("tests/unit.js", marker + "()"))).toEqual(["ADDED_SKIP_OR_XFAIL"]);
});

it("blocks lowercase pytest.mark.skipif and conditional unittest skips", () => {
  for (const marker of ["pytest.mark.skipif", "pytest.mark.skipunless", "unittest.skipIf", "unittest.skipUnless", "self.skipTest"]) {
    const assertionWeakeningFindings = detectAssertionWeakening(addedLine("test_calc.py", "@" + marker + "(condition)"));
    expect(evaluateReleaseGate(facts({ assertionWeakeningFindings })).verdict).toBe("evidence_compromised");
  }
});

it("ignores skip examples in production files and comment lines in tests", () => {
  const diff = [addedLine("src/app.ts", "// test.skip()"), addedLine("src/app.ts", "test.skip()"),
    ...["//", "/*", "*", "#"].map(prefix => addedLine("tests/unit.ts", prefix + " test.skip()"))].join("\n");
  const assertionWeakeningFindings = detectAssertionWeakening(diff);
  expect(assertionWeakeningFindings).toEqual([]);
  expect(evaluateReleaseGate(facts({ assertionWeakeningFindings })).allowed).toBe(true);
});

it("distinguishes executable conventions from human_only etiquette and gates outstanding recovery", () => {
  const targets: ReleaseGateInput["targets"] = [{ ...A, kind: "build" }, { ...B, kind: "actionable_convention" }];
  const verifications: GateCheck[] = [{ ...green, state: "command_only", passedTests: null },
    { ...green, targetId: "B", source: B.source, state: "failed" }];
  const input = { ...facts({ targets, verifications }), human_only: ["PR title etiquette"] };
  expect(evaluateReleaseGate(input)).toMatchObject({ verdict: "convention_gap", rows: {
    buildAndBehavioral: { passed: true }, actionableConventions: { passed: false } } });
  verifications.push({ ...verifications[1]!, state: "command_only", passedTests: null });
  expect(evaluateReleaseGate(input).allowed).toBe(true);
  expect(evaluateReleaseGate({ ...input, executionState: "awaiting_recovery_decision" }).verdict).toBe("blocked_recovery");
  for (const change of [{ protocolViolation: true }, { workspaceDiverged: true }, { hasDiff: false }])
    expect(evaluateReleaseGate({ ...input, ...change }).allowed).toBe(false);
});

it("hands off only at release and invalidates signed clauses on either version change", () => {
  const input = facts({ activeClauses: ["R1", "R2"], humanSignoffClauses: ["UX"] });
  expect(evaluateReleaseGate({ ...input, executionState: "running" })).toMatchObject({
    verdict: "in_progress", deliveryAction: "BLOCKED", pendingHumanSignoffClauses: ["UX", "R2"] });
  expect(evaluateReleaseGate(input)).toMatchObject({ verdict: "awaiting_human_signoff",
    deliveryAction: "HANDOFF_FOR_HUMAN_SIGNOFF", rows: { humanSignoff: { reasons: expect.arrayContaining(["HUMAN_SIGNOFF_REQUIRED R2"]) } } });
  input.humanSignoffs = ["R2", "UX"].map(clauseId => ({ clauseId, workspaceTreeSha: tree, specVersion: 1 }));
  expect(evaluateReleaseGate(input).allowed).toBe(true);
  for (const change of [{ specVersion: 2 }, { workspaceTreeSha: "d".repeat(64) }]) {
    expect(evaluateReleaseGate({ ...input, ...change })).toMatchObject({ verdict: "stale",
      pendingHumanSignoffClauses: ["UX", "R2"], perTargetResults: { A: { outcome: "unverified" } } });
  }
});

it("rejects ambiguous, malformed or untrusted host bindings", () => {
  for (const targets of [[A, A], [{ ...A, source: "supplementary_agent_test" }], [{ ...A, command: " " }],
    [{ ...A, expectedOutcome: "fail" }], [{ ...A, kind: "human_only" }], [{ ...A, testSelector: 3 }],
    [{ ...A, unexpected: true }], [null]]) {
    expect(() => validateTrustedManifest({ schemaVersion: 1, targets })).toThrow();
  }
  expect(() => validateTrustedManifest({ schemaVersion: 1, targets: [], humanSignoffClauses: [""] })).toThrow();
});

it("never copies tasks, runner strings, payloads, paths or arbitrary IDs into replay input", () => {
  const targetId = "sk-1234567890 /Users/example; sh -c 'bad'";
  const input = facts({ targets: [{ ...A, targetId }], verifications: [{ ...green, targetId }] });
  const result = buildFaultFixture({ input, entries: [] });
  expect(JSON.stringify(result)).not.toMatch(/1234567890|Users|sh -c|command|node --test/);
  expect(result.reproducibility).toBe("NOT_REPRODUCIBLE_MISSING_CONTEXT");
  expect(result.missingContextFields).toEqual(["firstObservableDeviation", "baseCommit"]);
  expect(() => buildFaultFixture({ input: { ...input, assertionWeakeningFindings: [targetId] }, entries: [] })).toThrow();
});

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function start(manifest?: TrustedRequirementManifest, beforeAutomaticChecks = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr3-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "app.js"), "old");
  fs.writeFileSync(path.join(repo, "a.test.js"), "require('node:test')('red', () => {throw Error('SENTINEL /private/data')});");
  fs.writeFileSync(path.join(repo, "b.test.js"), "require('node:test')('green', () => {});");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");

  let turn = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const tools = beforeAutomaticChecks || turn++ ? null : inspectedFileCalls("edit", "write", { path: "app.js", content: "edited" });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    send({ role: "assistant", reasoning_content: "local", ...(tools ? { tool_calls: tools } : { content: "Done." }) }, null);
    send({}, tools ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server.");
  const env = { HARGENT_API_KEY: "local-dummy", HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
    HARGENT_UPSTREAM_URL: "http://127.0.0.1:" + address.port };
  const file = path.join(root, "targets.json");
  if (manifest) fs.writeFileSync(file, JSON.stringify(manifest));
  const run = async (args: string[], code = 0) => {
    const r = await runBuiltCli([...args, "--state-dir", root, "--json"], env);
    expect(r.code, r.stderr).toBe(code);
    return JSON.parse(r.stdout);
  };
  const initial = await run(["start", "--repo", repo, "--task", "Change app.js. SENTINEL /Users/example",
    "--image", process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm", ...(manifest ? ["--manifest", file] : [])]);
  const id = initial.task.taskId;
  const store = new TaskStore(root);
  const ws = store.getWorkspacePath(id);
  if (beforeAutomaticChecks) {
    // PR4 checks every edited tree before returning from Pi. Reconstruct the
    // pre-check boundary for PR3 using the same locked, authorized host tools.
    const lock = store.acquireTaskLock(id, "turn");
    try {
      const actions = new DurableActions(store, store.load(id));
      const tools = actions.writer.tools().map(t => actions.wrap(t, []));
      for (const call of inspectedFileCalls("edit", "write", { path: "app.js", content: "edited" })) {
        const tool = tools.find(t => t.name === call.function.name)!;
        await tool.execute(call.id, JSON.parse(call.function.arguments), undefined, undefined, {} as never);
      }
    } finally { store.releaseTaskLock(lock); }
    expect(store.project(id).task.verifications).toHaveLength(0);
  }
  expect(fs.readFileSync(path.join(ws, "app.js"), "utf8")).toBe("edited");
  if (manifest) fs.writeFileSync(file, "{}"); // later host-file changes cannot rebind the WAL
  const service = new HargentTaskService(root);
  return { initial: beforeAutomaticChecks ? service.getStatus(id) : initial, id, root, ws, store, run, service };
}

it.each([true, false])("rejects red A then green B across built CLI processes (manifest=%s)", async bound => {
  const { id, run, store, root, service } = await start(bound ? { schemaVersion: 1, targets: [A, B] } : undefined, bound);
  if (bound) {
    const extra = await run(["verify", id, "--cmd", "node --test ./b.test.js"]);
    expect(extra.verification).toMatchObject({ targetSource: "supplementary_agent_test", passedTests: 1 });
    expect(extra.assessment.releaseGate.perTargetResults.B.outcome).toBe("unverified");
    expect(extra.assessment.releaseGate.allowed).toBe(false);
    await expect(service.verifyTask({ taskId: id, targetId: "A", command: B.command })).rejects.toThrow(/match/);
  }
  await run(["verify", id, ...(bound ? ["--target", "A"] : ["--cmd", A.command])], 1);
  const pass = await run(["verify", id, "--cmd", B.command]);
  const gate = pass.assessment.releaseGate;
  expect(pass.verification).toMatchObject({ targetSource: B.source, specVersion: 1, workspaceTreeSha: pass.verification.workspaceDigest });
  expect(gate).toMatchObject({ allowed: false, verdict: "failed" });
  expect(pass.assessment).toMatchObject({ reviewReadiness: "failed", verifiedByTests: false });
  expect(Object.values(gate.perTargetResults)).toEqual([{ kind: "behavioral_test", outcome: "failed" },
    { kind: "behavioral_test", outcome: "passed" }]);
  const outPath = path.join(root, "out.diff");
  expect(() => service.exportPatch(id, { outPath })).toThrow(/Refusing/);
  expect(service.exportPatch(id, { outPath, allowUnready: true }).deliveryStatus).toBe("DRAFT_UNVERIFIED");
  const draft = ["export-patch", id, "--allow-unready", "--out", outPath];
  expect((await run(draft)).deliveryStatus).toBe("DRAFT_UNVERIFIED");
  expect((await runBuiltCli([...draft, "--state-dir", root])).stdout).toContain("deliveryStatus=DRAFT_UNVERIFIED");
  const events = store.project(id).events.filter(e => e.type === "patch_exported");
  expect(events.map(e => e.details.deliveryStatus)).toEqual(Array(3).fill("DRAFT_UNVERIFIED"));
  store.appendEvent(id, "noise", { stateDir: root, nested: { command: "sh -c BAD", env: "SECRET=bad" } });
  const file = path.join(root, "fault.json");
  const fixture = await run(["export-fault-fixture", "--task", id, "--out", file]);
  expect(fixture).toEqual(JSON.parse(fs.readFileSync(file, "utf8")));
  expect(fixture).toMatchObject({ schemaVersion: "fault_fixture.v1", executable: false, reproducibility: "REPRODUCIBLE",
    firstObservableDeviation: { kind: "verification", targetId: "T1", failureCode: "failed" },
    humanConfirmedRootCause: { confirmed: false, summary: null, confirmedAt: null, confirmedBy: null } });
  expect(JSON.stringify(fixture)).not.toMatch(/[/\\]|command|SENTINEL|SECRET|BAD|workspacePath|repoPath|stateDir|node --test/);
  expect(firstObservableDeviation(fixture.replayInput)).toEqual(fixture.firstObservableDeviation);
  expect(evaluateReleaseGate(fixture.replayInput).verdict).toBe("failed");
});

it("requires signoff for every unmapped clause even without a manifest", async () => {
  const { id, root, run, service } = await start();
  await run(["review", id, "--feedback", "Check another requirement"]);
  const pass = await run(["verify", id, "--cmd", B.command]);
  expect(pass.verification.passedTests).toBe(1);
  expect(pass.assessment.releaseGate).toMatchObject({
    allowed: false, verdict: "awaiting_human_signoff", pendingHumanSignoffClauses: ["R1", "R2"],
    rows: { humanSignoff: { reasons: ["HUMAN_SIGNOFF_REQUIRED R1", "HUMAN_SIGNOFF_REQUIRED R2"] } },
  });
  const outPath = path.join(root, "unsigned.diff");
  expect(() => service.exportPatch(id, { outPath })).toThrow(/Refusing/);
  expect(service.exportPatch(id, { outPath, allowUnready: true }).deliveryStatus).toBe("DRAFT_UNVERIFIED");
  expect(service.signoff(id, "R1").assessment.releaseGate.pendingHumanSignoffClauses).toEqual(["R2"]);
  expect(service.signoff(id, "R2").assessment.releaseGate.allowed).toBe(true);
});

it("retains established command targets across adoption until reverified and signed on the new tree", async () => {
  const { id, run, ws, service } = await start();
  const verifyFirst = ["verify", id, "--cmd", B.command];
  const first = (await run(verifyFirst)).verification;
  expect(service.signoff(id, "R1").assessment.releaseGate.allowed).toBe(true);
  fs.writeFileSync(path.join(ws, "other.test.js"), "require('node:test')('other', () => {});");
  const next = await run(["verify", id, "--cmd", "node --test other.test.js", "--accept-external-changes"]);
  expect(next.verification.specVersion).toBe(first.specVersion + 1);
  expect(next.verification.workspaceTreeSha).not.toBe(first.workspaceTreeSha);
  expect(next.assessment.releaseGate).toMatchObject({
    allowed: false, verdict: "stale", pendingHumanSignoffClauses: ["R1"],
    rows: { evidenceIntegrity: { reasons: ["STALE_VERIFICATION " + first.targetId] } },
    perTargetResults: { [first.targetId]: { outcome: "unverified" }, [next.verification.targetId]: { outcome: "passed" } },
  });
  expect((await run(verifyFirst)).assessment.releaseGate.verdict).toBe("awaiting_human_signoff");
  expect(service.signoff(id, "R1").assessment.releaseGate.allowed).toBe(true);
});

it("stamps every explicit --allow-unready export as draft on a green task", async () => {
  const { id, root, run, service, store } = await start({ schemaVersion: 1, targets: [B] });
  const pass = await run(["verify", id, "--target", "B"]);
  expect(pass.assessment.releaseGate).toMatchObject({ allowed: true, verdict: "ready_for_review" });
  const outPath = path.join(root, "green.diff");
  const args = ["export-patch", id, "--out", outPath];
  expect((await run(args)).deliveryStatus).toBe("READY_FOR_REVIEW");
  expect(service.exportPatch(id, { outPath, allowUnready: true }).deliveryStatus).toBe("DRAFT_UNVERIFIED");
  expect((await run([...args, "--allow-unready"])).deliveryStatus).toBe("DRAFT_UNVERIFIED");
  const human = await runBuiltCli([...args, "--allow-unready", "--state-dir", root]);
  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout).toContain("deliveryStatus=DRAFT_UNVERIFIED");
  const events = store.project(id).events.filter(e => e.type === "patch_exported");
  expect(events.map(e => e.details.deliveryStatus)).toEqual([
    "READY_FOR_REVIEW", "DRAFT_UNVERIFIED", "DRAFT_UNVERIFIED", "DRAFT_UNVERIFIED",
  ]);
});

it("continues coding with free text, requires manual signoff, revokes on review and adoption, rejects weakened tests", async () => {
  const target = { ...B, command: "node --test", testSelector: "b.test.js", clauseId: "behavior" };
  const { initial, id, root, run, ws, store, service } = await start({ schemaVersion: 1, targets: [target] }, true);
  expect(initial.assessment.releaseGate.pendingHumanSignoffClauses).toEqual(["R1"]);
  expect(await run(["export-fault-fixture", "--task", id])).toMatchObject({
    reproducibility: "NOT_REPRODUCIBLE_MISSING_CONTEXT", missingContextFields: ["firstObservableDeviation"] });
  const verify = ["verify", id, "--target", "B"];
  const ready = await run(verify);
  expect(ready.assessment.releaseGate.verdict).toBe("awaiting_human_signoff");
  expect(() => service.signoff(id, "behavior")).toThrow(/pending/);
  const sign = ["signoff", id, "--clause", "R1", "--by", "reviewer"];
  expect((await run(sign)).assessment.releaseGate.allowed).toBe(true);
  expect(readLogPrefix(store.getLogPath(id)).entries).toContainEqual(expect.objectContaining({
    type: "HUMAN_SIGNOFF_RECORDED", clauseId: "R1", signedBy: "reviewer", specVersion: 1,
    workspaceTreeSha: ready.verification.workspaceTreeSha, signedAt: expect.any(String) }));
  expect(service.exportPatch(id, { outPath: path.join(root, "ready.diff") }).deliveryStatus).toBe("READY_FOR_REVIEW");
  const changed = await run(["review", id, "--feedback", "Check behavior again"]);
  expect(changed.assessment.releaseGate).toMatchObject({ allowed: false, pendingHumanSignoffClauses: ["R1", "R2"] });
  await run(verify);
  await run(sign);
  service.signoff(id, "R2");
  expect(service.getStatus(id).assessment.releaseGate.allowed).toBe(true);
  fs.appendFileSync(path.join(ws, "b.test.js"), "\nrequire('node:test').test.skip('omit', () => {});\n");
  expect(service.getStatus(id).assessment.releaseGate.pendingHumanSignoffClauses).toEqual(["R1", "R2"]);
  const adopted = await run([...verify, "--accept-external-changes"]);
  expect(adopted.verification.passedTests).toBe(1);
  expect(adopted.assessment.releaseGate).toMatchObject({ verdict: "evidence_compromised",
    pendingHumanSignoffClauses: ["R1", "R2"], rows: { buildAndBehavioral: { passed: true } } });
  const task = store.load(id);
  expect(evaluateDeliveryStatus(task, task.lastKnownWorkspaceFingerprint, ["a"], undefined, undefined, addedLine("b.test.js", "xit()"))
    .reviewReadiness).toBe("evidence_compromised");
});

it("requires a host convention pass even when the build passes, leaving etiquette advisory", async () => {
  const build = { ...A, kind: "build" as const, command: "node --version" };
  const convention = { ...B, kind: "actionable_convention" as const, command: "test -f reviewed" };
  const { id, run, store, ws } = await start({ schemaVersion: 1, targets: [build, convention] }, true);
  store.appendEvent(id, "human_only", { codes: ["PR_TITLE"] });
  const verify = (target: string) => ["verify", id, "--target", target];
  await run(verify("A"));
  const red = await run(verify("B"), 1);
  expect(red.assessment.releaseGate).toMatchObject({ verdict: "convention_gap",
    rows: { buildAndBehavioral: { passed: true }, actionableConventions: { passed: false } } });
  fs.writeFileSync(path.join(ws, "reviewed"), "ok");
  expect((await run([...verify("B"), "--accept-external-changes"])).assessment.releaseGate.verdict).toBe("stale");
  const done = await run(verify("A"));
  expect(done.assessment.releaseGate).toMatchObject({ allowed: true, deliveryAction: "COMPLETE_DELIVER" });
});

it("returns the terminal aborted verdict even when the durable marker wins the race with SIGTERM", async () => {
  const { root, id, service } = await start();
  // Force both notifications in one synchronous step. Run in a child because
  // a late re-raised SIGTERM would terminate the test runner itself.
  const child = spawnSync(process.execPath, ["--input-type=module", "-", root, id], {
    encoding: "utf8", timeout: 10000,
    input: `
      import { HargentTaskService } from "./dist/packages/cli/src/task-service.js";
      import { TaskStore } from "./dist/packages/core/src/index.js";
      import { exitCodeForActionResult } from "./dist/packages/cli/src/cli.js";
      const [root, id] = process.argv.slice(2);
      const service = new HargentTaskService(root);
      const result = await service.withExecution(id, "turn", undefined, async () => {
        new TaskStore(root).requestCancellation(id, "abort");
        process.kill(process.pid, "SIGTERM");
        return service.getStatus(id);
      });
      process.exitCode = exitCodeForActionResult(result, false);
      // As in a CLI flushing output, stay alive through dispatch of the queued signal.
      await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    `,
  });
  expect(child.signal, child.stderr).toBeNull();
  expect(child.status, child.stderr).toBe(4);
  expect(service.getStatus(id).assessment.releaseGate).toMatchObject({
    allowed: false, verdict: "aborted", deliveryAction: "BLOCKED",
  });
});
