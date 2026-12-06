// scripts/verify-prices.ts — run with: npm run verify:prices
//
// Compares every local cost estimator against what the LIVE gateway quotes, and
// the chat price table against the live model catalogue (see the sweep at the
// end — it is the only check that can see a model the table does NOT list).
//
// WHY: the estimators feed the budget gate. If one under-quotes, the gate
// reserves less than the call settles for and an agent walks past its cap; the
// ledger then under-counts the overrun too. Nothing else catches this, because
// the gateway can reprice at any time without an MCP release — the drift is
// silent, and by construction it appears in production, not in CI.
//
// This has already gone wrong three times in the same direction:
//   1. stale Surf tiers after the gateway went flat (Surf itself is gone since
//      2026-09-06 — kept in this list because the defect class is not),
//   2. the 402 body's `price` (the BASE) mistaken for what x402 charges,
//   3. round() instead of the gateway's ceil(), one micro short wherever a
//      x1.05 margin drifts in float.
//
// Probing is FREE: send a request with no payment header and the gateway
// answers 402 with the quote in the `payment-required` header. No USDC moves.
// Nothing here spends money — do not add a call that attaches a payment.
//
// The header is x402Version 2, so the field is `amount` (micro-USDC). v1's
// `maxAmountRequired` is absent; read that key and you get `null`, which reads
// as "free" rather than raising. Hence the explicit check below.
//
// THE ACCOUNT RAIL (api.blockrun.ai, Bearer key, no tx fee) CANNOT BE PROBED
// PER ROUTE. Probed 2026-09-13: with no credential, or an invalid one, every
// path answers 401 `invalid_api_key` — including GET /v1/models — and there is
// no dry-run or quote-only header. With a VALID key a paid route bills; that is
// the rail's whole design, and a script that attaches a real key to sixty
// routes is a script that spends. So the per-route rows below stay wallet-
// only, and the account rail is covered where it CAN be, for free: it prices
// chat "from this sheet by design" (blockrun's src/lib/models.ts), and the
// sheet is public at blockrun.ai/api/pricing. The catalogue sweep reads it as
// a third source. What this does NOT cover on the account rail: media, pm,
// modal, search, exa, phone — every non-chat estimator is verified on the
// wallet gateways only, and the account rail's ledger books whatever
// x-blockrun-cost-usd says (an overrun past the reserve is visible there, after
// the fact, not here). That is a known gap, not an oversight.
//
// EXIT CODES: 0 verified clean; 1 a confirmed under-reserve; 2 the run could
// not verify enough to say (see ./verify-prices-verdict.ts). 2 exists because
// this used to exit 0 with every row printing `?`.
import { estimateModalCost } from "../src/tools/modal.js";
import { estimatePhoneCost } from "../src/tools/phone.js";
import { estimateSearchCost } from "../src/tools/search.js";
import { estimateCost as estimateImageCost } from "../src/tools/image.js";
import { estimateExaCost } from "../src/tools/exa.js";
import { estimateChatCost, promptQuoteChars } from "../src/tools/chat.js";
import { anthropicCallCost } from "../src/tools/chat-anthropic.js";
import { estimateVideoCost } from "../src/tools/video.js";
import { MARKETS_PRICE_USD } from "../src/tools/markets.js";
import { musicCost } from "../src/tools/music.js";
import { soundEffectCost, speechCost } from "../src/tools/speech.js";
import { withTxFee } from "../src/utils/tx-fee.js";
import {
  CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN,
  CHAT_PLATFORM_FEE_PERCENT,
  CHAT_PRICE_PER_MTOKEN,
  DEFAULT_CHAT_PRICE,
  FREE_CHAT_MODELS,
  MODEL_TIERS,
  chatQuoteRateAt,
  chatRateAt,
} from "../src/utils/constants.js";
import { longContextSteps, platformFeePercentOf, verdict } from "./verify-prices-verdict.js";

// TWO gateways, and they do not agree. Base and Solana are separate deployments
// with separate env, and TRANSACTION_FEE_USD is env-overridable in the gateway —
// so the fee can move on one chain and not the other, silently.
//
// It already has. Probed 2026-08-07, every comparable route: Base charges
// base + $0.001, Solana charges base + $0.000. Solana adds no transaction fee at
// all. `blockrun_wallet action:"chain"` lets one agent switch chains mid-session,
// so "the price" is not a single number until those two agree.
//
// This script probed ONLY Base until now, which means the divergence was
// invisible to the one tool whose entire job is catching price drift — the same
// shape of gap as a marketplace check that never looked at the skills directory.
// Direction matters for severity: Solana cheaper means we over-reserve there
// (safe). Solana DEARER would mean every estimator under-reserves for Solana
// users, which is a release blocker exactly like a Base shortfall.
const BASE = "https://blockrun.ai/api/v1/";
const SOL = "https://sol.blockrun.ai/api/v1/";
// Circle's Arc: the same EVM key pays there (utils/wallet.ts ARC_API_URL), and
// it is a separate deployment that reprices on its own (2026-12-01). Every
// estimator is built off Base, and since 0.56.6 every SDK-driven path signs at
// most the estimate plus the quote tolerance (utils/budget.ts,
// maxCostPerCallFor) — so a route dearer on Arc than the reserve is not only an
// under-reserve, it is one tolerance step from a hard refusal. Probed like
// Solana: unpaid, no payment header, the quote read off the 402.
const ARC = "https://arc.blockrun.ai/api/v1/";
// The public price sheet the ACCOUNT rail bills chat from (see the header).
// Free, unauthenticated, and not the /v1/models population: it carries the
// hidden-but-served SKUs that the catalogue omits, which is exactly the set
// api.blockrun.ai settled at $0 for a week because nothing priced them (#516).
const ACCOUNT_SHEET = "https://blockrun.ai/api/pricing";
// The account rail's OWN catalogue. Only its `platform_fee_percent` is read:
// the sheet above carries Base's x402 fee (chatPlatformFeePercent 5), which the
// enterprise ledger ignores (blockrun PF-9) — this is where api.blockrun.ai
// says what it adds, and the account-rail ledgers assume 0.
const ACCOUNT_CATALOGUE = "https://api.blockrun.ai/v1/models";

type Probe = {
  label: string;
  path: string;
  body?: unknown; // present => POST
  expected: number; // what our estimator reserves
  // What it reserves on Arc, when that differs (search still bills per source there).
  arcExpected?: number;
  // Some estimators reserve a deliberate worst-case (blockrun_chat cannot know
  // which model a tier will settle on until after the call). For those, over-
  // reserving is the design, not drift — but under-reserving is still a bug.
  allowOver?: boolean;
  // A combination the CLIENT refuses before payment, probed to check that the
  // gateway refuses it too. An unpaid 4xx with no 402 is the expected answer
  // and counts as verified, not unreachable; a quote is the finding — the
  // gateway sells a tier this client's guard says it cannot render.
  expectRefused?: boolean;
};

type Quote = { usd: number; description?: string };

// A probe that THROWS (reset, DNS, TLS, a gateway that accepts the socket and
// never answers) is an unreachable ROW, not a crash: uncaught it rejected the
// top-level await and Node exited 1 — the "confirmed under-reserve" code — with
// none of the verdict lines printed (round 4b). Bounded so a hung gateway
// cannot stall the release gate for undici's five-minute headers timeout.
const PROBE_TIMEOUT_MS = 30_000;

async function quote(host: string, path: string, body?: unknown): Promise<Quote | string> {
  let res: Response;
  try {
    res = await fetch(host + path, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error ? (err.name === "TimeoutError" ? `no answer in ${PROBE_TIMEOUT_MS / 1000}s` : err.message) : String(err);
    return `unreachable (${why})`;
  }
  const header = res.headers.get("payment-required");
  if (!header) return `no 402 (HTTP ${res.status})`;
  let parsed: { accepts?: Array<{ amount?: string; extra?: { description?: string } }>; resource?: { description?: string } };
  try {
    parsed = JSON.parse(Buffer.from(header.trim(), "base64").toString("utf8"));
  } catch {
    return "undecodable payment-required header";
  }
  const raw = parsed.accepts?.[0]?.amount;
  if (raw === undefined) return "no `amount` in accepts[0] (x402 version changed?)";
  const micro = Number(raw);
  if (!Number.isFinite(micro)) return `unparseable amount: ${String(raw)}`;
  // The 402 also says WHAT is being sold ("Sora 2 video generation (4s)"). Both
  // gateways carry it — Base under `resource`, Solana under accepts[0].extra —
  // and it is how a quote for a substituted model is told apart from a reprice.
  const description = parsed.resource?.description ?? parsed.accepts?.[0]?.extra?.description;
  return { usd: micro / 1e6, description };
}

/** Strip the duration suffix so "Sora 2 video generation (4s)" and "(8s)" compare equal. */
function product(description: string | undefined): string | undefined {
  return description?.replace(/\s*\(\d+s\)\s*$/i, "").trim().toLowerCase() || undefined;
}

const PROBES: Probe[] = [
  // Flat-rate routes.
  { label: "pm/polymarket/markets", path: "pm/polymarket/markets", expected: MARKETS_PRICE_USD },
  { label: "pm/kalshi/markets", path: "pm/kalshi/markets", expected: MARKETS_PRICE_USD },
  { label: "pm/markets/search", path: "pm/markets/search?q=election", expected: MARKETS_PRICE_USD },

  // Body-priced: modal bills off gpu + timeout, NOT the path. A 24h H100 is
  // $216 upfront and non-refundable — the case that made this script exist.
  { label: "modal create {} (flat)", path: "modal/sandbox/create", body: {}, expected: estimateModalCost("sandbox/create", {}) },
  { label: "modal create T4 300s", path: "modal/sandbox/create", body: { timeout: 300, gpu: "T4" }, expected: estimateModalCost("sandbox/create", { timeout: 300, gpu: "T4" }) },
  { label: "modal create CPU 1h", path: "modal/sandbox/create", body: { timeout: 3600 }, expected: estimateModalCost("sandbox/create", { timeout: 3600 }) },
  { label: "modal create H100 1h", path: "modal/sandbox/create", body: { timeout: 3600, gpu: "H100" }, expected: estimateModalCost("sandbox/create", { timeout: 3600, gpu: "H100" }) },
  { label: "modal create H100 24h", path: "modal/sandbox/create", body: { timeout: 86400, gpu: "H100" }, expected: estimateModalCost("sandbox/create", { timeout: 86400, gpu: "H100" }) },
  { label: "modal exec", path: "modal/sandbox/exec", body: { sandbox_id: "x", command: ["echo"] }, expected: estimateModalCost("sandbox/exec", {}) },

  // Count-priced: search bills per RESULT, and the fee applies once.
  { label: "search max_results=10", path: "search", body: { query: "t", sources: ["web"], max_results: 10 }, expected: estimateSearchCost({ query: "t", sources: ["web"], max_results: 10 }), arcExpected: estimateSearchCost({ query: "t", sources: ["web"], max_results: 10 }, "arc") },
  { label: "search max_results=20", path: "search", body: { query: "t", sources: ["web"], max_results: 20 }, expected: estimateSearchCost({ query: "t", sources: ["web"], max_results: 20 }), arcExpected: estimateSearchCost({ query: "t", sources: ["web"], max_results: 20 }, "arc") },

  { label: "phone/lookup", path: "phone/lookup?phone_number=%2B15555550100", expected: estimatePhoneCost("phone/lookup", true) },
  { label: "phone/lookup/fraud", path: "phone/lookup/fraud?phone_number=%2B15555550100", expected: estimatePhoneCost("phone/lookup/fraud", true) },
  { label: "phone/numbers/list", path: "phone/numbers/list", expected: estimatePhoneCost("phone/numbers/list", false) },

  // Routes with no exported estimator: pin the documented figure instead, so a
  // gateway reprice still trips this gate rather than only the skill docs.
  { label: "exa/search", path: "exa/search?query=t", expected: withTxFee(0.01) },
  { label: "defillama/protocols", path: "defillama/protocols", expected: withTxFee(0.005) },
  { label: "rpc/ethereum (single)", path: "rpc/ethereum", body: { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }, expected: withTxFee(0.002) },

  // ---- PARAMETERIZED routes ----
  // The flat routes above were always covered exactly (20/20), and every one of
  // the pricing defects found in the 0.32.3 audit was on a route whose price
  // depends on an ARGUMENT. That was the structural gap behind five separate
  // bugs, so the size/count/length axes are pinned here too.

  // Image: the tier boundary is per-model. A single >1024 rule billed a 2048
  // nano-banana-pro render at the 4096 price (49% over) and wrote it to the
  // ledger verbatim.
  ...(["1024x1024", "2048x2048", "4096x4096"].map((size) => ({
    label: `image nano-pro ${size}`,
    path: "images/generations",
    body: { model: "google/nano-banana-pro", prompt: "a cube", size },
    expected: estimateImageCost("google/nano-banana-pro", size), arcExpected: estimateImageCost("google/nano-banana-pro", size, "arc"),
  }))),
  // Audio (added 2026-12-02 with the 5% markup removal): these three manual-402
  // routes were never probed here, and music had been reserving $0.1595
  // against a $0.20 charge on every rail. Speech is priced from the input, so
  // pin a length on each per-character model and on Seed Audio's per-second rate.
  { label: "speech flash-v2.5 1k chars", path: "audio/speech", body: { model: "elevenlabs/flash-v2.5", input: "x".repeat(1000), voice: "sarah", response_format: "mp3" }, expected: speechCost("elevenlabs/flash-v2.5", "x".repeat(1000)), arcExpected: speechCost("elevenlabs/flash-v2.5", "x".repeat(1000), "arc") },
  { label: "speech multilingual-v2 5k chars", path: "audio/speech", body: { model: "elevenlabs/multilingual-v2", input: "x".repeat(5000), voice: "sarah", response_format: "mp3" }, expected: speechCost("elevenlabs/multilingual-v2", "x".repeat(5000)), arcExpected: speechCost("elevenlabs/multilingual-v2", "x".repeat(5000), "arc") },
  { label: "speech v3 short (floor)", path: "audio/speech", body: { model: "elevenlabs/v3", input: "hello", voice: "sarah", response_format: "mp3" }, expected: speechCost("elevenlabs/v3", "hello"), arcExpected: speechCost("elevenlabs/v3", "hello", "arc") },
  { label: "speech seed-audio 1k chars", path: "audio/speech", body: { model: "bytedance/seed-audio-1.0", input: "x".repeat(1000), response_format: "mp3" }, expected: speechCost("bytedance/seed-audio-1.0", "x".repeat(1000)), arcExpected: speechCost("bytedance/seed-audio-1.0", "x".repeat(1000), "arc") },
  { label: "sound effect", path: "audio/sound-effects", body: { model: "elevenlabs/sound-effects", text: "rain on a tin roof", response_format: "mp3" }, expected: soundEffectCost(), arcExpected: soundEffectCost("arc") },
  { label: "music minimax-2.5+", path: "audio/generations", body: { model: "minimax/music-2.5+", prompt: "lofi", instrumental: true }, expected: musicCost("base"), arcExpected: musicCost("arc") },
  // Lyria (added 2026-12-03): flat per song at the vendor list price. Arc does
  // not serve it, so its Arc column reads "not served" (musicPreflight refuses
  // it there before quoting); the wallet reserve still stands as arcExpected.
  { label: "music lyria-3.5", path: "audio/generations", body: { model: "google/lyria-3.5", prompt: "lofi", instrumental: true }, expected: musicCost("base", "google/lyria-3.5"), arcExpected: musicCost("arc", "google/lyria-3.5") },
  { label: "music lyria-3-clip", path: "audio/generations", body: { model: "google/lyria-3-clip", prompt: "lofi", instrumental: true }, expected: musicCost("base", "google/lyria-3-clip"), arcExpected: musicCost("arc", "google/lyria-3-clip") },
  // ElevenLabs Music v2.5 (added 2026-12-03): per SECOND of the requested
  // duration_seconds, so pin both ends of the price surface — the gateway's
  // default length and the 240 s ceiling. Not served on Arc (musicPreflight
  // refuses it there); the wallet reserve stands as arcExpected.
  ...([30, 240] as const).map((seconds) => ({
    label: `music elevenlabs-v2.5 ${seconds}s`,
    path: "audio/generations",
    body: { model: "elevenlabs/music-v2.5", prompt: "lofi", instrumental: true, duration_seconds: seconds },
    expected: musicCost("base", "elevenlabs/music-v2.5", seconds), arcExpected: musicCost("arc", "elevenlabs/music-v2.5", seconds),
  })),
  { label: "image gpt-image-2 1024", path: "images/generations", body: { model: "openai/gpt-image-2", prompt: "a cube", size: "1024x1024" }, expected: estimateImageCost("openai/gpt-image-2", "1024x1024"), arcExpected: estimateImageCost("openai/gpt-image-2", "1024x1024", "arc") },
  // nano-banana-2 is 1024-only upstream (the gateway 400s any other size), so a
  // single probe covers its whole price surface.
  { label: "image nano-banana-2 1024", path: "images/generations", body: { model: "google/nano-banana-2", prompt: "a cube", size: "1024x1024" }, expected: estimateImageCost("google/nano-banana-2", "1024x1024"), arcExpected: estimateImageCost("google/nano-banana-2", "1024x1024", "arc") },
  // Added 2026-11-24 with their rows. Same shape as nano-banana-2: 1024-only
  // (every other size is a 400 before any payment), so one probe each is the
  // whole price surface. Edits quote the same figure on /images/image2image.
  ...(["google/nano-banana-2-lite", "google/nano-banana-2.1"] as const).map((model) => ({
    label: `image ${model.slice(model.indexOf("/") + 1)} 1024`,
    path: "images/generations",
    body: { model, prompt: "a cube", size: "1024x1024" },
    expected: estimateImageCost(model, "1024x1024"), arcExpected: estimateImageCost(model, "1024x1024", "arc"),
  })),
  // Added 2026-10-20 with their rows: the 2.5 pair at both size tiers (flat
  // across quality, $0.28 / $0.56), Grok Imagine 2.0, and the Pro row that
  // had sat at $0.07 for six weeks after the gateway cut it to $0.05.
  ...([
    ["openai/gpt-image-2.5-flare", "1024x1024"],
    ["openai/gpt-image-2.5-flare", "1536x1024"],
    ["openai/gpt-image-2.5-sunburst", "1024x1024"],
    ["openai/gpt-image-2.5-sunburst", "1024x1536"],
    ["xai/grok-imagine-image-2.0", "1024x1024"],
    ["xai/grok-imagine-image-pro", "1024x1024"],
  ] as const).map(([model, size]) => ({
    label: `image ${model.slice(model.indexOf("/") + 1)} ${size}`,
    path: "images/generations",
    body: { model, prompt: "a cube", size },
    expected: estimateImageCost(model, size), arcExpected: estimateImageCost(model, size, "arc"),
  })),
  // Seedream's tier is keyed on min(w,h), not max: 2048x1024 must bill BASE
  // while 2048x2048 bills the large tier. Pin the boundary from both sides.
  ...(["1024x1024", "2048x1024", "2048x2048"].map((size) => ({
    label: `image seedream-5-pro ${size}`,
    path: "images/generations",
    body: { model: "bytedance/seedream-5-pro", prompt: "a cube", size },
    expected: estimateImageCost("bytedance/seedream-5-pro", size), arcExpected: estimateImageCost("bytedance/seedream-5-pro", size, "arc"),
  }))),

  // Video: the single most expensive call the MCP can make, and until 0.38.0 the
  // only paid estimator this script never probed — the Seedance table sat 30-40%
  // above the gateway for weeks because nothing checked it. Priced per model AND
  // per second, so pin both axes: each model at its own default, plus the length
  // ceilings (2.5 goes to 30s, where a stale rate is 6x the money of a 5s clip).
  // Resolution is the third axis and the steepest: 4K is 9x the 720p token rate,
  // so a table that only knows 720p is 9x short on the most expensive call here.
  ...([
    ["xai/grok-imagine-video", undefined, undefined],
    ["xai/grok-imagine-video", undefined, "720p"],
    ["xai/grok-imagine-video", 15, "720p"],
    ["xai/grok-imagine-video-1.5", undefined, undefined],
    ["xai/grok-imagine-video-1.5", undefined, "720p"],
    ["xai/grok-imagine-video-1.5", undefined, "1080p"],
    ["xai/grok-imagine-video-1.5", 15, "1080p"],
    ["bytedance/seedance-1.5-pro", undefined, undefined],
    ["bytedance/seedance-1.5-pro", 12, undefined],
    ["bytedance/seedance-1.5-pro", undefined, "480p"],
    ["bytedance/seedance-2.0-mini", undefined, undefined],
    ["bytedance/seedance-2.0-mini", 15, undefined],
    ["bytedance/seedance-2.0-mini", undefined, "480p"],
    ["bytedance/seedance-2.0-fast", undefined, undefined],
    ["bytedance/seedance-2.0", undefined, undefined],
    ["bytedance/seedance-2.0", 15, undefined],
    ["bytedance/seedance-2.0", undefined, "1080p"],
    ["bytedance/seedance-2.0", undefined, "4K"],
    ["bytedance/seedance-2.5", undefined, undefined],
    ["bytedance/seedance-2.5", 30, undefined],
    // A combination the client-side guard REFUSES, probed anyway because a
    // guard is a claim about the gateway and this is the only thing checking
    // it. The gateway used to QUOTE 2.5@1080p ($3.55) even though token360
    // rejected it at submit (probed 2026-08-07); blockrun PR #353 deployed and
    // since 2026-09-15 the probe answers 400 with no 402 — the guard is
    // vindicated, and the row is marked so that answer reads as verified
    // rather than as an unreachable route. (2.0@360p left the matrix: 360p is
    // out of the schema for every model and out of this client's enum, so the
    // estimator now throws on it — it can no longer even be expressed from
    // here.)
    ["bytedance/seedance-2.5", undefined, "1080p", true],
    // Each model probed at (or near) its ceiling and floor tier, so a gateway
    // whose capability surface diverges from SEEDANCE_RESOLUTIONS — in either
    // direction — shows up here as `no 402` or a price mismatch. 1.5-pro@1080p
    // was the only above-720p schema tier with no live pin anywhere until the
    // 0.39.0 review probed it: charge $0.797311 vs reserve $0.798311.
    ["bytedance/seedance-1.5-pro", undefined, "1080p"],
    ["bytedance/seedance-2.0-fast", undefined, "480p"],
    ["bytedance/seedance-2.5", undefined, "480p"],
    ["bytedance/seedance-2.0", undefined, "480p"],
    // NOT probed here, and not probeable here: the reference-media surcharge.
    // Both wallet gateways refuse reference_image_urls / reference_videos /
    // reference_audios with a 400 before quoting (blockrun#728, sol#374), so
    // this script — which only speaks to blockrun.ai and sol.blockrun.ai — can
    // never see a 402 that carries it. The reference term in estimateVideoCost
    // is pinned instead against the gateway's own arithmetic in
    // test/video-reference-media.test.ts, whose constants come from the
    // token360 measurement in blockrun#730. A green run here does NOT mean the
    // surcharge was verified.
  ] as Array<[string, number | undefined, string | undefined, boolean?]>).map(([model, seconds, resolution, expectRefused]) => ({
    label: `video ${model.split("/")[1]}${seconds ? ` ${seconds}s` : ""}${resolution ? ` ${resolution}` : ""}`,
    path: "videos/generations",
    ...(expectRefused ? { expectRefused: true } : {}),
    body: {
      model,
      prompt: "a cube rotating",
      ...(seconds ? { duration_seconds: seconds } : {}),
      ...(resolution ? { resolution } : {}),
    },
    expected: estimateVideoCost(model, seconds, resolution),
    arcExpected: estimateVideoCost(model, seconds, resolution, {}, "arc"),
  })),

  // Exa: priced PER URL. The gateway ignores the query string when routing, so
  // `contents?x=1` must price identically to `contents`.
  { label: "exa/contents x1", path: "exa/contents", body: { urls: ["https://example.com"] }, expected: estimateExaCost("contents", { urls: ["https://example.com"] }) },
  { label: "exa/contents x25", path: "exa/contents", body: { urls: Array.from({ length: 25 }, (_, i) => `https://example.com/${i}`) }, expected: estimateExaCost("contents", { urls: Array.from({ length: 25 }, (_, i) => `https://example.com/${i}`) }) },

  // Chat: priced on INPUT tokens too. Reserving off max_tokens alone left a
  // 100k-word prompt 11.4x short. Over-reserving is intended here (the tier's
  // settling model is unknown up front); under-reserving is not.
  ...([1_000, 100_000].map((chars) => {
    const message = "word ".repeat(Math.round(chars / 5));
    return {
      label: `chat balanced ${chars / 1000}k chars`,
      path: "chat/completions",
      body: { model: "openai/gpt-5.6-terra", messages: [{ role: "user", content: message }], max_tokens: 1024 },
      expected: estimateChatCost(1024, "balanced", undefined, undefined, promptQuoteChars(message)),
      allowOver: true,
    };
  })),

  // ONE ROW PER TIER, probed at that tier's most expensive MEMBER — the model
  // the routing loop can fall through to and settle at.
  //
  // This script probed only `balanced`/gpt-5.6-terra for four releases, which is
  // precisely why nothing caught the reserve going 9.9x short on gpt-5.4-pro
  // (mode:"powerful") or 2.46x on gemini-3.5-flash (mode:"fast", after 0.40.0
  // recorded its 3x reprice without moving the estimator). A tier whose primary
  // is cheap can still settle expensive; a tier table and a price table that
  // drift apart are invisible until an invoice says otherwise.
  ...([
    ["powerful", "openai/gpt-5.4-pro"],
    ["reasoning", "anthropic/claude-opus-5"], // gpt-5.6-sol cut to $4/$20 2026-08-21
    ["coding", "anthropic/claude-opus-5"],
    ["fast", "google/gemini-3.6-flash"], // gemini-3.5-flash until its 2026-11-24 retirement
    ["glm", "zai/glm-5.2"],
    ["cheap", "deepseek/deepseek-v4-pro"],
  ] as Array<[string, string]>).map(([mode, worstMember]) => {
    const message = "word ".repeat(20_000); // 100k chars
    return {
      label: `chat ${mode} 100k (${worstMember.split("/")[1]})`,
      path: "chat/completions",
      body: { model: worstMember, messages: [{ role: "user", content: message }], max_tokens: 1024 },
      expected: estimateChatCost(1024, mode, undefined, undefined, promptQuoteChars(message)),
      allowOver: true,
    };
  }),

  // Every model priced ABOVE the $5/$30 default an unknown model falls back to
  // (gpt-5.4-pro is the `powerful` row above). Reachable as an explicit
  // `model`, where no tier bound applies at all. This list is hand-written, and
  // that is exactly how gpt-6-astra and claude-fable-5.1 sat unprobed for weeks
  // after landing at $10/$50 — the catalogue sweep below is what catches the
  // next one; this list only pins the reserve for the ones already known.
  //
  // Plus the ids whose QUOTE carries more than rate x tokens, which the
  // catalogue cannot show: gpt-6.2-astra/-sol price every input token at the
  // cache-write rate (CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN) and grok-4.7 is
  // quoted 2,000 reasoning tokens past max_tokens (Base only). gpt-6-astra
  // above doubles as the canary for the gateway widening the cache-write set
  // to the rest of GPT-5.6+, which publish the same 1.25x write column.
  ...([
    "openai/gpt-5.5-pro", "openai/gpt-5.2-pro", "openai/o1", "anthropic/claude-fable-5", "openai/gpt-6-astra", "anthropic/claude-fable-5.1",
    "openai/gpt-6.2-astra", "anthropic/claude-fable-5.2", "openai/gpt-6.2-sol", "xai/grok-4.7",
  ].map((model) => {
    const message = "word ".repeat(20_000);
    return {
      label: `chat explicit ${model.split("/")[1]} 100k`,
      path: "chat/completions",
      body: { model, messages: [{ role: "user", content: message }], max_tokens: 1024 },
      expected: estimateChatCost(1024, undefined, model, undefined, promptQuoteChars(message)),
      allowOver: true,
    };
  })),
  // VISION. The gateway quotes each image at a fixed 1,000 tokens (x1.2), on
  // both routes, whatever its size; the reserve used to count an image_url at
  // its ~80-char JSON, so claude-opus-5 with four images was refused unsigned
  // once the reserve became the SDK's signing ceiling. Probed on both routes:
  // /v1/chat/completions (Solana's path for claude-*, every rail's for the
  // rest) and /v1/messages (Base's native path). URL images: the quote is
  // computed before payment and never fetches them.
  ...["anthropic/claude-opus-5", "anthropic/claude-sonnet-5"].flatMap((model) => [4, 10].flatMap((n) => {
    const images = Array.from({ length: n }, (_, i) => `https://example.com/photos/product-${i}.jpg`);
    const history = [{ role: "user", content: [{ type: "text", text: "Compare these product photos." }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))] }];
    const expected = estimateChatCost(1024, undefined, model, undefined, promptQuoteChars("Which is best?", undefined, history));
    const short = model.split("/")[1];
    return [
      {
        label: `chat ${short} + ${n} images`,
        path: "chat/completions",
        body: { model, max_tokens: 1024, messages: [...history, { role: "user", content: "Which is best?" }] },
        expected,
        allowOver: true,
      },
      {
        label: `messages ${short} + ${n} images`,
        path: "messages",
        body: {
          model,
          max_tokens: 1024,
          messages: [
            { role: "user", content: [{ type: "text", text: "Compare these product photos." }, ...images.map((url) => ({ type: "image", source: { type: "url", url } }))] },
            { role: "user", content: "Which is best?" },
          ],
        },
        expected,
        allowOver: true,
      },
    ];
  })),
];

const EPSILON = 1e-9;
let short = 0;
let over = 0;
let unreachable = 0;
// Cross-chain accounting, kept separate from the estimator verdict above: these
// say the two GATEWAYS disagree, not that a local estimator is wrong.
// TWO different questions, kept apart because they come apart on any probe with
// allowOver. Conflating them made the sweep cry wolf: after the chat estimators
// were rebuilt on real per-model rates (0.40.1) they reserve well above BOTH
// chains, yet 11 chat rows still tripped the blocker purely for being dearer on
// Solana than on Base — a pricing-policy fact, not a budget-safety one. A gate
// that fails on something safe is a gate people learn to ignore.
let solShort = 0; // reserve < what SOLANA charges -> genuine under-reserve, blocker
let solDearer = 0; // Solana dearer than Base but still covered -> policy note only
let solCheaper = 0; // Solana charges LESS than Base -> safe, but the docs quote one number
let solMissing = 0; // route not served on Solana at all
let solSubstituted = 0; // Solana quotes a DIFFERENT product than Base for the same request
const solNotes: string[] = [];
const solSubstitutions: string[] = [];
let arcShort = 0; // reserve < what ARC charges -> genuine under-reserve, blocker
let arcCovered = 0; // Arc quoted and the reserve covers it
let arcMissing = 0; // route not served on Arc (or not quotable unpaid)
const arcNotes: string[] = [];

console.log(`Verifying ${PROBES.length} routes against live 402 quotes on Base, Solana and Arc (free — no payment attached)\n`);

for (const probe of PROBES) {
  // All chains at once so adding a gateway costs no wall-clock.
  const [liveQ, solQ, arcQ] = await Promise.all([
    quote(BASE, probe.path, probe.body),
    quote(SOL, probe.path, probe.body),
    quote(ARC, probe.path, probe.body),
  ]);
  // Arc first and on its own: direction only, like Solana. The reserve (built
  // off Base) has to cover what Arc charges, or an agent on Arc is under-
  // reserved and, past the tolerance, refused outright.
  if (!probe.expectRefused) {
    if (typeof arcQ === "string") {
      arcMissing++;
      arcNotes.push(`${probe.label}: Arc ${arcQ}`);
    } else if (arcQ.usd - (probe.arcExpected ?? probe.expected) > EPSILON) {
      arcShort++;
      arcNotes.push(`BLOCKER ${probe.label}: Arc charges $${arcQ.usd.toFixed(6)} but we reserve only $${(probe.arcExpected ?? probe.expected).toFixed(6)}${arcQ.description ? ` ("${arcQ.description}")` : ""}`);
    } else {
      arcCovered++;
    }
  }
  if (probe.expectRefused) {
    // The guard says this cannot render; the gateway is expected to refuse
    // it unpaid. Either side quoting it is the finding, on whichever chain.
    const refused = (q: Quote | string) => typeof q === "string" && /no 402 \(HTTP 4\d\d\)/.test(q);
    // A 5xx, an undecodable header or a thrown probe is neither a refusal nor
    // a quote: the row was not verified. Tally it as such rather than as "the
    // gateway sells it" (round 4b).
    const unverified = (q: Quote | string) => typeof q === "string" && !refused(q);
    if (unverified(liveQ) || unverified(solQ)) {
      console.log(`  ?  ${probe.label.padEnd(26)} ${[unverified(liveQ) ? `Base ${liveQ}` : "", unverified(solQ) ? `Solana ${solQ}` : ""].filter(Boolean).join("; ")}`);
      unreachable++;
    } else if (refused(liveQ) && refused(solQ)) {
      console.log(`  ✓  ${probe.label.padEnd(26)} refused unpaid on both gateways, as the client-side guard expects`);
    } else {
      const sold = [
        !refused(liveQ) ? `Base ${typeof liveQ === "string" ? liveQ : `quotes $${liveQ.usd.toFixed(6)}`}` : "",
        !refused(solQ) ? `Solana ${typeof solQ === "string" ? solQ : `quotes $${solQ.usd.toFixed(6)}`}` : "",
      ].filter(Boolean).join("; ");
      console.log(`  !  ${probe.label.padEnd(26)} the client refuses this tier but the gateway does not: ${sold} — the guard still blocks it before payment`);
    }
    continue;
  }
  const live = typeof liveQ === "string" ? liveQ : liveQ.usd;
  const solLive = typeof solQ === "string" ? solQ : solQ.usd;
  const liveProduct = typeof liveQ === "string" ? undefined : product(liveQ.description);
  const solProduct = typeof solQ === "string" ? undefined : product(solQ.description);

  // Compare the chains before judging the estimator, so a Solana-only problem is
  // still reported when the Base probe itself is unreachable.
  let solTag = "";
  if (typeof solLive === "string") {
    solMissing++;
    solTag = "  [sol: not served]";
    solNotes.push(`${probe.label}: Solana ${solLive}`);
  } else if (
    typeof live === "number" && liveProduct && solProduct && liveProduct !== solProduct &&
    // A different label alone is not a substitution — the Solana gateway writes
    // longer marketing descriptions for the same route (rpc/ethereum: 40 words
    // vs Base's 5, same $0.002). Substitution is a different label AND a price
    // materially ABOVE Base for the same request; a cheaper Solana row falls
    // through to the deliberate-pricing branch below.
    solLive - live > Math.max(EPSILON, 0.25 * live)
  ) {
    // Not a price for the same thing. Found 2026-09-08: sol.blockrun.ai (a
    // separate deployment that can lag Base) did not know azure/sora-2 and
    // quoted "Seedance 2.0 Pro video generation (5s)" at $1.135480 in its
    // place. That is a gateway bug to report, not an estimator gap to paper
    // over by reserving the substitute's price — and since 0.49.0 every
    // manual-402 tool refuses a quote this far off the published rate before
    // signing (assertQuoteNearEstimate), nothing can be charged for it. Loud,
    // but not a release blocker for this repo.
    solSubstituted++;
    const guarded = /^(videos|images)\//.test(probe.path);
    solTag = `  [sol: quotes a DIFFERENT product — "${typeof solQ === "string" ? "" : solQ.description}" at $${solLive.toFixed(6)}; ${guarded ? "the tool refuses it unsigned" : "NOT guarded — this tool reserves the Base figure"}]`;
    solSubstitutions.push(`${probe.label}: Base sells "${typeof liveQ === "string" ? "" : liveQ.description}" at $${live.toFixed(6)}, Solana sells "${typeof solQ === "string" ? "" : solQ.description}" at $${solLive.toFixed(6)}`);
  } else if (typeof live === "number") {
    const chainDelta = solLive - live;
    if (chainDelta > EPSILON) {
      // Solana dearer than Base. Severity depends on whether OUR RESERVE still
      // covers the Solana charge — an agent can switch chains mid-session while
      // every estimator is built off Base, so the reserve is the thing that has
      // to hold. Uncovered is a release blocker; covered is a note for the
      // pricing owner (see the policy paragraph printed below).
      if (solLive - probe.expected > EPSILON) {
        solShort++;
        solTag = `  [sol: $${solLive.toFixed(6)} DEARER by $${chainDelta.toFixed(6)} — RESERVE $${probe.expected.toFixed(6)} DOES NOT COVER IT]`;
        solNotes.push(`BLOCKER ${probe.label}: Solana charges $${solLive.toFixed(6)} but we reserve only $${probe.expected.toFixed(6)}`);
      } else {
        solDearer++;
        solTag = `  [sol: $${solLive.toFixed(6)} dearer by $${chainDelta.toFixed(6)}, covered by the reserve]`;
        solNotes.push(`${probe.label}: Solana charges $${solLive.toFixed(6)} vs Base $${live.toFixed(6)} (reserve $${probe.expected.toFixed(6)} covers it)`);
      }
    } else if (chainDelta < -EPSILON) {
      solCheaper++;
      solTag = `  [sol: $${solLive.toFixed(6)}, -$${(-chainDelta).toFixed(6)}]`;
    }
  }

  if (typeof live === "string") {
    console.log(`  ?  ${probe.label.padEnd(26)} ${live}${solTag}`);
    unreachable++;
    continue;
  }
  const delta = probe.expected - live;
  if (delta < -EPSILON) {
    // The only genuinely dangerous direction: we reserve less than we pay.
    console.log(`  ✗  ${probe.label.padEnd(26)} reserve $${probe.expected} < charge $${live}  UNDER-RESERVES by $${(-delta).toFixed(6)}${solTag}`);
    short++;
  } else if (probe.allowOver && delta >= -EPSILON) {
    console.log(`  ✓  ${probe.label.padEnd(26)} $${live}  (reserve $${probe.expected.toFixed(6)}, intentionally conservative)${solTag}`);
  } else if (delta > 0.001) {
    console.log(`  !  ${probe.label.padEnd(26)} reserve $${probe.expected} > charge $${live}  over-reserves by $${delta.toFixed(6)}${solTag}`);
    over++;
  } else {
    // Print the cushion even when it is inside tolerance. Every route currently
    // over-reserves by exactly the TRANSACTION_FEE_USD gap (local 0.002 vs the
    // gateway's 0.001), and that gap IS the safety margin — a `✓ exact` that
    // hides it means the day the fee moves again, the sweep goes from silently
    // fine to silently short with no visible change in between.
    console.log(`  ✓  ${probe.label.padEnd(26)} $${live}${delta > 1e-9 ? `  (+$${delta.toFixed(6)} cushion)` : ""}${solTag}`);
  }
}

console.log(
  `\n${short} under-reserving, ${over} over-reserving, ${unreachable} unreachable, ` +
    `${PROBES.length - short - over - unreachable} exact`,
);
// The unreachable verdict is printed once, at the end, by verdict() — with the
// exit code it now carries.

console.log(
  `Solana: ${solShort} under-reserved (BLOCKER), ${solDearer} dearer than Base but covered, ${solCheaper} cheaper, ${solMissing} not served, ${solSubstituted} substituted`,
);
if (solSubstituted) {
  console.log("  GATEWAY BUG — Solana quotes a different, dearer product than Base for the same request. blockrun_video");
  console.log("  and blockrun_image refuse such a quote before signing (assertQuoteNearEstimate); report it to the gateway owner:");
  for (const n of solSubstitutions) console.log(`    ${n}`);
}
if (solCheaper) {
  console.log(
    "  Solana charges no transaction fee — DELIBERATE pricing (owner decision,\n" +
      "  2026-08-08): Solana is meant to run ~$0.001 cheaper per call as an\n" +
      "  incentive to settle there. Do not \"fix\" this by aligning the gateways.\n" +
      "  Safe for the budget gate (we reserve the Base figure, the higher one).\n" +
      "  Published flat prices are Base prices, qualified once in skills/blockrun.\n" +
      "  The invariant this sweep enforces is direction only: Solana DEARER than\n" +
      "  Base is a bug and fails the gate, because an agent can switch chains\n" +
      "  mid-session while the estimators reserve the Base figure.",
  );
}
if (solMissing) {
  console.log("  Not served on Solana — an agent that switched chains gets a 404/503, not a cheaper call:");
  for (const n of solNotes) console.log(`    ${n}`);
}
console.log(`Arc: ${arcShort} under-reserved (BLOCKER), ${arcCovered} covered by the reserve, ${arcMissing} not served or not quotable unpaid`);
for (const n of arcNotes) console.log(`    ${n}`);
// ---- CATALOGUE SWEEP ----
//
// Everything above checks rows the chat price table HAS. This checks the rows it
// LACKS. An explicit `model` with no CHAT_PRICE_PER_MTOKEN row reserves
// DEFAULT_CHAT_PRICE, which is only safe while nothing in the catalogue is priced
// above it — a premise the table's header asserted and nothing verified. It was
// false for weeks: openai/gpt-6-astra and anthropic/claude-fable-5.1 landed at
// $10/$50 on both gateways with no row, so the gate reserved half of what
// settled, and the 402 probes above never saw them because they only probe ids
// someone thought to list. GET /v1/models is free and unauthenticated: read it
// and fail on any available chat model the reserve does not cover.
//
// A row that exists but reads BELOW the live rate is the same under-reserve with
// a different cause (a reprice rather than a new model) and fails the same way.
// A FREE_CHAT_MODELS member that the catalogue now PRICES is the worst case of
// all — the gate reserves $0 for it — and fails too.
//
// Rows ABOVE the live rate are the safe direction on the OpenAI-compat paths
// (over-reserve; the ledger books the real settle) and only warn — EXCEPT for
// anthropic/* on Base, where the native /v1/messages path has no settlement
// counter and anthropicCallCost books THIS TABLE. claude-sonnet-5 sat at $3/$15
// for weeks after both gateways cut it to $2/$10: a 1.5x over-count on every
// call, tripping caps at two-thirds of their allowance. That fails.
//
// Listed-but-unknown $0 models and unlisted free[] entries are reported, not
// failed: the first only over-reserves, and absence from the catalogue is a
// listing decision, not a death certificate (see the doctrine in constants.ts).
//
// Two more things the rate columns do not say, checked on Base and Solana:
//
//   - The platform fee (blockrun PF-8: `platform_fee_percent`, per paid row).
//     The estimators add CHAT_PLATFORM_FEE_PERCENT; a row publishing more is
//     a reserve short by the difference on every call, so it fails. It was
//     5% on both gateways for five days (2026-11-18..23) before anything here
//     read it, and the only symptom was every 402 probe going ~5% short.
//   - The cache-write rate of the models whose quote prices input as written
//     (CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN): a live `cache_write` (base, or a
//     long-context step's) above what chatQuoteRateAt reserves fails.
//
// The account rail's fee is read from its own catalogue, below the loop.
type CatalogueModel = {
  id: string;
  available?: boolean;
  billing_mode?: unknown;
  platform_fee_percent?: unknown;
  pricing?: { input?: unknown; output?: unknown; long_context?: unknown; platform_fee_percent?: unknown; cache_write?: unknown };
};

async function catalogue(host: string): Promise<CatalogueModel[] | string> {
  try {
    const res = await fetch(host + "models");
    if (!res.ok) return `HTTP ${res.status}`;
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as CatalogueModel[]) : "no `data` array in the response";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// The account rail's sheet, reshaped to the catalogue's row so one loop judges
// all three sources. `inputPricePerMillion` is the billed rate (margin already
// applied — chatMarginPercent is 0 today, but the field is the one that would
// move if that changed); `inputPrice` is the pre-margin figure and is NOT what
// settles. Long-context ladders (a model repricing above N input tokens) are
// on the sheet too but are not compared here; the Base and Solana catalogues'
// `pricing.long_context` steps are, against LONG_CONTEXT_PRICE_PER_MTOKEN.
type SheetModel = { id: string; available?: boolean; billingMode?: string; inputPricePerMillion?: unknown; outputPricePerMillion?: unknown };

async function accountSheet(): Promise<CatalogueModel[] | string> {
  try {
    const res = await fetch(ACCOUNT_SHEET);
    if (!res.ok) return `HTTP ${res.status}`;
    const body = (await res.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) return "no `models` array in the response";
    return (body.models as SheetModel[]).map((m) => ({
      id: m.id,
      available: m.available,
      pricing: { input: m.inputPricePerMillion, output: m.outputPricePerMillion },
    }));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// The native Claude LEDGER (blockrun_chat with `thinking`, /v1/messages). Not a
// reserve: what the server BOOKS after the call, mirrored from the gateway's
// quote formula because the SDK pays inside fetch and only the status is
// readable. The formula carries the gateway's OUTPUT_QUOTE_FACTOR, which moved
// 0.1 -> 0.5 on 2026-10-30 with nothing here probing /v1/messages (the ledger
// booked ~1/4 of each settlement for days and budget caps ran ~4x loose), then
// 0.5 -> 1 on 2026-11-03 (blockrun#954). Booked
// below the quote is the same lie as an under-reserve, so it fails the gate the
// same way. Base only: the native path is the Base VIP channel.
console.log("\nNative /v1/messages ledger (Base): what anthropicCallCost books vs the live exact quote");
const LEDGER_PROBES: Array<[string, number, number]> = [
  ["claude-opus-5", 2, 1024],
  ["claude-opus-5", 100_000, 1024],
  ["claude-sonnet-5", 100_000, 1024],
  ["claude-haiku-4.5", 2, 1024],
  ["claude-haiku-5.5", 2, 1024],
  // Past Haiku 5.5's 100K step: the whole request bills at $0.50/$2.50.
  ["claude-haiku-5.5", 600_000, 1024],
];
for (const [model, chars, maxTokens] of LEDGER_PROBES) {
  const content = chars <= 2 ? "hi" : "word ".repeat(Math.ceil(chars / 5)).slice(0, chars);
  const label = `messages ${model} ${chars >= 1000 ? `${chars / 1000}k` : `${chars}c`}/${maxTokens}`;
  const live = await quote(BASE, "messages", { model: `anthropic/${model}`, max_tokens: maxTokens, messages: [{ role: "user", content }] });
  const booked = anthropicCallCost(model, content.length, maxTokens);
  if (typeof live === "string" || booked === null) {
    console.log(`  ?  ${label.padEnd(26)} ${typeof live === "string" ? live : "anthropicCallCost has no row"}`);
    unreachable++;
    continue;
  }
  if (booked < live.usd - EPSILON) {
    console.log(`  ✗  ${label.padEnd(26)} books $${booked} < settles $${live.usd}  UNDER-BOOKS by $${(live.usd - booked).toFixed(6)} — has the gateway's OUTPUT_QUOTE_FACTOR (chat-anthropic.ts) or CHAT_PLATFORM_FEE_PERCENT (constants.ts) moved?`);
    short++;
  } else if (booked > live.usd * 1.01) {
    console.log(`  !  ${label.padEnd(26)} books $${booked} > settles $${live.usd}  over-books by ${(((booked / live.usd) - 1) * 100).toFixed(1)}% — caps trip early`);
    over++;
  } else {
    console.log(`  ✓  ${label.padEnd(26)} $${live.usd}  (books $${booked})`);
  }
}

const catalogueGaps: string[] = []; // fail
const catalogueNotes: string[] = []; // report only
let catalogueUnreachable = 0;
const CATALOGUES: Array<[string, () => Promise<CatalogueModel[] | string>]> = [
  ["Base", () => catalogue(BASE)],
  ["Solana", () => catalogue(SOL)],
  ["Arc", () => catalogue(ARC)],
  ["Account (pricing sheet)", accountSheet],
];
console.log("\nCatalogue sweep: every live chat model must be covered by its price row, by the default, or by FREE_CHAT_MODELS");
console.log("  (Base, Solana and Arc: GET /v1/models. Account rail: the public sheet api.blockrun.ai bills chat from — its other routes cannot be quoted without a key that would be charged.)");
for (const [name, read] of CATALOGUES) {
  const models = await read();
  if (typeof models === "string") {
    console.log(`  ?  ${name.padEnd(26)} ${models}`);
    catalogueUnreachable++;
    continue;
  }
  let checked = 0;
  let gaps = 0;
  const listed = new Set<string>();
  // Platform fees the gateway publishes on paid rows -> how many rows each.
  // Not for the account sheet: its chatPlatformFeePercent is Base's x402 fee,
  // which the account rail does not charge (see ACCOUNT_CATALOGUE).
  const checksFee = name !== "Account (pricing sheet)";
  const feesSeen = new Map<number, number>();
  for (const m of models) {
    const { input, output } = m.pricing ?? {};
    // Per-image, per-second and per-character products share the catalogue but
    // not this price table; only $/M-token pricing is a chat model.
    if (typeof input !== "number" || typeof output !== "number") continue;
    // Base marks retired rows `available:false`; Solana omits the field
    // entirely, and an omitted flag is a served model, not an unknown one.
    //
    // A model FREE_CHAT_MODELS claims is free is checked even when unavailable:
    // the dangerous direction is a $0 reserve for a call that costs money, and
    // "retired today" does not promise "still free when it comes back".
    if (m.available === false && !FREE_CHAT_MODELS.has(m.id)) continue;
    checked++;
    listed.add(m.id);
    const isFree = FREE_CHAT_MODELS.has(m.id);
    const row = Object.hasOwn(CHAT_PRICE_PER_MTOKEN, m.id) ? CHAT_PRICE_PER_MTOKEN[m.id] : undefined;
    // What estimateChatCost reserves for an explicit call to this id.
    const reserve = isFree ? { input: 0, output: 0 } : (row ?? DEFAULT_CHAT_PRICE);
    if (input > reserve.input || output > reserve.output) {
      gaps++;
      catalogueGaps.push(
        `${name}: ${m.id} is $${input}/$${output} live but ` +
          (isFree
            ? "FREE_CHAT_MODELS lists it as free — the gate reserves $0 for a paid call"
            : row
              ? `its row reserves $${row.input}/$${row.output}`
              : `has NO row and reserves the $${DEFAULT_CHAT_PRICE.input}/$${DEFAULT_CHAT_PRICE.output} default`),
      );
      continue;
    }
    // Long-context steps: at the first token count each live step covers, the
    // reserve (base raised to OUR step, if any) must cover the live step rate.
    // A step we lack, price low, or start later than the gateway is the same
    // under-reserve as a missing row, reached only by a huge prompt.
    if (!isFree) {
      const ladder = longContextSteps(m.pricing?.long_context);
      if (ladder.malformed) {
        gaps++;
        catalogueGaps.push(
          `${name}: ${m.id} publishes pricing.long_context as ${JSON.stringify(m.pricing?.long_context)}, not a list of steps — ` +
            "its long-context rate cannot be checked (gateway contract CAT-040/041)",
        );
      }
      for (const step of ladder.steps) {
        const { threshold, inclusive, input: stepIn, output: stepOut } = step;
        if (typeof threshold !== "number" || typeof stepIn !== "number" || typeof stepOut !== "number") continue;
        const tokens = inclusive === true ? threshold : threshold + 1;
        const at = chatRateAt(m.id, reserve, tokens);
        if (stepIn > at.input || stepOut > at.output) {
          gaps++;
          catalogueGaps.push(
            `${name}: ${m.id} is $${stepIn}/$${stepOut} live from ${inclusive === true ? ">=" : ">"}${threshold} prompt tokens, ` +
              `but reserves $${at.input}/$${at.output} there — add or fix its LONG_CONTEXT_PRICE_PER_MTOKEN steps`,
          );
        }
      }
    }
    // `paid` rows only: the Decisions entries (billing_mode "per_token") carry
    // token rates but no fee, by decision (blockrun PF-5, Q1).
    if (checksFee && !isFree && (input > 0 || output > 0) && (m.billing_mode === undefined || m.billing_mode === "paid")) {
      const fee = platformFeePercentOf(m);
      feesSeen.set(fee, (feesSeen.get(fee) ?? 0) + 1);
      if (fee > CHAT_PLATFORM_FEE_PERCENT) {
        gaps++;
        catalogueGaps.push(
          `${name}: ${m.id} publishes a ${fee}% platform fee but the estimators add ${CHAT_PLATFORM_FEE_PERCENT}% — ` +
            "every reserve and native ledger entry is short by the difference (CHAT_PLATFORM_FEE_PERCENT, constants.ts)",
        );
      }
    }
    if (Object.hasOwn(CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN, m.id)) {
      // The quote prices input at the write rate; ours must cover the live one,
      // at the base tier and at every published long-context step.
      const writes: Array<[number, unknown]> = [[0, m.pricing?.cache_write]];
      for (const step of longContextSteps(m.pricing?.long_context).steps) {
        const t = (step as { threshold?: unknown; inclusive?: unknown }).threshold;
        if (typeof t === "number") {
          writes.push([(step as { inclusive?: unknown }).inclusive === true ? t : t + 1, (step as { cache_write?: unknown }).cache_write]);
        }
      }
      for (const [tokens, live] of writes) {
        if (typeof live !== "number") continue;
        const ours = chatQuoteRateAt(m.id, reserve, tokens).input;
        if (live > ours) {
          gaps++;
          catalogueGaps.push(
            `${name}: ${m.id} writes its cache at $${live}/M${tokens ? ` from ${tokens} prompt tokens` : ""} and the gateway quotes input at that rate, ` +
              `but the reserve prices input at $${ours}/M — fix CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN`,
          );
        }
      }
    }
    if (row && (input < row.input || output < row.output)) {
      if (name === "Base" && m.id.startsWith("anthropic/")) {
        // Native Anthropic is Base-only and books this row as the ledger.
        gaps++;
        catalogueGaps.push(`${name}: ${m.id} row is $${row.input}/$${row.output} but the gateway charges $${input}/$${output} — the native ledger over-books every call`);
      } else {
        catalogueNotes.push(`${name}: ${m.id} row $${row.input}/$${row.output} is above the live $${input}/$${output} — over-reserves (safe), but stale`);
      }
    }
    if (!isFree && input === 0 && output === 0) {
      catalogueNotes.push(`${name}: ${m.id} is billed $0 but FREE_CHAT_MODELS does not list it — an explicit call reserves the default, and an exhausted budget refuses a free call`);
    }
  }
  // Every id we reserve $0 for, not just the routing tier — FREE_CHAT_MODELS is
  // the classifier estimateChatCost actually consults, and it has members the
  // tier list does not. An unlisted one is UNVERIFIED, not verified-free: the
  // sweep can only price what the catalogue reports.
  let unverifiedFree = 0;
  for (const id of FREE_CHAT_MODELS) {
    if (listed.has(id)) continue;
    unverifiedFree++;
    catalogueNotes.push(`${name}: reserves $0 for ${id}, which the catalogue does not list — UNVERIFIED, not confirmed free (delisting is not death: gpt-oss-120b is hidden-alive). Probe with a realistic POST before trusting or removing it`);
  }
  console.log(
    `  ${gaps ? "✗" : "✓"}  ${name.padEnd(26)} ${checked} chat models checked, ${gaps} would settle above the reserve` +
      (unverifiedFree ? `, ${unverifiedFree} free-list members unverified (not in the catalogue)` : "") +
      (checksFee
        ? `; platform fee ${[...feesSeen].sort((a, b) => a[0] - b[0]).map(([fee, n]) => `${fee}% on ${n}`).join(", ") || "not published"} (estimators add ${CHAT_PLATFORM_FEE_PERCENT}%)`
        : ""),
  );
  // A paid row with no fee is the safe direction (we over-reserve by the fee)
  // but says the gateway and this table disagree about what is charged.
  const unfeed = feesSeen.get(0) ?? 0;
  if (checksFee && unfeed && CHAT_PLATFORM_FEE_PERCENT > 0) {
    catalogueNotes.push(`${name}: ${unfeed} paid chat row${unfeed === 1 ? "" : "s"} publish no platform fee — reserved ${CHAT_PLATFORM_FEE_PERCENT}% above (safe), but has the fee been removed there?`);
  }
}

// The account rail (api.blockrun.ai) bills chat at list with no platform fee
// (blockrun PF-9: enterprise exempt), and accountLedgerUsd /
// anthropicAccountLedgerUsd book exactly that. A fee appearing there means
// those ledgers book short of every account-rail call: fail.
{
  const name = "Account rail fee";
  const models = await catalogue(ACCOUNT_CATALOGUE.replace(/models$/, ""));
  if (typeof models === "string") {
    console.log(`  ?  ${name.padEnd(26)} ${ACCOUNT_CATALOGUE}: ${models}`);
    catalogueUnreachable++;
  } else {
    const paid = models.filter((m) => m.billing_mode === "paid");
    const charging = paid.filter((m) => platformFeePercentOf(m) > 0);
    for (const m of charging) {
      catalogueGaps.push(
        `${name}: api.blockrun.ai publishes a ${platformFeePercentOf(m)}% platform fee on ${m.id}, but the account-rail ledgers book list price (accountLedgerUsd, anthropicAccountLedgerUsd)`,
      );
    }
    console.log(
      `  ${charging.length ? "✗" : paid.length ? "✓" : "?"}  ${name.padEnd(26)} ${paid.length} paid chat rows on api.blockrun.ai, ` +
        `${charging.length} with a platform fee (the account-rail ledgers assume none)`,
    );
    if (!paid.length) catalogueUnreachable++;
  }
}
for (const g of catalogueGaps) console.log(`  ✗  ${g}`);
for (const n of catalogueNotes) console.log(`  !  ${n}`);

// Under-reserving is a release blocker: it means the budget cap is a lie. That is
// true per CHAIN — an estimator built off Base is a lie on Solana the moment
// Solana costs more, and nothing else in the repo would notice. It is equally
// true for a catalogue model the table does not know: the gate reserves the
// default for it, and the default is a claim about the catalogue.
// Over-reserving only blocks affordable calls, so it warns without failing.
//
// And a run that could not LOOK is not a run that passed: too many `?` rows, or
// a catalogue that would not read, exits 2. The decision lives in
// verify-prices-verdict.ts so a test can pin it without the network.
const result = verdict({
  // The ledger rows count toward the unreachable tolerance like any probe.
  probes: PROBES.length + LEDGER_PROBES.length,
  short,
  // A route Arc charges more for than the reserve is the same blocker as one
  // Solana does: the estimators are Base-built and the agent can be on Arc.
  solShort: solShort + arcShort,
  unreachable,
  catalogueGaps: catalogueGaps.length,
  catalogues: CATALOGUES.length + 1, // + the account rail's own catalogue (fee only)
  catalogueUnreachable,
});
if (result.lines.length) console.log("");
for (const line of result.lines) console.log(line);
process.exit(result.code);
