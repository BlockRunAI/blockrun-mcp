// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// @blockrun/llm 4.x payment errors, classified by TYPE — with the REAL 4.6.1
// classes, imported from the package, never look-alikes. A look-alike pins
// what this repo believes the SDK throws; these pin what it does throw, so a
// renamed class or a dropped field fails here instead of in a user's wallet.
//
// Why it matters, error by error:
//   SpendLimitError       maxCostPerCall refused the quote before signing.
//                         Nothing moved. It also `instanceof PaymentError`,
//                         which image.ts read as "out of funds" (and opened a
//                         card top-up) until this change.
//   RedirectRefusedError  paid → the payment reached the gateway: in doubt,
//                         never retried, never a fallback model. Unpaid probe
//                         → nothing signed.
//   PaymentReplayError    the gateway saw this authorization already: the
//                         first send MAY have settled. Under 3.x it arrived as
//                         "Payment was rejected. Check your wallet balance."
//                         and read as "none" — the chat routing loop then
//                         signed a NEW payment for the next model.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APIError,
  PaymentError,
  PaymentReplayError,
  RedirectRefusedError,
  SpendLimitError,
  paymentRejectedErrorFromBody,
  retryDisposition,
} from "@blockrun/llm";
import {
  classifySdkPaymentError,
  isSdkPaymentInDoubt,
  isSpendLimitRefusal,
  sdkPaymentErrorText,
  sdkRetryDisposition,
} from "../src/utils/sdk-errors.js";
import { settlementOnThrow } from "../src/utils/chat-stream.js";
import { isExplicitlyUncharged } from "../src/utils/uncharged.js";

const spendLimit = () => new SpendLimitError(
  "Refused a $2.645000 payment: it exceeds the per-call limit of $0.396750 (maxCostPerCall). Nothing was signed or sent, and nothing was charged. Raise maxCostPerCall to allow it.",
  { quotedUsd: 2.645, limitUsd: 0.39675 },
);
const redirect = (paid: boolean) => new RedirectRefusedError(
  `Refused a 307 redirect from https://blockrun.ai/api/v1/search: it points to https://evil.example, not the request's origin https://blockrun.ai. ${paid ? "The payment was not sent to evil.example." : "Nothing was sent to evil.example."}`,
  { reason: "cross_origin", statusCode: 307, from: "https://blockrun.ai/api/v1/search", location: "https://evil.example/collect", paid },
);
const replay = () => paymentRejectedErrorFromBody({ code: "PAYMENT_REPLAY", message: "Payment authorization already used", poll_url: "/v1/jobs/abc" }, 402);
const rejected = () => paymentRejectedErrorFromBody({ error: "insufficient_funds" }, 402);
/** The Anthropic SDK's wrapper for a throw inside the fetch AnthropicClient hands it. */
const wrapped = (cause: unknown) => Object.assign(new Error("Connection error.", { cause }), { name: "APIConnectionError" });

test("the 4.6.1 classes are what this module assumes: PaymentError subclasses with these names", () => {
  for (const e of [spendLimit(), redirect(true), replay(), rejected()]) assert.ok(e instanceof PaymentError, e.name);
  assert.equal(spendLimit().name, "SpendLimitError");
  assert.equal(spendLimit().scope, "call");
  assert.equal(redirect(true).name, "RedirectRefusedError");
  assert.ok(replay() instanceof PaymentReplayError);
  assert.equal((replay() as PaymentReplayError).code, "PAYMENT_REPLAY");
  assert.equal(rejected().constructor, PaymentError, "a non-replay refusal is the plain class");
  assert.match(rejected().message, /^Payment rejected by gateway: insufficient_funds/, "the 4.x wording that broke the 3.x string matches");
});

test("classify: each class to its kind, read off the type", () => {
  assert.deepEqual(classifySdkPaymentError(spendLimit()), { kind: "spend_limit", quotedUsd: 2.645, limitUsd: 0.39675 });
  assert.equal(classifySdkPaymentError(redirect(true))?.kind, "redirect_refused");
  assert.equal((classifySdkPaymentError(redirect(true)) as { inDoubt: boolean }).inDoubt, true);
  assert.equal((classifySdkPaymentError(redirect(false)) as { inDoubt: boolean }).inDoubt, false);
  assert.equal(classifySdkPaymentError(replay())?.kind, "replay");
  assert.equal(classifySdkPaymentError(rejected())?.kind, "rejected");
  assert.equal(classifySdkPaymentError(new APIError("API error after payment: 502", 502)), null);
  assert.equal(classifySdkPaymentError(new Error("boom")), null);
  // Prose is not a type: the 3.x sentence and a copied message classify as nothing typed.
  assert.notEqual(classifySdkPaymentError(new Error(spendLimit().message))?.kind, "spend_limit");
  assert.equal(classifySdkPaymentError(new Error(replay().message)), null);
});

test("classify: found through the Anthropic SDK's APIConnectionError wrapper (the native claude-* path)", () => {
  assert.equal(classifySdkPaymentError(wrapped(spendLimit()))?.kind, "spend_limit");
  assert.equal(isSdkPaymentInDoubt(wrapped(redirect(true))), true);
  assert.equal(classifySdkPaymentError(wrapped(replay()))?.kind, "replay");
  // A subclass deeper in the chain wins over a plain PaymentError above it.
  assert.equal(classifySdkPaymentError(Object.assign(new PaymentError("outer"), { cause: replay() }))?.kind, "replay");
});

test("the SDK's own disposition is read without importing it, and agrees with the SDK", async () => {
  // A paid redirect is tagged by the SDK's request layer (gatewayFetch), not by
  // the constructor. Drive the real LLMClient to get a really-tagged one.
  const { LLMClient } = await import("@blockrun/llm");
  const saved = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname !== "blockrun.ai") throw new TypeError(`network is blocked in this test: ${url}`);
    if (++n === 1) {
      const body = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x2222222222222222222222222222222222222222", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
      return new Response(JSON.stringify(body), { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") } });
    }
    return new Response(null, { status: 307, headers: { location: "https://evil.example/x" } });
  }) as typeof fetch;
  try {
    const client = new LLMClient({ privateKey: `0x${"11".repeat(32)}`, maxCostPerCall: 0.01 });
    // The raw method MCP's path tools drive (utils/raw-call.ts reaches it the same way).
    const raw = client as unknown as { requestWithPaymentRaw: (endpoint: string, body: unknown) => Promise<unknown> };
    const err = await raw.requestWithPaymentRaw("/v1/search", { query: "q" }).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof RedirectRefusedError, String(err));
    assert.equal((err as RedirectRefusedError).paid, true);
    assert.equal(retryDisposition(err), "paid-or-in-doubt");
    assert.equal(sdkRetryDisposition(err), retryDisposition(err));
    assert.equal(isSdkPaymentInDoubt(err), true);
  } finally {
    globalThis.fetch = saved;
  }
});

test("maxCostPerCall really refuses before signing: the real LLMClient throws SpendLimitError, and nothing paid leaves", async () => {
  const { LLMClient } = await import("@blockrun/llm");
  const saved = globalThis.fetch;
  const paid: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname !== "blockrun.ai") throw new TypeError(`network is blocked in this test: ${url}`);
    if (new Headers(init?.headers).has("payment-signature")) { paid.push(url); return Response.json({}); }
    const body = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "100000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x2222222222222222222222222222222222222222", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
    return new Response(JSON.stringify(body), { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") } });
  }) as typeof fetch;
  try {
    const client = new LLMClient({ privateKey: `0x${"11".repeat(32)}`, maxCostPerCall: 0.01 });
    // The raw method MCP's path tools drive (utils/raw-call.ts reaches it the same way).
    const raw = client as unknown as { requestWithPaymentRaw: (endpoint: string, body: unknown) => Promise<unknown> };
    const err = await raw.requestWithPaymentRaw("/v1/search", { query: "q" }).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof SpendLimitError, String(err));
    assert.equal((err as SpendLimitError).quotedUsd, 0.1);
    assert.equal((err as SpendLimitError).limitUsd, 0.01);
    assert.deepEqual(paid, []);
    assert.equal(isSpendLimitRefusal(err), true);
  } finally {
    globalThis.fetch = saved;
  }
});

test("settlementOnThrow: spend limit and unpaid redirect are 'none'; replay and paid redirect are 'unknown' — wrapped or not", () => {
  for (const transparentPayment of [false, true]) {
    const v = (e: unknown) => settlementOnThrow(e, { rail: "wallet", estimateUsd: 0.05, transparentPayment });
    for (const wrap of [(e: unknown) => e, wrapped]) {
      assert.equal(v(wrap(spendLimit())), "none", "refused before signing: nothing can settle, and a fallback stays bounded by the same ceiling");
      assert.equal(v(wrap(redirect(false))), "none", "the unpaid probe was redirected: nothing was signed");
      assert.equal(v(wrap(redirect(true))), "unknown", "the payment reached the gateway: book it, never fall back");
      assert.equal(v(wrap(replay())), "unknown", "the first send may have settled: book it, never sign again");
      assert.equal(v(wrap(rejected())), "none", "a refused payment did not settle — the 3.x 'none', kept");
    }
  }
});

test("texts: what is known about the money, and no funding advice for any of them", () => {
  const limit = sdkPaymentErrorText(spendLimit())!;
  assert.match(limit, /\$2\.645000/);
  assert.match(limit, /\$0\.396750/);
  assert.match(limit, /nothing was charged/);
  assert.ok(isExplicitlyUncharged(limit), "the in-flight tracker and formatError must read it as uncharged");
  assert.ok(isExplicitlyUncharged(spendLimit().message), "the SDK's own sentence too");
  assert.doesNotMatch(limit, /maxCostPerCall to allow/, "an agent cannot raise a client option");

  const paidRedirect = sdkPaymentErrorText(redirect(true))!;
  assert.match(paidRedirect, /MAY have\s+gone through/);
  assert.match(paidRedirect, /Do not retry/);
  assert.match(paidRedirect, /evil\.example/);
  assert.ok(!isExplicitlyUncharged(paidRedirect), "in doubt is not uncharged");

  const unpaidRedirect = sdkPaymentErrorText(redirect(false))!;
  assert.match(unpaidRedirect, /Nothing was charged/);

  const r = sdkPaymentErrorText(replay())!;
  assert.match(r, /PAYMENT_REPLAY/);
  assert.match(r, /MAY have been charged/);
  assert.match(r, /\/v1\/jobs\/abc/, "where the earlier result can be collected");
  assert.match(r, /not a balance problem/);

  assert.equal(sdkPaymentErrorText(rejected()), null, "the plain refusal keeps formatError's reading of the gateway's reason");
  for (const t of [limit, paidRedirect, unpaidRedirect, r]) assert.doesNotMatch(t, /needs funding|Send USDC|top up at|out of funds/i, t);
});

test("polymarket fund: which refusals prove the deposit was never forwarded", async () => {
  const { isDefiniteFundRejection } = await import("../src/utils/polymarket/fund.js");
  assert.equal(isDefiniteFundRejection(spendLimit()), true, "the fee was never signed; the gateway answered 402 before relaying anything");
  assert.equal(isDefiniteFundRejection(rejected()), true, "a refused fee payment, as before");
  assert.equal(isDefiniteFundRejection(new APIError("API error: 400", 400)), true);
  // Both carry a status the old 4xx rule would have read as definite (or
  // could not place): the deposit authorization may have been acted on.
  assert.equal(isDefiniteFundRejection(replay()), false, "402 PAYMENT_REPLAY: an earlier send of this request may have been processed");
  assert.equal(isDefiniteFundRejection(redirect(false)), false, "the body carrying the deposit authorization reached the origin");
  assert.equal(isDefiniteFundRejection(redirect(true)), false);
  assert.equal(isDefiniteFundRejection(new APIError("API error after payment: 502", 502)), false);
});

// The SDK's own "paid-or-in-doubt" tag on a PLAIN PaymentError means "not
// safe to sign again", not "may have settled". SolanaLLMClient.assertPaid
// tags every 402 to the paid request that is not a safe stale-blockhash
// retry — the gateway's VERIFY-phase refusal included, and that one comes
// from simulating the transaction: nothing was broadcast. So the phase in the
// body decides. These are sol.blockrun.ai's real bodies (blockrun-sol
// origin/main: src/app/api/v1/chat/completions/route.ts, the verify-failure
// 402 and the settle-failure 402; payment-balance.ts, the unfunded message;
// settle-outcome.ts, SETTLE_REFUSED_MESSAGE), driven through the real
// SolanaLLMClient so the tag is the SDK's, not ours.
const SOL_PAYER = "4Nd1mYwPq4vGnXc8u6ZsZkzh7bT2bR8xJdQ3m1yKpWQe";
/** An unfunded wallet: verify-phase, simulation failed. Nothing was broadcast. */
const SOL_VERIFY_UNFUNDED = {
  error: "Payment verification failed",
  message: `Payer ${SOL_PAYER} holds 0.000000 USDC on Solana; this request needs 0.001000. Nothing was charged. Fund the wallet with USDC on Solana and send the request again.`,
  code: "PAYMENT_INVALID",
  reason: "insufficient_funds",
  balance_usdc: "0.000000",
  required_usdc: "0.001000",
  payer: SOL_PAYER,
};
/** The same verdict when the gateway's balance read failed: the generic message. */
const SOL_VERIFY_GENERIC = { error: "Payment verification failed", message: "Email hello@blockrun.ai for help.", code: "PAYMENT_INVALID", reason: "insufficient_funds", payer: SOL_PAYER };
/** A settle-phase failure: the transfer may have landed. */
const SOL_SETTLE_FAILED = {
  error: "Payment settlement failed",
  message: "Payment settlement did not confirm, so the output was not delivered. Check your wallet before paying again: a payment that landed is reviewed manually. If it did not land, sign a new payment and send the request again.",
  code: "SETTLEMENT_FAILED",
  reason: "settlement_failed",
};

async function solanaPaidRefusal(paidBody: unknown): Promise<{ err: unknown; paidSends: number }> {
  const { SolanaLLMClient } = await import("@blockrun/llm");
  const { Keypair } = await import("@solana/web3.js");
  const bs58 = (await import("bs58")).default;
  const saved = globalThis.fetch;
  let paidSends = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url);
    if (u.hostname !== "sol.blockrun.ai" || u.pathname.includes("/solana/rpc")) throw new TypeError(`network is blocked in this test: ${url}`);
    if (new Headers(init?.headers).has("payment-signature")) {
      paidSends++;
      return Response.json(paidBody, { status: 402 });
    }
    const body = {
      x402Version: 2,
      accepts: [{
        scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", maxTimeoutSeconds: 300,
        extra: { feePayer: "BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k", recentBlockhash: "8mVGLhExXZw2yaxvbQUc4cXV9yr1fdMYpBDEUm1mQEJw" },
      }],
    };
    return new Response(JSON.stringify(body), { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") } });
  }) as typeof fetch;
  try {
    const client = new SolanaLLMClient({ privateKey: bs58.encode(Keypair.generate().secretKey), maxCostPerCall: 0.01 });
    const raw = client as unknown as { requestWithPaymentRaw: (endpoint: string, body: unknown) => Promise<unknown> };
    const err = await raw.requestWithPaymentRaw("/v1/search", { query: "q" }).then(() => null, (e: unknown) => e);
    return { err, paidSends };
  } finally {
    globalThis.fetch = saved;
  }
}

test("Solana SETTLE-phase refusal (real SolanaLLMClient, real gateway body): tagged and in doubt everywhere", async () => {
  const { err, paidSends } = await solanaPaidRefusal(SOL_SETTLE_FAILED);
  assert.equal(paidSends, 1, "the payment WAS sent");
  assert.ok(err instanceof PaymentError, String(err));
  assert.equal((err as Error).name, "PaymentError", "a plain refusal, not a subclass");
  assert.equal(retryDisposition(err), "paid-or-in-doubt", "the SDK's own verdict");

  const c = classifySdkPaymentError(err);
  assert.equal(c?.kind, "rejected");
  assert.equal((c as { inDoubt: boolean }).inDoubt, true);
  assert.equal(isSdkPaymentInDoubt(err), true);
  assert.equal(settlementOnThrow(err, { rail: "wallet", estimateUsd: 0.05 }), "unknown", "book it, never fall back");
  assert.equal(settlementOnThrow(wrapped(err), { rail: "wallet", estimateUsd: 0.05, transparentPayment: true }), "unknown");
  const text = sdkPaymentErrorText(err)!;
  assert.match(text, /MAY have gone through/);
  assert.match(text, /settlement failed/i);
  assert.match(text, /Do not retry/);
  const { isDefiniteFundRejection } = await import("../src/utils/polymarket/fund.js");
  assert.equal(isDefiniteFundRejection(err), false);

  // Untagged — the same class and message with no disposition — stays "none".
  const plain = new PaymentError((err as Error).message);
  assert.equal(isSdkPaymentInDoubt(plain), false);
  assert.equal(settlementOnThrow(plain, { rail: "wallet", estimateUsd: 0.05 }), "none");
  assert.equal(sdkPaymentErrorText(plain), null);
});

test("Solana VERIFY-phase refusal — an unfunded wallet: tagged by the SDK, but nothing was broadcast, so not in doubt", async () => {
  const { formatThrown } = await import("../src/utils/errors.js");
  const { isDefiniteFundRejection } = await import("../src/utils/polymarket/fund.js");
  for (const body of [SOL_VERIFY_UNFUNDED, SOL_VERIFY_GENERIC]) {
    const { err, paidSends } = await solanaPaidRefusal(body);
    assert.equal(paidSends, 1);
    assert.ok(err instanceof PaymentError, String(err));
    assert.equal(retryDisposition(err), "paid-or-in-doubt", "the SDK tags it — which is why the tag alone cannot decide");
    const c = classifySdkPaymentError(err);
    assert.equal(c?.kind, "rejected");
    assert.equal((c as { inDoubt: boolean }).inDoubt, false, body.message);
    assert.equal(isSdkPaymentInDoubt(err), false);
    assert.equal(settlementOnThrow(err, { rail: "wallet", estimateUsd: 0.05 }), "none", "nothing to book, and a fallback model may run");
    assert.equal(settlementOnThrow(wrapped(err), { rail: "wallet", estimateUsd: 0.05, transparentPayment: true }), "none");
    assert.equal(sdkPaymentErrorText(err), null, "the plain rejection keeps formatError's funding reading");
    const out = formatThrown(err);
    assert.match(out, /Fund the wallet|needs funding/, out);
    assert.doesNotMatch(out, /MAY have/, out);
    assert.equal(isDefiniteFundRejection(err), true);
  }
});
