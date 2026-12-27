import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkWriteAuthorization, issueWriteAuthorizationGrant, TaskStore, type TaskRecord,
} from "../packages/core/src/index.js";
import { DurableActions } from "../packages/cli/src/durable-actions.js";
import { createIsolatedBashOperations, startSandboxContainer } from "../packages/cli/src/docker-sandbox.js";
import { computeCodeTreeDigest, createControlledWorkspace } from "../packages/cli/src/workspace-manager.js";
import { pinRoot } from "../packages/cli/src/pre-image.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { runBuiltCli } from "./cli-offline-fixture.js";

const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr2-"));
  cleanup.push(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

const app = "src/app.ts";
const protectedPaths = ["test/app.test.js", "pnpm-lock.yaml", ".github/workflows/ci.yml", ".git/HEAD"];
function repo(root: string) {
  const dir = path.join(root, "repo");
  for (const [file, data] of Object.entries({
    [app]: "original", "test/app.test.js": "require('node:test')('ok', () => {});",
    "pnpm-lock.yaml": "lock", ".github/workflows/ci.yml": "workflow",
  })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), data);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  return dir;
}

function fixture(readOnlyTurn = false, allowGlobs = ["**"]) {
  const root = temp();
  const store = new TaskStore(root);
  const taskId = "write";
  const ws = store.getWorkspacePath(taskId);
  const created = createControlledWorkspace({ sourceRepoPath: repo(root), workspacePath: ws });
  const now = new Date().toISOString();
  const task: TaskRecord = {
    ...created, readOnlyTurn, writePolicy: { allowGlobs }, workspaceRoot: pinRoot(ws),
    schemaVersion: 1, taskId, title: "test", createdAt: now, updatedAt: now, status: "created",
    lastKnownWorkspaceFingerprint: created.initialDigest, dockerImage: image, containerWorkdir: "/workspace",
    model: "deepseek-flash", requiredEffort: "max", upstreamMode: "local_test_gateway", copyDeps: false,
    requirements: [{ id: "R1", turn: 1, kind: "initial", text: "code", status: "active", addedAt: now }],
    turns: [], verifications: [], protocolViolationsTotal: 0, piSessionFile: store.getPiSessionPath(taskId), notes: [],
  };
  store.save(task);
  const lock = store.acquireTaskLock(taskId, "turn");
  let held = true;
  const release = () => { if (held) store.releaseTaskLock(lock); held = false; };
  cleanup.push(release);
  const actions = new DurableActions(store, task);
  const tools = actions.writer.tools().map(t => actions.wrap(t, []));
  const run = (name: string, file: string, args = {}) =>
    tools.find(t => t.name === name)!.execute(name, { path: file, ...args }, undefined, undefined, {} as never);
  const write = (file: string, args = {}) => run("write", file, { content: "updated", ...args });
  return { root, store, taskId, ws, run, write, release, state: () => store.project(taskId) };
}

describe("PR 2 host authorization", () => {
  it("intersects crossing globs and enforces immutable host limits, task, baseline, version and operation", () => {
    const context = { taskId: "id", baseTreeSha: "base", specVersion: 1, readOnlyTurn: false };
    const grant = issueWriteAuthorizationGrant({ ...context,
      proposal: { proposedGlobs: ["**/*.ts"], operations: ["edit"], rationale: "change code" },
      hostPolicy: { allowGlobs: ["src/**"], denyGlobs: ["src/private/**"] },
    });
    const authorizations = new Map([[grant.grantId, grant]]);
    const current = { ...context, authorizations };
    expect(Object.isFrozen(grant.operations)).toBe(true);
    expect(checkWriteAuthorization(grant, app, "edit", current)).toBe(true);
    for (const file of ["src/plain.js", "outside.ts", "src/private/a.ts", "src/a.spec.ts", "src/../other.ts"])
      expect(checkWriteAuthorization(grant, file, "edit", current)).toBe(false);
    expect(checkWriteAuthorization(grant, app, "write", current)).toBe(false);
    for (const mismatch of [{ taskId: "other" }, { baseTreeSha: "new" }, { specVersion: 2 }, { readOnlyTurn: true }])
      expect(checkWriteAuthorization(grant, app, "edit", { ...current, ...mismatch })).toBe(false);
    authorizations.clear();
    expect(checkWriteAuthorization(grant, app, "edit", current)).toBe(false);
  });

  it("rejects out-of-scope literal proposals and malformed paths before intent", async () => {
    const f = fixture(false, ["src/**"]);
    const before = computeCodeTreeDigest(f.ws);
    for (const file of ["new.txt", "../escape", "/outside", "src/../x", "src//x", "", "src/a\0b",
      "src/a/", "src/./a", "src/a\\b", "/workspace//src/a", "/workspace-other/src/a"])
      await expect(f.write(file)).rejects.toThrow(/DENIED/);
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
    await f.write("src/a.ts");
    const grantId = [...f.state().authorizations.keys()][0];
    await expect(f.write("src/b.ts", { grantId })).rejects.toThrow(/DENIED/);
    expect(fs.existsSync(path.join(f.ws, "src/b.ts"))).toBe(false);
    expect(f.state().lastActionSeq).toBe(1);
    await f.run("authorized_delete", "src/a.ts");
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
  });

  it("never grants protected targets, including case variants, even after inspection", async () => {
    const f = fixture();
    const before = computeCodeTreeDigest(f.ws);
    for (const file of protectedPaths) {
      const target = path.join(f.ws, file);
      const prior = fs.readFileSync(target);
      if (!file.startsWith(".git/")) await f.run("read", file);
      await expect(f.write(file)).rejects.toThrow(/DENIED/);
      await expect(f.run("authorized_delete", file)).rejects.toThrow(/DENIED/);
      expect(fs.readFileSync(target)).toEqual(prior);
    }
    for (const name of ["pkg/TESTS/test.ts", "pkg/Cargo.lock", "x.spec.js", ".GitHub/workflows/test", ".GIT/HEAD"])
      await expect(f.write(name)).rejects.toThrow(/DENIED/);
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
    expect(f.state().authorizations.size).toBe(0);
  });

  it("requires a successful explicit read, rejects stale bytes and never treats edit's own read as inspection", async () => {
    const f = fixture();
    const file = path.join(f.ws, app);
    const expectedPreReadSha256 = createHash("sha256").update("original").digest("hex");
    const edits = [{ oldText: "original", newText: "next" }];
    await expect(f.run("edit", app, { edits })).rejects.toThrow(/READ_REQUIRED/);
    await expect(f.write(app, { expectedPreReadSha256 })).rejects.toThrow(/READ_REQUIRED/);
    await expect(f.run("authorized_delete", app)).rejects.toThrow(/READ_REQUIRED/);
    await f.run("read", app);
    await expect(f.write(app, { createOnly: true })).rejects.toThrow(/CREATE_CONFLICT/);
    await expect(f.write(app, { expectedPreReadSha256: "wrong" })).rejects.toThrow(/STALE_READ/);
    fs.writeFileSync(file, "elsewhere");
    await expect(f.write(app, { expectedPreReadSha256 })).rejects.toThrow(/STALE_READ/);
    await expect(f.run("authorized_delete", app)).rejects.toThrow(/STALE_READ/);
    expect(fs.readFileSync(file, "utf8")).toBe("elsewhere");
    expect(f.state().lastActionSeq).toBe(0);
  });

  it("serializes Pi tools and aliases, advances read hashes after commit, and fences unlocked writes", async () => {
    const f = fixture();
    const edits = [{ oldText: "original", newText: "next" }];
    await Promise.all([f.run("read", app), f.run("authorized_edit", app, { edits }),
      f.run("authorized_write", app, { content: "last" }), f.write("nested/dir/new.ts", { createOnly: true })]);
    expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("last");
    await f.run("authorized_delete", app);
    expect(fs.existsSync(path.join(f.ws, app))).toBe(false);
    const commits = [...f.state().committedByActionKey.values()];
    expect(commits.map(c => c.actionSeq)).toEqual([1, 2, 3, 4]);
    for (const c of commits) {
      expect(c.intent).toMatchObject({ sideEffectClass: "workspace_write", grantId: expect.any(String),
        preImageRef: { preImageSha256: expect.any(String) }, preWorkspaceDigest: expect.any(String) });
      expect(c.postWorkspaceDigest).not.toBe(c.intent.preWorkspaceDigest);
      expect(fs.existsSync(path.join(f.store.getTaskDir(f.taskId), c.resultRef))).toBe(true);
    }
    f.release();
    await expect(f.write("unlocked")).rejects.toThrow();
  });

  it("issues no grants for a read-only task", async () => {
    const f = fixture(true);
    await f.run("read", app);
    const before = computeCodeTreeDigest(f.ws);
    await expect(f.write("new")).rejects.toThrow(/READ_ONLY/);
    await expect(f.run("authorized_delete", app)).rejects.toThrow(/READ_ONLY/);
    expect(f.state().authorizations.size).toBe(0);
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
  });

  it.each(["root", "replacement", "parent", "leaf"])("refuses a %s swap before write or delete", async swap => {
    const f = fixture();
    await f.run("read", app);
    const victim = path.join(f.ws, swap === "parent" ? "src" : swap === "leaf" ? app : "");
    const other = path.join(f.root, "moved");
    fs.renameSync(victim, other);
    if (swap === "replacement") fs.cpSync(other, victim, { recursive: true });
    else fs.symlinkSync(other, victim);
    await expect(f.write(app)).rejects.toThrow(/SYMLINK_ESCAPE/);
    await expect(f.run("authorized_delete", app)).rejects.toThrow(/SYMLINK_ESCAPE/);
    expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("original");
    expect(f.state().lastActionSeq).toBe(0);
  });

  it("rejects baseline drift within a running turn and never treats a failed read as inspection", async () => {
    const f = fixture();
    await expect(f.run("read", app, { offset: 999 })).rejects.toThrow();
    await expect(f.write(app)).rejects.toThrow(/CREATE_CONFLICT|READ_REQUIRED/);
    await f.run("read", app);
    execFileSync("git", ["-C", f.ws, "commit", "--allow-empty", "-qm", "outside"]);
    await expect(f.write(app)).rejects.toThrow(/WORKSPACE_DIVERGED/);
    expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("original");
    expect(f.state().lastActionSeq).toBe(0);
  });

  it.each(["CREATE_CONFLICT", "STALE_READ"])("removes staging on a post-staging %s without overwriting concurrent bytes", async conflict => {
    const f = fixture();
    const rel = conflict === "CREATE_CONFLICT" ? "src/new.ts" : app;
    const file = path.join(f.ws, rel);
    if (rel === app) await f.run("read", app);
    const staged = () => fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(".hargent-"));
    const chmod = fs.fchmodSync;
    vi.spyOn(fs, "fchmodSync").mockImplementationOnce((fd, mode) => {
      chmod(fd, mode);
      expect(staged()).toHaveLength(1);
      fs.writeFileSync(file, "concurrent bytes", { flag: rel === app ? "w" : "wx" });
    });
    await expect(f.write(rel)).rejects.toThrow(conflict);
    expect(staged()).toHaveLength(0);
    expect(fs.readFileSync(file, "utf8")).toBe("concurrent bytes");
    expect(f.state().awaitingRecoveryDecision).toBe(true);
  });

  it.each(["mkdir", "write", "link", "rename"])("cleans staging and permits verified rollback after %s failure", async stage => {
    const f = fixture();
    const before = computeCodeTreeDigest(f.ws);
    const rel = stage === "rename" ? app : "new/dir/file";
    await f.run("read", app);
    const fail = () => { throw new Error("injected " + stage); };
    if (stage === "mkdir") {
      const mkdir = fs.mkdirSync;
      vi.spyOn(fs, "mkdirSync").mockImplementation((dir, opts) =>
        dir === path.join(f.ws, "new/dir") ? fail() : mkdir(dir, opts));
    } else if (stage === "write") {
      const write = fs.writeFileSync;
      vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) =>
        typeof file === "number" && data === "updated" ? fail() : write(file, data, opts));
    } else {
      const publish = stage === "link" ? "linkSync" : "renameSync";
      const original = fs[publish];
      vi.spyOn(fs, publish).mockImplementation((src, dst) =>
        dst === path.join(f.ws, rel) ? fail() : original(src, dst));
    }
    await expect(f.write(rel)).rejects.toThrow("injected " + stage);
    vi.restoreAllMocks();
    expect(fs.readdirSync(f.ws, { recursive: true, withFileTypes: true }).some(e => e.name.startsWith(".hargent-"))).toBe(false);
    expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("original");
    if (rel !== app) expect(fs.existsSync(path.join(f.ws, rel))).toBe(false);
    f.release();
    new HargentTaskService(f.root).recoverTask(f.taskId, "rollback_pre_intent");
    expect(fs.existsSync(path.join(f.ws, "new"))).toBe(false);
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
  });

  it("can roll back interruption between publishing a new path and unlinking its staging name", async () => {
    const f = fixture();
    const unlink = fs.unlinkSync;
    const interrupted = vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
      if (String(file).startsWith(path.join(f.ws, ".hargent-"))) throw new Error("interrupted");
      unlink(file);
    });
    await expect(f.write("created")).rejects.toThrow("interrupted");
    interrupted.mockRestore();
    f.release();
    expect(fs.statSync(path.join(f.ws, "created")).nlink).toBe(2);
    const service = new HargentTaskService(f.root);
    service.recoverTask(f.taskId, "rollback_pre_intent");
    expect(fs.existsSync(path.join(f.ws, "created"))).toBe(false);
    expect(fs.readdirSync(f.ws).some(name => name.startsWith(".hargent-"))).toBe(false);
  });

  it.each(["overwrite", "create", "delete"])("restores %s after interruption before receipt", async mode => {
    const f = fixture();
    const before = computeCodeTreeDigest(f.ws);
    await f.run("read", app);
    const append = f.store.append.bind(f.store);
    vi.spyOn(f.store, "append").mockImplementation((id, event, timestamp) => {
      if (event.type === "ACTION_COMMITTED") throw new Error("interrupted");
      return append(id, event, timestamp);
    });
    await expect(mode === "delete" ? f.run("authorized_delete", app)
      : f.write(mode === "create" ? "new/dir/app.ts" : app)).rejects.toThrow("interrupted");
    expect(computeCodeTreeDigest(f.ws)).not.toBe(before);
    expect(f.state().awaitingRecoveryDecision).toBe(true);
    f.release();
    const result = await runBuiltCli(["recover", f.taskId, "--rollback-pre-intent", "--state-dir", f.root]);
    expect(result.code, result.stderr).toBe(0);
    expect(computeCodeTreeDigest(f.ws)).toBe(before);
    expect(fs.existsSync(path.join(f.ws, "new"))).toBe(false);
  });
});

it.each(["bash", "verify"])("retains the %s mount if Docker disconnects during init until confirmed takeover", async kind => {
  const f = fixture();
  const { taskId, store, root } = f;
  const service = new HargentTaskService(root);
  const snapshotRoot = path.join(store.getTaskDir(taskId), "shell-copies");
  const read = (name: string) => fs.readFileSync(path.join(root, name), "utf8").trim();
  // This Docker double never runs the supplied command. Refuse removal if the copy vanished early.
  fs.writeFileSync(path.join(root, "docker"), `#!/bin/sh
cd "$(dirname "$0")" || exit 1
echo "$1" >> calls
case "$1" in
  info|image|start) exit 0 ;;
  create) while [ "$1" != "-v" ]; do shift || exit 1; done
          echo "$2" | cut -d: -f1 > mount; echo mock-id ;;
  exec) echo 'daemon disconnected' >&2; exit 1 ;;
  kill|inspect) [ -f reconnected ] || { echo 'daemon disconnected' >&2; exit 1; }
                if [ "$1" = inspect ]; then echo false; fi ;;
  rm) test -f "$(cat mount)/src/app.ts" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
  cleanup.push(() => vi.unstubAllEnvs());
  if (kind === "verify") f.release();
  const launch = kind === "verify" ? service.verifyTask({ taskId, command: "true" }) :
    createIsolatedBashOperations({ taskId, image, snapshotRoot, workspacePath: f.ws, containers: {
      started: containerId => store.append(taskId, { type: "CONTAINER_STARTED", containerId }),
      stopped: containerId => store.append(taskId, { type: "CONTAINER_STOPPED", containerId, reason: "shutdown", quiesced: true }),
    } }).exec("true", "/workspace", { onData: () => {} });
  await expect(launch).rejects.toThrow("Cannot prove container mock-id stopped");
  f.release();
  expect(read("calls").split("\n").slice(-5)).toEqual(["create", "start", "exec", "kill", "inspect"]);
  expect([...f.state().activeContainers]).toEqual(["mock-id"]);
  const mount = read("mount");
  expect(path.dirname(path.dirname(mount))).toBe(snapshotRoot);
  expect(fs.readFileSync(path.join(mount, app), "utf8")).toBe("original");

  // No verification command ran. The next task writer takes over the recorded container.
  const takeover = () => service.exportPatch(taskId, { outPath: path.join(root, "draft.diff"), allowUnready: true });
  expect(takeover).toThrow("Cannot prove container mock-id stopped");
  expect(fs.existsSync(mount)).toBe(true);
  fs.writeFileSync(path.join(root, "reconnected"), "");
  takeover();
  expect(read("calls").split("\n").slice(-3)).toEqual(["kill", "inspect", "rm"]);
  expect(f.state().activeContainers.size).toBe(0);
  expect(fs.existsSync(snapshotRoot)).toBe(false);
});

it("keeps an empty parent stable across consecutive verify mounts", async () => {
  const f = fixture();
  f.release();
  const service = new HargentTaskService(f.root);
  const copies = path.join(f.store.getTaskDir(f.taskId), "shell-copies");
  const verify = async () => {
    const result = await service.verifyTask({ taskId: f.taskId, command: "node --test test/app.test.js" });
    expect(result.assessment.verificationState).toBe("verified_current");
    expect(fs.readdirSync(copies)).toEqual([]);
  };
  await verify();
  const fd = fs.openSync(copies, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await verify();
    expect(fs.statSync(copies).ino).toBe(fs.fstatSync(fd).ino);
  } finally { fs.closeSync(fd); }
});

it("sweeps the private verify snapshot only after stopping the container on SIGKILL takeover", async () => {
  const f = fixture();
  f.release();
  const copies = path.join(f.store.getTaskDir(f.taskId), "shell-copies");
  const child = spawn(process.execPath, [path.resolve("dist/packages/cli/src/bin.js"), "verify", f.taskId,
    "--cmd", "sleep 60", "--state-dir", f.root, "--json"], { stdio: "ignore", env: { ...process.env, TMPDIR: f.root } });
  const done = once(child, "exit");
  cleanup.push(() => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    for (const id of f.state().activeContainers) spawnSync("docker", ["rm", "-f", id]);
  });
  const started = () => f.store.readEvents(f.taskId).find(e => e.type === "verification_started");
  await vi.waitFor(() => expect(started()).toBeDefined(), { timeout: 20000 });
  expect(child.kill("SIGKILL")).toBe(true);
  expect((await done)[1]).toBe("SIGKILL");
  const ids = [...f.state().activeContainers];
  expect(ids).toHaveLength(1);
  const snapshot = path.join(copies, String(started()!.details.snapshotName), "workspace");
  const inspect = JSON.parse(execFileSync("docker", ["inspect", ids[0]!], { encoding: "utf8" }))[0];
  expect(inspect.State.Running).toBe(true);
  expect(inspect.Mounts).toContainEqual(expect.objectContaining({ Destination: "/workspace", Source: snapshot }));
  const busy = new HargentTaskService(f.root, () => { throw new Error("still running"); });
  expect(() => busy.recoverTask(f.taskId, "accept_current")).toThrow("still running");
  expect(fs.readFileSync(path.join(snapshot, app), "utf8")).toBe("original");
  const result = await runBuiltCli(["recover", f.taskId, "--accept-current", "--state-dir", f.root]);
  expect(result.code, result.stderr).toBe(0);
  expect(f.state().activeContainers.size).toBe(0);
  expect(spawnSync("docker", ["inspect", ids[0]!], { encoding: "utf8" }).stderr).toMatch(/no such object/i);
  expect(fs.existsSync(copies)).toBe(false);
  expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("original");
});

it("uses a read-only localizer and a new, disposable writable copy for every command", async () => {
  const ws = temp();
  const files = 1200;
  let bytes = 0;
  for (let i = 0; i < files; i++) {
    const rel = i === 0 ? app : i === 1 ? "cache.test.js" : `packages/p${i % 20}/src/file-${i}.ts`;
    const data = i === 1 ? `
      const fs = require("fs");
      require("node:test")("build caches", () => {
        for (const dir of ["__pycache__", ".pytest_cache", "node_modules/.cache", "dist", "coverage"]) {
          fs.mkdirSync(dir, { recursive:true });
          fs.writeFileSync(dir + "/cache", "data");
        }
      });` : Array.from({ length: 8 }, (_, n) => `export const value${i}_${n} = ${i + n};\n`).join("");
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), data);
    bytes += Buffer.byteLength(data);
  }
  const actual = fs.readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  expect(actual).toHaveLength(files);
  expect(actual.reduce((sum, e) => sum + fs.statSync(path.join(e.parentPath, e.name)).size, 0)).toBe(bytes);
  const before = computeCodeTreeDigest(ws);
  const snapshots: { dir: string; ms: number }[] = [];
  const starts: string[] = [], stops: string[] = [];
  const sandbox = startSandboxContainer({
    taskId: "isolation", workspacePath: ws, snapshotRoot: temp(), image,
    containers: { started: id => starts.push(id), stopped: id => stops.push(id) },
    onSnapshot: (dir, ms) => snapshots.push({ dir, ms }),
  });
  cleanup.push(sandbox.stop);
  const ro = spawnSync("docker", ["exec", sandbox.containerId, "touch", "/workspace/ro-probe"], { encoding: "utf8" });
  expect(ro.status).not.toBe(0);
  expect(ro.stderr).toMatch(/read-only file system/i);
  const run = async (command: string, timeout = 10, abort = false) => {
    const controller = new AbortController();
    let text = "";
    const started = performance.now();
    const result = await sandbox.bash.exec(command, "/workspace", {
      timeout, signal: controller.signal, onData: data => {
        text += data.toString();
        if (abort && text.includes("started")) controller.abort();
      },
    });
    const totalMs = performance.now() - started;
    const last = snapshots.at(-1)!;
    expect(fs.existsSync(path.dirname(last.dir))).toBe(false);
    expect(stops.at(-1)).toBe(starts.at(-1));
    expect(spawnSync("docker", ["inspect", stops.at(-1)!], { encoding: "utf8" }).stderr).toMatch(/no such object/i);
    expect(computeCodeTreeDigest(ws)).toBe(before);
    expect(fs.existsSync(path.join(ws, "node_modules"))).toBe(false);
    return { ...result, text, totalMs };
  };
  const tests = await run("node --test cache.test.js");
  expect(tests.exitCode, tests.text).toBe(0);
  expect(tests.text).toMatch(/pass 1/);
  console.log(`PR2 snapshot files=${files} bytes=${bytes} copy_ms=${snapshots[0]!.ms.toFixed(3)} total_ms=${tests.totalMs.toFixed(3)}`);
  expect((await run("test ! -d dist && echo hacked > src/app.ts && echo hacked > new.txt")).exitCode).toBe(0);
  expect((await run("(sleep 0.2; echo bg > bg.txt) &")).exitCode).toBe(0);
  expect((await run("echo failure > failed && exit 7")).exitCode).toBe(7);
  expect((await run("echo slow > slow; sleep 10", 0.25)).exitCode).toBe(124);
  expect([130, 143]).toContain((await run("echo started; sleep 10", 10, true)).exitCode);
  sandbox.stop();
  expect(starts).toHaveLength(7);
  expect(new Set(starts)).toEqual(new Set(stops));
  expect(new Set(snapshots.map(s => s.dir)).size).toBe(6);
});

type Call = [string, Record<string, unknown>];
async function mock(onRequest?: () => void) {
  const calls: Call[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _data of req) { /* drain the local request */ }
    if (!n++) onRequest?.();
    const call = calls.shift();
    const delta = call ? { tool_calls: [{ index: 0, id: "tool_" + n, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "Done." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (chunk: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "local", choices: [{ index: 0, delta: chunk, finish_reason }] }) + "\n\n");
    send({ role: "assistant", reasoning_content: "local", ...delta }, null);
    send({}, call ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock failed");
  const upstreamUrl = "http://127.0.0.1:" + address.port;
  return { calls, upstream: { apiKey: "dummy-pr2", upstreamUrl, allowLocalUpstream: true } };
}

it("keeps the hard gate with fixed policy and both legacy switches off in the built CLI", async () => {
  const root = temp();
  const store = new TaskStore(root);
  let probe = "";
  const { calls, upstream } = await mock(() => {
    const id = fs.readdirSync(path.join(root, "tasks"))[0]!;
    const [cid] = store.project(id).activeContainers;
    probe = spawnSync("docker", ["exec", cid!, "touch", "/workspace/ro-probe"], { encoding: "utf8" }).stderr;
  });
  calls.push(["write", { path: app, content: "unread" }],
    ["read", { path: protectedPaths[0] }], ["edit", { path: protectedPaths[0], oldText: "ok", newText: "bad" }],
    ["bash", { command: "echo hacked > src/app.ts; echo hacked > new.txt" }],
    ["write", { path: "src/excluded.ts", content: "no" }],
    ["read", { path: app }], ["authorized_edit", { path: app, oldText: "original", newText: "approved" }]);
  const result = await runBuiltCli(["start", "--repo", repo(root), "--state-dir", root, "--image", image,
    "--task", "Change app", "--policy", "fixed", "--deny-write", "src/excluded.ts"],
    { HARGENT_API_KEY: upstream.apiKey, HARGENT_ALLOW_LOCAL_UPSTREAM: "1", HARGENT_UPSTREAM_URL: upstream.upstreamUrl,
      HARGENT_EXPLORATION_GOVERNOR: "off", HARGENT_CONTROL_PLANE: "off" });
  expect(result.code, result.stderr).toBe(0);
  expect(probe).toMatch(/read-only file system/i);
  const id = fs.readdirSync(path.join(root, "tasks"))[0]!;
  const { task, events, activeContainers, authorizations } = store.project(id);
  const ends = events.filter(e => e.type === "tool_end").map(e => e.details);
  expect(ends.map(e => e.isError)).toEqual([true, false, true, false, true, false, false]);
  expect(ends[3]).toMatchObject({ exitCode: 0, workspace_digest: computeCodeTreeDigest(task.source.repoPath) });
  expect(fs.readFileSync(path.join(task.workspacePath, app), "utf8")).toBe("approved");
  expect(fs.existsSync(path.join(task.workspacePath, "new.txt"))).toBe(false);
  expect(authorizations.size).toBe(1);
  expect(activeContainers.size).toBe(0);
  const entries = fs.readFileSync(store.getLogPath(id), "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(entries.filter(e => e.type === "CONTAINER_STARTED")).toHaveLength(2);
  expect(entries.filter(e => e.type === "CONTAINER_STOPPED")).toHaveLength(2);
});

it("revokes every old grant and verification on continue, review, resume --message and external adoption", async () => {
  const root = temp();
  const store = new TaskStore(root);
  const service = new HargentTaskService(root);
  const { calls, upstream } = await mock();
  const runtime = { ...upstream, enableExplorationGovernor: false };
  const fresh = (): Call[] => [["read", { path: app }], ["write", { path: app, content: "current" }]];
  calls.push(...fresh());
  const { task } = await service.startTask({ ...runtime, taskPrompt: "Update app", repoPath: repo(root), dockerImage: image });
  const { taskId, workspacePath } = task;
  for (const kind of ["followup", "review", "resume", "adopt"] as const) {
    const good = await service.verifyTask({ taskId, command: "node --test test/app.test.js" });
    expect(good.assessment.verificationState).toBe("verified_current");
    const before = store.project(taskId);
    const [grant] = before.authorizations.values();
    expect(grant?.specVersion).toBe(before.specVersion);
    if (kind === "adopt") fs.writeFileSync(path.join(workspacePath, "external"), "change");
    calls.push(["read", { path: app }], ["write", { path: app, content: "stale", grantId: grant!.grantId }], ...fresh());
    const next = await service.continueTask({ ...runtime, taskId, kind: kind === "adopt" ? "resume" : kind,
      message: kind === "adopt" ? "" : "Update " + kind, acceptExternalChanges: kind === "adopt" });
    expect(next.assessment.verificationState).toBe("stale");
    expect(next.task.turns.at(-1)?.toolErrors).toBe(1);
    const after = store.project(taskId);
    expect(after.specVersion).toBe(before.specVersion + 1);
    expect(after.authorizations.has(grant!.grantId)).toBe(false);
    expect(after.lastActionSeq).toBe(before.lastActionSeq + 1);
    expect(fs.readFileSync(path.join(workspacePath, app), "utf8")).toBe("current");
    const [updated] = after.authorizations.values();
    expect(updated?.baseTreeSha).toBe(after.task.lastAdoptedExternalChange?.adoptedDigest ?? task.workspaceBaseCommit);
    const revoked = fs.readFileSync(store.getLogPath(taskId), "utf8").trim().split("\n")
      .map(l => JSON.parse(l)).filter(e => e.type === "AUTH_REVOKED");
    expect(revoked).toHaveLength(before.specVersion);
    expect(revoked.at(-1)).toMatchObject({ specVersion: after.specVersion,
      mutation: { type: kind === "adopt" ? "EXTERNAL_CHANGE_ADOPTED" : "REQUIREMENT_ADDED" } });
  }
  for (const message of ["Investigate only", ""]) {
    calls.push(["write", { path: "not-created", content: "no" }]);
    const turn = await service.continueTask({ ...runtime, taskId, kind: "resume", message, readOnlyTurn: !!message });
    expect(turn.task.turns.at(-1)?.toolErrors).toBe(1);
    expect(store.project(taskId).authorizations.size).toBe(0);
    expect(fs.existsSync(path.join(workspacePath, "not-created"))).toBe(false);
  }
});

it("quiesces both WAL containers and removes the live shell copy on SIGTERM", async () => {
  const root = temp();
  const store = new TaskStore(root);
  const { calls, upstream } = await mock();
  calls.push(["bash", { command: "echo started > ready; sleep 30" }]);
  const child = runBuiltCli(["start", "--repo", repo(root), "--state-dir", root, "--image", image,
    "--task", "Inspect app", "--policy", "fixed", "--json"],
    { HARGENT_API_KEY: upstream.apiKey, HARGENT_ALLOW_LOCAL_UPSTREAM: "1", HARGENT_UPSTREAM_URL: upstream.upstreamUrl });
  let id = "";
  let containerIds: string[] = [];
  try {
    await vi.waitFor(() => {
      id = fs.readdirSync(path.join(root, "tasks"))[0]!;
      const copies = path.join(store.getTaskDir(id), "shell-copies");
      expect(fs.readdirSync(copies).some(dir => fs.existsSync(path.join(copies, dir, "workspace", "ready")))).toBe(true);
    }, { timeout: 20000 });
    const state = store.project(id);
    containerIds = [...state.activeContainers];
    expect(containerIds).toHaveLength(2);
    process.kill(state.task.activePid!, "SIGTERM");
  } finally {
    const result = await child;
    expect(result.code, result.stderr).toBe(2);
  }
  const after = store.project(id);
  expect(after.awaitingRecoveryDecision).toBe(true);
  expect(after.activeContainers.size).toBe(0);
  expect(fs.readdirSync(path.join(store.getTaskDir(id), "shell-copies"))).toEqual([]);
  expect(fs.existsSync(path.join(after.task.workspacePath, "ready"))).toBe(false);
  for (const cid of containerIds)
    expect(spawnSync("docker", ["inspect", cid], { encoding: "utf8" }).stderr).toMatch(/no such object/i);
});

it("does not adopt concurrent external edits at shell commit or turn end", async () => {
  const root = temp();
  const store = new TaskStore(root);
  const { calls, upstream } = await mock(() => {
    const id = fs.readdirSync(path.join(root, "tasks"))[0]!;
    fs.writeFileSync(path.join(store.getWorkspacePath(id), "outside"), "external change");
  });
  calls.push(["bash", { command: "echo check" }], ["write", { path: "unapproved", content: "no" }]);
  const service = new HargentTaskService(root);
  const { task, assessment } = await service.startTask({
    ...upstream, policy: "fixed", taskPrompt: "Update app", repoPath: repo(root), dockerImage: image,
  });
  expect(assessment.workspaceDiverged).toBe(true);
  expect(fs.existsSync(path.join(task.workspacePath, "unapproved"))).toBe(false);
  await expect(service.continueTask({ ...upstream, kind: "resume", message: "", taskId: task.taskId }))
    .rejects.toThrow(/changed outside Hargent/);
});

it("keeps export destinations outside managed workspaces, including aliased parent directories", () => {
  const f = fixture();
  f.release();
  const service = new HargentTaskService(f.root);
  const alias = path.join(f.root, "alias");
  fs.symlinkSync(f.ws, alias);
  for (const outPath of [path.join(f.ws, app), path.join(alias, "new/sub/file")]) {
    expect(() => service.exportPatch(f.taskId, { outPath, allowUnready: true })).toThrow(/outside managed tasks/);
    expect(() => service.exportSanitizedLog(f.taskId, outPath)).toThrow(/outside managed tasks/);
  }
  expect(fs.readFileSync(path.join(f.ws, app), "utf8")).toBe("original");
  expect(fs.existsSync(path.join(f.ws, "new"))).toBe(false);
});
