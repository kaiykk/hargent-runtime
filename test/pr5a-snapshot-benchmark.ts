// Deliberately independent of Vitest so the same compiled driver runs on the Linux VM host.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createIsolatedBashOperations, type StartSandboxOptions } from "../packages/cli/src/docker-sandbox.js";

export function tree(root: string, excludeModules = false) {
  const hash = createHash("sha256");
  let files = 0;
  function visit(rel: string) {
    const abs = path.join(root, rel);
    const stat = fs.lstatSync(abs);
    hash.update(JSON.stringify([rel, stat.mode])).update("\0");
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(abs).sort()) {
        if (excludeModules && !rel && entry === "node_modules") continue;
        visit(path.join(rel, entry));
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(fs.readlinkSync(abs)).update("\0");
    } else {
      files++;
      hash.update(String(stat.size)).update("\0").update(fs.readFileSync(abs));
    }
  }
  visit("");
  return { files, sha256: hash.digest("hex") };
}

export function hashes(ws: string) {
  return { source: tree(ws, true), deps: tree(path.join(ws, "node_modules")) };
}

const modes = ["legacy", "auto", "forced"] as const;
type Mode = typeof modes[number];
type Timing = Parameters<NonNullable<StartSandboxOptions["onPhaseTiming"]>>[0];
type Sample = Timing & { round: number; mode: Mode; copyCleanupMs: number };

function summarize(samples: Sample[], mode: Mode) {
  const rows = samples.filter(row => row.mode === mode);
  assert.equal(rows.length, 3);
  const median = (key: keyof Timing | "copyCleanupMs") => rows.map(row => row[key]).sort((a, b) => a - b)[1]!;
  // Use the median of paired measurements for each total, never a sum of medians.
  return { mode, copyMs: median("copyMs"), startMs: median("startMs"), execMs: median("execMs"),
    stopCleanupMs: median("stopCleanupMs"), totalMs: median("totalMs"),
    cleanupMs: median("cleanupMs"), copyCleanupMs: median("copyCleanupMs") };
}

export async function runSnapshotBenchmark(workspacePath: string, snapshotRoot: string, image: string) {
  fs.writeFileSync(path.join(workspacePath, "probe.test.ts"), `
    import { it, expect } from "vitest";
    import { writeFileSync } from "node:fs";
    it("writes local cache", () => {
      writeFileSync("node_modules/.cache/probe", "ok");
      expect(1 + 1).toBe(2);
    });`);
  fs.writeFileSync(path.join(workspacePath, "probe.test.mjs"), 'import test from "node:test"; test("ok", () => {});');
  const command = "mkdir -p node_modules/.cache && node --test probe.test.mjs" +
    " && ./node_modules/.bin/tsc --noEmit --skipLibCheck --module nodenext probe.test.ts" +
    " && ./node_modules/.bin/vitest run probe.test.ts && test -s node_modules/.cache/probe";
  const before = hashes(workspacePath);
  assert(before.deps.files >= 17000);
  console.log("PR5A-IO before", JSON.stringify(before));
  const samples: Sample[] = [];
  // Rotate the first position so every strategy runs first, second and last once.
  for (let round = 0; round < 3; round++) {
    for (const mode of [...modes.slice(round), ...modes.slice(0, round)]) {
      let output = "";
      const timings: Timing[] = [];
      const ops = createIsolatedBashOperations({
        taskId: "large", workspacePath, snapshotRoot, image,
        disableCow: mode !== "auto", disableDependencyMount: mode === "legacy",
        onSnapshot(dir, copyMs) {
          assert(copyMs > 0);
          const entries = fs.readdirSync(path.join(dir, "node_modules/.pnpm"));
          if (mode === "legacy") assert(entries.length > 0);
          else assert.deepEqual(entries, []);
        },
        onPhaseTiming(timing) { timings.push(timing); },
      });
      const result = await ops.exec(command, "/workspace", { onData: data => { output += data.toString(); } });
      assert.equal(result.exitCode, 0, output);
      assert(output.includes("1 passed"), output);
      assert.deepEqual(fs.readdirSync(snapshotRoot), []);
      assert.deepEqual(hashes(workspacePath), before);
      assert.equal(timings.length, 1);
      const timing = timings[0]!;
      const { copyMs, startMs, execMs, stopCleanupMs, totalMs, cleanupMs } = timing;
      assert(Object.values(timing).every(ms => Number.isFinite(ms) && ms > 0));
      assert(cleanupMs < stopCleanupMs);
      assert(Math.abs(totalMs - (copyMs + startMs + execMs + stopCleanupMs)) < 0.001);
      const sample = { round: round + 1, mode, ...timing, copyCleanupMs: copyMs + cleanupMs };
      samples.push(sample);
      console.log("PR5A-IO sample", JSON.stringify(sample));
    }
  }
  const baseline = summarize(samples, "legacy");
  const medians = modes.map(mode => {
    const row = summarize(samples, mode);
    const result = { ...row, speedup: baseline.totalMs / row.totalMs,
      copyCleanupSpeedup: baseline.copyCleanupMs / row.copyCleanupMs };
    console.log("PR5A-IO median", JSON.stringify(result));
    return result;
  });
  console.log("PR5A-IO after", JSON.stringify(hashes(workspacePath)));
  return { samples, medians };
}
