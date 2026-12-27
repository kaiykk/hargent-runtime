import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

it("loads the standalone Cordis entry and binds its startup receipt to this launch", async () => {
  const dir = "dist/dsh-plugin-bundle";
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const entry = "hargent-control-plane.mjs";
  const bytes = fs.readFileSync(path.join(dir, entry));
  expect(bytes.includes("node:sqlite")).toBe(false);
  expect(manifest).toEqual({
    version: JSON.parse(fs.readFileSync("package.json", "utf8")).version,
    entry,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-plugin-"));
  try {
    const file = path.join(tmp, entry);
    fs.writeFileSync(file, bytes);
    const plugin = await import(pathToFileURL(file).href);
    expect(plugin.name).toBe("hargent-control-plane");
    expect(plugin.apply).toBeTypeOf("function");

    const auditLogPath = path.join(tmp, "audit.jsonl");
    const baseCommit = "a".repeat(40);
    const config = { auditLogPath, baseCommit, enabled: true, enforcementMode: "advisory" };
    vi.stubEnv("AEH_PLUGIN_LAUNCH_ID", "test-launch-123");
    plugin.apply({ on() {} }, config);
    expect(JSON.parse(fs.readFileSync(auditLogPath, "utf8"))).toMatchObject({
      type: "plugin_loaded",
      launchId: "test-launch-123",
      pluginName: "hargent-control-plane",
      enabled: true,
      hostEnforcement: "advisory",
      capabilityEnforcement: {
        preToolDeny: "advisory", postToolTruncate: "advisory",
        turnStopRepairSteer: "advisory", residualCaveatRecord: "enforced",
      },
      baseCommit,
    });

    vi.stubEnv("AEH_PLUGIN_LAUNCH_ID", "");
    plugin.apply({ on() {} }, config);
    const records = fs.readFileSync(auditLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[1]).not.toHaveProperty("launchId");

    plugin.apply({ on() {} }, { ...config, enabled: false });
    const disabled = JSON.parse(fs.readFileSync(auditLogPath, "utf8").trim().split("\n").at(-1)!);
    expect(disabled).toMatchObject({
      enabled: false,
      capabilityEnforcement: {
        preToolDeny: "disabled", postToolTruncate: "disabled",
        turnStopRepairSteer: "disabled", residualCaveatRecord: "disabled",
      },
    });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("enforces pre-execute, post-execute and turn-stopping through the standalone bundle", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-plugin-hooks-"));
  try {
    const entry = "hargent-control-plane.mjs";
    const file = path.join(tmp, entry);
    fs.copyFileSync(path.join("dist/dsh-plugin-bundle", entry), file);
    const plugin = await import(pathToFileURL(file).href);
    const ws = path.join(tmp, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { encoding: "utf8" }).trim();
    fs.mkdirSync(path.join(ws, "docs"), { recursive: true });
    git("init", "-q");
    fs.writeFileSync(path.join(ws, "docs/CONTRIBUTING.md"), "Run pytest and `ruff check`. Disclose AI use.");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
    fs.writeFileSync(path.join(ws, "app.py"), "value = 1\n");

    const auditLogPath = path.join(tmp, "audit.jsonl");
    const config = { workspacePath: ws, baseCommit: git("rev-parse", "HEAD"), auditLogPath, enforcementMode: "enforced" };
    vi.stubEnv("AEH_PLUGIN_LAUNCH_ID", "hooks-launch");
    // No boot success if the host rejected any required listener.
    expect(() => plugin.apply({ on(event: string) {
      if (event === "agent/turn-stopping") throw new Error("unavailable hook");
    } }, config)).toThrow("unavailable hook");
    expect(fs.existsSync(auditLogPath)).toBe(false);

    type Hook = (...args: any[]) => Promise<any>;
    const hooks: Record<string, Hook> = {};
    plugin.apply({ on(event: string, fn: Hook) { hooks[event] = fn; } }, config);
    const events = () => fs.readFileSync(auditLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(events()[0]).toMatchObject({
      type: "plugin_loaded", launchId: "hooks-launch", baseCommit: config.baseCommit,
      capabilityEnforcement: {
        preToolDeny: "enforced", postToolTruncate: "enforced",
        turnStopRepairSteer: "enforced", residualCaveatRecord: "enforced",
      },
    });
    const agent = { steer: vi.fn() };
    const read = { agent, name: "read" };
    const allow = vi.fn(async () => ({ kind: "allow" }));
    const accept = async () => ({ kind: "accept" });
    const pre = hooks["tools/pre-execute"]!;
    const post = hooks["tools/post-execute"]!;
    const stop = hooks["agent/turn-stopping"]!;
    expect(await pre(read, allow)).toEqual({ kind: "allow" });
    const result = await post(read, { isError: false, content: [{ type: "text", text: "x".repeat(400_000) }] }, accept);
    expect(result.content[0].text).toContain("truncated");
    expect(result.additionalContexts[0].content[0].text).toContain("CONVERGENCE GATE");
    expect(await pre(read, allow)).toMatchObject({ kind: "deny", info: { code: "EXPLORATION_BUDGET_HARD_STOP" } });
    expect(allow).toHaveBeenCalledTimes(1);

    const run = async (command: string, output: string) => {
      const exec = { name: "bash", arguments: { command }, agent };
      expect(await pre(exec, allow)).toEqual({ kind: "allow" });
      await post(exec, { isError: false, value: { exitCode: 0, stdout: { text: output } } }, accept);
    };
    await run("pytest", "3 passed");
    await stop({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    const prompt = agent.steer.mock.calls[0]![0].content[0].text;
    expect(prompt).toContain("MISSING_VERIFICATION_QUALITY_LINT");
    expect(prompt).not.toContain("UNIT_TEST");
    expect(prompt).not.toContain("AI_DISCLOSURE");
    await run("ruff check .", "All checks passed!");
    await stop({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(events().filter(e => e.type === "evidence_observed").map(e => e.categories)).toEqual([["unit_test"], ["quality_lint"]]);
    expect(events().at(-1)).toMatchObject({ type: "delivery_audit_passed", repairRoundsUsed: 1 });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
