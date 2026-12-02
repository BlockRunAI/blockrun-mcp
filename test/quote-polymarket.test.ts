// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_quote on blockrun_polymarket. The one BlockRun charge in that tool
// is action:"fund"'s $0.01 gateway fee, reserved against the budget only once
// confirm:true is passed (a dry run reserves nothing). Like the parity suite,
// this drives the REAL registered handler — the fund path's RPC, bridge and
// state reads are mocked as in polymarket-fund-fee.test.ts — and reads what
// it reserved off the ledger at the spend dialog, which declines.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BudgetState } from "../src/types.js";

const VAULT = "0x5d3eaa66AE01F1a907c8e0970D1D021C6Ff8EB26";
const AGENT = "0xCC8c44AD3dc2A58D841c3EB26131E49b22665EF8";
const BRIDGE = "0x6a6827094a5809Df44b32adBEf26F233614F12c4";

// Nothing here may reach the network: the dialog declines before fund.ts
// builds its client, signs the deposit authorization or posts the fee.
let networkCalls = 0;
globalThis.fetch = (async () => { networkCalls++; throw new Error("UNEXPECTED_NETWORK_CALL"); }) as typeof fetch;
const confirmCalls: Array<{ usd: number; reserved: number }> = [];
let ledger: BudgetState | null = null;

mock.module("axios", { defaultExport: { post: async () => ({ data: { address: { evm: BRIDGE } } }) } });

// quote.ts pulls in every tool module, so a partial mock of a shared module
// would break their imports. Each mocked module therefore exports every name
// its source does — unused ones as tripwires — with the fund path's reads
// overridden. The real @blockrun/llm is loaded: the handler is declined at
// the spend dialog, before fund.ts builds its client or signs anything.
function exportedNames(specifier: string): string[] {
  const src = readFileSync(new URL(specifier.replace(/\.js$/, ".ts"), import.meta.url), "utf8");
  const names = new Set<string>();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const n of m[1].split(",")) if (n.trim()) names.add(n.trim().split(/\s+as\s+/).pop()!);
  }
  return [...names];
}
function stubModule(specifier: string, overrides: Record<string, unknown>): void {
  const tripwires = Object.fromEntries(
    exportedNames(specifier).map((n) => [n, () => { throw new Error(`${specifier}#${n} called in the polymarket quote suite`); }]),
  );
  mock.module(specifier, { namedExports: { ...tripwires, ...overrides } });
}
stubModule("../src/utils/wallet.js", {
  getApiBase: () => "https://blockrun.ai/api",
  resolveGatewayUrl: (u: string) => u,
  getOrCreateWalletKey: () => "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  getChainBalance: async () => 100,
  getChain: () => "base",
  baseOnlyMessage: () => null,
  existingWalletAddress: async () => AGENT,
  isPaymentChain: (v: unknown) => v === "base" || v === "solana" || v === "arc",
  ARC_API_URL: "https://arc.blockrun.ai/api",
});
stubModule("../src/utils/polymarket/client.js", { getPolymarketAccount: () => ({ address: AGENT }) });
stubModule("../src/utils/polymarket/positions.js", { getFundsAddress: () => VAULT });
stubModule("../src/utils/polymarket/setup.js", { getPublicClient: () => ({ getCode: async () => "0x60006000" }) });
stubModule("../src/utils/polymarket/creds.js", { loadState: () => ({}), saveState: () => ({}) });
mock.module("../src/utils/confirm-spend.js", {
  namedExports: {
    confirmSpend: async (_s: unknown, opts: { usd: number }) => {
      confirmCalls.push({ usd: opts.usd, reserved: ledger?.spent ?? NaN });
      return { ok: false, reason: "declined" };
    },
    resetSpendApproval: () => {},
  },
});

const { objectFromShape, safeParseAsync } = await import("@modelcontextprotocol/sdk/server/zod-compat.js");
const { captureToolSchemas, registeredInputShape } = await import("../src/utils/tool-schemas.js");
const { quoteToleranceCeiling } = await import("../src/utils/budget.js");
const { FUND_FEE_USD } = await import("../src/utils/polymarket/fund.js");
const { registerPolymarketTool } = await import("../src/tools/polymarket.js");
const { registerQuoteTool } = await import("../src/tools/quote.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<any>;
const handlers = new Map<string, Handler>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const server = { registerTool: (n: string, _c: unknown, h: Handler) => { handlers.set(n, h); }, server: { getClientCapabilities: () => ({}) } } as any;
captureToolSchemas(server);
const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
ledger = budget;
registerPolymarketTool(server, budget);
registerQuoteTool(server, budget, { balance: async () => 50 });

async function callPolymarket(args: Record<string, unknown>) {
  const parsed = await safeParseAsync(objectFromShape(registeredInputShape(server, "blockrun_polymarket") as never), args);
  assert.ok(parsed.success);
  return handlers.get("blockrun_polymarket")!(parsed.data as Record<string, unknown>, {});
}
const quote = (args: Record<string, unknown>) =>
  handlers.get("blockrun_quote")!({ tool: "polymarket", args }, {}) as Promise<{ content: Array<{ text: string }>; structuredContent: Record<string, unknown> }>;

test("fund with confirm:true quotes exactly the fee the handler reserves", async () => {
  confirmCalls.length = 0;
  const args = { action: "fund", amount_usd: 5, confirm: true };
  const q = await quote(args);
  assert.equal(confirmCalls.length, 0, "the quote never asks");
  assert.equal(budget.spent, 0, "the quote never reserves");

  const res = await callPolymarket(args);
  assert.equal(confirmCalls.length, 1, JSON.stringify(res));
  const reserved = confirmCalls[0].reserved;
  assert.equal(reserved, FUND_FEE_USD);
  assert.equal(q.structuredContent.estimate_usd, reserved);
  // The fee is SDK-signed with the reservation's ceiling (fund.ts), from Base.
  assert.equal(q.structuredContent.max_usd, quoteToleranceCeiling(FUND_FEE_USD));
  assert.equal(q.structuredContent.paid_from, "base wallet");
  assert.match(String(q.structuredContent.billing_note), /your own Base USDC/);
  assert.equal(networkCalls, 0);
  assert.equal(budget.spent, 0, "the declined handler released its reservation");
});

test("a dry-run fund and every trading action are free", async () => {
  confirmCalls.length = 0;
  const dry = await quote({ action: "fund", amount_usd: 5 });
  assert.equal(dry.structuredContent.free, true);
  // The handler agrees: a dry run reaches no gate.
  await callPolymarket({ action: "fund", amount_usd: 5 });
  assert.equal(confirmCalls.length, 0);
  assert.equal(budget.spent, 0);

  const buy = await quote({ action: "buy", token_id: "1", amount_usd: 10, confirm: true });
  assert.equal(buy.structuredContent.free, true);
  assert.match(String(buy.structuredContent.free_reason), /pUSD/);
  assert.match(String(buy.structuredContent.free_reason), /taker fees/);
  for (const action of ["setup", "positions", "orders", "redeem", "withdraw", "cancel"]) {
    const q = await quote({ action });
    assert.equal(q.structuredContent.free, true, action);
    assert.equal(q.structuredContent.estimate_usd, 0, action);
  }
});

test("fund's amount refusals: the quote refuses exactly what the handler refuses, dry run or not", async () => {
  const prev = process.env.POLYMARKET_MAX_FUND_USD;
  process.env.POLYMARKET_MAX_FUND_USD = "50";
  try {
    for (const args of [
      { action: "fund", confirm: true },
      { action: "fund", amount_usd: 1, confirm: true },
      { action: "fund", amount_usd: 1 },
      { action: "fund", amount_usd: 75, confirm: true },
      { action: "fund", amount_usd: 2.0000001, confirm: true },
    ]) {
      confirmCalls.length = 0;
      const q = await quote(args);
      assert.equal(q.structuredContent.would_run, false, `${JSON.stringify(args)}: ${q.content[0].text}`);
      const res = await callPolymarket(args);
      assert.equal(res.isError, true, JSON.stringify(args));
      assert.equal(confirmCalls.length, 0, `${JSON.stringify(args)}: refused before any gate`);
      assert.equal(res.content[0].text, `Error: ${q.structuredContent.refused_reason}`, JSON.stringify(args));
    }
    // Inside the cap it is priced again.
    const ok = await quote({ action: "fund", amount_usd: 20, confirm: true });
    assert.equal(ok.structuredContent.estimate_usd, FUND_FEE_USD);
  } finally {
    if (prev === undefined) delete process.env.POLYMARKET_MAX_FUND_USD;
    else process.env.POLYMARKET_MAX_FUND_USD = prev;
  }
  assert.equal(networkCalls, 0);
});
