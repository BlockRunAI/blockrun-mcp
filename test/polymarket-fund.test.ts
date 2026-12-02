// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// action:"fund" — dry-run, validation, balance guard, and the confirm path
// (createPaymentPayload + gateway POST mocked; no network, no real signing).
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const VAULT = "0x5d3eaa66AE01F1a907c8e0970D1D021C6Ff8EB26";
const AGENT = "0xCC8c44AD3dc2A58D841c3EB26131E49b22665EF8";
const BRIDGE = "0x6a6827094a5809Df44b32adBEf26F233614F12c4";
let baseBalance = 20; // USDC on Base
let vaultCode = "0x60006000"; // deployed by default
let postCalls: unknown[] = [];

mock.module("axios", {
  defaultExport: {
    post: async () => ({ data: { address: { evm: BRIDGE } } }),
  },
});
mock.module("@blockrun/llm", {
  namedExports: {
    createPaymentPayload: async () => "BASE64_DEPOSIT_PAYLOAD",
    BlockrunClient: class {
      async post(path: string, body: unknown) {
        postCalls.push({ path, body });
        return { success: true, deposit: { txHash: "0xDEPOSITTX", amountUsd: 5 }, fee: { txHash: "0xFEETX" } };
      }
    },
  },
});
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => (u.startsWith("http") ? u : `https://blockrun.ai/api${u.startsWith("/api/") ? u.slice(4) : u}`),

    getOrCreateWalletKey: () => "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    getChainBalance: async () => baseBalance,
  },
});
mock.module("../src/utils/polymarket/client.js", {
  namedExports: { getPolymarketAccount: () => ({ address: AGENT }) },
});
mock.module("../src/utils/polymarket/positions.js", {
  namedExports: { getFundsAddress: () => VAULT },
});
mock.module("../src/utils/polymarket/setup.js", {
  namedExports: { getPublicClient: () => ({ getCode: async () => vaultCode }) },
});
// fund consults the pendingFund guard (test/polymarket-fund-unknown.test.ts);
// keep it off the real ~/.blockrun/.polymarket.json.
let stateFile: Record<string, unknown> = {};
mock.module("../src/utils/polymarket/creds.js", {
  namedExports: {
    loadState: () => ({ ...stateFile }),
    saveState: (patch: Record<string, unknown>) => { stateFile = { ...stateFile, ...patch }; return stateFile; },
  },
});

const { fundVault } = await import("../src/utils/polymarket/fund.js");

test("missing amount_usd is rejected", async () => {
  const res = await fundVault({});
  assert.equal(res.isError, true);
  assert.match(res.text, /amount_usd/);
});

test("below the $2 bridge minimum is rejected before signing", async () => {
  const res = await fundVault({ amount_usd: 0.1, confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /Minimum funding is \$2/);
  assert.equal(postCalls.length, 0, "must not sign/POST a below-min deposit");
});

test("funding an UNDEPLOYED vault is blocked (deploy first)", async () => {
  vaultCode = "0x"; // not deployed
  postCalls = [];
  try {
    const res = await fundVault({ amount_usd: 5, confirm: true });
    assert.equal(res.isError, true);
    assert.match(res.text, /not deployed yet/);
    assert.match(res.text, /action:"setup" confirm:true/);
    assert.equal(postCalls.length, 0, "must not strand USDC at the bridge");
  } finally {
    vaultCode = "0x60006000";
  }
});

test("insufficient Base USDC is rejected with the shortfall", async () => {
  baseBalance = 2;
  const res = await fundVault({ amount_usd: 5 });
  assert.equal(res.isError, true);
  assert.match(res.text, /need \$5\.01/);
  assert.equal(postCalls.length, 0);
});

test("dry-run previews the gasless flow and submits nothing", async () => {
  baseBalance = 20;
  postCalls = [];
  const res = await fundVault({ amount_usd: 5 });
  assert.equal(res.isError, undefined, res.text);
  assert.match(res.text, /DRY RUN/);
  assert.match(res.text, new RegExp(BRIDGE));
  assert.match(res.text, new RegExp(VAULT));
  assert.match(res.text, /fee: \$0\.01/);
  assert.equal(postCalls.length, 0, "dry run must not POST");
});

test("confirm:true signs the deposit auth and calls the gateway with the right body", async () => {
  baseBalance = 20;
  postCalls = [];
  const res = await fundVault({ amount_usd: 5, confirm: true });
  assert.equal(res.isError, undefined, res.text);
  // The gateway confirms the deposit + fee, but the bridge credits pUSD on
  // Polygon asynchronously — so we report SUBMITTED with the credit PENDING,
  // never "Funded" (issue #226).
  assert.match(res.text, /Deposit of \$5\.00 USDC submitted/);
  assert.match(res.text, /PENDING/);
  assert.match(res.text, /0xDEPOSITTX/);
  assert.equal(postCalls.length, 1);
  const call = postCalls[0] as { path: string; body: Record<string, unknown> };
  assert.equal(call.path, "/v1/polymarket/fund");
  assert.equal(call.body.recipient, BRIDGE);
  assert.equal(call.body.depositWallet, VAULT);
  assert.equal(call.body.amountMicro, "5000000"); // $5 * 1e6
  assert.equal(call.body.depositAuthorization, "BASE64_DEPOSIT_PAYLOAD");
});

// Audit r5: fund signed Math.floor(usd * 1e6). 2.01 * 1e6 is
// 2009999.9999999998, so "$2.01" signed $2.009999 while the text said $2.01.
for (const [usd, micro] of [[2.01, "2010000"], [8.2, "8200000"], [19.99, "19990000"]] as const) {
  test(`$${usd} signs exactly ${micro} micro-USDC`, async () => {
    baseBalance = 50;
    postCalls = [];
    const res = await fundVault({ amount_usd: usd, confirm: true });
    assert.equal(res.isError, undefined, res.text);
    assert.equal((postCalls[0] as { body: Record<string, unknown> }).body.amountMicro, micro);
  });
}

test("an amount with more than 6 decimals is refused before anything is signed", async () => {
  baseBalance = 50;
  postCalls = [];
  const res = await fundVault({ amount_usd: 2.0000001, confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /at most 6 decimal places/);
  assert.equal(postCalls.length, 0);
});

// --- Optional per-call cap (audit cluster F) ---
//
// fund signs an EIP-3009 authorization for the FULL amount outside the x402
// budget ledger and outside POLYMARKET_MAX_BET_USD (orders only). It is a
// self-to-self move (own Base USDC → own vault), so the default stays uncapped;
// POLYMARKET_MAX_FUND_USD lets an operator bound a single call, read per call
// like the other caps and enforced before any RPC/bridge/signing.

test("POLYMARKET_MAX_FUND_USD refuses a larger single funding call before any signing", async () => {
  baseBalance = 500;
  postCalls = [];
  process.env.POLYMARKET_MAX_FUND_USD = "50";
  try {
    const res = await fundVault({ amount_usd: 100, confirm: true });
    assert.equal(res.isError, true);
    assert.match(res.text, /POLYMARKET_MAX_FUND_USD/);
    assert.match(res.text, /\$50/);
    assert.match(res.text, /Nothing moved/);
    assert.equal(postCalls.length, 0, "must not sign/POST over the cap");
    // The dry-run reports the refusal too, so the agent learns the bound before asking for confirm.
    const dry = await fundVault({ amount_usd: 100 });
    assert.equal(dry.isError, true);
    assert.match(dry.text, /POLYMARKET_MAX_FUND_USD/);
    // Exactly at the cap is allowed.
    const atCap = await fundVault({ amount_usd: 50, confirm: true });
    assert.equal(atCap.isError, undefined, atCap.text);
    assert.equal(postCalls.length, 1);
  } finally {
    delete process.env.POLYMARKET_MAX_FUND_USD;
  }
});

test("without POLYMARKET_MAX_FUND_USD funding stays uncapped (no silent behaviour change)", async () => {
  baseBalance = 500;
  postCalls = [];
  delete process.env.POLYMARKET_MAX_FUND_USD;
  const res = await fundVault({ amount_usd: 400, confirm: true });
  assert.equal(res.isError, undefined, res.text);
  assert.equal(postCalls.length, 1);
});

test("a garbage POLYMARKET_MAX_FUND_USD fails closed like the other caps", async () => {
  baseBalance = 500;
  postCalls = [];
  process.env.POLYMARKET_MAX_FUND_USD = "$100";
  try {
    const res = await fundVault({ amount_usd: 5, confirm: true });
    assert.equal(res.isError, true);
    assert.match(res.text, /POLYMARKET_MAX_FUND_USD/);
    assert.equal(postCalls.length, 0);
  } finally {
    delete process.env.POLYMARKET_MAX_FUND_USD;
  }
});
