// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Drives solanaPaidAsyncPost end-to-end against a scripted fetch. Every money-
// path branch has a case here: the loop spends real USDC in production and
// the Base video harness cannot reach it (its fetch mock is a sentinel).
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

function headers(map: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([key, value]) => [key.toLowerCase(), value]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

type Scripted = { url: string; method: string; headers: Record<string, string> };
let script: Array<() => unknown> = [];
let requests: Scripted[] = [];
let signaturesCreated = 0;
let signOptions: Array<Record<string, unknown>> = [];
let timeouts: number[] = [];
// 1-based index of the createSolanaPaymentPayload call that should throw (null = none).
let failSignOnCall: number | null = null;
let signCalls = 0;
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (url: string, init: { method?: string; headers?: Record<string, string> }, timeoutMs: number) => {
      requests.push({ url, method: init.method || "GET", headers: init.headers || {} });
      timeouts.push(timeoutMs);
      const next = script.shift();
      if (!next) throw new Error("UNEXPECTED_NETWORK_CALL");
      return next();
    },
    // in-flight.js (imported for real by the edge-status booking tests) needs
    // this export. Those cases carry statusCode, so the verdict never reaches
    // the timeout check; the stub only has to recognise an abort.
    isTimeoutError: (err: unknown) => (err as { name?: string } | undefined)?.name === "AbortError",
  },
});

// The helper reads the key through the keychain-aware resolver, never the
// SDK's file-only loader (strict keychain mode retires the session file).
let walletKey: string | undefined = "test-solana-key";
// What solanaKeyUnavailableReason() answers when there is no key: undefined
// means "no wallet anywhere", a string means "the keychain would not open".
let keyUnavailableReason: string | undefined;
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    resolveSolanaKey: () => walletKey,
    solanaKeyUnavailableReason: () => (walletKey ? undefined : keyUnavailableReason),
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => (u.startsWith("http") ? u : `https://blockrun.ai/api${u.startsWith("/api/") ? u.slice(4) : u}`),
  },
});

const baseDetails = () => ({
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  recipient: "recipient",
  amount: "500000",
  extra: { feePayer: "fee-payer" },
  resource: { url: "https://sol.blockrun.ai/api/v1/videos/generations" },
});
let details: Record<string, unknown> = baseDetails();
class FakePaymentError extends Error { constructor(m: string) { super(m); this.name = "PaymentError"; } }
mock.module("@blockrun/llm", {
  namedExports: {
    SolanaLLMClient: { SOLANA_API_URL: "https://sol.blockrun.ai/api" },
    PaymentError: FakePaymentError,
    SOLANA_NETWORK: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    solanaPublicKey: async () => "payer",
    solanaKeyToBytes: async () => new Uint8Array(64),
    createSolanaPaymentPayload: async (...args: unknown[]) => {
      signCalls++;
      if (failSignOnCall === signCalls) throw new Error("rpc blip");
      signaturesCreated++;
      signOptions.push(args[5] as Record<string, unknown>);
      return `signed-svm-payment-${signaturesCreated}`;
    },
    parsePaymentRequired: () => ({}),
    extractPaymentDetails: () => details,
  },
});

const { solanaPaidAsyncPost, solanaPaidPost } = await import("../src/utils/solana-402.js");
const { JobFailedError } = await import("../src/utils/poll.js");
const { BilledJobError } = await import("../src/utils/api-key-call.js");

beforeEach(() => {
  script = []; requests = []; signaturesCreated = 0; signOptions = []; timeouts = [];
  failSignOnCall = null; signCalls = 0; walletKey = "test-solana-key"; keyUnavailableReason = undefined; details = baseDetails();
});
// Unconsumed scripted responses fail the test that owns them, not the next one.
afterEach(() => { assert.equal(script.length, 0, "unconsumed scripted responses"); });

const POLL = "/api/v1/videos/generations/vid_1?model=x&duration=5&sig=abc";
const quote = () => ({ status: 402, ok: false, headers: headers({ "payment-required": "quote" }), json: async () => ({}) });
const submit = (pollUrl: string = POLL, status = 202) => ({ status, ok: true, headers: headers(), json: async () => ({ id: "vid_1", status: "queued", poll_url: pollUrl }) });
const poll = (status: string, extra: Record<string, unknown> = {}, withReceipt = status === "completed") => ({
  status: status === "completed" ? 200 : 202,
  ok: true,
  headers: headers(withReceipt ? { "x-payment-receipt": "solana-tx" } : {}),
  json: async () => ({ status, ...extra }),
});
const paymentResponse = (errorReason: string) => Buffer.from(JSON.stringify({ success: false, network: "solana", errorReason })).toString("base64");
const settleFail402 = (errorReason = "Transaction simulation failed: Blockhash not found") =>
  ({ status: 402, ok: false, headers: headers({ "payment-response": paymentResponse(errorReason) }), json: async () => ({ error: "Payment settlement failed" }) });
const challenge402 = () => ({ status: 402, ok: false, headers: headers({ "payment-required": "fresh" }), json: async () => ({}) });
// pollOwnership:false — this suite pins the payment-signed polling path, which
// is the fallback when the gateway refuses the ownership proof and still the
// path every settling video poll takes. The proof path has its own suite,
// test/solana-poll-ownership.test.ts.
// paidPollSpacingMs:0 — the scripts here are strict sequences of answers;
// delivery-poll spacing has its own suite (test/solana-delivery-polls.test.ts).
const fast = { pollBudgetMs: 10_000, pollIntervalMs: 1, pollOwnership: false, paidPollSpacingMs: 0 };
const gets = () => requests.filter((r) => r.method === "GET");
const posts = () => requests.filter((r) => r.method === "POST");

test("async Solana flow submits once, retries only idempotent polls, and returns the receipt", async () => {
  script = [
    quote,
    () => submit(),
    () => { throw new TypeError("transient disconnect"); },
    () => poll("in_progress"),
    () => poll("completed", { data: [{ url: "https://blockrun.ai/media/vid_1.mp4" }] }),
  ];
  const result = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "test" }, fast);
  assert.equal(result.paidUsd, 0.5);
  assert.equal(result.txHash, "solana-tx");
  assert.equal(result.jobId, "vid_1");
  assert.equal((result.data.data as Array<{ url: string }>)[0].url, "https://blockrun.ai/media/vid_1.mp4");
  assert.equal(posts().length, 2, "probe + one paid submit only");
  assert.equal(gets().length, 3);
  assert.equal(signaturesCreated, 1);
  assert.equal(gets()[0].url, `https://sol.blockrun.ai${POLL}`, "poll_url resolves against the gateway origin verbatim (its sig query is HMAC-bound)");
  assert.equal(gets()[0].headers["PAYMENT-SIGNATURE"], "signed-svm-payment-1");
});

test("a gateway cannot redirect the payment-bearing poll to another origin", async () => {
  script = [quote, () => submit("https://evil.example/poll/vid_1")];
  await assert.rejects(
    solanaPaidAsyncPost("/v1/videos/generations", { prompt: "test" }, fast),
    /off-gateway poll URL.*No charge was made/,
  );
  assert.equal(requests.some((request) => request.url.includes("evil.example")), false);
});

test("the authoritative quote hook runs before any Solana payment is signed", async () => {
  script = [quote];
  await assert.rejects(
    solanaPaidAsyncPost("/v1/videos/generations", { prompt: "test" }, { onQuote: () => { throw new Error("budget exceeded"); } }),
    /budget exceeded/,
  );
  assert.equal(signaturesCreated, 0);
  assert.equal(requests.length, 1);
});

test("an off-gateway resource URL in the quote is never what gets signed", async () => {
  details = { ...baseDetails(), resource: { url: "https://evil.example/v1/videos/generations" } };
  script = [quote, () => submit(), () => poll("completed", { data: [{ url: "u" }] })];
  await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(signOptions[0].resourceUrl, "https://sol.blockrun.ai/api/v1/videos/generations");
});

test("a non-Solana challenge and a missing feePayer are refused before signing", async () => {
  details = { ...baseDetails(), network: "eip155:8453" };
  script = [quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /Expected a Solana payment quote/);
  details = { ...baseDetails(), extra: {} };
  script = [quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /Missing feePayer/);
  assert.equal(signaturesCreated, 0);
});

test("an unreadable quote amount is never signed", async () => {
  details = { ...baseDetails(), amount: "not-a-number" };
  script = [quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /unreadable amount/);
  assert.equal(signaturesCreated, 0);
});

// D3/D30: 783cfb3 taught buildSolanaClient that "the keychain would not open"
// is not "no wallet" — telling that user to run setup invites a second wallet
// — and left the two manual-402 helpers saying the old thing. Both helpers
// now say what buildSolanaClient says, and neither is a funding error: image's
// catch turns a PaymentError into "out of funds", which is wrong twice over.
for (const [label, run] of [
  ["solanaPaidAsyncPost", () => solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast)],
  ["solanaPaidPost", () => solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000)],
] as const) {
  test(`${label}: a locked keychain is 'unlock and retry', never 'run setup', and not a funding error`, async () => {
    walletKey = undefined;
    keyUnavailableReason = "the OS keychain could not be read (security exit 51)";
    await assert.rejects(run(), (err: Error) => {
      assert.match(err.message, /Cannot reach your Solana wallet key/);
      assert.match(err.message, /security exit 51/);
      assert.match(err.message, /unlock it and retry/);
      assert.match(err.message, /Nothing was charged/);
      assert.doesNotMatch(err.message, /action:"setup"|No Solana wallet/, "must not invite a second wallet");
      assert.notEqual(err.name, "PaymentError", "a locked keychain is not an empty wallet");
      return true;
    });
    assert.equal(requests.length, 0);
  });

  test(`${label}: no wallet anywhere names setup as the remedy and is not a funding error`, async () => {
    walletKey = undefined;
    keyUnavailableReason = undefined;
    await assert.rejects(run(), (err: Error) => {
      assert.match(err.message, /No Solana wallet on this machine yet/);
      assert.match(err.message, /action:"setup"/);
      assert.match(err.message, /Nothing was charged/);
      assert.notEqual(err.name, "PaymentError");
      return true;
    });
    assert.equal(requests.length, 0);
  });
}

test("a paid route that answers 2xx instead of a quote is a fault, not a free render", async () => {
  script = [() => ({ status: 200, ok: true, headers: headers(), json: async () => ({ data: [{ url: "u" }] }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /Unexpected status 200/);
  assert.equal(signaturesCreated, 0);
});

test("a rejected paid submit is a PaymentError and issues no polls", async () => {
  script = [quote, quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
    assert.match(err.message, /Payment was rejected/);
    assert.ok(err instanceof FakePaymentError, "a 402 on the paid submit with no reason is a funding problem");
    return true;
  });
  assert.equal(gets().length, 0);
});

test("a synchronous 200 submit without poll_url returns without polling", async () => {
  script = [quote, () => ({ status: 200, ok: true, headers: headers({ "x-payment-receipt": "sync-tx" }), json: async () => ({ status: "completed", data: [{ url: "u" }] }) })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "sync-tx");
  assert.equal(gets().length, 0);
});

test("a 200 submit that carries poll_url is an async job and gets polled", async () => {
  script = [quote, () => submit(POLL, 200), () => poll("completed", { data: [{ url: "u" }] })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(gets().length, 1);
});

test("a 202 without poll_url and a non-2xx submit are refused", async () => {
  script = [quote, () => ({ status: 202, ok: true, headers: headers(), json: async () => ({ id: "vid_1", status: "queued" }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /missing poll_url/);
  script = [quote, () => ({ status: 500, ok: false, headers: headers(), json: async () => ({ error: "boom" }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /API error 500/);
});

// The proactive re-sign is gone: it signed a fresh, settleable SPL transfer
// every 20s for the whole 15-minute budget. A pending payment-signed poll
// reuses a signature while it is young (SOLANA_ASYNC_SIGNATURE_MAX_AGE_MS);
// only age or a refusal re-signs, and both are capped per job.
test("pending payment-signed polls reuse a young signature: no per-poll or proactive re-sign", async () => {
  script = [quote, () => submit(), ...Array.from({ length: 6 }, () => () => poll("in_progress")), () => poll("completed", { data: [{ url: "u" }] })];
  // resignIntervalMs:0 is how the removed option asked for a re-sign before
  // every poll; nothing may honour it now.
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, resignIntervalMs: 0 } as Parameters<typeof solanaPaidAsyncPost>[2]);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(signaturesCreated, 1, "the submit's signature only");
  assert.ok(gets().every((g) => g.headers["PAYMENT-SIGNATURE"] === "signed-svm-payment-1"));
});

test("a stale-blockhash settle 402 re-signs against an identical unpaid challenge and completes", async () => {
  script = [quote, () => submit(), settleFail402, challenge402, () => poll("completed", { data: [{ url: "u" }] })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(signaturesCreated, 2);
  const [paid, challenge, retry] = gets();
  assert.equal(paid.headers["PAYMENT-SIGNATURE"], "signed-svm-payment-1");
  assert.equal(challenge.headers["PAYMENT-SIGNATURE"], undefined, "the challenge GET is unpaid");
  assert.equal(retry.headers["PAYMENT-SIGNATURE"], "signed-svm-payment-2");
  assert.equal(signOptions[1].resourceUrl, "https://sol.blockrun.ai/api/v1/videos/generations");
});

test("a refreshed challenge that re-prices, re-routes or re-sponsors the job is refused", async () => {
  for (const mutation of [{ amount: "900000" }, { recipient: "someone-else" }, { extra: { feePayer: "other-fee-payer" } }]) {
    script = [quote, () => submit(), settleFail402, () => { details = { ...baseDetails(), ...mutation }; return challenge402(); }];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /changed the payment amount, recipient or fee payer.*No charge was made/);
    assert.equal(signaturesCreated, 1, "nothing signed after the mutated challenge");
    details = baseDetails(); signaturesCreated = 0; requests = [];
  }
});

test("a transient failure on the challenge GET does not abandon the job", async () => {
  script = [quote, () => submit(), settleFail402, () => { throw new TypeError("reset"); }, settleFail402, challenge402, () => poll("completed", { data: [{ url: "u" }] })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(signaturesCreated, 2);
});

test("reactive re-signs are bounded and exhaustion names the claimable job, not a funding problem", async () => {
  script = [quote, () => submit(), settleFail402, challenge402, settleFail402];
  await assert.rejects(
    solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, maxReactiveResigns: 1 }),
    (err: Error) => {
      assert.match(err.message, /did not go through after 1 re-signs/);
      assert.match(err.message, /Blockhash not found/);
      assert.match(err.message, /claimable.*job vid_1/);
      assert.match(err.message, /no charge was made/);
      assert.doesNotMatch(err.message, /rejected|balance|insufficient/i, "must not route to the top-up flow");
      return true;
    },
  );
  assert.equal(signaturesCreated, 2);
});

test("a permanent settle reason is a PaymentError routed to funding", async () => {
  script = [quote, () => submit(), () => settleFail402("insufficient funds for transfer")];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /Payment was rejected.*insufficient funds.*claimable/);
  assert.equal(signaturesCreated, 1, "no re-sign against a wallet that cannot pay");
});

test("a poll answer carrying a receipt is settlement even when its body is malformed", async () => {
  script = [quote, () => submit(), () => ({ status: 200, ok: true, headers: headers({ "x-payment-receipt": "solana-tx" }), json: async () => { throw new SyntaxError("truncated"); } })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(r.paidUsd, 0.5);
  assert.deepEqual(r.data, {});
});

test("a completed body without a receipt is still returned, with no txHash", async () => {
  script = [quote, () => submit(), () => poll("completed", { data: [{ url: "u" }] }, false)];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, undefined);
  assert.equal((r.data.data as Array<{ url: string }>)[0].url, "u");
});

test("a completed status on a non-2xx poll is not trusted", async () => {
  script = [quote, () => submit(), () => ({ status: 500, ok: false, headers: headers(), json: async () => ({ status: "completed", data: [{ url: "u" }] }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /Video generation poll error 500/);
});

test("a failed job rejects without a receipt and a 504 is retried", async () => {
  script = [quote, () => submit(), () => ({ status: 504, ok: false, headers: headers(), json: async () => ({}) }), () => poll("failed", { error: "render exploded" })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
    assert.match(err.message, /render exploded.*No payment was taken/);
    // Typed, so a tool can recognise the verdict when the upstream text says
    // "aborted due to timeout" (C13) — the prose is the gateway's, not ours.
    assert.ok(err instanceof JobFailedError, `expected JobFailedError, got ${err.name}`);
    assert.equal((err as InstanceType<typeof JobFailedError>).jobId, "vid_1");
    return true;
  });
  assert.equal(gets().length, 2);
});

test("deadline expiry reports the last status and the claimable job", async () => {
  script = [quote, () => submit(), ...Array.from({ length: 200 }, () => () => poll("in_progress"))];
  await assert.rejects(
    solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { pollBudgetMs: 30, pollIntervalMs: 1 }),
    /did not complete within 0s \(last status: in_progress\).*claimable.*job vid_1/,
  );
  script = [];
});

test("every request is clamped to the remaining budget (no request may outlive the deadline)", async () => {
  script = [quote, () => submit(), () => poll("in_progress"), () => poll("completed", { data: [{ url: "u" }] })];
  await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { pollBudgetMs: 5_000, pollIntervalMs: 1, pollTimeoutMs: 60_000, submitTimeoutMs: 30_000 });
  assert.equal(timeouts.length, 4);
  for (const t of timeouts) assert.ok(t > 0 && t <= 5_000, `timeout ${t} exceeds the 5s budget`);
  assert.ok(timeouts[1] <= 5_000 && timeouts[2] <= 5_000, "submit and poll were both clamped below their 30s/60s defaults");
});

// ---------------------------------------------------------------------------
// Round-3 additions: the paid-request hooks, the 402 classification, the
// caller labels, settled-at-submit routes, and the deadline wording.
// ---------------------------------------------------------------------------

test("onPaidRequest fires immediately before every request carrying PAYMENT-SIGNATURE and onPaidResponse after each answer", async () => {
  const events: string[] = [];
  script = [
    () => { events.push("quote"); return quote(); },
    () => { events.push("submit"); return submit(); },
    () => { events.push("poll1"); throw new TypeError("transient disconnect"); },
    () => { events.push("poll2"); return poll("in_progress"); },
    () => { events.push("poll3"); return poll("completed", { data: [{ url: "u" }] }); },
  ];
  await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, {
    ...fast,
    onQuote: () => events.push("onQuote"),
    onPaidRequest: () => events.push("armed"),
    onPaidResponse: () => events.push("settled"),
  });
  // Nothing is armed around the unpaid quote; every signed request is armed
  // before it leaves and settled only when an answer arrives — the dropped
  // poll leaves the tracker armed, which is the whole point.
  assert.deepEqual(events, ["quote", "onQuote", "armed", "submit", "settled", "armed", "poll1", "armed", "poll2", "settled", "armed", "poll3", "settled"]);
});

test("the unpaid re-sign challenge GET is not a paid request and fires neither hook", async () => {
  const events: string[] = [];
  script = [quote, () => submit(), settleFail402, () => { events.push("challenge"); return challenge402(); }, () => poll("completed", { data: [{ url: "u" }] })];
  await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, {
    ...fast,
    onPaidRequest: () => events.push("armed"),
    onPaidResponse: () => events.push("settled"),
  });
  assert.deepEqual(events, ["armed", "settled", "armed", "settled", "challenge", "armed", "settled"]);
});

test("solanaPaidPost arms before the paid POST only, and settles on its answer", async () => {
  const events: string[] = [];
  script = [
    () => { events.push("quote"); return quote(); },
    () => { events.push("paid"); return { status: 200, ok: true, headers: headers({ "x-payment-receipt": "tx" }), json: async () => ({ data: [{ url: "u" }] }) }; },
  ];
  const r = await solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000, {
    onQuote: () => events.push("onQuote"),
    onPaidRequest: () => events.push("armed"),
    onPaidResponse: () => events.push("settled"),
  });
  assert.equal(r.paidUsd, 0.5);
  assert.deepEqual(events, ["quote", "onQuote", "armed", "paid", "settled"]);
});

test("a signing failure after onQuote never reaches onPaidRequest — nothing carrying a payment left the machine", async () => {
  let armed = 0;
  failSignOnCall = 1;
  script = [quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, onPaidRequest: () => { armed++; } }), /rpc blip/);
  assert.equal(armed, 0);
  assert.equal(posts().length, 1, "only the unpaid quote went out");
});

// D2: the gateway's PAYMENT-RESPONSE reason splits into two very different
// remedies. "insufficient" is the wallet; everything else on the permanent
// list is the signature or the authorization — sending that user to a
// Coinbase top-up page is the wrong door, and isPaymentRejectionError's
// substring match ("rejected", "balance") is exactly what routed it there.
const INVALID_AUTH_REASONS = ["invalid signature", "invalid payment", "unauthorized", "forbidden", "invalid_payload", "expired"];
for (const reason of INVALID_AUTH_REASONS) {
  test(`a paid submit 402 whose reason is '${reason}' is a signing/authorization fault, not a funding error`, async () => {
    script = [quote, () => ({ status: 402, ok: false, headers: headers({ "payment-response": paymentResponse(`verify failed: ${reason}`) }), json: async () => ({ error: "Payment verification failed" }) })];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
      assert.notEqual(err.name, "PaymentError");
      assert.match(err.message, /refused the payment signature/);
      assert.match(err.message, /signing\/authorization fault, not a funding problem/);
      assert.match(err.message, new RegExp(reason.replace("_", "_")));
      assert.match(err.message, /no charge was made/i);
      assert.doesNotMatch(err.message, /rejected|balance|insufficient/i, "must not route to the top-up branch");
      return true;
    });
    assert.equal(gets().length, 0);
  });

  test(`a settle-time poll 402 whose reason is '${reason}' names the claimable job and is not a funding error`, async () => {
    script = [quote, () => submit(), () => settleFail402(`settle failed: ${reason}`)];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
      assert.notEqual(err.name, "PaymentError");
      assert.match(err.message, /refused the payment signature while settling the completed job/);
      assert.match(err.message, /not a funding problem/);
      assert.match(err.message, /no charge was made/i);
      assert.match(err.message, /claimable.*job vid_1/);
      assert.doesNotMatch(err.message, /rejected|balance|insufficient/i);
      return true;
    });
    assert.equal(signaturesCreated, 1, "no re-sign against a signature the gateway refused outright");
  });
}

test("a paid submit 402 whose reason says 'insufficient' stays a PaymentError, with the reason", async () => {
  script = [quote, () => ({ status: 402, ok: false, headers: headers({ "payment-response": paymentResponse("insufficient funds for transfer") }), json: async () => ({}) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
    assert.ok(err instanceof FakePaymentError);
    assert.match(err.message, /Payment was rejected.*insufficient funds/);
    return true;
  });
});

test("solanaPaidPost classifies its paid-POST 402 the same way", async () => {
  script = [quote, () => ({ status: 402, ok: false, headers: headers({ "payment-response": paymentResponse("invalid signature") }), json: async () => ({}) })];
  await assert.rejects(solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000), (err: Error) => {
    assert.notEqual(err.name, "PaymentError");
    assert.match(err.message, /signing\/authorization fault/);
    assert.match(err.message, /no charge was made/i);
    assert.doesNotMatch(err.message, /rejected|balance|insufficient/i);
    return true;
  });
  script = [quote, () => ({ status: 402, ok: false, headers: headers(), json: async () => ({}) })];
  await assert.rejects(solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000), (err: Error) => err instanceof FakePaymentError);
});

test("quote-validation refusals are gateway faults, not funding errors", async () => {
  // Every one of these says "no charge was made" and none is the wallet's
  // fault; image.ts turns a PaymentError into "out of funds" plus a top-up note.
  const cases: Array<[string, () => void, Array<() => unknown>, RegExp]> = [
    ["non-Solana network", () => { details = { ...baseDetails(), network: "eip155:8453" }; }, [quote], /Expected a Solana payment quote/],
    ["missing feePayer", () => { details = { ...baseDetails(), extra: {} }; }, [quote], /Missing feePayer/],
    ["unreadable amount", () => { details = { ...baseDetails(), amount: "x" }; }, [quote], /unreadable amount/],
    ["off-gateway poll", () => {}, [quote, () => submit("https://evil.example/poll")], /off-gateway poll URL/],
    ["mutated challenge", () => {}, [quote, () => submit(), settleFail402, () => { details = { ...baseDetails(), amount: "900000" }; return challenge402(); }], /changed the payment amount/],
  ];
  for (const [label, arrange, wire, expect] of cases) {
    details = baseDetails(); arrange(); script = wire;
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
      assert.match(err.message, expect, label);
      assert.notEqual(err.name, "PaymentError", `${label}: not a funding error`);
      return true;
    });
    details = baseDetails(); requests = []; signaturesCreated = 0;
  }
});

// D1/D22: music routes its Solana rail through this helper and every give-up
// said "Video generation" and "re-running blockrun_video".
test("the caller's labels reach every message; the defaults are video's", async () => {
  const music = { ...fast, what: "Music generation", tool: "blockrun_music" };
  // A music job's own poll URL: the recovery message quotes it verbatim.
  const AUDIO_POLL = "/api/v1/audio/generations/aud_1";
  script = [quote, () => submit(AUDIO_POLL), () => poll("failed", { error: "boom" })];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music), (err: Error) => {
    assert.match(err.message, /^Music generation failed upstream: boom/);
    assert.doesNotMatch(err.message, /video/i);
    return true;
  });
  script = [quote, () => submit(AUDIO_POLL), ...Array.from({ length: 200 }, () => () => poll("in_progress"))];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, pollBudgetMs: 30 }), (err: Error) => {
    assert.match(err.message, /^Music generation did not complete within/);
    assert.match(err.message, /re-running blockrun_music would start and charge a new job/);
    assert.doesNotMatch(err.message, /video/i);
    return true;
  });
  script = [];
  script = [quote, () => submit(), () => ({ status: 500, ok: false, headers: headers(), json: async () => ({}) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music), /Music generation poll error 500/);
  script = [quote, () => submit(), ...Array.from({ length: 200 }, () => () => poll("in_progress"))];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 30 }), /Video generation did not complete within.*re-running blockrun_video/);
  script = [];
});

// The deadline message says what the helper KNOWS. With the hooks it knows
// whether a signed poll was outstanding when the budget ran out; before, it
// always said "a poll still in flight can settle" and the tools booked on it.
test("deadline with the last poll answered: no request is outstanding, so no charge was made", async () => {
  script = [quote, () => submit(), ...Array.from({ length: 200 }, () => () => poll("in_progress"))];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 30 }), (err: Error) => {
    assert.match(err.message, /last poll was answered/);
    assert.match(err.message, /no charge was made/i);
    assert.doesNotMatch(err.message, /still in flight/);
    return true;
  });
  script = [];
});

test("deadline with the last poll dropped: a signed poll is still in flight and can settle server-side", async () => {
  let n = 0;
  script = [quote, () => submit(), ...Array.from({ length: 200 }, () => () => { n++; throw new TypeError("fetch failed"); })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 30 }), (err: Error) => {
    assert.match(err.message, /still in flight at the deadline/);
    assert.match(err.message, /can settle server-side/);
    assert.doesNotMatch(err.message, /no charge was made/i);
    return true;
  });
  assert.ok(n >= 1);
  script = [];
});

// Settled-at-submit routes. sol.blockrun.ai's audio route (blockrun_music)
// settles the SPL transfer OPTIMISTICALLY when the POST is accepted — the
// 202 says payment_status "settled_optimistic" and carries X-Payment-Optimistic
// — and the poll GET is pure delivery. So on that route a failed job, a
// deadline or a poll error is a CERTAIN charge, not "no payment was taken",
// and the helper hands the tool the same BilledJobError the account rail uses.
const optimistic202 = () => ({
  status: 202, ok: true, headers: headers({ "x-payment-optimistic": "true" }),
  json: async () => ({ id: "aud_1", status: "queued", poll_url: "/api/v1/audio/generations/aud_1", payment_status: "settled_optimistic" }),
});
const bodyOnly202 = () => ({
  status: 202, ok: true, headers: headers(),
  json: async () => ({ id: "aud_1", status: "queued", poll_url: "/api/v1/audio/generations/aud_1", payment_status: "settled_optimistic" }),
});
const music = { ...fast, what: "Music generation", tool: "blockrun_music" };

test("settled-at-submit: a failed job is a BilledJobError carrying the quote and the job — the charge stands", async () => {
  for (const submitted of [optimistic202, bodyOnly202]) {
    script = [quote, submitted, () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ status: "failed", error: "The operation was aborted due to timeout", note: "Payment was settled optimistically at POST" }) })];
    await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music), (err: Error) => {
      assert.ok(err instanceof BilledJobError, `expected BilledJobError, got ${err.name}: ${err.message}`);
      const billed = err as InstanceType<typeof BilledJobError>;
      assert.equal(billed.billing, "billed");
      assert.equal(billed.paidUsd, 0.5);
      assert.equal(billed.jobId, "aud_1");
      assert.match(err.message, /^Music generation failed upstream: The operation was aborted due to timeout/);
      assert.match(err.message, /settled .*at submit/i);
      assert.match(err.message, /charge stands/);
      assert.doesNotMatch(err.message, /No payment was taken|no charge was made/i);
      return true;
    });
    requests = []; signaturesCreated = 0;
  }
});

test("settled-at-submit: the deadline and a poll error are BilledJobErrors that name the claimable job", async () => {
  script = [quote, optimistic202, ...Array.from({ length: 200 }, () => () => poll("in_progress"))];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, pollBudgetMs: 30 }), (err: Error) => {
    assert.ok(err instanceof BilledJobError);
    assert.match(err.message, /did not complete within/);
    assert.match(err.message, /charge stands/);
    assert.match(err.message, /claimable.*job aud_1.*re-running blockrun_music/);
    assert.doesNotMatch(err.message, /no charge was made|can settle server-side/i);
    return true;
  });
  script = [];
  script = [quote, optimistic202, () => ({ status: 500, ok: false, headers: headers(), json: async () => ({ error: "boom" }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music), (err: Error) => {
    assert.ok(err instanceof BilledJobError);
    assert.match(err.message, /poll error 500/);
    assert.match(err.message, /charge stands/);
    return true;
  });
});

test("settled-at-submit: a completed poll with no receipt header still returns the quote as paid", async () => {
  script = [quote, optimistic202, () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ status: "completed", data: [{ url: "https://blockrun.ai/media/t.mp3" }], payment: { status: "settled_at_post" } }) })];
  const r = await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music);
  assert.equal(r.paidUsd, 0.5);
  assert.equal(r.jobId, "aud_1");
  assert.equal(r.txHash, undefined);
});

// A settled-at-submit route's paid poll is VERIFIED by the gateway (it learns
// the payer that way) and never charged. Verification simulates the
// transaction, so the submit's own, already-landed transfer is rejected:
// delivery polls carry a fresh signature, pinned to the submit's terms.
// test/solana-delivery-polls.test.ts runs this against a gateway that
// rejects stale and landed transactions the way the real one does.
test("settled-at-submit: payment-signed polls never carry the submit's landed transaction", async () => {
  script = [quote, optimistic202, () => poll("in_progress"), () => poll("in_progress"), () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ status: "completed", data: [{ url: "u" }] }) })];
  const r = await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music);
  assert.equal(r.paidUsd, 0.5);
  assert.equal(signaturesCreated, 2, "the submit + one delivery signature, reused while young");
  assert.deepEqual(gets().map((g) => g.headers["PAYMENT-SIGNATURE"]), ["signed-svm-payment-2", "signed-svm-payment-2", "signed-svm-payment-2"]);
  assert.deepEqual(signOptions[1], signOptions[0], "pinned to the submit's terms");
});

test("settled-at-submit: a refused delivery poll re-signs within the cap, and the cap ends in the recovery message", async () => {
  const refused = () => ({ status: 402, ok: false, headers: headers(), json: async () => ({ error: "Payment verification failed" }) });
  script = [quote, optimistic202, ...Array.from({ length: 10 }, () => refused)];
  await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, maxDeliverySignatures: 3 }), (err: Error) => {
    assert.ok(err instanceof BilledJobError, `${err.name}: ${err.message}`);
    assert.equal((err as InstanceType<typeof BilledJobError>).billing, "billed");
    assert.match(err.message, /stopped after 3 delivery signatures/);
    assert.match(err.message, /charge stands/);
    assert.match(err.message, /job aud_1/);
    assert.match(err.message, /GET https:\/\/sol\.blockrun\.ai\/api\/v1\/audio\/generations\/aud_1 from this same wallet/, "manual resume steps");
    assert.match(err.message, /blockrun-poll:v1:audio:aud_1:<unix seconds>/);
    assert.doesNotMatch(err.message, /no charge was made/i);
    return true;
  });
  assert.equal(signaturesCreated, 1 + 3, "the submit + the cap");
  assert.equal(gets().length, 3, "one paid poll per delivery signature, then nothing left to try");
  script = [];
});

test("payment-on-completion routes keep their plain refusals: a re-priced challenge is not a billed job", async () => {
  script = [quote, () => submit(), settleFail402, () => { details = { ...baseDetails(), amount: "900000" }; return challenge402(); }];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
    assert.equal(err instanceof BilledJobError, false);
    assert.match(err.message, /No charge was made/);
    return true;
  });
  details = baseDetails();
});

test("payment-on-completion routes (video) are untouched by the settled-at-submit branch", async () => {
  script = [quote, () => submit(), () => poll("failed", { error: "boom", payment_status: "not_charged" })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
    assert.ok(err instanceof JobFailedError);
    assert.equal(err instanceof BilledJobError, false);
    return true;
  });
});

// C15: the Solana audio route holds the paid POST inline for up to 60s and
// settles at POST regardless; the helper's 30s default was sized for the
// always-202 video route. The submit timeout is per-route, and the caller's
// value must reach the wire.
test("submitTimeoutMs is honoured on the paid submit", async () => {
  script = [quote, optimistic202, () => poll("completed", { data: [{ url: "u" }] }, false)];
  await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, submitTimeoutMs: 95_000, pollBudgetMs: 240_000 });
  assert.equal(timeouts[1], 95_000, `paid submit timeout was ${timeouts[1]}`);
});

// An edge 502/503/504 on the paid submit carries no settlement header, so the
// caller's knowledge of the route decides. A route that settles at POST
// (image, music — the default) leaves the tracker armed: the origin may have
// settled. A payment-on-completion route (video) settles it: its submit
// cannot move money, and booking it would be a phantom spend.
for (const status of [502, 504]) {
  test(`an edge ${status} on the submit leaves the tracker armed by default`, async () => {
    const events: string[] = [];
    script = [quote, () => ({ status, ok: false, headers: headers(), json: async () => ({ error: "upstream unavailable" }) })];
    await assert.rejects(solanaPaidAsyncPost("/v1/images/generations", { prompt: "t" }, {
      ...fast,
      onPaidRequest: () => events.push("armed"),
      onPaidResponse: () => events.push("settled"),
    }), new RegExp(String(status)));
    assert.deepEqual(events, ["armed"]);
  });

  test(`an edge ${status} on a payment-on-completion submit settles the tracker`, async () => {
    const events: string[] = [];
    script = [quote, () => ({ status, ok: false, headers: headers(), json: async () => ({ error: "upstream unavailable" }) })];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, {
      ...fast,
      submitMaySettle: false,
      onPaidRequest: () => events.push("armed"),
      onPaidResponse: () => events.push("settled"),
    }), new RegExp(String(status)));
    assert.deepEqual(events, ["armed", "settled"]);
  });
}

// The edge set is the shared ORIGIN_DID_NOT_ANSWER. A 503 is the gateway's own
// answer everywhere else (chat, path tools, the Base and account rails), so the
// helper must not leave it armed: in-flight would read it as an answer and the
// "precaution" would book nothing anyway, just less honestly.
test("a 503 on the submit is an answer: the tracker is settled", async () => {
  const events: string[] = [];
  script = [quote, () => ({ status: 503, ok: false, headers: headers(), json: async () => ({ error: "upstream unavailable" }) })];
  await assert.rejects(solanaPaidAsyncPost("/v1/images/generations", { prompt: "t" }, {
    ...fast,
    onPaidRequest: () => events.push("armed"),
    onPaidResponse: () => events.push("settled"),
  }), /503/);
  assert.deepEqual(events, ["armed", "settled"]);
});

// Regression r5: giving every submit error its statusCode made a video
// (payment-on-completion) edge 504 book a phantom maybe-charge, because
// mayHaveSettled books any edge status on a request that carried a payment.
for (const status of [502, 504]) {
  test(`an edge ${status} on a payment-on-completion submit is NOT booked by the real tracker`, async () => {
    const { trackPaidRequest } = await import("../src/utils/in-flight.js");
    const paid = trackPaidRequest();
    script = [quote, () => ({ status, ok: false, headers: headers(), json: async () => ({ error: "upstream unavailable" }) })];
    const err = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, {
      ...fast,
      submitMaySettle: false,
      onPaidRequest: () => paid.arm(0.5),
      onPaidResponse: () => paid.settle(),
    }).then(() => assert.fail("expected a throw"), (e: unknown) => e);
    assert.equal(paid.mayHaveSettled(err), false, "a video submit cannot move money");
  });
}

// Audit r5 (P1): the helper left an edge 504 armed so the tool would book it,
// then threw a status-less "API error 504: {}". in-flight reads the verdict off
// statusCode, never prose, so mayHaveSettled said false and nothing was booked
// for a submit the origin may have settled. The image test only passed because
// its fake body happened to contain the word "timeout".
for (const status of [502, 504]) {
  test(`an edge ${status} on a settling submit is booked as a maybe by the real tracker`, async () => {
    const { trackPaidRequest } = await import("../src/utils/in-flight.js");
    const paid = trackPaidRequest();
    // A body with no timeout/abort wording: the verdict must come from the status.
    script = [quote, () => ({ status, ok: false, headers: headers(), json: async () => { throw new SyntaxError("Unexpected token <"); } })];
    const err = await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, {
      ...fast,
      onPaidRequest: () => paid.arm(0.08),
      onPaidResponse: () => paid.settle(),
    }).then(() => assert.fail("expected a throw"), (e: unknown) => e);
    assert.equal((err as { statusCode?: number }).statusCode, status);
    assert.equal(paid.mayHaveSettled(err), true, "an armed edge status must be booked as a precaution");
  });
}

// ---------------------------------------------------------------------------
// Payment terms: Solana MAINNET only, USDC only, a bounded lifetime.
// ---------------------------------------------------------------------------

test("a devnet, testnet or EVM network in the quote is refused before signing — the solana: prefix alone is not enough", async () => {
  for (const network of [
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", // devnet
    "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z", // testnet
    "solana:",
    "eip155:84532",
    undefined,
  ]) {
    details = { ...baseDetails(), network };
    script = [quote];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
      assert.match(err.message, /Expected a Solana payment quote/, String(network));
      assert.match(err.message, /No charge was made/);
      return true;
    });
    assert.equal(signaturesCreated, 0, `${String(network)}: nothing signed`);
    requests = [];
  }
});

test("the full genesis-hash form of Solana mainnet is the same chain and is accepted", async () => {
  details = { ...baseDetails(), network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" };
  script = [quote, () => submit(), () => poll("completed", { data: [{ url: "u" }] })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
});

test("a quote naming a mint other than USDC is refused unsigned (the SDK would pay USDC at that atomic amount)", async () => {
  details = { ...baseDetails(), asset: "So11111111111111111111111111111111111111112" };
  script = [quote];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), /only pays USDC.*No charge was made/);
  assert.equal(signaturesCreated, 0);
});

test("an authorization lifetime that is not a number of seconds in (0, 3600] is refused, not clamped", async () => {
  for (const maxTimeoutSeconds of [0, -1, 3601, 86_400 * 365, "300", 1.5, NaN]) {
    details = { ...baseDetails(), maxTimeoutSeconds };
    script = [quote];
    await assert.rejects(solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000), (err: Error) => {
      assert.match(err.message, /authorization valid for/, String(maxTimeoutSeconds));
      assert.match(err.message, /No charge was made/);
      return true;
    });
    assert.equal(signaturesCreated, 0, `${String(maxTimeoutSeconds)}: nothing signed`);
    requests = [];
  }
  details = { ...baseDetails(), maxTimeoutSeconds: 600 };
  script = [quote, () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ data: [{ url: "u" }] }) })];
  await solanaPaidPost("/v1/images/generations", { prompt: "t" }, 1_000);
  assert.equal(signOptions[0].maxTimeoutSeconds, 600, "a valid lifetime is signed as quoted");
});

// ---------------------------------------------------------------------------
// Bounded poll signatures on payment-on-completion routes.
// ---------------------------------------------------------------------------

const held402 = () => ({
  status: 402, ok: false,
  headers: headers({ "payment-response": paymentResponse("prior settlement outcome not yet resolvable"), "retry-after": "0" }),
  json: async () => ({ error: "Payment settlement outcome unknown" }),
});

test("a settlement held forever is bounded by a re-sign count, not just the deadline, and ends in the recovery message", async () => {
  script = [quote, () => submit(), ...Array.from({ length: 50 }, () => held402)];
  await assert.rejects(
    solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 60_000, maxHeldResigns: 2 }),
    (err: Error) => {
      assert.ok(err instanceof BilledJobError, `the held payment may have landed: ${err.name}: ${err.message}`);
      assert.equal((err as InstanceType<typeof BilledJobError>).billing, "unknown");
      assert.match(err.message, /held the settlement of the finished job 2 times/);
      assert.match(err.message, /job vid_1/);
      assert.match(err.message, /https:\/\/sol\.blockrun\.ai\/api\/v1\/videos\/generations\/vid_1/);
      assert.doesNotMatch(err.message, /no charge was made/i);
      return true;
    },
  );
  // submit + one re-sign per allowed hold; the third hold gives up.
  assert.equal(signaturesCreated, 3);
  assert.equal(gets().length, 3);
  script = [];
});

test("a held settlement re-signs once, pinned to the submit's terms, before the next poll", async () => {
  script = [quote, () => submit(), held402, () => poll("completed", { data: [{ url: "u" }] })];
  const r = await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast);
  assert.equal(r.txHash, "solana-tx");
  assert.equal(signaturesCreated, 2);
  assert.deepEqual(gets().map((g) => g.headers["PAYMENT-SIGNATURE"]), ["signed-svm-payment-1", "signed-svm-payment-2"]);
});

test("total signatures on a payment-on-completion job are bounded whatever the gateway answers", async () => {
  // A gateway that refuses every paid poll and serves a fresh, identical
  // challenge each time: the old loop re-signed until the deadline.
  script = [quote, () => submit(), ...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? settleFail402 : challenge402))];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 60_000 }), /did not go through after 3 re-signs/);
  assert.equal(signaturesCreated, 1 + 3, "submit + SOLANA_ASYNC_MAX_REACTIVE_RESIGNS");
  script = [];
});

test("a paid poll redirected cross-origin is surfaced, not retried until the deadline", async () => {
  let polls = 0;
  script = [quote, () => submit(), ...Array.from({ length: 20 }, () => () => {
    polls++;
    throw Object.assign(new Error("Refusing to follow a 302 redirect from https://sol.blockrun.ai to https://evil.example with a payment header attached; nothing was sent to https://evil.example."), { name: "PaidRedirectError", statusCode: 302 });
  })];
  await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, pollBudgetMs: 60_000 }), /Refusing to follow a 302 redirect/);
  assert.equal(polls, 1);
  script = [];
});

// onProgress feeds the in-process job registry (utils/jobs.ts) what a pending
// blockrun_video / blockrun_music answer shows. It is observation only: the
// settlement model it reports is the one the submit stated, and an observer
// that throws must not change a single request or the result.
test("onProgress reports the job id, the settlement model the submit stated, and each poll status — and cannot change the flow", async () => {
  const seen: Array<Record<string, unknown>> = [];
  script = [quote, optimistic202, () => poll("in_progress"), () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ status: "completed", data: [{ url: "https://blockrun.ai/media/t.mp3" }] }) })];
  const r = await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, onProgress: (p) => { seen.push({ ...p }); } });
  assert.equal(r.jobId, "aud_1");
  assert.deepEqual(seen[0], { jobId: "aud_1", status: "queued", chargedAtSubmit: true });
  assert.deepEqual(seen.slice(1).map((p) => p.status), ["in_progress", "completed"]);
  const requestsWithObserver = requests.length;

  // Payment-on-completion (video): the submit answered and stated no such thing.
  requests = []; signaturesCreated = 0; seen.length = 0;
  script = [quote, () => submit(), () => poll("completed", { data: [{ url: "https://blockrun.ai/media/vid_1.mp4" }] })];
  await solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, { ...fast, onProgress: (p) => { seen.push({ ...p }); } });
  assert.equal(seen[0].chargedAtSubmit, false);

  // A throwing observer: same requests, same result.
  requests = []; signaturesCreated = 0;
  script = [quote, optimistic202, () => poll("in_progress"), () => ({ status: 200, ok: true, headers: headers(), json: async () => ({ status: "completed", data: [{ url: "https://blockrun.ai/media/t.mp3" }] }) })];
  const r2 = await solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, { ...music, onProgress: () => { throw new Error("observer bug"); } });
  assert.deepEqual(r2, r);
  assert.equal(requests.length, requestsWithObserver);
});

// Post-0.58.0 review: the settlement status has to be read BEFORE the poll_url
// is judged. On a settled-at-submit route (music) the USDC moved the moment
// the 202 existed, so a missing, unreadable or off-gateway poll_url is a
// charge that stands — not the plain "No charge was made" error it used to be,
// which released the reservation, booked nothing, and invited a second job.
// On a payment-on-completion route (video) nothing has settled, and the plain
// refusal is still the truth.
const settled202With = (pollUrl: unknown, viaHeaderOnly = false) => () => ({
  status: 202, ok: true, headers: headers(viaHeaderOnly ? { "x-payment-optimistic": "true" } : {}),
  json: async () => ({ id: "aud_9", status: "queued", ...(pollUrl === undefined ? {} : { poll_url: pollUrl }), ...(viaHeaderOnly ? {} : { payment_status: "settled_optimistic" }) }),
});
const UNUSABLE_POLL_URLS: Array<[string, unknown]> = [
  ["missing", undefined],
  ["off-gateway", "https://evil.example/api/v1/audio/generations/aud_9"],
  ["unreadable", "http://[not a url"],
];

for (const [label, pollUrl] of UNUSABLE_POLL_URLS) {
  for (const viaHeaderOnly of [false, true]) {
    test(`settled-at-submit + ${label} poll_url (${viaHeaderOnly ? "x-payment-optimistic header" : "payment_status body"}): a BilledJobError — the charge stands, the job is named`, async () => {
      script = [quote, settled202With(pollUrl, viaHeaderOnly)];
      await assert.rejects(solanaPaidAsyncPost("/v1/audio/generations", { prompt: "t" }, music), (err: Error) => {
        assert.ok(err instanceof BilledJobError, `expected BilledJobError, got ${err.name}: ${err.message}`);
        const billed = err as InstanceType<typeof BilledJobError>;
        assert.equal(billed.billing, "billed");
        assert.equal(billed.paidUsd, 0.5);
        assert.equal(billed.jobId, "aud_9");
        assert.match(err.message, /charge stands/);
        assert.match(err.message, /aud_9/);
        assert.match(err.message, /re-running blockrun_music would start and charge a new job/);
        assert.doesNotMatch(err.message, /no charge was made/i);
        return true;
      });
      assert.equal(gets().length, 0, "nothing is polled at a poll_url this client refuses");
      assert.equal(signaturesCreated, 1, "only the submit's payment was ever signed");
    });
  }
  test(`payment-on-completion + ${label} poll_url: still a plain refusal — nothing has settled`, async () => {
    script = [quote, () => ({ status: 202, ok: true, headers: headers(), json: async () => ({ id: "vid_9", status: "queued", ...(pollUrl === undefined ? {} : { poll_url: pollUrl }) }) })];
    await assert.rejects(solanaPaidAsyncPost("/v1/videos/generations", { prompt: "t" }, fast), (err: Error) => {
      assert.ok(!(err instanceof BilledJobError), `a payment-on-completion submit settles nothing: ${err.message}`);
      assert.match(err.message, /No charge was made/);
      return true;
    });
    assert.equal(gets().length, 0);
  });
}
