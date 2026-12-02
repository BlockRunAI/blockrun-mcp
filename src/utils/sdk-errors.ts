// src/utils/sdk-errors.ts
//
// What @blockrun/llm's typed payment errors MEAN for this server, read off
// the error's type and fields, never its prose.
//
// Until @blockrun/llm 4.x the SDK said one sentence for every post-payment 402
// ("Payment was rejected. Check your wallet balance.") and this repo matched
// that string in four places. 4.1 replaced it with the gateway's own reason
// ("Payment rejected by gateway: …") and gave an already-used authorization
// its own class (PaymentReplayError, `code: "PAYMENT_REPLAY"`); 4.6 added
// SpendLimitError (the per-call `maxCostPerCall` refused a quote before
// signing) and RedirectRefusedError (a gateway redirect the SDK would not
// follow, tagged paid-or-in-doubt when a payment header was on the request).
// Every one of them extends PaymentError, so an `instanceof PaymentError`
// check — image.ts's "your wallet is out of funds" branch, which also opened
// a card top-up — now catches a refusal that charged nothing, and one that
// may have charged.
//
// STRUCTURAL, NOT `instanceof`. Two reasons:
//   - the handler suites mock @blockrun/llm by named export, and a module that
//     imports a class they do not list fails to link (payment-terms.ts has the
//     same no-imports rule for the same reason);
//   - the SDK itself recognises its errors across duplicate copies by a
//     `Symbol.for` key (retryDisposition), not by class identity, and so does
//     this. test/sdk-errors.test.ts builds every case from the REAL 4.6.1
//     classes, so a rename or a dropped field in the SDK fails there.
//
// The error may arrive wrapped: AnthropicClient pays inside the fetch it hands
// the official Anthropic SDK, which rethrows a fetch failure as
// APIConnectionError with the SDK's error as `cause`. So every reader walks a
// bounded cause chain.

/** @blockrun/llm's key for the retry disposition it attaches to an error. */
const RETRY_DISPOSITION = Symbol.for("@blockrun/llm/retry-disposition/v1");

export type SdkRetryDisposition = "unpaid" | "paid-or-in-doubt";

/**
 * The SDK's own verdict on whether a payment was sent for the request that
 * failed, when it attached one (its exported `retryDisposition()`, read
 * without importing it).
 */
export function sdkRetryDisposition(err: unknown): SdkRetryDisposition | undefined {
  if (!err || (typeof err !== "object" && typeof err !== "function")) return undefined;
  const value = (err as { [RETRY_DISPOSITION]?: unknown })[RETRY_DISPOSITION];
  return value === "unpaid" || value === "paid-or-in-doubt" ? value : undefined;
}

/** `err`, then its `cause`, then that one's — at most five deep. */
function* causeChain(err: unknown): Generator<Record<string, unknown>> {
  let e: unknown = err;
  for (let depth = 0; e && typeof e === "object" && depth < 5; depth++) {
    yield e as Record<string, unknown>;
    e = (e as { cause?: unknown }).cause;
  }
}

export interface SpendLimitRefusal {
  kind: "spend_limit";
  /** What the 402 asked for, in USD. */
  quotedUsd: number;
  /** The `maxCostPerCall` that refused it, in USD. */
  limitUsd: number;
}

export interface RedirectRefusal {
  kind: "redirect_refused";
  /**
   * True when the refused request carried a payment header, or the SDK
   * tagged the refusal paid-or-in-doubt: the payment reached the gateway's
   * origin, which answered with the redirect. It may have settled.
   */
  inDoubt: boolean;
  /** cross_origin | method_change | too_many_redirects | invalid_location | unreplayable_body */
  reason: string;
  statusCode?: number;
  location?: string;
}

export interface ReplayRefusal {
  kind: "replay";
  /** Where the gateway says the earlier request's result can be collected, if it said. */
  pollUrl?: string;
  serverMessage?: string;
}

export interface PaymentRejection {
  kind: "rejected";
  /**
   * The payment may have settled: the SDK tagged the refusal
   * "paid-or-in-doubt" (it was sent, and is not safe to sign again) AND its
   * body does not place it in the gateway's verify phase (see
   * isVerifyPhaseRefusal). SolanaLLMClient.assertPaid tags every post-payment
   * 402 that is not a safe stale-blockhash retry, so the tag alone also covers
   * an unfunded wallet's verify failure, which charged nothing. Untagged, or a
   * verify-phase body: the gateway refused it before anything could settle.
   */
  inDoubt: boolean;
  statusCode?: number;
  /** The gateway's reason, as the SDK put it in the message. */
  message: string;
}

export type SdkPaymentError = SpendLimitRefusal | RedirectRefusal | ReplayRefusal | PaymentRejection;

function asSpendLimit(e: Record<string, unknown>): SpendLimitRefusal | null {
  if (e.name !== "SpendLimitError") return null;
  if (typeof e.quotedUsd !== "number" || typeof e.limitUsd !== "number") return null;
  return { kind: "spend_limit", quotedUsd: e.quotedUsd, limitUsd: e.limitUsd };
}

function asRedirect(e: Record<string, unknown>): RedirectRefusal | null {
  if (e.name !== "RedirectRefusedError" || typeof e.paid !== "boolean") return null;
  // The SDK tags only a request that carried a payment, and documents an
  // untagged refusal as in doubt ("an unpaid request here can still belong to
  // a call that already paid"). Every SDK path this server drives is one
  // exchange — an unpaid probe, then the paid send — so `paid: false` there
  // is the probe, and nothing was signed. A tag says otherwise and wins.
  const inDoubt = e.paid === true || sdkRetryDisposition(e) === "paid-or-in-doubt";
  return {
    kind: "redirect_refused",
    inDoubt,
    reason: typeof e.reason === "string" ? e.reason : "unknown",
    ...(typeof e.statusCode === "number" ? { statusCode: e.statusCode } : {}),
    ...(typeof e.location === "string" ? { location: e.location } : {}),
  };
}

function asReplay(e: Record<string, unknown>): ReplayRefusal | null {
  if (e.name !== "PaymentReplayError" && e.code !== "PAYMENT_REPLAY") return null;
  return {
    kind: "replay",
    ...(typeof e.pollUrl === "string" ? { pollUrl: e.pollUrl } : {}),
    ...(typeof e.serverMessage === "string" ? { serverMessage: e.serverMessage } : {}),
  };
}

/**
 * Classify an error thrown by an @blockrun/llm client (or wrapped around one)
 * by its type. `null` when no SDK payment error is in the chain — the caller's
 * existing classification applies.
 *
 *   spend_limit       `maxCostPerCall` refused the quote. Nothing was signed
 *                     or sent; nothing can settle.
 *   redirect_refused  the SDK would not follow a gateway redirect. In doubt
 *                     when the payment had reached the gateway (`inDoubt`).
 *   replay            the gateway saw this authorization before. The earlier
 *                     send may have been charged; signing again can charge
 *                     twice.
 *   rejected          any other refused payment (the plain PaymentError):
 *                     the gateway's reason is in the message. In doubt when
 *                     the SDK tagged it "paid-or-in-doubt" (`inDoubt`).
 *
 * Order matters: every subclass is also a PaymentError, so the plain case is
 * only reached when no subclass matched anywhere in the chain.
 */
export function classifySdkPaymentError(err: unknown): SdkPaymentError | null {
  const chain = [...causeChain(err)];
  for (const e of chain) {
    const typed = asSpendLimit(e) ?? asRedirect(e) ?? asReplay(e);
    if (typed) return typed;
  }
  for (const e of chain) {
    if (e.name === "PaymentError") {
      // The tag may sit on the PaymentError itself or on an error wrapping it.
      // It means "not safe to sign again", which is broader than "may have
      // settled": SolanaLLMClient.assertPaid tags every 402 to the paid
      // request that is not a safe stale-blockhash retry — including the
      // gateway's VERIFY-phase refusal, which comes from simulating the
      // transaction, before anything is broadcast. That is the unfunded
      // wallet's answer, and it charged nothing. So the tag puts a refusal in
      // doubt only when the body does not place it in the verify phase.
      const tagged = chain.some((x) => sdkRetryDisposition(x) === "paid-or-in-doubt");
      const inDoubt = tagged && !isVerifyPhaseRefusal(e);
      return {
        kind: "rejected",
        inDoubt,
        message: typeof e.message === "string" ? e.message : "",
        ...(typeof e.statusCode === "number" ? { statusCode: e.statusCode } : {}),
      };
    }
  }
  return null;
}

/** The SDK's own normaliser for payment signals (normalizePaymentSignal): lowercase, no `_ - : ` or spaces. */
function signal(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase().replace(/[_\-\s:]/g, "") : "";
}

/**
 * True when a refused payment's body says the gateway refused it while
 * VERIFYING, before settlement started — so nothing was broadcast and nothing
 * can have been charged.
 *
 * The bodies, from sol.blockrun.ai (blockrun-sol src/app/api/v1/chat/
 * completions/route.ts and src/lib/payment-rejection.ts):
 *   verify  402 { error: "Payment verification failed", code: "PAYMENT_INVALID",
 *               reason: "insufficient_funds" | "expired_signature" |
 *               "amount_mismatch" | "verification_failed" | … }
 *           402 { code: "PAYMENT_UNDERPAID", … } (the signed amount is short)
 *   settle  402 { error: "Payment settlement failed", code: "SETTLEMENT_FAILED",
 *               reason: "settlement_failed" | … }
 *
 * The same test the SDK applies before it will re-sign a stale blockhash
 * (isSafeStaleBlockhashBody): any settlement-failed signal wins, then
 * PAYMENT_INVALID or a "verification failed" label is the verify phase. The
 * SDK keeps these on PaymentError.response: the body's `error` as `message`,
 * its `message` as `detail`, and `code` and `reason` verbatim. Anything else —
 * a settle-phase failure, an empty or unreadable body, an unknown phase — is
 * not proven pre-settlement, and stays in doubt.
 */
function isVerifyPhaseRefusal(e: Record<string, unknown>): boolean {
  const r = (e.response && typeof e.response === "object" ? e.response : {}) as Record<string, unknown>;
  const code = signal(r.code);
  const label = signal(r.message);
  const detail = signal(r.detail);
  const reason = signal(r.reason);
  const text = signal(e.message);
  if ([code, label, detail, reason, text].some((v) => v.includes("settlementfailed"))) return false;
  return code === "paymentinvalid" || code === "paymentunderpaid" ||
    label.includes("verificationfailed") || detail.includes("verificationfailed") || text.includes("verificationfailed");
}

/** True when the SDK refused a quote on `maxCostPerCall` — nothing signed, nothing charged. */
export function isSpendLimitRefusal(err: unknown): boolean {
  return classifySdkPaymentError(err)?.kind === "spend_limit";
}

/**
 * True when the error says a payment that MAY have settled was already sent:
 * a replayed authorization, a refused redirect on a request that carried the
 * payment, or any refused payment the SDK itself tagged "paid-or-in-doubt".
 * No caller may retry, or fall back to another paid attempt, on one of these.
 */
export function isSdkPaymentInDoubt(err: unknown): boolean {
  const c = classifySdkPaymentError(err);
  return c?.kind === "replay" || ((c?.kind === "redirect_refused" || c?.kind === "rejected") && c.inDoubt);
}

// Micro-dollar precision: these are signed amounts, and rounding $2.645 to
// "$2.65" would misstate what the gateway asked.
const usd = (n: number) => `$${n.toFixed(6)}`;

/**
 * The tool's own sentence for a typed SDK payment error, or null for anything
 * else (including the plain rejection, whose gateway reason formatError
 * already renders). Starts with "Error: " like formatError, and says what is
 * KNOWN about the money and nothing more: the caller appends what it booked.
 *
 * The SDK's own texts are written for a developer ("Raise maxCostPerCall to
 * allow it"); an agent cannot raise a client option, and the useful facts —
 * what was asked, what was allowed, that nothing moved — come first here.
 */
export function sdkPaymentErrorText(err: unknown): string | null {
  const c = classifySdkPaymentError(err);
  if (!c) return null;
  switch (c.kind) {
    case "spend_limit":
      // Says what the ceiling IS and how to move it. It used to blame a
      // gateway reprice or a substituted model and point at another model,
      // which sent agents hunting for a different model when the cause was
      // this call's own ceiling — a tight budget, or an estimate that missed
      // part of the request.
      return (
        `Error: refused before signing — the gateway quoted ${usd(c.quotedUsd)} for this call, above this call's spending ceiling of ` +
        `${usd(c.limitUsd)}. Nothing was signed or sent, and nothing was charged. The ceiling is this call's cost estimate plus a ` +
        `tolerance (50%, or $0.02 on small calls), lowered to whatever your budget has left. If the budget is what limited it, raising ` +
        `it lets the same call through: check blockrun_wallet action:"report", then action:"budget" budget_action:"set" ` +
        `budget_amount:<USD> — or action:"delegate" agent_id:<id> agent_limit:<USD> for a delegated agent (BLOCKRUN_BUDGET_LIMIT, ` +
        `when the operator set it, is a ceiling this session cannot raise). If the budget has room, the quote is above what this ` +
        `server estimates for this exact request, and repeating it will be refused the same way — report the quote.`
      );
    case "redirect_refused": {
      const where = c.location ? ` to ${c.location}` : "";
      const status = c.statusCode ? `a ${c.statusCode} redirect` : "a redirect";
      if (!c.inDoubt) {
        return (
          `Error: the gateway answered with ${status}${where}, which this client refused to follow (${c.reason}) before anything ` +
          `was signed. Nothing was charged. A gateway redirecting a payment request off its own origin is not normal; retry later, ` +
          `and report it if it persists.`
        );
      }
      return (
        `Error: the gateway answered the PAID request with ${status}${where}, which this client refused to follow (${c.reason}); ` +
        `the payment was not sent to the redirect's target. But the payment had already reached the gateway, so the charge MAY have ` +
        `gone through. Do not retry, and do not switch to another model or endpoint for this call: check blockrun_wallet ` +
        `action:"report" and the wallet's recent transactions first. A gateway redirecting a paid request is not normal — report it.`
      );
    }
    case "replay":
      return (
        `Error: the gateway refused the payment as already used (PAYMENT_REPLAY): the same signed authorization reached it twice ` +
        `(on Base and Arc the SDK re-sends a paid request once after a 502/503), so the first send MAY have been charged.` +
        (c.pollUrl ? ` The earlier request's result can be collected at ${c.pollUrl}.` : "") +
        ` This is not a balance problem — do not top up because of it. Before retrying, check blockrun_wallet action:"report" and the ` +
        `wallet's recent transactions: a retry signs a NEW payment and pays again if the first one settled.`
      );
    case "rejected":
      if (!c.inDoubt) return null;
      return (
        `Error: the gateway refused the payment AFTER it was sent (${c.message || "no reason given"}), and not at verification — ` +
        `the refusal came from settlement, or its phase is unknown, so the transfer may already have been broadcast. The charge ` +
        `MAY have gone through. Do not retry, and do not switch to another model or endpoint for this call: check blockrun_wallet ` +
        `action:"report" and the wallet's recent transactions first — a retry signs a NEW payment.`
      );
  }
}
