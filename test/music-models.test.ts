// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_music's model choice (2026-12-03): google/lyria-3.5 and
// google/lyria-3-clip next to minimax/music-2.5+ (still the default). The
// reserve is per model and per rail, the quote guard is held to that model's
// reserve rather than MiniMax's, duration_seconds rides through only when
// given, and Arc — which does not serve Lyria — is refused before anything is
// reserved or sent. HTTP and the x402 helpers are mocked: no network, no spend.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { BudgetState } from "../src/types.js";

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

function headers(map: Record<string, string>) {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) lower[k.toLowerCase()] = v;
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

// Every request the handler sends, and a script of answers: each call shifts
// one, and an empty script means the test expected NO network call at all.
const sent: Array<{ url: string; body: Record<string, unknown> | null; paid: boolean }> = [];
let script: Array<() => unknown> = [];
const fakeFetch = async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
  sent.push({ url, body: init?.body ? JSON.parse(init.body) : null, paid: Boolean(init?.headers?.["PAYMENT-SIGNATURE"]) });
  const next = script.shift();
  if (!next) throw new Error("UNEXPECTED_NETWORK_CALL");
  return next();
};
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: fakeFetch,
    isTimeoutError: (err: unknown) => /abort|timeout|timed out/i.test(err instanceof Error ? err.message : String(err)),
  },
});

let chain: "base" | "solana" | "arc" = "base";
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async () => "0x34913A202138c83D0ed5FcA84E15da456d24402E",
    apiBaseFor: (r: string) => (r === "account" ? "https://api.blockrun.ai" : r === "solana" ? "https://sol.blockrun.ai/api" : r === "arc" ? "https://arc.blockrun.ai/api" : "https://blockrun.ai/api"),
    getChain: () => chain,
    getOrCreateWalletKey: () => TEST_KEY,
    getWalletInfo: async () => ({ address: "0xTEST" }),
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => (u.startsWith("http") ? u : `https://blockrun.ai/api${u.startsWith("/api/") ? u.slice(4) : u}`),
  },
});

// The 402's amount, per test (micro-USDC).
let quotedMicro = "81000";
mock.module("@blockrun/llm", {
  namedExports: {
    createPaymentPayload: async () => "0xpaymentpayloadmock",
    parsePaymentRequired: () => ({}),
    extractPaymentDetails: () => ({
      amount: quotedMicro,
      recipient: "0x0000000000000000000000000000000000000001",
      network: "eip155:8453",
      resource: { url: "https://blockrun.ai/api/v1/audio/generations", description: "Google Lyria 3.5 music generation" },
      maxTimeoutSeconds: 300,
      extra: {},
    }),
  },
});

const { registerMusicTool, musicCost, musicBilledSeconds, musicPreflight, MUSIC_MODELS, DEFAULT_MUSIC_MODEL, MUSIC_COST, MUSIC_DEFAULT_DURATION_SECONDS } = await import("../src/tools/music.js");
const { assertQuoteNearEstimate } = await import("../src/utils/budget.js");

const resp402 = () => ({ status: 402, ok: false, headers: headers({ "payment-required": "x402 base ..." }), json: async () => ({}) });
const inline200 = (body: unknown) => () => ({ status: 200, ok: true, headers: headers({ "X-Payment-Receipt": "0xlyriatx" }), json: async () => body });
const text = (res: any) => res.content.map((c: any) => c.text).join("\n");

function makeHarness() {
  let handler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
  let config: { inputSchema: Record<string, z.ZodTypeAny>; description: string } | undefined;
  const server = {
    registerTool: (_n: string, c: any, h: any) => { config = c; handler = h; },
    server: { getClientCapabilities: () => ({}) },
  } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  registerMusicTool(server, budget);
  return { call: (args: Record<string, unknown>) => handler!(args), budget, config: config! };
}

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test("the reserve is per model and per rail, and covers every live quote", () => {
  // Wallet rails: list price + the $0.002 reserved fee.
  assert.ok(close(musicCost("base", "google/lyria-3.5"), 0.082));
  assert.ok(close(musicCost("solana", "google/lyria-3.5"), 0.082));
  assert.ok(close(musicCost("base", "google/lyria-3-clip"), 0.042));
  assert.ok(close(musicCost("base", "minimax/music-2.5+"), 0.201));
  // The account rail reserves exactly what api.blockrun.ai publishes
  // (2026-12-03: per_track 0.199 / 0.08 / 0.04, transaction_fee 0) — not the
  // stale $0.1575 MiniMax figure, nor a 5% markup on Lyria.
  assert.equal(musicCost("account", "minimax/music-2.5+"), 0.199);
  assert.equal(musicCost("account", "google/lyria-3.5"), 0.08);
  assert.equal(musicCost("account", "google/lyria-3-clip"), 0.04);
  assert.ok(musicCost("account", "minimax/music-2.5+") >= 0.199, "never under the published MiniMax track");
  // No model = the default; the default's wallet reserve is still MUSIC_COST.
  assert.equal(DEFAULT_MUSIC_MODEL, "minimax/music-2.5+");
  assert.equal(musicCost("base"), MUSIC_COST);
  // An id outside the tables reserves the dearest track any model SERVED ON
  // THAT RAIL could cost — ElevenLabs at 240 s where it is served, MiniMax on
  // Arc (which serves neither Lyria nor ElevenLabs) — never a cheaper one,
  // including a prototype key and whatever duration it names.
  for (const rail of ["base", "solana", "arc", "account"]) {
    const dearest = rail === "arc"
      ? musicCost(rail, "minimax/music-2.5+")
      : Math.max(musicCost(rail, "minimax/music-2.5+"), musicCost(rail, "elevenlabs/music-v2.5", 240));
    for (const model of ["minimax/music-1.5", "toString", "constructor"]) {
      assert.equal(musicCost(rail, model), dearest, `${rail} ${model}`);
      assert.equal(musicCost(rail, model, 5), dearest, `${rail} ${model} at 5s`);
    }
  }
  assert.ok(close(musicCost("base", "minimax/music-1.5"), 0.602));
  assert.ok(close(musicCost("account", "minimax/music-1.5"), 0.6));
  assert.equal(musicCost("arc", "minimax/music-1.5"), MUSIC_COST, "Arc serves only MiniMax");
  assert.ok(close(musicCost(undefined, "minimax/music-1.5"), 0.602), "no rail = Base");
  // Live unpaid 402s, 2026-12-03: Base adds $0.001, Solana adds nothing. Each
  // must fit under its model's reserve and pass the quote guard.
  for (const [model, quotes] of [
    ["google/lyria-3.5", [0.081, 0.08]],
    ["google/lyria-3-clip", [0.041, 0.04]],
    ["minimax/music-2.5+", [0.2, 0.2]],
  ] as const) {
    for (const q of quotes) {
      assert.ok(q <= musicCost("base", model), `${model}: quote ${q} over the reserve`);
      assert.doesNotThrow(() => assertQuoteNearEstimate(q, musicCost("base", model), { what: model }));
    }
  }
});

test("the schema offers the four models and still defaults to MiniMax", () => {
  const { config } = makeHarness();
  assert.deepEqual([...MUSIC_MODELS], ["minimax/music-2.5+", "google/lyria-3.5", "google/lyria-3-clip", "elevenlabs/music-v2.5"]);
  const schema = z.object(config.inputSchema);
  assert.equal(schema.parse({ prompt: "x" }).model, "minimax/music-2.5+");
  for (const m of MUSIC_MODELS) assert.equal(schema.parse({ prompt: "x", model: m }).model, m);
  assert.throws(() => schema.parse({ prompt: "x", model: "minimax/music-2.5" }), "the retired id stays out of the enum");
  assert.throws(() => schema.parse({ prompt: "x", duration_seconds: 241 }));
  assert.throws(() => schema.parse({ prompt: "x", duration_seconds: 4 }));
  for (const m of MUSIC_MODELS) assert.match(config.description, new RegExp(m.replace(/[.+]/g, "\\$&")));
});

test("Lyria on Base: the body names the model, duration_seconds rides through, the footer shows the settled quote", async () => {
  chain = "base"; quotedMicro = "81000"; sent.length = 0;
  script = [resp402, inline200({ model: "google/lyria-3.5", data: [{ url: "https://blockrun.ai/media/song.mp3", duration_seconds: 92, lyrics: "[12.0:] Rain on the window" }] })];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "indie pop", instrumental: false, model: "google/lyria-3.5", duration_seconds: 90 });
  assert.notEqual(res.isError, true, text(res));
  assert.equal(sent.length, 2);
  for (const s of sent) assert.deepEqual(s.body, { model: "google/lyria-3.5", prompt: "indie pop", instrumental: false, duration_seconds: 90 });
  assert.match(text(res), /Cost: \$0\.0810/);
  assert.match(text(res), /Duration: 92s/);
  assert.equal(res.structuredContent.model, "google/lyria-3.5");
  assert.equal(res.structuredContent.lyrics, "[12.0:] Rain on the window");
  assert.ok(close(budget.spent, 0.081), `booked the settled quote: spent=${budget.spent}`);
  assert.equal(script.length, 0);
});

test("no duration_seconds: the body carries none (the gateway's default sends no length hint)", async () => {
  chain = "base"; quotedMicro = "41000"; sent.length = 0;
  script = [resp402, inline200({ model: "google/lyria-3-clip", data: [{ url: "https://blockrun.ai/media/clip.mp3" }] })];
  const { call } = makeHarness();
  const res = await call({ prompt: "jingle", instrumental: true, model: "google/lyria-3-clip" });
  assert.notEqual(res.isError, true, text(res));
  assert.equal("duration_seconds" in (sent[0].body ?? {}), false);
  assert.match(text(res), /Duration: ~30s/, "the clip's fallback length is 30s, not MiniMax's ~3 min");
});

test("the quote guard is held to the chosen model: a MiniMax-priced quote for a Lyria clip is refused unsigned", async () => {
  chain = "base"; quotedMicro = "200000"; sent.length = 0;
  script = [resp402];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "jingle", instrumental: true, model: "google/lyria-3-clip" });
  assert.equal(res.isError, true);
  assert.match(text(res), /Refusing to sign it/);
  assert.equal(sent.filter((s) => s.paid).length, 0, "nothing was signed or sent with a payment");
  assert.equal(budget.spent, 0);
});

test("Arc does not serve Lyria: refused before any reserve or request; MiniMax still runs there", async () => {
  chain = "arc"; sent.length = 0; script = [];
  const { call, budget } = makeHarness();
  for (const model of ["google/lyria-3.5", "google/lyria-3-clip"]) {
    const res = await call({ prompt: "x", instrumental: true, model });
    assert.equal(res.isError, true);
    assert.match(text(res), /not served on Arc/);
    assert.match(text(res), /No payment was taken/);
  }
  assert.equal(sent.length, 0);
  assert.equal(budget.spent, 0);
  const pre = musicPreflight({ model: "minimax/music-2.5+", instrumental: true }, "arc");
  assert.equal(pre.ok, true);
  for (const rail of ["base", "solana", "account"]) {
    assert.equal(musicPreflight({ model: "google/lyria-3.5", instrumental: true }, rail).ok, true, rail);
  }
  chain = "base";
});

test("lyrics with instrumental:true are still refused first, on every model", () => {
  for (const model of MUSIC_MODELS) {
    const pre = musicPreflight({ model, instrumental: true, lyrics: "la la" }, "base");
    assert.equal(pre.ok, false);
    assert.match((pre as { reason: string }).reason, /Cannot specify lyrics when instrumental is true/);
  }
});

// ---- ElevenLabs Music v2.5 (2026-12-03): per second of duration_seconds ----

test("ElevenLabs reserves per model AND per requested second, on every rail that serves it", () => {
  // Wallet rails: $0.0025 x d + withTxFee's $0.002 (Base charges $0.001 on
  // top of the per-second price, Solana nothing). Account: what
  // api.blockrun.ai publishes — per_second 0.0025, transaction_fee 0.
  for (const [d, wallet, account] of [[5, 0.0145, 0.0125], [30, 0.077, 0.075], [60, 0.152, 0.15], [240, 0.602, 0.6]] as const) {
    assert.ok(close(musicCost("base", "elevenlabs/music-v2.5", d), wallet), `base ${d}s: ${musicCost("base", "elevenlabs/music-v2.5", d)}`);
    assert.ok(close(musicCost("solana", "elevenlabs/music-v2.5", d), wallet), `solana ${d}s`);
    assert.ok(close(musicCost("account", "elevenlabs/music-v2.5", d), account), `account ${d}s: ${musicCost("account", "elevenlabs/music-v2.5", d)}`);
  }
  // No duration = the gateway's default 30 s.
  assert.equal(musicCost("base", "elevenlabs/music-v2.5"), musicCost("base", "elevenlabs/music-v2.5", 30));
  assert.equal(MUSIC_DEFAULT_DURATION_SECONDS, 30);
  // A value the schema would refuse (handler driven without it) is priced at
  // the longest track, never a shorter one; out-of-range lengths clamp.
  assert.equal(musicCost("base", "elevenlabs/music-v2.5", Number.NaN), musicCost("base", "elevenlabs/music-v2.5", 240));
  assert.equal(musicCost("base", "elevenlabs/music-v2.5", "60" as unknown as number), musicCost("base", "elevenlabs/music-v2.5", 240));
  assert.equal(musicCost("base", "elevenlabs/music-v2.5", 999), musicCost("base", "elevenlabs/music-v2.5", 240));
  assert.equal(musicBilledSeconds(59.2), 60, "a fraction is billed up, not down");
  // Flat-per-track models ignore the duration.
  assert.equal(musicCost("base", "google/lyria-3.5", 240), musicCost("base", "google/lyria-3.5"));
  assert.equal(musicCost("base", "minimax/music-2.5+", 240), MUSIC_COST);
  // Live unpaid 402s, 2026-12-03, at duration_seconds 60: Base 151000 micro,
  // Solana 150000. Both fit under the 60 s reserve and pass the quote guard.
  for (const q of [0.151, 0.15]) {
    assert.ok(q <= musicCost("base", "elevenlabs/music-v2.5", 60));
    assert.doesNotThrow(() => assertQuoteNearEstimate(q, musicCost("base", "elevenlabs/music-v2.5", 60), { what: "el" }));
  }
  // The 240 s price is far outside the 30 s reserve's tolerance: a quote for
  // the wrong length is refused, which is why the guard needs the per-second price.
  assert.throws(() => assertQuoteNearEstimate(0.601, musicCost("base", "elevenlabs/music-v2.5", 30), { what: "el" }));
});

test("ElevenLabs on Base: the body carries the billed length, the footer the settled quote and the exact duration", async () => {
  chain = "base"; quotedMicro = "151000"; sent.length = 0;
  script = [resp402, inline200({ model: "elevenlabs/music-v2.5", data: [{ url: "https://blockrun.ai/media/el.mp3" }] })];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "lofi beat", instrumental: true, model: "elevenlabs/music-v2.5", duration_seconds: 60 });
  assert.notEqual(res.isError, true, text(res));
  assert.equal(sent.length, 2);
  for (const s of sent) assert.deepEqual(s.body, { model: "elevenlabs/music-v2.5", prompt: "lofi beat", instrumental: true, duration_seconds: 60 });
  assert.match(text(res), /Cost: \$0\.1510/);
  assert.match(text(res), /Duration: 60s/, "the exact requested length when the gateway reports none");
  assert.ok(close(budget.spent, 0.151), `booked the settled quote: spent=${budget.spent}`);
  assert.equal(script.length, 0);
});

test("ElevenLabs with no duration_seconds sends the 30 s it was priced on", async () => {
  chain = "base"; quotedMicro = "76000"; sent.length = 0;
  script = [resp402, inline200({ model: "elevenlabs/music-v2.5", data: [{ url: "https://blockrun.ai/media/el.mp3", duration_seconds: 30 }] })];
  const { call } = makeHarness();
  const res = await call({ prompt: "lofi beat", instrumental: true, model: "elevenlabs/music-v2.5" });
  assert.notEqual(res.isError, true, text(res));
  for (const s of sent) assert.equal(s.body?.duration_seconds, 30);
});

test("ElevenLabs: the quote guard is held to the per-duration price — a 240 s quote for a 30 s track is refused unsigned", async () => {
  chain = "base"; quotedMicro = "601000"; sent.length = 0;
  script = [resp402];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "x", instrumental: true, model: "elevenlabs/music-v2.5", duration_seconds: 30 });
  assert.equal(res.isError, true);
  assert.match(text(res), /Refusing to sign it/);
  assert.equal(sent.filter((s) => s.paid).length, 0);
  assert.equal(budget.spent, 0);
  // The same quote for a 240 s track is the right price and passes the guard.
  quotedMicro = "601000"; sent.length = 0;
  script = [resp402, inline200({ model: "elevenlabs/music-v2.5", data: [{ url: "https://blockrun.ai/media/el.mp3", duration_seconds: 240 }] })];
  const ok = await call({ prompt: "x", instrumental: true, model: "elevenlabs/music-v2.5", duration_seconds: 240 });
  assert.notEqual(ok.isError, true, text(ok));
});

test("ElevenLabs refuses lyrics before any reserve or request, whatever instrumental says", async () => {
  chain = "base"; sent.length = 0; script = [];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "x", instrumental: false, lyrics: "la la la", model: "elevenlabs/music-v2.5", duration_seconds: 60 });
  assert.equal(res.isError, true);
  assert.match(text(res), /does not take lyrics/);
  assert.match(text(res), /No payment was taken/);
  assert.equal(sent.length, 0);
  assert.equal(budget.spent, 0);
  for (const rail of ["base", "solana", "account"]) {
    const pre = musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: false, lyrics: "la" }, rail);
    assert.equal(pre.ok, false, rail);
  }
  // Blank lyrics are not lyrics (the body would carry none), and vocals from
  // the prompt alone are fine.
  assert.equal(musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: false, lyrics: "  " }, "base").ok, true);
  assert.equal(musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: false }, "base").ok, true);
});

test("ElevenLabs is refused on Arc and on any rail not serving it, before any reserve or request", async () => {
  chain = "arc"; sent.length = 0; script = [];
  const { call, budget } = makeHarness();
  const res = await call({ prompt: "x", instrumental: true, model: "elevenlabs/music-v2.5", duration_seconds: 60 });
  assert.equal(res.isError, true);
  assert.match(text(res), /not served on Arc/);
  assert.match(text(res), /No payment was taken/);
  assert.equal(sent.length, 0);
  assert.equal(budget.spent, 0);
  assert.equal(musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: true }, "nano").ok, false);
  assert.equal(musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: true }, "mpp").ok, false);
  for (const rail of ["base", "solana", "account"]) {
    const pre = musicPreflight({ model: "elevenlabs/music-v2.5", instrumental: true, duration_seconds: 120 }, rail);
    assert.equal(pre.ok, true, rail);
    assert.equal((pre as { usd: number }).usd, musicCost(rail, "elevenlabs/music-v2.5", 120));
  }
  chain = "base";
});
