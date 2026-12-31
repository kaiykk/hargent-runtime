import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeVerificationOutput, redactSecrets,
  isSensitiveRelativePath,
  truncateSanitized,
  type VerificationInterruptSignal,
  type VerificationRecord,
} from "../../core/src/index.js";
import { computeCodeTreeDigest, computeWorkspaceDigest } from "./workspace-manager.js";

const FORBIDDEN_NETWORK_EXECUTABLES = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "ssh",
  "scp",
  "rsync",
  "ftp",
  "telnet",
  "nslookup",
  "dig",
  "ping",
]);

const FORBIDDEN_GIT_NETWORK_SUBCOMMANDS = new Set(["fetch", "pull", "clone", "push", "ls-remote"]);

const FORBIDDEN_PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "pip", "pip3", "conda", "mamba"]);

const COMMAND_WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "command", "exec", "time", "sudo"]);

const TEST_FILTER_FLAGS = new Set(["-t", "-k", "--grep", "--test-name-pattern", "--testNamePattern"]);

interface ShellToken {
  value: string;
  quoted: boolean;
}

/**
 * Lightweight shell tokenizer splitting a command string into command segments
 * (separated by ;, &&, ||, |, &, newlines) while respecting single/double quotes
 * and recursively extracting $(...) and backtick command substitutions.
 */
function extractCommandSegments(command: string): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  let buf = "";
  let hasToken = false;
  let tokenQuoted = false;
  let quote: "'" | '"' | null = null;
  const subCommands: string[] = [];

  const pushToken = () => {
    if (hasToken) {
      current.push({ value: buf, quoted: tokenQuoted });
      buf = "";
      hasToken = false;
      tokenQuoted = false;
    }
  };

  const pushSegment = () => {
    pushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && next !== undefined) {
        buf += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$" && next === "(") {
        const end = findMatchingParen(command, i + 2);
        if (end > i + 2) {
          subCommands.push(command.slice(i + 2, end));
          i = end;
          continue;
        }
      }
      if (ch === "`") {
        const end = command.indexOf("`", i + 1);
        if (end > i + 1) {
          subCommands.push(command.slice(i + 1, end));
          i = end;
          continue;
        }
      }
      buf += ch;
      continue;
    }

    // Unquoted mode
    if (ch === "\\" && next !== undefined) {
      buf += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      tokenQuoted = true;
      continue;
    }
    if (ch === "$" && next === "(") {
      const end = findMatchingParen(command, i + 2);
      if (end > i + 2) {
        subCommands.push(command.slice(i + 2, end));
        i = end;
        continue;
      }
    }
    if (ch === "`") {
      const end = command.indexOf("`", i + 1);
      if (end > i + 1) {
        subCommands.push(command.slice(i + 1, end));
        i = end;
        continue;
      }
    }
    if (ch === ";" || ch === "\n") {
      pushSegment();
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === "|" || ch === "&") {
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    if (ch === "(" || ch === ")") {
      pushSegment();
      continue;
    }
    buf += ch;
    hasToken = true;
  }

  pushSegment();

  for (const sub of subCommands) {
    segments.push(...extractCommandSegments(sub));
  }
  return segments;
}

function findMatchingParen(str: string, startIdx: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let i = startIdx; i < str.length; i += 1) {
    const ch = str[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function resolveExecutableIndex(tokens: ShellToken[]): number {
  let i = 0;
  while (i < tokens.length) {
    const val = tokens[i]!.value;
    // Leading VAR=value assignment
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
      i += 1;
      continue;
    }
    const base = path.posix.basename(val).toLowerCase();
    if (COMMAND_WRAPPERS.has(base)) {
      i += 1;
      // Skip wrapper flags (and duration argument for `timeout`)
      while (i < tokens.length && tokens[i]!.value.startsWith("-")) {
        i += 1;
      }
      if (base === "timeout" && i < tokens.length && /^[0-9]+(\.[0-9]+)?[smhd]?$/i.test(tokens[i]!.value)) {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Structurally checks command-position executables and path arguments so normal test
 * filter strings (e.g. `vitest run -t "handles ping timeout"` or `.env.example`) are NOT
 * falsely blocked, while real outbound network commands and host/secret probes ARE blocked.
 * Kernel-level `docker --network=none` remains the unbypassable security floor.
 */
export function detectBlockedSandboxCommand(command: string): { code: string; match: string } | null {
  const segments = extractCommandSegments(command);

  for (const seg of segments) {
    const execIdx = resolveExecutableIndex(seg);
    if (execIdx >= 0) {
      const execRaw = seg[execIdx]!.value;
      const execBase = path.posix.basename(execRaw).toLowerCase();

      if (FORBIDDEN_NETWORK_EXECUTABLES.has(execBase)) {
        return { code: "OUTBOUND_NETWORK", match: execBase };
      }

      if (execBase === "git") {
        // Find first non-flag git subcommand (skipping -C <dir>, -c <k=v>, etc.)
        for (let j = execIdx + 1; j < seg.length; j += 1) {
          const arg = seg[j]!.value;
          if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
            j += 1;
            continue;
          }
          if (arg.startsWith("-")) continue;
          if (FORBIDDEN_GIT_NETWORK_SUBCOMMANDS.has(arg.toLowerCase())) {
            return { code: "OUTBOUND_NETWORK", match: `git ${arg}` };
          }
          break;
        }
      }

      if (FORBIDDEN_PKG_MANAGERS.has(execBase)) {
        for (let j = execIdx + 1; j < seg.length; j += 1) {
          const arg = seg[j]!.value;
          if (arg.startsWith("-")) continue;
          if (arg.toLowerCase() === "install") {
            return { code: "OUTBOUND_NETWORK", match: `${execBase} install` };
          }
          break;
        }
      }

      // Inspect nested shell string passed to `bash -c "..."` / `sh -c "..."`
      if (execBase === "bash" || execBase === "sh" || execBase === "zsh") {
        for (let j = execIdx + 1; j < seg.length - 1; j += 1) {
          if (seg[j]!.value === "-c" || seg[j]!.value === "-lc") {
            const nested = detectBlockedSandboxCommand(seg[j + 1]!.value);
            if (nested) return nested;
          }
        }
      }
    }

    // Check arguments for forbidden host resources or sensitive secret files
    for (let j = 0; j < seg.length; j += 1) {
      const tok = seg[j]!;
      const prev = j > 0 ? seg[j - 1]!.value : "";
      const val = tok.value;

      if (val.includes("docker.sock") || val.includes("/proc/1/environ")) {
        return { code: "RESTRICTED_RESOURCE", match: val };
      }

      // Skip test-name filter strings immediately after -t / -k / --grep
      if (TEST_FILTER_FLAGS.has(prev)) {
        continue;
      }

      // Strip shell redirection prefixes like `<.env` or `2>.env`
      const cleaned = val.replace(/^[0-9]*[<>]+/, "");
      if (!cleaned) continue;
      if (isSensitiveRelativePath(cleaned)) {
        return { code: "RESTRICTED_RESOURCE", match: cleaned };
      }
    }
  }

  return null;
}

export function resolveConfinedContainerPath(containerWorkdir: string, requestedPath: string): string {
  const workdir = path.posix.resolve("/", containerWorkdir);
  const resolved = requestedPath.startsWith("/")
    ? path.posix.resolve(requestedPath)
    : path.posix.resolve(workdir, requestedPath);

  if (resolved !== workdir && !resolved.startsWith(`${workdir}/`)) {
    throw new Error(
      `[HARGENT_SANDBOX_BOUNDARY] Access denied outside controlled workspace ${workdir}: ${requestedPath}`,
    );
  }

  const rel = path.posix.relative(workdir, resolved);
  if (rel && isSensitiveRelativePath(rel)) {
    throw new Error(
      `[HARGENT_SANDBOX_BOUNDARY] Access denied to sensitive path "${rel}" inside controlled workspace.`,
    );
  }
  return resolved;
}

function runDockerSync(args: string[], timeoutMs = 30_000): {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
} {
  const res = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error as NodeJS.ErrnoException | undefined,
  };
}

function dockerTimeoutMessage(action: string): string {
  return `Docker command timed out while attempting to ${action}. Check that the Docker daemon is responsive.`;
}

function formatDockerSpawnError(action: string, res: ReturnType<typeof runDockerSync>): string {
  if (res.error) {
    if (res.error.code === "ENOENT") {
      return `Docker CLI ("docker") was not found in PATH while attempting to ${action}. Hargent requires Docker for --network=none isolation and never falls back to host execution.`;
    }
    if (res.error.code === "ETIMEDOUT") {
      return dockerTimeoutMessage(action);
    }
    return `Docker failed to ${action}: ${res.error.message}`;
  }
  const detail = (res.stderr || res.stdout).trim();
  return `Docker failed to ${action} (exit=${res.status}): ${detail || "unknown error"}`;
}

export interface VerifyDockerEnvOptions {
  run?: typeof runDockerSync;
  sleep?: (ms: number) => void;
  now?: () => number;
  deadlineMs?: number;
  totalBudgetMs?: number;
  attemptTimeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export function verifyDockerEnvironment(image: string, opts: VerifyDockerEnvOptions = {}): void {
  const trimmed = image.trim();
  if (!trimmed) {
    throw new Error(
      "Config error: missing Docker sandbox image. Pass --image <docker-image> or set HARGENT_DOCKER_IMAGE.",
    );
  }

  const { run = runDockerSync, now = Date.now,
    sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = opts;
  const deadline = opts.deadlineMs ?? (now() + Math.max(1, Math.floor(opts.totalBudgetMs ?? 60_000)));
  const attemptTimeoutMs = Math.floor(opts.attemptTimeoutMs ?? 20_000);
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? 3));
  const retryDelayMs = Math.max(0, Math.floor(opts.retryDelayMs ?? 1_000));

  // Both probes spend the same wall budget, including backoff. A zero
  // spawnSync timeout would disable its time limit entirely.
  function probe(args: string[], action: string) {
    for (let attempt = 1; ; attempt++) {
      const remaining = Math.floor(deadline - now());
      if (remaining <= 0) {
        throw Object.assign(new Error(dockerTimeoutMessage(action)), { code: "ETIMEDOUT" });
      }
      const res = run(args, Math.max(1, Math.min(attemptTimeoutMs, remaining)));
      if (!res.error) return res;
      if (res.error.code === "ETIMEDOUT" && attempt < maxAttempts) {
        const remainingAfter = Math.floor(deadline - now());
        const wantDelay = retryDelayMs * attempt;
        if (remainingAfter - wantDelay > 1) {
          if (wantDelay > 0) sleep(wantDelay);
          continue;
        }
      }
      throw Object.assign(new Error(formatDockerSpawnError(action, res)), { code: res.error.code });
    }
  }

  const info = probe(["info", "--format", "{{.ServerVersion}}"], "connect to Docker daemon");
  if (info.status !== 0) throw new Error(formatDockerSpawnError("connect to Docker daemon", info));

  const inspect = probe(["image", "inspect", trimmed], `inspect image "${trimmed}"`);
  if (inspect.status !== 0) {
    throw new Error(
      `Config error: Docker sandbox image "${trimmed}" is not available locally (Hargent will not auto-pull images during offline runs).`,
    );
  }
}

export function quiesceContainer(id: string, run = runDockerSync): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) throw new Error("Invalid container identifier.");
  const absent = (res: ReturnType<typeof runDockerSync>) =>
    !res.error && res.status !== 0 && /No such (object|container):/i.test(res.stderr);
  const deadline = Date.now() + 45_000;
  const refusal = `Cannot prove container ${id} stopped. Refusing takeover.`;
  let stopped = false;
  const budget = (cap = 45_000) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(stopped ? "Cannot remove stopped container before deadline." : refusal);
    return Math.min(cap, remaining);
  };
  const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, budget(ms));
  const inspect = (cap?: number) => run(["inspect", "--format", "{{.State.Running}}", id], budget(cap));
  run(["kill", id], budget());
  for (let attempt = 1; ; attempt++) {
    const probe = inspect();
    const running = !probe.error && probe.status === 0 && probe.stdout.trim();
    if (absent(probe) || running === "false") break;
    if (attempt === 6) throw new Error(refusal);
    if (attempt === 2 && running === "true") run(["kill", id], budget());
    sleep(20 * attempt);
  }
  stopped = true;
  const removed = run(["rm", "-f", id], budget());
  if (absent(removed) || (removed.status === 0 && !removed.error)) return;
  // Auto-removal can already own the delete. Neither "stopped" nor a
  // conflicting delete is proof of removal. Require observed absence.
  for (let n = 0; n < 6; n++) {
    const probe = inspect(10_000);
    if (absent(probe)) return;
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== "false") break;
    if (n < 5) sleep(20 * (n + 1));
  }
  throw new Error(formatDockerSpawnError("remove stopped container", removed));
}

export interface ContainerEvents {
  reserve?: (name: string) => void;
  started: (id: string, reservedName?: string) => void;
  stopped: (id: string) => void;
}

interface SnapshotOptions {
  /** Exercise plain cp even on a clone-capable host. */
  disableCow?: boolean;
  /** Internal benchmark control for the old full-copy strategy. */
  disableDependencyMount?: boolean;
}

export interface StartSandboxOptions extends SnapshotOptions {
  snapshotRoot: string;
  onSnapshot?: (directory: string, copyMs: number) => void;
  /** Completed bash lifecycles only. cleanupMs is the removal portion of stopCleanupMs. */
  onPhaseTiming?: (timing: {
    copyMs: number; startMs: number; execMs: number;
    stopCleanupMs: number; cleanupMs: number; totalMs: number;
  }) => void;
  containers?: ContainerEvents;
  taskId: string;
  workspacePath: string;
  image: string;
  containerWorkdir?: string;
  memoryMb?: number;
  cpus?: number;
  wallTimeoutSec?: number;
}

export interface RunningSandbox {
  bash: BashOperations;
  containerId: string;
  containerName: string;
  containerWorkdir: string;
  stop: () => void;
}

function buildUserArgs(): string[] {
  if (typeof process.getuid === "function" && typeof process.getgid === "function") {
    return ["--user", `${process.getuid()}:${process.getgid()}`];
  }
  return [];
}

/**
 * Launches a strictly isolated `--network=none` Docker container mounting ONLY
 * the provided workspace path at containerWorkdir.
 * Zero host credentials, zero docker.sock, zero host home/parent directories.
 */
export function startSandboxContainer(options: StartSandboxOptions): RunningSandbox {
  return { ...launchContainer(options, "ro"), bash: createIsolatedBashOperations(options) };
}

const START_CONTAINER_TIMEOUT_SEC = 120;
const INIT_CONTAINER_TIMEOUT_SEC = 60;
// Keep the detached reader alive through both deadlines plus a 5s margin.
const READER_READY_WAIT_SEC = START_CONTAINER_TIMEOUT_SEC + INIT_CONTAINER_TIMEOUT_SEC + 5;

// Only private callers holding a disposable snapshot may select rw.
function launchContainer(options: StartSandboxOptions, access: "ro" | "rw", mounts: ReadonlyMount[] = []) {
  const containerWorkdir = options.containerWorkdir ?? "/workspace";
  if (!containerWorkdir.startsWith("/") || containerWorkdir === "/" ||
      path.posix.resolve(containerWorkdir) !== containerWorkdir || containerWorkdir.includes(":") ||
      options.workspacePath.includes(":") || !fs.lstatSync(options.workspacePath).isDirectory())
    throw new Error("Invalid sandbox mount.");
  const memoryMb = Math.max(512, options.memoryMb ?? 2048);
  const cpus = Math.max(1, options.cpus ?? 2);
  const sleepSec = Math.max(120, (options.wallTimeoutSec ?? 1800) + 120);
  const shortTask = options.taskId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16) || "task";
  // Expose the initial read-only mount to external Docker observers. Persist
  // its unique name before dispatch, then replace it by ID in one WAL record.
  // No shell or verification snapshot is ever launched via this path.
  const detached = access === "ro" && !!options.containers?.reserve;
  const suffix = detached ? crypto.randomUUID() : crypto.randomBytes(4).toString("hex");
  const containerName = `hargent-cli-${shortTask}-${suffix}`;

  const args = [
    ...(detached ? ["run", "-d", "--rm", "--entrypoint", "/bin/sh"] : ["create"]),
    "--pull=never",
    "--name",
    containerName,
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...buildUserArgs(),
    "-e",
    "HOME=/tmp/hargent-home",
    "-e",
    "TMPDIR=/tmp",
    // Bind mounts may report a different owner before the in-container init.
    ...(detached ? ["-e", "GIT_CONFIG_COUNT=1", "-e", "GIT_CONFIG_KEY_0=safe.directory",
      "-e", `GIT_CONFIG_VALUE_0=${containerWorkdir}`] : []),
    `--memory=${memoryMb}m`,
    `--cpus=${cpus}`,
    "-v",
    `${path.resolve(options.workspacePath)}:${containerWorkdir}:${access}`,
    ...mounts.flatMap(readonlyBindArgs),
    "-w",
    containerWorkdir,
    options.image,
    // A late daemon launch after owner death cannot start work. The idle
    // reader self-removes unless the WAL owner acknowledges the ID.
    ...(detached ? ["-c", `n=0; while [ "$n" -lt ${READER_READY_WAIT_SEC} ]; do if test -f /tmp/.reader-ready; then exec sleep "$1"; fi; n=$((n+1)); sleep 1; done`, "reader"] : ["sleep"]),
    String(sleepSec),
  ];

  if (detached) options.containers!.reserve!(containerName);
  const startRes = runDockerSync(args, START_CONTAINER_TIMEOUT_SEC * 1000);
  if (startRes.error || startRes.status !== 0) {
    if (detached) {
      quiesceContainer(containerName);
      options.containers!.stopped(containerName);
    } else runDockerSync(["rm", "-f", containerName], 10_000);
    throw new Error(formatDockerSpawnError("start --network=none sandbox container", startRes));
  }
  const containerId = startRes.stdout.trim() || containerName;

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    quiesceContainer(containerId);
    stopped = true;
    options.containers?.stopped(containerId);
  };

  // Writable copies always use create / persist ID / start.
  try {
    options.containers?.started(containerId, detached ? containerName : undefined);
    if (!detached) {
      const launched = runDockerSync(["start", containerId], START_CONTAINER_TIMEOUT_SEC * 1000);
      if (launched.error || launched.status !== 0)
        throw new Error(formatDockerSpawnError("start sandbox container", launched));
    }
  } catch (err) {
    stop();
    throw err;
  }

  // Prepare ephemeral non-root HOME inside container and mark containerWorkdir safe for git
  const initRes = runDockerSync(
    [
      "exec",
      containerId,
      "bash",
      "-c",
      'mkdir -p /tmp/hargent-home && git config --global --add safe.directory "$1"' +
        (detached ? " && touch /tmp/.reader-ready" : ""), "init", containerWorkdir,
    ],
    INIT_CONTAINER_TIMEOUT_SEC * 1000,
  );
  if (initRes.error || initRes.status !== 0) {
    stop();
    throw new Error(formatDockerSpawnError("initialize --network=none sandbox container", initRes));
  }

  return { containerId, containerName, containerWorkdir, stop };
}

function terminateChildProcessGroup(child: ReturnType<typeof spawn>, sig: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Process group may already have exited; fall through to direct kill
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Already exited
  }
}

const FLAT_ROOT = "/.hargent-ro-deps";
const CACHE_DIRS = new Set([".cache", ".vite", ".vite-temp"]);

interface ReadonlyMount {
  host: string;
  target: string;
  identity: fs.Stats;
}

function readonlyMount(host: string, target: string): ReadonlyMount {
  const identity = fs.lstatSync(host);
  if (!identity.isDirectory() || host.includes(":") || fs.realpathSync(host) !== host)
    throw new Error("Invalid dependency mount.");
  return { host, target, identity };
}

function readonlyBindArgs({ host, target, identity }: ReadonlyMount): string[] {
  // Copying and hashing can take time. Refuse a replaced directory before Docker sees it.
  const current = readonlyMount(host, target);
  if (identity.dev !== current.identity.dev || identity.ino !== current.identity.ino)
    throw new Error("Dependency mount changed during snapshot.");
  return ["-v", `${host}:${target}:ro`];
}

// Hoisted installs also have .pnpm/lock.yaml. Only copy the top level when
// the store contains packages and every visible package directory is linked.
function usesVirtualStore(modules: string, store: string): boolean {
  if (!fs.readdirSync(store, { withFileTypes: true }).some(entry => entry.isDirectory())) return false;
  return fs.readdirSync(modules, { withFileTypes: true }).every(entry => {
    if (entry.name.startsWith(".") || !entry.isDirectory()) return true;
    return entry.name.startsWith("@") &&
      fs.readdirSync(path.join(modules, entry.name), { withFileTypes: true }).every(pkg => pkg.isSymbolicLink());
  });
}

function dependencyMount(src: string, workdir: string): ReadonlyMount | undefined {
  try {
    const modules = path.join(src, "node_modules");
    if (modules.includes(":") || !fs.lstatSync(modules).isDirectory()) return;
    const root = fs.realpathSync(src);
    const real = fs.realpathSync(modules);
    if (real !== path.join(root, "node_modules") || real.includes(":")) return;
    if (fs.lstatSync(path.join(src, ".git"), { throwIfNoEntry: false })) {
      const git = (...args: string[]) => spawnSync("git", [
        "--no-optional-locks", "-C", src, ...args, "--", "node_modules",
      ], { timeout: 5000 });
      // Empty or individually ignored files alone don't prove that the new
      // symlinks will be ignored. Require the directory itself to be ignored.
      for (const args of [["check-ignore", "-q"], ["ls-files"], ["status", "--porcelain", "-uall"]]) {
        const result = git(...args);
        if (result.error || result.status !== 0 || result.stdout.length || result.stderr.length) return;
      }
    }
    const store = path.join(real, ".pnpm");
    if (fs.lstatSync(store, { throwIfNoEntry: false })) {
      // Validate before traversing. A linked store still requires a full copy.
      const mount = readonlyMount(store, path.posix.join(workdir, "node_modules/.pnpm"));
      if (usesVirtualStore(real, store)) return mount;
    }
    if (workdir === FLAT_ROOT || workdir.startsWith(FLAT_ROOT + "/")) return;
    return readonlyMount(real, FLAT_ROOT + "/node_modules");
  } catch {
    // Missing, inaccessible or ambiguous layout: retain the full isolated copy.
    return;
  }
}

// Preserve workspace links at their original depth, including scoped packages.
// Package realpaths share a node_modules parent for Node's sibling resolution.
function linkFlatModules(mount: ReadonlyMount, dst: string, workdir: string): ReadonlyMount[] {
  const modules = path.join(dst, "node_modules");
  let hasLinks = false;
  function link(entry: fs.Dirent, scope = "") {
    const rel = path.join(scope, entry.name);
    const dest = path.join(modules, rel);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(path.join(mount.host, rel)), dest);
      hasLinks = true;
      return;
    }
    if (!scope && entry.isDirectory() && entry.name.startsWith("@")) {
      const packages = fs.readdirSync(path.join(mount.host, rel), { withFileTypes: true });
      if (packages.some(pkg => pkg.isSymbolicLink())) {
        fs.mkdirSync(dest);
        for (const pkg of packages) link(pkg, rel);
        return;
      }
    }
    fs.symlinkSync(path.posix.join(mount.target, rel), dest);
  }
  for (const entry of fs.readdirSync(mount.host, { withFileTypes: true })) {
    if (!CACHE_DIRS.has(entry.name)) link(entry);
  }
  if (!hasLinks) return [mount];

  // A package under the read-only tree can itself import a workspace link
  // (e.g. @scope/a -> ../../packages/a). Mirror only the project root names
  // beside that tree so these imports reach the same disposable source files.
  const mirror = path.join(path.dirname(dst), "links");
  fs.mkdirSync(path.join(mirror, "node_modules"), { recursive: true });
  for (const name of fs.readdirSync(dst)) {
    if (name !== "node_modules")
      fs.symlinkSync(path.posix.join(workdir, name), path.join(mirror, name));
  }
  return [readonlyMount(fs.realpathSync(mirror), FLAT_ROOT), mount];
}

async function spawnCopySnapshot(
  options: SnapshotOptions & { workspacePath: string; containerWorkdir?: string },
  dst: string, signal?: AbortSignal,
): Promise<{ aborted: boolean; mounts: ReadonlyMount[] }> {
  const interrupted = { aborted: true, mounts: [] };
  if (signal?.aborted) return interrupted;
  const src = path.resolve(options.workspacePath);
  const workdir = options.containerWorkdir ?? "/workspace";
  const mount = options.disableDependencyMount ? undefined : dependencyMount(src, workdir);
  // Recent GNU cp can clone by default, even without an explicit --reflink.
  const copyFlag = process.platform === "linux"
    ? (options.disableCow ? "--reflink=never" : "--reflink=auto")
    : process.platform === "darwin" && !options.disableCow ? "-c" : undefined;

  async function copy(from: string, to: string, skip?: Set<string>) {
    const files = skip ? fs.readdirSync(from).filter(name => !skip.has(name)).map(name => path.join(from, name)) : [from];
    async function attempt(flags: string[]) {
      if (skip) fs.mkdirSync(to);
      // Bound argv even for wide workspaces. Never expand globs or follow symlinks.
      for (let i = 0; i < files.length;) {
        const batch: string[] = [];
        for (let bytes = 0; i < files.length && bytes < 64 * 1024; i++) {
          const file = files[i]!;
          batch.push(file);
          bytes += Buffer.byteLength(file) + 1;
        }
        if ((await runCopy(["-a", ...flags, ...batch, to], signal)).aborted) return false;
      }
      return !signal?.aborted;
    }
    if (copyFlag) {
      try {
        return await attempt([copyFlag]);
      } catch {
        if (signal?.aborted) return false;
        // cp can leave partial files; never overlay or nest the retry.
        fs.rmSync(to, { recursive: true, force: true });
      }
    }
    return attempt([]);
  }

  if (!mount) return { aborted: !(await copy(src, dst)), mounts: [] };
  if (!await copy(src, dst, new Set(["node_modules"]))) return interrupted;
  const modules = path.join(dst, "node_modules");
  let mounts: ReadonlyMount[];
  if (path.basename(mount.host) === ".pnpm") {
    if (!await copy(path.dirname(mount.host), modules, new Set([...CACHE_DIRS, ".pnpm"]))) return interrupted;
    fs.mkdirSync(path.join(modules, ".pnpm"));
    mounts = [mount];
  } else {
    fs.mkdirSync(modules);
    mounts = linkFlatModules(mount, dst, workdir);
  }
  fs.mkdirSync(path.join(modules, ".cache"));
  return { aborted: false, mounts };
}

function runCopy(args: string[], signal?: AbortSignal): Promise<{ aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ aborted: true });
      return;
    }

    const child = spawn("cp", args, {
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
    });

    const errChunks: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let escalateTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (escalateTimer) clearTimeout(escalateTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finishResolve = (wasAborted: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ aborted: wasAborted });
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      terminateChildProcessGroup(child, "SIGTERM");
      escalateTimer = setTimeout(() => terminateChildProcessGroup(child, "SIGKILL"), 250);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) resolve({ aborted: true });
      else reject(err);
    });
    child.on("close", (code) => {
      if (aborted) {
        finishResolve(true);
        return;
      }
      if (code === 0) {
        finishResolve(false);
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `Failed to create isolated verification snapshot (exit=${code}): ${Buffer.concat(errChunks).toString("utf8").trim()}`,
        ),
      );
    });
  });
}

function execInContainer(
  containerId: string,
  args: string[],
  options: {
    onData?: (data: Buffer) => void;
    timeoutMs?: number;
    signal?: AbortSignal;
    onSpawn?: (pid: number | undefined) => void;
  } = {},
): Promise<{ exitCode: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: 130,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false,
        aborted: true,
      });
      return;
    }

    const child = spawn(
      "docker",
      ["exec", containerId, ...args],
      {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;
    let escalateTimer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
        timedOut,
        aborted,
      });
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      terminateChildProcessGroup(child, "SIGTERM");
      escalateTimer = setTimeout(() => terminateChildProcessGroup(child, "SIGKILL"), 250);
      fallbackTimer = setTimeout(() => finish(130), 1500);
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        terminateChildProcessGroup(child, "SIGKILL");
        fallbackTimer = setTimeout(() => finish(124), 1500);
      }, options.timeoutMs);
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.once("spawn", () => {
      options.onSpawn?.(child.pid);
    });
    const collect = (chunks: Buffer[]) => (data: Buffer) => {
      if (settled) return;
      try {
        if (options.onData) options.onData(data);
        else chunks.push(data);
      } catch (err) {
        // Streaming/accumulator failures must unwind through the copy's stop barrier.
        settled = true;
        cleanup();
        terminateChildProcessGroup(child, "SIGKILL");
        reject(err);
      }
    };
    child.stdout?.on("data", collect(outChunks));
    child.stderr?.on("data", collect(errChunks));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        resolve({
          exitCode: 130,
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks),
          timedOut: false,
          aborted: true,
        });
      } else {
        reject(err);
      }
    });
    child.on("close", (code, sig) => {
      if (timedOut) {
        finish(124);
      } else if (aborted) {
        finish(sig === "SIGTERM" ? 143 : 130);
      } else if (sig) {
        finish(128 + (os.constants.signals[sig] ?? 0));
      } else {
        finish(code);
      }
    });

  });
}

/** Only for private snapshot trees after all container writers have stopped. */
export function removeSnapshotDir(targetDir: string): void {
  const remove = () => {
    fs.rmSync(targetDir, { recursive: true, force: true });
    if (fs.lstatSync(targetDir, { throwIfNoEntry: false }))
      throw new Error("Snapshot directory still exists after removal.");
  };
  try { remove(); }
  catch {
    // A tool can leave non-empty read-only or unsearchable directories. Repair
    // only directories, top down. Links (including a replaced root) are leaves.
    const pending = [targetDir];
    while (pending.length) {
      const dir = pending.pop()!;
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      fs.chmodSync(dir, (st.mode & 0o777) | 0o700);
      for (const name of fs.readdirSync(dir)) pending.push(path.join(dir, name));
    }
    remove();
  }
}

function createSnapshotParent(root: string, kind: "bash" | "verify", events?: ContainerEvents) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const parent = fs.mkdtempSync(path.join(root, `hargent-${kind}-snap-`));
  // Launch can throw after registration but before returning a handle. In that case
  // only a confirmed stop (here or on task takeover) permits deleting the mount.
  let inUse = false;
  const containers: ContainerEvents = {
    started(id) { inUse = true; events?.started(id); },
    stopped(id) { inUse = false; events?.stopped(id); },
  };
  const cleanup = () => {
    if (inUse) return false;
    removeSnapshotDir(parent);
    return true;
  };
  return { parent, containers, cleanup };
}

export interface BashReceipt {
  isolatedCopy: true;
  containerStopConfirmed: boolean;
  snapshotCleaned: boolean;
  cleanupError?: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

// Pi exposes only exit_code and may throw after exec resolves. Keep the host receipt
// scoped to that exact execute call, independent of model-supplied call IDs or output.
export interface BashInvocation { passthrough?: boolean; chunks?: Buffer[]; receipt?: BashReceipt; extraSecrets: readonly string[] }
export const bashInvocation = new AsyncLocalStorage<BashInvocation>();

export function createIsolatedBashOperations(source: StartSandboxOptions): BashOperations {
  return {
    async exec(command, cwd, options) {
      const receipt: BashReceipt = { isolatedCopy: true, containerStopConfirmed: false, snapshotCleaned: false,
        exitCode: null, timedOut: false, aborted: !!options.signal?.aborted };
      const invocation = bashInvocation.getStore();
      if (invocation) invocation.receipt = receipt;
      // Capture both streams in arrival order, before Pi can truncate or spill raw data.
      const onData = (data: Buffer) => {
        if (invocation?.chunks) invocation.chunks.push(data);
        if (!invocation?.chunks || invocation.passthrough) options.onData(data);
      };
      const begin = performance.now();
      const blocked = detectBlockedSandboxCommand(command);
      if (blocked) {
        receipt.containerStopConfirmed = true; // Refused before creating any container.
        receipt.snapshotCleaned = true;
        receipt.exitCode = 126;
        onData(Buffer.from(
          `[HARGENT_SANDBOX_GUARD:${blocked.code}] Blocked command token ("${blocked.match}"). External network access and secret/host resources are disabled in this offline sandbox.\n`,
        ));
        return { exitCode: 126 };
      }
      const workdir = source.containerWorkdir ?? "/workspace";
      const targetCwd = resolveConfinedContainerPath(workdir, cwd || workdir);
      const { parent, containers, cleanup } = createSnapshotParent(source.snapshotRoot, "bash", source.containers);
      const snapshot = path.join(parent, "workspace");
      let copy: ReturnType<typeof launchContainer> | undefined;
      let copied = 0, launched = 0, executed = 0;
      try {
        const start = performance.now();
        const result = await spawnCopySnapshot(source, snapshot, options.signal);
        copied = performance.now();
        source.onSnapshot?.(snapshot, copied - start);
        if (result.aborted || options.signal?.aborted) {
          receipt.aborted = true;
          receipt.exitCode = 130;
          return { exitCode: receipt.exitCode };
        }
        copy = launchContainer({ ...source, containers, taskId: source.taskId + "-bash", workspacePath: snapshot }, "rw", result.mounts);
        launched = performance.now();
        const wrapped = 'unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY; ' +
          'cd -- "$1" || exit 1; shift; set -o pipefail; ' + command;
        const { exitCode, timedOut, aborted } = await execInContainer(copy.containerId, ["bash", "-c", wrapped, "bash", targetCwd], {
          timeoutMs: options.timeout && options.timeout * 1000,
          signal: options.signal, onData,
        });
        Object.assign(receipt, { exitCode, timedOut, aborted });
        executed = performance.now();
        return { exitCode };
      } finally {
        receipt.aborted ||= !!options.signal?.aborted;
        if (copy) {
          copy.stop();
          receipt.containerStopConfirmed = true;
        }
        const stopped = performance.now();
        try { receipt.snapshotCleaned = cleanup(); }
        catch (err) {
          receipt.cleanupError = truncateSanitized(String(err), 600, invocation?.extraSecrets);
          throw new Error(receipt.cleanupError);
        }
        if (source.onPhaseTiming && executed) {
          const end = performance.now();
          source.onPhaseTiming({
            copyMs: copied - begin, startMs: launched - copied, execMs: executed - launched,
            stopCleanupMs: end - executed, cleanupMs: end - stopped, totalMs: end - begin,
          });
        }
      }
    },
  };
}

export interface VerificationStartInfo {
  verificationId: string;
  containerId: string;
  containerName: string;
  snapshotName: string;
  childPid?: number;
}

export interface RunVerificationOptions extends SnapshotOptions {
  supplementary?: boolean;
  dynamic?: boolean;
  snapshotRoot: string;
  containers?: ContainerEvents;
  beforeCommand?: () => void;
  taskId: string;
  workspacePath: string;
  workspaceBaseCommit: string;
  workspaceDigest: string;
  requirementsDigest: string;
  image: string;
  containerWorkdir?: string;
  command: string;
  timeoutSec?: number;
  deadlineMs?: number;
  memoryMb?: number;
  cpus?: number;
  verificationId: string;
  extraSecrets?: readonly string[];
  signal?: AbortSignal;
  getInterruptedSignal?: () => VerificationInterruptSignal | undefined;
  onStarted?: (info: VerificationStartInfo) => void;
}

/**
 * Executes an explicit verification command inside a fresh `--network=none` Docker container
 * mounted against an ISOLATED TEMPORARY SNAPSHOT of workspacePath so test side effects
 * (coverage files, logs, build outputs, unignored artifacts) NEVER mutate the delivery
 * workspace or candidate patch. If Docker cannot confirm shutdown, task takeover
 * retains responsibility for the container and its mounted snapshot.
 */
export async function runVerificationInSandbox(
  options: RunVerificationOptions,
): Promise<VerificationRecord> {
  const blocked = detectBlockedSandboxCommand(options.command);
  if (blocked) {
    return {
      id: options.verificationId,
      timestamp: new Date().toISOString(),
      command: options.command,
      workspaceDigest: options.workspaceDigest,
      requirementsDigest: options.requirementsDigest,
      verificationKind: "command_only",
      exitCode: 126,
      timedOut: false,
      durationMs: 0,
      passedTests: null,
      failedTests: null,
      zeroTestsDetected: false,
      outcome: "failed",
      outputSnippet: `[HARGENT_SANDBOX_GUARD:${blocked.code}] Verification command blocked ("${blocked.match}").`,
    };
  }

  const timeoutSec = Math.max(1, options.timeoutSec ?? 180);
  const startMs = Date.now();
  // Synchronous digest and Docker startup can delay delivery of the abort event.
  const stopped = () => options.signal?.aborted || Date.now() >= (options.deadlineMs ?? Infinity);

  let codeTreeDigest: string | undefined;
  const buildInterruptedRecord = (combinedOutput = ""): VerificationRecord => {
    const sig: VerificationInterruptSignal = options.getInterruptedSignal?.() ?? "ABORT";
    const exitCode = sig === "SIGTERM" ? 143 : 130;
    const analysis = analyzeVerificationOutput(
      options.command,
      exitCode,
      false,
      combinedOutput,
      options.extraSecrets ?? [],
      { interrupted: true, signal: sig },
    );
    return {
      id: options.verificationId,
      timestamp: new Date().toISOString(),
      command: options.command,
      workspaceDigest: options.workspaceDigest,
      requirementsDigest: options.requirementsDigest,
      verificationKind: analysis.verificationKind,
      exitCode,
      timedOut: false,
      interrupted: true,
      codeTreeDigest,
      interruptedSignal: sig,
      durationMs: Date.now() - startMs,
      passedTests: analysis.passedTests,
      failedTests: analysis.failedTests,
      skippedTests: analysis.skippedTests,
      zeroTestsDetected: false,
      outcome: "interrupted",
      outputSnippet: analysis.outputSnippet,
    };
  };

  if (stopped()) {
    return buildInterruptedRecord();
  }

  const { parent: snapshotParent, containers, cleanup } =
    createSnapshotParent(options.snapshotRoot, "verify", options.containers);
  const snapshotDir = path.join(snapshotParent, "workspace");

  let sandbox: ReturnType<typeof launchContainer> | undefined;
  try {
    const cpRes = await spawnCopySnapshot(options, snapshotDir, options.signal);
    if (cpRes.aborted) {
      if (fs.existsSync(snapshotDir)) codeTreeDigest = computeCodeTreeDigest(snapshotDir);
      return buildInterruptedRecord();
    }

    // Content-addressed Verify-After-Copy check (TOCTOU mitigation):
    // Hash the actual isolated snapshot directory BEFORE launching the container so a copy-window
    // mutation + source restore can NEVER attest a different snapshot under the pre-copy digest.
    const actualSnapshotDigest = computeWorkspaceDigest(snapshotDir, options.workspaceBaseCommit);
    codeTreeDigest = computeCodeTreeDigest(snapshotDir);
    if (stopped()) {
      return buildInterruptedRecord();
    }
    if (actualSnapshotDigest !== options.workspaceDigest) {
      return {
        id: options.verificationId,
        timestamp: new Date().toISOString(),
        command: options.command,
        workspaceDigest: actualSnapshotDigest,
        codeTreeDigest,
        expectedWorkspaceDigest: options.workspaceDigest,
        snapshotMismatch: true,
        requirementsDigest: options.requirementsDigest,
        verificationKind: "command_only",
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        passedTests: null,
        failedTests: null,
        zeroTestsDetected: false,
        outcome: "error",
        outputSnippet: `[HARGENT_SNAPSHOT_MISMATCH] Aborted verification before execution: copied snapshot digest (${actualSnapshotDigest.slice(0, 12)}) differed from pre-copy workspace digest (${options.workspaceDigest.slice(0, 12)}). Re-run verification on a stable workspace.`,
      };
    }

    sandbox = launchContainer({
      taskId: `${options.taskId}-verify`,
      snapshotRoot: options.snapshotRoot,
      containers,
      workspacePath: snapshotDir,
      image: options.image,
      containerWorkdir: options.containerWorkdir ?? "/workspace",
      memoryMb: options.memoryMb,
      cpus: options.cpus,
      wallTimeoutSec: timeoutSec,
    }, options.supplementary ? "ro" : "rw", cpRes.mounts);

    if (stopped()) {
      return buildInterruptedRecord();
    }

    const activeSandbox = sandbox;
    const wrapped =
      `unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY; ` +
      `set -o pipefail; ${options.command}`;
    options.beforeCommand?.();
    if (stopped()) return buildInterruptedRecord();
    const res = await execInContainer(activeSandbox.containerId, ["bash", "-c", wrapped], {
      timeoutMs: timeoutSec * 1000,
      signal: options.signal,
      onSpawn: (childPid) => {
        options.onStarted?.({
          verificationId: options.verificationId,
          containerId: activeSandbox.containerId,
          containerName: activeSandbox.containerName,
          snapshotName: path.basename(snapshotParent),
          childPid,
        });
      },
    });
    const combined = `${res.stdout.toString("utf8")}\n${res.stderr.toString("utf8")}`.trim();
    // Stop all writers before measuring the final snapshot. The finally barrier
    // still handles failures and must succeed before this receipt can escape.
    if (options.supplementary) {
      sandbox.stop(); // Idempotent. Retain the handle for the final cleanup check.
    }
    if (res.aborted || options.signal?.aborted) {
      return buildInterruptedRecord(combined);
    }

    const analysis = analyzeVerificationOutput(
      options.command,
      res.exitCode,
      res.timedOut,
      combined,
      options.extraSecrets ?? [],
    );
    return {
      id: options.verificationId,
      timestamp: new Date().toISOString(),
      command: options.command,
      workspaceDigest: actualSnapshotDigest,
      codeTreeDigest,
      ...(options.dynamic && {
        streamComplete: !res.timedOut && !res.aborted && res.exitCode !== null,
        rawOutputBytes: res.stdout.length + res.stderr.length,
        rawOutputDigest: crypto.createHash("sha256").update(redactSecrets(combined, options.extraSecrets)).digest("hex"),
        assertionErrorDetected: /\b(?:AssertionError|AssertionFailedError|ERR_ASSERTION)\b/.test(combined),
        postCodeTreeDigest: options.supplementary ? computeCodeTreeDigest(snapshotDir) : undefined,
        containerStopConfirmed: true, snapshotCleaned: true,
      }),
      requirementsDigest: options.requirementsDigest,
      verificationKind: analysis.verificationKind,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: Date.now() - startMs,
      passedTests: analysis.passedTests,
      failedTests: analysis.failedTests,
      skippedTests: analysis.skippedTests,
      zeroTestsDetected: analysis.zeroTestsDetected,
      outcome: analysis.outcome,
      outputSnippet: analysis.outputSnippet,
    };
  } finally {
    sandbox?.stop();
    // A failed launch can retain a mount. Preserve its primary stop error.
    if (!cleanup() && sandbox) throw new Error("Verification cleanup was not confirmed.");
  }
}
