export type InferenceProtocol = "openai-completions" | "anthropic-messages";

export interface WireValidationResult {
  ok: boolean;
  protocol?: InferenceProtocol;
  model?: string;
  thinkingEnabled?: boolean;
  effort?: string;
  violationReason?: string;
  sanitizedSummary?: Record<string, unknown>;
}

const ALLOWED_OPENAI_PATHS = new Set(["/v1/chat/completions", "/chat/completions"]);
const ALLOWED_ANTHROPIC_PATHS = new Set(["/anthropic/v1/messages", "/v1/messages"]);

export function isAllowedInferencePath(urlPath: string): boolean {
  return ALLOWED_OPENAI_PATHS.has(urlPath) || ALLOWED_ANTHROPIC_PATHS.has(urlPath);
}

/**
 * Validates every outgoing LLM wire payload at the host restricted gateway exit.
 * Enforces allowed endpoints, allowed models, thinking=enabled, and required reasoning effort (max).
 */
export function validateInferenceWirePayload(
  urlPath: string,
  body: Record<string, unknown>,
  allowedModels: ReadonlySet<string>,
  requiredEffort: string,
): WireValidationResult {
  let protocol: InferenceProtocol | undefined;
  if (ALLOWED_OPENAI_PATHS.has(urlPath)) {
    protocol = "openai-completions";
  } else if (ALLOWED_ANTHROPIC_PATHS.has(urlPath)) {
    protocol = "anthropic-messages";
  } else {
    return { ok: false, violationReason: `FORBIDDEN_PATH: ${urlPath}` };
  }

  const model = typeof body.model === "string" ? body.model : "";
  if (!allowedModels.has(model)) {
    return {
      ok: false,
      protocol,
      model,
      violationReason: `DISALLOWED_MODEL: "${model}" (allowed: ${[...allowedModels].join(",")})`,
    };
  }

  const thinkingObj =
    typeof body.thinking === "object" && body.thinking !== null
      ? (body.thinking as Record<string, unknown>)
      : undefined;
  const thinkingType = typeof thinkingObj?.type === "string" ? thinkingObj.type : undefined;
  const thinkingEnabled = thinkingType === "enabled";

  if (!thinkingEnabled) {
    return {
      ok: false,
      protocol,
      model,
      thinkingEnabled: false,
      violationReason: `THINKING_NOT_ENABLED: thinking=${JSON.stringify(body.thinking)}`,
    };
  }

  let effort: string | undefined;
  if (protocol === "openai-completions") {
    effort = typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined;
  } else {
    const outCfg =
      typeof body.output_config === "object" && body.output_config !== null
        ? (body.output_config as Record<string, unknown>)
        : undefined;
    effort = typeof outCfg?.effort === "string" ? outCfg.effort : undefined;
  }

  if (effort !== requiredEffort) {
    return {
      ok: false,
      protocol,
      model,
      thinkingEnabled: true,
      effort: effort ?? "missing",
      violationReason: `EFFORT_MISMATCH: expected="${requiredEffort}" actual="${effort ?? "missing"}" (${protocol})`,
    };
  }

  const messagesCount = Array.isArray(body.messages) ? body.messages.length : 0;
  const toolsCount = Array.isArray(body.tools) ? body.tools.length : 0;

  return {
    ok: true,
    protocol,
    model,
    thinkingEnabled: true,
    effort,
    sanitizedSummary: {
      protocol,
      model,
      stream: Boolean(body.stream),
      thinking: body.thinking,
      effortField:
        protocol === "openai-completions"
          ? { reasoning_effort: body.reasoning_effort }
          : { output_config: body.output_config },
      max_tokens: body.max_completion_tokens ?? body.max_tokens ?? null,
      toolChoiceNone: body.tool_choice === "none",
      messagesCount,
      toolsCount,
    },
  };
}

export interface UpstreamConfigInput {
  apiKey?: string;
  upstreamUrl?: string;
  allowLocalUpstream?: boolean;
  model?: string;
  requiredEffort?: string;
}

export interface ValidatedUpstreamConfig {
  apiKey: string;
  upstreamOpenAIBaseUrl: string;
  upstreamAnthropicBaseUrl: string;
  model: string;
  requiredEffort: string;
  upstreamMode: "production" | "local_test_gateway";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateUpstreamConfig(input: UpstreamConfigInput): ValidatedUpstreamConfig {
  const model = (input.model ?? "deepseek-flash").trim();
  if (!model) {
    throw new Error("Config error: model must be a non-empty string (default: deepseek-flash).");
  }

  const requiredEffort = (input.requiredEffort ?? "max").trim();
  if (requiredEffort !== "max") {
    throw new Error(
      `Config error: Hargent enforces reasoning effort "max" at the restricted inference exit (received "${requiredEffort}").`,
    );
  }

  const apiKey = (input.apiKey ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "Config error: missing inference API key. Set HARGENT_API_KEY or DEEPSEEK_API_KEY in the process environment (Hargent never auto-reads .env files).",
    );
  }

  const rawUrl = (input.upstreamUrl ?? "https://api.deepseek.com").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Config error: invalid upstream URL "${rawUrl}".`);
  }

  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol === "http:") {
    if (!input.allowLocalUpstream) {
      throw new Error(
        `Config error: insecure http:// upstream "${rawUrl}" is rejected unless --allow-local-upstream (or HARGENT_ALLOW_LOCAL_UPSTREAM=1) is explicitly set for local test gateways.`,
      );
    }
    if (!isLoopback) {
      throw new Error(
        `Config error: --allow-local-upstream only permits loopback hosts (127.0.0.1 / localhost / ::1); refusing "${parsed.hostname}".`,
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error(`Config error: unsupported upstream protocol "${parsed.protocol}". Use https://.`);
  }

  const upstreamMode: "production" | "local_test_gateway" =
    isLoopback && Boolean(input.allowLocalUpstream) ? "local_test_gateway" : "production";

  // Normalize trailing /v1 so callers passing https://api.deepseek.com/v1 never produce /v1/v1/chat/completions
  const baseWithoutV1 = rawUrl.replace(/\/v1$/i, "");
  const anthropicBase = rawUrl.endsWith("/anthropic")
    ? rawUrl
    : rawUrl.endsWith("/anthropic/v1")
      ? rawUrl.replace(/\/v1$/i, "")
      : `${baseWithoutV1}/anthropic`;

  return {
    apiKey,
    upstreamOpenAIBaseUrl: baseWithoutV1,
    upstreamAnthropicBaseUrl: anthropicBase,
    model,
    requiredEffort,
    upstreamMode,
  };
}

export function buildUpstreamEndpointUrl(
  upstream: Pick<ValidatedUpstreamConfig, "upstreamOpenAIBaseUrl" | "upstreamAnthropicBaseUrl">,
  protocol: InferenceProtocol,
): string {
  if (protocol === "openai-completions") {
    const base = upstream.upstreamOpenAIBaseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
    return `${base}/v1/chat/completions`;
  }
  const base = upstream.upstreamAnthropicBaseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  return `${base}/v1/messages`;
}
