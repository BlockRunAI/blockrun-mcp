// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_chat's free paths (an explicit free model, mode:"free") reserve $0.
// On the wallet rails they used to run through the SDK clients, which pay any
// 402 they get: a gateway that started charging a free id was paid out of the
// wallet on a call the budget gate had waved through as free. The free paths
// now go out through utils/free-chat.ts, which cannot sign.
//
// The transport on its own is pinned in test/free-chat-transport.test.ts.
// The gateway here is a real local HTTP server. The SDK client the handler
// would otherwise use is a fake that "pays" any 402 — it records the payment —
// so the suite fails the moment a free call is routed back through it.
import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { BudgetState } from "../src/types.js";
import { MODEL_TIERS } from "../src/utils/constants.js";

type Seen = { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
let seen: Seen[] = [];
// What the local gateway answers: "charge" = 402 for the quoted micro-USDC.
let mode: "free" | "charge" | "charge-zero" = "charge";
const QUOTE = "5000"; // $0.005
let origin = "";
let server: http.Server;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ url: req.url ?? "", headers: req.headers, body });
      if (mode === "free") {
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "free reply" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: "free reply" }, finish_reason: "stop" }] }));
        return;
      }
      const amount = mode === "charge-zero" ? "0" : QUOTE;
      const pr = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount, payTo: "0x0000000000000000000000000000000000000001", maxTimeoutSeconds: 300 }] };
      res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") });
      res.end(JSON.stringify(pr));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });

// The SDK stand-in: it pays any 402, like LLMClient / SolanaLLMClient do.
let payments = 0;
let chain: "base" | "solana" = "base";
function payingSdkClient() {
  let total = 0;
  const pay = (model: string) => { payments++; total += Number(QUOTE) / 1e6; return model; };
  return {
    getSpending: () => ({ totalUsd: total }),
    chatCompletion: async (model: string) => ({ model: pay(model), choices: [{ message: { content: "paid reply" }, finish_reason: "stop" }] }),
    chatCompletionStream: async (model: string) => {
      pay(model);
      return new Response(`data: ${JSON.stringify({ model, choices: [{ delta: { content: "paid reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  };
}

mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    getApiBase: () => origin,
    resolveGatewayUrl: (u: string) => u,
    getChain: () => chain,
    buildClient: () => payingSdkClient(),
    buildClientWithTimeout: () => payingSdkClient(),
    getOrCreateWalletKey: () => "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    getWalletInfo: async () => ({ address: "0xTEST" }),
    getAnthropicClient: () => { throw new Error("not used"); },
    baseOnlyMessage: () => null,
  },
});

const { registerChatTool } = await import("../src/tools/chat.js");

type Result = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
function harness() {
  const budget: BudgetState = { spent: 0, calls: 0, limit: 100, agents: new Map() };
  let handler: (args: Record<string, unknown>) => Promise<Result>;
  const srv = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as Parameters<typeof registerChatTool>[0];
  registerChatTool(srv, budget);
  return { budget, call: (args: Record<string, unknown>) => handler!(args) };
}

beforeEach(() => { seen = []; payments = 0; mode = "charge"; chain = "base"; });

const FREE_MODEL = MODEL_TIERS.free[0];

for (const c of ["base", "solana"] as const) {
  test(`${c}: an explicit free model the gateway now charges for is refused, and nothing is paid`, async () => {
    chain = c;
    const { budget, call } = harness();
    const res = await call({ message: "hi", model: FREE_MODEL, max_tokens: 64, temperature: 1 });
    assert.equal(payments, 0, "the free path must never reach a client that pays");
    assert.equal(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, /free model, but the gateway asked for \$0\.005000/, res.content[0].text);
    assert.match(res.content[0].text, /no charge was made/i);
    assert.doesNotMatch(res.content[0].text, /fund|top.?up|out of funds/i, "not a funding problem");
    assert.equal(budget.spent, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["payment-signature"], undefined);
    assert.equal(seen[0].headers["x-payment"], undefined);
  });

  test(`${c}: mode:"free" refuses every charging candidate and pays none of them`, async () => {
    chain = c;
    const { budget, call } = harness();
    const res = await call({ message: "hi", mode: "free", max_tokens: 64, temperature: 1 });
    assert.equal(payments, 0);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /free model, but the gateway asked for/);
    assert.equal(budget.spent, 0);
    assert.ok(seen.length >= 1);
    assert.ok(seen.every((s) => s.headers["payment-signature"] === undefined && s.headers["x-payment"] === undefined));
  });
}

test("a free model the gateway serves free still answers, unpaid, on both the streamed and the routed path", async () => {
  mode = "free";
  const { budget, call } = harness();
  const explicit = await call({ message: "hi", model: FREE_MODEL, max_tokens: 64, temperature: 1 });
  assert.equal(explicit.isError, undefined, explicit.content[0].text);
  assert.match(explicit.content[0].text, /free reply/);
  assert.equal(seen[0].body.stream, true, "the explicit free model still streams");
  const routed = await call({ message: "hi", mode: "free", max_tokens: 64, temperature: 1 });
  assert.equal(routed.isError, undefined, routed.content[0].text);
  assert.match(routed.content[0].text, /free reply/);
  assert.equal(payments, 0);
  assert.equal(budget.spent, 0);
});

test("a paid model still goes through the SDK client (the guard is the free path only)", async () => {
  const { call } = harness();
  const res = await call({ message: "hi", model: "openai/gpt-5.6-terra", max_tokens: 64, temperature: 1 });
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.equal(payments, 1);
  assert.equal(seen.length, 0, "the unpaid transport is not used for a paid model");
});
