// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Pending-job polling on the Solana rail when the ownership proof does not
// work, against a gateway that behaves like blockrun-sol:
//
//   - every paid poll is VERIFIED before anything else (audio/images [id]
//     routes ~133-185, videos [id] ~444-477), and verification simulates the
//     transaction: one whose blockhash is older than ~60s, or one that has
//     already landed, answers 402 "Payment verification failed";
//   - music/image settled at submit, so a verified delivery poll is never
//     charged ("a fresh signature from the same wallet works and is not
//     charged again"); a video poll that observes "completed" settles the
//     signature it carries;
//   - a proof whose timestamp is more than 300s off the gateway's clock is
//     refused like any other bad proof.
//
// The clock is virtual: every request the gateway answers advances it by
// STEP_MS, so a four-minute render runs in milliseconds and the 60s signature
// life is enforced exactly.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const STEP_MS = 5_000;
const SIGNATURE_LIFE_MS = 60_000;

// ---- virtual clock ----
let clock = 1_800_000_000_000;
mock.method(Date, "now", () => clock);

// ---- a real ed25519 keypair, so the proof signer can be built ----
const { privateKey: kp, publicKey: kpub } = generateKeyPairSync("ed25519");
const seed = Buffer.from((kp.export({ format: "jwk" }) as { d: string }).d, "base64url");
const pub = Buffer.from((kpub.export({ format: "jwk" }) as { x: string }).x, "base64url");
const SECRET = new Uint8Array(Buffer.concat([seed, pub]));

// ---- the payment signer: every signature is a distinct transaction ----
const signedAt = new Map<string, number>();
let signatures = 0;
let signOptions: Array<Record<string, unknown>> = [];

// ---- the gateway ----
type Kind = "audio" | "image" | "video";
type Job = { kind: Kind; id: string; pollPath: string; completeAt: number };
let job: Job;
let landed = new Set<string>(); // transactions that have settled on chain
let proofMode: "refuse" | "accept-within-300s" = "refuse";
let skewMs = 0; // gateway clock minus ours
let rejectEveryPayment = false;
type Seen = { at: number; kind: "quote" | "submit" | "proof" | "paid" | "unpaid"; signature?: string; proofTs?: number; status: number };
let seen: Seen[] = [];

function headers(map: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}
const answer = (status: number, body: Record<string, unknown>, extra: Record<string, string> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: headers({ date: new Date(clock + skewMs).toUTCString(), ...extra }),
  json: async () => body,
});
const verificationFailed = () => answer(402, { error: "Payment verification failed" });

function verifies(sig: string): boolean {
  if (rejectEveryPayment) return false;
  const at = signedAt.get(sig);
  if (at === undefined) return false;
  if (landed.has(sig)) return false; // simulation: already processed
  return clock - at <= SIGNATURE_LIFE_MS; // simulation: blockhash not found
}

function gateway(method: string, h: Record<string, string>): ReturnType<typeof answer> {
  clock += STEP_MS;
  const sig = h["PAYMENT-SIGNATURE"];
  const proofTs = h["x-poll-timestamp"];
  const settledAtSubmit = job.kind !== "video";

  if (method === "POST") {
    if (!sig) {
      seen.push({ at: clock, kind: "quote", status: 402 });
      return answer(402, {}, { "payment-required": "quote" });
    }
    seen.push({ at: clock, kind: "submit", signature: sig, status: 202 });
    if (settledAtSubmit) {
      landed.add(sig); // settled optimistically at POST
      return answer(202, { id: job.id, status: "queued", poll_url: job.pollPath, payment_status: "settled_optimistic" }, { "x-payment-optimistic": "true" });
    }
    return answer(202, { id: job.id, status: "queued", poll_url: job.pollPath });
  }

  const done = clock >= job.completeAt;
  if (proofTs) {
    const ok = proofMode === "accept-within-300s" && Math.abs(Number(proofTs) - Math.floor((clock + skewMs) / 1000)) <= 300;
    seen.push({ at: clock, kind: "proof", proofTs: Number(proofTs), status: ok ? 200 : 404 });
    if (!ok) {
      return job.kind === "video"
        ? answer(400, { error: "Invalid job id" })
        : answer(404, { error: "Job not found" });
    }
    if (!done) return answer(202, { status: "in_progress" });
    if (job.kind === "video") return answer(402, { error: "Payment Required", status: "completed" }, { "payment-required": "completion" });
    return answer(200, { status: "completed", data: [{ url: `https://blockrun.ai/media/${job.id}` }] });
  }
  if (!sig) {
    seen.push({ at: clock, kind: "unpaid", status: 402 });
    return answer(402, {}, { "payment-required": "challenge" });
  }
  if (!verifies(sig)) {
    seen.push({ at: clock, kind: "paid", signature: sig, status: 402 });
    return verificationFailed();
  }
  seen.push({ at: clock, kind: "paid", signature: sig, status: done ? 200 : 202 });
  if (!done) return answer(202, { status: "in_progress" });
  if (job.kind === "video") {
    landed.add(sig); // the completed poll settles the payment it carries
    return answer(200, { status: "completed", data: [{ url: `https://blockrun.ai/media/${job.id}.mp4` }] }, { "x-payment-receipt": `tx-${sig}` });
  }
  return answer(200, { status: "completed", data: [{ url: `https://blockrun.ai/media/${job.id}` }] });
}

mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (_url: string, init: { method?: string; headers?: Record<string, string> }) =>
      gateway(init.method || "GET", init.headers || {}),
    isTimeoutError: (err: unknown) => (err as { name?: string } | undefined)?.name === "AbortError",
  },
});
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    resolveSolanaKey: () => "test-solana-key",
    solanaKeyUnavailableReason: () => undefined,
    getApiBase: () => "https://sol.blockrun.ai/api",
    resolveGatewayUrl: (u: string) => u,
  },
});
const details = {
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  recipient: "recipient",
  amount: "500000",
  maxTimeoutSeconds: 300,
  extra: { feePayer: "fee-payer" },
  resource: { url: "https://sol.blockrun.ai/api/v1/x" },
};
class FakePaymentError extends Error { constructor(m: string) { super(m); this.name = "PaymentError"; } }
mock.module("@blockrun/llm", {
  namedExports: {
    SolanaLLMClient: { SOLANA_API_URL: "https://sol.blockrun.ai/api" },
    PaymentError: FakePaymentError,
    SOLANA_NETWORK: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    solanaPublicKey: async () => "payer",
    solanaKeyToBytes: async () => SECRET,
    createSolanaPaymentPayload: async (...args: unknown[]) => {
      signatures++;
      const sig = `tx-${signatures}`;
      signedAt.set(sig, clock);
      signOptions.push({ recipient: args[2], amount: args[3], feePayer: args[4] });
      return sig;
    },
    parsePaymentRequired: () => ({}),
    extractPaymentDetails: () => details,
  },
});

const { solanaPaidAsyncPost, SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES } = await import("../src/utils/solana-402.js");
const { BilledJobError } = await import("../src/utils/api-key-call.js");
mock.method(console, "error", () => {});

beforeEach(() => {
  signedAt.clear(); signatures = 0; signOptions = []; landed = new Set(); seen = [];
  proofMode = "refuse"; skewMs = 0; rejectEveryPayment = false;
});

const ROUTES = {
  audio: { endpoint: "/v1/audio/generations", pollPath: "/api/v1/audio/generations/aud_1", id: "aud_1", budget: 240_000, what: "Music generation", tool: "blockrun_music" },
  image: { endpoint: "/v1/images/generations", pollPath: "/api/v1/images/generations/img_1", id: "img_1", budget: 300_000, what: "Image generation", tool: "blockrun_image" },
  video: { endpoint: "/v1/videos/generations", pollPath: "/api/v1/videos/generations/vid_1", id: "vid_1", budget: 900_000, what: "Video generation", tool: "blockrun_video" },
} as const;

function start(kind: Kind, renderMs: number) {
  const r = ROUTES[kind];
  job = { kind, id: r.id, pollPath: r.pollPath, completeAt: clock + renderMs };
  return solanaPaidAsyncPost(r.endpoint, { prompt: "t" }, {
    pollBudgetMs: r.budget,
    pollIntervalMs: 1, // real ms between iterations; the virtual clock steps per request
    what: r.what,
    tool: r.tool,
    submitMaySettle: kind !== "video",
  });
}
const paid = () => seen.filter((s) => s.kind === "paid");
const deliverySignatures = () => signatures - 1; // minus the submit's

// ---------------------------------------------------------------------------
// P1: a settled-at-submit job behind a refused proof is still delivered.
// ---------------------------------------------------------------------------
for (const kind of ["audio", "image"] as const) {
  test(`${kind}: behind a refused proof, a paid job is delivered within the signature cap — the landed submit transaction is never re-sent`, async () => {
    const r = await start(kind, 180_000);
    assert.match(String((r.data.data as Array<{ url: string }>)[0].url), new RegExp(ROUTES[kind].id));
    assert.equal(r.paidUsd, 0.5);
    assert.ok(deliverySignatures() >= 1, "a delivery poll needs a fresh signature: the gateway rejects the landed one");
    assert.ok(deliverySignatures() <= SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES, `signed ${deliverySignatures()} delivery signatures`);
    assert.ok(paid().every((p) => p.signature !== "tx-1"), "the submit's landed transaction is never a delivery credential");
    assert.ok(paid().every((p) => p.status !== 402), "no delivery poll was refused: every signature was fresh");
    assert.deepEqual([...landed], ["tx-1"], "no poll was charged: only the submit settled");
    for (const o of signOptions) assert.deepEqual(o, signOptions[0], "every signature pinned to the submit's amount, recipient and fee payer");
  });
}

test("audio: paid delivery polls are spaced at least budget/cap apart, with free proof retries in between", async () => {
  await start("audio", 200_000);
  const gap = Math.floor(ROUTES.audio.budget / SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES);
  const times = paid().map((p) => p.at);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= gap, `paid polls ${times[i] - times[i - 1]}ms apart, expected ≥ ${gap}`);
  const firstPaid = seen.findIndex((s) => s.kind === "paid");
  assert.ok(seen.slice(firstPaid).some((s) => s.kind === "proof"), "the proof is retried between paid polls");
});

test("audio: once the cap is spent, only free proofs until the deadline, then the job id, poll URL and resume steps", async () => {
  rejectEveryPayment = true; // e.g. the wallet's verification keeps failing
  await assert.rejects(start("audio", 10 * 60_000), (err: Error) => {
    assert.ok(err instanceof BilledJobError, `${err.name}: ${err.message}`);
    assert.equal((err as InstanceType<typeof BilledJobError>).billing, "billed");
    assert.match(err.message, /did not complete within 240s/);
    assert.match(err.message, new RegExp(`All ${SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES} delivery signatures for this job were spent`));
    assert.match(err.message, /job aud_1/);
    assert.match(err.message, /GET https:\/\/sol\.blockrun\.ai\/api\/v1\/audio\/generations\/aud_1 from this same wallet/);
    assert.match(err.message, /x-poll-wallet, x-poll-timestamp and x-poll-signature/);
    assert.match(err.message, /does not charge again/);
    return true;
  });
  assert.equal(deliverySignatures(), SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES);
  const lastPaid = seen.map((s) => s.kind).lastIndexOf("paid");
  assert.ok(seen.slice(lastPaid + 1).length > 0 && seen.slice(lastPaid + 1).every((s) => s.kind === "proof"), "after the cap, proofs only");
});

// ---------------------------------------------------------------------------
// Clock skew: the proof follows the gateway's clock; payments never do.
// ---------------------------------------------------------------------------
test("a local clock 10 minutes slow is corrected from the gateway's Date header: the proof works and no delivery signature is spent", async () => {
  proofMode = "accept-within-300s";
  skewMs = 10 * 60_000;
  const r = await start("audio", 60_000);
  assert.equal(r.paidUsd, 0.5);
  assert.equal(signatures, 1, "the submit only");
  assert.equal(paid().length, 0);
  assert.ok(seen.filter((s) => s.kind === "proof").every((s) => s.status === 200));
});

test("a skew under 60s is left alone: the proof timestamp is the local clock", async () => {
  proofMode = "accept-within-300s";
  skewMs = 30_000;
  await start("audio", 30_000);
  for (const p of seen.filter((s) => s.kind === "proof")) {
    // Sent STEP_MS before the gateway stamped `at`, at local (uncorrected) time.
    assert.equal(p.proofTs, Math.floor((p.at - STEP_MS) / 1000));
  }
});

// ---------------------------------------------------------------------------
// P2: a long video behind a refused proof is not abandoned at ~4 minutes.
// ---------------------------------------------------------------------------
test("video: a 10-minute render behind a refused proof completes and settles once, within the cap", async () => {
  const r = await start("video", 10 * 60_000);
  assert.match(String(r.txHash), /^tx-tx-\d+$/, "settled by a fresh signature on the completed poll");
  assert.ok(deliverySignatures() <= SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES, `signed ${deliverySignatures()}`);
  assert.equal(landed.size, 1, "exactly one payment settled");
  for (const o of signOptions) assert.deepEqual(o, signOptions[0], "pinned to the submit's terms");
});
