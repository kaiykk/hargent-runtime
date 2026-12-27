import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findNewOwnedVerificationStartedEvent,
  isOwnedContainerMountSource,
  isOwnedVerifyContainerName,
  resolveOwnedSnapshotDir,
  safeRemoveOwnedSnapshot,
  waitForOwnedVerificationRunning,
} from "./verify-ownership.js";

describe("B2 verification resource ownership guards (offline pure counterexamples)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  it("rejects out-of-bounds, traversal, non-matching, nested, and symlink snapshot targets without deleting them", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-own-guard-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const allowedRoot = path.join(tmp, "allowed-tmp");
    const outsideDir = path.join(tmp, "outside-victim");
    const validSnap = path.join(allowedRoot, "hargent-verify-snap-abc123");
    const nonMatchingChild = path.join(allowedRoot, "not-a-snapshot-dir");
    const nestedSnap = path.join(allowedRoot, "nested", "hargent-verify-snap-nested");
    const symlinkSnap = path.join(allowedRoot, "hargent-verify-snap-symlink");

    fs.mkdirSync(validSnap, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(nonMatchingChild, { recursive: true });
    fs.mkdirSync(nestedSnap, { recursive: true });
    fs.symlinkSync(outsideDir, symlinkSnap);

    // 1. Traversal / absolute / nested / wrong prefix / symlink MUST be rejected and untouched
    expect(resolveOwnedSnapshotDir(allowedRoot, "../outside-victim")).toBeNull();
    expect(safeRemoveOwnedSnapshot(allowedRoot, "../outside-victim")).toBe(false);
    expect(fs.existsSync(outsideDir)).toBe(true);

    expect(resolveOwnedSnapshotDir(allowedRoot, outsideDir)).toBeNull();
    expect(safeRemoveOwnedSnapshot(allowedRoot, outsideDir)).toBe(false);
    expect(fs.existsSync(outsideDir)).toBe(true);

    expect(resolveOwnedSnapshotDir(allowedRoot, "not-a-snapshot-dir")).toBeNull();
    expect(safeRemoveOwnedSnapshot(allowedRoot, "not-a-snapshot-dir")).toBe(false);
    expect(fs.existsSync(nonMatchingChild)).toBe(true);

    expect(resolveOwnedSnapshotDir(allowedRoot, "nested/hargent-verify-snap-nested")).toBeNull();
    expect(safeRemoveOwnedSnapshot(allowedRoot, "nested/hargent-verify-snap-nested")).toBe(false);
    expect(fs.existsSync(nestedSnap)).toBe(true);

    expect(resolveOwnedSnapshotDir(allowedRoot, "hargent-verify-snap-symlink")).toBeNull();
    expect(safeRemoveOwnedSnapshot(allowedRoot, "hargent-verify-snap-symlink")).toBe(false);
    expect(fs.existsSync(outsideDir)).toBe(true);
    expect(fs.lstatSync(symlinkSnap).isSymbolicLink()).toBe(true);

    // 2. Valid direct child inside allowedRoot passes and can be safely removed
    expect(resolveOwnedSnapshotDir(allowedRoot, "hargent-verify-snap-abc123")).toBe(validSnap);
    expect(safeRemoveOwnedSnapshot(allowedRoot, "hargent-verify-snap-abc123")).toBe(true);
    expect(fs.existsSync(validSnap)).toBe(false);
    expect(fs.existsSync(outsideDir)).toBe(true);
    expect(fs.existsSync(nonMatchingChild)).toBe(true);
  });

  it("ignores old verification_started events, unrelated tasks, and mismatched container mount sources", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-own-events-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const allowedRoot = path.join(tmp, "allowed-tmp");
    fs.mkdirSync(allowedRoot, { recursive: true });
    const eventsPath = path.join(tmp, "events.jsonl");

    const taskId = "t-20261224050000-aa11bb";
    const otherTaskId = "t-20261224050000-cc22dd";
    const ownedContainer = "hargent-cli-00-aa11bb-verify-1234abcd";
    const otherContainer = "hargent-cli-00-cc22dd-verify-9999eeee";

    expect(isOwnedVerifyContainerName(taskId, ownedContainer)).toBe(true);
    expect(isOwnedVerifyContainerName(taskId, otherContainer)).toBe(false);
    expect(isOwnedVerifyContainerName(otherTaskId, otherContainer)).toBe(true);
    expect(isOwnedVerifyContainerName(taskId, "hargent-cli-00-aa11bb-verify-nothex!!")).toBe(false);

    // Mount source must match exact <allowedRoot>/<snapshotName>/workspace
    expect(
      isOwnedContainerMountSource(
        allowedRoot,
        "hargent-verify-snap-good1",
        path.join(allowedRoot, "hargent-verify-snap-good1", "workspace"),
      ),
    ).toBe(true);
    expect(
      isOwnedContainerMountSource(
        allowedRoot,
        "hargent-verify-snap-good1",
        "/var/tmp/unrelated-task/workspace",
      ),
    ).toBe(false);
    expect(
      isOwnedContainerMountSource(
        allowedRoot,
        "hargent-verify-snap-good1",
        `${path.join(allowedRoot, "hargent-verify-snap-good1", "workspace")}/extra`,
      ),
    ).toBe(false);

    // Seed old event (index 0), unrelated container event (index 1), traversal snapshot event (index 2)
    const lines = [
      JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-1",
          containerName: ownedContainer,
          snapshotName: "hargent-verify-snap-old1",
          childPid: 1001,
        },
      }),
      JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-2",
          containerName: otherContainer,
          snapshotName: "hargent-verify-snap-other",
          childPid: 1002,
        },
      }),
      JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-2",
          containerName: ownedContainer,
          snapshotName: "../escape",
          childPid: 1003,
        },
      }),
    ];
    fs.writeFileSync(eventsPath, `${lines.join("\n")}\n`, "utf8");

    // Old v-1 ignored when minEventIndex=1; mismatched container/snapshot for v-2 ignored
    expect(
      findNewOwnedVerificationStartedEvent(eventsPath, {
        taskId,
        expectedVerificationId: "v-1",
        minEventIndex: 1,
        allowedTmpRoot: allowedRoot,
      }),
    ).toBeNull();
    expect(
      findNewOwnedVerificationStartedEvent(eventsPath, {
        taskId,
        expectedVerificationId: "v-2",
        minEventIndex: 1,
        allowedTmpRoot: allowedRoot,
      }),
    ).toBeNull();

    // Appending valid v-2 event for THIS taskId matches at index 3
    fs.appendFileSync(
      eventsPath,
      `${JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-2",
          containerName: ownedContainer,
          snapshotName: "hargent-verify-snap-new2",
          childPid: 1004,
        },
      })}\n`,
      "utf8",
    );

    const matched = findNewOwnedVerificationStartedEvent(eventsPath, {
      taskId,
      expectedVerificationId: "v-2",
      minEventIndex: 1,
      allowedTmpRoot: allowedRoot,
    });
    expect(matched).toEqual({
      eventIndex: 3,
      verificationId: "v-2",
      containerName: ownedContainer,
      snapshotName: "hargent-verify-snap-new2",
      childPid: 1004,
    });
  });

  it("waitForOwnedVerificationRunning synchronizes strictly on owned event + mount + process token, fails fast on early CLI exit, and reports actionable timeout diagnostics", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-own-wait-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const stateDir = path.join(tmp, "state");
    const taskId = "t-20261224050000-aa11bb";
    const taskDir = path.join(stateDir, "tasks", taskId);
    const allowedRoot = path.join(taskDir, "shell-copies");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ taskId }), "utf8");

    const eventsPath = path.join(taskDir, "events.jsonl");
    const ownedContainer = "hargent-cli-00-aa11bb-verify-1234abcd";
    const snapName = "hargent-verify-snap-live4";
    const snapParent = path.join(allowedRoot, snapName);
    const snapWorkspace = path.join(snapParent, "workspace");
    fs.mkdirSync(snapWorkspace, { recursive: true });

    // Seed an earlier v-3 event that must be ignored when waiting for v-4 at minEventIndex=1
    fs.writeFileSync(
      eventsPath,
      `${JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-3",
          containerName: ownedContainer,
          snapshotName: "hargent-verify-snap-old3",
          childPid: 900,
        },
      })}\n`,
      "utf8",
    );

    // 1. Fails fast when CLI exits early (e.g., pre-verify WORKSPACE_DIVERGED exit 2)
    await expect(
      waitForOwnedVerificationRunning({
        stateDir,
        taskId,
        expectedVerificationId: "v-4",
        minEventIndex: 1,
        commandToken: "tok-early",
        timeoutMs: 5_000,
        pollIntervalMs: 15,
        getEarlyExit: () => ({
          code: 2,
          signal: null,
          stdout: "",
          stderr: '{"error":{"code":"WORKSPACE_DIVERGED"}}',
        }),
        inspectMountSource: () => "",
        inspectContainerProcesses: () => ({ ok: false, output: "" }),
      }),
    ).rejects.toThrow(/CLI exited early.*phase=waiting_for_verification_started.*exitCode=2.*WORKSPACE_DIVERGED/);

    // 2. Bounded timeout reports exact phase (checking_container_process) and last top snippet when token never appears
    fs.appendFileSync(
      eventsPath,
      `${JSON.stringify({
        type: "verification_started",
        details: {
          verificationId: "v-4",
          containerName: ownedContainer,
          snapshotName: snapName,
          childPid: 901,
        },
      })}\n`,
      "utf8",
    );

    await expect(
      waitForOwnedVerificationRunning({
        stateDir,
        taskId,
        expectedVerificationId: "v-4",
        minEventIndex: 1,
        commandToken: "tok-never-seen",
        timeoutMs: 120,
        pollIntervalMs: 20,
        inspectMountSource: () => snapWorkspace,
        inspectContainerProcesses: () => ({ ok: true, output: "PID CMD\n1 sleep 300\n" }),
      }),
    ).rejects.toThrow(/Timed out after 120ms.*phase=checking_container_process.*expectedVerificationId=v-4.*tok-never-seen/);

    // 3. Succeeds ONLY once owned event + owned mount + exact command token all align
    let mountPolls = 0;
    let topPolls = 0;
    const live = await waitForOwnedVerificationRunning({
      stateDir,
      taskId,
      expectedVerificationId: "v-4",
      minEventIndex: 1,
      commandToken: "tok-ready-4",
      timeoutMs: 2_000,
      pollIntervalMs: 15,
      inspectMountSource: () => {
        mountPolls += 1;
        return mountPolls >= 2 ? snapWorkspace : "/wrong/mount/workspace";
      },
      inspectContainerProcesses: () => {
        topPolls += 1;
        return topPolls >= 2
          ? { ok: true, output: "PID CMD\n12 node -e setTimeout -- tok-ready-4\n" }
          : { ok: true, output: "PID CMD\n1 sleep 300\n" };
      },
    });
    expect(mountPolls).toBeGreaterThanOrEqual(2);
    expect(topPolls).toBeGreaterThanOrEqual(2);
    expect(live).toEqual({
      taskId,
      eventIndex: 1,
      verificationId: "v-4",
      containerName: ownedContainer,
      snapshotName: snapName,
      snapshotParent: snapParent,
      childPid: 901,
    });
  });
});
