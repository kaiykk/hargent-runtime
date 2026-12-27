import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { discoverRepoPolicyFiles, type RepoPolicySources, type WorkspaceDeliverySnapshot } from "../../core/src/index.js";

/**
 * Safely resolves a relative path inside `workspaceRoot` WITHOUT following any symlink
 * at any directory or leaf component, and verifies `realpathSync` containment.
 */
function resolveSafeWorkspaceFile(workspaceRoot: string, relPath: string): string | undefined {
  try {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return undefined;
    const wsReal = fs.realpathSync(workspaceRoot);
    const segments = relPath.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) return undefined;

    let current = wsReal;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]!);
      if (!fs.existsSync(current)) return undefined;
      const lst = fs.lstatSync(current);
      if (lst.isSymbolicLink()) return undefined;
      if (i < segments.length - 1 && !lst.isDirectory()) return undefined;
      if (i === segments.length - 1 && !lst.isFile()) return undefined;
    }

    const fileReal = fs.realpathSync(current);
    if (fileReal !== wsReal && !fileReal.startsWith(`${wsReal}${path.sep}`)) {
      return undefined;
    }
    return fileReal;
  } catch {
    return undefined;
  }
}

function readSafeWorkspaceFile(workspaceRoot: string, relPath: string, maxChars = 48_000): string | undefined {
  const safePath = resolveSafeWorkspaceFile(workspaceRoot, relPath);
  if (!safePath) return undefined;
  try {
    return maxChars === 0 ? "" : fs.readFileSync(safePath, "utf8").slice(0, maxChars);
  } catch {
    return undefined;
  }
}

function readContainerFileIfPresent(containerId: string | undefined, containerPath: string): string | undefined {
  if (!containerId) return undefined;
  try {
    const res = spawnSync("docker", ["exec", containerId, "cat", containerPath], {
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim().length > 0) {
      return res.stdout.slice(0, 64_000);
    }
  } catch {
    // Ignore when docker shim / no container / file absent
  }
  return undefined;
}

/**
 * Generically discovers repository policy files from any workspace + optional sandbox `/rules/CONTRIBUTING_RULES.md`.
 * Strictly refuses symlinks and any path escaping `workspacePath` (P0-2).
 * Contains ZERO repo-name hardcoding so it works identically on Dev and unseen Holdout repositories.
 */
export function loadRepoPolicySources(params: {
  workspacePath?: string;
  containerId?: string;
  promptText?: string;
}): RepoPolicySources {
  const ws = params.workspacePath;
  return discoverRepoPolicyFiles(
    (file, limit) => ws ? readSafeWorkspaceFile(ws, file, limit) : undefined,
    params.promptText,
    readContainerFileIfPresent(params.containerId, "/rules/CONTRIBUTING_RULES.md"),
  );
}

/**
 * Captures a fast (<30ms) host-side git snapshot of candidate changes, commits, and diff
 * for deterministic pre-delivery auditing.
 */
export function captureWorkspaceDeliverySnapshot(params: {
  workspacePath: string;
  baseCommit?: string;
}): WorkspaceDeliverySnapshot {
  const { workspacePath, baseCommit } = params;
  const git = (args: string[]) =>
    spawnSync("git", ["-C", workspacePath, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 10 * 1024 * 1024,
    });

  const base = baseCommit?.trim() || "HEAD";
  const revCountRes = baseCommit
    ? git(["rev-list", "--count", `${baseCommit}..HEAD`])
    : { status: 1, stdout: "0" };
  const hasCommit =
    revCountRes.status === 0 && Number.parseInt((revCountRes.stdout ?? "0").trim(), 10) > 0;

  let commitSubject: string | null = null;
  let commitBody: string | null = null;
  if (hasCommit) {
    const subj = git(["log", "-1", "--format=%s"]);
    const body = git(["log", "-1", "--format=%b"]);
    if (subj.status === 0) commitSubject = (subj.stdout ?? "").trim();
    if (body.status === 0) commitBody = (body.stdout ?? "").trim();
  }

  const diffFilesRes = git(["diff", "--name-only", base, "--", ".", ":(exclude)AGENTS.md"]);
  const untrackedRes = git(["ls-files", "--others", "--exclude-standard"]);
  const fileSet = new Set<string>();
  for (const out of [diffFilesRes.stdout ?? "", untrackedRes.stdout ?? ""]) {
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && trimmed !== "AGENTS.md" && !trimmed.startsWith(".cache/")) {
        fileSet.add(trimmed);
      }
    }
  }

  const diffRes = git(["diff", base, "--", ".", ":(exclude)AGENTS.md", ":(exclude).cache/**"]);
  const addedDiffText = diffRes.status === 0 ? (diffRes.stdout ?? "") : "";

  const branchRes = git(["branch", "--show-current"]);
  const currentBranch = branchRes.status === 0 ? ((branchRes.stdout ?? "").trim() || null) : null;

  return {
    changedFiles: [...fileSet].sort(),
    addedDiffText,
    hasCommit,
    commitSubject,
    commitBody,
    currentBranch,
  };
}
