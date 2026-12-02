// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// The `maxCostPerCall` every SDK client is built with (utils/budget.ts,
// maxCostPerCallFor): min(tolerance ceiling, estimate + free budget headroom),
// with the headroom HELD while the call is in flight. Pure ledger arithmetic,
// no network. test/sdk-max-cost.test.ts proves the SDK enforces it end to end.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";
import {
  MIN_MAX_COST_PER_CALL_USD,
  QuoteMismatchError,
  assertQuoteNearEstimate,
  delegateAgent,
  maxCostPerCallUnbudgeted,
  quoteToleranceCeiling,
  recordActualSpend,
  reserveBudget,
} from "../src/utils/budget.js";

const ledger = (limit: number | null = null): BudgetState => ({ limit, spent: 0, calls: 0, agents: new Map() });

test("the tolerance ceiling is exactly the largest quote assertQuoteNearEstimate lets a manual-402 tool sign", () => {
  // Sub-cent (the $0.02 floor governs), the crossover, and dollars (1.5x governs).
  for (const estimate of [0.001, 0.004, 0.0095, 0.04, 0.0825, 0.2645, 1.2, 7.5]) {
    const ceiling = quoteToleranceCeiling(estimate);
    assert.doesNotThrow(() => assertQuoteNearEstimate(ceiling, estimate, { what: "x" }), `ceiling ${ceiling} for ${estimate}`);
    assert.throws(() => assertQuoteNearEstimate(ceiling + 0.000002, estimate, { what: "x" }), QuoteMismatchError, `just past ${ceiling} for ${estimate}`);
  }
});

test("no budget: the ceiling is the tolerance — a 10x quote is still refused", () => {
  const b = ledger();
  const gate = reserveBudget(b, undefined, 0.2645);
  assert.equal(gate.maxCostPerCall(), 0.39675);
  assert.ok(0.2645 * 10 > gate.maxCostPerCall());
  // Sub-cent: the $0.02 floor, so an honest $0.003 rpc quote against $0.004 is nowhere near it.
  assert.equal(reserveBudget(b, undefined, 0.004).maxCostPerCall(), 0.024);
  assert.equal(maxCostPerCallUnbudgeted(0.01), 0.03, "the Polymarket fund fee with no ledger wired");
});

test("a budget lowers the ceiling to the estimate plus what is left — never below the estimate", () => {
  const b = ledger(0.3);
  const gate = reserveBudget(b, undefined, 0.2645);
  assert.equal(gate.allowed, true);
  assert.equal(gate.maxCostPerCall(), 0.3, "only $0.0355 left above the estimate");
  const exact = ledger(0.2645);
  assert.equal(reserveBudget(exact, undefined, 0.2645).maxCostPerCall(), 0.2645, "nothing left: the estimate itself");
});

test("the agent's delegated cap bounds it too, whichever is tighter", () => {
  const b = ledger(10);
  delegateAgent(b, "a1", 0.27);
  assert.equal(reserveBudget(b, "a1", 0.2645).maxCostPerCall(), 0.27);
  delegateAgent(b, "a2", 5);
  assert.equal(reserveBudget(b, "a2", 0.2645).maxCostPerCall(), 0.39675, "a roomy agent cap leaves the tolerance in charge");
});

test("the headroom is HELD: two concurrent calls cannot both be allowed the same free budget", () => {
  const b = ledger(1.0);
  const a = reserveBudget(b, undefined, 0.4);
  const c = reserveBudget(b, undefined, 0.4);
  assert.equal(a.allowed && c.allowed, true, "both estimates fit (0.8 of 1.0)");
  assert.equal(a.maxCostPerCall(), 0.6, "the first takes the $0.20 left as headroom");
  assert.equal(c.maxCostPerCall(), 0.4, "...so the second may sign only its estimate");
  // Worst case, both sign their ceilings: exactly the limit, never past it.
  assert.ok(a.maxCostPerCall() + c.maxCostPerCall() <= 1.0 + 1e-9);
  // A third call sees the hold like an in-flight estimate.
  assert.equal(reserveBudget(b, undefined, 0.1).allowed, false);
  a.release();
  assert.equal(reserveBudget(b, undefined, 0.1).allowed, true, "release gives the hold back with the estimate");
});

test("the hold never touches the ledger the report shows: spent is exact after book + release", () => {
  const b = ledger(5);
  const gate = reserveBudget(b, undefined, 0.0535);
  gate.maxCostPerCall();
  recordActualSpend(b, 0.053501, 0.0535);
  gate.release();
  assert.equal(b.spent, 0.053501, "no float residue from the hold");
  assert.equal(reserveBudget(b, undefined, 1).maxCostPerCall(), 1.5, "and nothing of the hold is left behind");
});

test("idempotent, and safe at the edges: free, denied, released", () => {
  const b = ledger();
  const gate = reserveBudget(b, undefined, 0.05);
  assert.equal(gate.maxCostPerCall(), gate.maxCostPerCall());
  assert.equal(reserveBudget(b, undefined, 0).maxCostPerCall(), MIN_MAX_COST_PER_CALL_USD, "a $0 estimate may not pay anything");
  const denied = reserveBudget(ledger(0.01), undefined, 0.05);
  assert.equal(denied.allowed, false);
  assert.equal(denied.maxCostPerCall(), MIN_MAX_COST_PER_CALL_USD);
  const late = reserveBudget(ledger(), undefined, 0.05);
  late.release();
  assert.equal(late.maxCostPerCall(), MIN_MAX_COST_PER_CALL_USD, "a released reservation backs no payment");
});

test("whole USDC micro-units: the SDK's own rounding cannot add one", () => {
  const b = ledger();
  // 0.0010395 x 1.5 = 0.00155925 is below +$0.02, so the floor governs: 0.0210395 → 0.021039.
  const v = reserveBudget(b, undefined, 0.0010395).maxCostPerCall();
  assert.equal(v, 0.021039);
  assert.equal(Math.round(v * 1e6), 21039);
});

// The guard that keeps it closed: a new SDK client built anywhere in src/
// without a signing ceiling would be a signer with no limit again. Every
// construction must name maxCostPerCall, or go through evmClientOptions,
// whose first parameter is it (and is not optional).
test("every @blockrun/llm client constructed in src/ carries maxCostPerCall", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const root = new URL("../src/", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(root);
  const CLIENTS = /new (LLMClient|SolanaLLMClient|ImageClient|AnthropicClient|PriceClient|BlockrunClient|MusicClient|VideoClient|SpeechClient|SearchClient|RpcClient|PhoneClient|PortraitClient|SurfClient|VoiceClient|OpenAI)\(([^;]*)/g;
  let found = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(CLIENTS)) {
      found++;
      assert.match(m[2], /maxCostPerCall|evmClientOptions\(/, `${path.relative(root, f)}: new ${m[1]}(${m[2].slice(0, 80)}…) has no signing ceiling`);
    }
  }
  assert.ok(found >= 8, `the scan found ${found} constructions — it is not looking where the clients are`);
  const wallet = fs.readFileSync(path.join(root, "utils/wallet.ts"), "utf8");
  assert.match(wallet, /function evmClientOptions\(maxCostPerCall: number,/, "evmClientOptions takes the ceiling first, and requires it");
});

// The account rail signs nothing — no x402, and the SDK ignores the option —
// so asking for the ceiling there must not HOLD budget headroom that
// concurrent calls could otherwise reserve.
test("account rail: signingCeiling never asks the reservation, so no headroom is held", async () => {
  const auth = await import("../src/utils/auth.js");
  const { signingCeiling } = await import("../src/utils/signing-ceiling.js");
  const saved = process.env.BLOCKRUN_API_KEY;
  process.env.BLOCKRUN_API_KEY = "brk_live_H4OzmQQDX09FElTg06Gv3Wh7i6C5jIozzVH0QBW5";
  auth.resetAuthCache();
  try {
    const b = ledger(1.0);
    const a = reserveBudget(b, undefined, 0.4);
    let asked = 0;
    assert.equal(signingCeiling({ maxCostPerCall: () => { asked++; return a.maxCostPerCall(); } }), MIN_MAX_COST_PER_CALL_USD);
    assert.equal(asked, 0, "the account rail must not take the hold");
    assert.equal(reserveBudget(b, undefined, 0.6).allowed, true, "the $0.60 left is still all reservable");
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "BLOCKRUN_API_KEY");
    else process.env.BLOCKRUN_API_KEY = saved;
    auth.resetAuthCache();
  }
  // And on a wallet rail it is the reservation's own ceiling, hold included.
  const b = ledger(1.0);
  const a = reserveBudget(b, undefined, 0.4);
  assert.equal(signingCeiling(a), 0.6);
  assert.equal(reserveBudget(b, undefined, 0.6).allowed, false, "the wallet rail holds the headroom");
});
