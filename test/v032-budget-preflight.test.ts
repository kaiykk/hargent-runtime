import fs from "node:fs";
import { expect, it } from "vitest";
import { actualNano, hasCompleteUsage, parseUsageObject, reserveNano, standardRates, type Usage } from "../packages/core/src/index.js";
import { DurableActions } from "../packages/cli/src/durable-actions.js";
import { suppressRetry } from "../packages/cli/src/agent-driver.js";

import { base, gateway, ledger, ok, packet, sizes } from "./v032-budget-fixture.js";
const zero = { cacheHitTokens: 0, cacheMissTokens: 0, outputTokens: 0 };
const reservation = (reserveUpperBoundUsd: number, requestSeq = 1) => ({ requestId: String(requestSeq), requestSeq,
  reservedAt: new Date().toISOString(), wallElapsedSec: 0, reserveUpperBoundUsd });

it.each(sizes)("rewrites %i B max=%i and rejects one extra byte",
  async (raw, max, sent, expected) => {
    const g = await gateway(ok, expected);
    expect((await g.post(packet(raw, max))).status).toBe(200);
    const wire = g.bodies[0]!;
    expect(Buffer.byteLength(wire)).toBe(sent);
    expect(g.reserved[0]).toMatchObject({ requestBytes: sent, reserveUpperBoundUsd: expected, effectiveMaxOutputTokens: 32768 });
    const denied = await g.post(packet(raw + 1, max));
    expect(denied.status).toBe(422);
    expect(await denied.json()).toMatchObject({ error: { code: "LOCAL_BUDGET_CAP_EXCEEDED" } });
    expect(g.bodies).toHaveLength(1);
    expect(g.project().reservedRequestsCount).toBe(1);
  });

it("compares sums in 1e-8 USD and clamps only to immutable or stricter ceilings", () => {
  const g = ledger();
  expect(g.reserveRequest(reservation(.0667106))).toBeUndefined();
  const before = fs.readFileSync(g.store.getLogPath(g.id));
  expect(g.reserveRequest(reservation(.13328941, 2))).toBe("paused_budget_limit");
  expect(g.store.reserveRequest(g.id, reservation(.1332894, 2), { maxCostUsd: .19999999 })).toBe("paused_budget_limit");
  expect(fs.readFileSync(g.store.getLogPath(g.id))).toEqual(before);
  expect(g.store.remainingBudget(g.id, { maxCostUsd: .3, maxOutputTokens: 50000 }))
    .toMatchObject({ maxCostUsd: .2, maxOutputTokens: 32768, remainingCostUsd: .1332894 });
  expect(g.reserveRequest(reservation(.1332894, 2))).toBeUndefined();
  expect(g.project().committedCostNano).toBe(20000000);
  expect(actualNano({ ...zero, cacheHitTokens: 1 })).toBe(1);
  expect(actualNano({ ...zero, cacheHitTokens: 1, outputTokens: 5 },
    { cacheHitUsd: .0049995, cacheMissUsd: 0, outputUsd: 1e-7 })).toBe(1);
  expect(() => reserveNano(1, 2, { ...standardRates, cacheHitUsd: NaN })).toThrow();
  expect(() => reserveNano(1, 2, { ...standardRates, outputUsd: -1 })).toThrow();
});

it("injects a missing bound, respects max_completion_tokens and refuses invalid or unbounded costs", async () => {
  const g = await gateway(ok);
  for (const cap of [undefined, 0, .9, -10, "5", 100, 384000]) {
    const response = await g.post(JSON.stringify({ ...base, max_completion_tokens: cap, request_attempt_id: "caller" }));
    expect(response.status).toBe(cap === undefined || cap === 100 || cap === 384000 ? 200 : 422);
  }
  expect(g.bodies.map(body => JSON.parse(body))).toEqual([{ ...base, max_tokens: 32768 },
    { ...base, max_completion_tokens: 100 }, { ...base, max_completion_tokens: 32768 }]);
  const strict = await gateway(ok, .2, false);
  const refused = await strict.post(JSON.stringify(base));
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({ error: { code: "UNBOUNDED_REQUEST_COST" } });
  expect(strict.reserved).toHaveLength(0);
  const raw = JSON.stringify({ ...base, max_tokens: 100 }, null, 2);
  await strict.post(raw);
  expect(strict.bodies).toEqual([raw]);
});

it("drains late split usage after the consumer cancels at DONE, admitting the next packet", async () => {
  const g = await gateway((res, n) => {
    if (n > 1) return ok(res);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: [DONE]\n\n");
    setTimeout(() => res.write('data: {"usage":{"prompt_tokens":6699,"prompt_cache_hit_tokens":'), 20);
    setTimeout(() => res.end('33,"completion_tokens":0}}\n\n'), 50);
  });
  const first = await g.post(packet(200000));
  const reader = first.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("[DONE]");
  await reader.cancel();
  expect((await g.post(packet(210000))).status).toBe(200);
  expect(g.settled[0]).toMatchObject({ budgetOutcome: "settled", actualCostUsd: .002 });
  expect(g.project().committedCostNano).toBe(200000);
  expect(g.bodies).toHaveLength(2);
});

it("never uses the historical 338816 B estimate to veto a compressed 200000 B packet", async () => {
  const g = await gateway(res => res.end(JSON.stringify({ usage: { prompt_tokens: 300000, completion_tokens: 0 } })));
  await g.post(packet(338816));
  expect(g.gw.estimatedNextReserveUsd(0)).toBeGreaterThan(.11);
  expect(g.store.remainingBudget(g.id).remainingCostUsd).toBe(.11);
  expect((await g.post(packet(200000))).status).toBe(200);
  expect(g.bodies).toHaveLength(2);
});

it.each(["5xx", "broken", "missing", "contradiction", "crash"])("retains the full %s reserve across pause and resume", async mode => {
  const g = await gateway(res => {
    if (mode === "5xx") { res.writeHead(503); res.end(); return; }
    if (mode === "broken") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n');
      setTimeout(() => res.destroy(), 10);
      return;
    }
    res.end(mode === "missing" ? "{}" : JSON.stringify({ usage: { prompt_tokens: 10, input_tokens: 11, completion_tokens: 0 } }));
  });
  if (mode === "crash") g.reserveRequest(reservation(.1332894));
  else {
    await (await g.post(packet(312714))).text().catch(() => undefined);
    await g.gw.waitForPendingSettlements();
    expect(g.settled[0]?.budgetOutcome).toBe("pending_conservative");
  }
  g.store.append(g.id, { type: "TURN_ENDED", status: "paused" });
  g.store.append(g.id, { type: "TASK_PAUSED", reason: "paused_signal" });
  g.resume();
  expect(g.project().committedCostNano).toBe(13328940);
  expect(g.reserveRequest(reservation(.06671061, 2))).toBe("paused_budget_limit");
  if (mode === "crash") {
    expect(g.project().unsettledCosts.size).toBe(1);
    const info = { requestId: "1", requestSeq: 2, durationMs: 20, settledAt: new Date().toISOString(),
      actualCostUsd: .002, budgetOutcome: "settled" as const };
    g.settleRequest(info);
    expect(g.project().committedCostNano).toBe(13328940);
    g.settleRequest({ ...info, requestSeq: 1 });
    expect(g.project().committedCostNano).toBe(200000);
  }
});

it.each(["BUDGET_EXCEEDED", "RUN_REQUEST_LIMIT_EXCEEDED", "TASK_BUDGET_EXCEEDED",
  "STAGE_BUDGET_EXCEEDED", "PROJECT_BUDGET_EXCEEDED", "RETRY_RESERVE_PROTECTED"])(
  "latches %s before any retry reaches reservation", async code => {
    const g = await gateway(res => {
      res.writeHead(429);
      res.end(code === "BUDGET_EXCEEDED" ? code : JSON.stringify({ error: { message: code + "[run]: rejected" } }));
    });
    expect((await g.post(packet(512))).status).toBe(429);
    const failure = g.gw.getDeterministicBudgetFailure();
    expect(failure).toMatchObject({ status: 429, category: "upstream_budget_exceeded", deterministicBudgetRejection: true });
    for (const dynamic of [false, true]) expect(suppressRetry(failure, dynamic)).toBe(true);
    const retry = await g.post(packet(513));
    expect(retry.status).toBe(422);
    expect(await retry.json()).toMatchObject({ error: { code: "DETERMINISTIC_BUDGET_REJECTED" } });
    expect(g.rejections).toEqual(["upstream_budget_exceeded"]);
    expect(g.reserved).toHaveLength(1);
    expect(g.bodies).toHaveLength(1);
    expect(g.project().committedCostNano).toBe(0);
  });

it.each(["not a BUDGET_EXCEEDED error", "TASK_BUDGET_EXCEEDED_RETRYABLE", "Rate limit exceeded"])(
  "keeps status-prefixed 429s retryable for %s", async message => {
    const g = await gateway((res, n) => {
      res.writeHead(429);
      res.end(n === 1 ? JSON.stringify({ error: { message: "HTTP 429: " + message } }) : "429: " + message);
    });
    for (const dynamic of [false, true]) {
      expect((await g.post(packet(512))).status).toBe(429);
      const failure = g.gw.getLastUpstreamFailure();
      expect(failure).toMatchObject({ category: "upstream_rate_limit", deterministicBudgetRejection: false });
      expect(suppressRetry(failure, dynamic)).toBe(false);
      expect(g.gw.getDeterministicBudgetFailure()).toBeUndefined();
    }
    expect(g.rejections).toHaveLength(0);
  });

it("leaves other 429s retryable and releases zero-charge HTTP failures", async () => {
  const codes = [429, 400, 401, 403, 404, 405, 422];
  const g = await gateway((res, n) => {
    res.writeHead(codes[n - 1]!);
    res.end(JSON.stringify({ error: { code: "BUDGET_EXCEEDED_SOON", message: "RATE_LIMIT: not TASK_BUDGET_EXCEEDED" } }));
  });
  for (const code of codes) {
    expect((await g.post(packet(512))).status).toBe(code);
    if (code === 429) {
      expect(g.gw.getLastUpstreamFailure()).toMatchObject({ category: "upstream_rate_limit", deterministicBudgetRejection: false });
      expect(suppressRetry(g.gw.getLastUpstreamFailure())).toBe(false);
    }
    expect(g.settled.at(-1)).toMatchObject({ budgetOutcome: "zero_charge", actualCostUsd: 0 });
    expect(g.project().committedCostNano).toBe(0);
  }
});

it("releases a confirmed pre-connect failure", async () => {
  const g = await gateway(ok);
  await new Promise<void>(resolve => g.server.close(() => resolve()));
  expect((await g.post(packet(512))).status).toBe(502);
  expect(g.settled[0]).toMatchObject({ budgetOutcome: "zero_charge", actualCostUsd: 0 });
});

it("bounds the wait on a missing EOF and conservatively settles an interrupted drain", async () => {
  const g = await gateway(res => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  });
  const reader = (await g.post(packet(512))).body!.getReader();
  await reader.read();
  await reader.cancel();
  await g.gw.waitForPendingSettlements(10);
  expect(g.settled).toHaveLength(0);
  await g.gw.stop();
  expect(g.settled[0]?.budgetOutcome).toBe("pending_conservative");
  expect(g.project().committedCostNano).toBe(reserveNano(512, 32768));
}, 8000);

it("requires a complete snapshot and rejects malformed counts, contradictions and decreasing output", () => {
  for (const frame of [{ prompt_tokens: 5, total_tokens: 99 }, { prompt_tokens: -1 }, { input_tokens: 1.2 },
    { prompt_tokens: 1, cache_hit: 2 }, { cache_miss: 1 }, { prompt_tokens: "1" },
    { prompt_tokens: 5, prompt_cache_miss_tokens: 6 }, { prompt_tokens: 5, cache_creation_input_tokens: 3 }]) {
    const acc: Usage = { ...zero };
    parseUsageObject("openai-completions", { usage: { completion_tokens: 0, ...frame } }, acc);
    parseUsageObject("openai-completions", { usage: { completion_tokens: 1, prompt_tokens: 5 } }, acc);
    expect(hasCompleteUsage("openai-completions", acc, false)).toBe(false);
  }
  const acc: Usage = { ...zero };
  parseUsageObject("anthropic-messages", { type: "message_start", message: { usage: {
    input_tokens: 12, cache_creation_input_tokens: 5, cache_read_input_tokens: 4, output_tokens: 1 } } }, acc);
  expect(hasCompleteUsage("anthropic-messages", acc, false)).toBe(false);
  parseUsageObject("anthropic-messages", { usage: { output_tokens: 7 } }, acc);
  expect(hasCompleteUsage("anthropic-messages", acc, true)).toBe(false);
  parseUsageObject("anthropic-messages", { type: "message_stop" }, acc);
  expect(hasCompleteUsage("anthropic-messages", acc, true)).toBe(true);
  expect(acc).toMatchObject({ cacheHitTokens: 4, cacheMissTokens: 17, outputTokens: 7 });
  parseUsageObject("anthropic-messages", { usage: { output_tokens: 6 } }, acc);
  expect(hasCompleteUsage("anthropic-messages", acc, true)).toBe(false);
});

it("retains the cursor before an assistant or with pending tools and still rejects a corrupt session", () => {
  const { store, task, project } = ledger();
  const actions = new DurableActions(store, task);
  expect(actions.syncTurn(true)).toBeUndefined();
  expect(() => actions.syncTurn()).toThrow();
  const write = (message: object) => fs.appendFileSync(task.piSessionFile, JSON.stringify({ type: "message", message }) + "\n");
  write({ role: "user", content: "fixture" });
  expect(actions.syncTurn(true)).toBeUndefined();
  expect(() => actions.syncTurn()).toThrow("Missing or incomplete");
  write({ role: "assistant", content: [{ type: "toolCall", id: "t", name: "read" }] });
  expect(actions.syncTurn(true)).toBeUndefined();
  expect(project().lastPiCheckpointOffset).toBe(0);
  write({ role: "toolResult", toolCallId: "t", toolName: "read" });
  expect(actions.syncTurn(true)).toBe(fs.statSync(task.piSessionFile).size);
  fs.appendFileSync(task.piSessionFile, "broken\n");
  for (const paused of [true, false]) expect(() => actions.syncTurn(paused)).toThrow("Invalid Pi session");
});
