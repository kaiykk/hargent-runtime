import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  checkWriteAuthorization, issueWriteAuthorizationGrant, syncDirectory, validWritePath,
  type TaskRecord, type TaskStore, type WriteOperation,
} from "../../core/src/index.js";
import { pinRoot, readRegular, target } from "./pre-image.js";

interface WriteRequest {
  path: string;
  grantId?: string;
  expectedPreReadSha256?: string;
  createOnly?: boolean;
}

type Tool = ToolDefinition<any, any, any>;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const baseline = (task: TaskRecord) => task.lastAdoptedExternalChange?.adoptedDigest ?? task.workspaceBaseCommit;

/** One instance per locked turn. Only DurableActions can open a write intent. */
export class AuthorizedWriter {
  private readonly root;
  private readonly identity;
  private readonly context;
  private readonly reads = new Map<string, string>();
  private readonly localized = new Map<string, string>();
  private pending?: { rel: string; digest?: string };

  constructor(private readonly store: TaskStore, private readonly task: TaskRecord,
    private readonly begin: (paths: string[], grantId: string) => void) {
    const { taskId } = task;
    const state = store.project(taskId);
    this.root = state.task.workspacePath;
    if (this.root !== task.workspacePath || state.task.workspaceBaseCommit !== task.workspaceBaseCommit)
      throw new Error("WRITE_DENIED: workspace identity mismatch.");
    this.identity = pinRoot(this.root, state.task.workspaceRoot);
    this.context = { taskId, baseTreeSha: baseline(state.task), specVersion: state.specVersion,
      readOnlyTurn: state.task.readOnlyTurn ?? false };
  }

  private relative(raw: string) {
    const prefix = this.task.containerWorkdir + "/";
    const rel = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw.replace(/^\.\//, "");
    if (!validWritePath(rel)) throw new Error("WRITE_DENIED: invalid or protected path.");
    return rel;
  }

  private inspect(rel: string, missing?: Set<string>) {
    pinRoot(this.root, this.identity);
    return target(this.root, rel, missing);
  }

  private recordFileRead(rel: string, digest: string) {
    this.reads.set(rel, digest);
  }

  /** Only successful explicit reads propose a literal scope. Deletion needs a separate request. */
  private proposeWriteScope(rel: string) {
    const { taskId, specVersion, baseTreeSha, readOnlyTurn } = this.context;
    if (readOnlyTurn) return;
    const state = this.store.project(taskId);
    if (state.task.readOnlyTurn || state.specVersion !== specVersion || baseline(state.task) !== baseTreeSha) return;
    const previous = this.localized.get(rel);
    if (previous && state.authorizations.has(previous)) return;
    const grant = issueWriteAuthorizationGrant({
      ...this.context, hostPolicy: state.task.writePolicy ?? { allowGlobs: ["**"] },
      proposal: { proposedPaths: [rel], operations: ["write", "edit"], rationale: "Localized by explicit read" },
    });
    if (!grant.effectiveAllowGlobs.length) return;
    this.store.append(taskId, { type: "AUTH_GRANTED", grant });
    this.localized.set(rel, grant.grantId);
  }

  didCommit() {
    if (!this.pending) return;
    const { rel, digest } = this.pending;
    if (digest) this.recordFileRead(rel, digest);
    else this.reads.delete(rel);
    this.pending = undefined;
  }

  private guard(rel: string, expected: string | undefined, create: boolean) {
    const { file, st } = this.inspect(rel);
    if (create) {
      if (st) throw new Error("CREATE_CONFLICT: file exists. Use read before overwrite.");
      return;
    }
    const previous = this.reads.get(rel);
    if (!previous) throw new Error("READ_REQUIRED: use read before overwriting, editing or deleting.");
    if (!st || previous !== (expected ?? previous)) throw new Error("STALE_READ: read again.");
    const bytes = readRegular(file);
    if (sha(bytes) !== previous) throw new Error("STALE_READ: read again.");
    return bytes;
  }

  /** A tool call proposes exactly one literal path and operation. The model never supplies policy. */
  private mutate(request: WriteRequest, operation: WriteOperation, content?: string) {
    const rel = this.relative(request.path);
    const { expectedPreReadSha256: expected, createOnly } = request;
    const grantId = request.grantId !== undefined ? request.grantId :
      operation === "delete" ? undefined : this.localized.get(rel);
    const { taskId } = this.context;
    this.store.assertWriter(taskId);
    const state = this.store.project(taskId);
    const create = operation === "write" && (createOnly ?? (!this.reads.has(rel) && expected === undefined));
    if (create && expected !== undefined) throw new Error("CREATE_CONFLICT: unexpected prior hash.");
    if (state.task.readOnlyTurn || this.context.readOnlyTurn) throw new Error("READ_ONLY_TURN");
    if (this.context.specVersion !== state.specVersion || this.context.baseTreeSha !== baseline(state.task))
      throw new Error("WRITE_DENIED: specification changed.");
    // An explicitly supplied reference cannot fall back to a fresh implicit grant.
    const grant = grantId !== undefined ? state.authorizations.get(grantId) : issueWriteAuthorizationGrant({
      ...this.context, hostPolicy: state.task.writePolicy ?? { allowGlobs: ["**"] },
      proposal: { proposedPaths: [rel], operations: [operation], rationale: "Requested " + operation },
    });
    if (!grant?.effectiveAllowGlobs.length) throw new Error("WRITE_DENIED: outside host scope.");
    this.guard(rel, expected, create);
    if (grantId === undefined) this.store.append(taskId, { type: "AUTH_GRANTED", grant });
    const current = this.store.project(taskId);
    if (!checkWriteAuthorization(grant, rel, operation, {
      taskId, specVersion: current.specVersion, authorizations: current.authorizations,
      baseTreeSha: baseline(current.task), readOnlyTurn: current.task.readOnlyTurn ?? false,
    })) throw new Error("WRITE_DENIED: inactive grant or changed specification.");

    const missing = new Set<string>();
    const { file, st } = this.inspect(rel, missing);
    const parent = path.dirname(file);
    const staging = path.posix.join(path.posix.dirname(rel), ".hargent-" + randomUUID());
    // The temporary name is part of the pre-image so a crash before rename is reversible.
    this.begin(operation === "delete" ? [rel] : [rel, staging], grant.grantId);
    const intent = this.store.project(taskId).pendingIntent;
    if (intent?.sideEffectClass !== "workspace_write" || !intent.preImageRef || intent.grantId !== grant.grantId)
      throw new Error("WRITE_DENIED: missing durable intent.");
    this.guard(rel, expected, create);
    for (const dir of missing) {
      this.inspect(rel);
      const absolute = path.join(this.root, dir);
      fs.mkdirSync(absolute);
      syncDirectory(path.dirname(absolute));
    }
    if (operation === "delete") {
      // unlink itself never follows a final symlink. Verify the exact file through a nofollow FD.
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd);
        if (opened.ino !== st?.ino || opened.dev !== st.dev) throw new Error("STALE_READ");
        this.guard(rel, expected, false);
        fs.unlinkSync(file);
      } finally { fs.closeSync(fd); }
    } else {
      const tmp = this.inspect(staging).file;
      const fd = fs.openSync(tmp, fs.constants.O_NOFOLLOW | fs.constants.O_WRONLY |
        fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      let staged: fs.Stats | undefined;
      try {
        try {
          staged = fs.fstatSync(fd);
          fs.writeFileSync(fd, content!);
          fs.fchmodSync(fd, st ? st.mode & 0o777 : 0o644);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        this.guard(rel, expected, create);
        // Unlike rename, link fails atomically if the destination now exists.
        if (create) fs.linkSync(tmp, file);
        else fs.renameSync(tmp, file);
      } catch (err) {
        // Recheck containment and ownership before cleaning up a failed publication.
        const current = this.inspect(staging).st;
        if (staged && current?.dev === staged.dev && current.ino === staged.ino) {
          fs.unlinkSync(tmp);
          syncDirectory(parent);
        }
        throw err;
      }
      if (create) fs.unlinkSync(tmp);
    }
    syncDirectory(parent);
    this.pending = { rel, digest: content === undefined ? undefined : sha(content) };
  }

  tools(): Tool[] {
    const cwd = this.task.containerWorkdir;
    const access = async (file: string) => {
      if (!this.inspect(this.relative(file)).st) throw Object.assign(new Error("Missing file"), { code: "ENOENT" });
    };
    let inspected: { rel: string; digest: string } | undefined;
    const read: Tool = createReadToolDefinition(cwd, { operations: {
      access, readFile: async file => {
        const rel = this.relative(file);
        const bytes = readRegular(this.inspect(rel).file);
        inspected = { rel, digest: sha(bytes) };
        return bytes;
      },
    } });
    // A failed range request must not count as inspection.
    const readTool: Tool = { ...read, execute: async (...args) => {
      inspected = undefined;
      const result = await read.execute(...args);
      const record = inspected as { rel: string; digest: string } | undefined;
      if (record && !result.isError && !args[2]?.aborted) {
        this.proposeWriteScope(record.rel);
        this.recordFileRead(record.rel, record.digest);
      }
      return result;
    } };
    // Pi's edit implementation reads internally. That read must never count as model inspection.
    const definition = (op: "write" | "edit", request: WriteRequest) => {
      const writeFile = async (file: string, content: string) => {
        if (this.relative(file) !== this.relative(request.path)) throw new Error("WRITE_DENIED: inconsistent selected path.");
        this.mutate(request, op, content);
      };
      return op === "write"
        ? createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile } })
        : createEditToolDefinition(cwd, { operations: { access, writeFile,
          readFile: async file => this.guard(this.relative(file), request.expectedPreReadSha256, false)! } });
    };
    const guards = { grantId: { type: "string" }, expectedPreReadSha256: { type: "string" } };
    const mutation = (op: "write" | "edit", name: string): Tool => {
      const tool: Tool = definition(op, { path: "" });
      return { ...tool, name, parameters: { ...tool.parameters, properties: {
        ...tool.parameters.properties, ...guards, ...(op === "write" && { createOnly: { type: "boolean" } }),
      } }, execute: (id, input, signal, update, ctx) => {
        const args = input as WriteRequest;
        this.relative(args.path);
        const bound: Tool = definition(op, args);
        return bound.execute(id, args, signal, update, ctx);
      } };
    };
    return [readTool, mutation("write", "write"), mutation("edit", "edit"),
      mutation("write", "authorized_write"), mutation("edit", "authorized_edit"), {
        name: "authorized_delete", label: "delete", description: "Delete one previously read file.",
        parameters: { type: "object", required: ["path"], properties: { path: { type: "string" }, ...guards } },
        execute: async (_id, input) => {
          this.mutate(input as WriteRequest, "delete");
          return { content: [{ type: "text", text: "Deleted file." }], details: {} };
        },
      }];
  }
}
