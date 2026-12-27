import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkWriteAuthorization, readLogPrefix, TaskStore, type DomainEvent } from "../packages/core/src/index.js";
import { exportCheckpoint, restoreCheckpoint } from "../packages/cli/src/checkpoint.js";
import { quiesceContainer } from "../packages/cli/src/docker-sandbox.js";
import { pinRoot } from "../packages/cli/src/pre-image.js";
import { createNonExecutingDockerDouble, FAKE_IMAGE, inspectedFileCalls, runBuiltCli, suiteManifest } from "./cli-offline-fixture.js";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const fingerprint = (dir: string) => fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
  .filter(p => fs.statSync(path.join(dir, p)).isFile())
  .map(p => [p, createHash("sha256").update(fs.readFileSync(path.join(dir, p))).digest("hex")]);

async function fixture(limit = 3, behavior: "write" | "retry-missing" | "text" = "write") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pr5-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"commonjs"}');
  const repo = path.join(root, "repo"), bundle = path.join(root, "bundle");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "before\n", { mode: 0o755 });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");

  let count = 0;
  const histories: { role: string; content: unknown }[][] = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const messages = JSON.parse(Buffer.concat(chunks).toString()).messages;
    histories.push(messages);
    count++;
    const retry = behavior === "retry-missing" && JSON.stringify(messages).includes("No result provided") &&
      !JSON.stringify(messages).includes("retry_write");
    const useTools = (count === 1 && behavior !== "text") || retry;
    const delta = useTools
      ? { tool_calls: inspectedFileCalls(retry ? "retry_write" : "call", "write",
        { path: "app.js", content: retry ? "duplicate\n" : "after\n" }) }
      : { content: behavior === "text" && count === 1 ? "Previous answer ✓ 87342" : "Done." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    send({ role: "assistant", reasoning_content: "local", ...delta }, null);
    send({}, useTools ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock unavailable.");
  const env = createNonExecutingDockerDouble(root).envWithFakeDocker({
    HARGENT_API_KEY: "pr5-local-placeholder", HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
    HARGENT_UPSTREAM_URL: "http://127.0.0.1:" + address.port,
  });
  const run = async (args: string[], state = root, code = 0) => {
    const res = await runBuiltCli([...args, "--state-dir", state, "--json"], env);
    expect(res.code, res.stderr + res.stdout.slice(-500)).toBe(code);
    return JSON.parse(code === 1 || code === 2 ? res.stderr : res.stdout);
  };
  const { task } = await run(["start", "--image", FAKE_IMAGE, "--repo", repo, "--task", "Update app.js", "--max-requests", String(limit),
    "--timeout-sec", "300", "--allow-write", "*.js", "--deny-write", "blocked.js",
    "--manifest", suiteManifest(root, "node --test suite.test.js")], root, limit === 0 ? 3 : 0);
  const store = new TaskStore(root), id: string = task.taskId;
  const add = (...events: DomainEvent[]) => {
    const lock = store.acquireTaskLock(id, "turn");
    try { for (const event of events) store.append(id, event); }
    finally { store.releaseTaskLock(lock); }
  };
  return { root, bundle, run, store, id, add, env, histories, count: () => count, save: () => exportCheckpoint(store, id, bundle) };
}

it("round-trips a real write, Pi prefix, results, active grants, verification and WAL after deleting both caches", async () => {
  const f = await fixture();
  const before = f.store.project(f.id);
  expect(before.authorizations.size).toBeGreaterThan(0);
  expect(before.task.verifications.length).toBeGreaterThan(0);
  expect(before.lastPiCheckpointOffset).toBeGreaterThan(0);
  fs.appendFileSync(before.task.piSessionFile, '{"torn":');
  fs.unlinkSync(f.store.getTaskFilePath(f.id));
  const { bundleDir, ...summary } = await f.run(["checkpoint", "export", f.id, "--out", f.bundle]);
  expect(bundleDir).toBe(f.bundle);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.bundle, "checkpoint-manifest.json"), "utf8"));
  expect(manifest).toMatchObject({ ...summary, schemaVersion: "checkpoint.v1",
    specVersion: before.specVersion, trustedManifest: before.task.trustedManifest, writePolicy: before.task.writePolicy,
    grants: [...before.authorizations.values()], budget: { consumedRequests: 2, remainingRequests: 1 } });
  expect(manifest.files.map((v: { path: string; sha256: string }) => [v.path, v.sha256]))
    .toEqual(fingerprint(f.bundle).filter(([file]) => file !== "checkpoint-manifest.json"));
  expect(manifest.files.some((v: { path: string }) => v.path.startsWith("pre-images/"))).toBe(true);
  const target = path.join(f.root, "restored");
  const out = await f.run(["checkpoint", "restore", "--from", f.bundle, "--task-id", "copy", "--policy", "adaptive"], target);
  const copy = new TaskStore(target);
  fs.unlinkSync(copy.getTaskFilePath("copy"));
  const after = copy.project("copy");
  expect(after.task).toEqual(out.task);
  expect(after.task).toMatchObject({ taskId: "copy", policy: "adaptive", workspacePath: copy.getWorkspacePath("copy"),
    piSessionFile: copy.getPiSessionPath("copy"), workspaceRoot: pinRoot(copy.getWorkspacePath("copy")),
    localBudget: before.task.localBudget, trustedManifest: before.task.trustedManifest, writePolicy: before.task.writePolicy });
  expect(after.task.workspaceRoot).not.toEqual(before.task.workspaceRoot);
  expect([...after.authorizations.values()]).toEqual([...before.authorizations.values()].map(g => ({ ...g, taskId: "copy" })));
  expect(after.task.verifications).toEqual(before.task.verifications);
  expect(fs.readFileSync(after.task.piSessionFile)).toEqual(fs.readFileSync(before.task.piSessionFile).subarray(0, before.lastPiCheckpointOffset));
  expect(readLogPrefix(copy.getLogPath("copy")).entries).toEqual([...readLogPrefix(f.store.getLogPath(f.id)).entries,
    expect.objectContaining({ type: "CHECKPOINT_RESTORED", policy: "adaptive" })]);
  expect(fingerprint(after.task.workspacePath)).toEqual(fingerprint(before.task.workspacePath));
  expect(fs.readFileSync(path.join(after.task.workspacePath, "app.js"), "utf8")).toBe("after\n");
  expect(() => restoreCheckpoint(f.bundle, target, "copy")).toThrow(/exists/);
  const again = path.join(f.root, "again");
  exportCheckpoint(copy, "copy", again);
  expect(restoreCheckpoint(again, path.join(f.root, "second")).budget).toEqual(summary.budget);
});

it("rejects altered payload or metadata, extra files, links, traversal and missing records before publishing", async () => {
  const f = await fixture(0);
  f.save();
  const dest = path.join(f.root, "dest");
  const rejected = () => {
    expect(() => restoreCheckpoint(f.bundle, dest)).toThrow();
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.readdirSync(f.root).some(s => s.startsWith(".checkpoint-"))).toBe(false);
  };
  const manifest = path.join(f.bundle, "checkpoint-manifest.json");
  const data = fs.readFileSync(manifest, "utf8");
  fs.unlinkSync(manifest);
  rejected();
  fs.writeFileSync(manifest, "{");
  rejected();
  for (const mutate of [
    (m: any) => { m.budget.maxRequests++; },
    (m: any) => { m.files[0].path = "../escape"; },
    (m: any) => { m.unknown = "unexpected"; },
    (m: any) => { m.files.reverse(); },
  ]) {
    const m = JSON.parse(data);
    mutate(m);
    fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + "\n");
    rejected();
  }
  fs.writeFileSync(manifest, data);
  const extra = path.join(f.bundle, "workspace/extra");
  fs.writeFileSync(extra, "x");
  rejected();
  fs.unlinkSync(extra);
  fs.symlinkSync(f.root, extra);
  rejected();
  fs.unlinkSync(extra);
  const app = path.join(f.bundle, "workspace/app.js");
  fs.writeFileSync(app, "tamper");
  rejected();
  fs.unlinkSync(app);
  rejected();
  fs.symlinkSync(path.join(f.root, "repo/app.js"), app);
  rejected();
  fs.unlinkSync(app);
  fs.copyFileSync(path.join(f.root, "repo/app.js"), app);
  expect(() => restoreCheckpoint(f.bundle, f.store.getWorkspacePath(f.id))).toThrow();
  const link = path.join(f.root, "alias");
  fs.symlinkSync(f.root, link);
  for (const p of [link + "/dest", f.root + "/other/../dest", f.bundle + "/nested"])
    expect(() => restoreCheckpoint(f.bundle, p)).toThrow();
  expect(() => restoreCheckpoint(f.bundle, dest, "../copy")).toThrow();
  expect(() => restoreCheckpoint(link + "/bundle", dest)).toThrow();
  expect(fs.existsSync(dest)).toBe(false);
  fs.mkdirSync(dest);
  fs.symlinkSync(f.root, path.join(dest, "tasks"));
  expect(() => restoreCheckpoint(f.bundle, dest)).toThrow();
  expect(fs.readdirSync(dest)).toEqual(["tasks"]);
});

it("refuses running, unclosed containers, crash intents, escaping workspaces and torn WAL without automatic takeover", async () => {
  const f = await fixture(0);
  const lock = f.store.acquireTaskLock(f.id, "turn");
  try { expect(f.save).toThrow(/running/); } finally { f.store.releaseTaskLock(lock); }
  const link = path.join(f.store.getWorkspacePath(f.id), "link");
  fs.symlinkSync(f.root, link);
  expect(f.save).toThrow();
  fs.unlinkSync(link);
  const log = f.store.getLogPath(f.id), original = fs.readFileSync(log);
  for (const event of [
    { type: "TURN_STARTED", pid: process.pid, upstreamMode: "local_test_gateway" },
    { type: "CONTAINER_RESERVED", containerName: "starting" },
    { type: "CONTAINER_STARTED", containerId: "active" },
    { type: "ACTION_INTENT", actionSeq: 1, actionKey: "a", sideEffectClass: "external_cmd", toolName: "bash", preWorkspaceDigest: "digest" },
    { type: "RECOVERY_REQUIRED", actionSeq: 1 },
    null,
  ]) {
    fs.appendFileSync(log, event ? JSON.stringify({ ...event, timestamp: new Date().toISOString() }) + "\n" : "{");
    const bytes = fs.readFileSync(log);
    expect(f.save).toThrow();
    expect(fs.readFileSync(log)).toEqual(bytes);
    expect(fs.existsSync(f.bundle)).toBe(false);
    fs.writeFileSync(log, original);
  }
});

it("forks equal prefixes and independent policies, keeps gates, sends only one more request per fork", async () => {
  const f = await fixture();
  expect(f.count()).toBe(2);
  const { budget, walCursor, piCheckpointOffset } = f.save();
  expect(budget).toMatchObject({ maxRequests: 3, consumedRequests: 2, remainingRequests: 1 });
  const source = fingerprint(f.store.getTaskDir(f.id)), bundle = fingerprint(f.bundle);
  fs.renameSync(path.join(f.root, "repo"), path.join(f.root, "unavailable-repo"));
  for (const policy of ["fixed", "adaptive"] as const) {
    const dir = path.join(f.root, policy);
    const result = restoreCheckpoint(f.bundle, dir, undefined, policy);
    expect(result).toMatchObject({ budget, walCursor, piCheckpointOffset, taskId: f.id, policy });
    const store = new TaskStore(dir);
    const state = store.project(f.id);
    expect(state.consumedWallMs).toBe(budget.consumedWallMs);
    expect(fingerprint(state.task.workspacePath)).toEqual(fingerprint(f.store.getWorkspacePath(f.id)));
    expect(fs.readFileSync(store.getLogPath(f.id)).subarray(0, walCursor)).toEqual(fs.readFileSync(f.store.getLogPath(f.id)));
    const grant = [...state.authorizations.values()][0]!;
    const allowed = (file: string) => checkWriteAuthorization(grant, file, "write", { ...grant, authorizations: state.authorizations });
    expect(allowed("app.js")).toBe(true);
    expect(allowed("blocked.js")).toBe(false);
    expect(allowed("test/app.js")).toBe(false);
    const prior = f.count();
    const args = ["resume", f.id, "--max-requests", "100", "--timeout-sec", "999"];
    const resumed = await f.run(args, dir);
    expect(resumed.task.policy).toBe(policy);
    expect(f.count()).toBe(prior + 1);
    expect((await f.run(args, dir, 3)).task.turns.at(-1).stopReason).toBe("paused_request_limit");
    expect(f.count()).toBe(prior + 1);
    expect(store.project(f.id).reservedRequestsCount).toBe(3);
    fs.writeFileSync(path.join(state.task.workspacePath, "app.js"), "external");
    await f.run(["export-patch", f.id, "--out", path.join(dir, "candidate.diff")], dir, 2);
  }
  expect(fingerprint(f.store.getTaskDir(f.id))).toEqual(source);
  expect(fingerprint(f.bundle)).toEqual(bundle);
});

it.each(["requests", "wall"])("never refunds %s after restore, even with larger flags and no task.json", async kind => {
  const f = await fixture();
  if (kind === "requests") f.add({ type: "REQUEST_RESERVED", requestId: "unsettled", requestSeq: 3 });
  else {
    const lock = f.store.acquireTaskLock(f.id, "verify");
    try {
      f.store.append(f.id, { type: "VERIFICATION_STARTED", pid: process.pid }, new Date(Date.now() - 301000).toISOString());
      f.store.append(f.id, { type: "VERIFICATION_RECORDED", record: f.store.load(f.id).verifications[0]! });
    } finally { f.store.releaseTaskLock(lock); }
  }
  const { budget } = f.save();
  expect(budget).toMatchObject(kind === "requests" ? { remainingRequests: 0, unsettledRequests: 1 } : { remainingWallMs: 0 });
  const target = path.join(f.root, "fork");
  expect(restoreCheckpoint(f.bundle, target).budget).toEqual(budget);
  fs.unlinkSync(new TaskStore(target).getTaskFilePath(f.id));
  const resumed = await f.run(["resume", f.id, "--max-requests", "500", "--timeout-sec", "900"], target, 3);
  expect(resumed.task.turns.at(-1).stopReason).toBe(kind === "requests" ? "paused_request_limit" : "paused_timeout");
  expect(f.count()).toBe(2);
});

it("aligns a partial Pi record and refuses sensitive payloads and unsafe Git configuration", async () => {
  const f = await fixture(0);
  const session = Buffer.from('{"line":"✓"}\n{"partial"');
  fs.writeFileSync(f.store.getPiSessionPath(f.id), session);
  f.add({ type: "PI_CHECKPOINT_ALIGNED", resultRef: "accepted:1", piCheckpointOffset: session.length });
  const ws = f.store.getWorkspacePath(f.id);
  const config = path.join(ws, ".git/config");
  const clean = fs.readFileSync(config);
  fs.appendFileSync(config, "\n[include]\n path = ../untrusted\n");
  expect(f.save).toThrow(/Git configuration/);
  fs.writeFileSync(config, clean);
  fs.appendFileSync(f.store.getPiSessionPath(f.id), "\n");
  const file = path.join(ws, "synthetic.txt");
  fs.writeFileSync(file, "Bearer dummy-only-synthetic");
  expect(f.save).toThrow(/Sensitive/);
  fs.unlinkSync(file);
  const expected = session.indexOf(10) + 1;
  expect(f.save().piCheckpointOffset).toBe(expected);
  const target = path.join(f.root, "copy");
  const result = restoreCheckpoint(f.bundle, target);
  expect(fs.readFileSync(result.task.piSessionFile)).toEqual(session.subarray(0, expected));
  expect(new TaskStore(target).project(f.id).lastPiCheckpointOffset).toBe(expected);
});

it("records the unique reader name before launch and atomically hands off to the real ID", async () => {
  const f = await fixture();
  const entries = readLogPrefix(f.store.getLogPath(f.id)).entries;
  const index = entries.findIndex(e => e.type === "CONTAINER_RESERVED");
  expect(index).toBeGreaterThan(0);
  expect(entries[index + 1]).toMatchObject({ type: "CONTAINER_STARTED", reservedName: expect.any(String) });
  const request = entries.findIndex(e => e.type === "REQUEST_RESERVED");
  expect(request).toBeGreaterThan(index + 1);
  f.add({ type: "CONTAINER_RESERVED", containerName: "unique-reader" });
  expect([...f.store.project(f.id).activeContainers]).toEqual(["unique-reader"]);
  const stopped: string[] = [];
  const owner = new TaskStore(f.root, id => stopped.push(id));
  const lock = owner.acquireTaskLock(f.id, "recover");
  owner.releaseTaskLock(lock);
  expect(stopped).toEqual(["unique-reader"]);
  expect(owner.project(f.id).activeContainers.size).toBe(0);
});

it("requires proof of absence when a concurrent Docker removal wins", () => {
  for (const gone of [true, false]) {
    let deleting = false;
    const remove = () => quiesceContainer("reader", ([cmd]) => {
      if (cmd === "rm") deleting = true;
      if (deleting) return { status: 1, stdout: "", stderr: cmd === "inspect" && gone ? "No such object: reader" : "failed" };
      return { status: 0, stdout: "false", stderr: "" };
    });
    if (gone) expect(remove).not.toThrow();
    else expect(remove).toThrow(/remove stopped/);
  }
});

function wrapper(mode: "fixed" | "adaptive", args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    execFile(path.resolve("scripts/hargent-" + mode + ".sh"), args, { env }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

it("R1 preserves every tool result and the final answer without a retry on source and both forks", async () => {
  const f = await fixture(6, "retry-missing");
  const original = fs.readFileSync(f.store.getPiSessionPath(f.id));
  const summary = f.save();
  const archived = fs.readFileSync(path.join(f.bundle, "pi-session.jsonl"));
  const observations = [];
  for (const policy of ["source", "fixed", "adaptive"] as const) {
    const root = policy === "source" ? f.root : path.join(f.root, policy);
    if (policy !== "source") restoreCheckpoint(f.bundle, root, f.id, policy);
    const store = new TaskStore(root);
    const before = f.count();
    await f.run(["resume", f.id], root);
    const intents = readLogPrefix(store.getLogPath(f.id)).entries.filter(e => e.type === "ACTION_INTENT" && e.toolName === "write");
    observations.push({ policy, requests: f.count() - before, writes: intents.length,
      missing: f.histories.slice(before).filter(h => JSON.stringify(h).includes("No result provided")).length,
      content: fs.readFileSync(path.join(store.getWorkspacePath(f.id), "app.js"), "utf8") });
  }
  expect(observations).toEqual(["source", "fixed", "adaptive"].map(policy =>
    ({ policy, requests: 1, writes: 1, missing: 0, content: "after\n" })));
  expect(f.histories.every(h => !JSON.stringify(h).includes("No result provided"))).toBe(true);
  expect(summary.piCheckpointOffset).toBe(original.length);
  expect(archived.equals(original)).toBe(true);
  const messages = archived.toString().trimEnd().split("\n").map(s => JSON.parse(s).message).filter(Boolean);
  expect(messages.filter(m => m.role === "toolResult").map(m => m.toolCallId)).toEqual(["call_read", "call"]);
  expect(messages.at(-1)).toMatchObject({ role: "assistant", content: expect.arrayContaining([expect.objectContaining({ text: "Done." })]) });
  const ends = readLogPrefix(f.store.getLogPath(f.id)).entries.filter(e => e.type === "TURN_ENDED");
  expect(ends[0]).toMatchObject({ piCheckpointOffset: original.length });
  expect(ends[1]).toMatchObject({ piCheckpointOffset: fs.statSync(f.store.getPiSessionPath(f.id)).size });
});

it("R1 preserves a complete tool-free session and its prior assistant text on resume", async () => {
  const f = await fixture(4, "text");
  const original = fs.readFileSync(f.store.getPiSessionPath(f.id));
  expect(original.length).toBeGreaterThan(0);
  const saved = f.save();
  const root = path.join(f.root, "copy");
  const restored = restoreCheckpoint(f.bundle, root);
  const bytes = fs.readFileSync(restored.task.piSessionFile);
  await f.run(["resume", f.id], root);
  expect(f.histories).toHaveLength(2);
  expect(f.histories[1]!.some(m => m.role === "assistant" && JSON.stringify(m.content).includes("Previous answer ✓ 87342"))).toBe(true);
  expect(saved.piCheckpointOffset).toBe(original.length);
  expect(fs.readFileSync(path.join(f.bundle, "pi-session.jsonl")).equals(original)).toBe(true);
  expect(bytes.equals(original)).toBe(true);
});

it.each(["write", "text"] as const)("R1 fails closed on legacy %s WAL without a complete Pi boundary", async behavior => {
  const f = await fixture(4, behavior);
  const wal = f.store.getLogPath(f.id);
  const entries = readLogPrefix(wal).entries;
  const commit = entries.find(e => e.type === "ACTION_COMMITTED" && e.piCheckpointOffset > 0);
  const offset = commit?.type === "ACTION_COMMITTED" ? commit.piCheckpointOffset : 0;
  const raw = fs.readFileSync(f.store.getPiSessionPath(f.id));
  expect(raw.length).toBeGreaterThan(offset);
  if (behavior === "write") {
    expect(raw.subarray(0, offset).toString()).toContain('"type":"toolCall"');
    expect(raw.subarray(offset).toString()).toContain('"role":"toolResult"');
  } else expect(offset).toBe(0);
  fs.writeFileSync(wal, entries.map(e => JSON.stringify(e.type === "TURN_ENDED" ? { ...e, piCheckpointOffset: undefined } : e)).join("\n") + "\n");
  for (const bytes of [raw, raw.subarray(0, offset)]) {
    fs.writeFileSync(f.store.getPiSessionPath(f.id), bytes);
    const result = await runBuiltCli(["checkpoint", "export", f.id, "--out", f.bundle, "--state-dir", f.root], f.env);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Pi .*checkpoint|Pi .*session/i);
    expect(fs.existsSync(f.bundle)).toBe(false);
  }
});

it("R1 rejects mid-record, malformed or incomplete committed Pi history on export and restore", async () => {
  const f = await fixture(4);
  const pi = f.store.getPiSessionPath(f.id);
  const raw = fs.readFileSync(pi);
  const wal = f.store.getLogPath(f.id);
  const entries = readLogPrefix(wal).entries;
  const lines = raw.toString().trimEnd().split("\n");
  const assistant = lines.findIndex(s => JSON.parse(s).message?.role === "assistant");
  const prefix = (end: number) => Buffer.from(lines.slice(0, end).join("\n") + "\n");
  const dangling = prefix(assistant + 1);
  f.save();
  const target = path.join(f.root, "bad");
  for (const bytes of [dangling, prefix(lines.length - 1), raw.subarray(0, -1), Buffer.concat([raw, Buffer.from("{\n")]),
    Buffer.from(raw.toString().replace('"toolCallId":"call"', '"toolCallId":"different"'))]) {
    const log = entries.map(e => JSON.stringify(e.type === "TURN_ENDED" ? { ...e, piCheckpointOffset: bytes.length } : e)).join("\n") + "\n";
    for (const dir of [f.store.getTaskDir(f.id), f.bundle]) {
      fs.writeFileSync(path.join(dir, "pi-session.jsonl"), bytes);
      fs.writeFileSync(path.join(dir, "action-log.jsonl"), log);
    }
    expect(() => exportCheckpoint(f.store, f.id, target)).toThrow(/Pi /);
    expect(() => restoreCheckpoint(f.bundle, target)).toThrow(/Pi /);
    expect(fs.existsSync(target)).toBe(false);
  }
});

it("R1 wrappers select the requested policy before the end-of-options delimiter", async () => {
  const f = await fixture(5, "text");
  for (const mode of ["adaptive", "fixed"] as const) {
    const n = f.count();
    const result = await wrapper(mode, ["resume", "--state-dir", f.root, "--json", "--", f.id], f.env);
    expect(result.code, result.stderr).toBe(0);
    expect(f.count()).toBe(n + 1);
    expect(readLogPrefix(f.store.getLogPath(f.id)).entries.filter(e => e.type === "TURN_STARTED").at(-1)).toMatchObject({ policy: mode });
    expect(JSON.parse(result.stdout).task.policy).toBe(mode);
  }
});

it("R1 rejects policy overrides and duplicates before requests and task mutation", async () => {
  const f = await fixture(30, "text");
  const args = ["--state-dir", f.root, "--json", "--", f.id];
  const original = fingerprint(f.store.getTaskDir(f.id));
  for (const mode of ["fixed", "adaptive"] as const) {
    for (const value of ["fixed", "adaptive"]) {
      for (const option of [["--policy", value], ["--policy=" + value]]) {
        for (const argv of [[...option, "resume"], ["resume", ...option]]) {
          const result = await wrapper(mode, [...argv, ...args], f.env);
          expect(result.code).toBeGreaterThan(0);
          expect(result.stderr).toContain("--policy");
        }
        const result = await runBuiltCli(["resume", "--policy", mode, ...option, ...args], f.env);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("Duplicate --policy");
      }
    }
  }
  for (const argv of [["resume", "--policy"], ["resume", "--policy=invalid"], ["resume", "--policy="],
    ["--policy=fixed", "resume", "--policy", "adaptive"], ["--policy", "fixed", "resume", "--policy=fixed"]]) {
    const result = await runBuiltCli([...argv, ...args], f.env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--policy");
  }
  expect(f.count()).toBe(1);
  expect(fingerprint(f.store.getTaskDir(f.id))).toEqual(original);
});

it("R1 wrappers inject only for turn commands and pass through checkpoint overrides and positional data", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "node"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const env = { PATH: dir + ":/usr/bin:/bin" };
  for (const mode of ["fixed", "adaptive"] as const) {
    for (const cmd of ["start", "continue", "review", "resume", "inspect", "checkpoint", "recover", "pause", "abort", "export-patch", "verify", "adopt", "--help"]) {
      const tail = cmd === "checkpoint" ? ["restore", "--policy=adaptive"] : ["--json", "--", "a b", "--policy=fixed"];
      const result = await wrapper(mode, [cmd, ...tail], env);
      expect(result.code).toBe(0);
      const injected = ["start", "continue", "review", "resume"].includes(cmd) ? ["--policy", mode] : [];
      expect(result.stdout.trimEnd().split("\n")).toEqual([path.resolve("dist/packages/cli/src/bin.js"), cmd, ...injected, ...tail]);
    }
  }
});
