import { expect, it, vi } from "vitest";
import * as sandbox from "../packages/cli/src/docker-sandbox.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { temp } from "./v03-cli-fixture.js";

const info = ["info", "--format", "{{.ServerVersion}}"];
const inspect = ["image", "inspect", "fixture"];
const ok = { status: 0, stdout: "", stderr: "" };
const failed = { ...ok, status: 1, stderr: "not available" };
const error = (code: string) => ({ ...ok, status: null, error: Object.assign(new Error(code), { code }) });
const timeout = error("ETIMEDOUT");

function fakeClock() {
  let time = 100_000;
  const now = () => time;
  const sleeps: number[] = [];
  const sleep = (ms: number) => { sleeps.push(ms); time += ms; };
  const calls: [string[], number][] = [];
  type Run = NonNullable<sandbox.VerifyDockerEnvOptions["run"]>;
  const steps: [number, ReturnType<Run>][] = [];
  const run: Run = (args, ms) => {
    expect(ms).toBeGreaterThanOrEqual(1);
    calls.push([args, ms!]);
    const step = steps.shift();
    if (!step) throw new Error("Unexpected Docker invocation");
    const [duration, result] = step;
    expect(duration).toBeLessThanOrEqual(ms!);
    time += duration;
    return result;
  };
  return { now, sleep, run, calls, sleeps, steps };
}

it("gives inspect only the remaining 12 seconds after info retries and backoff", () => {
  const clock = fakeClock();
  clock.steps.push([20_000, timeout], [20_000, timeout], [5_000, ok], [12_000, ok]);
  sandbox.verifyDockerEnvironment(" fixture ", clock);
  expect(clock.calls).toEqual([[info, 20_000], [info, 20_000], [info, 17_000], [inspect, 12_000]]);
  expect(clock.sleeps).toEqual([1_000, 2_000]);
});

it("enforces the 30 second probe budget of a 60 second task before inspect", () => {
  const clock = fakeClock();
  const start = clock.now();
  clock.steps.push([20_000, timeout], [9_000, timeout]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, totalBudgetMs: 30_000 }))
    .toThrow(expect.objectContaining({ code: "ETIMEDOUT" }));
  expect(clock.now() - start).toBe(30_000);
  expect(clock.calls).toEqual([[info, 20_000], [info, 9_000]]);
  expect(clock.sleeps).toEqual([1_000]);
});

it.each([800, 1_000, 1_001])("skips backoff with %i ms left and at most 1 ms for the retry", left => {
  const clock = fakeClock();
  clock.steps.push([20_000, timeout]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, deadlineMs: clock.now() + 20_000 + left }))
    .toThrow(/timed out while attempting to connect to Docker daemon/);
  expect(clock.calls).toEqual([[info, 20_000]]);
  expect(clock.sleeps).toEqual([]);
});

it.each([
  ["missing CLI", error("ENOENT"), /not found in PATH/],
  ["permission denied", error("EACCES"), /EACCES/],
  ["daemon unavailable", failed, /exit=1/],
] as const)("fails fast on %s", (_, result, message) => {
  const clock = fakeClock();
  clock.steps.push([0, result]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", clock)).toThrow(message);
  expect(clock.calls).toEqual([[info, 20_000]]);
  expect(clock.sleeps).toEqual([]);
});

it("does not retry or pull a missing local image", () => {
  const clock = fakeClock();
  clock.steps.push([0, ok], [0, failed]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", clock)).toThrow(/not available locally/);
  expect(clock.calls).toEqual([[info, 20_000], [inspect, 20_000]]);
  expect(clock.sleeps).toEqual([]);
});

it("does not spawn on an expired deadline or empty image", () => {
  const clock = fakeClock();
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, deadlineMs: clock.now() }))
    .toThrow(expect.objectContaining({ code: "ETIMEDOUT" }));
  expect(() => sandbox.verifyDockerEnvironment("  ", clock)).toThrow(/missing Docker sandbox image/);
  expect(clock.calls).toEqual([]);
  expect(clock.sleeps).toEqual([]);
});

it("rechecks the absolute deadline before inspect even when info succeeded", () => {
  const clock = fakeClock();
  clock.steps.push([7, ok]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, deadlineMs: clock.now() + 7 }))
    .toThrow(/timed out while attempting to inspect image "fixture"/);
  expect(clock.calls).toEqual([[info, 7]]);
});

it("counts attempts separately for inspect and stops after three timeouts", () => {
  const clock = fakeClock();
  clock.steps.push([1, timeout], [1, ok], [1, timeout], [1, timeout], [1, timeout]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, attemptTimeoutMs: 25, retryDelayMs: 3 }))
    .toThrow(/timed out while attempting to inspect/);
  expect(clock.calls).toEqual([[info, 25], [info, 25], [inspect, 25], [inspect, 25], [inspect, 25]]);
  expect(clock.sleeps).toEqual([3, 3, 6]);
});

it("clamps attempt count and timeout to at least one", () => {
  const clock = fakeClock();
  clock.steps.push([1, timeout]);
  expect(() => sandbox.verifyDockerEnvironment("fixture", { ...clock, attemptTimeoutMs: 0, maxAttempts: 0 }))
    .toThrow(/timed out/);
  expect(clock.calls).toEqual([[info, 1]]);
  expect(clock.sleeps).toEqual([]);
});

it.each([[1, 1_000], [60, 30_000], [900, 60_000]])("limits the initial probe for a %i second task", async (wallTimeoutSec, totalBudgetMs) => {
  const root = temp();
  const service = new HargentTaskService(root);
  const stop = new Error("stop at initial probe");
  const probe = vi.spyOn(sandbox, "verifyDockerEnvironment").mockImplementation(() => { throw stop; });
  try {
    await expect(service.startTask({ taskPrompt: "Check the fixture", repoPath: root, dockerImage: "fixture",
      wallTimeoutSec, apiKey: "local-dummy", upstreamUrl: "http://127.0.0.1:1", allowLocalUpstream: true })).rejects.toBe(stop);
    expect(probe.mock.calls).toEqual([["fixture", { totalBudgetMs }]]);
  } finally { probe.mockRestore(); }
});
