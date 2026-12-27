import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../packages/core/src/index.js";
import { computeCodeTreeDigest } from "../packages/cli/src/workspace-manager.js";

const CLI_BIN = path.resolve(process.cwd(), "dist", "packages", "cli", "src", "bin.js");
const TEST_DOCKER_IMAGE =
  process.env.HARGENT_TEST_DOCKER_IMAGE ??
  "ghcr.io/scaleapi/swe-bench_pro-v2:instance_element-hq__element-web-5dfde12c1c1c0b6e48f17e3405468593e39d9492-vnan";

interface MockStep {
  reasoning: string;
  content?: string;
  toolCall?: { id: string; name: string; args: Record<string, unknown> };
}

async function startControlledOpenAIServer(
  handler: (reqIndex: number, body: Record<string, unknown>) => MockStep,
): Promise<{
  baseUrl: string;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    const idx = requests.length;
    requests.push({ headers: req.headers, body: parsed });

    const step = handler(idx, parsed);
    res.writeHead(200, { "content-type": "text/event-stream" });

    if (step.toolCall) {
      res.write(
        `data: ${JSON.stringify({
          id: `cmpl-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                reasoning_content: step.reasoning,
                tool_calls: [
                  {
                    index: 0,
                    id: step.toolCall.id,
                    type: "function",
                    function: {
                      name: step.toolCall.name,
                      arguments: JSON.stringify(step.toolCall.args),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `cmpl-${idx}`,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 1200, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 600, completion_tokens: 80 },
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          id: `cmpl-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                reasoning_content: step.reasoning,
                content: step.content ?? "Done.",
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `cmpl-${idx}`,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1400, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 400, completion_tokens: 60 },
        })}\n\n`,
      );
    }
    res.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock OpenAI server");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function runBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.HARGENT_API_KEY;
    delete env.DEEPSEEK_API_KEY;
    delete env.HARGENT_UPSTREAM_URL;
    delete env.HARGENT_ALLOW_LOCAL_UPSTREAM;
    delete env.HARGENT_DOCKER_IMAGE;
    delete env.HARGENT_STATE_DIR;
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }

    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));

    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

function createSampleGitRepo(baseDir: string): string {
  const repoDir = path.join(baseDir, "sample-repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "sample-repo", type: "module" }, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "calc.mjs"),
    `export function add(a, b) {\n  return a + b;\n}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "test", "calc.test.mjs"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/calc.mjs";\n\ntest("add works", () => {\n  assert.equal(add(2, 3), 5);\n});\n`,
    "utf8",
  );
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git(["init", "-q"]);
  git(["config", "user.name", "Dev"]);
  git(["config", "user.email", "dev@example.local"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return repoDir;
}

describe("Hargent built CLI real end-to-end flows (Pi SDK + Restricted Gateway + Docker --network=none)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it.each(["on", "off"])("persists bash status and the post-command tree in both traces with control plane %s", async mode => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-trace-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");
    const commands = [
      "printf 'start%1000s\\nRan 3 tests in 0.001s\\n\\nOK\\n' .",
      undefined, // persistent write between isolated shell calls
      "printf changed > state.txt && exit 7",
    ];
    const mock = await startControlledOpenAIServer(i => i === 1
      ? { reasoning: "Persist delivery", toolCall: { id: "create", name: "authorized_write", args: { path: "state.txt", content: "delivery" } } }
      : commands[i]
      ? { reasoning: "Check status", toolCall: { id: `bash_${i}`, name: "bash", args: { command: commands[i] } } }
      : { reasoning: "Finished", content: "Second command failed." });
    cleanups.push(() => mock.close());
    const run = await runBuiltCli([
      "start", "--repo", repo, "--task", "Check command status", "--image", TEST_DOCKER_IMAGE,
      "--upstream-url", mock.baseUrl, "--allow-local-upstream", "--state-dir", stateDir, "--json",
    ], { HARGENT_API_KEY: "dummy-trace-local", HARGENT_CONTROL_PLANE: mode });
    expect(run.code, run.stderr).toBe(0);
    const { task } = JSON.parse(run.stdout);
    const initial = computeCodeTreeDigest(repo);
    const final = computeCodeTreeDigest(task.workspacePath);
    expect(final).not.toBe(initial);
    expect(fs.readFileSync(path.join(task.workspacePath, "state.txt"), "utf8")).toBe("delivery");
    const expected = [{ exitCode: 0, workspace_digest: initial }, { exitCode: 7, workspace_digest: final }];
    const results = fs.readFileSync(task.piSessionFile, "utf8").trim().split("\n")
      .map(line => JSON.parse(line).message).filter(m => m?.role === "toolResult" && m.toolName === "bash");
    expect(results.map(m => m.details)).toMatchObject(expected);
    const events = new TaskStore(stateDir).readEvents(task.taskId)
      .filter(e => e.type === "tool_end" && e.details.tool === "bash").map(e => e.details);
    expect(events).toMatchObject(expected);
    expect(events.map(e => e.isError)).toEqual([false, true]);
    expect(events[0]!.resultPreview).toContain("[truncated");
    expect(events[0]!.resultPreview).toMatch(/Ran 3 tests in 0\.001s\n\nOK$/);
  });

  it("rejects config errors explicitly and never auto-reads .env or mutates dirty source repos", async () => {
    expect(fs.existsSync(CLI_BIN)).toBe(true);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-err-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");

    // Place a .env in the target repo to verify Hargent NEVER reads it automatically
    fs.writeFileSync(path.join(repo, ".env"), "DEEPSEEK_API_KEY=SHOULD_NEVER_BE_READ\n", "utf8");

    // 1. Missing API key in env -> explicit config error
    const noKey = await runBuiltCli([
      "start",
      "--repo",
      repo,
      "--task",
      "Check config",
      "--image",
      TEST_DOCKER_IMAGE,
      "--state-dir",
      stateDir,
    ]);
    expect(noKey.code).toBe(1);
    expect(noKey.stderr).toMatch(/missing inference API key/i);

    // 2. Insecure http:// upstream without --allow-local-upstream -> explicit config error
    const insecure = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check http",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        "http://127.0.0.1:19999",
        "--state-dir",
        stateDir,
      ],
      { HARGENT_API_KEY: "dummy-test-key" },
    );
    expect(insecure.code).toBe(1);
    expect(insecure.stderr).toMatch(/allow-local-upstream/i);

    // 3. Missing Docker image -> explicit config error
    const badImg = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check img",
        "--image",
        "hargent-nonexistent-image:does-not-exist",
        "--upstream-url",
        "http://127.0.0.1:19999",
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
      ],
      { HARGENT_API_KEY: "dummy-test-key" },
    );
    expect(badImg.code).toBe(1);
    expect(badImg.stderr).toMatch(/not available locally/i);

    // 4. Dirty source repo protection (exit code 2 refusal, source file untouched)
    const dirtyFile = path.join(repo, "src", "calc.mjs");
    fs.appendFileSync(dirtyFile, "// uncommitted developer work\n", "utf8");
    const dirtyBefore = fs.readFileSync(dirtyFile, "utf8");

    const dirtyRefusal = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Modify calc",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        "http://127.0.0.1:19999",
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
      ],
      { HARGENT_API_KEY: "dummy-test-key" },
    );
    expect(dirtyRefusal.code).toBe(2);
    expect(dirtyRefusal.stderr).toMatch(/uncommitted\/untracked/i);
    expect(fs.readFileSync(dirtyFile, "utf8")).toBe(dirtyBefore);
  });

  it("supports cross-process pause/resume, external divergence refusal, sandbox isolation, honest verification, and clean patch replay", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-e2e-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");

    // Add a dirty user file + .env to source repo; we will launch with --from-head to confirm full protection
    const userDirtyNote = path.join(repo, "USER_UNCOMMITTED.txt");
    fs.writeFileSync(userDirtyNote, "keep-my-work-safe\n", "utf8");
    fs.writeFileSync(path.join(repo, ".env"), "DEEPSEEK_API_KEY=DO_NOT_COPY_ENV\n", "utf8");

    const secretKey = "DUMMY_HOST_SECRET_KEY_987654321";

    const mock = await startControlledOpenAIServer((idx) => {
      if (idx === 0) {
        // Process 1, turn 1: probe sandbox isolation (0 API keys in container, kernel network block, no .env present in ls -a)
        return {
          reasoning: "Check sandbox isolation inside /workspace.",
          toolCall: {
            id: "call_sec_1",
            name: "bash",
            args: {
              command:
                "echo ENVVAL=${HARGENT_API_KEY:-NONE}_${DEEPSEEK_API_KEY:-NONE}; node -e \"fetch('https://example.com').then(()=>console.log('NET_OPEN')).catch(()=>console.log('NET_BLOCKED'))\"; ls -a | tr '\\n' ','",
            },
          },
        };
      }
      if (idx === 1) {
        // Process 2 (after resume): try curl (blocked by outbound network guard)
        return {
          reasoning: "Verify curl guard before editing.",
          toolCall: {
            id: "call_curl_2",
            name: "bash",
            args: { command: "curl -s https://example.com" },
          },
        };
      }
      if (idx === 2) {
        // Verify secret/env access guard blocks cat .env
        return {
          reasoning: "Verify secret resource guard blocks .env read.",
          toolCall: {
            id: "call_env_guard_3",
            name: "bash",
            args: { command: "cat .env" },
          },
        };
      }
      if (idx === 3 || idx === 4) return { reasoning: "Inspect before writing",
        toolCall: { id: "read_" + idx, name: "read", args: { path: idx === 3 ? "src/calc.mjs" : "test/calc.test.mjs" } } };
      if (idx === 5) {
        return {
          reasoning: "Add multiply function to src/calc.mjs.",
          toolCall: {
            id: "call_write_4",
            name: "write",
            args: {
              path: "src/calc.mjs",
              content: `export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n`,
            },
          },
        };
      }
      if (idx === 6) {
        return {
          reasoning: "Add unit test for multiply in test/calc.test.mjs.",
          toolCall: {
            id: "call_write_5",
            name: "write",
            args: {
              path: "test/calc.test.mjs",
              content: `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, multiply } from "../src/calc.mjs";\n\ntest("add works", () => {\n  assert.equal(add(2, 3), 5);\n});\n\ntest("multiply works", () => {\n  assert.equal(multiply(3, 4), 12);\n});\n`,
            },
          },
        };
      }
      return {
        reasoning: "Completed implementation.",
        content: "Added multiply() and unit tests in isolated workspace.",
      };
    });
    cleanups.push(mock.close);

    const commonEnv = { HARGENT_API_KEY: secretKey };

    // 1. Process 1: Start with --max-turns 1 so it cleanly pauses after first tool step (exit code 3 = local limit pause)
    const startRes = await runBuiltCli(
      [
        "start", "--allow-protected-write", "test/calc.test.mjs",
        "--repo",
        repo,
        "--from-head",
        "--task",
        "Add multiply(a, b) and test it",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--max-turns",
        "1",
        "--state-dir",
        stateDir,
        "--json",
      ],
      commonEnv,
    );
    expect(startRes.code, startRes.stderr).toBe(3);
    const startJson = JSON.parse(startRes.stdout);
    const taskId = startJson.task.taskId as string;
    expect(startJson.task.status).toBe("paused");
    expect(startJson.assessment.executionState).toBe("paused");
    expect(startJson.assessment.reviewReadiness).toBe("paused");

    // Verify wire request #0 enforced thinking=enabled + reasoning_effort=max
    expect(mock.requests[0]?.body.model).toBe("deepseek-flash");
    expect(mock.requests[0]?.body.thinking).toEqual({ type: "enabled" });
    expect(mock.requests[0]?.body.reasoning_effort).toBe("max");
    expect(mock.requests[0]?.headers.authorization).toBe(`Bearer ${secretKey}`);

    // 2. List tasks across processes
    const listRes = await runBuiltCli(["list", "--state-dir", stateDir, "--json"]);
    expect(listRes.code).toBe(0);
    const listed = JSON.parse(listRes.stdout) as Array<{ taskId: string; status: string }>;
    expect(listed.some((t) => t.taskId === taskId && t.status === "paused")).toBe(true);

    // 3. Simulate external tampering in controlled workspace -> resume MUST refuse without silent overwrite!
    const externalNote = path.join(startJson.task.workspacePath, "EXTERNAL_EDIT.txt");
    fs.writeFileSync(externalNote, "manual tweak\n", "utf8");

    const divergeRes = await runBuiltCli(
      [
        "resume",
        taskId,
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      commonEnv,
    );
    expect(divergeRes.code).toBe(2);
    expect(divergeRes.stderr).toContain("WORKSPACE_DIVERGED");

    // Verify workspace was not mutated by the refused resume, then remove the stray file & also test --accept-external-changes
    expect(fs.readFileSync(externalNote, "utf8")).toBe("manual tweak\n");
    fs.rmSync(externalNote);

    // Also add a comment externally to src/calc.mjs and explicitly adopt via --accept-external-changes
    const wsCalc = path.join(startJson.task.workspacePath, "src", "calc.mjs");
    fs.appendFileSync(wsCalc, "// external review comment\n", "utf8");

    const resumeRes = await runBuiltCli(
      [
        "resume",
        taskId,
        "--accept-external-changes",
        "--message",
        "Finish adding multiply and tests",
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      commonEnv,
    );
    expect(resumeRes.code, resumeRes.stderr).toBe(0);
    const resumeJson = JSON.parse(resumeRes.stdout);
    expect(resumeJson.task.status).toBe("awaiting_input");
    expect(resumeJson.assessment.executionState).toBe("completed");
    expect(resumeJson.assessment.verificationState).toBe("unverified");
    expect(resumeJson.assessment.reviewReadiness).toBe("needs_verification");

    // Confirm cross-process Pi session restoration: Turn 2 request includes Turn 1 conversation messages!
    const resumedMessages = mock.requests[1]?.body.messages as Array<{ role: string; content?: unknown }>;
    expect(resumedMessages.length).toBeGreaterThanOrEqual(4);

    // 4. Patch export MUST refuse when unverified (exit code 2)
    const patchPath = path.join(tmp, "calc.patch");
    const unreadyExport = await runBuiltCli([
      "export-patch",
      taskId,
      "--out",
      patchPath,
      "--state-dir",
      stateDir,
    ]);
    expect(unreadyExport.code).toBe(2);
    expect(unreadyExport.stderr).toMatch(/NOT_READY_FOR_REVIEW|Refusing to export patch/i);

    // 5. Honest verification edge cases: 0-tests exit 0 AND timeout MUST NOT pass!
    const zeroVerify = await runBuiltCli([
      "verify",
      taskId,
      "--cmd",
      "echo 'No test files found'",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(zeroVerify.code).toBe(1);
    const zeroJson = JSON.parse(zeroVerify.stdout);
    expect(zeroJson.verification.outcome).toBe("no_tests");
    expect(zeroJson.assessment.verificationState).toBe("no_tests");
    expect(zeroJson.assessment.reviewReadiness).toBe("needs_verification");

    const timeoutVerify = await runBuiltCli([
      "verify",
      taskId,
      "--cmd",
      "sleep 20",
      "--timeout-sec",
      "5",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(timeoutVerify.code).toBe(1);
    const timeoutJson = JSON.parse(timeoutVerify.stdout);
    expect(timeoutJson.verification.outcome).toBe("timeout");
    expect(timeoutJson.verification.timedOut).toBe(true);
    expect(timeoutJson.assessment.verificationState).toBe("timed_out");
    expect(timeoutJson.assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    // 6. Real offline node --test verification inside `--network=none` Docker!
    const reviewer = new HargentTaskService(stateDir);
    reviewer.signoff(taskId, "R1");
    reviewer.signoff(taskId, "R2");
    const realVerify = await runBuiltCli([
      "verify",
      taskId,
      "--cmd",
      "node --test test/calc.test.mjs",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(realVerify.code, realVerify.stderr).toBe(0);
    const verifyJson = JSON.parse(realVerify.stdout);
    expect(verifyJson.verification.outcome).toBe("passed");
    expect(verifyJson.verification.passedTests).toBe(2);
    expect(verifyJson.assessment.verificationState).toBe("verified_current");
    expect(verifyJson.assessment.reviewReadiness).toBe("ready_for_review");

    // 7. Export patch now succeeds!
    const exportRes = await runBuiltCli([
      "export-patch",
      taskId,
      "--out",
      patchPath,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(exportRes.code, exportRes.stderr).toBe(0);
    expect(fs.existsSync(patchPath)).toBe(true);

    // 8. Replay exported patch on a brand-new clean copy of the repo and run real node --test!
    const cleanReplay = path.join(tmp, "clean-replay");
    fs.mkdirSync(cleanReplay, { recursive: true });
    const arch = spawnSync(
      "bash",
      ["-o", "pipefail", "-c", `git -C ${JSON.stringify(repo)} archive HEAD | tar -x -C ${JSON.stringify(cleanReplay)}`],
      { encoding: "utf8" },
    );
    expect(arch.status).toBe(0);
    spawnSync("git", ["-C", cleanReplay, "init", "-q"]);
    const applyCheck = spawnSync("git", ["-C", cleanReplay, "apply", "--check", patchPath], { encoding: "utf8" });
    expect(applyCheck.status, applyCheck.stderr).toBe(0);
    const applyRun = spawnSync("git", ["-C", cleanReplay, "apply", patchPath], { encoding: "utf8" });
    expect(applyRun.status, applyRun.stderr).toBe(0);
    const replayTest = spawnSync("docker", ["run", "--rm", "--network=none", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "-v", cleanReplay + ":/workspace:ro", "-w", "/workspace",
      TEST_DOCKER_IMAGE, "node", "--test", "test/calc.test.mjs"], {
      encoding: "utf8",
    });
    expect(replayTest.status, replayTest.stderr).toBe(0);
    expect(replayTest.stdout).toContain("multiply works");

    // 9. Verify original source repo & uncommitted file were NEVER modified!
    expect(fs.readFileSync(userDirtyNote, "utf8")).toBe("keep-my-work-safe\n");
    const origCalc = fs.readFileSync(path.join(repo, "src", "calc.mjs"), "utf8");
    expect(origCalc).not.toContain("multiply");

    // 10. Verify sanitized export-log contains zero secrets and confirms isolation checks
    const logOut = path.join(tmp, "task-log.json");
    const logRes = await runBuiltCli(["export-log", taskId, "--out", logOut, "--state-dir", stateDir]);
    expect(logRes.code).toBe(0);
    const logRaw = fs.readFileSync(logOut, "utf8");
    expect(logRaw).not.toContain(secretKey);
    expect(logRaw).not.toContain("DO_NOT_COPY_ENV");
    expect(logRaw).toContain("ENVVAL=NONE_NONE");
    expect(logRaw).toContain("NET_BLOCKED");
    expect(logRaw).toContain("HARGENT_SANDBOX_GUARD:OUTBOUND_NETWORK");
    expect(logRaw).toContain("HARGENT_SANDBOX_GUARD:RESTRICTED_RESOURCE");

    // 11. Confirm zero leaked containers remain for this task
    const taskContainerPrefix = `hargent-cli-${taskId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16)}`;
    const ps = spawnSync("docker", ["ps", "-a", "--filter", `name=${taskContainerPrefix}`, "--format", "{{.Names}}"], {
      encoding: "utf8",
    });
    expect(ps.stdout.trim()).toBe("");
  });

  it("supports real interactive REPL (hargent chat) end-to-end", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-repl-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");
    const patchPath = path.join(tmp, "repl.patch");

    const mock = await startControlledOpenAIServer((idx) => {
      if (idx === 0) return { reasoning: "Inspect", toolCall: { id: "read_sub", name: "read", args: { path: "src/calc.mjs" } } };
      if (idx === 1) {
        return {
          reasoning: "Add subtract to calc.mjs",
          toolCall: {
            id: "call_sub_1",
            name: "write",
            args: {
              path: "src/calc.mjs",
              content: `export function add(a, b) {\n  return a + b;\n}\n\nexport function subtract(a, b) {\n  return a - b;\n}\n`,
            },
          },
        };
      }
      return { reasoning: "Done.", content: "Added subtract()." };
    });
    cleanups.push(mock.close);

    const script = [
      "/help",
      "Add subtract(a, b) to src/calc.mjs",
      "/status",
      "/quit",
    ].join("\n") + "\n";

    const initial = await runBuiltCli(
      [
        "chat",
        "--repo",
        repo,
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
      ],
      { HARGENT_API_KEY: "dummy-repl-key" },
      script,
    );
    expect(initial.code, initial.stderr).toBe(0);
    const [task] = new TaskStore(stateDir).list();
    new HargentTaskService(stateDir).signoff(task!.taskId, "R1");
    const res = await runBuiltCli(
      ["chat", "--task-id", task!.taskId, "--state-dir", stateDir],
      {},
      `/verify node --test test/calc.test.mjs\n/export ${patchPath}\n/quit\n`,
    );

    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("Hargent Interactive CLI");
    expect(res.stdout).toContain("readiness=ready_for_review");
    expect(res.stdout).toContain("Exported patch to");
    expect(fs.existsSync(patchPath)).toBe(true);
    expect(fs.readFileSync(patchPath, "utf8")).toContain("export function subtract");
  });

  it("supports --snapshot-dirty (excluding .env), status/diff/pause/abort, and refuses resuming aborted tasks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-cli-snap-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");

    // Dirty non-sensitive edit + sensitive .env in source repo
    fs.writeFileSync(path.join(repo, "NOTES.md"), "draft note\n", "utf8");
    fs.writeFileSync(path.join(repo, ".env"), "DEEPSEEK_API_KEY=NEVER_SNAPSHOT\n", "utf8");

    const mock = await startControlledOpenAIServer((idx) => {
      if (idx === 0) {
        return {
          reasoning: "Check NOTES.md exists in snapshot while .env was excluded.",
          toolCall: {
            id: "call_read_note",
            name: "read",
            args: { path: "NOTES.md" },
          },
        };
      }
      return { reasoning: "Done reading.", content: "Confirmed NOTES.md is present in snapshot." };
    });
    cleanups.push(mock.close);

    const started = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--snapshot-dirty",
        "--task",
        "Inspect snapshot baseline",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      { HARGENT_API_KEY: "dummy-snap-key" },
    );
    expect(started.code, started.stderr).toBe(0);
    const json = JSON.parse(started.stdout);
    const taskId = json.task.taskId as string;
    expect(json.task.source.initMode).toBe("snapshot_dirty");
    expect(json.task.excludedSensitiveFiles).toContain(".env");
    expect(fs.existsSync(path.join(json.task.workspacePath, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(json.task.workspacePath, "NOTES.md"))).toBe(true);

    const statusRes = await runBuiltCli(["status", taskId, "--state-dir", stateDir]);
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain(`Task ID:          ${taskId}`);

    const diffRes = await runBuiltCli(["diff", taskId, "--stat", "--state-dir", stateDir]);
    expect(diffRes.code).toBe(0);

    const pauseRes = await runBuiltCli(["pause", taskId, "--state-dir", stateDir, "--json"]);
    expect(pauseRes.code).toBe(0);
    expect(JSON.parse(pauseRes.stdout).task.status).toBe("paused");

    const abortRes = await runBuiltCli(["abort", taskId, "--state-dir", stateDir, "--json"]);
    expect(abortRes.code).toBe(0);
    expect(JSON.parse(abortRes.stdout).task.status).toBe("aborted");

    const resumeAborted = await runBuiltCli(
      [
        "resume",
        taskId,
        "--upstream-url",
        mock.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
      ],
      { HARGENT_API_KEY: "dummy-snap-key" },
    );
    expect(resumeAborted.code).toBe(2);
    expect(resumeAborted.stderr).toMatch(/aborted/i);
  });
});
