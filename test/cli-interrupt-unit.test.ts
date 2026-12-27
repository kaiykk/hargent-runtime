import { inspectedFileCalls, suiteManifest } from "./cli-offline-fixture.js";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliRestrictedGateway } from "../packages/cli/src/restricted-gateway.js";
import { HargentTaskService } from "../packages/cli/src/task-service.js";
import {
  countTaskEvents,
  findNewOwnedVerificationStartedEvent,
  taskSnapshotRoot,
  waitForOwnedVerificationRunning,
} from "./verify-ownership.js";

const CLI_BIN = path.resolve(process.cwd(), "dist", "packages", "cli", "src", "bin.js");
const FAKE_IMAGE = "hargent-test-double-image:offline";

interface CliRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface SpawnedCliHandle {
  child: ReturnType<typeof spawn>;
  done: Promise<CliRunResult>;
}

function buildCleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HARGENT_API_KEY;
  delete env.DEEPSEEK_API_KEY;
  delete env.HARGENT_UPSTREAM_URL;
  delete env.HARGENT_ALLOW_LOCAL_UPSTREAM;
  delete env.HARGENT_DOCKER_IMAGE;
  delete env.HARGENT_STATE_DIR;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function spawnBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): SpawnedCliHandle {
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    env: buildCleanEnv(envOverrides),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const done = new Promise<CliRunResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  if (stdinText !== undefined) {
    child.stdin?.end(stdinText);
  } else {
    child.stdin?.end();
  }
  return { child, done };
}

function runBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): Promise<CliRunResult> {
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

/**
 * Creates a strictly non-executing fake `docker` CLI test double on PATH for Mac local
 * verification of gateway/Pi/signal/cleanup mechanics when Docker daemon is unavailable.
 * It NEVER executes target-repo commands or arbitrary shell strings on the host.
 */
function createFakeDockerDouble(baseDir: string): {
  binDir: string;
  stateDir: string;
  listLiveContainers: () => string[];
  listRemovedContainers: () => string[];
  seedExternalContainer: (name: string) => void;
  envWithFakeDocker: (extra?: Record<string, string | undefined>) => Record<string, string | undefined>;
} {
  const binDir = path.join(baseDir, "fake-docker-bin");
  const stateDir = path.join(baseDir, "fake-docker-state");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");

const stateDir = process.env.FAKE_DOCKER_STATE_DIR;
if (!stateDir) {
  process.stderr.write("FAKE_DOCKER_STATE_DIR missing\\n");
  process.exit(1);
}
fs.mkdirSync(stateDir, { recursive: true });

const args = process.argv.slice(2);
const cmd = args[0] || "";

function containerFile(id) {
  return path.join(stateDir, "container-" + id + ".json");
}

function resolveInside(root, containerWorkdir, reqPath) {
  const rel = reqPath.startsWith(containerWorkdir + "/")
    ? reqPath.slice(containerWorkdir.length + 1)
    : reqPath === containerWorkdir
      ? ""
      : null;
  if (rel === null) return null;
  const resolved = path.resolve(root, rel);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    return null;
  }
  return resolved;
}

if (cmd === "info") {
  process.stdout.write("26.1.0-fake-double\\n");
  process.exit(0);
}

if (cmd === "image" && args[1] === "inspect") {
  process.stdout.write("[]\\n");
  process.exit(0);
}

if (cmd === "create" || (cmd === "run" && args[1] === "-d")) {
  let name = "fake-container";
  let mountSpec = "";
  let workdir = "/workspace";
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--name" && args[i + 1]) name = args[++i];
    else if (args[i] === "-v" && args[i + 1]) mountSpec = args[++i];
    else if (args[i] === "-w" && args[i + 1]) workdir = args[++i];
  }
  const parts = mountSpec.split(":");
  const hostPath = parts[0] || "";
  const containerPath = parts[1] || workdir;
  fs.writeFileSync(
    containerFile(name),
    JSON.stringify({ id: name, name, hostPath, containerPath, createdAt: Date.now() }),
    "utf8",
  );
  process.stdout.write(name + "\\n");
  process.exit(0);
}

if (cmd === "start" || cmd === "kill") process.exit(0);
if (cmd === "inspect") {
  process.stdout.write("false");
  process.exit(0);
}
if (cmd === "rm") {
  const id = args[args.length - 1];
  if (id) {
    fs.appendFileSync(path.join(stateDir, "removed.log"), id + "\\n", "utf8");
    fs.rmSync(containerFile(id), { force: true });
  }
  process.exit(0);
}

if (cmd === "exec") {
  let idx = 1;
  let hasStdin = false;
  if (args[idx] === "-i") {
    hasStdin = true;
    idx++;
  }
  const id = args[idx++];
  const sub = args.slice(idx);
  const metaPath = containerFile(id);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;

  // Container init: mkdir -p /tmp/hargent-home && git config ...
  if (sub[0] === "bash" && sub[1] === "-c" && typeof sub[2] === "string" && sub[2].includes("git config --global --add safe.directory")) {
    process.exit(0);
  }

  // Read/write tool operations strictly confined to recorded workspacePath (never executes repo code)
  if (meta && sub[0] === "test" && sub[1] === "-r" && sub[2]) {
    const abs = resolveInside(meta.hostPath, meta.containerPath, sub[2]);
    process.exit(abs && fs.existsSync(abs) ? 0 : 1);
  }
  if (meta && sub[0] === "cat" && sub[1] === "--" && sub[2]) {
    const abs = resolveInside(meta.hostPath, meta.containerPath, sub[2]);
    if (!abs || !fs.existsSync(abs)) process.exit(1);
    process.stdout.write(fs.readFileSync(abs));
    process.exit(0);
  }
  if (meta && hasStdin && sub[0] === "bash" && sub[1] === "-c" && typeof sub[2] === "string") {
    const m = sub[3] === "write" ? [null, sub[4]] : null;
    if (m && m[1]) {
      const abs = resolveInside(meta.hostPath, meta.containerPath, m[1]);
      if (!abs) process.exit(1);
      const chunks = [];
      process.stdin.on("data", (d) => chunks.push(d));
      process.stdin.on("end", () => {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, Buffer.concat(chunks));
        process.exit(0);
      });
      return;
    }
  }

  // Verification container execution (never runs target-repo command; controlled only by FAKE_DOCKER_VERIFY_MODE)
  if (id && id.includes("-verify-")) {
    const mode = process.env.FAKE_DOCKER_VERIFY_MODE || "pass";
    const markerFile = process.env.FAKE_DOCKER_VERIFY_STARTED_FILE;
    const writeMarker = () => {
      if (!markerFile) return;
      const tmpMarker = markerFile + "." + process.pid + ".tmp";
      fs.writeFileSync(
        tmpMarker,
        JSON.stringify({
          containerId: id,
          execPid: process.pid,
          snapshotDir: meta ? meta.hostPath : "",
          snapshotParent: meta ? path.dirname(meta.hostPath) : "",
        }),
        "utf8",
      );
      fs.renameSync(tmpMarker, markerFile);
    };

    if (mode === "pass") {
      writeMarker();
      process.stdout.write("TAP version 13\\n# tests 2\\n# pass 2\\n# fail 0\\n");
      process.exit(0);
    }
    if (mode === "go_empty") {
      writeMarker();
      process.stdout.write("ok  example/cli  0.102s [no tests to run]\\n");
      process.exit(0);
    }
    if (mode === "go_mixed_pass") {
      writeMarker();
      process.stdout.write("?   example/util [no test files]\\nok  example/cli  0.102s [no tests to run]\\nok  example/core  0.015s\\nok  example/store  (cached)\\n");
      process.exit(0);
    }
    if (mode === "tap_cancel") {
      writeMarker();
      process.stdout.write("TAP version 13\\n# tests 3\\n# pass 1\\n# fail 0\\n# cancelled 2\\n");
      process.exit(0);
    }
    if (mode === "tap_unbalanced") {
      writeMarker();
      process.stdout.write("TAP version 13\\n# tests 3\\n# pass 1\\n# fail 0\\n");
      process.exit(0);
    }
    if (mode === "node20_tap_1pass") {
      writeMarker();
      process.stdout.write("TAP version 13\\n# Subtest: sample\\nok 1 - sample\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 42.1\\n");
      process.exit(0);
    }
    if (mode === "node24_spec_1pass") {
      writeMarker();
      process.stdout.write("✔ sample (0.46ms)\\nℹ tests 1\\nℹ suites 0\\nℹ pass 1\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 42.1\\n");
      process.exit(0);
    }
    if (mode === "node24_spec_all_skipped") {
      writeMarker();
      process.stdout.write("﹣ sk1 (0.48ms) # SKIP\\nℹ tests 1\\nℹ suites 0\\nℹ pass 0\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 1\\nℹ todo 0\\nℹ duration_ms 42.1\\n");
      process.exit(0);
    }
    if (mode === "fragment_hash_pass") {
      writeMarker();
      process.stdout.write("# pass 1\\n");
      process.exit(0);
    }
    if (mode === "fragment_info_pass") {
      writeMarker();
      process.stdout.write("ℹ pass 1\\n");
      process.exit(0);
    }
    if (mode === "hold_and_pass_spec") {
      const releaseFile = process.env.FAKE_DOCKER_RELEASE_FILE;
      writeMarker();
      const poll = setInterval(() => {
        if (releaseFile && fs.existsSync(releaseFile)) {
          clearInterval(poll);
          const snapCalc = meta ? path.join(meta.hostPath, "src", "calc.mjs") : "";
          const snapContent = snapCalc && fs.existsSync(snapCalc) ? fs.readFileSync(snapCalc, "utf8") : "";
          if (snapContent.includes("mutated during verify")) {
            process.stdout.write("✖ mutated snapshot\\nℹ tests 1\\nℹ suites 0\\nℹ pass 0\\nℹ fail 1\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 10.0\\n");
            process.exit(1);
          }
          process.stdout.write("✔ add works (0.46ms)\\nℹ tests 1\\nℹ suites 0\\nℹ pass 1\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 42.1\\n");
          process.exit(0);
        }
      }, 25);
      return;
    }
    if (mode === "fail") {
      writeMarker();
      process.stdout.write("Tests  1 failed | 1 passed (2)\\n");
      process.exit(1);
    }
    if (mode === "sleep" || mode === "pass_then_sleep") {
      if (mode === "pass_then_sleep") {
        process.stdout.write("Tests  2 passed (2)\\n");
      }
      writeMarker();
      // Stay alive until terminated by signal or timeout
      setInterval(() => {}, 1000);
      return;
    }
  }

  process.exit(0);
}

process.exit(0);
`;

  const dockerBin = path.join(binDir, "docker");
  fs.writeFileSync(dockerBin, script, { mode: 0o755 });

  return {
    binDir,
    stateDir,
    listLiveContainers: () =>
      fs
        .readdirSync(stateDir)
        .filter((f) => f.startsWith("container-") && f.endsWith(".json"))
        .map((f) => f.slice("container-".length, -".json".length))
        .sort(),
    listRemovedContainers: () => {
      const p = path.join(stateDir, "removed.log");
      if (!fs.existsSync(p)) return [];
      return fs
        .readFileSync(p, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    },
    seedExternalContainer: (name: string) => {
      fs.writeFileSync(
        path.join(stateDir, `container-${name}.json`),
        JSON.stringify({ id: name, name, hostPath: "", containerPath: "/workspace" }),
        "utf8",
      );
    },
    envWithFakeDocker: (extra: Record<string, string | undefined> = {}) => ({
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      FAKE_DOCKER_STATE_DIR: stateDir,
      ...extra,
    }),
  };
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
  requestCount: number;
  close: () => Promise<void>;
}> {
  let idx = 0;
  const server = http.createServer(async (req, res) => {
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
    get requestCount() {
      return idx;
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function allocateClosedLoopbackUrl(): Promise<string> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind ephemeral server");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (raw) {
        try {
          return JSON.parse(raw) as T;
        } catch {
          // Wait for complete write
        }
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("B1 & B2 local unit/loopback/test-double regression (no Docker daemon required)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("B1-gateway: propagates real transport error via res.destroy(err) on mid-stream upstream break instead of clean EOF with trailing JSON", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "cmpl-break",
          choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "stop" }],
        })}\n\n`,
      );
      setTimeout(() => {
        res.socket?.destroy();
      }, 25);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind upstream");

    const gw = new CliRestrictedGateway({
      upstream: {
        apiKey: "dummy-gw-key",
        upstreamOpenAIBaseUrl: `http://127.0.0.1:${addr.port}`,
        upstreamAnthropicBaseUrl: `http://127.0.0.1:${addr.port}/anthropic`,
        model: "deepseek-flash",
        requiredEffort: "max",
        upstreamMode: "local_test_gateway",
      },
    });
    await gw.start();
    cleanups.push(() => gw.stop());

    let clientThrew = false;
    let bodyText = "";
    try {
      const resp = await fetch(`${gw.getOpenAIBaseUrl()}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gw.getBridgeToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-flash",
          stream: true,
          thinking: { type: "enabled" },
          reasoning_effort: "max",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(resp.status).toBe(200);
      bodyText = await resp.text();
    } catch {
      clientThrew = true;
    }

    expect(clientThrew).toBe(true);
    expect(bodyText).not.toContain('"UPSTREAM_ERROR"');
    expect(gw.getLastUpstreamFailure()?.category).toBe("upstream_stream_error");
  });

  it("B1-cli: distinguishes closed port, HTTP 500, mid-stream SSE break (with/without finish_reason & after tool round), clean EOF without finish_reason, and transient retry recovery", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-b1-unit-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const baseEnv = fakeDocker.envWithFakeDocker({ HARGENT_API_KEY: "dummy-b1-key" });

    // 1. Closed local port -> upstream_unreachable, exit 1, failed, not ready
    const closedUrl = await allocateClosedLoopbackUrl();
    const rClosed = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check closed port",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        closedUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-closed"),
        "--json",
      ],
      baseEnv,
    );
    expect(rClosed.code).toBe(1);
    const jClosed = JSON.parse(rClosed.stdout);
    expect(jClosed.task.status).toBe("failed");
    expect(jClosed.task.turns[0].stopReason).toBe("error");
    expect(jClosed.task.turns[0].errorCategory).toBe("upstream_unreachable");
    expect(jClosed.assessment.reviewReadiness).toBe("failed");

    // 2. HTTP 500 -> upstream_server, exit 1, failed, not ready
    const srv500 = await startCustomServer((_idx, _req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fatal upstream 500" } }));
    });
    cleanups.push(srv500.close);
    const r500 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check HTTP 500",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv500.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-500"),
        "--json",
      ],
      baseEnv,
    );
    expect(r500.code).toBe(1);
    const j500 = JSON.parse(r500.stdout);
    expect(j500.task.status).toBe("failed");
    expect(j500.task.turns[0].stopReason).toBe("error");
    expect(j500.task.turns[0].errorCategory).toBe("upstream_server");
    expect(j500.assessment.reviewReadiness).toBe("failed");

    // 3. HTTP 200 + valid SSE content chunk + finish_reason="stop" chunk followed by abnormal socket destroy before [DONE]/EOF
    // (Old gateway turned this into clean EOF -> Pi emitted stopReason="stop", driver falsely reported completed / exit 0!)
    const srvBreakWithFinish = await startCustomServer((_idx, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "brk-fin",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "think", content: "partial" }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => {
        if (res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({
            id: "brk-fin",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        setTimeout(() => res.destroy(), 60);
      }, 60);
    });
    cleanups.push(srvBreakWithFinish.close);
    const rBrkFin = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check mid-stream break after finish_reason chunk",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvBreakWithFinish.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-brk-fin"),
        "--json",
      ],
      baseEnv,
    );
    expect(rBrkFin.code).toBe(1);
    const jBrkFin = JSON.parse(rBrkFin.stdout);
    expect(jBrkFin.task.status).toBe("failed");
    expect(jBrkFin.task.turns[0].stopReason).toBe("error");
    expect(jBrkFin.task.turns[0].errorCategory).toBe("upstream_stream_error");
    expect(jBrkFin.assessment.reviewReadiness).toBe("failed");
    expect(srvBreakWithFinish.requestCount).toBeGreaterThanOrEqual(2); // Pi retried before failing

    // 3b. Positive control: identical 2-frame SSE sequence followed by clean `data: [DONE]\n\n` MUST succeed (exit 0, completed)
    const srvNormalFinish = await startCustomServer((_idx, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "ok-fin",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "think", content: "complete" }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => {
        if (res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({
            id: "ok-fin",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        setTimeout(() => res.end("data: [DONE]\n\n"), 60);
      }, 60);
    });
    cleanups.push(srvNormalFinish.close);
    const rNormalFin = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check normal finish control",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvNormalFinish.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-ok-fin"),
        "--json",
      ],
      baseEnv,
    );
    expect(rNormalFin.code, rNormalFin.stderr).toBe(0);
    const jNormalFin = JSON.parse(rNormalFin.stdout);
    expect(jNormalFin.task.status).toBe("awaiting_input");
    expect(jNormalFin.task.turns[0].stopReason).toBe("completed");
    expect(srvNormalFinish.requestCount).toBe(1);

    // 4. Verified Turn 1 -> Turn 2 does a tool call, then Round 2 breaks mid-stream -> MUST NOT be masked by tool round or Turn 1 pass; export-patch refused!
    const srvAfterTool = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "t1_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport const v = 1;\n",
        });
      } else if (idx === 1) {
        writeSseText(res, "t1_done", "Turn 1 complete.");
      } else if (idx === 2) {
        // Turn 2 round 1: valid tool call (sets lastAssistantStopReason = toolUse)
        writeSseTool(res, "t2_r", "read", { path: "src/calc.mjs" });
      } else {
        // Turn 2 round 2 (and retries): HTTP 200 + partial SSE + socket destroy
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `t2_brk_${idx}`,
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "half", content: "cut off" }, finish_reason: null }],
          })}\n\n`,
        );
        setTimeout(() => res.socket?.destroy(), 20);
      }
    });
    cleanups.push(srvAfterTool.close);
    const stAfterTool = path.join(tmp, "st-after-tool");
    const t1Ok = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add v constant",
        "--manifest", suiteManifest(tmp, "node --test test/calc.test.mjs"),
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvAfterTool.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stAfterTool,
        "--json",
      ],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(t1Ok.code, t1Ok.stderr).toBe(0);
    const t1Json = JSON.parse(t1Ok.stdout);
    const taskId = t1Json.task.taskId as string;
    expect(t1Json.assessment.reviewReadiness).toBe("ready_for_review");

    // Resume with NO new message on already-verified task -> tool round then mid-stream break -> MUST fail and block export-patch!
    const t2ResumeBreak = await runBuiltCli(
      [
        "resume",
        taskId,
        "--upstream-url",
        srvAfterTool.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stAfterTool,
        "--json",
      ],
      baseEnv,
    );
    expect(t2ResumeBreak.code).toBe(1);
    const jT2Brk = JSON.parse(t2ResumeBreak.stdout);
    expect(jT2Brk.task.status).toBe("failed");
    expect(jT2Brk.task.turns[1].stopReason).toBe("error");
    expect(jT2Brk.task.turns[1].errorCategory).toBe("upstream_stream_error");
    expect(jT2Brk.assessment.reviewReadiness).toBe("failed");
    const expBlocked1 = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "blocked-brk.patch"), "--state-dir", stAfterTool],
      baseEnv,
    );
    expect(expBlocked1.code).toBe(2);

    // 5. Clean EOF without finish_reason and without [DONE] on no-message resume of verified task -> MUST fail & block export-patch!
    const srvSilentEof = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "eof_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport const eofTest = true;\n",
        });
      } else if (idx === 1) {
        writeSseText(res, "eof_t1_done", "Turn 1 done.");
      } else {
        // HTTP 200 + partial SSE without finish_reason and without [DONE], closed cleanly (normal EOF)
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `eof_${idx}`,
            choices: [{ index: 0, delta: { role: "assistant", content: "truncated cleanly" }, finish_reason: null }],
          })}\n\n`,
        );
        res.end();
      }
    });
    cleanups.push(srvSilentEof.close);
    const stEof = path.join(tmp, "st-eof");
    const eofT1 = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add eofTest flag",
        "--manifest", suiteManifest(tmp, "node --test test/calc.test.mjs"),
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvSilentEof.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stEof,
        "--json",
      ],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(eofT1.code).toBe(0);
    const eofTaskId = JSON.parse(eofT1.stdout).task.taskId as string;
    expect(JSON.parse(eofT1.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    const eofResume = await runBuiltCli(
      [
        "resume",
        eofTaskId,
        "--upstream-url",
        srvSilentEof.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stEof,
        "--json",
      ],
      baseEnv,
    );
    expect(eofResume.code).toBe(1);
    const jEof = JSON.parse(eofResume.stdout);
    expect(jEof.task.status).toBe("failed");
    expect(jEof.task.turns[1].stopReason).toBe("error");
    expect(jEof.assessment.reviewReadiness).toBe("failed");
    const expBlockedEof = await runBuiltCli(
      ["export-patch", eofTaskId, "--out", path.join(tmp, "blocked-eof.patch"), "--state-dir", stEof],
      baseEnv,
    );
    expect(expBlockedEof.code).toBe(2);

    // 6. Transient mid-stream break followed by complete HTTP 200 retry recovery -> exit 0, completed!
    const srvTransientBreak = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "tr_brk_0",
            choices: [{ index: 0, delta: { role: "assistant", content: "partial before drop" }, finish_reason: "stop" }],
          })}\n\n`,
        );
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      writeSseText(res, "tr_ok_1", "Recovered completely after transient mid-stream break.");
    });
    cleanups.push(srvTransientBreak.close);
    const rRecoverBreak = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Recover after transient stream drop",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvTransientBreak.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        path.join(tmp, "st-rec-brk"),
        "--json",
      ],
      baseEnv,
    );
    expect(rRecoverBreak.code, rRecoverBreak.stderr).toBe(0);
    const jRecBrk = JSON.parse(rRecoverBreak.stdout);
    expect(jRecBrk.task.status).toBe("awaiting_input");
    expect(jRecBrk.task.turns[0].stopReason).toBe("completed");
    expect(srvTransientBreak.requestCount).toBe(2);

    // 7. Local cap (--max-requests 1) still exits 3 (paused_request_limit) distinct from upstream failures (exit 1)
    const srvCap = await startCustomServer((idx, _req, res) => {
      if (idx === 0) writeSseTool(res, "cap_0", "read", { path: "src/calc.mjs" });
      else writeSseText(res, "cap_1", "never reached");
    });
    cleanups.push(srvCap.close);
    const rCap = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Check local cap preservation",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvCap.baseUrl,
        "--allow-local-upstream",
        "--max-requests",
        "1",
        "--state-dir",
        path.join(tmp, "st-cap"),
        "--json",
      ],
      baseEnv,
    );
    expect(rCap.code).toBe(3);
    expect(JSON.parse(rCap.stdout).task.turns[0].stopReason).toBe("paused_request_limit");
    expect(JSON.parse(rCap.stdout).task.turns[0].errorCategory).toBe("local_request_limit");
  });

  it("B2-cli (test-double): cleanly interrupts standalone verify and --verify on SIGINT (incl. PTY Ctrl+C) and SIGTERM, reclaims exact container/snapshot/child, preserves sibling resources and completed turn, and restores signal listeners", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-b2-unit-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const stateDir = path.join(tmp, "state");

    // Seed an unrelated container and an unrelated sibling snapshot directory in os.tmpdir()
    // to prove cleanup NEVER batch-deletes by prefix.
    const unrelatedContainer = "hargent-cli-othertask-verify-deadbeef";
    fakeDocker.seedExternalContainer(unrelatedContainer);
    const unrelatedSnapshot = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-verify-snap-"));
    cleanups.push(() => fs.rmSync(unrelatedSnapshot, { recursive: true, force: true }));

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx % 2 === 0) {
        writeSseTool(res, `b2_w_${idx}`, "write", {
          path: "src/calc.mjs",
          content: `export function add(a, b) {\n  return a + b;\n}\nexport const rev = ${idx};\n`,
        });
      } else {
        writeSseText(res, `b2_ok_${idx}`, `Completed dev turn ${idx}.`);
      }
    });
    cleanups.push(srv.close);

    const baseEnv = fakeDocker.envWithFakeDocker({ HARGENT_API_KEY: "dummy-b2-key" });

    // PR 1 pauses the task on verification signals. The completed turn remains intact.
    // A. `start --verify` interrupted during the `--verify` phase via SIGTERM
    // Use pass_then_sleep so even if partial output printed "Tests 2 passed (2)", interrupt MUST NOT count as passed!
    const markerStartSigterm = path.join(tmp, "marker-start-sigterm.json");
    const startHandle = spawnBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Implement rev constant and verify",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stateDir,
        "--json",
      ],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "pass_then_sleep",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerStartSigterm,
      },
    );

    const startedA = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotDir: string;
      snapshotParent: string;
    }>(markerStartSigterm);
    cleanups.push(() => {
      try {
        process.kill(startedA.execPid, "SIGKILL");
      } catch {
        // already dead
      }
      if (startedA.snapshotParent) fs.rmSync(startedA.snapshotParent, { recursive: true, force: true });
    });

    // Confirm verification resources are genuinely live BEFORE sending SIGTERM
    expect(fakeDocker.listLiveContainers()).toContain(startedA.containerId);
    expect(fs.existsSync(startedA.snapshotParent)).toBe(true);
    expect(isPidAlive(startedA.execPid)).toBe(true);

    startHandle.child.kill("SIGTERM");
    const resStartSigterm = await startHandle.done;

    // Must exit cleanly with code 143 and signal null (not killed abruptly by default SIGTERM)
    expect(resStartSigterm.signal).toBeNull();
    expect(resStartSigterm.code).toBe(143);
    const jStartSigterm = JSON.parse(resStartSigterm.stdout);
    const taskId = jStartSigterm.task.taskId as string;
    const wsPath = jStartSigterm.task.workspacePath as string;

    // Completed dev turn MUST be preserved; unfinished verification MUST be interrupted & NOT ready
    expect(jStartSigterm.task.status).toBe("awaiting_recovery_decision");
    expect(jStartSigterm.task.activePid).toBeUndefined();
    expect(jStartSigterm.task.turns.length).toBe(1);
    expect(jStartSigterm.task.turns[0].stopReason).toBe("completed");
    expect(jStartSigterm.verification.outcome).toBe("interrupted");
    expect(jStartSigterm.verification.interrupted).toBe(true);
    expect(jStartSigterm.verification.interruptedSignal).toBe("SIGTERM");
    expect(jStartSigterm.assessment.executionState).toBe("awaiting_recovery_decision");
    expect(jStartSigterm.assessment.verificationState).toBe("interrupted");
    expect(jStartSigterm.assessment.verifiedByTests).toBe(false);
    expect(jStartSigterm.assessment.reviewReadiness).toBe("awaiting_recovery_decision");

    // Exact resources reclaimed; unrelated sibling resources untouched!
    expect(fakeDocker.listLiveContainers()).not.toContain(startedA.containerId);
    expect(fakeDocker.listRemovedContainers()).toContain(startedA.containerId);
    expect(fs.existsSync(startedA.snapshotParent)).toBe(false);
    expect(isPidAlive(startedA.execPid)).toBe(false);
    expect(fakeDocker.listLiveContainers()).toContain(unrelatedContainer);
    expect(fs.existsSync(unrelatedSnapshot)).toBe(true);

    // Normal export-patch refused (exit 2)
    const expAfterInterrupt = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-int.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expAfterInterrupt.code).toBe(2);

    // B. Standalone `verify` interrupted via real controlling PTY Ctrl+C (SIGINT -> exit 130, signal null)
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");
    const wsBeforePty = fs.readFileSync(path.join(wsPath, "src", "calc.mjs"), "utf8");
    const repoBeforePty = fs.readFileSync(path.join(repo, "src", "calc.mjs"), "utf8");
    const markerVerifyPty = path.join(tmp, "marker-verify-pty.json");

    const pyScript = `
import os, pty, select, time
cmd = [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI_BIN)}, "verify", ${JSON.stringify(taskId)}, "--cmd", "node --test test/calc.test.mjs", "--state-dir", ${JSON.stringify(stateDir)}, "--json"]
pid, master = pty.fork()
if pid == 0:
    os.environ["PATH"] = ${JSON.stringify(baseEnv.PATH ?? "")}
    os.environ["FAKE_DOCKER_STATE_DIR"] = ${JSON.stringify(fakeDocker.stateDir)}
    os.environ["FAKE_DOCKER_VERIFY_MODE"] = "sleep"
    os.environ["FAKE_DOCKER_VERIFY_STARTED_FILE"] = ${JSON.stringify(markerVerifyPty)}
    os.execv(cmd[0], cmd)
deadline = time.time() + 15
while time.time() < deadline:
    if os.path.isfile(${JSON.stringify(markerVerifyPty)}) and os.path.getsize(${JSON.stringify(markerVerifyPty)}) > 0:
        break
    time.sleep(0.025)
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
    const ptyRun = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("python3", ["-c", pyScript], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    expect(ptyRun.code, ptyRun.stderr).toBe(0);
    expect(ptyRun.stdout).toContain("PTY_RC=130");

    const startedB = JSON.parse(fs.readFileSync(markerVerifyPty, "utf8")) as {
      containerId: string;
      execPid: number;
      snapshotParent: string;
    };
    expect(fakeDocker.listLiveContainers()).not.toContain(startedB.containerId);
    expect(fakeDocker.listRemovedContainers()).toContain(startedB.containerId);
    expect(fs.existsSync(startedB.snapshotParent)).toBe(false);
    expect(isPidAlive(startedB.execPid)).toBe(false);

    const statusAfterPty = await runBuiltCli(["status", taskId, "--state-dir", stateDir, "--json"], baseEnv);
    expect(statusAfterPty.code).toBe(0);
    const jAfterPty = JSON.parse(statusAfterPty.stdout);
    expect(jAfterPty.task.status).toBe("awaiting_recovery_decision");
    expect(jAfterPty.assessment.latestVerification.outcome).toBe("interrupted");
    expect(jAfterPty.assessment.latestVerification.interruptedSignal).toBe("SIGINT");
    expect(jAfterPty.assessment.verificationState).toBe("interrupted");
    expect(jAfterPty.assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    // Source repo and controlled workspace remain completely clean
    expect(fs.readFileSync(path.join(wsPath, "src", "calc.mjs"), "utf8")).toBe(wsBeforePty);
    expect(fs.readFileSync(path.join(repo, "src", "calc.mjs"), "utf8")).toBe(repoBeforePty);

    // C. `continue --verify` interrupted via SIGINT -> exit 130, signal null, cleans up, can still re-verify cleanly
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");
    const markerContSigint = path.join(tmp, "marker-continue-sigint.json");
    const contHandle = spawnBuiltCli(
      [
        "continue",
        taskId,
        "--message",
        "Bump rev in Turn 2",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stateDir,
        "--json",
      ],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "sleep",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerContSigint,
      },
    );
    const startedC = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotParent: string;
    }>(markerContSigint);
    cleanups.push(() => {
      try {
        process.kill(startedC.execPid, "SIGKILL");
      } catch {
        // already dead
      }
      if (startedC.snapshotParent) fs.rmSync(startedC.snapshotParent, { recursive: true, force: true });
    });
    contHandle.child.kill("SIGINT");
    const resCont = await contHandle.done;
    expect(resCont.signal).toBeNull();
    expect(resCont.code).toBe(130);
    const jCont = JSON.parse(resCont.stdout);
    expect(jCont.task.turns.length).toBe(2);
    expect(jCont.task.turns[1].stopReason).toBe("completed");
    expect(jCont.verification.outcome).toBe("interrupted");
    expect(jCont.verification.interruptedSignal).toBe("SIGINT");
    expect(fakeDocker.listLiveContainers()).not.toContain(startedC.containerId);
    expect(fs.existsSync(startedC.snapshotParent)).toBe(false);
    expect(isPidAlive(startedC.execPid)).toBe(false);

    // D. Standalone `verify` interrupted via SIGTERM -> exit 143, signal null, cleans up
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");
    const markerVerifySigterm = path.join(tmp, "marker-verify-sigterm.json");
    const verTermHandle = spawnBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "sleep",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerVerifySigterm,
      },
    );
    const startedD = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotParent: string;
    }>(markerVerifySigterm);
    cleanups.push(() => {
      try {
        process.kill(startedD.execPid, "SIGKILL");
      } catch {
        // already dead
      }
      if (startedD.snapshotParent) fs.rmSync(startedD.snapshotParent, { recursive: true, force: true });
    });
    verTermHandle.child.kill("SIGTERM");
    const resVerTerm = await verTermHandle.done;
    expect(resVerTerm.signal).toBeNull();
    expect(resVerTerm.code).toBe(143);
    expect(JSON.parse(resVerTerm.stdout).verification.interruptedSignal).toBe("SIGTERM");
    expect(fakeDocker.listLiveContainers()).not.toContain(startedD.containerId);
    expect(fs.existsSync(startedD.snapshotParent)).toBe(false);
    expect(isPidAlive(startedD.execPid)).toBe(false);

    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");
    // E. Task can still run normal fail, timeout, and pass verifications cleanly and recover readiness!
    const verFail = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "fail" },
    );
    expect(verFail.code).toBe(1);
    expect(JSON.parse(verFail.stdout).verification.outcome).toBe("failed");

    const verTimeout = await runBuiltCli(
      [
        "verify",
        taskId,
        "--cmd",
        "node --test test/calc.test.mjs",
        "--timeout-sec",
        "1",
        "--state-dir",
        stateDir,
        "--json",
      ],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "sleep" },
    );
    expect(verTimeout.code).toBe(1);
    expect(JSON.parse(verTimeout.stdout).verification.outcome).toBe("timeout");
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    const reviewer = new HargentTaskService(stateDir);
    reviewer.signoff(taskId, "R1");
    reviewer.signoff(taskId, "R2");
    const verPass = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verPass.code).toBe(0);
    expect(JSON.parse(verPass.stdout).assessment.reviewReadiness).toBe("ready_for_review");

    // E2. Interrupting a re-verification on an ALREADY ready_for_review task MUST override prior passed proof,
    //     block normal export-patch (exit 2), and restore ready_for_review once re-verified!
    const expReadyBeforeReverify = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-ready-before.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expReadyBeforeReverify.code).toBe(0);

    const markerReverifyInt = path.join(tmp, "marker-reverify-sigint.json");
    const reverifyHandle = spawnBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "sleep",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerReverifyInt,
      },
    );
    const startedE2 = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotParent: string;
    }>(markerReverifyInt);
    cleanups.push(() => {
      try {
        process.kill(startedE2.execPid, "SIGKILL");
      } catch {
        // already dead
      }
      if (startedE2.snapshotParent) fs.rmSync(startedE2.snapshotParent, { recursive: true, force: true });
    });
    reverifyHandle.child.kill("SIGINT");
    const resReverifyInt = await reverifyHandle.done;
    expect(resReverifyInt.signal).toBeNull();
    expect(resReverifyInt.code).toBe(130);
    const jReverifyInt = JSON.parse(resReverifyInt.stdout);
    expect(jReverifyInt.verification.outcome).toBe("interrupted");
    expect(jReverifyInt.verification.interruptedSignal).toBe("SIGINT");
    expect(jReverifyInt.assessment.verificationState).toBe("interrupted");
    expect(jReverifyInt.assessment.verifiedByTests).toBe(false);
    expect(jReverifyInt.assessment.reviewReadiness).toBe("awaiting_recovery_decision");
    expect(fakeDocker.listLiveContainers()).not.toContain(startedE2.containerId);
    expect(fs.existsSync(startedE2.snapshotParent)).toBe(false);
    expect(isPidAlive(startedE2.execPid)).toBe(false);

    // Normal export-patch MUST now be refused (exit 2), NOT pass through via earlier passed record!
    const expBlockedAfterReverify = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-blocked-after.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expBlockedAfterReverify.code).toBe(2);
    expect(new HargentTaskService(stateDir).recoverTask(taskId, "accept_current").task.status).toBe("paused");

    // Re-verifying cleanly restores ready_for_review and allows export-patch again!
    const verRecoverPass = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verRecoverPass.code).toBe(0);
    expect(JSON.parse(verRecoverPass.stdout).assessment.reviewReadiness).toBe("ready_for_review");
    const expRecovered = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "b2-recovered.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expRecovered.code).toBe(0);

    // Sibling unrelated container and snapshot STILL untouched after all verify runs!
    expect(fakeDocker.listLiveContainers()).toEqual([unrelatedContainer]);
    expect(fs.existsSync(unrelatedSnapshot)).toBe(true);

    // F. In-process verifyTask restores process SIGINT/SIGTERM listeners on pass, fail, and interrupt
    const prevPath = process.env.PATH;
    const prevFakeState = process.env.FAKE_DOCKER_STATE_DIR;
    const prevFakeMode = process.env.FAKE_DOCKER_VERIFY_MODE;
    const prevFakeMarker = process.env.FAKE_DOCKER_VERIFY_STARTED_FILE;
    process.env.PATH = `${fakeDocker.binDir}${path.delimiter}${prevPath ?? ""}`;
    process.env.FAKE_DOCKER_STATE_DIR = fakeDocker.stateDir;
    cleanups.push(() => {
      process.env.PATH = prevPath;
      if (prevFakeState === undefined) delete process.env.FAKE_DOCKER_STATE_DIR;
      else process.env.FAKE_DOCKER_STATE_DIR = prevFakeState;
      if (prevFakeMode === undefined) delete process.env.FAKE_DOCKER_VERIFY_MODE;
      else process.env.FAKE_DOCKER_VERIFY_MODE = prevFakeMode;
      if (prevFakeMarker === undefined) delete process.env.FAKE_DOCKER_VERIFY_STARTED_FILE;
      else process.env.FAKE_DOCKER_VERIFY_STARTED_FILE = prevFakeMarker;
    });

    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const service = new HargentTaskService(stateDir);

    process.env.FAKE_DOCKER_VERIFY_MODE = "pass";
    delete process.env.FAKE_DOCKER_VERIFY_STARTED_FILE;
    await service.verifyTask({ taskId, command: "node --test test/calc.test.mjs" });
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);

    const markerInProc = path.join(tmp, "marker-inproc.json");
    process.env.FAKE_DOCKER_VERIFY_MODE = "sleep";
    process.env.FAKE_DOCKER_VERIFY_STARTED_FILE = markerInProc;
    const inProcPromise = service.verifyTask({ taskId, command: "node --test test/calc.test.mjs" });
    await waitForFileJson(markerInProc);
    process.emit("SIGINT", "SIGINT");
    const inProcRes = await inProcPromise;
    expect(inProcRes.verification?.outcome).toBe("interrupted");
    expect(inProcRes.verification?.interruptedSignal).toBe("SIGINT");
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  });

  it("Blocker-1 (mutex & unique verification IDs): enforces per-task write lock across verify/continue/review/resume, prevents duplicate v-2 and activePid overwrite, handles near-simultaneous races, allows parallel different tasks, and reclaims crashed dead-PID locks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-mutex-unit-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const stateDir = path.join(tmp, "state");
    const testTmpDir = path.join(tmp, "isolated-tmp");
    fs.mkdirSync(testTmpDir, { recursive: true });

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx % 2 === 0) {
        writeSseTool(res, `mx_w_${idx}`, "write", {
          path: "src/calc.mjs",
          content: `export function add(a, b) {\n  return a + b;\n}\nexport const mx = ${idx};\n`,
        });
      } else {
        writeSseText(res, `mx_ok_${idx}`, `Turn ${idx} complete.`);
      }
    });
    cleanups.push(srv.close);

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "dummy-mutex-key",
      TMPDIR: testTmpDir,
    });

    // 1. Start Task A and pass v-1 -> ready_for_review
    const tAStart = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Task A initial",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--verify",
        "node --test test/calc.test.mjs",
        "--state-dir",
        stateDir,
        "--json",
      ],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(tAStart.code, tAStart.stderr).toBe(0);
    const taskAId = JSON.parse(tAStart.stdout).task.taskId as string;
    expect(JSON.parse(tAStart.stdout).task.verifications.map((v: { id: string; outcome: string }) => [v.id, v.outcome])).toEqual([
      ["v-1", "passed"],
    ]);

    // 2. Start Task B (different taskId) so we can verify cross-task parallelism
    const tBStart = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Task B parallel",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      baseEnv,
    );
    expect(tBStart.code, tBStart.stderr).toBe(0);
    const taskBId = JSON.parse(tBStart.stdout).task.taskId as string;

    // 3. Process 1 enters a long verify on Task A
    const markerP1 = path.join(tmp, "marker-p1.json");
    const p1Handle = spawnBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "sleep",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerP1,
      },
    );
    const startedP1 = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotParent: string;
    }>(markerP1);
    cleanups.push(() => {
      try {
        process.kill(startedP1.execPid, "SIGKILL");
      } catch {
        // already exited
      }
      if (startedP1.snapshotParent) fs.rmSync(startedP1.snapshotParent, { recursive: true, force: true });
    });

    const taskFileA = path.join(stateDir, "tasks", taskAId, "task.json");
    const taskBeforeRace = JSON.parse(fs.readFileSync(taskFileA, "utf8"));
    const p1Pid = p1Handle.child.pid!;
    expect(taskBeforeRace.activePid).toBe(p1Pid);
    const reqCountBefore = taskBeforeRace.requirements.length;
    const reqSentBefore = srv.requestCount;

    // 4a. Competing `verify` on SAME taskAId MUST fail with TASK_BUSY (exit 2) and NOT clobber activePid or add a verification!
    const p2Verify = await runBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(p2Verify.code).toBe(2);
    expect(p2Verify.stderr).toContain("TASK_BUSY");

    // 4b. Competing `continue` on SAME taskAId MUST fail with TASK_BUSY (exit 2) and NOT add requirements, overwrite activePid, or call upstream!
    const p2Continue = await runBuiltCli(
      [
        "continue",
        taskAId,
        "--message",
        "Must NOT be added while verify holds lock",
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      baseEnv,
    );
    expect(p2Continue.code).toBe(2);
    expect(p2Continue.stderr).toContain("TASK_BUSY");
    expect(srv.requestCount).toBe(reqSentBefore);

    const taskDuringP1 = JSON.parse(fs.readFileSync(taskFileA, "utf8"));
    expect(taskDuringP1.activePid).toBe(p1Pid);
    expect(taskDuringP1.requirements.length).toBe(reqCountBefore);
    expect(taskDuringP1.verifications.length).toBe(1);

    // 4c. Read-only `status`/`diff` on Task A AND parallel `verify` on DIFFERENT Task B still succeed!
    const stA = await runBuiltCli(["status", taskAId, "--state-dir", stateDir, "--json"], baseEnv);
    expect(stA.code).toBe(0);
    const diffA = await runBuiltCli(["diff", taskAId, "--state-dir", stateDir, "--json"], baseEnv);
    expect(diffA.code).toBe(0);
    const verB = await runBuiltCli(
      ["verify", taskBId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verB.code, verB.stderr).toBe(0);

    // 5. Send SIGINT to Process 1 -> exits 130, ONLY ONE unique v-2 (interrupted), activePid cleared, export-patch refused, re-verify passes as v-3!
    p1Handle.child.kill("SIGINT");
    const rP1 = await p1Handle.done;
    expect(rP1.signal).toBeNull();
    expect(rP1.code).toBe(130);
    const jP1 = JSON.parse(rP1.stdout);
    expect(jP1.task.activePid).toBeUndefined();
    expect(jP1.task.verifications.map((v: { id: string; outcome: string }) => [v.id, v.outcome])).toEqual([
      ["v-1", "passed"],
      ["v-2", "interrupted"],
    ]);

    const expRefused = await runBuiltCli(
      ["export-patch", taskAId, "--out", path.join(tmp, "mx-refused.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expRefused.code).toBe(2);

    expect(new HargentTaskService(stateDir).recoverTask(taskAId, "accept_current").task.status).toBe("paused");
    new HargentTaskService(stateDir).signoff(taskAId, "R1");
    const verAfterInt = await runBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verAfterInt.code, verAfterInt.stderr).toBe(0);
    const jAfterInt = JSON.parse(verAfterInt.stdout);
    expect(jAfterInt.assessment.reviewReadiness).toBe("ready_for_review");
    expect(jAfterInt.task.verifications.map((v: { id: string; outcome: string }) => [v.id, v.outcome])).toEqual([
      ["v-1", "passed"],
      ["v-2", "interrupted"],
      ["v-3", "passed"],
    ]);

    // 6. Near-simultaneous concurrent verify launch: exactly ONE winner enters verify, loser gets TASK_BUSY (exit 2), NO duplicate v-N!
    const markerRace = path.join(tmp, "marker-race.json");
    const r1 = spawnBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "sleep", FAKE_DOCKER_VERIFY_STARTED_FILE: markerRace },
    );
    const r2 = spawnBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "sleep", FAKE_DOCKER_VERIFY_STARTED_FILE: markerRace },
    );

    const raceStarted = await waitForFileJson<{
      containerId: string;
      execPid: number;
      snapshotParent: string;
    }>(markerRace);
    cleanups.push(() => {
      try {
        process.kill(raceStarted.execPid, "SIGKILL");
      } catch {
        // already exited
      }
      if (raceStarted.snapshotParent) fs.rmSync(raceStarted.snapshotParent, { recursive: true, force: true });
    });

    // Wait for loser to exit with TASK_BUSY (code 2) BEFORE signalling winner
    const firstDone = await Promise.race([
      r1.done.then((res) => ({ which: 1 as const, res })),
      r2.done.then((res) => ({ which: 2 as const, res })),
    ]);
    expect(firstDone.res.code).toBe(2);
    expect(firstDone.res.stderr).toContain("TASK_BUSY");

    const winner = firstDone.which === 1 ? r2 : r1;
    winner.child.kill("SIGINT");
    const winnerRes = await winner.done;
    expect(winnerRes.signal).toBeNull();
    expect(winnerRes.code).toBe(130);

    const afterRaceTask = JSON.parse(fs.readFileSync(taskFileA, "utf8"));
    const ids = afterRaceTask.verifications.map((v: { id: string }) => v.id);
    expect(ids).toEqual(["v-1", "v-2", "v-3", "v-4"]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new HargentTaskService(stateDir).recoverTask(taskAId, "accept_current").task.status).toBe("paused");

    // 7. Crashed dead-PID lockfile is safely reclaimed without leaving task permanently bricked
    const lockPathA = path.join(stateDir, "tasks", taskAId, "task.lock");
    fs.writeFileSync(
      lockPathA,
      JSON.stringify({ pid: 99999999, token: "dead-process-token", operation: "verify", acquiredAt: new Date().toISOString() }),
      "utf8",
    );
    const verAfterDeadLock = await runBuiltCli(
      ["verify", taskAId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "pass" },
    );
    expect(verAfterDeadLock.code, verAfterDeadLock.stderr).toBe(0);
    expect(JSON.parse(verAfterDeadLock.stdout).assessment.reviewReadiness).toBe("ready_for_review");
    expect(fs.existsSync(lockPathA)).toBe(false);
  });

  it("Blocker-3 (retry recovery with delayed res.end after [DONE] + streaming SIGINT): never poisons recovered retry with stale Request-1 failure while keeping same-request break fatal", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-retry-done-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const testTmpDir = path.join(tmp, "isolated-tmp");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "dummy-retry-key",
      TMPDIR: testTmpDir,
    });

    const writeDelayedDone = (res: http.ServerResponse, id: string, delayMs: number) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning_content: "ok", content: `Recovered ${id}` },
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
      res.write("data: [DONE]\n\n");
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }, delayMs);
    };

    const cases: Array<{ name: string; firstMode: "http500" | "reset"; delayMs: number }> = [
      { name: "500_50", firstMode: "http500", delayMs: 50 },
      { name: "reset_50", firstMode: "reset", delayMs: 50 },
      { name: "500_350", firstMode: "http500", delayMs: 350 },
      { name: "reset_350", firstMode: "reset", delayMs: 350 },
    ];

    for (const c of cases) {
      const srv = await startCustomServer((idx, _req, res) => {
        if (idx === 0) {
          if (c.firstMode === "http500") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: `transient 500 (${c.name})` } }));
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: `drop_${c.name}`,
              choices: [{ index: 0, delta: { role: "assistant", content: "half" }, finish_reason: null }],
            })}\n\n`,
          );
          setTimeout(() => {
            if (res.destroyed) return;
            res.write(
              `data: ${JSON.stringify({
                id: `drop_${c.name}`,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              })}\n\n`,
            );
            setTimeout(() => res.destroy(), 30);
          }, 30);
          return;
        }
        writeDelayedDone(res, `ok_${c.name}`, c.delayMs);
      });
      cleanups.push(srv.close);

      const res = await runBuiltCli(
        [
          "start",
          "--repo",
          repo,
          "--task",
          `Retry delayed end case ${c.name}`,
          "--image",
          FAKE_IMAGE,
          "--upstream-url",
          srv.baseUrl,
          "--allow-local-upstream",
          "--state-dir",
          path.join(tmp, `st-${c.name}`),
          "--json",
        ],
        baseEnv,
      );
      expect(res.code, `${c.name} stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
      const j = JSON.parse(res.stdout);
      expect(j.task.status, c.name).toBe("awaiting_input");
      expect(j.task.turns[0].stopReason, c.name).toBe("completed");
      expect(j.task.turns[0].errorCategory, c.name).toBeUndefined();
      expect(srv.requestCount, c.name).toBe(2);
    }

    // Active SIGINT AFTER HTTP 200 has started streaming SSE -> paused_signal (exit 130), NOT upstream_stream_error (exit 1)!
    const streamStartedMarker = path.join(tmp, "stream-200-started.json");
    const srvSlowStream = await startCustomServer((_idx, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "slow_stream_1",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "streaming..." }, finish_reason: null }],
        })}\n\n`,
      );
      fs.writeFileSync(streamStartedMarker, JSON.stringify({ started: true }), "utf8");
      // Keep stream open until client cancels via SIGINT
    });
    cleanups.push(srvSlowStream.close);

    const streamHandle = spawnBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Interrupt mid-stream HTTP 200 with SIGINT",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srvSlowStream.baseUrl,
        "--allow-local-upstream",
        "--timeout-sec",
        "30",
        "--state-dir",
        path.join(tmp, "st-stream-sigint"),
        "--json",
      ],
      baseEnv,
    );
    await waitForFileJson(streamStartedMarker);
    streamHandle.child.kill("SIGINT");
    const rStreamSig = await streamHandle.done;
    expect(rStreamSig.signal).toBeNull();
    expect(rStreamSig.code).toBe(130);
    const jStreamSig = JSON.parse(rStreamSig.stdout);
    expect(jStreamSig.task.status).toBe("paused");
    expect(jStreamSig.task.turns[0].stopReason).toBe("paused_signal");
    expect(jStreamSig.task.turns[0].errorCategory).toBeUndefined();
  });

  it("Reporter parity & Group 3 sync semantics (Mac offline test-double): treats Node 20 TAP & Node 24 spec 1-pass identically, rejects fragments/all-skipped, and separates synchronized in-flight edit from pre-verify rejection", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-rep-sync-unit-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const testTmpDir = path.join(tmp, "isolated-tmp");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const stateDir = path.join(tmp, "state");

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "rs_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n",
        });
      } else {
        writeSseText(res, "rs_ok", "Added sub.");
      }
    });
    cleanups.push(srv.close);

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "dummy-rep-sync-key",
      TMPDIR: testTmpDir,
    });

    const started = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add sub",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      baseEnv,
    );
    expect(started.code, started.stderr).toBe(0);
    const task = JSON.parse(started.stdout).task;
    const taskId = task.taskId as string;
    const wsPath = task.workspacePath as string;
    const eventsFile = path.join(stateDir, "tasks", taskId, "events.jsonl");

    new HargentTaskService(stateDir).signoff(taskId, "R1");
    // 1. Node 20 TAP 1-pass and Node 24 spec 1-pass produce identical ready_for_review outcome through built CLI
    for (const mode of ["node20_tap_1pass", "node24_spec_1pass"] as const) {
      const r = await runBuiltCli(
        ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
        { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: mode },
      );
      expect(r.code, `${mode}: ${r.stderr}`).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j.verification.outcome, mode).toBe("passed");
      expect(j.verification.verificationKind, mode).toBe("test_suite");
      expect(j.verification.passedTests, mode).toBe(1);
      expect(j.assessment.verificationState, mode).toBe("verified_current");
      expect(j.assessment.verifiedByTests, mode).toBe(true);
      expect(j.assessment.reviewReadiness, mode).toBe("ready_for_review");
    }

    // 2. All-skipped spec -> exit 1, no_tests, NOT ready_for_review
    const rSkip = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "node24_spec_all_skipped" },
    );
    expect(rSkip.code).toBe(1);
    const jSkip = JSON.parse(rSkip.stdout);
    expect(jSkip.verification.outcome).toBe("no_tests");
    expect(jSkip.assessment.verificationState).toBe("no_tests");
    expect(jSkip.assessment.reviewReadiness).toBe("needs_verification");

    // 3. Fragments `# pass 1` and `ℹ pass 1` -> exit 0 command_only, NOT test_suite, export-patch refused (exit 2)
    for (const mode of ["fragment_hash_pass", "fragment_info_pass"] as const) {
      const rFrag = await runBuiltCli(
        ["verify", taskId, "--cmd", "echo fake", "--state-dir", stateDir, "--json"],
        { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: mode },
      );
      expect(rFrag.code, mode).toBe(0);
      const jFrag = JSON.parse(rFrag.stdout);
      expect(jFrag.verification.verificationKind, mode).toBe("command_only");
      expect(jFrag.verification.passedTests, mode).toBeNull();
      expect(jFrag.assessment.verificationState, mode).toBe("command_only");
      expect(jFrag.assessment.verifiedByTests, mode).toBe(false);
      expect(jFrag.assessment.reviewReadiness, mode).toBe("needs_verification");
      const expFrag = await runBuiltCli(
        ["export-patch", taskId, "--out", path.join(tmp, `${mode}.patch`), "--state-dir", stateDir],
        baseEnv,
      );
      expect(expFrag.code, mode).toBe(2);
    }

    // 4. Synchronized in-flight workspace edit (v-6) via waitForOwnedVerificationRunning -> tests old snapshot,
    //    exits 0, marks workspaceDiverged=true & stale, blocks export-patch (exit 2)
    const eventsBeforeV6 = countTaskEvents(eventsFile);
    const markerV6 = path.join(tmp, "marker-v6.json");
    const releaseV6 = path.join(tmp, "release-v6.flag");
    const tokenV6 = "tok-double-v6";
    const holdHandle = spawnBuiltCli(
      ["verify", taskId, "--cmd", `node --test test/calc.test.mjs -- ${tokenV6}`, "--state-dir", stateDir, "--json"],
      {
        ...baseEnv,
        FAKE_DOCKER_VERIFY_MODE: "hold_and_pass_spec",
        FAKE_DOCKER_VERIFY_STARTED_FILE: markerV6,
        FAKE_DOCKER_RELEASE_FILE: releaseV6,
      },
    );
    let holdEarlyExit: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } | null = null;
    void holdHandle.done.then((r) => {
      holdEarlyExit = r;
    });

    const liveV6 = await waitForOwnedVerificationRunning({
      stateDir,
      taskId,
      knownTaskIds: new Set([taskId]),
      expectedVerificationId: "v-6",
      minEventIndex: eventsBeforeV6,
      commandToken: tokenV6,
      timeoutMs: 15_000,
      pollIntervalMs: 25,
      getEarlyExit: () => holdEarlyExit,
      inspectMountSource: (containerName) => {
        const metaPath = path.join(fakeDocker.stateDir, `container-${containerName}.json`);
        if (!fs.existsSync(metaPath)) return "";
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { hostPath?: string };
        return parsed.hostPath ?? "";
      },
      inspectContainerProcesses: (containerName) => {
        if (!fs.existsSync(markerV6)) return { ok: false, output: "" };
        const m = JSON.parse(fs.readFileSync(markerV6, "utf8")) as { containerId?: string };
        return m.containerId === containerName
          ? { ok: true, output: `fake-exec ${tokenV6}` }
          : { ok: false, output: "" };
      },
    });
    expect(liveV6.verificationId).toBe("v-6");
    expect(fs.existsSync(liveV6.snapshotParent)).toBe(true);

    // Mutate live workspace ONLY after v-6 is confirmed live, then release fake verify to finish on old snapshot
    fs.appendFileSync(path.join(wsPath, "src", "calc.mjs"), "// mutated during verify\n", "utf8");
    fs.writeFileSync(releaseV6, "go\n", "utf8");

    const rHold = await holdHandle.done;
    expect(rHold.code, rHold.stderr).toBe(0);
    const jHold = JSON.parse(rHold.stdout);
    expect(jHold.verification.id).toBe("v-6");
    expect(jHold.verification.outcome).toBe("passed");
    expect(jHold.verification.verificationKind).toBe("test_suite");
    expect(jHold.assessment.workspaceDiverged).toBe(true);
    expect(jHold.assessment.verificationState).toBe("stale");
    expect(jHold.assessment.reviewReadiness).toBe("needs_verification");
    expect(fs.existsSync(liveV6.snapshotParent)).toBe(false);

    const expBlockedInFlight = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "inflight.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expBlockedInFlight.code).toBe(2);

    // 5. Pre-verify workspace edit (already diverged BEFORE verify starts) -> rejected immediately with exit 2
    //    WORKSPACE_DIVERGED, NO v-7 `verification_started` emitted!
    const eventsBeforeV7 = countTaskEvents(eventsFile);
    const rPreReject = await runBuiltCli(
      ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"],
      { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: "node24_spec_1pass" },
    );
    expect(rPreReject.code).toBe(2);
    expect(JSON.parse(rPreReject.stderr).error?.code).toBe("WORKSPACE_DIVERGED");
    expect(
      findNewOwnedVerificationStartedEvent(eventsFile, {
        taskId,
        expectedVerificationId: "v-7",
        minEventIndex: eventsBeforeV7,
        allowedTmpRoot: taskSnapshotRoot(stateDir, taskId),
      }),
    ).toBeNull();
  });

  it("A2 (copy-window TOCTOU regression): aborts before execution on snapshot mismatch even when source restores, refuses to reuse prior green light, handles edit-after-adopt, and passes cleanly on untampered same snapshot", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-a2-copy-win-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const testTmpDir = path.join(tmp, "isolated-tmp");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const stateDir = path.join(tmp, "state");

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "a2_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n",
        });
      } else {
        writeSseText(res, "a2_ok", "Added sub.");
      }
    });
    cleanups.push(srv.close);

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "dummy-a2-key",
      TMPDIR: testTmpDir,
    });

    const started = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add sub",
        "--manifest", suiteManifest(tmp, "node --test test/calc.test.mjs"),
        "--verify", "node --test test/calc.test.mjs",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      baseEnv,
    );
    expect(started.code, started.stderr).toBe(0);
    const task = JSON.parse(started.stdout).task;
    const taskId = task.taskId as string;
    const wsPath = task.workspacePath as string;
    const eventsFile = path.join(stateDir, "tasks", taskId, "events.jsonl");
    const calcFile = path.join(wsPath, "src", "calc.mjs");
    const releaseFlag = path.join(tmp, "go.flag");
    fs.writeFileSync(releaseFlag, "go", "utf8");

    const verifyArgs = ["verify", taskId, "--cmd", "node --test test/calc.test.mjs", "--state-dir", stateDir, "--json"];
    const holdEnv: Record<string, string | undefined> = {
      ...baseEnv,
      FAKE_DOCKER_VERIFY_MODE: "hold_and_pass_spec",
      FAKE_DOCKER_RELEASE_FILE: releaseFlag,
    };

    // Dedicated bin dir with a deterministic `cp` wrapper that mutates src/calc.mjs during cp -a and restores live source on EXIT
    const cpTamperBin = path.join(tmp, "cp-tamper-bin");
    fs.mkdirSync(cpTamperBin, { recursive: true });
    const cpWrapperPath = path.join(cpTamperBin, "cp");
    fs.writeFileSync(
      cpWrapperPath,
      [
        "#!/bin/sh",
        "set -eu",
        'case "$#:${2:-}" in',
        '  4:-c|4:--reflink=auto) src=$3; dst=$4 ;;',
        '  3:*) src=$2; dst=$3 ;;',
        '  *) exec /bin/cp "$@" ;;',
        'esac',
        'if [ "$1" != "-a" ] || [ "$src" != "$PROBE_WS" ]; then exec /bin/cp "$@"; fi',
        'orig="$src/src/calc.mjs"',
        '/bin/cp "$orig" "$PROBE_OUT.d1"',
        'trap \'/bin/cp "$PROBE_OUT.d1" "$orig"\' EXIT',
        'if [ "${PROBE_MODE:-strip}" = "strip" ]; then',
        '  grep -v "mutated during verify" "$PROBE_OUT.d1" > "$orig"',
        'else',
        '  /bin/cp "$PROBE_OUT.d1" "$orig"',
        '  printf "\\n// tampered-only-in-copy\\n" >> "$orig"',
        'fi',
        '/bin/cp "$@"',
        '/bin/cp "$dst/src/calc.mjs" "$PROBE_OUT.d2"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const tamperEnv = (probeOut: string, probeMode: "strip" | "append") => ({
      ...holdEnv,
      PATH: `${cpTamperBin}${path.delimiter}${holdEnv.PATH ?? ""}`,
      PROBE_WS: wsPath,
      PROBE_OUT: probeOut,
      PROBE_MODE: probeMode,
    });

    // 1. Baseline green pass (v-1) + positive control re-run on identical untampered snapshot (v-2)
    // The manifest now runs during start. --verify must reuse the exact same v-1.
    const v1 = started;
    expect(v1.code, v1.stderr).toBe(0);
    const jV1 = JSON.parse(v1.stdout);
    expect(jV1.verification.id).toBe("v-1");
    expect(jV1.task.verifications).toHaveLength(1);
    expect(jV1.assessment.verificationState).toBe("verified_current");
    expect(jV1.assessment.reviewReadiness).toBe("ready_for_review");

    const v2SameSnap = await runBuiltCli(verifyArgs, holdEnv);
    expect(v2SameSnap.code, v2SameSnap.stderr).toBe(0);
    const jV2 = JSON.parse(v2SameSnap.stdout);
    expect(jV2.verification.workspaceDigest).toBe(jV1.verification.workspaceDigest);
    expect(jV2.verification.snapshotMismatch).toBeUndefined();
    expect(jV2.assessment.reviewReadiness).toBe("ready_for_review");

    // 2. Copy-window tamper on an ALREADY ready_for_review task (v-3):
    //    MUST abort before container launch AND MUST NOT reuse v-2's old green light!
    const eventsBeforeV3 = countTaskEvents(eventsFile);
    const witnessClean = path.join(tmp, "witness-clean");
    const v3Tamper = await runBuiltCli(verifyArgs, tamperEnv(witnessClean, "append"));
    expect(v3Tamper.code).toBe(1);
    const jV3 = JSON.parse(v3Tamper.stdout);
    expect(jV3.verification.id).toBe("v-3");
    expect(jV3.verification.outcome).toBe("error");
    expect(jV3.verification.snapshotMismatch).toBe(true);
    expect(jV3.verification.workspaceDigest).not.toBe(jV2.verification.workspaceDigest);
    expect(jV3.verification.expectedWorkspaceDigest).toBe(jV2.verification.workspaceDigest);
    expect(jV3.assessment.verificationState).toBe("failed");
    expect(jV3.assessment.verifiedByTests).toBe(false);
    expect(jV3.assessment.reviewReadiness).toBe("failed");
    expect(fs.readFileSync(`${witnessClean}.d1`, "utf8")).not.toBe(fs.readFileSync(`${witnessClean}.d2`, "utf8"));
    expect(fs.readFileSync(calcFile, "utf8")).toBe(fs.readFileSync(`${witnessClean}.d1`, "utf8"));
    // No verification container was started for tampered v-3
    expect(
      findNewOwnedVerificationStartedEvent(eventsFile, {
        taskId,
        expectedVerificationId: "v-3",
        minEventIndex: eventsBeforeV3,
        allowedTmpRoot: taskSnapshotRoot(stateDir, taskId),
      }),
    ).toBeNull();
    // Old green light MUST NOT permit normal export-patch!
    const expBlockedAfterTamper = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "tamper-old-green.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expBlockedAfterTamper.code).toBe(2);

    // 3. Exact A2 probe scenario: external failing edit -> pre-verify exit 2 -> adopt -> v-4 fails ->
    //    v-5 copy-window strips failing line & restores source -> MUST abort (exit 1, error, not ready, export exit 2)
    fs.appendFileSync(calcFile, "\n// mutated during verify\n", "utf8");
    const preReject = await runBuiltCli(verifyArgs, holdEnv);
    expect(preReject.code).toBe(2);
    expect(JSON.parse(preReject.stderr).error?.code).toBe("WORKSPACE_DIVERGED");

    const v4AdoptedFail = await runBuiltCli([...verifyArgs, "--accept-external-changes"], holdEnv);
    expect(v4AdoptedFail.code).toBe(1);
    const jV4 = JSON.parse(v4AdoptedFail.stdout);
    expect(jV4.verification.id).toBe("v-4");
    expect(jV4.verification.outcome).toBe("failed");

    const eventsBeforeV5 = countTaskEvents(eventsFile);
    const witnessA2 = path.join(tmp, "witness-a2");
    const v5CopyTamper = await runBuiltCli(verifyArgs, tamperEnv(witnessA2, "strip"));
    expect(v5CopyTamper.code).toBe(1);
    const jV5 = JSON.parse(v5CopyTamper.stdout);
    expect(jV5.verification.id).toBe("v-5");
    expect(jV5.verification.outcome).toBe("error");
    expect(jV5.verification.snapshotMismatch).toBe(true);
    expect(jV5.verification.workspaceDigest).not.toBe(jV4.verification.workspaceDigest);
    expect(jV5.assessment.reviewReadiness).toBe("failed");
    expect(fs.readFileSync(`${witnessA2}.d1`, "utf8")).not.toBe(fs.readFileSync(`${witnessA2}.d2`, "utf8"));
    expect(fs.readFileSync(calcFile, "utf8")).toBe(fs.readFileSync(`${witnessA2}.d1`, "utf8"));
    expect(
      findNewOwnedVerificationStartedEvent(eventsFile, {
        taskId,
        expectedVerificationId: "v-5",
        minEventIndex: eventsBeforeV5,
        allowedTmpRoot: taskSnapshotRoot(stateDir, taskId),
      }),
    ).toBeNull();
    const expBlockedA2 = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "a2-transfer.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expBlockedA2.code).toBe(2);

    // 4. Edit AGAIN after prior --accept-external-changes -> next verify without flag MUST reject (exit 2),
    //    then adopting clean fix restores ready_for_review and allows export-patch (exit 0)!
    fs.writeFileSync(
      calcFile,
      "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n// clean fix after adopt\n",
      "utf8",
    );
    const editAfterAdoptReject = await runBuiltCli(verifyArgs, holdEnv);
    expect(editAfterAdoptReject.code).toBe(2);
    expect(JSON.parse(editAfterAdoptReject.stderr).error?.code).toBe("WORKSPACE_DIVERGED");

    const v6AdoptedPass = await runBuiltCli([...verifyArgs, "--accept-external-changes"], holdEnv);
    expect(v6AdoptedPass.code, v6AdoptedPass.stderr).toBe(0);
    const jV6 = JSON.parse(v6AdoptedPass.stdout);
    expect(jV6.verification.id).toBe("v-6");
    expect(jV6.verification.outcome).toBe("passed");
    expect(jV6.assessment.verificationState).toBe("verified_current");
    expect(jV6.assessment.reviewReadiness).toBe("ready_for_review");

    const expCleanOk = await runBuiltCli(
      ["export-patch", taskId, "--out", path.join(tmp, "a2-clean.patch"), "--state-dir", stateDir],
      baseEnv,
    );
    expect(expCleanOk.code).toBe(0);
    expect(fakeDocker.listLiveContainers()).toEqual([]);
  });

  it("A1 result counterexamples (built CLI + non-executing double): enforces 2,2,2,0,2 export gating across go-empty, tap-cancel, tap-unbalanced, valid TAP, and trailing go-empty, while allowing mixed Go packages without inflating counts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-a1-res-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const testTmpDir = path.join(tmp, "isolated-tmp");
    fs.mkdirSync(testTmpDir, { recursive: true });
    const repo = createSampleGitRepo(tmp);
    const fakeDocker = createFakeDockerDouble(tmp);
    const stateDir = path.join(tmp, "state");

    const srv = await startCustomServer((idx, _req, res) => {
      if (idx === 0) {
        writeSseTool(res, "a1_w", "write", {
          path: "src/calc.mjs",
          content: "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n",
        });
      } else {
        writeSseText(res, "a1_ok", "Added sub.");
      }
    });
    cleanups.push(srv.close);

    const baseEnv = fakeDocker.envWithFakeDocker({
      HARGENT_API_KEY: "dummy-a1-key",
      TMPDIR: testTmpDir,
    });

    const started = await runBuiltCli(
      [
        "start",
        "--repo",
        repo,
        "--task",
        "Add sub",
        "--image",
        FAKE_IMAGE,
        "--upstream-url",
        srv.baseUrl,
        "--allow-local-upstream",
        "--state-dir",
        stateDir,
        "--json",
      ],
      baseEnv,
    );
    expect(started.code, started.stderr).toBe(0);
    const taskId = JSON.parse(started.stdout).task.taskId as string;

    new HargentTaskService(stateDir).signoff(taskId, "R1");
    const sequence = [
      { label: "go-empty-1", mode: "go_empty", cmd: "go test -run Missing ./...", verifyCode: 1, outcome: "no_tests", passed: 0, failed: 0, verified: false, readiness: "needs_verification", exportExit: 2 },
      { label: "tap-cancel", mode: "tap_cancel", cmd: "node --test", verifyCode: 1, outcome: "failed", passed: 1, failed: 2, verified: false, readiness: "failed", exportExit: 2 },
      { label: "tap-unbalanced", mode: "tap_unbalanced", cmd: "node --test", verifyCode: 0, outcome: "passed", passed: null, failed: null, verified: false, readiness: "needs_verification", exportExit: 2 },
      { label: "good-tap", mode: "node20_tap_1pass", cmd: "node --test", verifyCode: 0, outcome: "passed", passed: 1, failed: 0, verified: true, readiness: "ready_for_review", exportExit: 0 },
      { label: "go-empty-2", mode: "go_empty", cmd: "go test -run Missing ./...", verifyCode: 1, outcome: "no_tests", passed: 0, failed: 0, verified: false, readiness: "needs_verification", exportExit: 2 },
      { label: "go-mixed-pass", mode: "go_mixed_pass", cmd: "go test ./...", verifyCode: 0, outcome: "passed", passed: 1, failed: 0, verified: true, readiness: "ready_for_review", exportExit: 0 },
    ] as const;

    for (const step of sequence) {
      const r = await runBuiltCli(
        ["verify", taskId, "--cmd", step.cmd, "--state-dir", stateDir, "--json"],
        { ...baseEnv, FAKE_DOCKER_VERIFY_MODE: step.mode },
      );
      expect(r.code, step.label).toBe(step.verifyCode);
      const j = JSON.parse(r.stdout);
      expect(j.verification.outcome, step.label).toBe(step.outcome);
      expect(j.verification.passedTests, step.label).toBe(step.passed);
      expect(j.verification.failedTests, step.label).toBe(step.failed);
      expect(j.assessment.verifiedByTests, step.label).toBe(step.verified);
      expect(j.assessment.reviewReadiness, step.label).toBe(step.readiness);

      const exp = await runBuiltCli(
        ["export-patch", taskId, "--out", path.join(tmp, `${step.label}.patch`), "--state-dir", stateDir],
        baseEnv,
      );
      expect(exp.code, step.label).toBe(step.exportExit);
    }
  });
});
