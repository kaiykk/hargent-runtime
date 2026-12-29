import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isSensitiveRelativePath, targetCommand, type ClauseWorkingSet, type SupplementaryOutcome,
  type TaskRecord, type TrustedAcceptanceTarget, type VerificationRecord } from "../../core/src/index.js";

// First match wins. Keep each longer literal ahead of its shorter prefix.
const runners = ["pytest", "python3 tests/runtests.py", "python3 -m unittest", "vitest", "node --test", "go test",
  "python tests/runtests.py --parallel 1", "python tests/runtests.py",
  "python -m pytest -q -p no:cacheprovider", "python -m pytest"];
const runner = (command: string) => runners.find(r => command === r || command.startsWith(r + " "));
export const checkDigest = (command: string) => createHash("sha256").update(command.trim()).digest("hex");
const terms = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(t =>
  t.length > 1 && !["tests", "test", "spec", "py", "go", "ts", "js", "src", "lib", "pytest"].includes(t));

export interface Selection {
  target?: TrustedAcceptanceTarget;
  skip?: "SKIPPED_NO_CANDIDATE" | "SKIPPED_UNSUPPORTED_RUNNER";
}

/** Discovery is host-only. Hypotheses affect sorting, never command construction. */
export function selectSibling(task: TaskRecord, changed: string[], clauses: ClauseWorkingSet[],
  retry?: VerificationRecord): Selection {
  const manifest = task.trustedManifest;
  if (!manifest?.targets.length) return { skip: "SKIPPED_NO_CANDIDATE" };
  const required = new Set(manifest.targets.map(targetCommand));
  const allowed = new Set([...required].map(runner).filter(Boolean));
  const candidates = [...(manifest.optionalTargets ?? [])];
  const { authorizedPublicTestRoot: root, authorizedRunnerTemplate: template } = manifest;
  let unsupported = false;
  if (root && template) {
    const prefix = template.replace(/ \{selector\}$/, "");
    if (!runners.includes(prefix) || !allowed.has(prefix)) unsupported = true;
    else {
      const tracked = execFileSync("git", ["ls-files", "-z", "--", root + "/"],
        { cwd: task.workspacePath, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      for (const file of tracked.split("\0")) {
        if (!file.startsWith(root + "/") || !/^[\w./-]+$/.test(file) || isSensitiveRelativePath(file) ||
            !/(?:^|\/)test_.*\.py$|(?:[._-](?:test|spec)\.[cm]?[jt]sx?|_test\.go|_test\.py)$/.test(file)) continue;
        const selector = prefix === "go test" ? "./" + file.slice(0, file.lastIndexOf("/")) :
          prefix === "python3 tests/runtests.py" ? file.slice(root.length + 1, -3).replaceAll("/", ".") : file;
        if ((prefix === "go test" && !file.endsWith(".go")) ||
            ((prefix.startsWith("python") || prefix === "pytest") && !file.endsWith(".py")) ||
            ((prefix === "node --test" || prefix === "vitest") && !/\.[cm]?[jt]sx?$/.test(file))) continue;
        candidates.push({ source: "trusted_manifest", kind: "behavioral_test", expectedOutcome: "pass",
          command: prefix, testSelector: selector, targetId: "public-" + checkDigest(file),
          clauseId: manifest.targets[0]!.clauseId });
      }
    }
  }
  const stems = new Set(changed.flatMap(f => terms(f.split("/").at(-1)!)));
  const dirs = new Set(changed.flatMap(f => terms(f.slice(0, Math.max(0, f.lastIndexOf("/"))))));
  const hypothesis = new Set(clauses.flatMap(c => terms(c.behaviorHypothesis + " " + c.expectedDistinguishingBehavior)));
  const ranked = [];
  for (const target of candidates) {
    const command = targetCommand(target);
    if (required.has(command)) continue;
    const name = runner(command);
    if (!name || !allowed.has(name)) { unsupported = true; continue; }
    if (retry) {
      if (checkDigest(command) === retry.checkDigest && command === retry.command) return { target };
      continue;
    }
    const words = new Set(terms(command.slice(name.length)));
    const hits = (set: Set<string>) => [...words].filter(w => set.has(w)).length;
    const score = hits(stems) * 2 + hits(hypothesis) +
      Number(clauses.some(c => c.authorizedPublicCheckRef === target.targetId));
    if (score) ranked.push({ target, score, proximity: hits(dirs), command });
  }
  ranked.sort((a, b) => b.score - a.score || b.proximity - a.proximity || (a.command < b.command ? -1 : 1));
  return ranked.length ? { target: ranked[0]!.target } :
    { skip: unsupported ? "SKIPPED_UNSUPPORTED_RUNNER" : "SKIPPED_NO_CANDIDATE" };
}

export function supplementaryOutcome(v: VerificationRecord): SupplementaryOutcome {
  if (!v.containerStopConfirmed || !v.snapshotCleaned || v.snapshotMismatch || v.interrupted ||
      v.postWorkspaceDigest !== v.workspaceDigest || !v.codeTreeDigest || v.postCodeTreeDigest !== v.codeTreeDigest)
    return "RECOVERY_REQUIRED";
  if (Number(v.failedTests) > 0 || v.assertionErrorDetected || (!v.timedOut && v.exitCode !== 0))
    return "FAILED_ASSERTION";
  if (v.timedOut) return "INCONCLUSIVE_TIMEOUT";
  if (!v.streamComplete) return "RECOVERY_REQUIRED";
  if (v.outcome === "failed") return "FAILED_ASSERTION";
  if (v.zeroTestsDetected || !(Number(v.passedTests) > 0) || v.failedTests !== 0) return "INCONCLUSIVE_ZERO_TESTS";
  return v.outcome === "passed" ? "PASSED" : "RECOVERY_REQUIRED";
}
