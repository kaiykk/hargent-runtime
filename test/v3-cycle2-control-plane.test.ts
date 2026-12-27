import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CliRestrictedGateway } from "../packages/cli/src/restricted-gateway.js";
import { loadRepoPolicySources } from "../packages/cli/src/workspace-snapshot.js";
import {
  DeliveryControlPlane,
  EvidenceValidityTracker,
  ExplorationBudgetStateMachine,
  classifyVerificationCategories,
  isMutatingToolAction,
  analyzeVerificationOutput,
  discoverRepoPolicyFiles,
  discoverDeliveryContract,
} from "../packages/core/src/index.js";
import {
  apply as applyHargentDshPlugin,
  name as dshPluginName,
  type DshAgentLike,
  type DshCordisContextLike,
  type DshPostToolDecisionLike,
  type DshPreToolDecisionLike,
  type DshToolExecutionLike,
  type DshToolResultLike,
  type DshUserMessage,
} from "../packages/dsh-plugin/src/index.js";

function auditEvents(text: string) {
  return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function startMockSseUpstream(mode: "trailing_usage_after_finish" | "hang_before_finish"): Promise<{
  url: string;
  wasCompletedCleanly: () => boolean;
  wasAborted: () => boolean;
  close: () => Promise<void>;
}> {
  let completedCleanly = false;
  let aborted = false;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (mode === "trailing_usage_after_finish") {
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] },
                finish_reason: "tool_calls",
              },
            ],
          })}\n\n`,
        );
        const t = setTimeout(() => {
          if (res.destroyed || res.writableEnded) {
            aborted = true;
            return;
          }
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              choices: [],
              usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end(() => {
            completedCleanly = true;
          });
        }, 60);
        res.on("close", () => {
          if (!res.writableEnded) {
            aborted = true;
            clearTimeout(t);
          }
        });
      } else {
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "thinking..." }, finish_reason: null }],
          })}\n\n`,
        );
        res.on("close", () => {
          if (!res.writableEnded) aborted = true;
        });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        wasCompletedCleanly: () => completedCleanly,
        wasAborted: () => aborted,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe("Cycle 2 Slice 1 — CliRestrictedGateway P0 OpenAI SSE trailing-usage drain", () => {
  it("drains trailing usage + [DONE] when client closes right after finish_reason=tool_calls (0 aborts)", async () => {
    const upstream = await startMockSseUpstream("trailing_usage_after_finish");
    const audits: Array<{ event: string; details: Record<string, unknown> }> = [];
    const gw = new CliRestrictedGateway({
      upstream: {
        upstreamOpenAIBaseUrl: upstream.url,
        upstreamAnthropicBaseUrl: upstream.url,
        apiKey: "test-secret-key",
        model: "deepseek-flash",
        requiredEffort: "max",
        upstreamMode: "local_test_gateway",
      },
      onAudit: (e) => audits.push({ event: e.event, details: e.details }),
    });
    await gw.start();

    try {
      await new Promise<void>((resolve) => {
        const req = http.request(
          `${gw.getOpenAIBaseUrl()}/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${gw.getBridgeToken()}`,
              "content-type": "application/json",
            },
          },
          (res) => {
            let buf = "";
            res.on("data", (chunk) => {
              buf += chunk.toString("utf8");
              if (buf.includes('"finish_reason":"tool_calls"')) {
                res.destroy();
                req.destroy();
                resolve();
              }
            });
            res.on("error", () => resolve());
          },
        );
        req.on("error", () => resolve());
        req.write(
          JSON.stringify({
            model: "deepseek-flash",
            stream: true,
            thinking: { type: "enabled" },
            reasoning_effort: "max",
            messages: [{ role: "user", content: "hi" }],
          }),
        );
        req.end();
      });

      await new Promise((r) => setTimeout(r, 180));
      expect(upstream.wasCompletedCleanly()).toBe(true);
      expect(upstream.wasAborted()).toBe(false);
      expect(gw.getAbortedUpstreamCount()).toBe(0);
      expect(audits.some((a) => a.event === "trailing_usage_drained")).toBe(true);
      expect(audits.some((a) => a.event === "upstream_request_aborted")).toBe(false);
    } finally {
      await gw.stop();
      await upstream.close();
    }
  });

  it("still immediately aborts upstream when client disconnects BEFORE finish_reason (safety preserved)", async () => {
    const upstream = await startMockSseUpstream("hang_before_finish");
    const audits: Array<{ event: string; details: Record<string, unknown> }> = [];
    const gw = new CliRestrictedGateway({
      upstream: {
        upstreamOpenAIBaseUrl: upstream.url,
        upstreamAnthropicBaseUrl: upstream.url,
        apiKey: "test-secret-key",
        model: "deepseek-flash",
        requiredEffort: "max",
        upstreamMode: "local_test_gateway",
      },
      onAudit: (e) => audits.push({ event: e.event, details: e.details }),
    });
    await gw.start();

    try {
      await new Promise<void>((resolve) => {
        const req = http.request(
          `${gw.getOpenAIBaseUrl()}/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${gw.getBridgeToken()}`,
              "content-type": "application/json",
            },
          },
          (res) => {
            res.once("data", () => {
              res.destroy();
              req.destroy();
              resolve();
            });
            res.on("error", () => resolve());
          },
        );
        req.on("error", () => resolve());
        req.write(
          JSON.stringify({
            model: "deepseek-flash",
            stream: true,
            thinking: { type: "enabled" },
            reasoning_effort: "max",
            messages: [{ role: "user", content: "hi" }],
          }),
        );
        req.end();
      });

      await new Promise((r) => setTimeout(r, 120));
      expect(upstream.wasAborted()).toBe(true);
      expect(gw.getAbortedUpstreamCount()).toBe(1);
      expect(audits.some((a) => a.event === "upstream_request_aborted")).toBe(true);
    } finally {
      await gw.stop();
      await upstream.close();
    }
  });
});

const UNSEEN_GENERIC_GUIDELINES = `
# Generic Unseen Library Contributing Guide
- Wrap documentation, comments, and docstrings at 79 characters.
- Verify documentation builds cleanly with \`make html\`.
- Before merge, pass \`ruff check\` and run both \`pytest\` and \`pytest --doctest-modules\`.
- Every commit-message body line must be no longer than 78 characters.
- Disclose any AI tools used and what each was used for.
- Self-report any output that may fall short of contribution requirements.
- Follow the pull request template.
`;

describe("Cycle 2 Slice 2 — @hargent/core Generic 3-Domain Control Plane (True Good + Adversarial Bad + Zero False Block)", () => {
  it("discovers generic repo contracts without any repo-name hardcoding", () => {
    const contract = discoverDeliveryContract({
      guidelinesText: UNSEEN_GENERIC_GUIDELINES,
      promptText: "Create an actual git commit and submit PR.",
      hasDocsMakefile: true,
    });
    expect(contract.docLineWidthLimit).toBe(79);
    expect(contract.commitBodyLineLimit).toBe(78);
    expect(contract.requireDocsBuildOnDocsChange).toBe(true);
    expect(contract.requireQualityCheckOnCodeChange).toBe(true);
    expect(contract.qualityCommandHint).toContain("ruff check");
    expect(contract.requireDoctestOnCodeChange).toBe(true);
    expect(contract.requireCommit).toBe(true);
    expect(contract.humanOnly).toEqual(["AI_DISCLOSURE", "SELF_REPORT", "PR_PROSE"]);
  });

  it("parses quoted shell and git arguments without executing text embedded in them", () => {
    for (const cmd of [
      "env -u PYTHONPATH X='two words' python -m pytest tests",
      "MODE=quick /usr/bin/env --unset=DEBUG -- FOO='&& rm src.py' pytest -q",
      'cd "dir with spaces" && env -uHOME pnpm exec vitest run',
      'env --unset "VERBOSE" PATH="/tmp/bin:$PATH" pytest 2>&1',
    ]) {
      expect(classifyVerificationCategories(cmd), cmd).toEqual(["unit_test"]);
      expect(isMutatingToolAction("bash", cmd), cmd).toBe(false);
    }
    for (const cmd of [
      'git -C "sub dir" commit -m "fix; rm x && pytest > report"',
      "git log --format='x && pytest || cp a b'",
      "echo 'foo; pytest && touch file'",
      "env -u pytest", "env -u BAD-NAME pytest", "env --unknown pytest", "pytest '--version'",
      "echo ok || pytest", "pytest | head", "echo 'unterminated && pytest",
    ]) {
      expect(classifyVerificationCategories(cmd), cmd).toEqual([]);
      expect(isMutatingToolAction("bash", cmd), cmd).toBe(false);
    }
    for (const cmd of ["env -u DEBUG git -C 'dir name' checkout -- src", "git commit -m 'ok' && rm src.py",
      "git --no-pager -C . apply change.diff", "echo hello >src.py", "python -c \"open('src', 'w')\""]) {
      expect(isMutatingToolAction("shell", cmd), cmd).toBe(true);
    }
    expect(classifyVerificationCategories("pytest && touch src.py")).toEqual([]);
  });

  it("applies the same outcome rules to CLI checks and tool observations", () => {
    const tracker = new EvidenceValidityTracker();
    for (const [text, outcome] of [
      ["3 passed", "passed"], ["0 passed", "no_tests"], ["2 failed", "failed"],
      ['{"exit_code":2}', "failed"], ["ok", "passed"],
    ]) {
      const analysis = analyzeVerificationOutput("pytest", 0, false, text!);
      expect(analysis.outcome).toBe(outcome);
      tracker.observeToolResult({ toolName: "bash", shellCommand: "pytest", exitCode: 0, isError: false, outputText: text });
      expect(tracker.getFreshnessReport(["unit_test"]).allRequiredFreshAndPassing).toBe(text === "3 passed");
    }
    expect(analyzeVerificationOutput("env -u DEBUG echo '3 passed'", 0, false, "3 passed")).toMatchObject({
      outcome: "passed", verificationKind: "command_only", passedTests: null,
    });
    const withArtifact = "pytest && echo done > 'run report.txt'";
    expect(analyzeVerificationOutput(withArtifact, 0, false, "3 passed")).toMatchObject({
      verificationKind: "test_suite", passedTests: 3,
    });
    expect(isMutatingToolAction("bash", withArtifact)).toBe(true);
    expect(classifyVerificationCategories(withArtifact)).toEqual([]);
    expect(analyzeVerificationOutput("make html", 0, false, "WARNING: broken link").outcome).toBe("failed");
  });

  it("revokes green evidence on failed pipelines and compounds without granting passing credit", () => {
    for (const failure of [
      { shellCommand: "pytest -q | tail -1", exitCode: 1 },
      { shellCommand: "echo ok && pytest", isError: true },
      { shellCommand: "pytest && echo ok", timedOut: true },
    ]) {
      const plane = new DeliveryControlPlane({
        hostName: "test", hostEnforcement: "enforced", wallTimeoutMs: 60_000, maxAgentTurns: 10,
        policySources: { guidelinesText: "Run pytest." },
      });
      plane.afterTool({ toolName: "edit", filePath: "src/lib.py", isError: false, rawBytes: 0, outputText: "" });
      const bash = { toolName: "bash", isError: false, exitCode: 0, rawBytes: 8, outputText: "1 passed" };
      const snapshot = { changedFiles: ["src/lib.py"], addedDiffText: "", hasCommit: false };
      plane.afterTool({ ...bash, shellCommand: failure.shellCommand });
      expect(plane.evidence.getRecords()).toHaveLength(0);
      plane.afterTool({ ...bash, shellCommand: "pytest" });
      expect(plane.evaluateTurnStop(snapshot).action).toBe("allow_finish");
      plane.afterTool({ ...bash, ...failure });
      expect(plane.evidence.getFreshnessReport(["unit_test"]).failedCategories).toEqual(["unit_test"]);
      const decision = plane.evaluateTurnStop(snapshot);
      expect(decision.action).toBe("request_repair");
      expect(decision.audit.blockingFindings.map(f => f.code)).toContain("FAILED_VERIFICATION_UNIT_TEST");
    }
  });

  it("tracks multi-category verification freshness, detects stale runs after late edits, and catches embedded failures", () => {
    expect(classifyVerificationCategories("python bin/test quality")).toEqual(["quality_lint"]);
    expect(classifyVerificationCategories("python bin/doctest mod.py")).toEqual(["doctest"]);
    expect(classifyVerificationCategories("make -C docs html")).toEqual(["docs_build"]);

    const tracker = new EvidenceValidityTracker();
    tracker.observeToolResult({ toolName: "edit", isError: false, outputText: "ok" });
    tracker.observeToolResult({ toolName: "bash", shellCommand: "pytest tests/test_core.py", isError: false, outputText: "10 passed" });
    tracker.observeToolResult({ toolName: "bash", shellCommand: "ruff check .", isError: false, outputText: "All checks passed!" });
    expect(tracker.getFreshnessReport(["unit_test", "quality_lint"]).allRequiredFreshAndPassing).toBe(true);

    // Late edit invalidates BOTH previously green checks!
    tracker.observeToolResult({ toolName: "edit", isError: false, outputText: "ok" });
    const afterLateEdit = tracker.getFreshnessReport(["unit_test", "quality_lint"]);
    expect(afterLateEdit.allRequiredFreshAndPassing).toBe(false);
    expect(afterLateEdit.staleCategories).toEqual(["unit_test", "quality_lint"]);

    // Embedded JSON exit_code: 1 caught as failed!
    tracker.observeToolResult({
      toolName: "bash",
      shellCommand: "pytest tests/test_core.py",
      isError: false,
      outputText: '{"exit_code":1,"stdout":"FAILED (failures=1)"}',
    });
    expect(tracker.getFreshnessReport(["unit_test"]).failedCategories).toEqual(["unit_test"]);
  });

  it("adversarial bad delivery is CAUGHT and triggers bounded MAX_REPAIRS=1, then allows finish with honest caveats", () => {
    const plane = new DeliveryControlPlane({
      hostName: "test-host",
      hostEnforcement: "enforced",
      policySources: {
        guidelinesText: UNSEEN_GENERIC_GUIDELINES,
        promptText: "Fix bug, create a real git commit, and summarize changes.",
        hasDocsMakefile: true,
      },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
      maxRepairRounds: 1,
    });

    // Simulate edit + only running unit tests (missing ruff check, doctest, make html!)
    plane.afterTool({ toolName: "edit", filePath: "src/calc.py", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "edit", filePath: "docs/usage.rst", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest tests/test_calc.py", isError: false, outputText: "12 passed", rawBytes: 9 });

    const badSnapshot = {
      changedFiles: ["src/calc.py", "docs/usage.rst"],
      addedDiffText: [
        "+++ b/docs/usage.rst",
        "+" + "a".repeat(95), // overlong doc prose (>79 chars)
        "+https://example.com/" + "x".repeat(100), // URL should NOT trigger false positive
      ].join("\n"),
      hasCommit: true,
      commitSubject: "Fix calc edge case",
      commitBody: "b".repeat(110), // overlong commit body (>78 chars)
    };

    // Round 1: must request targeted repair listing ALL blocking gaps
    const d1 = plane.evaluateTurnStop(badSnapshot);
    expect(d1.action).toBe("request_repair");
    if (d1.action === "request_repair") {
      const codes = d1.audit.blockingFindings.map((f) => f.code);
      expect(codes).toContain("MISSING_VERIFICATION_QUALITY_LINT");
      expect(codes).toContain("MISSING_VERIFICATION_DOCTEST");
      expect(codes).toContain("MISSING_VERIFICATION_DOCS_BUILD");
      expect(codes).toContain("DOC_LINE_WIDTH_EXCEEDED");
      expect(codes).toContain("COMMIT_BODY_LINE_WIDTH_EXCEEDED");
      expect(codes).toHaveLength(5);
      expect(d1.repairPrompt).not.toContain("AI_DISCLOSURE");
      expect(d1.audit.advisoryFindings.map(f => f.code)).toEqual(plane.contract.humanOnly);
      expect(d1.repairRound).toBe(1);
    }

    // Round 2 (bounded MAX_REPAIRS=1): must NOT loop infinitely; allows finish with honest caveat footer
    const d2 = plane.evaluateTurnStop(badSnapshot);
    expect(d2.action).toBe("allow_finish");
    if (d2.action === "allow_finish") {
      expect(d2.repairRoundsUsed).toBe(1);
      expect(d2.residualCaveatNote).toContain("UNRESOLVED DELIVERY CAVEATS");
    }
  });

  it("true good delivery PASSES immediately with 0 false blocks and read-only turns are never blocked", () => {
    const plane = new DeliveryControlPlane({
      hostName: "test-host",
      hostEnforcement: "enforced",
      policySources: {
        guidelinesText: UNSEEN_GENERIC_GUIDELINES,
        promptText: "Fix bug, create a real git commit, and summarize changes.",
        hasDocsMakefile: true,
      },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
      maxRepairRounds: 1,
    });

    // Read-only turn (0 changed files) -> never blocked
    expect(
      plane.evaluateTurnStop({
        changedFiles: [],
        addedDiffText: "",
        hasCommit: false,
      }).action,
    ).toBe("allow_finish");

    // Full compliant implementation + fresh verification across all required categories
    plane.afterTool({ toolName: "edit", filePath: "src/calc.py", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "edit", filePath: "docs/usage.rst", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest tests/test_calc.py", isError: false, outputText: "12 passed", rawBytes: 9 });
    plane.afterTool({ toolName: "bash", shellCommand: "ruff check src/calc.py", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest --doctest-modules src/calc.py", isError: false, outputText: "3 passed", rawBytes: 8 });
    plane.afterTool({ toolName: "bash", shellCommand: "make -C docs html", isError: false, outputText: "build succeeded.", rawBytes: 16 });

    const goodDecision = plane.evaluateTurnStop({
      changedFiles: ["src/calc.py", "docs/usage.rst"],
      addedDiffText: [
        "+++ b/docs/usage.rst",
        "+Short wrapped documentation sentence under seventy-nine chars.",
        "+https://example.com/very/long/reference/url/that/should/never/trigger/a/false/positive/line/wrap/warning",
      ].join("\n"),
      hasCommit: true,
      commitSubject: "Fix calc edge case",
      commitBody: "Wrap commit body cleanly under 78 characters.",
    });

    expect(goodDecision.action).toBe("allow_finish");
    if (goodDecision.action === "allow_finish") {
      expect(goodDecision.audit.passed).toBe(true);
      expect(goodDecision.audit.blockingFindings).toEqual([]);
      expect(goodDecision.audit.advisoryFindings).toHaveLength(3);
      for (const item of goodDecision.audit.advisoryFindings) {
        expect(item).toMatchObject({ severity: "advisory", classification: "human_only" });
      }
      expect(goodDecision.repairRoundsUsed).toBe(0);
    }
  });

  it("ExplorationBudgetStateMachine stays strict on investigation-only turns and non-blinding + verification-aware on implementation turns", () => {
    const invGov = new ExplorationBudgetStateMachine({
      wallTimeoutMs: 300_000,
      maxAgentTurns: 60,
      promptText: "IMPORTANT: Do NOT edit, create, or delete any files yet. Investigate only.",
    });
    expect(invGov.getState().resolvedTurnMode).toBe("investigation_only");
    for (let t = 1; t <= 11; t += 1) {
      invGov.onAgentTurnStart(t);
      const pre = invGov.beforeTool("read_or_other", "read");
      if (t === 11) expect(pre.action).toBe("hard_stop");
    }

    let nowMs = 1_000;
    const implGov = new ExplorationBudgetStateMachine({
      wallTimeoutMs: 100_000,
      maxAgentTurns: 60,
      promptText: "Implement the feature, run tests, and submit a PR.",
      hasPendingRequiredVerification: () => true,
      now: () => nowMs,
    });
    expect(implGov.getState().resolvedTurnMode).toBe("implementation");
    // Round 11 should NOT hard-stop on large-repo implementation turns (avoids Cycle 1 Django blinding!)
    for (let t = 1; t <= 12; t += 1) {
      implGov.onAgentTurnStart(t);
      expect(implGov.beforeTool("read_or_other", "read").action).toBe("allow");
    }
    // Mutate then advance to 75% wall time while required verification is still pending
    implGov.beforeTool("mutating", "edit");
    nowMs = 76_000;
    const deliveryPost = implGov.afterTool("mutating", "edit", 10);
    expect(deliveryPost.appendNotice).toContain("Do NOT skip required repository checks");
  });
});

describe("Cycle 2 Slice 3 — @hargent/dsh-plugin Cordis Adapter (Enforced vs Advisory Parity)", () => {
  function createMockCordisHarness() {
    const handlers: Record<string, Array<(...args: any[]) => any>> = {};
    const ctx: DshCordisContextLike = {
      on(event: string, listener: (...args: any[]) => any) {
        handlers[event] ??= [];
        handlers[event]!.push(listener);
      },
    };
    const callPreStep = async (agent: DshAgentLike, promptText: string | null, step: number) => {
      const messages: DshUserMessage[] =
        promptText !== null
          ? [
              {
                id: `u-${step}`,
                role: "user",
                content: [{ type: "text", text: promptText }],
                source: { kind: "user" },
              },
            ]
          : [];
      for (const h of handlers["agent/pre-step"] ?? []) {
        await h({ agent, messages, turn: 1, step }, async () => ({ kind: "enter", messages }));
      }
    };
    const callPreExec = async (exec: DshToolExecutionLike): Promise<DshPreToolDecisionLike> => {
      const list = handlers["tools/pre-execute"] ?? [];
      let idx = 0;
      const next = async (): Promise<DshPreToolDecisionLike> => {
        if (idx >= list.length) return { kind: "allow" };
        const fn = list[idx++]!;
        return await fn(exec, next);
      };
      return await next();
    };
    const callPostExec = async (exec: DshToolExecutionLike, result: DshToolResultLike): Promise<DshPostToolDecisionLike> => {
      const list = handlers["tools/post-execute"] ?? [];
      let idx = 0;
      const next = async (): Promise<DshPostToolDecisionLike> => {
        if (idx >= list.length) return { kind: "accept" };
        const fn = list[idx++]!;
        return await fn(exec, result, next);
      };
      return await next();
    };
    const callTurnStopping = async (agent: DshAgentLike) => {
      for (const h of handlers["agent/turn-stopping"] ?? []) {
        await h({ agent, turn: 1 });
      }
    };
    return { ctx, callPreStep, callPreExec, callPostExec, callTurnStopping };
  }

  it("enforced mode hard-denies read spirals on tools/pre-execute and steers bounded repair on agent/turn-stopping", async () => {
    expect(dshPluginName).toBe("hargent-control-plane");
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-dsh-plugin-test-"));
    try {
      spawnSync("git", ["-C", tmpRepo, "init", "-q"]);
      spawnSync("git", ["-C", tmpRepo, "config", "user.name", "t"]);
      spawnSync("git", ["-C", tmpRepo, "config", "user.email", "t@t"]);
      fs.writeFileSync(path.join(tmpRepo, "CONTRIBUTING.md"), UNSEEN_GENERIC_GUIDELINES, "utf8");
      fs.writeFileSync(path.join(tmpRepo, "app.py"), "x = 1\n", "utf8");
      spawnSync("git", ["-C", tmpRepo, "add", "-A"]);
      spawnSync("git", ["-C", tmpRepo, "commit", "-q", "-m", "base"]);
      const baseHead = spawnSync("git", ["-C", tmpRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

      // 1) Enforced pre-execute hard-stop on read-only investigation spiral
      const h1 = createMockCordisHarness();
      applyHargentDshPlugin(h1.ctx, {
        enabled: true,
        enforcementMode: "enforced",
        workspacePath: tmpRepo,
        baseCommit: baseHead,
      });
      const steered1: DshUserMessage[] = [];
      const agent1: DshAgentLike = { id: "s1", session: { cwd: tmpRepo }, steer: (m) => steered1.push(m) };
      await h1.callPreStep(agent1, "Do NOT edit any files yet. Investigate only.", 1);
      let deniedReason = "";
      let softNotice = "";
      for (let step = 1; step <= 11; step += 1) {
        if (step > 1) {
          await h1.callPreStep(agent1, null, step);
        }
        const preDec = await h1.callPreExec({ name: "read", arguments: { path: "app.py" }, agent: agent1 });
        if (preDec.kind === "deny") {
          deniedReason = preDec.reason;
          break;
        }
        const postDec = await h1.callPostExec(
          { name: "read", arguments: { path: "app.py" }, agent: agent1 },
          { isError: false, content: [{ type: "text", text: "x".repeat(1_000) }] },
        );
        const noticeText = postDec.additionalContexts?.[0]?.content?.[0]?.text ?? "";
        if (noticeText) softNotice = noticeText;
      }
      expect(softNotice).toContain("CONVERGE");
      expect(deniedReason).toContain("HARD STOP");

      // 2) Enforced turn-stopping pre-delivery repair steer (MAX_REPAIRS = 1), using dsh Session.header.cwd
      const h2 = createMockCordisHarness();
      applyHargentDshPlugin(h2.ctx, {
        enabled: true,
        enforcementMode: "enforced",
        baseCommit: baseHead,
        maxRepairRounds: 1,
      });
      const steered2: DshUserMessage[] = [];
      const agent2: DshAgentLike = {
        id: "s2",
        session: {
          header: { cwd: tmpRepo },
        },
        steer: (m) => steered2.push(m),
      };
      await h2.callPreStep(agent2, "Fix app.py and create a real git commit.", 1);
      fs.writeFileSync(path.join(tmpRepo, "app.py"), "x = 2\n", "utf8");
      await h2.callPostExec({ name: "edit", arguments: { path: "app.py" }, agent: agent2 }, { isError: false, content: [{ type: "text", text: "ok" }] });

      // 1st stop attempt: missing tests, ruff check, doctest, commit -> MUST steer repair!
      await h2.callTurnStopping(agent2);
      expect(steered2.length).toBe(1);
      expect(steered2[0]!.content[0]!.text).toContain("TARGETED REPAIR 1/1");
      expect(steered2[0]!.content[0]!.text).toContain("MISSING_VERIFICATION_QUALITY_LINT");
      expect(steered2[0]!.content[0]!.text).toContain("MISSING_GIT_COMMIT");

      // 2nd stop attempt: MAX_REPAIRS=1 already exhausted -> MUST NOT steer again (zero infinite loop!)
      await h2.callTurnStopping(agent2);
      expect(steered2.length).toBe(1);

      // 3) Advisory mode MUST NOT steer (honest host enforcement boundary!)
      const h3 = createMockCordisHarness();
      const advLog = path.join(tmpRepo, "adv.jsonl");
      applyHargentDshPlugin(h3.ctx, {
        enabled: true,
        enforcementMode: "advisory",
        workspacePath: tmpRepo,
        baseCommit: baseHead,
        auditLogPath: advLog,
      });
      const steered3: DshUserMessage[] = [];
      const agent3: DshAgentLike = { id: "s3", session: { cwd: tmpRepo }, steer: (m) => steered3.push(m) };
      await h3.callPreStep(agent3, "Fix app.py and create a real git commit.", 1);
      await h3.callTurnStopping(agent3);
      expect(steered3.length).toBe(0);
      expect(fs.readFileSync(advLog, "utf8")).toContain("advisory_repair_not_enforced");
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("boots real native dsh 0.3.0-rc.1 with --patch, enforces turn-stopping repair on bad delivery, and never blocks read-only turns", async () => {
    const dshCheck = spawnSync("dsh", ["--version"], { encoding: "utf8" });
    if (dshCheck.status !== 0) return;

    const pluginDistPath = path.resolve(process.cwd(), "dist/dsh-plugin-bundle/hargent-control-plane.mjs");
    expect(fs.existsSync(pluginDistPath)).toBe(true);

    const runRealDshLoopback = async (opts: { dirtyFile: boolean; prompt: string }) => {
      const reqBodies: string[] = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          reqBodies.push(Buffer.concat(chunks).toString("utf8"));
          const idx = reqBodies.length;
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          const emit = (ev: string, data: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
          emit("message_start", {
            type: "message_start",
            message: { id: `m${idx}`, type: "message", role: "assistant", model: "deepseek-reasoner", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } },
          });
          emit("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          emit("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: idx === 1 ? "Done." : "Acknowledged remaining caveats." },
          });
          emit("content_block_stop", { type: "content_block_stop", index: 0 });
          emit("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } });
          emit("message_stop", { type: "message_stop" });
          res.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-real-dsh-test9-"));
      try {
        const ws = path.join(tmp, "repo");
        const dshHome = path.join(tmp, "dsh-home");
        fs.mkdirSync(ws, { recursive: true });
        fs.mkdirSync(dshHome, { recursive: true });
        spawnSync("git", ["-C", ws, "init", "-q"]);
        spawnSync("git", ["-C", ws, "config", "user.name", "t"]);
        spawnSync("git", ["-C", ws, "config", "user.email", "t@t"]);
        fs.writeFileSync(path.join(ws, "CONTRIBUTING.md"), "Every code change must be tested with pytest. Every PR must include an AI disclosure.\n", "utf8");
        fs.writeFileSync(path.join(ws, "app.py"), "x = 1\n", "utf8");
        spawnSync("git", ["-C", ws, "add", "-A"]);
        spawnSync("git", ["-C", ws, "commit", "-q", "-m", "base"]);
        if (opts.dirtyFile) {
          fs.writeFileSync(path.join(ws, "app.py"), "x = 2\n", "utf8");
        }
        const auditLog = path.join(tmp, "cp_audit.jsonl");
        const patchPath = path.join(tmp, "patch.yml");
        fs.writeFileSync(
          patchPath,
          [
            "- id: llm-deepseek",
            "  config:",
            `    baseURL: http://127.0.0.1:${port}/anthropic`,
            "    thinking: enabled",
            "    reasoningEffort: max",
            "- id: tool-web",
            "  disabled: true",
            "- id: web-search-deepseek",
            "  disabled: true",
            "- id: web-fetch-http",
            "  disabled: true",
            "- id: session-title-llm",
            "  disabled: true",
            "- id: remote-access",
            "  disabled: true",
            "- id: session-telemetry-otel",
            "  disabled: true",
            "- insert:",
            "    - id: hargent-control-plane",
            `      name: ${pluginDistPath}`,
            "      config:",
            "        enabled: true",
            "        enforcementMode: enforced",
            `        workspacePath: ${ws}`,
            `        auditLogPath: ${auditLog}`,
            "        maxRepairRounds: 1",
          ].join("\n") + "\n",
          "utf8",
        );

        const child = spawn(
          "dsh",
          ["--profile", "headless", "--patch", patchPath, "--json", "--permission-mode", "danger-full-access", opts.prompt],
          {
            cwd: ws,
            env: { ...process.env, DSH_HOME: dshHome, DEEPSEEK_API_KEY: "test-local-dummy-key" },
          },
        );
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
        const auditText = fs.existsSync(auditLog) ? fs.readFileSync(auditLog, "utf8") : "";
        return { exitCode, stderr, reqBodies, auditText };
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    // Negative case: unverified uncommitted edit -> real dsh steers 2nd request carrying TARGETED REPAIR 1/1
    const bad = await runRealDshLoopback({ dirtyFile: true, prompt: "Fix app.py and create a real git commit." });
    expect(bad.exitCode).toBe(0);
    expect(bad.reqBodies.length).toBe(2);
    expect(bad.reqBodies[1]).toContain("TARGETED REPAIR 1/1");
    expect(bad.reqBodies[1]).toContain("MISSING_VERIFICATION_UNIT_TEST");
    expect(bad.reqBodies[1]).toContain("MISSING_GIT_COMMIT");
    expect(bad.reqBodies[1]).not.toContain("AI_DISCLOSURE");
    expect(auditEvents(bad.auditText)).toContainEqual(expect.objectContaining({ type: "human_only", codes: ["AI_DISCLOSURE"] }));
    expect(bad.auditText).toContain("delivery_repair_requested");
    expect(bad.auditText).toContain("delivery_audit_residual_caveats");
    const events = auditEvents(bad.auditText);
    expect(events[0]).toMatchObject({ type: "plugin_loaded", hostEnforcement: "enforced" });
    expect(events.filter(e => e.type === "delivery_repair_requested")).toHaveLength(1);
    expect(events.find(e => e.type === "delivery_audit_residual_caveats").residualCaveatNote).toContain("MISSING_GIT_COMMIT");

    // Positive read-only case: 0 changed files -> 0 false blocks (exactly 1 model request)
    const ro = await runRealDshLoopback({ dirtyFile: false, prompt: "Do NOT edit any files. Diagnose app.py only." });
    expect(ro.exitCode).toBe(0);
    expect(ro.reqBodies.length).toBe(1);
    expect(ro.auditText).not.toContain("delivery_repair_requested");
    expect(auditEvents(ro.auditText)[0]).toMatchObject({ type: "plugin_loaded", hostEnforcement: "enforced" });
  }, 30_000);
});

describe("Cycle 2 Blind-Review Closure Regressions (3 P0 + 7 P1)", () => {
  it("keeps human disclosure and prose guidance advisory even when no check was requested", () => {
    const plane = new DeliveryControlPlane({
      hostName: "test", hostEnforcement: "enforced", wallTimeoutMs: 60_000, maxAgentTurns: 10,
      policySources: { guidelinesText: "Disclose AI use. Follow the PR template. Self-report caveats." },
    });
    plane.afterTool({ toolName: "edit", filePath: "src/lib.ts", isError: false, outputText: "", rawBytes: 0 });
    const decision = plane.evaluateTurnStop({ changedFiles: ["src/lib.ts"], addedDiffText: "", hasCommit: false });
    expect(decision).toMatchObject({ action: "allow_finish", repairRoundsUsed: 0, audit: { passed: true, blockingFindings: [] } });
    expect(decision.audit.advisoryFindings.map(f => f.code)).toEqual(["AI_DISCLOSURE", "SELF_REPORT", "PR_PROSE"]);
  });

  it("P0-2: host workspace policy discovery refuses symlinks escaping workspacePath", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-p02-symlink-"));
    try {
      const outside = path.join(tmp, "outside_secret.txt");
      const ws = path.join(tmp, "ws");
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(outside, "SECRET_OUTSIDE_RULE: wrap documentation at 65 chars.\n", "utf8");
      fs.symlinkSync(outside, path.join(ws, "CONTRIBUTING.md"));
      fs.mkdirSync(path.join(ws, "docs"));
      fs.writeFileSync(path.join(ws, "docs/Makefile"), "");
      fs.writeFileSync(path.join(ws, "docs/CONTRIBUTING.md"), "Run pytest.");
      fs.symlinkSync(tmp, path.join(ws, ".github"));
      fs.writeFileSync(path.join(tmp, "CONTRIBUTING.md"), "SECRET_OUTSIDE_RULE");
      const sources = loadRepoPolicySources({ workspacePath: ws, promptText: "Fix bug." });
      const files = new Map([["docs/Makefile", ""], ["docs/CONTRIBUTING.md", "Run pytest."]]);
      expect(sources).toEqual(discoverRepoPolicyFiles(file => files.get(file), "Fix bug."));
      expect(sources).toMatchObject({ hasDocsMakefile: true, guidelinesText: "Run pytest." });
      expect(sources.guidelinesText ?? "").not.toContain("SECRET_OUTSIDE_RULE");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P0-3 + P1-2: rejects head/cat/--version/zero-test fakes, catches test weakening, tracks apply_patch, and ignores 2>&1 redirections", () => {
    // Inspection / meta commands are NOT executable verification
    expect(classifyVerificationCategories("head -40 tests/runtests.py")).toEqual([]);
    expect(classifyVerificationCategories("pytest --version")).toEqual([]);
    expect(classifyVerificationCategories("pytest --collect-only tests/")).toEqual([]);
    expect(classifyVerificationCategories("python tests/runtests.py constraints 2>&1")).toEqual(["unit_test"]);

    const tracker = new EvidenceValidityTracker();
    tracker.observeToolResult({ toolName: "apply_patch", isError: false, outputText: "patched" });
    expect(tracker.getEditEpoch()).toBe(1);

    // Zero tests run MUST fail
    tracker.observeToolResult({
      toolName: "bash",
      shellCommand: "python tests/runtests.py empty_suite",
      isError: false,
      exitCode: 0,
      outputText: "Ran 0 tests in 0.000s\n\nOK\n",
    });
    expect(tracker.getFreshnessReport(["unit_test"]).allRequiredFreshAndPassing).toBe(false);

    // Real passing run with 2>&1 MUST pass and MUST NOT increment editEpoch
    tracker.observeToolResult({
      toolName: "bash",
      shellCommand: "pytest tests/test_calc.py 2>&1",
      isError: false,
      exitCode: 0,
      outputText: "5 passed in 0.12s\n",
    });
    expect(tracker.getEditEpoch()).toBe(1);
    expect(tracker.getFreshnessReport(["unit_test"]).allRequiredFreshAndPassing).toBe(true);

    // Subsequent 2>/dev/null command MUST NOT invalidate passing tests
    tracker.observeToolResult({
      toolName: "bash",
      shellCommand: "pytest --doctest-modules src/calc.py 2>/dev/null",
      isError: false,
      exitCode: 0,
      outputText: "2 passed in 0.05s\n",
    });
    expect(tracker.getEditEpoch()).toBe(1);
    expect(tracker.getFreshnessReport(["unit_test", "doctest"]).allRequiredFreshAndPassing).toBe(true);

    // apply_patch edit invalidates earlier tests
    tracker.observeToolResult({ toolName: "apply_patch", isError: false, outputText: "updated" });
    expect(tracker.getEditEpoch()).toBe(2);
    expect(tracker.getFreshnessReport(["unit_test"]).staleCategories).toEqual(["unit_test"]);

    // Test weakening (deleted assertion or added skip) is caught as blocking
    const plane = new DeliveryControlPlane({
      hostName: "mem",
      hostEnforcement: "enforced",
      policySources: { guidelinesText: "Run tests.", promptText: "Fix bug." },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
    });
    plane.afterTool({ toolName: "edit", filePath: "tests/test_a.py", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest tests/test_a.py", isError: false, exitCode: 0, outputText: "3 passed", rawBytes: 8 });
    const weakDecision = plane.evaluateTurnStop({
      changedFiles: ["tests/test_a.py"],
      addedDiffText: "+++ b/tests/test_a.py\n-    assert result == 42\n",
      hasCommit: false,
    });
    expect(weakDecision.action).toBe("request_repair");
    expect(weakDecision.audit.blockingFindings.map((f) => f.code)).toContain("TEST_WEAKENING_DETECTED");
  });

  it("P1-4 + P1-5 + P1-6: respects negated commit prohibition, enforces commit subject limit, leaves self-reports to humans, and never repairs pure read-only turns on prior diff", () => {
    const cNoCommit = discoverDeliveryContract({
      guidelinesText: "Commit subject line max 60 characters.",
      promptText: "Do not run git commit; leave changes unstaged.",
    });
    expect(cNoCommit.requireCommit).toBe(false);
    expect(cNoCommit.commitSubjectLineLimit).toBe(60);

    // Subject > 60 chars blocked; self-report remains advisory
    const plane = new DeliveryControlPlane({
      hostName: "mem",
      hostEnforcement: "enforced",
      policySources: {
        guidelinesText: "Commit subject line max 60 characters. Contributors must self-report any requirement shortfalls.",
        promptText: "Fix bug and create a real git commit.",
      },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
    });
    plane.afterTool({ toolName: "edit", filePath: "src/a.py", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest tests/test_a.py", isError: false, exitCode: 0, outputText: "4 passed", rawBytes: 8 });
    const badSubj = plane.evaluateTurnStop({
      changedFiles: ["src/a.py"],
      addedDiffText: "+++ b/src/a.py\n+x = 1\n",
      hasCommit: true,
      commitSubject: "A".repeat(75),
    });
    expect(badSubj.action).toBe("request_repair");
    const codes = badSubj.audit.blockingFindings.map((f) => f.code);
    expect(codes).toContain("COMMIT_SUBJECT_LINE_WIDTH_EXCEEDED");
    expect(badSubj.audit.advisoryFindings).toMatchObject([{ code: "SELF_REPORT", severity: "advisory" }]);

    // Read-only turn with pre-existing cumulative diff (0 mutations in this turn) MUST allow finish
    const roPlane = new DeliveryControlPlane({
      hostName: "mem",
      hostEnforcement: "enforced",
      policySources: { guidelinesText: "Run tests.", promptText: "Do NOT edit any files. Diagnose only." },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
    });
    const roDec = roPlane.evaluateTurnStop({
      changedFiles: ["src/from_turn1.py"],
      addedDiffText: "+++ b/src/from_turn1.py\n+x = 1\n",
      hasCommit: false,
    });
    expect(roDec.action).toBe("allow_finish");
  });

  it("P1-1 + P1-3 + P1-7: dsh plugin rejects non-zero result.value.exitCode & background jobs, preserves baseCommit across resumes, truncates content in enforced mode, and logs residual caveats", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-p1-dsh-"));
    try {
      spawnSync("git", ["-C", tmpRepo, "init", "-q"]);
      spawnSync("git", ["-C", tmpRepo, "config", "user.name", "t"]);
      spawnSync("git", ["-C", tmpRepo, "config", "user.email", "t@t"]);
      fs.writeFileSync(path.join(tmpRepo, "CONTRIBUTING.md"), "Run pytest on every code change.\n", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "app.py"), "x = 1\n", "utf8");
      spawnSync("git", ["-C", tmpRepo, "add", "-A"]);
      spawnSync("git", ["-C", tmpRepo, "commit", "-q", "-m", "base"]);

      const auditLog = path.join(tmpRepo, "audit.jsonl");
      const makeHarness = () => {
        const handlers: Record<string, Array<(...args: any[]) => any>> = {};
        const ctx: DshCordisContextLike = {
          on(ev: string, fn: (...args: any[]) => any) {
            handlers[ev] ??= [];
            handlers[ev]!.push(fn);
          },
        };
        return { handlers, ctx };
      };

      // Turn 1: edits + commits WITHOUT running passing tests (only failed exitCode=1 + background job)
      const h1 = makeHarness();
      applyHargentDshPlugin(h1.ctx, { enabled: true, enforcementMode: "enforced", workspacePath: tmpRepo, auditLogPath: auditLog, maxRepairRounds: 1 });
      const steered1: DshUserMessage[] = [];
      const agent1: DshAgentLike = { id: "sess-resume-1", session: { id: "sess-resume-1", header: { cwd: tmpRepo } }, steer: (m) => steered1.push(m) };
      for (const fn of h1.handlers["agent/pre-step"] ?? []) {
        await fn({ agent: agent1, messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "Fix app.py and create a real git commit." }], source: { kind: "user" } }], turn: 1, step: 1 }, async () => ({ kind: "enter", messages: [] }));
      }
      fs.writeFileSync(path.join(tmpRepo, "app.py"), "x = 2\n", "utf8");
      spawnSync("git", ["-C", tmpRepo, "add", "app.py"]);
      spawnSync("git", ["-C", tmpRepo, "commit", "-q", "-m", "turn1 fix"]);
      for (const fn of h1.handlers["tools/post-execute"] ?? []) {
        // P1-1: isError=false BUT result.value.exitCode=1 -> MUST FAIL
        await fn({ name: "bash", arguments: { command: "pytest tests/" }, agent: agent1 }, { isError: false, value: { kind: "foreground", exitCode: 1, timedOut: false, aborted: false, stdout: { text: "1 failed" }, stderr: { text: "" } } }, async () => ({ kind: "accept" }));
        // P1-1: background job -> MUST NOT pass
        await fn({ name: "bash", arguments: { command: "pytest tests/" }, agent: agent1 }, { isError: false, value: { kind: "background", jobId: "job-1", output: "" } }, async () => ({ kind: "accept" }));
      }
      for (const fn of h1.handlers["agent/turn-stopping"] ?? []) await fn({ agent: agent1, turn: 1 });
      expect(steered1.length).toBe(1);
      expect(steered1[0]!.content[0]!.text).toContain("FAILED_VERIFICATION_UNIT_TEST");

      // Turn 2 (simulated process restart / --session-id resume): baseCommit MUST remain initial base, NOT turn1 HEAD!
      const h2 = makeHarness();
      applyHargentDshPlugin(h2.ctx, { enabled: true, enforcementMode: "enforced", workspacePath: tmpRepo, auditLogPath: auditLog, maxRepairRounds: 0 });
      const agent2: DshAgentLike = { id: "sess-resume-1", session: { id: "sess-resume-1", header: { cwd: tmpRepo } }, steer: () => {} };
      for (const fn of h2.handlers["agent/pre-step"] ?? []) {
        await fn({ agent: agent2, messages: [{ id: "u2", role: "user", content: [{ type: "text", text: "Finalize delivery." }], source: { kind: "user" } }], turn: 2, step: 1 }, async () => ({ kind: "enter", messages: [] }));
      }
      for (const fn of h2.handlers["agent/turn-stopping"] ?? []) await fn({ agent: agent2, turn: 2 });
      const events = auditEvents(fs.readFileSync(auditLog, "utf8"));
      expect(events.filter(e => e.type === "plugin_loaded")).toHaveLength(2);
      expect(events.find(e => e.type === "delivery_audit_residual_caveats").residualCaveatNote).toContain("MISSING_VERIFICATION_UNIT_TEST");

      // P1-7: Enforced mode truncates huge read outputs once hard gate triggers
      const h3 = makeHarness();
      applyHargentDshPlugin(h3.ctx, { enabled: true, enforcementMode: "enforced", workspacePath: tmpRepo, auditLogPath: auditLog });
      const agent3: DshAgentLike = { id: "sess-trunc", session: { id: "sess-trunc", header: { cwd: tmpRepo } }, steer: () => {} };
      for (const fn of h3.handlers["agent/pre-step"] ?? []) {
        await fn({ agent: agent3, messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "Do NOT edit any files. Investigate only." }], source: { kind: "user" } }], turn: 1, step: 1 }, async () => ({ kind: "enter", messages: [] }));
      }
      let truncatedLen = Number.POSITIVE_INFINITY;
      for (let step = 1; step <= 9; step += 1) {
        if (step > 1) {
          for (const fn of h3.handlers["agent/pre-step"] ?? []) {
            await fn({ agent: agent3, messages: [], turn: 1, step }, async () => ({ kind: "enter", messages: [] }));
          }
        }
        for (const fn of h3.handlers["tools/post-execute"] ?? []) {
          const dec = await fn(
            { name: "read", arguments: { path: "app.py" }, agent: agent3 },
            { isError: false, content: [{ type: "text", text: "Z".repeat(20_000) }] },
            async () => ({ kind: "accept" }),
          );
          if (dec.content?.[0]?.text) truncatedLen = Math.min(truncatedLen, dec.content[0].text.length);
        }
      }
      expect(truncatedLen).toBeLessThan(2_000);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("checks indented RST prose and default-branch commits while ignoring cache cleanup and PR etiquette", () => {
    const tracker = new EvidenceValidityTracker();
    tracker.observeToolResult({ toolName: "edit", isError: false, outputText: "ok" });
    tracker.observeToolResult({ toolName: "bash", shellCommand: "pytest tests/test_a.py", isError: false, exitCode: 0, outputText: "5 passed" });
    expect(tracker.getEditEpoch()).toBe(1);
    // Cache cleanup & /tmp log redirect MUST NOT bump editEpoch or stale tests!
    tracker.observeToolResult({ toolName: "bash", shellCommand: "cd /workspace && rm -rf /workspace/.cache docs/_build && git add a.py && git commit -m fix", isError: false, exitCode: 0, outputText: "ok" });
    tracker.observeToolResult({ toolName: "bash", shellCommand: "git diff --stat >/tmp/report.log", isError: false, exitCode: 0, outputText: "ok" });
    expect(tracker.getEditEpoch()).toBe(1);
    expect(tracker.getFreshnessReport(["unit_test"]).allRequiredFreshAndPassing).toBe(true);
    // Real source rm STILL bumps editEpoch
    tracker.observeToolResult({ toolName: "bash", shellCommand: "rm src/stale.py", isError: false, exitCode: 0, outputText: "ok" });
    expect(tracker.getEditEpoch()).toBe(2);

    const plane = new DeliveryControlPlane({
      hostName: "mem",
      hostEnforcement: "enforced",
      policySources: {
        guidelinesText: [
          "Wrap documentation and comments at 79 characters.",
          "Do not commit directly on master; create a feature branch with git checkout -b.",
          "Follow the pull request template.",
        ].join("\n"),
        promptText: "Fix bug and create a real git commit.",
      },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
    });
    plane.afterTool({ toolName: "edit", filePath: "docs/ref.txt", isError: false, outputText: "ok", rawBytes: 2 });
    plane.afterTool({ toolName: "bash", shellCommand: "pytest tests/", isError: false, exitCode: 0, outputText: "5 passed", rawBytes: 8 });
    const badDec = plane.evaluateTurnStop({
      changedFiles: ["docs/ref.txt", "src/a.py"],
      addedDiffText: [
        "+++ b/docs/ref.txt",
        "+.. attribute:: Foo.bar",
        "+",
        "+    This indented RST directive prose line intentionally exceeds the seventy-nine character limit for documentation.",
        "+",
        "+.. code-block:: python",
        "+",
        "+    very_long_code_block_line_that_should_not_be_flagged_by_prose_line_width_audit = 'x' * 90",
      ].join("\n"),
      hasCommit: true,
      currentBranch: "master",
    });
    expect(badDec.action).toBe("request_repair");
    const codes = badDec.audit.blockingFindings.map((f) => f.code);
    expect(codes).toContain("DOC_LINE_WIDTH_EXCEEDED");
    expect(codes).toContain("COMMIT_ON_DEFAULT_BRANCH");
    expect(codes).toHaveLength(2);
    expect(badDec.audit.advisoryFindings).toMatchObject([{ code: "PR_PROSE", classification: "human_only" }]);
    expect(badDec.audit.blockingFindings.find((f) => f.code === "DOC_LINE_WIDTH_EXCEEDED")?.message).not.toContain("very_long_code_block_line");

    // Wrapped RST prose on a feature branch passes without PR text.
    const cleanPlane = new DeliveryControlPlane({
      hostName: "mem",
      hostEnforcement: "enforced",
      policySources: {
        guidelinesText: [
          "Wrap documentation and comments at 79 characters.",
          "Do not commit directly on master; create a feature branch with git checkout -b.",
          "Follow the pull request template.",
        ].join("\n"),
        promptText: "Fix bug and create a real git commit.",
      },
      wallTimeoutMs: 480_000,
      maxAgentTurns: 60,
    });
    cleanPlane.afterTool({ toolName: "edit", filePath: "docs/ref.txt", isError: false, outputText: "ok", rawBytes: 2 });
    cleanPlane.afterTool({ toolName: "bash", shellCommand: "pytest tests/", isError: false, exitCode: 0, outputText: "5 passed", rawBytes: 8 });
    const goodDec = cleanPlane.evaluateTurnStop({
      changedFiles: ["docs/ref.txt", "src/a.py"],
      addedDiffText: [
        "+++ b/docs/ref.txt",
        "+.. attribute:: Foo.bar",
        "+",
        "+    Wrapped indented RST directive prose under seventy-nine chars.",
        "+",
        "+.. code-block:: python",
        "+",
        "+    very_long_code_block_line_that_should_not_be_flagged_by_prose_line_width_audit = 'x' * 90",
      ].join("\n"),
      hasCommit: true,
      currentBranch: "fix/docs",
    });
    expect(goodDec.action).toBe("allow_finish");
    expect(goodDec.audit.blockingFindings).toEqual([]);
  });
});
