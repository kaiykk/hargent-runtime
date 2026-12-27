import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";

export type VerificationCategory =
  | "unit_test"
  | "quality_lint"
  | "doctest"
  | "docs_build"
  | "typecheck";

export interface ToolObservation {
  toolName: string;
  shellCommand?: string;
  isError: boolean;
  exitCode?: number | null;
  background?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  outputText?: string;
}

const MUTATING_TOOL_NAMES = new Set([
  "authorized_write", "authorized_edit", "authorized_delete",
  "write",
  "edit",
  "apply_patch",
  "patch",
  "str_replace",
  "str_replace_editor",
  "str_replace_based_edit_tool",
  "multi_edit",
  "create_file",
  "write_file",
  "edit_file",
  "patch_file",
]);

const EPHEMERAL_CLEANUP_RM_RE =
  /^\s*rm(?:\s+-[rRfFv]+)*((?:\s+(?:\/workspace\/)?(?:\.cache(?:\/\S*)?|docs?\/_build(?:\/\S*)?|_build(?:\/\S*)?|__pycache__(?:\/\S*)?|\.pytest_cache(?:\/\S*)?|\.mypy_cache(?:\/\S*)?|\.ruff_cache(?:\/\S*)?|\/tmp\/\S+))+)\s*$/;

const NON_EXEC_FLAGS_RE =
  /(?:^|\s)(?:--version|-V|--help|-h|--collect-only|--co|--list-tests|--dry-run)(?=\s|$)/;

const DOCS_BUILD_WARNING_RE =
  /(?:WARNING:|build finished with problems|Sphinx error|Error:|make(?:\[\d+\])?:\s*\*\*\*)/i;

const FAILURE_FALLBACK_RE =
  /(?:^|\n)\s*(?:FAILED\s*\(|DO\s+\*NOT\*\s+COMMIT|ERROR:|FAIL:|tests finished:.*\b[1-9]\d*\s+failed\b|[1-9]\d*\s+failed,|[1-9]\d*\s+fail\b|Traceback \(most recent call last\):)/i;

const SHELL_TOOLS = new Set(["bash", "shell", "exec"]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const ENV_NAME = /^[A-Za-z_]\w*$/;
const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/** Consume only recognized wrappers. Unknown env options must not expose a fake executable. */
function executable(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const head = basename(words[i]!);
    if (ASSIGNMENT.test(words[i]!)) { i++; continue; }
    if (head === "env") {
      i++;
      while (words[i]?.startsWith("-")) {
        const flag = words[i++]!;
        if (flag === "--") break;
        if (["-i", "-", "--ignore-environment", "-v", "--debug"].includes(flag)) continue;
        const name = flag === "-u" || flag === "--unset" ? words[i++] : flag.match(/^(?:-u|--unset=)(.+)$/)?.[1];
        if (!name || !ENV_NAME.test(name)) return [];
      }
    } else if (["timeout", "time", "nice", "nohup", "xvfb-run"].includes(head)) {
      i++;
      while (/^(?:-\S+|\d+[smh]?)$/.test(words[i] ?? "")) i++;
    } else if (head === "npx" || head === "bunx") {
      i++;
      while (/^(?:--yes|-y|--no-install|--quiet|-q|--bun)$/.test(words[i] ?? "")) i++;
    } else if ((head === "uv" || head === "poetry") && words[i + 1] === "run") {
      i += 2;
      while (/^--(?:frozen|no-sync|offline|quiet)$/.test(words[i] ?? "")) i++;
    } else if ((head === "pnpm" || head === "yarn") && words[i + 1] === "exec") {
      i += 2;
    } else break;
  }
  return words.slice(i);
}

function mutatesFiles(argv: string[]): boolean {
  const [program = "", ...args] = argv;
  const head = basename(program);
  const rest = args.join(" ");
  if (head === "git") {
    let i = 0;
    while (args[i] === "--no-pager" || args[i] === "-C") i += args[i] === "-C" ? 2 : 1;
    const sub = args[i];
    if (args.slice(i + 1).some(arg => arg === "--output" || arg.startsWith("--output="))) return true;
    if (sub === "checkout" || sub === "switch") return !["-b", "-c"].includes(args[i + 1] ?? "");
    return ["apply", "reset", "restore", "revert", "cherry-pick", "rm", "mv", "clean", "merge", "rebase"].includes(sub ?? "");
  }
  if (head === "rm") return !EPHEMERAL_CLEANUP_RM_RE.test(argv.join(" ")) || args.some(a => a.split("/").includes(".."));
  if (["mv", "cp", "touch", "mkdir", "tee"].includes(head)) return true;
  if (head === "sed" || head === "perl") return args.some(a => /^(?:-[a-z]*i|--in-place)/.test(a));
  const python = /^python(?:\d+(?:\.\d+)*)?$/.test(head);
  if (python && /open\([^)]*['"][rwa+btx]*[wa+]|write_text|write_bytes|shutil\.|os\.(?:remove|unlink|rename|replace)/.test(rest)) return true;
  const formatter = python && args[0] === "-m" ? args[1] : head;
  if (formatter === "ruff" && args.includes("--fix")) return true;
  return (["black", "isort", "prettier"].includes(formatter ?? "") || (formatter === "ruff" && args.includes("format"))) &&
    !args.some(a => ["--check", "--check-only", "--diff"].includes(a));
}

/** Lex literal argv only. Quoted separators are data. Do not credit ambiguous pipelines,
 * substitutions, or short-circuited alternatives with a successful verification. */
function parseShell(command: string) {
  const attempted = new Set<VerificationCategory>();
  let mutated = false, ambiguous = false;
  // The sandbox combines stdout and stderr. Only one runner may contribute to that output.
  let commands = 0, outputSources = 0, testSources = 0;
  let redirectTarget = "", writesFile = false;
  let stdoutRedirected = false, stderrRedirected = false, hasFdDup = false;
  let words: string[] = [];
  let word = "", quote = "", started = false;
  function endWord() {
    if (started && redirectTarget) {
      if (word !== "/dev/null" && !(word.startsWith("/tmp/") && !word.split("/").includes(".."))) writesFile = true;
      // Descriptor aliases and expanded paths do not establish a separate output file.
      const away = word === "/dev/null" || !/^\/(?:dev|proc)\/|[$*?]/.test(posix.normalize(word));
      if (redirectTarget === "1" || redirectTarget === "both") stdoutRedirected = away;
      if (redirectTarget === "2" || redirectTarget === "both") stderrRedirected = away;
      redirectTarget = "";
    } else if (started) words.push(word);
    word = "";
    started = false;
  }
  function endCommand() {
    endWord();
    const argv = executable(words);
    const categories = classifySingleSegment(argv);
    for (const category of categories) attempted.add(category);
    if (writesFile || mutatesFiles(argv)) mutated = true;
    const changeDir = argv[0] === "cd" && argv[1] !== "-";
    if (words.length && !changeDir) {
      commands++;
      const silenced = !hasFdDup && stdoutRedirected && (stderrRedirected || argv[0] === "echo");
      if (!silenced) {
        outputSources++;
        if (categories.includes("unit_test") || categories.includes("doctest")) testSources++;
      }
    }
    if (redirectTarget) ambiguous = true;
    redirectTarget = "";
    stdoutRedirected = stderrRedirected = hasFdDup = writesFile = false;
    words = [];
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== "'" && ch === "\\") {
      const next = command[++i];
      if (!next) { ambiguous = true; break; }
      if (next !== "\n") { word += next; started = true; }
      continue;
    }
    if (quote !== "'" && (ch === "`" || (ch === "$" && command[i + 1] === "("))) {
      mutated = ambiguous = true;
    }
    if (quote) {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (!started && ch === "#") {
      const newline = command.indexOf("\n", i);
      if (newline < 0) break;
      i = newline - 1;
    } else if (ch === "<" && command[i + 1] === "(") {
      ambiguous = true;
    } else if (ch === ">" || (ch === "&" && command[i + 1] === ">")) {
      const fd = ch === "&" ? "both" : /^\d+$/.test(word) ? word : "1";
      if (fd !== "both" && word === fd) started = false;
      endWord();
      if (ch === "&") i++;
      if (command[i + 1] === ">") i++;
      const duplicate = command.slice(i + 1).match(/^&\s*\d+(?=$|[\s;&|<>])/);
      if (duplicate) {
        hasFdDup = true;
        if (fd === "1") stdoutRedirected = false;
        if (fd === "2") stderrRedirected = false;
        i += duplicate[0].length;
      } else {
        if (command[i + 1] === "(") ambiguous = true;
        redirectTarget = fd;
      }
    } else if (";&|\n".includes(ch)) {
      endCommand();
      if (ch === "&" && command[i + 1] === "&") i++;
      else if (command.slice(i + 1).trim() || ch === "&") ambiguous = true;
    } else if (/\s/.test(ch)) endWord();
    else {
      word += ch;
      started = true;
    }
  }
  endCommand();
  const literal = !quote && !ambiguous;
  const attemptedCategories = [...attempted];
  return {
    mutated, attemptedCategories,
    categories: literal && !mutated && commands === 1 ? attemptedCategories : [],
    canReportTests: literal && outputSources === 1 && testSources === 1,
  };
}

export function observeToolAction(toolName: string, shellCommand?: string) {
  const name = toolName.trim().toLowerCase();
  if (SHELL_TOOLS.has(name) && shellCommand) return parseShell(shellCommand.trim());
  return { mutated: MUTATING_TOOL_NAMES.has(name), attemptedCategories: [], categories: [], canReportTests: false };
}

export function isMutatingToolAction(toolName: string, shellCommand?: string): boolean {
  return observeToolAction(toolName, shellCommand).mutated;
}

export function classifyVerificationCategories(command: string): VerificationCategory[] {
  return parseShell(command.trim()).categories;
}

function classifySingleSegment(tokens: string[]): VerificationCategory[] {
  if (!tokens.length || tokens.some(arg => NON_EXEC_FLAGS_RE.test(arg))) return [];
  const head = basename(tokens[0]!).toLowerCase();
  // A quoted script or path containing spaces is a single argument, never a list of flags.
  const rest = tokens.slice(1).map(arg => /\s/.test(arg) ? "_" : arg).join(" ");
  const isPython = /^python(?:\d+(?:\.\d+)*)?$/.test(head);
  if (isPython && tokens.includes("-c")) return [];
  const isPkgRunner = ["npm", "pnpm", "yarn", "bun", "uv", "poetry"].includes(head);

  const cats: VerificationCategory[] = [];
  if (
    (isPython && /^(?:-\S+\s+)*(?:bin\/test\s+quality\b|-m\s+(?:flake8|ruff\s+check|pylint|black\s+--check|isort\s+--check))/.test(rest)) ||
    /^(?:flake8|pylint|eslint|oxlint|pre-commit|golangci-lint|clippy)$/.test(head) ||
    (head === "ruff" && /^\s*check\b/.test(rest)) ||
    (head === "biome" && /^\s*check\b/.test(rest)) ||
    ((head === "black" || head === "isort" || head === "prettier") && /--check\b/.test(rest)) ||
    (/(?:^|\/)bin\/test$/.test(tokens[0]!) && tokens[1] === "quality") ||
    (isPkgRunner && /^(?:run\s+)?lint\b/.test(rest)) ||
    (head === "cargo" && /^clippy\b/.test(rest))
  ) {
    cats.push("quality_lint");
  }

  if (
    (isPython && /^(?:-\S+\s+)*(?:(?:\.\/)?bin\/doctest\b|-m\s+doctest\b|-m\s+pytest\b.*--doctest-modules)/.test(rest)) ||
    head === "doctest" ||
    (head === "pytest" && /--doctest-modules\b/.test(rest)) ||
    /(?:^|\/)bin\/doctest$/.test(tokens[0] ?? "")
  ) {
    cats.push("doctest");
  }

  if (
    ((head === "make" || head === "make.bat") && /\bhtml\b/.test(rest)) ||
    head === "sphinx-build" ||
    (isPython && /^-m\s+sphinx\b/.test(rest)) ||
    (head === "mkdocs" && /^build\b/.test(rest))
  ) {
    cats.push("docs_build");
  }

  if (
    head === "tsc" || head === "tsgo" || head === "mypy" || head === "pyright" ||
    (isPython && /^-m\s+(?:mypy|pyright)\b/.test(rest)) ||
    (isPkgRunner && /^(?:(?:exec|run)\s+)?(?:typecheck|tsc|tsgo)\b/.test(rest)) ||
    (head === "cargo" && /^check\b/.test(rest)) ||
    (head === "go" && /^vet\b/.test(rest))
  ) {
    cats.push("typecheck");
  }

  if (
    !cats.includes("quality_lint") &&
    !cats.includes("doctest") &&
    (
      head === "pytest" || head === "vitest" || head === "jest" || head === "tox" || head === "nox" ||
      /(?:^|\/)(?:runtests\.py|bin\/test)$/.test(tokens[0] ?? "") ||
      (isPython && /^(?:-\S+\s+)*(?:(?:\S*\/)?runtests\.py\b|(?:\.\/)?bin\/test(?!\s+quality\b)|-m\s+(?:pytest|unittest)\b)/.test(rest)) ||
      (head === "node" && /^(?:--\S+\s+)*--test(?:\s|$)/.test(rest)) ||
      (head === "go" && /^test\b/.test(rest)) ||
      (head === "cargo" && /^test\b/.test(rest)) ||
      (isPkgRunner && /^(?:(?:exec|run)\s+)?(?:test|vitest|jest)\b/.test(rest))
    )
  ) {
    cats.push("unit_test");
  }

  return cats;
}

const ZERO_TEST_PATTERNS: RegExp[] = [
  /no test files found/i,
  /collected\s+0\s+items/i,
  /ran\s+0\s+tests/i,
  /0\s+tests?\s+ran/i,
  /\[no test files\]/i,
  /no tests found/i,
  /no tests ran/i,
  /Test Files\s+0\b/i,
  /^\s*tests\s+0\s*$/im,
  /^\s*0 passed\s*$/im,
];

function parsePrefixedNonNegInt(line: string, prefix: string, key: string): number | null {
  const head = `${prefix} ${key} `;
  if (!line.startsWith(head)) return null;
  const rest = line.slice(head.length).trimEnd();
  if (!/^\d+$/.test(rest)) return null;
  return Number(rest);
}

function parsePrefixedDurationMs(line: string, prefix: string): number | null {
  const head = `${prefix} duration_ms `;
  if (!line.startsWith(head)) return null;
  const rest = line.slice(head.length).trimEnd();
  if (!/^\d+(?:\.\d+)?$/.test(rest)) return null;
  const value = Number(rest);
  return Number.isFinite(value) ? value : null;
}

/**
 * Conservatively parses complete summary blocks emitted by Node.js native `node --test`
 * (`spec` reporter with `ℹ` prefix, default on Node 23+/24+; and `tap` reporter with `#` prefix,
 * default on Node 20 non-TTY).
 *
 * Requires:
 * 1. A contiguous block with a single consistent prefix (`ℹ` or `#`) containing the official
 *    Node summary fields in order: tests, [suites], pass, fail, cancelled, skipped, todo, duration_ms.
 * 2. Arithmetic coherence: pass + fail + cancelled + skipped + todo === tests.
 * 3. Cancelled tests are counted as failures so wrapper exit-0 cannot hide cancelled/timed-out tests.
 *
 * Falls back to classic TAP 13/14 minimal summary (`# tests`, `# pass`, `# fail`) ONLY when
 * an explicit `TAP version 13|14` header precedes the contiguous 3-line block and `pass + fail <= tests`.
 * Isolated fragments (`# pass 1`, `ℹ pass 1`, truncated blocks, mixed prefixes) return null so
 * they stay `command_only`.
 */
function parseNodeTestSummary(cleanOutput: string): { passed: number; failed: number } | null {
  const lines = cleanOutput.split("\n");

  // Primary: complete contiguous Node `node --test` summary block (`ℹ` spec or `#` tap)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const startLine = lines[i]!;
    let prefix: "ℹ" | "#" | null = null;
    let tests: number | null = null;

    if (startLine.startsWith("ℹ tests ")) {
      prefix = "ℹ";
      tests = parsePrefixedNonNegInt(startLine, "ℹ", "tests");
    } else if (startLine.startsWith("# tests ")) {
      prefix = "#";
      tests = parsePrefixedNonNegInt(startLine, "#", "tests");
    }
    if (prefix === null || tests === null) continue;

    let cursor = i + 1;
    // `suites` is emitted by Node >= 20; optional only when all other 7 Node summary lines are present.
    if (cursor < lines.length && lines[cursor]!.startsWith(`${prefix} suites `)) {
      if (parsePrefixedNonNegInt(lines[cursor]!, prefix, "suites") === null) continue;
      cursor += 1;
    }

    if (cursor + 5 >= lines.length) continue;
    const pass = parsePrefixedNonNegInt(lines[cursor]!, prefix, "pass");
    const fail = parsePrefixedNonNegInt(lines[cursor + 1]!, prefix, "fail");
    const cancelled = parsePrefixedNonNegInt(lines[cursor + 2]!, prefix, "cancelled");
    const skipped = parsePrefixedNonNegInt(lines[cursor + 3]!, prefix, "skipped");
    const todo = parsePrefixedNonNegInt(lines[cursor + 4]!, prefix, "todo");
    const durationMs = parsePrefixedDurationMs(lines[cursor + 5]!, prefix);

    if (
      pass === null ||
      fail === null ||
      cancelled === null ||
      skipped === null ||
      todo === null ||
      durationMs === null
    ) {
      continue;
    }

    if (pass + fail + cancelled + skipped + todo !== tests) {
      continue;
    }

    return {
      passed: pass,
      failed: fail + cancelled,
    };
  }

  // Secondary: explicit TAP 13/14 minimal summary block (`TAP version 13|14` + contiguous `# tests`/`# pass`/`# fail`).
  // Narrowed conservatively:
  // - If `# fail > 0` or an immediately following `# cancelled > 0` is present, ALWAYS report failure.
  // - Otherwise accept ONLY an exact-balance 3-line minimal TAP block (`pass + fail === tests`)
  //   with NO trailing truncated Node summary counter lines (`# cancelled`/`# skipped`/`# todo`).
  let firstTapHeaderIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^TAP version 1[34]\s*$/.test(lines[i]!)) {
      firstTapHeaderIdx = i;
      break;
    }
  }
  if (firstTapHeaderIdx >= 0) {
    for (let i = lines.length - 3; i > firstTapHeaderIdx; i -= 1) {
      const tests = parsePrefixedNonNegInt(lines[i]!, "#", "tests");
      if (tests === null) continue;
      const pass = parsePrefixedNonNegInt(lines[i + 1]!, "#", "pass");
      const fail = parsePrefixedNonNegInt(lines[i + 2]!, "#", "fail");
      if (pass === null || fail === null) continue;

      const nextLine = i + 3 < lines.length ? lines[i + 3]! : "";
      const cancelled = parsePrefixedNonNegInt(nextLine, "#", "cancelled");
      if (cancelled !== null && cancelled > 0) {
        return { passed: pass, failed: fail + cancelled };
      }
      if (fail > 0) {
        return { passed: pass, failed: fail };
      }
      const hasTrailingPartialNodeCounter =
        cancelled !== null ||
        parsePrefixedNonNegInt(nextLine, "#", "skipped") !== null ||
        parsePrefixedNonNegInt(nextLine, "#", "todo") !== null;
      if (hasTrailingPartialNodeCounter) {
        continue;
      }
      if (pass + fail !== tests) {
        continue;
      }
      return { passed: pass, failed: fail };
    }
  }

  return null;
}

/**
 * Conservatively parses Go `go test` summary lines per `cmd/go/internal/test` format:
 * - `ok   <pkg> <dur|(cached)>` without `[no tests to run]`/`[no test files]` -> passing package
 * - `ok   <pkg> <dur|(cached)> [no tests to run]` or `?   <pkg> [no test files]` -> zero-test package
 * - `FAIL <pkg> ...` -> failing package
 *
 * When top-level verbose `--- PASS:` / `--- FAIL:` / `--- SKIP:` lines accompany package summary
 * lines, reports those per-test counts (so all-skipped verbose runs report 0 passed -> `no_tests`).
 * When only non-verbose package summary lines exist, reports a conservative lower bound (1 for
 * passing packages, 0 when all packages have no tests) rather than inflating test-case counts by
 * the number of packages.
 */
function parseGoTestSummary(cleanOutput: string): { passed: number; failed: number } | null {
  const lines = cleanOutput.split("\n");
  let passedPkgs = 0;
  let emptyPkgs = 0;
  let failedPkgs = 0;
  let verbosePassed = 0;
  let verboseFailed = 0;
  let verboseSkipped = 0;

  for (const line of lines) {
    if (/^ok\s+\S+\s+(?:[0-9.]+s|\(cached\))(?:\s|$)/.test(line)) {
      if (/\[no tests to run\]|\[no test files\]/i.test(line)) {
        emptyPkgs += 1;
      } else {
        passedPkgs += 1;
      }
      continue;
    }
    if (/^\?\s+\S+\s+\[no test files\]/i.test(line)) {
      emptyPkgs += 1;
      continue;
    }
    if (/^FAIL\s+\S+/.test(line)) {
      failedPkgs += 1;
      continue;
    }
    if (/^--- PASS:\s+\S+/.test(line)) {
      verbosePassed += 1;
      continue;
    }
    if (/^--- FAIL:\s+\S+/.test(line)) {
      verboseFailed += 1;
      continue;
    }
    if (/^--- SKIP:\s+\S+/.test(line)) {
      verboseSkipped += 1;
    }
  }

  if (passedPkgs === 0 && emptyPkgs === 0 && failedPkgs === 0) {
    return null;
  }

  if (verbosePassed > 0 || verboseFailed > 0 || verboseSkipped > 0) {
    return {
      passed: verbosePassed,
      failed: Math.max(verboseFailed, failedPkgs),
    };
  }

  if (failedPkgs > 0) {
    return {
      passed: passedPkgs > 0 ? 1 : 0,
      failed: 1,
    };
  }

  if (passedPkgs > 0) {
    return { passed: 1, failed: 0 };
  }

  return { passed: 0, failed: 0 };
}

function extractTestCounts(cleanOutput: string): { passed: number | null; failed: number | null; skipped?: number } {

  // 1. Vitest / Jest summary line:
  //    "Tests  5 passed (5)"
  //    "Tests  1 failed | 4 passed (5)"
  //    "Tests  2 skipped (2)"
  //    "Tests: 2 failed, 3 passed, 5 total"
  const vitestLines = [...cleanOutput.matchAll(/^\s*Tests:?\s+(.+)$/gim)];
  for (let i = vitestLines.length - 1; i >= 0; i -= 1) {
    const line = vitestLines[i]?.[1] ?? "";
    if (!/\b(passed|failed|skipped|todo|pending|total)\b/i.test(line)) continue;
    const p = line.match(/(\d+)\s+passed/i);
    const f = line.match(/(\d+)\s+failed/i);
    const s = line.match(/(\d+)\s+(?:skipped|todo|pending)/i);
    if (p || f || s) {
      return {
        passed: p ? Number(p[1]) : 0,
        failed: f ? Number(f[1]) : 0,
      };
    }
  }

  // 2. Node native `node --test` complete summary block (`spec` `ℹ` / `tap` `#`) and explicit TAP 13/14 summary
  const nodeCounts = parseNodeTestSummary(cleanOutput);
  if (nodeCounts !== null) {
    return nodeCounts;
  }

  // 3. Rust cargo test: "test result: ok. 4 passed; 0 failed;"
  const cargoMatches = [...cleanOutput.matchAll(/test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/gi)];
  if (cargoMatches.length > 0) {
    const last = cargoMatches[cargoMatches.length - 1]!;
    return { passed: Number(last[1]), failed: Number(last[2]) };
  }

  // 4. Python unittest: "Ran 5 tests in 0.01s" followed by OK or FAILED (failures=1, errors=1)
  const unittest = cleanOutput.match(/^Ran\s+(\d+)\s+tests?\s+in\s+[^\n]*\n\s*(OK|FAILED|NO TESTS RAN)(?:\s*\(([^)]*)\))?\s*$/im);
  if (unittest) {
    const counts = new Map<string, number>();
    for (const [, label, value] of (unittest[3] ?? "").matchAll(/([\w ]+)=(\d+)/g)) {
      counts.set(label!.trim().toLowerCase(), Number(value));
    }
    const skipped = counts.get("skipped") ?? 0;
    const failed = Math.max(unittest[2]!.toUpperCase() === "FAILED" ? 1 : 0,
      (counts.get("failures") ?? 0) + (counts.get("errors") ?? 0) + (counts.get("unexpected successes") ?? 0));
    const passed = Math.max(0, Number(unittest[1]) - skipped - failed - (counts.get("expected failures") ?? 0));
    return { passed, failed, skipped };
  }

  // 5. Pytest summary line: "=== 2 failed, 3 passed in 0.12s ===" or "5 passed in 0.2s"
  const pytestSummary = [...cleanOutput.matchAll(/^=+\s*([^\n=]+?)\s+in\s+[0-9.]+s\s*=+$/gim)];
  for (let i = pytestSummary.length - 1; i >= 0; i -= 1) {
    const line = pytestSummary[i]?.[1] ?? "";
    const p = line.match(/(\d+)\s+passed/i);
    const f = line.match(/(\d+)\s+failed/i);
    const e = line.match(/(\d+)\s+errors?/i);
    if (p || f || e) {
      return {
        passed: p ? Number(p[1]) : 0,
        failed: (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0),
      };
    }
  }
  const pytestPlain = [...cleanOutput.matchAll(/^\s*(\d+\s+(?:passed|failed|error)[^\n]*)$/gim)];
  for (let i = pytestPlain.length - 1; i >= 0; i -= 1) {
    const line = pytestPlain[i]?.[1] ?? "";
    const p = line.match(/(\d+)\s+passed\b/i);
    const f = line.match(/(\d+)\s+failed\b/i);
    const e = line.match(/(\d+)\s+errors?\b/i);
    if (p || f || e) {
      return {
        passed: p ? Number(p[1]) : 0,
        failed: (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0),
      };
    }
  }

  // 6. Go test summary: package lines (`ok`/`FAIL`/`? [no test files]`) + optional top-level verbose `--- PASS:`/`--- FAIL:`
  const goCounts = parseGoTestSummary(cleanOutput);
  if (goCounts !== null) {
    return goCounts;
  }

  return { passed: null, failed: null };
}

export function parseVerificationOutput(rawOutput: string) {
  const text = stripVTControlCharacters(rawOutput).replace(/\r\n/g, "\n");
  const { passed, failed, skipped } = extractTestCounts(text);
  const counted = passed !== null || failed !== null;
  return {
    passed, failed, skipped, counted,
    zero: counted ? !passed && !failed : ZERO_TEST_PATTERNS.some(re => re.test(text)),
    embeddedFailure: /"exit_code"\s*:\s*-?[1-9]\d*\b/.test(text) || FAILURE_FALLBACK_RE.test(text),
    docsWarning: DOCS_BUILD_WARNING_RE.test(text),
  };
}
