import { randomUUID } from "node:crypto";
import { isSensitiveRelativePath } from "./sanitize.js";

export type WriteOperation = "write" | "edit" | "delete";
export interface WriteScopeProposal {
  readonly proposedPaths?: readonly string[];
  readonly proposedGlobs?: readonly string[];
  readonly operations: readonly WriteOperation[];
  readonly rationale: string;
}
export interface HostWritePolicy {
  readonly allowGlobs: readonly string[];
  readonly denyGlobs?: readonly string[];
  /** Exact host-confirmed exceptions to defaults only. Explicit denies still win. */
  readonly confirmedPaths?: readonly string[];
}
export interface WriteContext {
  readonly taskId: string;
  readonly baseTreeSha: string;
  readonly specVersion: number;
  readonly readOnlyTurn: boolean;
}
export interface WriteAuthorizationGrant extends WriteContext {
  readonly grantId: string;
  readonly issuedAt: string;
  readonly issuedBy: "host";
  readonly operations: readonly WriteOperation[];
  readonly allowGlobs: readonly string[];
  readonly denyGlobs: readonly string[];
  /** Union of exact paths or glob predicates, each intersected with allowGlobs at use. */
  readonly effectiveAllowGlobs: readonly Readonly<{ pattern: string; literal: boolean }>[];
}

export const DEFAULT_DENY_GLOBS = Object.freeze([
  "**/.git", "**/.git/**", "**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*",
  "**/*.spec.*", "**/test_*.py", "**/*_test.go", "**/.github/**", "**/.circleci/**",
  ...["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "bun.lock", "Cargo.lock",
    "poetry.lock", "uv.lock", "Gemfile.lock", "go.sum", ".gitlab-ci.yml", "Jenkinsfile",
    ".travis.yml", "azure-pipelines.yml"].map(name => "**/" + name),
]);

export function validWritePath(rel: string): boolean {
  return !!rel && !rel.includes("\0") && !rel.includes("\\") && !isSensitiveRelativePath(rel) &&
    rel.split("/").every(p => !!p && p !== ".." && p !== "." && p.toLowerCase() !== ".git");
}

// Match complete components, including dotfiles. Only ** spans slashes. Dynamic
// programming avoids regex backtracking, and treats all non-wildcards literally.
function sequence(pattern: string[], value: string[], star: string, matches: (p: string, v: string) => boolean) {
  let row = [true];
  for (const token of pattern) {
    const next = [token === star && !!row[0]];
    for (let i = 0; i < value.length; i++) {
      next.push(token === star ? !!(next[i] || row[i + 1]) : !!row[i] && matches(token, value[i]!));
    }
    row = next;
  }
  return !!row[value.length];
}

export function matchesWriteGlob(pattern: string, rel: string): boolean {
  return sequence(pattern.split("/"), rel.split("/"), "**", (p, v) =>
    sequence([...p], [...v], "*", (a, b) => a === "?" || a === b));
}

function denied(patterns: readonly string[], rel: string) {
  // Conservative on case-insensitive filesystems.
  return patterns.some(p => matchesWriteGlob(p.toLowerCase(), rel.toLowerCase()));
}

export function issueWriteAuthorizationGrant(input: WriteContext & {
  proposal: WriteScopeProposal; hostPolicy: HostWritePolicy;
}): WriteAuthorizationGrant {
  const { taskId, baseTreeSha, specVersion, readOnlyTurn, proposal, hostPolicy } = input;
  const allowGlobs = Object.freeze([...hostPolicy.allowGlobs]);
  const paths = proposal.proposedPaths ?? [];
  const globs = proposal.proposedGlobs ?? [];
  const confirmed = !globs.length && paths.length === 1 && hostPolicy.confirmedPaths?.includes(paths[0]!);
  const denyGlobs = Object.freeze([...(confirmed ? [] : DEFAULT_DENY_GLOBS), ...(hostPolicy.denyGlobs ?? [])]);
  const effectiveAllowGlobs = Object.freeze(readOnlyTurn || !allowGlobs.length ? [] : [
    ...paths.filter(p => validWritePath(p) && !denied(denyGlobs, p) && allowGlobs.some(g => matchesWriteGlob(g, p)))
      .map(pattern => Object.freeze({ pattern, literal: true })),
    ...globs.map(pattern => Object.freeze({ pattern, literal: false })),
  ]);
  return Object.freeze({
    taskId, baseTreeSha, specVersion, readOnlyTurn, grantId: randomUUID(),
    issuedBy: "host", issuedAt: new Date().toISOString(), allowGlobs, denyGlobs, effectiveAllowGlobs,
    operations: Object.freeze([...proposal.operations]),
  });
}

export function checkWriteAuthorization(
  grant: WriteAuthorizationGrant, rel: string, operation: WriteOperation,
  current: WriteContext & { authorizations: ReadonlyMap<string, WriteAuthorizationGrant> },
): boolean {
  const issued = current.authorizations.get(grant.grantId);
  if (!issued || issued.issuedBy !== "host" || !validWritePath(rel) ||
      issued.taskId !== current.taskId || issued.baseTreeSha !== current.baseTreeSha ||
      issued.specVersion !== current.specVersion || issued.readOnlyTurn !== false || current.readOnlyTurn !== false ||
      !issued.operations.includes(operation) || denied(issued.denyGlobs, rel)) return false;
  // Only the authoritative WAL copy confers rights. A supplied ID cannot widen them.
  return issued.allowGlobs.some(g => matchesWriteGlob(g, rel)) &&
    issued.effectiveAllowGlobs.some(g => g.literal ? g.pattern === rel : matchesWriteGlob(g.pattern, rel));
}
