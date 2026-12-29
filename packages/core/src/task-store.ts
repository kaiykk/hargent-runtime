import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { capNano, nanoToUsd, usdToNano } from "./budget-preflight.js";
import { atomicWrite, projectTaskState, readLogPrefix, syncDirectory, writeDurable, type DomainEvent, type LocalCap, type RequestReservation, type LogEntry } from "./action-log.js";
import { redactSecrets, sanitizeUnknown } from "./sanitize.js";
import type { SanitizedTaskEvent, TaskRecord, VerificationRecord } from "./types.js";

export type TaskLockOperation = "turn" | "verify" | "recover" | "cancel" | "export" | "signoff";

export interface Cancellation {
  holderToken: string;
  action: "pause" | "abort";
  requestedAt: string;
  requesterPid: number;
  requestId: string;
}

export interface TaskLockInfo {
  pid: number;
  token: string;
  operation: TaskLockOperation;
  acquiredAt: string;
}

export interface TaskLockHandle extends TaskLockInfo {
  taskId: string;
  lockPath: string;
  recoveredVerification?: VerificationRecord;
}

export class TaskLockBusyError extends Error {
  public readonly taskId: string;
  public readonly holderPid: number | null;
  public readonly holderOperation: string;

  constructor(taskId: string, holderPid: number | null, holderOperation: string) {
    super(
      `Task "${taskId}" is currently running (${holderOperation}) under PID ${holderPid ?? "unknown"}. Wait for it to finish or run "hargent pause ${taskId}" first.`,
    );
    this.name = "TaskLockBusyError";
    this.taskId = taskId;
    this.holderPid = holderPid;
    this.holderOperation = holderOperation;
  }
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}

function tryReadLockInfo(lockPath: string, retries = 8): TaskLockInfo | null {
  for (let i = 0; i < retries; i += 1) {
    try {
      const raw = fs.readFileSync(lockPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<TaskLockInfo>;
        if (
          typeof parsed.pid === "number" &&
          Number.isInteger(parsed.pid) &&
          parsed.pid > 0 &&
          typeof parsed.token === "string" &&
          parsed.token.length > 0 &&
          typeof parsed.operation === "string" &&
          typeof parsed.acquiredAt === "string"
        ) {
          return parsed as TaskLockInfo;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return null;
      }
    }
    if (i < retries - 1) {
      sleepSyncMs(5);
    }
  }
  return null;
}

// link(2) publishes the complete inode exclusively. A crash while filling the
// private file cannot leave a visible empty lock, including the reclaim guard.
function publishLock(file: string, handle: TaskLockHandle): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeDurable(tmp, JSON.stringify(handle));
    fs.linkSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function staleIdentity(file: string, taskId: string): string {
  const info = tryReadLockInfo(file);
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile() || (info && isProcessAlive(info.pid)))
    throw new TaskLockBusyError(taskId, info?.pid ?? null, info?.operation ?? "active");
  // Old writers could die between exclusive create and write. Never take over
  // a malformed record that still identifies a live PID.
  if (!info) {
    let pid: number | undefined;
    try { pid = JSON.parse(fs.readFileSync(file, "utf8"))?.pid; } catch { /* incomplete legacy lock */ }
    if (pid && isProcessAlive(pid)) throw new TaskLockBusyError(taskId, pid, "active");
  }
  return [st.dev, st.ino, st.mtimeNs, st.size, info?.token].join("-");
}

export function resolveDefaultStateDir(): string {
  const fromEnv = process.env.HARGENT_STATE_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".hargent-cli");
}

export function generateTaskId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `t-${stamp}-${rand}`;
}

export class TaskStore {
  private readonly rootDir: string;
  private readonly tasksDir: string;

  private readonly held = new Map<string, TaskLockHandle>();

  constructor(stateDir?: string, private readonly quiesce?: (containerId: string) => void,
    private readonly digest?: (task: TaskRecord) => string) {
    this.rootDir = path.resolve(stateDir ?? resolveDefaultStateDir());
    this.tasksDir = path.join(this.rootDir, "tasks");
    fs.mkdirSync(this.tasksDir, { recursive: true });
  }

  public getStateDir(): string {
    return this.rootDir;
  }

  public getTaskDir(taskId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
      throw new Error(`Invalid task ID "${taskId}". Only alphanumeric, '-' and '_' are allowed.`);
    }
    return path.join(this.tasksDir, taskId);
  }

  public getTaskFilePath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "task.json");
  }

  public getEventsFilePath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "events.jsonl");
  }

  public getWorkspacePath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "workspace");
  }

  public getPiSessionPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "pi-session.jsonl");
  }

  public getLockFilePath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "task.lock");
  }

  public getLogPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "action-log.jsonl");
  }

  private missingVerifications(taskId: string, entries: LogEntry[]) {
    const state = projectTaskState(entries);
    const records = [...state.unrecordedVerifications.values()].map(({ actionSeq, resultRef }) => {
      if (resultRef !== `action-results/${actionSeq}.json`) throw new Error("Invalid verification result reference.");
      const record: VerificationRecord = JSON.parse(fs.readFileSync(path.join(this.getTaskDir(taskId), resultRef), "utf8"));
      if (!record?.id || !record.outcome || !record.workspaceDigest) throw new Error("Invalid verification result.");
      return { type: "VERIFICATION_RECORDED" as const, actionSeq, record, timestamp: state.task.updatedAt };
    });
    return { state, records };
  }

  public project(taskId: string) {
    const { entries } = readLogPrefix(this.getLogPath(taskId));
    const { state, records } = this.missingVerifications(taskId, entries);
    // Readers see a committed failure even before the next writer repairs the WAL.
    return records.length ? projectTaskState([...entries, ...records]) : state;
  }

  private stopResiduals(taskId: string): string[] {
    const { entries } = readLogPrefix(this.getLogPath(taskId));
    const ids = entries.length ? [...projectTaskState(entries).activeContainers] : [];
    for (const id of ids) {
      if (!this.quiesce) throw new Error("Cannot prove residual container stopped.");
      this.quiesce(id);
    }
    return ids;
  }

  // Only short, synchronous ownership transitions share this transaction.
  // The kernel releases the SQLite file lock on process death, even on SIGKILL.
  private withCoordLock<T>(taskId: string, fn: () => T): T {
    const dir = this.getTaskDir(taskId);
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "task.coord.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      try { db.exec("BEGIN IMMEDIATE"); }
      catch (err) {
        if ((err as { errcode?: number }).errcode === 5) throw new TaskLockBusyError(taskId, null, "coordination");
        throw err;
      }
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally { db.close(); }
  }

  private reclaim(handle: TaskLockHandle): string[] {
    const { taskId, lockPath } = handle;
    const dead = staleIdentity(lockPath, taskId);
    // Keep a single populated marker visible to older writers while quiescing.
    // Exclusivity comes from SQLite, never a second user-space fence.
    const guard = lockPath + ".reclaim";
    publishLock(guard, handle);
    try {
      const confirm = () => {
        if (staleIdentity(lockPath, taskId) !== dead) throw new TaskLockBusyError(taskId, null, "reclaim");
        if (!tryReadLockInfo(lockPath, 1)) {
          const { entries } = readLogPrefix(this.getLogPath(taskId));
          const pid = entries.length && projectTaskState(entries).task.activePid;
          if (pid && isProcessAlive(pid)) throw new TaskLockBusyError(taskId, pid, "active");
        }
      };
      confirm();
      const stopped = this.stopResiduals(taskId);
      confirm();
      atomicWrite(lockPath, JSON.stringify(handle));
      return stopped;
    } finally {
      fs.unlinkSync(guard);
    }
  }

  // A snapshot is never a takeover. Do not stop containers, repair the log,
  // acknowledge pending cancellation, or turn a crashed writer into a paused task.
  public withCheckpointLock<T>(taskId: string, capture: () => T): T {
    const lockPath = this.getLockFilePath(taskId);
    const handle: TaskLockHandle = { taskId, lockPath, pid: process.pid, token: crypto.randomUUID(),
      operation: "export", acquiredAt: new Date().toISOString() };
    this.withCoordLock(taskId, () => {
      if (fs.existsSync(lockPath) || fs.existsSync(lockPath + ".reclaim") ||
          fs.existsSync(this.pendingAbortFile(taskId)) || fs.existsSync(path.join(this.getTaskDir(taskId), "tail-check.pending")))
        throw new TaskLockBusyError(taskId, null, "busy or needs recovery");
      publishLock(lockPath, handle);
      this.held.set(taskId, handle);
    });
    try { return capture(); }
    finally { this.releaseTaskLock(handle); }
  }

  public acquireTaskLock(taskId: string, operation: TaskLockOperation): TaskLockHandle {
    return this.withCoordLock(taskId, () => this.acquireCoordinated(taskId, operation));
  }

  private acquireCoordinated(taskId: string, operation: TaskLockOperation): TaskLockHandle {
    const dir = this.getTaskDir(taskId);
    const lockPath = this.getLockFilePath(taskId);
    const live = this.readActiveTaskLock(taskId);
    if (live) throw new TaskLockBusyError(taskId, live.pid, live.operation);
    for (const name of fs.readdirSync(dir)) {
      if (name !== "task.lock.reclaim" && !name.startsWith("task.lock.reclaim.")) continue;
      const file = path.join(dir, name);
      // Only the primary legacy guard can represent a live older writer.
      if (name === "task.lock.reclaim") staleIdentity(file, taskId);
      fs.unlinkSync(file);
    }
    const handle: TaskLockHandle = { taskId, lockPath, pid: process.pid, token: crypto.randomUUID(), operation,
      acquiredAt: new Date().toISOString() };
    let stopped: string[] | undefined;
    try {
      publishLock(lockPath, handle);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      stopped = this.reclaim(handle);
    }
    this.held.set(taskId, handle);
    try {
      stopped ??= this.stopResiduals(taskId);
      const file = this.getLogPath(taskId);
      const { entries, tail, offset } = readLogPrefix(file);
      // Keep a durable reminder across a second crash during truncation or container bookkeeping.
      const pending = path.join(dir, "tail-check.pending");
      if (tail.length) {
        writeDurable(path.join(dir, `action-log.corrupt-tail.${Date.now()}-${crypto.randomUUID()}`), tail);
        atomicWrite(pending, String(offset));
        const fd = fs.openSync(file, "r+");
        try {
          fs.ftruncateSync(fd, offset);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
      }
      for (const containerId of stopped) {
        this.append(taskId, { type: "CONTAINER_STOPPED", containerId, reason: "reclaimed", quiesced: true });
      }
      if (!entries.length && fs.existsSync(this.getTaskFilePath(taskId))) {
        const task = this.legacyTask(taskId);
        this.append(taskId, { type: "TASK_CREATED", task, legacyEvents: this.legacyEvents(taskId) }, task.updatedAt);
      }
      if (fs.existsSync(file) && fs.statSync(file).size) {
        // A previous owner may have unlocked without acknowledging a terminal request.
        if (this.cancellation(taskId)?.action === "abort") this.finishCancellation(taskId);
        const { records } = this.missingVerifications(taskId, readLogPrefix(file).entries);
        for (const { actionSeq, record } of records) {
          this.append(taskId, { type: "VERIFICATION_RECORDED", actionSeq, record });
          handle.recoveredVerification = record;
        }
        const state = this.project(taskId);
        if (fs.existsSync(pending)) {
          if (state.task.status !== "aborted" && !state.awaitingRecoveryDecision) {
            if (!this.digest) throw new Error("Workspace digest required after WAL truncation.");
            if (this.digest(state.task) !== state.lastCommittedWorkspaceDigest)
              this.append(taskId, { type: "RECOVERY_REQUIRED", actionSeq: state.lastActionSeq + 1 });
          }
          fs.unlinkSync(pending);
        }
        // A new owner can never inherit another execution's active PID.
        if (state.task.activePid && state.task.status !== "aborted")
          this.append(taskId, { type: "TASK_PAUSED", reason: "interrupted_writer" });
        this.publish(taskId, this.project(taskId));
      }
      return handle;
    } catch (err) {
      this.unlinkCoordinated(handle);
      throw err;
    }
  }

  public releaseTaskLock(handle: TaskLockHandle, finalize?: () => void): boolean {
    const { taskId } = handle;
    return this.withCoordLock(taskId, () => {
      if (this.held.get(taskId)?.token !== handle.token) return false;
      const current = tryReadLockInfo(handle.lockPath);
      if (current?.token !== handle.token || current.pid !== process.pid) return false;
      try {
        // No cancellation can register between this final drain and unlink.
        const request = this.cancellation(taskId);
        if (request && this.hasTaskData(taskId)) {
          const state = this.project(taskId);
          if (!state.activeContainers.size) {
            if (state.task.status === "aborted" && request.action === "pause") this.clearCancellation(taskId, request);
            else this.finishCancellation(taskId);
            return true;
          }
        }
        finalize?.();
        return false;
      } finally { this.unlinkCoordinated(handle); }
    });
  }

  private unlinkCoordinated(handle: TaskLockHandle): void {
    fs.unlinkSync(handle.lockPath);
    this.held.delete(handle.taskId);
    syncDirectory(path.dirname(handle.lockPath));
  }

  public readActiveTaskLock(taskId: string): TaskLockInfo | null {
    const info = tryReadLockInfo(this.getLockFilePath(taskId));
    return info && isProcessAlive(info.pid) ? info : null;
  }

  public assertWriter(taskId: string): void {
    const lock = this.held.get(taskId);
    const actual = tryReadLockInfo(this.getLockFilePath(taskId));
    if (!lock || actual?.token !== lock.token || actual.pid !== process.pid)
      throw new TaskLockBusyError(taskId, actual?.pid ?? null, "writer required");
  }

  private pendingAbortFile(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "cancel.abort.pending");
  }

  private cancelFile(taskId: string, token: string, action: Cancellation["action"]): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(token)) throw new Error("Invalid lock token.");
    return path.join(this.getTaskDir(taskId), `cancel.${token}.${action}.req`);
  }

  public requestCancellation(taskId: string, action: Cancellation["action"]): "applied" | "pending" | "already_aborted" {
    const until = Date.now() + 3500;
    let notified: TaskLockInfo | undefined;
    for (;;) {
      const target = this.withCoordLock(taskId, () => {
        const owner = this.readActiveTaskLock(taskId);
        if (notified) {
          if (owner?.token === notified.token) return "pending";
          // Verify the receipt after handoff. An older or killed holder may
          // have released without processing its marker. Retry on the new owner.
          fs.rmSync(this.cancelFile(taskId, notified.token, action), { force: true });
          const status = this.load(taskId).status;
          if (status === "aborted" || (action === "pause" &&
              (status === "paused" || status === "awaiting_recovery_decision"))) return "applied";
        }
        if (owner) {
          const request: Cancellation = { action, holderToken: owner.token, requestedAt: new Date().toISOString(),
            requesterPid: process.pid, requestId: crypto.randomUUID() };
          // Publish terminal intent before notifying the current generation.
          if (action === "abort") atomicWrite(this.pendingAbortFile(taskId), JSON.stringify(request));
          atomicWrite(this.cancelFile(taskId, owner.token, action), JSON.stringify(request));
          return owner;
        }
        const lock = this.acquireCoordinated(taskId, "cancel");
        try {
          if (this.load(taskId).status === "aborted") return "already_aborted";
          this.finishCancellation(taskId, action === "abort" ? "aborted" : "explicit_pause");
          return "applied";
        } finally { this.unlinkCoordinated(lock); }
      });
      if (typeof target === "string") return target;
      if (target.pid === process.pid) return "pending";
      notified = target;
      // Never wait or send a signal while holding the coordination transaction.
      if (this.readActiveTaskLock(taskId)?.token !== target.token) continue;
      if (target.operation === "turn" || target.operation === "verify") {
        try { process.kill(target.pid, "SIGTERM"); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
      }
      while (Date.now() < until && this.readActiveTaskLock(taskId)?.token === target.token) sleepSyncMs(25);
    }
  }

  public finishCancellation(taskId: string, fallback = "paused_signal"): void {
    const request = this.cancellation(taskId);
    const abort = request?.action === "abort" || fallback === "aborted";
    const reason = request ? `explicit_${request.action}` : fallback;
    // A crash after the WAL fsync but before marker removal needs cleanup only.
    if (!abort || !readLogPrefix(this.getLogPath(taskId)).entries.some(e => e.type === "TASK_ABORTED")) {
      this.append(taskId, { type: abort ? "TASK_ABORTED" : "TASK_PAUSED", reason });
      this.appendEvent(taskId, abort ? "task_aborted" : "task_paused", { reason });
    }
    if (request) this.clearCancellation(taskId, request);
  }

  public cancellation(taskId: string): Cancellation | undefined {
    const token = this.held.get(taskId)?.token;
    if (!token) return;
    const pending = this.pendingAbortFile(taskId);
    if (fs.existsSync(pending)) return JSON.parse(fs.readFileSync(pending, "utf8"));
    for (const action of ["abort", "pause"] as const) {
      const file = this.cancelFile(taskId, token, action);
      if (!fs.existsSync(file)) continue;
      const req: Cancellation = JSON.parse(fs.readFileSync(file, "utf8"));
      if (req.holderToken === token && req.action === action) return req;
    }
  }

  private clearCancellation(taskId: string, request: Cancellation): void {
    this.assertWriter(taskId);
    if (request.action === "pause" && this.held.get(taskId)?.token !== request.holderToken)
      throw new Error("Stale cancellation.");
    // A pause never deletes an abort that arrived while the pause was being committed.
    fs.rmSync(this.cancelFile(taskId, request.holderToken, "pause"), { force: true });
    if (request.action === "abort") {
      fs.rmSync(this.cancelFile(taskId, request.holderToken, "abort"), { force: true });
      fs.rmSync(this.pendingAbortFile(taskId), { force: true });
    }
    syncDirectory(this.getTaskDir(taskId));
  }

  private publish(taskId: string, state: ReturnType<typeof projectTaskState>): void {
    this.assertWriter(taskId);
    const update = (file: string, content: string) => {
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) atomicWrite(file, content);
    };
    update(this.getTaskFilePath(taskId), JSON.stringify(state.task, null, 2) + "\n");
    update(this.getEventsFilePath(taskId), state.events.map(e => JSON.stringify(e) + "\n").join(""));
  }

  public append(taskId: string, event: DomainEvent, timestamp = new Date().toISOString()): TaskRecord {
    this.assertWriter(taskId);
    const file = this.getLogPath(taskId);
    const { entries, tail } = readLogPrefix(file);
    if (tail.length) throw new Error("Cannot append after torn WAL tail.");
    if (event.type === "EXTERNAL_CHANGE_ADOPTED" || event.type === "REQUIREMENT_ADDED" ||
        event.type === "REQUIREMENT_SUPERSEDED") {
      event = { type: "AUTH_REVOKED", mutation: event, specVersion: projectTaskState(entries).specVersion + 1 };
    }
    const entry = { ...event, timestamp };
    const state = projectTaskState([...entries, entry]);
    if (state.task.taskId !== taskId) throw new Error("Task identity mismatch.");
    writeDurable(file, JSON.stringify(entry) + "\n", "a");
    this.publish(taskId, state);
    return state.task;
  }

  /** Creation caps are immutable. A later invocation may impose a tighter turn limit. */
  public remainingBudget(taskId: string, turn: { maxRequests?: number; wallTimeoutSec?: number; maxCostUsd?: number; maxOutputTokens?: number } = {}) {
    const { task, reservedRequestsCount, consumedWallMs, committedCostNano } = this.project(taskId);
    const limits = task.localBudget ?? { maxRequests: 250, maxWallSec: 1800 };
    const tighter = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
    const maxCostUsd = tighter(limits.maxCostUsd, turn.maxCostUsd);
    const maxOutputTokens = tighter(limits.maxOutputTokens, turn.maxOutputTokens);
    return {
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      ...(maxCostUsd !== undefined && { maxCostUsd, committedCostNano,
        remainingCostUsd: nanoToUsd(capNano(maxCostUsd) - committedCostNano) }),
      reservedRequestsCount,
      remainingRequests: Math.min(turn.maxRequests ?? Infinity, limits.maxRequests - reservedRequestsCount),
      remainingMs: Math.min((turn.wallTimeoutSec ?? Infinity) * 1000, limits.maxWallSec * 1000 - consumedWallMs),
    };
  }

  /** Check the authoritative prefix again under the existing single-writer lock. */
  public reserveRequest(taskId: string, info: RequestReservation, turn?: { maxCostUsd?: number }): LocalCap | undefined {
    this.assertWriter(taskId);
    const { remainingRequests, remainingMs, maxCostUsd, committedCostNano } = this.remainingBudget(taskId, turn);
    if (!(remainingRequests > 0)) return "paused_request_limit";
    if (!(remainingMs > 0)) return "paused_timeout";
    if (maxCostUsd !== undefined && (info.reserveUpperBoundUsd === undefined ||
        usdToNano(info.reserveUpperBoundUsd) > capNano(maxCostUsd) - committedCostNano!)) return "paused_budget_limit";
    this.append(taskId, { type: "REQUEST_RESERVED", ...info }, info.reservedAt);
  }

  public hasTaskData(taskId: string): boolean {
    return fs.existsSync(this.getLogPath(taskId)) || fs.existsSync(this.getTaskFilePath(taskId));
  }

  public exists(taskId: string): boolean {
    if (fs.existsSync(this.getLogPath(taskId))) return this.project(taskId).task.taskId === taskId;
    return fs.existsSync(this.getTaskFilePath(taskId));
  }

  /** Compatibility initializer. Subsequent writes must describe a domain transition. */
  public save(task: TaskRecord): void {
    const lock = this.acquireTaskLock(task.taskId, "turn");
    try { this.append(task.taskId, { type: "TASK_CREATED", task }, task.updatedAt); }
    finally { this.releaseTaskLock(lock); }
  }

  private legacyTask(taskId: string): TaskRecord {
    const file = this.getTaskFilePath(taskId);
    if (!fs.existsSync(file)) throw new Error(`Task "${taskId}" not found in state dir ${this.rootDir}`);
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  public load(taskId: string): TaskRecord {
    return fs.existsSync(this.getLogPath(taskId)) ? this.project(taskId).task : this.legacyTask(taskId);
  }

  public list(): TaskRecord[] {
    const records: TaskRecord[] = [];
    for (const entry of fs.readdirSync(this.tasksDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try { records.push(this.load(entry.name)); }
      catch { /* Ignore unreadable entries when listing. */ }
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public appendEvent(
    taskId: string, type: string, details: Record<string, unknown>,
    options: { turn?: number; extraSecrets?: readonly string[] } = {},
  ): void {
    const lock = this.held.has(taskId) ? undefined : this.acquireTaskLock(taskId, "turn");
    try {
      const timestamp = new Date().toISOString();
      const event = { timestamp, type, ...(options.turn !== undefined ? { turn: options.turn } : {}),
        details: sanitizeUnknown(details, options.extraSecrets ?? []) as Record<string, unknown> };
      // The generic sanitizer masks every key containing "token". Restore
      // only this verified numeric limit, never a caller-supplied string.
      if (type === "gateway_request_verified") {
        const limit = (details.wireSummary as { max_tokens?: unknown } | undefined)?.max_tokens;
        if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0)
          (event.details.wireSummary as Record<string, unknown>).max_tokens = limit;
      }
      this.append(taskId, { type: "TELEMETRY", event }, timestamp);
    } finally { if (lock) this.releaseTaskLock(lock); }
  }

  public readEvents(taskId: string): SanitizedTaskEvent[] {
    return fs.existsSync(this.getLogPath(taskId)) ? this.project(taskId).events : this.legacyEvents(taskId);
  }

  private legacyEvents(taskId: string): SanitizedTaskEvent[] {
    const eventsPath = this.getEventsFilePath(taskId);
    if (!fs.existsSync(eventsPath)) return [];
    const lines = fs
      .readFileSync(eventsPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const out: SanitizedTaskEvent[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as SanitizedTaskEvent);
      } catch {
        // Skip malformed line
      }
    }
    return out;
  }

  public buildMinimalSanitizedExport(task: TaskRecord, extraSecrets: readonly string[] = []): Record<string, unknown> {
    const events = this.readEvents(task.taskId);
    const raw = {
      exportedAt: new Date().toISOString(),
      schemaVersion: task.schemaVersion,
      taskId: task.taskId,
      title: redactSecrets(task.title, extraSecrets),
      status: task.status,
      model: task.model,
      requiredEffort: task.requiredEffort,
      upstreamMode: task.upstreamMode,
      sourceBaseCommit: task.source.baseCommit,
      sourceInitMode: task.source.initMode,
      sourceDirtyAtStart: task.source.dirtyAtStart,
      excludedSensitiveFiles: task.excludedSensitiveFiles,
      requirements: task.requirements.map((r) => ({
        ...r,
        text: redactSecrets(r.text, extraSecrets),
      })),
      turns: task.turns.map((t) => ({
        ...t,
        userPrompt: redactSecrets(t.userPrompt, extraSecrets),
        assistantSummary: redactSecrets(t.assistantSummary, extraSecrets),
        errorMessage: t.errorMessage ? redactSecrets(t.errorMessage, extraSecrets) : undefined,
      })),
      verifications: task.verifications.map((v) => ({
        ...v,
        command: redactSecrets(v.command, extraSecrets),
        outputSnippet: redactSecrets(v.outputSnippet, extraSecrets),
      })),
      protocolViolationsTotal: task.protocolViolationsTotal,
      eventsCount: events.length,
      events: events.slice(-200),
    };
    return raw;
  }
}
