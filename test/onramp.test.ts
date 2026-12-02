// Run with: npm test  (tsx --experimental-test-module-mocks --test)
// Drives the real launchTopUp/mintOnrampUrl against a mocked gateway + wallet +
// browser: the two-step x402 onramp mint returns a pay.coinbase.com URL which is
// opened. No network, no browser, no spend. node --test isolates each file.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const COINBASE_URL = "https://pay.coinbase.com/buy/select-asset?sessionToken=abc123";

function headers(map: Record<string, string>) {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) lower[k.toLowerCase()] = v;
  return { get: (n: string) => lower[n.toLowerCase()] ?? null };
}

// fetchWithTimeout: 1) POST → 402 challenge, 2) POST(signed) → 200 { url }.
let fetchCall = 0;
const fakeFetch = async () => {
  fetchCall++;
  if (fetchCall === 1) {
    return { status: 402, ok: false, headers: headers({ "payment-required": "x402 base ..." }), json: async () => ({}) };
  }
  return { status: 200, ok: true, headers: headers({}), json: async () => ({ url: COINBASE_URL }) };
};

let openCalls: string[] = [];
let liveChain: "base" | "solana" | "arc" = "base";
let walletInfoCalls = 0;
let addressAskedFor: unknown[] = [];
let evmWallet: string | null | "error" = "0x34913A202138c83D0ed5FcA84E15da456d24402E";
mock.module("open", { defaultExport: async (url: string) => { openCalls.push(url); return {}; } });
mock.module("../src/utils/http.js", { namedExports: { fetchWithTimeout: fakeFetch, isTimeoutError: () => false } });
mock.module("../src/utils/wallet.js", {
  namedExports: {
    // The address for an explicit rail, never minting. Records what it was
    // asked for; `evmWallet` null = no EVM wallet exists, "error" = keychain failure.
    existingWalletAddress: async (c?: string) => {
      addressAskedFor.push(c);
      if (c === "solana") return "So1anaPubkey1111111111111111111111111111111";
      if (evmWallet === "error") throw new Error("could not read the wallet key from the OS keychain (locked)");
      return evmWallet;
    },
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => (u.startsWith("http") ? u : `https://blockrun.ai/api${u.startsWith("/api/") ? u.slice(4) : u}`),

    getChain: () => liveChain,
    getOrCreateWalletKey: () => TEST_KEY,
    // The LIVE wallet: it follows the live chain, the way the real one does.
    getWalletInfo: async () => {
      walletInfoCalls++;
      return { address: liveChain === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E" };
    },
  },
});
// What the 402 quotes. The onramp link is FREE by contract ($0 = the signature
// is wallet authentication, nothing settles); a test flips this to prove the
// client refuses to sign anything else.
let quotedAmount: unknown = "0";
let signCalls = 0;
// Overrides for the 402's other terms, and what reached the signer.
let termsOverride: Record<string, unknown> = {};
let signedWith: Array<{ network: unknown; options: Record<string, unknown> }> = [];
mock.module("@blockrun/llm", {
  namedExports: {
    createPaymentPayload: async (...args: unknown[]) => {
      signCalls++;
      signedWith.push({ network: args[4], options: args[5] as Record<string, unknown> });
      return "0xpaymentpayloadmock";
    },
    parsePaymentRequired: () => ({}),
    extractPaymentDetails: () => ({
      amount: quotedAmount, recipient: "0x0000000000000000000000000000000000000001",
      network: "eip155:8453", resource: { url: "https://blockrun.ai/api/v1/onramp/token" },
      maxTimeoutSeconds: 300, extra: {}, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      ...termsOverride,
    }),
  },
});

const { launchTopUp, mintOnrampUrl } = await import("../src/utils/onramp.js");

const ADDRESS = "0x34913A202138c83D0ed5FcA84E15da456d24402E";

// --- the "$0" promise is enforced, not assumed (audit round 3, critic) ---
//
// mintOnrampUrl is reached from every media tool's out-of-funds catch — on
// wallets that DO hold USDC (a replayed nonce reads as "rejected" too). Until
// now it signed whatever `details.amount` the 402 quoted; the $0 lived only in
// a comment and this file's fixture. A gateway bug or a hijacked route that
// quoted a real amount would have been signed against a funded wallet.

test("a 402 that quotes a non-zero amount is refused before anything is signed", async () => {
  fetchCall = 0; signCalls = 0; quotedAmount = "1000";
  try {
    await assert.rejects(
      () => mintOnrampUrl(ADDRESS),
      (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        assert.match(msg, /not free/i, msg);
        assert.match(msg, /1000/, msg);
        assert.match(msg, /nothing was signed/i, msg);
        return true;
      },
    );
    assert.equal(signCalls, 0, "createPaymentPayload must not run for a priced quote");
    assert.equal(fetchCall, 1, "no second (signed) POST");
  } finally {
    quotedAmount = "0";
  }
});

test("an unreadable quoted amount is refused the same way — absence is not zero", async () => {
  for (const bad of [undefined, "", "abc", null]) {
    fetchCall = 0; signCalls = 0; quotedAmount = bad;
    try {
      await assert.rejects(() => mintOnrampUrl(ADDRESS), /not free|nothing was signed/i, String(bad));
      assert.equal(signCalls, 0, `signed against amount ${String(bad)}`);
    } finally {
      quotedAmount = "0";
    }
  }
});

test("launchTopUp degrades a priced quote to the manual-funding note, still without signing", async () => {
  fetchCall = 0; signCalls = 0; openCalls = []; quotedAmount = "1000";
  try {
    const r = await launchTopUp();
    assert.equal(r.opened, false);
    assert.equal(r.url, undefined);
    assert.equal(signCalls, 0);
    assert.equal(openCalls.length, 0);
    assert.match(r.note, /not free/i, r.note);
    assert.match(r.note, /Fund manually/, r.note);
  } finally {
    quotedAmount = "0";
  }
});

test("mintOnrampUrl returns the Coinbase URL from the gateway", async () => {
  fetchCall = 0;
  const url = await mintOnrampUrl("0x34913A202138c83D0ed5FcA84E15da456d24402E");
  assert.equal(url, COINBASE_URL);
});

test("launchTopUp mints on Base and opens the Coinbase page", async () => {
  fetchCall = 0; openCalls = [];
  const r = await launchTopUp();
  assert.equal(r.opened, true);
  assert.equal(r.url, COINBASE_URL);
  assert.equal(openCalls[0], COINBASE_URL);
  assert.match(r.note, /pay\.coinbase\.com/);
});

// A free authorization is still an authorization. It is signed for Base
// mainnet — the only chain Coinbase Onramp funds — with a bounded lifetime,
// or not at all.
for (const [label, override, says] of [
  ["Base Sepolia", { network: "eip155:84532" }, /Expected a Base payment quote/],
  ["Arc", { network: "eip155:5042" }, /Expected a Base payment quote/],
  ["a 2h lifetime", { maxTimeoutSeconds: 7200 }, /authorization valid for 7200 seconds/],
  ["a zero lifetime", { maxTimeoutSeconds: 0 }, /authorization valid for 0 seconds/],
] as const) {
  test(`a $0 onramp 402 with ${label} is refused before anything is signed`, async () => {
    fetchCall = 0; signCalls = 0; termsOverride = override;
    try {
      await assert.rejects(() => mintOnrampUrl(ADDRESS), says);
      assert.equal(signCalls, 0);
      assert.equal(fetchCall, 1, "no signed POST");
    } finally {
      termsOverride = {};
    }
  });
}

test("the onramp authorization is signed for eip155:8453 with the 402's asset", async () => {
  fetchCall = 0; signedWith = [];
  await mintOnrampUrl(ADDRESS);
  assert.equal(signedWith[0].network, "eip155:8453");
  assert.equal(signedWith[0].options.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(signedWith[0].options.maxTimeoutSeconds, 300);
});

// A background media job pins the rail it paid on (utils/jobs.ts) and hands it
// here from its out-of-funds branch. A chain switch since then must not word
// another chain's funding steps — or open a Base onramp for a Solana job.
test("launchTopUp follows the rail it is given, not the live chain", async () => {
  for (const [rail, says] of [
    ["solana", /To fund on Solana/],
    ["arc", /To fund on Arc/],
    ["account", /BlockRun account is out of credit/],
  ] as const) {
    fetchCall = 0; openCalls = []; signCalls = 0;
    const r = await launchTopUp(rail); // the live chain (mocked above) is base
    assert.equal(r.opened, false, rail);
    assert.match(r.note, says, rail);
    assert.equal(fetchCall, 0, `${rail}: no onramp mint`);
    assert.equal(openCalls.length, 0, `${rail}: no browser opened`);
    assert.equal(signCalls, 0, `${rail}: nothing signed`);
  }
});

// Post-0.58.0 review: a paid call's error path passes the rail it PAID on. The
// address has to be resolved for that rail too — getWalletInfo() follows the
// LIVE chain, so after a Base-paid call was refused and the chain had switched
// to Solana it handed the Solana address to a Base onramp ("send USDC on Base
// to <Solana address>"), and could even provision a Solana wallet to do it.
test("launchTopUp(rail) resolves the address for THAT rail, not the live chain's wallet", async () => {
  liveChain = "solana"; // switched after the Base-paid call was refused
  fetchCall = 0; openCalls = []; signCalls = 0; walletInfoCalls = 0; addressAskedFor = []; quotedAmount = "0"; termsOverride = {};
  try {
    const r = await launchTopUp("base");
    assert.deepEqual(addressAskedFor, ["base"], "the EVM address is asked for explicitly");
    assert.equal(walletInfoCalls, 0, "the live (Solana) wallet is never consulted, so it is never provisioned");
    assert.match(r.note, new RegExp(`Base wallet ${ADDRESS}`), r.note);
    assert.doesNotMatch(r.note, /So1ana/, "a Base onramp never names the Solana address");
  } finally {
    liveChain = "base";
  }
});

test("launchTopUp(rail) never mints: no wallet on that rail is said, and a keychain failure is not 'none'", async () => {
  liveChain = "solana";
  try {
    evmWallet = null;
    fetchCall = 0; walletInfoCalls = 0;
    const none = await launchTopUp("base");
    assert.equal(none.opened, false);
    assert.match(none.note, /No base wallet on this machine/);
    assert.equal(fetchCall, 0, "no onramp mint without an address");
    assert.equal(walletInfoCalls, 0);

    evmWallet = "error";
    const locked = await launchTopUp("arc");
    assert.match(locked.note, /Could not read your arc wallet/);
    assert.match(locked.note, /do not create a new one/);
  } finally {
    liveChain = "base";
    evmWallet = ADDRESS;
  }
});

test("without a rail (blockrun_wallet action:\"deposit\") the live wallet is still the one meant", async () => {
  fetchCall = 0; walletInfoCalls = 0; addressAskedFor = []; quotedAmount = "0"; termsOverride = {};
  const r = await launchTopUp();
  assert.equal(walletInfoCalls, 1);
  assert.deepEqual(addressAskedFor, []);
  assert.match(r.note, new RegExp(ADDRESS));
});
