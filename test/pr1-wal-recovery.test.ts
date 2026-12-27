import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryControlPlane, TaskStore, TaskLockBusyError, projectTaskState, type DomainEvent, type TaskRecord } from "../packages/core/src/index.js";
import { actionKey, DurableActions } from "../packages/cli/src/durable-actions.js";
import { wrapToolsWithControlPlane } from "../packages/cli/src/agent-driver.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { capturePreImage } from "../packages/cli/src/pre-image.js";
import { quiesceContainer } from "../packages/cli/src/docker-sandbox.js";
import * as workspace from "../packages/cli/src/workspace-manager.js";
import { createNonExecutingDockerDouble, FAKE_IMAGE, runBuiltCli } from "./cli-offline-fixture.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

const id = "recovery-test";
const time = "2026-01-01T00:00:00.000Z";
const dead = { pid: 99999999, token: "dead-token", operation: "turn", acquiredAt: time };
const bytes = Buffer.from([0, 255, 0, 88, 10]);
const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";

function fixture(dockerImage = FAKE_IMAGE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-pr1-"));
  cleanup.push(() => fs.rmSync(root, { force: true, recursive: true }));
  const store = new TaskStore(root);
  const dir = store.getTaskDir(id);
  const ws = store.getWorkspacePath(id);
  const pi = store.getPiSessionPath(id);
  const file = path.join(ws, "original");
  const created = path.join(ws, "created");
  const lock = store.getLockFilePath(id);
  const log = store.getLogPath(id);
  const read = () => fs.readFileSync(log, "utf8").trimEnd().split("\n").map(l => JSON.parse(l));
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.chmodSync(file, 0o751);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "original");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const digest = () => workspace.computeWorkspaceDigest(ws, base);
  const task: TaskRecord = {
    schemaVersion: 1, taskId: id, title: "Recovery", createdAt: time, updatedAt: time, status: "paused",
    source: { repoPath: ws, baseCommit: base, dirtyAtStart: false, dirtyFilesAtStart: [], initMode: "head" },
    workspacePath: ws, workspaceBaseCommit: base, lastKnownWorkspaceFingerprint: digest(),
    dockerImage, containerWorkdir: "/workspace", model: "deepseek-flash", requiredEffort: "max",
    upstreamMode: "local_test_gateway", copyDeps: false,
    requirements: [{ id: "R1", kind: "initial", text: "do", turn: 1, status: "active", addedAt: time }], turns: [], verifications: [],
    protocolViolationsTotal: 0, excludedSensitiveFiles: [], piSessionFile: pi, notes: [],
  };
  store.save(task);
  const append = (...events: DomainEvent[]) => {
    const handle = store.acquireTaskLock(id, "turn");
    try { for (const event of events) store.append(id, event); }
    finally { store.releaseTaskLock(handle); }
  };
  const crash = () => fs.writeFileSync(lock, JSON.stringify(dead));
  const crashAfter = (type: string) => {
    const lines = read();
    const end = lines.findLastIndex(e => e.type === type);
    expect(end).toBeGreaterThanOrEqual(0);
    fs.writeFileSync(log, lines.slice(0, end + 1).map(e => JSON.stringify(e) + "\n").join(""));
    crash();
  };
  const recover = (...args: string[]) => runBuiltCli(["recover", id, ...args, "--state-dir", root, "--json"]);
  const service = new HargentTaskService(root);
  const resume = (svc = service) => svc.continueTask({ taskId: id, kind: "resume", message: "",
    apiKey: "local-dummy", upstreamUrl: "http://127.0.0.1:1", allowLocalUpstream: true });
  const partial = () => {
    const preImageRef = capturePreImage(dir, ws, 1, ["created", "original"]);
    append({ type: "ACTION_INTENT", toolName: "write", sideEffectClass: "workspace_write",
      actionSeq: 1, actionKey: "first", preWorkspaceDigest: digest(), preImageRef });
    fs.writeFileSync(created, "new");
    fs.writeFileSync(file, "partial");
    fs.chmodSync(file, 0o600);
    crash();
    return path.join(dir, "pre-images/1/1.bin");
  };
  return { root, store, dir, ws, pi, file, created, lock, log, read, task, digest, append, crash, crashAfter, recover, service, resume, partial };
}

async function mockAgent(f: ReturnType<typeof fixture>, action?: "write" | "bash",
  bash = { command: "printf x >> created", timeout: 10 }, callIds?: (string | null)[]) {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const buf of req) body += buf;
    requests.push(body);
    const callId = callIds ? callIds[requests.length - 1] : requests.length % 2 === 1 ? "call_" + requests.length : null;
    const tool = action && callId;
    const send = (delta: unknown, finish_reason: string | null) => {
      const chunk = { id: "chunk", object: "chat.completion.chunk", created: 1, model: "deepseek-flash",
        choices: [{ index: 0, delta, finish_reason }] };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    send({ role: "assistant", reasoning_content: "local" }, null);
    send(tool ? { tool_calls: [{ index: 0, id: callId, type: "function",
      function: { name: action, arguments: JSON.stringify(action === "bash"
        ? bash : { path: "created", content: "once" }) } }] }
      : { content: "Complete." }, null);
    send({}, tool ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing mock server");
  const upstream = {
    HARGENT_API_KEY: "dummy-local", HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
    HARGENT_UPSTREAM_URL: "http://127.0.0.1:" + address.port,
  };
  const env = f.task.dockerImage === FAKE_IMAGE ? createNonExecutingDockerDouble(f.root).envWithFakeDocker(upstream) : upstream;
  const resume = async (expectedCode = 0, ...args: string[]) => {
    const res = await runBuiltCli(["resume", id, "--state-dir", f.root, "--json", ...args], env);
    expect(res.code, res.stderr).toBe(expectedCode);
    return JSON.parse(res.stdout);
  };
  return { resume, requests, env };
}

describe("PR 1 single-writer crash recovery", () => {
  it("F1 resumes after death before intent without running a tool", async () => {
    const f = fixture();
    f.append({ type: "TURN_STARTED", pid: dead.pid, upstreamMode: "local_test_gateway" });
    f.crash();
    const agent = await mockAgent(f);
    expect((await agent.resume()).task.status).toBe("awaiting_input");
    expect(f.read().some(e => e.type === "ACTION_INTENT")).toBe(false);
    expect(f.digest()).toBe(f.task.lastKnownWorkspaceFingerprint);
    expect(f.store.project(id).reservedRequests.size).toBe(0);
  });

  it("F2 stops before takeover, preserves raw torn bytes, then appends exactly one valid stop and blocks drift", async () => {
    const f = fixture();
    f.append({ type: "CONTAINER_STARTED", containerId: "residual" });
    const tail = Buffer.concat([Buffer.from('{"type":"ACTION_INTENT","toolName":"写'), Buffer.from([0xe2])]);
    fs.appendFileSync(f.log, tail);
    fs.writeFileSync(f.created, "unrecorded");
    f.crash();
    const calls: string[] = [];
    const svc = new HargentTaskService(f.root, cid => {
      expect(fs.existsSync(f.lock + ".reclaim")).toBe(true);
      expect(JSON.parse(fs.readFileSync(f.lock, "utf8"))).toEqual(dead);
      expect(fs.readFileSync(f.log).subarray(-tail.length)).toEqual(tail);
      quiesceContainer(cid, args => {
        calls.push(args.join(" "));
        return { status: 0, stdout: "false\n", stderr: "" };
      });
    });
    await expect(f.resume(svc)).rejects.toThrow(/--accept-current/);
    expect(calls).toEqual(["kill residual", "inspect --format {{.State.Running}} residual", "rm -f residual"]);
    const quarantine = fs.readdirSync(f.dir).filter(p => p.startsWith("action-log.corrupt-tail."));
    expect(quarantine.length).toBe(1);
    expect(fs.readFileSync(path.join(f.dir, quarantine[0]!))).toEqual(tail);
    expect(f.read().filter(e => e.type === "CONTAINER_STOPPED")).toHaveLength(1);
    expect(f.store.project(id).activeContainers.size).toBe(0);
    expect(f.store.load(id).status).toBe("awaiting_recovery_decision");
    await expect(f.resume()).rejects.toThrow(/--accept-current/);
    expect(fs.readFileSync(f.created, "utf8")).toBe("unrecorded");
    expect((await f.recover("--rollback-pre-intent")).code).toBe(2);
    expect((await f.recover("--accept-current")).code).toBe(0);
  });

  it("F2 resumes on the unchanged tree after quarantining a malformed final line", async () => {
    const f = fixture();
    fs.appendFileSync(f.log, "not-json\n");
    f.crash();
    const agent = await mockAgent(f);
    expect((await agent.resume()).task.status).toBe("awaiting_input");
    expect(f.read().some(e => e.type === "RECOVERY_REQUIRED")).toBe(false);
    expect(f.digest()).toBe(f.task.lastKnownWorkspaceFingerprint);
  });

  it.each(["--accept-current", "--rollback-pre-intent"])("F3 blocks before source/Pi and resolves %s exactly once", async decision => {
    const f = fixture();
    f.partial();
    const drift = vi.spyOn(workspace, "checkSourceRepoDrift");
    fs.writeFileSync(f.pi, "invalid session");
    const open = vi.spyOn(fs, "readFileSync");
    await expect(f.resume()).rejects.toThrow(/--rollback-pre-intent/);
    expect(drift).not.toHaveBeenCalled();
    expect(open.mock.calls.some(([file]) => file === f.pi)).toBe(false);
    expect(f.service.getStatus(id).assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    expect(fs.readFileSync(f.file, "utf8")).toBe("partial");
    expect(fs.existsSync(f.lock)).toBe(false);
    expect(() => f.service.exportPatch(id, { outPath: f.created, allowUnready: true })).toThrow(/--accept-current/);
    const res = await f.recover(decision);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).task.status).toBe("paused");
    expect(f.store.load(id).lastKnownWorkspaceFingerprint).toBe(f.digest());
    if (decision === "--rollback-pre-intent") {
      expect(fs.readFileSync(f.file)).toEqual(bytes);
      expect(fs.statSync(f.file).mode & 0o777).toBe(0o751);
      expect(fs.existsSync(f.created)).toBe(false);
      expect(f.digest()).toBe(f.task.lastKnownWorkspaceFingerprint);
    } else {
      expect(fs.readFileSync(f.file, "utf8")).toBe("partial");
      expect(fs.existsSync(f.created)).toBe(true);
    }
    const wal = fs.readFileSync(f.log);
    fs.writeFileSync(f.file, "later edit");
    expect(JSON.parse((await f.recover(decision)).stdout).alreadyResolved).toBe(true);
    expect(fs.readFileSync(f.log)).toEqual(wal);
    expect(fs.readFileSync(f.file, "utf8")).toBe("later edit");
  });

  it.each(["missing", "tampered", "manifest"])("F3 refuses %s pre-image before deleting even the first new path", async damage => {
    const f = fixture();
    const data = f.partial();
    if (damage === "missing") fs.unlinkSync(data);
    else fs.appendFileSync(damage === "manifest" ? path.join(path.dirname(data), "manifest.json") : data, "!");
    const res = await f.recover("--rollback-pre-intent");
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/pre-image/i);
    expect(fs.readFileSync(f.created, "utf8")).toBe("new");
    expect(fs.readFileSync(f.file, "utf8")).toBe("partial");
    expect(f.store.project(id).awaitingRecoveryDecision).toBe(true);
  });

  it("F4 refuses takeover while inspect still reports Running=true", async () => {
    const f = fixture();
    f.append({ type: "CONTAINER_STARTED", containerId: "busy" });
    f.crash();
    const wal = fs.readFileSync(f.log);
    const svc = new HargentTaskService(f.root, cid => quiesceContainer(cid, () => ({ status: 0, stdout: "true", stderr: "" })));
    await expect(f.resume(svc)).rejects.toThrow(/Cannot prove/);
    expect(JSON.parse(fs.readFileSync(f.lock, "utf8"))).toEqual(dead);
    expect(fs.existsSync(f.lock + ".reclaim")).toBe(false);
    expect(fs.readFileSync(f.log)).toEqual(wal);
  });

  it("F4 kills and removes a real isolated residual writer before recovering", async () => {
    const f = fixture(image);
    const copy = path.join(f.dir, "shell-copies", "interrupted", "workspace");
    fs.cpSync(f.ws, copy, { recursive: true });
    const cid = execFileSync("docker", ["run", "-d", "--pull=never", "--network=none",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user", `${process.getuid!()}:${process.getgid!()}`,
      "-v", copy + ":/workspace:rw",
      image, "sh", "-c", "while true; do echo x >> /workspace/created; sleep 0.05; done"], { encoding: "utf8" }).trim();
    cleanup.push(() => { spawnSync("docker", ["rm", "-f", cid]); });
    await vi.waitFor(() => expect(fs.existsSync(path.join(copy, "created"))).toBe(true), { timeout: 10000 });
    f.append({ type: "CONTAINER_STARTED", containerId: cid }, { type: "ACTION_INTENT", actionSeq: 1, actionKey: "cmd",
      toolName: "bash", sideEffectClass: "external_cmd", preWorkspaceDigest: f.task.lastKnownWorkspaceFingerprint });
    f.crash();
    await expect(f.resume()).rejects.toThrow(/--accept-current/);
    const inspect = spawnSync("docker", ["inspect", cid], { encoding: "utf8" });
    expect(inspect.status).not.toBe(0);
    expect(inspect.stderr.toLowerCase()).toContain(`no such object: ${cid}`);
    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.existsSync(f.created)).toBe(false);
    expect(f.store.project(id).activeContainers.size).toBe(0);
    expect(f.read().filter(e => e.type === "CONTAINER_STOPPED")).toHaveLength(1);
  });

  it("F5 never retries or rolls back an unconfirmed command even on an unchanged tree", async () => {
    const f = fixture();
    f.append({ type: "ACTION_INTENT", actionSeq: 1, actionKey: "cmd", toolName: "bash",
      sideEffectClass: "external_cmd", preWorkspaceDigest: f.digest() });
    await expect(f.resume()).rejects.toThrow(/--accept-current/);
    expect(f.digest()).toBe(f.task.lastKnownWorkspaceFingerprint);
    const rollback = await f.recover("--rollback-pre-intent");
    expect(rollback.code).toBe(2);
    expect(rollback.stderr).toContain("non-file side effects");
    expect((await f.recover("--accept-current")).code).toBe(0);
    expect(f.store.load(id).status).toBe("paused");
  });

  it.each(["missing", "truncated"])("F6/F7 repairs %s Pi checkpoint and fences a fresh toolCallId on the real Pi path", async damage => {
    const f = fixture();
    const agent = await mockAgent(f, "write");
    await agent.resume();
    expect(fs.readFileSync(f.created, "utf8")).toBe("once");
    const [commit] = f.read().filter(e => e.type === "ACTION_COMMITTED");
    expect(commit.piCheckpointOffset).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(f.dir, commit.resultRef))).toBe(true);
    f.crashAfter("ACTION_COMMITTED");
    if (damage === "missing") fs.unlinkSync(f.pi);
    else fs.truncateSync(f.pi, commit.piCheckpointOffset + 5);
    const before = fs.statSync(f.created).mtimeMs;
    await agent.resume();
    expect(agent.requests[2]).toContain(commit.resultRef);
    const offset = f.store.project(id).lastPiCheckpointOffset;
    const aligned = fs.readFileSync(f.pi).subarray(0, offset).toString().trimEnd().split("\n").at(-1)!;
    expect(JSON.parse(aligned)).toMatchObject({ customType: "hargent-recovery", details: { resultRef: commit.resultRef } });
    expect(agent.requests[3]).toContain("Already committed");
    expect(fs.statSync(f.created).mtimeMs).toBe(before);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(1);
    expect(f.read().filter(e => e.type === "ACTION_COMMITTED")).toHaveLength(1);
    expect(f.store.readEvents(id).filter(e => e.type === "tool_start").map(e => e.details.callId)).toEqual(["call_1", "call_3"]);
    expect(fs.readFileSync(f.pi, "utf8")).toContain(commit.resultRef);
  });

  it("F6 reuses verification committed just before a crash, without starting another container", async () => {
    const f = fixture(image);
    const input = { taskId: id, command: "printf proof" };
    const first = await f.service.verifyTask(input);
    const lines = f.read();
    const end = lines.findIndex(e => e.type === "ACTION_COMMITTED");
    expect(end).toBeGreaterThan(0);
    fs.writeFileSync(f.log, lines.slice(0, end + 1).map(e => JSON.stringify(e) + "\n").join(""));
    f.crash();
    const second = await f.service.verifyTask(input);
    expect(second.verification).toEqual(first.verification);
    expect(f.read().filter(e => e.type === "CONTAINER_STARTED")).toHaveLength(1);
    expect(f.read().filter(e => e.type === "VERIFICATION_RECORDED")).toHaveLength(1);
  });

  it("F7 fences only the unflushed step across different Pi call IDs and executes a new turn fresh", async () => {
    const f = fixture(image);
    const agent = await mockAgent(f, "bash");
    await agent.resume();
    fs.truncateSync(f.pi, f.read().find(e => e.type === "ACTION_COMMITTED").piCheckpointOffset);
    f.crashAfter("ACTION_COMMITTED");
    await agent.resume();
    expect(fs.existsSync(f.created)).toBe(false);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(1);
    const ends = f.store.readEvents(id).filter(e => e.type === "tool_end");
    expect(ends.map(e => e.details.callId)).toEqual(["call_3"]);
    expect(ends[0]!.details).toMatchObject({ exitCode: 0, workspace_digest: workspace.computeCodeTreeDigest(f.ws) });
    expect(ends[0]!.details.resultPreview).toContain("action-results/1.json");
    await agent.resume();
    expect(fs.existsSync(f.created)).toBe(false);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(2);
  });

  it("F7 projects requirements, authorization, reservations and aborted intents without mutating the log", () => {
    const f = fixture();
    f.append(
      { type: "REQUIREMENT_ADDED", requirement: { id: "R2", kind: "constraint", text: "do", turn: 1, status: "active", addedAt: time } },
      { type: "REQUIREMENT_SUPERSEDED", requirementId: "R2" },
      { type: "AUTH_GRANTED", authorizationId: "A", scope: "original" },
      { type: "AUTH_REVOKED", authorizationId: "A" },
      { type: "REQUEST_RESERVED", requestId: "Q" },
      { type: "ACTION_INTENT", actionSeq: 1, actionKey: "first", sideEffectClass: "read_only",
        toolName: "read", preWorkspaceDigest: f.digest() },
      { type: "ACTION_ABORTED", actionSeq: 1, actionKey: "first", reason: "cancelled before execution" },
    );
    const entries = f.read();
    const expected = structuredClone(entries);
    const state = projectTaskState(entries);
    expect(state.task.requirements[1]?.status).toBe("superseded");
    expect(state.authorizations.size).toBe(0);
    expect(state.reservedRequests.has("Q")).toBe(true);
    expect(state.awaitingRecoveryDecision).toBe(false);
    expect(entries).toEqual(expected);
    expect(() => f.store.append(id, { type: "TASK_ABORTED", reason: "not owner" })).toThrow(TaskLockBusyError);
  });

  it("F7 rebuilds identical paused and terminal records and telemetry from the WAL", async () => {
    const f = fixture();
    const adopted = { previousDigest: "old", adoptedDigest: f.digest(), adoptedAt: time };
    f.append({ type: "EXTERNAL_CHANGE_ADOPTED", ...adopted });
    const paused = f.service.pauseTask(id).task;
    expect(paused.lastAdoptedExternalChange).toEqual(adopted);
    expect(paused.updatedAt).toBe(f.read().at(-1).timestamp);
    fs.unlinkSync(f.store.getTaskFilePath(id));
    expect(f.store.exists(id)).toBe(true);
    expect(f.store.load(id)).toEqual(paused);
    expect(f.store.list()).toEqual([paused]);
    const agent = await mockAgent(f);
    await agent.resume();
    const terminal = f.service.abortTask(id).task;
    fs.unlinkSync(f.store.getTaskFilePath(id));
    fs.unlinkSync(f.store.getEventsFilePath(id));
    expect(f.store.load(id)).toEqual(terminal);
    for (const kind of ["review", "followup", "resume"] as const)
      await expect(f.service.continueTask({ taskId: id, message: "continue", kind })).rejects.toThrow(/aborted/);
    expect(f.store.readEvents(id).at(-1)?.type).toBe("task_aborted");
    expect(f.store.load(id)).toEqual(terminal);
  });

  it.each(["pause", "abort", "abort then pause"] as const)("F8 / P1-5b live writer honors %s and releases after stopping", async scenario => {
    const action = scenario === "pause" ? "pause" : "abort";
    const f = fixture(image);
    const cli = path.resolve("dist/packages/cli/src/bin.js");
    const child = spawn(process.execPath, [cli, "verify", id, "--cmd", "sleep 40", "--state-dir", f.root, "--json"],
      { stdio: ["ignore", "pipe", "pipe"] });
    const done = once(child, "close");
    cleanup.push(() => {
      if (child.exitCode === null) { child.kill("SIGCONT"); child.kill("SIGTERM"); }
      for (const cid of f.store.project(id).activeContainers) spawnSync("docker", ["rm", "-f", cid]);
    });
    await vi.waitFor(() => expect(f.store.readEvents(id).some(e => e.type === "verification_started")).toBe(true),
      { timeout: 20000 });
    child.kill("SIGSTOP");
    const snapshot = () => [f.lock, f.log, f.store.getTaskFilePath(id), f.store.getEventsFilePath(id)].map(p => fs.readFileSync(p));
    const before = snapshot();
    expect(() => f.store.acquireTaskLock(id, "turn")).toThrow(TaskLockBusyError);
    const cmd = runBuiltCli([action, id, "--state-dir", f.root, "--json"]);
    const holderToken = f.store.readActiveTaskLock(id)!.token;
    const req = path.join(f.dir, `cancel.${holderToken}.${action}.req`);
    await vi.waitFor(() => expect(fs.existsSync(req)).toBe(true), { timeout: 10000 });
    expect(JSON.parse(fs.readFileSync(req, "utf8"))).toMatchObject({
      action, holderToken, requesterPid: expect.any(Number), requestId: expect.any(String), requestedAt: expect.any(String),
    });
    let pause;
    if (scenario === "abort then pause") {
      pause = runBuiltCli(["pause", id, "--state-dir", f.root, "--json"]);
      await vi.waitFor(() => expect(fs.existsSync(path.join(f.dir, `cancel.${holderToken}.pause.req`))).toBe(true),
        { timeout: 10000 });
      expect(fs.existsSync(req)).toBe(true);
    }
    expect(snapshot()).toEqual(before);
    child.kill("SIGCONT");
    if (pause) expect((await pause).code).toBe(0);
    const result = await cmd;
    await done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).task.status).toBe(action === "abort" ? "aborted" : "awaiting_recovery_decision");
    expect(fs.existsSync(req) || fs.existsSync(f.lock)).toBe(false);
    const types = f.read().map(e => e.type);
    expect(types.indexOf("CONTAINER_STOPPED")).toBeGreaterThan(types.indexOf("CONTAINER_STARTED"));
    expect(types.indexOf(action === "abort" ? "TASK_ABORTED" : "TASK_PAUSED")).toBeGreaterThan(types.indexOf("CONTAINER_STOPPED"));
    expect(types).not.toContain("ACTION_COMMITTED");
    expect(fs.readdirSync(f.dir).filter(p => p.endsWith(".req"))).toHaveLength(0);
    if (action === "abort") await expect(f.resume()).rejects.toThrow(/aborted/);
    else expect(f.service.recoverTask(id, "accept_current").task.status).toBe("paused");
  });
});

describe("PR 1 review counterexamples", () => {
  function tools(f: ReturnType<typeof fixture>) {
    const lock = f.store.acquireTaskLock(id, "turn");
    cleanup.push(() => f.store.releaseTaskLock(lock));
    const actions = new DurableActions(f.store, f.task);
    const plane = new DeliveryControlPlane({
      hostName: "mem", hostEnforcement: "enforced", enabled: true, wallTimeoutMs: 480000, maxAgentTurns: 60,
      policySources: { guidelinesText: "Run tests.", promptText: "Fix the code." },
    });
    const observe = vi.spyOn(plane, "afterTool");
    const writes: string[] = [];
    let runs = 0;
    const file = path.join(f.ws, "a.txt");
    const run = (name: string, args: Record<string, string>) => {
      const tool = actions.wrap({ name, label: name, description: name, parameters: {}, execute: async () => {
        if (name !== "bash") {
          const write = actions.writer.tools().find(t => t.name === "write")!;
          await write.execute("write", args, undefined, undefined, {} as never);
          writes.push(args.content!);
          return { content: [{ type: "text", text: "written" }], details: {} };
        }
        runs++;
        const broken = fs.existsSync(file) && fs.readFileSync(file, "utf8") === "broken";
        return { content: [{ type: "text", text: broken ? "1 failed" : "1 passed" }],
          isError: broken, details: { exitCode: broken ? 1 : 0, isolatedCopy: true, containerStopConfirmed: true, snapshotCleaned: true } };
      } }, []);
      const [wrapped] = wrapToolsWithControlPlane([tool], plane);
      return wrapped!.execute("call_" + (runs + writes.length), args, undefined, undefined, {} as never);
    };
    return { file, writes, run, plane, observe, actions, runs: () => runs };
  }

  it("P0-1 executes write A, write B, write A in order even in a single turn", async () => {
    const f = fixture();
    const t = tools(f);
    for (const content of ["A", "B", "A"]) await t.run("write", { path: "a.txt", content });
    expect(t.writes).toEqual(["A", "B", "A"]);
    expect(fs.readFileSync(t.file, "utf8")).toBe("A");
    expect(f.read().filter(e => e.type === "ACTION_INTENT").map(e => e.logicalStepIndex)).toEqual([1, 2, 3]);
  });

  it("P0-1 reruns pytest after an edit and cannot allow_finish on its older pass", async () => {
    const t = tools(fixture());
    const pytest = () => t.run("bash", { command: "pytest" });
    expect((await pytest()).details.exitCode).toBe(0);
    await t.run("edit", { path: "a.txt", content: "broken" });
    expect((await pytest()).details.exitCode).toBe(1);
    expect(t.runs()).toBe(2);
    expect(t.observe).toHaveBeenLastCalledWith(expect.objectContaining({ isError: true, exitCode: 1 }));
    expect(t.plane.evaluateTurnStop({ changedFiles: ["src/a.py"], addedDiffText: "+broken", hasCommit: false })
      .action).not.toBe("allow_finish");
  });

  it("P0-1 consumes recovery once without granting a replayed pytest new verification credit", async () => {
    const f = fixture();
    const t = tools(f);
    const pytest = () => t.run("bash", { command: "pytest" });
    await pytest();
    const step = f.store.project(id).replayStep!;
    // The summary was flushed just before interruption, but Pi has not acknowledged the result.
    fs.writeFileSync(f.pi, "");
    t.actions.alignSession({ getEntries: () => [{ type: "custom_message", customType: "hargent-recovery",
      details: { resultRef: step.resultRef } }] } as never);
    const replay = await pytest();
    expect(replay.details.replayed).toBe(true);
    expect(t.observe).toHaveBeenCalledTimes(1);
    expect(t.runs()).toBe(1);
    t.actions.acknowledgeReplay();
    expect(f.store.project(id).replayStep).toBeDefined();
    const entry = { type: "message", message: { role: "toolResult", toolCallId: "call_1", details: replay.details } };
    fs.appendFileSync(f.pi, JSON.stringify(entry));
    t.actions.acknowledgeReplay();
    expect(f.store.project(id).replayStep).toBeDefined();
    fs.appendFileSync(f.pi, "\n");
    t.actions.acknowledgeReplay();
    expect(f.store.project(id).replayStep).toBeUndefined();
    await pytest();
    expect(t.runs()).toBe(2);
  });

  // PR 1 still governs an external command without PR 2's disposal receipt.
  it.each(["timeout", "rc124"])("P0-2 non-isolated %s leaves the intent uncommitted", async mode => {
    const f = fixture();
    const lock = f.store.acquireTaskLock(id, "turn");
    const actions = new DurableActions(f.store, f.task);
    const unconfirmed = actions.onUnconfirmed = vi.fn();
    try {
      const tool = actions.wrap({ name: "bash", label: "bash", description: "external", parameters: {},
        execute: async () => ({ content: [{ type: "text", text: "timeout" }], isError: true,
          details: mode === "timeout" ? { timedOut: true } : { exitCode: 124 } }) }, []);
      await tool.execute("external", { command: "example" }, undefined, undefined, {} as never);
    } finally { f.store.releaseTaskLock(lock); }
    expect(unconfirmed).toHaveBeenCalledOnce();
    const res = f.service.getStatus(id);
    expect(res.task.status).toBe("awaiting_recovery_decision");
    expect(res.assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    expect(res.assessment.reasons.join(" ")).toContain("hargent recover " + id + " --accept-current");
    expect(f.read().filter(e => e.type === "ACTION_COMMITTED")).toHaveLength(0);
    expect(f.store.project(id).pendingIntent?.sideEffectClass).toBe("external_cmd");
    await expect(f.resume()).rejects.toThrow(/--accept-current/);
    expect(f.service.recoverTask(id, "accept_current").task.status).toBe("paused");
  });

  it.each(["timeout", "rc124"])("P0-2 %s commits an error only after confirmed disposable teardown", async mode => {
    const f = fixture(image);
    const agent = await mockAgent(f, "bash", {
      command: "printf x >> created; " + (mode === "timeout" ? "sleep 12; printf late >> created" : "exit 124"),
      timeout: 1,
    });
    const res = await agent.resume();
    expect(res.task.status).toBe("awaiting_input");
    expect(res.task.turns.at(-1)).toMatchObject({ stopReason: "completed", toolErrors: 1 });
    expect(fs.existsSync(f.created)).toBe(false);
    const lines = f.read();
    const commits = lines.filter(e => e.type === "ACTION_COMMITTED");
    expect(commits).toHaveLength(1);
    expect(commits[0].diagnostics).toMatchObject({ isError: true, exitCode: 124, timedOut: mode === "timeout",
      isolatedCopy: true, containerStopConfirmed: true, snapshotCleaned: true });
    expect(f.store.project(id).pendingIntent).toBeUndefined();
    expect(f.digest()).toBe(f.task.lastKnownWorkspaceFingerprint);
    const stops = lines.filter(e => e.type === "CONTAINER_STOPPED");
    expect(stops).toHaveLength(2);
    for (const stop of stops) {
      expect(stop.quiesced).toBe(true);
      expect(spawnSync("docker", ["inspect", stop.containerId], { encoding: "utf8" }).stderr).toMatch(/no such object/i);
    }
    expect(agent.requests).toHaveLength(2);
    expect(agent.requests[1]).toContain("124");
  });

  it("P0-3 projects an unrecorded failed verification after a pass on the exact same tree, once", async () => {
    const f = fixture(image);
    const agent = await mockAgent(f);
    fs.writeFileSync(path.join(f.ws, "pass.test.js"), "require('node:test')('ok', () => {});");
    fs.writeFileSync(path.join(f.ws, "fail.test.js"), "require('node:test')('fail', () => {throw Error()});");
    f.append({ type: "EXTERNAL_CHANGE_ADOPTED", previousDigest: f.task.lastKnownWorkspaceFingerprint,
      adoptedDigest: f.digest(), adoptedAt: time });
    await agent.resume();
    const verify = (name: string) => f.service.verifyTask({ taskId: id, command: "node --test " + name + ".test.js" });
    f.service.signoff(id, "R1");
    const good = await verify("pass");
    expect(good.assessment.reviewReadiness).toBe("ready_for_review");
    const bad = await verify("fail");
    expect(bad.verification?.workspaceDigest).toBe(good.verification?.workspaceDigest);
    expect(bad.verification?.outcome).toBe("failed");
    f.crashAfter("ACTION_COMMITTED");
    const assessment = f.service.getStatus(id).assessment;
    expect(assessment.latestVerification?.outcome).toBe("failed");
    expect(assessment.verifiedByTests).toBe(false);
    expect(assessment.reviewReadiness).not.toBe("ready_for_review");
    expect(f.read().filter(e => e.type === "VERIFICATION_RECORDED")).toHaveLength(1);
    const resumed = await agent.resume(3);
    expect(resumed.task.status).toBe("paused");
    expect(resumed.task.turns.at(-1).stopReason).toBe("paused_escalation");
    expect(f.store.project(id).repairRounds).toBe(2);
    expect(resumed.assessment.reviewReadiness).not.toBe("ready_for_review");
    expect(resumed.assessment.verificationState).toBe("failed");
    f.service.pauseTask(id);
    const records = f.read().filter(e => e.type === "VERIFICATION_RECORDED");
    expect(records.map(e => [e.actionSeq, e.record.outcome])).toEqual([[1, "passed"], [2, "failed"]]);
  });

  it.each(["root link", "root replacement", "parent link", "file link"])(
    "P0-4a rejects %s before restoring or deleting any target", async swap => {
      const f = fixture();
      const outside = path.join(f.root, "outside");
      const sub = path.join(f.ws, "sub");
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, "existing"), "original");
      const preImageRef = capturePreImage(f.dir, f.ws, 1, ["created", "sub/existing"]);
      f.append({ type: "ACTION_INTENT", toolName: "write", sideEffectClass: "workspace_write",
        actionSeq: 1, actionKey: "partial", preWorkspaceDigest: f.digest(), preImageRef });
      fs.writeFileSync(f.created, "keep");
      fs.writeFileSync(path.join(sub, "existing"), "keep outside");
      if (swap === "root link" || swap === "root replacement") {
        fs.renameSync(f.ws, outside);
        if (swap === "root link") fs.symlinkSync(outside, f.ws);
        else fs.cpSync(outside, f.ws, { recursive: true });
      } else {
        const victim = swap === "parent link" ? sub : path.join(sub, "existing");
        fs.renameSync(victim, outside);
        fs.symlinkSync(outside, victim);
      }
      f.crash();
      const result = await f.recover("--rollback-pre-intent");
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("ROLLBACK_REFUSED");
      expect(fs.readFileSync(f.created, "utf8")).toBe("keep");
      expect(fs.readFileSync(path.join(sub, "existing"), "utf8")).toBe("keep outside");
      expect(f.store.project(id).awaitingRecoveryDecision).toBe(true);
      if (swap === "root link") expect(() => capturePreImage(f.dir, f.ws, 2, ["created"])).toThrow(/root/);
    },
  );

  it("P0-4b accepts unconfirmed bash, checkpoints it and fences call_3 until explicit new authorization", async () => {
    const f = fixture(image);
    const agent = await mockAgent(f, "bash", { command: "printf x >> out.txt", timeout: 10 });
    const out = path.join(f.ws, "out.txt");
    await agent.resume();
    fs.truncateSync(f.pi, f.read().find(e => e.type === "ACTION_COMMITTED").piCheckpointOffset);
    f.crashAfter("ACTION_INTENT");
    expect((await f.recover("--accept-current")).code).toBe(0);
    await agent.resume();
    expect(agent.requests[2]).toContain("Accepted current state for interrupted bash");
    expect(agent.requests[3]).toContain("command was not repeated");
    const offset = f.store.project(id).lastPiCheckpointOffset;
    const checkpoint = fs.readFileSync(f.pi).subarray(0, offset).toString().trim().split("\n").at(-1)!;
    expect(JSON.parse(checkpoint)).toMatchObject({ customType: "hargent-recovery", details: { actionSeq: 1 } });
    expect(f.store.readEvents(id).filter(e => e.type === "tool_start").map(e => e.details.callId)).toEqual(["call_1", "call_3"]);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(1);
    expect(fs.existsSync(out)).toBe(false);
    await agent.resume(0, "--message", "Append once more.");
    expect(fs.existsSync(out)).toBe(false);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(2);
  });

  it("P0-4b refuses even a later repeat of an accepted command until the specification advances", async () => {
    const f = fixture();
    const args = { command: "pytest" };
    f.append({ type: "ACTION_INTENT", actionSeq: 1, actionKey: actionKey("bash", args), toolName: "bash",
      sideEffectClass: "external_cmd", preWorkspaceDigest: f.digest() });
    f.service.recoverTask(id, "accept_current");
    const t = tools(f);
    await t.run("write", { path: "a.txt", content: "changed" });
    expect((await t.run("bash", args)).details.replayed).toBe(true);
    expect(t.runs()).toBe(0);
    expect(t.observe).toHaveBeenCalledTimes(1);
    f.store.append(id, { type: "REQUIREMENT_ADDED", requirement: {
      id: "R2", turn: 1, kind: "constraint", text: "run again", status: "active", addedAt: time,
    } });
    await t.run("bash", args);
    expect(t.runs()).toBe(1);
  });

  it.each(["", "{broken"])("P1-5a publishes complete lock bytes and reclaims a legacy lock (%j)", damage => {
    const f = fixture();
    const link = fs.linkSync;
    const linked: string[] = [];
    vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
      const data = fs.readFileSync(src, "utf8");
      expect(JSON.parse(data)).toMatchObject({ token: expect.any(String), pid: process.pid });
      link(src, dst);
      expect(fs.readFileSync(dst, "utf8")).toBe(data);
      linked.push(String(dst));
    });
    const first = f.store.acquireTaskLock(id, "turn");
    expect(linked).toEqual([f.lock]);
    const another = new TaskStore(f.root);
    expect(() => another.acquireTaskLock(id, "turn")).toThrow(TaskLockBusyError);
    f.store.releaseTaskLock(first);
    fs.writeFileSync(f.lock, damage);
    fs.writeFileSync(f.lock + ".reclaim", JSON.stringify({ ...dead, pid: process.pid }));
    expect(() => another.acquireTaskLock(id, "turn")).toThrow(TaskLockBusyError);
    expect(fs.readFileSync(f.lock, "utf8")).toBe(damage);
    fs.unlinkSync(f.lock + ".reclaim");
    const next = f.store.acquireTaskLock(id, "turn");
    expect(linked).toEqual([f.lock, f.lock + ".reclaim"]);
    expect(f.store.readActiveTaskLock(id)?.token).toBe(next.token);
    f.store.releaseTaskLock(next);
    expect(fs.readdirSync(f.dir).some(file => file.startsWith("task.lock"))).toBe(false);
  });

  it("P1-5b ignores cancellation from an earlier lock generation", () => {
    const f = fixture();
    const first = f.store.acquireTaskLock(id, "turn");
    f.store.releaseTaskLock(first);
    fs.writeFileSync(path.join(f.dir, `cancel.${first.token}.abort.req`), JSON.stringify({
      holderToken: first.token, action: "abort", requesterPid: process.pid, requestId: "stale", requestedAt: time,
    }));
    const next = f.store.acquireTaskLock(id, "turn");
    expect(f.store.cancellation(id)).toBeUndefined();
    f.store.requestCancellation(id, "pause");
    expect(f.store.cancellation(id)?.action).toBe("pause");
    f.store.releaseTaskLock(next);
  });

  it("P1-5c creates R1 atomically and refuses a zero-requirement WAL before inference", async () => {
    const f = fixture();
    const agent = await mockAgent(f);
    const res = await runBuiltCli(["start", "--repo", f.ws, "--image", FAKE_IMAGE, "--task", "first requirement",
      "--state-dir", f.root, "--json"], agent.env);
    expect(res.code, res.stderr).toBe(0);
    const task = JSON.parse(res.stdout).task;
    const log = f.store.getLogPath(task.taskId);
    const first = JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]!);
    expect(first.type).toBe("TASK_CREATED");
    expect(first.task.requirements).toEqual([expect.objectContaining({ id: "R1", text: "first requirement" })]);
    expect(task.requirements).toEqual(first.task.requirements);
    first.task.requirements = [];
    fs.writeFileSync(log, JSON.stringify(first) + "\n");
    const before = agent.requests.length;
    const refused = await runBuiltCli(["resume", task.taskId, "--state-dir", f.root, "--json"], agent.env);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("MISSING_REQUIREMENTS");
    expect(agent.requests).toHaveLength(before);
  });
});

describe("PR 1 round 2 crash and handoff boundaries", () => {
  it("keeps the replay fence through two crashes before Pi persists call_1 and call_3", async () => {
    const f = fixture(image);
    const agent = await mockAgent(f, "bash", { command: "printf x >> out.txt", timeout: 10 },
      ["call_1", "call_3", "call_5", null, "call_7", null]);
    const output = () => {
      expect(fs.existsSync(path.join(f.ws, "out.txt"))).toBe(false);
      return f.read().filter(e => e.type === "ACTION_COMMITTED").length;
    };
    const receipts = () => fs.readFileSync(f.pi, "utf8").trim().split("\n")
      .map(line => JSON.parse(line).message).filter(m => m?.role === "toolResult");
    cleanup.push(() => {
      for (const cid of f.store.project(id).activeContainers) spawnSync("docker", ["rm", "-f", cid]);
    });
    // Stop the real CLI at Pi's append boundary, after execute returned. No WAL rewrites.
    const hook = path.join(f.root, "stop-before-result.mjs");
    fs.writeFileSync(hook, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const append = fs.appendFileSync;
      fs.appendFileSync = (file, data, ...rest) => {
        if (file === ${JSON.stringify(f.pi)} && JSON.parse(data).message?.role === "toolResult")
          process.kill(process.pid, "SIGKILL");
        return append(file, data, ...rest);
      };
      syncBuiltinESMExports();
    `);
    for (const callId of ["call_1", "call_3"]) {
      const res = await runBuiltCli(["resume", id, "--state-dir", f.root, "--json"],
        { ...agent.env, NODE_OPTIONS: "--import=" + hook });
      expect(res.signal, res.stderr).toBe("SIGKILL");
      expect(f.store.readEvents(id).filter(e => e.type === "tool_end").at(-1)?.details.callId).toBe(callId);
      expect(receipts()).toEqual([]);
      expect(f.read().some(e => e.type === "REPLAY_CLOSED")).toBe(false);
      expect(f.store.project(id).replayStep?.intent.actionSeq).toBe(1);
      expect(output()).toBe(1);
    }
    expect(fs.readFileSync(f.pi, "utf8")).toContain("hargent-recovery");
    await agent.resume();
    expect(output()).toBe(1);
    expect(receipts()).toMatchObject([{ toolCallId: "call_5", details: { replayed: true, replayActionSeq: 1 } }]);
    expect(f.read().filter(e => e.type === "REPLAY_CLOSED")).toMatchObject([{ actionSeq: 1 }]);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(1);
    await agent.resume();
    expect(output()).toBe(2);
    expect(f.read().filter(e => e.type === "ACTION_INTENT")).toHaveLength(2);
  });

  it("releases SQLite coordination on SIGKILL mid-reclaim and clears dead legacy fences", async () => {
    const f = fixture();
    f.append({ type: "CONTAINER_STARTED", containerId: "residual" });
    f.crash();
    const ready = path.join(f.dir, "reclaiming");
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { TaskStore } from "./dist/packages/core/src/task-store.js";
      const store = new TaskStore(${JSON.stringify(f.root)}, () => {
        fs.writeFileSync(${JSON.stringify(ready)}, "ready");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      });
      store.acquireTaskLock(${JSON.stringify(id)}, "turn");
    `]);
    const done = once(child, "close");
    cleanup.push(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 10000 });
    const db = new DatabaseSync(path.join(f.dir, "task.coord.sqlite"));
    try { expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(/locked/); }
    finally { db.close(); }
    expect(JSON.parse(fs.readFileSync(f.lock, "utf8"))).toEqual(dead);
    child.kill("SIGKILL");
    expect((await done)[1]).toBe("SIGKILL");
    fs.writeFileSync(f.lock + ".reclaim." + "a".repeat(64), JSON.stringify(dead));
    const stop = vi.fn();
    const store = new TaskStore(f.root, stop);
    const lock = store.acquireTaskLock(id, "turn");
    expect(stop).toHaveBeenCalledExactlyOnceWith("residual");
    expect(fs.readdirSync(f.dir).filter(name => name.startsWith("task.lock.reclaim"))).toEqual([]);
    expect(() => f.store.acquireTaskLock(id, "verify")).toThrow(TaskLockBusyError);
    store.releaseTaskLock(lock);
    expect(f.read().filter(e => e.type === "CONTAINER_STOPPED")).toHaveLength(1);
  });

  it.each(["abort", "pause"] as const)("reports pending %s past the receipt deadline and carries only abort across unlock", async action => {
    const f = fixture();
    const agent = await mockAgent(f);
    // Keep the old writer locked until the CLI actually returns, then drop
    // the lock without processing the marker. No race with a fixed sleep.
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      const lock = ${JSON.stringify(f.lock)};
      process.on("SIGTERM", () => {});
      process.stdin.once("data", () => { fs.unlinkSync(lock); process.exit(0); });
      fs.writeFileSync(lock, JSON.stringify({ ...${JSON.stringify(dead)}, pid: process.pid }));
    `]);
    const released = once(holder, "close");
    cleanup.push(() => { if (holder.exitCode === null && !holder.signalCode) holder.kill("SIGKILL"); });
    await vi.waitFor(() => expect(f.store.readActiveTaskLock(id)?.pid).toBe(holder.pid), { timeout: 10000 });
    const before = fs.readFileSync(f.log);
    const args = [id, "--state-dir", f.root, "--json"];
    const result = await runBuiltCli([action, ...args], agent.env);
    expect(result.code, result.stderr).toBe(2);
    expect(JSON.parse(result.stderr).error.code).toBe("CANCEL_PENDING");
    expect(f.store.readActiveTaskLock(id)?.pid).toBe(holder.pid);
    expect(fs.readFileSync(f.log)).toEqual(before);
    holder.stdin.end("unlock");
    expect(await released).toEqual([0, null]);

    const pending = path.join(f.dir, "cancel.abort.pending");
    if (action === "pause") {
      expect(fs.existsSync(pending)).toBe(false);
      expect((await agent.resume()).task.status).toBe("awaiting_input");
      expect(agent.requests).toHaveLength(1);
      return;
    }
    const marker = fs.readFileSync(pending);
    const resume = () => runBuiltCli(["resume", ...args], agent.env);
    const refused = await resume();
    expect(refused.code, refused.stderr).toBe(2);
    expect(JSON.parse(refused.stderr).error.code).toBe("TASK_ABORTED");
    expect(f.store.load(id).status).toBe("aborted");
    expect(fs.existsSync(pending)).toBe(false);
    // Crash after TASK_ABORTED is durable but before unlink must not duplicate it.
    fs.writeFileSync(pending, marker);
    expect((await resume()).code).toBe(2);
    expect(fs.existsSync(pending)).toBe(false);
    expect(f.read().filter(e => e.type === "TASK_ABORTED")).toHaveLength(1);
    expect(f.read().some(e => e.type === "TURN_STARTED")).toBe(false);
    expect(agent.requests).toHaveLength(0);
  });

  it("never loses abort at the final pause check / unlink boundary, in either lock order", async () => {
    // A: the abort registers after the previous check, before serialized unlock.
    const a = fixture();
    const first = a.store.acquireTaskLock(id, "turn");
    a.store.finishCancellation(id, "explicit_pause");
    expect(a.store.cancellation(id)).toBeUndefined();
    expect(() => a.service.abortTask(id)).toThrow(/pending confirmation/);
    expect(a.store.cancellation(id)?.action).toBe("abort");
    a.store.releaseTaskLock(first);
    expect(a.store.load(id).status).toBe("aborted");
    expect(fs.existsSync(path.join(a.dir, "cancel.abort.pending"))).toBe(false);
    expect(fs.readdirSync(a.dir).some(name => name.endsWith(".req"))).toBe(false);
    await expect(a.resume()).rejects.toThrow(/aborted/);

    // B: start an actual aborting process inside the final check-to-unlink gap.
    // It proves that BEGIN IMMEDIATE is blocked before allowing unlink to proceed.
    const b = fixture();
    const second = b.store.acquireTaskLock(id, "turn");
    b.store.finishCancellation(id, "explicit_pause");
    const ready = path.join(b.dir, "abort-waiting");
    const unlink = fs.unlinkSync;
    let done: Promise<unknown[]> | undefined;
    const barrier = vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
      if (file === b.lock) {
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import fs from "node:fs";
          import { DatabaseSync } from "node:sqlite";
          import { HargentTaskService } from "./dist/packages/cli/src/task-service.js";
          const db = new DatabaseSync(${JSON.stringify(path.join(b.dir, "task.coord.sqlite"))});
          try { db.exec("BEGIN IMMEDIATE"); process.exit(2); }
          catch (err) { if (err.errcode !== 5) throw err; }
          finally { db.close(); }
          fs.writeFileSync(${JSON.stringify(ready)}, "waiting");
          const result = new HargentTaskService(${JSON.stringify(b.root)}).abortTask(${JSON.stringify(id)});
          if (result.task.status !== "aborted") process.exit(3);
        `]);
        done = once(child, "close");
        const until = Date.now() + 10000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(ready) && Date.now() < until) Atomics.wait(wait, 0, 0, 5);
        expect(fs.existsSync(ready)).toBe(true);
        expect(b.store.cancellation(id)).toBeUndefined();
      }
      unlink(file);
    });
    b.store.releaseTaskLock(second);
    barrier.mockRestore();
    expect(await done).toEqual([0, null]);
    expect(b.store.load(id).status).toBe("aborted");
    expect(b.read().filter(e => e.type === "TASK_ABORTED")).toHaveLength(1);
    await expect(b.resume()).rejects.toThrow(/aborted/);

    // A legacy process releases in response to SIGTERM without draining its marker.
    // The requester must see the missing receipt and take over the now-free lock.
    const c = fixture();
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      const lock = ${JSON.stringify(c.lock)};
      process.on("SIGTERM", () => { fs.unlinkSync(lock); process.exit(0); });
      fs.writeFileSync(lock, JSON.stringify({ ...${JSON.stringify(dead)}, pid: process.pid }));
      setTimeout(() => process.exit(2), 15000);
    `]);
    const released = once(holder, "close");
    cleanup.push(() => { if (holder.exitCode === null && !holder.signalCode) holder.kill("SIGKILL"); });
    await vi.waitFor(() => expect(c.store.readActiveTaskLock(id)?.pid).toBe(holder.pid), { timeout: 10000 });
    expect(c.service.abortTask(id).task.status).toBe("aborted");
    expect(await released).toEqual([0, null]);
    expect(c.read().filter(e => e.type === "TASK_ABORTED")).toHaveLength(1);
    expect(fs.readdirSync(c.dir).some(name => name.endsWith(".req"))).toBe(false);
  });
});
