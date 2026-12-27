import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TaskLockBusyError,
  TaskStore,
  analyzeVerificationOutput,
  buildActiveTaskContract,
  buildUpstreamEndpointUrl,
  computeRequirementsDigest,
  evaluateDeliveryStatus,
  isSensitiveRelativePath,
  redactSecrets,
  validateInferenceWirePayload,
  validateUpstreamConfig,
  type TaskRecord,
} from "../packages/core/src/index.js";

function makeBaseTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = "2026-12-24T10:00:00.000Z";
  return {
    schemaVersion: 1,
    taskId: "t-20261224-abc123",
    title: "Test task",
    createdAt: now,
    updatedAt: now,
    status: "awaiting_input",
    source: {
      repoPath: "/tmp/source-repo",
      baseCommit: "1111111111111111111111111111111111111111",
      dirtyAtStart: false,
      dirtyFilesAtStart: [],
      initMode: "head",
    },
    workspacePath: "/tmp/state/workspace",
    workspaceBaseCommit: "2222222222222222222222222222222222222222",
    lastKnownWorkspaceFingerprint: "digest-v1-aaaa",
    dockerImage: "node:test-image",
    containerWorkdir: "/workspace",
    model: "deepseek-flash",
    requiredEffort: "max",
    upstreamMode: "local_test_gateway",
    copyDeps: false,
    requirements: [
      { id: "R1", turn: 1, kind: "initial", text: "Initial requirement", status: "active", addedAt: now },
    ],
    turns: [
      {
        turnNumber: 1,
        kind: "initial",
        userPrompt: "Initial requirement",
        startedAt: now,
        endedAt: now,
        durationMs: 1200,
        stopReason: "completed",
        agentTurns: 2,
        toolCalls: 3,
        toolErrors: 0,
        workspaceDigestBefore: "digest-v0-0000",
        workspaceDigestAfter: "digest-v1-aaaa",
        changedFiles: ["src/app.ts"],
        assistantSummary: "Updated app.ts",
        protocolViolations: 0,
      },
    ],
    verifications: [],
    humanSignoffs: [{ clauseId: "R1", specVersion: 1, workspaceTreeSha: "digest-v1-aaaa", signedBy: "reviewer", signedAt: now }],
    protocolViolationsTotal: 0,
    excludedSensitiveFiles: [],
    piSessionFile: "/tmp/state/pi-session.jsonl",
    notes: [],
    ...overrides,
  };
}

function makeVerTask(analysis: ReturnType<typeof analyzeVerificationOutput>, command: string) {
  return makeBaseTask({
    verifications: [{
      ...analysis, command, id: "v-1", timestamp: "2026-12-24T10:02:00.000Z",
      workspaceDigest: "digest-v1-aaaa", requirementsDigest: computeRequirementsDigest(makeBaseTask().requirements),
      exitCode: 0, timedOut: false, durationMs: 50,
    }],
  });
}

describe("@hargent/core architecture, policy, sanitization, and honest delivery status", () => {
  it("requires one identifiable test runner as the source of passing counts", () => {
    for (const command of [
      'echo "1 passed" && sleep 0', 'echo "1 passed" && pytest', 'pytest && echo "1 passed"',
      'echo "1 passed" 2>/dev/null && pytest', 'echo "1 passed" >/dev/stdout && pytest',
      'echo "1 passed" >log 1>&2 && pytest', "node script.js --test", "custom-script", "pytest | tail -1", "pytest && pytest",
      `node -e "console.error('1 passed')" >/dev/null && node --test --test-reporter=dot test/a.mjs`,
      'echo "1 passed" >&2 >/dev/null && node --test test/a.mjs',
      'echo "1 passed" >/dev/null >&2 && pytest', 'printf "1 passed" 2>&1 >/dev/null 2>/dev/null && pytest',
      "printf x 1>>out && pytest", "printf x 2>>err && pytest", "printf x &>/dev/stderr && pytest",
      "pytest <(echo x)", "pytest >(echo x)",
    ]) {
      const analysis = analyzeVerificationOutput(command, 0, false, "1 passed");
      expect(analysis, command).toMatchObject({ outcome: "passed", verificationKind: "command_only", passedTests: null });
      expect(evaluateDeliveryStatus(makeVerTask(analysis, command), "digest-v1-aaaa", ["src/app.ts"]))
        .toMatchObject({ verifiedByTests: false, reviewReadiness: "needs_verification" });
    }
    for (const command of [
      "pytest && echo ok > report.txt", "echo ok > /dev/null && pytest", "pytest 2>&1",
      "node --test test/calc.test.mjs && echo artifact > unignored_test_artifact.txt",
      "printf x &>/dev/null && pytest", "printf x &>>log && pytest", "printf x 1>>out 2>>err && pytest",
      "pytest 2>&1 && echo ok > report.txt",
    ]) {
      expect(analyzeVerificationOutput(command, 0, false, "1 passed")).toMatchObject({
        verificationKind: "test_suite", passedTests: 1,
      });
    }
  });

  it("counts only ordinary unittest passes and rejects all-skipped runs", () => {
    const command = "python -m unittest";
    const analyze = (output: string) => analyzeVerificationOutput(command, 0, false, output);
    const assess = (result: ReturnType<typeof analyze>) =>
      evaluateDeliveryStatus(makeVerTask(result, command), "digest-v1-aaaa", ["src/app.ts"]);
    const allSkipped = analyze("Ran 1 test in 0.001s\nOK (skipped=1)");
    expect(allSkipped).toMatchObject({ outcome: "no_tests", zeroTestsDetected: true, passedTests: 0, skippedTests: 1 });
    expect(assess(allSkipped)).toMatchObject({ verifiedByTests: false, reviewReadiness: "needs_verification" });
    const mixed = analyze("Ran 3 tests in 0.001s\nOK (skipped=1)");
    expect(mixed).toMatchObject({ outcome: "passed", zeroTestsDetected: false, passedTests: 2, skippedTests: 1 });
    expect(assess(mixed).reviewReadiness).toBe("ready_for_review");
    expect(analyze("Ran 2 tests in 0.1s\n\nOK (skipped=1, expected failures=1)"))
      .toMatchObject({ outcome: "no_tests", passedTests: 0, skippedTests: 1 });
    expect(analyze("Ran 3 tests in 0.1s\nFAILED (expected failures=1, unexpected successes=1)"))
      .toMatchObject({ outcome: "failed", passedTests: 1, failedTests: 1 });
  });

  it("enforces strict framework-agnostic boundary in packages/core (no pi, dsh, eval, or grading fields)", () => {
    const coreSrcDir = path.resolve(process.cwd(), "packages", "core", "src");
    const files = fs.readdirSync(coreSrcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const forbidden = /(pi-coding-agent|pi-agent-core|pi-ai|packages\/eval|\bdsh\b|FAIL_TO_PASS|test_patch)/;
    for (const file of files) {
      const content = fs.readFileSync(path.join(coreSrcDir, file), "utf8");
      expect(content, `${file} violated @hargent/core isolation boundary`).not.toMatch(forbidden);
    }
  });

  it("validates upstream config strictly and rejects insecure or downgraded configs", () => {
    expect(() => validateUpstreamConfig({ apiKey: "" })).toThrow(/missing inference API key/i);
    expect(() =>
      validateUpstreamConfig({ apiKey: "test-key", requiredEffort: "high" }),
    ).toThrow(/enforces reasoning effort "max"/i);
    expect(() =>
      validateUpstreamConfig({ apiKey: "test-key", upstreamUrl: "http://127.0.0.1:8080" }),
    ).toThrow(/allow-local-upstream/i);
    expect(() =>
      validateUpstreamConfig({
        apiKey: "test-key",
        upstreamUrl: "http://example.com:8080",
        allowLocalUpstream: true,
      }),
    ).toThrow(/loopback hosts/i);

    const prod = validateUpstreamConfig({ apiKey: "sk-prod-12345678" });
    expect(prod.upstreamMode).toBe("production");
    expect(prod.requiredEffort).toBe("max");

    const local = validateUpstreamConfig({
      apiKey: "local-dummy-key",
      upstreamUrl: "http://127.0.0.1:43210",
      allowLocalUpstream: true,
    });
    expect(local.upstreamMode).toBe("local_test_gateway");

    // Trailing /v1 in base URL must NOT cause /v1/v1 double concatenation
    const withV1 = validateUpstreamConfig({
      apiKey: "local-dummy-key",
      upstreamUrl: "http://127.0.0.1:43210/v1",
      allowLocalUpstream: true,
    });
    expect(buildUpstreamEndpointUrl(withV1, "openai-completions")).toBe(
      "http://127.0.0.1:43210/v1/chat/completions",
    );
    expect(buildUpstreamEndpointUrl(withV1, "anthropic-messages")).toBe(
      "http://127.0.0.1:43210/anthropic/v1/messages",
    );
  });

  it("enforces thinking=enabled and effort=max at inference wire exit", () => {
    const allowed = new Set(["deepseek-flash"]);
    expect(
      validateInferenceWirePayload(
        "/v1/chat/completions",
        { model: "deepseek-flash", thinking: { type: "enabled" }, reasoning_effort: "max" },
        allowed,
        "max",
      ).ok,
    ).toBe(true);

    expect(
      validateInferenceWirePayload(
        "/v1/chat/completions",
        { model: "deepseek-flash", thinking: { type: "enabled" }, reasoning_effort: "high" },
        allowed,
        "max",
      ).ok,
    ).toBe(false);

    expect(
      validateInferenceWirePayload(
        "/anthropic/v1/messages",
        { model: "deepseek-flash", thinking: { type: "enabled" }, output_config: { effort: "max" } },
        allowed,
        "max",
      ).ok,
    ).toBe(true);

    expect(
      validateInferenceWirePayload("/v1/models", { model: "deepseek-flash" }, allowed, "max").ok,
    ).toBe(false);
  });

  it("redacts secrets and blocks sensitive paths while permitting .env.example", () => {
    const raw =
      "Authorization: Bearer sk-abc1234567890 DEEPSEEK_API_KEY=real_secret_val hgt_0123456789abcdef";
    const clean = redactSecrets(raw, ["real_secret_val"]);
    expect(clean).not.toContain("sk-abc1234567890");
    expect(clean).not.toContain("real_secret_val");
    expect(clean).not.toContain("hgt_0123456789abcdef");

    expect(isSensitiveRelativePath(".env")).toBe(true);
    expect(isSensitiveRelativePath(".env.local")).toBe(true);
    expect(isSensitiveRelativePath("certs/server.pem")).toBe(true);
    expect(isSensitiveRelativePath(".ssh/id_rsa")).toBe(true);
    expect(isSensitiveRelativePath(".env.example")).toBe(false);
    expect(isSensitiveRelativePath("src/index.ts")).toBe(false);
  });

  it("refuses to let timeout, zero-tests, stale passing tests, or paused turns masquerade as ready_for_review", () => {
    // 1. Agent completed cleanly, but NO verification ran -> needs_verification
    const unverified = evaluateDeliveryStatus(makeBaseTask(), "digest-v1-aaaa", ["src/app.ts"]);
    expect(unverified.executionState).toBe("completed");
    expect(unverified.verificationState).toBe("unverified");
    expect(unverified.reviewReadiness).toBe("needs_verification");
    expect(unverified.limitations.some((l) => l.includes("UNVERIFIED"))).toBe(true);

    // 2. Timeout -> timed_out, NOT passed
    const timeoutAnalysis = analyzeVerificationOutput("vitest run", 124, true, "running...");
    expect(timeoutAnalysis.outcome).toBe("timeout");
    const timedOutTask = makeBaseTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T10:01:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          exitCode: 124,
          timedOut: true,
          durationMs: 5000,
          passedTests: null,
          failedTests: null,
          zeroTestsDetected: false,
          outcome: "timeout",
          outputSnippet: "timed out",
        },
      ],
    });
    const timedOutEval = evaluateDeliveryStatus(timedOutTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(timedOutEval.verificationState).toBe("timed_out");
    expect(timedOutEval.reviewReadiness).toBe("needs_verification");

    // 3. Exit 0 with 0 tests -> no_tests, NOT passed
    const zeroAnalysis = analyzeVerificationOutput("vitest run", 0, false, "No test files found, exiting with code 0");
    expect(zeroAnalysis.outcome).toBe("no_tests");
    expect(zeroAnalysis.zeroTestsDetected).toBe(true);
    const zeroTask = makeBaseTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T10:01:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          exitCode: 0,
          timedOut: false,
          durationMs: 200,
          passedTests: 0,
          failedTests: 0,
          zeroTestsDetected: true,
          outcome: "no_tests",
          outputSnippet: "No test files found",
        },
      ],
    });
    const zeroEval = evaluateDeliveryStatus(zeroTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(zeroEval.verificationState).toBe("no_tests");
    expect(zeroEval.reviewReadiness).toBe("needs_verification");

    // 4. Passing verification on OLD workspace digest -> STALE, NOT verified_current
    const passingOldTask = makeBaseTask({
      lastKnownWorkspaceFingerprint: "digest-v2-bbbb",
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T10:01:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          exitCode: 0,
          timedOut: false,
          durationMs: 400,
          passedTests: 4,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "Tests  4 passed (4)",
        },
      ],
    });
    const staleEval = evaluateDeliveryStatus(passingOldTask, "digest-v2-bbbb", ["src/app.ts"]);
    expect(staleEval.verificationState).toBe("stale");
    expect(staleEval.reviewReadiness).toBe("needs_verification");

    // 5. Fresh passing verification on CURRENT digest + CURRENT requirements + clean completion + diff -> ready_for_review
    const baseReqsDigest = computeRequirementsDigest(makeBaseTask().requirements);
    const readyTask = makeBaseTask({
      verifications: [
        {
          id: "v-2",
          timestamp: "2026-12-24T10:02:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: baseReqsDigest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 400,
          passedTests: 4,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "Tests  4 passed (4)",
        },
      ],
    });
    const readyEval = evaluateDeliveryStatus(readyTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(readyEval.executionState).toBe("completed");
    expect(readyEval.verificationState).toBe("verified_current");
    expect(readyEval.verifiedByTests).toBe(true);
    expect(readyEval.reviewReadiness).toBe("ready_for_review");

    // 5b. Legacy record lacking requirementsDigest MUST be treated as stale even if workspaceDigest matches!
    const legacyTask = makeBaseTask({
      verifications: [
        {
          id: "v-legacy",
          timestamp: "2026-12-24T10:02:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          exitCode: 0,
          timedOut: false,
          durationMs: 400,
          passedTests: 4,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "Tests  4 passed (4)",
        },
      ],
    });
    const legacyEval = evaluateDeliveryStatus(legacyTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(legacyEval.verificationState).toBe("stale");
    expect(legacyEval.reviewReadiness).toBe("needs_verification");

    // 5c. Requirement changed with identical timestamp & identical workspaceDigest -> MUST become stale!
    const changedReqsTask = makeBaseTask({
      requirements: [
        ...makeBaseTask().requirements,
        {
          id: "R2",
          turn: 2,
          kind: "constraint",
          text: "Must reject NaN",
          status: "active",
          addedAt: "2026-12-24T10:00:00.000Z", // identical clock timestamp!
        },
      ],
      verifications: readyTask.verifications,
    });
    const changedReqsEval = evaluateDeliveryStatus(changedReqsTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(changedReqsEval.verificationState).toBe("stale");
    expect(changedReqsEval.reviewReadiness).toBe("needs_verification");

    // 5d. Command-only exit 0 (no recognized test summary) MUST be distinguished from test pass!
    const cmdOnlyAnalysis = analyzeVerificationOutput("echo ok", 0, false, "ok");
    expect(cmdOnlyAnalysis.outcome).toBe("passed");
    expect(cmdOnlyAnalysis.verificationKind).toBe("command_only");
    const cmdOnlyTask = makeBaseTask({
      verifications: [
        {
          id: "v-cmd",
          timestamp: "2026-12-24T10:02:00.000Z",
          command: "echo ok",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: baseReqsDigest,
          verificationKind: "command_only",
          exitCode: 0,
          timedOut: false,
          durationMs: 20,
          passedTests: null,
          failedTests: null,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "ok",
        },
      ],
    });
    const cmdOnlyEval = evaluateDeliveryStatus(cmdOnlyTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(cmdOnlyEval.verificationState).toBe("command_only");
    expect(cmdOnlyEval.verifiedByTests).toBe(false);
    expect(cmdOnlyEval.reviewReadiness).toBe("needs_verification");

    // 5e. Exit 0 with reported failures MUST fail; ordinary log mentioning "no tests found" MUST NOT overturn real passing summary!
    const reportedFailExit0 = analyzeVerificationOutput(
      "wrapper.sh",
      0,
      false,
      "Tests  1 failed | 4 passed (5)",
    );
    expect(reportedFailExit0.outcome).toBe("failed");
    expect(reportedFailExit0.failedTests).toBe(1);

    const logMentioningNoTestsButPassed = analyzeVerificationOutput(
      "vitest run",
      0,
      false,
      "✓ handles 'no tests found' log case\nTests  3 passed (3)\n",
    );
    expect(logMentioningNoTestsButPassed.outcome).toBe("passed");
    expect(logMentioningNoTestsButPassed.verificationKind).toBe("test_suite");
    expect(logMentioningNoTestsButPassed.passedTests).toBe(3);
    expect(logMentioningNoTestsButPassed.zeroTestsDetected).toBe(false);

    // 6. Paused task even with passing check -> paused (NOT ready_for_review)
    const pausedTask = makeBaseTask({
      status: "paused",
      verifications: readyTask.verifications,
    });
    const pausedEval = evaluateDeliveryStatus(pausedTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(pausedEval.executionState).toBe("paused");
    expect(pausedEval.reviewReadiness).toBe("paused");

    // 7. Failed verification -> failed
    const failedTask = makeBaseTask({
      verifications: [
        {
          id: "v-3",
          timestamp: "2026-12-24T10:03:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          exitCode: 1,
          timedOut: false,
          durationMs: 400,
          passedTests: 3,
          failedTests: 1,
          zeroTestsDetected: false,
          outcome: "failed",
          outputSnippet: "Tests  1 failed | 3 passed (4)",
        },
      ],
    });
    const failedEval = evaluateDeliveryStatus(failedTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(failedEval.verificationState).toBe("failed");
    expect(failedEval.reviewReadiness).toBe("failed");

    // 8. Interrupted verification can NEVER pass even with positive stdout, overrides prior passing verification,
    //    blocks ready_for_review, and recovers cleanly once re-verified
    const interruptedAnalysis = analyzeVerificationOutput(
      "node --test",
      130,
      false,
      "Tests  2 passed (2)\n",
      [],
      { interrupted: true, signal: "SIGINT" },
    );
    expect(interruptedAnalysis.outcome).toBe("interrupted");

    const interruptedAfterPassTask = makeBaseTask({
      verifications: [
        ...readyTask.verifications,
        {
          id: "v-int",
          timestamp: "2026-12-24T10:03:00.000Z",
          command: "vitest run",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: baseReqsDigest,
          verificationKind: "test_suite",
          exitCode: 130,
          timedOut: false,
          interrupted: true,
          interruptedSignal: "SIGINT",
          durationMs: 300,
          passedTests: 2,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "interrupted",
          outputSnippet: "Verification interrupted by SIGINT before completion.",
        },
      ],
    });
    const interruptedEval = evaluateDeliveryStatus(interruptedAfterPassTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(interruptedEval.executionState).toBe("completed");
    expect(interruptedEval.verificationState).toBe("interrupted");
    expect(interruptedEval.verifiedByTests).toBe(false);
    expect(interruptedEval.reviewReadiness).toBe("needs_verification");
  });

  it("preserves all earlier active requirements when building follow-up and review contracts", () => {
    const task = makeBaseTask({
      requirements: [
        { id: "R1", turn: 1, kind: "initial", text: "Keep backward compat", status: "active", addedAt: "t1" },
        { id: "R2", turn: 2, kind: "constraint", text: "Never guess missing stopReason as normal", status: "active", addedAt: "t2" },
      ],
    });
    const contract = buildActiveTaskContract(task, "review", "Verify timeout-pass and clean-fail edge cases", [
      "scripts/run_hard_parallel.ts",
    ]);
    expect(contract).toContain("[R1 | turn 1 | initial] Keep backward compat");
    expect(contract).toContain("[R2 | turn 2 | constraint] Never guess missing stopReason as normal");
    expect(contract).toContain("Code Review Feedback");
    expect(contract).toContain("Verify timeout-pass and clean-fail edge cases");

    // Repeated verification command after follow-up requirement flags repeatedCommandAfterRequirementChange
    // and attaches an honest coverage/acceptance boundary note without filename/NL heuristics
    const req1Digest = computeRequirementsDigest([task.requirements[0]!]);
    const req2Digest = computeRequirementsDigest(task.requirements);
    const repeatCmdTask = makeBaseTask({
      requirements: task.requirements,
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T10:01:00.000Z",
          command: "vitest run test/basic.test.ts",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: req1Digest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 200,
          passedTests: 2,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "Tests  2 passed (2)",
        },
        {
          id: "v-2",
          timestamp: "2026-12-24T10:03:00.000Z",
          command: "vitest run test/basic.test.ts",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: req2Digest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 210,
          passedTests: 2,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "Tests  2 passed (2)",
        },
      ],
    });
    const repeatEval = evaluateDeliveryStatus(repeatCmdTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(repeatEval.verificationState).toBe("verified_current");
    expect(repeatEval.verificationEvidence.appliesToCurrentState).toBe(true);
    expect(repeatEval.verificationEvidence.repeatedCommandAfterRequirementChange).toBe(true);
    expect(repeatEval.verificationEvidence.coverageBoundaryNote).toMatch(/same command/i);
    expect(repeatEval.verificationEvidence.coverageBoundaryNote).toMatch(/human acceptance/i);
    expect(repeatEval.limitations.some((l) => /same command/i.test(l))).toBe(true);
    expect(repeatEval.activeRequirements.map((r) => r.id)).toEqual(["R1", "R2"]);

    // Even when a different verification command runs after R2, coverageBoundaryNote stays honest
    const newCmdTask = makeBaseTask({
      requirements: task.requirements,
      verifications: [
        ...repeatCmdTask.verifications,
        {
          ...repeatCmdTask.verifications[1]!,
          id: "v-3",
          command: "vitest run test/basic.test.ts test/edge.test.ts",
        },
      ],
    });
    const newCmdEval = evaluateDeliveryStatus(newCmdTask, "digest-v1-aaaa", ["src/app.ts"]);
    expect(newCmdEval.verificationEvidence.repeatedCommandAfterRequirementChange).toBe(false);
    expect(newCmdEval.verificationEvidence.coverageBoundaryNote).toMatch(/does not automatically prove/i);
  });

  it("persists tasks atomically and produces sanitized logs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-core-store-"));
    try {
      const store = new TaskStore(tmpDir);
      const task = makeBaseTask();
      store.save(task);
      expect(store.load(task.taskId).title).toBe("Test task");
      expect(store.list().map((t) => t.taskId)).toContain(task.taskId);

      store.appendEvent(
        task.taskId,
        "test_event",
        { authorization: "Bearer sk-super-secret-123456", note: "ok" },
        { extraSecrets: ["sk-super-secret-123456"] },
      );
      const exported = JSON.stringify(store.buildMinimalSanitizedExport(task, ["sk-super-secret-123456"]));
      expect(exported).not.toContain("sk-super-secret-123456");
      expect(exported).toContain("[REDACTED]");

      // Per-task atomic O_CREAT|O_EXCL lockfile: blocks second acquisition, verifies token on release, reclaims dead PID
      const lock1 = store.acquireTaskLock(task.taskId, "verify");
      expect(store.readActiveTaskLock(task.taskId)?.token).toBe(lock1.token);
      expect(() => store.acquireTaskLock(task.taskId, "turn")).toThrow(TaskLockBusyError);

      // Foreign/wrong token handle MUST NOT delete lock1
      store.releaseTaskLock({ ...lock1, token: "wrong-token" });
      expect(fs.existsSync(lock1.lockPath)).toBe(true);

      // Owner release removes lock cleanly
      store.releaseTaskLock(lock1);
      expect(fs.existsSync(lock1.lockPath)).toBe(false);

      // Dead-PID stale lockfile is reclaimed safely
      fs.writeFileSync(
        lock1.lockPath,
        JSON.stringify({ pid: 99999999, token: "stale-dead-token", operation: "verify", acquiredAt: new Date().toISOString() }),
        "utf8",
      );
      const lock2 = store.acquireTaskLock(task.taskId, "turn");
      expect(lock2.pid).toBe(process.pid);
      expect(lock2.operation).toBe("turn");
      store.releaseTaskLock(lock2);
      expect(fs.existsSync(lock2.lockPath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recognizes native node --test summaries identically across Node 20 TAP and Node 24 spec, rejects fragments/all-skipped/zero/failed-exit/cancelled, separates command vs tests vs coverage, and preserves existing reporters", () => {
    const node20Tap1Pass = [
      "TAP version 13",
      "# Subtest: sample",
      "ok 1 - sample",
      "  ---",
      "  duration_ms: 0.47875",
      "  type: 'test'",
      "  ...",
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
      "# duration_ms 60.441583",
    ].join("\n");

    const node24Spec1Pass = [
      "✔ sample (0.466833ms)",
      "ℹ tests 1",
      "ℹ suites 0",
      "ℹ pass 1",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 59.752167",
    ].join("\n");

    const node24SpecAnsi1Pass = [
      "\x1b[32m✔ sample \x1b[90m(0.462ms)\x1b[39m\x1b[39m",
      "\x1b[34mℹ tests 1\x1b[39m",
      "\x1b[34mℹ suites 0\x1b[39m",
      "\x1b[34mℹ pass 1\x1b[39m",
      "\x1b[34mℹ fail 0\x1b[39m",
      "\x1b[34mℹ cancelled 0\x1b[39m",
      "\x1b[34mℹ skipped 0\x1b[39m",
      "\x1b[34mℹ todo 0\x1b[39m",
      "\x1b[34mℹ duration_ms 59.357375\x1b[39m",
    ].join("\n");

    // 1. Node 20 default TAP 1-pass and Node 24 default spec 1-pass (plain & ANSI) are recognized identically
    for (const [label, sample] of [
      ["node20_tap_1pass", node20Tap1Pass],
      ["node24_spec_1pass", node24Spec1Pass],
      ["node24_spec_ansi_1pass", node24SpecAnsi1Pass],
    ] as const) {
      const res = analyzeVerificationOutput("node --test test/calc.test.mjs", 0, false, sample);
      expect(res.outcome, label).toBe("passed");
      expect(res.verificationKind, label).toBe("test_suite");
      expect(res.passedTests, label).toBe(1);
      expect(res.failedTests, label).toBe(0);
      expect(res.zeroTestsDetected, label).toBe(false);
    }

    // 2. Failures (real exit 1, wrapper exit 0 with fail 1, and cancelled > 0 with fail 0 and wrapper exit 0)
    const specFail = [
      "✔ ok (0.48ms)",
      "✖ bad (0.51ms)",
      "ℹ tests 2",
      "ℹ suites 0",
      "ℹ pass 1",
      "ℹ fail 1",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 60.95",
      "",
      "✖ failing tests:",
      "✖ bad (0.51ms)",
    ].join("\n");
    const rSpecFail = analyzeVerificationOutput("node --test", 1, false, specFail);
    expect(rSpecFail.outcome).toBe("failed");
    expect(rSpecFail.verificationKind).toBe("test_suite");
    expect(rSpecFail.passedTests).toBe(1);
    expect(rSpecFail.failedTests).toBe(1);

    const rSpecFailWrapper0 = analyzeVerificationOutput("wrapper.sh", 0, false, specFail);
    expect(rSpecFailWrapper0.outcome).toBe("failed");
    expect(rSpecFailWrapper0.verificationKind).toBe("test_suite");
    expect(rSpecFailWrapper0.failedTests).toBe(1);

    const specCancelled = [
      "✔ ok (0.4ms)",
      "✖ slow (22.0ms)",
      "ℹ tests 2",
      "ℹ suites 0",
      "ℹ pass 1",
      "ℹ fail 0",
      "ℹ cancelled 1",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 369.8",
    ].join("\n");
    const tapCancelled = specCancelled.replaceAll("ℹ ", "# ");
    for (const sample of [specCancelled, tapCancelled]) {
      const r = analyzeVerificationOutput("wrapper.sh", 0, false, sample);
      expect(r.outcome).toBe("failed");
      expect(r.verificationKind).toBe("test_suite");
      expect(r.passedTests).toBe(1);
      expect(r.failedTests).toBe(1);
    }

    // 3. All-skipped, all-todo, and zero tests MUST classify as `no_tests` (NEVER passing)
    const specAllSkipped = [
      "﹣ sk1 (0.48ms) # SKIP",
      "﹣ sk2 (0.04ms) # later",
      "ℹ tests 2",
      "ℹ suites 0",
      "ℹ pass 0",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 2",
      "ℹ todo 0",
      "ℹ duration_ms 58.95",
    ].join("\n");
    const tapAllSkipped = "TAP version 13\n" + specAllSkipped.replaceAll("ℹ ", "# ");
    const specAllTodo = [
      "✔ td1 (0.75ms) # TODO",
      "ℹ tests 1",
      "ℹ suites 0",
      "ℹ pass 0",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 1",
      "ℹ duration_ms 60.43",
    ].join("\n");
    const specZero = [
      "ℹ tests 0",
      "ℹ suites 0",
      "ℹ pass 0",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 4.77",
    ].join("\n");
    const tapZero = specZero.replaceAll("ℹ ", "# ");

    for (const [label, sample] of [
      ["spec_all_skipped", specAllSkipped],
      ["tap_all_skipped", tapAllSkipped],
      ["spec_all_todo", specAllTodo],
      ["spec_zero", specZero],
      ["tap_zero", tapZero],
    ] as const) {
      const r = analyzeVerificationOutput("node --test", 0, false, sample);
      expect(r.outcome, label).toBe("no_tests");
      expect(r.verificationKind, label).toBe("test_suite");
      expect(r.passedTests, label).toBe(0);
      expect(r.failedTests, label).toBe(0);
      expect(r.zeroTestsDetected, label).toBe(true);
    }

    // Mixed pass + skip still counts positive executed passing test
    const specPassAndSkip = [
      "✔ ok (0.50ms)",
      "﹣ sk (0.04ms) # SKIP",
      "ℹ tests 2",
      "ℹ suites 0",
      "ℹ pass 1",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 1",
      "ℹ todo 0",
      "ℹ duration_ms 59.49",
    ].join("\n");
    const rPassSkip = analyzeVerificationOutput("node --test", 0, false, specPassAndSkip);
    expect(rPassSkip.outcome).toBe("passed");
    expect(rPassSkip.verificationKind).toBe("test_suite");
    expect(rPassSkip.passedTests).toBe(1);
    expect(rPassSkip.failedTests).toBe(0);

    // 4. Actual command failure (exitCode != 0) MUST fail even if summary shows pass 1, fail 0 (e.g. after hook or chained && false)
    for (const sample of [node20Tap1Pass, node24Spec1Pass]) {
      const r = analyzeVerificationOutput("node --test && false", 1, false, sample);
      expect(r.outcome).toBe("failed");
      expect(r.verificationKind).toBe("test_suite");
      expect(r.passedTests).toBe(1);
      expect(r.failedTests).toBe(0);
    }

    // 5. Fragments, truncated summaries, mixed prefixes, incoherent counts, and ordinary exit-0 commands
    //    MUST stay `command_only` (NEVER promoted to `test_suite`)
    const negativeCommandOnlyCases: Array<[string, string]> = [
      ["single_hash_pass", "# pass 1\n"],
      ["single_info_pass", "ℹ pass 1\n"],
      ["truncated_spec_no_tail", "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\n"],
      ["truncated_spec_no_duration", "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n"],
      ["bare_hash_trio_no_tap_header", "# tests 1\n# pass 1\n# fail 0\n"],
      ["tap_header_missing_fail", "TAP version 13\n# tests 1\n# pass 1\n"],
      ["tap_header_incoherent_counts", "TAP version 13\n# tests 1\n# pass 2\n# fail 0\n"],
      ["mixed_prefixes", "ℹ tests 1\n# suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 10.0\n"],
      ["non_contiguous_lines", "ℹ tests 1\nrandom stdout\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 10.0\n"],
      ["incoherent_sum", "ℹ tests 3\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 10.0\n"],
      ["ordinary_echo", "ok\npass 1\n"],
      ["dot_reporter_no_summary", ".\n"],
    ];
    for (const [label, sample] of negativeCommandOnlyCases) {
      const r = analyzeVerificationOutput("echo fake", 0, false, sample);
      expect(r.outcome, label).toBe("passed");
      expect(r.verificationKind, label).toBe("command_only");
      expect(r.passedTests, label).toBeNull();
      expect(r.failedTests, label).toBeNull();
    }

    // 6. Explicit three-way separation in evaluateDeliveryStatus:
    //    (a) command exit 0 / fragment -> command_only (needs_verification)
    //    (b) real node --test pass -> verified_current (ready_for_review)
    //    (c) business coverage & human acceptance remain explicitly bounded
    const fragEval = evaluateDeliveryStatus(
      makeVerTask(analyzeVerificationOutput("echo '# pass 1'", 0, false, "# pass 1\n"), "echo '# pass 1'"),
      "digest-v1-aaaa",
      ["src/app.ts"],
    );
    expect(fragEval.verificationState).toBe("command_only");
    expect(fragEval.verifiedByTests).toBe(false);
    expect(fragEval.reviewReadiness).toBe("needs_verification");

    for (const sample of [node20Tap1Pass, node24Spec1Pass]) {
      const ev = evaluateDeliveryStatus(
        makeVerTask(analyzeVerificationOutput("node --test test/calc.test.mjs", 0, false, sample), "node --test test/calc.test.mjs"),
        "digest-v1-aaaa",
        ["src/app.ts"],
      );
      expect(ev.verificationState).toBe("verified_current");
      expect(ev.verifiedByTests).toBe(true);
      expect(ev.reviewReadiness).toBe("ready_for_review");
      expect(ev.verificationEvidence.coverageBoundaryNote).toMatch(/does not automatically prove/i);
      expect(ev.verificationEvidence.coverageBoundaryNote).toMatch(/human acceptance/i);
    }

    // 7. Regression check for all previously supported reporters
    const vitestAnsi = analyzeVerificationOutput("vitest run", 0, false, "\x1b[32mTests  4 passed (4)\x1b[39m\n");
    expect(vitestAnsi).toMatchObject({ outcome: "passed", verificationKind: "test_suite", passedTests: 4, failedTests: 0 });

    const jestFail = analyzeVerificationOutput("jest", 1, false, "Tests: 2 failed, 3 passed, 5 total\n");
    expect(jestFail).toMatchObject({ outcome: "failed", verificationKind: "test_suite", passedTests: 3, failedTests: 2 });

    const cargoPass = analyzeVerificationOutput("cargo test", 0, false, "test result: ok. 4 passed; 0 failed; 0 ignored;\n");
    expect(cargoPass).toMatchObject({ outcome: "passed", verificationKind: "test_suite", passedTests: 4, failedTests: 0 });

    const unittestPass = analyzeVerificationOutput("python3 -m unittest", 0, false, "Ran 5 tests in 0.010s\n\nOK\n");
    expect(unittestPass).toMatchObject({ outcome: "passed", verificationKind: "test_suite", passedTests: 5, failedTests: 0 });

    const unittestFail = analyzeVerificationOutput("python3 -m unittest", 1, false, "Ran 5 tests in 0.010s\n\nFAILED (failures=1, errors=1)\n");
    expect(unittestFail).toMatchObject({ outcome: "failed", verificationKind: "test_suite", passedTests: 3, failedTests: 2 });

    const pytestPass = analyzeVerificationOutput("pytest", 0, false, "=== 3 passed in 0.12s ===\n");
    expect(pytestPass).toMatchObject({ outcome: "passed", verificationKind: "test_suite", passedTests: 3, failedTests: 0 });

    const goPass = analyzeVerificationOutput("go test ./...", 0, false, "ok  \texample.com/pkg\t0.012s\n");
    expect(goPass).toMatchObject({ outcome: "passed", verificationKind: "test_suite", passedTests: 1, failedTests: 0 });

    // 8. Live native `node --test` subprocess calibration on the host Node runtime (default spec, explicit TAP, ANSI, fail, all-skipped, zero tests)
    const sampleDir = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-node-native-"));
    try {
      const passFile = path.join(sampleDir, "pass.test.mjs");
      const failFile = path.join(sampleDir, "fail.test.mjs");
      const skipFile = path.join(sampleDir, "skip.test.mjs");
      const emptyDir = path.join(sampleDir, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.writeFileSync(passFile, 'import test from "node:test";\ntest("sample", () => {});\n', "utf8");
      fs.writeFileSync(failFile, 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("bad", () => { assert.equal(1, 2); });\n', "utf8");
      fs.writeFileSync(skipFile, 'import test from "node:test";\ntest("sk", { skip: true }, () => {});\n', "utf8");

      const runNodeTest = (args: string[], cwd: string, extraEnv: Record<string, string> = {}) => {
        const env = { ...process.env, ...extraEnv };
        if (!("FORCE_COLOR" in extraEnv)) delete env.FORCE_COLOR;
        const r = spawnSync(process.execPath, ["--test", ...args], { cwd, env, encoding: "utf8" });
        return {
          code: r.status ?? 1,
          out: `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim(),
        };
      };

      const liveDefault = runNodeTest([passFile], sampleDir);
      expect(analyzeVerificationOutput("node --test", liveDefault.code, false, liveDefault.out)).toMatchObject({
        outcome: "passed",
        verificationKind: "test_suite",
        passedTests: 1,
        failedTests: 0,
      });

      const liveTap = runNodeTest(["--test-reporter=tap", passFile], sampleDir);
      expect(analyzeVerificationOutput("node --test --test-reporter=tap", liveTap.code, false, liveTap.out)).toMatchObject({
        outcome: "passed",
        verificationKind: "test_suite",
        passedTests: 1,
        failedTests: 0,
      });

      const liveColor = runNodeTest([passFile], sampleDir, { FORCE_COLOR: "1" });
      expect(analyzeVerificationOutput("node --test", liveColor.code, false, liveColor.out)).toMatchObject({
        outcome: "passed",
        verificationKind: "test_suite",
        passedTests: 1,
        failedTests: 0,
      });

      const liveFail = runNodeTest([failFile], sampleDir);
      expect(analyzeVerificationOutput("node --test", liveFail.code, false, liveFail.out)).toMatchObject({
        outcome: "failed",
        verificationKind: "test_suite",
        passedTests: 0,
        failedTests: 1,
      });

      const liveSkip = runNodeTest([skipFile], sampleDir);
      expect(analyzeVerificationOutput("node --test", liveSkip.code, false, liveSkip.out)).toMatchObject({
        outcome: "no_tests",
        verificationKind: "test_suite",
        passedTests: 0,
        failedTests: 0,
        zeroTestsDetected: true,
      });

      const liveZero = runNodeTest([], emptyDir);
      expect(analyzeVerificationOutput("node --test", liveZero.code, false, liveZero.out)).toMatchObject({
        outcome: "no_tests",
        verificationKind: "test_suite",
        passedTests: 0,
        failedTests: 0,
        zeroTestsDetected: true,
      });
    } finally {
      fs.rmSync(sampleDir, { recursive: true, force: true });
    }
  });

  it("A2 snapshotMismatch supersedes any earlier passing verification on the same expectedWorkspaceDigest and blocks ready_for_review", () => {
    const reqDigest = computeRequirementsDigest(makeBaseTask().requirements);
    const taskWithPriorPassAndMismatch = makeBaseTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T10:01:00.000Z",
          command: "node --test test/calc.test.mjs",
          workspaceDigest: "digest-v1-aaaa",
          requirementsDigest: reqDigest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 100,
          passedTests: 1,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "ok",
        },
        {
          id: "v-2",
          timestamp: "2026-12-24T10:02:00.000Z",
          command: "node --test test/calc.test.mjs",
          workspaceDigest: "digest-tampered-9999",
          expectedWorkspaceDigest: "digest-v1-aaaa",
          snapshotMismatch: true,
          requirementsDigest: reqDigest,
          verificationKind: "command_only",
          exitCode: null,
          timedOut: false,
          durationMs: 15,
          passedTests: null,
          failedTests: null,
          zeroTestsDetected: false,
          outcome: "error",
          outputSnippet: "[HARGENT_SNAPSHOT_MISMATCH] copied snapshot differed",
        },
      ],
    });

    const evalRes = evaluateDeliveryStatus(taskWithPriorPassAndMismatch, "digest-v1-aaaa", ["src/app.ts"]);
    expect(evalRes.verificationState).toBe("failed");
    expect(evalRes.verifiedByTests).toBe(false);
    expect(evalRes.reviewReadiness).toBe("failed");
    expect(evalRes.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(evalRes.verificationEvidence.invalidationReasons).toContain("snapshot_mismatch");
    expect(evalRes.verificationEvidence.latestRecord?.id).toBe("v-2");
    expect(evalRes.verificationEvidence.latestRecord?.snapshotMismatch).toBe(true);
    expect(evalRes.verificationEvidence.latestPriorPassRecord?.id).toBe("v-1");
  });

  it("A1 summary parser boundaries: rejects incomplete cancelled/unbalanced TAP and Go [no tests to run], preserves mixed Go packages without inflating case count by package count, and keeps interrupt-first precedence", () => {
    // 1. Incomplete TAP with `# cancelled > 0` MUST fail even on exit 0
    const tapCancel = "TAP version 13\n# tests 3\n# pass 1\n# fail 0\n# cancelled 2\n";
    const rTapCancel = analyzeVerificationOutput("node --test", 0, false, tapCancel);
    expect(rTapCancel.outcome).toBe("failed");
    expect(rTapCancel.verificationKind).toBe("test_suite");
    expect(rTapCancel.passedTests).toBe(1);
    expect(rTapCancel.failedTests).toBe(2);

    // 2. Unbalanced minimal TAP (`pass + fail !== tests`) and truncated Node TAP tail MUST NOT count as verified test_suite
    const tapUnbalanced = "TAP version 13\n# tests 3\n# pass 1\n# fail 0\n";
    const rTapUnbalanced = analyzeVerificationOutput("node --test", 0, false, tapUnbalanced);
    expect(rTapUnbalanced.outcome).toBe("passed");
    expect(rTapUnbalanced.verificationKind).toBe("command_only");
    expect(rTapUnbalanced.passedTests).toBeNull();
    expect(rTapUnbalanced.failedTests).toBeNull();

    const tapTruncatedWithSkipped = "TAP version 13\n# tests 3\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 2\n";
    const rTapTrunc = analyzeVerificationOutput("node --test", 0, false, tapTruncatedWithSkipped);
    expect(rTapTrunc.verificationKind).toBe("command_only");
    expect(rTapTrunc.passedTests).toBeNull();

    // Exact-balance minimal TAP 13 MUST remain supported
    const tapMinimalValid = "TAP version 13\n# tests 2\n# pass 2\n# fail 0\n";
    expect(analyzeVerificationOutput("node --test", 0, false, tapMinimalValid)).toMatchObject({
      outcome: "passed",
      verificationKind: "test_suite",
      passedTests: 2,
      failedTests: 0,
    });
    const tapMinimalZero = "TAP version 13\n# tests 0\n# pass 0\n# fail 0\n";
    expect(analyzeVerificationOutput("node --test", 0, false, tapMinimalZero)).toMatchObject({
      outcome: "no_tests",
      verificationKind: "test_suite",
      passedTests: 0,
      failedTests: 0,
      zeroTestsDetected: true,
    });

    // 3. Go packages with only `[no tests to run]` or `[no test files]` MUST classify as `no_tests` (0 passed)
    for (const [label, sample] of [
      ["go_no_tests_to_run", "ok  \texample/cli\t0.102s [no tests to run]\n"],
      ["go_cached_no_tests_to_run", "ok  \texample/cli\t(cached) [no tests to run]\n"],
      ["go_mixed_empty_only", "?   \texample/util\t[no test files]\nok  \texample/cli\t0.102s [no tests to run]\n"],
    ] as const) {
      const r = analyzeVerificationOutput("go test -run Missing ./...", 0, false, sample);
      expect(r.outcome, label).toBe("no_tests");
      expect(r.verificationKind, label).toBe("test_suite");
      expect(r.passedTests, label).toBe(0);
      expect(r.failedTests, label).toBe(0);
      expect(r.zeroTestsDetected, label).toBe(true);
    }

    // 4. Mixed Go packages (some empty, some real passing) MUST NOT be falsely killed,
    //    and non-verbose multi-package output MUST NOT inflate passedTests by package count
    const goMixedPass = [
      "?   \texample/util\t[no test files]",
      "ok  \texample/cli\t0.102s [no tests to run]",
      "ok  \texample/core\t0.015s",
      "ok  \texample/store\t(cached)",
    ].join("\n");
    const rGoMixed = analyzeVerificationOutput("go test ./...", 0, false, goMixedPass);
    expect(rGoMixed.outcome).toBe("passed");
    expect(rGoMixed.verificationKind).toBe("test_suite");
    expect(rGoMixed.passedTests).toBe(1);
    expect(rGoMixed.failedTests).toBe(0);
    expect(rGoMixed.zeroTestsDetected).toBe(false);

    // 5. Verbose Go output with explicit top-level `--- PASS:` / `--- FAIL:` uses real per-test counts
    const goVerbosePass = [
      "=== RUN   TestAdd",
      "--- PASS: TestAdd (0.00s)",
      "=== RUN   TestSub",
      "    --- PASS: TestSub/subcase (0.00s)",
      "--- PASS: TestSub (0.00s)",
      "PASS",
      "ok  \texample/core\t0.015s",
      "ok  \texample/cli\t0.010s [no tests to run]",
    ].join("\n");
    expect(analyzeVerificationOutput("go test -v ./...", 0, false, goVerbosePass)).toMatchObject({
      outcome: "passed",
      verificationKind: "test_suite",
      passedTests: 2,
      failedTests: 0,
      zeroTestsDetected: false,
    });

    // Go package failure (e.g. build failed) alongside a passing package MUST fail
    const goMixedFail = "ok  \texample/core\t0.015s\nFAIL\texample/api [build failed]\n";
    expect(analyzeVerificationOutput("go test ./...", 1, false, goMixedFail)).toMatchObject({
      outcome: "failed",
      verificationKind: "test_suite",
      failedTests: 1,
    });

    // Stray `--- PASS:` without Go package summary stays command_only
    expect(analyzeVerificationOutput("echo fake", 0, false, "--- PASS: TestFake (0.00s)\n")).toMatchObject({
      outcome: "passed",
      verificationKind: "command_only",
      passedTests: null,
      failedTests: null,
    });

    // 6. Interrupt-first precedence remains preserved on Go & TAP outputs
    expect(
      analyzeVerificationOutput("go test ./...", 130, false, "ok  \texample/core\t0.015s\n", [], {
        interrupted: true,
        signal: "SIGINT",
      }).outcome,
    ).toBe("interrupted");
  });
});
