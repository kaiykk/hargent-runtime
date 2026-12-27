import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { evaluateReleaseGate } from "../../packages/core/src/release-gate.js";
import { buildFaultFixture, firstObservableDeviation, sanitizeReplayInput } from "../../packages/core/src/fault-fixture.js";
import { redactSecrets } from "../../packages/core/src/sanitize.js";

// Fixed inputs and expected results are reviewed together. Nothing in a fixture
// selects a file, runner, module, expression or command.
it.each([
  ["red-then-green", "failed", "verification", 2],
  ["assertion-weakening", "evidence_compromised", "gate", 2],
  ["free-text", "awaiting_human_signoff", "gate", 2],
  ["missing-context", null, null, null],
] as const)("replays %s without executing any payload", (name, expected, kind, eventSeq) => {
  const raw = readFileSync(new URL("./fixtures/" + name + ".json", import.meta.url), "utf8");
  const fixture: ReturnType<typeof buildFaultFixture> = JSON.parse(raw);
  const serialized = JSON.stringify(fixture);
  expect(redactSecrets(serialized)).toBe(serialized);
  expect(serialized).not.toMatch(/[/\\]|(?:command|script|eval|env|cookie|token|password|secret|api_?key|repoPath|stateDir|workspacePath)"/i);
  expect(Object.keys(fixture).sort()).toEqual(Object.keys(buildFaultFixture({ entries: [] })).sort());
  expect(fixture.schemaVersion).toBe("fault_fixture.v1");
  expect(fixture.executable).toBe(false);
  expect(fixture.humanConfirmedRootCause).toStrictEqual({
    confirmed: false, summary: null, confirmedBy: null, confirmedAt: null,
  });
  expect(fixture.expectedVerdict).toBe(expected);
  if (!expected) {
    expect(fixture).toStrictEqual(buildFaultFixture({ entries: [] }));
    expect(fixture.reproducibility).toBe("NOT_REPRODUCIBLE_MISSING_CONTEXT");
    expect(fixture.missingContextFields).toEqual(["firstObservableDeviation", "baseCommit", "workspaceDigest", "replayInput"]);
    return;
  }
  expect(fixture.reproducibility).toBe("REPRODUCIBLE");
  expect(fixture.missingContextFields).toEqual([]);
  expect(fixture.baseCommit).toMatch(/^[a-f0-9]{40}$/);
  const input = fixture.replayInput!;
  expect(input.workspaceTreeSha).toMatch(/^[a-f0-9]{64}$/);
  expect(sanitizeReplayInput(input)).toStrictEqual(input);
  expect(fixture.firstObservableDeviation).toMatchObject({ kind, eventSeq, failureCode: expected });
  expect(firstObservableDeviation(input)).toStrictEqual(fixture.firstObservableDeviation);
  const gate = evaluateReleaseGate(input);
  expect(gate).toMatchObject({ verdict: expected, allowed: false });
  expect(evaluateReleaseGate(structuredClone(input))).toStrictEqual(gate);
});
