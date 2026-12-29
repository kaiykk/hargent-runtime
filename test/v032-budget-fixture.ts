import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { TaskStore, validateUpstreamConfig, type RequestReservation, type RequestSettlement, type TaskRecord } from "../packages/core/src/index.js";
import { CliRestrictedGateway } from "../packages/cli/src/restricted-gateway.js";

const model = "deepseek-flash";
export const base = { model, thinking: { type: "enabled" }, reasoning_effort: "max", messages: [] };
export function packet(size: number, max_tokens = 32768) {
  const obj = { ...base, max_tokens, padding: "例" };
  return JSON.stringify({ ...obj, padding: obj.padding + "x".repeat(size - Buffer.byteLength(JSON.stringify(obj))) });
}

export function ledger(maxCostUsd = .2) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v032-"));
  const store = new TaskStore(dir), id = "example";
  const lock = store.acquireTaskLock(id, "turn");
  onTestFinished(() => { store.releaseTaskLock(lock); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = { taskId: id, workspacePath: dir, status: "created", requirements: [], verifications: [], turns: [], notes: [],
    localBudget: { maxCostUsd, maxRequests: 100, maxWallSec: 600, maxOutputTokens: 32768 },
    piSessionFile: store.getPiSessionPath(id) } as unknown as TaskRecord;
  store.append(id, { type: "TASK_CREATED", task });
  const resume = () => store.append(id, { type: "TURN_STARTED", upstreamMode: "local_test_gateway", pid: process.pid, resume: true });
  resume();
  const project = () => store.project(id);
  const reserveRequest = (reservation: RequestReservation) => store.reserveRequest(id, reservation);
  const settleRequest = (info: RequestSettlement) => { store.append(id, { type: "REQUEST_SETTLED", ...info }); };
  return { store, id, task, project, reserveRequest, settleRequest, resume };
}

export async function gateway(reply: (res: http.ServerResponse, count: number) => void, maxCostUsd = .2, clamp = true) {
  const bodies: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    bodies.push(Buffer.concat(chunks).toString());
    reply(res, bodies.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback");
  const upstream = validateUpstreamConfig({ upstreamUrl: "http://127.0.0.1:" + address.port, apiKey: "fixture-local", allowLocalUpstream: true });
  const state = ledger(maxCostUsd);
  const reserved: RequestReservation[] = [], settled: RequestSettlement[] = [];
  const rejections: string[] = [];
  const gw = new CliRestrictedGateway({ upstream, maxCostUsd, maxOutputTokens: clamp ? 32768 : undefined,
    reserveRequest: info => { reserved.push(info); return state.reserveRequest(info); },
    settleRequest: info => { settled.push(info); state.settleRequest(info); },
    onDeterministicBudgetRejection: failure => rejections.push(failure.category) });
  await gw.start();
  onTestFinished(async () => { await gw.stop(); server.closeAllConnections(); server.close(); });
  const post = (body: string) => fetch(gw.getOpenAIBaseUrl() + "/chat/completions", {
    method: "POST", body, headers: { authorization: "Bearer " + gw.getBridgeToken() },
  });
  return { ...state, gw, reserved, settled, bodies, rejections, post, server };
}

export const ok = (res: http.ServerResponse) => res.end(JSON.stringify({ usage: { prompt_tokens: 0, completion_tokens: 0 } }));

export const sizes = [[15024, 32768, 15024, .04398240], [312714, 32768, 312714, .13328940],
  [312714, 384000, 312713, .13328910]] as const;
