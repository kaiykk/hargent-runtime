/**
 * Unified Host-Agnostic Dev Delivery Control Plane (`@hargent/core`, zero SDK dependencies).
 * Composes all 3 first-class domain abstractions:
 *   1. Delivery Semantics (`delivery-semantics.ts`)
 *   2. Evidence Validity  (`evidence-validity.ts`)
 *   3. Handoff Boundary   (`exploration-governor.ts`)
 *
 * Shared verbatim by any CLI or external plugin host adapter (`enforced` or `advisory`).
 */

import {
  auditDelivery,
  computeRequiredVerificationCategories,
  discoverDeliveryContract,
  type DeliveryAuditResult,
  type DeliveryContract,
  type RepoPolicySources,
} from "./delivery-semantics.js";
import { EvidenceValidityTracker } from "./verification.js";
import type { ToolObservation, VerificationCategory } from "./evidence-validity.js";
import {
  ExplorationBudgetStateMachine,
  classifyExplorationTool,
  type ExplorationGovernorState,
  type PostToolDecision,
  type PreToolDecision,
  type TurnExecutionMode,
} from "./exploration-governor.js";

export type HostEnforcementLevel = "enforced" | "advisory";

export interface ControlPlaneOptions {
  readonly hostName: string;
  readonly hostEnforcement: HostEnforcementLevel;
  readonly policySources: RepoPolicySources;
  readonly wallTimeoutMs: number;
  readonly maxAgentTurns: number;
  readonly enabled?: boolean;
  readonly turnMode?: TurnExecutionMode;
  readonly promptText?: string;
  readonly maxRepairRounds?: number;
  readonly now?: () => number;
  readonly onEvent?: (type: string, details: Record<string, unknown>) => void;
}

export interface WorkspaceDeliverySnapshot {
  readonly changedFiles: readonly string[];
  readonly addedDiffText: string;
  readonly hasCommit: boolean;
  readonly commitSubject?: string | null;
  readonly commitBody?: string | null;
  readonly currentBranch?: string | null;
}

export type TurnStopDecision =
  | {
      readonly action: "allow_finish";
      readonly audit: DeliveryAuditResult;
      readonly repairRoundsUsed: number;
      readonly residualCaveatNote?: string;
    }
  | {
      readonly action: "request_repair";
      readonly audit: DeliveryAuditResult;
      readonly repairRound: number;
      readonly repairPrompt: string;
    };

/** Switches govern optional exploration and repair only. Host enforcement is independent. */
export function isControlPlaneEnvEnabled(): boolean {
  const cpEnv = (process.env.HARGENT_CONTROL_PLANE ?? "").trim().toLowerCase();
  const govEnv = (process.env.HARGENT_EXPLORATION_GOVERNOR ?? "").trim().toLowerCase();
  if (cpEnv === "off" || cpEnv === "0" || cpEnv === "false") return false;
  if (govEnv === "off" || govEnv === "0" || govEnv === "false") return false;
  return true;
}

export function formatBoundedRepairPrompt(
  audit: DeliveryAuditResult,
  repairRound: number,
  maxRepairRounds: number,
): string {
  const bullets = audit.blockingFindings.map(
    (f, i) => `${i + 1}. [${f.code}] ${f.message}\n   Action: ${f.actionHint}`,
  );
  return [
    `[HARGENT PRE-DELIVERY CONTROL PLANE — TARGETED REPAIR ${repairRound}/${maxRepairRounds}]`,
    "Before finishing this delivery, deterministic repository checks found the following blocking compliance/verification gaps:",
    ...bullets,
    "",
    "Fix ONLY the items above cleanly (do NOT refactor unrelated code or weaken tests), re-run any invalidated check, update your git commit if required, and return your final complete response.",
  ].join("\n");
}

export function formatResidualCaveatFooter(audit: DeliveryAuditResult): string {
  if (audit.blockingFindings.length === 0) return "";
  const items = audit.blockingFindings.map((f) => `- [${f.code}] ${f.message}`);
  return [
    "\n\n[HARGENT CONTROL PLANE — UNRESOLVED DELIVERY CAVEATS]",
    ...items,
  ].join("\n");
}

export class DeliveryControlPlane {
  public readonly hostName: string;
  public readonly hostEnforcement: HostEnforcementLevel;
  public readonly contract: DeliveryContract;
  public readonly evidence: EvidenceValidityTracker;
  public readonly handoff: ExplorationBudgetStateMachine;
  private readonly policyEnabled: boolean;
  private readonly maxRepairRounds: number;
  private readonly onEvent?: (type: string, details: Record<string, unknown>) => void;
  private repairRoundsUsed = 0;
  private lastKnownChangedFiles: string[] = [];

  constructor(options: ControlPlaneOptions) {
    this.hostName = options.hostName;
    this.hostEnforcement = options.hostEnforcement;
    this.policyEnabled = (options.enabled ?? true) && isControlPlaneEnvEnabled();
    this.maxRepairRounds = Math.max(0, options.maxRepairRounds ?? 1);
    this.onEvent = options.onEvent;
    this.contract = discoverDeliveryContract(options.policySources);
    this.evidence = new EvidenceValidityTracker(options.now);
    this.handoff = new ExplorationBudgetStateMachine({
      wallTimeoutMs: options.wallTimeoutMs,
      maxAgentTurns: options.maxAgentTurns,
      enabled: this.policyEnabled,
      turnMode: options.turnMode,
      promptText: options.promptText ?? options.policySources.promptText,
      hasPendingRequiredVerification: () => this.hasPendingRequiredVerification(),
      now: options.now,
      onEvent: (details) =>
        this.onEvent?.("exploration_governor", {
          hostName: this.hostName,
          hostEnforcement: this.hostEnforcement,
          ...details,
        }),
    });
  }

  /** Reports optional policy status only. */
  public isEnabled(): boolean {
    return this.policyEnabled;
  }

  public getRepairRoundsUsed(): number {
    return this.repairRoundsUsed;
  }

  public getHandoffState(): ExplorationGovernorState {
    return this.handoff.getState();
  }

  public onAgentTurnStart(agentTurn: number): void {
    this.handoff.onAgentTurnStart(agentTurn);
  }

  public updateChangedFilesHint(files: readonly string[]): void {
    this.lastKnownChangedFiles = [...files];
  }

  private hasPendingRequiredVerification(): boolean {
    if (this.evidence.getEditEpoch() === 0 && this.lastKnownChangedFiles.length === 0) {
      return false;
    }
    const req: VerificationCategory[] =
      this.lastKnownChangedFiles.length > 0
        ? computeRequiredVerificationCategories(this.contract, this.lastKnownChangedFiles)
        : [
            "unit_test",
            ...(this.contract.requireQualityCheckOnCodeChange ? (["quality_lint"] as const) : []),
            ...(this.contract.requireDoctestOnCodeChange ? (["doctest"] as const) : []),
          ];
    return !this.evidence.getFreshnessReport(req).allRequiredFreshAndPassing;
  }

  public beforeTool(toolName: string, shellCommand?: string): PreToolDecision {
    if (!this.policyEnabled) return { action: "allow" };
    const kind = classifyExplorationTool(toolName, shellCommand);
    return this.handoff.beforeTool(kind, toolName);
  }

  public afterTool(params: ToolObservation & {
    filePath?: string;
    outputText: string;
    rawBytes: number;
  }): PostToolDecision {
    if (!this.policyEnabled) return {};
    const observed = this.evidence.observeToolResult(params);
    if (observed.mutated && params.filePath && !this.lastKnownChangedFiles.includes(params.filePath)) {
      this.lastKnownChangedFiles.push(params.filePath);
    }
    if (observed.recordedCategories.length > 0) {
      this.onEvent?.("evidence_observed", {
        hostName: this.hostName,
        hostEnforcement: this.hostEnforcement,
        categories: observed.recordedCategories,
        editEpoch: this.evidence.getEditEpoch(),
      });
    }
    const kind = classifyExplorationTool(params.toolName, params.shellCommand);
    return this.handoff.afterTool(kind, params.toolName, params.rawBytes);
  }

  public evaluateTurnStop(snapshot: WorkspaceDeliverySnapshot): TurnStopDecision {
    // Do not audit pre-existing cumulative repo diffs during a pure read-only investigation turn
    // that performed zero mutations in this turn (prevents multi-turn false repair triggers).
    if (
      this.handoff.getState().resolvedTurnMode === "investigation_only" &&
      this.evidence.getEditEpoch() === 0
    ) {
      const cleanAudit: DeliveryAuditResult = {
        passed: true,
        blockingFindings: [],
        advisoryFindings: [],
        requiredVerificationCategories: [],
      };
      this.onEvent?.("delivery_audit_passed", {
        hostName: this.hostName,
        hostEnforcement: this.hostEnforcement,
        enabled: this.policyEnabled,
        readOnlyTurnSkipped: true,
        repairRoundsUsed: this.repairRoundsUsed,
      });
      return { action: "allow_finish", audit: cleanAudit, repairRoundsUsed: this.repairRoundsUsed };
    }

    const required = computeRequiredVerificationCategories(this.contract, snapshot.changedFiles);
    const freshness = this.evidence.getFreshnessReport(required);
    const audit = auditDelivery({ ...snapshot, contract: this.contract, freshness });
    if (audit.advisoryFindings.length) {
      this.onEvent?.("human_only", { codes: audit.advisoryFindings.map(f => f.code) });
    }

    if (!this.policyEnabled || audit.passed) {
      this.onEvent?.("delivery_audit_passed", {
        hostName: this.hostName,
        hostEnforcement: this.hostEnforcement,
        enabled: this.policyEnabled,
        repairRoundsUsed: this.repairRoundsUsed,
        requiredCategories: required,
      });
      return {
        action: "allow_finish",
        audit,
        repairRoundsUsed: this.repairRoundsUsed,
      };
    }

    if (this.repairRoundsUsed < this.maxRepairRounds) {
      this.repairRoundsUsed += 1;
      const repairPrompt = formatBoundedRepairPrompt(audit, this.repairRoundsUsed, this.maxRepairRounds);
      this.onEvent?.("delivery_repair_requested", {
        hostName: this.hostName,
        hostEnforcement: this.hostEnforcement,
        repairRound: this.repairRoundsUsed,
        blockingCodes: audit.blockingFindings.map((f) => f.code),
      });
      return {
        action: "request_repair",
        audit,
        repairRound: this.repairRoundsUsed,
        repairPrompt,
      };
    }

    const residualCaveatNote = formatResidualCaveatFooter(audit);
    this.onEvent?.("delivery_audit_residual_caveats", {
      hostName: this.hostName,
      hostEnforcement: this.hostEnforcement,
      repairRoundsUsed: this.repairRoundsUsed,
      blockingCodes: audit.blockingFindings.map((f) => f.code),
    });
    return {
      action: "allow_finish",
      audit,
      repairRoundsUsed: this.repairRoundsUsed,
      residualCaveatNote,
    };
  }
}
