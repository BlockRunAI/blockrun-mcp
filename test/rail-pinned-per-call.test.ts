// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Post-0.58.0 review, finding 3. A paid media call priced itself on the rail
// that was active at its preflight (Arc media carries a 5% markup that Base
// and Solana dropped on 2026-11-30), then re-read the live rail after the
// confirm dialog and image loading to choose the gateway, network and client.
// A concurrent blockrun_wallet action:"chain" in that window made the call
// reserve and confirm the Base price, sign Arc's quote, and book the Base
// estimate. Now each call reads its rail ONCE:
//   - image pays on that rail (its client is built for it);
//   - video, music and speech refuse unsigned when the live rail moved,
//     before anything is signed or sent, and release the reservation.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BudgetState } from "../src/types.js";

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
let chain: "base" | "arc" | "solana" = "base";
let switchTo: "base" | "arc" | "solana" | null = null;
const confirmed: Array<{ usd: number; label: string }> = [];
let fetchCalls = 0;
const imageClientChains: unknown[] = [];

mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async () => { fetchCalls++; throw new Error("UNEXPECTED_NETWORK_CALL"); },
    isTimeoutError: () => false,
  },
});
mock.module("../src/utils/confirm-spend.js", {
  namedExports: {
    // The dialog is where the user (and a concurrent chain switch) take time.
    confirmSpend: async (_s: unknown, o: { usd: number; label: string }) => {
      confirmed.push(o);
      if (switchTo) chain = switchTo;
      return { ok: true };
    },
    resetSpendApproval: () => {},
  },
});

// Every name src/ imports from utils/wallet.js, unused ones as tripwires.
function exportedNames(specifier: string): string[] {
  const src = readFileSync(new URL(specifier.replace(/\.js$/, ".ts"), import.meta.url), "utf8");
  const names = new Set<string>();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const n of m[1].split(",")) if (n.trim()) names.add(n.trim().split(/\s+as\s+/).pop()!);
  return [...names];
}
const walletStubs = Object.fromEntries(exportedNames("../src/utils/wallet.js").map((n) => [n, () => { throw new Error(`wallet.${n} called`); }]));
mock.module("../src/utils/wallet.js", {
  namedExports: {
    ...walletStubs,
    ARC_API_URL: "https://arc.blockrun.ai/api",
    getChain: () => chain,
    getApiBase: () => (chain === "solana" ? "https://sol.blockrun.ai/api" : chain === "arc" ? "https://arc.blockrun.ai/api" : "https://blockrun.ai/api"),
    resolveGatewayUrl: (u: string) => u,
    getOrCreateWalletKey: () => TEST_KEY,
    resolveSolanaKey: () => "solana-key",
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
const { ledgerFallback } = await import("../src/utils/raw-call.js");

function harness(register: (server: any, budget: BudgetState) => void) {
  let handler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
  const server = { registerTool: (_n: string, _c: unknown, h: any) => { handler = h; }, server: { getClientCapabilities: () => ({}) } } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  register(server, budget);
  return { call: (args: Record<string, unknown>) => handler!(args), budget };
}
const text = (res: any) => res.content.map((c: any) => c.text).join("\n");

beforeEach(() => { chain = "base"; switchTo = null; confirmed.length = 0; fetchCalls = 0; imageClientChains.length = 0; });

test("image: a switch to Arc during the dialog does not move the payment — it is made on the rail it was priced on", async () => {
  switchTo = "arc";
  const { call, budget } = harness(registerImageTool);
  const res = await call({ prompt: "a cube", model: "google/nano-banana-pro", size: "1024x1024" });
  assert.notEqual(res.isError, true, text(res));
  const baseReserve = estimateCost("google/nano-banana-pro", "1024x1024", "base");
  assert.equal(confirmed[0].usd, baseReserve, "the dialog showed the Base price");
  assert.deepEqual(imageClientChains, ["base"], "the client pays on Base, not on the Arc the chain switched to");
  assert.ok(Math.abs(budget.spent - ledgerFallback(baseReserve)) < 1e-9, `booked ${budget.spent}`);
});

for (const [name, register, args] of [
  ["video", registerVideoTool, { prompt: "a cube", model: "bytedance/seedance-2.0", wait_seconds: 600 }],
  ["music", registerMusicTool, { prompt: "lofi", wait_seconds: 600 }],
  ["speech", registerSpeechTool, { action: "speak", input: "hello there", model: "elevenlabs/flash-v2.5" }],
] as const) {
  test(`${name}: a switch to Arc during the dialog is refused unsigned, before anything is sent`, async () => {
    switchTo = "arc";
    const { call, budget } = harness(register as (server: any, budget: BudgetState) => void);
    const res = await call(args as Record<string, unknown>);
    const out = text(res);
    assert.equal(res.isError, true, out);
    assert.match(out, /rail changed from base to arc/);
    assert.match(out, /no charge was made/i);
    assert.equal(fetchCalls, 0, `${name}: nothing may reach the gateway after the rail moved`);
    assert.equal(budget.spent, 0, `${name}: the reservation is released`);
    assert.equal(confirmed.length, 1);
  });
}
