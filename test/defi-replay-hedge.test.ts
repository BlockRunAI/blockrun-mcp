// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// The same Base-rail ambiguity exa-replay-hedge.test.ts pins, on the other
// route that has it. The gateway's defillama/[...path] route, like exa's,
// answers an upstream 5xx with 502 "Payment was NOT charged" WITHOUT releasing
// the payment nonce; @blockrun/llm's handlePaymentAndRetryRaw sleeps 1s and
// re-sends the SAME PAYMENT-SIGNATURE, rejectReplay answers 402
// {code: PAYMENT_REPLAY}, and the SDK collapses every post-payment 402 into
// PaymentError("Payment was rejected. Check your wallet balance."), body
// discarded. formatError then sees "balance" and prescribes funding to a
// wallet that was never the problem.
//
// exa.ts got the hedge in round 3; defi.ts did not (E-residual). The wording
// is now one helper in utils/errors.ts so the two cannot drift.
//
// @blockrun/llm 4.1 stopped discarding the body: the replay is now its own
// type, PaymentReplayError (code PAYMENT_REPLAY), and every other refusal
// says "Payment rejected by gateway: <reason>". The 3.x sentence above no
// longer exists, so these cases throw the REAL 4.6.1 errors, built by the
// SDK's own helper. A replay now says what it means (the first send MAY have
// settled, not a balance problem), is booked as a precaution, and on Base
// adds what is known about this route.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";

let apiKeyMode = false;
let chain: "base" | "solana" = "base";
let walletThrows: unknown = null;
let getCalls: string[] = [];
const stubClient = {
  getWithPaymentRaw: async (endpoint: string) => {
    getCalls.push(endpoint);
    if (walletThrows) throw walletThrows;
    return { protocols: [] };
  },
  requestWithPaymentRaw: async () => { throw new Error("defi never POSTs"); },
};
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => u,
    getChain: () => chain,
    getClient: () => stubClient,
    buildClient: () => stubClient,
    buildClientWithTimeout: () => stubClient,
    // defi is Base-only on the wallet rails; the real helper returns null on
    // Base and on the account rail. The Solana case here is the hedge's own
    // rail check, reached by pretending the chain gate passed.
    baseOnlyMessage: () => null,
    getOrCreateWalletKey: () => { throw new Error("defi tests must not touch a wallet key"); },
    getWalletInfo: async () => ({ address: "0xTEST" }),
  },
});
mock.module("../src/utils/auth.js", {
  namedExports: {
    isApiKeyMode: () => apiKeyMode,
    getApiKey: () => (apiKeyMode ? "brk_test_key" : undefined),
    apiAuthHeaders: () => ({ Authorization: "Bearer brk_test_key" }),
    getApiKeyBase: () => "https://api.blockrun.ai",
    PORTAL_CREDITS_URL: "https://user.blockrun.ai/dashboard/credits",
  },
});
let accountThrows: Error | null = null;
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async () => {
      if (accountThrows) throw accountThrows;
      return new Response(JSON.stringify({ protocols: [] }), { status: 200, headers: { "content-type": "application/json", "x-blockrun-cost-usd": "0.005" } });
    },
    isTimeoutError: () => false,
  },
});

const { registerDefiTool } = await import("../src/tools/defi.js");

// What the SDK (4.6.1) throws for the replay, and for a plain refusal.
const { paymentRejectedErrorFromBody, PaymentError } = await import("@blockrun/llm");
const replay = () => paymentRejectedErrorFromBody({ code: "PAYMENT_REPLAY", message: "Payment authorization already used" }, 402);
const SDK_REJECTED = "Payment rejected by gateway: insufficient_funds";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
function harness() {
  let handler: Handler | undefined;
  const server = {
    registerTool: (_n: string, _c: unknown, h: Handler) => { handler = h; },
    server: { getClientCapabilities: () => ({}) },
  };
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  registerDefiTool(server as never, budget);
  assert.ok(handler, "blockrun_defi did not register a handler");
  return { call: (args: Record<string, unknown>) => handler!(args), budget };
}
const text = (res: { content: Array<{ text?: string }> }) => res.content.map((p) => p.text ?? "").join("\n");

beforeEach(() => { apiKeyMode = false; chain = "base"; walletThrows = null; accountThrows = null; getCalls = []; });

test("Base rail: a replayed payment is hedged — it may be a replay after a DefiLlama 5xx, not an empty wallet — and booked as a precaution", async () => {
  walletThrows = replay();
  const { call, budget } = harness();
  const res = await call({ path: "protocols" });
  const out = text(res);
  assert.equal(res.isError, true);
  assert.deepEqual(getCalls, ["/v1/defillama/protocols"]);
  assert.match(out, /PAYMENT_REPLAY/, out);
  assert.match(out, /MAY have been charged/, "a replay is never 'nothing was charged' on its own");
  assert.match(out, /DefiLlama/, out);
  assert.match(out, /nothing was settled/, out);
  assert.match(out, /retrying once/, out);
  // Points at a wallet action that exists (blockrun_wallet has no "balance").
  assert.match(out, /blockrun_wallet action:"status"/, out);
  assert.doesNotMatch(out, /needs funding|Send USDC/, "not a balance problem");
  assert.match(out, /booked against your budget as a precaution/, out);
  assert.ok(budget.spent > 0, "the first send may have settled: booked, not $0");
});

test("Solana rail: no route hedge — the Solana client does not retry a 502 with a burned nonce", async () => {
  chain = "solana";
  walletThrows = new PaymentError(SDK_REJECTED);
  const { call } = harness();
  const res = await call({ path: "protocols" });
  const out = text(res);
  assert.equal(res.isError, true);
  assert.match(out, /Payment rejected by gateway/);
  assert.doesNotMatch(out, /replay|re-sent|resent|DefiLlama itself failed/i, out);
});

test("account rail: no hedge — there is no nonce to replay", async () => {
  apiKeyMode = true;
  accountThrows = new Error(SDK_REJECTED);
  const { call } = harness();
  const res = await call({ path: "protocols" });
  const out = text(res);
  assert.equal(res.isError, true);
  assert.equal(getCalls.length, 0, "the account rail never touches the SDK client");
  assert.doesNotMatch(out, /replay|re-sent|resent|DefiLlama itself failed/i, out);
});

test("Base rail: any other error is untouched by the hedge", async () => {
  for (const err of [new Error("API error after payment: 502"), new Error("API error: 402 Payment Required"), new PaymentError(SDK_REJECTED), new Error("Payment was rejected. Check your wallet balance.")]) {
    walletThrows = err;
    const { call } = harness();
    const res = await call({ path: "protocols" });
    assert.doesNotMatch(text(res), /replay|re-sent|resent|DefiLlama itself failed/i, err.message);
  }
});
