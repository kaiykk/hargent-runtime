import crypto from "node:crypto";
import http from "node:http";
import {
  actualNano, capNano, clampOutput, hasCompleteUsage, nanoToUsd, parseUsageObject, reserveNano,
  standardRates, type Rates, type Usage,
  buildUpstreamEndpointUrl,
  isAllowedInferencePath,
  redactSecrets,
  validateInferenceWirePayload,
  type InferenceProtocol,
  type LocalCap,
  type RequestReservation,
  type RequestSettlement,
  type TurnErrorCategory,
  type ValidatedUpstreamConfig,
} from "../../core/src/index.js";

export interface GatewayAuditEvent {
  event: string;
  timestamp: string;
  details: Record<string, unknown>;
}

export interface UpstreamFailureInfo {
  requestIndex: number;
  timestamp: string;
  status: number;
  deterministicBudgetRejection?: boolean;
  category: TurnErrorCategory;
  message: string;
}

export interface CliRestrictedGatewayOptions {
  upstream: ValidatedUpstreamConfig;
  /** Opt in explicitly. A generic loopback test endpoint is not an evaluation gateway. */
  localAehGateway?: boolean;
  allowedModels?: string[];
  maxRequests?: number;
  maxWallSec?: number;
  maxCostUsd?: number;
  maxOutputTokens?: number;
  committedCostNano?: () => number;
  onDeterministicBudgetRejection?: (failure: UpstreamFailureInfo) => void;
  requestSeqOffset?: number;
  reserveRequest?: (info: RequestReservation) => LocalCap | undefined;
  settleRequest?: (info: RequestSettlement) => void;
  onLocalCapReached?: (reason: LocalCap) => void;
  port?: number;
  onAudit?: (event: GatewayAuditEvent) => void;
  onLocalRequestCapReached?: () => void;
}

export interface ProtocolViolation {
  timestamp: string;
  reason: string;
  path: string;
}

const budgetCodes = new Set(["BUDGET_EXCEEDED", "RUN_REQUEST_LIMIT_EXCEEDED", "TASK_BUDGET_EXCEEDED",
  "STAGE_BUDGET_EXCEEDED", "PROJECT_BUDGET_EXCEEDED", "RETRY_RESERVE_PROTECTED"]);
const zeroCharge = new Set([400, 401, 403, 404, 405, 422, 429]);
const preConnect = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

function confirmedPreConnect(error: unknown) {
  for (let depth = 0; depth < 6 && error && typeof error === "object"; depth++) {
    const { name, code, cause } = error as { name?: string; code?: string; cause?: unknown };
    if (name === "AbortError" || name === "TimeoutError") return false;
    if (typeof code === "string") return preConnect.has(code);
    error = cause;
  }
  return false;
}

function budgetRejected(body: string, preview: string) {
  let message = preview;
  try {
    const error = JSON.parse(body)?.error;
    if (budgetCodes.has(error?.code)) return true;
    if (typeof error?.message === "string") message = error.message;
  } catch { /* Some gateways return a plain-text error. */ }
  const detail = message.trimStart().replace(/^(?:(?:upstream\s+returned\s+)?http\s+)?429\s*[:-]\s*/i, "");
  return budgetCodes.has(detail.split(/\b/, 1)[0] ?? "");
}

const SSE_TERMINAL_DRAIN_TIMEOUT_MS = 3_000;
const OPENAI_TERMINAL_FINISH_REASONS = new Set([
  "stop",
  "tool_calls",
  "length",
  "content_filter",
]);

function isSseTerminalLine(rawLine: string, protocol: InferenceProtocol): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  if (/^data:\s*\[DONE\]$/.test(trimmed)) return true;
  if (/^event:\s*message_stop$/.test(trimmed)) return true;
  if (!trimmed.startsWith("data:")) return false;

  const payload = trimmed.slice(5).trim();
  if (!payload.startsWith("{") || !payload.endsWith("}")) return false;

  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;

    if (obj.type === "message_stop") return true;

    if (protocol === "openai-completions") {
      if (Array.isArray(obj.choices)) {
        for (const choice of obj.choices) {
          if (
            choice &&
            typeof choice === "object" &&
            typeof (choice as Record<string, unknown>).finish_reason === "string" &&
            OPENAI_TERMINAL_FINISH_REASONS.has((choice as Record<string, unknown>).finish_reason as string)
          ) {
            return true;
          }
        }
      }

      const usage = obj.usage;
      if (usage && typeof usage === "object" && !Array.isArray(usage)) {
        const u = usage as Record<string, unknown>;
        if (
          (typeof u.completion_tokens === "number" && Number.isFinite(u.completion_tokens)) ||
          (typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens))
        ) {
          return true;
        }
      }
    }
  } catch {
    // Ignore non-JSON or incomplete SSE lines.
  }
  return false;
}

function classifyUpstreamStatus(status: number): TurnErrorCategory {
  if (status === 401 || status === 403) return "upstream_auth";
  if (status === 429) return "upstream_rate_limit";
  if (status >= 500) return "upstream_server";
  return "upstream_http_error";
}

/**
 * Host-side Restricted Inference Gateway for Hargent CLI.
 *
 * Security invariants:
 * - Binds strictly on 127.0.0.1 loopback.
 * - Holds the upstream API key on the host; never exposes it to containers or logs.
 * - Requires ephemeral bridge token auth on every request.
 * - Rejects HTTP CONNECT, full-URI proxy attempts, path traversal, and non-inference routes.
 * - Enforces thinking=enabled and reasoning_effort=max (or output_config.effort=max) at wire exit.
 * - Cancels in-flight upstream requests immediately on client disconnect, timeout, or stop().
 */
export class CliRestrictedGateway {
  private readonly server: http.Server;
  private readonly upstream: ValidatedUpstreamConfig;
  private readonly allowedModels: Set<string>;
  private readonly bridgeToken: string;
  private readonly maxRequests: number;
  private readonly requestedPort: number;
  private readonly onAudit?: (event: GatewayAuditEvent) => void;
  private capHandler?: (reason: LocalCap) => void;
  private readonly startedMs = Date.now();
  private readonly deadlineMs: number;
  private persistenceError?: Error;

  private boundPort = 0;
  private requestCount = 0;
  private originRequestId?: string;
  private retryIndex = 0;

  /** Pi emits this only for a real session retry. Identical prompts are not retries. */
  public noteRetry(attempt: number): void {
    if (this.originRequestId && Number.isSafeInteger(attempt) && attempt > 0) this.retryIndex = attempt;
  }
  private localRequestCapHit = false;
  private lastUpstreamFailure: UpstreamFailureInfo | null = null;
  private deterministicBudgetFailure?: UpstreamFailureInfo;
  private budgetHandler?: (failure: UpstreamFailureInfo) => void;
  private pendingFinalize?: { id: string; scope: NonNullable<RequestReservation["consumeFinalization"]> };
  private readonly inFlightSettlements = new Set<Promise<void>>();
  private rates: Rates = standardRates;
  private localCostNano = 0;
  private lastBound?: { sentBytes: number; limit: number };
  private stopping = false;
  private readonly protocolViolations: ProtocolViolation[] = [];
  private readonly handlers = new Set<Promise<void>>();
  private readonly inFlightControllers = new Set<AbortController>();
  private abortedUpstreamCount = 0;

  constructor(private readonly options: CliRestrictedGatewayOptions) {
    this.upstream = options.upstream;
    this.allowedModels = new Set(options.allowedModels ?? [options.upstream.model]);
    this.bridgeToken = `hgt_${crypto.randomBytes(24).toString("hex")}`;
    this.maxRequests = options.maxRequests ?? 250;
    this.deadlineMs = this.startedMs + (options.maxWallSec ?? Infinity) * 1000;
    this.requestedPort = options.port ?? 0;
    this.onAudit = options.onAudit;

    this.server = http.createServer((req, res) => {
      const handler = this.handleRequest(req, res).catch(() => {
        // Refuse subsequent dispatches after any unhandled hook failure.
        this.persistenceError = new Error("Gateway handler failed. Check the task log before resuming.");
        this.sendJsonError(res, 422, "GATEWAY_FAILURE", this.persistenceError.message);
      });
      this.handlers.add(handler);
      void handler.finally(() => this.handlers.delete(handler));
    });

    this.server.on("connect", (_req, socket) => {
      this.emitAudit("connect_blocked", {});
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
    });
  }

  public setRates(rates: Rates) {
    actualNano({ cacheHitTokens: 0, cacheMissTokens: 0, outputTokens: 0 }, rates);
    this.rates = { ...rates };
  }

  public estimatedNextReserveUsd(batchDeltaBytes: number) {
    if (!this.lastBound || this.options.maxCostUsd === undefined) return;
    return nanoToUsd(reserveNano(this.lastBound.sentBytes + batchDeltaBytes, this.lastBound.limit, this.rates));
  }

  // Bind only the intended Pi payload. The one-use local id is stripped before
  // validation, accounting and dispatch, like all caller correlation fields.
  public registerFinalization(scope: NonNullable<RequestReservation["consumeFinalization"]>) {
    const id = crypto.randomUUID();
    this.pendingFinalize = { id, scope };
    return id;
  }

  public getDeterministicBudgetFailure() { return this.deterministicBudgetFailure; }

  public setBudgetHandler(handler?: (failure: UpstreamFailureInfo) => void) {
    this.budgetHandler = handler;
  }

  public async waitForPendingSettlements(timeoutMs = SSE_TERMINAL_DRAIN_TIMEOUT_MS) {
    if (!this.inFlightSettlements.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(this.inFlightSettlements), new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.min(timeoutMs, SSE_TERMINAL_DRAIN_TIMEOUT_MS));
      })]);
    } finally { clearTimeout(timer); }
  }

  public setLocalCapHandler(handler?: (reason: LocalCap) => void): void {
    this.capHandler = handler;
  }

  public getBridgeToken(): string {
    return this.bridgeToken;
  }

  public getPort(): number {
    return this.boundPort;
  }

  public getOpenAIBaseUrl(): string {
    return `http://127.0.0.1:${this.boundPort}/v1`;
  }

  public getAnthropicBaseUrl(): string {
    return `http://127.0.0.1:${this.boundPort}/anthropic`;
  }

  public getRequestCount(): number {
    return this.requestCount;
  }

  public wasLocalRequestCapHit(): boolean {
    return this.localRequestCapHit;
  }

  /**
   * Returns the failure of the MOST RECENT dispatched upstream request, or null if the
   * latest request succeeded (including when the downstream SDK closed after `data: [DONE]`
   * before a delayed upstream `res.end()`). Never leaks a stale failure from an earlier
   * retried request onto a subsequent succeeded attempt.
   */
  public getLastUpstreamFailure(): UpstreamFailureInfo | null {
    if (!this.lastUpstreamFailure) return null;
    return this.lastUpstreamFailure.requestIndex === this.requestCount ? this.lastUpstreamFailure : null;
  }

  public getAbortedUpstreamCount(): number {
    return this.abortedUpstreamCount;
  }

  public getProtocolViolations(): readonly ProtocolViolation[] {
    return this.protocolViolations;
  }

  public abortInFlightRequests(): void {
    for (const ac of this.inFlightControllers) {
      if (!ac.signal.aborted) {
        this.abortedUpstreamCount += 1;
        ac.abort();
      }
    }
  }

  public exhausted(): LocalCap | undefined {
    if (this.requestCount >= this.maxRequests || !Number.isSafeInteger(this.maxRequests)) return "paused_request_limit";
    if (Date.now() >= this.deadlineMs || Number.isNaN(this.deadlineMs)) return "paused_timeout";
  }

  private hitCap(reason: LocalCap, res?: http.ServerResponse, reservation?: RequestReservation) {
    const budget = reason === "paused_budget_limit";
    const requests = reason === "paused_request_limit";
    const code = budget ? "LOCAL_BUDGET_CAP_EXCEEDED" : requests ? "LOCAL_REQUEST_CAP_EXCEEDED" : "LOCAL_WALL_CAP_EXCEEDED";
    if (requests) this.localRequestCapHit = true;
    if (res) this.sendJsonError(res, 422, code, "Local task budget exhausted.");
    if (budget) this.emitAudit("budget_cap_reached", {
      committedCostUsd: nanoToUsd(this.options.committedCostNano?.() ?? this.localCostNano),
      maxCostUsd: this.options.maxCostUsd, requestBytes: reservation?.requestBytes,
      reserveUpperBoundUsd: reservation?.reserveUpperBoundUsd,
    });
    else this.emitAudit(requests ? "request_cap_reached" : "wall_cap_reached", {
      maxRequests: this.maxRequests, requestCount: this.requestCount,
    });
    if (requests) this.options.onLocalRequestCapReached?.();
    this.options.onLocalCapReached?.(reason);
    this.capHandler?.(reason);
    return code;
  }

  public async start(): Promise<void> {
    const cap = this.exhausted();
    if (cap) throw new Error(this.hitCap(cap));
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.requestedPort, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Restricted gateway failed to bind to loopback TCP port."));
          return;
        }
        this.boundPort = addr.port;
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    await this.waitForPendingSettlements();
    this.abortInFlightRequests();
    if (typeof this.server.closeAllConnections === "function") {
      this.server.closeAllConnections();
    }
    if (this.server.listening) await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
    await Promise.all(this.handlers);
    if (this.persistenceError) throw this.persistenceError;
  }

  private emitAudit(event: string, details: Record<string, unknown>): void {
    if (this.onAudit) {
      this.onAudit({
        event,
        timestamp: new Date().toISOString(),
        details,
      });
    }
  }

  private verifyBridgeAuth(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization;
    const xApiKey = req.headers["x-api-key"];
    const bridgeHeader = req.headers["x-hargent-bridge-token"];

    const presented =
      typeof bridgeHeader === "string"
        ? bridgeHeader
        : typeof xApiKey === "string"
          ? xApiKey
          : typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")
            ? auth.slice(7).trim()
            : "";

    if (!presented) return false;
    const a = Buffer.from(presented, "utf8");
    const b = Buffer.from(this.bridgeToken, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private sendJsonError(res: http.ServerResponse, status: number, code: string, message: string): void {
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) {
      res.destroy(new Error(`${code}: ${message}`));
      return;
    }
    const payload = JSON.stringify({ error: { code, message } });
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Prevent Node's OutgoingMessage.destroy(error) from throwing an unhandled 'error' event on res.
    res.on("error", () => {});

    const rawUrl = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

    if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://") || rawUrl.includes("..")) {
      this.emitAudit("proxy_attempt_blocked", { method, rawUrl });
      this.sendJsonError(res, 403, "FORBIDDEN_PROXY_ATTEMPT", "Arbitrary URL proxying is disabled.");
      return;
    }

    const urlPath = rawUrl.split("?")[0] ?? "/";
    if (method !== "POST" || !isAllowedInferencePath(urlPath)) {
      this.emitAudit("route_blocked", { method, urlPath });
      this.sendJsonError(res, 403, "FORBIDDEN_ROUTE", `Route ${method} ${urlPath} is not permitted.`);
      return;
    }

    if (!this.verifyBridgeAuth(req)) {
      this.emitAudit("auth_rejected", { urlPath });
      this.sendJsonError(res, 401, "UNAUTHORIZED", "Missing or invalid bridge token.");
      return;
    }

    const locked = () => {
      if (!this.deterministicBudgetFailure) return false;
      this.sendJsonError(res, 422, "DETERMINISTIC_BUDGET_REJECTED", "Upstream budget exhausted.");
      return true;
    };
    if (locked()) return;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    let parsedBody: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Body must be a JSON object");
      }
      parsedBody = parsed as Record<string, unknown>;
    } catch (err) {
      this.sendJsonError(res, 400, "INVALID_JSON", `Malformed JSON body: ${String(err)}`);
      return;
    }

    const pending = this.pendingFinalize;
    const finalize = pending && pending.id === parsedBody.request_attempt_id ? pending.scope : undefined;
    if (finalize) this.pendingFinalize = undefined;
    if (finalize && parsedBody.tool_choice !== "none") {
      this.sendJsonError(res, 422, "INVALID_FINALIZATION", "Expected a text-only request.");
      return;
    }
    // Always strip caller-supplied correlation, including AEH's metadata fallback.
    let stripped = false;
    for (const bag of [parsedBody, parsedBody.metadata]) {
      if (!bag || typeof bag !== "object") continue;
      for (const key of ["request_attempt_id", "requestAttemptId", "attempt_index", "attemptIndex", "origin_request_id", "originRequestId"]) {
        if (!Object.hasOwn(bag, key)) continue;
        delete (bag as Record<string, unknown>)[key];
        stripped = true;
      }
    }
    const { maxCostUsd, maxOutputTokens } = this.options;
    const bound = clampOutput(parsedBody, maxOutputTokens);
    if (!bound && (maxCostUsd !== undefined || maxOutputTokens !== undefined)) {
      this.sendJsonError(res, 422, "UNBOUNDED_REQUEST_COST", "Expected a positive integer output limit.");
      return;
    }
    const validation = validateInferenceWirePayload(
      urlPath,
      parsedBody,
      this.allowedModels,
      this.upstream.requiredEffort,
    );
    if (!validation.ok || !validation.protocol) {
      const reason = validation.violationReason ?? "UNKNOWN_PROTOCOL_VIOLATION";
      this.protocolViolations.push({
        timestamp: new Date().toISOString(),
        reason,
        path: urlPath,
      });
      this.emitAudit("protocol_violation", { path: urlPath, reason });
      this.sendJsonError(res, 422, "PROTOCOL_ENFORCEMENT_FAILED", reason);
      return;
    }

    const canonical = JSON.stringify(parsedBody);
    const wireBodyString = stripped || bound?.changed ? canonical : rawBody;
    const sentBytes = Buffer.byteLength(wireBodyString);
    const reserve = bound ? reserveNano(sentBytes, bound.limit, this.rates, Buffer.byteLength(canonical)) : 0;
    await this.waitForPendingSettlements();
    if (locked() || this.stopping || res.destroyed) return;
    if (this.persistenceError) throw this.persistenceError;
    const cap = this.exhausted();
    if (cap) { this.hitCap(cap, res); return; }
    // Synchronous check + WAL fsync. No await or network operation may split this section.
    const start = Date.now();
    const requestId = crypto.randomUUID();
    const requestIndex = this.requestCount + 1;
    const requestSeq = (this.options.requestSeqOffset ?? 0) + requestIndex;
    const upstreamUrl = buildUpstreamEndpointUrl(this.upstream, validation.protocol);
    const correlate = this.options.localAehGateway === true && this.upstream.upstreamMode === "local_test_gateway" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(new URL(upstreamUrl).hostname);
    const attemptIndex = this.retryIndex;
    const originRequestId = attemptIndex && this.originRequestId ? this.originRequestId : requestId;
    const reservation: RequestReservation = { requestId, requestSeq, requestBytes: sentBytes,
      ...(bound && { effectiveMaxOutputTokens: bound.limit, reserveUpperBoundUsd: nanoToUsd(reserve) }),
      ...(finalize && { consumeFinalization: finalize }),
      ...(correlate && { attemptIndex, originRequestId }), reservedAt: new Date(start).toISOString(),
      wallElapsedSec: (start - this.startedMs) / 1000 };
    const refused = this.options.reserveRequest ? this.options.reserveRequest(reservation) :
      maxCostUsd !== undefined && reserve > capNano(maxCostUsd) - this.localCostNano ? "paused_budget_limit" : undefined;
    if (refused) { this.hitCap(refused, res, reservation); return; }
    this.localCostNano += reserve;
    if (bound) this.lastBound = { sentBytes, limit: bound.limit };
    let release!: () => void;
    const settlement = new Promise<void>(resolve => { release = resolve; });
    this.inFlightSettlements.add(settlement);
    const usage: Usage = { cacheHitTokens: 0, cacheMissTokens: 0, outputTokens: 0 };
    let noCharge = true;
    let settled = false;
    this.requestCount = requestIndex;
    let httpStatus: number | undefined;
    this.originRequestId = originRequestId;
    this.retryIndex = 0;

    const upstreamHeaders: Record<string, string> = {
      "content-type": "application/json",
    };
    if (correlate) {
      upstreamHeaders["x-aeh-request-attempt-id"] = requestId;
      upstreamHeaders["x-aeh-attempt-index"] = String(attemptIndex);
      upstreamHeaders["x-aeh-origin-request-id"] = originRequestId;
    }
    if (validation.protocol === "openai-completions") {
      upstreamHeaders.authorization = `Bearer ${this.upstream.apiKey}`;
    } else {
      upstreamHeaders["x-api-key"] = this.upstream.apiKey;
      upstreamHeaders["anthropic-version"] =
        typeof req.headers["anthropic-version"] === "string" ? req.headers["anthropic-version"] : "2023-06-01";
    }

    const ac = new AbortController();
    this.inFlightControllers.add(ac);

    let sawSseTerminal = false;
    let downstreamClosedAfterTerminal = false;
    let trailingDrainTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTrailingDrainTimer = () => {
      if (trailingDrainTimer !== null) {
        clearTimeout(trailingDrainTimer);
        trailingDrainTimer = null;
      }
    };

    const cancelUpstream = () => {
      clearTrailingDrainTimer();
      if (!ac.signal.aborted) {
        this.abortedUpstreamCount += 1;
        ac.abort();
      }
    };
    const startGracefulDrainAfterTerminal = () => {
      downstreamClosedAfterTerminal = true;
      if (trailingDrainTimer === null && !ac.signal.aborted) {
        trailingDrainTimer = setTimeout(() => {
          trailingDrainTimer = null;
          cancelUpstream();
        }, SSE_TERMINAL_DRAIN_TIMEOUT_MS);
      }
    };
    const handleClientDisconnect = () => {
      if (res.writableEnded) return;
      if (sawSseTerminal) {
        // SSE clients (e.g. pi-ai / OpenAI SDK / Anthropic SDK) often close the socket
        // immediately after receiving a terminal SSE chunk (`data: [DONE]`, `message_stop`,
        // final OpenAI `usage`, or terminal `finish_reason`) before upstream sends trailing
        // TCP EOF. Drain briefly so upstream finishes cleanly without spurious aborts.
        startGracefulDrainAfterTerminal();
        return;
      }
      cancelUpstream();
    };
    const onReqAborted = () => handleClientDisconnect();
    const onResClose = () => handleClientDisconnect();
    req.once("aborted", onReqAborted);
    res.once("close", onResClose);

    try {
      this.emitAudit("request_verified", {
        requestIndex, upstreamMode: this.upstream.upstreamMode, wireSummary: validation.sanitizedSummary,
      });
      // Persistence itself may have used the last wall milliseconds.
      if (Date.now() >= this.deadlineMs) { this.hitCap("paused_timeout", res); return; }
      noCharge = false;
      const upstreamRes = await fetch(upstreamUrl, {
        redirect: "error",
        method: "POST",
        headers: upstreamHeaders,
        body: wireBodyString,
        signal: ac.signal,
      });

      httpStatus = upstreamRes.status;
      noCharge = zeroCharge.has(httpStatus);
      const forwardHeaders: Record<string, string> = {};
      const ct = upstreamRes.headers.get("content-type");
      if (ct) forwardHeaders["content-type"] = ct;
      const cacheControl = upstreamRes.headers.get("cache-control");
      if (cacheControl) forwardHeaders["cache-control"] = cacheControl;

      if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(upstreamRes.status, forwardHeaders);
          let clientAbortedDuringStream = false;
          const isSse = (ct?.toLowerCase().includes("text/event-stream") ?? false);
          if (upstreamRes.body) {
            const reader = upstreamRes.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            const protocol = validation.protocol;
            const parse = (text: string) => {
              if (isSse) {
                if (isSseTerminalLine(text, protocol)) sawSseTerminal = true;
                if (!text.trimStart().startsWith("data:")) return;
                text = text.trimStart().slice(5).trim();
                if (text === "[DONE]") { usage.sawDone = true; return; }
              }
              try { parseUsageObject(protocol, JSON.parse(text), usage); }
              catch { /* Non-JSON events are not usage evidence. */ }
            };
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  parse(buffer + decoder.decode());
                  settled = !ac.signal.aborted && hasCompleteUsage(protocol, usage, isSse);
                  break;
                }
                buffer += decoder.decode(value, { stream: true });
                if (isSse) {
                  const lines = buffer.split("\n");
                  buffer = lines.pop() ?? "";
                  for (const line of lines) parse(line);
                  if (!sawSseTerminal && isSseTerminalLine(buffer, protocol)) sawSseTerminal = true;
                }
                if (downstreamClosedAfterTerminal) continue;
                if (res.writableEnded || res.destroyed) {
                  if (sawSseTerminal) { startGracefulDrainAfterTerminal(); continue; }
                  clientAbortedDuringStream = true;
                  cancelUpstream();
                  break;
                }
                res.write(Buffer.from(value));
              }
            } finally {
              reader.releaseLock();
            }
          }
          if (!clientAbortedDuringStream && !ac.signal.aborted) {
            if (downstreamClosedAfterTerminal) {
              this.emitAudit("trailing_usage_drained", { requestIndex });
            } else if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
            // Clear prior upstream failure once this request completes cleanly
            // (including when downstream closed after an SSE terminal event and upstream drained to clean EOF).
            if (!this.lastUpstreamFailure || this.lastUpstreamFailure.requestIndex <= requestIndex) {
              this.lastUpstreamFailure = null;
            }
          }
        }
      } else {
        const errBodyText = await upstreamRes.text().catch(() => "");
        const preview = Buffer.from(redactSecrets(errBodyText, [this.upstream.apiKey, this.bridgeToken]))
          .subarray(0, 300).toString();
        const deterministicBudgetRejection = httpStatus === 429 && budgetRejected(errBodyText, preview);
        const category = deterministicBudgetRejection ? "upstream_budget_exceeded" : classifyUpstreamStatus(httpStatus);
        const sanitizedMsg = "Upstream returned HTTP " + httpStatus + (preview ? ": " + preview : "");
        this.lastUpstreamFailure = {
          requestIndex,
          timestamp: new Date().toISOString(),
          status: upstreamRes.status,
          category, deterministicBudgetRejection,
          message: sanitizedMsg,
        };
        if (deterministicBudgetRejection) this.deterministicBudgetFailure ??= this.lastUpstreamFailure;
        this.emitAudit("upstream_http_error", {
          requestIndex,
          status: upstreamRes.status,
          category, deterministicBudgetRejection,
          message: sanitizedMsg,
        });
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(upstreamRes.status, forwardHeaders);
          res.end(errBodyText);
        }
        if (deterministicBudgetRejection) {
          this.budgetHandler?.(this.lastUpstreamFailure);
          this.options.onDeterministicBudgetRejection?.(this.lastUpstreamFailure);
        }
      }
    } catch (err) {
      if (httpStatus === undefined && !ac.signal.aborted && confirmedPreConnect(err)) noCharge = true;
      // Detach client-abort listeners before destroying res so an upstream-originated
      // break does not misclassify as a client-initiated abort.
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);

      if (ac.signal.aborted) {
        this.emitAudit("upstream_request_aborted", { requestIndex });
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      } else {
        const headersAlreadySent = res.headersSent;
        const category: TurnErrorCategory = headersAlreadySent
          ? "upstream_stream_error"
          : "upstream_unreachable";
        const sanitizedMsg = redactSecrets(
          headersAlreadySent
            ? `Upstream inference stream interrupted: ${String(err)}`
            : `Upstream inference request failed: ${String(err)}`,
          [this.upstream.apiKey, this.bridgeToken],
        );
        this.lastUpstreamFailure = {
          requestIndex,
          timestamp: new Date().toISOString(),
          status: 502,
          category,
          message: sanitizedMsg,
        };
        this.emitAudit("upstream_error", {
          requestIndex,
          category,
          headersSent: headersAlreadySent,
          message: sanitizedMsg,
        });
        if (headersAlreadySent) {
          // Headers were already sent as HTTP 200; abort the underlying stream with Node's native
          // OutgoingMessage.destroy(error) so downstream clients receive a genuine transport error
          // instead of a clean chunked EOF with trailing JSON.
          if (!res.destroyed) {
            res.destroy(err instanceof Error ? err : new Error(sanitizedMsg));
          }
        } else {
          this.sendJsonError(res, 502, "UPSTREAM_ERROR", sanitizedMsg);
        }
      }
    } finally {
      clearTrailingDrainTimer();
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);
      this.inFlightControllers.delete(ac);
      const end = Date.now();
      try {
        const { cacheHitTokens, cacheMissTokens, outputTokens } = usage;
        const paid = noCharge ? 0 : settled ? actualNano(usage, this.rates) : reserve;
        this.localCostNano += paid - reserve;
        const budgetOutcome = noCharge ? "zero_charge" : settled ? "settled" : "pending_conservative";
        this.options.settleRequest?.({ requestId, requestSeq, settledAt: new Date(end).toISOString(),
          durationMs: Math.max(1, end - start), httpStatus, budgetOutcome,
          ...(settled && { cacheHitTokens, cacheMissTokens, outputTokens }),
          ...((settled || noCharge) && { actualCostUsd: nanoToUsd(paid) }) });
        this.emitAudit("request_settled", { requestIndex, budgetOutcome });
      } finally {
        this.inFlightSettlements.delete(settlement);
        release();
      }
    }
  }
}
