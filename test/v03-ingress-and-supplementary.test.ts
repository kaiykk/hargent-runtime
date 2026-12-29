import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CliRestrictedGateway } from "../packages/cli/src/restricted-gateway.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { ToolOutputGate, rawVerdict, readUnits } from "../packages/cli/src/tool-output-gate.js";
import { suppressRetry } from "../packages/cli/src/agent-driver.js";
import { selectSibling, supplementaryOutcome } from "../packages/cli/src/host-sibling-verify.js";
import { buildReleaseGateInput, computeRequirementsDigest, evaluateReleaseGate, validateTrustedManifest,
  type TaskRecord, type TrustedAcceptanceTarget, type VerificationRecord } from "../packages/core/src/index.js";
import { execFileSync } from "node:child_process";

function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ingress-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const tree = "a".repeat(64);
const success = Buffer.from("noise\n".repeat(11500) + "\nTAP version 13\n# tests 3\n# pass 3\n# fail 0\n");
it("limits a whole mixed UTF-8 batch and never changes earlier messages", () => {
  const root = temp();
  const gate = new ToolOutputGate(root);
  const inputs = [success, ...Array.from({ length: 4 }, (_, i) => Buffer.from(i + "中".repeat(2730))),
    Buffer.from("🙂\n".repeat(5000)), Buffer.from("x".repeat(12000)), Buffer.from("e".repeat(15000))];
  const history = Object.freeze([{ text: "prefix" }]);
  gate.beginBatch(inputs.length);
  const visible = inputs.map((raw, i) => {
    const tool = ["bash", "bash", "bash", "bash", "bash", "read", "write", "edit"][i]!;
    const { shown } = gate.project({ raw, tree, callId: "call" + i, tool, error: i === 7, streamComplete: true });
    expect(shown).not.toContain("�");
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(tool === "read" ? 16384 : tool === "bash" ? 8192 : 4096);
    expect(shown).toContain("[SP_REF:call" + i);
    expect(Number(shown.match(/shown=(\d+)/)?.[1])).toBe(Buffer.byteLength(shown));
    return Buffer.byteLength(shown);
  });
  const total = visible.reduce((a, b) => a + b) + Buffer.byteLength(gate.steering("注意".repeat(10000)));
  expect(total).toBeLessThanOrEqual(24576);
  expect(total / inputs.reduce((a, b) => a + b.length, 0)).toBeLessThanOrEqual(.25);
  expect(history).toEqual([{ text: "prefix" }]);
  expect(fs.statSync(path.join(root, "tool-outputs/call0.txt")).mode & 0o777).toBe(0o600);
  expect(readUnits("file", 100, "one\ntwo\n")).toEqual(["file:0", "file:1"]);
});

it("resolves redacted slices by task registration only and charges the same batch budget", async () => {
  const root = temp(), gate = new ToolOutputGate(root, ["local-secret"]);
  gate.beginBatch(2);
  const first = gate.project({ raw: Buffer.from("first\nlocal-secret\n" + "中".repeat(30000)), tree,
    callId: "../unsafe", tool: "bash", streamComplete: true });
  expect(first.shown).not.toContain(root);
  const callId = first.telemetry.spoolId;
  expect(callId).toMatch(/^step_/);
  const slice = await gate.tool().execute("slice", { callId, startLine: 2, maxLines: 20 }, undefined, undefined, {} as never);
  expect(slice.content[0]).toMatchObject({ text: expect.stringMatching(/^\[REDACTED\]/) });
  expect(Buffer.byteLength(gate.slice(callId, 2, 20))).toBeLessThanOrEqual(8192);
  const other = new ToolOutputGate(temp());
  expect(() => other.slice(callId, 1, 1)).toThrow();
  for (const bad of ["../" + callId, "/tmp/a", "missing", "a.b"]) expect(() => gate.slice(bad, 1, 1)).toThrow();
  expect(() => gate.slice(callId, 0, 1)).toThrow();
  const projected = gate.project({ tool: "read_spool_slice", raw: Buffer.from(gate.slice(callId, 2, 20)),
    tree, callId: "slice", streamComplete: true });
  expect(first.telemetry.modelOutputBytes + projected.telemetry.modelOutputBytes).toBeLessThanOrEqual(24576);
});

it("retains two independent full verdicts, diagnoses the truncated middle and fails closed on partial output", () => {
  const gate = new ToolOutputGate(temp());
  gate.beginBatch(4);
  const check = (id: string, raw: Buffer, streamComplete = true) => {
    const verdict = rawVerdict("node --test", raw, 0, streamComplete, false);
    expect(Object.isFrozen(verdict)).toBe(true);
    return gate.project({ callId: id, tool: "bash", raw, verdict, streamComplete, tree }).shown;
  };
  expect(check("a", success)).toContain("SP_REF:a");
  expect(check("b", success)).toContain("DUPLICATE_OF:a");
  for (const id of ["a", "b"]) expect(gate.verdict(id)).toMatchObject({ passed: true, passedTests: 3, failedTests: 0 });
  const bad = Buffer.concat([success, Buffer.from("\nAssertionError: middle failure\n"), success]);
  expect(check("c", bad)).toContain("AssertionError: middle failure");
  expect(gate.verdict("c")?.passed).toBe(false);
  check("d", success, false);
  expect(gate.verdict("d")).toMatchObject({ passed: false, evidenceEligible: false });
});

const target: TrustedAcceptanceTarget = { targetId: "unit", source: "trusted_manifest", clauseId: "R1",
  expectedOutcome: "pass", kind: "behavioral_test", command: "node --test required.test.js" };
const sibling = { ...target, targetId: "optional", command: "node --test app.test.js" };
function task() {
  return { trustedManifest: validateTrustedManifest({ schemaVersion: 1, targets: [target], optionalTargets: [sibling] }),
    taskId: "t", requirements: [], status: "awaiting_input", turns: [{ stopReason: "completed" }],
    verifications: [], protocolViolationsTotal: 0 } as unknown as TaskRecord;
}
it("permits only a linked trusted sibling, excluding required, untracked and unsupported commands", () => {
  const t = task();
  expect(selectSibling(t, ["app.js"], []).target).toEqual(sibling);
  expect(selectSibling(t, ["other.js"], []).skip).toBe("SKIPPED_NO_CANDIDATE");
  t.trustedManifest = { schemaVersion: 1, targets: [target], optionalTargets: [{ ...sibling, command: "go test ./app" }] };
  expect(selectSibling(t, ["app.js"], []).skip).toBe("SKIPPED_UNSUPPORTED_RUNNER");
  t.trustedManifest = { schemaVersion: 1, targets: [target], optionalTargets: [{ ...target, targetId: "copy" }] };
  expect(selectSibling(t, ["required.js"], []).skip).toBe("SKIPPED_NO_CANDIDATE");
  t.workspacePath = temp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: t.workspacePath });
  git("init", "-q");
  fs.mkdirSync(path.join(t.workspacePath, "test"));
  for (const f of ["app", "other"]) fs.writeFileSync(path.join(t.workspacePath, "test", f + ".test.js"), "");
  git("add", "test/app.test.js");
  t.trustedManifest = validateTrustedManifest({ schemaVersion: 1, targets: [target],
    authorizedPublicTestRoot: "test", authorizedRunnerTemplate: "node --test {selector}" });
  expect(selectSibling(t, ["app.js"], []).target?.testSelector).toBe("test/app.test.js");
  expect(selectSibling(t, ["other.js"], []).target).toBeUndefined();
  expect(() => validateTrustedManifest({ ...t.trustedManifest, authorizedPublicTestRoot: "../test" })).toThrow();
});
it("requires confirmed cleanup, complete output and a real test pass, preserving separate digest domains", () => {
  const v = { workspaceDigest: tree, postWorkspaceDigest: tree, codeTreeDigest: "code", postCodeTreeDigest: "code",
    containerStopConfirmed: true, snapshotCleaned: true, outcome: "passed", streamComplete: true,
    passedTests: 2, failedTests: 0, exitCode: 0 } as VerificationRecord;
  expect(supplementaryOutcome(v)).toBe("PASSED");
  expect(supplementaryOutcome({ ...v, failedTests: 1 })).toBe("FAILED_ASSERTION");
  for (const change of [{ snapshotCleaned: false }, { containerStopConfirmed: false }, { postCodeTreeDigest: "other" },
    { postWorkspaceDigest: "other" }, { streamComplete: false }])
    expect(supplementaryOutcome({ ...v, ...change })).toBe("RECOVERY_REQUIRED");
  expect(supplementaryOutcome({ ...v, timedOut: true, streamComplete: false })).toBe("INCONCLUSIVE_TIMEOUT");
  expect(supplementaryOutcome({ ...v, passedTests: 0 })).toBe("INCONCLUSIVE_ZERO_TESTS");
});

it("carries the same veto across trees until both required and the original sibling re-pass", () => {
  const t = task();
  const check = (workspaceDigest: string, supplemental: boolean, failed = false) => {
    t.verifications.push({ workspaceDigest, requirementsDigest: computeRequirementsDigest([]), specVersion: 1,
      targetSource: supplemental ? "host_supplementary" : target.source, targetId: supplemental ? "optional" : "unit",
      command: supplemental ? sibling.command : target.command, streamComplete: true,
      targetKind: "behavioral_test", passedTests: 1, failedTests: failed ? 1 : 0, exitCode: 0,
      outcome: failed ? "failed" : "passed", checkOutcome: failed ? "FAILED_ASSERTION" : "PASSED" } as VerificationRecord);
  };
  const allowed = (tree: string) => evaluateReleaseGate(buildReleaseGateInput(t, tree, true, "")).allowed;
  check("a", false);
  check("a", true, true);
  expect(allowed("a")).toBe(false);
  check("a", true);
  expect(allowed("a")).toBe(false);
  check("b", false);
  expect(allowed("b")).toBe(false);
  check("b", true);
  expect(allowed("b")).toBe(true);
});
it("blocks pending responses while allowing an unrelated transient failure", () => {
  expect(suppressRetry({ status: 429, message: "PENDING_RECONCILIATION_BLOCKS_SPEND" })).toBe(true);
  expect(suppressRetry({ status: 502, message: "UPSTREAM_ERROR" })).toBe(true);
  expect(suppressRetry({ status: 500, message: "temporary" })).toBe(false);
});

it("deduplicates identical subranges without suppressing unread suffixes or a new tree", () => {
  const gate = new ToolOutputGate(temp());
  gate.beginBatch(4);
  const project = (callId: string, range: string, data: string, scope = tree) => gate.project({
    callId, range, raw: Buffer.from(data), tree: scope, tool: "read", streamComplete: true,
  }).shown;
  expect(project("full", "file:2", "b\nc\nd")).toBe("b\nc\nd");
  expect(project("part", "file:3", "c\nd")).toContain("DUPLICATE_OF:full");
  expect(project("suffix", "file:4", "d\ne")).toBe("d\ne");
  expect(project("edited", "file:3", "c\nd", "other")).toBe("c\nd");
});

it.each([
  ["https://provider.invalid", "production", true, false],
  ["https://external.invalid", "local_test_gateway", true, false],
  ["http://127.0.0.1:9988", "local_test_gateway", false, false],
  ["http://localhost:9988", "local_test_gateway", true, true],
  ["http://[::1]:9988", "local_test_gateway", true, true],
] as const)("sends host correlation only to opted-in loopback endpoints (%s)", async (url, upstreamMode, optIn, expected) => {
  // Only the test client contacts a socket, and only on loopback. Intercept
  // the gateway's entire outgoing transport, including opaque external URLs.
  const localFetch = globalThis.fetch;
  const outgoing = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  const gateway = new CliRestrictedGateway({ localAehGateway: optIn, upstream: {
    apiKey: "dummy", requiredEffort: "max", model: "deepseek-flash", upstreamMode,
    upstreamOpenAIBaseUrl: url, upstreamAnthropicBaseUrl: url,
  } });
  try {
    await gateway.start();
    const response = await localFetch(gateway.getOpenAIBaseUrl() + "/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + gateway.getBridgeToken(),
        "x-aeh-request-attempt-id": "client-claim", "x-aeh-internal": "private" },
      body: JSON.stringify({ model: "deepseek-flash", thinking: { type: "enabled" }, reasoning_effort: "max", messages: [],
        requestAttemptId: "client-claim", attempt_index: 7, originRequestId: "untrusted",
        metadata: { request_attempt_id: "untrusted", attemptIndex: 7, origin_request_id: "untrusted", public: true } }),
    });
    expect(await response.text()).toBe("{}");
    expect(outgoing).toHaveBeenCalledTimes(1);
    const [, init] = outgoing.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(init?.redirect).toBe("error");
    expect([...headers.keys()].filter(k => k.startsWith("x-aeh-"))).toHaveLength(expected ? 3 : 0);
    if (expected) {
      expect(headers.get("x-aeh-attempt-index")).toBe("0");
      expect(headers.get("x-aeh-origin-request-id")).toBe(headers.get("x-aeh-request-attempt-id"));
      expect(headers.get("x-aeh-request-attempt-id")).not.toBe("client-claim");
    }
    expect(JSON.parse(String(init?.body))).toEqual({ model: "deepseek-flash", thinking: { type: "enabled" },
      reasoning_effort: "max", messages: [], metadata: { public: true } });
  } finally { outgoing.mockRestore(); await gateway.stop(); }
});
