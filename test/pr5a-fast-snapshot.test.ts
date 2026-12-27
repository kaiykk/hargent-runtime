import { execFileSync } from "node:child_process";
import { hashes, runSnapshotBenchmark, tree } from "./pr5a-snapshot-benchmark.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createIsolatedBashOperations, runVerificationInSandbox, type StartSandboxOptions,
} from "../packages/cli/src/docker-sandbox.js";
import { computeWorkspaceDigest, createControlledWorkspace } from "../packages/cli/src/workspace-manager.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { pinRoot } from "../packages/cli/src/pre-image.js";
import { TaskStore } from "../packages/core/src/index.js";

const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
const dockerTest = it.skipIf(process.env.HARGENT_OFFLINE_ONLY === "1");
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr5a-io-"));
  roots.push(root);
  return root;
}

function write(file: string, content: string, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function fixture(layout: "pnpm" | "flat", disableCow = false) {
  const root = temp();
  const workspacePath = path.join(root, "workspace");
  const modules = path.join(workspacePath, "node_modules");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspacePath, encoding: "utf8" }).trim();
  write(path.join(workspacePath, ".gitignore"), "/node_modules/\n");
  write(path.join(workspacePath, "src/main"), "original");
  write(path.join(workspacePath, "src/delete"), "present");
  write(path.join(workspacePath, "packages/local/index.js"), "module.exports = 40");
  write(path.join(workspacePath, "package.json"), '{"type":"commonjs"}');
  write(path.join(workspacePath, "check.test.mjs"), `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import pkg from 'pkg';
    import local from '@scope/local';
    test("ESM and CJS", () => { assert.equal(pkg, 42); assert.equal(local, 40); });`);
  fs.mkdirSync(path.join(modules, "@scope"), { recursive: true });
  fs.symlinkSync("../../packages/local", path.join(modules, "@scope/local"));
  fs.symlinkSync("../packages/local", path.join(modules, "local"));
  const packages = layout === "pnpm" ? path.join(modules, ".pnpm/pkg/node_modules") : modules;
  write(path.join(packages, "other/index.js"), "module.exports = 2");
  write(path.join(packages, "pkg/index.js"), "module.exports = require('other') + require('@scope/local')");
  if (layout === "pnpm") fs.symlinkSync(".pnpm/pkg/node_modules/pkg", path.join(modules, "pkg"));
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  const options = { workspacePath, taskId: "snapshot", image, snapshotRoot: path.join(root, "shell-copies"), disableCow };
  const workspaceBaseCommit = git("rev-parse", "HEAD");
  const verify = (command: string, overrides: Partial<StartSandboxOptions> = {}) => runVerificationInSandbox({
    ...options, ...overrides, command, verificationId: "v-1", workspaceBaseCommit, requirementsDigest: "req",
    workspaceDigest: computeWorkspaceDigest(options.workspacePath, workspaceBaseCommit),
  });
  return { root, modules, options, git, verify };
}

async function bash(options: StartSandboxOptions, command: string, signal?: AbortSignal) {
  let output = "";
  const result = await createIsolatedBashOperations(options).exec(command, options.containerWorkdir ?? "/workspace", {
    onData: data => { output += data.toString(); }, signal,
  });
  return { ...result, output };
}

const editSource = "echo edit > src/main && touch src/new && rm src/delete";
function observeBinds(binds: string[][]) {
  return {
    started(id: string) {
      binds.push(JSON.parse(execFileSync("docker", ["inspect", "-f", "{{json .HostConfig.Binds}}", id], { encoding: "utf8" })));
    },
    stopped() {},
  };
}

const cacheWrites = `
  for dir in .cache .vite .vite-temp; do
    mkdir -p node_modules/$dir
    echo ok > node_modules/$dir/probe.json
    cat node_modules/$dir/probe.json
  done`;

for (const disableCow of [false, true]) {
  for (const layout of ["pnpm", "flat"] as const) {
    dockerTest(`${layout} disableCow=${disableCow}: read-only packages and disposable caches, links, sources and descendants`, async () => {
      const { root, modules, options, verify } = fixture(layout, disableCow);
      const outside = path.join(root, "outside");
      write(outside, "host");
      const before = hashes(options.workspacePath);
      const binds: string[][] = [];
      const containers = observeBinds(binds);
      const unchanged = () => {
        expect(hashes(options.workspacePath)).toEqual(before);
        expect(fs.readFileSync(outside, "utf8")).toBe("host");
        expect(fs.existsSync(path.join(modules, ".cache"))).toBe(false);
        expect(fs.readdirSync(options.snapshotRoot)).toEqual([]);
      };
      const result = await bash({ ...options, containers, onSnapshot: (dir, ms) => {
        expect(ms).toBeGreaterThan(0);
        const deps = path.join(dir, "node_modules");
        expect(fs.readlinkSync(path.join(deps, "@scope/local"))).toBe("../../packages/local");
        expect(fs.readlinkSync(path.join(deps, "local"))).toBe("../packages/local");
        if (layout === "pnpm") expect(fs.readdirSync(path.join(deps, ".pnpm"))).toEqual([]);
        else expect(fs.lstatSync(path.join(deps, "pkg")).isSymbolicLink()).toBe(true);
      } }, `set -eu
        node --test check.test.mjs
        ${cacheWrites}
        ${editSource}
        ln -s '${outside}' escape
        if echo leak > escape; then exit 1; fi
        node -e '
          const fs = require("node:fs"), assert = require("node:assert/strict");
          const pkg = "node_modules/pkg/index.js";
          for (const change of [
            () => fs.writeFileSync(pkg, "bad"), () => fs.appendFileSync(pkg, "bad"),
            () => fs.unlinkSync(pkg), () => fs.writeFileSync("node_modules/pkg/new", "bad"),
            ${layout === "pnpm" ? '() => fs.writeFileSync("node_modules/.pnpm/new", "bad"),' : ""}
          ]) assert.throws(change, { code: "EROFS" });'
        rm -rf node_modules/*
        test ! -e node_modules/pkg
        (sleep 0.1; echo leak > src/bg.txt; echo leak > node_modules/.cache/bg.txt) &
      `);
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output.match(/^ok$/gm)).toHaveLength(3);
      unchanged();
      const record = await verify(`set -eu; node --test check.test.mjs; ${editSource}; ${cacheWrites}`, { containers });
      expect(record.exitCode, record.outputSnippet).toBe(0);
      expect(record.snapshotMismatch).toBeUndefined();
      expect(binds).toHaveLength(2);
      // Docker inspect can return binds in any order. Check the complete set
      // and require both disposable paths to belong to this snapshot parent.
      for (const list of binds) {
        const workspace = list.find(bind => bind.endsWith(":/workspace:rw"));
        expect(workspace).toBeDefined();
        const parent = path.dirname(workspace!.split(":")[0]!);
        expect(path.dirname(parent)).toBe(path.resolve(options.snapshotRoot));
        const extra = layout === "pnpm" ? [`${fs.realpathSync(modules)}/.pnpm:/workspace/node_modules/.pnpm:ro`] :
          [`${fs.realpathSync(options.snapshotRoot)}/${path.basename(parent)}/links:/.hargent-ro-deps:ro`,
            `${fs.realpathSync(modules)}:/.hargent-ro-deps/node_modules:ro`];
        expect(list.toSorted()).toEqual([`${parent}/workspace:/workspace:rw`, ...extra].sort());
      }
      unchanged();
    });
  }
}

dockerTest.each(["tracked", "unignored", "symlink", "linked-store", "colon"])("uses the full snapshot for %s dependencies", async kind => {
  const { root, modules, git, verify, options } = fixture("flat");
  if (kind === "tracked") {
    git("add", "-f", "node_modules/pkg/index.js");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "tracked");
  }
  if (kind === "unignored") write(path.join(options.workspacePath, ".gitignore"), "!node_modules/\n");
  if (kind === "linked-store") fs.symlinkSync(root, path.join(modules, ".pnpm"));
  if (kind === "symlink") {
    fs.renameSync(modules, path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), modules);
  }
  if (kind === "colon") {
    const moved = path.join(root, "ws:colon");
    fs.renameSync(options.workspacePath, moved);
    options.workspacePath = moved;
  }
  const before = tree(root);
  const command = kind === "symlink" ? "test -L node_modules && test ! -e node_modules/pkg" :
    "test ! -L node_modules/pkg && echo disposable > node_modules/pkg/index.js";
  const binds: string[][] = [];
  const record = await verify(command, { containers: observeBinds(binds) });
  expect(record.exitCode, record.outputSnippet).toBe(0);
  expect(record.snapshotMismatch).toBeUndefined();
  expect(binds).toEqual([[expect.stringMatching(/\/workspace:\/workspace:rw$/)]]);
  fs.rmdirSync(options.snapshotRoot);
  expect(tree(root)).toEqual(before);
});

function shim(root: string, tool: "cp" | "docker", body: string) {
  write(path.join(root, tool), `#!/bin/sh
set -eu
cd "$(dirname "$0")"
${body}
`, 0o755);
  vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
}

it("rejects a copy-window change restored before verification with dependencies present", async () => {
  const { root, options, verify } = fixture("pnpm");
  const prior = hashes(options.workspacePath);
  shim(root, "cp", `
    for dest do :; done
    case "$dest" in
      */workspace) trap 'printf original > workspace/src/main' EXIT
                   echo changed > workspace/src/main ;;
    esac
    /bin/cp "$@"`);
  const started = vi.fn();
  const result = await verify("true", { containers: { started, stopped: vi.fn() } });
  expect(result.snapshotMismatch).toBe(true);
  expect(result.outputSnippet).toContain("HARGENT_SNAPSHOT_MISMATCH");
  expect(started).not.toHaveBeenCalled();
  expect(hashes(options.workspacePath)).toEqual(prior);
  expect(fs.readdirSync(options.snapshotRoot)).toEqual([]);
});

it.each([false, true])("cleans partial CoW failures and honors disableCow=%s", async disableCow => {
  const { root, options } = fixture("pnpm", disableCow);
  shim(root, "cp", `
    for dest do :; done
    case "$2" in
      -c|--reflink=auto) echo "$2" >> clones; touch "$dest/partial"; exit 1 ;;
    esac
    test ! -e "$dest/partial"
    echo plain >> copies
    exec /bin/cp "$@"`);
  const abort = new AbortController();
  const result = await bash({ ...options, onSnapshot(dir) {
    expect(fs.readFileSync(path.join(dir, "src/main"), "utf8")).toBe("original");
    expect(fs.readdirSync(path.join(dir, "node_modules/.pnpm"))).toEqual([]);
    abort.abort();
  } }, "false", abort.signal);
  expect(result.exitCode).toBe(130);
  expect(fs.readFileSync(path.join(root, "copies"), "utf8")).toBe("plain\nplain\n");
  const clones = path.join(root, "clones");
  if (disableCow) expect(fs.existsSync(clones)).toBe(false);
  else expect(fs.readFileSync(clones, "utf8")).toBe((process.platform === "darwin" ? "-c\n" : "--reflink=auto\n").repeat(2));
  expect(fs.readdirSync(options.snapshotRoot)).toEqual([]);
});

it.each(["first", "fallback"])("kills the %s copy group on cancellation without retrying", async phase => {
  const { root, options } = fixture("flat");
  shim(root, "cp", `
    echo call >> calls
    ${phase === "fallback" ? 'case "$2" in -c|--reflink=auto) exit 1;; esac' : ""}
    trap '' TERM
    touch waiting
    sleep 10`);
  const abort = new AbortController();
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(root, "waiting"))) abort.abort();
  }, 10);
  try {
    expect((await bash(options, "false", abort.signal)).exitCode).toBe(130);
    expect(fs.readFileSync(path.join(root, "calls"), "utf8")).toBe("call\n".repeat(phase === "first" ? 1 : 2));
    expect(fs.readdirSync(options.snapshotRoot)).toEqual([]);
  } finally { clearInterval(timer); }
}, 5000);

it.each(["bash", "verify"])("keeps all %s snapshot mounts until confirmed takeover on init disconnect", async kind => {
  const { root, options } = fixture("flat");
  const taskId = "retained";
  const store = new TaskStore(root);
  const workspacePath = store.getWorkspacePath(taskId);
  const created = createControlledWorkspace({ sourceRepoPath: options.workspacePath, workspacePath, copyDeps: true });
  const now = new Date().toISOString();
  store.save({
    ...created, taskId, schemaVersion: 1, title: taskId, status: "created", createdAt: now, updatedAt: now,
    workspaceRoot: pinRoot(workspacePath), lastKnownWorkspaceFingerprint: created.initialDigest,
    dockerImage: image, containerWorkdir: "/workspace", copyDeps: true, model: "deepseek-flash",
    requiredEffort: "max", upstreamMode: "local_test_gateway", piSessionFile: store.getPiSessionPath(taskId),
    requirements: [{ id: "R1", turn: 1, kind: "initial", text: "code", status: "active", addedAt: now }],
    turns: [], verifications: [], protocolViolationsTotal: 0, notes: [],
  });
  shim(root, "docker", `
    case "$1" in
      info|image|start) ;;
      create) printf '%s\\n' "$@" > args; echo retained ;;
      exec) exit 1 ;;
      kill|inspect) test -f reconnected; echo false ;;
      rm) test -f "$(grep ':rw$' args | cut -d: -f1)/src/main"; touch removed ;;
      *) exit 1 ;;
    esac`);
  const service = new HargentTaskService(root);
  const snapshotRoot = path.join(store.getTaskDir(taskId), "shell-copies");
  const before = hashes(workspacePath);
  if (kind === "bash") {
    const lock = store.acquireTaskLock(taskId, "turn");
    try {
      await expect(bash({ workspacePath, snapshotRoot, taskId, image, containers: {
        started: containerId => store.append(taskId, { type: "CONTAINER_STARTED", containerId }),
        stopped: vi.fn(),
      } }, "true")).rejects.toThrow("Cannot prove container retained stopped");
    } finally { store.releaseTaskLock(lock); }
  } else {
    await expect(service.verifyTask({ taskId, command: "true" })).rejects.toThrow("Cannot prove container retained stopped");
  }
  const args = fs.readFileSync(path.join(root, "args"), "utf8");
  expect(args).toContain(`${workspacePath}/node_modules:/.hargent-ro-deps/node_modules:ro`);
  expect([...store.project(taskId).activeContainers]).toEqual(["retained"]);
  const takeover = () => service.exportPatch(taskId, { outPath: path.join(root, "draft.diff"), allowUnready: true });
  expect(takeover).toThrow("Cannot prove container retained stopped");
  const copies = fs.readdirSync(snapshotRoot);
  expect(copies).toHaveLength(1);
  expect(fs.readdirSync(path.join(snapshotRoot, copies[0]!)).sort()).toEqual(["links", "workspace"]);
  write(path.join(root, "reconnected"), "");
  takeover();
  expect(fs.existsSync(path.join(root, "removed"))).toBe(true);
  expect(fs.existsSync(snapshotRoot)).toBe(false);
  expect([...store.project(taskId).activeContainers]).toEqual([]);
  expect(hashes(workspacePath)).toEqual(before);
});

dockerTest("large workspace benchmark: legacy, auto and forced plain cp with real tools", async () => {
  const root = temp();
  const workspacePath = path.join(root, "source");
  const snapshotRoot = path.join(root, "shell-copies");
  createControlledWorkspace({ sourceRepoPath: process.cwd(), workspacePath, fromHead: true, copyDeps: true });
  const { samples, medians } = await runSnapshotBenchmark(workspacePath, snapshotRoot, image);
  expect(samples).toHaveLength(9);
  expect(medians.map(row => row.mode)).toEqual(["legacy", "auto", "forced"]);
  for (const row of medians) {
    expect(row.totalMs).toBeGreaterThan(row.execMs);
    expect(samples.filter(sample => sample.mode === row.mode)).toHaveLength(3);
  }
});

it.each(["flat", "pnpm"] as const)("refuses a replaced %s bind source before Docker launch", async layout => {
  const { root, modules, options } = fixture(layout);
  const host = layout === "pnpm" ? path.join(modules, ".pnpm") : modules;
  const started = vi.fn();
  await expect(bash({ ...options, containers: { started, stopped: vi.fn() }, onSnapshot() {
    fs.renameSync(host, host + ".moved");
    fs.symlinkSync(root, host);
  } }, "true")).rejects.toThrow("Invalid dependency mount");
  expect(started).not.toHaveBeenCalled();
  expect(fs.readdirSync(options.snapshotRoot)).toEqual([]);
});

it.each([1, 200])("projects %i flat packages without descending into their files or copying existing caches", async count => {
  const { modules, options } = fixture("flat");
  for (let i = 0; i < count; i++) write(path.join(modules, "p" + i, "lib/index.js"), "package");
  for (const cache of [".cache", ".vite", ".vite-temp"]) write(path.join(modules, cache, "old"), "stale");
  const before = tree(modules);
  const abort = new AbortController();
  const result = await bash({ ...options, onSnapshot(dir) {
    const deps = path.join(dir, "node_modules");
    for (let i = 0; i < count; i++)
      expect(fs.readlinkSync(path.join(deps, "p" + i))).toBe("/.hargent-ro-deps/node_modules/p" + i);
    expect(fs.readdirSync(path.join(deps, ".cache"))).toEqual([]);
    expect(fs.readdirSync(deps)).not.toContain(".vite");
    expect(fs.readdirSync(deps)).not.toContain(".vite-temp");
    abort.abort();
  } }, "false", abort.signal);
  expect(result.exitCode).toBe(130);
  expect(tree(modules)).toEqual(before);
});

dockerTest("keeps an unstripped hoisted pnpm install on the flat read-only path", async () => {
  const root = temp();
  const workspacePath = path.join(root, "hoisted");
  const snapshotRoot = path.join(root, "shell-copies");
  const modules = path.join(workspacePath, "node_modules");
  fs.mkdirSync(workspacePath);
  for (const file of ["package.json", "pnpm-lock.yaml"]) fs.copyFileSync(file, path.join(workspacePath, file));
  write(path.join(workspacePath, "pnpm-workspace.yaml"), `nodeLinker: hoisted
packageImportMethod: copy
allowBuilds:
  esbuild: false
  protobufjs: false
supportedArchitectures:
  os: [current, linux]
  cpu: [current]
  libc: [glibc]
`);
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--offline", "--ignore-scripts"], { cwd: workspacePath });
  const lock = path.join(modules, ".pnpm/lock.yaml");
  expect(fs.lstatSync(lock).isFile()).toBe(true);
  for (const pkg of ["vitest", "typescript", "@types/node"])
    expect(fs.lstatSync(path.join(modules, pkg)).isDirectory()).toBe(true);
  expect(fs.existsSync(path.join(modules, ".cache"))).toBe(false);
  write(path.join(workspacePath, "hoisted.test.ts"), `
    import { it, expect } from "vitest";
    import { readFileSync } from "node:fs";
    it("uses the disposable cache", () => expect(readFileSync("node_modules/.cache/probe.json", "utf8").trim()).toBe("ok"));
  `);
  const before = hashes(workspacePath);
  expect(before.deps.files).toBeGreaterThanOrEqual(17000);
  const legacy = path.join(root, "full");
  const start = performance.now();
  execFileSync("cp", ["-a", workspacePath, legacy]);
  const legacyMs = performance.now() - start;
  fs.rmSync(legacy, { recursive: true, force: true });

  const binds: string[][] = [];
  const result = await bash({ workspacePath, snapshotRoot, image, taskId: "hoisted", containers: observeBinds(binds),
    onSnapshot(dir, copyMs) {
      const deps = path.join(dir, "node_modules");
      const copied = tree(deps).files;
      console.log("PR5A-IO hoisted", JSON.stringify({ files: before.deps.files, copied, legacyMs, copyMs }));
      expect(copied).toBe(0);
      expect(copyMs).toBeGreaterThan(0);
      expect(copyMs).toBeLessThan(legacyMs / 10);
      for (const pkg of [".pnpm", "typescript", "@types"]) {
        expect(fs.readlinkSync(path.join(deps, pkg))).toBe("/.hargent-ro-deps/node_modules/" + pkg);
      }
    },
  }, `set -eu
    test -s node_modules/.pnpm/lock.yaml
    ${cacheWrites}
    ./node_modules/.bin/tsc --noEmit --skipLibCheck --module nodenext hoisted.test.ts
    ./node_modules/.bin/vitest run hoisted.test.ts
    node -e '
      const fs = require("node:fs"), assert = require("node:assert/strict");
      for (const name of [".pnpm/lock.yaml", "typescript/package.json", "@types/node/package.json"]) {
        const file = "node_modules/" + name;
        assert.throws(() => fs.writeFileSync(file, "bad"), { code: "EROFS" });
        assert.throws(() => fs.unlinkSync(file), { code: "EROFS" });
      }'
    rm -rf node_modules/*
    test ! -e node_modules/typescript
  `);
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).toContain("1 passed");
  expect(binds).toHaveLength(1);
  expect(binds[0]).toContain(`${fs.realpathSync(modules)}:/.hargent-ro-deps/node_modules:ro`);
  expect(binds[0]!.some(bind => bind.endsWith(":/workspace/node_modules/.pnpm:ro"))).toBe(false);
  expect(hashes(workspacePath)).toEqual(before);
  expect(fs.readdirSync(snapshotRoot)).toEqual([]);
});

it.each(["metadata", "mixed", "scoped"])("projects %s installs with .pnpm as flat dependencies", async layout => {
  const { root, options, modules } = fixture("pnpm");
  if (layout === "metadata") fs.renameSync(path.join(modules, ".pnpm/pkg"), path.join(root, "detached"));
  else write(path.join(modules, layout === "mixed" ? "real" : "@scope/real", "index.js"), "module.exports = 1");
  write(path.join(modules, ".pnpm/lock.yaml"), "metadata");
  const before = hashes(options.workspacePath);
  const abort = new AbortController();
  const result = await bash({ ...options, onSnapshot(dir) {
    const deps = path.join(dir, "node_modules");
    expect(fs.readlinkSync(path.join(deps, ".pnpm"))).toBe("/.hargent-ro-deps/node_modules/.pnpm");
    expect(tree(deps).files).toBe(0);
    abort.abort();
  } }, "false", abort.signal);
  expect(result.exitCode).toBe(130);
  expect(hashes(options.workspacePath)).toEqual(before);
});
