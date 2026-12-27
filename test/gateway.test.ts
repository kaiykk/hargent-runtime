import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { CliRestrictedGateway, type GatewayAuditEvent } from "../packages/cli/src/restricted-gateway.js";

describe("CliRestrictedGateway SSE terminal graceful drain", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("drains upstream to clean EOF when downstream closes immediately after SSE terminal chunk (data: [DONE], message_stop, OpenAI final usage)", async () => {
    type TerminalScenario = {
      name: string;
      path: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
      initialChunks: string[];
      terminalChunk: string;
      destroyOnSubstring: string;
      trailingChunkBeforeEof?: string;
    };

    const scenarios: TerminalScenario[] = [
      {
        name: "openai-done",
        path: "/v1/chat/completions",
        headers: { "content-type": "application/json" },
        body: {
          model: "deepseek-flash",
          stream: true,
          thinking: { type: "enabled" },
          reasoning_effort: "max",
          messages: [{ role: "user", content: "hi" }],
        },
        initialChunks: [
          `data: ${JSON.stringify({
            id: "cmpl-done",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
            usage: null,
          })}\n\n`,
        ],
        terminalChunk: "data: [DONE]\n\n",
        destroyOnSubstring: "data: [DONE]",
      },
      {
        name: "anthropic-message-stop",
        path: "/anthropic/v1/messages",
        headers: { "content-type": "application/json" },
        body: {
          model: "deepseek-flash",
          stream: true,
          thinking: { type: "enabled" },
          output_config: { effort: "max" },
          messages: [{ role: "user", content: "hi" }],
        },
        initialChunks: [
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: { id: "msg-stop-1", usage: { input_tokens: 100 } },
          })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            usage: { output_tokens: 25 },
          })}\n\n`,
        ],
        terminalChunk: 'event: message_stop\ndata: {"type": "message_stop"}\n\n',
        destroyOnSubstring: '"message_stop"',
      },
      {
        name: "openai-final-usage",
        path: "/v1/chat/completions",
        headers: { "content-type": "application/json" },
        body: {
          model: "deepseek-flash",
          stream: true,
          thinking: { type: "enabled" },
          reasoning_effort: "max",
          messages: [{ role: "user", content: "hi" }],
        },
        initialChunks: [
          `data: ${JSON.stringify({
            id: "cmpl-usage",
            choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }],
            usage: null,
          })}\n\n`,
        ],
        terminalChunk: `data: ${JSON.stringify({
          id: "cmpl-usage",
          choices: [],
          usage: { prompt_tokens: 120, completion_tokens: 42 },
        })}\n\n`,
        destroyOnSubstring: '"completion_tokens":42',
        trailingChunkBeforeEof: "data: [DONE]\n\n",
      },
    ];

    for (const scenario of scenarios) {
      let endedCleanly = false;
      let sawReqAborted = false;
      let sawPrematureResClose = false;
      let resolveUpstreamFinished!: () => void;
      const upstreamFinished = new Promise<void>((resolve) => {
        resolveUpstreamFinished = resolve;
      });

      const upstream = http.createServer((req, res) => {
        req.on("aborted", () => {
          sawReqAborted = true;
        });
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          for (const chunk of scenario.initialChunks) {
            res.write(chunk);
          }
          res.write(scenario.terminalChunk);

          const eofTimer = setTimeout(() => {
            if (res.destroyed || res.writableEnded) {
              sawPrematureResClose = true;
              resolveUpstreamFinished();
              return;
            }
            if (scenario.trailingChunkBeforeEof) {
              res.write(scenario.trailingChunkBeforeEof);
            }
            res.end(() => {
              endedCleanly = true;
              resolveUpstreamFinished();
            });
          }, 50);

          res.on("close", () => {
            if (!res.writableEnded) {
              sawPrematureResClose = true;
              clearTimeout(eofTimer);
              resolveUpstreamFinished();
            }
          });
        });
      });

      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            upstream.closeAllConnections?.();
            upstream.close(() => resolve());
          }),
      );
      const addr = upstream.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");

      const audits: GatewayAuditEvent[] = [];
      let resolveDrainedAudit!: () => void;
      const drainedAuditSeen = new Promise<void>((resolve) => {
        resolveDrainedAudit = resolve;
      });

      const gw = new CliRestrictedGateway({
        upstream: {
          apiKey: "test-secret-key",
          upstreamOpenAIBaseUrl: `http://127.0.0.1:${addr.port}`,
          upstreamAnthropicBaseUrl: `http://127.0.0.1:${addr.port}/anthropic`,
          model: "deepseek-flash",
          requiredEffort: "max",
          upstreamMode: "local_test_gateway",
        },
        onAudit: (ev) => {
          audits.push(ev);
          if (ev.event === "trailing_usage_drained") {
            resolveDrainedAudit();
          }
        },
      });
      await gw.start();
      cleanups.push(() => gw.stop());

      const authHeader: Record<string, string> = scenario.path.startsWith("/anthropic")
        ? { "x-api-key": gw.getBridgeToken() }
        : { authorization: `Bearer ${gw.getBridgeToken()}` };

      await new Promise<void>((resolve) => {
        const req = http.request(
          `http://127.0.0.1:${gw.getPort()}${scenario.path}`,
          {
            method: "POST",
            headers: { ...scenario.headers, ...authHeader },
          },
          (res) => {
            let received = "";
            res.on("data", (chunk) => {
              received += chunk.toString("utf8");
              if (received.includes(scenario.destroyOnSubstring)) {
                res.destroy();
                req.destroy();
                resolve();
              }
            });
            res.on("error", () => resolve());
          },
        );
        req.on("error", () => resolve());
        req.write(JSON.stringify(scenario.body));
        req.end();
      });

      await Promise.all([upstreamFinished, drainedAuditSeen]);

      expect(endedCleanly, `${scenario.name}: upstream should complete cleanly`).toBe(true);
      expect(sawReqAborted, `${scenario.name}: upstream req should not abort`).toBe(false);
      expect(sawPrematureResClose, `${scenario.name}: upstream res should not close before res.end()`).toBe(false);
      expect(gw.getAbortedUpstreamCount(), `${scenario.name}: abortedUpstreamCount`).toBe(0);
      expect(gw.getLastUpstreamFailure(), `${scenario.name}: lastUpstreamFailure`).toBeNull();
      expect(
        audits.some((e) => e.event === "upstream_request_aborted"),
        `${scenario.name}: should not emit upstream_request_aborted`,
      ).toBe(false);
    }
  });

  it("still immediately aborts upstream when downstream closes before any SSE terminal event", async () => {
    let sawUpstreamPrematureClose = false;
    let resolveUpstreamClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });

    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-mid-abort",
            choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
            usage: null,
          })}\n\n`,
        );
        res.on("close", () => {
          if (!res.writableEnded) {
            sawUpstreamPrematureClose = true;
            resolveUpstreamClosed();
          }
        });
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream");

    const audits: GatewayAuditEvent[] = [];
    let resolveAbortAudit!: () => void;
    const abortAuditSeen = new Promise<void>((resolve) => {
      resolveAbortAudit = resolve;
    });

    const gw = new CliRestrictedGateway({
      upstream: {
        apiKey: "test-secret-key",
        upstreamOpenAIBaseUrl: `http://127.0.0.1:${addr.port}`,
        upstreamAnthropicBaseUrl: `http://127.0.0.1:${addr.port}/anthropic`,
        model: "deepseek-flash",
        requiredEffort: "max",
        upstreamMode: "local_test_gateway",
      },
      onAudit: (ev) => {
        audits.push(ev);
        if (ev.event === "upstream_request_aborted") {
          resolveAbortAudit();
        }
      },
    });
    await gw.start();
    cleanups.push(() => gw.stop());

    const startedAt = Date.now();
    await new Promise<void>((resolve) => {
      const req = http.request(
        `${gw.getOpenAIBaseUrl()}/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${gw.getBridgeToken()}`,
            "content-type": "application/json",
          },
        },
        (res) => {
          res.once("data", () => {
            res.destroy();
            req.destroy();
            resolve();
          });
          res.on("error", () => resolve());
        },
      );
      req.on("error", () => resolve());
      req.write(
        JSON.stringify({
          model: "deepseek-flash",
          stream: true,
          thinking: { type: "enabled" },
          reasoning_effort: "max",
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      req.end();
    });

    await Promise.all([upstreamClosed, abortAuditSeen]);
    const elapsedMs = Date.now() - startedAt;

    expect(sawUpstreamPrematureClose).toBe(true);
    expect(elapsedMs).toBeLessThan(1500);
    expect(gw.getAbortedUpstreamCount()).toBe(1);
    expect(audits.some((e) => e.event === "upstream_request_aborted")).toBe(true);
  });
});
