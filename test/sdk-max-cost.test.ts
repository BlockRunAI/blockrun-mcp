// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Item 6 of an outside threat model (source review): on every SDK-driven paid
// path the SDK signed WHATEVER the 402 asked, while this server's ledger
// booked its own estimate. @blockrun/llm 4.6's `maxCostPerCall` closes it;
// this suite proves it closed, end to end, with nothing mocked but the network.
//
// REAL: utils/wallet.js (env keys, keychain off), every tool handler, and
// @blockrun/llm 4.6.1's LLMClient, SolanaLLMClient, ImageClient and
// AnthropicClient — the classes that read the 402 and sign it.
// MOCKED: globalThis.fetch, installed BEFORE anything is imported, because
// @solana/web3.js captures globalThis.fetch when it loads. It answers the two
// gateway hosts and REFUSES everything else, so no request can leave this
// process. A Solana signing attempt shows up as a call to the gateway's RPC
// proxy, which is refused and counted.
//
// The matrix: each SDK-driven path, each wallet rail it runs on, a 402 quoting
// 10x the estimate the tool reserved (read off the live reservation, so it is
// exactly 10x whatever the tool's estimator says today). The assertion is the
// money: no request carried a payment, no Solana transaction was built, the
// ledger is untouched, and the text says nothing was charged.
//
// On @blockrun/llm 3.26.5 (origin/main before this change) every row fails:
// the SDK signs the 10x quote and the mocked gateway serves the paid request.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";

// ---------------------------------------------------------------- network ----

const BASE_HOST = "blockrun.ai";
const SOL_HOST = "sol.blockrun.ai";
const BASE_PAYTO = "0x2222222222222222222222222222222222222222";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SOL_PAYTO = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOL_FEE_PAYER = "BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

type Seen = { unpaid: string[]; paid: string[]; refused: string[] };
const seen: Seen = { unpaid: [], paid: [], refused: [] };

/** USD the next 402 asks for, given the estimate the tool has reserved. */
let quoteFor: (reservedUsd: number) => number = (r) => r * 10;
/** Override for an unpaid gateway request (a redirect, say); null = the 402. */
let unpaidOverride: ((url: string) => Response | null) | null = null;
/** Response to a request that carried a payment. */
let paidResponse: (url: string) => Response = (url) => okFor(url);
/** The ledger of the tool call in flight — its `spent` IS the reservation. */
let liveBudget: BudgetState | null = null;

function okFor(url: string): Response {
  const path = new URL(url).pathname;
  if (path.endsWith("/v1/chat/completions")) {
    const frame = { id: "c1", model: "openai/gpt-5.6-terra", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  if (path.includes("/v1/images/")) {
    return Response.json({ created: 1, data: [{ url: "https://cdn.example/x.png" }] });
  }
  return Response.json({ ok: true, results: [] });
}

function paymentRequired(url: string, usd: number): Response {
  const u = new URL(url);
  const amount = String(Math.round(usd * 1e6));
  const accept = u.hostname === SOL_HOST
    ? { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount, asset: SOL_USDC, payTo: SOL_PAYTO, maxTimeoutSeconds: 300, extra: { feePayer: SOL_FEE_PAYER } }
    : { scheme: "exact", network: "eip155:8453", amount, asset: BASE_USDC, payTo: BASE_PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  const body = { x402Version: 2, accepts: [accept], resource: { url, description: "test quote" } };
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") },
  });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const u = new URL(url);
  // The gateway's Solana RPC proxy is only reached while BUILDING a Solana
  // payment (the recent blockhash), and nothing else may leave at all.
  if ((u.hostname !== BASE_HOST && u.hostname !== SOL_HOST) || u.pathname.includes("/solana/rpc")) {
    seen.refused.push(url);
    throw new TypeError(`network is blocked in this suite: ${url}`);
  }
  if (headers.has("payment-signature") || headers.has("x-payment")) {
    seen.paid.push(url);
    return paidResponse(url);
  }
  seen.unpaid.push(url);
  const override = unpaidOverride?.(url) ?? null;
  if (override) return override;
  assert.ok(liveBudget, "a gateway request arrived with no tool call in flight");
  return paymentRequired(url, quoteFor(liveBudget.spent));
}) as typeof fetch;
process.on("exit", () => { globalThis.fetch = realFetch; });

// ----------------------------------------------------------------- wallets ----

process.env.BLOCKRUN_KEYCHAIN = "off";
process.env.BLOCKRUN_WALLET_KEY = "0x" + "11".repeat(32);
const { Keypair } = await import("@solana/web3.js");
const bs58 = (await import("bs58")).default;
process.env.SOLANA_WALLET_KEY = bs58.encode(Keypair.generate().secretKey);

const wallet = await import("../src/utils/wallet.js");
const { registerSearchTool } = await import("../src/tools/search.js");
const { registerExaTool } = await import("../src/tools/exa.js");
const { registerMarketsTool } = await import("../src/tools/markets.js");
const { registerRpcTool } = await import("../src/tools/rpc.js");
const { registerDefiTool } = await import("../src/tools/defi.js");
const { registerPhoneTool } = await import("../src/tools/phone.js");
const { registerModalTool } = await import("../src/tools/modal.js");
const { registerPriceTool } = await import("../src/tools/price.js");
const { registerImageTool } = await import("../src/tools/image.js");
const { registerChatTool } = await import("../src/tools/chat.js");
const { paymentRejectedErrorFromBody } = await import("@blockrun/llm");

// ----------------------------------------------------------------- harness ----

type Result = { content: Array<{ type: string; text?: string }>; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;
type Register = (server: never, budget: BudgetState) => void;

function harness(register: Register, limit: number | null = null) {
  let handler: Handler | undefined;
  const server = {
    registerTool: (_n: string, _c: unknown, h: Handler) => { handler = h; },
    server: { getClientCapabilities: () => ({}) },
  };
  const budget: BudgetState = { limit, spent: 0, calls: 0, agents: new Map() };
  register(server as never, budget);
  assert.ok(handler, "tool did not register a handler");
  return {
    budget,
    call: async (args: Record<string, unknown>) => {
      liveBudget = budget;
      try { return await handler!(args); } finally { liveBudget = null; }
    },
  };
}
const textOf = (r: Result) => r.content.map((p) => p.text ?? "").join("\n");

type Path = { name: string; register: Register; args: Record<string, unknown>; rails: Array<"base" | "solana"> };
const PATHS: Path[] = [
  { name: "search", register: registerSearchTool as Register, args: { body: { query: "fed" } }, rails: ["base", "solana"] },
  { name: "exa", register: registerExaTool as Register, args: { path: "search", body: { query: "fed" } }, rails: ["base", "solana"] },
  { name: "markets", register: registerMarketsTool as Register, args: { path: "polymarket/events", params: { search: "NBA" } }, rails: ["base", "solana"] },
  { name: "rpc", register: registerRpcTool as Register, args: { network: "ethereum", method: "eth_blockNumber" }, rails: ["base", "solana"] },
  { name: "phone", register: registerPhoneTool as Register, args: { path: "phone/lookup", body: { number: "+14155551212" } }, rails: ["base", "solana"] },
  { name: "price (on-chain stock)", register: registerPriceTool as Register, args: { action: "price", category: "stocks", market: "us", symbol: "AAPL" }, rails: ["base", "solana"] },
  { name: "defi", register: registerDefiTool as Register, args: { path: "protocols" }, rails: ["base"] },
  { name: "modal", register: registerModalTool as Register, args: { path: "sandbox/exec", body: { command: "ls" } }, rails: ["base"] },
  { name: "image (Base ImageClient)", register: registerImageTool as Register, args: { prompt: "a red cube", model: "openai/gpt-image-2", size: "1024x1024", inline: false }, rails: ["base"] },
  { name: "chat, explicit model (LLMClient / SolanaLLMClient)", register: registerChatTool as Register, args: { message: "hi", model: "openai/gpt-5.6-terra", max_tokens: 1024, temperature: 1 }, rails: ["base", "solana"] },
  { name: "chat, routing mode", register: registerChatTool as Register, args: { message: "hi", mode: "cheap", max_tokens: 1024, temperature: 1 }, rails: ["base", "solana"] },
  { name: "chat, native claude-* (AnthropicClient)", register: registerChatTool as Register, args: { message: "hi", model: "anthropic/claude-opus-5", max_tokens: 1024, temperature: 1 }, rails: ["base"] },
];

beforeEach(() => {
  seen.unpaid = []; seen.paid = []; seen.refused = [];
  quoteFor = (r) => r * 10;
  unpaidOverride = null;
  paidResponse = (url) => okFor(url);
});

// ------------------------------------------------------ 10x is refused ----

for (const p of PATHS) {
  for (const rail of p.rails) {
    test(`${rail} · ${p.name}: a 402 quoting 10x the estimate is refused unsigned — nothing sent, nothing booked`, async () => {
      wallet.setChain(rail);
      const { call, budget } = harness(p.register);
      const res = await call(p.args);
      const out = textOf(res);

      assert.equal(res.isError, true, out);
      assert.ok(seen.unpaid.length >= 1, `the tool never asked the gateway for a quote:\n${out}`);
      assert.deepEqual(seen.paid, [], `a payment was SENT for a 10x quote:\n${out}`);
      assert.deepEqual(seen.refused, [], `a Solana payment was being BUILT for a 10x quote:\n${out}`);
      assert.match(out, /nothing was charged/i, out);
      assert.match(out, /more than the \$[0-9.]+ this server lets it sign/, out);
      assert.doesNotMatch(out, /needs funding|out of funds|Send USDC|MAY have/, out);
      assert.equal(budget.spent, 0, `nothing may be booked or left reserved; spent=${budget.spent}\n${out}`);
      assert.equal(budget.calls, 0, out);
    });
  }
}

// ---------------------------------------- honest variance still pays ----
//
// The ceiling must not break the quotes it exists to let through: one at the
// estimate, and one 40% above it (inside QUOTE_TOLERANCE_RATIO). Base only —
// a Solana payment needs a live blockhash, which this suite refuses to fetch.

for (const name of ["search", "image (Base ImageClient)", "chat, explicit model (LLMClient / SolanaLLMClient)"]) {
  const p = PATHS.find((x) => x.name === name)!;
  for (const factor of [1, 1.4]) {
    test(`base · ${p.name}: a quote at ${factor}x the estimate is signed, paid once, and booked`, async () => {
      wallet.setChain("base");
      let reserved = 0;
      quoteFor = (r) => { reserved = r; return r * factor; };
      const { call, budget } = harness(p.register);
      const res = await call(p.args);
      const out = textOf(res);
      assert.notEqual(res.isError, true, out);
      assert.equal(seen.paid.length, 1, out);
      assert.ok(reserved > 0);
      assert.equal(budget.calls, 1, "booked once");
      assert.ok(budget.spent > 0, "a paid call books a charge");
    });
  }
}

test("base · search: what is booked is what the SDK SIGNED, not the reserve", async () => {
  wallet.setChain("base");
  let quoted = 0;
  quoteFor = (r) => (quoted = Math.round(r * 1.3 * 1e6) / 1e6);
  const { call, budget } = harness(registerSearchTool as Register);
  const res = await call({ body: { query: "fed" } });
  assert.notEqual(res.isError, true, textOf(res));
  assert.ok(Math.abs(budget.spent - quoted) < 1e-9, `booked ${budget.spent}, signed ${quoted}`);
});

// -------------------------------------------- the budget bounds it too ----

test("base · search: a quote inside the tolerance but past the remaining budget is refused unsigned", async () => {
  wallet.setChain("base");
  const { estimateSearchCost } = await import("../src/tools/search.js");
  const estimate = estimateSearchCost({ query: "fed" });
  // The estimate fits with $0.001 to spare; the quote is 1.2x — the tolerance
  // would allow it, the budget cannot cover it.
  quoteFor = (r) => r * 1.2;
  const { call, budget } = harness(registerSearchTool as Register, estimate + 0.001);
  const res = await call({ body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true, out);
  assert.deepEqual(seen.paid, [], out);
  assert.match(out, new RegExp(`this server lets it sign`), out);
  assert.match(out, new RegExp(`\\$${(estimate + 0.001).toFixed(6)}`), `the limit is the estimate plus what the budget had left:\n${out}`);
  assert.equal(budget.spent, 0);
});

// ------------------------------------------------- redirect refusals ----
//
// @blockrun/llm 4.6.1 follows a gateway redirect only on the request's own
// origin. Off-origin on the unpaid probe: nothing was signed. Off-origin on the
// PAID request: the payment reached the gateway — in doubt, booked, no retry,
// no fallback model.

const offOrigin = (status = 307) => new Response(null, { status, headers: { location: "https://evil.example/collect" } });

test("base · search: an off-origin redirect on the unpaid probe → nothing signed, nothing charged, nothing booked", async () => {
  wallet.setChain("base");
  unpaidOverride = () => offOrigin();
  const { call, budget } = harness(registerSearchTool as Register);
  const res = await call({ body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.deepEqual(seen.paid, []);
  assert.deepEqual(seen.refused, [], "the redirect target was never contacted");
  assert.match(out, /refused to follow/, out);
  assert.match(out, /Nothing was charged/, out);
  assert.doesNotMatch(out, /needs funding|MAY have/, out);
  assert.equal(budget.spent, 0);
});

test("base · search: an off-origin redirect on the PAID request → in doubt, booked as a precaution, told not to retry", async () => {
  wallet.setChain("base");
  quoteFor = (r) => r;
  paidResponse = () => offOrigin(308);
  const { call, budget } = harness(registerSearchTool as Register);
  const res = await call({ body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, "the paid request was sent once, never re-sent elsewhere");
  assert.deepEqual(seen.refused, [], "the payment was never sent to the redirect target");
  assert.match(out, /MAY have\s+gone through/, out);
  assert.match(out, /Do not retry/, out);
  assert.match(out, /booked against your budget as a precaution/, out);
  assert.doesNotMatch(out, /nothing was charged|needs funding/i, out);
  assert.ok(budget.spent > 0, "an in-doubt payment is booked, not $0");
});

test("base · chat routing: a paid redirect stops the loop — no second model is paid for", async () => {
  wallet.setChain("base");
  quoteFor = (r) => r;
  paidResponse = () => offOrigin(307);
  const { call, budget } = harness(registerChatTool as Register);
  const res = await call({ message: "hi", mode: "cheap", max_tokens: 1024, temperature: 1 });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, `exactly one payment, no fallback:\n${out}`);
  assert.match(out, /MAY have/, out);
  assert.ok(budget.spent > 0);
});

test("base · chat native claude-*: a paid redirect surfaces through the Anthropic SDK's wrapper as in doubt", async () => {
  wallet.setChain("base");
  quoteFor = (r) => r;
  paidResponse = () => offOrigin(307);
  const { call, budget } = harness(registerChatTool as Register);
  const res = await call({ message: "hi", model: "anthropic/claude-opus-5", max_tokens: 1024, temperature: 1 });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, out);
  assert.match(out, /MAY have/, out);
  assert.ok(budget.spent > 0, out);
});

// ------------------------------------------------------- the replay ----
//
// The SDK's raw path re-sends a paid request once after a 502/503 with the
// SAME payment header; the gateway answers 402 PAYMENT_REPLAY. 4.6.1 throws
// PaymentReplayError for it. On exa that is the route's documented 502 shape.

test("base · exa: 502 then PAYMENT_REPLAY → in doubt, booked, the Exa hedge, never 'fund your wallet'", async () => {
  wallet.setChain("base");
  quoteFor = (r) => r;
  let n = 0;
  paidResponse = () => (++n === 1
    ? Response.json({ error: "Upstream provider error", message: "Payment was NOT charged" }, { status: 502 })
    : Response.json({ code: "PAYMENT_REPLAY", message: "Payment authorization already used" }, { status: 402 }));
  const { call, budget } = harness(registerExaTool as Register);
  const res = await call({ path: "search", body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 2, "the SDK's one same-header re-send, and no more");
  assert.match(out, /PAYMENT_REPLAY/, out);
  assert.match(out, /MAY have been charged/, out);
  assert.match(out, /Exa itself failed/, out);
  assert.doesNotMatch(out, /needs funding|Send USDC/, out);
  assert.ok(budget.spent > 0);
  // And it IS the SDK's class, not a look-alike this suite made up.
  const sdkReplay = paymentRejectedErrorFromBody({ code: "PAYMENT_REPLAY" }, 402);
  assert.equal(sdkReplay.name, "PaymentReplayError");
});
