import fs from "node:fs";
import {
  redactSecrets,
  isSensitiveRelativePath,
  validateTrustedManifest,
  type DecisionPolicy,
  type DeliveryAssessment,
  type TaskRecord,
  type VerificationInterruptSignal,
} from "../../core/src/index.js";
import { runInteractiveRepl } from "./repl.js";
import { HargentTaskService, type TaskActionResult } from "./task-service.js";
import { WorkspaceGuardError } from "./workspace-manager.js";

interface ParsedCliArgs {
  command: string;
  policy?: DecisionPolicy;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "repo", "policy", "allow-write", "deny-write", "allow-protected-write",
  "task", "manifest", "target", "clause", "by",
  "message",
  "feedback",
  "image",
  "state-dir",
  "verify",
  "cmd",
  "out", "from",
  "model",
  "effort",
  "upstream-url",
  "max-turns",
  "max-requests", "max-cost-usd", "max-output-tokens",
  "timeout-sec",
  "verify-timeout-sec",
  "memory-mb",
  "cpus",
  "workdir",
  "task-id",
]);

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[0] ?? "help";
  if (command === "--policy" || command.startsWith("--policy="))
    throw new Error("Place --policy after the subcommand.");
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const key = token.slice(2, eq < 0 ? undefined : eq);
      if (key in flags && (command === "checkpoint" || ["policy", "allow-write", "deny-write", "allow-protected-write",
        "read-only", "manifest", "target", "clause", "by"].includes(key)))
        throw new Error(`Duplicate --${key} option.`);
      if (key === "read-only" && eq >= 0) throw new Error("Use --read-only without a value.");
      if (eq >= 0) {
        flags[key] = token.slice(eq + 1);
      } else {
        if (VALUE_FLAGS.has(key)) {
          const val = argv[i + 1];
          if (val === undefined || val.startsWith("--")) {
            throw new Error(`Missing value for flag --${key}`);
          }
          flags[key] = val;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }

  const policy = getStringFlag(flags, "policy");
  if (policy !== undefined && policy !== "fixed" && policy !== "adaptive") throw new Error("Expected --policy fixed|adaptive.");
  return { command, positionals, flags, policy };
}

function getStringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function getNumberFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const v = getStringFlag(flags, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric value for --${name}: "${v}"`);
  }
  return n;
}

function getBoolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Hargent CLI — Multi-turn Coding Agent with Isolated Docker Sandbox & Honest Delivery Status",
      "",
      "Usage:",
      "  hargent start --repo <path> --task <prompt> --image <docker-image> [options]",
      "  hargent continue <taskId> --message <new-constraint> [options]",
      "  hargent review <taskId> --feedback <review-comment> [options]",
      "  hargent resume <taskId> [--message <instruction>] [options]",
      "  hargent verify <taskId> [--target <targetId>] [--cmd <test-command>] [--timeout-sec <n>] [options]",
      "  hargent signoff <taskId> --clause <clauseId> [--by <name>] [--state-dir <dir>] [--json]",
      "  hargent checkpoint export <taskId> --out <bundleDir> [--state-dir <dir>] [--json]",
      "  hargent checkpoint restore --from <bundleDir> --state-dir <newStateDir> [--task-id <id>] [--policy fixed|adaptive] [--json]",
      "  hargent export-fault-fixture --task <taskId> [--out <file.json>] [--state-dir <dir>] [--json]",
      "  hargent status <taskId> [--state-dir <dir>] [--json]",
      "  hargent diff <taskId> [--stat] [--state-dir <dir>] [--json]",
      "  hargent list [--state-dir <dir>] [--json]",
      "  hargent recover <taskId> (--accept-current | --rollback-pre-intent) [--state-dir <dir>] [--json]",
      "  hargent pause <taskId> [--state-dir <dir>] [--json]",
      "  hargent abort <taskId> [--state-dir <dir>] [--json]",
      "  hargent export-patch <taskId> --out <file.patch> [--allow-unready] [--state-dir <dir>] [--json]",
      "  hargent export-log <taskId> [--out <file.json>] [--state-dir <dir>]",
      "  hargent chat --repo <path> --image <docker-image> [options]",
      "  hargent chat --task-id <taskId> [options]",
      "",
      "Key Options:",
      "  --state-dir <dir>          Task state root (default: ~/.hargent-cli or $HARGENT_STATE_DIR)",
      "  --image <docker-image>     Local Docker image for --network=none execution (or $HARGENT_DOCKER_IMAGE)",
      "  --workdir <path>           Container working directory (default: /workspace)",
      "  --policy fixed|adaptive    Decision policy (default fixed). Both enforce isolation and authorization",
      "  --read-only                Disallow persistent writes on this turn",
      "  --allow-write <glob>       Task-wide allow scope at creation (default **)",
      "  --deny-write <glob>        Additional task-wide deny scope at creation",
      "  --allow-protected-write <path>  Confirm one exact protected file at task creation (never .git or secrets)",
      "  --from-head                When source repo has uncommitted edits, isolate clean HEAD without touching repo",
      "  --snapshot-dirty           Copy non-sensitive dirty working tree into isolated sandbox (leaves source untouched)",
      "  --copy-deps                Copy source repo node_modules into isolated working copy for offline tests",
      "  --accept-external-changes  Explicitly adopt external edits detected in controlled workspace",
      "  --manifest <file.json>     Bind host-controlled acceptance targets at start",
      "  --verify <cmd>             Run verification command in isolated snapshot sandbox after turn finishes",
      "  --verify-timeout-sec <n>   Timeout seconds for --verify command",
      "  --max-turns <n>            Max agent tool-loop turns before clean resumable pause (default: 200)",
      "  --max-cost-usd <n>         Positive task cost ceiling in USD. Later turns may tighten it",
      "  --max-output-tokens <n>    Positive per-request output ceiling. Later turns may tighten it",
      "  --max-requests <n>         Task inference cap (default 250). Later flags can further limit one turn",
      "  --timeout-sec <n>          Task wall cap (default 1800s), tighter turn cap, or standalone verify timeout",
      "  --memory-mb <n>            Container memory limit in MB (default: 2048)",
      "  --cpus <n>                 Container CPU limit (default: 2)",
      "  --model <id>               Model ID (default: deepseek-flash; reasoning effort locked to max)",
      "  --upstream-url <url>       Inference API base URL (default: https://api.deepseek.com)",
      "  --allow-local-upstream     Allow http://127.0.0.1 loopback gateway for offline tests",
      "  --allow-unready            Allow exporting a draft patch when reviewReadiness != ready_for_review",
      "  --json                     Emit machine-readable JSON output",
      "",
      "Exit Codes:",
      "  0   Completed cleanly (and --verify passed if requested)",
      "  1   Runtime/config/inference error, protocol violation, or verification failed/timeout/no_tests",
      "  2   Guardrail refusal (dirty repo, workspace diverged, not ready for review, aborted/busy task)",
      "  3   Resumable local execution limit pause (max_turns, request_limit, or wall timeout)",
      "  4   Task terminated concurrently by abort",
      "  130 Interrupted by SIGINT / Ctrl+C (turn paused or verification interrupted cleanly)",
      "  143 Verification interrupted by SIGTERM (container and snapshot cleaned up)",
      "",
      "Environment Variables:",
      "  HARGENT_API_KEY / DEEPSEEK_API_KEY   Inference API key (host-only; never passed to containers; .env not auto-read)",
      "  HARGENT_DOCKER_IMAGE                 Default local Docker image",
      "  HARGENT_STATE_DIR                    Default task state directory",
    ].join("\n") + "\n",
  );
}

function formatTaskSummary(task: TaskRecord, assessment: DeliveryAssessment): string {
  const ev = assessment.verificationEvidence;
  const lines: string[] = [];
  lines.push(`Task ID:          ${task.taskId}`);
  lines.push(`Title:            ${task.title}`);
  lines.push(`Lifecycle Status: ${task.status}`);
  lines.push(`Execution State:  ${assessment.executionState}`);
  lines.push(
    `Verification:     ${assessment.verificationState} (verifiedByTests=${assessment.verifiedByTests}, appliesToCurrent=${ev.appliesToCurrentState}, needsReverify=${ev.needsReverification})`,
  );
  lines.push(`Review Readiness: ${assessment.reviewReadiness}`);
  lines.push(`Model / Mode:     ${task.model} (effort=${task.requiredEffort}, upstream=${task.upstreamMode})`);
  lines.push(`Source Repo:      ${task.source.repoPath} (base=${task.source.baseCommit.slice(0, 10)}, init=${task.source.initMode})`);
  lines.push(`Workspace Digest: ${assessment.currentWorkspaceDigest.slice(0, 12)}${assessment.workspaceDiverged ? " [DIVERGED]" : ""}`);
  lines.push(`Reqs Digest:      ${assessment.currentRequirementsDigest.slice(0, 12)}`);
  lines.push(`Turns Completed:  ${task.turns.length}`);
  lines.push(`Changed Files:    ${assessment.changedFiles.length > 0 ? assessment.changedFiles.join(", ") : "(none)"}`);

  if (assessment.activeRequirements.length > 0) {
    lines.push("Active Requirements:");
    for (const r of assessment.activeRequirements) {
      lines.push(`  - [${r.id} | turn ${r.turn} | ${r.kind}] ${redactSecrets(r.text)}`);
    }
  }
  const supersededReqs = task.requirements.filter((r) => r.status === "superseded");
  if (supersededReqs.length > 0) {
    lines.push(`Superseded Reqs:  ${supersededReqs.length} (historical, no longer active)`);
    for (const r of supersededReqs) {
      lines.push(`  - [${r.id} | turn ${r.turn} | ${r.kind} | superseded] ${redactSecrets(r.text)}`);
    }
  }

  if (assessment.repoConventions && assessment.repoConventions.discoverableFiles.length > 0) {
    const rc = assessment.repoConventions;
    lines.push(
      `Repo Conventions: discoverable=[${rc.discoverableFiles.join(", ")}] inspected=[${rc.inspectedFiles.join(", ") || "none"}] (not auto-loaded)`,
    );
  }

  if (ev.latestRecord) {
    const r = ev.latestRecord;
    const interruptInfo = r.interrupted ? ` interrupted=${r.interruptedSignal ?? "ABORT"}` : "";
    const testsPart =
      r.passedTests !== null || r.failedTests !== null
        ? ` tests=${r.passedTests ?? 0} passed/${r.failedTests ?? 0} failed`
        : "";
    lines.push(
      `Latest Verify:    ${r.id} recorded=${r.recordedOutcome} kind=${r.verificationKind} exit=${r.exitCode}${testsPart} timedOut=${r.timedOut}${interruptInfo} zeroTests=${r.zeroTestsDetected} appliesToCurrent=${ev.appliesToCurrentState} (${ev.applicability}) ws=${r.workspaceDigest.slice(0, 12)} req=${r.requirementsDigest?.slice(0, 12) ?? "missing"} cmd="${r.command}"`,
    );
  } else {
    lines.push(`Latest Verify:    (none recorded)`);
  }

  if (ev.latestPriorPassRecord) {
    const p = ev.latestPriorPassRecord;
    lines.push(
      `Prior Passing:    ${p.id} recorded=${p.recordedOutcome} kind=${p.verificationKind} appliesToCurrent=false (superseded/historical) ws=${p.workspaceDigest.slice(0, 12)} req=${p.requirementsDigest?.slice(0, 12) ?? "missing"} cmd="${p.command}"`,
    );
  }

  if (ev.needsReverification) {
    lines.push(`Verify Status:    ${ev.applicabilitySummary}`);
    if (ev.reproducibleCommand) {
      lines.push(
        `Re-verify Hint:   hargent verify ${task.taskId} --cmd ${JSON.stringify(ev.reproducibleCommand)} (not auto-executed)`,
      );
    } else {
      lines.push(
        `Re-verify Hint:   run a test-suite command with: hargent verify ${task.taskId} --cmd "<test-suite-command>" (no reusable test-suite command recorded; not auto-executed)`,
      );
    }
  }

  if (ev.coverageBoundaryNote) {
    lines.push(`Coverage Caveat:  ${ev.coverageBoundaryNote}`);
  }

  if (assessment.reasons.length > 0) {
    lines.push("Assessment Reasons:");
    for (const reason of assessment.reasons) {
      lines.push(`  - ${reason}`);
    }
  }

  if (assessment.uncoveredItems.length > 0) {
    lines.push("Uncovered Items:");
    for (const item of assessment.uncoveredItems) {
      lines.push(`  - ${item}`);
    }
  }

  if (assessment.limitations.length > 0) {
    lines.push("Limitations:");
    for (const lim of assessment.limitations) {
      lines.push(`  - ${lim}`);
    }
  }

  if (assessment.sourceDrift?.warning) {
    lines.push(`Source Drift:     ${assessment.sourceDrift.warning}`);
  }

  const lastTurn = task.turns[task.turns.length - 1];
  if (lastTurn?.errorMessage) {
    const cat = lastTurn.errorCategory ? `[${lastTurn.errorCategory}] ` : "";
    lines.push(`Latest Error:     ${cat}${redactSecrets(lastTurn.errorMessage)}`);
  }
  if (lastTurn?.assistantSummary) {
    const summaryLabel = ev.appliesToCurrentState
      ? "Latest Assistant Summary (model self-report — see Verification above for recorded check evidence):"
      : "Latest Assistant Summary (model self-report — UNVERIFIED on current state; not proof of passing tests):";
    lines.push(summaryLabel);
    lines.push(`  ${redactSecrets(lastTurn.assistantSummary).replace(/\n/g, "\n  ")}`);
  }

  return lines.join("\n");
}

export function exitCodeForVerificationOutcome(
  outcome: string | undefined,
  interruptedSignal?: VerificationInterruptSignal,
): number {
  if (outcome === "passed") return 0;
  if (outcome === "interrupted") {
    return interruptedSignal === "SIGTERM" ? 143 : 130;
  }
  return 1;
}

/**
 * Unified, distinguishable exit code policy shared by start, continue, review, resume, and verify:
 * - 0:   clean completion (and verification passed if --verify was requested)
 * - 1:   inference/upstream/protocol/runtime failure, or verification failed/timeout/no_tests
 * - 3:   local execution limit or human escalation pause
 * - 4:   aborted concurrently
 * - 130: interrupted by SIGINT / Ctrl+C (turn paused or verification interrupted cleanly)
 * - 143: verification interrupted by SIGTERM (container and snapshot cleaned up)
 */
export function exitCodeForActionResult(res: TaskActionResult, verifyRequested: boolean): number {
  if (res.task.status === "awaiting_recovery_decision" && !res.verification) return 2;
  const lastTurn = res.task.turns[res.task.turns.length - 1];
  if (res.task.status === "aborted" || lastTurn?.stopReason === "aborted") {
    return 4;
  }
  if (res.task.pauseReason === "paused_timeout") return 3;
  if (lastTurn) {
    if (lastTurn.stopReason === "paused_signal") return 130;
    if (
      lastTurn.stopReason === "paused_max_turns" ||
      lastTurn.stopReason === "paused_escalation" ||
      lastTurn.stopReason === "paused_budget_limit" ||
      lastTurn.stopReason === "paused_request_limit" ||
      lastTurn.stopReason === "paused_timeout"
    ) {
      return 3;
    }
    if (lastTurn.stopReason === "protocol_violation" || lastTurn.stopReason === "error") {
      return 1;
    }
  }
  if (verifyRequested) {
    return exitCodeForVerificationOutcome(res.verification?.outcome, res.verification?.interruptedSignal);
  }
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const { command, positionals, flags, policy } = parsed;
  const asJson = getBoolFlag(flags, "json");

  if (command === "help" || command === "--help" || command === "-h" || getBoolFlag(flags, "help")) {
    printHelp();
    return 0;
  }

  const stateDir = getStringFlag(flags, "state-dir");
  try {
    const allow = getStringFlag(flags, "allow-write");
    const deny = getStringFlag(flags, "deny-write");
    const confirmed = getStringFlag(flags, "allow-protected-write");
    const creatingTask = command === "start" ||
      ((command === "chat" || command === "repl") && !flags["task-id"] && !positionals.length);
    if ([allow, deny, confirmed].some(value => value !== undefined) && !creatingTask)
      throw new Error("Write policy must be set at task creation.");
    const writePolicy = { allowGlobs: [allow ?? "**"], denyGlobs: deny ? [deny] : [], confirmedPaths: confirmed ? [confirmed] : [] };
    const manifest = getStringFlag(flags, "manifest");
    if (manifest !== undefined && command !== "start") throw new Error("Use --manifest at start only.");
    if (command === "checkpoint") {
      const [op, id] = positionals;
      const from = getStringFlag(flags, "from"), out = getStringFlag(flags, "out");
      const allowed = ["state-dir", "json", ...(op === "restore" ? ["from", "task-id", "policy"] : ["out"])];
      if (Object.keys(flags).some(key => !allowed.includes(key))) throw new Error("Invalid checkpoint option.");
      let result;
      if (op === "restore" && from && stateDir && positionals.length === 1)
        result = HargentTaskService.restoreCheckpoint(from, stateDir, getStringFlag(flags, "task-id"), policy);
      else if (op === "export" && id && out && positionals.length === 2)
        result = new HargentTaskService(stateDir).exportCheckpoint(id, out);
      else throw new Error("Expected checkpoint export <taskId> --out <dir> or restore --from <dir> --state-dir <dir>.");
      process.stdout.write((asJson ? JSON.stringify(result, null, 2) : `Checkpoint ${op}: ${result.taskId}`) + "\n");
      return 0;
    }
    const service = new HargentTaskService(stateDir);
    if (command === "start") {
      const repoPath = getStringFlag(flags, "repo");
      const taskPrompt = getStringFlag(flags, "task");
      if (!repoPath || !taskPrompt) {
        throw new Error("Usage: hargent start --repo <path> --task <prompt> --image <docker-image>");
      }
      const verifyCmd = getStringFlag(flags, "verify");
      let trustedManifest;
      if (manifest !== undefined) {
        const file = fs.realpathSync(manifest);
        if (isSensitiveRelativePath(file) || !fs.statSync(file).isFile()) throw new Error("Invalid manifest file.");
        let parsed: unknown;
        try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
        catch { throw new Error("Expected JSON in trusted manifest."); }
        trustedManifest = validateTrustedManifest(parsed);
      }
      const res = await service.startTask({
        trustedManifest,
        repoPath,
        taskPrompt,
        dockerImage: getStringFlag(flags, "image") ?? "",
        writePolicy,
        containerWorkdir: getStringFlag(flags, "workdir"),
        fromHead: getBoolFlag(flags, "from-head"),
        snapshotDirty: getBoolFlag(flags, "snapshot-dirty"),
        copyDeps: getBoolFlag(flags, "copy-deps"),
        verifyCmd,
        verifyTimeoutSec: getNumberFlag(flags, "verify-timeout-sec"),
        maxAgentTurns: getNumberFlag(flags, "max-turns"),
        maxRequests: getNumberFlag(flags, "max-requests"),
        maxCostUsd: getNumberFlag(flags, "max-cost-usd"),
        maxOutputTokens: getNumberFlag(flags, "max-output-tokens"),
        wallTimeoutSec: getNumberFlag(flags, "timeout-sec"),
        memoryMb: getNumberFlag(flags, "memory-mb"),
        cpus: getNumberFlag(flags, "cpus"),
        policy, readOnlyTurn: getBoolFlag(flags, "read-only"),
        model: getStringFlag(flags, "model"),
        requiredEffort: getStringFlag(flags, "effort"),
        upstreamUrl: getStringFlag(flags, "upstream-url"),
        allowLocalUpstream: flags["allow-local-upstream"] === true ? true : undefined,
      });

      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      return exitCodeForActionResult(res, Boolean(verifyCmd && verifyCmd.trim()));
    }

    if (command === "continue" || command === "followup" || command === "review" || command === "resume") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) {
        throw new Error(`Usage: hargent ${command} <taskId> [options]`);
      }
      const kind = command === "review" ? "review" : command === "resume" ? "resume" : "followup";
      const message = getStringFlag(flags, "feedback") ?? getStringFlag(flags, "message") ?? "";
      const verifyCmd = getStringFlag(flags, "verify");
      const res = await service.continueTask({
        taskId,
        kind,
        message,
        acceptExternalChanges: getBoolFlag(flags, "accept-external-changes") || getBoolFlag(flags, "adopt-external-changes"),
        verifyCmd,
        verifyTimeoutSec: getNumberFlag(flags, "verify-timeout-sec"),
        maxAgentTurns: getNumberFlag(flags, "max-turns"),
        maxRequests: getNumberFlag(flags, "max-requests"),
        maxCostUsd: getNumberFlag(flags, "max-cost-usd"),
        maxOutputTokens: getNumberFlag(flags, "max-output-tokens"),
        wallTimeoutSec: getNumberFlag(flags, "timeout-sec"),
        memoryMb: getNumberFlag(flags, "memory-mb"),
        cpus: getNumberFlag(flags, "cpus"),
        policy, readOnlyTurn: getBoolFlag(flags, "read-only"),
        model: getStringFlag(flags, "model"),
        requiredEffort: getStringFlag(flags, "effort"),
        upstreamUrl: getStringFlag(flags, "upstream-url"),
        allowLocalUpstream: flags["allow-local-upstream"] === true ? true : undefined,
      });

      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      return exitCodeForActionResult(res, Boolean(verifyCmd && verifyCmd.trim()));
    }

    if (command === "signoff") {
      const taskId = positionals[0];
      const clause = getStringFlag(flags, "clause");
      if (!taskId || !clause) throw new Error("Usage: hargent signoff <taskId> --clause <clauseId> [--by <name>]");
      const res = service.signoff(taskId, clause, getStringFlag(flags, "by"));
      process.stdout.write((asJson ? JSON.stringify(res, null, 2) : formatTaskSummary(res.task, res.assessment)) + "\n");
      return 0;
    }

    if (command === "export-fault-fixture") {
      const taskId = getStringFlag(flags, "task");
      if (!taskId) throw new Error("Usage: hargent export-fault-fixture --task <taskId> [--out <file.json>]");
      const fixture = service.exportFaultFixture(taskId, getStringFlag(flags, "out"));
      process.stdout.write(JSON.stringify(fixture, null, 2) + "\n");
      return 0;
    }

    if (command === "verify") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      const cmd = getStringFlag(flags, "cmd") ?? getStringFlag(flags, "verify");
      const targetId = getStringFlag(flags, "target");
      if (!taskId || (!cmd && !targetId)) {
        throw new Error("Usage: hargent verify <taskId> [--target <targetId>] [--cmd <test-command>]");
      }
      const res = await service.verifyTask({
        taskId,
        targetId,
        command: cmd,
        timeoutSec: getNumberFlag(flags, "timeout-sec") ?? getNumberFlag(flags, "verify-timeout-sec"),
        acceptExternalChanges: getBoolFlag(flags, "accept-external-changes") || getBoolFlag(flags, "adopt-external-changes"),
        memoryMb: getNumberFlag(flags, "memory-mb"),
        cpus: getNumberFlag(flags, "cpus"),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      if (res.task.status === "aborted") return 4;
      if (res.task.pauseReason === "paused_timeout") return 3;
      return exitCodeForVerificationOutcome(res.verification?.outcome, res.verification?.interruptedSignal);
    }

    if (command === "list") {
      const items = service.listTasks();
      if (asJson) {
        process.stdout.write(
          `${JSON.stringify(
            items.map(({ task, assessment }) => ({
              taskId: task.taskId,
              title: task.title,
              status: task.status,
              executionState: assessment.executionState,
              verificationState: assessment.verificationState,
              verifiedByTests: assessment.verifiedByTests,
              reviewReadiness: assessment.reviewReadiness,
              turns: task.turns.length,
              changedFiles: assessment.changedFiles.length,
              repo: task.source.repoPath,
              updatedAt: task.updatedAt,
            })),
            null,
            2,
          )}\n`,
        );
      } else if (items.length === 0) {
        process.stdout.write(`No tasks found in ${service.getStateDir()}.\n`);
      } else {
        for (const { task, assessment } of items) {
          process.stdout.write(
            `${task.taskId}  status=${task.status}  exec=${assessment.executionState}  verify=${assessment.verificationState}  readiness=${assessment.reviewReadiness}  turns=${task.turns.length}  files=${assessment.changedFiles.length}  title="${task.title}"\n`,
          );
        }
      }
      return 0;
    }

    if (command === "status") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) throw new Error("Usage: hargent status <taskId>");
      const res = service.getStatus(taskId);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      return 0;
    }

    if (command === "diff") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) throw new Error("Usage: hargent diff <taskId> [--stat]");
      const res = service.getDiff(taskId);
      const statOnly = getBoolFlag(flags, "stat");
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${statOnly ? res.stat || "(no changes)" : res.patch || "(no diff)"}\n`);
      }
      return 0;
    }

    if (command === "recover") {
      const taskId = positionals[0];
      if (!taskId || positionals.length !== 1 ||
          Number(flags["accept-current"] === true) + Number(flags["rollback-pre-intent"] === true) !== 1 ||
          ("accept-current" in flags && "rollback-pre-intent" in flags))
        throw new WorkspaceGuardError("RECOVERY_USAGE", "Usage: hargent recover <taskId> (--accept-current | --rollback-pre-intent)");
      const result = service.recoverTask(taskId, flags["accept-current"] ? "accept_current" : "rollback_pre_intent");
      process.stdout.write(asJson ? JSON.stringify(result, null, 2) + "\n" :
        `${result.alreadyResolved ? "Already resolved" : "Recovery recorded"}.\n${formatTaskSummary(result.task, result.assessment)}\n`);
      return 0;
    }

    if (command === "pause") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) throw new Error("Usage: hargent pause <taskId>");
      const res = service.pauseTask(taskId);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      return 0;
    }

    if (command === "abort") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) throw new Error("Usage: hargent abort <taskId>");
      const res = service.abortTask(taskId);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatTaskSummary(res.task, res.assessment)}\n`);
      }
      return 0;
    }

    if (command === "export-patch") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      const outPath = getStringFlag(flags, "out");
      if (!taskId || !outPath) {
        throw new Error("Usage: hargent export-patch <taskId> --out <file.patch> [--allow-unready]");
      }
      const res = service.exportPatch(taskId, {
        outPath,
        allowUnready: getBoolFlag(flags, "allow-unready"),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Exported patch: ${res.outPath} (${res.bytes} bytes, ${res.changedFiles.length} file(s), deliveryStatus=${res.deliveryStatus}, reviewReadiness=${res.assessment.reviewReadiness})\n`,
        );
      }
      return 0;
    }

    if (command === "export-log") {
      const taskId = positionals[0] ?? getStringFlag(flags, "task-id");
      if (!taskId) throw new Error("Usage: hargent export-log <taskId> [--out <file.json>]");
      const res = service.exportSanitizedLog(taskId, getStringFlag(flags, "out"));
      if (res.outPath) {
        process.stdout.write(`Exported sanitized task log: ${res.outPath}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(res.log, null, 2)}\n`);
      }
      return 0;
    }

    if (command === "chat" || command === "repl") {
      await runInteractiveRepl({
        stateDir,
        taskId: positionals[0] ?? getStringFlag(flags, "task-id"),
        repoPath: getStringFlag(flags, "repo"),
        dockerImage: getStringFlag(flags, "image"),
        writePolicy,
        containerWorkdir: getStringFlag(flags, "workdir"),
        fromHead: getBoolFlag(flags, "from-head"),
        snapshotDirty: getBoolFlag(flags, "snapshot-dirty"),
        copyDeps: getBoolFlag(flags, "copy-deps"),
        policy, readOnlyTurn: getBoolFlag(flags, "read-only"),
        model: getStringFlag(flags, "model"),
        requiredEffort: getStringFlag(flags, "effort"),
        upstreamUrl: getStringFlag(flags, "upstream-url"),
        allowLocalUpstream: flags["allow-local-upstream"] === true ? true : undefined,
        maxRequests: getNumberFlag(flags, "max-requests"),
        maxCostUsd: getNumberFlag(flags, "max-cost-usd"),
        maxOutputTokens: getNumberFlag(flags, "max-output-tokens"),
        maxAgentTurns: getNumberFlag(flags, "max-turns"),
        wallTimeoutSec: getNumberFlag(flags, "timeout-sec"),
        verifyTimeoutSec: getNumberFlag(flags, "verify-timeout-sec"),
        memoryMb: getNumberFlag(flags, "memory-mb"),
        cpus: getNumberFlag(flags, "cpus"),
      });
      return 0;
    }

    throw new Error(`Unknown command "${command}". Run "hargent --help" for usage.`);
  } catch (err) {
    const code = err instanceof WorkspaceGuardError ? 2 : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      process.stderr.write(
        `${JSON.stringify({
          error: {
            code: err instanceof WorkspaceGuardError ? err.code : "CLI_ERROR",
            message,
          },
        })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return code;
  }
}
