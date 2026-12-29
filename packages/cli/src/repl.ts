import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { redactSecrets, type DeliveryAssessment, type TaskRecord } from "../../core/src/index.js";
import { HargentTaskService, type InferenceRuntimeOptions } from "./task-service.js";

export interface ReplOptions extends InferenceRuntimeOptions {
  writePolicy?: import("../../core/src/index.js").HostWritePolicy;
  stateDir?: string;
  taskId?: string;
  repoPath?: string;
  dockerImage?: string;
  containerWorkdir?: string;
  fromHead?: boolean;
  snapshotDirty?: boolean;
  copyDeps?: boolean;
  maxAgentTurns?: number;
  wallTimeoutSec?: number;
  verifyTimeoutSec?: number;
  memoryMb?: number;
  cpus?: number;
}

function formatCompactAssessment(task: TaskRecord, a: DeliveryAssessment): string {
  const ev = a.verificationEvidence;
  const lines = [
    `Task: ${task.taskId} | status=${task.status} | exec=${a.executionState} | verify=${a.verificationState} (appliesToCurrent=${ev.appliesToCurrentState}, needsReverify=${ev.needsReverification}) | readiness=${a.reviewReadiness}`,
    `Changed files (${a.changedFiles.length}): ${a.changedFiles.join(", ") || "(none)"}`,
  ];
  if (a.activeRequirements.length > 0) {
    lines.push("Active requirements:");
    for (const r of a.activeRequirements) {
      lines.push(`  - [${r.id} | turn ${r.turn} | ${r.kind}] ${redactSecrets(r.text)}`);
    }
  }
  const supersededReqs = task.requirements.filter((r) => r.status === "superseded");
  if (supersededReqs.length > 0) {
    lines.push("Superseded requirements (historical, no longer active):");
    for (const r of supersededReqs) {
      lines.push(`  - [${r.id} | turn ${r.turn} | ${r.kind} | superseded] ${redactSecrets(r.text)}`);
    }
  }
  if (ev.latestRecord) {
    const r = ev.latestRecord;
    const interruptPart = r.interrupted ? ` interrupted=${r.interruptedSignal ?? "ABORT"}` : "";
    const testsPart =
      r.passedTests !== null || r.failedTests !== null
        ? ` tests=${r.passedTests ?? 0} passed/${r.failedTests ?? 0} failed`
        : "";
    lines.push(
      `Latest verify: ${r.id} recorded=${r.recordedOutcome} kind=${r.verificationKind} exit=${r.exitCode}${testsPart}${interruptPart} appliesToCurrent=${ev.appliesToCurrentState} (${ev.applicability}) cmd="${r.command}"`,
    );
  } else {
    lines.push("Latest verify: (none recorded)");
  }
  if (ev.latestPriorPassRecord) {
    const p = ev.latestPriorPassRecord;
    lines.push(
      `Prior passing: ${p.id} recorded=${p.recordedOutcome} kind=${p.verificationKind} appliesToCurrent=false (superseded/historical) cmd="${p.command}"`,
    );
  }
  if (ev.needsReverification) {
    lines.push(`Re-verify needed: ${ev.applicabilitySummary}`);
    if (ev.reproducibleCommand) {
      lines.push(`Re-verify cmd (not auto-run): /verify ${ev.reproducibleCommand}`);
    } else {
      lines.push(
        "Re-verify cmd (not auto-run): run a test-suite command with /verify <test-suite-command> (no reusable test-suite command recorded)",
      );
    }
  }
  if (ev.coverageBoundaryNote) {
    lines.push(`Coverage caveat: ${ev.coverageBoundaryNote}`);
  }
  if (a.repoConventions && a.repoConventions.discoverableFiles.length > 0) {
    lines.push(
      `Repo conventions (not auto-loaded): discoverable=[${a.repoConventions.discoverableFiles.join(", ")}] inspected=[${a.repoConventions.inspectedFiles.join(", ") || "none"}]`,
    );
  }
  if (a.reasons.length > 0) {
    lines.push(`Notes: ${a.reasons.join(" | ")}`);
  }
  if (a.uncoveredItems.length > 0) {
    lines.push(`Uncovered: ${a.uncoveredItems.join(" | ")}`);
  }
  const lastTurn = task.turns[task.turns.length - 1];
  if (lastTurn?.assistantSummary) {
    const tag = ev.appliesToCurrentState ? "model self-report" : "model self-report, UNVERIFIED";
    lines.push(
      `Assistant summary (${tag}): ${redactSecrets(lastTurn.assistantSummary.replace(/\s+/g, " ").trim())}`,
    );
  }
  return lines.join("\n");
}

function createBufferedLineReader(): {
  nextLine: (prompt: string) => Promise<string | null>;
  close: () => void;
} {
  const rl = readline.createInterface({
    input,
    output: input.isTTY ? output : undefined,
    terminal: Boolean(input.isTTY),
  });

  const queue: string[] = [];
  let closed = false;
  let waitingResolve: ((line: string | null) => void) | null = null;

  rl.on("line", (line) => {
    if (waitingResolve) {
      const r = waitingResolve;
      waitingResolve = null;
      r(line);
    } else {
      queue.push(line);
    }
  });

  rl.on("close", () => {
    closed = true;
    if (waitingResolve) {
      const r = waitingResolve;
      waitingResolve = null;
      r(null);
    }
  });

  return {
    nextLine: (prompt: string) => {
      if (queue.length > 0) {
        if (input.isTTY) output.write(prompt);
        return Promise.resolve(queue.shift()!);
      }
      if (closed) {
        return Promise.resolve(null);
      }
      output.write(prompt);
      return new Promise<string | null>((resolve) => {
        waitingResolve = resolve;
      });
    },
    close: () => rl.close(),
  };
}

/**
 * Interactive multi-turn terminal REPL backed by the exact same Pi SDK,
 * Host Restricted Gateway, and `--network=none` Docker sandbox.
 */
export async function runInteractiveRepl(options: ReplOptions): Promise<void> {
  const service = new HargentTaskService(options.stateDir);
  let activeTaskId = options.taskId;
  const reader = createBufferedLineReader();

  try {
    output.write(
      `Hargent Interactive CLI (commands: /status, /diff, /verify <cmd>, /review <feedback>, /pause, /abort, /recover, /export <path>, /help, /quit)\n`,
    );
    if (activeTaskId) {
      const current = service.getStatus(activeTaskId);
      output.write(`Attached to task ${activeTaskId}\n${formatCompactAssessment(current.task, current.assessment)}\n`);
    } else if (options.repoPath) {
      output.write(`Target repository: ${options.repoPath}\nType your initial task prompt to begin.\n`);
    } else {
      output.write(`Error: pass --repo <path> or --task-id <id> to start interactive mode.\n`);
      return;
    }

    while (true) {
      const prompt = activeTaskId ? `hargent[${activeTaskId.slice(-8)}]> ` : "hargent> ";
      const line = await reader.nextLine(prompt);
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === "/quit" || trimmed === "/exit") {
        break;
      }

      if (trimmed === "/help") {
        output.write(
          [
            "Commands:",
            "  <text>              Send initial task (first turn) or follow-up constraint (later turns)",
            "  /review <feedback>  Send code review feedback while keeping earlier constraints",
            "  /verify <cmd>       Run verification command in --network=none Docker sandbox",
            "  /status             Show requirements, verification freshness, and review readiness",
            "  /diff               Show current unified diff in controlled workspace",
            "  /recover (--accept-current | --rollback-pre-intent)  Resolve an interrupted action",
            "  /pause              Pause the current task for later cross-process resume",
            "  /abort              Abort the current task",
            "  /export <file>      Export unified git patch (requires ready_for_review)",
            "  /quit               Exit interactive session (task state remains saved)",
          ].join("\n") + "\n",
        );
        continue;
      }

      try {
        if (trimmed === "/status") {
          if (!activeTaskId) {
            output.write("No active task yet. Enter your initial task prompt first.\n");
            continue;
          }
          const st = service.getStatus(activeTaskId);
          output.write(`${formatCompactAssessment(st.task, st.assessment)}\n`);
          continue;
        }

        if (trimmed === "/diff") {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const d = service.getDiff(activeTaskId);
          output.write(`${d.patch || "(no diff)"}\n`);
          continue;
        }

        if (trimmed.startsWith("/verify ")) {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const cmd = trimmed.slice("/verify ".length).trim();
          const res = await service.verifyTask({
            taskId: activeTaskId,
            command: cmd,
            timeoutSec: options.verifyTimeoutSec ?? options.wallTimeoutSec,
            memoryMb: options.memoryMb,
            cpus: options.cpus,
          });
          output.write(
            `Verification ${res.verification?.id}: outcome=${res.verification?.outcome} kind=${res.verification?.verificationKind ?? "unknown"} exit=${res.verification?.exitCode}\n${formatCompactAssessment(res.task, res.assessment)}\n`,
          );
          continue;
        }

        if (trimmed.startsWith("/recover")) {
          if (!activeTaskId || !["/recover --accept-current", "/recover --rollback-pre-intent"].includes(trimmed))
            throw new Error("Use /recover --accept-current or /recover --rollback-pre-intent on an active task.");
          const res = service.recoverTask(activeTaskId, trimmed.endsWith("--accept-current") ? "accept_current" : "rollback_pre_intent");
          output.write(`${res.alreadyResolved ? "Already resolved" : "Recovery recorded"}.\n${formatCompactAssessment(res.task, res.assessment)}\n`);
          continue;
        }
        if (trimmed === "/pause") {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const res = service.pauseTask(activeTaskId);
          output.write(
            `Paused ${activeTaskId}. Resume later with: hargent resume ${activeTaskId}\n${formatCompactAssessment(res.task, res.assessment)}\n`,
          );
          continue;
        }

        if (trimmed === "/abort") {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const res = service.abortTask(activeTaskId);
          output.write(`Aborted ${activeTaskId}.\n${formatCompactAssessment(res.task, res.assessment)}\n`);
          continue;
        }

        if (trimmed.startsWith("/export ")) {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const outPath = trimmed.slice("/export ".length).trim();
          const exp = service.exportPatch(activeTaskId, { outPath });
          output.write(`Exported patch to ${exp.outPath} (${exp.bytes} bytes, ${exp.changedFiles.length} file(s)).\n`);
          continue;
        }

        if (trimmed.startsWith("/review ")) {
          if (!activeTaskId) {
            output.write("No active task yet.\n");
            continue;
          }
          const feedback = trimmed.slice("/review ".length).trim();
          const res = await service.continueTask({
            taskId: activeTaskId,
            kind: "review",
            message: feedback,
            policy: options.policy, readOnlyTurn: options.readOnlyTurn, enableExplorationGovernor: options.enableExplorationGovernor,
            apiKey: options.apiKey,
            upstreamUrl: options.upstreamUrl,
            allowLocalUpstream: options.allowLocalUpstream,
            model: options.model,
            requiredEffort: options.requiredEffort,
            maxRequests: options.maxRequests, maxCostUsd: options.maxCostUsd, maxOutputTokens: options.maxOutputTokens,
            maxAgentTurns: options.maxAgentTurns,
            wallTimeoutSec: options.wallTimeoutSec,
            verifyTimeoutSec: options.verifyTimeoutSec,
            memoryMb: options.memoryMb,
            cpus: options.cpus,
          });
          output.write(`${formatCompactAssessment(res.task, res.assessment)}\n`);
          continue;
        }

        if (!activeTaskId) {
          const started = await service.startTask({
            writePolicy: options.writePolicy,
            repoPath: options.repoPath!,
            taskPrompt: trimmed,
            dockerImage: options.dockerImage ?? "",
            containerWorkdir: options.containerWorkdir,
            fromHead: options.fromHead,
            snapshotDirty: options.snapshotDirty,
            copyDeps: options.copyDeps,
            policy: options.policy, readOnlyTurn: options.readOnlyTurn, enableExplorationGovernor: options.enableExplorationGovernor,
            apiKey: options.apiKey,
            upstreamUrl: options.upstreamUrl,
            allowLocalUpstream: options.allowLocalUpstream,
            model: options.model,
            requiredEffort: options.requiredEffort,
            maxRequests: options.maxRequests, maxCostUsd: options.maxCostUsd, maxOutputTokens: options.maxOutputTokens,
            maxAgentTurns: options.maxAgentTurns,
            wallTimeoutSec: options.wallTimeoutSec,
            verifyTimeoutSec: options.verifyTimeoutSec,
            memoryMb: options.memoryMb,
            cpus: options.cpus,
          });
          activeTaskId = started.task.taskId;
          output.write(`${formatCompactAssessment(started.task, started.assessment)}\n`);
        } else {
          const next = await service.continueTask({
            taskId: activeTaskId,
            kind: "followup",
            message: trimmed,
            policy: options.policy, readOnlyTurn: options.readOnlyTurn, enableExplorationGovernor: options.enableExplorationGovernor,
            apiKey: options.apiKey,
            upstreamUrl: options.upstreamUrl,
            allowLocalUpstream: options.allowLocalUpstream,
            model: options.model,
            requiredEffort: options.requiredEffort,
            maxRequests: options.maxRequests, maxCostUsd: options.maxCostUsd, maxOutputTokens: options.maxOutputTokens,
            maxAgentTurns: options.maxAgentTurns,
            wallTimeoutSec: options.wallTimeoutSec,
            verifyTimeoutSec: options.verifyTimeoutSec,
            memoryMb: options.memoryMb,
            cpus: options.cpus,
          });
          output.write(`${formatCompactAssessment(next.task, next.assessment)}\n`);
        }
      } catch (err) {
        output.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  } finally {
    reader.close();
  }
}
