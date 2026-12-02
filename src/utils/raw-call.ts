// src/utils/raw-call.ts
//
// One entry point for the path-based tools (search, exa, markets, rpc, defi,
// phone, modal), so each of them stops choosing a rail for itself.
//
// WHY THIS EXISTS RATHER THAN "just call the SDK". On the account rail there is
// no x402 to perform: no quote to read, nothing to sign, no retry-after-payment.
// The SDK's requestWithPaymentRaw degrades to a fetch with a Bearer header —
// which utils/api-key-call.ts already does, and does better, because it reads
// the `x-blockrun-cost-usd` response header while the SDK parses the body and
// discards the response. Routing account calls around the SDK is therefore not
// a workaround; it is the shorter path, and it is the only one that can tell a
// caller what the call actually cost.
//
// The wallet rails keep going through the SDK unchanged, because there the 402
// dance is real work worth not reimplementing.

import { isApiKeyMode } from "./auth.js";
import { apiKeyGet, apiKeyPost } from "./api-key-call.js";
import { RawCallSettledError } from "./settled-error.js";
import { getChain } from "./wallet.js";
import { OBSERVED_GATEWAY_TX_FEE_USD, TRANSACTION_FEE_USD } from "./tx-fee.js";

/** The two raw methods every path-based tool already depends on. */
export type RawClient = {
  getWithPaymentRaw: (endpoint: string, params?: Record<string, string>) => Promise<unknown>;
  requestWithPaymentRaw: (endpoint: string, body: unknown) => Promise<unknown>;
  /** The SDK's cumulative settlement counter (throws on the account rail). Optional for stubs. */
  getSpending?: () => { totalUsd: number };
};

export { RawCallSettledError };

function counted(client: RawClient): number | undefined {
  try {
    const usd = client.getSpending?.().totalUsd;
    return typeof usd === "number" && Number.isFinite(usd) ? usd : undefined;
  } catch {
    return undefined; // the account rail's client throws here; it never reaches this path
  }
}

/**
 * Run the SDK call; a throw after the counter moved is re-thrown as
 * RawCallSettledError. On success, `paidUsd` is what the counter moved by —
 * the amount the SDK SIGNED for this call (both wallet clients add the 402's
 * amount on the paid 2xx, and nothing for a settlement the gateway names as
 * skipped) — or null when it did not move or could not be read.
 */
async function countedCall<T>(client: RawClient, run: () => Promise<T>): Promise<{ data: T; paidUsd: number | null }> {
  const before = counted(client);
  try {
    const data = await run();
    const after = counted(client);
    // Zero is NOT booked as a settled zero here: a route that answered 200
    // without a 402 and a settlement the gateway skipped both read as 0, and
    // the caller's ledgerFallback has always been the figure for them.
    const moved = before !== undefined && after !== undefined ? after - before : 0;
    return { data, paidUsd: Number.isFinite(moved) && moved > 0 ? moved : null };
  } catch (err) {
    const after = counted(client);
    if (before !== undefined && after !== undefined && after - before > 0) {
      throw new RawCallSettledError(err instanceof Error ? err.message : String(err), after - before, { cause: err });
    }
    throw err;
  }
}

export interface RawCallResult {
  data: unknown;
  /**
   * Actual cost, or null when unknown.
   *
   * On the wallet rails: the amount the SDK signed for this call, read off the
   * fresh client's own spend counter (see countedCall). That is the figure the
   * x402 `exact` scheme settles, and since @blockrun/llm 4.6 it is bounded by
   * the client's `maxCostPerCall` (utils/budget.ts). Null when the counter did
   * not move or the client has none. On the account rail: the gateway's
   * `x-blockrun-cost-usd`, or null when it did not price the call at response
   * time. Callers hand it to recordActualSpend, which falls back to the
   * pre-call estimate for null, so a missing figure degrades to the estimate
   * rather than to a booked zero.
   */
  paidUsd: number | null;
}

/** GET a rooted endpoint on whichever rail is active. */
export async function rawGet(
  client: RawClient,
  endpoint: string,
  params?: Record<string, string>,
): Promise<RawCallResult> {
  if (isApiKeyMode()) {
    const { data, paidUsd } = await apiKeyGet(endpoint, params);
    return { data, paidUsd };
  }
  return countedCall(client, () => client.getWithPaymentRaw(endpoint, params));
}

/** POST a rooted endpoint on whichever rail is active. */
export async function rawPost(
  client: RawClient,
  endpoint: string,
  body: unknown,
): Promise<RawCallResult> {
  if (isApiKeyMode()) {
    const { data, paidUsd } = await apiKeyPost(endpoint, (body ?? {}) as Record<string, unknown>);
    return { data, paidUsd };
  }
  return countedCall(client, () => client.requestWithPaymentRaw(endpoint, body));
}

/**
 * What to BOOK when the rail reports no settled figure.
 *
 * The gate and the ledger are deliberately different numbers — tx-fee.ts says
 * so at length — and until now exactly one file honoured it. Every path tool
 * passed its RESERVE (base + TRANSACTION_FEE_USD, 0.002, rounded against us on
 * purpose) as recordActualSpend's fallback, and on the wallet rail there was
 * never a settled figure to override it, so the ledger booked the reserve.
 * (A successful wallet call now books the amount the SDK signed — see
 * countedCall — and this is the fallback for when the counter is silent.)
 *
 * Measured with unauthenticated 402 probes on 2026-09-09, no payment header:
 *
 *   route                     reserved   Base charge   Solana charge
 *   rpc/ethereum (single)     $0.0040    $0.0030       $0.0020
 *   pm/*                      $0.0095    $0.0085       $0.0075
 *   phone/lookup              $0.0120    $0.0110       $0.0100
 *   search (max_results=10)   $0.2645    $0.2635       $0.2625
 *
 * On Solana — the default chain since 0.46.0 — that is $0.002 of invented spend
 * per call: an agent capped at $1.00 making only rpc calls was cut off after 250
 * of them having actually spent $0.50, and action:"report" showed $1.00. The
 * account rail bills the base with no fee at all.
 *
 * Reserving high stays. This only converts a reserve into what the gateway is
 * observed to charge, for the LEDGER.
 */
export function ledgerFallback(reservedUsd: number, rail?: string): number {
  if (!(reservedUsd > 0)) return 0;
  // withTxFee() adds exactly one fee, whatever the route's per-element maths.
  const base = Math.max(0, reservedUsd - TRANSACTION_FEE_USD);
  // `rail`, when given, is the rail the call already priced and paid on (see
  // utils/rail.ts): the booking must not follow a chain switched since.
  const feeless = rail !== undefined ? rail === "account" || rail === "solana" : isApiKeyMode() || getChain() === "solana";
  if (feeless) return base;
  // Never book more than was reserved. Structural, not incidental: a reserve
  // smaller than one fee would otherwise book a fee with no base under it.
  return Math.min(reservedUsd, base + OBSERVED_GATEWAY_TX_FEE_USD);
}
