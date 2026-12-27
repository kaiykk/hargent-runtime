import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  computeWorkspaceDigest,
  createControlledWorkspace,
  getWorkspaceDiff,
} from "../packages/cli/src/workspace-manager.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

let root: string;
let sourceRepoPath: string;
let workspacePath: string;
const coverage = "tests/.coveragerc";
const link = "tests/nested/link.ignored";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-git-base-"));
  sourceRepoPath = path.join(root, "source");
  workspacePath = path.join(root, "workspace");
  fs.mkdirSync(path.join(sourceRepoPath, "tests/nested"), { recursive: true });
  git(sourceRepoPath, "init", "-q");
  git(sourceRepoPath, "config", "user.name", "Fixture");
  git(sourceRepoPath, "config", "user.email", "fixture@example.invalid");
  git(sourceRepoPath, "config", "core.hooksPath", "/dev/null");
  fs.writeFileSync(path.join(sourceRepoPath, ".gitignore"), "tests/.coverage*\n*.ignored\n*.pem\n");
  fs.writeFileSync(path.join(sourceRepoPath, coverage), "baseline\n");
  fs.symlinkSync("../.coveragerc", path.join(sourceRepoPath, link));
  git(sourceRepoPath, "add", "-f", ".gitignore", coverage, link);
  git(sourceRepoPath, "commit", "-qm", "tracked despite ignore rules");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("preserves the exact HEAD tree including an ignored tracked file and symlink", () => {
  createControlledWorkspace({ sourceRepoPath, workspacePath, fromHead: true });
  expect(git(workspacePath, "rev-parse", "HEAD^{tree}")).toBe(git(sourceRepoPath, "rev-parse", "HEAD^{tree}"));
  expect(fs.readlinkSync(path.join(workspacePath, link))).toBe("../.coveragerc");
});

it("excludes tracked sensitive paths and their dirty edits before staging the base", () => {
  const sensitive = ["tests/nested/fixture.pem", "tests/node_modules/fixture.key"];
  fs.mkdirSync(path.join(sourceRepoPath, "tests/node_modules"));
  for (const file of sensitive) fs.writeFileSync(path.join(sourceRepoPath, file), "fixture");
  git(sourceRepoPath, "add", "-f", ...sensitive);
  git(sourceRepoPath, "commit", "-qm", "synthetic sensitive paths");
  fs.writeFileSync(path.join(sourceRepoPath, "tests/nested/fixture.pem"), "edited fixture");

  const result = createControlledWorkspace({ sourceRepoPath, workspacePath, snapshotDirty: true });
  expect(result.excludedSensitiveFiles).toEqual(sensitive);
  for (const file of sensitive) expect(fs.existsSync(path.join(workspacePath, file))).toBe(false);
  expect(git(workspacePath, "ls-tree", "-r", "--name-only", "HEAD", "--", ...sensitive)).toBe("");
});

it("snapshots tracked ignored edits and deletions, but imports only visible untracked files", () => {
  fs.writeFileSync(path.join(sourceRepoPath, coverage), "edited\n");
  fs.unlinkSync(path.join(sourceRepoPath, link));
  fs.writeFileSync(path.join(sourceRepoPath, "new.txt"), "new\n");
  const junk = "tests/.coverage.tmp";
  fs.writeFileSync(path.join(sourceRepoPath, junk), "ignored\n");

  createControlledWorkspace({ sourceRepoPath, workspacePath, snapshotDirty: true });
  expect(git(workspacePath, "show", `HEAD:${coverage}`)).toBe("edited");
  expect(git(workspacePath, "show", "HEAD:new.txt")).toBe("new");
  expect(git(workspacePath, "ls-tree", "-r", "--name-only", "HEAD", "--", link, junk)).toBe("");
  expect(fs.lstatSync(path.join(workspacePath, link), { throwIfNoEntry: false })).toBeUndefined();
  expect(fs.existsSync(path.join(workspacePath, junk))).toBe(false);
});

it("ignores new coverage output while reporting tracked edits in status, diff and digest", () => {
  const { workspaceBaseCommit: base, initialDigest } =
    createControlledWorkspace({ sourceRepoPath, workspacePath, fromHead: true });
  fs.writeFileSync(path.join(workspacePath, "tests/.coverage.run"), "output");
  expect(git(workspacePath, "status", "--porcelain")).toBe("");
  expect(getWorkspaceDiff(workspacePath, base)).toMatchObject({ patch: "", stat: "", changedFiles: [] });
  expect(computeWorkspaceDigest(workspacePath, base)).toBe(initialDigest);

  fs.writeFileSync(path.join(workspacePath, coverage), "changed\n");
  expect(git(workspacePath, "status", "--porcelain")).toBe(` M ${coverage}`);
  const diff = getWorkspaceDiff(workspacePath, base);
  expect(diff.changedFiles).toEqual([coverage]);
  expect(diff.patch).toContain("-baseline\n+changed");
  expect(computeWorkspaceDigest(workspacePath, base)).not.toBe(initialDigest);
});

it("copies dependencies after committing the exact tree and ignores them locally", () => {
  fs.mkdirSync(path.join(sourceRepoPath, "node_modules"));
  const dep = "node_modules/fixture.js";
  fs.writeFileSync(path.join(sourceRepoPath, dep), "fixture");
  createControlledWorkspace({ sourceRepoPath, workspacePath, fromHead: true, copyDeps: true });
  expect(git(workspacePath, "rev-parse", "HEAD^{tree}")).toBe(git(sourceRepoPath, "rev-parse", "HEAD^{tree}"));
  expect(fs.readFileSync(path.join(workspacePath, dep), "utf8")).toBe("fixture");
  expect(git(workspacePath, "ls-files", "--", "node_modules")).toBe("");
  git(workspacePath, "check-ignore", "-q", "--", "node_modules");
  expect(fs.readFileSync(path.join(workspacePath, ".git/info/exclude"), "utf8").split("\n")).toContain("node_modules/");
});

it("drops a newly ignored index deletion even when its local file still exists", () => {
  const local = "local.settings.json";
  fs.writeFileSync(path.join(sourceRepoPath, local), "committed");
  git(sourceRepoPath, "add", "-f", local);
  git(sourceRepoPath, "commit", "-qm", "track settings");
  fs.appendFileSync(path.join(sourceRepoPath, ".gitignore"), `${local}\n`);
  git(sourceRepoPath, "rm", "--cached", local);
  fs.writeFileSync(path.join(sourceRepoPath, local), "local only");
  expect(git(sourceRepoPath, "ls-files", "-oi", "--exclude-standard", "--", local)).toBe(local);

  const clean = path.join(root, "clean");
  createControlledWorkspace({ sourceRepoPath, workspacePath: clean, fromHead: true });
  expect(git(clean, "show", `HEAD:${coverage}`)).toBe("baseline");
  expect(git(clean, "show", `HEAD:${local}`)).toBe("committed");

  createControlledWorkspace({ sourceRepoPath, workspacePath, snapshotDirty: true });
  expect(git(workspacePath, "show", `HEAD:${coverage}`)).toBe("baseline");
  expect(fs.existsSync(path.join(workspacePath, local))).toBe(false);
  expect(git(workspacePath, "ls-tree", "-r", "--name-only", "HEAD", "--", local)).toBe("");
  expect(fs.readFileSync(path.join(sourceRepoPath, local), "utf8")).toBe("local only");
});

it("removes the old path of a staged rename and overlays the literal new filename", () => {
  const before = "old -> name.txt";
  const after = " 测试 -> new\nname.ignored";
  fs.writeFileSync(path.join(sourceRepoPath, before), "original");
  git(sourceRepoPath, "add", "-f", before);
  git(sourceRepoPath, "commit", "-qm", "rename fixture");
  git(sourceRepoPath, "mv", before, after);
  fs.writeFileSync(path.join(sourceRepoPath, after), "edited");

  createControlledWorkspace({ sourceRepoPath, workspacePath, snapshotDirty: true });
  expect(fs.existsSync(path.join(workspacePath, before))).toBe(false);
  expect(git(workspacePath, "show", `HEAD:${after}`)).toBe("edited");
});
