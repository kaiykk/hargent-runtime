import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildActiveTaskContract,
  buildStableSystemPrompt,
  computeRequirementsDigest,
  evaluateDeliveryStatus,
  type TaskRecord,
} from "../packages/core/src/index.js";
import { discoverWorkspaceConventionEntries } from "../packages/cli/src/workspace-manager.js";
import { inspectedFileCalls, createNonExecutingDockerDouble, FAKE_IMAGE, LOG_SENTINEL, runBuiltCli, signoffClause } from "./cli-offline-fixture.js";

const RULE_SENTINEL = "REPO_RULE_BODY_SENTINEL_DO_NOT_AUTO_UPLOAD_7913";
const PARENT_RULE_SENTINEL = "PARENT_DIR_RULE_SENTINEL_MUST_NOT_BE_SEEN_4821";

interface RecordedWireRequest {
  url: string;
  model: string;
  thinking: unknown;
  reasoningEffort: unknown;
  systemPrompt: string;
  userMessages: string[];
  latestUserMessage: string;
  rawBody: string;
}

function createGenericSampleRepo(baseDir: string, options: { withAgentsMd?: boolean } = {}): string {
  // Place an unrelated AGENTS.md in the parent directory to verify host/parent directories are never discovered.
  fs.writeFileSync(
    path.join(baseDir, "AGENTS.md"),
    `# Parent Outside Repo\n${PARENT_RULE_SENTINEL}\n`,
    "utf8",
  );

  const repoDir = path.join(baseDir, "sample-service");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "sample-service", type: "module" }, null, 2) + "\n",
    "utf8",
  );
  if (options.withAgentsMd !== false) {
    fs.writeFileSync(
      path.join(repoDir, "AGENTS.md"),
      `# Sample Repository Guidelines\nKeep parser pure.\n${RULE_SENTINEL}\n`,
      "utf8",
    );
  }
  fs.writeFileSync(
    path.join(repoDir, "src", "quota.mjs"),
    `export function normalizeWindowSec(raw) {\n  return Number(raw);\n}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "test", "quota.test.mjs"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { normalizeWindowSec } from "../src/quota.mjs";\n\ntest("parses numeric window", () => {\n  assert.equal(normalizeWindowSec(20), 20);\n});\n`,
    "utf8",
  );
  for (const args of [
    ["init", "-q"],
    ["config", "user.name", "Sample Dev"],
    ["config", "user.email", "dev@sample.local"],
    ["add", "-A"],
    ["commit", "-q", "-m", "initial commit"],
  ]) {
    const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return repoDir;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

type MockResponseAction =
  | { kind: "text"; text: string }
  | { kind: "tool_call"; id: string; name: string; argumentsObj: Record<string, unknown> };

function sendSseAction(res: http.ServerResponse, action: MockResponseAction): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const base = {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "deepseek-flash",
  };
  if (action.kind === "tool_call") {
    const chunk1 = {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: inspectedFileCalls(action.id, action.name, action.argumentsObj),
          },
          finish_reason: null,
        },
      ],
    };
    const chunk2 = {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    };
    res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
    res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }

  const chunk1 = {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant", content: action.text }, finish_reason: null }],
  };
  const chunk2 = {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function startWireCapturingUpstream(
  responder: (req: RecordedWireRequest, index: number) => MockResponseAction,
): Promise<{
  baseUrl: string;
  requests: RecordedWireRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedWireRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(rawBody) as {
        model?: string;
        thinking?: unknown;
        reasoning_effort?: unknown;
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const systemMsg = messages.find((m) => m.role === "system");
      const userMessages = messages
        .filter((m) => m.role === "user")
        .map((m) => extractMessageText(m.content));
      const record: RecordedWireRequest = {
        url: req.url ?? "",
        model: parsed.model ?? "",
        thinking: parsed.thinking,
        reasoningEffort: parsed.reasoning_effort,
        systemPrompt: systemMsg ? extractMessageText(systemMsg.content) : "",
        userMessages,
        latestUserMessage: userMessages[userMessages.length - 1] ?? "",
        rawBody,
      };
      const idx = requests.length;
      requests.push(record);
      sendSseAction(res, responder(record, idx));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makePureTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = "2026-12-24T12:00:00.000Z";
  return {
    schemaVersion: 1,
    taskId: "t-20261224-pure01",
    title: "Normalize quota window",
    createdAt: now,
    updatedAt: now,
    status: "awaiting_input",
    source: {
      repoPath: "/host/private/user/repo",
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      dirtyAtStart: false,
      dirtyFilesAtStart: [],
      initMode: "head",
    },
    workspacePath: "/host/private/state/tasks/t-20261224-pure01/workspace",
    workspaceBaseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    lastKnownWorkspaceFingerprint: "ws-digest-v1-111111111111",
    dockerImage: FAKE_IMAGE,
    containerWorkdir: "/workspace",
    model: "deepseek-flash",
    requiredEffort: "max",
    upstreamMode: "local_test_gateway",
    copyDeps: false,
    requirements: [
      { id: "R1", turn: 1, kind: "initial", text: "Normalize numeric timeout window", status: "active", addedAt: now },
    ],
    turns: [
      {
        turnNumber: 1,
        kind: "initial",
        userPrompt: "Normalize numeric timeout window",
        startedAt: now,
        endedAt: now,
        durationMs: 500,
        stopReason: "completed",
        agentTurns: 2,
        toolCalls: 1,
        toolErrors: 0,
        workspaceDigestBefore: "ws-digest-v0-000000000000",
        workspaceDigestAfter: "ws-digest-v1-111111111111",
        changedFiles: ["src/quota.mjs"],
        assistantSummary: "Updated quota parser",
        protocolViolations: 0,
      },
    ],
    verifications: [],
    protocolViolationsTotal: 0,
    excludedSensitiveFiles: [],
    piSessionFile: "/host/private/state/tasks/t-20261224-pure01/pi-session.jsonl",
    notes: [],
    ...overrides,
  };
}

describe("Multi-turn verification applicability, handover visibility, and workspace convention pointers", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("multi-process CLI + Pi + loopback: separates historical pass from stale current state across start -> verify -> no-msg resume -> continue -> verify -> review", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-handover-wire-"));
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const repoDir = createGenericSampleRepo(tmpBase);
    const stateDir = path.join(tmpBase, "state");
    const patchOut = path.join(tmpBase, "out.patch");
    const fakeDocker = createNonExecutingDockerDouble(tmpBase);

    const upstream = await startWireCapturingUpstream((_req, idx) => {
      if (idx === 0) {
        return {
          kind: "tool_call",
          id: "call_write_1",
          name: "write",
          argumentsObj: {
            path: "/workspace/src/quota.mjs",
            content: `export function normalizeWindowSec(raw) {\n  const n = Number(raw);\n  return Number.isFinite(n) ? n : 20;\n}\n`,
          },
        };
      }
      if (idx === 1) {
        return { kind: "text", text: "Turn 1 updated src/quota.mjs." };
      }
      if (idx === 2) {
        return { kind: "text", text: "No-message resume confirmed workspace and verification are unchanged." };
      }
      if (idx === 3) {
        return { kind: "text", text: "Acknowledged R2 constraint; no files changed yet." };
      }
      return { kind: "text", text: "Acknowledged R3 review feedback; no files changed yet." };
    });
    cleanups.push(() => upstream.close());

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "test-handover-key-012345",
      HARGENT_UPSTREAM_URL: upstream.baseUrl,
      HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
      HARGENT_STATE_DIR: stateDir,
      FAKE_DOCKER_VERIFY_MODE: "pass",
    });

    // 1. Start (edits file)
    const startRes = await runBuiltCli(
      [
        "start",
        "--repo",
        repoDir,
        "--image",
        FAKE_IMAGE,
        "--task",
        "Normalize timeout window values safely in src/quota.mjs",
        "--json",
      ],
      baseEnv,
    );
    expect(startRes.code, startRes.stderr).toBe(0);
    const taskId: string = JSON.parse(startRes.stdout).task.taskId;

    await signoffClause(stateDir, taskId, "R1");

    // 2. Verify Turn 1 -> verified_current
    const verify1Res = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/quota.test.mjs", "--json"],
      baseEnv,
    );
    expect(verify1Res.code, verify1Res.stderr).toBe(0);
    expect(JSON.parse(verify1Res.stdout).assessment.verificationState).toBe("verified_current");

    // 3. Positive control: no-message resume with unchanged workspace & requirements
    const resumeCtrlRes = await runBuiltCli(["resume", taskId, "--json"], baseEnv);
    expect(resumeCtrlRes.code, resumeCtrlRes.stderr).toBe(0);
    expect(JSON.parse(resumeCtrlRes.stdout).assessment.verificationState).toBe("verified_current");
    expect(JSON.parse(resumeCtrlRes.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    const resumeCtrlWire = upstream.requests[2]!;
    expect(resumeCtrlWire.thinking).toEqual({ type: "enabled" });
    expect(resumeCtrlWire.reasoningEffort).toBe("max");
    expect(resumeCtrlWire.latestUserMessage).toContain("verified_current");
    expect(resumeCtrlWire.latestUserMessage).toContain("appliesToCurrentState=true");
    expect(resumeCtrlWire.latestUserMessage).not.toContain(LOG_SENTINEL);
    expect(resumeCtrlWire.latestUserMessage).not.toContain(tmpBase);

    // 4. Turn 2: continue with new constraint R2 WITHOUT modifying files
    const continueRes = await runBuiltCli(
      [
        "continue",
        taskId,
        "--message",
        "Reject negative or non-numeric string inputs instead of defaulting",
        "--json",
      ],
      baseEnv,
    );
    expect(continueRes.code, continueRes.stderr).toBe(0);
    const continueJson = JSON.parse(continueRes.stdout);
    expect(continueJson.assessment.verificationState).toBe("stale");
    expect(continueJson.assessment.reviewReadiness).toBe("needs_verification");

    const continueWire = upstream.requests[3]!;
    expect(continueWire.latestUserMessage).toContain("[R1 | turn 1 | initial]");
    expect(continueWire.latestUserMessage).toContain("[R2 | turn 3 | constraint]");
    expect(continueWire.latestUserMessage).toContain("stale");
    expect(continueWire.latestUserMessage).toContain("appliesToCurrentState=false");
    expect(continueWire.latestUserMessage).toContain("requirements_changed");
    expect(continueWire.latestUserMessage).not.toContain("## Latest Recorded Verification\n- Command:");
    expect(continueWire.latestUserMessage).not.toContain(LOG_SENTINEL);
    expect(continueWire.latestUserMessage).not.toContain(tmpBase);

    // Normal export-patch MUST still refuse (exit 2)
    const exportStale1 = await runBuiltCli(["export-patch", taskId, "--out", patchOut, "--json"], baseEnv);
    expect(exportStale1.code).toBe(2);

    // 5. Re-verify with the SAME command -> verified_current
    const verify2Res = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/quota.test.mjs", "--json"],
      baseEnv,
    );
    expect(verify2Res.code, verify2Res.stderr).toBe(0);
    expect(JSON.parse(verify2Res.stdout).assessment.verificationState).toBe("verified_current");

    // 6. Turn 4: review feedback R3 WITHOUT modifying files
    const reviewRes = await runBuiltCli(
      [
        "review",
        taskId,
        "--feedback",
        "Add boundary assertions for zero and NaN string inputs",
        "--json",
      ],
      baseEnv,
    );
    expect(reviewRes.code, reviewRes.stderr).toBe(0);
    const reviewJson = JSON.parse(reviewRes.stdout);
    expect(reviewJson.assessment.verificationState).toBe("stale");
    expect(reviewJson.assessment.reviewReadiness).toBe("needs_verification");

    const reviewWire = upstream.requests[4]!;
    expect(reviewWire.latestUserMessage).toContain("[R1 | turn 1 | initial]");
    expect(reviewWire.latestUserMessage).toContain("[R2 | turn 3 | constraint]");
    expect(reviewWire.latestUserMessage).toContain("[R3 | turn 4 | review]");
    expect(reviewWire.latestUserMessage).toContain("stale");
    expect(reviewWire.latestUserMessage).toContain("appliesToCurrentState=false");
    expect(reviewWire.latestUserMessage).toContain("requirements_changed");
    expect(reviewWire.latestUserMessage).not.toContain(LOG_SENTINEL);
    expect(reviewWire.latestUserMessage).not.toContain(tmpBase);
    // Earlier session turns remain preserved in Pi history
    expect(reviewWire.userMessages.length).toBeGreaterThanOrEqual(4);

    // Normal export-patch MUST still refuse (exit 2)
    const exportStale2 = await runBuiltCli(["export-patch", taskId, "--out", patchOut, "--json"], baseEnv);
    expect(exportStale2.code).toBe(2);

    // 7. Re-verify then `resume --message` (with message) MUST also invalidate verification as stale
    expect(
      (await runBuiltCli(["verify", taskId, "--cmd", "node --test test/quota.test.mjs", "--json"], baseEnv)).code,
    ).toBe(0);
    const resumeMsgRes = await runBuiltCli(
      ["resume", taskId, "--message", "Also guard Infinity values", "--json"],
      baseEnv,
    );
    expect(resumeMsgRes.code, resumeMsgRes.stderr).toBe(0);
    const resumeMsgJson = JSON.parse(resumeMsgRes.stdout);
    expect(resumeMsgJson.assessment.verificationState).toBe("stale");
    expect(resumeMsgJson.assessment.reviewReadiness).toBe("needs_verification");
    const resumeMsgWire = upstream.requests[5]!;
    expect(resumeMsgWire.latestUserMessage).toContain("[R4 | turn 5 | constraint]");
    expect(resumeMsgWire.latestUserMessage).toContain("stale");
    expect(resumeMsgWire.latestUserMessage).toContain("appliesToCurrentState=false");
    expect(resumeMsgWire.latestUserMessage).toContain("requirements_changed");
    expect((await runBuiltCli(["export-patch", taskId, "--out", patchOut, "--json"], baseEnv)).code).toBe(2);
  });

  it("multi-process CLI + Pi + loopback: exposes handover details in status and chat /status, repeat-command coverage caveat, and discoverable-vs-inspected workspace conventions without auto-uploading rule content", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-handover-ui-"));
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const repoDir = createGenericSampleRepo(tmpBase, { withAgentsMd: true });
    const stateDir = path.join(tmpBase, "state");
    const fakeDocker = createNonExecutingDockerDouble(tmpBase);

    const upstream = await startWireCapturingUpstream((_req, idx) => {
      if (idx === 0) {
        return {
          kind: "tool_call",
          id: "call_write_ui_1",
          name: "write",
          argumentsObj: {
            path: "/workspace/src/quota.mjs",
            content: `export function normalizeWindowSec(raw) {\n  const n = Number(raw);\n  return Number.isFinite(n) ? n : 20;\n}\n`,
          },
        };
      }
      if (idx === 1) {
        return { kind: "text", text: "Turn 1 complete." };
      }
      if (idx === 2) {
        return { kind: "text", text: "Turn 2 complete without reading AGENTS.md." };
      }
      if (idx === 3) {
        return {
          kind: "tool_call",
          id: "call_read_agents_ui",
          name: "read",
          argumentsObj: { path: "/workspace/AGENTS.md" },
        };
      }
      return { kind: "text", text: "Turn 3 read AGENTS.md via sandbox tool." };
    });
    cleanups.push(() => upstream.close());

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "test-handover-key-678901",
      HARGENT_UPSTREAM_URL: upstream.baseUrl,
      HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
      HARGENT_STATE_DIR: stateDir,
      FAKE_DOCKER_VERIFY_MODE: "pass",
    });

    const startRes = await runBuiltCli(
      [
        "start",
        "--repo",
        repoDir,
        "--image",
        FAKE_IMAGE,
        "--task",
        "Normalize timeout window values safely",
        "--json",
      ],
      baseEnv,
    );
    expect(startRes.code, startRes.stderr).toBe(0);
    const taskId: string = JSON.parse(startRes.stdout).task.taskId;

    // Turn 1 wire prompt: points to AGENTS.md as discoverable (not auto-loaded), NEVER uploads its body or parent AGENTS.md
    const startWire = upstream.requests[0]!;
    expect(startWire.latestUserMessage).toContain("AGENTS.md");
    expect(startWire.latestUserMessage).toMatch(/not auto-(?:loaded|read)/i);
    expect(startWire.rawBody).not.toContain(RULE_SENTINEL);
    expect(startWire.rawBody).not.toContain(PARENT_RULE_SENTINEL);

    // Before reading AGENTS.md, status distinguishes discoverable vs inspected (none)
    const statusUnread = await runBuiltCli(["status", taskId, "--json"], baseEnv);
    expect(statusUnread.code).toBe(0);
    const unreadJson = JSON.parse(statusUnread.stdout);
    expect(unreadJson.assessment.repoConventions).toEqual({
      discoverableFiles: ["AGENTS.md"],
      inspectedFiles: [],
      uninspectedFiles: ["AGENTS.md"],
    });

    // Verify Turn 1 -> Continue with R2 -> inspect status & chat /status while stale
    expect(
      (await runBuiltCli(["verify", taskId, "--cmd", "node --test test/quota.test.mjs", "--json"], baseEnv)).code,
    ).toBe(0);
    expect(
      (
        await runBuiltCli(
          ["continue", taskId, "--message", "Reject non-positive timeout values", "--json"],
          baseEnv,
        )
      ).code,
    ).toBe(0);

    const statusStale = await runBuiltCli(["status", taskId], baseEnv);
    expect(statusStale.code).toBe(0);
    expect(statusStale.stdout).toContain("[R1 | turn 1 | initial]");
    expect(statusStale.stdout).toContain("[R2 | turn 2 | constraint]");
    expect(statusStale.stdout).toContain("src/quota.mjs");
    expect(statusStale.stdout).toContain("node --test test/quota.test.mjs");
    expect(statusStale.stdout).toContain("appliesToCurrent=false");

    const chatStale = await runBuiltCli(["chat", "--task-id", taskId], baseEnv, "/status\n/quit\n");
    expect(chatStale.code, chatStale.stderr).toBe(0);
    expect(chatStale.stdout).toContain("[R1 | turn 1 | initial]");
    expect(chatStale.stdout).toContain("[R2 | turn 2 | constraint]");
    expect(chatStale.stdout).toContain("src/quota.mjs");
    expect(chatStale.stdout).toContain("node --test test/quota.test.mjs");
    expect(chatStale.stdout).toContain("appliesToCurrent=false");

    // status and chat /status must NEVER auto-execute historical verification commands
    const statusCountCheck = JSON.parse((await runBuiltCli(["status", taskId, "--json"], baseEnv)).stdout);
    expect(statusCountCheck.task.verifications.length).toBe(1);

    // Re-verify using the SAME command -> verified_current + honest coverage/acceptance caveat
    expect(
      (await runBuiltCli(["verify", taskId, "--cmd", "node --test test/quota.test.mjs", "--json"], baseEnv)).code,
    ).toBe(0);

    const statusRepeatJson = JSON.parse((await runBuiltCli(["status", taskId, "--json"], baseEnv)).stdout);
    expect(statusRepeatJson.assessment.verificationEvidence?.repeatedCommandAfterRequirementChange).toBe(true);
    expect(statusRepeatJson.assessment.verificationEvidence?.coverageBoundaryNote).toMatch(
      /does not automatically prove/i,
    );

    const statusRepeatText = await runBuiltCli(["status", taskId], baseEnv);
    expect(statusRepeatText.stdout).toMatch(/does not automatically prove/i);
    expect(statusRepeatText.stdout).toMatch(/human acceptance/i);

    const chatRepeat = await runBuiltCli(["chat", "--task-id", taskId], baseEnv, "/status\n/quit\n");
    expect(chatRepeat.stdout).toMatch(/does not automatically prove/i);
    expect(chatRepeat.stdout).toMatch(/human acceptance/i);

    // Review turn reads AGENTS.md via sandbox read tool -> inspectedFiles updates cleanly
    expect(
      (await runBuiltCli(["review", taskId, "--feedback", "Check AGENTS.md conventions", "--json"], baseEnv)).code,
    ).toBe(0);
    expect(upstream.requests[3]!.rawBody).not.toContain(RULE_SENTINEL);
    const statusReadJson = JSON.parse((await runBuiltCli(["status", taskId, "--json"], baseEnv)).stdout);
    expect(statusReadJson.assessment.repoConventions).toEqual({
      discoverableFiles: ["AGENTS.md"],
      inspectedFiles: ["AGENTS.md"],
      uninspectedFiles: [],
    });
  });

  it("pure state counterexamples: conservative unknown when current digest omitted, and never misreports failed/interrupted/timed_out/no_tests/command_only/legacy/workspace-changed records", () => {
    const baseTask = makePureTask();
    const req1Digest = computeRequirementsDigest(baseTask.requirements);

    // 1. Legacy 4-arg call without current workspace digest -> conservative "unknown", NOT current pass
    const passedTask = makePureTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T12:01:00.000Z",
          command: "node --test test/quota.test.mjs",
          workspaceDigest: "ws-digest-v1-111111111111",
          requirementsDigest: req1Digest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 120,
          passedTests: 2,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: LOG_SENTINEL,
        },
      ],
    });
    const noDigestContract = buildActiveTaskContract(passedTask, "followup", "Add strict check", ["src/quota.mjs"]);
    expect(noDigestContract).toMatch(/unknown/i);
    expect(noDigestContract).toContain("appliesToCurrentState=false");
    expect(noDigestContract).not.toContain(LOG_SENTINEL);
    expect(noDigestContract).not.toContain("/host/private");

    // 2. Legacy verification missing requirementsDigest -> stale in both assessment and prompt contract
    const legacyTask = makePureTask({
      verifications: [
        {
          ...passedTask.verifications[0]!,
          id: "v-legacy",
          requirementsDigest: undefined,
        },
      ],
    });
    const legacyEval = evaluateDeliveryStatus(legacyTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(legacyEval.verificationState).toBe("stale");
    expect(legacyEval.reviewReadiness).toBe("needs_verification");
    expect(legacyEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(legacyEval.verificationEvidence.invalidationReasons).toContain("missing_requirements_digest");
    const legacyContract = buildActiveTaskContract(legacyTask, "resume", "Check status", ["src/quota.mjs"], {
      currentWorkspaceDigest: "ws-digest-v1-111111111111",
    });
    expect(legacyContract).toContain("Current verification status: stale");
    expect(legacyContract).toContain("missing_requirements_digest");
    expect(legacyContract).toContain("appliesToCurrentState=false");
    expect(legacyContract).not.toContain(LOG_SENTINEL);

    // 3a. Workspace changed by Hargent turn (requirements unchanged, not externally diverged) -> stale due to workspace_changed
    const wsChangedTask = makePureTask({
      lastKnownWorkspaceFingerprint: "ws-digest-v2-222222222222",
      verifications: passedTask.verifications,
    });
    const wsChangedEval = evaluateDeliveryStatus(wsChangedTask, "ws-digest-v2-222222222222", ["src/quota.mjs"]);
    expect(wsChangedEval.verificationState).toBe("stale");
    expect(wsChangedEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(wsChangedEval.verificationEvidence.invalidationReasons).toEqual(["workspace_changed"]);
    const wsChangedContract = buildActiveTaskContract(wsChangedTask, "resume", "Continue", ["src/quota.mjs"], {
      assessment: wsChangedEval,
    });
    expect(wsChangedContract).toContain("workspace_changed");
    expect(wsChangedContract).toContain("appliesToCurrentState=false");

    // 3b. External workspace divergence -> stale with both workspace_changed and workspace_diverged
    const divergedEval = evaluateDeliveryStatus(passedTask, "ws-digest-v2-222222222222", ["src/quota.mjs"]);
    expect(divergedEval.verificationState).toBe("stale");
    expect(divergedEval.workspaceDiverged).toBe(true);
    expect(divergedEval.verificationEvidence.invalidationReasons).toEqual([
      "workspace_changed",
      "workspace_diverged",
    ]);

    // 4. Both workspace AND requirements changed -> stale with both reasons
    const bothChangedTask = makePureTask({
      lastKnownWorkspaceFingerprint: "ws-digest-v2-222222222222",
      requirements: [
        ...baseTask.requirements,
        { id: "R2", turn: 2, kind: "constraint", text: "Reject negative numbers", status: "active", addedAt: "2026-12-24T12:02:00.000Z" },
      ],
      verifications: passedTask.verifications,
    });
    const bothEval = evaluateDeliveryStatus(bothChangedTask, "ws-digest-v2-222222222222", ["src/quota.mjs"]);
    expect(bothEval.verificationState).toBe("stale");
    expect(bothEval.verificationEvidence.invalidationReasons).toContain("requirements_changed");
    expect(bothEval.verificationEvidence.invalidationReasons).toContain("workspace_changed");

    // 5. Verification failed -> failed, not applicable
    const failedTask = makePureTask({
      verifications: [
        {
          ...passedTask.verifications[0]!,
          id: "v-fail",
          exitCode: 1,
          passedTests: 1,
          failedTests: 1,
          outcome: "failed",
        },
      ],
    });
    const failedEval = evaluateDeliveryStatus(failedTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(failedEval.verificationState).toBe("failed");
    expect(failedEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(failedEval.verificationEvidence.invalidationReasons).toContain("verification_failed");
    const failedContract = buildActiveTaskContract(failedTask, "followup", "Fix failing test", ["src/quota.mjs"], {
      assessment: failedEval,
    });
    expect(failedContract).toContain("Current verification status: failed");
    expect(failedContract).toContain("verification_failed");
    expect(failedContract).toContain("appliesToCurrentState=false");

    // 6. Interrupted verification after prior pass -> interrupted, prior pass marked superseded
    const interruptedAfterPassTask = makePureTask({
      verifications: [
        passedTask.verifications[0]!,
        {
          ...passedTask.verifications[0]!,
          id: "v-int",
          exitCode: 130,
          interrupted: true,
          interruptedSignal: "SIGINT",
          outcome: "interrupted",
        },
      ],
    });
    const intEval = evaluateDeliveryStatus(interruptedAfterPassTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(intEval.verificationState).toBe("interrupted");
    expect(intEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(intEval.verificationEvidence.invalidationReasons).toContain("verification_interrupted");
    expect(intEval.verificationEvidence.latestPriorPassRecord?.id).toBe("v-1");
    const intContract = buildActiveTaskContract(interruptedAfterPassTask, "resume", "Re-run verification", ["src/quota.mjs"], {
      assessment: intEval,
    });
    expect(intContract).toContain("Current verification status: interrupted");
    expect(intContract).toContain("verification_interrupted");
    expect(intContract).toContain("superseded / inapplicable");

    // 7. Timed out verification -> timed_out, not applicable
    const timedOutTask = makePureTask({
      verifications: [
        {
          ...passedTask.verifications[0]!,
          id: "v-to",
          exitCode: 124,
          timedOut: true,
          passedTests: null,
          failedTests: null,
          outcome: "timeout",
        },
      ],
    });
    const toEval = evaluateDeliveryStatus(timedOutTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(toEval.verificationState).toBe("timed_out");
    expect(toEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(toEval.verificationEvidence.invalidationReasons).toContain("verification_timed_out");

    // 8. Zero tests -> no_tests, not applicable
    const zeroTask = makePureTask({
      verifications: [
        {
          ...passedTask.verifications[0]!,
          id: "v-zero",
          passedTests: 0,
          failedTests: 0,
          zeroTestsDetected: true,
          outcome: "no_tests",
        },
      ],
    });
    const zeroEval = evaluateDeliveryStatus(zeroTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(zeroEval.verificationState).toBe("no_tests");
    expect(zeroEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(zeroEval.verificationEvidence.invalidationReasons).toContain("verification_no_tests");

    // 9. Command-only exit 0 -> command_only (both current and stale after requirement change)
    const cmdOnlyTask = makePureTask({
      verifications: [
        {
          ...passedTask.verifications[0]!,
          id: "v-cmd",
          command: "echo ok",
          verificationKind: "command_only",
          passedTests: null,
          failedTests: null,
          outcome: "passed",
        },
      ],
    });
    const cmdOnlyEval = evaluateDeliveryStatus(cmdOnlyTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(cmdOnlyEval.verificationState).toBe("command_only");
    expect(cmdOnlyEval.verifiedByTests).toBe(false);
    expect(cmdOnlyEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(cmdOnlyEval.verificationEvidence.invalidationReasons).toContain("command_only_no_test_summary");
    const cmdOnlyContract = buildActiveTaskContract(cmdOnlyTask, "resume", "Run actual tests", ["src/quota.mjs"], {
      assessment: cmdOnlyEval,
    });
    expect(cmdOnlyContract).toContain("Current verification status: command_only");
    expect(cmdOnlyContract).toContain("verifiedByTests=false");
    expect(cmdOnlyContract).toContain("appliesToCurrentState=false");

    // 10. Mixed history: v-1 passed on ws1/req1, v-2 failed on ws2/req1, then req2 added
    const mixedTask = makePureTask({
      lastKnownWorkspaceFingerprint: "ws-digest-v2-222222222222",
      requirements: bothChangedTask.requirements,
      verifications: [
        passedTask.verifications[0]!,
        {
          ...passedTask.verifications[0]!,
          id: "v-2",
          workspaceDigest: "ws-digest-v2-222222222222",
          exitCode: 1,
          passedTests: 1,
          failedTests: 1,
          outcome: "failed",
        },
      ],
    });
    const mixedEval = evaluateDeliveryStatus(mixedTask, "ws-digest-v2-222222222222", ["src/quota.mjs"]);
    expect(mixedEval.verificationState).toBe("stale");
    expect(mixedEval.verificationEvidence.latestRecord?.id).toBe("v-2");
    expect(mixedEval.verificationEvidence.latestRecord?.recordedOutcome).toBe("failed");
    expect(mixedEval.verificationEvidence.latestPriorPassRecord?.id).toBe("v-1");
    expect(mixedEval.verificationEvidence.invalidationReasons).toContain("requirements_changed");
    expect(mixedEval.verificationEvidence.invalidationReasons).toContain("workspace_changed");
    expect(mixedEval.verificationEvidence.invalidationReasons).toContain("verification_failed");

    // 11. Workspace convention discovery ignores symlinks and parent directories
    const symTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-conv-guard-"));
    try {
      const outsideSecret = path.join(symTmp, "AGENTS.md");
      fs.writeFileSync(outsideSecret, "OUTSIDE_RULE_MUST_NOT_LEAK\n", "utf8");
      const controlled = path.join(symTmp, "workspace");
      fs.mkdirSync(path.join(controlled, ".github"), { recursive: true });
      fs.symlinkSync(outsideSecret, path.join(controlled, "AGENTS.md"));
      fs.writeFileSync(path.join(controlled, ".github", "CONTRIBUTING.md"), "Real file\n", "utf8");
      const discovered = discoverWorkspaceConventionEntries(controlled);
      expect(discovered).toEqual([".github/CONTRIBUTING.md"]);
    } finally {
      fs.rmSync(symTmp, { recursive: true, force: true });
    }
  });

  it("c102da8 handover consistency (pure core): prevents command_only from eclipsing test_suite pass, aligns reverted-diverged state, surfaces sanitized stopReason/adopted-external/repeat-cmd without leaking notes/host paths, and avoids suggesting non-test commands", () => {
    const req1 = { id: "R1", turn: 1, kind: "initial" as const, text: "Normalize numeric timeout window", status: "active" as const, addedAt: "2026-12-24T12:00:00.000Z" };
    const req2 = { id: "R2", turn: 2, kind: "constraint" as const, text: "Reject non-finite strings", status: "active" as const, addedAt: "2026-12-24T12:01:00.000Z" };
    const req1Digest = computeRequirementsDigest([req1]);
    const req2Digest = computeRequirementsDigest([req1, req2]);
    const noteSentinel = "PRIVATE_NOTE_SENTINEL_NEVER_SEND_TO_MODEL_8841";
    const rawErrSentinel = "RAW_HOST_ERROR_PATH_/Users/private/secret_9912";

    // 1. command_only after test_suite pass MUST NOT eclipse latestPassedVerification or reproducibleCommand
    const cmdAfterPassTask = makePureTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T12:01:00.000Z",
          command: "node --test test/quota.test.mjs",
          workspaceDigest: "ws-digest-v1-111111111111",
          requirementsDigest: req1Digest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 100,
          passedTests: 2,
          failedTests: 0,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "ok",
        },
        {
          id: "v-2",
          timestamp: "2026-12-24T12:02:00.000Z",
          command: "echo ok",
          workspaceDigest: "ws-digest-v1-111111111111",
          requirementsDigest: req1Digest,
          verificationKind: "command_only",
          exitCode: 0,
          timedOut: false,
          durationMs: 10,
          passedTests: null,
          failedTests: null,
          zeroTestsDetected: false,
          outcome: "passed",
          outputSnippet: "ok",
        },
      ],
    });
    const cmdAfterPassEval = evaluateDeliveryStatus(cmdAfterPassTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(cmdAfterPassEval.verificationState).toBe("command_only");
    expect(cmdAfterPassEval.verifiedByTests).toBe(false);
    expect(cmdAfterPassEval.latestPassedVerification?.id).toBe("v-1");
    expect(cmdAfterPassEval.verificationEvidence.latestPriorPassRecord?.id).toBe("v-1");
    expect(cmdAfterPassEval.verificationEvidence.reproducibleCommand).toBe("node --test test/quota.test.mjs");

    // 1b. Task with ONLY command_only or no_tests -> reproducibleCommand MUST be undefined (never suggest non-test cmd)
    const onlyCmdTask = makePureTask({
      requirements: [req1, req2],
      verifications: [
        {
          ...cmdAfterPassTask.verifications[1]!,
          id: "v-1",
          requirementsDigest: req1Digest,
        },
      ],
    });
    const onlyCmdEval = evaluateDeliveryStatus(onlyCmdTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(onlyCmdEval.verificationState).toBe("command_only");
    expect(onlyCmdEval.latestPassedVerification).toBeUndefined();
    expect(onlyCmdEval.verificationEvidence.reproducibleCommand).toBeUndefined();
    expect(onlyCmdEval.verificationEvidence.invalidationReasons).toContain("command_only_no_test_summary");
    expect(onlyCmdEval.verificationEvidence.invalidationReasons).toContain("requirements_changed");

    const onlyZeroTask = makePureTask({
      verifications: [
        {
          id: "v-1",
          timestamp: "2026-12-24T12:01:00.000Z",
          command: "echo 'No test files found'",
          workspaceDigest: "ws-digest-v1-111111111111",
          requirementsDigest: req1Digest,
          verificationKind: "test_suite",
          exitCode: 0,
          timedOut: false,
          durationMs: 10,
          passedTests: 0,
          failedTests: 0,
          zeroTestsDetected: true,
          outcome: "no_tests",
          outputSnippet: "No test files found",
        },
      ],
    });
    const onlyZeroEval = evaluateDeliveryStatus(onlyZeroTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(onlyZeroEval.verificationState).toBe("no_tests");
    expect(onlyZeroEval.verificationEvidence.reproducibleCommand).toBeUndefined();

    // 2. External revert back to v-1's digest while lastKnownWorkspaceFingerprint is v2 -> workspaceDiverged=true:
    //    top-level verificationState and verifiedByTests MUST align with verificationEvidence (stale / false)!
    const revertedDivergedTask = makePureTask({
      lastKnownWorkspaceFingerprint: "ws-digest-v2-222222222222",
      verifications: [cmdAfterPassTask.verifications[0]!],
    });
    const revertedEval = evaluateDeliveryStatus(revertedDivergedTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    expect(revertedEval.workspaceDiverged).toBe(true);
    expect(revertedEval.verificationState).toBe("stale");
    expect(revertedEval.verifiedByTests).toBe(false);
    expect(revertedEval.reviewReadiness).toBe("needs_verification");
    expect(revertedEval.verificationEvidence.currentState).toBe("stale");
    expect(revertedEval.verificationEvidence.appliesToCurrentState).toBe(false);
    expect(revertedEval.verificationEvidence.applicability).toBe("stale");
    expect(revertedEval.verificationEvidence.invalidationReasons).toContain("workspace_diverged");

    // 3. Controlled next-turn prompt surfaces prior turn stopReason/errorCategory, adopted external changes,
    //    and repeated-command coverage caveat, while NEVER leaking task.notes, raw errorMessage, logs, or host paths
    const richPromptTask = makePureTask({
      status: "paused",
      requirements: [req1, req2],
      lastAdoptedExternalChange: {
        adoptedAt: "2026-12-24T12:03:00.000Z",
        previousDigest: "ws-digest-v0-000000000000",
        adoptedDigest: "ws-digest-v1-111111111111",
      },
      notes: [noteSentinel, "/host/private/user/notes.txt"],
      turns: [
        {
          ...makePureTask().turns[0]!,
          stopReason: "paused_timeout",
          errorCategory: "upstream_stream_error",
          errorMessage: rawErrSentinel,
        },
      ],
      verifications: [
        {
          ...cmdAfterPassTask.verifications[0]!,
          id: "v-1",
          requirementsDigest: req1Digest,
        },
        {
          ...cmdAfterPassTask.verifications[0]!,
          id: "v-2",
          requirementsDigest: req2Digest,
        },
      ],
    });
    const richEval = evaluateDeliveryStatus(richPromptTask, "ws-digest-v1-111111111111", ["src/quota.mjs"]);
    const contract = buildActiveTaskContract(richPromptTask, "resume", "Finish edge cases", ["src/quota.mjs"], {
      assessment: richEval,
    });
    expect(contract).toContain("stopReason=paused_timeout");
    expect(contract).toContain("errorCategory=upstream_stream_error");
    expect(contract).toContain("External workspace edits adopted: yes");
    expect(contract).toContain("ws-digest-v0 -> ws-digest-v1");
    expect(contract).toContain("repeated command after requirement change");
    expect(contract).toContain("does not automatically prove");
    expect(contract).not.toContain(noteSentinel);
    expect(contract).not.toContain(rawErrSentinel);
    expect(contract).not.toContain("/host/private");
    expect(contract).not.toContain(LOG_SENTINEL);
  });

  it("c102da8 handover consistency (CLI multi-process + non-executing double): aligns list/status/chat on reverted divergence, exposes unverified self-report & superseded reqs without suggesting non-test cmds, redacts export-log across all layers, and verifies no-rules-file control", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-handover-c102-"));
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    // Repo with NO convention files (parent dir STILL has AGENTS.md with PARENT_RULE_SENTINEL!)
    const repoDir = createGenericSampleRepo(tmpBase, { withAgentsMd: false });
    const stateDir = path.join(tmpBase, "state");
    const fakeDocker = createNonExecutingDockerDouble(tmpBase);
    const noteSentinel = "ARBITRARY_NOTE_MUST_NOT_LEAK_7742";
    const synthToken = "synthetic_tok_9876543210";
    const synthBearer = "synthetic_bearer_abcdef987654";
    const synthSk = "sk-synthetic_key_abcdef123456";

    const upstream = await startWireCapturingUpstream((_req, idx) => {
      if (idx === 0) {
        return {
          kind: "tool_call",
          id: "call_w_nr_1",
          name: "write",
          argumentsObj: {
            path: "/workspace/src/quota.mjs",
            content: `export function normalizeWindowSec(raw) {\n  const n = Number(raw);\n  return Number.isFinite(n) ? n : 20;\n}\n`,
          },
        };
      }
      if (idx === 1) {
        return { kind: "text", text: "Claimed everything is done before verification." };
      }
      if (idx === 2) {
        // Turn 2 with --max-requests 1 hits local_request_limit after this tool call
        return {
          kind: "tool_call",
          id: "call_w_nr_2",
          name: "write",
          argumentsObj: {
            path: "/workspace/src/quota.mjs",
            content: `export function normalizeWindowSec(raw) {\n  const n = Number(raw);\n  return Number.isFinite(n) && n > 0 ? n : 20;\n}\n`,
          },
        };
      }
      return { kind: "text", text: "Resumed after pause and adopted external edit." };
    });
    cleanups.push(() => upstream.close());

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "test-handover-c102-key",
      HARGENT_UPSTREAM_URL: upstream.baseUrl,
      HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
      HARGENT_STATE_DIR: stateDir,
    });

    // 1. Start on no-rules-file repo -> stable system prompt, NO convention section, NO parent AGENTS.md leak
    const startRes = await runBuiltCli(
      [
        "start",
        "--repo",
        repoDir,
        "--image",
        FAKE_IMAGE,
        "--task",
        "Normalize timeout window safely",
        "--json",
      ],
      baseEnv,
    );
    expect(startRes.code, startRes.stderr).toBe(0);
    const startJson = JSON.parse(startRes.stdout);
    const taskId: string = startJson.task.taskId;
    const wsPath: string = startJson.task.workspacePath;
    expect(startJson.assessment.repoConventions).toBeUndefined();

    const wire0 = upstream.requests[0]!;
    expect(wire0.systemPrompt.startsWith(buildStableSystemPrompt("/workspace"))).toBe(true);
    expect(wire0.latestUserMessage).not.toContain("Discoverable Repository Convention Entries");
    expect(wire0.rawBody).not.toContain(PARENT_RULE_SENTINEL);
    expect(wire0.rawBody).not.toContain(tmpBase);

    // 2. Run command_only check with synthetic secret placeholders in --cmd -> status/chat show UNVERIFIED self-report,
    //    do NOT suggest re-running command_only command, and export-log redacts EVERY nested layer!
    const secretCmd = `API_TOKEN=${synthToken} HEADER="Bearer ${synthBearer}" KEY=${synthSk} echo ok`;
    const verCmdOnly = await runBuiltCli(
      ["verify", taskId, "--cmd", secretCmd, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "command_only" },
    );
    expect(verCmdOnly.code, verCmdOnly.stderr).toBe(0);

    const statusUnverified = await runBuiltCli(["status", taskId], baseEnv);
    expect(statusUnverified.code).toBe(0);
    expect(statusUnverified.stdout).toContain("UNVERIFIED");
    expect(statusUnverified.stdout).toContain("no reusable test-suite command recorded");
    expect(statusUnverified.stdout).not.toContain("Repo Conventions:");
    expect(statusUnverified.stdout).not.toContain(synthToken);
    expect(statusUnverified.stdout).not.toContain(synthBearer);
    expect(statusUnverified.stdout).not.toContain(synthSk);

    const chatUnverified = await runBuiltCli(["chat", "--task-id", taskId], baseEnv, "/status\n/quit\n");
    expect(chatUnverified.code, chatUnverified.stderr).toBe(0);
    expect(chatUnverified.stdout).toContain("UNVERIFIED");
    expect(chatUnverified.stdout).toContain("no reusable test-suite command recorded");
    expect(chatUnverified.stdout).not.toContain("Repo conventions");
    expect(chatUnverified.stdout).not.toContain(synthToken);

    // export-log MUST redact synthetic secrets across ALL layers (verifications, events, assessment.latestVerification, assessment.uncoveredItems, etc.)
    const exportLogRes = await runBuiltCli(["export-log", taskId], baseEnv);
    expect(exportLogRes.code, exportLogRes.stderr).toBe(0);
    expect(exportLogRes.stdout).not.toContain(synthToken);
    expect(exportLogRes.stdout).not.toContain(synthBearer);
    expect(exportLogRes.stdout).not.toContain(synthSk);
    expect(exportLogRes.stdout).toContain("[REDACTED]");

    // 3. Pass real test_suite (v-2) with synthetic placeholder secret in command, then run command_only (v-3):
    //    latestPassedVerification MUST remain v-2 (test_suite), and export-log MUST still redact v-2 across all layers!
    const testCmdWithSynth = `API_TOKEN=${synthToken} node --test test/quota.test.mjs`;
    const verPass = await runBuiltCli(
      ["verify", taskId, "--cmd", testCmdWithSynth, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verPass.code, verPass.stderr).toBe(0);
    const v1Content = fs.readFileSync(path.join(wsPath, "src", "quota.mjs"), "utf8");

    const verCmdOnly2 = await runBuiltCli(
      ["verify", taskId, "--cmd", "echo lint-only", "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "command_only" },
    );
    expect(verCmdOnly2.code, verCmdOnly2.stderr).toBe(0);
    const jCmdOnly2 = JSON.parse(verCmdOnly2.stdout);
    expect(jCmdOnly2.assessment.latestPassedVerification?.id).toBe("v-2");
    expect(jCmdOnly2.assessment.verificationEvidence.latestPriorPassRecord?.id).toBe("v-2");
    expect(jCmdOnly2.assessment.verificationEvidence.reproducibleCommand).toContain("node --test test/quota.test.mjs");
    expect(jCmdOnly2.assessment.verificationEvidence.reproducibleCommand).not.toContain(synthToken);
    expect(jCmdOnly2.assessment.verificationEvidence.reproducibleCommand).not.toContain("echo lint-only");

    const exportLogAfterPass = await runBuiltCli(["export-log", taskId], baseEnv);
    expect(exportLogAfterPass.code).toBe(0);
    expect(exportLogAfterPass.stdout).not.toContain(synthToken);

    // 4. Turn 2 edits workspace to v2 and pauses on --max-requests 1 (paused_request_limit)
    const turn2Pause = await runBuiltCli(
      ["continue", taskId, "--message", "Require positive timeout", "--max-requests", "1", "--json"],
      baseEnv,
    );
    expect(turn2Pause.code).toBe(3);

    // 5. Re-verify v2 cleanly (v-4), then externally revert quota.mjs back to v1Content (v-2's digest? Wait: R2 changed too,
    //    so test exact same-requirements revert by verifying v2 under R1+R2, then mutating via external revert to v-2's digest
    //    OR reverting after a turn 3): instead directly verify v-4 on v2 under R1+R2, advance lastKnownWorkspaceFingerprint to v3
    //    via external edit + adopt, then revert file back to v2 -> currentWorkspaceDigest === v-4.workspaceDigest while workspaceDiverged === true!
    const v2Content = fs.readFileSync(path.join(wsPath, "src", "quota.mjs"), "utf8");
    expect(v2Content).not.toBe(v1Content);
    const verV4 = await runBuiltCli(
      ["verify", taskId, "--cmd", testCmdWithSynth, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verV4.code, verV4.stderr).toBe(0);
    expect(JSON.parse(verV4.stdout).assessment.verificationState).toBe("verified_current");

    // Mutate externally to v3 and adopt via verify --accept-external-changes, then externally revert back to v2Content (matching v-4!)
    fs.writeFileSync(path.join(wsPath, "src", "quota.mjs"), `${v2Content}// temp v3\n`, "utf8");
    const verV5Adopt = await runBuiltCli(
      ["verify", taskId, "--cmd", "echo ok", "--accept-external-changes", "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "command_only" },
    );
    expect(verV5Adopt.code, verV5Adopt.stderr).toBe(0);

    // Revert back to v2Content (matches v-4's digest & R1+R2, but diverges from lastKnownWorkspaceFingerprint=v3!)
    fs.writeFileSync(path.join(wsPath, "src", "quota.mjs"), v2Content, "utf8");

    const statusRevertedJson = JSON.parse((await runBuiltCli(["status", taskId, "--json"], baseEnv)).stdout);
    expect(statusRevertedJson.assessment.workspaceDiverged).toBe(true);
    expect(statusRevertedJson.assessment.verificationState).toBe("stale");
    expect(statusRevertedJson.assessment.verifiedByTests).toBe(false);
    expect(statusRevertedJson.assessment.reviewReadiness).toBe("paused");
    expect(statusRevertedJson.assessment.verificationEvidence.currentState).toBe("stale");
    expect(statusRevertedJson.assessment.verificationEvidence.appliesToCurrentState).toBe(false);

    const listJson = JSON.parse((await runBuiltCli(["list", "--json"], baseEnv)).stdout) as Array<{
      taskId: string;
      verificationState: string;
      verifiedByTests: boolean;
      reviewReadiness: string;
    }>;
    const listEntry = listJson.find((e) => e.taskId === taskId);
    expect(listEntry?.verificationState).toBe("stale");
    expect(listEntry?.verifiedByTests).toBe(false);
    expect(listEntry?.reviewReadiness).toBe("paused");

    // 6. Mark R1 superseded + inject arbitrary note sentinel in task.json ->
    //    status & chat /status MUST explicitly show Superseded R1, and next resume --accept-external-changes
    //    MUST surface prior stopReason (paused_request_limit) & adopted external edit WITHOUT leaking task.notes!
    const taskJsonPath = path.join(stateDir, "tasks", taskId, "task.json");
    const persisted = JSON.parse(fs.readFileSync(taskJsonPath, "utf8")) as TaskRecord;
    persisted.requirements[0]!.status = "superseded";
    persisted.notes.push(noteSentinel);
    // Simulate an actual pre-WAL task, including legacy task.json edits.
    fs.unlinkSync(path.join(path.dirname(taskJsonPath), "action-log.jsonl"));
    fs.writeFileSync(taskJsonPath, `${JSON.stringify(persisted, null, 2)}\n`, "utf8");

    const statusSuperseded = await runBuiltCli(["status", taskId], baseEnv);
    expect(statusSuperseded.stdout).toContain("Superseded Reqs:");
    expect(statusSuperseded.stdout).toContain("[R1 | turn 1 | initial | superseded]");

    const chatSuperseded = await runBuiltCli(["chat", "--task-id", taskId], baseEnv, "/status\n/quit\n");
    expect(chatSuperseded.stdout).toContain("Superseded requirements (historical, no longer active):");
    expect(chatSuperseded.stdout).toContain("[R1 | turn 1 | initial | superseded]");

    const resumeAfterPause = await runBuiltCli(
      ["resume", taskId, "--accept-external-changes", "--json"],
      baseEnv,
    );
    expect(resumeAfterPause.code, resumeAfterPause.stderr).toBe(0);

    const resumeWire = upstream.requests[upstream.requests.length - 1]!;
    expect(resumeWire.systemPrompt).toBe(wire0.systemPrompt);
    expect(resumeWire.latestUserMessage).toContain("stopReason=paused_request_limit");
    expect(resumeWire.latestUserMessage).toContain("errorCategory=local_request_limit");
    expect(resumeWire.latestUserMessage).toContain("External workspace edits adopted: yes");
    expect(resumeWire.rawBody).not.toContain(noteSentinel);
    expect(resumeWire.rawBody).not.toContain(PARENT_RULE_SENTINEL);
    expect(resumeWire.rawBody).not.toContain(tmpBase);
  });
});
