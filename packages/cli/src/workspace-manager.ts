import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  atomicWrite,
  isSensitiveRelativePath,
  type SourceDriftInfo,
  type SourceRepoSnapshot,
} from "../../core/src/index.js";

export class WorkspaceGuardError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkspaceGuardError";
    this.code = code;
  }
}

function runGit(
  cwd: string,
  args: string[],
  options: { maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
    env: { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: "0" },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parsePorcelainPaths(porcelainOutput: string): string[] {
  const paths: string[] = [];
  for (const rawLine of porcelainOutput.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line || line.length < 4) continue;
    let rel = line.slice(3).trim();
    const arrow = rel.indexOf(" -> ");
    if (arrow >= 0) {
      rel = rel.slice(arrow + 4).trim();
    }
    if (rel.startsWith('"') && rel.endsWith('"')) {
      rel = rel.slice(1, -1);
    }
    if (rel) paths.push(rel);
  }
  return Array.from(new Set(paths)).sort();
}

export interface InspectedSourceRepo {
  repoPath: string;
  baseCommit: string;
  dirtyFiles: string[];
}

/**
 * Strictly read-only inspection of the user's source git repository.
 */
export function inspectSourceRepo(repoPathInput: string): InspectedSourceRepo {
  const repoPath = path.resolve(repoPathInput);
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new WorkspaceGuardError("INVALID_REPO", `Target repository path does not exist or is not a directory: ${repoPath}`);
  }

  const top = runGit(repoPath, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    throw new WorkspaceGuardError(
      "NOT_A_GIT_REPO",
      `Target path is not a git repository: ${repoPath}. Initialize git first so Hargent can isolate changes and export clean patches.`,
    );
  }

  const head = runGit(repoPath, ["rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0 || !head.stdout.trim()) {
    throw new WorkspaceGuardError(
      "NO_HEAD_COMMIT",
      `Target git repository has no commits yet (${repoPath}). Create an initial commit first.`,
    );
  }

  // Emit one literal path per record, including both deletion and addition for a rename.
  const status = runGit(repoPath, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]);
  if (status.status !== 0) {
    throw new WorkspaceGuardError("GIT_STATUS_FAILED", `Failed to inspect git status in ${repoPath}: ${status.stderr}`);
  }

  return {
    repoPath: path.resolve(top.stdout.trim()),
    baseCommit: head.stdout.trim(),
    dirtyFiles: [...new Set(status.stdout.split("\0").filter(Boolean).map(record => record.slice(3)))].sort(),
  };
}

function snapshotEligiblePaths(repoPath: string): Set<string> {
  const result = runGit(repoPath, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (result.status !== 0) {
    throw new WorkspaceGuardError("GIT_LS_FILES_FAILED", `Failed to list snapshot paths: ${result.stderr}`);
  }
  return new Set(result.stdout.split("\0").filter(Boolean));
}

export interface CreateControlledWorkspaceOptions {
  sourceRepoPath: string;
  workspacePath: string;
  fromHead?: boolean;
  snapshotDirty?: boolean;
  copyDeps?: boolean;
}

export interface CreatedWorkspaceResult {
  source: SourceRepoSnapshot;
  workspacePath: string;
  workspaceBaseCommit: string;
  initialDigest: string;
  excludedSensitiveFiles: string[];
}

function removeSensitiveFilesRecursively(rootDir: string, currentDir: string, removed: string[], copiedDeps = false): void {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (!copiedDeps && entry.name === ".git") continue;
    const abs = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
    if (isSensitiveRelativePath(rel)) {
      try {
        fs.rmSync(abs, { recursive: true, force: true });
      } catch (error) {
        // cp -a preserves read-only modes. Temporarily unlock only the copied
        // directory containing the entry. Never chmod a file or link target.
        const code = (error as NodeJS.ErrnoException).code;
        if (!copiedDeps || !["EACCES", "EPERM", "ENOTEMPTY"].includes(code ?? "")) throw error;
        const parent = fs.lstatSync(currentDir);
        if (!parent.isDirectory()) throw error;
        fs.chmodSync(currentDir, 0o700);
        try { removeIncompleteCopy(abs); }
        finally { fs.chmodSync(currentDir, parent.mode & 0o777); }
      }
      removed.push(rel);
      continue;
    }
    if (entry.isDirectory()) {
      removeSensitiveFilesRecursively(rootDir, abs, removed, copiedDeps);
    }
  }
}

function dependencyDirectories(repo: string, realWorkspace: string): string[] {
  const dirs: string[] = [];
  function visit(parent: string) {
    for (const entry of fs.readdirSync(path.join(repo, parent), { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const rel = path.join(parent, entry.name);
      if (path.join(repo, rel) === realWorkspace) continue;
      const dst = path.join(realWorkspace, rel);
      if (entry.name === "node_modules") {
        if (fs.lstatSync(dst, { throwIfNoEntry: false })) continue;
        // Reject even in-repo links: never resolve a dependency root through a link.
        // Links *inside* the directory are opaque to discovery and preserved by cp -a.
        if (entry.isSymbolicLink()) throw new WorkspaceGuardError("UNSAFE_DEPS_PATH", `Linked dependency root: ${rel}`);
        if (entry.isDirectory()) dirs.push(rel);
        continue;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory() || isSensitiveRelativePath(rel)) continue;
      // Descend only while both trees have real directories at this depth.
      if (!fs.lstatSync(dst, { throwIfNoEntry: false })?.isDirectory() ||
          !fs.realpathSync(dst).startsWith(realWorkspace + path.sep)) continue;
      visit(rel);
    }
  }
  visit("");
  return dirs.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || (a < b ? -1 : a > b ? 1 : 0));
}

function availableDependencyDestination(workspace: string, realWorkspace: string, rel: string): boolean {
  // Check each component before looking below it. HEAD may contain links or
  // files where the current source has directories, or omit a package entirely.
  let parent = workspace;
  if (!fs.lstatSync(parent).isDirectory()) return false;
  for (const name of rel.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, name);
    if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  const realParent = fs.realpathSync(parent);
  if (realParent !== realWorkspace && !realParent.startsWith(realWorkspace + path.sep)) return false;
  return !fs.lstatSync(path.join(workspace, rel), { throwIfNoEntry: false });
}

// cp -a can leave nonempty, read-only directories even on failure. Only
// repair real directories in our own incomplete copy, never symlink targets.
function removeIncompleteCopy(target: string): void {
  const remove = () => fs.rmSync(target, { recursive: true, force: true });
  try { remove(); }
  catch {
    const pending = [target];
    while (pending.length) {
      const dir = pending.pop()!;
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) pending.push(path.join(dir, name));
    }
    remove();
  }
}

function copyDependencyDirectory(src: string, dst: string): void {
  const clone = process.platform === "darwin" ? "-c" : process.platform === "linux" ? "--reflink=auto" : undefined;
  if (clone) {
    if (spawnSync("cp", ["-a", clone, src, dst]).status === 0) return;
    removeIncompleteCopy(dst);
  }
  const copy = spawnSync("cp", ["-a", src, dst], { encoding: "utf8" });
  if (copy.status !== 0) {
    removeIncompleteCopy(dst);
    throw new WorkspaceGuardError("COPY_DEPS_FAILED", `Failed to copy node_modules: ${copy.error?.message ?? copy.stderr}`);
  }
}

function copyDependencies(repo: string, workspace: string, excludedSensitiveFiles: string[]): void {
  const realRepo = fs.realpathSync(repo);
  const realWorkspace = fs.realpathSync(workspace);
  let copied = false;
  for (const rel of dependencyDirectories(realRepo, realWorkspace)) {
    const src = path.join(realRepo, rel);
    // Recheck after discovery, before copying anything from this path.
    if (!fs.lstatSync(src, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(src) !== src ||
        !src.startsWith(realRepo + path.sep)) {
      throw new WorkspaceGuardError("UNSAFE_DEPS_PATH", `Unsafe dependency directory: ${rel}`);
    }
    if (!availableDependencyDestination(workspace, realWorkspace, rel)) continue;
    const dst = path.join(workspace, rel);
    copyDependencyDirectory(src, dst);
    // Check the copied root itself before the filter can descend or remove anything.
    if (!fs.lstatSync(dst).isDirectory() || fs.realpathSync(dst) !== path.join(realWorkspace, rel)) {
      throw new WorkspaceGuardError("UNSAFE_DEPS_PATH", `Unsafe dependency copy: ${rel}`);
    }
    removeSensitiveFilesRecursively(workspace, dst, excludedSensitiveFiles, true);
    copied = true;
  }
  if (copied) {
    const exclude = path.join(workspace, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, "\nnode_modules/\n**/node_modules/\n");
  }
}

/**
 * Creates a completely isolated working copy of the source repository without
 * modifying the source repository, copying .git/hooks or remotes, or exposing .env/secrets.
 */
export function createControlledWorkspace(options: CreateControlledWorkspaceOptions): CreatedWorkspaceResult {
  const inspected = inspectSourceRepo(options.sourceRepoPath);

  if (options.fromHead && options.snapshotDirty) {
    throw new WorkspaceGuardError(
      "CONFLICTING_FLAGS",
      "Cannot specify both --from-head and --snapshot-dirty. Choose one baseline mode.",
    );
  }

  if (inspected.dirtyFiles.length > 0 && !options.fromHead && !options.snapshotDirty) {
    const preview = inspected.dirtyFiles.slice(0, 8).join(", ");
    const extra = inspected.dirtyFiles.length > 8 ? ` (+${inspected.dirtyFiles.length - 8} more)` : "";
    throw new WorkspaceGuardError(
      "DIRTY_SOURCE_REPO",
      `Source repository "${inspected.repoPath}" has ${inspected.dirtyFiles.length} uncommitted/untracked file(s): ${preview}${extra}.\n` +
        `Hargent refuses to silently ignore or overwrite uncommitted work. Pass --from-head to isolate committed HEAD (leaving your working tree untouched) or --snapshot-dirty to copy your current non-sensitive working tree into the isolated sandbox.`,
    );
  }

  const workspacePath = path.resolve(options.workspacePath);
  if (fs.existsSync(workspacePath)) {
    throw new WorkspaceGuardError("WORKSPACE_EXISTS", `Controlled workspace path already exists: ${workspacePath}`);
  }
  const eligiblePaths = options.snapshotDirty ? snapshotEligiblePaths(inspected.repoPath) : undefined;
  fs.mkdirSync(workspacePath, { recursive: true });

  // 1. Extract exact committed HEAD via git archive (excludes .git, hooks, remotes, untracked secrets)
  const archiveRes = spawnSync(
    "bash",
    [
      "-o",
      "pipefail",
      "-c",
      `git -C ${JSON.stringify(inspected.repoPath)} archive --format=tar HEAD | tar -x -C ${JSON.stringify(workspacePath)}`,
    ],
    { encoding: "utf8" },
  );
  if (archiveRes.status !== 0) {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    throw new WorkspaceGuardError(
      "ARCHIVE_FAILED",
      `Failed to export clean HEAD snapshot from ${inspected.repoPath}: ${archiveRes.stderr}`,
    );
  }

  const excludedSensitiveFiles: string[] = [];
  removeSensitiveFilesRecursively(workspacePath, workspacePath, excludedSensitiveFiles);

  // 2. Optionally overlay non-sensitive dirty working tree edits if user explicitly chose --snapshot-dirty
  const initMode: "head" | "snapshot_dirty" = options.snapshotDirty ? "snapshot_dirty" : "head";
  if (eligiblePaths) {
    for (const rel of inspected.dirtyFiles) {
      if (isSensitiveRelativePath(rel)) {
        excludedSensitiveFiles.push(rel);
        continue;
      }
      const srcAbs = path.resolve(inspected.repoPath, rel);
      const dstAbs = path.resolve(workspacePath, rel);
      // Guard against path traversal outside source or workspace
      if (!srcAbs.startsWith(`${inspected.repoPath}${path.sep}`) || !dstAbs.startsWith(`${workspacePath}${path.sep}`)) {
        continue;
      }
      // An index deletion can leave an ignored local file on disk. Drop the archived copy too.
      if (!eligiblePaths.has(rel) || !fs.existsSync(srcAbs)) {
        fs.rmSync(dstAbs, { recursive: true, force: true });
        continue;
      }
      const stat = fs.lstatSync(srcAbs);
      if (stat.isSymbolicLink()) {
        // Avoid copying host-escaping symlinks
        excludedSensitiveFiles.push(rel);
        continue;
      }
      if (stat.isFile()) {
        fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
        fs.copyFileSync(srcAbs, dstAbs);
      }
    }
  }

  // 3. Initialize isolated git repo inside workspace (zero remotes, zero hooks)
  const init = runGit(workspacePath, ["init", "-q"]);
  if (init.status !== 0) {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    throw new WorkspaceGuardError("GIT_INIT_FAILED", `Failed to initialize isolated git copy: ${init.stderr}`);
  }
  runGit(workspacePath, ["config", "user.name", "Hargent Sandbox"]);
  runGit(workspacePath, ["config", "user.email", "sandbox@hargent.local"]);
  runGit(workspacePath, ["config", "core.hooksPath", "/dev/null"]);
  // Only this filtered snapshot needs -f: the fresh index has forgotten which ignored paths HEAD tracked.
  const add = runGit(workspacePath, ["add", "-f", "-A"]);
  if (add.status !== 0) {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    throw new WorkspaceGuardError("GIT_ADD_FAILED", `Failed to stage isolated base snapshot: ${add.stderr}`);
  }
  const commitMsg = initMode === "snapshot_dirty" ? "hargent-base-dirty-snapshot" : "hargent-base";
  const commit = runGit(workspacePath, ["commit", "--allow-empty", "-q", "-m", commitMsg]);
  if (commit.status !== 0) {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    throw new WorkspaceGuardError("GIT_COMMIT_FAILED", `Failed to create isolated base commit: ${commit.stderr}`);
  }
  const baseShaRes = runGit(workspacePath, ["rev-parse", "HEAD"]);
  const workspaceBaseCommit = baseShaRes.stdout.trim();

  // 4. Dependencies are local-only additions to the already committed baseline.
  if (options.copyDeps) {
    try {
      copyDependencies(inspected.repoPath, workspacePath, excludedSensitiveFiles);
    } catch (error) {
      removeIncompleteCopy(workspacePath);
      if (error instanceof WorkspaceGuardError) throw error;
      throw new WorkspaceGuardError("COPY_DEPS_FAILED", `Failed to prepare dependencies: ${String(error)}`);
    }
  }

  const initialDigest = computeWorkspaceDigest(workspacePath, workspaceBaseCommit);

  return {
    source: {
      repoPath: inspected.repoPath,
      baseCommit: inspected.baseCommit,
      dirtyAtStart: inspected.dirtyFiles.length > 0,
      dirtyFilesAtStart: inspected.dirtyFiles,
      initMode,
    },
    workspacePath,
    workspaceBaseCommit,
    initialDigest,
    excludedSensitiveFiles: Array.from(new Set(excludedSensitiveFiles)).sort(),
  };
}

/** Trace v2 fingerprints file contents and symlink targets independently of Git state. */
export function computeCodeTreeDigest(workspacePath: string): string {
  const paths: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(path.join(workspacePath, dir), { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git" || entry.name === "node_modules") continue;
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else paths.push(rel);
    }
  }
  walk("");
  const hash = crypto.createHash("sha256");
  for (const rel of paths.sort()) {
    const file = path.join(workspacePath, rel);
    hash.update(`F:${rel}\0`);
    if (fs.existsSync(file)) {
      const st = fs.lstatSync(file);
      if (st.isFile()) hash.update(fs.readFileSync(file));
      else if (st.isSymbolicLink()) hash.update(`L:${fs.readlinkSync(file)}`);
      // Special files contribute only the path and delimiters. Never open a FIFO.
    } else {
      // Trace v2 treats a dangling link as a missing file.
      hash.update("DELETED");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Computes a deterministic SHA-256 fingerprint of the controlled working copy state
 * (base commit + git status + exact file bytes of all changed/untracked non-ignored files).
 */
export function computeWorkspaceDigest(workspacePath: string, baseCommit: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(`base:${baseCommit}\n`);

  const headRes = runGit(workspacePath, ["rev-parse", "HEAD"]);
  if (headRes.status !== 0) {
    hash.update(`head_error:${headRes.status}\n`);
  } else {
    hash.update(`head:${headRes.stdout.trim()}\n`);
  }

  const statusRes = runGit(workspacePath, ["status", "--porcelain", "-uall"]);
  if (statusRes.status !== 0) {
    hash.update(`status_error:${statusRes.status}\n`);
    return hash.digest("hex");
  }
  const lines = statusRes.stdout
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .sort();
  hash.update(`status:\n${lines.join("\n")}\n`);

  const paths = parsePorcelainPaths(statusRes.stdout);
  for (const rel of paths) {
    const abs = path.resolve(workspacePath, rel);
    hash.update(`file:${rel}\n`);
    if (fs.existsSync(abs)) {
      const st = fs.lstatSync(abs);
      if (st.isFile()) {
        hash.update(fs.readFileSync(abs));
      } else if (st.isSymbolicLink()) {
        hash.update(`symlink:${fs.readlinkSync(abs)}`);
      }
    } else {
      hash.update("DELETED");
    }
    hash.update("\n");
  }

  return hash.digest("hex");
}

export interface WorkspaceDiffResult {
  patch: string;
  stat: string;
  changedFiles: string[];
  excludedSensitiveUntracked: string[];
}

/**
 * Generates an accurate git unified diff (including newly added non-sensitive files)
 * inside the isolated controlled workspace relative to workspaceBaseCommit.
 * Uses a temporary GIT_INDEX_FILE so calling getWorkspaceDiff is 100% read-only
 * and never mutates the workspace's .git/index.
 */
export function getWorkspaceDiff(workspacePath: string, baseCommit: string): WorkspaceDiffResult {
  const untrackedRes = runGit(workspacePath, ["ls-files", "--others", "--exclude-standard"]);
  const untracked = untrackedRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const excludedSensitiveUntracked: string[] = [];
  const safeUntracked: string[] = [];
  for (const rel of untracked) {
    if (isSensitiveRelativePath(rel)) {
      excludedSensitiveUntracked.push(rel);
    } else {
      safeUntracked.push(rel);
    }
  }

  const realIndex = path.join(workspacePath, ".git", "index");
  // Even intent-to-add can store Git objects. Keep both index and objects outside the delivery tree.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-diff-"));
  const tempIndex = path.join(scratch, "index");
  const objects = path.join(scratch, "objects");
  const envWithTmpIndex: NodeJS.ProcessEnv = {
    ...process.env, GIT_INDEX_FILE: tempIndex, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(workspacePath, ".git", "objects"),
  };

  try {
    fs.mkdirSync(objects);
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tempIndex);
    }
    if (safeUntracked.length > 0) {
      runGit(workspacePath, ["add", "-N", "--", ...safeUntracked], { env: envWithTmpIndex });
    }

    const diffRes = runGit(workspacePath, ["diff", baseCommit], { env: envWithTmpIndex });
    const statRes = runGit(workspacePath, ["diff", "--stat", baseCommit], { env: envWithTmpIndex });
    const namesRes = runGit(workspacePath, ["diff", "--name-only", baseCommit], { env: envWithTmpIndex });

    const changedFiles = namesRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((f) => !isSensitiveRelativePath(f))
      .sort();

    return {
      patch: diffRes.stdout,
      stat: statRes.stdout.trim(),
      changedFiles,
      excludedSensitiveUntracked,
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Read-only check of whether the user's original source repository has drifted
 * since the task was created. Never modifies the source repository.
 */
export function checkSourceRepoDrift(
  source: SourceRepoSnapshot,
  taskChangedFiles: readonly string[],
): SourceDriftInfo {
  if (!fs.existsSync(source.repoPath)) {
    return {
      currentHead: null,
      headChanged: true,
      currentDirtyFiles: [],
      overlappingDirtyFiles: [],
      warning: `Source repository path no longer exists: ${source.repoPath}`,
    };
  }

  const headRes = runGit(source.repoPath, ["rev-parse", "--verify", "HEAD"]);
  const currentHead = headRes.status === 0 ? headRes.stdout.trim() : null;
  const headChanged = currentHead !== null && currentHead !== source.baseCommit;

  const statusRes = runGit(source.repoPath, ["status", "--porcelain", "-uall"]);
  const currentDirtyFiles = statusRes.status === 0 ? parsePorcelainPaths(statusRes.stdout) : [];
  const changedSet = new Set(taskChangedFiles);
  const overlappingDirtyFiles = currentDirtyFiles.filter((f) => changedSet.has(f));

  const warnings: string[] = [];
  if (headChanged) {
    warnings.push(`Source HEAD moved (${source.baseCommit.slice(0, 10)} -> ${currentHead?.slice(0, 10)})`);
  }
  if (overlappingDirtyFiles.length > 0) {
    warnings.push(`Source has uncommitted changes overlapping: ${overlappingDirtyFiles.join(", ")}`);
  }

  return {
    currentHead,
    headChanged,
    currentDirtyFiles,
    overlappingDirtyFiles,
    ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
  };
}

/** Export destinations cannot become a second writer into task workspaces or their WAL. */
export function writeExport(outPath: string, data: string, protectedRoot: string): string {
  const resolved = path.resolve(outPath);
  const root = fs.realpathSync(protectedRoot).toLowerCase();
  const parent = path.dirname(resolved);
  let ancestor = parent;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
  const existing = fs.realpathSync(ancestor).toLowerCase();
  if (existing === root || existing.startsWith(root + path.sep) ||
      fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new WorkspaceGuardError("UNSAFE_EXPORT", "Choose an export path outside managed tasks without a symlink target.");
  fs.mkdirSync(parent, { recursive: true });
  atomicWrite(resolved, data);
  return resolved;
}

export function exportPatchFile(workspacePath: string, baseCommit: string, outPath: string, protectedRoot = workspacePath): {
  outPath: string;
  bytes: number;
  changedFiles: string[];
} {
  const diff = getWorkspaceDiff(workspacePath, baseCommit);
  const resolved = writeExport(outPath, diff.patch, protectedRoot);
  return {
    outPath: resolved,
    bytes: Buffer.byteLength(diff.patch, "utf8"),
    changedFiles: diff.changedFiles,
  };
}

const ROOT_CONVENTION_ENTRIES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"] as const;
const GITHUB_CONVENTION_ENTRIES = ["CONTRIBUTING.md"] as const;

/**
 * Discovers conventional repository guideline entry filenames strictly inside the
 * controlled workspace copy. Never reads file contents, never follows symlinks,
 * never inspects host/parent/user-skill directories, and never treats repo files as authorization.
 */
export function discoverWorkspaceConventionEntries(workspacePath: string): string[] {
  if (!workspacePath || !fs.existsSync(workspacePath)) return [];
  const found: string[] = [];

  try {
    const rootEntries = fs.readdirSync(workspacePath, { withFileTypes: true });
    const rootFileNames = new Set(
      rootEntries.filter((e) => e.isFile() && !e.isSymbolicLink()).map((e) => e.name),
    );
    for (const candidate of ROOT_CONVENTION_ENTRIES) {
      if (rootFileNames.has(candidate) && !isSensitiveRelativePath(candidate)) {
        found.push(candidate);
      }
    }

    const githubEntry = rootEntries.find(
      (e) => e.name === ".github" && e.isDirectory() && !e.isSymbolicLink(),
    );
    if (githubEntry) {
      const ghEntries = fs.readdirSync(path.join(workspacePath, ".github"), { withFileTypes: true });
      const ghFileNames = new Set(
        ghEntries.filter((e) => e.isFile() && !e.isSymbolicLink()).map((e) => e.name),
      );
      for (const candidate of GITHUB_CONVENTION_ENTRIES) {
        const rel = `.github/${candidate}`;
        if (ghFileNames.has(candidate) && !isSensitiveRelativePath(rel)) {
          found.push(rel);
        }
      }
    }
  } catch {
    return [];
  }

  return found;
}
