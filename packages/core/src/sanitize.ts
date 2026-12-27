const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // Bearer tokens in headers or logs
  { pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  // Ephemeral bridge tokens
  { pattern: /\bhgt_[a-f0-9]{12,}\b/gi, replacement: "hgt_[REDACTED]" },
  // Common API keys (sk-..., pk-..., ghp_..., etc.)
  { pattern: /\b(sk|rk|pk|ghp|gho|ghu|ghs|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, replacement: "$1_[REDACTED]" },
  // Environment variable assignments for secrets
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s"'`]+|"[^"]*"|'[^']*')/gi,
    replacement: "$1=[REDACTED]",
  },
  // JSON fields containing secret keys
  {
    pattern:
      /("(?:api_?key|authorization|x-api-key|x-hargent-bridge-token|secret|token|password)"\s*:\s*")([^"]+)(")/gi,
    replacement: "$1[REDACTED]$3",
  },
  // Private key PEM blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
];

export function redactSecrets(input: string, extraLiterals: readonly string[] = []): string {
  let out = input;
  for (const literal of extraLiterals) {
    if (literal && literal.length >= 6) {
      out = out.split(literal).join("[REDACTED]");
    }
  }
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function truncateSanitized(
  input: string,
  maxChars = 1200,
  extraLiterals: readonly string[] = [],
): string {
  const clean = redactSecrets(input, extraLiterals).trim();
  if (clean.length <= maxChars) return clean;
  const half = Math.max(100, Math.floor((maxChars - 32) / 2));
  return `${clean.slice(0, half)}\n...[truncated ${clean.length - maxChars} chars]...\n${clean.slice(-half)}`;
}

export function sanitizeUnknown(value: unknown, extraLiterals: readonly string[] = [], depth = 0): unknown {
  if (depth > 5) return "[max-depth]";
  if (typeof value === "string") {
    return truncateSanitized(value, 600, extraLiterals);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => sanitizeUnknown(item, extraLiterals, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(api_?key|authorization|secret|token|password|cookie|credential)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeUnknown(v, extraLiterals, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".env.test",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "auth.json",
  "credentials.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
]);

/**
 * Returns true for relative paths that may contain credentials or secrets and must
 * never be copied into a controlled sandbox workspace or included in exported logs/patches.
 */
export function isSensitiveRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const base = segments[segments.length - 1]!.toLowerCase();

  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    return false;
  }
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) {
    return true;
  }
  if (segments.some((seg) => seg === ".ssh" || seg === ".hargent-holdout" || seg === ".hargent-private")) {
    return true;
  }
  return false;
}
