/**
 * Domain 1 — Delivery Semantics (`@hargent/core`, zero SDK deps, zero repo hardcoding).
 * Generically discovers repository delivery contracts from standard workspace artifacts
 * and deterministically audits candidate deliveries.
 */

import type { VerificationCategory } from "./evidence-validity.js";
import type { EvidenceFreshnessReport } from "./verification.js";

export interface RepoPolicySources {
  readonly guidelinesText?: string; readonly promptText?: string; readonly hasDocsMakefile?: boolean;
  readonly editorConfigText?: string; readonly flake8OrSetupCfgText?: string;
  readonly pyprojectTomlText?: string; readonly packageJsonText?: string;
}

/** Hosts supply a confined reader and any separately trusted rules. */
export function discoverRepoPolicyFiles(
  read: (relativePath: string, maxChars: number) => string | undefined,
  promptText?: string,
  trustedRules?: string,
): RepoPolicySources {
  const guides = ["CONTRIBUTING.md", "CONTRIBUTING.rst", "CONTRIBUTING.txt", "CONTRIBUTING",
    ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md", "AGENTS.md"];
  return {
    guidelinesText: [trustedRules, ...guides.map(file => read(file, 24_000))].filter(Boolean).join("\n\n") || undefined,
    promptText,
    hasDocsMakefile: ["docs/Makefile", "doc/Makefile"].some(file => read(file, 0) !== undefined),
    editorConfigText: read(".editorconfig", 8_000),
    flake8OrSetupCfgText: read(".flake8", 8_000) ?? read("setup.cfg", 8_000),
    pyprojectTomlText: read("pyproject.toml", 16_000),
    packageJsonText: read("package.json", 16_000),
  };
}

const HUMAN_POLICY = {
  AI_DISCLOSURE: /\bdisclos\w*\b[^.\n]{0,60}\bAI\b|\bAI\b[^.\n]{0,40}\bdisclos/i,
  SELF_REPORT: /\bself-report\b/i,
  PR_PROSE: /\b(?:PR|pull[ -]request)\s+(?:title|body|description|template)\b|\brelease[ -]notes?\b/i,
};

export interface DeliveryContract {
  readonly docLineWidthLimit: number | null; readonly commitBodyLineLimit: number | null;
  readonly commitSubjectLineLimit: number | null; readonly requireUnitTestOnCodeChange: boolean;
  readonly requireDocsBuildOnDocsChange: boolean; readonly docsBuildHint: string | null;
  readonly requireQualityCheckOnCodeChange: boolean; readonly qualityCommandHint: string | null;
  readonly requireDoctestOnCodeChange: boolean; readonly doctestCommandHint: string | null;
  readonly requireCommit: boolean; readonly requireNonDefaultBranch: boolean;
  readonly humanOnly: readonly string[];
}

export interface DeliveryAuditInput {
  readonly contract: DeliveryContract; readonly changedFiles: readonly string[];
  readonly addedDiffText: string; readonly commitSubject?: string | null;
  readonly commitBody?: string | null; readonly currentBranch?: string | null;
  readonly hasCommit: boolean;
  readonly freshness: EvidenceFreshnessReport;
}

export type DeliveryFindingSeverity = "blocking" | "advisory";
export interface DeliveryFinding { readonly code: string; readonly severity: DeliveryFindingSeverity; readonly message: string; readonly actionHint: string; readonly classification?: "human_only"; }
export interface DeliveryAuditResult {
  readonly passed: boolean; readonly blockingFindings: readonly DeliveryFinding[];
  readonly advisoryFindings: readonly DeliveryFinding[]; readonly requiredVerificationCategories: readonly VerificationCategory[];
}

const DOC_FILE_RE = /(?:^|\/)(?:docs?\/.*\.(?:rst|txt|md|mdx)|README\.(?:md|rst|txt)|CHANGELOG\.md)$/i;
const PY_FILE_RE = /\.py$/i;
const CODE_FILE_RE = /\.(?:py|ts|tsx|js|jsx|go|rs|java|c|cc|cpp|h|hpp)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?\/|__tests__\/|.*(?:\.test|_test|test_.*)\.[a-z]+$)/i;

function parseIntInRange(m: RegExpMatchArray | null, min: number, max: number): number | null {
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function firstBacktickCmd(text: string, re: RegExp): string | null {
  return text.match(re)?.[1]?.trim() || null;
}

/** Generically derives a `DeliveryContract` without any repo-name conditionals. */
export function discoverDeliveryContract(sources: RepoPolicySources): DeliveryContract {
  const guide = sources.guidelinesText ?? "";
  const prompt = sources.promptText ?? "";
  const combined = `${guide}\n${prompt}`;

  const docLineWidthLimit =
    parseIntInRange(guide.match(/wrap\s+(?:documentation|docs|comments|docstrings)[^.\n]{0,60}?\bat\s+(\d+)\s*char/i), 60, 120) ??
    parseIntInRange(guide.match(/(?:documentation|docstrings|prose|comments)[^.\n]{0,50}?(?:no longer than|<=|≤|limit(?:ed)? to|max(?:imum)?(?: of)?)\s*(\d+)\s*char/i), 60, 120);

  const commitBodyLineLimit =
    parseIntInRange(guide.match(/commit[\s-]message\s+body[^.\n]{0,50}?(?:no longer than|<=|≤|at|to|limit)\s*(\d+)\s*char/i), 60, 100) ??
    parseIntInRange(guide.match(/(?:wrap|limit)\s+commit\s+(?:message\s+)?(?:body|lines?)[^.\n]{0,30}?(\d+)\s*char/i), 60, 100);

  const commitSubjectLineLimit =
    parseIntInRange(guide.match(/commit\s+(?:subject|summary|first\s+line)[^.\n]{0,40}?(\d+)\s*char/i), 50, 100);

  const mentionsMakeHtml = /\bmake(?:\.bat)?\s+html\b|\bsphinx-build\b/i.test(guide);
  const requireDocsBuildOnDocsChange = Boolean(sources.hasDocsMakefile || mentionsMakeHtml);
  const docsBuildHint = /\bmake\s+html\b/i.test(guide)
    ? "make html (in docs/)"
    : /\bsphinx-build\b/i.test(guide)
      ? "sphinx-build"
      : sources.hasDocsMakefile ? "make html (in docs/)" : null;

  const explicitQualityCmd =
    firstBacktickCmd(guide, /`([^`\n]*(?:bin\/test\s+quality|flake8|ruff\s+check|pylint|eslint|black\s+--check|pre-commit)[^`\n]*)`/i) ??
    (sources.packageJsonText && /"lint"\s*:/.test(sources.packageJsonText) ? "run project lint script" : null);
  const requireQualityCheckOnCodeChange = Boolean(
    explicitQualityCmd || /\b(?:bin\/test\s+quality|quality\s+checks?|flake8|ruff\s+check|pre-commit)\b/i.test(guide),
  );

  const explicitDoctestCmd = firstBacktickCmd(guide, /`([^`\n]*(?:bin\/doctest|doctest)[^`\n]*)`/i);
  const requireDoctestOnCodeChange = Boolean(
    explicitDoctestCmd || /\bboth\b[^.\n]{0,60}\bdoctest\b|\brun\b[^.\n]{0,40}\bdoctest\b/i.test(guide),
  );

  const forbidCommit = /\b(?:do\s+not|don't|never|must\s+not|forbid(?:den)?)\b[^.\n]{0,45}\b(?:run\s+git\s+commit|git\s+commit|create\s+(?:a\s+)?(?:real\s+)?(?:git\s+)?commit|commit\s+(?:your\s+)?changes?)\b/i.test(prompt);
  const requireCommit =
    !forbidCommit &&
    /\b(?:create|make|produce|stage\s+and)\b[^.\n]{0,35}\b(?:git\s+)?commit\b|\bactual\s+git\s+commit\b|\breal\s+git\s+commit\b/i.test(prompt);

  const requireNonDefaultBranch =
    /\b(?:do\s+not|never|don't)\b[^.\n]{0,60}\b(?:commit|work|make\s+changes)\b[^.\n]{0,40}\b(?:on|directly\s+(?:on|to))\s+(?:the\s+)?(?:`?master`?|`?main`?)|\bgit\s+(?:checkout\s+-b|switch\s+-c)\b/i.test(guide);

  const requireUnitTestOnCodeChange = Boolean(
    /\b(?:tests?|testing|pytest|vitest|jest|unittest)\b/i.test(guide) || requireCommit || requireQualityCheckOnCodeChange || requireDoctestOnCodeChange ||
      /\b(?:run\s+(?:the\s+)?(?:relevant\s+)?(?:unit\s+)?tests?|pytest|runtests\.py|bin\/test|vitest|jest|bun\s+test|go\s+test|cargo\s+test|npm\s+test|pnpm\s+test|verification\s+command)\b/i.test(prompt),
  );

  return {
    docLineWidthLimit, commitBodyLineLimit, commitSubjectLineLimit, requireUnitTestOnCodeChange,
    requireDocsBuildOnDocsChange, docsBuildHint, requireQualityCheckOnCodeChange, qualityCommandHint: explicitQualityCmd,
    requireDoctestOnCodeChange, doctestCommandHint: explicitDoctestCmd, requireCommit, requireNonDefaultBranch,
    humanOnly: Object.entries(HUMAN_POLICY).filter(([, pattern]) => pattern.test(combined)).map(([code]) => code),
  };
}

export function computeRequiredVerificationCategories(
  contract: DeliveryContract,
  changedFiles: readonly string[],
): VerificationCategory[] {
  if (changedFiles.length === 0) return [];
  const hasDocs = changedFiles.some((f) => DOC_FILE_RE.test(f));
  const hasCode = changedFiles.some((f) => CODE_FILE_RE.test(f));
  const hasProdCode = changedFiles.some((f) => CODE_FILE_RE.test(f) && !TEST_FILE_RE.test(f));
  const req: VerificationCategory[] = [];
  if (hasCode && contract.requireUnitTestOnCodeChange) req.push("unit_test");
  if (hasCode && contract.requireQualityCheckOnCodeChange) req.push("quality_lint");
  if (hasProdCode && contract.requireDoctestOnCodeChange) req.push("doctest");
  if (hasDocs && contract.requireDocsBuildOnDocsChange) req.push("docs_build");
  return req;
}

/**
 * Checks added docs prose (including RST directive prose indented 3–4 spaces) and Python prose
 * comments against `limit`, while accurately skipping fenced/RST code blocks, URLs, tables, and headings.
 */
function findOverlongAddedDocLines(diffText: string, limit: number): Array<{ file: string; length: number }> {
  const hits: Array<{ file: string; length: number }> = [];
  let currentFile = "";
  let inFence = false;
  let rstCodeIndent: number | null = null;
  for (const rawLine of diffText.split("\n")) {
    const fm = rawLine.match(/^\+\+\+\s+b\/(.+)$/);
    if (fm?.[1]) { currentFile = fm[1].trim(); inFence = false; rstCodeIndent = null; continue; }
    if (!currentFile || rawLine.startsWith("+++") || rawLine.startsWith("---") || rawLine.startsWith("@@")) {
      if (rawLine.startsWith("@@")) { inFence = false; rstCodeIndent = null; }
      continue;
    }
    const isAdded = rawLine.startsWith("+");
    const isContext = rawLine.startsWith(" ");
    if (!isAdded && !isContext) continue;
    const content = rawLine.slice(1);
    const indent = content.match(/^(\s*)/)?.[1]?.length ?? 0;

    if (DOC_FILE_RE.test(currentFile)) {
      if (/^\s*```/.test(content)) { inFence = !inFence; continue; }
      if (rstCodeIndent !== null && content.trim().length > 0 && indent <= rstCodeIndent) rstCodeIndent = null;
      if (/^\s*\.\.\s+(?:code-block|code|sourcecode|parsed-literal|console|highlight)::/i.test(content) ||
          (!/^\s*\.\.\s/.test(content) && /::\s*$/.test(content))) {
        rstCodeIndent = indent;
        continue;
      }
      if (!isAdded || inFence || rstCodeIndent !== null) continue;
      if (/^\s*\.\.\s|https?:\/\/|^\s*[|+=~^*-]{3,}|^#+\s|^\s*:[a-zA-Z0-9_-]+:/.test(content)) continue;
      if (content.length > limit) {
        hits.push({ file: currentFile, length: content.length });
        if (hits.length >= 6) break;
      }
    } else if (isAdded && PY_FILE_RE.test(currentFile)) {
      if (/^\s*#\s+\S/.test(content) && !/https?:\/\/|#\s*(?:noqa|type:|pragma:|pylint:)/i.test(content) && content.length > limit) {
        hits.push({ file: currentFile, length: content.length });
        if (hits.length >= 6) break;
      }
    }
  }
  return hits;
}

function findTestWeakeningSignals(diffText: string): string[] {
  const issues: string[] = [];
  let cur = "", rem = 0, add = 0, skips = 0;
  const flush = () => {
    if (!cur || !TEST_FILE_RE.test(cur)) return;
    if (skips > 0) issues.push(`${cur}: added ${skips} test skip marker(s)`);
    else if (rem > 0 && add === 0) issues.push(`${cur}: deleted ${rem} assertion line(s) without replacement`);
  };
  for (const line of diffText.split("\n")) {
    const fm = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (fm?.[1]) { flush(); cur = fm[1].trim(); rem = 0; add = 0; skips = 0; continue; }
    if (!cur || !TEST_FILE_RE.test(cur)) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const b = line.slice(1);
      if (/(?:@(?:unittest|pytest\.mark)\.skip|\bpytest\.skip\s*\(|\b(?:it|test|describe)\.skip\s*\(|\bt\.Skip\s*\()/.test(b)) skips += 1;
      if (/\b(?:assert\w*|expect\s*\(|self\.assert\w*)\b/.test(b)) add += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      if (/\b(?:assert\w*|expect\s*\(|self\.assert\w*)\b/.test(line.slice(1))) rem += 1;
    }
  }
  flush();
  return issues;
}

/** Deterministically audits a candidate delivery; never blocks read-only turns. */
export function auditDelivery(input: DeliveryAuditInput): DeliveryAuditResult {
  const { contract, changedFiles } = input;
  const requiredVerificationCategories = computeRequiredVerificationCategories(contract, changedFiles);
  if (changedFiles.length === 0) {
    return { passed: true, blockingFindings: [], advisoryFindings: [], requiredVerificationCategories: [] };
  }

  const blocking: DeliveryFinding[] = [];
  const advisory = contract.humanOnly.map((code): DeliveryFinding => ({
    code, severity: "advisory", classification: "human_only",
    message: "This contribution guideline requires human review.",
    actionHint: "Review the repository guidance before submission.",
  }));

  const weakening = findTestWeakeningSignals(input.addedDiffText);
  if (weakening.length > 0) {
    blocking.push({ code: "TEST_WEAKENING_DETECTED", severity: "blocking", message: `Potential test weakening detected: ${weakening.slice(0, 3).join("; ")}.`, actionHint: "Restore removed assertions or skip markers so tests genuinely validate behavior." });
  }

  for (const cat of input.freshness.missingCategories) {
    const hint =
      cat === "docs_build" ? `Run ${contract.docsBuildHint ?? "docs build"} to verify modified docs build cleanly.` :
      cat === "quality_lint" ? `Run ${contract.qualityCommandHint ?? "the repository quality/lint check"} after your latest edit.` :
      cat === "doctest" ? `Run ${contract.doctestCommandHint ?? "doctests"} on modified modules after your latest edit.` :
      "Run the relevant unit test suite after your latest edit.";
    blocking.push({ code: `MISSING_VERIFICATION_${cat.toUpperCase()}`, severity: "blocking", message: `Required verification '${cat}' was never run for modified files.`, actionHint: hint });
  }
  for (const cat of input.freshness.staleCategories) {
    blocking.push({ code: `STALE_VERIFICATION_${cat.toUpperCase()}`, severity: "blocking", message: `Verification '${cat}' ran before the latest edit and is stale.`, actionHint: `Re-run '${cat}' after your latest file edit.` });
  }
  for (const cat of input.freshness.failedCategories) {
    blocking.push({ code: `FAILED_VERIFICATION_${cat.toUpperCase()}`, severity: "blocking", message: `Latest '${cat}' run failed after your last edit.`, actionHint: `Fix the failure and re-run '${cat}' until exit 0.` });
  }

  if (contract.docLineWidthLimit !== null) {
    const overlong = findOverlongAddedDocLines(input.addedDiffText, contract.docLineWidthLimit);
    if (overlong.length > 0) {
      const sample = overlong.map((h) => `${h.file} (${h.length} chars)`).join(", ");
      blocking.push({ code: "DOC_LINE_WIDTH_EXCEEDED", severity: "blocking", message: `Added docs/comment prose exceeds ${contract.docLineWidthLimit}-char limit: ${sample}.`, actionHint: `Wrap added documentation and prose comment lines to <= ${contract.docLineWidthLimit} chars.` });
    }
  }

  if (contract.requireCommit && !input.hasCommit) {
    blocking.push({ code: "MISSING_GIT_COMMIT", severity: "blocking", message: "Submission requires a real git commit ahead of base HEAD.", actionHint: "Stage intended files and create a clean git commit." });
  }
  if (input.hasCommit && contract.requireNonDefaultBranch && (input.currentBranch === "master" || input.currentBranch === "main")) {
    blocking.push({ code: "COMMIT_ON_DEFAULT_BRANCH", severity: "blocking", message: `Commit was created directly on default branch '${input.currentBranch}'.`, actionHint: "Create and switch to a feature branch (e.g. 'git checkout -b fix-issue') before committing." });
  }
  if (input.hasCommit && contract.commitSubjectLineLimit !== null && input.commitSubject && input.commitSubject.length > contract.commitSubjectLineLimit) {
    blocking.push({ code: "COMMIT_SUBJECT_LINE_WIDTH_EXCEEDED", severity: "blocking", message: `Commit subject line is ${input.commitSubject.length} chars (limit ${contract.commitSubjectLineLimit}).`, actionHint: `Amend commit subject to <= ${contract.commitSubjectLineLimit} chars.` });
  }
  if (input.hasCommit && contract.commitBodyLineLimit !== null && input.commitBody) {
    const badLine = input.commitBody.split("\n").find((l) => l.length > contract.commitBodyLineLimit! && !/https?:\/\/|^[A-Za-z-]+:\s/.test(l.trim()));
    if (badLine) {
      blocking.push({ code: "COMMIT_BODY_LINE_WIDTH_EXCEEDED", severity: "blocking", message: `Commit body line is ${badLine.length} chars (limit ${contract.commitBodyLineLimit}).`, actionHint: `Amend commit message wrapping body lines to <= ${contract.commitBodyLineLimit} chars.` });
    }
  }

  return { passed: blocking.length === 0, blockingFindings: blocking, advisoryFindings: advisory, requiredVerificationCategories };
}
