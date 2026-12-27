/**
 * Universal `dsh 0.3.0-rc.1` Cordis Plugin Adapter for `@hargent/core` Dev Delivery Control Plane.
 *
 * Honest Per-Capability Host Enforcement (verified against `@deepseek-ai/dsh-tools` & `dsh-agent-loop`):
 * Disabled capabilities are reported as `disabled`.
 * - `preToolDeny`:          `enforced` (`tools/pre-execute` returns `{ kind: "deny" }`) or `advisory`
 * - `postToolTruncate`:     `enforced` (`tools/post-execute` truncates accepted text blocks) or `advisory`
 * - `turnStopRepairSteer`:  `enforced` (`agent/turn-stopping` calls `agent.steer(...)`, `MAX_REPAIRS=1`) or `advisory`
 * - `residualCaveatRecord`: `enforced` (logged to `auditLogPath`, with stderr fallback)
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DeliveryControlPlane,
  isControlPlaneEnvEnabled,
  type HostEnforcementLevel,
  type WorkspaceDeliverySnapshot,
} from "../../core/src/control-plane.js";
import { discoverRepoPolicyFiles } from "../../core/src/delivery-semantics.js";
import { truncateMiddle } from "../../core/src/exploration-governor.js";
export const name = "hargent-control-plane";

export interface HargentDshPluginConfig {
  enabled?: boolean;
  enforcementMode?: HostEnforcementLevel;
  workspacePath?: string;
  baseCommit?: string;
  rulesFilePath?: string;
  wallTimeoutMs?: number;
  maxAgentTurns?: number;
  maxRepairRounds?: number;
  auditLogPath?: string;
}

export interface DshContentBlock { type: string; text?: string }
export interface DshUserMessage {
  id: string;
  role: "user";
  content: DshContentBlock[];
  source: { kind: string; form?: string; summary?: string };
}
export interface DshSessionLike {
  readonly id?: string;
  readonly header?: { readonly cwd?: string };
  readonly cwd?: string;
  readonly meta?: { readonly cwd?: string };
}
export interface DshAgentLike {
  readonly id?: string;
  readonly session?: DshSessionLike;
  steer(message: DshUserMessage): void;
  inject?(message: DshUserMessage): void;
}
export interface DshToolExecutionLike {
  readonly name: string;
  readonly arguments?: unknown;
  readonly agent?: DshAgentLike;
  readonly parent?: unknown;
}
export interface DshToolResultLike {
  readonly isError: boolean;
  readonly value?: unknown;
  readonly content?: readonly DshContentBlock[];
  readonly error?: { readonly message?: string };
}
export type DshPreToolDecisionLike =
  | { kind: "allow" }
  | { kind: "deny"; reason: string; info?: { name: string; code: string; reason?: string } };
export type DshPostToolDecisionLike = {
  kind: "accept" | "block";
  content?: DshContentBlock[];
  value?: unknown;
  additionalContexts?: DshUserMessage[];
};
export interface DshCordisContextLike {
  on(event: "tools/pre-execute", listener: (exec: DshToolExecutionLike, next: () => Promise<DshPreToolDecisionLike>) => Promise<DshPreToolDecisionLike>): void;
  on(event: "tools/post-execute", listener: (exec: DshToolExecutionLike, result: Readonly<DshToolResultLike>, next: () => Promise<DshPostToolDecisionLike>) => Promise<DshPostToolDecisionLike>): void;
  on(event: "agent/pre-step", listener: (payload: { agent: DshAgentLike; messages: readonly DshUserMessage[]; turn: number; step: number }, next: () => Promise<unknown>) => Promise<unknown>): void;
  on(event: "agent/turn-stopping", listener: (payload: { agent: DshAgentLike; turn: number; signal?: AbortSignal }) => Promise<void> | void): void;
}

function makeNoticeMessage(text: string, summary: string): DshUserMessage {
  return Object.freeze({
    id: crypto.randomUUID(),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]) as unknown as DshContentBlock[],
    source: Object.freeze({ kind: "hargent-control-plane", form: "notice", summary }),
  });
}

function extractCommandAndPath(args: unknown): { shellCommand?: string; filePath?: string } {
  if (!args || typeof args !== "object") return {};
  const rec = args as Record<string, unknown>;
  const shellCommand = typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : undefined;
  const filePath = typeof rec.file_path === "string" ? rec.file_path : typeof rec.path === "string" ? rec.path : undefined;
  return { shellCommand, filePath };
}

/**
 * Extracts structured `dsh-tool-bash` outcome (`exitCode`, `timedOut`, `aborted`, `background`/`promoted`,
 * `stdout.text` + `stderr.text`) so non-zero exits or background jobs NEVER masquerade as green (P1-1).
 */
function parseDshToolResult(result: Readonly<DshToolResultLike>): {
  outputText: string;
  exitCode: number | null;
  background: boolean;
  timedOut: boolean;
  aborted: boolean;
  effectiveIsError: boolean;
} {
  let exitCode: number | null = null;
  let background = false;
  let timedOut = false;
  let aborted = false;
  let signal: string | null = null;
  const parts: string[] = [];

  if (result.value && typeof result.value === "object") {
    const val = result.value as Record<string, unknown>;
    if (val.kind === "background" || val.kind === "promoted" || (typeof val.jobId === "string" && val.exitCode === undefined)) {
      background = true;
    }
    if (typeof val.exitCode === "number") exitCode = val.exitCode;
    if (typeof val.signal === "string" && val.signal.length > 0) signal = val.signal;
    if (val.timedOut === true) timedOut = true;
    if (val.aborted === true) aborted = true;
    const stdoutObj = val.stdout as { text?: unknown } | undefined;
    const stderrObj = val.stderr as { text?: unknown } | undefined;
    if (typeof stdoutObj?.text === "string" && stdoutObj.text) parts.push(stdoutObj.text);
    if (typeof stderrObj?.text === "string" && stderrObj.text) parts.push(stderrObj.text);
    if (typeof val.output === "string" && val.output) parts.push(val.output);
  }
  if (Array.isArray(result.content)) {
    const contentText = result.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
    if (contentText) parts.push(contentText);
  }
  if (parts.length === 0 && result.error?.message) parts.push(result.error.message);

  const outputText = parts.join("\n");
  const effectiveIsError =
    result.isError || background || timedOut || aborted || Boolean(signal) || (exitCode !== null && exitCode !== 0);
  return { outputText, exitCode, background, timedOut, aborted, effectiveIsError };
}

/** Symlink-safe workspace file reader (refuses any symlink escaping `wsRoot`). */
function readSafeFileInRoot(wsRoot: string, relPath: string, maxChars = 48_000): string | undefined {
  try {
    const rootReal = fs.realpathSync(wsRoot);
    const segs = relPath.split(/[\\/]+/).filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) return undefined;
    let cur = rootReal;
    for (let i = 0; i < segs.length; i += 1) {
      cur = path.join(cur, segs[i]!);
      if (!fs.existsSync(cur)) return undefined;
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) return undefined;
      if (i < segs.length - 1 && !lst.isDirectory()) return undefined;
      if (i === segs.length - 1 && !lst.isFile()) return undefined;
    }
    const real = fs.realpathSync(cur);
    if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return undefined;
    return maxChars === 0 ? "" : fs.readFileSync(real, "utf8").slice(0, maxChars);
  } catch {
    return undefined;
  }
}

function readTrustedRulesFile(absPath: string, maxChars = 48_000): string | undefined {
  try {
    if (!path.isAbsolute(absPath) || !fs.existsSync(absPath)) return undefined;
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return undefined;
    return fs.readFileSync(absPath, "utf8").slice(0, maxChars);
  } catch {
    return undefined;
  }
}

/** Pins the first observed baseCommit across multi-turn `--session-id` process restarts (P1-3). */
function resolveStableBaseCommit(ws: string, configBase?: string, sessionId?: string): string | undefined {
  const explicit = configBase?.trim() || process.env.HARGENT_CP_BASE_COMMIT?.trim();
  if (explicit) return explicit;
  const key = crypto.createHash("sha256").update(`${ws}::${sessionId ?? "default"}`).digest("hex").slice(0, 16);
  const statePath = path.join(os.tmpdir(), `hargent-cp-base-${key}.json`);
  try {
    if (fs.existsSync(statePath)) {
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8")) as { baseCommit?: string };
      if (typeof saved.baseCommit === "string" && saved.baseCommit.trim()) return saved.baseCommit.trim();
    }
  } catch {
    // Fall through to git rev-parse
  }
  const r = spawnSync("git", ["-C", ws, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 3_000 });
  const head = r.status === 0 ? r.stdout.trim() : undefined;
  if (head) {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ baseCommit: head, ws }), "utf8");
    } catch {
      // Best-effort persistence in tmpdir
    }
  }
  return head;
}

function captureLocalGitSnapshot(ws: string, baseCommit: string | undefined): WorkspaceDeliverySnapshot {
  const git = (args: string[]) =>
    spawnSync("git", ["-C", ws, ...args], { encoding: "utf8", timeout: 5_000, maxBuffer: 10 * 1024 * 1024 });
  const base = baseCommit?.trim() || "HEAD";
  const revCountRes = baseCommit ? git(["rev-list", "--count", `${baseCommit}..HEAD`]) : { status: 1, stdout: "0" };
  const hasCommit = revCountRes.status === 0 && Number.parseInt((revCountRes.stdout ?? "0").trim(), 10) > 0;
  const commitSubject = hasCommit ? (git(["log", "-1", "--format=%s"]).stdout ?? "").trim() : null;
  const commitBody = hasCommit ? (git(["log", "-1", "--format=%b"]).stdout ?? "").trim() : null;

  const files = new Set<string>();
  for (const out of [
    git(["diff", "--name-only", base, "--", ".", ":(exclude)AGENTS.md"]).stdout ?? "",
    git(["ls-files", "--others", "--exclude-standard"]).stdout ?? "",
  ]) {
    for (const line of out.split("\n")) {
      const t = line.trim();
      if (t && t !== "AGENTS.md" && !t.startsWith(".cache/")) files.add(t);
    }
  }
  const branchRes = git(["branch", "--show-current"]);
  const currentBranch = branchRes.status === 0 ? ((branchRes.stdout ?? "").trim() || null) : null;
  const addedDiffText = git(["diff", base, "--", ".", ":(exclude)AGENTS.md", ":(exclude).cache/**"]).stdout ?? "";
  return { changedFiles: [...files].sort(), addedDiffText, hasCommit, commitSubject, commitBody, currentBranch };
}

/**
 * Cordis plugin entry point (`apply(ctx, config)`).
 * Installs `@hargent/core` Dev Delivery Control Plane onto any `dsh 0.3.0-rc.1` profile.
 */
export function apply(ctx: DshCordisContextLike, rawConfig: HargentDshPluginConfig = {}): void {
  const enforcementMode: HostEnforcementLevel = rawConfig.enforcementMode ?? "enforced";
  const enabled = (rawConfig.enabled ?? true) && isControlPlaneEnvEnabled();
  const wallTimeoutMs = rawConfig.wallTimeoutMs ?? 480_000;
  const maxAgentTurns = rawConfig.maxAgentTurns ?? 60;
  const maxRepairRounds = rawConfig.maxRepairRounds ?? 1;
  const auditLogPath = rawConfig.auditLogPath ?? process.env.HARGENT_CP_AUDIT_LOG;

  const logEvent = (type: string, details: Record<string, unknown>) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), type, ...details });
    if (auditLogPath) {
      try {
        fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
        fs.appendFileSync(auditLogPath, `${line}\n`, "utf8");
        return;
      } catch {
        // Fallback below for residual caveats
      }
    }
    if (type === "delivery_audit_residual_caveats") {
      process.stderr.write(`[HARGENT_CP_RESIDUAL_CAVEATS] ${line}\n`);
    }
  };

  interface AgentRuntimeState {
    plane: DeliveryControlPlane;
    workspacePath: string;
    baseCommit?: string;
  }

  const byAgent = new WeakMap<DshAgentLike, AgentRuntimeState>();

  const ensureState = (agent: DshAgentLike, promptText = ""): AgentRuntimeState => {
    const existing = byAgent.get(agent);
    if (existing) return existing;
    const ws = rawConfig.workspacePath ?? agent.session?.header?.cwd ?? agent.session?.cwd ?? agent.session?.meta?.cwd ?? process.cwd();
    const detectedBase = resolveStableBaseCommit(ws, rawConfig.baseCommit, agent.session?.id ?? agent.id);
    const policySources = enabled ? discoverRepoPolicyFiles(
      (file, limit) => readSafeFileInRoot(ws, file, limit),
      promptText,
      readTrustedRulesFile(rawConfig.rulesFilePath ?? "/rules/CONTRIBUTING_RULES.md"),
    ) : { promptText };
    const plane = new DeliveryControlPlane({
      hostName: "dsh-cordis-plugin",
      hostEnforcement: enforcementMode,
      policySources,
      wallTimeoutMs,
      maxAgentTurns,
      enabled,
      promptText,
      maxRepairRounds,
      onEvent: (type, details) => {
        if (type === "delivery_audit_residual_caveats") return; // Emitted below with full residualCaveatNote
        logEvent(type, details);
      },
    });
    const state: AgentRuntimeState = { plane, workspacePath: ws, baseCommit: detectedBase };
    byAgent.set(agent, state);
    return state;
  };

  ctx.on("agent/pre-step", async ({ agent, messages, step }, next) => {
    const userMsg = messages.find((m) => m.source?.kind === "user");
    const promptText = userMsg
      ? userMsg.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n")
      : "";
    if (userMsg) byAgent.delete(agent);
    const st = ensureState(agent, promptText);
    st.plane.onAgentTurnStart(step);
    return await next();
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!exec.agent || exec.parent !== undefined) return await next();
    const st = ensureState(exec.agent);
    const { shellCommand } = extractCommandAndPath(exec.arguments);
    const pre = st.plane.beforeTool(exec.name, shellCommand);
    if (pre.action === "hard_stop") {
      if (enforcementMode === "enforced") {
        logEvent("tool_hard_stop_denied", { tool: exec.name, hostEnforcement: enforcementMode });
        return {
          kind: "deny",
          reason: pre.refusalText,
          info: { name: "HargentControlPlaneError", code: "EXPLORATION_BUDGET_HARD_STOP", reason: pre.refusalText },
        };
      }
      logEvent("advisory_hard_stop_skipped", { tool: exec.name, reason: pre.refusalText.slice(0, 180) });
    }
    return await next();
  });

  ctx.on("tools/post-execute", async (exec, result, next) => {
    const downstream = await next();
    if (!exec.agent || exec.parent !== undefined) return downstream;
    const st = ensureState(exec.agent);
    const { shellCommand, filePath } = extractCommandAndPath(exec.arguments);
    const parsed = parseDshToolResult(result);
    const post = st.plane.afterTool({
      toolName: exec.name,
      shellCommand,
      filePath,
      isError: parsed.effectiveIsError,
      exitCode: parsed.exitCode,
      background: parsed.background,
      timedOut: parsed.timedOut,
      aborted: parsed.aborted,
      outputText: parsed.outputText,
      rawBytes: Buffer.byteLength(parsed.outputText, "utf8"),
    });

    let updated: DshPostToolDecisionLike = downstream;
    // P1-7: Actually enforce output truncation in enforced mode when downstream accepts content blocks
    if (enforcementMode === "enforced" && post.truncateMaxChars && downstream.kind === "accept" && downstream.value === undefined) {
      const srcBlocks = downstream.content ?? (Array.isArray(result.content) ? [...result.content] : undefined);
      if (srcBlocks && srcBlocks.length > 0) {
        const maxC = post.truncateMaxChars;
        updated = {
          ...updated,
          content: srcBlocks.map((b) =>
            b?.type === "text" && typeof b.text === "string" && b.text.length > maxC
              ? { ...b, text: truncateMiddle(b.text, maxC) }
              : b,
          ),
        };
      }
    }

    if (!post.appendNotice) return updated;
    const notice = makeNoticeMessage(post.appendNotice.trim(), "hargent-control-plane-notice");
    return {
      ...updated,
      additionalContexts: [notice, ...(updated.additionalContexts ?? [])],
    };
  });

  ctx.on("agent/turn-stopping", async ({ agent }) => {
    const st = byAgent.get(agent);
    if (!st || !st.plane.isEnabled()) return;
    const snapshot = captureLocalGitSnapshot(st.workspacePath, st.baseCommit);
    const decision = st.plane.evaluateTurnStop(snapshot);
    if (decision.action === "request_repair") {
      if (enforcementMode === "enforced") {
        agent.steer(makeNoticeMessage(decision.repairPrompt, `pre-delivery-repair-${decision.repairRound}`));
      } else {
        logEvent("advisory_repair_not_enforced", {
          blockingCodes: decision.audit.blockingFindings.map((f) => f.code),
        });
      }
    } else if (decision.residualCaveatNote) {
      // P1-7: Always persist full residual caveats so unresolved blockers are never silently lost
      logEvent("delivery_audit_residual_caveats", {
        hostName: "dsh-cordis-plugin",
        hostEnforcement: enforcementMode,
        repairRoundsUsed: decision.repairRoundsUsed,
        blockingCodes: decision.audit.blockingFindings.map((f) => f.code),
        residualCaveatNote: decision.residualCaveatNote,
      });
    }
  });

  // A failed hook registration must never leave a successful launch receipt.
  const mode = enabled ? enforcementMode : "disabled";
  const capabilityEnforcement = {
    preToolDeny: mode,
    postToolTruncate: mode,
    turnStopRepairSteer: maxRepairRounds > 0 ? mode : "disabled",
    residualCaveatRecord: enabled ? "enforced" : "disabled",
  };
  logEvent("plugin_loaded", {
    launchId: process.env.AEH_PLUGIN_LAUNCH_ID || undefined,
    pluginName: name,
    enabled,
    hostEnforcement: enforcementMode,
    capabilityEnforcement,
    workspacePath: rawConfig.workspacePath ?? null,
    baseCommit: rawConfig.baseCommit ?? process.env.HARGENT_CP_BASE_COMMIT ?? null,
  });
}
