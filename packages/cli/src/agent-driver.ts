import { ToolIngress, rawVerdict } from "./tool-output-gate.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createBashToolDefinition,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  DeliveryControlPlane,
  buildStableSystemPrompt,
  isControlPlaneEnvEnabled,
  observeToolAction,
  redactSecrets,
  truncateMiddle,
  truncateSanitized,
  type TurnErrorCategory,
  type TurnStopReason,
} from "../../core/src/index.js";
import { actionDiagnostics, isWriteTool, type DurableActions } from "./durable-actions.js";
import { bashInvocation, type BashInvocation, type RunningSandbox } from "./docker-sandbox.js";
import type { CliRestrictedGateway } from "./restricted-gateway.js";
import { computeCodeTreeDigest } from "./workspace-manager.js";
import { TurnDecisions, type TurnDecisionOptions } from "./turn-decisions.js";
import { loadRepoPolicySources } from "./workspace-snapshot.js";

export interface RunAgentTurnOptions {
  actions: DurableActions;
  decisions: TurnDecisionOptions;
  sandbox: RunningSandbox;
  gateway: CliRestrictedGateway;
  piSessionFile: string;
  modelId: string;
  promptText: string;
  /** Raw current-turn user prompt (isolated from cumulative historical requirements for mode & commit auth). */
  currentTurnPromptText?: string;
  maxAgentTurns?: number;
  wallTimeoutSec?: number;
  enableExplorationGovernor?: boolean;
  readOnlyTurn?: boolean;
  workspacePath?: string;
  workspaceBaseCommit?: string;
  abortSignal?: AbortSignal;
  extraSecrets?: readonly string[];
  onEvent?: (type: string, details: Record<string, unknown>) => void;
}

export interface RunAgentTurnResult {
  stopReason: TurnStopReason;
  errorCategory?: TurnErrorCategory;
  agentTurns: number;
  toolCalls: number;
  toolErrors: number;
  assistantSummary: string;
  protocolViolations: number;
  durationMs: number;
  errorMessage?: string;
}

export const ASSISTANT_SUMMARY_MAX_CHARS = 8_000;

export interface ResolveAgentTurnOutcomeInput {
  newViolations: number;
  lastViolationReason?: string;
  localStopReason: TurnStopReason | null;
  localRequestCapHit: boolean;
  gatewayRequestCount: number;
  thrownErrorMessage?: string;
  lastAssistantStopReason?: string;
  lastAssistantErrorMessage?: string;
  finalAssistantText: string;
  upstreamFailure?: { category: TurnErrorCategory; message: string } | null;
  extraSecrets?: readonly string[];
}

export interface ResolvedAgentTurnOutcome {
  stopReason: TurnStopReason;
  errorCategory?: TurnErrorCategory;
  errorMessage?: string;
  assistantSummary: string;
}

/**
 * Pure turn outcome classifier for `runPiAgentTurn`.
 * Preserves up to `ASSISTANT_SUMMARY_MAX_CHARS` (8,000 chars) so real multi-section
 * engineering handovers are not middle-truncated, and refuses to report `stopReason="completed"`
 * when the model hit the `max_tokens` output cap (`lastAssistantStopReason === "length"`).
 */
export function resolveAgentTurnOutcome(
  input: ResolveAgentTurnOutcomeInput,
): ResolvedAgentTurnOutcome {
  const extraSecrets = input.extraSecrets ?? [];
  let stopReason: TurnStopReason = "completed";
  let errorCategory: TurnErrorCategory | undefined;
  let errorMessage: string | undefined;

  if (input.upstreamFailure?.category === "upstream_budget_exceeded") {
    stopReason = "error";
    errorCategory = input.upstreamFailure.category;
    errorMessage = truncateSanitized(input.upstreamFailure.message, 600, extraSecrets);
  } else if (input.newViolations > 0) {
    stopReason = "protocol_violation";
    errorCategory = "protocol_violation";
    errorMessage = truncateSanitized(
      `Restricted gateway rejected wire request: ${input.lastViolationReason ?? "protocol_violation"}`,
      600,
      extraSecrets,
    );
  } else if (input.localStopReason !== null) {
    stopReason = input.localStopReason;
    if (input.localStopReason === "paused_budget_limit") {
      errorCategory = "local_budget_limit";
      errorMessage = "Paused before exceeding the local cost ceiling.";
    } else if (input.localStopReason === "paused_request_limit") {
      errorCategory = "local_request_limit";
      errorMessage = `Paused after reaching local request cap (${input.gatewayRequestCount} requests).`;
    }
  } else if (input.localRequestCapHit) {
    stopReason = "paused_request_limit";
    errorCategory = "local_request_limit";
    errorMessage = `Paused after reaching local request cap (${input.gatewayRequestCount} requests).`;
  } else if (input.thrownErrorMessage) {
    stopReason = "error";
    errorCategory = input.upstreamFailure?.category ?? "runtime_error";
    errorMessage = input.upstreamFailure?.message ?? input.thrownErrorMessage;
  } else if (input.lastAssistantStopReason === "error") {
    stopReason = "error";
    errorCategory = input.upstreamFailure?.category ?? "model_error";
    errorMessage =
      input.upstreamFailure?.message ??
      input.lastAssistantErrorMessage ??
      "Inference ended with model error.";
  } else if (input.lastAssistantStopReason === "aborted") {
    stopReason = "error";
    errorCategory = input.upstreamFailure?.category ?? "model_aborted";
    errorMessage =
      input.upstreamFailure?.message ??
      input.lastAssistantErrorMessage ??
      "Inference aborted unexpectedly.";
  } else if (input.lastAssistantStopReason === "length") {
    stopReason = "error";
    errorCategory = "model_error";
    errorMessage =
      input.finalAssistantText.trim().length === 0
        ? 'Inference hit max_tokens output limit (stopReason="length") before emitting any visible assistant text.'
        : 'Inference terminated early at max_tokens output limit (stopReason="length").';
  } else if (input.upstreamFailure) {
    // Gateway only clears lastUpstreamFailure after a subsequent 2xx response streams completely.
    // Any remaining upstreamFailure here is unrecovered and must never be masked by an earlier tool round or silent EOF.
    stopReason = "error";
    errorCategory = input.upstreamFailure.category;
    errorMessage = input.upstreamFailure.message;
  }

  return {
    stopReason,
    ...(errorCategory ? { errorCategory } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    assistantSummary: truncateSanitized(
      input.finalAssistantText,
      ASSISTANT_SUMMARY_MAX_CHARS,
      extraSecrets,
    ),
  };
}

function normalizeNativeToolCallId(
  rawCallId: unknown,
  extraSecrets: readonly string[],
): string | undefined {
  if (typeof rawCallId !== "string") return undefined;
  const trimmed = rawCallId.trim();
  if (!trimmed) return undefined;
  const sanitized = truncateSanitized(trimmed, 600, extraSecrets);
  return sanitized.length > 0 ? sanitized : undefined;
}

function extractThrownToolErrorInfo(err: unknown): { exitCode: number | null; outputText: string } {
  const errRec = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const outputText = err instanceof Error ? err.message : String(err ?? "");
  let exitCode: number | null = null;
  if (typeof errRec.exitCode === "number") exitCode = errRec.exitCode;
  else if (typeof errRec.code === "number") exitCode = errRec.code;
  else if (typeof errRec.status === "number") exitCode = errRec.status;
  else {
    const m = outputText.match(/Command exited with code\s+(-?\d+)\b/i);
    if (m?.[1]) exitCode = Number.parseInt(m[1], 10);
  }
  return { exitCode, outputText };
}

type CliTool = ToolDefinition<any, any, any>;
type ToolResult = Awaited<ReturnType<CliTool["execute"]>>;

function toolExitCode(result: ToolResult): number | undefined {
  const code = (result.structuredContent as { exit_code?: unknown } | undefined)?.exit_code ?? result.details?.exitCode;
  return typeof code === "number" ? code : undefined;
}

/** Keep tracing outside optional control-plane hooks. Pi discards details on uncaught errors. */
export function withBashTrace(tool: CliTool, workspacePath?: string, secrets: readonly string[] = [], capture?: (raw: Buffer) => void): CliTool {
  if (tool.name !== "bash") return tool;
  return {
    ...tool,
    async execute(...args) {
      const invocation: BashInvocation = { extraSecrets: secrets, chunks: [], passthrough: !capture };
      let result: ToolResult;
      let thrown: ReturnType<typeof extractThrownToolErrorInfo> | undefined;
      try {
        result = await bashInvocation.run(invocation, () => tool.execute(...args));
      } catch (error) {
        thrown = extractThrownToolErrorInfo(error);
        result = { content: [{ type: "text", text: thrown.outputText }], isError: true, details: {} };
      }
      if (result.details?.governorHardStop) return result;
      const receipt = invocation.receipt;
      if (receipt && capture && invocation.chunks) {
        const raw = Buffer.concat(invocation.chunks);
        capture(raw);
        result.content = [{ type: "text", text: redactSecrets(raw.toString(), secrets) }];
      }
      const digest = workspacePath ? { workspace_digest: computeCodeTreeDigest(workspacePath) } : {};
      // A teardown exception is independent of the command's actual exit status, even zero.
      if (receipt?.cleanupError) return { ...result, isError: true,
        details: { ...receipt, ...digest, errorCode: "CLEANUP_FAILED", errorMessage: receipt.cleanupError } };
      const timedOut = !!(receipt?.timedOut || result.details?.timedOut ||
        (thrown && /(?:^timeout:|Command timed out after )/.test(thrown.outputText)));
      const aborted = !!(args[2]?.aborted || receipt?.aborted || result.details?.aborted ||
        (thrown && /(?:^aborted|Command aborted)$/.test(thrown.outputText)));
      const reported = receipt?.exitCode ?? toolExitCode(result) ?? thrown?.exitCode;
      // A Pi/transport failure can occur after the shell exited successfully. Never report
      // that tool failure as success. Mark the fallback status explicitly for diagnostics.
      const inferred = result.isError && !reported && !timedOut && !aborted;
      const exitCode = aborted ? 130 : timedOut ? 124 : inferred ? 1 : reported ?? 0;
      const isError = !!result.isError || exitCode !== 0;
      const details = { ...result.details, ...receipt, exitCode, ...digest };
      if (!capture && receipt && invocation.chunks && !aborted) {
        const command = (args[1] as { command: string }).command;
        if (observeToolAction("bash", command).categories.length) {
          const check = rawVerdict(command, Buffer.concat(invocation.chunks), exitCode,
            receipt.containerStopConfirmed && receipt.snapshotCleaned && !inferred && !timedOut, timedOut, secrets);
          details.verificationPassed = check.passed;
        }
      }
      if (!isError) return { ...result, details };
      const errorCode = aborted ? "BASH_ABORTED" : timedOut ? "BASH_TIMEOUT" :
        receipt && !receipt.containerStopConfirmed ? "BASH_UNCONFIRMED" : thrown ? "BASH_EXEC_ERROR" : "BASH_NONZERO";
      const content = result.content.map(c => c.type === "text" ? { ...c, text: redactSecrets(c.text, secrets) } : c);
      const output = content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
      const errorMessage = truncateSanitized(output || errorCode, 600, secrets);
      const structured = result.structuredContent as { output?: string } | undefined;
      return { ...result, isError, content,
        ...(structured?.output && { structuredContent: { ...structured, output: redactSecrets(structured.output, secrets) } }),
        details: { ...details, timedOut, aborted, errorCode, errorMessage, ...(inferred && { exitCodeInferred: true }) } };
    },
  };
}

/**
 * Wraps Pi SDK tool definitions with `DeliveryControlPlane` pre/post hooks, ensuring even
 * thrown non-zero bash executions always notify `controlPlane.afterTool(...)` before rethrowing.
 */
export function wrapToolsWithControlPlane(
  rawTools: readonly CliTool[],
  controlPlane: DeliveryControlPlane,
): CliTool[] {
  return rawTools.map((tool) => {
    const originalExecute = tool.execute.bind(tool);
    return {
      ...tool,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const pObj = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
        const bashCmd = tool.name === "bash" && typeof pObj.command === "string" ? pObj.command : undefined;
        const filePath = typeof pObj.path === "string" ? pObj.path : undefined;

        const pre = controlPlane.beforeTool(tool.name, bashCmd);
        if (pre.action === "hard_stop") {
          return { content: [{ type: "text", text: pre.refusalText }], details: { governorHardStop: true } } as any;
        }

        let rawResult: ToolResult;
        try {
          rawResult = await originalExecute(toolCallId, params, signal, onUpdate, ctx);
        } catch (err) {
          const { exitCode, outputText } = extractThrownToolErrorInfo(err);
          controlPlane.afterTool({
            toolName: tool.name,
            shellCommand: bashCmd,
            filePath,
            isError: true,
            exitCode,
            outputText,
            rawBytes: Buffer.byteLength(outputText, "utf8"),
          });
          throw err;
        }

        // Recovery summaries cannot supply new verification evidence.
        if (rawResult.details?.replayed || rawResult.details?.recoveryRequired) return rawResult;
        const contentBlocks = rawResult.content;
        const outputText = contentBlocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        const exitCode = toolExitCode(rawResult);
        const post = controlPlane.afterTool({
          toolName: tool.name,
          shellCommand: bashCmd,
          filePath,
          isError: Boolean(rawResult.isError),
          exitCode,
          outputText,
          rawBytes: Buffer.byteLength(outputText, "utf8"),
        });
        if (!post.truncateMaxChars && !post.appendNotice) return rawResult;
        const updatedContent = [...contentBlocks];
        let patched = false;
        for (let i = updatedContent.length - 1; i >= 0; i -= 1) {
          const block = updatedContent[i];
          if (block?.type === "text") {
            const base = post.truncateMaxChars ? truncateMiddle(block.text, post.truncateMaxChars) : block.text;
            updatedContent[i] = { ...block, text: post.appendNotice ? base + post.appendNotice : base };
            patched = true;
            break;
          }
        }
        if (!patched && post.appendNotice) updatedContent.push({ type: "text", text: post.appendNotice });
        return { ...rawResult, content: updatedContent, details: { ...rawResult.details, governorNotice: post.appendNotice } };
      },
    };
  });
}

// Pi snapshots hooks when prompt() starts. Preserve its callback (including
// in-place edits and replacement payloads) without touching the transcript prefix.
export function installFinalizationHook(agent: Pick<AgentSession["agent"], "onPayload">, prepare: () => boolean | string) {
  const prior = agent.onPayload;
  agent.onPayload = async (payload, model) => {
    const replacement = await prior?.call(agent, payload, model);
    const binding = prepare();
    if (!binding) return replacement;
    const request = replacement === undefined ? payload : replacement;
    if (model.api !== "openai-completions" || !request || typeof request !== "object" || Array.isArray(request))
      throw new Error("Unsupported finalization payload.");
    return { ...request, tool_choice: "none", ...(typeof binding === "string" && { request_attempt_id: binding }) };
  };
}

/** A post-header disconnect is internally classified as 502 but Pi received
 * HTTP 200. Keep legacy stream recovery unless v0.3 is governing this task. */
export function suppressRetry(failure?: { status?: number; message: string; category?: string; deterministicBudgetRejection?: boolean } | null, dynamic = false) {
  if (failure?.status === 429 && (failure.category === "upstream_budget_exceeded" || failure.deterministicBudgetRejection))
    return true;
  return (failure?.status === 502 && (dynamic || failure.category !== "upstream_stream_error")) ||
    /PENDING_RECONCILIATION|UPSTREAM_ERROR/i.test(failure?.message ?? "");
}

/**
 * Executes one multi-turn Hargent step using the real @earendil-works/pi-coding-agent SDK:
 * - Persists/restores Pi's JSONL SessionManager across processes.
 * - Routes all inference traffic through CliRestrictedGateway (thinking=enabled + effort=max).
 * - Serializes host file operations and isolates shell commands in disposable offline copies.
 * - Propagates unrecovered model/HTTP/gateway errors accurately even when session.prompt() resolves.
 * - Distinguishes local caps (max_turns, request_limit, timeout), signals, protocol violations, and upstream failures.
 */
export async function runPiAgentTurn(options: RunAgentTurnOptions): Promise<RunAgentTurnResult> {
  const { sandbox, gateway, piSessionFile, modelId, promptText } = options;
  const maxAgentTurns = Math.max(1, options.maxAgentTurns ?? 200);
  const wallTimeoutMs = (options.wallTimeoutSec ?? 1800) * 1000;
  const tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-pi-"));
  const startMs = Date.now();
  const extraSecrets = [...(options.extraSecrets ?? []), gateway.getBridgeToken()];

  fs.mkdirSync(path.dirname(piSessionFile), { recursive: true });

  let modelRuntime: ModelRuntime | undefined;
  let agentTurns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let finalAssistantText = "";
  let localStopReason: TurnStopReason | null = null;
  let lastAssistantStopReason: string | undefined;
  let lastAssistantErrorMessage: string | undefined;
  let thrownErrorMessage: string | undefined;
  const violationsBefore = gateway.getProtocolViolations().length;

  try {
    modelRuntime = await ModelRuntime.create({
      authPath: path.join(tmpAgentDir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    await modelRuntime.setRuntimeApiKey("deepseek", gateway.getBridgeToken());

    const baseModel = modelRuntime.getModel("deepseek", modelId);
    if (!baseModel) {
      throw new Error(
        `Config error: model "deepseek/${modelId}" was not found in the installed @earendil-works/pi-coding-agent model catalog.`,
      );
    }

    gateway.setRates({ cacheHitUsd: baseModel.cost.cacheRead, cacheMissUsd: baseModel.cost.input,
      outputUsd: baseModel.cost.output });
    const gatewayModel = {
      ...baseModel,
      baseUrl: gateway.getOpenAIBaseUrl(),
    };

    const settingsManager = SettingsManager.inMemory({
      defaultProvider: "deepseek",
      defaultModel: modelId,
      defaultThinkingLevel: "max",
      retry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 200,
        maxAgentDelayMs: 800,
        provider: {
          maxRetries: 0,
          maxRetryDelayMs: 400,
        },
      },
    });

    // The provider layer cannot inspect ledger state. Retry only at Pi's
    // session layer where the gateway has already recorded the response.
    const retry = settingsManager.getRetrySettings.bind(settingsManager);
    let finalizing = false;
    settingsManager.getRetrySettings = () => finalizing || suppressRetry(gateway.getLastUpstreamFailure(), options.decisions.dynamic)
      ? { ...retry(), enabled: false, maxRetries: 0 } : retry();
    const resourceLoader = new DefaultResourceLoader({
      cwd: tmpAgentDir,
      agentDir: tmpAgentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: buildStableSystemPrompt(sandbox.containerWorkdir),
    });
    await resourceLoader.reload();

    options.actions.prepareSession();
    const sessionManager = SessionManager.open(
      piSessionFile,
      path.dirname(piSessionFile),
      sandbox.containerWorkdir,
    );

    options.actions.alignSession(sessionManager);
    const cpRequestedEnabled = (options.enableExplorationGovernor ?? false) && isControlPlaneEnvEnabled();
    const currentTurnPrompt = options.currentTurnPromptText ?? promptText;
    // P0-2: Never read host workspace policy files when Control Plane is OFF
    const policySources = cpRequestedEnabled
      ? loadRepoPolicySources({
          workspacePath: options.workspacePath,
          containerId: sandbox.containerId,
          promptText: currentTurnPrompt,
        })
      : { promptText: currentTurnPrompt };
    const controlPlane = new DeliveryControlPlane({
      hostName: "hargent-cli",
      hostEnforcement: "enforced",
      policySources,
      wallTimeoutMs,
      maxAgentTurns,
      enabled: cpRequestedEnabled,
      turnMode: options.readOnlyTurn ? "investigation_only" : undefined,
      promptText: currentTurnPrompt,
      maxRepairRounds: 1,
      onEvent: (type, details) => options.onEvent?.(type, details),
    });

    // Mandatory host capabilities and WAL are installed before any optional policy.
    const ingress = options.decisions.policy === "adaptive" && options.decisions.dynamic
      ? new ToolIngress(options.decisions.store, options.decisions.taskId, options.actions, extraSecrets) : undefined;
    const rawTools: CliTool[] = [
      ...(ingress ? [ingress.gate.tool()] : []),
      ...options.actions.writer.tools(),
      createBashToolDefinition(sandbox.containerWorkdir, {
        operations: sandbox.bash,
        exposeSessionEnvironment: false,
      }),
    ];
    const durable = rawTools.map(tool => withBashTrace(tool, options.workspacePath, extraSecrets, ingress?.capture))
      .map(tool => options.actions.wrap(tool, extraSecrets));
    const customTools = wrapToolsWithControlPlane(durable, controlPlane);

    const { session } = await createAgentSession({
      cwd: sandbox.containerWorkdir,
      agentDir: tmpAgentDir,
      modelRuntime,
      model: gatewayModel,
      thinkingLevel: "max",
      noTools: "builtin",
      customTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });

    if (ingress) session.agent.toolExecution = "sequential";
    const requestPause = (reason: TurnStopReason) => {
      if (localStopReason === null) {
        localStopReason = reason;
      }
      gateway.abortInFlightRequests();
      void session.abort();
    };

    // The task service owns the read-only reader. Its cleanup must not replace
    // the shell failure or prevent Pi from emitting the final diagnostic event.
    options.actions.onUnconfirmed = () => requestPause("paused_signal");

    gateway.setLocalCapHandler(requestPause);
    gateway.setBudgetHandler(() => { void session.abort(); });
    let batchDeltaBytes = 0;
    const decisions = new TurnDecisions(options.decisions);
    const resumed = decisions.pendingFinalization();
    let finalizePending = !!resumed;
    let finalizeBlocked = false;
    if (ingress) {
      installFinalizationHook(session.agent, () => {
        if (finalizing) throw new Error("Finalization request already consumed.");
        if (!finalizePending) return false;
        const pending = decisions.pendingFinalization();
        if (!pending) throw new Error("Finalization is no longer authorized.");
        finalizePending = false;
        finalizing = true;
        return gateway.registerFinalization({ specVersion: pending.specVersion, workspaceTreeSha: pending.workspaceTreeSha });
      });
      const before = session.agent.beforeToolCall;
      session.agent.beforeToolCall = async (context, signal) => {
        if (!finalizing) return before?.(context, signal);
        finalizeBlocked = true;
        return { block: true, reason: isWriteTool(context.toolCall.name)
          ? "WRITE_DENIED: FINALIZE_ONLY" : "FINALIZE_ONLY: tool execution blocked." };
      };
    }
    const finish = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      if (gateway.getDeterministicBudgetFailure() || localStopReason === "paused_budget_limit")
        return { action: "end" };
      // Also catch unknown tools and malformed arguments rejected before Pi's hook.
      if (finalizing && (finalizeBlocked || turn.message.content.some(c => c.type === "toolCall"))) {
        finalizeBlocked = true;
        finalAssistantText = "";
        localStopReason ??= "paused_escalation";
        return { action: "end" };
      }
      const prior = (await finish?.(turn, signal)) || undefined;
      // Pi calls finishTurn even when turn_start paused before onPayload.
      // No final reply exists yet. Leave the pending WAL opportunity intact.
      if ((finalizePending || finalizing) && (localStopReason !== null || turn.message.stopReason === "aborted")) {
        localStopReason ??= "paused_signal";
        return { action: "end" };
      }
      if (prior?.action === "end" || turn.message.stopReason === "length" ||
          gateway.getLastUpstreamFailure() || gateway.getProtocolViolations().length !== violationsBefore) return prior;
      const reads: string[] = [];
      const verifications = new Map<string, boolean>();
      for (const block of turn.message.content) {
        if (block.type !== "toolCall") continue;
        const result = turn.toolResults.find(r => r.toolCallId === block.id && r.toolName === block.name);
        if (!result) continue;
        if (block.name === "read" && typeof block.arguments.path === "string" && !result.isError)
          reads.push(block.arguments.path);
        const details = result.details as { resultRef?: string; replayed?: boolean; exitCode?: number } | undefined;
        if (block.name === "bash" && typeof block.arguments.command === "string" && details?.resultRef && !details.replayed) {
          if (ingress) {
            const verdict = ingress.gate.verdict(block.id);
            if (verdict) verifications.set(details.resultRef, verdict.passed);
            continue;
          }
          // Legacy adaptive expansion consumes the saved full-stream verdict too.
          if (details && "verificationPassed" in details && typeof details.verificationPassed === "boolean")
            verifications.set(details.resultRef, details.verificationPassed);
        }
      }
      const hasTools = turn.toolResults.length > 0;
      await gateway.waitForPendingSettlements();
      const result = await decisions.next({
        estimatedNextReserveUsd: gateway.estimatedNextReserveUsd(batchDeltaBytes),
        hasTools, reads, verifications, signal: signal ?? new AbortController().signal,
        bashOnly: hasTools && turn.toolResults.every(r => r.toolName === "bash"),
        readRequiredError: turn.toolResults.some(r => r.isError &&
          isWriteTool(r.toolName) &&
          r.content.some(c => c.type === "text" && /^(READ_REQUIRED|STALE_READ)\b/.test(c.text))),
        facts: ingress?.facts,
        summary: turn.message.content.some(c => c.type === "text" && !!c.text.trim()),
        // Only the frozen v1 control path counts a successful shell call as a gain.
        ...(!ingress && { gainedEvidence: turn.toolResults.some(r => r.toolName === "bash" && !r.isError) }),
        writeBlocked: turn.toolResults.some(r => r.isError && r.toolName !== "read" && r.toolName !== "bash" &&
          r.content.some(c => c.type === "text" && /WRITE_DENIED|READ_ONLY_TURN/.test(c.text))),
      });
      if (result.paused === "paused_budget_limit") {
        localStopReason ??= result.paused;
        return { action: "end" };
      }
      const cap = gateway.exhausted();
      if (cap && (hasTools || result.prompt || cap === "paused_timeout")) {
        requestPause(cap);
        return { action: "end" };
      }
      if (result.paused) localStopReason ??= result.paused;
      if (result.escalated) localStopReason ??= "paused_escalation";
      if (result.end) return { action: "end" };
      if (result.prompt) {
        finalizePending = !!result.finalizeOnly;
        await session.steer(ingress ? ingress.gate.steering(result.prompt) : result.prompt);
        return { action: "continue" };
      }
      return prior;
    };

    const wallTimer = setTimeout(() => {
      requestPause("paused_timeout");
    }, Math.max(0, wallTimeoutMs - (Date.now() - startMs)));

    const onExternalAbort = () => requestPause("paused_signal");
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        onExternalAbort();
      } else {
        options.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "auto_retry_start") {
        gateway.noteRetry(event.attempt);
      } else if (event.type === "turn_start") {
        agentTurns += 1;
        controlPlane.onAgentTurnStart(agentTurns);
        // Clear previous round's assistant stopReason so an earlier toolUse cannot mask a later failure
        lastAssistantStopReason = undefined;
        lastAssistantErrorMessage = undefined;
        if (agentTurns > maxAgentTurns) {
          requestPause("paused_max_turns");
        }
      } else if (event.type === "turn_end") {
        options.actions.acknowledgeReplay();
      } else if (event.type === "tool_execution_start") {
        toolCalls += 1;
        const callId = normalizeNativeToolCallId(event.toolCallId, extraSecrets);
        // Pi announces a call before validation/admission. Record rejected non-writes
        // explicitly, without inventing a command execution or exit status.
        if (finalizing && !isWriteTool(event.toolName)) {
          options.onEvent?.("finalize_blocked", { agentTurn: agentTurns, callId, tool: event.toolName, isError: true });
          return;
        }
        options.onEvent?.("tool_start", {
          agentTurn: agentTurns,
          ...(callId ? { callId } : {}),
          tool: event.toolName,
          args: ingress && event.toolName !== "bash" ? { path: event.args?.path } : event.args,
          ...ingress?.start(event.args),
        });
        if (finalizing) options.actions.denyFinalizationWrite();
      } else if (event.type === "tool_execution_end") {
        if (event.isError) toolErrors += 1;
        if (finalizing && !isWriteTool(event.toolName)) return;
        const callId = normalizeNativeToolCallId(event.toolCallId, extraSecrets);
        const telemetry = ingress?.end(event.toolName, event.toolCallId, event.result, event.isError);
        batchDeltaBytes += telemetry?.messageDeltaBytes ?? 0;
        const bash = event.toolName === "bash" ? event.result : undefined;
        const preview = bash?.structuredContent?.output ?? bash?.content?.[0]?.text ?? JSON.stringify(event.result);
        options.onEvent?.("tool_end", {
          agentTurn: agentTurns,
          ...(callId ? { callId } : {}),
          tool: event.toolName,
          ...actionDiagnostics(event.result, event.isError, extraSecrets),
          ...telemetry,
          ...(bash && { workspace_digest: bash.details?.workspace_digest }),
          ...(!ingress && { resultPreview: truncateSanitized(preview, 500, extraSecrets) }),
        });
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        batchDeltaBytes = 0;
        ingress?.begin(event.message.content.filter(c => c.type === "toolCall").length);
        if (ingress) finalAssistantText = "";
        lastAssistantStopReason = event.message.stopReason;
        if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
          lastAssistantErrorMessage = event.message.errorMessage
            ? truncateSanitized(event.message.errorMessage, 600, extraSecrets)
            : `Model terminated with stopReason="${event.message.stopReason}".`;
        } else {
          // A subsequent assistant message succeeded cleanly (e.g. after transient retry recovery).
          lastAssistantErrorMessage = undefined;
          for (const block of event.message.content) {
            if (block.type === "text" && block.text.trim()) {
              finalAssistantText = block.text;
            }
          }
        }
        options.onEvent?.("assistant_end", {
          agentTurn: agentTurns,
          stopReason: event.message.stopReason,
          errorMessage: event.message.errorMessage
            ? truncateSanitized(event.message.errorMessage, 400, extraSecrets)
            : undefined,
        });
      }
    });

    try {
      if (!options.abortSignal?.aborted) await session.prompt(resumed ? promptText + "\n" + resumed.prompt : promptText);
      await session.waitForIdle();
    } catch (err) {
      thrownErrorMessage = truncateSanitized(String(err), 600, extraSecrets);
    } finally {
      clearTimeout(wallTimer);
      gateway.setLocalCapHandler(undefined);
      await gateway.waitForPendingSettlements();
      gateway.setBudgetHandler(undefined);
      gateway.abortInFlightRequests();
      if (options.abortSignal) {
        options.abortSignal.removeEventListener("abort", onExternalAbort);
      }
      unsubscribe();
      session.dispose();
    }

    const newViolations = gateway.getProtocolViolations().length - violationsBefore;
    const lastViolation =
      newViolations > 0
        ? gateway.getProtocolViolations()[gateway.getProtocolViolations().length - 1]
        : undefined;
    const upstreamFailure = gateway.getDeterministicBudgetFailure() ?? gateway.getLastUpstreamFailure();

    const resolved = resolveAgentTurnOutcome({
      newViolations,
      lastViolationReason: lastViolation?.reason,
      localStopReason,
      localRequestCapHit: gateway.wasLocalRequestCapHit(),
      gatewayRequestCount: gateway.getRequestCount(),
      thrownErrorMessage,
      lastAssistantStopReason,
      lastAssistantErrorMessage,
      finalAssistantText,
      upstreamFailure,
      extraSecrets,
    });

    return {
      stopReason: resolved.stopReason,
      ...(resolved.errorCategory ? { errorCategory: resolved.errorCategory } : {}),
      agentTurns,
      toolCalls,
      toolErrors,
      assistantSummary: resolved.assistantSummary,
      protocolViolations: newViolations,
      durationMs: Date.now() - startMs,
      ...(resolved.errorMessage ? { errorMessage: resolved.errorMessage } : {}),
    };
  } finally {
    if (modelRuntime) {
      await modelRuntime.dispose();
    }
    fs.rmSync(tmpAgentDir, { recursive: true, force: true });
  }
}
