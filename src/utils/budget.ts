// src/utils/budget.ts
import type { AgentBudget, BudgetState } from "../types.js";

const EPSILON = 1e-9;

function formatUsd(amount: number): string {
  return `$${amount.toFixed(amount >= 1 ? 2 : 4)}`;
}

/**
 * An estimate as a usable cost, or null when it is not a finite number.
 *
 * `Math.max(0, x)` alone is NOT safe: for NaN, a function, or a string it yields
 * NaN, and NaN silently disables every cap in the process — `cost > 0` is false
 * so checkBudget ALLOWS, then `budget.spent += NaN` sticks and every subsequent
 * `spent + cost > limit` is false forever. That reached production once, via a
 * prototype-chain hit on modal's GPU table returning Object.prototype.toString.
 *
 * A non-finite estimate is a BUG in an estimator. It used to be coerced to 0,
 * which kept the ledger finite but let the call through the gate as FREE —
 * fail-open for exactly the call whose price nobody could compute. checkBudget
 * now refuses it (null); only the ledger writes below still map it to 0, so a
 * bad figure can never poison `spent`.
 */
function finiteCost(estimatedCost: unknown): number | null {
  if (typeof estimatedCost !== "number" || !Number.isFinite(estimatedCost)) return null;
  return Math.max(0, estimatedCost);
}

/** For ledger WRITES only: a non-finite figure must not poison `spent`. */
function coerceCost(estimatedCost: unknown): number {
  return finiteCost(estimatedCost) ?? 0;
}

// Headroom held above in-flight estimates for SDK signing ceilings (see
// maxCostPerCallFor), per ledger and per agent entry. Kept OUT of `spent` on
// purpose: `spent` is the ledger the report shows and the tests pin to the
// micro-dollar, and adding then removing a hold there leaves float residue in
// it ((c + h + x) - (c + h) !== x). A hold is not spend — it is a promise not
// to admit what an in-flight call may still sign — so it lives beside the
// ledger and every gate below counts both. WeakMaps, like operatorCeilings
// and revokedLedgers: no field on BudgetState for a tool to write.
const signingHolds = new WeakMap<object, number>();

function heldOf(owner: object): number {
  return signingHolds.get(owner) ?? 0;
}

function addHold(owner: object, usd: number): void {
  const next = heldOf(owner) + usd;
  // Snap the residue of add-then-remove to zero; a hold is never negative.
  signingHolds.set(owner, next > 1e-12 ? next : 0);
}

export function checkBudget(
  budget: BudgetState,
  agentId?: string,
  estimatedCost: number = 0.001,
): { allowed: boolean; reason?: string } {
  const cost = finiteCost(estimatedCost);
  if (cost === null) {
    return {
      allowed: false,
      reason: `This call's cost estimate is not a number (${String(estimatedCost)}), so it cannot be checked against the budget — refused rather than run as if it were free. No charge was made. This is a bug in the tool's price table; please report it`,
    };
  }

  // The operator set BLOCKRUN_BUDGET_LIMIT and it does not parse. Unlimited is
  // the one reading guaranteed to be wrong, so paid calls stop here until the
  // process restarts with a valid value. Free calls still run.
  if (cost > 0 && budget.invalidLimitEnv !== undefined) {
    return {
      allowed: false,
      reason: `BLOCKRUN_BUDGET_LIMIT="${budget.invalidLimitEnv}" is not a valid USD amount, so this server refuses paid calls instead of running without the cap you asked for. No charge was made. Fix it (e.g. BLOCKRUN_BUDGET_LIMIT=5 or BLOCKRUN_BUDGET_LIMIT=$2.50), or unset it to run without a cap, and restart the MCP server`,
    };
  }

  // Check global limit first. Use the next-call estimate so a budget cannot be
  // exceeded by one final paid request.
  const held = heldOf(budget);
  if (cost > 0 && budget.limit !== null && budget.spent + held + cost > budget.limit + EPSILON) {
    const remaining = Math.max(0, budget.limit - budget.spent - held);
    return {
      allowed: false,
      reason: `Global budget limit ${formatUsd(budget.limit)} would be exceeded (${formatUsd(budget.spent)} spent, ${formatUsd(remaining)} remaining, next call estimated ${formatUsd(cost)})`,
    };
  }

  // Check per-agent limit
  if (agentId) {
    const agentBudget = budget.agents.get(agentId);
    const agentHeld = agentBudget ? heldOf(agentBudget) : 0;
    if (cost > 0 && agentBudget && agentBudget.spent + agentHeld + cost > agentBudget.limit + EPSILON) {
      const remaining = Math.max(0, agentBudget.limit - agentBudget.spent - agentHeld);
      return {
        allowed: false,
        reason: `Agent "${agentId}" budget ${formatUsd(agentBudget.limit)} would be exceeded (${formatUsd(agentBudget.spent)} spent, ${formatUsd(remaining)} remaining, next call estimated ${formatUsd(cost)})`,
      };
    }
  }

  return { allowed: true };
}

/** One ledger's state as checkBudget sees it. `remaining` is null when uncapped. */
export type LedgerHeadroom = {
  limit: number | null;
  /** Booked spend plus every in-flight reservation (reserveBudget adds to `spent`). */
  spent: number;
  /** Signing headroom held above in-flight estimates (see maxCostPerCallFor). */
  held: number;
  remaining: number | null;
};

/**
 * What the global ledger and `agentId`'s delegated cap have left, READ-ONLY:
 * the same `limit - spent - held` checkBudget compares a next call against.
 * For blockrun_quote, which must report it without reserving anything.
 * `agent` is null when the id has no delegated cap (its spend is then
 * bounded by the global ledger alone, as checkBudget treats it).
 */
export function budgetHeadroom(
  budget: BudgetState,
  agentId?: string,
): { session: LedgerHeadroom; agent: (LedgerHeadroom & { id: string }) | null; invalidLimitEnv?: string } {
  const held = heldOf(budget);
  const session: LedgerHeadroom = {
    limit: budget.limit,
    spent: budget.spent,
    held,
    remaining: budget.limit === null ? null : Math.max(0, budget.limit - budget.spent - held),
  };
  const entry = agentId ? budget.agents.get(agentId) : undefined;
  const agent = entry && agentId
    ? {
        id: agentId,
        limit: entry.limit,
        spent: entry.spent,
        held: heldOf(entry),
        remaining: Math.max(0, entry.limit - entry.spent - heldOf(entry)),
      }
    : null;
  return { session, agent, ...(budget.invalidLimitEnv !== undefined ? { invalidLimitEnv: budget.invalidLimitEnv } : {}) };
}

/**
 * Atomically gate AND reserve a call's estimated cost so concurrent in-flight
 * calls can't each pass a stale `spent` and collectively blow past the cap
 * (the MCP SDK dispatches requests concurrently). `checkBudget` only READS
 * `spent`; the paid call then awaits the network before `recordSpending` WRITES
 * it, leaving a check-then-act race. Reserve closes it by adding the estimate to
 * `spent` immediately (so the next concurrent reserve sees it), and returning a
 * `release()` the caller MUST call in a `finally` once the call settles or
 * fails. The settled cost is still booked separately via recordSpending/
 * recordActualSpend; release() removes the estimate, netting the real spend:
 *
 *   const gate = reserveBudget(budget, agentId, estimate);
 *   if (!gate.allowed) return error(gate.reason);
 *   try { ...paid call...; recordActualSpend(...); return ok; }
 *   finally { gate.release(); }
 *
 * release() is idempotent and a no-op when the reservation was denied.
 *
 * `maxCostPerCall()` is the most an @blockrun/llm client may sign for this
 * call — pass it as the client's `maxCostPerCall`. See maxCostPerCallFor()
 * below for the rule; calling it also HOLDS the headroom it grants, and
 * release() gives that back with the estimate.
 */
export function reserveBudget(
  budget: BudgetState,
  agentId?: string,
  estimatedCost: number = 0.001,
): Reservation {
  const check = checkBudget(budget, agentId, estimatedCost);
  if (!check.allowed) {
    return {
      allowed: false,
      reason: check.reason,
      release: () => {},
      // Never reached by a caller that honours `allowed`; the smallest limit
      // the SDK accepts, so a caller that does not still cannot pay.
      maxCostPerCall: () => MIN_MAX_COST_PER_CALL_USD,
    };
  }

  // Finite: checkBudget refused anything else.
  const cost = coerceCost(estimatedCost);
  budget.spent += cost;
  const agentBudget = agentId ? budget.agents.get(agentId) : undefined;
  if (agentBudget) agentBudget.spent += cost;

  let released = false;
  // Headroom held above the estimate for the signing ceiling, once asked for.
  let held = 0;
  let ceiling: number | null = null;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      budget.spent -= cost;
      if (agentBudget) agentBudget.spent -= cost;
      if (held > 0) {
        addHold(budget, -held);
        if (agentBudget) addHold(agentBudget, -held);
      }
    },
    maxCostPerCall: () => {
      if (ceiling !== null) return ceiling;
      if (released) return (ceiling = MIN_MAX_COST_PER_CALL_USD);
      const grant = maxCostPerCallFor(budget, agentBudget, cost);
      held = grant.heldUsd;
      if (held > 0) {
        addHold(budget, held);
        if (agentBudget) addHold(agentBudget, held);
      }
      return (ceiling = grant.maxCostPerCallUsd);
    },
  };
}

/** Reservation handle returned by reserveBudget(). */
export type Reservation = {
  allowed: boolean;
  reason?: string;
  release: () => void;
  /** The SDK `maxCostPerCall` for this call, in USD. Idempotent. See maxCostPerCallFor. */
  maxCostPerCall: () => number;
};

// ---------------------------------------------------------------------------
// maxCostPerCall — what an SDK client may sign for one call
// ---------------------------------------------------------------------------
//
// THE GAP (item 6 of an outside threat model). On the SDK-driven paths —
// search, exa, markets, rpc, defi, phone, modal, the on-chain stock price,
// Base images, chat on LLMClient / SolanaLLMClient / AnthropicClient, and the
// Polymarket fund fee — the SDK read the 402 and signed WHATEVER amount it
// asked for, while this server's ledger booked its own estimate. The manual-402
// tools (video, music, speech, realface, Solana image) check the quote against
// the estimate before they sign (assertQuoteNearEstimate) and re-reserve it
// against the budget (reReserveIfHigher); the SDK paths had neither, so a
// gateway (or anything answering as one) quoting 10x was paid silently and
// booked at 1x.
//
// @blockrun/llm 4.6 takes `maxCostPerCall` on every client and refuses any
// payment above it with SpendLimitError, before signing. This is the value.
//
// THE RULE: min(tolerance ceiling, estimate + free budget headroom), where
//
//   tolerance ceiling = max(estimate x QUOTE_TOLERANCE_RATIO,
//                           estimate + QUOTE_TOLERANCE_FLOOR_USD)
//
// is EXACTLY the largest quote assertQuoteNearEstimate lets a manual-402 tool
// sign (it passes a quote when ratio <= 1.5 OR the excess <= $0.02), so both
// kinds of path refuse the same quotes; and
//
//   free budget headroom = what is left under BLOCKRUN_BUDGET_LIMIT / the
//                          session cap and under the agent's delegated cap,
//                          AFTER every in-flight reservation, this one's
//                          estimate included,
//
// so a quote the budget cannot cover is refused unsigned, as reReserveIfHigher
// refuses it on the manual paths.
//
// WHY THE TOLERANCE APPLIES WITH NO BUDGET. An unlimited budget is not an
// instruction to pay any quote: the tolerance exists because the estimators
// are verified against live 402s (`npm run verify:prices`) and the honest
// quotes sit far inside it, while a repriced or substituted call does not.
// It does not break legitimate variance: every estimate on these paths is
// built as an UPPER bound — the path tools reserve base + a $0.002 fee the
// gateway charges as $0.001-$0.002, chat reserves the tier's priciest member
// at 2 chars/token with the full max_tokens and the platform fee, images
// carry IMAGE_QUOTE_BUFFER — so a real quote lands at or under the estimate,
// and the ceiling adds 50% (or $0.02, for the sub-cent calls) on top.
//
// WHY THE HEADROOM IS HELD, NOT JUST READ. The MCP SDK runs tool calls
// concurrently. Two calls that each READ the same $0.30 of free budget could
// each be allowed to sign $0.30 over their estimates — $0.60 against a cap
// with $0.30 left. So the headroom granted above the estimate is HELD
// (signingHolds, beside `spent`) until release(), and every gate counts it
// like an in-flight estimate. It only ever holds what is free — granting less
// never refuses this call, it lowers its ceiling — and a concurrent call sees
// it the way it already sees in-flight estimates.
// This is the tightest rule that is sound: any lower and an honest quote
// within the published tolerance is refused; any higher and either a quote
// the manual paths would refuse is signed, or two calls together can sign
// past the cap.
//
// A $0 estimate is a free call. It gets the smallest limit the SDK accepts
// (one USDC micro-unit), so a free path that met a 402 could not pay it; the
// wallet rails route free chat through utils/free-chat.ts, which cannot sign
// at all, and the account rail has no x402 for the limit to apply to.

/** The smallest `maxCostPerCall` the SDK accepts: one USDC micro-unit. */
export const MIN_MAX_COST_PER_CALL_USD = 0.000001;

/** The largest quote assertQuoteNearEstimate lets through for `estimateUsd`. */
export function quoteToleranceCeiling(estimateUsd: number): number {
  if (!(estimateUsd > 0)) return 0;
  return Math.max(estimateUsd * QUOTE_TOLERANCE_RATIO, estimateUsd + QUOTE_TOLERANCE_FLOOR_USD);
}

/** Down to a whole USDC micro-unit, so the SDK's own rounding cannot add one. */
function floorMicroUsd(usd: number): number {
  return Math.floor(usd * 1e6 + 1e-6) / 1e6;
}

/**
 * The ceiling for a call whose estimate `reservedUsd` is ALREADY in
 * `budget.spent` (and in `agentBudget.spent`): the `maxCostPerCall` to pass
 * and the headroom above the estimate the caller must hold to make it sound.
 * Pure — reserveBudget().maxCostPerCall() is the one caller that holds it.
 */
export function maxCostPerCallFor(
  budget: BudgetState,
  agentBudget: AgentBudget | undefined,
  reservedUsd: number,
): { maxCostPerCallUsd: number; heldUsd: number } {
  if (!(reservedUsd > 0) || !Number.isFinite(reservedUsd)) {
    return { maxCostPerCallUsd: MIN_MAX_COST_PER_CALL_USD, heldUsd: 0 };
  }
  let headroom = quoteToleranceCeiling(reservedUsd) - reservedUsd;
  if (budget.limit !== null) headroom = Math.min(headroom, budget.limit - budget.spent - heldOf(budget));
  if (agentBudget) headroom = Math.min(headroom, agentBudget.limit - agentBudget.spent - heldOf(agentBudget));
  if (!(headroom > 0)) headroom = 0;
  const maxCostPerCallUsd = Math.max(MIN_MAX_COST_PER_CALL_USD, floorMicroUsd(reservedUsd + headroom));
  // Hold exactly what the ceiling can spend above the estimate (never less
  // than zero: flooring can put the ceiling a fraction of a micro-unit under
  // the estimate itself).
  return { maxCostPerCallUsd, heldUsd: Math.max(0, maxCostPerCallUsd - reservedUsd) };
}

/**
 * The same ceiling for a caller with no ledger to hold it against (the
 * Polymarket fund fee when it is wired without a budget): the tolerance alone.
 */
export function maxCostPerCallUnbudgeted(estimateUsd: number): number {
  if (!(estimateUsd > 0)) return MIN_MAX_COST_PER_CALL_USD;
  return Math.max(MIN_MAX_COST_PER_CALL_USD, floorMicroUsd(quoteToleranceCeiling(estimateUsd)));
}

/**
 * When the REAL settled price (from a 402 quote) exceeds the estimate already
 * reserved at the gate, swap the reservation: release the estimate and
 * re-reserve the true amount, re-checking it against the cap. Returns the new
 * handle (its `.allowed` is false if the true amount would blow the budget — the
 * caller must then abort BEFORE paying), or the original handle unchanged when
 * the actual is unknown or already within the estimate.
 *
 * Used on paid paths whose price is only known after the quote (a Solana image
 * call settles the gateway's marked-up amount; blockrun_video's token-priced
 * renders can far exceed the per-second estimate) so a single call can't settle
 * past the cap and concurrent calls hold the true amount, not the low estimate.
 */
export function reReserveIfHigher(
  budget: BudgetState,
  gate: Reservation,
  agentId: string | undefined,
  estimate: number,
  actualUsd: number | null | undefined,
): Reservation {
  if (typeof actualUsd !== "number" || !Number.isFinite(actualUsd) || actualUsd <= estimate) {
    return gate;
  }
  gate.release();
  return reserveBudget(budget, agentId, actualUsd);
}

/**
 * Thrown when a re-reservation against the real quoted price exceeds the budget
 * cap. Distinct from PaymentError (which means "fund your wallet") so callers can
 * surface the budget reason instead of a misleading funding prompt.
 */
export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export function recordSpending(budget: BudgetState, cost: number, agentId?: string): void {
  // coerceCost, not raw: a NaN here poisons budget.spent permanently and every
  // later cap check silently passes. Fail closed on a bad number.
  cost = coerceCost(cost);
  budget.spent += cost;
  budget.calls += 1;

  if (agentId) {
    // The live entry, or the tombstone a revoke left behind: a call that
    // settles while its id is revoked still spent that agent's money, and the
    // next delegate of the id carries the ledger back. Until audit round 4
    // this looked only at the live map, so revoke → settle → delegate forgot
    // the call — a per-agent refill, one in-flight call at a time.
    const agentBudget = budget.agents.get(agentId) ?? revokedLedgers.get(budget)?.get(agentId);
    if (agentBudget) {
      agentBudget.spent += cost;
      agentBudget.calls += 1;
    }
    // If no entry for this agent anywhere, spending is tracked globally only
  }
}

/**
 * An x402 `amount` as atomic USDC (6 decimals on Base, Solana and Arc), or
 * null when it is not one. STRICT on purpose: a string of decimal digits and
 * nothing else. x402 sends amounts as strings, and @blockrun/llm's signers
 * refuse any non-string too; one rule everywhere means a numeric or otherwise
 * malformed amount is refused here, in this server's words ("no charge was
 * made"), instead of reaching the SDK and coming back as a PaymentError that
 * a tool's funding-error branch would dress up as "top up your wallet".
 *
 * The amount is what gets SIGNED, and the SDK's payload builders do
 * `BigInt(amount)` — far more permissive than the Number() the checks used to
 * read it with. A JSON array `["5000000"]` was NaN to one and 5000000n to the
 * other, so the old reader returned null and every caller skipped its quote
 * check and its budget re-reserve: a $5.00 payment was signed against a
 * $0.0545 estimate and a $0.10 cap, and booked at the estimate. "5e6" and
 * "0x4c4b40" disagreed between the two the other way.
 */
export function parseAtomicUsdc(amount: unknown): bigint | null {
  return typeof amount === "string" && /^[0-9]+$/.test(amount) ? BigInt(amount) : null;
}

/**
 * Convert an x402 `details.amount` (atomic USDC base units — USDC has 6 decimals
 * on both Base and Solana) to a USD figure. Returns null when the amount is
 * missing, zero, or not a strict atomic amount (see parseAtomicUsdc) so callers
 * fall back to their pre-call estimate instead of silently recording $0 for a
 * call that actually settled on-chain — and so a paid path can refuse to sign
 * an amount it could not read (readableQuoteUsd).
 */
export function amountToUsd(amount: unknown): number | null {
  const atomic = parseAtomicUsdc(amount);
  if (atomic === null || atomic <= 0n) return null;
  return Number(atomic) / 1_000_000;
}

/**
 * The quoted USD of a 402 a paid path is about to SIGN, or a throw (an
 * unreadable amount, or a $0 quote for a paid call). Every
 * manual-402 path calls this before any other check on the quote: an amount it
 * cannot read is refused unsigned, never waved past assertQuoteNearEstimate
 * (which does not judge null) and the budget re-reserve. The message carries
 * "no charge was made" so formatError does not add funding advice.
 */
export function readableQuoteUsd(amount: unknown, what: string): number {
  const atomic = parseAtomicUsdc(amount);
  if (atomic === null) {
    throw new Error(
      `The gateway's 402 quote for ${what} carried an unreadable amount (${JSON.stringify(amount)}). ` +
        `Refusing to sign a payment for an amount that could not be validated — no charge was made. ` +
        `This is a gateway fault; retry, and report it if it persists.`,
    );
  }
  if (atomic === 0n) {
    // Readable, and wrong: every route this is called on is paid, so a $0
    // quote is a gateway fault or a substituted route — not a free call.
    throw new Error(
      `The gateway quoted $0 (${JSON.stringify(amount)}) for ${what} — a $0 quote for a paid call. ` +
        `Refusing to sign it — no charge was made. This is a gateway fault; retry, and report it if it persists.`,
    );
  }
  return Number(atomic) / 1_000_000;
}

/**
 * The tolerance ceiling for `estimateUsd` in atomic USDC, for the SDK payload
 * builders' `maxAmount`: a second, independent guard under the check above, so
 * the signer itself refuses an amount past what assertQuoteNearEstimate allows.
 * Rounded UP to the micro-unit so it never refuses a quote the check passed.
 */
export function quoteCeilingAtomic(estimateUsd: number): bigint {
  return BigInt(Math.ceil(quoteToleranceCeiling(estimateUsd) * 1e6 - 1e-6));
}

/**
 * Record the ACTUAL settled cost of a paid call when it is known (the 402
 * `details.amount`, or an SDK getSpending() delta), else fall back to the
 * pre-call `estimate`. The budget cap is only meaningful if the ledger reflects
 * real on-chain spend: the old path recorded a flat estimate, so a frontier
 * chat or high-resolution video could settle for orders of magnitude more than
 * was booked, silently blowing past the cap.
 *
 * ZERO IS A SETTLED FIGURE, NOT AN ABSENT ONE. The account rail writes
 * `x-blockrun-cost-usd: 0.000000` for a charge that really resolved to nothing,
 * and parseCostHeader preserves it as 0 for exactly this call; the wallet rails
 * report a genuinely free model as a 0 counter delta. Until audit round 3 this
 * treated 0 like null (`actualUsd > 0`) and booked the ESTIMATE for it, so a
 * free-priced account call was recorded at the reserve and a $0.05 delegate
 * was cut off after seven of them having spent nothing (D33/D40). "Unknown" is
 * spelled null/undefined; NaN and a negative are estimator bugs and fall back
 * the same way. Callers that cannot tell free from unknown must pass null —
 * amountToUsd already does, mapping a missing or "0" x402 amount to null.
 */
export function recordActualSpend(
  budget: BudgetState,
  actualUsd: number | null | undefined,
  estimate: number,
  agentId?: string,
): number {
  const cost =
    typeof actualUsd === "number" && Number.isFinite(actualUsd) && actualUsd >= 0
      ? actualUsd
      : Math.max(0, estimate);
  recordSpending(budget, cost, agentId);
  // Returned so a caller can SHOW what was booked (utils/jobs.ts lists it)
  // without restating the fallback rule above.
  return cost;
}

/**
 * Parse the optional BLOCKRUN_BUDGET_LIMIT env var into a default global spend
 * cap (USD). Without it the server starts UNLIMITED — an agent loop can drain
 * the funded wallet before the user ever runs blockrun_wallet action:"budget".
 * Accepts "5", "5.00", or "$5"; junk / non-positive values return null, and
 * the caller must tell that apart from unset (see budgetFromEnv): a junk
 * BLOCKRUN_BUDGET_LIMIT fails closed, while a junk BLOCKRUN_CONFIRM_THRESHOLD
 * keeps its documented meaning ("ask for every charge").
 */
export function parseBudgetLimitEnv(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim().replace(/^\$/, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The ledger's starting state from BLOCKRUN_BUDGET_LIMIT. Unset or blank is
 * unlimited (the default). A value that does not parse is NOT unlimited: the
 * operator asked for a cap, so `invalidLimitEnv` is set and checkBudget
 * refuses every paid call until the process restarts with a valid value.
 */
export function budgetFromEnv(raw: string | undefined): BudgetState {
  const limit = parseBudgetLimitEnv(raw);
  const budget: BudgetState = { limit, spent: 0, calls: 0, agents: new Map() };
  if (raw?.trim() && limit === null) budget.invalidLimitEnv = raw;
  return budget;
}

// ---------------------------------------------------------------------------
// The operator's ceiling — the one number the session cannot raise
// ---------------------------------------------------------------------------
//
// BLOCKRUN_BUDGET_LIMIT is documented as the hard stop for clients that cannot
// render the spend dialog: on those, it is the ONLY guard. It used to seed the
// same mutable `budget.limit` that blockrun_wallet action:"budget" writes, so
// the agent it constrained could clear it (limit = null) or raise it (any
// positive number) in one free, non-destructive, un-elicited tool call — and
// the denial text it received at the cap pointed it at exactly that tool.
//
// The env value is therefore remembered separately, keyed by the ledger it
// seeded, and the wallet tool treats it as a ceiling: `set` may lower the
// session cap or raise it back UP TO the ceiling, `clear` restores the ceiling
// rather than lifting it, and a delegated per-agent cap is clamped to it.
// Without the env the ceiling is null and the tool keeps its old contract —
// set/clear are then the operator's own session controls, and there is no one
// to protect them from.
//
// A WeakMap rather than a field on BudgetState: the ledger is constructed in
// one place and handed by reference to every tool, and the ceiling is a fact
// about how that ledger was BORN, not state the tools update. Sealing happens
// at wallet-tool registration, which initializeMcpServer runs right after the
// env seed — so "the limit the server started with" and "the env value" are
// the same number, and a cap the model sets later in the session is not
// mistaken for one.
const operatorCeilings = new WeakMap<BudgetState, number | null>();

/**
 * Record the current `budget.limit` as the operator ceiling for this ledger,
 * once. Later calls return the sealed value and do not re-read `limit`, so a
 * session `set` cannot become the ceiling by being sealed after the fact.
 */
export function sealOperatorCeiling(budget: BudgetState): number | null {
  if (!operatorCeilings.has(budget)) operatorCeilings.set(budget, budget.limit);
  return operatorCeilings.get(budget) ?? null;
}

/** The sealed operator ceiling, or null when the server started unlimited. */
export function getOperatorCeiling(budget: BudgetState): number | null {
  return operatorCeilings.get(budget) ?? null;
}

// ---------------------------------------------------------------------------
// Per-agent allocations — the ledger follows the agent_id, not the Map entry
// ---------------------------------------------------------------------------
//
// Two bugs shared a root: `delegate` REPLACED the Map entry and `revoke`
// DELETED it, while the reservation closure in reserveBudget() holds the entry
// object it was given. So a re-delegation two minutes into a $1 render carried
// `spent` into a new object, the actual was booked on the new one and the
// estimate released from the old — the agent was over-counted by the estimate
// for the rest of the process. And revoke + delegate (two calls, both the
// model's to make) started the id at zero, which is the refill 0.50.0 said it
// had closed.
//
// So the entry object is never replaced: re-delegation mutates its `limit`,
// and revoke moves the SAME object into a per-ledger tombstone map that the
// next delegate of that id restores. A reservation taken before either
// operation releases against the object that is live after it. Spend made
// while an id is revoked is credited to the tombstone as well as the global
// ledger (recordSpending) — a revoked id has no per-agent CAP to refuse
// against, but the money it spent must come back with the id, or revoke →
// settle → delegate is a refill one in-flight call at a time (round 4).
const revokedLedgers = new WeakMap<BudgetState, Map<string, AgentBudget>>();

/**
 * Allocate (or re-allocate) a per-agent cap. Returns the live entry and
 * whether it carried a prior ledger — from a live entry or a revoked one — so
 * the caller can say so. Never resets `spent`/`calls`.
 */
export function delegateAgent(
  budget: BudgetState,
  agentId: string,
  limit: number,
): { entry: AgentBudget; carried: boolean } {
  const live = budget.agents.get(agentId);
  if (live) {
    live.limit = limit;
    return { entry: live, carried: true };
  }
  const tombs = revokedLedgers.get(budget);
  const revoked = tombs?.get(agentId);
  if (revoked) {
    tombs!.delete(agentId);
    revoked.limit = limit;
    budget.agents.set(agentId, revoked);
    return { entry: revoked, carried: true };
  }
  const entry: AgentBudget = { limit, spent: 0, calls: 0 };
  budget.agents.set(agentId, entry);
  return { entry, carried: false };
}

/**
 * The ledgers revoke left behind, for action:"report": the tool description
 * promises "its spend is kept", and kept spend nobody can read is not kept.
 */
export function listRevokedAgents(budget: BudgetState): Array<[string, AgentBudget]> {
  return [...(revokedLedgers.get(budget)?.entries() ?? [])];
}

/**
 * Remove an agent's cap. Its ledger is kept (tombstoned) so a later delegate
 * of the same id carries the spend. Returns false when there was no entry.
 */
export function revokeAgent(budget: BudgetState, agentId: string): boolean {
  const live = budget.agents.get(agentId);
  if (!live) return false;
  budget.agents.delete(agentId);
  let tombs = revokedLedgers.get(budget);
  if (!tombs) {
    tombs = new Map();
    revokedLedgers.set(budget, tombs);
  }
  tombs.set(agentId, live);
  return true;
}

// ---------------------------------------------------------------------------
// Quote sanity — pay what you were told, or nothing
// ---------------------------------------------------------------------------
//
// Every manual-402 tool estimates the charge from a published rate table, then
// reads the REAL price off the gateway's 402 before signing. Until now the only
// check on that real price was the budget cap: a quote above the estimate was
// re-reserved and paid. That is right for a token-priced 4K render that the
// table undershoots by a cent, and wrong for what verify:prices found on
// 2026-09-08: the Solana gateway (a separate deployment that can lag Base)
// does not know azure/sora-2 and quotes it as "Seedance 2.0 Pro video
// generation (5s)" at $1.135 — 2.7x the published Sora rate, for a different
// model. The budget cap would have let that through on any wallet with $2.
//
// So: a quote more than QUOTE_TOLERANCE_RATIO above the estimate (and more than
// QUOTE_TOLERANCE_FLOOR_USD above it, so a $0.003 quote against a $0.001
// estimate is not a "3x") is refused before anything is signed. The estimators
// are verified against live 402s to within $0.001 (`npm run verify:prices`), so
// the honest cases live far inside 1.5x; a legitimate gateway reprice past it
// fails loud until the estimator is updated, which is the safe direction for
// money. Nothing here touches the ledger — a refused quote settles nothing.
export const QUOTE_TOLERANCE_RATIO = 1.5;
export const QUOTE_TOLERANCE_FLOOR_USD = 0.02;

export class QuoteMismatchError extends Error {
  readonly quotedUsd: number;
  readonly estimateUsd: number;
  constructor(message: string, quotedUsd: number, estimateUsd: number) {
    super(message);
    this.name = "QuoteMismatchError";
    this.quotedUsd = quotedUsd;
    this.estimateUsd = estimateUsd;
  }
}

/**
 * Throws QuoteMismatchError when the gateway's authoritative quote is far above
 * what the caller told the user to expect. `null` quotes are not judged here —
 * callers already fail closed on an unreadable amount. The message ends with
 * "no charge was made" so formatError() does not append funding advice.
 */
export function assertQuoteNearEstimate(
  quotedUsd: number | null | undefined,
  estimateUsd: number,
  opts: { what: string; quotedFor?: string; hint?: string },
): void {
  if (typeof quotedUsd !== "number" || !Number.isFinite(quotedUsd)) return;
  if (!(estimateUsd > 0)) return; // a $0 estimate means "free": nothing to compare
  const ratio = quotedUsd / estimateUsd;
  if (ratio <= QUOTE_TOLERANCE_RATIO || quotedUsd - estimateUsd <= QUOTE_TOLERANCE_FLOOR_USD) return;
  const labelled = opts.quotedFor ? ` — the gateway labels that quote "${opts.quotedFor}"` : "";
  throw new QuoteMismatchError(
    `The gateway quoted $${quotedUsd.toFixed(4)} for ${opts.what}, but this tool expected about $${estimateUsd.toFixed(4)} ` +
      `(${ratio.toFixed(1)}x the published rate)${labelled}. Refusing to sign it — no charge was made. ` +
      `A gap this large means the gateway repriced the model or substituted a different one.` +
      (opts.hint ? ` ${opts.hint}` : ""),
    quotedUsd,
    estimateUsd,
  );
}
