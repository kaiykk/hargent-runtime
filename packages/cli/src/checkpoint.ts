import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  checkCheckpointPath, checkpointManifest, checkpointState, checkpointSummary,
  projectTaskState, readLogPrefix, redactSecrets, syncDirectory, writeDurable,
  type CheckpointFile, type DecisionPolicy, type LogEntry, type TaskStore,
} from "../../core/src/index.js";
import { pinRoot, readRegular } from "./pre-image.js";
import { computeWorkspaceDigest } from "./workspace-manager.js";
import { piRecords } from "./durable-actions.js";

const manifest = "checkpoint-manifest.json", wal = "action-log.jsonl", pi = "pi-session.jsonl";
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function directory(input: string) {
  if (!input || input.includes("\\") || input.split("/").includes("..")) throw new Error("Unsafe checkpoint directory.");
  const dir = path.resolve(input);
  let current = path.parse(dir).root;
  for (const component of dir.slice(current.length).split(path.sep)) {
    current = path.join(current, component);
    const st = stat(current);
    if (!st) break;
    if (!st.isDirectory()) throw new Error("Unsafe checkpoint directory or symlink.");
  }
  return dir;
}

function outside(target: string, root: string) {
  const t = target.toLowerCase(), r = root.toLowerCase();
  if (t === r || t.startsWith(r + path.sep)) throw new Error("Overlapping checkpoint paths.");
}

// Publish the first missing component in one rename. Even a missing state root
// stays absent on validation failure. Never construct TaskStore on the target.
function publish<T>(target: string, build: (stage: string) => T) {
  if (stat(target)) throw new Error("Checkpoint destination already exists.");
  for (let p = path.dirname(target); p !== path.dirname(p); p = path.dirname(p)) {
    if (stat(path.join(p, manifest)) || (path.basename(path.dirname(p)) === "tasks" &&
        (stat(path.join(p, wal)) || stat(path.join(p, "task.lock")) || stat(path.join(p, "task.json")))))
      throw new Error("Cannot publish inside a managed task or bundle.");
  }
  let missing = target;
  while (!stat(path.dirname(missing))) missing = path.dirname(missing);
  const parent = path.dirname(missing);
  const tmp = fs.mkdtempSync(path.join(parent, ".checkpoint-"));
  try {
    const stage = path.join(tmp, path.relative(missing, target));
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    const result = build(stage);
    if (stat(missing)) throw new Error("Checkpoint destination already exists.");
    fs.renameSync(tmp, missing);
    syncDirectory(parent);
    return result;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function sessionPrefix(bytes: Buffer, state: ReturnType<typeof checkpointState>, exporting: boolean) {
  const { lastPiCheckpointOffset: offset, task } = state;
  const invalid = (reason: string): never => {
    throw new Error(`Unsafe Pi session checkpoint (${reason}). Recover the full source session and export again.`);
  };
  const actions = [...state.committedByActionKey.values()].filter(a => a.intent.toolName !== "verify");
  const turns = task.turns.filter(t => t.stopReason === "completed" || t.agentTurns || t.toolCalls);
  if (!offset && bytes.length) invalid("zero offset with existing history");
  let prefix = bytes.subarray(0, offset);
  if (!turns.length && !actions.length && !state.reservedRequestsCount) {
    // Before the first inference only, legacy recovery may have aligned
    // unfinished metadata. It cannot stand in for a conversation.
    if (exporting) {
      if (bytes.length < offset) invalid("truncated metadata");
      prefix = prefix.subarray(0, prefix.lastIndexOf(10) + 1);
    }
  } else if (!offset || bytes.length < offset || bytes.includes(10, offset)) {
    invalid("missing history or stale offset");
  }
  if (!exporting && bytes.length !== prefix.length) invalid("unexpected suffix");

  const pending = new Map<string, string>();
  const results = new Map<string, string>();
  let users = 0, assistants = 0, tools = 0;
  let lastRole, first = true;
  for (const record of piRecords(prefix)) {
    if (first && turns.length && record.type !== "session") invalid("missing header");
    first = false;
    if (record.type !== "message") continue;
    const msg = record.message;
    if (!msg || (pending.size && msg.role !== "toolResult")) invalid("missing tool result");
    lastRole = msg.role;
    if (msg.role === "user") users++;
    if (msg.role === "assistant") {
      assistants++;
      if (!Array.isArray(msg.content)) invalid("invalid assistant message");
      for (const block of msg.content) {
        if (block.type !== "toolCall") continue;
        if (!block.id || !block.name || pending.has(block.id)) invalid("invalid tool call");
        pending.set(block.id, block.name);
      }
    }
    if (msg.role === "toolResult") {
      if (!pending.has(msg.toolCallId) || pending.get(msg.toolCallId) !== msg.toolName) invalid("unmatched tool result");
      pending.delete(msg.toolCallId);
      tools++;
      const ref = (msg.details as { resultRef?: string } | undefined)?.resultRef;
      if (ref) results.set(ref, msg.toolCallId);
    }
  }
  if (pending.size) invalid("dangling tool call");
  for (const action of actions) {
    if (!results.has(action.resultRef) || results.get(action.resultRef) !== action.intent.toolCallId)
      invalid("missing committed action result");
  }
  const completed = turns.filter(t => t.stopReason === "completed");
  if (users < completed.length || assistants < completed.reduce((n, t) => n + Math.max(1, t.agentTurns), 0) ||
      tools < turns.reduce((n, t) => n + t.toolCalls, 0) ||
      (turns.at(-1)?.stopReason === "completed" && lastRole !== "assistant"))
    invalid("incomplete committed turn");
  return prefix;
}

// Use only names observed in the filesystem. Never follow a path from a
// manifest, task record or action reference to discover bytes to copy.
function snapshot(source: string, stage: string, exporting: boolean) {
  const files: CheckpointFile[] = [], directories: string[] = [];
  function copy(name: string, bytes?: Buffer) {
    checkCheckpointPath(name);
    const src = path.join(source, name), dst = path.join(stage, name);
    const st = stat(src);
    if (st?.isDirectory() && !bytes) {
      directories.push(name);
      fs.mkdirSync(dst, { mode: 0o700 });
      for (const child of fs.readdirSync(src)) copy(name + "/" + child);
      syncDirectory(dst);
      return;
    }
    const data = bytes ?? readRegular(src);
    if (!name.startsWith("workspace/.git/objects/") && !name.startsWith("workspace/.git/hooks/")) {
      const text = data.toString();
      if (redactSecrets(text) !== text) throw new Error("Sensitive data in checkpoint payload.");
    }
    const mode = (st?.mode ?? 0o600) & 0o777;
    writeDurable(dst, data);
    fs.chmodSync(dst, mode);
    files.push({ path: name, mode, sha256: sha(data) });
  }
  const roots = ["workspace", "action-results", "pre-images"];
  if (!exporting) {
    for (const name of fs.readdirSync(source)) {
      if (![...roots, manifest, wal, pi].includes(name)) throw new Error("Unexpected checkpoint entry.");
    }
  }
  copy(wal, readRegular(path.join(source, wal)));
  const { entries, offset, tail } = readLogPrefix(path.join(stage, wal));
  if (tail.length) throw new Error("Torn checkpoint log.");
  const state = checkpointState(entries);
  const session = path.join(source, pi);
  const raw = exporting && !stat(session) ? Buffer.alloc(0) : readRegular(session);
  const prefix = sessionPrefix(raw, state, exporting);
  copy(pi, prefix);
  for (const name of roots) {
    if (name === "workspace" || stat(path.join(source, name))) {
      if (!stat(path.join(source, name))?.isDirectory()) throw new Error("Invalid checkpoint directory.");
      copy(name);
    }
  }
  const summary = checkpointSummary(state, offset, prefix.length);
  const canonical = checkpointManifest(summary, files, directories);
  if (exporting) writeDurable(path.join(stage, manifest), canonical);
  else if (!readRegular(path.join(source, manifest)).equals(Buffer.from(canonical)))
    throw new Error("Checkpoint manifest or payload mismatch.");

  const hashes = new Map(files.map(f => [f.path, f.sha256]));
  for (const e of entries) {
    if (e.type === "ACTION_COMMITTED" &&
        (e.resultRef !== "action-results/" + e.actionSeq + ".json" || !hashes.has(e.resultRef)))
      throw new Error("Invalid checkpoint result reference.");
    if (e.type === "ACTION_INTENT" && e.preImageRef) {
      const dir = "pre-images/" + e.actionSeq + "/";
      const ref = e.preImageRef.manifest;
      if (ref !== dir + "manifest.json" || !hashes.has(ref) || hashes.get(ref) !== e.preImageRef.preImageSha256)
        throw new Error("Invalid checkpoint pre-image reference.");
      const image = JSON.parse(readRegular(path.join(stage, ref)).toString());
      for (const [i, file] of image.files.entries()) {
        checkCheckpointPath(file.path);
        if (file.existed && (!file.sha256 || hashes.get(dir + i + ".bin") !== file.sha256))
          throw new Error("Invalid checkpoint pre-image.");
      }
    }
  }
  const workspace = path.join(stage, "workspace");
  checkGit(workspace, summary.baseCommit);
  if (computeWorkspaceDigest(workspace, summary.baseCommit) !== summary.workspaceDigest)
    throw new Error("Checkpoint workspace diverged from log.");
  return { entries, summary, task: state.task };
}

// Only accept the CLI's isolated repository layout. In particular no linked
// worktrees, object stores, alternate work dirs, includes, filters or fsmonitor.
function checkGit(workspace: string, base: string) {
  const git = path.join(workspace, ".git");
  if (!stat(git)?.isDirectory() || !stat(path.join(git, "HEAD"))?.isFile() ||
      !stat(path.join(git, "objects"))?.isDirectory() || !stat(path.join(git, "refs"))?.isDirectory() ||
      ["commondir", "gitdir", "config.worktree", "objects/info/alternates",
      "objects/info/http-alternates", "refs/replace", "info/grafts", "modules"].some(p => stat(path.join(git, p))))
    throw new Error("Unsupported Git metadata.");
  const config = execFileSync("git", ["config", "--file", path.join(git, "config"), "--no-includes", "-z", "--list"],
    { encoding: "utf8", cwd: workspace, stdio: ["ignore", "pipe", "ignore"] });
  const allowed = new Set(["core.repositoryformatversion", "core.filemode", "core.bare", "core.ignorecase",
    "core.precomposeunicode", "core.logallrefupdates", "core.symlinks", "user.name", "user.email", "extensions.objectformat"]);
  let disabledHooks = false;
  for (const pair of config.split("\0").filter(Boolean)) {
    if (pair === "core.hookspath\n/dev/null") disabledHooks = true;
    else if (!allowed.has(pair.split("\n")[0]!)) throw new Error("Unsupported Git configuration.");
  }
  if (!disabledHooks) throw new Error("Expected disabled Git hooks.");
  execFileSync("git", ["cat-file", "-e", base + "^{commit}"], { cwd: workspace, stdio: "ignore" });
}

export function exportCheckpoint(store: TaskStore, id: string, out: string) {
  const source = directory(store.getTaskDir(id)), target = directory(out);
  outside(target, path.dirname(source));
  if (!stat(source) || !stat(store.getLogPath(id))?.isFile()) throw new Error("Task log missing.");
  for (const name of fs.readdirSync(source).filter(name => name.startsWith("task.coord.sqlite"))) {
    const entry = fs.lstatSync(path.join(source, name));
    if (!entry.isFile() || entry.nlink !== 1) throw new Error("Unsafe task coordination file.");
  }
  return store.withCheckpointLock(id, () => publish(target, stage => {
    const { task, summary } = snapshot(source, stage, true);
    if (task.taskId !== id || task.workspacePath !== store.getWorkspacePath(id) || task.piSessionFile !== store.getPiSessionPath(id))
      throw new Error("Source task identity mismatch.");
    pinRoot(task.workspacePath, task.workspaceRoot);
    return { ...summary, bundleDir: target };
  }));
}

export function restoreCheckpoint(from: string, stateDir: string, taskId?: string, policy?: DecisionPolicy) {
  const source = directory(from), root = directory(stateDir);
  outside(root, source);
  if (!stat(source) || !stat(path.join(source, manifest))?.isFile()) throw new Error("Missing checkpoint manifest.");
  let id = taskId;
  if (id === undefined) {
    try { id = JSON.parse(readRegular(path.join(source, manifest)).toString()).taskId; }
    catch { throw new Error("Invalid checkpoint manifest."); }
  }
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id) ||
      (policy !== undefined && policy !== "fixed" && policy !== "adaptive")) throw new Error("Invalid checkpoint identity or policy.");
  const dest = directory(path.join(root, "tasks", id));
  outside(dest, source);
  return publish(dest, stage => {
    const { entries, summary } = snapshot(source, stage, false);
    if (taskId === undefined && summary.taskId !== id) throw new Error("Checkpoint task mismatch.");
    const event: LogEntry = { type: "CHECKPOINT_RESTORED", timestamp: new Date().toISOString(),
      taskId: id, policy: policy ?? summary.policy, piCheckpointOffset: summary.piCheckpointOffset,
      workspacePath: path.join(dest, "workspace"), workspaceRoot: pinRoot(path.join(stage, "workspace")),
      piSessionFile: path.join(dest, pi) };
    const state = projectTaskState([...entries, event]);
    writeDurable(path.join(stage, wal), JSON.stringify(event) + "\n", "a");
    writeDurable(path.join(stage, "task.json"), JSON.stringify(state.task, null, 2) + "\n");
    writeDurable(path.join(stage, "events.jsonl"), state.events.map(e => JSON.stringify(e) + "\n").join(""));
    return { ...checkpointSummary(state, summary.walCursor, summary.piCheckpointOffset), task: state.task };
  });
}
