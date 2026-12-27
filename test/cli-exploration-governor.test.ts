import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DeliveryControlPlane } from "../packages/core/src/index.js";
import { computeCodeTreeDigest } from "../packages/cli/src/workspace-manager.js";
import {
  wrapToolsWithControlPlane,
  withBashTrace,
  ASSISTANT_SUMMARY_MAX_CHARS,
  resolveAgentTurnOutcome,
} from "../packages/cli/src/agent-driver.js";

function makeFakeTools(handlers?: {
  read?: () => string;
  bash?: (cmd: string) => string;
  edit?: () => string;
}): ToolDefinition<any, any, any>[] {
  const mk = (name: string, fn: (params: any) => string): ToolDefinition<any, any, any> =>
    ({
      name,
      label: name,
      description: name,
      parameters: {} as any,
      execute: async (_id: string, params: any) => ({
        content: [{ type: "text", text: fn(params) }],
        details: {},
      }),
    }) as any;

  return [
    mk("read", () => handlers?.read?.() ?? "small file"),
    mk("bash", (p) => handlers?.bash?.(String(p?.command ?? "")) ?? "ok"),
    mk("edit", () => handlers?.edit?.() ?? "edited"),
    mk("write", () => "written"),
  ];
}

describe("DeliveryControlPlane", () => {
  it("stays 100% silent on small focused tasks (<5 read turns and <70KB)", async () => {
    const events: Array<Record<string, unknown>> = [];
    let nowMs = 0;
    const gov = new DeliveryControlPlane({
      hostName: "cli", hostEnforcement: "enforced", policySources: {},
      wallTimeoutMs: 240_000,
      maxAgentTurns: 25,
      now: () => nowMs,
      onEvent: (_, d) => events.push(d),
    });
    const tools = new Map(wrapToolsWithControlPlane(makeFakeTools(), gov).map((t) => [t.name, t]));

    for (let turn = 1; turn <= 4; turn += 1) {
      gov.onAgentTurnStart(turn);
      nowMs += 5_000;
      const res = await tools.get("read")!.execute(`c${turn}`, {}, undefined, undefined, {} as any);
      expect((res.content[0] as any).text).toBe("small file");
    }
    expect(events).toHaveLength(0);
    expect(gov.getHandoffState().softNudgeFired).toBe(false);
    expect(gov.getHandoffState().hardGateCount).toBe(0);
  });

  it("triggers Stage 1 soft nudge, Stage 2 hard convergence cap, Round 11 hard stop, never truncates go test, and resets cleanly on edit", async () => {
    const events: Array<Record<string, unknown>> = [];
    let nowMs = 0;
    let bashCallsExecuted = 0;
    const gov = new DeliveryControlPlane({
      hostName: "cli", hostEnforcement: "enforced", policySources: {},
      wallTimeoutMs: 240_000,
      maxAgentTurns: 25,
      now: () => nowMs,
      onEvent: (_, d) => events.push(d),
    });
    const tools = new Map(
      wrapToolsWithControlPlane(
        makeFakeTools({
          read: () => "A".repeat(4_000),
          bash: (cmd) => {
            bashCallsExecuted += 1;
            if (cmd.includes("go test")) {
              return "ok  \tgithub.com/entireio/cli/cmd/entire/cli\t1.5s\n" + "T".repeat(3_000);
            }
            return "B".repeat(4_000);
          },
        }),
        gov,
      ).map((t) => [t.name, t]),
    );

    // Turns 1..4 silent
    for (let t = 1; t <= 4; t += 1) {
      gov.onAgentTurnStart(t);
      const r = await tools.get("read")!.execute(`r${t}`, {}, undefined, undefined, {} as any);
      expect((r.content[0] as any).text).not.toContain("HARGENT BUDGET NOTICE");
    }

    // Turn 5 -> Stage 1 Soft Nudge
    gov.onAgentTurnStart(5);
    const r5 = await tools.get("read")!.execute("r5", {}, undefined, undefined, {} as any);
    expect((r5.content[0] as any).text).toContain("[HARGENT BUDGET NOTICE]");
    expect(gov.getHandoffState().softNudgeFired).toBe(true);

    // Turns 6..7 silent (soft nudge emitted once)
    for (let t = 6; t <= 7; t += 1) {
      gov.onAgentTurnStart(t);
      const r = await tools.get("read")!.execute(`r${t}`, {}, undefined, undefined, {} as any);
      expect((r.content[0] as any).text).not.toContain("[HARGENT BUDGET NOTICE]");
    }

    // Turn 8 -> Stage 2 Hard Convergence Gate truncates broad read to <=1200 chars + notice
    gov.onAgentTurnStart(8);
    const r8 = await tools.get("read")!.execute("r8", {}, undefined, undefined, {} as any);
    const r8Text = (r8.content[0] as any).text as string;
    expect(r8Text).toContain("[HARGENT CONVERGENCE GATE]");
    expect(r8Text.length).toBeLessThan(2_200);

    // Verification command (`go test`) MUST NEVER be truncated even during Stage 2!
    const rTest = await tools
      .get("bash")!
      .execute("btest", { command: "go test -count=1 ./cmd/entire/cli" }, undefined, undefined, {} as any);
    const rTestText = (rTest.content[0] as any).text as string;
    expect(rTestText).toContain("ok  \tgithub.com/entireio/cli/cmd/entire/cli\t1.5s");
    expect(rTestText.length).toBeGreaterThan(3_000);

    // Turns 9, 10 -> Hard Gate; Turn 11 -> Hard Stop refuses executing broad bash without running tool
    gov.onAgentTurnStart(9);
    await tools.get("read")!.execute("r9", {}, undefined, undefined, {} as any);
    gov.onAgentTurnStart(10);
    await tools.get("read")!.execute("r10", {}, undefined, undefined, {} as any);
    const callsBeforeStop = bashCallsExecuted;
    gov.onAgentTurnStart(11);
    const r11 = await tools
      .get("bash")!
      .execute("b11", { command: "grep -rn foo ." }, undefined, undefined, {} as any);
    expect((r11.content[0] as any).text).toContain("[HARGENT CONVERGENCE GATE — HARD STOP]");
    expect(bashCallsExecuted).toBe(callsBeforeStop); // tool was NOT executed!

    // Editing resets read-only streak and unlocks Stage 3 delivery notice when wall time >= 55%
    gov.onAgentTurnStart(12);
    nowMs = 140_000; // 58% of 240s
    const rEdit = await tools.get("edit")!.execute("e12", {}, undefined, undefined, {} as any);
    expect((rEdit.content[0] as any).text).toContain("[HARGENT DELIVERY NOTICE]");
    expect(gov.getHandoffState().hasMutatedThisTurn).toBe(true);
    expect(gov.getHandoffState().readOnlyAgentTurns).toBe(0);
    expect(gov.getHandoffState().deliveryNudgeFired).toBe(true);
  });

  it("reports thrown bash failures exactly once before rethrowing the original exception", async () => {
    const plane = new DeliveryControlPlane({
      hostName: "cli", hostEnforcement: "enforced", policySources: {},
      wallTimeoutMs: 60_000, maxAgentTurns: 10,
    });
    const after = vi.spyOn(plane, "afterTool");
    const error = new Error("3 passed\nCommand exited with code 7");
    const tools = wrapToolsWithControlPlane(makeFakeTools({ bash: () => { throw error; } }), plane);
    const bash = tools.find(tool => tool.name === "bash")!;
    await expect(bash.execute("failure", { command: "pytest" }, undefined, undefined, {} as any)).rejects.toBe(error);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "bash", isError: true, exitCode: 7, outputText: error.message,
    }));
    expect(plane.evidence.getFreshnessReport(["unit_test"]).failedCategories).toEqual(["unit_test"]);
  });

  it.each([["broken-link", "DELETED"], ["fifo", ""]])("hashes a %s with the Trace v2 payload", (name, payload) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-trace-"));
    try {
      const file = path.join(dir, name);
      if (name === "fifo") execFileSync("mkfifo", [file]);
      else fs.symlinkSync("missing", file);
      const expected = crypto.createHash("sha256").update(`F:${name}\0${payload}\0`).digest("hex");
      expect(computeCodeTreeDigest(dir)).toBe(expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])("traces return and throw across byte edits, staging and commits with enabled=%s", async enabled => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hargent-trace-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
      git("init", "-q");
      fs.mkdirSync(path.join(dir, "src", ".Git"), { recursive: true });
      fs.mkdirSync(path.join(dir, "node_modules"));
      fs.writeFileSync(path.join(dir, "src", ".Git", "ignored"), "ignore");
      fs.writeFileSync(path.join(dir, "node_modules", "ignored"), "ignore");
      fs.symlinkSync("src/data", path.join(dir, "link"));
      const file = path.join(dir, "src", "data");
      const digest = (byte: number) => crypto.createHash("sha256").update("F:link\0L:src/data\0F:src/data\0")
        .update(Buffer.from([byte, 0])).digest("hex");
      const plane = new DeliveryControlPlane({
        enabled, hostName: "cli", hostEnforcement: "enforced", policySources: {}, wallTimeoutMs: 60_000, maxAgentTurns: 10,
      });
      const raw = makeFakeTools({ bash: command => {
        if (command === "fail") {
          fs.writeFileSync(file, Buffer.from([255]));
          throw Object.assign(new Error("failed"), { exitCode: 7 });
        }
        return "ok";
      } });
      const tool = withBashTrace(wrapToolsWithControlPlane(raw, plane).find(t => t.name === "bash")!, dir);
      const run = (command: string) => tool.execute(command, { command }, undefined, undefined, {} as any);
      fs.writeFileSync(file, Buffer.from([0]));
      expect((await run("clean")).details).toEqual({ exitCode: 0, workspace_digest: digest(0) });
      expect(await run("fail")).toMatchObject({ isError: true, details: { exitCode: 7, workspace_digest: digest(255) } });
      git("add", "link", "src/data");
      expect((await run("staged")).details.workspace_digest).toBe(digest(255));
      git("-c", "user.name=Test", "-c", "user.email=test@example.local", "commit", "-qm", "save");
      expect((await run("committed")).details.workspace_digest).toBe(digest(255));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("can be cleanly disabled via enabled=false for A/B ablation", async () => {
    const gov = new DeliveryControlPlane({
      hostName: "cli", hostEnforcement: "enforced", policySources: {},
      wallTimeoutMs: 60_000,
      maxAgentTurns: 10,
      enabled: false,
    });
    const tools = new Map(wrapToolsWithControlPlane(makeFakeTools(), gov).map((t) => [t.name, t]));
    for (let t = 1; t <= 12; t += 1) {
      gov.onAgentTurnStart(t);
      const r = await tools.get("read")!.execute(`r${t}`, {}, undefined, undefined, {} as any);
      expect((r.content[0] as any).text).toBe("small file");
    }
    expect(gov.getHandoffState().softNudgeFired).toBe(false);
    expect(gov.getHandoffState().hardStopRefusals).toBe(0);
  });

  it("gives at least one Stage 2 warning turn on huge parallel reads before Hard Stop fires on the next turn", async () => {
    let readExecs = 0;
    const gov = new DeliveryControlPlane({
      hostName: "cli", hostEnforcement: "enforced", policySources: {},
      wallTimeoutMs: 240_000,
      maxAgentTurns: 25,
    });
    const tools = new Map(
      wrapToolsWithControlPlane(
        makeFakeTools({
          read: () => {
            readExecs += 1;
            return "X".repeat(120_000);
          },
        }),
        gov,
      ).map((t) => [t.name, t]),
    );

    // Turn 1: two huge reads (240 KB > 1.6 * 130 KB) both complete with Stage 2 warning, no premature hard stop
    gov.onAgentTurnStart(1);
    const a = await tools.get("read")!.execute("a", {}, undefined, undefined, {} as any);
    const b = await tools.get("read")!.execute("b", {}, undefined, undefined, {} as any);
    expect((a.content[0] as any).text).not.toContain("HARD STOP");
    expect((b.content[0] as any).text).toContain("[HARGENT CONVERGENCE GATE]");
    expect((b.content[0] as any).text).not.toContain("HARD STOP");
    expect(readExecs).toBe(2);

    // Turn 2: ignoring Stage 2 triggers Hard Stop without executing read
    gov.onAgentTurnStart(2);
    const c = await tools.get("read")!.execute("c", {}, undefined, undefined, {} as any);
    expect((c.content[0] as any).text).toContain("[HARGENT CONVERGENCE GATE — HARD STOP]");
    expect(readExecs).toBe(2);
  });
});

describe("resolveAgentTurnOutcome (Wave 4 CLI regressions)", () => {
  it("preserves full ~4KB structured handover reports without middle-truncating sections", () => {
    const longRootCause = "## Root causes identified\n" + "- Detail line explaining code path and call sites.\n".repeat(25);
    const changesSection =
      "\n## Changes\n- Updated `cmd/entire/cli/agent/geminicli/gemini.go` and `cmd/entire/cli/rewind.go`.\n" +
      "- Added unit tests for Gemini session resolution and UUID extraction.\n".repeat(10);
    const verifySection =
      "\n## Verification\n- Ran `go test -count=1 ./cmd/entire/cli ./cmd/entire/cli/strategy` -> 675 tests passed.\n";
    const caveatsSection =
      "\n## Caveats\n" +
      "- Existing orphan files from older runs are not auto-deleted; timestamp parsing falls back to mtime.\n".repeat(8);
    const fullHandover = `${longRootCause}${changesSection}${verifySection}${caveatsSection}`;
    expect(fullHandover.length).toBeGreaterThan(2_800);
    expect(fullHandover.length).toBeLessThan(ASSISTANT_SUMMARY_MAX_CHARS);

    const outcome = resolveAgentTurnOutcome({
      newViolations: 0,
      localStopReason: null,
      localRequestCapHit: false,
      gatewayRequestCount: 18,
      lastAssistantStopReason: "stop",
      finalAssistantText: fullHandover,
    });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.assistantSummary).toBe(fullHandover.trim());
    expect(outcome.assistantSummary).not.toContain("truncated");
  });

  it("refuses to mark stopReason=length (max_tokens exhaustion with empty or partial text) as completed", () => {
    const emptyLength = resolveAgentTurnOutcome({
      newViolations: 0,
      localStopReason: null,
      localRequestCapHit: false,
      gatewayRequestCount: 12,
      lastAssistantStopReason: "length",
      finalAssistantText: "",
    });
    expect(emptyLength.stopReason).toBe("error");
    expect(emptyLength.errorCategory).toBe("model_error");
    expect(emptyLength.errorMessage).toContain('stopReason="length"');
    expect(emptyLength.errorMessage).toContain("before emitting any visible assistant text");

    const partialLength = resolveAgentTurnOutcome({
      newViolations: 0,
      localStopReason: null,
      localRequestCapHit: false,
      gatewayRequestCount: 12,
      lastAssistantStopReason: "length",
      finalAssistantText: "Partial cut-off diagnosis...",
    });
    expect(partialLength.stopReason).toBe("error");
    expect(partialLength.errorCategory).toBe("model_error");
    expect(partialLength.errorMessage).toContain("terminated early at max_tokens");
  });
});
