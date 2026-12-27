import { projectTaskState, type LogEntry } from "./action-log.js";
import { validateTrustedManifest } from "./release-gate.js";
import { isSensitiveRelativePath, redactSecrets } from "./sanitize.js";

export interface CheckpointFile { path: string; sha256: string; mode: number }

export function checkCheckpointPath(name: string) {
  if (!name || /[\\:\x00-\x1f]/.test(name) || name.split("/").some(p => !p || p === "." || p === "..") ||
      isSensitiveRelativePath(name)) throw new Error("Invalid checkpoint path.");
}

export function checkpointState(entries: LogEntry[]) {
  const state = projectTaskState(entries);
  const { task, lastPiCheckpointOffset } = state;
  if (task.status === "running" || task.activePid !== undefined || state.activeContainers.size ||
      task.status === "awaiting_recovery_decision" || state.recoverySeq !== undefined ||
      state.pendingIntent || state.unrecordedVerifications.size)
    throw new Error("Running or unresolved task. Complete recovery before checkpointing.");
  if (!/^[a-zA-Z0-9_-]+$/.test(task.taskId) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.workspaceBaseCommit) ||
      !/^[a-f0-9]{64}$/.test(task.lastKnownWorkspaceFingerprint) ||
      !Number.isSafeInteger(lastPiCheckpointOffset) || lastPiCheckpointOffset < 0 ||
      !Number.isSafeInteger(state.specVersion) || state.specVersion < 1 ||
      (task.policy !== undefined && task.policy !== "adaptive" && task.policy !== "fixed") ||
      entries.some(e => !Number.isFinite(Date.parse(e.timestamp)))) throw new Error("Invalid checkpoint state.");
  if (task.trustedManifest !== undefined) validateTrustedManifest(task.trustedManifest);
  return state;
}

export function checkpointSummary(state: ReturnType<typeof checkpointState>, walCursor: number, piCheckpointOffset: number) {
  const { task, reservedRequestsCount: consumedRequests, unsettledRequestsCount: unsettledRequests, consumedWallMs } = state;
  const { maxRequests, maxWallSec } = task.localBudget ?? { maxRequests: 250, maxWallSec: 1800 };
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 0 || typeof maxWallSec !== "number" ||
      !Number.isFinite(maxWallSec * 1000) || maxWallSec < 0 || !Number.isFinite(consumedWallMs) || consumedWallMs < 0)
    throw new Error("Invalid checkpoint budget.");
  return {
    schemaVersion: "checkpoint.v1" as const, taskId: task.taskId, policy: task.policy ?? "fixed",
    baseCommit: task.workspaceBaseCommit, workspaceDigest: task.lastKnownWorkspaceFingerprint,
    // Release gates bind workspaceTreeSha to this same digest (including untracked edits).
    workspaceTreeSha: task.lastKnownWorkspaceFingerprint, walCursor, piCheckpointOffset,
    specVersion: state.specVersion, readOnlyTurn: task.readOnlyTurn ?? false,
    writePolicy: task.writePolicy ?? { allowGlobs: ["**"] }, trustedManifest: task.trustedManifest ?? null,
    grants: task.readOnlyTurn ? [] : [...state.authorizations.values()],
    budget: { maxRequests, maxWallSec, consumedRequests, unsettledRequests,
      remainingRequests: Math.max(0, maxRequests - consumedRequests), consumedWallMs,
      remainingWallMs: Math.max(0, maxWallSec * 1000 - consumedWallMs) },
  };
}

// Canonical bytes are reconstructed from the observed payload and replay, never
// from paths or budget assertions supplied by the manifest itself.
export function checkpointManifest(summary: ReturnType<typeof checkpointSummary>, files: CheckpointFile[], directories: string[]) {
  for (const file of files) checkCheckpointPath(file.path);
  for (const dir of directories) checkCheckpointPath(dir);
  const data = JSON.stringify({ ...summary, directories: directories.toSorted(),
    files: files.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) }, null, 2) + "\n";
  if (redactSecrets(data) !== data) throw new Error("Sensitive checkpoint metadata.");
  return data;
}
