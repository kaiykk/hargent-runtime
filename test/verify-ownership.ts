import fs from "node:fs";
import path from "node:path";

export interface VerificationStartedEvent {
  eventIndex: number;
  verificationId: string;
  containerName: string;
  snapshotName: string;
  childPid: number | null;
}

const SNAPSHOT_NAME_RE = /^hargent-verify-snap-[A-Za-z0-9._-]+$/;

export function taskSnapshotRoot(stateDir: string, taskId: string): string {
  return path.join(stateDir, "tasks", taskId, "shell-copies");
}

export function expectedVerifyContainerPrefix(taskId: string): string {
  const shortVerify = `${taskId}-verify`.replace(/[^a-zA-Z0-9-]/g, "").slice(-16) || "task";
  return `hargent-cli-${shortVerify}-`;
}

export function isOwnedVerifyContainerName(taskId: string, containerName: string): boolean {
  const prefix = expectedVerifyContainerPrefix(taskId);
  if (!containerName.startsWith(prefix)) return false;
  const suffix = containerName.slice(prefix.length);
  return /^[0-9a-f]{8}$/.test(suffix);
}

/**
 * Resolves a verification snapshot directory strictly as a direct, non-symlink child
 * of `allowedTmpRoot` whose basename matches `^hargent-verify-snap-[A-Za-z0-9._-]+$`.
 * Returns null on any traversal, cross-directory, symlink, or naming mismatch.
 */
export function resolveOwnedSnapshotDir(allowedTmpRoot: string, snapshotName: string): string | null {
  if (!allowedTmpRoot || !snapshotName) return null;
  if (snapshotName.includes("/") || snapshotName.includes("\\") || snapshotName.includes("..")) {
    return null;
  }
  if (!SNAPSHOT_NAME_RE.test(snapshotName)) {
    return null;
  }
  const rootResolved = path.resolve(allowedTmpRoot);
  const candidate = path.resolve(rootResolved, snapshotName);
  if (path.dirname(candidate) !== rootResolved) {
    return null;
  }
  if (fs.existsSync(candidate)) {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return null;
    }
  }
  return candidate;
}

/**
 * Verifies that the container's `/workspace` mount source matches the exact owned
 * `<allowedTmpRoot>/<snapshotName>/workspace` directory before any signal or removal.
 */
export function isOwnedContainerMountSource(
  allowedTmpRoot: string,
  snapshotName: string,
  actualMountSource: string,
): boolean {
  const ownedParent = resolveOwnedSnapshotDir(allowedTmpRoot, snapshotName);
  if (!ownedParent) return false;
  const trimmed = actualMountSource.trim();
  if (!trimmed) return false;
  const expectedWorkspace = path.resolve(ownedParent, "workspace");
  return path.resolve(trimmed) === expectedWorkspace;
}

/**
 * Safely deletes ONLY a verified direct child snapshot directory inside `allowedTmpRoot`.
 * Refuses (returns false without deleting) if ownership checks fail.
 */
export function safeRemoveOwnedSnapshot(allowedTmpRoot: string, snapshotName: string): boolean {
  const ownedParent = resolveOwnedSnapshotDir(allowedTmpRoot, snapshotName);
  if (!ownedParent) return false;
  fs.rmSync(ownedParent, { recursive: true, force: true });
  return true;
}

/**
 * Reads `<stateDir>/tasks/<taskId>/events.jsonl` and returns ONLY a newly appended
 * `verification_started` event (at index >= minEventIndex) matching `taskId` and
 * `expectedVerificationId` whose containerName and snapshotName pass ownership checks.
 */
export function findNewOwnedVerificationStartedEvent(
  eventsFilePath: string,
  options: {
    taskId: string;
    expectedVerificationId: string;
    minEventIndex: number;
    allowedTmpRoot: string;
  },
): VerificationStartedEvent | null {
  if (!fs.existsSync(eventsFilePath)) return null;
  const lines = fs
    .readFileSync(eventsFilePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = Math.max(0, options.minEventIndex); i < lines.length; i += 1) {
    let parsed: { type?: unknown; details?: Record<string, unknown> };
    try {
      parsed = JSON.parse(lines[i]!) as { type?: unknown; details?: Record<string, unknown> };
    } catch {
      continue;
    }
    if (parsed.type !== "verification_started" || !parsed.details) continue;
    const verificationId = typeof parsed.details.verificationId === "string" ? parsed.details.verificationId : "";
    const containerName = typeof parsed.details.containerName === "string" ? parsed.details.containerName : "";
    const snapshotName = typeof parsed.details.snapshotName === "string" ? parsed.details.snapshotName : "";
    const childPid = typeof parsed.details.childPid === "number" ? parsed.details.childPid : null;

    if (verificationId !== options.expectedVerificationId) continue;
    if (!isOwnedVerifyContainerName(options.taskId, containerName)) continue;
    if (!resolveOwnedSnapshotDir(options.allowedTmpRoot, snapshotName)) continue;

    return {
      eventIndex: i,
      verificationId,
      containerName,
      snapshotName,
      childPid,
    };
  }
  return null;
}

export function countTaskEvents(eventsFilePath: string): number {
  if (!fs.existsSync(eventsFilePath)) return 0;
  return fs
    .readFileSync(eventsFilePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean).length;
}

export interface OwnedLiveVerification {
  taskId: string;
  eventIndex: number;
  verificationId: string;
  containerName: string;
  snapshotName: string;
  snapshotParent: string;
  childPid: number | null;
}

export interface EarlyExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface WaitForOwnedVerificationOptions {
  stateDir: string;
  taskId: string | null;
  knownTaskIds?: ReadonlySet<string>;
  expectedVerificationId: string;
  minEventIndex: number;
  commandToken: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  getEarlyExit?: () => EarlyExitInfo | null;
  inspectMountSource: (containerName: string) => string;
  inspectContainerProcesses: (containerName: string) => { ok: boolean; output: string };
}

function summarizeEventsFile(eventsFilePath: string): { count: number; lastEvent: string } {
  if (!fs.existsSync(eventsFilePath)) return { count: 0, lastEvent: "(file missing)" };
  const lines = fs
    .readFileSync(eventsFilePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { count: 0, lastEvent: "(empty)" };
  try {
    const parsed = JSON.parse(lines[lines.length - 1]!) as {
      type?: unknown;
      details?: Record<string, unknown>;
    };
    const vid = typeof parsed.details?.verificationId === "string" ? `/${parsed.details.verificationId}` : "";
    return { count: lines.length, lastEvent: `${String(parsed.type ?? "unknown")}${vid}` };
  } catch {
    return { count: lines.length, lastEvent: "(unparseable)" };
  }
}

function clipDiagnostic(text: string, maxChars = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}...(truncated)`;
}

/**
 * Bounded synchronization helper that waits until a specific task's specific verification
 * (`expectedVerificationId` at event index >= `minEventIndex`) has:
 * 1. appended an ownership-validated `verification_started` event,
 * 2. mounted the exact owned `<taskDir>/shell-copies/<snapshotName>/workspace` directory, and
 * 3. actually started the expected command (`commandToken`) inside that owned container.
 *
 * Fails fast with actionable phase/event/stderr diagnostics if the spawned CLI exits early
 * or if the bounded timeout elapses.
 */
export async function waitForOwnedVerificationRunning(
  opts: WaitForOwnedVerificationOptions,
): Promise<OwnedLiveVerification> {
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 30_000);
  const pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? 100);
  const deadline = Date.now() + timeoutMs;
  const knownTaskIds = opts.knownTaskIds ?? new Set<string>();

  let resolvedTaskId = opts.taskId;
  let phase = resolvedTaskId ? "waiting_for_verification_started" : "resolving_task";
  let lastMatchedEvent: VerificationStartedEvent | null = null;
  let lastMountSource = "";
  let lastTopOk = false;
  let lastTopOutput = "";

  const formatContext = () => {
    const eventsInfo = resolvedTaskId
      ? summarizeEventsFile(path.join(opts.stateDir, "tasks", resolvedTaskId, "events.jsonl"))
      : { count: 0, lastEvent: "(task unresolved)" };
    return [
      `phase=${phase}`,
      `taskId=${resolvedTaskId ?? "(unresolved)"}`,
      `expectedVerificationId=${opts.expectedVerificationId}`,
      `commandToken=${opts.commandToken}`,
      `minEventIndex=${opts.minEventIndex}`,
      `eventsCount=${eventsInfo.count}`,
      `lastEvent=${eventsInfo.lastEvent}`,
      ...(lastMatchedEvent
        ? [
            `eventIndex=${lastMatchedEvent.eventIndex}`,
            `containerName=${lastMatchedEvent.containerName}`,
            `snapshotName=${lastMatchedEvent.snapshotName}`,
            `mountSource=${lastMountSource || "(empty)"}`,
            `topOk=${lastTopOk}`,
            ...(lastTopOutput ? [`topSnippet=${JSON.stringify(clipDiagnostic(lastTopOutput, 240))}`] : []),
          ]
        : []),
    ].join(", ");
  };

  while (Date.now() < deadline) {
    const early = opts.getEarlyExit?.();
    if (early) {
      throw new Error(
        `CLI exited early before owned verification started (${formatContext()}, ` +
          `exitCode=${early.code}, signal=${early.signal}, ` +
          `stderr=${JSON.stringify(clipDiagnostic(early.stderr, 500))}, ` +
          `stdout=${JSON.stringify(clipDiagnostic(early.stdout, 300))})`,
      );
    }

    if (!resolvedTaskId) {
      phase = "resolving_task";
      const tasksRoot = path.join(opts.stateDir, "tasks");
      if (fs.existsSync(tasksRoot)) {
        const newDirs = fs
          .readdirSync(tasksRoot)
          .filter((d) => !knownTaskIds.has(d) && fs.existsSync(path.join(tasksRoot, d, "task.json")));
        if (newDirs.length === 1) {
          resolvedTaskId = newDirs[0]!;
        } else if (newDirs.length > 1) {
          throw new Error(`Ambiguous new task directories in isolated stateDir: ${newDirs.join(", ")}`);
        }
      }
    }

    if (resolvedTaskId) {
      phase = "waiting_for_verification_started";
      const eventsFile = path.join(opts.stateDir, "tasks", resolvedTaskId, "events.jsonl");
      const allowedTmpRoot = taskSnapshotRoot(opts.stateDir, resolvedTaskId);
      const ev = findNewOwnedVerificationStartedEvent(eventsFile, {
        taskId: resolvedTaskId,
        expectedVerificationId: opts.expectedVerificationId,
        minEventIndex: opts.minEventIndex,
        allowedTmpRoot,
      });
      if (ev) {
        lastMatchedEvent = ev;
        phase = "checking_mount_ownership";
        const snapshotParent = resolveOwnedSnapshotDir(allowedTmpRoot, ev.snapshotName);
        const mountSrc = opts.inspectMountSource(ev.containerName);
        lastMountSource = mountSrc;
        if (snapshotParent && mountSrc && isOwnedContainerMountSource(allowedTmpRoot, ev.snapshotName, mountSrc)) {
          phase = "checking_container_process";
          const top = opts.inspectContainerProcesses(ev.containerName);
          lastTopOk = top.ok;
          lastTopOutput = top.output;
          if (top.ok && top.output.includes(opts.commandToken)) {
            return {
              taskId: resolvedTaskId,
              eventIndex: ev.eventIndex,
              verificationId: ev.verificationId,
              containerName: ev.containerName,
              snapshotName: ev.snapshotName,
              snapshotParent,
              childPid: ev.childPid,
            };
          }
        }
      }
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for owned verification running (${formatContext()})`);
}
