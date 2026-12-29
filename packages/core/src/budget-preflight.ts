import type { InferenceProtocol } from "./protocol-policy.js";

export interface Rates { cacheHitUsd: number; cacheMissUsd: number; outputUsd: number }
export const standardRates = Object.freeze({ cacheHitUsd: 0.006, cacheMissUsd: 0.3, outputUsd: 1.2 });
export interface UsageCounts { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number }

// Decimal digits from the catalog / WAL, including scientific notation. Scale all
// terms together, then round the sum once to the 1e-8 USD ledger unit.
function scaledSum(terms: [number, number][], scale: number, floor = false): number {
  const parts = terms.map(([value, count]) => {
    if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(count) || count < 0)
      throw new Error("Invalid inference rate, amount or token count.");
    const [digits, exponent] = String(value).split("e");
    const [whole, fraction = ""] = digits!.split(".");
    return { units: BigInt(whole + fraction) * BigInt(count), power: Number(exponent ?? 0) - fraction.length + scale };
  });
  const shift = Math.max(0, ...parts.map(p => -p.power));
  const divisor = 10n ** BigInt(shift);
  const sum = parts.reduce((n, p) => n + p.units * 10n ** BigInt(p.power + shift), 0n);
  const nano = Number((sum + (floor ? 0n : divisor / 2n)) / divisor);
  if (!Number.isSafeInteger(nano)) throw new Error("Amount exceeds ledger precision.");
  return nano;
}

export const usdToNano = (usd: number) => scaledSum([[usd, 1]], 8);
export const capNano = (usd: number) => scaledSum([[usd, 1]], 8, true);
export const nanoToUsd = (nano: number) => nano / 1e8;

export function actualNano(usage: UsageCounts, rates: Rates = standardRates) {
  return scaledSum([[rates.cacheHitUsd, usage.cacheHitTokens], [rates.cacheMissUsd, usage.cacheMissTokens],
    [rates.outputUsd, usage.outputTokens]], 2);
}

export function reserveNano(sentBytes: number, outputLimit: number, rates: Rates = standardRates, forwardedBytes = sentBytes) {
  return actualNano({ cacheHitTokens: 0, cacheMissTokens: Math.max(sentBytes, forwardedBytes) + 512,
    outputTokens: outputLimit }, rates);
}

export function clampOutput(body: Record<string, unknown>, cap?: number) {
  const key = body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
  const value = body[key];
  if (value != null && (typeof value !== "number" || !Number.isInteger(value) || value <= 0)) return;
  const limit = value == null ? cap : Math.min(value, cap ?? Infinity);
  if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) return;
  const changed = value !== limit;
  if (changed) body[key] = limit;
  return { limit, changed };
}

export interface Usage extends UsageCounts {
  invalidUsage?: boolean;
  sawInput?: boolean;
  sawOutput?: boolean;
  sawAnthropicMessageStop?: boolean;
  sawOpenAIComplete?: boolean;
  sawDone?: boolean;
}

function tokenCount(acc: Usage, ...aliases: unknown[]) {
  const values = aliases.filter(n => n !== undefined);
  if (values.some(n => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n !== values[0])) {
    acc.invalidUsage = true;
    return;
  }
  return values[0] as number | undefined;
}

type Frame = Record<string, unknown>;
function object(value: unknown): Frame {
  return value && typeof value === "object" ? value as Frame : {};
}

// Input snapshots are immutable pairs. Output can grow, but never shrink.
// Once a frame contradicts an earlier one the reservation stays conservative.
export function parseUsageObject(protocol: InferenceProtocol, frame: unknown, acc: Usage) {
  const obj = object(frame), start = object(obj.message).usage;
  const openAI = protocol === "openai-completions";
  if (obj.type === "message_stop") acc.sawAnthropicMessageStop = true;
  for (const raw of openAI ? [obj.usage] : [start, obj.usage]) {
    if (!raw || typeof raw !== "object") continue;
    const u = object(raw), cached = object(u.prompt_tokens_details).cached_tokens;
    const total = tokenCount(acc, u.prompt_tokens, u.input_tokens);
    const output = tokenCount(acc, u.completion_tokens, u.output_tokens);
    const declared = tokenCount(acc, u.total_tokens);
    const hit = tokenCount(acc, u.prompt_cache_hit_tokens, u.cache_hit_tokens, u.cache_hit, cached, u.cache_read_input_tokens) ?? 0;
    const reported = tokenCount(acc, u.prompt_cache_miss_tokens, u.cache_miss_tokens, u.cache_miss);
    const created = tokenCount(acc, u.cache_creation_input_tokens) ?? 0;
    if (openAI && declared !== undefined && (total === undefined || output === undefined || declared !== total + output))
      acc.invalidUsage = true;
    if (acc.invalidUsage) return;
    if (total !== undefined) {
      const native = !openAI && [u.prompt_tokens, reported, u.cache_hit_tokens, u.cache_hit,
        u.prompt_cache_hit_tokens, cached].every(n => n === undefined);
      const miss = native ? total + created : total - hit;
      if (!Number.isSafeInteger(miss) || miss < 0 || (!native && created) || (reported && reported !== miss) ||
          (acc.sawInput && (hit !== acc.cacheHitTokens || miss !== acc.cacheMissTokens))) {
        acc.invalidUsage = true;
        return;
      }
      Object.assign(acc, { cacheHitTokens: hit, cacheMissTokens: miss, sawInput: true });
    } else if (hit || reported || created) {
      acc.invalidUsage = true;
      return;
    }
    if (output !== undefined) {
      if (output < acc.outputTokens) {
        acc.invalidUsage = true;
        return;
      }
      acc.outputTokens = output;
      if (!(obj.type === "message_start" && raw === start)) acc.sawOutput = true;
    }
    if (openAI && total !== undefined && output !== undefined) acc.sawOpenAIComplete = true;
  }
}

export function hasCompleteUsage(protocol: InferenceProtocol, acc: Usage, isSse: boolean): boolean {
  return !acc.invalidUsage && (protocol === "openai-completions"
    ? !!acc.sawOpenAIComplete && (!isSse || !!acc.sawDone)
    : !!acc.sawInput && !!acc.sawOutput && (!isSse || !!acc.sawAnthropicMessageStop));
}
