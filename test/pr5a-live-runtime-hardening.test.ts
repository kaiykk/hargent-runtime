import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  analyzeVerificationOutput, buildStableSystemPrompt, projectTaskState, readLogPrefix, TaskStore,
} from "../packages/core/src/index.js";
import * as sandbox from "../packages/cli/src/docker-sandbox.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { computeCodeTreeDigest, computeWorkspaceDigest } from "../packages/cli/src/workspace-manager.js";
import { createNonExecutingDockerDouble, runBuiltCli, suiteManifest } from "./cli-offline-fixture.js";

const cleanup: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); while (cleanup.length) cleanup.pop()!(); });
const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
const file = "app.js";
const read = { name: "read", args: { path: file } };
const edit = { name: "edit", args: { path: file, edits: [{ oldText: "original", newText: "updated" }] } };
const bash = (command: string, timeout?: number) => ({ name: "bash", args: { command, timeout } });
const secret = "local-literal-489723";
const fakeKey = "sk-faketest123456";
type Call = { name: string; args: object };

async function fixture(...calls: Call[][]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "livefix-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, file), "original");
  fs.writeFileSync(path.join(repo, "suite.test.js"),
    // Generate the dummy secret only in test output. Checkpoint rejects credentials in source files.
    `require("node:test")("ok", () => console.log("x".repeat(4000), "sk-" + "faketest123456"));`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const bodies: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    const tools = calls.shift()?.map(({ name, args }, index) => ({
      index, id: "tool_" + bodies.length + "_" + index, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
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
  if (!address || typeof address === "string") throw new Error("No mock server.");
  const store = new TaskStore(root);
  const env = { HARGENT_UPSTREAM_URL: "http://127.0.0.1:" + address.port, HARGENT_API_KEY: secret,
    HARGENT_ALLOW_LOCAL_UPSTREAM: "1" };
  const start = ["start", "--repo", repo, "--task", "Update app", "--image", image];
  const run = async (args: string[], code = 0, overrides = {}) => {
    const result = await runBuiltCli([...args, "--state-dir", root, "--json"], { ...env, ...overrides });
    expect(result.code, result.stderr + result.stdout.slice(-500)).toBe(code);
    return JSON.parse(result.stdout);
  };
  const log = (id: string) => readLogPrefix(store.getLogPath(id)).entries;
  const service = new HargentTaskService(root);
  const launch = () => service.startTask({ repoPath: repo, taskPrompt: "Update app", dockerImage: image,
    apiKey: secret, upstreamUrl: env.HARGENT_UPSTREAM_URL, allowLocalUpstream: true });
  return { root, store, bodies, start, run, log, launch };
}

it("commits timeout, explicit 124, signal and ordinary failure on disposed copies and continues to edit", async () => {
  const f = await fixture([bash("echo discarded > app.js; sleep 5", 1)], [bash("exit 124")],
    [bash("kill -9 $$")], [bash(`echo ${secret} ${fakeKey}; exit 7`)], [read], [edit]);
  const { task } = await f.run(f.start);
  const id = task.taskId;
  expect(task.turns[0]).toMatchObject({ stopReason: "completed", toolErrors: 4 });
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
  const entries = f.log(id);
  const ends = f.store.project(id).events.filter(e => e.type === "tool_end" && e.details.tool === "bash");
  const commits = entries.filter(e => e.type === "ACTION_COMMITTED");
  expect(commits).toHaveLength(5);
  expect(ends).toHaveLength(4);
  for (const [i, exitCode] of [124, 124, 137, 7].entries()) {
    const commit = commits[i]!;
    const intent = entries.find(e => e.type === "ACTION_INTENT" && e.actionSeq === commit.actionSeq);
    expect(intent).toMatchObject({ preWorkspaceDigest: commit.postWorkspaceDigest });
    const result = fs.readFileSync(path.join(f.store.getTaskDir(id), commit.resultRef), "utf8");
    const fields = { exitCode, errorCode: expect.any(String), errorMessage: expect.any(String),
      timedOut: i === 0, containerStopConfirmed: true, isolatedCopy: true, workspace_digest: expect.any(String) };
    expect(JSON.parse(result)).toMatchObject({ isError: true, details: fields });
    expect(ends[i]!.details).toMatchObject({ ...fields, isError: true });
    expect(result).not.toContain(secret);
    expect(result).not.toContain(fakeKey);
  }
  expect(JSON.stringify(entries)).not.toContain(secret);
  expect(JSON.stringify(entries)).not.toContain(fakeKey);
  expect(ends[3]!.details.errorMessage).toContain("[REDACTED]");
  expect(f.bodies[1]).toContain("124");
  expect(f.store.project(id).pendingIntent).toBeUndefined();
  for (const stop of entries.filter(e => e.type === "CONTAINER_STOPPED")) {
    expect(spawnSync("docker", ["inspect", stop.containerId], { encoding: "utf8" }).stderr).toMatch(/no such object/i);
  }
});

it("retains edits through SIGTERM and exports only a draft without accepting the pending bash", async () => {
  const f = await fixture([read, edit], [bash("touch ready; sleep 30")]);
  const child = f.run(f.start, 2);
  let id = "";
  await vi.waitFor(() => {
    id = fs.readdirSync(path.join(f.root, "tasks"))[0]!;
    const copies = path.join(f.store.getTaskDir(id), "shell-copies");
    expect(fs.readdirSync(copies).some(dir => fs.existsSync(path.join(copies, dir, "workspace", "ready")))).toBe(true);
  }, { timeout: 30000 });
  process.kill(f.store.project(id).task.activePid!, "SIGTERM");
  const { task, assessment } = await child;
  expect(task.status).toBe("awaiting_recovery_decision");
  expect(assessment.reasons.join(" ")).toContain("--accept-current");
  const out = path.join(f.root, "pending.patch");
  const args = ["export-patch", id, "--out", out];
  expect((await runBuiltCli([...args, "--state-dir", f.root])).code).toBe(2);
  const digest = () => computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit);
  const before = digest();
  expect(await f.run([...args, "--allow-unready"])).toMatchObject({
    deliveryStatus: "DRAFT_UNVERIFIED", changedFiles: [file], task: { status: "awaiting_recovery_decision" },
  });
  expect(fs.readFileSync(out, "utf8")).toContain("+updated");
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
  expect(digest()).toBe(before);
  expect(f.log(id).filter(e => e.type === "ACTION_COMMITTED")).toHaveLength(1);
  const state = f.store.project(id);
  expect(state.pendingIntent?.toolName).toBe("bash");
  expect(state.awaitingRecoveryDecision).toBe(true);
  expect(state.events.find(e => e.type === "tool_end" && e.details.tool === "bash")?.details)
    .toMatchObject({ aborted: true, unconfirmedReason: expect.any(String), isError: true });
  expect(f.log(id)).toContainEqual(expect.objectContaining({ type: "DECISION_RECORDED", chosenAction: "SUSPEND_FOR_RECOVERY" }));
  expect(f.log(id)).toContainEqual(expect.objectContaining({ type: "RECOVERY_REQUIRED", unconfirmedReason: expect.any(String) }));
});

it("nudges after four bash-only turns and recovers from READ_REQUIRED after eleven", async () => {
  const f = await fixture(...Array.from({ length: 11 }, (_, i) => [bash("cat app.js; echo " + i)]), [edit], [read], [edit]);
  const { task } = await f.run([...f.start, "--policy", "adaptive"]);
  expect(f.bodies[3]).not.toContain("candidate source files");
  expect(f.bodies[4]).toContain("candidate source files");
  expect(f.bodies[12]).toContain("Call the dedicated read tool on the target file first");
  const decisions = f.log(task.taskId).filter(e => e.type === "DECISION_RECORDED");
  expect(decisions[11]).toMatchObject({ route: "R5", chosenAction: "EXPLORE_TARGETED",
    stateVector: { locatedTargetFiles: 0, noGainWindow: 1 } });
  expect(decisions[11]!.legalActions).not.toContain("ESCALATE_HUMAN");
  expect(decisions[12]).toMatchObject({ chosenAction: "PATCH_IMPLEMENT", stateVector: { hasValidWriteGrant: true } });
  expect(task.turns[0]).toMatchObject({ stopReason: "completed", toolErrors: 1 });
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
});

it("escalates on three failed edit turns with no gain", async () => {
  const f = await fixture([edit], [edit], [edit]);
  const { task } = await f.run([...f.start, "--policy", "adaptive"], 3);
  expect(task.turns[0].stopReason).toBe("paused_escalation");
  expect(f.log(task.taskId).filter(e => e.type === "DECISION_RECORDED").at(-1))
    .toMatchObject({ route: "R5", chosenAction: "ESCALATE_HUMAN", stateVector: { noGainWindow: 3 } });
});

it("documents disposable bash, dedicated read authorization and protected tests", () => {
  const prompt = buildStableSystemPrompt("/workspace");
  expect(prompt).toContain("--network=none");
  expect(prompt).toMatch(/dedicated read tool.*edit.*write/i);
  expect(prompt).toMatch(/existing test files are protected by default/i);
});

it("projects the host R2 summary and code tree deterministically through a checkpoint", async () => {
  const f = await fixture([read, edit]);
  const { task } = await f.run([...f.start, "--manifest", suiteManifest(f.root, "node --test suite.test.js")]);
  const id = task.taskId;
  const entries = f.log(id);
  expect(entries).toContainEqual(expect.objectContaining({ type: "DECISION_RECORDED", route: "R2",
    actualExecutedAction: "RUN_REQUIRED_VERIFY" }));
  const events = fs.readFileSync(f.store.getEventsFilePath(id), "utf8");
  const projected = projectTaskState(entries).events;
  expect(events).toEqual(projected.map(e => JSON.stringify(e) + "\n").join(""));
  const hosts = projected.filter(e => e.type === "host_verification_recorded");
  expect(hosts).toHaveLength(1);
  expect(hosts[0]).toMatchObject({ turn: 1, details: {
    targetId: "suite", targetSource: "trusted_manifest", command: "node --test suite.test.js",
    codeTreeDigest: computeCodeTreeDigest(task.workspacePath),
    workspaceDigest: computeWorkspaceDigest(task.workspacePath, task.workspaceBaseCommit),
    requirementsDigest: task.verifications[0].requirementsDigest, exitCode: 0, outcome: "passed", passedTests: 1,
    failedTests: 0, verificationKind: "test_suite", zeroTestsDetected: false, timedOut: false,
  } });
  expect(hosts[0]!.details.outputSnippet).toContain("[REDACTED]");
  expect(hosts[0]!.details.outputSnippet).toMatch(/pass 1/);
  expect(events).not.toContain(fakeKey);
  const bundle = path.join(f.root, "bundle");
  await f.run(["checkpoint", "export", id, "--out", bundle]);
  await f.run(["checkpoint", "restore", "--from", bundle, "--task-id", "copy"]);
  expect(fs.readFileSync(f.store.getEventsFilePath("copy"), "utf8")).toBe(events);
});

// Interpose only at the Pi operations boundary. The real queue, Docker lifecycle, WAL,
// AgentSession and host decision code still run. No target command is ever run on the host.
it.each(["missing status", "stream error", "Pi timeout"])("continues after a disposed copy with %s", async mode => {
  const f = await fixture([bash("echo copied")], [read, edit]);
  const start = sandbox.startSandboxContainer;
  vi.spyOn(sandbox, "startSandboxContainer").mockImplementation(options => {
    const running = start(options);
    const exec = running.bash.exec;
    running.bash.exec = async (...args) => {
      if (mode === "stream error") args[2].onData = () => { throw new Error("buffer failed " + secret); };
      await exec(...args);
      if (mode === "missing status") return { exitCode: null };
      throw new Error("timeout:1");
    };
    return running;
  });
  const { task } = await f.launch();
  expect(task.turns[0]).toMatchObject({ stopReason: "completed", toolErrors: 1 });
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
  const entries = f.log(task.taskId);
  const commits = entries.filter(e => e.type === "ACTION_COMMITTED");
  expect(commits).toHaveLength(2);
  const fields = { isolatedCopy: true, containerStopConfirmed: true, errorCode: expect.any(String),
    errorMessage: expect.stringContaining(mode === "missing status" ? "without an exit code" :
      mode === "stream error" ? "buffer failed [REDACTED]" : "timed out after 1 seconds"),
    timedOut: mode === "Pi timeout", exitCode: mode === "Pi timeout" ? 124 : 1 };
  expect(commits[0]!.diagnostics).toMatchObject(fields);
  expect(f.store.project(task.taskId).events.find(e => e.type === "tool_end")?.details).toMatchObject(fields);
  const cached = fs.readFileSync(path.join(f.store.getTaskDir(task.taskId), commits[0]!.resultRef), "utf8");
  expect(JSON.parse(cached)).toMatchObject({ isError: true, details: fields });
  expect(cached + JSON.stringify(entries)).not.toContain(secret);
});

it.each(["running", "disconnect", "daemon offline"])("refuses to commit when inspect reports %s on disposable teardown", async mode => {
  const f = await fixture([bash("true")]);
  const docker = createNonExecutingDockerDouble(f.root);
  const bin = path.join(docker.binDir, "docker");
  const original = fs.readFileSync(bin, "utf8");
  fs.writeFileSync(bin, original.replace('if (cmd === "start" || cmd === "kill")', `
    if (("${mode}" === "daemon offline" || args.at(-1).includes("-bash-")) && (cmd === "kill" || cmd === "inspect")) {
      if (cmd === "inspect" && "${mode}" === "running") { process.stdout.write("true"); process.exit(0); }
      process.stderr.write("daemon disconnected"); process.exit(1);
    }
    if (cmd === "start" || cmd === "kill")`));
  const env = docker.envWithFakeDocker();
  const { task, assessment } = await f.run(f.start, 2, env);
  const id = task.taskId;
  expect(task.status).toBe("awaiting_recovery_decision");
  expect(assessment.reasons.join(" ")).toContain("--accept-current");
  expect(f.bodies).toHaveLength(1);
  const state = f.store.project(id);
  expect(state.activeContainers.size).toBe(mode === "daemon offline" ? 2 : 1);
  expect(state.pendingIntent?.toolName).toBe("bash");
  expect(state.committedByActionKey.size).toBe(0);
  const details = { unconfirmedReason: "CONTAINER_STOP_UNCONFIRMED", containerStopConfirmed: false,
    errorMessage: expect.stringContaining("Cannot prove container") };
  expect(f.log(id)).toContainEqual(expect.objectContaining({ type: "RECOVERY_REQUIRED", ...details }));
  expect(state.events.find(e => e.type === "tool_end")?.details).toMatchObject(details);
  fs.writeFileSync(bin, original);
  await f.run(["recover", id, "--accept-current"], 0, env);
  expect(f.store.project(id).activeContainers.size).toBe(0);
});

it.each(["unisolated", "drift", "aborted"])("fails closed on %s even when Pi returns a status", async mode => {
  const f = await fixture([bash("true")]);
  const start = sandbox.startSandboxContainer;
  vi.spyOn(sandbox, "startSandboxContainer").mockImplementation(options => {
    const running = start(options);
    const exec = running.bash.exec;
    running.bash.exec = async (...args) => {
      if (mode === "unisolated") return { exitCode: 124 };
      if (mode === "aborted") args[2].signal = AbortSignal.abort();
      const result = await exec(...args);
      if (mode === "drift") fs.writeFileSync(path.join(options.workspacePath, file), "concurrent");
      return result;
    };
    return running;
  });
  const { task } = await f.launch();
  const state = f.store.project(task.taskId);
  expect(task.status).toBe("awaiting_recovery_decision");
  expect(state.pendingIntent?.toolName).toBe("bash");
  expect(state.committedByActionKey.size).toBe(0);
  expect(state.events.find(e => e.type === "tool_end")?.details).toMatchObject({
    isError: true, unconfirmedReason: mode === "drift" ? "WORKSPACE_CHANGED" :
      mode === "aborted" ? "ACTION_ABORTED" : "ISOLATION_UNCONFIRMED",
  });
});

it("distinguishes stale read steering from hard write denial", async () => {
  const stale = { ...edit, args: { ...edit.args, expectedPreReadSha256: "0".repeat(64) } };
  const f = await fixture([read], [stale], [read], [edit]);
  const { task } = await f.run([...f.start, "--policy", "adaptive"]);
  expect(f.bodies[2]).toContain("Call the dedicated read tool on the target file first");
  expect(f.store.project(task.taskId).events.filter(e => e.type === "tool_end")[1]!.details)
    .toMatchObject({ errorCode: "STALE_READ" });
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
});

it.each([
  ["pytest", "=== 2 passed in 0.12s ==="],
  ["python -m unittest", "Ran 2 tests in 1.2s\n\nOK"],
  ["python runtests.py", "Ran 3 tests in 0.2s\nOK (skipped=1)"],
  ["vitest run", "Tests  2 passed (2)"],
  ["node --test", "# tests 2\n# pass 2\n# fail 0"],
  ["go test ./...", "ok  example.org/unit  0.305s"],
])("preserves the redacted %s summary at the tail", (cmd, summary) => {
  const output = "noise\n".repeat(400) + secret + " " + fakeKey + "\n" + summary;
  const { outputSnippet } = analyzeVerificationOutput(cmd!, 0, false, output, [secret]);
  expect(outputSnippet).toContain(summary);
  expect(outputSnippet).toContain("[REDACTED]");
  expect(outputSnippet).not.toContain(secret);
  expect(outputSnippet).not.toContain(fakeKey);
});

it("commits a pre-launch sandbox refusal with no copy and no recovery", async () => {
  const f = await fixture([bash("curl https://example.invalid")]);
  const { task } = await f.run(f.start);
  const entries = f.log(task.taskId);
  expect(entries.filter(e => e.type === "CONTAINER_STARTED")).toHaveLength(1); // reader only
  expect(entries.find(e => e.type === "ACTION_COMMITTED")?.diagnostics).toMatchObject({
    isError: true, exitCode: 126, isolatedCopy: true, containerStopConfirmed: true,
  });
  expect(task.turns[0].stopReason).toBe("completed");
});

it.each(["interrupted", "mismatch"])("fingerprints the verification snapshot on %s", async mode => {
  const f = await fixture();
  const repo = path.join(f.root, "repo");
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const controller = new AbortController();
  const record = await sandbox.runVerificationInSandbox({
    taskId: "snapshot", snapshotRoot: path.join(f.root, "copies"), workspacePath: repo, workspaceBaseCommit: base,
    workspaceDigest: mode === "mismatch" ? "different" : computeWorkspaceDigest(repo, base),
    requirementsDigest: "req", image, command: "true", verificationId: "v1",
    signal: controller.signal, beforeCommand: () => controller.abort(),
  });
  expect(record.codeTreeDigest).toBe(computeCodeTreeDigest(repo));
  expect(record.outcome).toBe(mode === "mismatch" ? "error" : "interrupted");
});

// The link is dangling in the container but points to a real host directory
// outside shell-copies. A permissions walk must never change that directory.
it.each([0, 7])("P0-2 removes locked copies and exports after bash exit %i without following links", async exitCode => {
  const command = bash("");
  const f = await fixture([command], [read, edit]);
  const external = path.join(f.root, "outside");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "keep"), "outside");
  fs.chmodSync(external, 0o444);
  command.args.command = [
    "set -e", "mkdir -p locked/inner/closed", "echo test > locked/inner/closed/item",
    `ln -s '${external}' locked/outside`, "chmod 0000 locked/inner/closed",
    "chmod 0555 locked/inner locked", `exit ${exitCode}`,
  ].join("; ");
  const { task } = await f.run(f.start);
  const id = task.taskId;
  const copies = path.join(f.store.getTaskDir(id), "shell-copies");
  const leftovers = fs.readdirSync(copies);
  // Test teardown must also work on the unfixed build, without using production cleanup.
  cleanup.push(() => {
    fs.chmodSync(external, 0o700);
    for (const name of [...leftovers, "orphan"]) {
      const locked = path.join(copies, name, "workspace/locked");
      for (const dir of [locked, path.join(locked, "inner"), path.join(locked, "inner/closed")])
        if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(dir, 0o700);
    }
  });
  const exportDraft = async (name: string) => {
    const out = path.join(f.root, name);
    const result = await runBuiltCli(["export-patch", id, "--allow-unready", "--out", out, "--state-dir", f.root, "--json"]);
    expect.soft(result.code, result.stderr).toBe(0);
    if (result.code === 0) {
      expect(JSON.parse(result.stdout).deliveryStatus).toBe("DRAFT_UNVERIFIED");
      expect(fs.readFileSync(out, "utf8")).toContain("+updated");
    }
  };
  const entries = f.log(id);
  expect(entries.filter(e => e.type === "ACTION_COMMITTED")).toHaveLength(2);
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("updated");
  expect.soft(leftovers).toEqual([]);
  await exportDraft("initial.patch");
  expect.soft(fs.lstatSync(external).mode & 0o777).toBe(0o444);
  expect(f.store.project(id).events.find(e => e.type === "tool_end")?.details).toMatchObject({
    exitCode, isError: exitCode !== 0, containerStopConfirmed: true, snapshotCleaned: true,
  });

  // Simulate a prior owner dying after stop but before cleanup. Exercise the second caller.
  const orphan = path.join(copies, "orphan/workspace/locked");
  fs.mkdirSync(orphan, { recursive: true });
  fs.symlinkSync(external, path.join(orphan, "outside"));
  fs.writeFileSync(path.join(orphan, "keep"), "stale");
  fs.chmodSync(orphan, 0o000);
  await exportDraft("takeover.patch");
  expect(fs.existsSync(orphan)).toBe(false);
  expect(fs.lstatSync(external).mode & 0o777).toBe(0o444);
  fs.chmodSync(external, 0o700);
  expect(fs.readFileSync(path.join(external, "keep"), "utf8")).toBe("outside");
});

it.each([
  { command: bash("exit 0"), exitCode: 0 },
  { command: bash("exit 7"), exitCode: 7 },
  { command: bash("sleep 5", 1), exitCode: 124 },
  { command: bash("exit 0"), exitCode: 0, silent: true },
])("P0-2 suspends and blocks queued writes on failed cleanup $exitCode (silent=$silent)", async ({ command, exitCode, silent }) => {
  const f = await fixture([command, read, edit]);
  const remove = fs.rmSync;
  let attempts = 0;
  const fault = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
    if (typeof target === "string" && path.basename(path.dirname(target)) === "shell-copies" &&
        path.basename(target).startsWith("hargent-bash-snap-")) {
      attempts++;
      if (silent) return;
      throw Object.assign(new Error("EPERM: cleanup refused " + secret + " " + fakeKey), { code: "EPERM" });
    }
    remove(target, options);
  });
  const { task } = await f.launch();
  fault.mockRestore();
  const id = task.taskId;
  const state = f.store.project(id);
  expect({ status: task.status, commits: state.committedByActionKey.size, attempts }).toEqual({
    status: "awaiting_recovery_decision", commits: 0, attempts: 2,
  });
  expect(state.pendingIntent?.toolName).toBe("bash");
  expect(state.activeContainers.size).toBe(0);
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("original");
  expect(f.bodies).toHaveLength(1);
  const entries = f.log(id);
  expect(entries.filter(e => e.type === "ACTION_INTENT")).toHaveLength(1);
  const details = { isError: true, errorCode: "CLEANUP_FAILED", unconfirmedReason: "CLEANUP_FAILED",
    containerStopConfirmed: true, snapshotCleaned: false, exitCode,
    errorMessage: expect.stringContaining(silent ? "still exists" : "EPERM: cleanup refused [REDACTED]") };
  expect(entries).toContainEqual(expect.objectContaining({ type: "RECOVERY_REQUIRED", ...details }));
  expect(state.events.find(e => e.type === "tool_end" && e.details.tool === "bash")?.details).toMatchObject(details);
  expect(JSON.stringify(entries)).not.toContain(secret);
  expect(JSON.stringify(entries)).not.toContain(fakeKey);
  expect(fs.readdirSync(path.join(f.store.getTaskDir(id), "shell-copies"))).toHaveLength(1);
  await f.run(["recover", id, "--accept-current"]);
  expect(f.store.project(id).pendingIntent).toBeUndefined();
  expect(fs.readFileSync(path.join(task.workspacePath, file), "utf8")).toBe("original");
});
