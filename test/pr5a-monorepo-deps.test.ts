import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runVerificationInSandbox } from "../packages/cli/src/docker-sandbox.js";
import {
  computeCodeTreeDigest, computeWorkspaceDigest, createControlledWorkspace, getWorkspaceDiff, WorkspaceGuardError,
} from "../packages/cli/src/workspace-manager.js";
import { runBuiltCli } from "./cli-offline-fixture.js";
import { hashes, tree } from "./pr5a-snapshot-benchmark.js";

const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
const store = "node_modules/.pnpm/lib@1/node_modules/@scope/lib";
const bin = "packages/pkg-a/node_modules/.bin/my-tool";
const scoped = "packages/pkg-a/node_modules/@scope/lib";
const web = "apps/web/node_modules/runtime/index.js";
let root: string;
let source: string;
let workspace: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

function write(rel: string, contents = "fixture", mode = 0o644) {
  const file = path.join(source, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
}

function link(rel: string, target: string) {
  const file = path.join(source, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

function commit() {
  git(source, "add", "-f", ".");
  git(source, "commit", "-qm", "base");
}

function create() {
  return createControlledWorkspace({ sourceRepoPath: source, workspacePath: workspace, fromHead: true, copyDeps: true });
}

function expectCleanTree() {
  expect(git(workspace, "rev-parse", "HEAD^{tree}")).toBe(git(source, "rev-parse", "HEAD^{tree}"));
  expect(git(workspace, "status", "--porcelain", "-uall")).toBe("");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "monorepo-"));
  source = path.join(root, "source");
  workspace = path.join(root, "workspace");
  write("packages/pkg-a/index.js", "original\n");
  write("apps/web/index.js");
  git(source, "init", "-q");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "test@example.invalid");
  git(source, "config", "core.hooksPath", "/dev/null");
  commit();
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function install() {
  write(store + "/index.js", "module.exports = 'nested-ok'");
  write(store + "/tool", "#!/usr/bin/env node\nconsole.log(require('./index.js'));\n", 0o755);
  link(bin, "../../../../" + store + "/tool");
  link(scoped, "../../../../" + store);
  write(web, "web");
}

it("copies nested dependencies and exact links, isolated from source, Git, digests and diffs", () => {
  install();
  const { workspaceBaseCommit: base, initialDigest } = create();
  for (const rel of [bin, scoped]) {
    const file = path.join(workspace, rel);
    expect(fs.readlinkSync(file)).toBe(fs.readlinkSync(path.join(source, rel)));
    expect(fs.realpathSync(file)).toBe(fs.realpathSync(path.join(workspace, store, rel === bin ? "tool" : "")));
  }
  expect(fs.readFileSync(path.join(workspace, web), "utf8")).toBe("web");
  expect(fs.readFileSync(path.join(workspace, ".git/info/exclude"), "utf8").split("\n"))
    .toEqual(expect.arrayContaining(["node_modules/", "**/node_modules/"]));
  const code = computeCodeTreeDigest(workspace);
  expect(code).toBe(computeCodeTreeDigest(source));
  for (const rel of [store + "/tool", web]) {
    const file = path.join(workspace, rel);
    expect(fs.statSync(file).nlink).toBe(1);
    const original = fs.readFileSync(path.join(source, rel));
    fs.writeFileSync(file, "changed");
    expect(fs.readFileSync(path.join(source, rel))).toEqual(original);
  }
  expectCleanTree();
  expect(computeWorkspaceDigest(workspace, base)).toBe(initialDigest);
  expect(computeCodeTreeDigest(workspace)).toBe(code);
  expect(getWorkspaceDiff(workspace, base)).toMatchObject({ patch: "", stat: "", changedFiles: [] });
});

it("exports just a source change through the built CLI with zero inference requests", async () => {
  install();
  const state = ["--state-dir", root, "--json"];
  const start = await runBuiltCli(["start", "--repo", source, "--task", "Update source", "--image", image,
    "--from-head", "--copy-deps", "--max-requests", "0", "--allow-local-upstream",
    "--upstream-url", "http://127.0.0.1:1", ...state], { HARGENT_API_KEY: "offline-fixture" });
  expect(start.code, start.stderr).toBe(3);
  const { task } = JSON.parse(start.stdout);
  expect(fs.existsSync(path.join(task.workspacePath, bin))).toBe(true);
  const file = "packages/pkg-a/index.js";
  fs.writeFileSync(path.join(task.workspacePath, file), "edited\n");
  const out = path.join(root, "draft.patch");
  const result = await runBuiltCli(["export-patch", task.taskId, "--allow-unready", "--out", out, ...state]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).changedFiles).toEqual([file]);
  const patch = fs.readFileSync(out, "utf8");
  expect(patch).toContain("+edited");
  expect(patch).not.toContain("node_modules");
});

function expectGuard(code: string) {
  expect(create).toThrowError(expect.objectContaining({ name: WorkspaceGuardError.name, code }));
  expect(fs.lstatSync(workspace, { throwIfNoEntry: false })).toBeUndefined();
}

// Every dependency root must be a real directory, including when its target is inside the repository.
it.each(["outside", "inside", "dangling"] as const)("rejects %s node_modules links without residue", kind => {
  const target = path.join(kind === "inside" ? source : root, "target");
  if (kind !== "dangling") {
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "marker"), "original");
  }
  link(kind === "inside" ? "node_modules" : "packages/pkg-a/node_modules", target);
  expectGuard("UNSAFE_DEPS_PATH");
  if (kind !== "dangling") expect(fs.readFileSync(path.join(target, "marker"), "utf8")).toBe("original");
  else expect(fs.existsSync(target)).toBe(false);
});

it("does not descend through linked parents, .git, or an installed dependency tree", () => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(outside, "node_modules"));
  link("alias", outside);
  link(".git/nested/node_modules", outside);
  link("apps/web/node_modules/pkg/node_modules", outside);
  create();
  expect(fs.readlinkSync(path.join(workspace, "apps/web/node_modules/pkg/node_modules"))).toBe(outside);
  expect(fs.existsSync(path.join(workspace, "alias"))).toBe(false);
  expectCleanTree();
});

it("skips missing, file and linked destination ancestors without writing through them", () => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(outside, "child"), { recursive: true });
  link("alias", outside);
  write("file");
  commit();
  for (const name of ["alias", "file"]) fs.unlinkSync(path.join(source, name));
  for (const name of ["alias", "file", "untracked"]) write(name + "/child/node_modules/item");
  create();
  expect(fs.existsSync(path.join(outside, "child/node_modules"))).toBe(false);
  expect(fs.existsSync(path.join(workspace, "untracked"))).toBe(false);
  expectCleanTree();
});

it("never merges, replaces or follows existing HEAD destinations, including dangling links", () => {
  write("tests/node_modules/fixture.txt", "tracked");
  write("fixtures/node_modules", "file");
  link("links/node_modules", "missing");
  commit();
  write("tests/node_modules/fixture.txt", "dirty");
  write("tests/node_modules/new.txt");
  for (const dir of ["fixtures", "links"]) {
    fs.unlinkSync(path.join(source, dir, "node_modules"));
    write(dir + "/node_modules/new.txt");
  }
  install();
  create();
  expect(fs.readdirSync(path.join(workspace, "tests/node_modules"))).toEqual(["fixture.txt"]);
  expect(fs.readFileSync(path.join(workspace, "tests/node_modules/fixture.txt"), "utf8")).toBe("tracked");
  expect(fs.readFileSync(path.join(workspace, "fixtures/node_modules"), "utf8")).toBe("file");
  expect(fs.readlinkSync(path.join(workspace, "links/node_modules"))).toBe("missing");
  expectCleanTree();
});

it("preserves a tracked root node_modules instead of nesting another copy inside it", () => {
  write("node_modules/fixture.txt", "tracked");
  commit();
  write("node_modules/new.txt");
  create();
  expect(fs.readdirSync(path.join(workspace, "node_modules"))).toEqual(["fixture.txt"]);
  expectCleanTree();
});

it("continues to filter tracked synthetic sensitive files before copying dependencies", () => {
  const original = git(source, "rev-parse", "HEAD^{tree}");
  const sensitive = [".npmrc", "test/fixtures/cert.pem"];
  for (const rel of sensitive) write(rel);
  commit();
  install();
  expect(create().excludedSensitiveFiles).toEqual(sensitive);
  for (const rel of sensitive) expect(fs.existsSync(path.join(workspace, rel))).toBe(false);
  expect(git(workspace, "rev-parse", "HEAD^{tree}")).toBe(original);
  expect(fs.existsSync(path.join(workspace, bin))).toBe(true);
});

// Force partial writes. Plain cp must start with no destination, including after a failed clone.
function interceptCopy(failPlain: boolean) {
  const log = path.join(root, "calls");
  const shim = path.join(root, "cp");
  fs.writeFileSync(shim, `#!/bin/sh
set -eu
for dst do :; done
echo "$2 $dst" >> "$COPY_LOG"
test ! -e "$dst" || exit 23
if [ "$#" = 4 ] || { [ "$FAIL_PLAIN" = yes ] && [ "$dst" = "$FAIL_AT" ]; }; then
  mkdir "$dst"
  touch "$dst/partial"
  chmod 0555 "$dst"
  exit 29
fi
exec /bin/cp "$@"
`, { mode: 0o755 });
  vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
  vi.stubEnv("COPY_LOG", log);
  vi.stubEnv("FAIL_PLAIN", failPlain ? "yes" : "no");
  vi.stubEnv("FAIL_AT", path.join(workspace, "packages/pkg-a/node_modules"));
  return () => fs.readFileSync(log, "utf8").trim().split("\n");
}

it("retries cleanly with cp -a in depth then lexical order and preserves links", () => {
  install();
  write("z/index.js");
  git(source, "add", "z/index.js");
  git(source, "commit", "-qm", "shallower package");
  write("z/node_modules/index.js");
  const calls = interceptCopy(false);
  create();
  const dirs = ["node_modules", "z/node_modules", "apps/web/node_modules", "packages/pkg-a/node_modules"];
  expect(calls()).toEqual(dirs.flatMap(dir => {
    const dst = path.join(workspace, dir);
    return [(process.platform === "darwin" ? "-c " : "--reflink=auto ") + dst, path.join(source, dir) + " " + dst];
  }));
  expect(fs.readlinkSync(path.join(workspace, bin))).toBe(fs.readlinkSync(path.join(source, bin)));
  expectCleanTree();
});

it("removes the entire workspace after a partial final failure on the last package", () => {
  install();
  const calls = interceptCopy(true);
  expectGuard("COPY_DEPS_FAILED");
  expect(calls().at(-1)).toBe(path.join(source, "packages/pkg-a/node_modules") + " " +
    path.join(workspace, "packages/pkg-a/node_modules"));
  expect(fs.readFileSync(path.join(source, web), "utf8")).toBe("web");
});

it.skipIf(process.env.HARGENT_OFFLINE_ONLY === "1")("executes the nested tool with a read-only virtual store and no network", async () => {
  install();
  const { workspaceBaseCommit, initialDigest } = create();
  const before = [hashes(source), hashes(workspace)];
  const snapshotRoot = path.join(root, "snapshots");
  const inspections: string[] = [];
  const result = await runVerificationInSandbox({
    workspacePath: workspace, workspaceBaseCommit, workspaceDigest: initialDigest, snapshotRoot,
    image, taskId: "monorepo", verificationId: "v1", requirementsDigest: "req",
    command: "./" + bin,
    onStarted({ containerId }) {
      inspections.push(execFileSync("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}} {{json .Mounts}}",
        containerId], { encoding: "utf8" }));
    },
  });
  expect(inspections).toHaveLength(1);
  expect(inspections[0]).toMatch(/^none /);
  const mounts = JSON.parse(inspections[0]!.slice(5));
  expect(mounts).toContainEqual(expect.objectContaining({
    Source: fs.realpathSync(path.join(workspace, "node_modules/.pnpm")), Destination: "/workspace/node_modules/.pnpm", RW: false,
  }));
  expect([hashes(source), hashes(workspace)]).toEqual(before);
  expect(fs.readdirSync(snapshotRoot)).toEqual([]);
  expect(result.exitCode, result.outputSnippet).toBe(0);
  expect(result.outputSnippet).toContain("nested-ok");
  console.log("PR5A monorepo", JSON.stringify({ network: "none", readOnlyStore: true, unchanged: before }));
});

it.each(["fromHead", "snapshotDirty"] as const)("filters copied dependencies in %s even under read-only parents", mode => {
  const lib = "packages/pkg-a/node_modules/lib";
  const visible = lib + "/test/fixture.key";
  const locked = lib + "/locked";
  const outside = path.join(root, "outside");
  const sensitive = ["node_modules/root/fixture.pem", visible, locked + "/private.key",
    locked + "/linked.key", locked + "/bundle.pem"];
  write(".gitignore", "**/node_modules/**\n" + (mode === "snapshotDirty"
    ? "!packages/pkg-a/node_modules/lib/\n!packages/pkg-a/node_modules/lib/test/\n!" + visible + "\n" : ""));
  commit();
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "marker.key"), "synthetic");
  write("node_modules/root/index.js", "root");
  write("node_modules/root/fixture.pem");
  write(lib + "/index.js", "nested");
  write(visible);
  write(locked + "/private.key");
  write(locked + "/bundle.pem/child");
  link(locked + "/linked.key", outside);
  link(locked + "/keep", outside);
  const dirs = [locked, locked + "/bundle.pem"];
  for (const dir of dirs) fs.chmodSync(path.join(source, dir), 0o555);
  try {
    expect(git(source, "status", "--porcelain", "-uall")).toBe(mode === "snapshotDirty" ? "?? " + visible : "");
    const before = [tree(source), tree(outside)];
    const result = createControlledWorkspace({ sourceRepoPath: source, workspacePath: workspace, [mode]: true, copyDeps: true });
    expect([tree(source), tree(outside)]).toEqual(before);
    expect(fs.readFileSync(path.join(workspace, "node_modules/root/index.js"), "utf8")).toBe("root");
    expect(fs.readFileSync(path.join(workspace, lib, "index.js"), "utf8")).toBe("nested");
    expect(fs.readlinkSync(path.join(workspace, locked, "keep"))).toBe(outside);
    for (const rel of sensitive) expect.soft(fs.lstatSync(path.join(workspace, rel), { throwIfNoEntry: false }), rel).toBeUndefined();
    expect(result.excludedSensitiveFiles).toEqual(sensitive.sort());
    expectCleanTree();
  } finally {
    for (const base of [source, workspace]) for (const dir of dirs) {
      const file = path.join(base, dir);
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(file, 0o755);
    }
  }
});

function cleanInstall() {
  write(".gitignore", "node_modules\n/dist/\n");
  commit();
  install();
  link("dist/tmp/node_modules", "../../node_modules");
  expect(git(source, "status", "--porcelain", "-uall")).toBe("");
}

it("prunes ignored build output before discovering links, keeping root and tracked package dependencies", () => {
  cleanInstall();
  create();
  expect(fs.existsSync(path.join(workspace, "dist"))).toBe(false);
  expect(fs.existsSync(path.join(workspace, store, "tool"))).toBe(true);
  expect(fs.existsSync(path.join(workspace, bin))).toBe(true);
  expectCleanTree();
});

it("retains the zero-request CLI pause when ignored output contains a linked dependency root", async () => {
  cleanInstall();
  const result = await runBuiltCli(["start", "--repo", source, "--task", "Update source", "--image", image,
    "--from-head", "--copy-deps", "--max-requests", "0", "--allow-local-upstream",
    "--upstream-url", "http://127.0.0.1:1", "--state-dir", root, "--json"], { HARGENT_API_KEY: "offline-fixture" });
  expect(result.code, result.stderr).toBe(3);
  const { task } = JSON.parse(result.stdout);
  expect(fs.existsSync(path.join(task.workspacePath, bin))).toBe(true);
  expect(fs.existsSync(path.join(task.workspacePath, "dist"))).toBe(false);
});

it("still rejects a linked dependency root in a tracked package of a clean repository", () => {
  write(".gitignore", "node_modules\n");
  commit();
  write("node_modules/lib/index.js");
  link("packages/pkg-a/node_modules", "../../node_modules");
  expect(git(source, "status", "--porcelain", "-uall")).toBe("");
  expectGuard("UNSAFE_DEPS_PATH");
});

it("skips tracked destinations before inspecting replacement dependency links", () => {
  write("tests/node_modules/fixture.txt", "tracked");
  write("fixtures/node_modules", "tracked file");
  commit();
  write("node_modules/lib/index.js");
  for (const rel of ["tests/node_modules", "fixtures/node_modules"]) {
    fs.rmSync(path.join(source, rel), { recursive: true });
    link(rel, "../node_modules");
  }
  create();
  expect(fs.readFileSync(path.join(workspace, "tests/node_modules/fixture.txt"), "utf8")).toBe("tracked");
  expect(fs.readFileSync(path.join(workspace, "fixtures/node_modules"), "utf8")).toBe("tracked file");
  expectCleanTree();
});
