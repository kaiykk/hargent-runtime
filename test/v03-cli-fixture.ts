import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { expect, onTestFinished } from "vitest";
import { TaskStore } from "../packages/core/src/index.js";
import { createNonExecutingDockerDouble, FAKE_IMAGE, runBuiltCli } from "./cli-offline-fixture.js";

export function temp() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "v03-")));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function repo(ws: string) {
  fs.mkdirSync(ws, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, encoding: "utf8" }).trim();
  git("init", "-q");
  for (const f of ["app.js", "other.js", "app.test.js", "suite.test.js"]) fs.writeFileSync(path.join(ws, f), "original");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  return git("rev-parse", "HEAD");
}
export const unit = { targetId: "unit", clauseId: "R1", command: "node --test suite.test.js",
  source: "trusted_manifest", kind: "behavioral_test", expectedOutcome: "pass" } as const;
export const edge = { ...unit, targetId: "edge", command: "node --test app.test.js" };
export const manifest = { schemaVersion: 1, targets: [unit], optionalTargets: [edge] } as const;

export type Call = [string, Record<string, unknown>];
export const change: Call[] = [["read", { path: "app.js" }], ["authorized_write", { path: "app.js", content: "updated" }]];
export const denial: Call[] = ["edit", "write", "authorized_edit", "authorized_write"].map(name =>
  [name, name.endsWith("edit") ? { path: "other.js", edits: [{ oldText: "original", newText: "new" }] } :
    { path: "other.js", content: "new", createOnly: false }]);

// Actual compiled Pi integration. Only loopback scripted SSE and the non-executing
// Docker double are used. No model, Docker daemon, or test command is invoked.
type ScriptOptions = { policy?: "fixed" | "adaptive"; unflagged?: boolean; summary?: string; escalated?: boolean; maxTurns?: number;
    maxUsd?: number; reject?: string | { message: string; plain?: boolean }; length?: "drain" | "compact"; expectedCode?: number;
    firstUsage?: object; padding?: number; manifest?: object; shellPadding?: number;
    connect?: (root: string, loopback: string) => Promise<{ getBaseUrl(): string }> };

export async function script(batches: (Call[] | null)[], options: ScriptOptions, status = 200, mode = "pass", human = false, budget = false) {
  const root = temp(), source = path.join(root, "repo");
  repo(source);
  const file = path.join(root, "manifest.json");
  fs.writeFileSync(file, JSON.stringify(options.manifest ?? { ...manifest, ...(mode === "skip" && { optionalTargets: [] }),
    humanSignoffClauses: human ? ["review"] : [] }));
  const docker = createNonExecutingDockerDouble(root);
  const shim = path.join(docker.binDir, "docker");
  fs.writeFileSync(shim, fs.readFileSync(shim, "utf8").replace('const mode = process.env.FAKE_DOCKER_VERIFY_MODE || "pass";',
    'const mode = sub[2].includes("app.test.js") ? process.env.FAKE_DOCKER_VERIFY_MODE : "pass";').replace(
    'process.stdout.write("fake-docker-nonexec-ok\\n");',
    'fs.appendFileSync(path.join(stateDir, "shell-count"), "x");' +
    (mode === "red-shell" ? 'fs.writeFileSync(1, "TAP version 13\\n# tests 2\\n# pass 1\\n# fail 1\\n"); process.exit(0);' : '') +
    'fs.writeFileSync(1, "n".repeat(' + (options.shellPadding ?? 69000) + ') + "\\nTAP version 13\\n# tests 2\\n# pass 2\\n# fail 0\\n");'));
  if (mode === "unconfirmed") {
    fs.writeFileSync(shim, fs.readFileSync(shim, "utf8").replace('if (cmd === "inspect") {',
      'if (cmd === "inspect" && fs.existsSync(path.join(stateDir, args.at(-1) + ".disconnect"))) process.exit(1);\nif (cmd === "inspect") {')
      .replace('if (mode === "pass") {', 'if (mode === "unconfirmed") fs.writeFileSync(path.join(stateDir, id + ".disconnect"), "");\nif (mode === "pass") {'));
  }
  let requests = 0;
  const payloads: { messages: { role: string; content: unknown }[]; tools: unknown[]; tool_choice?: string }[] = [];
  const upstreamHeaders: http.IncomingHttpHeaders[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    payloads.push(JSON.parse(body));
    requests++;
    upstreamHeaders.push(req.headers);
    if (options.reject && requests > (options.length === "compact" ? 2 : 0) && (options.reject !== "RATE_LIMIT" || requests === 1)) {
      const error = typeof options.reject === "string"
        ? { code: options.reject, message: "Rate limit exceeded. Please retry." } : options.reject;
      const plain = "plain" in error && error.plain;
      res.writeHead(429, { "content-type": plain ? "text/plain" : "application/json" });
      res.end(plain ? error.message : JSON.stringify({ error }));
      return;
    }
    if (budget && requests === 1) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "temporary server error" } }));
      return;
    }
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: status === 429 ? "PENDING_RECONCILIATION_BLOCKS_SPEND" : "UPSTREAM_ERROR" } }));
      return;
    }
    const calls = batches.shift()?.map(([name, args], index) => ({ index, id: "tool_" + requests + "_" + index,
      type: "function", function: { name, arguments: JSON.stringify(args) } }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null) =>
      res.write("data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    if (options.length && requests === (options.length === "compact" ? 2 : 1)) {
      send({ role: "assistant", content: "x".repeat(options.length === "compact" ? 180000 : 10) }, null);
      send({}, "length");
      const usage = { prompt_tokens: options.length === "compact" ? 999999 : 10, completion_tokens: 1 };
      res.write("data: " + JSON.stringify({ usage, choices: [] }) + "\n\ndata: [DONE]\n\n");
      setTimeout(() => res.end(), 50);
      return;
    }
    send({ role: "assistant", reasoning_content: "fixture" + "x".repeat(requests === 1 ? options.padding ?? 0 : 0), ...(calls ? { tool_calls: calls } : { content: options.summary ?? "Implemented the change." }) }, null);
    send({}, calls ? "tool_calls" : "stop");
    if (budget || options.maxUsd !== undefined) res.write("data: " + JSON.stringify({
      usage: requests === 1 && options.firstUsage || { prompt_tokens: 10, completion_tokens: 1 }, choices: [] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test loopback");
  const loopback = "http://127.0.0.1:" + address.port;
  return { root, source, file, docker, loopback, payloads, upstreamHeaders, get requests() { return requests; } };
}

export async function run(batches: Call[][], status = 200, mode = "pass", human = false, limit = 20, budget = false,
  options: ScriptOptions = {}) {
  const fixture = await script(batches, options, status, mode, human, budget);
  const { root, source, file, docker, loopback, payloads, upstreamHeaders } = fixture;
  const gateway = await options.connect?.(root, loopback);
  const env = docker.envWithFakeDocker({ HARGENT_CP_DYNAMIC_DECISION: options.unflagged ? undefined : "1", HARGENT_ALLOW_LOCAL_UPSTREAM: "1",
    HARGENT_CP_AEH_CORRELATION: gateway ? "1" : "0", HARGENT_UPSTREAM_URL: gateway?.getBaseUrl() ?? loopback, HARGENT_API_KEY: "local-dummy", FAKE_DOCKER_VERIFY_MODE: mode === "red-shell" ? "pass" : mode });
  const result = await runBuiltCli(["start", "--policy", options.policy ?? "adaptive", "--repo", source, "--state-dir", root, "--json",
    "--task", "Implement the app change", "--image", FAKE_IMAGE,
    "--manifest", file, "--max-requests", String(limit),
    ...(options.maxUsd !== undefined ? ["--max-cost-usd", String(options.maxUsd), "--max-output-tokens", "32768"] : []),
    ...(options.maxTurns ? ["--max-turns", String(options.maxTurns)] : [])], env);
  const store = new TaskStore(root);
  const taskId = fs.readdirSync(path.join(root, "tasks"))[0]!;
  const state = store.project(taskId);
  if (options.expectedCode !== undefined) expect(result.code, result.stderr + result.stdout.slice(-350)).toBe(options.expectedCode);
  else if (status === 200) expect(result.code, result.stderr + result.stdout.slice(-350)).toBe(mode === "unconfirmed" ? 2 : mode === "fail" || options.escalated ? 3 : 0);
  else expect(result.code).not.toBe(0);
  const count = path.join(docker.stateDir, "shell-count");
  return { root, store, taskId, requests: fixture.requests, payloads, exitCode: result.code, ...state, shellCount: fs.existsSync(count) ? fs.statSync(count).size : 0,
    result, env,
    resume: (...args: string[]) => runBuiltCli(["resume", taskId, "--state-dir", root, "--max-turns", "10", "--json", ...args], env),
    upstreamHeaders };
}

export const protectedWrite: Call = ["write", { path: "../outside.js", content: "blocked" }];
export const summary = "Updated app.js. The fix is complete and ready for review.";
const blocked = "All host checks passed on the current workspace and further writes to unauthorized/protected paths are blocked. Do not call any tools";
export const complete = blocked + '. Begin your reply with "The fix is complete and ready for review." Then concisely summarize what changed and which checks passed.';
export const signoff = blocked + "; reply with a concise summary presenting the changes for human sign-off.";

export function spoolRun() {
  const bash: Call = ["bash", { command: "node --test" }];
  return run([[bash, bash, bash, bash, ["read", { path: "other.js" }]],
    [["read_spool_slice", { callId: "tool_1_0", startLine: 2, maxLines: 2 }]], change]);
}

export async function admissionRun(kind: string) {
  const shell = (command: string): Call => ["bash", { command }];
  const churn = kind === "churn";
  const setup: Call[][] = churn ? [[shell("ls -l")], [shell("ls -a")], [shell("ls -la")]] :
    [[["read", { path: "other.js" }]]];
  const blockedTurn = setup.length + 1;
  const patch: Call = churn ? ["authorized_edit", { path: "app.js", edits: [{ oldText: "original", newText: "updated" }] }] : change[1]!;
  const r = await run([...setup, [shell("ls"), ["read_spool_slice", { callId: "tool_1_0", startLine: 1, maxLines: 1 }],
    ["read", { path: "app.js" }], patch]],
    200, "pass", false, churn ? 20 : 3);
  return { r, blockedTurn, churn };
}

export async function unexpectedRun(kind: string) {
  const writes: Call[] = denial.map(([name, args]) => [name, { ...args, path: "app.js" }]);
  const calls: Call[] = kind === "writes" ? writes : [[kind, kind === "bash" ? { command: "ls" } : { path: "app.js" }]];
  const r = await run([change, [protectedWrite], ...(kind === "empty" ? [] : [calls])],
    200, "pass", false, 20, false, { escalated: true, summary: "" });
  return { r, calls };
}

// The archived rejects contain rounded dollars only. Synthesize both endpoints.
// Calibrate framing against this installed Pi and pad a real assistant message.
// Synthetic first-response counters encode the archived aggregate, not its usage.
export function priorUsage(nano: number) {
  const miss = Math.floor(nano / 30) - 4;
  const hit = Math.round((nano % 30) / .6);
  return { prompt_tokens: miss + hit, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, completion_tokens: 1 };
}
