// Run with: npm test  (tsx --test)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amountToUsd,
  budgetFromEnv,
  checkBudget,
  parseBudgetLimitEnv,
  recordActualSpend,
  recordSpending,
  reReserveIfHigher,
  reserveBudget,
} from "../src/utils/budget.js";
import type { BudgetState } from "../src/types.js";

function newBudget(limit: number | null = null): BudgetState {
  return { limit, spent: 0, calls: 0, agents: new Map() };
}

test("amountToUsd converts atomic USDC (6 decimals) to USD", () => {
  assert.equal(amountToUsd("1000000"), 1); // 1 USDC
  assert.equal(amountToUsd("500000"), 0.5);
  // Strings only: x402 sends strings, and a number is refused (see the strict-reader test).
  assert.equal(amountToUsd(250000), null);
  assert.equal(amountToUsd("1575"), 0.001575);
});

test("amountToUsd returns null for missing/garbled/non-positive amounts", () => {
  assert.equal(amountToUsd(undefined), null);
  assert.equal(amountToUsd(null), null);
  assert.equal(amountToUsd(""), null);
  assert.equal(amountToUsd("abc"), null);
  assert.equal(amountToUsd("0"), null);
  assert.equal(amountToUsd("-1000"), null);
});

test("recordActualSpend books the real settled cost when known", () => {
  const b = newBudget();
  recordActualSpend(b, 0.5, 0.001, undefined);
  assert.equal(b.spent, 0.5, "records actual, not the $0.001 estimate");
  assert.equal(b.calls, 1);
});

test("recordActualSpend falls back to the estimate when actual is unavailable (null/undefined/NaN/negative)", () => {
  const b = newBudget();
  recordActualSpend(b, null, 0.02, undefined);
  recordActualSpend(b, undefined, 0.02, undefined);
  recordActualSpend(b, -5, 0.02, undefined);
  recordActualSpend(b, NaN, 0.02, undefined);
  assert.equal(Math.round(b.spent * 1000) / 1000, 0.08, "4 × $0.02 estimate");
  assert.equal(b.calls, 4);
});

// ONE contract for a settled zero, shared with api-key-call.ts and raw-call.ts:
// `x-blockrun-cost-usd: 0.000000` is the gateway saying "this resolved to
// nothing", and parseCostHeader preserves it as 0 precisely so it can be booked
// as 0. Until audit round 3 (D33/D40) this function treated 0 like null and
// booked the ESTIMATE for it — a free-priced account call was recorded at the
// reserve, so per-agent caps filled with spend the dashboard showed as $0. Null
// (header absent, or a wallet call with no counter delta) still means "unknown,
// use the estimate"; only an explicit finite zero is the truth.
test("recordActualSpend books an explicit settled ZERO as zero, not as the estimate", () => {
  const b = newBudget();
  recordActualSpend(b, 0, 0.02, undefined);
  assert.equal(b.spent, 0, "a settled $0 is $0");
  assert.equal(b.calls, 1, "…but it was still a call");
  recordActualSpend(b, null, 0.02, undefined);
  assert.equal(Math.round(b.spent * 1000) / 1000, 0.02, "null still books the estimate");
});

test("budget cap holds once ACTUAL frontier cost is booked (the core fix)", () => {
  // A $1 cap. Each frontier call settles $0.50 on-chain.
  const b = newBudget(1);
  // gate reserves a small amount; the call is allowed
  assert.equal(checkBudget(b, undefined, 0.02).allowed, true);
  recordActualSpend(b, 0.5, 0.02, undefined); // real settled cost booked
  assert.equal(b.spent, 0.5);

  assert.equal(checkBudget(b, undefined, 0.02).allowed, true);
  recordActualSpend(b, 0.5, 0.02, undefined);
  assert.equal(b.spent, 1);

  // Third $0.50 call: spent ($1) + reserve would exceed the $1 cap → blocked.
  const third = checkBudget(b, undefined, 0.02);
  assert.equal(third.allowed, false, "cap is enforced after real spend is booked");
});

test("OLD flat-estimate behavior would have blown past the cap (regression guard)", () => {
  // Demonstrates why the fix matters: booking a flat $0.001 for $0.50 calls
  // lets 1000+ calls through a $1 cap.
  const b = newBudget(1);
  for (let i = 0; i < 50; i++) {
    assert.equal(checkBudget(b, undefined, 0.001).allowed, true);
    recordSpending(b, 0.001, undefined); // the old, buggy flat estimate
  }
  // 50 calls that really cost $0.50 each = $25 settled on-chain, but the ledger
  // shows only $0.05 — the cap is meaningless. recordActualSpend prevents this.
  assert.equal(Math.round(b.spent * 1000) / 1000, 0.05);
});

test("reserveBudget gates concurrent in-flight calls against the cap (TOCTOU fix)", () => {
  const b = newBudget(1); // $1 cap
  // Two concurrent $0.5 reservations both succeed and consume the cap...
  assert.equal(reserveBudget(b, undefined, 0.5).allowed, true);
  assert.equal(reserveBudget(b, undefined, 0.5).allowed, true);
  // ...so a third $0.5 call is blocked while the first two are still in flight,
  // even though nothing has been *recorded* yet. (checkBudget alone would let
  // all three pass because each reads the same pre-spend total.)
  assert.equal(reserveBudget(b, undefined, 0.5).allowed, false);
});

test("reserveBudget.release frees the reservation and is idempotent", () => {
  const b = newBudget(1);
  const a = reserveBudget(b, undefined, 0.8);
  assert.equal(a.allowed, true);
  assert.equal(reserveBudget(b, undefined, 0.8).allowed, false); // 0.8 + 0.8 > 1
  a.release();
  a.release(); // idempotent — must not double-credit
  assert.equal(b.spent, 0);
  assert.equal(reserveBudget(b, undefined, 0.8).allowed, true); // capacity freed
});

test("reserve + recordActualSpend + release nets the actual settled cost", () => {
  const b = newBudget(10);
  const g = reserveBudget(b, undefined, 0.02); // reserve the estimate
  assert.equal(g.allowed, true);
  recordActualSpend(b, 0.5, 0.02, undefined);  // book the real on-chain cost
  g.release();                                  // free the estimate
  assert.equal(b.spent, 0.5);
  assert.equal(b.calls, 1);
});

test("a blocked reserveBudget makes no reservation (release is a safe no-op)", () => {
  const b = newBudget(0.01);
  const g = reserveBudget(b, undefined, 0.5);
  assert.equal(g.allowed, false);
  assert.equal(b.spent, 0);
  g.release();
  assert.equal(b.spent, 0);
});

test("reserveBudget enforces per-agent caps across concurrent calls", () => {
  const b = newBudget(null);
  b.agents.set("a1", { limit: 1, spent: 0, calls: 0 });
  assert.equal(reserveBudget(b, "a1", 0.6).allowed, true);
  assert.equal(reserveBudget(b, "a1", 0.6).allowed, false); // 0.6 + 0.6 > 1 for agent
});

test("reReserveIfHigher swaps to the higher actual and holds only that amount", () => {
  // A quote (0.09) higher than the estimate reserved (0.05): release the
  // estimate, re-reserve the true amount, so the gate holds 0.09 for the cap.
  const b = newBudget(10);
  const g0 = reserveBudget(b, undefined, 0.05);
  const g1 = reReserveIfHigher(b, g0, undefined, 0.05, 0.09);
  assert.equal(g1.allowed, true);
  assert.equal(Math.round(b.spent * 100) / 100, 0.09);
});

test("reReserveIfHigher keeps the original reservation when actual is <= estimate or unknown", () => {
  const b = newBudget(10);
  const g0 = reserveBudget(b, undefined, 0.05);
  assert.equal(reReserveIfHigher(b, g0, undefined, 0.05, 0.04), g0, "lower actual → same gate");
  assert.equal(reReserveIfHigher(b, g0, undefined, 0.05, null), g0, "unknown actual → same gate");
  assert.equal(reReserveIfHigher(b, g0, undefined, 0.05, 0.05), g0, "equal actual → same gate");
  assert.equal(b.spent, 0.05, "still holding just the one estimate");
});

test("reReserveIfHigher denies (allowed:false) when the higher actual would blow the cap, leaving no reservation", () => {
  const b = newBudget(0.10);
  b.spent = 0.05; // prior spend on the ledger
  const g0 = reserveBudget(b, undefined, 0.04); // 0.05 + 0.04 = 0.09 ≤ 0.10 → allowed
  assert.equal(g0.allowed, true);
  const g1 = reReserveIfHigher(b, g0, undefined, 0.04, 0.09); // 0.05 + 0.09 = 0.14 > 0.10
  assert.equal(g1.allowed, false);
  assert.equal(Math.round(b.spent * 100) / 100, 0.05, "estimate released, higher reserve denied → back to prior spend");
});

test("parseBudgetLimitEnv parses a default cap, ignores junk", () => {
  assert.equal(parseBudgetLimitEnv("5"), 5);
  assert.equal(parseBudgetLimitEnv("5.00"), 5);
  assert.equal(parseBudgetLimitEnv("$2.50"), 2.5);
  assert.equal(parseBudgetLimitEnv("  10 "), 10);
  assert.equal(parseBudgetLimitEnv(undefined), null);
  assert.equal(parseBudgetLimitEnv(""), null);
  assert.equal(parseBudgetLimitEnv("abc"), null);
  assert.equal(parseBudgetLimitEnv("0"), null);
  assert.equal(parseBudgetLimitEnv("-3"), null);
});

// A NaN estimate must never poison the ledger. `Math.max(0, x)` is NOT enough:
// for NaN / a function / a string it yields NaN, `cost > 0` is false so the gate
// ALLOWS, and `budget.spent += NaN` sticks — every later `spent + cost > limit`
// is false, so the cap is dead for the life of the process. That reached
// production via a prototype-chain hit on modal's GPU table returning
// Object.prototype.toString. A bad estimate is an estimator bug: fail CLOSED.
test("a non-finite estimate cannot disable the budget cap", () => {
  for (const poison of [NaN, Infinity, -Infinity, "0.5", null, undefined, {}, [], () => 1, Object.prototype.toString] as any[]) {
    const b: BudgetState = { limit: 1.0, spent: 0, calls: 0, agents: new Map() };
    const gate = reserveBudget(b, undefined, poison);
    assert.ok(Number.isFinite(b.spent), `reserveBudget(${String(poison)}) left spent = ${b.spent}`);
    gate.release();
    assert.ok(Number.isFinite(b.spent), `release() after ${String(poison)} left spent = ${b.spent}`);
    recordSpending(b, poison, undefined);
    assert.ok(Number.isFinite(b.spent), `recordSpending(${String(poison)}) left spent = ${b.spent}`);
    // the cap must still work afterwards
    assert.equal(checkBudget(b, undefined, 500).allowed, false, `cap died after ${String(poison)}`);
  }
});

// Coercing a non-finite estimate to 0 kept the ledger finite but let the call
// through the gate as FREE — fail-open for exactly the call nobody could price.
test("a non-finite estimate is refused at the gate, with nothing reserved", () => {
  for (const poison of [NaN, Infinity, -Infinity, "0.5", null, {}, () => 1] as any[]) {
    const b: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
    const check = checkBudget(b, undefined, poison);
    assert.equal(check.allowed, false, `checkBudget(${String(poison)}) allowed an unpriceable call`);
    assert.match(check.reason ?? "", /not a number.*No charge was made/);
    const gate = reserveBudget(b, undefined, poison);
    assert.equal(gate.allowed, false, `reserveBudget(${String(poison)}) allowed it`);
    assert.equal(b.spent, 0);
  }
  // A finite zero is a real free call and still runs.
  assert.equal(checkBudget({ limit: 1, spent: 1, calls: 0, agents: new Map() }, undefined, 0).allowed, true);
});

// An unreadable BLOCKRUN_BUDGET_LIMIT used to seed limit:null — unlimited.
test("an invalid operator limit refuses every paid call and still lets a free one through", () => {
  const b: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map(), invalidLimitEnv: "5,00" };
  for (const usd of [0.000001, 0.01, 5]) {
    const check = checkBudget(b, undefined, usd);
    assert.equal(check.allowed, false, `a $${usd} call ran under an unreadable cap`);
    assert.match(check.reason ?? "", /BLOCKRUN_BUDGET_LIMIT="5,00" is not a valid USD amount/);
    assert.match(check.reason ?? "", /No charge was made/);
    assert.equal(reserveBudget(b, "agent-1", usd).allowed, false);
  }
  assert.equal(checkBudget(b, undefined, 0).allowed, true, "free calls run");
  // Even a session limit set afterwards does not lift it: only a restart does.
  b.limit = 100;
  assert.equal(checkBudget(b, undefined, 0.01).allowed, false);
});

// The values an operator is most likely to write meaning "no cap" are exactly
// the ones that now stop paid calls; only unset or blank means unlimited.
test("BLOCKRUN_BUDGET_LIMIT=unlimited or 0 blocks paid calls; unset or blank is unlimited", () => {
  for (const raw of ["unlimited", "0", "none", "-1"]) {
    const b = budgetFromEnv(raw);
    assert.equal(b.limit, null);
    assert.equal(b.invalidLimitEnv, raw);
    const check = checkBudget(b, undefined, 0.01);
    assert.equal(check.allowed, false, raw);
    assert.match(check.reason ?? "", /unset it to run without a cap/);
  }
  for (const raw of [undefined, "", "   "]) {
    const b = budgetFromEnv(raw);
    assert.equal(b.invalidLimitEnv, undefined);
    assert.equal(checkBudget(b, undefined, 1000).allowed, true, String(raw));
  }
  assert.equal(budgetFromEnv("$2.50").limit, 2.5);
});

test("an x402 amount is read STRICTLY: digits only, the way the signer must see it", async () => {
  const { parseAtomicUsdc, readableQuoteUsd, quoteCeilingAtomic, quoteToleranceCeiling } = await import("../src/utils/budget.js");
  assert.equal(parseAtomicUsdc("5000000"), 5000000n);
  assert.equal(parseAtomicUsdc("0"), 0n);
  // BigInt() accepts every one of these, and Number() agrees with it on none
  // or only some — the gap a ["5000000"] quote walked through.
  for (const bad of [["5000000"], "5e6", "0x4c4b40", " 5000000", "5000000.0", "+5", "-5", 5000000, 54500, 0, 5.5, -1, NaN, null, undefined, {}, true]) {
    assert.equal(parseAtomicUsdc(bad), null, JSON.stringify(bad));
    assert.equal(amountToUsd(bad), null, JSON.stringify(bad));
    assert.throws(() => readableQuoteUsd(bad, "x"), /unreadable amount[\s\S]*no charge was made/, JSON.stringify(bad));
  }
  assert.equal(readableQuoteUsd("54500", "x"), 0.0545);
  // "0" is readable — and refused as what it is, not as "unreadable".
  assert.throws(() => readableQuoteUsd("0", "speech"), (err: Error) => {
    assert.match(err.message, /a \$0 quote for a paid call/);
    assert.match(err.message, /no charge was made/);
    assert.doesNotMatch(err.message, /unreadable/);
    return true;
  });
  assert.throws(() => readableQuoteUsd("000", "speech"), /a \$0 quote for a paid call/);
  // The signer's ceiling is the tolerance in micro-units, rounded up so it
  // never refuses a quote assertQuoteNearEstimate accepted.
  for (const est of [0.0545, 0.1595, 0.012, 2.27296, 0.401]) {
    const ceil = quoteCeilingAtomic(est);
    assert.ok(Number(ceil) / 1e6 >= quoteToleranceCeiling(est) - 1e-9, `${est}`);
    assert.ok(Number(ceil) / 1e6 - quoteToleranceCeiling(est) < 1e-6 + 1e-12, `${est}`);
  }
});
