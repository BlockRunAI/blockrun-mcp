// src/utils/solana-402.ts
// Manual x402 payment flow against the Solana gateway (sol.blockrun.ai) for
// paid endpoints the SolanaLLMClient doesn't expose as public methods:
// solanaPaidPost for the routes that answer inline (image, speech, realface —
// synchronous optimistic settle) and solanaPaidAsyncPost for the async ones
// (video, music — submit + poll). Mirrors the manual-402 pattern the tools use
// on Base, but signs an SPL transfer via createSolanaPaymentPayload instead of
// an EIP-3009 authorization.
//
// Two settlement models share solanaPaidAsyncPost, and the gateway tells us
// which one a route follows on the submit answer:
//
//   payment-on-completion (video)  the POST verifies and enqueues; the charge
//                                  happens on the poll that observes
//                                  "completed", with the signature it carries.
//                                  A failed job is not charged.
//   settled-at-submit (music)      the POST settles the transfer optimistically
//                                  the moment it is accepted (202 with
//                                  payment_status "settled_optimistic" and the
//                                  X-Payment-Optimistic header; blockrun-sol
//                                  audio/generations/route.ts). The polls are
//                                  pure delivery, so a failed job, a deadline
//                                  or a poll error is a CERTAIN charge.
//
// Until audit round 3 the helper assumed the first model for every route and
// said "No payment was taken" for a failed music job the gateway had already
// settled.
//
// How the polls prove who is asking. Since 2026-10-10 the Solana poll routes
// accept an ownership proof — an ed25519 signature over the job id by the
// wallet that paid the submit (utils/poll-ownership.ts) — in place of a
// payment signature. The helper polls with that proof, so a pending job costs
// no transaction signatures at all:
//
//   video   pending polls carry the proof; the finished job answers 402 with
//           the x402 challenge and body status "completed", and the helper
//           signs ONE payment from it and re-sends the poll with it.
//   music,  paid at submit; the proof alone delivers the result and no poll
//   image   ever signs a payment.
//
// A refusal of the proof for the job this client just submitted ("Invalid job
// id" 400 on video, "Job not found" 404 on audio/image), or a 402 that is not
// the video completion challenge, switches the job ONCE to the payment-signed
// polling below, which every gateway revision still accepts.
//
// How many payments the polls may sign. A signed SPL transfer is settleable
// by whoever holds it until its blockhash expires, so every signature is
// exposure. Until 0.56.6 the payment-signed polling re-signed one every 20s
// for the whole 15-minute budget, about 45 per job. Now there are two kinds:
//
//   delivery signatures   while the job is pending and the proof is refused
//                         (or there is no proof signer). The gateway VERIFIES
//                         the payment on every paid poll — it simulates the
//                         transaction, so the submit's own, already-landed
//                         transfer is rejected, and any signature older than
//                         its blockhash (~60-90s) is too. On a settled-at-
//                         submit route (music, image) it verifies and never
//                         charges; on video a pending poll is verified only.
//                         So: paid polls are spaced at least budget/cap apart,
//                         each carries a signature no older than
//                         SOLANA_ASYNC_SIGNATURE_MAX_AGE_MS (re-signed when
//                         older, after a refusal, and — on a settled route —
//                         never the submit's own), and free proof polls are
//                         retried in between. At most maxDeliverySignatures per
//                         job; once spent, free proofs until the deadline.
//   completion signatures video only: the completion challenge, then at most
//                         maxReactiveResigns when its settle is refused and
//                         maxHeldResigns after a held settlement. Unchanged.
//
// Every one is pinned to the submit's amount, recipient and fee payer. Every
// give-up names the job id, the poll URL and how to collect the job by hand,
// because the job is paid for (or payable) and re-running the tool is not.
import {
  SolanaLLMClient,
  PaymentError,
  parsePaymentRequired,
  extractPaymentDetails,
  createSolanaPaymentPayload,
  solanaKeyToBytes,
  solanaPublicKey,
  SOLANA_NETWORK,
} from "@blockrun/llm";
import { fetchWithTimeout } from "./http.js";
import { ORIGIN_DID_NOT_ANSWER } from "./uncharged.js";
import { JobFailedError, notifyProgress, pollTimeoutFor, type AsyncJobProgress } from "./poll.js";
import { resolveSolanaKey } from "./wallet.js";
import { amountToUsd, parseAtomicUsdc, readableQuoteUsd } from "./budget.js";
import { BilledJobError, retryAfterMs } from "./api-key-call.js";
import { createPollSigner, pollRouteFor, type PollSigner } from "./poll-ownership.js";
import { assertRailNetwork, assertSolanaUsdc, authorizationSeconds, quotedMaxTimeoutSeconds } from "./payment-terms.js";

const QUOTE_TIMEOUT_MS = 15_000;

// Timing for the payment-on-completion loop (solanaPaidAsyncPost). Unlike the
// Base video loop there is no EIP-3009 validBefore to stay inside: the signed
// SPL transaction carries a recent blockhash that the cluster honours for
// ~60s of block time, and the gateway settles on the poll that observes
// "completed" — with the signature it RECEIVES on that poll. The completion
// payment is signed from the completion challenge and sent at once, so it is
// fresh when it arrives; a signature that went stale anyway is refused by the
// gateway and takes the bounded reactive re-sign. (A proactive re-sign every
// 20s used to keep payment-signed polls fresh; it signed a settleable
// transfer per 20s for the whole budget and is gone — see the module comment.)
// The poll GET itself is capped at the Solana poll route's own maxDuration
// (60s) rather than Base's 90s: the gateway can't answer past 60s anyway.
// Submit gets Base's 30s — the VIDEO gateway
// verifies and enqueues in 3-20s, and a 300s hold here was silently adding
// five minutes to the "15 min hard cap" the tool description promises. It is
// a default, not a rule: a route that holds the paid POST inline settles at
// POST regardless, so a 30s abort there is a charge with no job id — the audio
// route (60s window, C15) and the image route (~30s window, so its 202 is due
// right at 30s) each pass their own submitTimeoutMs.
export const SOLANA_ASYNC_DEFAULT_BUDGET_MS = 900_000;
export const SOLANA_ASYNC_POLL_INTERVAL_MS = 5_000;
export const SOLANA_ASYNC_SUBMIT_TIMEOUT_MS = 30_000;
export const SOLANA_ASYNC_POLL_TIMEOUT_MS = 60_000;
export const SOLANA_ASYNC_MAX_REACTIVE_RESIGNS = 3;
// Re-signs after a held settlement (isSettleHeld). The gateway holds a timed-out
// settle for up to ~90s (Retry-After: 90) before it resolves on chain, so five
// cover ~7.5 minutes of holds — far past any documented one — and still bound
// the signatures where only the deadline did.
export const SOLANA_ASYNC_MAX_HELD_RESIGNS = 5;
// Fresh signatures one job may spend on pending delivery polls (module
// comment). Six spaced across the budget covers it whole: music's 240s at one
// paid poll per 40s, image's 300s per 50s, video's 900s per 150s — each poll
// carrying a signature well inside a blockhash's ~60-90s life. And it bounds
// the exposure: were a gateway to settle every delivery signature it was
// handed, the worst case is six quotes, not one per 20s for fifteen minutes.
export const SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES = 6;
// Re-sign a delivery signature older than this before sending it. The SDK
// reads the blockhash at `finalized` (~13s old) and caches it 10s, so 35s
// here keeps the blockhash under ~60s when the gateway simulates it.
export const SOLANA_ASYNC_SIGNATURE_MAX_AGE_MS = 35_000;
// A refusal of a signature younger than this is not staleness; the next paid
// poll waits its spacing instead of re-signing on the spot.
export const SOLANA_ASYNC_FRESH_SIGNATURE_GRACE_MS = 10_000;
// The proof's timestamp must be within ±300s of the gateway's clock. A local
// clock off by more than this is corrected from the gateway's Date header —
// for the proof timestamp only; nothing in a payment is clock-corrected.
export const SOLANA_ASYNC_CLOCK_SKEW_IGNORE_MS = 60_000;

// Settle-failure reasons the Solana gateway itself treats as permanent for the
// presented authorization (together they mirror PERMANENT_ERRORS in the
// gateway's x402-solana.ts). Anything else on a poll 402 — stale blockhash, a
// concurrent settle claim, a facilitator hiccup — is the gateway's documented
// "re-sign and re-poll" path and must not be reported as a funding problem.
//
// The permanent set is split by REMEDY. Only "insufficient" is the wallet; the
// rest are the signature or the authorization, and a user whose payload was
// malformed or whose authorization expired was being told to fund a wallet
// that had plenty in it — and, on Base, handed a Coinbase top-up page — because
// the one message said "rejected … balance" and every tool's catch keyed on
// those words (audit round 3, D2).
const FUNDING_SETTLE_PATTERNS = ["insufficient"];
const INVALID_AUTH_SETTLE_PATTERNS = [
  "invalid signature",
  "invalid payment",
  "unauthorized",
  "forbidden",
  "invalid_payload",
  "expired",
];
function matches(reason: string | undefined, patterns: string[]): boolean {
  if (!reason) return false;
  const lower = reason.toLowerCase();
  return patterns.some((p) => lower.includes(p));
}
const isFundingFailure = (reason: string | undefined) => matches(reason, FUNDING_SETTLE_PATTERNS);
const isInvalidAuthFailure = (reason: string | undefined) => matches(reason, INVALID_AUTH_SETTLE_PATTERNS);

/**
 * The error for a 402 that came back on a request CARRYING the signature. A
 * funding reason (or no reason at all — the gateway's verification 402 does
 * not always carry PAYMENT-RESPONSE) is a PaymentError, which the tools turn
 * into "out of funds" plus the top-up note. An authorization reason is a plain
 * Error whose text deliberately contains none of "rejected" / "balance" /
 * "insufficient" — isPaymentRejectionError (utils/errors.ts) keys on exactly
 * those — and does contain "no charge was made", which formatError honours.
 */
function paidRequestRefused(reason: string | undefined, where: string, tail = ""): Error {
  if (reason && isInvalidAuthFailure(reason) && !isFundingFailure(reason)) {
    return new Error(
      `The Solana gateway refused the payment signature ${where} (reason: ${reason}) — a signing/authorization fault, not a funding problem. ` +
        `No charge was made.${tail ? ` ${tail}` : ""}`,
    );
  }
  // statusCode 402: the refusal is an ANSWER (realface maps it to its 402
  // branch; the in-flight tracker reads it as settled), and only this one —
  // the authorization fault above carries no status on purpose, so nothing
  // downstream can read it as a funding problem.
  return Object.assign(
    new PaymentError(`Payment was rejected${reason ? ` (${reason})` : ""}. Check your Solana USDC balance.${tail ? ` ${tail}` : ""}`),
    { statusCode: 402 },
  );
}

/**
 * The key, or the honest reason there is none. Two reasons, two remedies:
 * a keychain that would not open is NOT a missing wallet — the wallet is very
 * likely there and funded, and "run setup" invites a second one. 783cfb3
 * taught buildSolanaClient (wallet.ts) that distinction and left the manual-402
 * helpers saying the old thing (audit round 3, D3/D30). Neither is a
 * PaymentError: image's catch turns one into "your wallet is out of funds".
 *
 * solanaKeyUnavailableReason is imported dynamically so the handler suites
 * that mock utils/wallet.js by name (and predate it) keep linking — image.ts
 * imports this module statically. Only the failure path pays for the import.
 */
async function requireSolanaKey(): Promise<string> {
  // resolveSolanaKey, not the SDK's file-only loader: under
  // BLOCKRUN_KEYCHAIN=strict the .solana-session file is retired once its key
  // is in the OS keychain, and getChain() still reports "solana" for it.
  const privateKey = resolveSolanaKey();
  if (privateKey) return privateKey;
  const { solanaKeyUnavailableReason } = await import("./wallet.js");
  const locked = solanaKeyUnavailableReason?.();
  if (locked) {
    throw new Error(
      `Cannot reach your Solana wallet key — ${locked}. Your existing wallet is most likely still in the keychain: ` +
        `unlock it and retry, or set SOLANA_WALLET_KEY. Nothing was charged.`,
    );
  }
  throw new Error(
    `No Solana wallet on this machine yet. Run blockrun_wallet action:"setup" (or action:"chain" chain:"solana") to create one, ` +
      `or set SOLANA_WALLET_KEY. Nothing was charged.`,
  );
}

/** errorReason from a base64 x402 PAYMENT-RESPONSE header, when present and well-formed. */
function settleFailureReason(response: Response): string | undefined {
  const raw = response.headers.get("payment-response") || response.headers.get("PAYMENT-RESPONSE");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as { errorReason?: unknown };
    return typeof parsed.errorReason === "string" && parsed.errorReason ? parsed.errorReason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A paid poll's 402 that leaves a payment's outcome OPEN: the gateway's settle
 * timed out ("Payment settlement outcome unknown", Retry-After: 90) and it is
 * holding the job's claim with that authorization recorded until it can check
 * on chain, or another poll of this job holds the claim. The held payment may
 * still land; the gateway's next answer after the hold is either the delivered
 * clip (it landed) or a fresh settle (it did not). Not a refusal, so it must
 * neither spend the re-sign budget nor ever be reported as "no charge".
 */
const SETTLE_HELD_REASONS = new Set([
  "settlement in progress on a concurrent poll",
  "prior settlement outcome not yet resolvable",
]);
function isSettleHeld(reason: string | undefined, body: Record<string, unknown>): boolean {
  return body.error === "Payment settlement outcome unknown" || (reason !== undefined && SETTLE_HELD_REASONS.has(reason));
}

export interface SolanaPaidPostResult {
  data: Record<string, unknown>;
  /** Actual USD charged, from the 402 quote. Null when unparseable — callers fall back to their estimate. */
  paidUsd: number | null;
  /** Settlement receipt from the terminal response, when the gateway returns one. */
  txHash?: string;
  /** Gateway job id for async flows — the handle a user needs to reclaim a finished clip. */
  jobId?: string;
}

/**
 * The two hooks that mark the edges of every request CARRYING the payment.
 * Offered by both helpers so a tool's in-flight tracker (utils/in-flight.ts)
 * can be armed at the true signing point and settled on every answer, instead
 * of guessing from onQuote — which fires before the transfer is signed, so a
 * signing-time RPC failure read as "may have settled".
 */
export interface PaidRequestHooks {
  /**
   * Invoked immediately before a request carrying PAYMENT-SIGNATURE is sent:
   * the submit, and (async) every paid poll. Never around the unpaid quote or
   * the unpaid re-sign challenge. A request that is sent and never answered
   * leaves this as the last hook that fired — which is the point.
   */
  onPaidRequest?: () => void;
  /** Invoked the moment such a request has an answer — any status, before it is inspected. */
  onPaidResponse?: () => void;
}

export interface SolanaPaidAsyncPostOptions extends PaidRequestHooks {
  /**
   * Total wall time allowed for quote + submit + polling, measured from the
   * call's entry. Defaults to SOLANA_ASYNC_DEFAULT_BUDGET_MS (15 minutes).
   */
  pollBudgetMs?: number;
  /** Delay between idempotent poll GETs. Defaults to SOLANA_ASYNC_POLL_INTERVAL_MS. */
  pollIntervalMs?: number;
  /**
   * Timeout for the single paid submit POST. Defaults to
   * SOLANA_ASYNC_SUBMIT_TIMEOUT_MS, which is sized for the video route (verify
   * + enqueue, always 202 in 3-20s). A route that holds the paid POST inline —
   * the audio route races generation against a 60s window and settles at
   * POST regardless — needs its own, larger value (music.ts).
   */
  submitTimeoutMs?: number;
  /**
   * Whether this route can settle the transfer carried by the SUBMIT. True
   * (the default) for image and music, which settle at POST; false only for
   * a payment-on-completion route (video), whose submit merely verifies and
   * enqueues. Read when the submit gets an edge status (ORIGIN_DID_NOT_ANSWER:
   * 408/502/504/52x, not 503): with no origin
   * answer there is no settlement header to classify by, so the caller's
   * knowledge of the route is the only evidence. Defaulting to true keeps an
   * unknown route on the conservative side (booked, never reported free).
   */
  submitMaySettle?: boolean;
  /**
   * Sentence subject for every error this helper throws, e.g. "Music
   * generation". Defaults to "Video generation", the helper's first caller —
   * music surfaced "Video generation did not complete" and "re-running
   * blockrun_video" verbatim until it passed its own (audit round 3, D1/D22).
   */
  what?: string;
  /** The tool name the reclaim note warns about re-running. Defaults to "blockrun_video". */
  tool?: string;
  /** Timeout for each poll GET (always clamped to the remaining budget). Defaults to SOLANA_ASYNC_POLL_TIMEOUT_MS. */
  pollTimeoutMs?: number;
  /** Maximum reactive re-signs after a completed poll rejects a stale signature. Defaults to SOLANA_ASYNC_MAX_REACTIVE_RESIGNS. */
  maxReactiveResigns?: number;
  /** Maximum re-signs after the gateway holds a settlement (outcome unknown). Defaults to SOLANA_ASYNC_MAX_HELD_RESIGNS. */
  maxHeldResigns?: number;
  /** Fresh signatures for pending delivery polls, per job. Defaults to SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES. */
  maxDeliverySignatures?: number;
  /** Minimum gap between paid delivery polls. Defaults to max(pollIntervalMs, pollBudgetMs / maxDeliverySignatures). */
  paidPollSpacingMs?: number;
  /**
   * Poll with the wallet's x-poll-* ownership proof (utils/poll-ownership.ts)
   * instead of a payment signature, on the poll routes that accept it.
   * Default true. False keeps the payment-signed polling this helper did
   * before the gateway shipped the proof — the same path it falls back to
   * when the gateway refuses the proof.
   */
  pollOwnership?: boolean;
  /**
   * Called after the authoritative quote is parsed and before anything is
   * signed. `details` is the decoded 402 (amount, recipient, resource
   * description) so a caller can check WHAT was quoted, not just how much.
   */
  onQuote?: (quotedUsd: number | null, details: ReturnType<typeof extractPaymentDetails>) => void;
  /**
   * Observation only (utils/jobs.ts shows it while a media job runs in the
   * background): the job id and settlement model the submit answer stated,
   * then every status a poll reports. Never read back, and a throw from it is
   * swallowed (notifyProgress), so it cannot change what is signed or booked.
   */
  onProgress?: (progress: AsyncJobProgress) => void;
  /**
   * The most the signer may authorize, in atomic USDC — the caller's tolerance
   * ceiling (utils/budget.ts, quoteCeilingAtomic). Handed to the SDK's payload
   * builder, which refuses a larger amount before signing: a second guard
   * under the caller's own check of the quote, on every signature this helper
   * makes for the job (submit and paid polls alike).
   */
  maxAmount?: bigint;
}

type SolanaPaymentContext = {
  paymentRequired: ReturnType<typeof parsePaymentRequired>;
  details: ReturnType<typeof extractPaymentDetails>;
  paidUsd: number | null;
  /** The validated lifetime to sign (utils/payment-terms.ts). */
  maxTimeoutSeconds: number;
};

/** `preReadBody`: the body, when the caller already consumed it (a Response body reads once). */
async function readPaymentRequired(response: Response, preReadBody?: Record<string, unknown> | null): Promise<string> {
  let header = response.headers.get("payment-required") || response.headers.get("PAYMENT-REQUIRED");
  if (!header) {
    const body = preReadBody !== undefined
      ? preReadBody
      : await response.json().catch(() => null) as Record<string, unknown> | null;
    if (body && (body.accepts || body.x402Version)) {
      header = Buffer.from(JSON.stringify(body)).toString("base64");
    }
  }
  // A gateway fault, not a funding problem — plain Error, like every other
  // refusal of a quote we could not validate. PaymentError is reserved for a
  // 402 on a request that CARRIED the signature (the tools' "out of funds").
  if (!header) throw new Error("402 response but no payment requirements found. No charge was made.");
  return header;
}

function parseSolanaChallenge(paymentHeader: string): SolanaPaymentContext {
  const paymentRequired = parsePaymentRequired(paymentHeader);
  const details = extractPaymentDetails(paymentRequired, SOLANA_NETWORK);
  // Solana MAINNET exactly — a "solana:" prefix also matched devnet and
  // testnet, whose signatures this wallet never meant to give.
  assertRailNetwork(details.network, "solana");
  assertSolanaUsdc(details.asset);
  const maxTimeoutSeconds = authorizationSeconds(quotedMaxTimeoutSeconds(paymentRequired, details));
  const feePayer = (details.extra as { feePayer?: string } | undefined)?.feePayer;
  if (!feePayer) throw new Error("Missing feePayer in the 402 quote's extra field. No charge was made.");
  return { paymentRequired, details, paidUsd: amountToUsd(details.amount), maxTimeoutSeconds };
}

async function signSolanaChallenge(
  context: SolanaPaymentContext,
  url: string,
  privateKey: string,
  maxAmount?: bigint,
): Promise<string> {
  const apiUrl = SolanaLLMClient.SOLANA_API_URL;
  const { paymentRequired, details } = context;
  const feePayer = (details.extra as { feePayer: string }).feePayer;
  // Only sign for a resource on the gateway's own origin — a spoofed quote must
  // not relabel the payment as authorizing some other resource.
  const quotedResource = details.resource?.url;
  const resourceUrl = quotedResource && quotedResource.startsWith(apiUrl) ? quotedResource : url;
  const fromAddress = await solanaPublicKey(privateKey);
  const secretKey = await solanaKeyToBytes(privateKey);
  const extensions = (paymentRequired as unknown as Record<string, unknown>).extensions as Record<string, unknown> | undefined;
  return createSolanaPaymentPayload(
    secretKey,
    fromAddress,
    details.recipient,
    details.amount,
    feePayer,
    {
      resourceUrl,
      resourceDescription: details.resource?.description || "BlockRun Solana API call",
      maxTimeoutSeconds: context.maxTimeoutSeconds,
      extra: details.extra as Record<string, unknown>,
      ...(extensions ? { extensions } : {}),
      ...(maxAmount !== undefined ? { maxAmount } : {}),
    },
  );
}

/**
 * POST `body` to a paid Solana-gateway endpoint, handling the 402 → sign →
 * retry x402 dance. The Solana image/media routes settle OPTIMISTICALLY and
 * respond synchronously (generation can take 10–180s), so `paidTimeoutMs`
 * must cover the full generation, not just the HTTP round-trip.
 */
export async function solanaPaidPost(
  endpoint: string,
  body: Record<string, unknown>,
  paidTimeoutMs: number,
  opts?: PaidRequestHooks & {
    /**
     * Invoked with the quoted USD (from the 402 `details.amount`) AFTER the quote
     * is parsed but BEFORE anything is signed or paid. Throw from here to abort
     * without paying — e.g. to re-check the real price against a budget cap when
     * the Solana gateway's marked-up amount exceeds the caller's estimate.
     * An unreadable amount never reaches it: that is refused first.
     */
    onQuote?: (quotedUsd: number | null, details: ReturnType<typeof extractPaymentDetails>) => void;
    /** As SolanaPaidAsyncPostOptions.maxAmount: the signer's own ceiling. */
    maxAmount?: bigint;
  },
): Promise<SolanaPaidPostResult> {
  const privateKey = await requireSolanaKey();

  const apiUrl = SolanaLLMClient.SOLANA_API_URL;
  const url = `${apiUrl}${endpoint}`;

  // Step 1: unpaid request → 402 quote.
  const quoteResp = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, QUOTE_TIMEOUT_MS);

  if (quoteResp.status !== 402) {
    const data = await quoteResp.json().catch(() => ({})) as Record<string, unknown>;
    throw new Error(`Unexpected status ${quoteResp.status} (the endpoint did not return a quote): ${JSON.stringify(data)}`);
  }

  // The gateway sends the requirements both as a PAYMENT-REQUIRED header and
  // as the JSON body — fall back to the body (base64-wrapped, the shape
  // parsePaymentRequired expects) when a proxy strips the header.
  const prHeader = await readPaymentRequired(quoteResp);
  const context = parseSolanaChallenge(prHeader);

  // Hand the caller the REAL quoted price before we sign/pay, so it can re-check
  // the marked-up Solana amount against its budget cap and abort (by throwing)
  // if it would overshoot — the amount is only known now, after the quote.
  // An amount this process cannot read is refused unsigned, as the async
  // helper below and the Base video path do. Handing the caller a null used
  // to skip its quote check and its budget re-reserve while the signer read
  // the amount on its own terms — a ["5000000"] array signed $5.00.
  readableQuoteUsd(context.details.amount, "this Solana call");
  opts?.onQuote?.(context.paidUsd, context.details);
  const paymentPayload = await signSolanaChallenge(context, url, privateKey, opts?.maxAmount);

  // Step 2: paid request. The signed SPL transaction embeds a recent blockhash
  // (~60-90s validity); the gateway settles optimistically in parallel with
  // generation, so submitting right after signing keeps it inside the window.
  opts?.onPaidRequest?.();
  const resp = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": paymentPayload },
    body: JSON.stringify(body),
  }, paidTimeoutMs);
  opts?.onPaidResponse?.();

  if (resp.status === 402) {
    await resp.json().catch(() => ({}));
    throw paidRequestRefused(settleFailureReason(resp), "on the paid request");
  }
  if (!resp.ok) {
    const errBody = await resp.json().catch(() => ({ error: "Request failed" })) as Record<string, unknown>;
    // `statusCode`, the SDK's APIError shape: the gateway ANSWERED, and a
    // catch that reads the status off the error (realface's callers, the
    // in-flight tracker's isAnswer) must not have to find it in the prose —
    // realface's regex read any "402" in a quote fault's text as "out of
    // funds", and a 504 whose body said "timeout" read as a dropped request
    // (audit round 4).
    throw Object.assign(new Error(`API error ${resp.status}: ${JSON.stringify(errBody)}`), { statusCode: resp.status });
  }

  // The 200 IS the settlement — the money moved before this body was read. An
  // unguarded .json() on a truncated or aborted response threw here, and the
  // caller's catch then reported a failure with nothing booked, which is the
  // one direction that must never happen. Hand back what we know instead: the
  // charge is real whether or not the payload parsed.
  const data = await resp.json().catch(() => ({
    error: "The paid response could not be parsed. The 200 means the payment settled — the charge stands.",
  })) as Record<string, unknown>;
  return { data, paidUsd: context.paidUsd };
}

/**
 * Solana x402 flow for the async media endpoints (video, music, image).
 * The paid POST is issued exactly once. Only idempotent poll GETs are retried,
 * and the number of payments they may sign is bounded (module comment). The
 * authorized amount, recipient and fee payer stay pinned to the original 402.
 *
 * Money-path invariants (each has a test in test/solana-402-async.test.ts):
 *   - nothing is signed before onQuote has approved the authoritative price;
 *   - the budget clock starts here, not after submit, so the caller's cap is a
 *     true total; every request is clamped to what is left of it;
 *   - a poll answer carrying X-Payment-Receipt IS settlement, whatever its body;
 *   - a poll 402 is classified from PAYMENT-RESPONSE: permanent failures
 *     surface as a PaymentError (funding), everything else is the gateway's
 *     documented re-sign path, bounded by maxReactiveResigns.
 */
export async function solanaPaidAsyncPost(
  endpoint: string,
  body: Record<string, unknown>,
  opts: SolanaPaidAsyncPostOptions = {},
): Promise<SolanaPaidPostResult> {
  const startedAt = Date.now();
  const pollBudgetMs = opts.pollBudgetMs ?? SOLANA_ASYNC_DEFAULT_BUDGET_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? SOLANA_ASYNC_POLL_INTERVAL_MS;
  const submitTimeoutMs = opts.submitTimeoutMs ?? SOLANA_ASYNC_SUBMIT_TIMEOUT_MS;
  const submitMaySettle = opts.submitMaySettle ?? true;
  const pollTimeoutMs = opts.pollTimeoutMs ?? SOLANA_ASYNC_POLL_TIMEOUT_MS;
  const maxReactiveResigns = opts.maxReactiveResigns ?? SOLANA_ASYNC_MAX_REACTIVE_RESIGNS;
  const maxHeldResigns = opts.maxHeldResigns ?? SOLANA_ASYNC_MAX_HELD_RESIGNS;
  const maxDeliverySignatures = opts.maxDeliverySignatures ?? SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES;
  const paidPollSpacingMs = opts.paidPollSpacingMs ??
    Math.max(pollIntervalMs, Math.floor(pollBudgetMs / Math.max(1, maxDeliverySignatures)));
  // Gateway clock minus ours, when it is off by enough to break the proof.
  let clockOffsetMs = 0;
  const observeClock = (resp: Response) => {
    const raw = resp.headers?.get?.("date");
    const gatewayMs = raw ? Date.parse(raw) : NaN;
    if (!Number.isFinite(gatewayMs)) return;
    const offset = gatewayMs - Date.now();
    clockOffsetMs = Math.abs(offset) >= SOLANA_ASYNC_CLOCK_SKEW_IGNORE_MS ? offset : 0;
  };
  const what = opts.what ?? "Video generation";
  const tool = opts.tool ?? "blockrun_video";
  const deadline = startedAt + pollBudgetMs;

  const privateKey = await requireSolanaKey();

  const apiUrl = SolanaLLMClient.SOLANA_API_URL;
  const url = `${apiUrl}${endpoint}`;
  const quoteResp = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, pollTimeoutFor(deadline, Date.now(), QUOTE_TIMEOUT_MS) || QUOTE_TIMEOUT_MS);
  observeClock(quoteResp);
  if (quoteResp.status !== 402) {
    // Same as solanaPaidPost and the Base video path: a paid route that does
    // not quote is a fault, not a free render. Returning the body as a
    // completed clip used to book it as a call — and since round 3 an
    // explicit 0 is a SETTLED zero to recordActualSpend, so it would now be
    // booked as a free success for a route that served no quote at all.
    // Either way the honest answer is a throw.
    const data = await quoteResp.json().catch(() => ({})) as Record<string, unknown>;
    throw new Error(`Unexpected status ${quoteResp.status} (the endpoint did not return a quote): ${JSON.stringify(data)}`);
  }

  const paymentHeader = await readPaymentRequired(quoteResp);
  const original = parseSolanaChallenge(paymentHeader);
  readableQuoteUsd(original.details.amount, what.toLowerCase());
  opts.onQuote?.(original.paidUsd, original.details);

  let paymentPayload = await signSolanaChallenge(original, url, privateKey, opts.maxAmount);
  // When the signature in use was signed. Delivery polls re-sign past
  // SOLANA_ASYNC_SIGNATURE_MAX_AGE_MS: the gateway simulates the transaction.
  let paymentSignedAt = Date.now();
  // What the submit carried. On a settled-at-submit route it has landed, so
  // the gateway's verification rejects it: no poll ever reuses it there.
  const submitPayload = paymentPayload;

  const submitTimeout = pollTimeoutFor(deadline, Date.now(), submitTimeoutMs);
  if (submitTimeout === 0) {
    throw new Error(`Budget of ${Math.round(pollBudgetMs / 1000)}s was spent before the job could be submitted. No charge was made.`);
  }
  opts.onPaidRequest?.();
  const submitResp = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": paymentPayload },
    body: JSON.stringify(body),
  }, submitTimeout);
  observeClock(submitResp);
  // An EDGE status is not the origin's verdict: 502/504 (and 408/52x) mean a proxy
  // answered for an origin that may still be running — and on a route that
  // settles at submit, the origin may already have settled it. Leaving the
  // tracker armed is what makes the tool book it as a precaution; calling
  // settle() here would report "temporary API issue, try again" on a charge
  // that already stands. A payment-on-completion route (video) is the
  // exception: its submit cannot move money, so an edge status there is a
  // plain failure and booking it would be a phantom spend. Every other
  // status is a real answer. The edge set is the shared ORIGIN_DID_NOT_ANSWER,
  // not a local list: a status this helper leaves armed must be one that
  // mayHaveSettled books, or the precaution is silently dropped (a local
  // 502/503/504 list kept 503 armed, which in-flight then read as an answer).
  const edgeAnswered = ORIGIN_DID_NOT_ANSWER.has(submitResp.status);
  if (!edgeAnswered || !submitMaySettle) opts.onPaidResponse?.();
  if (submitResp.status === 402) {
    await submitResp.json().catch(() => ({}));
    throw paidRequestRefused(settleFailureReason(submitResp), "at submit");
  }

  const submitData = await submitResp.json().catch(() => ({})) as Record<string, unknown>;
  const pollPath = typeof submitData.poll_url === "string" ? submitData.poll_url : "";
  const jobId = typeof submitData.id === "string" ? submitData.id : undefined;
  // A 200 is terminal only when it is NOT an async job envelope. The Base
  // path accepts 200 as a submit status and polls; a 200 + poll_url treated
  // as a finished clip would book the charge and then fail on the missing URL.
  if (submitResp.status === 200 && !pollPath) {
    return {
      data: submitData,
      paidUsd: original.paidUsd,
      txHash: submitResp.headers.get("x-payment-receipt") || undefined,
      jobId,
    };
  }
  if (submitResp.status !== 202 && submitResp.status !== 200) {
    // The status rides on the error, as in solanaPaidPost: in-flight reads the
    // verdict off statusCode, never the prose, so a status-less throw turned
    // an armed edge 504 (the origin may have settled) into "nothing booked".
    // EXCEPT an edge status on a payment-on-completion submit (video): that
    // submit cannot move money, and mayHaveSettled books any edge status on
    // a request that carried a payment, so the status there would book a
    // phantom maybe-charge. Base video throws status-less for the same case.
    const err = new Error(`API error ${submitResp.status}: ${JSON.stringify(submitData)}`);
    if (edgeAnswered && !submitMaySettle) throw err;
    throw Object.assign(err, { statusCode: submitResp.status });
  }

  // Which settlement model this route follows (see the module comment). The
  // gateway declares settled-at-submit on the wire — the header and the body
  // field are both read because a proxy can strip either — and the helper
  // never assumes it: an answer that says nothing is payment-on-completion.
  // Read BEFORE the poll_url is validated: on a settled-at-submit route
  // (music) the USDC has moved the moment this 2xx exists, so an unusable
  // poll_url is a charge that stands, not "no charge was made" (post-0.58.0
  // review: that plain error released the reservation and booked nothing).
  const settledAtSubmit =
    (submitResp.headers.get("x-payment-optimistic") || "").toLowerCase() === "true" ||
    submitData.payment_status === "settled_optimistic";
  const unusablePollUrl = (why: string): Error =>
    settledAtSubmit
      ? new BilledJobError(
          `${why} The gateway settled the payment at submit (payment_status settled_optimistic), so the charge stands` +
            `${jobId ? ` (job ${jobId})` : ""}, but this client cannot poll the job. Do not start over: re-running ${tool} would start and charge a new job` +
            `${jobId ? `; ask the gateway owner to collect job ${jobId}` : ""}.`,
          { paidUsd: original.paidUsd, jobId, billing: "billed" },
        )
      : new Error(`${why} No charge was made.`);
  if (!pollPath) throw unusablePollUrl(`Submit response missing poll_url: ${JSON.stringify(submitData)}.`);
  let pollUrl: URL;
  try {
    pollUrl = new URL(pollPath, apiUrl);
  } catch {
    throw unusablePollUrl(`Submit response carried an unreadable poll_url (${JSON.stringify(pollPath)}).`);
  }
  if (pollUrl.origin !== new URL(apiUrl).origin) {
    throw unusablePollUrl(`Refusing to send a payment signature to an off-gateway poll URL: ${pollUrl.origin}.`);
  }
  notifyProgress(opts.onProgress, {
    jobId,
    status: typeof submitData.status === "string" ? submitData.status : undefined,
    chargedAtSubmit: settledAtSubmit,
  });

  // The gateway keeps a finished job claimable for ~48h; every message that
  // gives up on one must say so, because re-running the tool submits (and
  // pays for) a brand-new job.
  // The poll URL rides along — it is the handle that collects the job; the id
  // alone cannot be polled — and so do the exact steps to collect it by hand.
  const noteRoute = pollRouteFor(pollUrl);
  const resumeSteps =
    `To collect it, GET ${pollUrl.toString()} from this same wallet` +
    (noteRoute
      ? ` with the x-poll-wallet, x-poll-timestamp and x-poll-signature headers (ed25519 signature over "blockrun-poll:v1:${noteRoute.kind}:${noteRoute.jobId}:<unix seconds>")`
      : "") +
    (settledAtSubmit
      ? `, or with a freshly signed x-payment from the same wallet, which the gateway verifies and does not charge again.`
      : `; the finished job answers 402 for its one payment, signed by the same wallet.`);
  const reclaimNote = `The finished job stays claimable on the gateway for ~48h${jobId ? ` (job ${jobId})` : ""} at ${pollUrl.toString()}. ${resumeSteps} Do not start over: re-running ${tool} would start and charge a new job.`;
  const settledNote = `The gateway settled the payment at submit (payment_status settled_optimistic), so the charge stands${jobId ? ` (job ${jobId})` : ""}.`;
  // Every give-up after the submit goes through here so the two models cannot
  // drift apart: on a settled-at-submit route the money is gone whatever the
  // failure was, and the tool has to book it and name the job — the same
  // BilledJobError the account rail throws, for the same reason.
  // Set once a payment for the finished job got an answer that leaves its
  // outcome open (isSettleHeld). Sticky: this client never observes the hold
  // resolve as "did not land", only as a delivery, so after it no give-up may
  // say "no charge" — it is booked as a maybe, the safe direction.
  let settleOutcomeUnknown = false;
  const maybeChargedNote = `A payment for the finished job was sent and the gateway reported its settlement outcome as unknown, so it MAY have been charged — check the wallet's recent transactions before retrying.`;
  const giveUp = (core: string, uncharged: string): Error =>
    settledAtSubmit
      ? new BilledJobError(`${core} ${settledNote} ${reclaimNote}`, { paidUsd: original.paidUsd, jobId, billing: "billed" })
      : settleOutcomeUnknown
        ? new BilledJobError(`${core} ${maybeChargedNote} ${reclaimNote}`, { paidUsd: original.paidUsd, jobId, billing: "unknown" })
        : new Error(`${core} ${uncharged} ${reclaimNote}`);

  let resignsLeft = maxReactiveResigns;
  let heldResignsLeft = maxHeldResigns;
  // Set by a held settlement: the next paid poll carries a freshly signed
  // payment (pinned to the submit's terms), since the held one is ~90s old.
  let resignBeforeNextPaidPoll = false;
  // Pending-phase delivery polls (module comment).
  let deliverySignaturesLeft = maxDeliverySignatures;
  let deliveryExhausted = false;
  let nextPaidPollAt = 0;
  // The signature in use was refused: the next delivery poll re-signs.
  let deliveryResign = false;
  // Video's finished job is being paid for: from here every poll is paid and
  // the existing pinned completion handling (reactive, held) owns the 402s.
  let completionPhase = false;
  let lastStatus = typeof submitData.status === "string" ? submitData.status : "queued";
  let lastSettleReason: string | undefined;
  // True between a paid poll leaving and its answer arriving. Read at the
  // deadline: a poll that was still in flight can settle server-side after
  // this client gives up; one that was answered cannot.
  let paidPollInFlight = false;

  // Ownership-proof polling (module comment). Null route or signer = the
  // payment-signed polling below from the first poll. A key that will not
  // load here is not an error: the same key just signed the submit, and the
  // paid path reports any real fault precisely.
  const pollRoute = opts.pollOwnership === false ? null : pollRouteFor(pollUrl);
  let pollSigner: PollSigner | null = null;
  if (pollRoute) {
    try {
      pollSigner = createPollSigner(await solanaKeyToBytes(privateKey));
    } catch (err) {
      pollSigner = null;
      // Not fatal, but never silent: a signer that cannot be built is a bug
      // (it hid a bs58 interop fault behind 10s poll timeouts). Only the
      // error's message, never key material.
      console.error(`[blockrun] ${what}: could not build the poll ownership proof (${err instanceof Error ? err.message : String(err)}); polling with payment signatures instead.`);
    }
  }
  // False once the gateway refused the proof: from then on the job is polled
  // with delivery signatures, and the proof is retried between them.
  let ownershipPolling = pollSigner !== null;
  // Send the next poll without the interval sleep: the completion payment and
  // the first payment-signed poll after a fallback answer a response that
  // just arrived, not a job that needs more time.
  let pollNow = false;
  // The gateway's Retry-After for the next poll, when it gave one that matters
  // (a held settle); otherwise the poll interval.
  let nextWaitMs: number | undefined;
  const fallBackToPaidPolling = (why: string) => {
    if (!ownershipPolling) return; // logged once; the proof is retried between paid polls
    ownershipPolling = false;
    pollNow = true;
    // The signature in hand is as old as the job (and on a settled route, has
    // landed): the first delivery poll signs a fresh one.
    deliveryResign = true;
    nextPaidPollAt = 0;
    // stderr is the MCP log channel; only the job id and the reason, never key material.
    console.error(`[blockrun] ${what}: ${why}; polling job ${pollRoute?.jobId ?? jobId ?? "?"} with payment signatures instead (at most ${maxDeliverySignatures}, spaced ${Math.round(paidPollSpacingMs / 1000)}s apart, retrying the proof in between).`);
  };

  /** Stop before the deadline: same honesty about outstanding payments as the deadline itself. */
  const stopPolling = (core: string): Error => {
    if (settledAtSubmit || settleOutcomeUnknown) return giveUp(core, "");
    return new Error(
      paidPollInFlight
        ? `${core} No settlement receipt was observed by this client, but a poll carrying the payment signature was still in flight and can settle server-side, so check the wallet's recent transactions before retrying. ${reclaimNote}`
        : `${core} The last poll was answered and no request carrying the payment signature is outstanding, so no charge was made. ${reclaimNote}`,
    );
  };

  // EVERY escape from here on goes through one classifier, not only the ones
  // enumerated below. Round 3 typed the failed-job, poll-error and deadline
  // exits and left the reactive re-sign path throwing plain Errors — a
  // mutated challenge ("No charge was made"), a challenge with no readable
  // requirements, an RPC fault inside the re-sign — so on a settled-at-submit
  // route music reported "failed"/"No payment was taken" with nothing booked
  // for a track the gateway had settled at POST (audit round 4). On that
  // model no throw after the submit can un-settle the transfer, so any throw
  // that is not already a BilledJobError becomes one; payment-on-completion
  // routes keep their plain refusals untouched.
  //
  // The same conversion once a payment for the finished job has an OPEN
  // outcome (settleOutcomeUnknown): a 500 poll answer, a challenge that
  // cannot be read, a funding refusal of the fresh settle — none of them can
  // prove the held transfer did not land, so every exit is booked as a maybe.
  try {
    return await pollUntilDone();
  } catch (err) {
    if (!(settledAtSubmit || settleOutcomeUnknown) || err instanceof BilledJobError) throw err;
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s*No (?:charge was made|payment was taken)\.?/gi, "");
    throw giveUp(`${what} could not be collected: ${msg}`, "");
  }

  async function pollUntilDone(): Promise<SolanaPaidPostResult> {
  while (Date.now() < deadline) {
    if (!pollNow) {
      const waitMs = Math.min(nextWaitMs ?? pollIntervalMs, Math.max(0, deadline - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    pollNow = false;
    nextWaitMs = undefined;

    // Which request this iteration sends. While the proof works, a proof poll.
    // Once it is refused, a paid delivery poll when one is due and the cap
    // allows, else the proof again. In the completion phase, always paid.
    const proofAvailable = pollSigner !== null && pollRoute !== null;
    const paidDue = !deliveryExhausted && Date.now() >= nextPaidPollAt;
    const sendProof = proofAvailable && !completionPhase && (ownershipPolling || !paidDue);
    if (!sendProof && !completionPhase && !paidDue) {
      if (deliveryExhausted) {
        // No proof to fall back on and no signatures left: waiting cannot help.
        throw stopPolling(`${what} polling stopped after ${maxDeliverySignatures} delivery signatures, the cap for one job.`);
      }
      nextWaitMs = Math.max(1, nextPaidPollAt - Date.now());
      continue;
    }

    if (sendProof && pollSigner && pollRoute) {
      const pollTimeout = pollTimeoutFor(deadline, Date.now(), pollTimeoutMs);
      if (pollTimeout === 0) break;
      let ownedResp: Response;
      try {
        // Carries no payment: nothing armed, nothing that can settle. Signed
        // fresh per poll — the timestamp is inside the signed message.
        // The timestamp, and only the timestamp, follows the gateway's clock
        // when ours is off by a minute or more (observeClock).
        ownedResp = await fetchWithTimeout(pollUrl.toString(), {
          method: "GET",
          headers: pollSigner.headers(pollRoute.kind, pollRoute.jobId, Date.now() + clockOffsetMs),
        }, pollTimeout);
      } catch {
        continue;
      }
      observeClock(ownedResp);
      const ownedData = await ownedResp.json().catch(() => null) as Record<string, unknown> | null;

      if (ownedResp.status === 402) {
        if (!settledAtSubmit && ownedData?.status === "completed") {
          // The video is ready and unpaid: this 402 is the challenge for the
          // ONE payment that settles it. Pinned to the submit's quote like
          // every re-sign — a finished job is no reason to pay more, or
          // someone else.
          let fresh: SolanaPaymentContext;
          try {
            fresh = parseSolanaChallenge(await readPaymentRequired(ownedResp, ownedData));
          } catch (err) {
            // Nothing signed. The payment-signed path fetches and validates
            // its own challenge, so the finished clip is still collected.
            fallBackToPaidPolling(`the completion challenge could not be read (${err instanceof Error ? err.message : String(err)})`);
            continue;
          }
          const originalFeePayer = (original.details.extra as { feePayer?: string } | undefined)?.feePayer;
          const freshFeePayer = (fresh.details.extra as { feePayer?: string } | undefined)?.feePayer;
          if (
            parseAtomicUsdc(fresh.details.amount) !== parseAtomicUsdc(original.details.amount) ||
            fresh.details.recipient !== original.details.recipient ||
            freshFeePayer !== originalFeePayer
          ) {
            throw giveUp("The completed job's payment challenge changed the payment amount, recipient or fee payer; refusing to authorize it.", "No charge was made.");
          }
          lastStatus = "completed";
          notifyProgress(opts.onProgress, { status: lastStatus });
          try {
            paymentPayload = await signSolanaChallenge(fresh, pollUrl.toString(), privateKey, opts.maxAmount);
            paymentSignedAt = Date.now();
          } catch {
            // Nothing left the machine. The next proof poll gets the same
            // challenge; the deadline bounds the retries.
            continue;
          }
          // From here the job is on the payment-signed path below, which
          // settles it and handles every settle answer.
          ownershipPolling = false;
          completionPhase = true;
          pollNow = true;
          continue;
        }
        fallBackToPaidPolling("the gateway answered the ownership-proof poll with a payment challenge");
        continue;
      }

      const refused =
        (pollRoute.kind === "video" && ownedResp.status === 400 && ownedData?.error === "Invalid job id") ||
        (pollRoute.kind !== "video" && ownedResp.status === 404 && ownedData?.error === "Job not found");
      if (refused) {
        fallBackToPaidPolling(`the gateway refused the ownership proof (HTTP ${ownedResp.status} ${String(ownedData?.error)})`);
        continue;
      }

      const outcome = classifyPollAnswer(ownedResp, ownedData ?? {});
      if (outcome) return outcome;
      continue;
    }

    // After a held settlement, one fresh signature for the next poll, pinned
    // to the original 402. Counted where the hold is classified, below.
    if (resignBeforeNextPaidPoll && completionPhase) {
      resignBeforeNextPaidPoll = false;
      try {
        paymentPayload = await signSolanaChallenge(original, url, privateKey, opts.maxAmount);
        paymentSignedAt = Date.now();
      } catch {
        // Keep the previous signature; the gateway's answer to it decides.
      }
    }

    // A pending delivery poll: spaced, capped, never carrying a signature the
    // gateway's verification is bound to reject (module comment).
    if (!completionPhase) {
      const stale =
        deliveryResign ||
        (settledAtSubmit && paymentPayload === submitPayload) ||
        Date.now() - paymentSignedAt > SOLANA_ASYNC_SIGNATURE_MAX_AGE_MS;
      if (stale) {
        if (deliverySignaturesLeft <= 0) {
          // Spent. Free proofs until the deadline (the loop head); without a
          // proof signer there is nothing left to try.
          deliveryExhausted = true;
          continue;
        }
        try {
          // Pinned like every re-sign: the submit's amount, recipient, fee payer.
          paymentPayload = await signSolanaChallenge(original, url, privateKey, opts.maxAmount);
          paymentSignedAt = Date.now();
          deliverySignaturesLeft--;
          deliveryResign = false;
        } catch {
          // Nothing left the machine; try again at the next slot.
          nextPaidPollAt = Date.now() + paidPollSpacingMs;
          continue;
        }
      }
      nextPaidPollAt = Date.now() + paidPollSpacingMs;
    }

    // Clamp to the budget that is actually left: checking the deadline only
    // at the top of the loop bounds when a poll may START, not when it ends.
    const pollTimeout = pollTimeoutFor(deadline, Date.now(), pollTimeoutMs);
    if (pollTimeout === 0) break;

    let pollResp: Response;
    paidPollInFlight = true;
    opts.onPaidRequest?.();
    try {
      pollResp = await fetchWithTimeout(pollUrl.toString(), {
        method: "GET",
        headers: { "PAYMENT-SIGNATURE": paymentPayload },
      }, pollTimeout);
    } catch (pollErr) {
      // A redirect refused with the payment attached (utils/http.ts) is an
      // answer, and every retry would get it again: give up on it.
      if ((pollErr as { name?: unknown } | null)?.name === "PaidRedirectError") {
        paidPollInFlight = false;
        opts.onPaidResponse?.();
        throw pollErr;
      }
      // Polling is idempotent and settlement has not been observed. A transient
      // disconnect is safe to retry inside the existing deadline. The in-flight
      // flag stays set (and the caller's tracker stays armed): the request
      // that never answered may still be settling server-side.
      continue;
    }
    paidPollInFlight = false;
    opts.onPaidResponse?.();
    observeClock(pollResp);

    if (pollResp.status === 402) {
      // The gateway's settle-failure 402 carries PAYMENT-RESPONSE (the reason),
      // not a fresh challenge; the challenge comes from a separate unpaid GET.
      // Its body is informational only — consume it to release the socket.
      const thisReason = settleFailureReason(pollResp);
      lastSettleReason = thisReason ?? lastSettleReason;
      const refusalBody = await pollResp.json().catch(() => ({})) as Record<string, unknown>;
      // A refused DELIVERY signature (pending phase). On a settled-at-submit
      // route every 402 is that — the poll verifies, it never settles. On
      // video it is the verification 402 (no PAYMENT-RESPONSE, not a hold);
      // a settle reason or a hold means the job finished and this poll was
      // its payment, which the completion handling below owns.
      const settleActivity = thisReason !== undefined || isSettleHeld(thisReason, refusalBody);
      if (!completionPhase && (settledAtSubmit || !settleActivity)) {
        // Re-sign for the next delivery poll; at once if the refused one was
        // old enough to be stale, else after the usual spacing.
        deliveryResign = true;
        if (Date.now() - paymentSignedAt > SOLANA_ASYNC_FRESH_SIGNATURE_GRACE_MS) {
          nextPaidPollAt = 0;
          pollNow = true;
        }
        continue;
      }
      completionPhase = true;
      // Classified on THIS answer's reason and body, never the remembered
      // reason: the route's "Payment verification failed" 402 carries no
      // PAYMENT-RESPONSE, and reading it as "still held" would re-sign a
      // transaction every poll interval for the whole budget instead of
      // taking the bounded re-sign path. Checked first: the body's error is
      // the authoritative class of the unknown-outcome answer.
      if (isSettleHeld(thisReason, refusalBody)) {
        // Wait as told (the hold lasts up to ~90s), then poll again with a
        // fresh blockhash. Safe from a double charge: the gateway lets one
        // poll settle per job and checks on chain whether a held
        // authorization landed before it settles anything new (sol #398).
        // Bounded by its own re-sign count as well as the deadline: each
        // hold costs one signature, and the deadline alone allowed one per
        // Retry-After for fifteen minutes.
        settleOutcomeUnknown = true;
        if (heldResignsLeft <= 0) {
          throw giveUp(`The gateway held the settlement of the finished job ${maxHeldResigns} times without resolving it.`, "");
        }
        heldResignsLeft--;
        nextWaitMs = retryAfterMs(pollResp) || undefined;
        resignBeforeNextPaidPoll = true;
        continue;
      }
      if (isFundingFailure(lastSettleReason)) {
        throw new PaymentError(`Payment was rejected while settling the completed job (${lastSettleReason}). Check your Solana USDC balance. ${reclaimNote}`);
      }
      if (isInvalidAuthFailure(lastSettleReason)) {
        throw giveUp(
          `The Solana gateway refused the payment signature while settling the completed job (reason: ${lastSettleReason}) — a signing/authorization fault, not a funding problem.`,
          "No charge was made.",
        );
      }
      if (resignsLeft <= 0) {
        throw giveUp(
          `Solana settlement did not go through after ${maxReactiveResigns} re-signs${lastSettleReason ? ` (last gateway reason: ${lastSettleReason})` : ""}.`,
          "The job finished upstream but this client observed no settlement receipt, so no charge was made.",
        );
      }
      resignsLeft--;
      let challenge: Response;
      try {
        challenge = await fetchWithTimeout(pollUrl.toString(), { method: "GET" }, pollTimeoutFor(deadline, Date.now(), pollTimeoutMs) || 1);
      } catch {
        // Same idempotent-retry rule as the paid poll above: a transient
        // disconnect on the challenge fetch must not abandon a job the
        // gateway has already finished.
        continue;
      }
      if (challenge.status !== 402) {
        await challenge.json().catch(() => ({}));
        continue;
      }
      const freshHeader = await readPaymentRequired(challenge);
      const fresh = parseSolanaChallenge(freshHeader);
      const originalFeePayer = (original.details.extra as { feePayer?: string } | undefined)?.feePayer;
      const freshFeePayer = (fresh.details.extra as { feePayer?: string } | undefined)?.feePayer;
      if (
        parseAtomicUsdc(fresh.details.amount) !== parseAtomicUsdc(original.details.amount) ||
        fresh.details.recipient !== original.details.recipient ||
        freshFeePayer !== originalFeePayer
      ) {
        throw giveUp("The refreshed poll challenge changed the payment amount, recipient or fee payer; refusing to re-authorize it.", "No charge was made.");
      }
      paymentPayload = await signSolanaChallenge(fresh, pollUrl.toString(), privateKey, opts.maxAmount);
      paymentSignedAt = Date.now();
      continue;
    }

    const pollData = await pollResp.json().catch(() => ({})) as Record<string, unknown>;
    const outcome = classifyPollAnswer(pollResp, pollData);
    if (outcome) return outcome;
  }

  // The deadline says what this helper KNOWS, and the hooks above let the
  // caller's tracker know the same thing: a poll that was still in flight can
  // settle server-side (the gateway does not stop because we hung up); a poll
  // that was answered "in_progress" cannot, because on this model settlement
  // needs a signed poll to observe "completed". An ownership-proof poll
  // carries no payment, so it is never the one in flight.
  const deadlineCore = `${what} did not complete within ${Math.round(pollBudgetMs / 1000)}s (last status: ${lastStatus}).` +
    (deliverySignaturesLeft <= 0 ? ` All ${maxDeliverySignatures} delivery signatures for this job were spent; the rest of the budget polled with the free ownership proof.` : "");
  if (settledAtSubmit || settleOutcomeUnknown) throw giveUp(deadlineCore, "");
  throw new Error(
    paidPollInFlight
      ? `${deadlineCore} No settlement receipt was observed by this client, but a poll carrying the payment signature was still in flight at the deadline and can settle server-side, so check the wallet's recent transactions before retrying. ${reclaimNote}`
      : `${deadlineCore} The last poll was answered and no request carrying the payment signature is outstanding, so no charge was made. ${reclaimNote}`,
  );
  }

  /**
   * Every non-402 poll answer, from either kind of poll: the result to return,
   * undefined to poll again, or a throw. One classifier so the proof polls and
   * the payment-signed polls cannot drift on what "done" and "failed" mean.
   */
  function classifyPollAnswer(pollResp: Response, pollData: Record<string, unknown>): SolanaPaidPostResult | undefined {
    // Decide on THIS answer's status, never the remembered one. `lastStatus`
    // is for messages: the completion 402 sets it to "completed" before
    // anything has settled, and a later bodiless 2xx must keep polling, not
    // read as the delivered (and billable) result.
    const status = typeof pollData.status === "string" ? pollData.status : undefined;
    if (status) lastStatus = status;
    if (status) notifyProgress(opts.onProgress, { status });

    // A receipt header IS settlement — the USDC moved the moment the gateway
    // wrote it, whatever the body looks like. Return so the caller books it
    // before validating the payload (a truncated body must not erase a charge).
    const receipt = pollResp.headers.get("x-payment-receipt") || pollResp.headers.get("X-Payment-Receipt");
    if (pollResp.ok && receipt) {
      return { data: pollData, paidUsd: original.paidUsd, txHash: receipt, jobId };
    }

    if (status === "failed") {
      // Typed on both models. The gateway echoes the upstream failure text
      // verbatim, and MiniMax's is "The operation was aborted due to timeout";
      // a tool that classified this by prose booked a render the gateway had
      // just said was not charged (C13).
      const failed = `${what} failed upstream: ${String(pollData.error || "unknown")}.`;
      if (settledAtSubmit) {
        throw new BilledJobError(`${failed} ${settledNote}`, { paidUsd: original.paidUsd, jobId, billing: "billed" });
      }
      throw new JobFailedError(`${failed} No payment was taken.`, { jobId });
    }
    if (pollResp.ok && status === "completed") {
      return { data: pollData, paidUsd: original.paidUsd, txHash: undefined, jobId };
    }
    if (pollResp.status === 202 || pollResp.status === 504 || pollResp.ok) return undefined;
    const pollError = `${what} poll error ${pollResp.status}: ${JSON.stringify(pollData)}`;
    if (settledAtSubmit) throw giveUp(pollError, "");
    throw new Error(pollError);
  }
}
