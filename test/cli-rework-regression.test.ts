import { inspectedFileCalls, signoffClause } from "./cli-offline-fixture.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectBlockedSandboxCommand } from "../packages/cli/src/docker-sandbox.js";
import {
  countTaskEvents,
  findNewOwnedVerificationStartedEvent,
  isOwnedContainerMountSource,
  isOwnedVerifyContainerName,
  safeRemoveOwnedSnapshot,
  taskSnapshotRoot,
  waitForOwnedVerificationRunning,
  type EarlyExitInfo,
  type OwnedLiveVerification,
} from "./verify-ownership.js";

const CLI_BIN = path.resolve(process.cwd(), "dist", "packages", "cli", "src", "bin.js");
const TEST_DOCKER_IMAGE =
  process.env.HARGENT_TEST_DOCKER_IMAGE ??
  "ghcr.io/scaleapi/swe-bench_pro-v2:instance_element-hq__element-web-5dfde12c1c1c0b6e48f17e3405468593e39d9492-vnan";

function buildSanitizedCliEnv(envOverrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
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
  return env;
}

function spawnBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): {
  child: ReturnType<typeof spawn>;
  done: Promise<{ code: number; rawCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
  getEarlyExit: () => EarlyExitInfo | null;
} {
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    env: buildSanitizedCliEnv(envOverrides),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let earlyExit: EarlyExitInfo | null = null;
  child.stdout?.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const done = new Promise<{
    code: number;
    rawCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      earlyExit = { code, signal, stdout, stderr };
      resolve({ code: code ?? 1, rawCode: code, signal, stdout, stderr });
    });
  });

  if (stdinText !== undefined) {
    child.stdin?.end(stdinText);
  } else {
    child.stdin?.end();
  }
  return { child, done, getEarlyExit: () => earlyExit };
}

function inspectWorkspaceMountSource(containerName: string): string {
  const insp = spawnSync(
    "docker",
    ["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}', containerName],
    { encoding: "utf8" },
  );
  return insp.status === 0 ? (insp.stdout ?? "").trim() : "";
}

function inspectContainerProcesses(containerName: string): { ok: boolean; output: string } {
  const top = spawnSync("docker", ["top", containerName], { encoding: "utf8" });
  return { ok: top.status === 0, output: top.stdout ?? "" };
}

function safeFallbackCleanupOwned(stateDir: string, owned: OwnedLiveVerification): void {
  const allowedTmpRoot = taskSnapshotRoot(stateDir, owned.taskId);
  if (!isOwnedVerifyContainerName(owned.taskId, owned.containerName)) return;
  const mountSrc = inspectWorkspaceMountSource(owned.containerName);
  if (mountSrc && isOwnedContainerMountSource(allowedTmpRoot, owned.snapshotName, mountSrc)) {
    spawnSync("docker", ["rm", "-f", owned.containerName], { encoding: "utf8" });
  }
  safeRemoveOwnedSnapshot(allowedTmpRoot, owned.snapshotName);
}

function runBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): Promise<{ code: number; rawCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return spawnBuiltCli(args, envOverrides, stdinText).done;
}

function createSampleGitRepo(baseDir: string, name = "repo"): string {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name, type: "module" }, null, 2) + "\n",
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
  for (const args of [
    ["init", "-q"],
    ["config", "user.name", "Dev"],
    ["config", "user.email", "dev@example.local"],
    ["add", "-A"],
    ["commit", "-q", "-m", "init"],
  ]) {
    const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return repoDir;
}

function writeSseTool(res: http.ServerResponse, id: string, name: string, args: Record<string, unknown>): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning_content: `call ${name}`,
            tool_calls: inspectedFileCalls(id, name, args),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

function writeSseText(res: http.ServerResponse, id: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", reasoning_content: "done", content: text },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function startCustomServer(
  handler: (
    idx: number,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
  ) => void | Promise<void>,
): Promise<{
  baseUrl: string;
  urls: string[];
  abortedRequests: number;
  close: () => Promise<void>;
}> {
  let idx = 0;
  const urls: string[] = [];
  const state = { abortedRequests: 0 };

  const server = http.createServer(async (req, res) => {
    urls.push(req.url ?? "");
    req.on("aborted", () => {
      state.abortedRequests += 1;
    });
    res.on("close", () => {
      if (!res.writableEnded) {
        state.abortedRequests += 1;
      }
    });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    await handler(idx++, req, res, parsed);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    urls,
    get abortedRequests() {
      return state.abortedRequests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("Hargent CLI rework regression: requirements binding, inference errors, verification isolation, concurrency, PTY, and guard", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("Group 1: invalidates prior verification when requirements change without file edits, restores readiness on re-verify, and rejects legacy unassociated records", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-g1-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "g1_w1", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n",
        });
      } else {
        // Subsequent turns make NO file edits!
        writeSseText(res, `g1_t${idx}`, `Acknowledged turn ${idx} without file edits.`);
      }
    });
    cleanups.push(srv.close);

    const env = { HARGENT_API_KEY: "dummy-g1-key" };

    // Turn 1: edits file + verifies -> ready_for_review
    const t1 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add mul(a, b)",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(t1.code, t1.stderr).toBe(0);
    const firstPass = JSON.parse(t1.stdout);
    const taskId = firstPass.task.taskId as string;
    expect(firstPass.assessment.verificationState).toBe("verified_current");
    expect(firstPass.assessment.reviewReadiness).toBe("awaiting_human_signoff");
    const t1Json = await signoffClause(stateDir, taskId, "R1");
    expect(t1Json.assessment.verificationState).toBe("verified_current");
    expect(t1Json.assessment.reviewReadiness).toBe("ready_for_review");

    // Turn 2a (continue with new constraint, NO file edit) -> prior evidence MUST be stale!
    const t2 = await runBuiltCli(
      [
        "continue",
        taskId,
        "--message",
        "New constraint: reject non-finite inputs",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(t2.code, t2.stderr).toBe(0);
    const t2Json = JSON.parse(t2.stdout);
    expect(t2Json.assessment.verificationState).toBe("stale");
    expect(t2Json.assessment.reviewReadiness).toBe("needs_verification");

    // Regular export-patch MUST refuse (exit 2), while --allow-unready still exports draft patch!
    const patchPath = path.join(tmp, "g1.patch");
    const blockedExp = await runBuiltCli(["export-patch", taskId, "--out", patchPath, "--state-dir", stateDir], env);
    expect(blockedExp.code).toBe(2);

    const draftExp = await runBuiltCli(
      ["export-patch", taskId, "--out", patchPath, "--allow-unready", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(draftExp.code).toBe(0);
    expect(JSON.parse(draftExp.stdout).assessment.reviewReadiness).toBe("needs_verification");

    // Re-verifying restores verified_current + ready_for_review!
    await signoffClause(stateDir, taskId, "R1");
    await signoffClause(stateDir, taskId, "R2");
    const reVerify1 = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(reVerify1.code).toBe(0);
    expect(JSON.parse(reVerify1.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    // Turn 2b (resume with NO new message, NO file edit) -> valid verification stays valid!
    const resumeNoNewReq = await runBuiltCli(
      ["resume", taskId, "--upstream-url", srv.baseUrl, "--allow-local-upstream", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(resumeNoNewReq.code).toBe(0);
    expect(JSON.parse(resumeNoNewReq.stdout).assessment.verificationState).toBe("verified_current");
    expect(JSON.parse(resumeNoNewReq.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    // Turn 2c (review feedback with NO file edit) -> MUST become stale again!
    const reviewTurn = await runBuiltCli(
      [
        "review",
        taskId,
        "--feedback",
        "Check edge case when b === -0",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(reviewTurn.code).toBe(0);
    expect(JSON.parse(reviewTurn.stdout).assessment.verificationState).toBe("stale");
    expect(JSON.parse(reviewTurn.stdout).assessment.reviewReadiness).toBe("needs_verification");

    // Re-verify then test resume WITH new --message (no file edit) -> MUST become stale!
    const reVerify2 = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(reVerify2.code).toBe(0);
    const resumeWithNewReq = await runBuiltCli(
      [
        "resume",
        taskId,
        "--message",
        "Also document mul() return type",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(resumeWithNewReq.code).toBe(0);
    expect(JSON.parse(resumeWithNewReq.stdout).assessment.verificationState).toBe("stale");

    // Legacy persisted task lacking requirementsDigest MUST NOT be trusted as ready
    const taskFile = path.join(stateDir, "tasks", taskId, "task.json");
    const taskData = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    for (const v of taskData.verifications) {
      delete v.requirementsDigest;
    }
    // Simulate an actual pre-WAL task, including legacy task.json edits.
    fs.unlinkSync(path.join(path.dirname(taskFile), "action-log.jsonl"));
    fs.writeFileSync(taskFile, JSON.stringify(taskData, null, 2), "utf8");
    const legacyStatus = await runBuiltCli(["status", taskId, "--state-dir", stateDir, "--json"], env);
    expect(legacyStatus.code).toBe(0);
    expect(JSON.parse(legacyStatus.stdout).assessment.verificationState).toBe("stale");
    expect(JSON.parse(legacyStatus.stdout).assessment.reviewReadiness).toBe("needs_verification");
  });

  it("Group 2: propagates local request cap, upstream 401/429/500/unreachable, retry recovery, /v1 URL normalization, and timeout cancellation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-g2-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const secretKey = "SUPER_SECRET_INFERENCE_KEY_777";
    const env = { HARGENT_API_KEY: secretKey };

    // 1. Local --max-requests 1 cap hit -> exit 3, paused_request_limit (distinct from upstream 429)
    const srvCap = await startCustomServer((idx, _req, res) => {
      if (idx === 0) writeSseTool(res, "cap_r", "read", { path: "src/calc.mjs" });
      else writeSseText(res, "cap_done", "never reached");
    });
    cleanups.push(srvCap.close);
    const rCap = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check local request cap",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        `${srvCap.baseUrl}/v1`, // also proves trailing /v1 does NOT double-concatenate!
        "--allow-local-upstream",
        "--max-requests",
        "1",
        "--state-dir",
        path.join(tmp, "st-cap"),
        "--json",
      ],
      env,
    );
    expect(rCap.code).toBe(3);
    const jCap = JSON.parse(rCap.stdout);
    expect(jCap.task.status).toBe("paused");
    expect(jCap.task.turns[0].stopReason).toBe("paused_request_limit");
    expect(jCap.task.turns[0].errorCategory).toBe("local_request_limit");
    expect(jCap.assessment.reviewReadiness).toBe("paused");
    // Verify trailing /v1 was normalized properly (NOT /v1/v1/chat/completions)
    expect(srvCap.urls[0]).toBe("/v1/chat/completions");

    // 2. Upstream 401 auth failure -> exit 1, upstream_auth, secret redacted
    const srv401 = await startCustomServer((_idx, _req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }));
    });
    cleanups.push(srv401.close);
    const r401 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check 401",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv401.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-401"),
        "--json",
      ],
      env,
    );
    expect(r401.code).toBe(1);
    const j401 = JSON.parse(r401.stdout);
    expect(j401.task.status).toBe("failed");
    expect(j401.task.turns[0].stopReason).toBe("error");
    expect(j401.task.turns[0].errorCategory).toBe("upstream_auth");
    expect(r401.stdout).not.toContain(secretKey);

    // 3. Upstream 429 rate limit -> exit 1, upstream_rate_limit (distinct from local cap!)
    const srv429 = await startCustomServer((_idx, _req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream rate limit exceeded" } }));
    });
    cleanups.push(srv429.close);
    const r429 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check 429",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv429.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-429"),
        "--json",
      ],
      env,
    );
    expect(r429.code).toBe(1);
    const j429 = JSON.parse(r429.stdout);
    expect(j429.task.status).toBe("failed");
    expect(j429.task.turns[0].errorCategory).toBe("upstream_rate_limit");

    // 4. Transient upstream 500 followed by HTTP 200 retry recovery -> exit 0, completed!
    const srvRecover = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "transient 500" } }));
        return;
      }
      writeSseText(res, "rec_ok", "Recovered cleanly after transient 500.");
    });
    cleanups.push(srvRecover.close);
    const rRec = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check retry recovery",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvRecover.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-rec"),
        "--json",
      ],
      env,
    );
    expect(rRec.code, rRec.stderr).toBe(0);
    const jRec = JSON.parse(rRec.stdout);
    expect(jRec.task.status).toBe("awaiting_input");
    expect(jRec.task.turns[0].stopReason).toBe("completed");

    // 5. Turn 2 fatal HTTP 500 (upstream_server) blocks export on previously verified task!
    // (Errata: an earlier test mislabeled this HTTP 500 case as upstream_unreachable; dedicated closed-port
    //  upstream_unreachable and mid-stream SSE break tests live in the B1 test block below.)
    const srvSwitch = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "sw_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport const v = 1;\n",
        });
      } else if (idx === 1) {
        writeSseText(res, "sw_ok", "Turn 1 done.");
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Turn 2 fatal 500" } }));
      }
    });
    cleanups.push(srvSwitch.close);
    const stSwitch = path.join(tmp, "st-sw");
    const sw1 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Turn 1 ok",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvSwitch.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stSwitch,
        "--json",
      ],
      env,
    );
    expect(sw1.code).toBe(0);
    const swTaskId = JSON.parse(sw1.stdout).task.taskId as string;

    const sw2 = await runBuiltCli(
      [
        "continue",
        swTaskId,
        "--message",
        "Turn 2 fails upstream",
        "--upstream-url",
        srvSwitch.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stSwitch,
        "--json",
      ],
      env,
    );
    expect(sw2.code).toBe(1);
    const jSw2 = JSON.parse(sw2.stdout);
    expect(jSw2.task.status).toBe("failed");
    expect(jSw2.assessment.reviewReadiness).toBe("failed");

    const expAfterFail = await runBuiltCli(
      ["export-patch", swTaskId, "--out", path.join(tmp, "fail.patch"), "--state-dir", stSwitch],
      env,
    );
    expect(expAfterFail.code).toBe(2);

    // 6. Hanging upstream request cancelled on --timeout-sec 2 -> exit 3, paused_timeout, upstream request aborted!
    const srvHang = await startCustomServer((_idx, _req, _res) => {
      // Intentionally never respond so timeout must abort the in-flight upstream fetch
    });
    cleanups.push(srvHang.close);
    const rTimeout = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check hanging upstream timeout",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvHang.baseUrl,
        "--allow-local-upstream",
        "--timeout-sec",
        "2",
        "--state-dir",
        path.join(tmp, "st-timeout"),
        "--json",
      ],
      env,
    );
    expect(rTimeout.code).toBe(3);
    const jTo = JSON.parse(rTimeout.stdout);
    expect(jTo.task.status).toBe("paused");
    expect(jTo.task.turns[0].stopReason).toBe("paused_timeout");
    expect(srvHang.abortedRequests).toBeGreaterThanOrEqual(1);
  });

  it("Group 3: runs verification in isolated snapshot without mutating delivery workspace or patch, cleans up on fail/timeout, catches synchronized concurrent edits during verify, and rejects pre-verify edits", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-g3-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const testTmpDir = path.join(tmp, "isolated-tmpdir");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");

    // Unrelated sibling snapshot directory in isolated TMPDIR MUST remain untouched
    const unrelatedSnap = fs.mkdtempSync(path.join(testTmpDir, "hargent-verify-snap-"));
    cleanups.push(() => fs.rmSync(unrelatedSnap, { recursive: true, force: true }));

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "g3_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n",
        });
      } else {
        writeSseText(res, "g3_ok", "Added sub.");
      }
    });
    cleanups.push(srv.close);

    const env = { HARGENT_API_KEY: "dummy-g3-key", TMPDIR: testTmpDir };
    const started = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add sub",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(started.code, started.stderr).toBe(0);
    const task = JSON.parse(started.stdout).task;
    const taskId = task.taskId as string;
    const wsPath = task.workspacePath as string;
    const eventsFile = path.join(stateDir, "tasks", taskId, "events.jsonl");

    await signoffClause(stateDir, taskId, "R1");
    // 1. Passing verification (native default `node --test` on Node 20 TAP or Node 24 spec)
    //    that writes unignored artifact -> workspace & patch stay 100% untouched!
    const verOk = await runBuiltCli(
      [
        "verify",
        taskId,
        "--cmd",
        "node --test test/calc.test.mjs && echo artifact > unignored_test_artifact.txt",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(verOk.code, verOk.stderr).toBe(0);
    const jVerOk = JSON.parse(verOk.stdout);
    expect(jVerOk.verification.verificationKind).toBe("test_suite");
    expect(jVerOk.verification.passedTests).toBe(1);
    expect(jVerOk.assessment.verificationState).toBe("verified_current");
    expect(jVerOk.assessment.reviewReadiness).toBe("ready_for_review");
    expect(fs.existsSync(path.join(wsPath, "unignored_test_artifact.txt"))).toBe(false);

    const diffRes = await runBuiltCli(["diff", taskId, "--state-dir", stateDir, "--json"], env);
    expect(JSON.parse(diffRes.stdout).changedFiles).toEqual(["src/calc.mjs"]);

    // 2. Failing and timed-out verifications that write files also leave live workspace untouched!
    const verFail = await runBuiltCli(
      ["verify", taskId, "--cmd", "echo bad > fail_artifact.txt && exit 1", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(verFail.code).toBe(1);
    expect(fs.existsSync(path.join(wsPath, "fail_artifact.txt"))).toBe(false);

    const verTo = await runBuiltCli(
      [
        "verify",
        taskId,
        "--cmd",
        "echo slow > timeout_artifact.txt && sleep 15",
        "--timeout-sec",
        "2",
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    expect(verTo.code).toBe(1);
    expect(JSON.parse(verTo.stdout).verification.outcome).toBe("timeout");
    expect(fs.existsSync(path.join(wsPath, "timeout_artifact.txt"))).toBe(false);
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    // 3a. Concurrent modification of candidate workspace DURING a running verification (v-4):
    // Synchronize strictly on THIS task's v-4 `verification_started` event + owned `/workspace` mount
    // + live container process carrying `token4` BEFORE mutating the live workspace (no blind sleep!).
    const eventsBeforeV4 = countTaskEvents(eventsFile);
    const token4 = `hargent-g3-tok4-${crypto.randomBytes(4).toString("hex")}`;
    const slowHandle = spawnBuiltCli(
      [
        "verify",
        taskId,
        "--cmd",
        `node -e "setTimeout(() => {}, 5000)" -- ${token4} &> /dev/null && node --test test/calc.test.mjs`,
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );

    const live4 = await waitForOwnedVerificationRunning({
      stateDir,
      taskId,
      knownTaskIds: new Set([taskId]),
      expectedVerificationId: "v-4",
      minEventIndex: eventsBeforeV4,
      commandToken: token4,
      timeoutMs: 30_000,
      getEarlyExit: slowHandle.getEarlyExit,
      inspectMountSource: inspectWorkspaceMountSource,
      inspectContainerProcesses,
    });
    cleanups.push(() => safeFallbackCleanupOwned(stateDir, live4));
    expect(fs.existsSync(live4.snapshotParent)).toBe(true);

    // Mutate live workspace with an import-time throw AFTER v-4's container command is confirmed live:
    // v-4 MUST still pass on the isolated old snapshot, then mark divergence and block export!
    fs.appendFileSync(
      path.join(wsPath, "src", "calc.mjs"),
      '\n// mutated during verify\nthrow new Error("mutated during verify");\n',
      "utf8",
    );

    const slowRes = await slowHandle.done;
    expect(slowRes.code, slowRes.stderr).toBe(0);
    const jSlow = JSON.parse(slowRes.stdout);
    expect(jSlow.verification.id).toBe("v-4");
    expect(jSlow.verification.outcome).toBe("passed");
    expect(jSlow.verification.verificationKind).toBe("test_suite");
    expect(jSlow.verification.passedTests).toBe(1);
    expect(jSlow.assessment.workspaceDiverged).toBe(true);
    expect(jSlow.assessment.verificationState).toBe("stale");
    expect(jSlow.assessment.reviewReadiness).toBe("needs_verification");

    // Verify exact container & snapshot cleanup and event provenance
    expect(inspectWorkspaceMountSource(live4.containerName)).toBe("");
    expect(fs.existsSync(live4.snapshotParent)).toBe(false);
    expect(fs.existsSync(unrelatedSnap)).toBe(true);
    const recordedV4 = fs
      .readFileSync(eventsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; details?: Record<string, unknown> })
      .find((ev) => ev.type === "verification_recorded" && ev.details?.verificationId === "v-4");
    expect(recordedV4?.details?.candidateChangedDuringVerify).toBe(true);

    const expAfterMut = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "mut.patch"), "--state-dir", stateDir],
      env,
    );
    expect(expAfterMut.code).toBe(2);

    // 3b. Pre-verify workspace edit (already diverged BEFORE verify starts) MUST be rejected immediately
    // with exit 2 (WORKSPACE_DIVERGED) without launching a container or recording v-5!
    const eventsBeforeV5 = countTaskEvents(eventsFile);
    const preEditVerify = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(preEditVerify.code).toBe(2);
    expect(JSON.parse(preEditVerify.stderr).error?.code).toBe("WORKSPACE_DIVERGED");
    expect(
      findNewOwnedVerificationStartedEvent(eventsFile, {
        taskId,
        expectedVerificationId: "v-5",
        minEventIndex: eventsBeforeV5,
        allowedTmpRoot: taskSnapshotRoot(stateDir, taskId),
      }),
    ).toBeNull();

    const statusAfterReject = await runBuiltCli(["status", taskId, "--state-dir", stateDir, "--json"], env);
    expect(statusAfterReject.code).toBe(0);
    const jAfterReject = JSON.parse(statusAfterReject.stdout);
    expect(jAfterReject.task.verifications.map((v: { id: string }) => v.id)).toEqual(["v-1", "v-2", "v-3", "v-4"]);
    expect(jAfterReject.assessment.workspaceDiverged).toBe(true);
    expect(jAfterReject.assessment.verificationState).toBe("stale");
    expect(jAfterReject.assessment.reviewReadiness).toBe("needs_verification");

    const expStillBlocked = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "mut2.patch"), "--state-dir", stateDir],
      env,
    );
    expect(expStillBlocked.code).toBe(2);
  });

  it("Same-round items: consistent --verify exit codes, command_only vs test pass, concurrent abort safety, PTY Ctrl+C, Docker missing error, REPL flags, and sandbox guard", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-misc-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const env = { HARGENT_API_KEY: "dummy-misc-key" };

    // A. Sandbox structural guard: normal test filter strings allowed; real network/secret probes blocked
    expect(detectBlockedSandboxCommand('vitest run -t "handles ping and curl timeout"')).toBeNull();
    expect(detectBlockedSandboxCommand('pytest -k "ssh_key or dig_parser"')).toBeNull();
    expect(detectBlockedSandboxCommand("cat .env.example")).toBeNull();
    expect(detectBlockedSandboxCommand("echo ok && ping -c 1 1.1.1.1")?.code).toBe("OUTBOUND_NETWORK");
    expect(detectBlockedSandboxCommand("echo $(curl -s https://example.com)")?.code).toBe("OUTBOUND_NETWORK");
    expect(detectBlockedSandboxCommand("git fetch origin")?.code).toBe("OUTBOUND_NETWORK");
    expect(detectBlockedSandboxCommand("cat .env")?.code).toBe("RESTRICTED_RESOURCE");
    expect(detectBlockedSandboxCommand("ls /var/run/docker.sock")?.code).toBe("RESTRICTED_RESOURCE");

    // B. Missing docker CLI on PATH -> readable error, non-zero exit, never falls back to host
    const noDocker = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check missing docker",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        "http://127.0.0.1:19999",
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-nodocker"),
      ],
      { ...env, PATH: "/nonexistent-empty-path" },
    );
    expect(noDocker.code).toBe(1);
    expect(noDocker.stderr).toMatch(/Docker CLI.*not found in PATH|never falls back to host/i);

    // C. Consistent --verify exit codes on start --verify (fail, timeout, no_tests) + command_only distinction
    const srvFast = await startCustomServer((idx, _req, res) => {
      if (idx % 2 === 0) {
        writeSseTool(res, `f_${idx}`, "write", {
          path: "src/calc.mjs",
          content: `export function add(a, b) { return a + b; }\nexport const tag = ${idx};\n`,
        });
      } else {
        writeSseText(res, `d_${idx}`, "done");
      }
    });
    cleanups.push(srvFast.close);

    const startVerifyFail = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Verify fail exit code consistency",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvFast.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "echo 'Tests  1 failed | 1 passed (2)' && exit 0",
        "--state-dir",
        path.join(tmp, "st-vf"),
        "--json",
      ],
      env,
    );
    expect(startVerifyFail.code).toBe(1);
    expect(JSON.parse(startVerifyFail.stdout).verification.outcome).toBe("failed");

    const vfTaskId = JSON.parse(startVerifyFail.stdout).task.taskId as string;
    const continueVerifyNoTests = await runBuiltCli(
      [
        "continue",
        vfTaskId,
        "--message",
        "Check no_tests exit code on continue --verify",
        "--upstream-url",
        srvFast.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "echo 'No test files found'",
        "--state-dir",
        path.join(tmp, "st-vf"),
        "--json",
      ],
      env,
    );
    expect(continueVerifyNoTests.code).toBe(1);
    expect(JSON.parse(continueVerifyNoTests.stdout).verification.outcome).toBe("no_tests");

    const reviewVerifyTimeout = await runBuiltCli(
      [
        "review",
        vfTaskId,
        "--feedback",
        "Check timeout exit code on review --verify",
        "--upstream-url",
        srvFast.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "sleep 10",
        "--verify-timeout-sec",
        "2",
        "--state-dir",
        path.join(tmp, "st-vf"),
        "--json",
      ],
      env,
    );
    expect(reviewVerifyTimeout.code).toBe(1);
    expect(JSON.parse(reviewVerifyTimeout.stdout).verification.outcome).toBe("timeout");
    expect(new HargentTaskService(path.join(tmp, "st-vf")).recoverTask(vfTaskId, "accept_current").task.status).toBe("paused");

    const resumeVerifyFail = await runBuiltCli(
      [
        "resume",
        vfTaskId,
        "--upstream-url",
        srvFast.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "exit 1",
        "--state-dir",
        path.join(tmp, "st-vf"),
        "--json",
      ],
      env,
    );
    expect(resumeVerifyFail.code).toBe(1);
    expect(JSON.parse(resumeVerifyFail.stdout).verification.outcome).toBe("failed");

    const startVerifyCmdOnly = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Verify command_only distinction",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvFast.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "echo ok",
        "--state-dir",
        path.join(tmp, "st-vcmd"),
        "--json",
      ],
      env,
    );
    expect(startVerifyCmdOnly.code).toBe(0);
    const jCmdOnly = JSON.parse(startVerifyCmdOnly.stdout);
    expect(jCmdOnly.verification.verificationKind).toBe("command_only");
    expect(jCmdOnly.assessment.verificationState).toBe("command_only");
    expect(jCmdOnly.assessment.verifiedByTests).toBe(false);
    expect(jCmdOnly.assessment.reviewReadiness).toBe("needs_verification");
    const expCmdOnly = await runBuiltCli(
      ["export-patch", jCmdOnly.task.taskId, "--out", path.join(tmp, "cmdonly.patch"), "--state-dir", path.join(tmp, "st-vcmd")],
      env,
    );
    expect(expCmdOnly.code).toBe(2);

    // D. Concurrent abort while running -> status MUST remain aborted (NEVER overwritten to paused!)
    const srvSlow = await startCustomServer((_idx, _req, _res) => {
      // Holds request open until aborted
    });
    cleanups.push(srvSlow.close);
    const stAbort = path.join(tmp, "st-abort");
    const runningPromise = runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Slow task to abort concurrently",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvSlow.baseUrl,
        "--allow-local-upstream",
        "--timeout-sec",
        "30",
        "--state-dir",
        stAbort,
        "--json",
      ],
      env,
    );

    // Poll briefly until task.json appears in running state
    let abortTaskId = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const tasksDir = path.join(stAbort, "tasks");
      if (fs.existsSync(tasksDir)) {
        const dirs = fs.readdirSync(tasksDir);
        if (dirs.length > 0) {
          const tf = path.join(tasksDir, dirs[0]!, "task.json");
          if (fs.existsSync(tf)) {
            const parsed = JSON.parse(fs.readFileSync(tf, "utf8"));
            if (parsed.status === "running" && parsed.activePid) {
              abortTaskId = parsed.taskId;
              break;
            }
          }
        }
      }
    }
    expect(abortTaskId).not.toBe("");

    const abortCmd = await runBuiltCli(["abort", abortTaskId, "--state-dir", stAbort, "--json"], env);
    expect(abortCmd.code).toBe(0);

    const runResult = await runningPromise;
    expect(runResult.code).toBe(4);
    const postAbortStatus = await runBuiltCli(["status", abortTaskId, "--state-dir", stAbort, "--json"], env);
    const jPostAbort = JSON.parse(postAbortStatus.stdout);
    expect(jPostAbort.task.status).toBe("aborted");
    expect(jPostAbort.task.activePid).toBeUndefined();
    expect(jPostAbort.assessment.executionState).toBe("aborted");

    // E. Real local PTY Ctrl+C (SIGINT) -> pauses cleanly with exit 130 & resumes cleanly!
    const stPty = path.join(tmp, "st-pty");
    const ptyReadyMarker = path.join(tmp, "pty-inflight.ready");
    const srvPty = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        // Signal PTY driver that live Pi inference request is actively in flight
        fs.writeFileSync(ptyReadyMarker, "ready\n", "utf8");
        return;
      }
      writeSseText(res, "pty_resumed", "Resumed after PTY Ctrl+C.");
    });
    cleanups.push(srvPty.close);

    const pyScript = `
import os, pty, select, time
cmd = ["${process.execPath}", "${CLI_BIN}", "start", "--repo", "${repo}", "--task", "PTY interrupt test", "--image", "${TEST_DOCKER_IMAGE}", "--upstream-url", "${srvPty.baseUrl}", "--allow-local-upstream", "--timeout-sec", "30", "--state-dir", "${stPty}"]
pid, master = pty.fork()
if pid == 0:
    os.environ["HARGENT_API_KEY"] = "dummy-pty-key"
    os.execv(cmd[0], cmd)
deadline = time.time() + 20
while time.time() < deadline:
    if os.path.isfile("${ptyReadyMarker}"):
        time.sleep(0.2)
        break
    time.sleep(0.1)
# Send real Ctrl+C (ETX) over controlling PTY while inference request is in flight!
os.write(master, b"\\x03")
out = b""
rc = None
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            out += chunk
        except OSError:
            break
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        rc = os.waitstatus_to_exitcode(status)
        break
if rc is None:
    _, status = os.waitpid(pid, 0)
    rc = os.waitstatus_to_exitcode(status)
os.close(master)
print("PTY_RC=" + str(rc))
`;
    const ptyRun = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("python3", ["-c", pyScript], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
    });
    expect(ptyRun.status, ptyRun.stderr).toBe(0);
    expect(ptyRun.stdout).toContain("PTY_RC=130");

    const ptyList = await runBuiltCli(["list", "--state-dir", stPty, "--json"], env);
    const ptyTasks = JSON.parse(ptyList.stdout) as Array<{ taskId: string; status: string }>;
    expect(ptyTasks.length).toBe(1);
    expect(ptyTasks[0]!.status).toBe("paused");

    const ptyResume = await runBuiltCli(
      [
        "resume",
        ptyTasks[0]!.taskId,
        "--upstream-url",
        srvPty.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stPty,
        "--json",
      ],
      env,
    );
    expect(ptyResume.code, ptyResume.stderr).toBe(0);
    expect(JSON.parse(ptyResume.stdout).task.status).toBe("awaiting_input");

    // F. Interactive REPL forwards --max-requests and --workdir (not silently ignored!)
    const srvRepl = await startCustomServer((idx, _req, res) => {
      if (idx === 0) writeSseTool(res, "repl_pwd", "bash", { command: "pwd" });
      else writeSseText(res, "repl_2", "never reached due to max-requests=1");
    });
    cleanups.push(srvRepl.close);
    const stRepl = path.join(tmp, "st-repl-flags");
    const replRes = await runBuiltCli(
      [
        "chat",
        "--repo",
        repo,
        "--image",
        TEST_DOCKER_IMAGE,
        "--workdir",
        "/custom-ws",
        "--max-requests",
        "1",
        "--upstream-url",
        srvRepl.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stRepl,
      ],
      env,
      "Check pwd and request cap\n/status\n/quit\n",
    );
    expect(replRes.code, replRes.stderr).toBe(0);
    expect(replRes.stdout).toContain("status=paused");
    const replTasksDir = path.join(stRepl, "tasks");
    const replTaskId = fs.readdirSync(replTasksDir)[0]!;
    const replTaskJson = JSON.parse(fs.readFileSync(path.join(replTasksDir, replTaskId, "task.json"), "utf8"));
    expect(replTaskJson.containerWorkdir).toBe("/custom-ws");
    expect(replTaskJson.turns[0].stopReason).toBe("paused_request_limit");
  });

  it("B1 (real Docker): separates closed-port unreachable, HTTP 500, mid-stream SSE break, clean EOF without finish_reason, and transient retry recovery", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-b1-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const env = { HARGENT_API_KEY: "dummy-b1-docker-key" };

    // 1. Real closed local TCP port -> upstream_unreachable
    const ephemeral = http.createServer();
    await new Promise<void>((resolve) => ephemeral.listen(0, "127.0.0.1", resolve));
    const closedPort = (ephemeral.address() as { port: number }).port;
    await new Promise<void>((resolve) => ephemeral.close(() => resolve()));

    const rClosed = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check real closed port",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        `http://127.0.0.1:${closedPort}`,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-closed"),
        "--json",
      ],
      env,
    );
    expect(rClosed.code).toBe(1);
    const jClosed = JSON.parse(rClosed.stdout);
    expect(jClosed.task.status).toBe("failed");
    expect(jClosed.task.turns[0].stopReason).toBe("error");
    expect(jClosed.task.turns[0].errorCategory).toBe("upstream_unreachable");
    expect(jClosed.assessment.reviewReadiness).toBe("failed");

    // 2. Real HTTP 500 -> upstream_server
    const srv500 = await startCustomServer((_idx, _req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "real HTTP 500" } }));
    });
    cleanups.push(srv500.close);
    const r500 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check real HTTP 500",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv500.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-500"),
        "--json",
      ],
      env,
    );
    expect(r500.code).toBe(1);
    const j500 = JSON.parse(r500.stdout);
    expect(j500.task.turns[0].errorCategory).toBe("upstream_server");
    expect(j500.assessment.reviewReadiness).toBe("failed");

    // 3. HTTP 200 + valid SSE (including finish_reason) + mid-stream socket destroy after prior verified Turn 1 & tool round
    const srvMidBreak = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "b1_w1", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport const b1 = 1;\n",
        });
      } else if (idx === 1) {
        writeSseText(res, "b1_ok1", "Turn 1 complete.");
      } else if (idx === 2) {
        writeSseTool(res, "b1_r2", "read", { path: "src/calc.mjs" });
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `b1_brk_${idx}`,
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "think", content: "partial" }, finish_reason: null }],
          })}\n\n`,
        );
        setTimeout(() => {
          if (res.destroyed) return;
          res.write(
            `data: ${JSON.stringify({
              id: `b1_brk_${idx}`,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          setTimeout(() => res.destroy(), 60);
        }, 60);
      }
    });
    cleanups.push(srvMidBreak.close);
    const stMid = path.join(tmp, "st-mid");
    const t1 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add b1 constant",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvMidBreak.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stMid,
        "--json",
      ],
      env,
    );
    expect(t1.code, t1.stderr).toBe(0);
    const midTaskId = JSON.parse(t1.stdout).task.taskId as string;

    // No-message resume hitting tool call then mid-stream socket break MUST fail and block export-patch!
    const t2Mid = await runBuiltCli(
      [
        "resume",
        midTaskId,
        "--upstream-url",
        srvMidBreak.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stMid,
        "--json",
      ],
      env,
    );
    expect(t2Mid.code).toBe(1);
    const jT2Mid = JSON.parse(t2Mid.stdout);
    expect(jT2Mid.task.status).toBe("failed");
    expect(jT2Mid.task.turns[1].stopReason).toBe("error");
    expect(jT2Mid.task.turns[1].errorCategory).toBe("upstream_stream_error");
    expect(jT2Mid.assessment.reviewReadiness).toBe("failed");
    const expMidBlocked = await runBuiltCli(
      ["export-patch", midTaskId, "--out", path.join(tmp, "mid.patch"), "--state-dir", stMid],
      env,
    );
    expect(expMidBlocked.code).toBe(2);

    // 4. Clean EOF without finish_reason and without [DONE] on no-message resume of verified task
    const srvCleanEof = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "eof_w1", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport const eof = 1;\n",
        });
      } else if (idx === 1) {
        writeSseText(res, "eof_ok1", "Turn 1 done.");
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `eof_trunc_${idx}`,
            choices: [{ index: 0, delta: { role: "assistant", content: "cut cleanly" }, finish_reason: null }],
          })}\n\n`,
        );
        res.end();
      }
    });
    cleanups.push(srvCleanEof.close);
    const stEof = path.join(tmp, "st-eof");
    const eof1 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add eof constant",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvCleanEof.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stEof,
        "--json",
      ],
      env,
    );
    expect(eof1.code, eof1.stderr).toBe(0);
    const eofTaskId = JSON.parse(eof1.stdout).task.taskId as string;

    const eof2 = await runBuiltCli(
      [
        "resume",
        eofTaskId,
        "--upstream-url",
        srvCleanEof.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stEof,
        "--json",
      ],
      env,
    );
    expect(eof2.code).toBe(1);
    const jEof2 = JSON.parse(eof2.stdout);
    expect(jEof2.task.status).toBe("failed");
    expect(jEof2.task.turns[1].stopReason).toBe("error");
    expect(jEof2.assessment.reviewReadiness).toBe("failed");
    const expEofBlocked = await runBuiltCli(
      ["export-patch", eofTaskId, "--out", path.join(tmp, "eof.patch"), "--state-dir", stEof],
      env,
    );
    expect(expEofBlocked.code).toBe(2);

    // 5. Transient mid-stream drop followed by complete 200 retry (with delayed res.end after [DONE]) succeeds cleanly (exit 0)
    const srvRetryStream = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "tr_drop_0",
            choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: "stop" }],
          })}\n\n`,
        );
        setTimeout(() => res.socket?.destroy(), 25);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "tr_ok_1",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning_content: "done", content: "Recovered cleanly after mid-stream retry." },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "tr_ok_1",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.end();
      }, 80);
    });
    cleanups.push(srvRetryStream.close);
    const rRetryOk = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Recover after transient mid-stream drop",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvRetryStream.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-retry-ok"),
        "--json",
      ],
      env,
    );
    expect(rRetryOk.code, rRetryOk.stderr).toBe(0);
    expect(JSON.parse(rRetryOk.stdout).task.status).toBe("awaiting_input");
    expect(JSON.parse(rRetryOk.stdout).task.turns[0].stopReason).toBe("completed");

    // 6. Active SIGINT during HTTP 200 streaming -> paused_signal (exit 130), NOT upstream_stream_error (exit 1), zero container leak!
    const streamMarker = path.join(tmp, "b1-stream-200-ready.txt");
    const srvMidSignal = await startCustomServer((_idx, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "b1_sig_stream",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "streaming..." }, finish_reason: null }],
        })}\n\n`,
      );
      fs.writeFileSync(streamMarker, "started\n", "utf8");
    });
    cleanups.push(srvMidSignal.close);
    const stMidSig = path.join(tmp, "st-mid-sig");
    const midSigHandle = spawnBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Interrupt during HTTP 200 streaming",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srvMidSignal.baseUrl,
        "--allow-local-upstream",
        "--timeout-sec",
        "30",
        "--state-dir",
        stMidSig,
        "--json",
      ],
      env,
    );
    const sigDeadline = Date.now() + 20_000;
    while (Date.now() < sigDeadline && !fs.existsSync(streamMarker)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.existsSync(streamMarker)).toBe(true);
    midSigHandle.child.kill("SIGINT");
    const rMidSig = await midSigHandle.done;
    expect(rMidSig.signal, rMidSig.stderr).toBeNull();
    expect(rMidSig.code, rMidSig.stderr).toBe(130);
    const jMidSig = JSON.parse(rMidSig.stdout);
    expect(jMidSig.task.status).toBe("paused");
    expect(jMidSig.task.turns[0].stopReason).toBe("paused_signal");
    expect(jMidSig.task.turns[0].errorCategory).toBeUndefined();
  });

  it("B2 (real Docker): interrupts standalone verify (incl. PTY Ctrl+C) and --verify on SIGINT/SIGTERM using events.jsonl + task snapshot ownership verification, reclaims exact container & snapshot, and preserves workspace", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rw-b2-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const testTmpDir = path.join(tmp, "isolated-tmpdir");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const repo = createSampleGitRepo(tmp);
    const stateDir = path.join(tmp, "state");
    const env = {
      HARGENT_API_KEY: "dummy-b2-docker-key",
      TMPDIR: testTmpDir,
    };

    // Unrelated sibling snapshot dir inside this test's TMPDIR MUST NOT be touched by verify cleanup
    const unrelatedSnap = fs.mkdtempSync(path.join(testTmpDir, "hargent-verify-snap-"));
    cleanups.push(() => fs.rmSync(unrelatedSnap, { recursive: true, force: true }));

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx % 2 === 0) {
        writeSseTool(res, `b2_dk_w_${idx}`, "write", {
          path: "src/calc.mjs",
          content: `export function add(a, b) {\n  return a + b;\n}\nexport const iter = ${idx};\n`,
        });
      } else {
        writeSseText(res, `b2_dk_ok_${idx}`, `Dev turn ${idx} finished.`);
      }
    });
    cleanups.push(srv.close);

    const waitForOwnedB2 = (opts: {
      taskId: string | null;
      knownTaskIds: ReadonlySet<string>;
      expectedVerificationId: string;
      minEventIndex: number;
      commandToken: string;
      getEarlyExit?: () => EarlyExitInfo | null;
      timeoutMs?: number;
    }): Promise<OwnedLiveVerification> =>
      waitForOwnedVerificationRunning({
        stateDir,
        taskId: opts.taskId,
        knownTaskIds: opts.knownTaskIds,
        expectedVerificationId: opts.expectedVerificationId,
        minEventIndex: opts.minEventIndex,
        commandToken: opts.commandToken,
        timeoutMs: opts.timeoutMs ?? 30_000,
        getEarlyExit: opts.getEarlyExit,
        inspectMountSource: inspectWorkspaceMountSource,
        inspectContainerProcesses,
      });

    const makeWaitCmd = (prefixCmd: string, token: string) =>
      `${prefixCmd} && node -e "setTimeout(() => {}, 45000)" -- ${token}`;

    // PR 1 pauses the task on verification signals. The completed turn remains intact.
    // 1. `start --verify` interrupted during `--verify` phase via SIGTERM
    const token1 = `hargent-b2-tok1-${crypto.randomBytes(4).toString("hex")}`;
    const startHandle = spawnBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add iter constant and verify",
        "--image",
        TEST_DOCKER_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        makeWaitCmd("node --test test/calc.test.mjs", token1),
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );

    const live1 = await waitForOwnedB2({
      taskId: null,
      knownTaskIds: new Set(),
      expectedVerificationId: "v-1",
      minEventIndex: 0,
      commandToken: token1,
      getEarlyExit: startHandle.getEarlyExit,
    });
    cleanups.push(() => safeFallbackCleanupOwned(stateDir, live1));
    expect(fs.existsSync(live1.snapshotParent)).toBe(true);

    startHandle.child.kill("SIGTERM");
    const rStart = await startHandle.done;
    expect(rStart.signal, rStart.stderr).toBeNull();
    expect(rStart.rawCode, rStart.stderr).toBe(143);

    const jStart = JSON.parse(rStart.stdout);
    const taskId = jStart.task.taskId as string;
    const wsPath = jStart.task.workspacePath as string;
    const eventsFile = path.join(stateDir, "tasks", taskId, "events.jsonl");
    expect(taskId).toBe(live1.taskId);
    expect(jStart.task.status).toBe("awaiting_recovery_decision");
    expect(jStart.task.turns.length).toBe(1);
    expect(jStart.task.turns[0].stopReason).toBe("completed");
    expect(jStart.verification.id).toBe("v-1");
    expect(jStart.verification.outcome).toBe("interrupted");
    expect(jStart.verification.interruptedSignal).toBe("SIGTERM");
    expect(jStart.assessment.verificationState).toBe("interrupted");
    expect(jStart.assessment.reviewReadiness).toBe("awaiting_recovery_decision");

    // Exact container & snapshot removed; unrelated snapshot preserved!
    expect(inspectWorkspaceMountSource(live1.containerName)).toBe("");
    expect(fs.existsSync(live1.snapshotParent)).toBe(false);
    expect(fs.existsSync(unrelatedSnap)).toBe(true);

    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");
    // 2. Standalone `verify` interrupted via real controlling PTY Ctrl+C (ETX \x03 -> exit 130)
    const wsBefore = fs.readFileSync(path.join(wsPath, "src", "calc.mjs"), "utf8");
    const repoBefore = fs.readFileSync(path.join(repo, "src", "calc.mjs"), "utf8");
    const token2 = `hargent-b2-tok2-${crypto.randomBytes(4).toString("hex")}`;
    const eventsBeforeV2 = countTaskEvents(eventsFile);
    const ptyEnv = buildSanitizedCliEnv(env);

    const pyScript = `
import os, pty, select, subprocess, time
cmd = [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI_BIN)}, "verify", ${JSON.stringify(taskId)}, "--cmd", ${JSON.stringify(makeWaitCmd("echo dirty > stray_verify_file.txt", token2))}, "--state-dir", ${JSON.stringify(stateDir)}, "--json"]
pid, master = pty.fork()
if pid == 0:
    os.execv(cmd[0], cmd)
ready_flag = ${JSON.stringify(path.join(tmp, "pty-b2-send-ctrlc.flag"))}
deadline = time.time() + 30
while time.time() < deadline:
    if os.path.isfile(ready_flag):
        break
    time.sleep(0.05)
os.write(master, b"\\x03")
rc = None
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
        except OSError:
            break
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        rc = os.waitstatus_to_exitcode(status)
        break
if rc is None:
    _, status = os.waitpid(pid, 0)
    rc = os.waitstatus_to_exitcode(status)
os.close(master)
print("PTY_RC=" + str(rc))
`;
    const ptyChild = spawn("python3", ["-c", pyScript], {
      env: ptyEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let ptyOut = "";
    let ptyErr = "";
    ptyChild.stdout.on("data", (d: Buffer) => (ptyOut += d.toString("utf8")));
    ptyChild.stderr.on("data", (d: Buffer) => (ptyErr += d.toString("utf8")));
    let ptyExit: EarlyExitInfo | null = null;
    const ptyDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      ptyChild.on("error", reject);
      ptyChild.on("close", (code, signal) => {
        ptyExit = { code, signal, stdout: ptyOut, stderr: ptyErr };
        resolve({ code, signal });
      });
    });

    const live2 = await waitForOwnedB2({
      taskId,
      knownTaskIds: new Set([taskId]),
      expectedVerificationId: "v-2",
      minEventIndex: eventsBeforeV2,
      commandToken: token2,
      getEarlyExit: () => ptyExit,
    });
    cleanups.push(() => safeFallbackCleanupOwned(stateDir, live2));
    expect(fs.existsSync(live2.snapshotParent)).toBe(true);

    // Signal PTY driver to send real Ctrl+C (\x03) now that owned container + token2 process are verified live
    fs.writeFileSync(path.join(tmp, "pty-b2-send-ctrlc.flag"), "go\n", "utf8");
    const rPty = await ptyDone;
    expect(rPty.code, ptyErr).toBe(0);
    expect(ptyOut).toContain("PTY_RC=130");

    const statusAfterPty = await runBuiltCli(["status", taskId, "--state-dir", stateDir, "--json"], env);
    expect(statusAfterPty.code).toBe(0);
    const jAfterPty = JSON.parse(statusAfterPty.stdout);
    expect(jAfterPty.assessment.latestVerification.id).toBe("v-2");
    expect(jAfterPty.assessment.latestVerification.outcome).toBe("interrupted");
    expect(jAfterPty.assessment.latestVerification.interruptedSignal).toBe("SIGINT");
    expect(jAfterPty.assessment.verificationState).toBe("interrupted");
    expect(jAfterPty.assessment.reviewReadiness).toBe("awaiting_recovery_decision");

    expect(inspectWorkspaceMountSource(live2.containerName)).toBe("");
    expect(fs.existsSync(live2.snapshotParent)).toBe(false);
    expect(fs.existsSync(unrelatedSnap)).toBe(true);
    expect(fs.existsSync(path.join(wsPath, "stray_verify_file.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(wsPath, "src", "calc.mjs"), "utf8")).toBe(wsBefore);
    expect(fs.readFileSync(path.join(repo, "src", "calc.mjs"), "utf8")).toBe(repoBefore);
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    // 3. `continue --verify` interrupted during `--verify` via SIGINT (covers SIGINT on --verify path)
    const token3 = `hargent-b2-tok3-${crypto.randomBytes(4).toString("hex")}`;
    const eventsBeforeV3 = countTaskEvents(eventsFile);
    const contHandle = spawnBuiltCli(
      [
        "continue",
        taskId,
        "--message",
        "Update iter in Turn 2",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        makeWaitCmd("node --test test/calc.test.mjs", token3),
        "--state-dir",
        stateDir,
        "--json",
      ],
      env,
    );
    const live3 = await waitForOwnedB2({
      taskId,
      knownTaskIds: new Set([taskId]),
      expectedVerificationId: "v-3",
      minEventIndex: eventsBeforeV3,
      commandToken: token3,
      getEarlyExit: contHandle.getEarlyExit,
    });
    cleanups.push(() => safeFallbackCleanupOwned(stateDir, live3));
    contHandle.child.kill("SIGINT");
    const rCont = await contHandle.done;
    expect(rCont.signal, rCont.stderr).toBeNull();
    expect(rCont.rawCode, rCont.stderr).toBe(130);
    const jCont = JSON.parse(rCont.stdout);
    expect(jCont.task.turns.length).toBe(2);
    expect(jCont.task.turns[1].stopReason).toBe("completed");
    expect(jCont.verification.id).toBe("v-3");
    expect(jCont.verification.outcome).toBe("interrupted");
    expect(jCont.verification.interruptedSignal).toBe("SIGINT");
    expect(inspectWorkspaceMountSource(live3.containerName)).toBe("");
    expect(fs.existsSync(live3.snapshotParent)).toBe(false);

    // 4. Normal export-patch refused, verify passes (v-4) -> ready_for_review, then standalone `verify` (v-5) SIGTERM overrides prior passed!
    const expRefused = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-refused.patch"), "--state-dir", stateDir],
      env,
    );
    expect(expRefused.code).toBe(2);
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    await signoffClause(stateDir, taskId, "R1");
    await signoffClause(stateDir, taskId, "R2");
    const verOk = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(verOk.code, verOk.stderr).toBe(0);
    expect(JSON.parse(verOk.stdout).verification.id).toBe("v-4");
    expect(JSON.parse(verOk.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    // Re-verify interrupted via SIGTERM on already ready_for_review task MUST override prior pass & refuse export-patch
    const token5 = `hargent-b2-tok5-${crypto.randomBytes(4).toString("hex")}`;
    const eventsBeforeV5 = countTaskEvents(eventsFile);
    const reVerHandle = spawnBuiltCli(
      ["verify", taskId, "--cmd", makeWaitCmd("true", token5), "--state-dir", stateDir, "--json"],
      env,
    );
    const live5 = await waitForOwnedB2({
      taskId,
      knownTaskIds: new Set([taskId]),
      expectedVerificationId: "v-5",
      minEventIndex: eventsBeforeV5,
      commandToken: token5,
      getEarlyExit: reVerHandle.getEarlyExit,
    });
    cleanups.push(() => safeFallbackCleanupOwned(stateDir, live5));
    reVerHandle.child.kill("SIGTERM");
    const rReVer = await reVerHandle.done;
    expect(rReVer.signal, rReVer.stderr).toBeNull();
    expect(rReVer.rawCode, rReVer.stderr).toBe(143);
    const jReVer = JSON.parse(rReVer.stdout);
    expect(jReVer.verification.id).toBe("v-5");
    expect(jReVer.verification.outcome).toBe("interrupted");
    expect(jReVer.verification.interruptedSignal).toBe("SIGTERM");
    expect(jReVer.assessment.verificationState).toBe("interrupted");
    expect(jReVer.assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    expect(inspectWorkspaceMountSource(live5.containerName)).toBe("");
    expect(fs.existsSync(live5.snapshotParent)).toBe(false);
    expect(fs.existsSync(unrelatedSnap)).toBe(true);

    const expRefusedAfterReverify = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-refused2.patch"), "--state-dir", stateDir],
      env,
    );
    expect(expRefusedAfterReverify.code).toBe(2);
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    const verOkAgain = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      env,
    );
    expect(verOkAgain.code, verOkAgain.stderr).toBe(0);
    expect(JSON.parse(verOkAgain.stdout).verification.id).toBe("v-6");
    expect(JSON.parse(verOkAgain.stdout).assessment.reviewReadiness).toBe("ready_for_review");
  });
});
