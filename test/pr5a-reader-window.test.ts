import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { quiesceContainer, startSandboxContainer } from "../packages/cli/src/docker-sandbox.js";

const image = process.env.HARGENT_TEST_DOCKER_IMAGE ?? "node:24-bookworm";
const dockerTest = it.skipIf(process.env.HARGENT_OFFLINE_ONLY === "1");
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reader-window-"));
  fs.mkdirSync(path.join(root, "workspace"));
  fs.writeFileSync(path.join(root, "workspace", "probe"), "reader-ok");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function launch() {
  return startSandboxContainer({
    taskId: "reader", image, workspacePath: path.join(root, "workspace"),
    snapshotRoot: path.join(root, "copies"), wallTimeoutSec: 60,
    containers: { reserve() {}, started() {}, stopped() {} },
  });
}

function wrapDocker(script: string) {
  fs.writeFileSync(path.join(root, "docker"), "#!/bin/sh\nset -eu\n" + script, { mode: 0o755 });
  vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
}

// Capture actual argv without a daemon or a production-only test hook.
function captureReader() {
  wrapDocker(`
    printf '%s\\0' "$@" > "$0.$1"
    case "$1" in
      run|create) echo "fake-$1" ;;
      inspect) echo false ;;
    esac
  `);
  return launch();
}

function argv(command: string) {
  return fs.readFileSync(path.join(root, "docker." + command), "utf8").split("\0").slice(0, -1);
}

it("waits 185s only for the detached reader and keeps writable copies on create/start", async () => {
  const reader = captureReader();
  try {
    const run = argv("run");
    expect(run.slice(0, 5)).toEqual(["run", "-d", "--rm", "--entrypoint", "/bin/sh"]);
    expect(run).toContain("--network=none");
    expect(run).toContain(path.join(root, "workspace") + ":/workspace:ro");
    expect(argv("exec").join(" ")).toContain("&& touch /tmp/.reader-ready");
    await reader.bash.exec("true", "/workspace", { onData() {} });
    const create = argv("create");
    expect(create).toContain("--network=none");
    expect(create).toContainEqual(expect.stringMatching(/:\/workspace:rw$/));
    expect(create).not.toContain("-d");
    expect(create.slice(-3)).toEqual([image, "sleep", "180"]);
    expect(argv("start")).toEqual(["start", "fake-create"]);
    expect(run.slice(-5)).toEqual([image, "-c",
      'n=0; while [ "$n" -lt 185 ]; do if test -f /tmp/.reader-ready; then exec sleep "$1"; fi; n=$((n+1)); sleep 1; done',
      "reader", "180"]);
  } finally {
    reader.stop();
  }
});

it("allows 16s for reader initialization without killing the reader before stop", () => {
  const log = path.join(root, "docker.cleanup");
  fs.writeFileSync(log, "");
  wrapDocker(`
    case "$1" in
      run) echo fake-run ;;
      exec) case "$*" in
        */tmp/.reader-ready*) exec sleep 16 ;;
        *) exit 1 ;;
      esac ;;
      kill|rm) echo "$*" >> "$0.cleanup" ;;
      inspect) echo false ;;
      *) exit 1 ;;
    esac
  `);
  const start = performance.now();
  let reader: ReturnType<typeof launch> | undefined;
  try {
    reader = launch();
    expect(performance.now() - start).toBeGreaterThanOrEqual(16_000);
    expect(reader.containerId).toBe("fake-run");
  } finally {
    expect.soft(fs.readFileSync(log, "utf8")).toBe("");
    reader?.stop();
  }
  expect(fs.readFileSync(log, "utf8")).toBe("kill fake-run\nrm -f fake-run\n");
}, 30_000);

function docker(...args: string[]) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 10_000 }).trim();
}

dockerTest("initializes and reads after docker run -d withholds the real ID for 32s", () => {
  wrapDocker(`
    PATH="\${PATH#*:}"
    if [ "$1" = run ] && [ "$2" = -d ]; then
      id=$(docker "$@")
      sleep 32
      echo "$id"
    else
      exec docker "$@"
    fi
  `);
  const start = performance.now();
  const reader = launch();
  const id = reader.containerId;
  try {
    expect(performance.now() - start).toBeGreaterThanOrEqual(32_000);
    expect(docker("inspect", "-f", "{{.HostConfig.NetworkMode}} {{(index .Mounts 0).RW}}", id)).toBe("none false");
    expect(docker("exec", id, "sh", "-c", "test -f /tmp/.reader-ready && cat /workspace/probe")).toBe("reader-ok");
  } finally {
    reader.stop();
  }
  expect(docker("ps", "-aq", "--filter", "id=" + id)).toBe("");
});

dockerTest("the shipped loop with a 2s window auto-removes only the unacknowledged reader", async () => {
  captureReader().stop();
  const script = argv("run").at(-3)!;
  vi.unstubAllEnvs();
  const shortened = script.replace(/-lt \d+/, "-lt 2");
  expect(shortened).toContain('while [ "$n" -lt 2 ]');
  const start = () => docker("run", "-d", "--rm", "--network=none", "--pull=never",
    "--entrypoint", "/bin/sh", image, "-c", shortened, "reader", "60");
  const ready = start();
  try {
    docker("exec", ready, "touch", "/tmp/.reader-ready");
    const orphan = start();
    try {
      expect(docker("wait", orphan)).toBe("0");
      await vi.waitFor(() => expect(docker("ps", "-aq", "--filter", "id=" + orphan)).toBe(""));
      expect(docker("exec", ready, "cat", "/proc/1/comm")).toBe("sleep");
    } finally {
      quiesceContainer(orphan);
    }
  } finally {
    quiesceContainer(ready);
  }
});
