// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_quote is only worth having if it says what the call WOULD reserve.
// So this suite never compares the quote with a restated price: for every
// quotable tool it drives the REAL registered handler with the same args —
// parsed by the same registered schema, exactly as tools/call parses them —
// and captures what that handler reserved at its gate, read off the ledger at
// the moment the spend dialog is asked (confirmSpend, mocked to decline so
// nothing is ever sent). The quote must equal it to the micro-dollar, on every
// rail where the price can differ.
//
// And when the handler refuses the args before its gate, the quote has to say
// it would refuse, with the same reason. Either way the quote itself must leave
// the ledger untouched and never reach confirmSpend or the network.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";

// ---------------------------------------------------------------------------
// The spend dialog: records what each call asked for and how much the ledger
// held at that moment (= the reservation), then declines — so a handler
// returns before building a client, signing or sending anything.
// ---------------------------------------------------------------------------
type ConfirmCall = { usd: number; label: string; reserved: number };
let confirmCalls: ConfirmCall[] = [];
let confirmApproves = false;
let ledgerUnderTest: BudgetState | null = null;
mock.module("../src/utils/confirm-spend.js", {
  namedExports: {
    confirmSpend: async (_server: unknown, opts: { usd: number; label: string }) => {
      confirmCalls.push({ usd: opts.usd, label: opts.label, reserved: ledgerUnderTest?.spent ?? NaN });
      return confirmApproves ? { ok: true } : { ok: false, reason: "PARITY_DECLINED" };
    },
    resetSpendApproval: () => {},
  },
});
// Reference-media URLs go through a resolved-host SSRF check before the gate;
// decide it offline. The real resolver is covered by ssrf.test.ts.
mock.module("../src/utils/ssrf.js", {
  namedExports: {
    isBlockedFetchHost: () => false,
    isBlockedFetchHostResolved: async () => false,
    fetchPublicUrl: async () => { throw new Error("UNEXPECTED_NETWORK_CALL (fetchPublicUrl)"); },
  },
});
// Nothing in this suite may reach the network.
const realFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = (async (input: unknown) => {
  networkCalls++;
  throw new Error(`UNEXPECTED_NETWORK_CALL ${String(input)}`);
}) as typeof fetch;

const { objectFromShape, safeParseAsync } = await import("@modelcontextprotocol/sdk/server/zod-compat.js");
const { captureToolSchemas, registeredInputShape } = await import("../src/utils/tool-schemas.js");
const { setChain } = await import("../src/utils/wallet.js");
const { resetAuthCache } = await import("../src/utils/auth.js");
const { delegateAgent, quoteToleranceCeiling } = await import("../src/utils/budget.js");
const { registerChatTool } = await import("../src/tools/chat.js");
const { registerImageTool } = await import("../src/tools/image.js");
const { registerMusicTool, MUSIC_COST, musicCost } = await import("../src/tools/music.js");
const { registerSpeechTool } = await import("../src/tools/speech.js");
const { registerVideoTool } = await import("../src/tools/video.js");
const { registerRealfaceTool } = await import("../src/tools/realface.js");
const { registerSearchTool } = await import("../src/tools/search.js");
const { registerExaTool } = await import("../src/tools/exa.js");
const { registerMarketsTool } = await import("../src/tools/markets.js");
const { registerPriceTool } = await import("../src/tools/price.js");
const { registerDefiTool } = await import("../src/tools/defi.js");
const { registerRpcTool } = await import("../src/tools/rpc.js");
const { registerPhoneTool } = await import("../src/tools/phone.js");
const { registerModalTool } = await import("../src/tools/modal.js");
const { registerWalletTool } = await import("../src/tools/wallet.js");
const { registerModelsTool } = await import("../src/tools/models.js");
const { registerDexTool } = await import("../src/tools/dex.js");
const { registerJobsTool } = await import("../src/tools/jobs.js");
const { registerQuoteTool } = await import("../src/tools/quote.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<any>;

const handlers = new Map<string, Handler>();
const server = {
  registerTool: (name: string, _config: unknown, handler: Handler) => { handlers.set(name, handler); },
  registerResource: () => {},
  server: { getClientCapabilities: () => ({}) },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;
captureToolSchemas(server);

const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
ledgerUnderTest = budget;
let balanceReads = 0;
registerChatTool(server, budget);
registerImageTool(server, budget);
registerMusicTool(server, budget);
registerSpeechTool(server, budget);
registerVideoTool(server, budget);
registerRealfaceTool(server, budget);
registerSearchTool(server, budget);
registerExaTool(server, budget);
registerMarketsTool(server, budget);
registerPriceTool(server, budget);
registerDefiTool(server, budget);
registerRpcTool(server, budget);
registerPhoneTool(server, budget);
registerModalTool(server, budget);
registerWalletTool(server, budget);
registerModelsTool(server, { models: null });
registerDexTool(server);
registerJobsTool(server);
registerQuoteTool(server, budget, {
  walletAddress: async () => "0x00000000000000000000000000000000000000aa",
  balance: async () => { balanceReads++; return 12.5; },
});

function resetLedger(): void {
  budget.limit = null;
  budget.spent = 0;
  budget.calls = 0;
  budget.agents = new Map();
}

/** Parse `args` with the tool's registered shape, as tools/call does, then run its handler. */
async function callTool(tool: string, args: Record<string, unknown>) {
  const shape = registeredInputShape(server, tool);
  assert.ok(shape, `${tool} registered a shape`);
  const parsed = await safeParseAsync(objectFromShape(shape as never), args);
  assert.ok(parsed.success, `${tool} args must parse: ${JSON.stringify(args)}`);
  return handlers.get(tool)!(parsed.data as Record<string, unknown>, {});
}

async function quote(tool: string, args: Record<string, unknown>, agent_id?: string) {
  const res = await handlers.get("blockrun_quote")!({ tool, args, ...(agent_id ? { agent_id } : {}) }, {});
  return res as { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
}

type Rail = "base" | "solana" | "arc" | "account";
const API_KEY = "brk_live_testkeyfortestsonly0000";
function useRail(rail: Rail): void {
  if (rail === "account") {
    process.env.BLOCKRUN_API_KEY = API_KEY;
  } else {
    delete process.env.BLOCKRUN_API_KEY;
    setChain(rail);
  }
  resetAuthCache();
}

/**
 * The comparison every case runs: the quote first (it must change nothing and
 * ask nothing), then the real handler. If the handler reached its gate, the
 * quote's estimate is the amount it reserved; if it refused before its gate,
 * the quote refuses with the reason the handler printed.
 */
async function assertParity(tool: string, args: Record<string, unknown>, rail: Rail, label: string) {
  resetLedger();
  confirmCalls = [];
  confirmApproves = false;
  networkCalls = 0;

  const q = await quote(tool, args);
  const where = `${tool} on ${rail} (${label})`;
  assert.notEqual(q.isError, true, `${where}: quote errored: ${q.content?.[0]?.text}`);
  const sc = q.structuredContent!;
  assert.equal(confirmCalls.length, 0, `${where}: the quote must never ask the spend dialog`);
  assert.deepEqual({ spent: budget.spent, calls: budget.calls }, { spent: 0, calls: 0 }, `${where}: the quote must not touch the ledger`);
  assert.equal(networkCalls, 0, `${where}: the quote must not send anything`);

  const res = await callTool(tool, args);
  assert.equal(networkCalls, 0, `${where}: the handler reached the network before its gate`);
  if (confirmCalls.length > 0) {
    assert.equal(confirmCalls.length, 1, `${where}: one gate`);
    const [c] = confirmCalls;
    assert.equal(sc.would_run, true, `${where}: the handler ran its gate but the quote says it would refuse: ${sc.refused_reason}`);
    assert.equal(c.reserved, c.usd, `${where}: the handler's dialog shows what it reserved`);
    assert.equal(sc.estimate_usd, c.reserved, `${where}: quote ${sc.estimate_usd} vs reserved ${c.reserved}`);
    // The ceiling: the tolerance on the wallet rails, none on the account rail.
    if (c.reserved > 0) {
      assert.equal(sc.max_usd, rail === "account" ? null : quoteToleranceCeiling(c.reserved), `${where}: max_usd`);
    } else {
      assert.equal(sc.max_usd, 0, `${where}: a free call can sign nothing`);
    }
    assert.equal(sc.rail, rail === "account" ? "account" : "wallet", `${where}: rail`);
    assert.equal(sc.chain, rail === "account" ? null : rail, `${where}: chain`);
    // The handler released its reservation on the decline.
    assert.ok(Math.abs(budget.spent) < 1e-12, `${where}: handler left ${budget.spent} reserved`);
    return { reserved: c.reserved, quote: sc };
  }
  assert.equal(res.isError, true, `${where}: no gate and no refusal: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(sc.would_run, false, `${where}: the handler refused (${res.content?.[0]?.text}) but the quote priced it at ${sc.estimate_usd}`);
  assert.ok(
    String(res.content[0].text).includes(String(sc.refused_reason)),
    `${where}: refusal mismatch\n  handler: ${res.content[0].text}\n  quote:   ${sc.refused_reason}`,
  );
  return { reserved: null, quote: sc };
}

// One representative set per tool: the defaults (args omitted), at least one
// non-default case, and a refusal where the handler has one before its gate.
const IMG = "data:image/png;base64,iVBORw0KGgo=";
const CASES: Array<{ tool: string; label: string; args: Record<string, unknown> }> = [
  // chat — the reserve is sized from the prompt as the gateway quotes it.
  { tool: "blockrun_chat", label: "defaults (balanced tier)", args: { message: "hi" } },
  { tool: "blockrun_chat", label: "frontier model, long prompt, big max_tokens", args: { message: "x".repeat(120_000), model: "openai/gpt-6.2-astra", max_tokens: 8000, system: "be brief" } },
  { tool: "blockrun_chat", label: "mode powerful", args: { message: "plan this", mode: "powerful", max_tokens: 4096 } },
  { tool: "blockrun_chat", label: "claude with thinking", args: { message: "think", model: "anthropic/claude-opus-5", thinking: { type: "enabled", budget_tokens: 20_000 } } },
  { tool: "blockrun_chat", label: "history with an image", args: { message: "and this?", model: "openai/gpt-6-sol", messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] } },
  { tool: "blockrun_chat", label: "free mode", args: { message: "hi", mode: "free" } },
  { tool: "blockrun_chat", label: "mode free cannot override a paid model", args: { message: "hi", mode: "free", model: "openai/gpt-5.6-sol" } },
  // image
  { tool: "blockrun_image", label: "defaults", args: { prompt: "a cat" } },
  { tool: "blockrun_image", label: "nano-banana-pro 4096", args: { prompt: "a cat", model: "google/nano-banana-pro", size: "4096x4096" } },
  { tool: "blockrun_image", label: "edit with data URI", args: { prompt: "make it blue", action: "edit", image: IMG, model: "google/nano-banana" } },
  { tool: "blockrun_image", label: "edit without an image", args: { prompt: "make it blue", action: "edit" } },
  { tool: "blockrun_image", label: "edit on a generate-only model", args: { prompt: "x", action: "edit", image: IMG, model: "openai/gpt-image-2.5-flare" } },
  // music
  { tool: "blockrun_music", label: "defaults", args: { prompt: "lo-fi" } },
  { tool: "blockrun_music", label: "lyrics with vocals", args: { prompt: "pop", instrumental: false, lyrics: "la la" } },
  { tool: "blockrun_music", label: "lyrics with the instrumental default", args: { prompt: "pop", lyrics: "la la" } },
  // Lyria: priced per model; refused on Arc (not served there) before the gate.
  { tool: "blockrun_music", label: "lyria 3.5 with a length", args: { prompt: "pop", model: "google/lyria-3.5", duration_seconds: 120 } },
  { tool: "blockrun_music", label: "lyria 3 clip", args: { prompt: "jingle", model: "google/lyria-3-clip" } },
  // ElevenLabs: priced per requested second; refused on Arc, and with lyrics on every rail.
  { tool: "blockrun_music", label: "elevenlabs default length", args: { prompt: "lo-fi", model: "elevenlabs/music-v2.5" } },
  { tool: "blockrun_music", label: "elevenlabs 60s", args: { prompt: "lo-fi", model: "elevenlabs/music-v2.5", duration_seconds: 60 } },
  { tool: "blockrun_music", label: "elevenlabs 240s with vocals", args: { prompt: "pop", model: "elevenlabs/music-v2.5", instrumental: false, duration_seconds: 240 } },
  { tool: "blockrun_music", label: "elevenlabs with lyrics", args: { prompt: "pop", model: "elevenlabs/music-v2.5", instrumental: false, lyrics: "la la" } },
  // speech
  { tool: "blockrun_speech", label: "defaults", args: { input: "Hello there, world." } },
  { tool: "blockrun_speech", label: "seed-audio CJK", args: { input: "你好世界，这是一个测试。", model: "bytedance/seed-audio-1.0" } },
  { tool: "blockrun_speech", label: "multilingual long", args: { input: "word ".repeat(1500), model: "elevenlabs/multilingual-v2" } },
  { tool: "blockrun_speech", label: "sound effect", args: { action: "sound_effect", input: "rain on a tin roof" } },
  { tool: "blockrun_speech", label: "input too long for v3", args: { input: "y".repeat(5001), model: "elevenlabs/v3" } },
  { tool: "blockrun_speech", label: "no input", args: {} },
  // video
  { tool: "blockrun_video", label: "defaults", args: { prompt: "a spinning apple" } },
  { tool: "blockrun_video", label: "seedance-2.0 4K 10s", args: { prompt: "x", model: "bytedance/seedance-2.0", resolution: "4K", duration_seconds: 10 } },
  { tool: "blockrun_video", label: "grok 1.5 at 1080p, 12s", args: { prompt: "x", model: "xai/grok-imagine-video-1.5", resolution: "1080p", duration_seconds: 12 } },
  { tool: "blockrun_video", label: "seedance-2.5 default duration", args: { prompt: "x", model: "bytedance/seedance-2.5" } },
  // Refused before the gate (videoPreflight) — on every rail, or on some:
  { tool: "blockrun_video", label: "reference images (account rail only)", args: { prompt: "x", model: "bytedance/seedance-2.0-mini", reference_image_urls: ["https://example.com/a.png"] } },
  { tool: "blockrun_video", label: "reference audio without an image or video", args: { prompt: "x", model: "bytedance/seedance-2.0-mini", reference_audios: [{ url: "https://example.com/a.mp3" }] } },
  { tool: "blockrun_video", label: "grok at 60s", args: { prompt: "x", duration_seconds: 60 } },
  { tool: "blockrun_video", label: "grok at 1080p", args: { prompt: "x", resolution: "1080p" } },
  { tool: "blockrun_video", label: "seedance-2.0-fast at 4K", args: { prompt: "x", model: "bytedance/seedance-2.0-fast", resolution: "4K" } },
  { tool: "blockrun_video", label: "seedance-2.5 first/last frame (not on Solana)", args: { prompt: "x", model: "bytedance/seedance-2.5", image_url: "https://example.com/a.png", last_frame_url: "https://example.com/b.png" } },
  { tool: "blockrun_video", label: "last frame without a first", args: { prompt: "x", model: "bytedance/seedance-2.0", last_frame_url: "https://example.com/b.png" } },
  { tool: "blockrun_video", label: "RealFace on grok", args: { prompt: "x", real_face_asset_id: "ta_abc123" } },
  { tool: "blockrun_video", label: "seed on a non-1.5-pro model", args: { prompt: "x", model: "bytedance/seedance-2.0", seed: 7 } },
  // realface
  { tool: "blockrun_realface", label: "portrait", args: { action: "portrait", name: "Ava", image_url: "https://example.com/ava.png" } },
  { tool: "blockrun_realface", label: "enroll", args: { action: "enroll", name: "Ava", image_url: "https://example.com/ava.png", group_id: "legacy_rf_123" } },
  { tool: "blockrun_realface", label: "enroll without group_id", args: { action: "enroll", name: "Ava", image_url: "https://example.com/ava.png" } },
  // search — rail-dependent (Arc bills per source)
  { tool: "blockrun_search", label: "defaults", args: { body: { query: "news" } } },
  { tool: "blockrun_search", label: "50 sources, body as a JSON string", args: { body: JSON.stringify({ query: "news", max_results: 50 }) } },
  { tool: "blockrun_search", label: "x source", args: { body: { query: "news", sources: ["web", "x"] } } },
  // exa
  { tool: "blockrun_exa", label: "search", args: { path: "search", body: { query: "q" } } },
  { tool: "blockrun_exa", label: "contents x5", args: { path: "contents", body: { urls: ["a", "b", "c", "d", "e"] } } },
  { tool: "blockrun_exa", label: "traversal", args: { path: "../chat/completions", body: {} } },
  // markets
  { tool: "blockrun_markets", label: "events", args: { path: "polymarket/events", params: { limit: "5" } } },
  { tool: "blockrun_markets", label: "query string in path", args: { path: "polymarket/events?limit=5" } },
  // price
  { tool: "blockrun_price", label: "crypto (free)", args: { action: "price", category: "crypto", symbol: "BTC-USD" } },
  { tool: "blockrun_price", label: "on-chain stock", args: { action: "price", category: "stocks", market: "us", symbol: "NVDA" } },
  { tool: "blockrun_price", label: "equity history", args: { action: "history", category: "stocks", market: "us", symbol: "NVDA", from: 1 } },
  { tool: "blockrun_price", label: "on-chain stock without a symbol", args: { action: "price", category: "usstock" } },
  // defi — Base/account only
  { tool: "blockrun_defi", label: "protocols", args: { path: "protocols" } },
  { tool: "blockrun_defi", label: "prices", args: { path: "prices/coingecko:bitcoin" } },
  // rpc
  { tool: "blockrun_rpc", label: "single", args: { network: "ethereum", method: "eth_blockNumber" } },
  { tool: "blockrun_rpc", label: "batch of 3", args: { network: "base", body: [{ jsonrpc: "2.0", id: 1, method: "a" }, { jsonrpc: "2.0", id: 2, method: "b" }, { jsonrpc: "2.0", id: 3, method: "c" }] } },
  { tool: "blockrun_rpc", label: "bad network", args: { network: "../chat", method: "x" } },
  { tool: "blockrun_rpc", label: "no method", args: { network: "ethereum" } },
  // phone
  { tool: "blockrun_phone", label: "lookup", args: { path: "phone/lookup", body: { phoneNumber: "+15555550100" } } },
  { tool: "blockrun_phone", label: "buy a number", args: { path: "phone/numbers/buy", body: {} } },
  { tool: "blockrun_phone", label: "free poll", args: { path: "voice/call/abc123" } },
  { tool: "blockrun_phone", label: "another tool's route", args: { path: "modal/sandbox/create", body: {} } },
  // modal — Base/account only
  { tool: "blockrun_modal", label: "default create", args: { path: "sandbox/create", body: {} } },
  { tool: "blockrun_modal", label: "1h padded H100", args: { path: "sandbox/create", body: { timeout: 3600, gpu: " H100 " } } },
  { tool: "blockrun_modal", label: "exec", args: { path: "sandbox/exec", body: { sandbox_id: "s", command: ["ls"] } } },
  { tool: "blockrun_modal", label: "lowercase gpu", args: { path: "sandbox/create", body: { gpu: "h100" } } },
];

const RAILS: Rail[] = ["base", "solana", "arc", "account"];

for (const rail of RAILS) {
  test(`quote == the handler's own reserve, every tool, on ${rail}`, async () => {
    useRail(rail);
    try {
      for (const c of CASES) {
        // The one refusal that comes AFTER a gate: on Solana a claude-* call
        // with thinking is reserved, confirmed, then refused before any client
        // exists. The quote reports the refusal; the next test pins both sides.
        if (rail === "solana" && c.tool === "blockrun_chat" && c.args.thinking) continue;
        await assertParity(c.tool, c.args, rail, c.label);
      }
    } finally {
      delete process.env.BLOCKRUN_API_KEY;
      resetAuthCache();
    }
  });
}

// Arc billed search per source until blockrun-arc took the flat price
// (2026-12-08); quote and handler now reserve the same flat amount on every rail.
test("search reserves the same flat price on every rail, Arc included, and quote agrees with the handler", async () => {
  const at = async (rail: Rail) => {
    useRail(rail);
    try {
      return (await assertParity("blockrun_search", { body: { query: "q", max_results: 20 } }, rail, "20 sources")).reserved;
    } finally {
      delete process.env.BLOCKRUN_API_KEY;
      resetAuthCache();
    }
  };
  const base = await at("base");
  const arc = await at("arc");
  const account = await at("account");
  assert.equal(base, account, "Base and the account rail reserve the flat price");
  assert.equal(arc, base, `Arc reserves the flat price too, not a per-source charge (${arc} vs ${base})`);
});

test("ElevenLabs music: quote and handler agree on the per-second reserve at every length, on every rail that serves it", async () => {
  for (const rail of ["base", "solana", "account"] as Rail[]) {
    useRail(rail);
    try {
      const seen = new Set<number>();
      for (const d of [5, 30, 61, 240]) {
        const r = await assertParity("blockrun_music", { prompt: "x", model: "elevenlabs/music-v2.5", duration_seconds: d }, rail, `elevenlabs ${d}s`);
        assert.equal(r.reserved, musicCost(rail, "elevenlabs/music-v2.5", d), `${rail} ${d}s`);
        seen.add(r.reserved!);
      }
      assert.equal(seen.size, 4, `${rail}: the reserve moves with the length`);
      const dflt = await assertParity("blockrun_music", { prompt: "x", model: "elevenlabs/music-v2.5" }, rail, "elevenlabs default");
      assert.equal(dflt.reserved, musicCost(rail, "elevenlabs/music-v2.5", 30), `${rail}: no length = the gateway's 30 s`);
    } finally {
      delete process.env.BLOCKRUN_API_KEY;
      resetAuthCache();
    }
  }
});

test("defaults are the schema's: omitted args quote what the default call reserves", async () => {
  useRail("base");
  const music = await assertParity("blockrun_music", { prompt: "x" }, "base", "defaults");
  assert.equal(music.reserved, MUSIC_COST);
  // speech defaults to elevenlabs/flash-v2.5 and action speak.
  const a = await assertParity("blockrun_speech", { input: "abc" }, "base", "defaults");
  const b = await assertParity("blockrun_speech", { input: "abc", model: "elevenlabs/flash-v2.5", action: "speak" }, "base", "explicit");
  assert.equal(a.reserved, b.reserved);
  // video defaults to grok-imagine-video at its own 8s / 480p.
  const v = await assertParity("blockrun_video", { prompt: "x" }, "base", "defaults");
  const v2 = await assertParity("blockrun_video", { prompt: "x", model: "xai/grok-imagine-video", duration_seconds: 8, resolution: "480p" }, "base", "explicit");
  assert.equal(v.reserved, v2.reserved);
});

test("chat on Solana: claude-* with thinking is refused, and the quote says so", async () => {
  useRail("solana");
  resetLedger();
  confirmCalls = [];
  const args = { message: "think", model: "anthropic/claude-opus-5", thinking: { type: "enabled", budget_tokens: 2048 } };
  const q = await quote("blockrun_chat", args);
  assert.equal(q.structuredContent!.would_run, false);
  // The handler reserves and asks first, then refuses before any client is built.
  confirmApproves = true;
  try {
    const res = await callTool("blockrun_chat", args);
    assert.equal(res.isError, true);
    assert.ok(String(res.content[0].text).includes(String(q.structuredContent!.refused_reason)));
    assert.equal(networkCalls, 0);
  } finally {
    confirmApproves = false;
  }
  // Without thinking the same model takes the compat path, and is priced.
  await assertParity("blockrun_chat", { message: "hi", model: "anthropic/claude-opus-5" }, "solana", "claude without thinking");
});

test("free tools and free actions quote $0 with a reason", async () => {
  useRail("base");
  for (const [tool, args] of [
    ["wallet", { action: "status" }],
    ["models", {}],
    ["dex", { action: "search", query: "pepe" }],
    ["jobs", {}],
    ["blockrun_jobs", { job_id: "job_1" }],
    ["speech", { action: "voices" }],
    ["realface", { action: "init", name: "Ava" }],
    ["price", { action: "list", category: "crypto" }],
  ] as const) {
    const q = await quote(tool, args as Record<string, unknown>);
    assert.notEqual(q.isError, true, `${tool}: ${q.content[0].text}`);
    assert.equal(q.structuredContent!.free, true, tool);
    assert.equal(q.structuredContent!.estimate_usd, 0, tool);
    assert.equal(q.structuredContent!.max_usd, 0, tool);
    assert.ok(String(q.structuredContent!.free_reason).length > 0, tool);
  }
});

test("the budget answer is a read-only checkBudget: fits, remaining, and the refusal reason", async () => {
  useRail("base");
  resetLedger();
  confirmCalls = [];
  budget.limit = 1;
  budget.spent = 0.3;
  delegateAgent(budget, "bot", 0.25);
  const snapshot = () => JSON.stringify({ spent: budget.spent, calls: budget.calls, agents: [...budget.agents.entries()] });
  const before = snapshot();

  // $0.201 music (wallet rail) fits the session ($0.70 left) and the agent ($0.25 left).
  const fits = await quote("music", { prompt: "x" }, "bot");
  const b = fits.structuredContent!.budget as Record<string, unknown>;
  assert.equal(b.fits, true);
  assert.ok(Math.abs((b.session_remaining_usd as number) - 0.7) < 1e-9);
  assert.deepEqual(b.agent, { id: "bot", limit_usd: 0.25, remaining_usd: 0.25 });
  // The SDK/manual-402 ceiling is the tolerance, then capped by what is left.
  assert.equal(fits.structuredContent!.max_usd, quoteToleranceCeiling(MUSIC_COST));
  assert.equal(fits.structuredContent!.max_usd_within_budget, 0.25);

  // A default $0.402 grok clip fits the session but not the agent's $0.25:
  // refused, with checkBudget's own reason.
  const over = await quote("video", { prompt: "x" }, "bot");
  const ob = over.structuredContent!.budget as Record<string, unknown>;
  assert.equal(ob.fits, false);
  assert.match(String(ob.reason), /Agent "bot" budget \$0\.2500 would be exceeded/);
  assert.match(over.content[0].text, /does NOT fit/);

  // agent_id inside args counts too.
  const viaArgs = await quote("music", { prompt: "x", agent_id: "bot" });
  assert.deepEqual((viaArgs.structuredContent!.budget as { agent: unknown }).agent, { id: "bot", limit_usd: 0.25, remaining_usd: 0.25 });

  assert.equal(snapshot(), before, "quotes never change the ledger");
  assert.equal(confirmCalls.length, 0);
});

test("an unreadable BLOCKRUN_BUDGET_LIMIT is reported as the refusal it is", async () => {
  useRail("base");
  resetLedger();
  budget.invalidLimitEnv = "5 USD";
  try {
    const q = await quote("music", { prompt: "x" });
    const b = q.structuredContent!.budget as Record<string, unknown>;
    assert.equal(b.fits, false);
    assert.match(String(b.reason), /BLOCKRUN_BUDGET_LIMIT="5 USD"/);
    // A free call still fits.
    const free = await quote("price", { action: "price", category: "crypto", symbol: "BTC-USD" });
    assert.equal(free.structuredContent!.free, true);
  } finally {
    delete budget.invalidLimitEnv;
  }
});

test("the account rail has no signing ceiling and reads no wallet balance", async () => {
  useRail("account");
  try {
    balanceReads = 0;
    const q = await quote("video", { prompt: "x" });
    assert.equal(q.structuredContent!.max_usd, null);
    assert.equal(q.structuredContent!.rail, "account");
    assert.equal(q.structuredContent!.balance_usd, null);
    assert.equal(balanceReads, 0);
    assert.match(q.content[0].text, /No x402 on the account rail/);
    assert.match(String(q.structuredContent!.billing_note), /ACCEPTS the job/);
  } finally {
    delete process.env.BLOCKRUN_API_KEY;
    resetAuthCache();
  }
});

test("wallet rails read the balance; free calls skip it", async () => {
  useRail("base");
  balanceReads = 0;
  const q = await quote("music", { prompt: "x" });
  assert.equal(q.structuredContent!.balance_usd, 12.5);
  assert.equal(balanceReads, 1);
  await quote("price", { action: "price", category: "crypto", symbol: "BTC-USD" });
  assert.equal(balanceReads, 1, "a free call does not read the balance");
});

test("a slow or missing balance never holds the quote up", async () => {
  useRail("base");
  const quoteOn = (deps: Parameters<typeof registerQuoteTool>[2]) => {
    const local = new Map<string, Handler>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = { registerTool: (n: string, _c: unknown, h: Handler) => { local.set(n, h); }, server: { getClientCapabilities: () => ({}) } } as any;
    captureToolSchemas(s);
    registerMusicTool(s, budget);
    registerQuoteTool(s, budget, deps);
    return (args: Record<string, unknown>) => local.get("blockrun_quote")!({ tool: "music", args }, {});
  };
  const hung = quoteOn({ walletAddress: async () => "0xabc", balance: () => new Promise(() => {}), balanceTimeoutMs: 20 });
  const started = Date.now();
  const slow = await hung({ prompt: "x" });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(slow.structuredContent.balance_usd, null);
  assert.match(String(slow.structuredContent.balance_note), /did not answer within/);
  assert.equal(slow.structuredContent.estimate_usd, MUSIC_COST, "the quote itself is unaffected");

  const down = await quoteOn({ walletAddress: async () => "0xabc", balance: async () => null })({ prompt: "x" });
  assert.equal(down.structuredContent.balance_usd, null);
  assert.match(String(down.structuredContent.balance_note), /unavailable/);

  // No wallet yet: say so, and never create one to answer.
  let asked: string | null = null;
  const none = await quoteOn({ walletAddress: async (chain) => { asked = chain; return null; }, balance: async () => { throw new Error("must not read"); } })({ prompt: "x" });
  assert.equal(asked, "base");
  assert.equal(none.structuredContent.balance_usd, null);
  assert.match(String(none.structuredContent.balance_note), /No base wallet exists yet/);
});

test("the real address lookup never mints a wallet", async () => {
  const { existingWalletAddress } = await import("../src/utils/wallet.js");
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { homedir } = await import("node:os");
  useRail("base");
  // The suite's HOME is a fresh directory (test/_setup.ts) and nothing above
  // signs, so no wallet exists: the lookup must answer null and leave it so.
  // Keychain off: the OS keychain is per user, not per HOME, and this suite
  // must not read (or depend on) a developer's real BlockRun entry.
  process.env.BLOCKRUN_KEYCHAIN = "off";
  try {
    const session = join(homedir(), ".blockrun", ".session");
    const solanaSession = join(homedir(), ".blockrun", ".solana-session");
    assert.equal(existsSync(session), false, "precondition: no EVM wallet");
    assert.equal(await existingWalletAddress("base"), null);
    assert.equal(await existingWalletAddress("arc"), null);
    assert.equal(await existingWalletAddress("solana"), null);
    assert.equal(existsSync(session), false, "no EVM key file was written");
    assert.equal(existsSync(solanaSession), false, "no Solana key file was written");
  } finally {
    delete process.env.BLOCKRUN_KEYCHAIN;
  }
});

test("a wallet that cannot be READ is not reported as a wallet that does not exist", async () => {
  useRail("base");
  const local = new Map<string, Handler>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = { registerTool: (n: string, _c: unknown, h: Handler) => { local.set(n, h); }, server: { getClientCapabilities: () => ({}) } } as any;
  captureToolSchemas(s);
  registerMusicTool(s, budget);
  registerQuoteTool(s, budget, {
    walletAddress: async () => { throw new Error("could not read the wallet key from the OS keychain (User interaction is not allowed.)"); },
    balance: async () => { throw new Error("must not read a balance without an address"); },
  });
  const q = await local.get("blockrun_quote")!({ tool: "music", args: { prompt: "x" } }, {});
  const note = String(q.structuredContent.balance_note);
  assert.equal(q.structuredContent.balance_usd, null);
  assert.match(note, /Could not read the base wallet/);
  assert.match(note, /keychain/);
  assert.match(note, /do not create a new one/);
  assert.doesNotMatch(note, /No base wallet exists yet|creates one/);
  assert.equal(q.structuredContent.estimate_usd, MUSIC_COST, "the quote itself is unaffected");
});

test("per-tool billing notes say when the money moves", async () => {
  useRail("base");
  assert.match(String((await quote("video", { prompt: "x" })).structuredContent!.billing_note), /only when the finished video is returned/);
  assert.match(String((await quote("music", { prompt: "x" })).structuredContent!.billing_note), /only when a finished track is returned/);
  assert.match(String((await quote("chat", { message: "x" })).structuredContent!.billing_note), /worst case/);
  useRail("solana");
  assert.match(String((await quote("music", { prompt: "x" })).structuredContent!.billing_note), /ACCEPTS the job/);
  const refs = await quote("video", { prompt: "x", model: "bytedance/seedance-2.0-mini", reference_image_urls: ["https://example.com/a.png"] });
  // Reference media is account-rail only: on a wallet rail the quote refuses it, as the tool does.
  assert.equal(refs.structuredContent!.would_run, false);
  assert.match(String(refs.structuredContent!.refused_reason), /served only by the BlockRun account rail/);
});

test("invalid args name the field and return no estimate", async () => {
  useRail("base");
  const bad = await quote("video", { prompt: "x", resolution: "8K" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /resolution/);
  assert.equal(bad.structuredContent, undefined);
  const missing = await quote("blockrun_chat", {});
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /message/);
});

test("tool names: prefixed or bare; unknown and unregistered tools are refused", async () => {
  useRail("base");
  const a = await quote("blockrun_music", { prompt: "x" });
  const b = await quote("music", { prompt: "x" });
  const c = await quote("mcp__blockrun__blockrun_music", { prompt: "x" });
  assert.equal(a.structuredContent!.estimate_usd, b.structuredContent!.estimate_usd);
  assert.equal(c.structuredContent!.estimate_usd, b.structuredContent!.estimate_usd);
  const unknown = await quote("teleport", {});
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown tool/);
  // polymarket is not registered on this test server — as under --profile media.
  const absent = await quote("polymarket", { action: "positions" });
  assert.equal(absent.isError, true);
  assert.match(absent.content[0].text, /not enabled on this server/);
});

test("args may arrive as a JSON string", async () => {
  useRail("base");
  const q = await quote("music", JSON.stringify({ prompt: "x" }) as unknown as Record<string, unknown>);
  assert.equal(q.structuredContent!.estimate_usd, MUSIC_COST);
});

test.after(() => {
  globalThis.fetch = realFetch;
});
