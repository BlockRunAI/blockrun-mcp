// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Post-0.58.0 review, finding 3, and the review of its first fix. A paid media
// call priced itself on the rail active at its preflight (Arc media carries a
// 5% markup Base and Solana dropped on 2026-11-30), then re-read the LIVE rail
// later — after the confirm dialog, after image loading, after the unpaid 402
// probe — to choose the gateway, the network and the client. A switch in any
// of those windows (blockrun_wallet action:"chain", or another process
// rewriting the shared ~/.blockrun/.chain) made the call reserve and confirm
// one rail's price and sign the other's. The first fix refused when it saw
// the switch, but checked only once, and combined the saved rail with a live
// gateway read.
//
// Now each call reads its rail ONCE and derives the gateway base (apiBaseFor),
// the network and the client from it. A later switch does not touch the call:
// it completes on the rail it was priced and confirmed on. This file switches
// the live chain at each window and asserts every request went to the priced
// rail's gateway and every signature was for its network.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BudgetState } from "../src/types.js";

type Chain = "base" | "arc" | "solana";
const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const GATEWAY: Record<Chain, string> = { base: "https://blockrun.ai/api", arc: "https://arc.blockrun.ai/api", solana: "https://sol.blockrun.ai/api" };

// The LIVE chain — what getChain() and getApiBase() answer right now.
let chain: Chain = "base";
// Reads of the live chain state since the dialog answered. Must stay 0: after
// a call's single rail read, NOTHING may consult it (another process can
// rewrite ~/.blockrun/.chain between any two reads, so a check followed by a
// second read is itself a race).
let liveReadsAfterDialog = 0;
let dialogAnswered = false;
// When to move it: during the confirm dialog, or on the Nth request (1 = the unpaid 402 probe).
let switchInDialog: Chain | null = null;
let switchOnFetch: { n: number; to: Chain } | null = null;

function headers(map: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}
const resp402 = () => ({ status: 402, ok: false, headers: headers({ "payment-required": "x402 quote" }), json: async () => ({}) });
const refused400 = () => ({ status: 400, ok: false, headers: headers(), json: async () => ({ error: "stop here" }) });

let urls: string[] = [];
let script: Array<() => unknown> = [];
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (url: string) => {
      urls.push(url);
      const next = script.shift();
      if (switchOnFetch && switchOnFetch.n === urls.length) chain = switchOnFetch.to;
      if (!next) throw new Error("UNEXPECTED_NETWORK_CALL");
      return next();
    },
    isTimeoutError: () => false,
  },
});
const confirmed: Array<{ usd: number }> = [];
mock.module("../src/utils/confirm-spend.js", {
  namedExports: {
    confirmSpend: async (_s: unknown, o: { usd: number }) => {
      confirmed.push(o);
      if (switchInDialog) chain = switchInDialog;
      dialogAnswered = true;
      return { ok: true };
    },
    resetSpendApproval: () => {},
  },
});

// The out-of-funds advice: which rail it was asked to fund.
const topUpRails: unknown[] = [];
mock.module("../src/utils/onramp.js", {
  namedExports: {
    launchTopUp: async (r?: string) => { topUpRails.push(r); return { opened: false, note: `TOPUP_FOR(${r})` }; },
  },
});

const evmNetworks: unknown[] = [];
let solanaSignatures = 0;
class FakePaymentError extends Error { constructor(m: string) { super(m); this.name = "PaymentError"; } }
mock.module("@blockrun/llm", {
  namedExports: {
    PaymentError: FakePaymentError,
    SOLANA_NETWORK,
    SolanaLLMClient: { SOLANA_API_URL: GATEWAY.solana },
    createPaymentPayload: async (...args: unknown[]) => { evmNetworks.push(args[4]); return "0xsigned"; },
    createSolanaPaymentPayload: async () => { solanaSignatures++; return "solana-signed"; },
    solanaKeyToBytes: async () => new Uint8Array(64),
    solanaPublicKey: async () => "So1anaPubkey1111111111111111111111111111111",
    parsePaymentRequired: () => ({}),
    // The 402 answers for whichever network the caller asks about, so a call
    // that asks for the wrong one signs the wrong one — the thing to catch.
    extractPaymentDetails: (_pr: unknown, network: string) => ({
      amount: "1000",
      recipient: network === SOLANA_NETWORK ? "Recipient111111111111111111111111111111111" : "0x0000000000000000000000000000000000000001",
      network,
      ...(network === SOLANA_NETWORK ? {} : { asset: network === "eip155:5042" ? ARC_USDC : BASE_USDC }),
      resource: { url: "https://blockrun.ai/api/v1/x", description: "media" },
      maxTimeoutSeconds: 600,
      extra: network === SOLANA_NETWORK ? { feePayer: "FeePayer1111111111111111111111111111111111" } : {},
    }),
  },
});

// Every name src/ imports from utils/wallet.js, unused ones as tripwires; the
// live readers answer for `chain`, apiBaseFor is the real mapping.
function exportedNames(specifier: string): string[] {
  const src = readFileSync(new URL(specifier.replace(/\.js$/, ".ts"), import.meta.url), "utf8");
  const names = new Set<string>();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const n of m[1].split(",")) if (n.trim()) names.add(n.trim().split(/\s+as\s+/).pop()!);
  return [...names];
}
const imageClientChains: unknown[] = [];
mock.module("../src/utils/wallet.js", {
  namedExports: {
    ...Object.fromEntries(exportedNames("../src/utils/wallet.js").map((n) => [n, () => { throw new Error(`wallet.${n} called`); }])),
    ARC_API_URL: GATEWAY.arc,
    getChain: () => { if (dialogAnswered) liveReadsAfterDialog++; return chain; },
    getApiBase: () => { if (dialogAnswered) liveReadsAfterDialog++; return GATEWAY[chain]; },
    apiBaseFor: (r: string) => (r === "account" ? "https://api.blockrun.ai" : GATEWAY[r as Chain]),
    resolveGatewayUrl: (u: string, base: string) => (u.startsWith("http") ? u : `${base}${u.startsWith("/api/") ? u.slice(4) : u}`),
    getOrCreateWalletKey: () => TEST_KEY,
    resolveSolanaKey: () => "solana-key",
    solanaKeyUnavailableReason: () => undefined,
    baseOnlyMessage: () => null,
    getImageClient: (_max: number, pinned?: unknown) => {
      imageClientChains.push(pinned);
      return { generate: async () => ({ data: [{ url: "https://blockrun.ai/media/i.png" }] }), edit: async () => ({ data: [{ url: "https://blockrun.ai/media/i.png" }] }) };
    },
  },
});

const { registerImageTool, estimateCost } = await import("../src/tools/image.js");
const { registerVideoTool } = await import("../src/tools/video.js");
const { registerMusicTool } = await import("../src/tools/music.js");
const { registerSpeechTool } = await import("../src/tools/speech.js");
const { registerRealfaceTool } = await import("../src/tools/realface.js");

type Register = (server: any, budget: BudgetState) => void;
function harness(register: Register) {
  let handler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
  const server = { registerTool: (_n: string, _c: unknown, h: any) => { handler = h; }, server: { getClientCapabilities: () => ({}) } } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  register(server, budget);
  return { call: (args: Record<string, unknown>) => handler!(args), budget };
}
const text = (res: any) => res.content.map((c: any) => c.text).join("\n");

beforeEach(() => {
  chain = "base"; switchInDialog = null; switchOnFetch = null;
  urls = []; script = []; confirmed.length = 0; evmNetworks.length = 0; solanaSignatures = 0; imageClientChains.length = 0;
  liveReadsAfterDialog = 0; dialogAnswered = false; topUpRails.length = 0;
});

const TOOLS: Array<[string, Register, Record<string, unknown>]> = [
  ["video", registerVideoTool as Register, { prompt: "a cube", model: "bytedance/seedance-2.0", wait_seconds: 600 }],
  ["music", registerMusicTool as Register, { prompt: "lofi", wait_seconds: 600 }],
  ["speech", registerSpeechTool as Register, { action: "speak", input: "hello there", model: "elevenlabs/flash-v2.5" }],
  ["realface", registerRealfaceTool as Register, { action: "portrait", name: "Ava", image_url: "https://example.com/ava.png" }],
];

/** Every request went to `rail`'s gateway, and anything signed was for its network. */
function assertPaidOn(rail: Chain, label: string, out: string) {
  assert.ok(urls.length >= 2, `${label}: expected the probe and the paid request, got ${JSON.stringify(urls)} — ${out}`);
  for (const u of urls) assert.ok(u.startsWith(GATEWAY[rail]), `${label}: ${u} is not on the ${rail} gateway it was priced on`);
  if (rail === "solana") {
    assert.equal(solanaSignatures, 1, `${label}: one Solana signature — ${out}`);
    assert.deepEqual(evmNetworks, [], `${label}: no EVM signature`);
  } else {
    assert.deepEqual(evmNetworks, [rail === "arc" ? "eip155:5042" : "eip155:8453"], `${label}: signed for the priced rail's network — ${out}`);
    assert.equal(solanaSignatures, 0);
  }
  assert.equal(liveReadsAfterDialog, 0, `${label}: the live chain was read ${liveReadsAfterDialog}x after the call's rail read — each read is a race with ~/.blockrun/.chain`);
}

for (const [name, register, args] of TOOLS) {
  test(`${name}: a switch to Arc during the dialog does not move the call — probe, signature and paid request stay on Base`, async () => {
    switchInDialog = "arc";
    script = [resp402, refused400];
    const res = await harness(register).call(args);
    assertPaidOn("base", name, text(res));
  });

  test(`${name}: a switch to Arc while the unpaid 402 probe is in flight does not move the signature or the paid request`, async () => {
    switchOnFetch = { n: 1, to: "arc" };
    script = [resp402, refused400];
    const res = await harness(register).call(args);
    assertPaidOn("base", name, text(res));
  });

  test(`${name}: ~/.chain rewritten by another process between the rail read and the URL build — the URLs come from the priced rail`, async () => {
    // From Arc (priced with its 5% media markup) to Base mid-dialog: the Arc
    // quote must be requested, validated and signed as Arc.
    chain = "arc";
    switchInDialog = "base";
    script = [resp402, refused400];
    const res = await harness(register).call(args);
    assertPaidOn("arc", name, text(res));
  });

  test(`${name} on the Solana helper path: a switch to Base during the probe stays on sol.blockrun.ai with the Solana signer`, async () => {
    chain = "solana";
    switchOnFetch = { n: 1, to: "base" };
    script = [resp402, refused400];
    const res = await harness(register).call(args);
    assertPaidOn("solana", name, text(res));
  });
}

test("image: a switch to Arc during the dialog does not move the payment — it is made on the rail it was priced on", async () => {
  switchInDialog = "arc";
  const { call, budget } = harness(registerImageTool as Register);
  const res = await call({ prompt: "a cube", model: "google/nano-banana-pro", size: "1024x1024" });
  assert.notEqual(res.isError, true, text(res));
  assert.equal(confirmed[0].usd, estimateCost("google/nano-banana-pro", "1024x1024", "base"), "the dialog showed the Base price");
  assert.deepEqual(imageClientChains, ["base"], "the client pays on Base, not on the Arc the chain switched to");
  assert.ok(budget.spent > 0);
  assert.equal(liveReadsAfterDialog, 0, "nothing after the rail read consults the live chain");
});

test("image on the Solana helper path: a switch to Base during the probe stays on sol.blockrun.ai", async () => {
  chain = "solana";
  switchOnFetch = { n: 1, to: "base" };
  script = [resp402, refused400];
  const res = await harness(registerImageTool as Register).call({ prompt: "a cube", model: "zai/cogview-4" });
  assertPaidOn("solana", "image", text(res));
  assert.deepEqual(imageClientChains, [], "the Base SDK client is never built for a Solana call");
});

// After the payment is REFUSED (a 402 on the request carrying it), the error
// path tells the user how to fund — for the rail the call paid on. The chain
// is switched to Solana before the refusal arrives: the advice, its wording
// and the give-up booking must still be the Base call's.
const paymentRefused402 = () => ({ status: 402, ok: false, headers: headers(), json: async () => ({ error: "insufficient funds" }) });
for (const [name, register, args] of TOOLS) {
  test(`${name}: a Base payment refused after a switch to Solana gets Base funding advice`, async () => {
    switchOnFetch = { n: 1, to: "solana" };
    script = [resp402, paymentRefused402];
    const res = await harness(register).call(args);
    const out = text(res);
    assert.equal(res.isError, true, out);
    assert.deepEqual(topUpRails, ["base"], `${name}: top-up advice for the rail it paid on — ${out}`);
    assert.match(out, /TOPUP_FOR\(base\)/);
    assert.doesNotMatch(out, /BlockRun account/, `${name}: wallet wording, not account wording`);
  });
}
