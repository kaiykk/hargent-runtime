import { observeToolAction } from "./evidence-validity.js";

export type TurnExecutionMode = "auto" | "investigation_only" | "implementation";

export interface ExplorationGovernorOptions {
  wallTimeoutMs: number;
  maxAgentTurns: number;
  enabled?: boolean;
  turnMode?: TurnExecutionMode;
  promptText?: string;
  softReadTurns?: number;
  softReadBytes?: number;
  hardReadTurns?: number;
  hardReadBytes?: number;
  hardStopReadTurns?: number;
  /** Optional Domain 2 coupling: if true, delivery nudge reminds agent to run missing checks instead of rushing summary. */
  hasPendingRequiredVerification?: () => boolean;
  now?: () => number;
  onEvent?: (details: Record<string, unknown>) => void;
}

export interface ExplorationGovernorState {
  readOnlyAgentTurns: number;
  cumulativeReadOutputBytes: number;
  hasMutatedThisTurn: boolean;
  softNudgeFired: boolean;
  hardGateCount: number;
  hardStopRefusals: number;
  deliveryNudgeFired: boolean;
  resolvedTurnMode: "investigation_only" | "implementation";
}

export type ExplorationToolKind = "mutating" | "verify_or_build" | "read_or_other";
export type PreToolDecision = { action: "allow" } | { action: "hard_stop"; refusalText: string };
export interface PostToolDecision {
  truncateMaxChars?: number;
  appendNotice?: string;
}

const INVESTIGATION_ONLY_PROMPT_RE =
  /(?:do\s+not\s+(?:edit|modify|create|change|write)(?:,\s*create)?(?:,?\s*or\s+delete)?\s+any\s+files|investigation[\s-]only\s+turn|read[\s-]only\s+turn|prohibits?\s+editing)/i;

export function detectTurnExecutionMode(
  mode: TurnExecutionMode | undefined,
  promptText?: string,
): "investigation_only" | "implementation" {
  if (mode === "investigation_only" || mode === "implementation") return mode;
  if (typeof promptText === "string" && INVESTIGATION_ONLY_PROMPT_RE.test(promptText)) {
    return "investigation_only";
  }
  return "implementation";
}

export function classifyExplorationTool(toolName: string, bashCommand?: string): ExplorationToolKind {
  const { mutated, categories } = observeToolAction(toolName, bashCommand);
  if (mutated) return "mutating";
  if (categories.length) return "verify_or_build";
  return "read_or_other";
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.max(200, Math.floor(maxChars * 0.72));
  const tailLen = Math.max(100, maxChars - headLen - 64);
  const dropped = text.length - headLen - tailLen;
  return `${text.slice(0, headLen)}\n... [truncated ${dropped} chars by Hargent exploration budget governor] ...\n${text.slice(-tailLen)}`;
}

/**
 * Domain 3 — Handoff Boundary (`@hargent/core`, zero SDK dependencies).
 * Tightly bounds read-only investigation spirals while avoiding premature blinding
 * or rushed verification skips on large-repo implementation turns.
 */
export class ExplorationBudgetStateMachine {
  private readonly enabled: boolean;
  private readonly wallTimeoutMs: number;
  private readonly maxAgentTurns: number;
  private readonly resolvedTurnMode: "investigation_only" | "implementation";
  private readonly softReadTurns: number;
  private readonly softReadBytes: number;
  private readonly hardReadTurns: number;
  private readonly hardReadBytes: number;
  private readonly hardStopReadTurns: number;
  private readonly hardTruncateChars: number;
  private readonly hasPendingRequiredVerification?: () => boolean;
  private readonly now: () => number;
  private readonly onEvent?: (details: Record<string, unknown>) => void;
  private readonly turnStartMs: number;
  private currentAgentTurn = 0;
  private lastCountedReadTurn = -1;
  private readOnlyAgentTurns = 0;
  private cumulativeReadOutputBytes = 0;
  private hasMutatedThisTurn = false;
  private softNudgeFired = false;
  private hardGateCount = 0;
  private firstHardGateTurn = -1;
  private hardStopRefusals = 0;
  private deliveryNudgeFired = false;

  constructor(options: ExplorationGovernorOptions) {
    const envOff = (process.env.HARGENT_EXPLORATION_GOVERNOR ?? "").trim().toLowerCase() === "off";
    this.enabled = (options.enabled ?? true) && !envOff;
    this.wallTimeoutMs = Math.max(1_000, options.wallTimeoutMs);
    this.maxAgentTurns = Math.max(1, options.maxAgentTurns);
    // Preserve backward-compatible tight defaults (5/8/11) unless caller passes explicit prompt/mode
    const modeExplicitOrPrompt = options.turnMode !== undefined || options.promptText !== undefined;
    this.resolvedTurnMode = modeExplicitOrPrompt
      ? detectTurnExecutionMode(options.turnMode, options.promptText)
      : "investigation_only";
    const isImpl = this.resolvedTurnMode === "implementation";

    this.softReadTurns = Math.max(1, options.softReadTurns ?? (isImpl ? 10 : 5));
    this.softReadBytes = Math.max(1_000, options.softReadBytes ?? (isImpl ? 120_000 : 70_000));
    this.hardReadTurns = Math.max(this.softReadTurns + 1, options.hardReadTurns ?? (isImpl ? 15 : 8));
    this.hardReadBytes = Math.max(this.softReadBytes + 1_000, options.hardReadBytes ?? (isImpl ? 220_000 : 130_000));
    this.hardStopReadTurns = Math.max(this.hardReadTurns + 1, options.hardStopReadTurns ?? (isImpl ? 20 : 11));
    this.hardTruncateChars = isImpl ? 3_500 : 1_200;
    this.hasPendingRequiredVerification = options.hasPendingRequiredVerification;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.turnStartMs = this.now();
  }

  public isEnabled(): boolean { return this.enabled; }
  public onAgentTurnStart(agentTurn: number): void { this.currentAgentTurn = agentTurn; }
  public getState(): ExplorationGovernorState {
    return {
      readOnlyAgentTurns: this.readOnlyAgentTurns,
      cumulativeReadOutputBytes: this.cumulativeReadOutputBytes,
      hasMutatedThisTurn: this.hasMutatedThisTurn,
      softNudgeFired: this.softNudgeFired,
      hardGateCount: this.hardGateCount,
      hardStopRefusals: this.hardStopRefusals,
      deliveryNudgeFired: this.deliveryNudgeFired,
      resolvedTurnMode: this.resolvedTurnMode,
    };
  }
  private getElapsedWallRatio(): number {
    return Math.min(1, Math.max(0, (this.now() - this.turnStartMs) / this.wallTimeoutMs));
  }

  public beforeTool(kind: ExplorationToolKind, toolName: string): PreToolDecision {
    if (!this.enabled) return { action: "allow" };
    if (kind === "mutating") {
      this.hasMutatedThisTurn = true;
      this.readOnlyAgentTurns = 0;
      this.cumulativeReadOutputBytes = 0;
      this.firstHardGateTurn = -1;
      return { action: "allow" };
    }
    if (this.hasMutatedThisTurn || kind === "verify_or_build") return { action: "allow" };

    const turnKey = this.currentAgentTurn > 0 ? this.currentAgentTurn : this.readOnlyAgentTurns + 1;
    if (turnKey !== this.lastCountedReadTurn) {
      this.lastCountedReadTurn = turnKey;
      this.readOnlyAgentTurns += 1;
    }

    const ignoredByteHardGate =
      this.hardGateCount > 0 &&
      this.firstHardGateTurn > 0 &&
      turnKey > this.firstHardGateTurn &&
      this.cumulativeReadOutputBytes >= this.hardReadBytes * 1.6;
    if (this.readOnlyAgentTurns >= this.hardStopReadTurns || ignoredByteHardGate) {
      this.hardStopRefusals += 1;
      const elapsedPct = Math.round(this.getElapsedWallRatio() * 100);
      const kbRead = Math.round(this.cumulativeReadOutputBytes / 1024);
      this.onEvent?.({
        stage: "hard_stop_refusal",
        mode: this.resolvedTurnMode,
        tool: toolName,
        agentTurn: this.currentAgentTurn,
        readOnlyAgentTurns: this.readOnlyAgentTurns,
        cumulativeReadOutputBytes: this.cumulativeReadOutputBytes,
        elapsedPct,
      });
      return {
        action: "hard_stop",
        refusalText: `[HARGENT CONVERGENCE GATE — HARD STOP] Read-only exploration budget is exhausted (${this.readOnlyAgentTurns} read rounds, ~${kbRead} KB read, ${elapsedPct}% wall time). Broad read/search tool execution is paused to prevent context overflow. You MUST immediately either: (1) reply directly and concisely with your diagnosis and fix plan without over-reasoning (if this turn prohibits editing), OR (2) call edit/write to apply your code changes now.`,
      };
    }
    return { action: "allow" };
  }

  public afterTool(kind: ExplorationToolKind, toolName: string, rawBytes: number): PostToolDecision {
    if (!this.enabled) return {};
    if (kind === "mutating" || kind === "verify_or_build" || this.hasMutatedThisTurn) {
      return this.maybeBuildDeliveryDecision();
    }

    this.cumulativeReadOutputBytes += rawBytes;
    const elapsedRatio = this.getElapsedWallRatio();
    const elapsedPct = Math.round(elapsedRatio * 100);
    const kbRead = Math.round(this.cumulativeReadOutputBytes / 1024);

    if (
      this.readOnlyAgentTurns >= this.hardReadTurns ||
      this.cumulativeReadOutputBytes >= this.hardReadBytes ||
      elapsedRatio >= 0.55
    ) {
      this.hardGateCount += 1;
      if (this.firstHardGateTurn < 0) {
        this.firstHardGateTurn = this.currentAgentTurn > 0 ? this.currentAgentTurn : this.readOnlyAgentTurns;
      }
      this.onEvent?.({
        stage: "hard_convergence_gate",
        mode: this.resolvedTurnMode,
        tool: toolName,
        agentTurn: this.currentAgentTurn,
        readOnlyAgentTurns: this.readOnlyAgentTurns,
        cumulativeReadOutputBytes: this.cumulativeReadOutputBytes,
        elapsedPct,
      });
      return {
        truncateMaxChars: this.hardTruncateChars,
        appendNotice: `\n\n[HARGENT CONVERGENCE GATE] Read-only exploration budget reached (${this.readOnlyAgentTurns} read rounds, ~${kbRead} KB read, ${elapsedPct}% wall time). Further broad read/search outputs are capped to avoid context exhaustion. You MUST stop exploring now and either: (1) output a concise diagnosis & fix plan immediately without exhausting output tokens (if editing is prohibited this turn), OR (2) begin applying code edits and targeted tests right now.`,
      };
    }

    const decision: PostToolDecision = {};
    if (this.cumulativeReadOutputBytes > 60_000 && rawBytes > 12_000) decision.truncateMaxChars = 12_000;
    if (
      !this.softNudgeFired &&
      (this.readOnlyAgentTurns >= this.softReadTurns ||
        this.cumulativeReadOutputBytes >= this.softReadBytes ||
        elapsedRatio >= 0.35)
    ) {
      this.softNudgeFired = true;
      this.onEvent?.({
        stage: "soft_nudge",
        mode: this.resolvedTurnMode,
        tool: toolName,
        agentTurn: this.currentAgentTurn,
        readOnlyAgentTurns: this.readOnlyAgentTurns,
        cumulativeReadOutputBytes: this.cumulativeReadOutputBytes,
        elapsedPct,
      });
      decision.appendNotice = `\n\n[HARGENT BUDGET NOTICE] Exploration checkpoint (${this.readOnlyAgentTurns} read rounds, ~${kbRead} KB read, ${elapsedPct}% wall time). Avoid reading unrelated test/doc files once the core call sites are clear: if this is an investigation-only turn, synthesize your findings and respond now; if edits are requested, start implementing and leave budget for unit tests and handover summary.`;
    }
    return decision;
  }

  private maybeBuildDeliveryDecision(): PostToolDecision {
    if (this.deliveryNudgeFired || !this.hasMutatedThisTurn) return {};
    const elapsedRatio = this.getElapsedWallRatio();
    const nearTurnLimit = this.currentAgentTurn >= Math.max(4, this.maxAgentTurns - 4);
    const wallThreshold = this.resolvedTurnMode === "implementation" ? 0.72 : 0.55;
    if (elapsedRatio < wallThreshold && !nearTurnLimit) return {};
    this.deliveryNudgeFired = true;
    const elapsedPct = Math.round(elapsedRatio * 100);
    const pendingVerify = Boolean(this.hasPendingRequiredVerification?.());
    this.onEvent?.({
      stage: "delivery_nudge",
      mode: this.resolvedTurnMode,
      agentTurn: this.currentAgentTurn,
      elapsedPct,
      maxAgentTurns: this.maxAgentTurns,
      pendingVerify,
    });
    if (pendingVerify) {
      return {
        appendNotice: `\n\n[HARGENT DELIVERY NOTICE] Turn budget checkpoint (${elapsedPct}% wall time, round ${this.currentAgentTurn}/${this.maxAgentTurns}). Do NOT skip required repository checks: finish running the required tests, quality/lint, doctests, or docs builds for your modified files, then commit/submit with a complete handover summary.`,
      };
    }
    return {
      appendNotice: `\n\n[HARGENT DELIVERY NOTICE] Turn budget checkpoint (${elapsedPct}% wall time, round ${this.currentAgentTurn}/${this.maxAgentTurns}). Prioritize writing focused unit tests, running your final verification test command, and returning a concise handover summary (changed files, exact test command/result, caveats) before timeout.`,
    };
  }
}
