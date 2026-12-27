import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore, type SanitizedTaskEvent } from "../packages/core/src/index.js";
import {
  HargentTaskService,
  collectInspectedConventionFilesFromEvents,
} from "../packages/cli/src/task-service.js";
import { createNonExecutingDockerDouble, FAKE_IMAGE, runBuiltCli } from "./cli-offline-fixture.js";

function offlineCli(tmp: string, upstreamUrl: string, apiKey: string) {
  const env = createNonExecutingDockerDouble(tmp).envWithFakeDocker({
    HARGENT_UPSTREAM_URL: upstreamUrl,
    HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
    HARGENT_API_KEY: apiKey,
  });
  const stateDir = path.join(tmp, "cli-state");
  const run = async (...args: string[]) => {
    const result = await runBuiltCli([...args, "--state-dir", stateDir, "--json"], env);
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  return { stateDir, run };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function createTempRepo(
  tmpRoot: string,
  name: string,
  files: Record<string, string>,
): { repoDir: string; baseCommit: string } {
  const repoDir = path.join(tmpRoot, name);
  fs.mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-q"]);
  git(["config", "user.name", "CLI CallId Test"]);
  git(["config", "user.email", "cli-callid@hargent.local"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "baseline"]);
  return { repoDir, baseCommit: git(["rev-parse", "HEAD"]) };
}

interface MockToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

type MockRoundSpec =
  | { kind: "tools"; reasoning: string; calls: MockToolCallSpec[] }
  | { kind: "text"; reasoning: string; content: string };

async function startControlledOpenAIServer(rounds: readonly MockRoundSpec[]): Promise<{
  baseUrl: string;
  getRequestCount: () => number;
  close: () => Promise<void>;
}> {
  let step = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    const idx = Math.min(step++, rounds.length - 1);
    const round = rounds[idx]!;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) =>
      res.write(
        `data: ${JSON.stringify({
          id: `callid_chunk_${idx}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek-flash",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    const usage = {
      prompt_tokens: 180,
      prompt_cache_hit_tokens: 60,
      prompt_cache_miss_tokens: 120,
      completion_tokens: 24,
    };
    if (round.kind === "tools") {
      send({ role: "assistant", reasoning_content: round.reasoning });
      send({
        tool_calls: round.calls.map((c, i) => ({
          index: i,
          id: c.id,
          type: "function",
          function: {
            name: c.name,
            arguments: JSON.stringify(c.arguments),
          },
        })),
      });
      send({}, "tool_calls", usage);
    } else {
      send({ role: "assistant", reasoning_content: round.reasoning, content: round.content });
      send({}, "stop", usage);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind controlled OpenAI loopback server");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getRequestCount: () => step,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function evRead(
  type: "tool_start" | "tool_end",
  params: {
    turn?: number;
    agentTurn?: number;
    callId?: string;
    path?: string;
    isError?: boolean;
  },
): SanitizedTaskEvent {
  return {
    timestamp: "2026-12-24T00:00:00.000Z",
    type,
    ...(params.turn !== undefined ? { turn: params.turn } : {}),
    details: {
      ...(params.agentTurn !== undefined ? { agentTurn: params.agentTurn } : {}),
      ...(params.callId !== undefined ? { callId: params.callId } : {}),
      tool: "read",
      ...(type === "tool_start"
        ? { args: params.path !== undefined ? { path: params.path } : {} }
        : { isError: params.isError ?? false }),
    },
  };
}

it("runs the built CLI across start, continue, review and draft patch export with one state directory", async () => {
  const help = await runBuiltCli(["--help"]);
  expect(help.code).toBe(0);
  for (const command of ["start", "continue", "review", "export-patch"]) {
    expect(help.stdout).toContain(`hargent ${command} `);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-contract-"));
  cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoDir } = createTempRepo(tmp, "repo", { "README.md": "Original\n" });
  const upstream = await startControlledOpenAIServer([
    {
      kind: "tools",
      reasoning: "Update the README.",
      calls: [{ id: "read_1", name: "read", arguments: { path: "README.md" } },
        { id: "write_1", name: "write", arguments: { path: "README.md", content: "Draft\n" } }],
    },
    { kind: "text", reasoning: "done", content: "Draft updated." },
    { kind: "text", reasoning: "done", content: "No additional changes." },
    { kind: "text", reasoning: "done", content: "Review complete." },
  ]);
  cleanups.push(() => upstream.close());
  const { run } = offlineCli(tmp, upstream.baseUrl, "dummy-cli-contract");
  const start = await run("start", "--image", FAKE_IMAGE, "--repo", repoDir, "--task", "Update README.md", "--from-head");
  const { taskId } = start.task;
  expect(taskId).toEqual(expect.any(String));
  expect(start.task.turns).toHaveLength(1);
  const continued = await run("continue", taskId, "--message", "Keep this draft");
  expect(continued.task.taskId).toBe(taskId);
  expect(continued.task.turns).toHaveLength(2);
  const review = await run("review", taskId, "--feedback", "Check the draft");
  expect(review.task.taskId).toBe(taskId);
  expect(review.task.turns).toHaveLength(3);
  expect(review.assessment.reviewReadiness).not.toBe("ready_for_review");
  const out = path.join(tmp, "draft.patch");
  await run("export-patch", taskId, "--out", out, "--allow-unready");
  expect(fs.readFileSync(out, "utf8")).toContain("+Draft");
});

describe("CLI Native Tool Call ID Propagation & Convention Read Pairing ($0.00)", () => {
  it("propagates real Pi toolCallId as paired details.callId on bash and read events across multi-tool turns, failures, and cross-turn ID reuse", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-callid-e2e-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const { repoDir } = createTempRepo(tmp, "repo", {
      "package.json": '{"name":"callid-demo","type":"module"}\n',
      "AGENTS.md": "# Local Rules\nRun node --test test/sample.test.mjs before delivery.\n",
      "README.md": "# Call ID Demo\n",
      "test/sample.test.mjs": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("basic check", () => { assert.equal(1 + 1, 2); });',
        "",
      ].join("\n"),
    });

    const upstream = await startControlledOpenAIServer([
      // Turn 1, agentTurn 1: two tool calls in the same assistant turn (read README + bash test)
      {
        kind: "tools",
        reasoning: "read README and run tests in parallel",
        calls: [
          { id: "call_t1_read_readme", name: "read", arguments: { path: "README.md" } },
          {
            id: "call_t1_bash_verify",
            name: "bash",
            arguments: { command: "node --test --test-reporter=tap test/sample.test.mjs" },
          },
        ],
      },
      // Turn 1, agentTurn 2: failing read (missing file) + succeeding convention read (AGENTS.md)
      {
        kind: "tools",
        reasoning: "check nonexistent file then read AGENTS.md",
        calls: [
          { id: "call_t1_read_missing", name: "read", arguments: { path: "DOES_NOT_EXIST.md" } },
          { id: "call_t1_read_agents", name: "read", arguments: { path: "AGENTS.md" } },
        ],
      },
      {
        kind: "text",
        reasoning: "turn 1 done",
        content: "Inspected README.md and AGENTS.md; ran node --test test/sample.test.mjs.",
      },
      // Turn 2 (`continue`), agentTurn 1: intentionally reuse call_t1_bash_verify ID in a new CLI turn!
      {
        kind: "tools",
        reasoning: "turn 2 re-verify with reused provider id",
        calls: [
          {
            id: "call_t1_bash_verify",
            name: "bash",
            arguments: { command: "node --test --test-reporter=tap test/sample.test.mjs" },
          },
          { id: "call_t2_read_readme", name: "read", arguments: { path: "README.md" } },
        ],
      },
      {
        kind: "text",
        reasoning: "turn 2 done",
        content: "Re-verified in turn 2.",
      },
    ]);
    cleanups.push(() => upstream.close());

    const { stateDir, run } = offlineCli(tmp, upstream.baseUrl, "dummy-callid-test-key-12345");
    const start = await run("start", "--image", FAKE_IMAGE, "--repo", repoDir, "--task", "Inspect repo rules and run test/sample.test.mjs", "--from-head");
    const taskId = start.task.taskId;
    expect(start.assessment.repoConventions).toEqual({
      discoverableFiles: ["AGENTS.md"],
      inspectedFiles: ["AGENTS.md"],
      uninspectedFiles: [],
    });

    const continued = await run("continue", taskId, "--message", "Re-run verification in turn 2");
    expect(continued.task.taskId).toBe(taskId);
    expect(continued.task.turns).toHaveLength(2);

    // Inspect persisted events.jsonl directly
    const store = new TaskStore(stateDir);
    const events = store.readEvents(taskId);
    const toolEvents = events.filter((e) => e.type === "tool_start" || e.type === "tool_end");

    const summarize = (ev: SanitizedTaskEvent) => ({
      type: ev.type,
      turn: ev.turn,
      agentTurn: ev.details.agentTurn,
      tool: ev.details.tool,
      callId: ev.details.callId,
      ...(ev.type === "tool_end" ? { isError: ev.details.isError } : {}),
    });

    const turn1Tools = toolEvents.filter((e) => e.turn === 1).map(summarize);
    const turn2Tools = toolEvents.filter((e) => e.turn === 2).map(summarize);

    // Every tool_start and tool_end in Turn 1 carries exact native Pi toolCallId!
    for (const expected of [
      { tool: "read", callId: "call_t1_read_readme", isError: false },
      { tool: "bash", callId: "call_t1_bash_verify", isError: false },
      { tool: "read", callId: "call_t1_read_missing", isError: true },
      { tool: "read", callId: "call_t1_read_agents", isError: false },
    ]) {
      const starts = turn1Tools.filter((e) => e.type === "tool_start" && e.callId === expected.callId);
      const ends = turn1Tools.filter((e) => e.type === "tool_end" && e.callId === expected.callId);
      expect(starts.length, `start ${expected.callId}`).toBe(1);
      expect(ends.length, `end ${expected.callId}`).toBe(1);
      expect(starts[0]?.tool).toBe(expected.tool);
      expect(ends[0]?.tool).toBe(expected.tool);
      expect(ends[0]?.isError).toBe(expected.isError);
      expect(starts[0]?.agentTurn).toBe(ends[0]?.agentTurn);
    }

    // Turn 2 preserves its own turn=2 paired IDs even when provider reused call_t1_bash_verify
    for (const expected of [
      { tool: "bash", callId: "call_t1_bash_verify", isError: false },
      { tool: "read", callId: "call_t2_read_readme", isError: false },
    ]) {
      const starts = turn2Tools.filter((e) => e.type === "tool_start" && e.callId === expected.callId);
      const ends = turn2Tools.filter((e) => e.type === "tool_end" && e.callId === expected.callId);
      expect(starts.length, `turn2 start ${expected.callId}`).toBe(1);
      expect(ends.length, `turn2 end ${expected.callId}`).toBe(1);
      expect(starts[0]?.tool).toBe(expected.tool);
      expect(ends[0]?.isError).toBe(expected.isError);
    }

    // Confirm export-log preserves details.callId too
    const log = await run("export-log", taskId);
    const exportedEvents: SanitizedTaskEvent[] = log.events;
    expect(
      exportedEvents.some(
        (e) => e.type === "tool_start" && e.details.tool === "bash" && e.details.callId === "call_t1_bash_verify",
      ),
    ).toBe(true);
    expect(
      exportedEvents.some(
        (e) => e.type === "tool_end" && e.details.tool === "read" && e.details.callId === "call_t1_read_agents",
      ),
    ).toBe(true);

    expect(exportedEvents.filter((e) => e.type === "tool_end" && e.details.tool === "bash").map(summarize))
      .toEqual(toolEvents.filter((e) => e.type === "tool_end" && e.details.tool === "bash").map(summarize));
  }, 60_000);

  it("redacts secrets inside details.callId consistently across tool_start, tool_end, and export-log without inventing IDs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-callid-redact-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const { repoDir } = createTempRepo(tmp, "repo", {
      "AGENTS.md": "# Rules\n",
      "README.md": "# Demo\n",
    });

    const synthApiKey = "sk-liveSecretKey987654321";
    const leakyCallId = `call_${synthApiKey}_read`;
    const upstream = await startControlledOpenAIServer([
      {
        kind: "tools",
        reasoning: "read AGENTS.md with secret-like toolCallId",
        calls: [{ id: leakyCallId, name: "read", arguments: { path: "AGENTS.md" } }],
      },
      { kind: "text", reasoning: "done", content: "Done." },
    ]);
    cleanups.push(() => upstream.close());

    const { stateDir, run } = offlineCli(tmp, upstream.baseUrl, synthApiKey);
    const start = await run("start", "--image", FAKE_IMAGE, "--repo", repoDir, "--task", "Inspect AGENTS.md", "--from-head");
    const taskId = start.task.taskId;
    const log = await run("export-log", taskId);
    expect(JSON.stringify(log)).not.toContain(synthApiKey);

    const rawEventsText = fs.readFileSync(
      path.join(stateDir, "tasks", taskId, "events.jsonl"),
      "utf8",
    );
    expect(rawEventsText).not.toContain(synthApiKey);

    const store = new TaskStore(stateDir);
    const readEvs = store
      .readEvents(taskId)
      .filter((e) => (e.type === "tool_start" || e.type === "tool_end") && e.details.tool === "read");
    expect(readEvs.length).toBe(2);
    expect(typeof readEvs[0]?.details.callId).toBe("string");
    expect(readEvs[0]?.details.callId).toBe(readEvs[1]?.details.callId);
    expect(String(readEvs[0]?.details.callId)).toContain("[REDACTED]");
    expect(start.assessment.repoConventions?.inspectedFiles).toEqual(["AGENTS.md"]);
  }, 60_000);

  it("pairs convention read events strictly by same-turn callId and rejects missing, failed, out-of-order mismatch, cross-turn, duplicate-ID, and ambiguous legacy events", async () => {
    const discoverable = ["AGENTS.md"];
    const workdir = "/workspace";

    // 1. Out-of-order completion WITH callId: call_1 (AGENTS.md) fails, call_2 (README.md) succeeds first -> AGENTS.md NOT inspected
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_2", path: "README.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_2", isError: false }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: true }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 2. Out-of-order completion WITH callId: call_2 (AGENTS.md) succeeds first, call_1 (README.md) fails second -> AGENTS.md inspected!
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "README.md" }),
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_2", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_2", isError: false }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: true }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual(["AGENTS.md"]);

    // 3. Missing tool_end or mismatched/missing callId -> NOT inspected
    expect(
      collectInspectedConventionFilesFromEvents(
        [evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" })],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, isError: false }), // missing callId on end
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, path: "AGENTS.md" }), // missing callId on start
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_other", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 4. Failed read + duplicate stray tool_end with same callId -> consumed on failure, NOT inspected!
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: true }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 5. Cross-turn isolation: unfinished Turn 1 call_1 (AGENTS.md) MUST NOT pair with Turn 2 call_1 (README.md) or stray Turn 2 end!
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_start", { turn: 2, agentTurn: 1, callId: "call_1", path: "README.md" }),
          evRead("tool_end", { turn: 2, agentTurn: 1, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 2, agentTurn: 1, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 2, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 6. Colliding duplicate callId within the same (turn, agentTurn) -> rejected as ambiguous!
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_dup", path: "AGENTS.md" }),
          evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_dup", path: "README.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_dup", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 7. Legacy compatibility (no callId): unambiguous sequential call stays readable, ambiguous multiple unmatched calls rejected!
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, path: "AGENTS.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual(["AGENTS.md"]);

    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { turn: 1, agentTurn: 1, path: "AGENTS.md" }),
          evRead("tool_start", { turn: 1, agentTurn: 1, path: "README.md" }),
          evRead("tool_end", { turn: 1, agentTurn: 1, isError: false }),
          evRead("tool_end", { turn: 1, agentTurn: 1, isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // Missing turn or agentTurn -> cannot confirm same-turn pairing -> NOT inspected
    expect(
      collectInspectedConventionFilesFromEvents(
        [
          evRead("tool_start", { agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
          evRead("tool_end", { agentTurn: 1, callId: "call_1", isError: false }),
        ],
        discoverable,
        workdir,
      ),
    ).toEqual([]);

    // 8. Verify live HargentTaskService.assessTask() reflects strict pairing on persisted task/events.jsonl
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-callid-svc-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const { repoDir, baseCommit } = createTempRepo(tmp, "repo", {
      "AGENTS.md": "# Rules\n",
      "README.md": "# Demo\n",
    });

    const stateDir = path.join(tmp, "state");
    const store = new TaskStore(stateDir);
    const taskId = "t-callid-assess-1";
    const wsDir = store.getWorkspacePath(taskId);
    fs.cpSync(repoDir, wsDir, { recursive: true });

    store.save({
      schemaVersion: 1,
      taskId,
      title: "Assess convention read pairing",
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
      status: "awaiting_input",
      source: {
        repoPath: repoDir,
        baseCommit,
        initMode: "head",
        dirtyAtStart: false,
        dirtyFilesAtStart: [],
      },
      workspacePath: wsDir,
      workspaceBaseCommit: baseCommit,
      lastKnownWorkspaceFingerprint: "0".repeat(64),
      dockerImage: "node:22-slim",
      containerWorkdir: "/workspace",
      model: "deepseek-flash",
      requiredEffort: "max",
      upstreamMode: "local_test_gateway",
      copyDeps: false,
      requirements: [],
      turns: [],
      verifications: [],
      protocolViolationsTotal: 0,
      excludedSensitiveFiles: [],
      piSessionFile: store.getPiSessionPath(taskId),
      notes: [],
    });

    const svc = new HargentTaskService(stateDir);
    const task = store.load(taskId);
    const eventsPath = store.getEventsFilePath(taskId);
    fs.unlinkSync(store.getLogPath(taskId)); // Exercise pre-WAL events.jsonl fixtures below.

    // Out-of-order failing AGENTS.md + succeeding README.md -> uninspected!
    fs.writeFileSync(
      eventsPath,
      [
        evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_1", path: "AGENTS.md" }),
        evRead("tool_start", { turn: 1, agentTurn: 1, callId: "call_2", path: "README.md" }),
        evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_2", isError: false }),
        evRead("tool_end", { turn: 1, agentTurn: 1, callId: "call_1", isError: true }),
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
      "utf8",
    );
    expect(svc.assessTask(task).repoConventions).toEqual({
      discoverableFiles: ["AGENTS.md"],
      inspectedFiles: [],
      uninspectedFiles: ["AGENTS.md"],
    });

    // Legacy unambiguous single call -> still readable!
    fs.writeFileSync(
      eventsPath,
      [
        evRead("tool_start", { turn: 1, agentTurn: 1, path: "AGENTS.md" }),
        evRead("tool_end", { turn: 1, agentTurn: 1, isError: false }),
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
      "utf8",
    );
    expect(svc.assessTask(task).repoConventions).toEqual({
      discoverableFiles: ["AGENTS.md"],
      inspectedFiles: ["AGENTS.md"],
      uninspectedFiles: [],
    });
  });
});
