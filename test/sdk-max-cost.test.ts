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
// A 32-byte blockhash in the 402's `extra`: the SDK signs against it instead of
// asking the RPC, so a Solana payment can be built with the network refused.
const SOL_BLOCKHASH = "8mVGLhExXZw2yaxvbQUc4cXV9yr1fdMYpBDEUm1mQEJw";

type Seen = { unpaid: string[]; paid: string[]; refused: string[] };
const seen: Seen = { unpaid: [], paid: [], refused: [] };

/** USD the next 402 asks for, given the estimate the tool has reserved. */
let quoteFor: (reservedUsd: number) => number = (r) => r * 10;
/** Override for an unpaid gateway request (a redirect, say); null = the 402. */
let unpaidOverride: ((url: string) => Response | null) | null = null;
/** Response to a request that carried a payment. */
let paidResponse: (url: string) => Response = (url) => okFor(url);
/** When set, the 402's amount is computed from the request itself (the gateway's estimator, mirrored). */
let quoteFromBody: ((url: string, body: Record<string, unknown>) => number) | null = null;
/** Every quote the mock issued, with the reservation in force at the time. */
const issued: Array<{ url: string; usd: number; reservedUsd: number }> = [];
/** The ledger of the tool call in flight — its `spent` IS the reservation. */
let liveBudget: BudgetState | null = null;

function okFor(url: string): Response {
  const path = new URL(url).pathname;
  if (path.endsWith("/v1/chat/completions")) {
    const frame = { id: "c1", model: "openai/gpt-5.6-terra", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  if (path.endsWith("/v1/messages")) {
    const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const sse =
      ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }) +
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }) +
      ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }) +
      ev("message_stop", { type: "message_stop" });
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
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
    ? { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount, asset: SOL_USDC, payTo: SOL_PAYTO, maxTimeoutSeconds: 300, extra: { feePayer: SOL_FEE_PAYER, recentBlockhash: SOL_BLOCKHASH } }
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
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  const usd = quoteFromBody && typeof raw === "string" ? quoteFromBody(url, JSON.parse(raw)) : quoteFor(liveBudget.spent);
  issued.push({ url, usd, reservedUsd: liveBudget.spent });
  return paymentRequired(url, usd);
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
  quoteFromBody = null;
  issued.length = 0;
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
      assert.match(out, /above this call's spending ceiling of \$[0-9.]+/, out);
      // Quoted vs limit, and how to raise it — never "pick another model".
      assert.match(out, /quoted \$[0-9.]+ for this call/, out);
      assert.match(out, /action:"budget"/, out);
      assert.doesNotMatch(out, /another model|substituted|repriced/i, out);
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
  assert.match(out, /spending ceiling/, out);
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

// ------------------------------------------------ vision: images in the prompt ----
//
// The gateway prices every image at a FIXED token count, whatever its bytes:
//   - /v1/chat/completions: a 2,500-character placeholder per image_url part,
//     at 2.5 chars/token = 1,000 tokens (blockrun src/app/api/v1/chat/
//     completions/route.ts, messagesForTokenEstimate);
//   - /v1/messages: IMAGE_QUOTE_TOKENS = 1,000 per image block (blockrun
//     src/lib/quote-input-coverage.ts, estimateAnthropicInputTokens);
// both then x1.2, with 10 tokens of overhead per message (blockrun
// src/lib/chat-quote.ts, estimateInputTokens). This server used to size an
// image at its JSON — ~80 chars for a URL — so a vision call reserved ~40
// tokens per image, and once the reserve became the signing ceiling,
// claude-opus-5 with a handful of images was refused unsigned.
//
// The quote below is the GATEWAY's, recomputed from the exact body the real
// SDK sent — mirrored from blockrun origin/main (2026-12-02), not from this
// repo's estimator, so the test cannot agree with a bug by construction.

const GW_CHARS_PER_TOKEN = 2.5; // chat-quote.ts estimateTokens
const GW_BUFFER = 1.2; // estimateInputTokens' safety buffer
const GW_MESSAGE_OVERHEAD = 10; // estimateInputTokens, per message
const GW_IMAGE_PLACEHOLDER_CHARS = 2500; // completions route.ts, per image_url
const GW_IMAGE_QUOTE_TOKENS = 1000; // quote-input-coverage.ts IMAGE_QUOTE_TOKENS
// chat-quote.ts CHAT_PLATFORM_FEE_FACTOR: 1.05 from 2026-11-18, 1 since 2026-11-30
// (blockrun 87192b87, PF-10). verify:prices 2026-12-02 matches this model:
// messages claude-opus-5 + 4 URL images quoted $0.050865 live on Base.
const GW_PLATFORM_FEE_FACTOR = 1;
const GW_MIN_PAYMENT_USD = 0.001;

function gwEstimateInputTokens(messages: Array<{ role: string; content: string }>): number {
  const text = messages.map((m) => `${m.role}: ${m.content}`).join("\n");
  return Math.ceil((Math.ceil(text.length / GW_CHARS_PER_TOKEN) + messages.length * GW_MESSAGE_OVERHEAD) * GW_BUFFER);
}
type Part = { type?: string; text?: string };
function gwCompatInputTokens(body: Record<string, unknown>): number {
  const msgs = (body.messages as Array<{ role: string; content: unknown }>).map((m) => {
    if (!Array.isArray(m.content)) return { role: m.role, content: (m.content as string) || "" };
    const parts = m.content as Part[];
    const text = parts.filter((p) => p.type === "text" && p.text).map((p) => p.text).join("\n");
    return { role: m.role, content: text + " ".repeat(parts.filter((p) => p.type === "image_url").length * GW_IMAGE_PLACEHOLDER_CHARS) };
  });
  return gwEstimateInputTokens(msgs);
}
function gwNativeInputTokens(body: Record<string, unknown>): number {
  const msgs: Array<{ role: string; content: string }> = [];
  let known = 0;
  if (typeof body.system === "string" && body.system) msgs.push({ role: "system", content: body.system });
  for (const m of body.messages as Array<{ role: string; content: unknown }>) {
    if (typeof m.content === "string") { msgs.push({ role: m.role, content: m.content }); continue; }
    const blocks = m.content as Part[];
    known += blocks.filter((b) => b.type === "image").length * GW_IMAGE_QUOTE_TOKENS;
    msgs.push({ role: m.role, content: blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") });
  }
  return gwEstimateInputTokens(msgs) + Math.ceil(known * GW_BUFFER);
}
const { CHAT_PRICE_PER_MTOKEN } = await import("../src/utils/constants.js");
/** The gateway's exact chat quote (quoteChatPrice + the rail's tx fee), in whole micro-USDC. */
function gwChatQuote(url: string, body: Record<string, unknown>): number {
  const native = new URL(url).pathname.endsWith("/v1/messages");
  const model = String(body.model);
  const rate = CHAT_PRICE_PER_MTOKEN[model.includes("/") ? model : `anthropic/${model}`];
  assert.ok(rate, `no price row for ${model}`);
  const inTok = native ? gwNativeInputTokens(body) : gwCompatInputTokens(body);
  const outTok = Number(body.max_tokens);
  const txFee = new URL(url).hostname === SOL_HOST ? 0 : 0.001;
  const usd = Math.max(((inTok * rate.input + outTok * rate.output) / 1e6) * GW_PLATFORM_FEE_FACTOR, GW_MIN_PAYMENT_USD) + txFee;
  return Math.ceil(usd * 1e6 - 1e-6) / 1e6;
}

const urlImage = (i: number) => ({ type: "image_url", image_url: { url: `https://example.com/photos/product-${i}.jpg` } });
// ~300 KB of base64: the gateway prices it like any other image.
const base64Image = { type: "image_url", image_url: { url: `data:image/png;base64,${"iVBORw0KGgo".repeat(28_000)}` } };
const visionArgs = (model: string, images: unknown[]) => ({
  message: "Which is best?",
  model,
  max_tokens: 1024,
  temperature: 1,
  messages: [{ role: "user", content: [{ type: "text", text: "Compare these product photos." }, ...images] }],
});

for (const model of ["anthropic/claude-opus-5", "anthropic/claude-sonnet-5"]) {
  for (const n of [1, 4, 6, 10]) {
    // Base: claude-* goes native (/v1/messages, AnthropicClient). Solana: the
    // same ids go through /v1/chat/completions (SolanaLLMClient). Both paths.
    for (const rail of ["base", "solana"] as const) {
      const path = rail === "base" ? "native /v1/messages" : "compat /v1/chat/completions";
      test(`${rail} · ${model} with ${n} image${n > 1 ? "s" : ""} (${path}): the gateway's quote is inside the reserve, signed and paid once`, async () => {
        wallet.setChain(rail);
        quoteFromBody = gwChatQuote;
        const { call, budget } = harness(registerChatTool as Register);
        const res = await call(visionArgs(model, Array.from({ length: n }, (_, i) => urlImage(i))));
        const out = textOf(res);
        assert.equal(issued.length, 1, out);
        const { url, usd, reservedUsd } = issued[0];
        assert.ok(new URL(url).pathname.endsWith(rail === "base" ? "/v1/messages" : "/v1/chat/completions"), url);
        assert.ok(usd <= reservedUsd + 1e-9, `the gateway quotes $${usd} but the reserve is $${reservedUsd} — images are under-sized`);
        assert.notEqual(res.isError, true, out);
        assert.equal(seen.paid.length, 1, out);
        assert.ok(budget.spent > 0);
      });
    }
  }
}

test("base64 images are priced like the gateway prices them — not at their byte length", async () => {
  wallet.setChain("base");
  quoteFromBody = gwChatQuote;
  // A $0.10 session: two 300 KB base64 images used to reserve ~300K input
  // tokens (and a long-context step) and the gate refused a ~$0.05 call.
  const { call, budget } = harness(registerChatTool as Register, 0.1);
  const res = await call(visionArgs("anthropic/claude-opus-5", [base64Image, base64Image]));
  const out = textOf(res);
  assert.notEqual(res.isError, true, out);
  assert.equal(issued.length, 1, out);
  assert.ok(issued[0].usd <= issued[0].reservedUsd + 1e-9, `quote $${issued[0].usd} vs reserve $${issued[0].reservedUsd}`);
  assert.ok(issued[0].reservedUsd < 0.1, `reserve $${issued[0].reservedUsd} — sized at the bytes, not the gateway's per-image count`);
  assert.ok(budget.spent > 0);
});

test("promptQuoteChars never counts fewer input tokens than the gateway's estimator, text or images, any size", async () => {
  const { promptQuoteChars } = await import("../src/tools/chat.js");
  const { GATEWAY_CHARS_PER_TOKEN } = await import("../src/utils/constants.js");
  for (const len of [0, 1, 2, 3, 7, 30, 99, 250, 1001, 4096, 25_000, 100_000]) {
    for (const images of [0, 1, 3, 10]) {
      for (const system of [undefined, "Be terse."]) {
        const text = "x".repeat(len);
        const history = [{ role: "user", content: [{ type: "text", text }, ...Array.from({ length: images }, (_, i) => urlImage(i))] }];
        const ours = Math.ceil(promptQuoteChars("Which is best?", system, history) / GATEWAY_CHARS_PER_TOKEN);
        const body = { messages: [...(system ? [{ role: "system", content: system }] : []), ...history, { role: "user", content: "Which is best?" }] };
        const gw = gwCompatInputTokens(body);
        assert.ok(ours >= gw, `len=${len} images=${images} system=${!!system}: reserve counts ${ours} tokens, the gateway ${gw}`);
        // ...and not wildly more: the image term is the gateway's own number.
        assert.ok(ours - gw <= Math.ceil(len * 0.03) + 10, `len=${len} images=${images}: over-counts by ${ours - gw}`);
      }
    }
  }
});

// --------------------------------- the SDK's "paid-or-in-doubt" tag ----
//
// SolanaLLMClient tags every 402 to the PAID request paid-or-in-doubt unless
// it is a safe stale-blockhash retry. The tag means "not safe to sign again";
// whether the payment may have SETTLED is the body's phase. sol.blockrun.ai's
// real bodies (blockrun-sol origin/main, chat/completions/route.ts):
const SOL_VERIFY_UNFUNDED = {
  error: "Payment verification failed",
  message: "Payer 4Nd1mYwPq4vGnXc8u6ZsZkzh7bT2bR8xJdQ3m1yKpWQe holds 0.000000 USDC on Solana; this request needs 0.081000. Nothing was charged. Fund the wallet with USDC on Solana and send the request again.",
  code: "PAYMENT_INVALID",
  reason: "insufficient_funds",
  balance_usdc: "0.000000",
  required_usdc: "0.081000",
};
const SOL_SETTLE_FAILED = {
  error: "Payment settlement failed",
  message: "Payment settlement did not confirm, so the output was not delivered. Check your wallet before paying again: a payment that landed is reviewed manually. If it did not land, sign a new payment and send the request again.",
  code: "SETTLEMENT_FAILED",
  reason: "settlement_failed",
};

test("solana · search: a SETTLE-phase refusal is in doubt — booked as a precaution, says MAY", async () => {
  wallet.setChain("solana");
  quoteFor = (r) => r;
  paidResponse = () => Response.json(SOL_SETTLE_FAILED, { status: 402 });
  const { call, budget } = harness(registerSearchTool as Register);
  const res = await call({ body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, out);
  assert.match(out, /MAY have gone through/, out);
  assert.match(out, /booked against your budget as a precaution/, out);
  assert.doesNotMatch(out, /needs funding|Send USDC/, out);
  assert.ok(budget.spent > 0, "in doubt is booked, not $0");
});

test("solana · chat routing: a SETTLE-phase refusal stops the loop — no second model is paid", async () => {
  wallet.setChain("solana");
  quoteFor = (r) => r;
  paidResponse = () => Response.json(SOL_SETTLE_FAILED, { status: 402 });
  const { call, budget } = harness(registerChatTool as Register);
  const res = await call({ message: "hi", mode: "cheap", max_tokens: 1024, temperature: 1 });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, `exactly one payment, no fallback:\n${out}`);
  assert.match(out, /MAY have/, out);
  assert.ok(budget.spent > 0, out);
});

// The unfunded wallet — a fresh Solana install's first call. Nothing was
// broadcast (the verifier simulated the transfer and it failed), so: nothing
// booked, the funding guidance, and the routing loop may try the next model.

test("solana · search: an UNFUNDED wallet's verify-phase refusal books nothing and says fund the wallet", async () => {
  wallet.setChain("solana");
  quoteFor = (r) => r;
  paidResponse = () => Response.json(SOL_VERIFY_UNFUNDED, { status: 402 });
  const { call, budget } = harness(registerSearchTool as Register);
  const res = await call({ body: { query: "fed" } });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, 1, out);
  assert.match(out, /Fund the wallet|needs funding/, out);
  assert.doesNotMatch(out, /MAY have|booked against your budget/, out);
  assert.equal(budget.spent, 0, "nothing settled: no phantom booking");
  assert.equal(budget.calls, 0);
});

test("solana · chat routing: an UNFUNDED wallet's refusal books nothing, may fall back, and ends with the funding hint", async () => {
  wallet.setChain("solana");
  quoteFor = (r) => r;
  paidResponse = () => Response.json(SOL_VERIFY_UNFUNDED, { status: 402 });
  const { MODEL_TIERS } = await import("../src/utils/constants.js");
  const { call, budget } = harness(registerChatTool as Register);
  const res = await call({ message: "hi", mode: "cheap", max_tokens: 1024, temperature: 1 });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.equal(seen.paid.length, MODEL_TIERS.cheap.length, `a refusal that charged nothing lets the loop try every model:\n${out}`);
  assert.match(out, /Fund the wallet|needs funding/, out);
  assert.doesNotMatch(out, /MAY have/, out);
  assert.equal(budget.spent, 0, "nothing settled on any attempt");
});

test("solana · chat explicit model: an UNFUNDED wallet's refusal books nothing and says fund the wallet", async () => {
  wallet.setChain("solana");
  quoteFor = (r) => r;
  paidResponse = () => Response.json(SOL_VERIFY_UNFUNDED, { status: 402 });
  const { call, budget } = harness(registerChatTool as Register);
  const res = await call({ message: "hi", model: "openai/gpt-5.6-terra", max_tokens: 1024, temperature: 1 });
  const out = textOf(res);
  assert.equal(res.isError, true);
  assert.match(out, /Fund the wallet|needs funding/, out);
  assert.doesNotMatch(out, /MAY have|second charge/, out);
  assert.equal(budget.spent, 0);
});
