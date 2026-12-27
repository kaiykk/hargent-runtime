import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CLI_BIN = path.resolve(process.cwd(), "dist", "packages", "cli", "src", "bin.js");
export const FAKE_IMAGE = "hargent-handover-double:offline";
export const LOG_SENTINEL = "RAW_HISTORICAL_LOG_LINE_DO_NOT_INJECT_9042";

/** Bind the initial requirement to a specific host-selected regression suite. */
export function suiteManifest(root: string, command: string): string {
  const file = path.join(root, "suite-manifest.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, targets: [{
    targetId: "suite", clauseId: "R1", kind: "behavioral_test", command,
    expectedOutcome: "pass", source: "trusted_manifest",
  }] }));
  return file;
}

/** Exercise the built CLI when a completed --verify turn also needs human acceptance. */
export async function signoffClause(stateDir: string, taskId: string, clause: string) {
  const result = await runBuiltCli(["signoff", taskId, "--clause", clause, "--state-dir", stateDir, "--json"]);
  if (result.code !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

/** Legacy overwrite scenarios keep their request caps: both tool calls arrive
 * in one assistant message and execute through the host's normal serialized queue. */
export function inspectedFileCalls(id: string, name: string, args: Record<string, unknown>) {
  const calls = name === "write" ? [{ id: id + "_read", name: "read", args: { path: args.path } }] : [];
  return [...calls, { id, name, args }].map((call, index) => ({
    index, id: call.id, type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
}

interface CliRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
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

export function runBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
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
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
    if (stdinText !== undefined) {
      child.stdin?.end(stdinText);
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * Strictly non-executing fake `docker` binary on PATH.
 * Confines file reads/writes to the recorded mounted workspace directory and
 * NEVER executes any target-repo command or shell script on the host.
 */
export function createNonExecutingDockerDouble(baseDir: string): {
  binDir: string;
  stateDir: string;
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
if (!stateDir) process.exit(1);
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
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) return null;
  return resolved;
}

if (cmd === "info") {
  process.stdout.write("26.1.0-nonexec-double\\n");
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
  const [hostPath = "", containerPath = workdir] = mountSpec.split(":");
  fs.writeFileSync(
    containerFile(name),
    JSON.stringify({ id: name, name, hostPath, containerPath }),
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
  if (id) fs.rmSync(containerFile(id), { force: true });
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

  if (sub[0] === "bash" && sub[1] === "-c" && typeof sub[2] === "string" && sub[2].includes("git config --global --add safe.directory")) {
    process.exit(0);
  }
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
  if (id && id.includes("-verify-")) {
    const mode = process.env.FAKE_DOCKER_VERIFY_MODE || "pass";
    if (mode === "pass") {
      process.stdout.write("TAP version 13\\n# tests 2\\n# pass 2\\n# fail 0\\n${LOG_SENTINEL}\\n");
      process.exit(0);
    }
    if (mode === "fail") {
      process.stdout.write("TAP version 13\\n# tests 2\\n# pass 1\\n# fail 1\\n");
      process.exit(1);
    }
    if (mode === "command_only") {
      process.stdout.write("lint check ok\\n");
      process.exit(0);
    }
    if (mode === "zero") {
      process.stdout.write("No test files found\\n");
      process.exit(0);
    }
    process.exit(0);
  }
  // Never execute arbitrary bash commands on host
  process.stdout.write("fake-docker-nonexec-ok\\n");
  process.exit(0);
}
process.exit(0);
`;

  const dockerBin = path.join(binDir, "docker");
  fs.writeFileSync(dockerBin, script, "utf8");
  fs.chmodSync(dockerBin, 0o755);

  return {
    binDir,
    stateDir,
    envWithFakeDocker: (extra = {}) => ({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FAKE_DOCKER_STATE_DIR: stateDir,
      HARGENT_DOCKER_IMAGE: FAKE_IMAGE,
      ...extra,
    }),
  };
}
