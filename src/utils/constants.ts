import * as path from "path";
import * as os from "os";

export const WALLET_DIR = path.join(os.homedir(), ".blockrun");
export const WALLET_FILE = path.join(WALLET_DIR, ".session");
export const QR_FILE = path.join(WALLET_DIR, "qr.png");

export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_CHAIN_ID = "8453";
export const BASE_CHAIN_ID_NUM = 8453;
export const BASE_RPC_URLS = [
  "https://mainnet.base.org",
  "https://base.llamarpc.com",
  "https://1rpc.io/base",
];

// Model catalogue, refreshed against the live GET /v1/models on 2026-10-20
// (88 chat models on BOTH chains, identical $/M input/output; Base also lists
// azure/sora-2). Free tier re-probed the same day — see free[]. Earlier
// refreshes: 2026-08-12, 2026-09-08.
// Prices below are $/M input / $/M output as the BASE gateway quotes them.
// Known chain drift on 2026-08-12, confirmed against both gateways' source:
// sol still quotes deepseek-chat/reasoner at $0.2/$0.4 (Base took DeepSeek's
// 2026-08-07 cut to $0.14/$0.28) and glm-5 at $0.6/$1.92 (Base took Z.AI's
// raise to $1/$3.2). Both are sol-side lag, flagged upstream — do not "fix"
// them here by averaging.
//
// A NOTE ON STALENESS: the gateway silently ALIASES retired IDs onto a live
// model rather than 404ing (the 2026-07-20 sweep found nvidia/llama-4-maverick
// answering as nvidia/gpt-oss-120b, and moonshot/kimi-k2.6 still quoting a
// price). So a dead entry here does NOT surface as an error — it quietly routes
// somewhere you did not choose. Only a genuinely unknown ID 400s. That is why
// these lists are checked against the catalogue rather than "tested by working".
//
// THE CONVERSE DOES NOT HOLD, and 0.32.1 was the cost of assuming it. Absence
// from GET /v1/models is a LISTING decision, not a death certificate: gpt-oss-120b
// and gpt-oss-20b are hidden from the catalogue and serving fine on both chains
// (120b is the gateway's own free fallback). State both clauses, because only one
// of them was written down last time and two live models got deleted for it:
//   presence in the catalogue is NECESSARY BUT NOT SUFFICIENT for health;
//   absence from it is NOT SUFFICIENT for death — probe before deleting.
//
// OpenAI (32): gpt-6.1-sol ($2/$10, 1M — refreshed GPT-6 Sol, same 272K step
//   as gpt-6-sol: $4/$15), gpt-6-astra ($10/$50, 1M — the GPT-6 flagship; listed by
//   2026-09-08 ABOVE the $5/$30 default, so it carries a CHAT_PRICE_PER_MTOKEN
//   row), gpt-6-sol ($2/$10, 1M — the cost-efficient GPT-6 tier), gpt-6-luna
//   ($0.1/$0.5, 1M — fast, low-cost GPT-6); all three GPT-6 bill input 2x and
//   output 1.5x past 272K input; gpt-5.1 ($1.25/$10, 400K). gpt-5.6-sol ($5/$30, 1M, deepest
//   reasoning; CUT from $5/$30 on 2026-08-21), gpt-5.6-terra
//   ($2/$12, 1M — the balanced default; CUT from $2.5/$15), gpt-5.6-luna
//   ($0.2/$1.2, 1M, no reasoning; CUT from $1/$6), plus the 2026-08 "pro
//   reasoning mode" trio, now billed at the standard rates of their base
//   models (2026-10-20 catalogue): gpt-5.6-sol-pro ($5/$30), gpt-5.6-terra-pro
//   ($2/$12 — no longer the half rate it launched at), gpt-5.6-luna-pro ($0.2/$1.2). gpt-5.5 ($5/$30), gpt-5.5-pro
//   ($30/$180 — ties gpt-5.4-pro for priciest model served), chat-latest
//   (rolling ChatGPT alias, currently GPT-5.5 Instant, 128K, $5/$30),
//   gpt-5.4 ($2.5/$15), gpt-5.4-pro ($30/$180), gpt-5.2 /
//   gpt-5.3-codex ($1.75/$14) (gpt-5.3 is hidden + available:false), gpt-5.2-pro ($21/$168), gpt-5.4-mini,
//   gpt-5.4-nano, gpt-4.1{,-mini,-nano}, gpt-4o{,-mini}. o1 ($15/$60), o3-mini
//   and o4-mini are RETIRED (2026-11-24, redirected to gpt-5.4-mini); o3 ($2/$8)
//   and gpt-5-mini followed on 2026-12-11 (see the notes above MODEL_TIERS).
//   Listed after this count: gpt-6.3-astra ($8/$40, 1.05M, 128K out, vision +
//   reasoning — the GPT-6.3 flagship, live on Base and Solana 2026-12-11, at
//   gpt-6.2-astra's price and request contract; the gateway falls back to
//   gpt-6.2-astra. Above the default, so it carries a price row; its quote
//   prices input at the $10 cache-write rate, and the whole request bills
//   $16/$60 above 272K input)
// Anthropic (12): claude-fable-5.1 ($10/$50, 1M — listed by 2026-09-08 ABOVE
//   the default, so it carries a price row), claude-opus-5.5 ($4/$20, 1M, 128k
//   out — newest Opus, cheaper than Opus 5, thinking always on),
//   claude-sonnet-5.5 ($2/$10, 1M, 128k out — newest Sonnet), claude-opus-5
//   ($5/$25, 1M, 128k out; live-probed 2026-08-12),
//   claude-opus-4.8 ($5/$25, 1M), claude-fable-5 ($10/$50, 1M),
//   claude-opus-4.7 ($5/$25, 1M), claude-sonnet-5 ($2/$10, 1M — CUT from
//   $3/$15; both gateways 2026-09-08. On the native path the price row IS the
//   ledger, so the stale row over-booked every sonnet-5 call 1.5x),
//   claude-opus-4.5, claude-sonnet-4.6, claude-sonnet-4.5, claude-haiku-4.5,
//   claude-haiku-5.5 ($0.10/$0.50, 1M, 128k out — added 2026-12-04 on Base,
//   Solana and Arc; the first Anthropic row with a long-context step: >100K
//   prompt tokens bills the whole request at $0.50/$2.50)
// Google (11): gemini-4-argon ($4/$20 since 2026-12-01, when Google's $2/$10
//   intro rate ended; 1M, 65,536 out — live 2026-10-20 on both chains; NO
//   long-context tier, unlike 3.1 Pro — priced only, in no routing tier),
//   gemini-3.1-pro ($2/$12), gemini-3.8-flash and gemini-3.6-flash
//   ($0.75/$3.75 each — 3.6 was $1.5/$7.5 when first listed), gemini-3.5-flash ($1.5/$9 — REPRICED from the $0.5/$3 this
//   file recorded in July; RETIRED 2026-11-24, redirected to 3.6 Flash),
//   gemini-3-flash-preview ($0.5/$3),
//   gemini-3.5-flash-lite ($0.3/$2.5, live-probed 2026-08-12),
//   gemini-3.1-flash-lite ($0.25/$1.5), gemini-2.5-pro and gemini-2.5-flash
//   (both RETIRED 2026-12-01: redirected to 3.8 Flash and 3.5 Flash-Lite),
//   gemini-2.5-flash-lite — all 1M context
// DeepSeek (5): deepseek-v4.1-flash ($0.14/$0.28, 1M, reasoning + coding —
//   listed on Base 2026-10-20, same price as deepseek-chat; NOT on Solana yet:
//   sol.blockrun.ai answers 400 "Unknown model", which a routing tier just
//   falls through before any payment), deepseek-v4-flash-vision-exp ($0.3/$1.2), deepseek-v4-pro ($1.32/$3.96, 1M, reasoning + coding;
//   repriced by the gateway and re-probed 2026-09-02),
//   deepseek-chat, deepseek-reasoner ($0.14/$0.28 on Base since DeepSeek's
//   2026-08-07 cut; sol still quotes $0.2/$0.4 — see the drift note above)
// Moonshot (1): kimi-k3.1-pro ($2/$10, 1M, vision + reasoning + coding).
//   kimi-k3 ($3/$15) was HIDDEN from GET /v1/models on 2026-10-25 when
//   k3.1-pro became the featured Kimi; it is still served (unpaid 402 quote
//   2026-11-23), so its price row stays for explicit pins, but it leaves every tier.
// ZAI (6): glm-5.3 ($1.4/$4.4), glm-5.3-flash ($0.15/$0.5, vision),
//   glm-5.2 ($1.4/$4.4, 1M), glm-5.1 ($1.4/$4.4), glm-5 ($1/$3.2 —
//   Z.AI RAISED the list rate; still the cheapest ZAI, but no longer a
//   cheap-tier pick), glm-5-turbo ($1.2/$4)
// xAI (5): grok-4.7 ($2/$6, 500K, vision, always-on reasoning), grok-4.6
//   ($2/$6, 500K), grok-4.5 ($2/$6, 500K) — all three 2x at >=200K input and
//   native Live Search; grok-4.3 ($1.25/$2.5, 1M),
//   grok-build-0.1 ($1/$2, coding)
// MiniMax (2): minimax-m3 ($0.3/$1.2, 1M), minimax-m2.7 ($0.3/$1.2, 200K)
// Qwen (5): qwen3.8-max ($2/$6), qwen3.8-flash ($0.15/$0.47, vision),
//   qwen3.7-max ($1.475/$4.425, 1M), qwen3.7-plus ($0.32/$1.28, 1M),
//   qwen3.7-flash ($0.03/$0.13, 1M — the cheapest PAID model in the catalogue;
//   live-probed 2026-08-12)
// Tencent (1): hy4-preview ($0.834/$2.501). hy3 RETIRED 2026-09-24 (hidden;
//   the wallet gateways redirect pins to qwen3.7-flash). Its price row was
//   dropped 2026-10-20: it had gone stale against the account sheet
//   ($0.0825/$0.33), and a row at either rate would under-cover a huge prompt
//   on the wallet rails, where the redirect target's own long-context steps
//   reach $0.2/$0.8. Unlisted, a pinned hy3 reserves the $5/$30 default,
//   which covers every rail.
// Xiaomi (0): mimo-v2.5 and mimo-v2.5-pro are RETIRED (2026-12-11, redirected
//   to deepseek-v4.1-flash — see the note above MODEL_TIERS)
// Mistral (1): mistral-large-4 ($1.36/$4.18, vision)
// Poolside: laguna-s-2.1 ($0.09/$0.18, paid); laguna-xs-2.1 is the $0 one
// NVIDIA — genuinely $0. Serving healthy on the 2026-08-12 probe (both chains,
//   realistic ~1.4K-token prompt): nemotron-3-nano-omni-30b-a3b-reasoning
//   (vision, ~1s), step-3.7-flash, mistral-nemotron (24.9s on sol — slowest
//   healthy entry, demoted in free[] order), nemotron-nano-9b-v2,
//   nemotron-nano-12b-v2-vl (vision).
//   Also live but UNLISTED (hidden from GET /v1/models, still served): gpt-oss-120b
//   — the gateway's own free fallback — and gpt-oss-20b (both re-probed
//   2026-08-12, ~0.6-2.5s, serving themselves). NO LONGER TRUE OF 120b: the
//   2026-09-13 sweep saw it answer as nano-omni on Base and 3.5-lightning on
//   Solana — see the free[] note; 20b still serves itself on both.
//   DEAD SINCE THE JULY SWEEP, removed 2026-08-12: deepseek-v4-flash and
//   seed-oss-36b now report `"model": "nvidia/gpt-oss-120b"` on BOTH chains —
//   the aliasing trap from the note above, caught again. Keeping them routed
//   would just be a slower spelling of free[0]. mistral-large-3-675b (the
//   123s crawler) is gone from the catalogue entirely.
//   PROMOTED 2026-08-12: nemotron-3-nano-omni-30b-a3b-reasoning no longer
//   aliases on Base (it served itself in 0.97s; July saw it alias to
//   gpt-oss-120b there) — so the reason it was documented-but-unrouted is
//   gone, and it joins free[].
//   2026-09-08 CATALOGUE (listing only — no POST probe was run): the
//   billing_mode:"free" set on both chains is nemotron-3-nano-omni,
//   llama-3.2-11b-vision, nemotron-3-ultra-550b, nemotron-3.5-lightning
//   (available:false on Base that day) — plus, for the first time, two $0
//   models OUTSIDE nvidia/: cohere/north-mini-code and poolside/laguna-xs-2.1.
//   That is why FREE_CHAT_MODELS exists below: "free" was a vendor-prefix test,
//   and it refused those two at an exhausted budget. Solana additionally lists
//   muse-glimmer-30b and gemma-4-31b. step-3.7-flash, mistral-nemotron,
//   gpt-oss-20b and both nemotron-nano-* are no longer listed anywhere — and by
//   the rule above that is NOT a death certificate (gpt-oss-120b has been
//   hidden-alive since July). They stay routed at the tail of free[] until a
//   realistic-prompt POST probe reads their response `model` field.
//
// 2026-11-24 RETIREMENTS (owner-approved; the gateways redirect each id and
// quote the SUCCESSOR's price — the redirect runs before pricing):
//   google/gemini-3.5-flash -> google/gemini-3.6-flash. Google has served 3.6
//     Flash under the 3.5 name since ~2026-10-10 while the catalogue billed
//     $1.5/$9 for it; 3.6 is $0.75/$3.75. fast[0] now names the model that
//     answers, in the same position.
//   openai/o1, openai/o3-mini, openai/o4-mini (and o1-mini, which redirected
//     onto o4-mini) -> openai/gpt-5.4-mini. Dead at OpenAI since 2026-10-23
//     and on Azure since 2026-11-19. None was in a tier; see their price rows.
//
// 2026-12-01 RETIREMENTS (Google retires Gemini 2.5; the gateways redirect):
//   google/gemini-2.5-flash -> google/gemini-3.5-flash-lite (same $0.3/$2.5).
//     Written in place in fast and cheap. fast already listed 3.5-flash-lite
//     further down; from 12-01 the gateway answered the 2.5 name with it, so
//     the tier was already trying it second — that second slot now says so,
//     and the later duplicate is gone. The order of every other member holds.
//   google/gemini-2.5-pro -> google/gemini-3.8-flash. In no tier.
//
// 2026-12-11 RETIREMENTS (the gateways redirect each and quote the successor):
//   openai/gpt-5-mini -> openai/gpt-5.6-luna ($0.25/$2 -> $0.2/$1.2). fast
//     already tried luna one slot earlier, so the gpt-5-mini slot was a
//     duplicate from 12-11 on and is gone; the order of every other member
//     holds.
//   openai/o3 -> openai/gpt-5.4-mini. In no tier.
//   xiaomi/mimo-v2.5, xiaomi/mimo-v2.5-pro -> deepseek/deepseek-v4.1-flash (no
//     provider serves MiMo any more; blockrun CAT-025b). In no tier.
//   Their price rows stay for pins: each is at or above both the successor's
//   rate and the rate the catalogues listed for the old id.
//
// 2026-12-12 PROMOTION: openai/gpt-6.3-astra, OpenAI's new flagship (listed
//   2026-12-11), takes the OpenAI slot in powerful; gpt-5.6-sol, which held
//   it, moves one rung down and stays. powerful is the "frontier, 1M context"
//   mode, and 6.3 Astra meets every rule this list routes by: it is served on
//   both chains (Base and Solana list it at the same $8/$40, and an unpaid
//   402 on each names "GPT-6.3 Astra"), it has its own price row, and the
//   tier's bound does not move (gpt-5.4-pro is still the dearest member, at
//   base and past 272K). Its request contract (6.2 Astra's) refuses
//   reasoning_effort none/minimal/max, function tools on chat/completions and
//   service_tier flex; blockrun_chat sends none of them. Not powerful[0]:
//   claude-opus-5 leads on a live probe, and nothing here has probed 6.3
//   Astra's answer. reasoning and coding keep their members: their OpenAI
//   rungs (gpt-5.6-sol, gpt-5.3-codex) are not the flagship slot this moves.
export const MODEL_TIERS = {
  fast: ["google/gemini-3.6-flash", "google/gemini-3.5-flash-lite", "openai/gpt-5.6-luna", "deepseek/deepseek-chat", "deepseek/deepseek-v4.1-flash", "google/gemini-3-flash-preview"],
  balanced: ["openai/gpt-5.6-terra", "anthropic/claude-sonnet-5", "moonshot/kimi-k3.1-pro", "google/gemini-3.1-pro", "xai/grok-4.5", "openai/gpt-5.5"],
  powerful: ["anthropic/claude-opus-5", "anthropic/claude-opus-4.8", "openai/gpt-6.3-astra", "openai/gpt-5.6-sol", "anthropic/claude-fable-5", "openai/gpt-5.4-pro", "openai/gpt-5.2-pro"],
  cheap: ["deepseek/deepseek-v4-pro", "qwen/qwen3.7-flash", "minimax/minimax-m3", "google/gemini-3.5-flash-lite", "deepseek/deepseek-chat", "deepseek/deepseek-v4.1-flash", "openai/gpt-5.4-nano"],
  reasoning: ["anthropic/claude-opus-5", "anthropic/claude-opus-4.8", "openai/gpt-5.6-sol", "moonshot/kimi-k3.1-pro", "xai/grok-4.3", "deepseek/deepseek-v4-pro", "deepseek/deepseek-reasoner"],
  // 2026-08-12 sweep (both chains, realistic prompt). Order matters: free[0]
  // is what every mode:"free" call tries first, and a slow primary stalls the
  // whole routing loop before it can fall through. Changes this sweep:
  // deepseek-v4-flash and seed-oss-36b REMOVED (both now alias to gpt-oss-120b
  // on both chains — dead, see the NVIDIA note above); nemotron-3-nano-omni
  // PROMOTED (no longer aliased on Base); mistral-nemotron demoted below
  // step-3.7-flash (24.9s on sol vs the 1.7-12s healthy band).
  //
  // DELISTED IS NOT DEAD. The previous pass dropped gpt-oss-120b and gpt-oss-20b
  // as "retired", reasoning that they only worked via server-side aliasing. That
  // was wrong, and the same sweep contained the disproof: llama-4-maverick was
  // observed "answering as gpt-oss-120b" — a model cannot be the alias TARGET and
  // be dead. Both are merely hidden from GET /v1/models; gpt-oss-120b is the
  // gateway's own FREE_FALLBACK_MODEL (and gpt-oss-20b its last-resort rung), so
  // it is the single most load-bearing free model there is. Re-probed 2026-07-21
  // on BOTH chains with a realistic ~1.5K-token prompt: gpt-oss-120b 3.5s,
  // gpt-oss-20b 3.7s; re-confirmed 2026-08-12 (0.6-2.5s, serving themselves).
  // (Since 2026-09-13 gpt-oss-120b is on the OTHER side of that line — the
  // alias target became an alias — which is why it left the tier. Its bare
  // spelling stays in the tool description as the example free id; it is
  // still $0.) Absence from the public catalogue is a listing decision, not a
  // health signal — check the behaviour. But the 2026-08-12 sweep also showed the
  // CONVERSE playing out: two other delisted entries (deepseek-v4-flash,
  // seed-oss-36b) turned out to be alias-dead, not hidden-alive. Delisting
  // tells you NOTHING either way; only the response's `model` field does.
  //
  // BEING LISTED IS NOT BEING ALIVE, EITHER — but state the failure accurately.
  // nvidia/mistral-large-3-675b (finally dropped from the catalogue by
  // 2026-08-12) did NOT hang. It CRAWLED. A toy ping ("say OK", 8 max_tokens)
  // returned in 2s, which is exactly how it kept re-certifying itself as
  // healthy; the same model on a realistic 1.5K-token prompt took 123.2s. That
  // is the trap the gateway's own probe script added a --real mode for. Never
  // health-check a free model with a 16-token ping.
  //
  // 2026-09-13 SWEEP — the realistic-prompt POST probe the 09-08 note asked
  // for: ~3,000 characters, max_tokens 32, no payment header, both gateways,
  // the response's `model` field read on every 200. It found the tier was
  // mostly ALIASES: six of the eleven routed ids answered as another model on
  // BOTH chains —
  //     gpt-oss-120b          -> nemotron-3-nano-omni (Base, 6.4s) / nemotron-3.5-lightning (sol, 21.9s)
  //     nemotron-3-ultra-550b -> nemotron-3-super-120b (Base) / nemotron-3.5-lightning (sol, 63.9s)
  //     step-3.7-flash        -> nemotron-3-super-120b (Base) / no answer in 90s (sol)
  //     mistral-nemotron      -> nemotron-3-nano-omni (Base) / nemotron-3-super-120b (sol)
  //     nemotron-nano-12b-v2-vl, nemotron-nano-9b-v2 -> nano-omni on both
  // — and the TARGET moves between probes (the 09-13 finder saw gpt-oss-120b
  // land on nemotron-3-super-120b hours earlier). "The gateway's own free
  // fallback serves itself", the premise free[0] rested on since July, is
  // gone: the fallback now serves whatever has capacity. So the tier walked
  // the same saturated backend under five names inside the 150s deadline and
  // reported "did not answer" having tried ONE model. Removed, per this list's
  // own rule (a POST probe that shows aliasing). They stay in FREE_CHAT_MODELS:
  // still $0, and an explicit call must still reserve nothing.
  //
  // What is left is every id that echoed ITS OWN NAME on both chains, fastest
  // first — distinct backends, which is the only thing a fallback rung is for:
  //   gpt-oss-20b (0.7s sol / 1.7s Base), north-mini-code (1.0s / 3.0s),
  //   nemotron-3-nano-omni (2.3s as "…-nim" on sol / 3.6s), then two that
  //   served themselves on Solana and were merely unavailable on Base that day
  //   (laguna-xs-2.1: 429 "capacity exhausted" on Base, 0.7s on sol;
  //   llama-3.2-11b-vision: no answer in 90s on Base, 9.8s on sol) — last, so
  //   a bad day on one chain costs the loop time at the tail, never at the head.
  // Since audit round 3 the reply names the served model whenever it differs
  // from the requested id (see chat.ts servedNotes), so the next alias is
  // visible in the tool output instead of in a sweep months later.
  //
  // Skipped on purpose: nemotron-3.5-lightning (429 on Base, no answer on
  // sol), muse-glimmer-30b and gemma-4-31b (400 "Unknown model" on Base;
  // gemma crawled 79.8s on sol) — routing has to hold on both chains. They are
  // still in FREE_CHAT_MODELS, so an explicit call to one reserves $0.
  //
  // 2026-10-20 SWEEP — same probe (~3,000 chars, max_tokens 32, no payment
  // header, both gateways, response `model` read). All fourteen $0 ids still
  // answer 200 unpaid on both chains, so none is dead in the money sense; but
  // most now answer as nemotron-3-super-120b, the gateway's MODEL_REDIRECTS /
  // fallback target. Two probes that day; self-serving:
  //   gpt-oss-20b           itself on both, both probes (0.8-1.1s)
  //   nemotron-3-super-120b itself on both, both probes (1.0-1.2s) — hidden
  //                         from GET /v1/models but it IS the backend every
  //                         redirect lands on, so it joins the tier
  //   llama-3.2-11b-vision  itself on both, both probes (1.1-6.6s)
  //   nemotron-3-nano-omni  itself on Base in the first probe (3.3s), aliased
  //                         on both in the second — tail rung only, kept
  //                         because it is the other free vision model
  //   muse-glimmer-30b      itself on sol only; nemotron-3.5-lightning sol only
  // north-mini-code and laguna-xs-2.1 now answer as nemotron-3-super-120b on
  // BOTH chains (and are available:false in the Base catalogue), so by this
  // list's rule they leave the tier and stay in FREE_CHAT_MODELS.
  //
  // 2026-11-23 (the FREE_CHAT_MODELS probe, two passes): gpt-oss-20b and
  // llama-3.2-11b-vision no longer serve themselves on EITHER chain — both
  // answered as nemotron-3-super-120b (or nano-omni via X-Fallback on Base),
  // and llama-3.2-11b-vision is now in both gateways' static redirect maps
  // (onto super-120b, which has no vision). By this list's rule they would
  // leave the tier. That routing change was left out of the probe's PR, which
  // was scoped to the $0 set; both are still $0, so routing them costs time,
  // never money. nemotron-3-super-120b and nano-omni served themselves on both
  // chains in the same run's control probe (super-120b fell back to nano-omni
  // once on Base).
  free: [
    // 2026-11-23 SWEEP (same probe shape, three passes, both gateways):
    // gpt-oss-20b and llama-3.2-11b-vision, free[0] and free[2] since 10-20,
    // never answered as themselves on either chain. Both came back as
    // nemotron-3-super-120b (or nano-omni via X-Fallback on Base), and both
    // gateways now redirect them there statically. That is the rung already
    // in this list, so the loop retried one backend under three names. Out of
    // the tier by its rule; both stay in FREE_CHAT_MODELS at $0.
    // What served ITSELF, fastest first:
    //   nemotron-3-nano-omni  itself on both, every pass (0.4-0.9s), so free[0]
    //   nemotron-3-super-120b itself on sol every pass (0.9-6.6s); on Base itself
    //                         once, X-Fallback to nano-omni twice: kept for its
    //                         own breaker, behind the rung it falls back to
    //   nemotron-3-ultra-550b itself on both, two passes (1.0-2.7s). Re-admitted:
    //                         aliased on 09-13, a distinct backend again today
    //   nemotron-3.5-bolt     itself on both, two passes (0.6-0.7s). Catalogue-
    //                         verified only until this probe read its `model`
    // The two newcomers go last, so a relapse costs the loop time at the tail;
    // ultra before bolt because a 550B rung answers better than a 4B one. Four
    // rungs, not two: FREE_TIER_DEADLINE_MS (150s) fits three 60s attempts, and
    // the tier should be longer than what the deadline lets the loop try.
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "nvidia/nemotron-3-super-120b",
    "nvidia/nemotron-3-ultra-550b", "nvidia/nemotron-3.5-bolt",
  ],
  coding: ["anthropic/claude-opus-5", "openai/gpt-5.3-codex", "moonshot/kimi-k3.1-pro", "xai/grok-build-0.1", "zai/glm-5.2", "qwen/qwen3.7-max", "anthropic/claude-sonnet-5"],
  glm: ["zai/glm-5", "zai/glm-5.2", "zai/glm-5.1", "zai/glm-5-turbo"],
} as const;

export type RoutingMode = keyof typeof MODEL_TIERS;

/**
 * Every chat model the gateway bills at $0 — the set the budget gate consults to
 * reserve nothing, and the truth the routing tier's free[] has to be a subset of.
 *
 * This used to be a vendor test, `startsWith("nvidia/")`. It was true of the
 * whole free tier on 2026-08-12 and is wrong since the 2026-09-08 catalogue,
 * which bills cohere/north-mini-code and poolside/laguna-xs-2.1 at $0 on both
 * gateways: an explicit call to either reserved the $5/$30 DEFAULT, so an
 * exhausted budget refused a free call and confirm-spend asked a human to
 * approve a phantom charge — the false refusal the bare-`gpt-oss-120b`
 * canonicalisation fixed, reopened on the vendor axis. Membership is by id.
 *
 * The dangerous direction is the other one: a member that STARTS costing money
 * gets a $0 reserve for a paid call, which is the total gate bypass this file
 * spends so many words preventing. So `npm run verify:prices` checks every
 * member the CATALOGUE REPORTS against its live price and fails if one is
 * priced — including one marked unavailable, since "retired today" does not
 * promise "still free when it returns".
 *
 * What that check cannot cover, and does not pretend to: a member the catalogue
 * does not list at all. Twenty-five of these are in that state on both gateways
 * (2026-11-23), and delisting is not death — gpt-oss-120b, absent from GET
 * /v1/models since July, still answers $0 on both. The sweep names each one as
 * UNVERIFIED rather than counting it as checked; the only way to settle one is
 * a realistic POST, which costs a call and so is a human's decision. A Set needs
 * no hasOwn guard — there are no prototype keys to leak through `.has`.
 *
 * 2026-11-23 PROBE of all twenty-five — the same shape as the 09-13 and 10-20
 * sweeps: ~3,000 characters, max_tokens 32, NO payment header, POST to both
 * gateways, the response `model` and X-Fallback-* / X-Served-Model read on
 * every 200. Every one answered 200 unpaid on Base AND Solana. None answered
 * 402 (a paid model quotes before it routes, so that is the signal this set
 * exists to catch), none answered an unknown-model 400 or a 410: all
 * twenty-five STAY. None served itself either — every answer came from
 * nemotron-3-super-120b, nemotron-3-nano-omni-30b-a3b-reasoning (the nano-*,
 * omni-nim, and on Base several fallbacks) or, for two -nim twins, the model
 * each is a direct path to (nemotron-3.5-lightning on Base;
 * nemotron-3-ultra-550b on both). Both gateways' static
 * redirect maps (base MODEL_REDIRECTS, sol FREE_DEAD_REDIRECTS) carry most of
 * these ids onto nemotron-3-super-120b, so that is a standing alias, not a bad
 * day; the rest reach a $0 model through fallbackModel or the free-health gate.
 * Solana answered `429 Free model capacity exhausted` to seven of them on the
 * first pass — the free cascade's capacity answer, which the control probe of
 * nemotron-3-super-120b itself also got minutes earlier — and 200 on retry. A
 * 429 there is not death and not a price: it is the free path refusing for
 * capacity, after it has already decided not to ask for payment.
 *
 * Not every member is routed: MODEL_TIERS.free wants a both-chain, latency-
 * ordered list (see its notes); this set only says what is free.
 */
export const FREE_CHAT_MODELS: ReadonlySet<string> = new Set<string>([
  ...MODEL_TIERS.free,
  // billing_mode:"free" in GET /v1/models (2026-10-20) but answering as
  // nemotron-3-super-120b on both chains — out of the tier, still $0.
  "cohere/north-mini-code",
  "poolside/laguna-xs-2.1",
  // Still $0 on both gateways (200 without a payment header, 2026-09-13 and
  // again 2026-10-20 and 2026-11-23 — every one now answers as
  // nemotron-3-super-120b or nano-omni (11-23), earlier as super-120b or
  // llama-3.2-11b-vision for the two nano-* ids on Base, via the gateway's
  // MODEL_REDIRECTS, all of whose free targets are $0) but
  // answering as ANOTHER model — pulled from the routing tier, kept here so an
  // explicit call reserves $0. See the free[] sweep note.
  "nvidia/gpt-oss-120b",
  "nvidia/nemotron-3-ultra-550b",
  "nvidia/step-3.7-flash",
  "nvidia/mistral-nemotron",
  "nvidia/nemotron-nano-12b-v2-vl",
  "nvidia/nemotron-nano-9b-v2",
  // Pulled from the routing tier 2026-11-23 for the same reason: both answer
  // as nemotron-3-super-120b on both chains (see the free[] note).
  "nvidia/gpt-oss-20b",
  "nvidia/llama-3.2-11b-vision",
  // Live billing_mode:"free" but deliberately not routed (2026-10-20 probe).
  "nvidia/nemotron-3.5-lightning", // itself on sol only; super-120b on Base
  "nvidia/muse-glimmer-30b", // now listed on both; itself on sol only
  "nvidia/gemma-4-31b", // delisted on both; redirected to super-120b (gateway MODEL_REDIRECTS)
  // Listed billing_mode:"free" at $0/$0 in GET /v1/models on BOTH gateways and
  // on the account sheet (2026-11-23), and in no list here until verify:prices
  // flagged them: an explicit call reserved the $5/$30 default, so an
  // exhausted budget refused a free call. Catalogue-verified only — no POST
  // probe has read their response `model` yet, so not routed (free[] wants a
  // self-serving rung on both chains). bolt has since been probed and routed
  // (2026-11-23, see free[]); minimax-m3.1-flash has not. It is available:false
  // on Base that day (Solana omits the flag, i.e. serves it): unavailable is
  // not paid, and the sweep keeps pricing a member even while it is retired.
  // NOT google/gemma-4-31b or google/gemma-4-26b: $0 on the account sheet
  // only (hidden), absent from both wallet catalogues — the gateway's dark
  // Gemma rung — so nothing shows they are free where a wallet call lands.
  "nvidia/nemotron-3.5-bolt",
  "nvidia/minimax-m3.1-flash",
  // blockrun 2026-12-04: free on NVIDIA under their makers' ids, $0 on Base,
  // Solana and the account sheet. verify:prices flagged both the way it flagged
  // bolt: an explicit call reserved the default and an exhausted budget refused
  // a free call. Step 5 answered as itself on both chains (2026-12-05 probe);
  // Inkling did not (rescued 7 of 9), so neither is routed here.
  "stepfun/step-5-preview",
  "thinkingmachines/inkling-2-small",
  // Retired/hidden NVIDIA ids the ACCOUNT rail still prices at $0
  // (blockrun.ai/api/pricing, billingMode "free", 2026-10-20) and the wallet
  // gateways redirect onto a $0 model (MODEL_REDIRECTS / fallbackModel). All
  // fifteen kept here answered 200 with no payment header on BOTH chains on
  // 2026-10-20, served by nemotron-3-super-120b, gpt-oss-20b, nano-omni or
  // llama-3.2-11b-vision — and again on 2026-11-23, served by super-120b or
  // nano-omni (see the probe note above). Not routed — an explicit call just reserves $0
  // instead of the $5/$30 default (verify:prices flagged each one).
  "nvidia/nemotron-3-super-120b-a12b-free",
  "nvidia/qwen3.5-397b-a17b",
  "nvidia/nemotron-ultra-253b",
  "nvidia/nemotron-super-49b",
  "nvidia/deepseek-v3.2",
  // NOT nvidia/deepseek-v4-pro or nvidia/deepseek-v4-flash: both are being
  // removed from the gateways (blockrun#848 for -flash, live on blockrun.ai;
  // -pro approved 2026-10-20) and then answer an unknown-model 400 — a $0
  // reserve for an id that no longer exists would only hide that.
  "nvidia/nemotron-3-nano-omni-nim",
  "nvidia/mistral-large-3-675b",
  "nvidia/qwen3-coder-480b",
  "nvidia/devstral-2-123b",
  "nvidia/glm-4.7",
  "nvidia/llama-4-maverick",
  "nvidia/qwen3-next-80b-a3b-instruct",
  "nvidia/qwen3.5-122b-a10b",
  "nvidia/seed-oss-36b",
  "nvidia/mistral-small-4-119b",
  // Two more NIM-direct ids the account sheet added at $0 (billingMode "free",
  // hidden). Absent from GET /v1/models on both gateways, and both answered
  // 200 with no payment header on Base AND Solana on 2026-11-02, serving
  // themselves. Still 200 unpaid on both on 2026-11-23, but lightning-nim now
  // answers as nemotron-3.5-lightning (Base) / super-120b (Solana, after four
  // capacity 429s across two passes) and ultra-550b-nim as nemotron-3-ultra-550b on both. Not
  // routed, same as the seventeen above.
  "nvidia/nemotron-3.5-lightning-nim",
  "nvidia/nemotron-3-ultra-550b-nim",
]);

/**
 * $/M input and output for every model a routing tier can resolve to, plus every
 * catalog model priced ABOVE the DEFAULT_CHAT_PRICE an explicit `model` falls
 * back to. Read off the live GET /v1/models on 2026-08-13; gpt-6-astra and
 * claude-fable-5.1 added from the 2026-09-08 catalogue, after both had sat
 * above the default with no row for weeks (see the block comment below). Since
 * 2026-10-20 it also carries every other live, paid chat id in the catalogue,
 * so the table is the whole priced catalogue plus the hidden-but-served
 * claude-opus-4.
 *
 * This exists because the budget gate used to reserve chat against two hardcoded
 * constants — "$5/M input" and "4 chars per token" — and BOTH were wrong at the
 * top of the catalog, in the same direction:
 *
 *   model                 charged (100k-char prompt)   old reserve   short by
 *   openai/gpt-5.4-pro            $1.460020             $0.147480      9.90x
 *   openai/gpt-5.5-pro            $1.460020             $0.147480      9.90x
 *   openai/gpt-5.2-pro            $1.026640             $0.147480      6.96x
 *   openai/o1                     $0.727420             $0.147480      4.93x
 *   anthropic/claude-fable-5      $0.486310             $0.147480      3.30x
 *   openai/gpt-5.6-sol            $0.244171             $0.147480      1.66x
 *   anthropic/claude-opus-5       $0.243655             $0.147480      1.65x   <- powerful[0]
 *   google/gemini-3.5-flash       $0.073951             $0.030072      2.46x   <- fast[0] (to 2026-11-24)
 *   zai/glm-5                     $0.049346             $0.030072      1.64x   <- glm[0]
 *
 * (Live unpaid 402 quotes, 2026-08-13. Every frontier model was under-reserved,
 * including the DEFAULT primary of mode:"powerful" — this is the same defect
 * class as the 11.4x under-reserve 0.32.3 was released to fix, which the comment
 * in chat.ts still describes as solved. It was solved only for the middle of the
 * price range.)
 *
 * Keep this in step with MODEL_TIERS: a tier member with no entry here reserves
 * DEFAULT_CHAT_PRICE, which is correct for everything at or below $5/$30 and
 * SHORT for the seven models above it. `npm run verify:prices` probes one row
 * per tier against the live 402, and sweeps GET /v1/models on both gateways for
 * any available model priced above the default with no row here — so drift in
 * EITHER direction (a reprice, or a new model landing above the line) shows up
 * as a failure, not as a surprise invoice.
 */
export const CHAT_PRICE_PER_MTOKEN: Record<string, { input: number; output: number }> = {
  // Above the default — the ids that make the gate unsafe without a row.
  // Reachable as an explicit `model` as well as through powerful/reasoning.
  // Seven as of 2026-09-08: the five pro-tier outliers the table was built for,
  // plus the two flagships that landed above $5/$30 afterwards and went
  // unnoticed for weeks — no row, no test, and no sweep, so an explicit
  // model:"openai/gpt-6-astra" reserved at half its real rate and the
  // confirm-spend prompt showed a human the same wrong number. The catalogue
  // sweep in scripts/verify-prices.ts now fails on the eighth.
  "openai/gpt-5.4-pro": { input: 30, output: 180 },
  "openai/gpt-5.5-pro": { input: 30, output: 180 },
  "openai/gpt-5.2-pro": { input: 21, output: 168 },
  // RETIRED 2026-11-24: the gateways redirect it to gpt-5.4-mini ($0.75/$4.5)
  // and quote that. The row stays because a reserve has to cover EVERY rail in
  // EVERY deploy order: until each gateway ships the redirect, GET /v1/models
  // still prices o1 at $15/$60, and with no row an explicit call would reserve
  // the $5/$30 default under that — the catalogue sweep would fail on it. The
  // row over-covers the redirect target, which is the safe side. Drop it once
  // no catalogue lists o1 at this price.
  "openai/o1": { input: 15, output: 60 },
  "openai/gpt-6-astra": { input: 10, output: 50 },
  "anthropic/claude-fable-5.1": { input: 10, output: 50 },
  "anthropic/claude-fable-5": { input: 10, output: 50 },
  // $8/$40 on Base, Solana and the account sheet (GET /v1/models and
  // /api/pricing, 2026-11-23). Both sat above the default with no row, so an
  // explicit call reserved $5/$30 — the catalogue sweep caught them.
  // gpt-6.2-astra also quotes a cache-write premium on every input token: see
  // CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN.
  "openai/gpt-6.2-astra": { input: 8, output: 40 },
  "anthropic/claude-fable-5.2": { input: 8, output: 40 },
  // GPT-6.3 Astra, listed 2026-12-11 on Base and Solana at 6.2 Astra's $8/$40
  // (GET /v1/models on both, and the account sheet). Same cache-write premium
  // and 272K step as 6.2 Astra; a live unpaid 100k-char quote on Base is the
  // identical $0.522120.
  "openai/gpt-6.3-astra": { input: 8, output: 40 },
  // Hidden from every /v1/models listing but still SERVED, and the rails do
  // not agree on what it costs: the account rail bills it from the public
  // sheet at $15/$75 (blockrun.ai/api/pricing, hidden:true, available:true —
  // the 2026-09-15 catalogue sweep caught it reserving the $5/$30 default),
  // while both wallet gateways alias the request onto Opus 4.8 and quote
  // $5/$25 (unpaid POST 2026-09-15: "Claude Opus 4.8 API call"). The reserve
  // has to cover the dearer rail; the native ledger keys on the SERVED id
  // (catalogueKeyForEcho), so the wallet rails still book the 4.8 rate.
  "anthropic/claude-opus-4": { input: 15, output: 75 },
  // At or below the default — listed so the CHEAP tiers reserve their own real
  // rate instead of the $5/$30 worst case, which would price a qwen3.7-flash
  // call like a frontier one and lock small budgets out of the cheap path.
  "anthropic/claude-opus-5": { input: 5, output: 25 },
  "anthropic/claude-opus-5.5": { input: 4, output: 20 },
  "anthropic/claude-opus-4.8": { input: 5, output: 25 },
  "anthropic/claude-opus-4.7": { input: 5, output: 25 },
  "anthropic/claude-opus-4.5": { input: 5, output: 25 },
  // CUT to $2/$10 by 2026-09-08 (both gateways; was $3/$15). On the native
  // /v1/messages path this row is the LEDGER, not just the reserve — see
  // anthropicCallCost — so a stale-high Anthropic row is not "safe", it
  // over-books budget.spent (1.5x here) and trips caps early. The catalogue
  // sweep fails on an anthropic/* row above the Base rate for this reason.
  "anthropic/claude-sonnet-5": { input: 2, output: 10 },
  "anthropic/claude-sonnet-5.5": { input: 2, output: 10 },
  // The rest of the Anthropic family: in no tier, but every one of them is
  // reachable as an explicit `model` — and that path goes to the NATIVE
  // /v1/messages endpoint, where this table is also what reconstructs the ledger
  // entry (see anthropicCallCost). A missing id there books nothing at all.
  "anthropic/claude-sonnet-4.6": { input: 3, output: 15 },
  "anthropic/claude-sonnet-4.5": { input: 3, output: 15 },
  "anthropic/claude-haiku-4.5": { input: 1, output: 5 },
  // Missing until 2026-12-06: an explicit call reserved the $5/$30 default and,
  // on the native path, BOOKED it — ~$0.01 for a call that settled ~$0.002.
  "anthropic/claude-haiku-5.5": { input: 0.1, output: 0.5 },
  // $5/$30 again: the 2026-08-21 cut to $4/$20 was a promo that ended, and
  // Base, Solana, Arc and the account sheet all list $5/$30 (read 2026-12-12).
  // The $4/$20 row under-reserved every call, in powerful and reasoning too.
  "openai/gpt-5.6-sol": { input: 5, output: 30 },
  "openai/gpt-5.5": { input: 5, output: 30 },
  "openai/gpt-5.6-terra": { input: 2, output: 12 },
  "openai/gpt-6-sol": { input: 2, output: 10 },
  "openai/gpt-5.1": { input: 1.25, output: 10 },
  "openai/gpt-5.3-codex": { input: 1.75, output: 14 },
  // RETIRED 2026-12-11: redirected to gpt-5.6-luna ($0.2/$1.2). Kept for pins.
  "openai/gpt-5-mini": { input: 0.25, output: 2 },
  "openai/gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "openai/gpt-6-luna": { input: 0.1, output: 0.5 },
  "openai/gpt-5.4-nano": { input: 0.2, output: 1.25 },
  "google/gemini-3.1-pro": { input: 2, output: 12 },
  // RETIRED from fast[0] 2026-11-24: redirected to gemini-3.6-flash
  // ($0.75/$3.75), which is what Google has served under this name since
  // ~10-10. Still callable as an explicit pin, so the row stays at the rate the
  // catalogues list today: it covers the redirect target and any rail that has
  // not shipped the redirect yet (the claude-opus-4 rule — the dearer rail).
  "google/gemini-3.5-flash": { input: 1.5, output: 9 },
  "google/gemini-3-flash-preview": { input: 0.5, output: 3 },
  // RETIRED from fast and cheap 2026-12-01: redirected to gemini-3.5-flash-lite
  // at the same $0.3/$2.5, so the row is exact on every rail. Kept for pins.
  "google/gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "google/gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "moonshot/kimi-k3.1-pro": { input: 2, output: 10 },
  // Hidden since 2026-10-25 (superseded by k3.1-pro) but still served at
  // $3/$15 — kept so an explicit pin reserves its own rate.
  "moonshot/kimi-k3": { input: 3, output: 15 },
  "xai/grok-4.7": { input: 2, output: 6 },
  "xai/grok-4.6": { input: 2, output: 6 },
  "xai/grok-4.5": { input: 2, output: 6 },
  "xai/grok-4.3": { input: 1.25, output: 2.5 },
  "xai/grok-build-0.1": { input: 1, output: 2 },
  "qwen/qwen3.7-max": { input: 1.475, output: 4.425 },
  "qwen/qwen3.7-flash": { input: 0.03, output: 0.13 },
  "zai/glm-5.2": { input: 1.4, output: 4.4 },
  "zai/glm-5.1": { input: 1.4, output: 4.4 },
  "zai/glm-5-turbo": { input: 1.2, output: 4 },
  "zai/glm-5": { input: 1, output: 3.2 },
  "deepseek/deepseek-v4-pro": { input: 1.32, output: 3.96 },
  "deepseek/deepseek-chat": { input: 0.14, output: 0.28 },
  // Base GET /v1/models + account sheet, 2026-10-20 (not yet on Solana).
  "deepseek/deepseek-v4.1-flash": { input: 0.14, output: 0.28 },
  "deepseek/deepseek-reasoner": { input: 0.14, output: 0.28 },
  "minimax/minimax-m3": { input: 0.3, output: 1.2 },
  // Every other live, available, paid chat id in GET /v1/models (2026-10-20;
  // Base and Solana quote identical $/M input/output for all of them). None is
  // above the default, so none is needed for safety — they are here so an
  // explicit call reserves its own rate instead of the $5/$30 worst case, which
  // would lock a small budget out of a $0.09/M model. verify:prices fails on a
  // row the live catalogue prices above, so a reprice surfaces as a failure.
  "openai/gpt-6.1-sol": { input: 2, output: 10 },
  "openai/gpt-5.6-sol-pro": { input: 5, output: 30 }, // $5/$30 live on every rail (2026-12-12)
  "openai/gpt-5.6-terra-pro": { input: 2, output: 12 },
  "openai/gpt-5.6-luna-pro": { input: 0.2, output: 1.2 },
  "openai/chat-latest": { input: 5, output: 30 },
  "openai/gpt-5.4": { input: 2.5, output: 15 },
  "openai/gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "openai/gpt-5.2": { input: 1.75, output: 14 },
  "openai/gpt-4.1": { input: 2, output: 8 },
  "openai/gpt-4.1-mini": { input: 0.4, output: 1.6 },
  // NOT openai/gpt-4.1-nano: Solana has sent it to gpt-4.1-mini ($0.4/$1.6)
  // since 2026-11-03, so its old $0.1/$0.4 row under-reserves that rail (base
  // sends it to gpt-5-nano at $0.05/$0.4 until 2027-02-09; arc still serves it
  // at $0.1/$0.4). Unlisted, it reserves the $5/$30 default, which covers
  // every rail (the o3-mini rule).
  "openai/gpt-4o": { input: 2.5, output: 10 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.6 },
  // RETIRED 2026-12-11: redirected to gpt-5.4-mini ($0.75/$4.5). Kept for pins.
  "openai/o3": { input: 2, output: 8 },
  // NOT openai/o3-mini or openai/o4-mini: RETIRED 2026-11-24 and redirected to
  // gpt-5.4-mini, whose $4.5/M output is ABOVE their $1.1/$4.4 rows, so a kept
  // row would under-reserve a redirected call's output. Unlisted, they reserve the
  // $5/$30 default, which covers both the redirect target and the $1.1/$4.4
  // the catalogues still list until the redirect ships (the hy3 precedent).
  "google/gemini-3.8-flash": { input: 0.75, output: 3.75 },
  // $4/$20 since 2026-12-01 (Google's $2/$10 intro rate ended 2026-11-30).
  "google/gemini-4-argon": { input: 4, output: 20 },
  "google/gemini-3.6-flash": { input: 0.75, output: 3.75 },
  // RETIRED 2026-12-01: redirected to gemini-3.8-flash ($0.75/$3.75). The row
  // (and its 200K step) over-covers the redirect target and still covers any
  // rail that bills 2.5 Pro until it ships the redirect. Kept for pins.
  "google/gemini-2.5-pro": { input: 1.25, output: 10 },
  "google/gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "google/gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  "deepseek/deepseek-v4-flash-vision-exp": { input: 0.3, output: 1.2 },
  "zai/glm-5.3": { input: 1.4, output: 4.4 },
  "zai/glm-5.3-flash": { input: 0.15, output: 0.5 },
  "minimax/minimax-m2.7": { input: 0.3, output: 1.2 },
  "qwen/qwen3.8-max": { input: 2, output: 6 },
  "qwen/qwen3.8-flash": { input: 0.15, output: 0.47 },
  "qwen/qwen3.7-plus": { input: 0.32, output: 1.28 },
  "tencent/hy4-preview": { input: 0.834, output: 2.501 },
  // RETIRED 2026-12-11: both redirected to deepseek-v4.1-flash. Kept for pins.
  "xiaomi/mimo-v2.5": { input: 0.14, output: 0.28 },
  "xiaomi/mimo-v2.5-pro": { input: 0.435, output: 0.87 },
  "poolside/laguna-s-2.1": { input: 0.09, output: 0.18 },
  "mistral/mistral-large-4": { input: 1.36, output: 4.18 },
  // Listed since the 2026-10-20 sweep (GET /v1/models, 2026-11-23). Below the
  // default, so here for the same reason as the block above. gpt-6.2-sol
  // carries the cache-write premium too (CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN).
  "openai/gpt-6.2-sol": { input: 2, output: 10 },
  "google/gemini-4-neon": { input: 3, output: 15 },
  // $4/$20 since 2026-12-01, with Argon (intro $2/$10 ended 2026-11-30).
  "google/gemini-4-carbon": { input: 4, output: 20 },
  "google/gemini-4-hydrogen": { input: 1.5, output: 7.5 },
  // Solana only: Base answers an unknown-model 400 and the account sheet does
  // not list them.
  "meta/muse-wonder-1.0": { input: 4, output: 20 },
  "meta/muse-spark-1.3": { input: 1.25, output: 4.25 },
  "reflection/beam-1.0-501b-a23b": { input: 0.25, output: 1 },
};

/**
 * What an UNKNOWN explicit model reserves. $5/$30 is the ceiling of the catalog
 * excluding the ids listed above it in CHAT_PRICE_PER_MTOKEN (seven on
 * 2026-09-08), so a model added upstream between releases is covered unless it
 * lands above that line. That premise is now CHECKED rather than assumed — the
 * catalogue sweep in `npm run verify:prices` fails on any live model priced
 * above this with no row — because it was assumed for four weeks while two
 * $10/$50 flagships (gpt-6-astra, claude-fable-5.1) reserved at half rate.
 *
 * Do not raise this to cover such a model instead of adding its row: it would
 * double the reserve for every genuinely unknown non-pro model, which is the
 * small-budget lockout the cheap-tier rows exist to avoid.
 */
export const DEFAULT_CHAT_PRICE = { input: 5, output: 30 } as const;

/**
 * The platform fee blockrun.ai and sol.blockrun.ai add to every per-token paid
 * chat quote, in percent. Mirrors CHAT_PLATFORM_FEE_PERCENT in the gateway
 * (blockrun src/lib/chat-quote.ts, PF-1..PF-9 in its
 * specs/2026-11-16-chat-platform-fee.md; sol §3.15 has the same rule), live
 * since 2026-11-18.
 *
 * The table above stays at the vendor's list price because the gateway's
 * published unit prices do (PF-2): the fee is a separate multiplier, applied
 * in quoteChatPrice BEFORE the $0.001 floor and the transaction fee (PF-3),
 * on every per-token paid chat path — /v1/chat/completions and the native
 * /v1/messages alike (PF-4). It is not applied to free models, flat rows,
 * search or media (PF-5); none of those reach the two places here that add it
 * (estimateChatCost, anthropicCallCost).
 *
 * Until 2026-11-23 neither added it, so every paid reserve and every native
 * ledger entry sat ~5% under what the wallet gateways settle: verify:prices
 * found claude-opus-5 reserving $0.2776 against a $0.279964 charge, and
 * gpt-5.4-pro $1.68632 against $1.70704.
 *
 * NOT on the account rail. api.blockrun.ai publishes `platform_fee_percent: 0`
 * on every chat row (enterprise is exempt, PF-9) and bills the list rates, so
 * accountLedgerUsd and anthropicAccountLedgerUsd stay at list. The reserve is
 * rail-agnostic and carries the fee there too — while it was 5%, a 5%
 * over-reserve, the same deliberate rounding as reserving a transaction fee
 * that rail never charges; at 0 the rails agree.
 *
 * A constant rather than a live read: the estimators are synchronous and pure,
 * like every other price mirrored here. `npm run verify:prices` reads
 * `platform_fee_percent` off every paid chat row on both gateways and fails if
 * any publishes more than this (and if api.blockrun.ai publishes anything
 * above 0), so a fee change surfaces as a failed gate, not as a short reserve.
 */
//
// 0 SINCE 2026-11-30. The gateway removed the 5% chat platform fee (and the 5%
// media markup) on Base and Solana — blockrun 87192b87, "fix(pricing): remove
// the 5% chat platform fee and the 5% media markup", PF-10 in its
// specs/2026-11-30-remove-platform-fee.md; the constant and the public
// `platform_fee_percent` field stay, at 0. verify:prices found every paid chat
// row on Base, Solana and Arc publishing 0% and the reserve and the native
// ledger ~5% high. The mechanism is kept so a reinstated fee is one number.
export const CHAT_PLATFORM_FEE_PERCENT = 0;

/** 1 + CHAT_PLATFORM_FEE_PERCENT/100: what a per-token paid chat amount is multiplied by. */
export const CHAT_PLATFORM_FEE_FACTOR = 1 + CHAT_PLATFORM_FEE_PERCENT / 100;

/**
 * Reasoning output the gateway quotes ON TOP of max_tokens, per model.
 * Mirrors REASONING_OUTPUT_ALLOWANCE_TOKENS in the gateway's chat-quote.ts.
 *
 * grok-4.7 always reasons and xAI does not count that reasoning against
 * max_tokens, so blockrun.ai quotes 2,000 extra output tokens for it
 * (blockrun#830, 2026-10-15): a 100k-char prompt at max_tokens 1024 settles
 * $0.120885 on Base, and the reserve without this was $0.108144 — short even
 * after the platform fee. Solana does not add it ($0.107285), so this is the
 * Base figure, the dearer rail, which is the one a reserve has to cover.
 *
 * Keyed on the catalogue id; estimateChatCost canonicalises bare spellings
 * first. Read through reasoningAllowanceTokens (hasOwn-guarded: the model id
 * is caller-controlled).
 *
 * The GPT-6.x Astra models reason too, but the gateway quotes no allowance for
 * them (its table is grok-4.7 only, 2026-12-11): their reasoning counts
 * against max_completion_tokens. gpt-6.3-astra's live quote is max_tokens at
 * $40/M, nothing on top.
 */
export const REASONING_OUTPUT_ALLOWANCE_TOKENS: Readonly<Record<string, number>> = {
  "xai/grok-4.7": 2000,
};

export function reasoningAllowanceTokens(model: string): number {
  return Object.hasOwn(REASONING_OUTPUT_ALLOWANCE_TOKENS, model) ? REASONING_OUTPUT_ALLOWANCE_TOKENS[model] : 0;
}

/**
 * The cache-WRITE rate ($/M, base tier) of every model whose quote prices the
 * whole estimated prompt as a cache write. Mirrors the gateway's
 * CACHE_WRITE_QUOTED_MODELS (blockrun src/lib/chat-quote.ts, G62-015, owner
 * decision 2026-11-17): GPT-6.2 (and GPT-6.3 Astra, 2026-12-11) writes a
 * prompt cache by default, OpenAI bills the write at 1.25x input, so the
 * gateway quotes every estimated input token at the write rate — input +
 * (write − input), times the platform fee.
 *
 * Live, 100k-char prompt, max_tokens 1024, 2026-11-23: gpt-6.2-astra settles
 * $0.548176, not the $0.447342 its $8 input rate implies — a $10/M input bill.
 * The `input` in CHAT_PRICE_PER_MTOKEN stays the published list rate (the
 * catalogue sweep compares it against `pricing.input`); chatQuoteRateAt raises
 * the reserved input rate to this.
 *
 * The rate is the catalogue's `pricing.cache_write`. Past a long-context step
 * the write rate scales with that step's input rate, as the gateway's
 * cacheRatesAt does ($20 at astra's $16 step; Base publishes the same figure
 * as `long_context[].cache_write`). verify:prices checks both against the live
 * catalogue. The gateway widens this set "one family at a time" — the rest of
 * GPT-5.6+ has the same default write — so a widening shows up first as a
 * failed 402 probe on gpt-6-astra, which verify:prices probes explicitly.
 */
export const CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN: Readonly<Record<string, number>> = {
  "openai/gpt-6.2-astra": 10,
  "openai/gpt-6.2-sol": 2.5,
  // In the gateway's set since its 2026-12-11 listing: a cold 4,631-token
  // prompt wrote 4,628 (blockrun chat-quote.ts). $10, $20 past 272K.
  "openai/gpt-6.3-astra": 10,
};

/**
 * One long-context price step, per 1M tokens: once the prompt crosses
 * `threshold` input tokens, the WHOLE request (input and output) bills at
 * these rates. `inclusive` says whether a prompt of exactly `threshold` tokens
 * is already in the step — OpenAI and Google publish "> threshold", xAI and
 * Qwen publish ">= threshold".
 */
export interface LongContextStep {
  readonly threshold: number;
  readonly inclusive: boolean;
  readonly input: number;
  readonly output: number;
}

/**
 * Long-context steps, copied from `pricing.long_context` in GET /v1/models
 * (blockrun.ai and sol.blockrun.ai agree; the Qwen steps are on Base only and
 * are kept because a reserve has to cover the dearer rail). Read 2026-10-02;
 * re-read 2026-10-20 (gpt-6.1-sol added — the only new step), 2026-11-23
 * (the GPT-6.2 pair) and 2026-12-12 (gpt-6.3-astra, the same $16/$60 step as
 * 6.2 Astra on both gateways).
 *
 * Without this the gate reserved base rates for every prompt, and the gateway
 * quotes the step: a 300K-token prompt to gpt-6-astra reserved $10/M input
 * against a $20/M quote, so a huge prompt could pass a cap it would then blow.
 *
 * Rates are ABSOLUTE, as the catalogue publishes them, and chatRateAt() never
 * lets a step LOWER the base rate it would otherwise reserve — a model with no
 * CHAT_PRICE_PER_MTOKEN row reserves the $5/$30 default, which is above
 * gpt-5.4's $22.50/M long-context output, and that must stay the floor.
 *
 * Steps are ascending; the highest one the prompt reaches prices the request
 * (qwen3.7-flash steps twice). Same rule as the gateway's quote
 * (blockrun src/lib/chat-quote.ts, longContextLadder).
 */
const OPENAI_272K = (input: number, output: number): readonly LongContextStep[] =>
  [{ threshold: 272_000, inclusive: false, input, output }];
const GOOGLE_200K = (input: number, output: number): readonly LongContextStep[] =>
  [{ threshold: 200_000, inclusive: false, input, output }];
const XAI_200K = (input: number, output: number): readonly LongContextStep[] =>
  [{ threshold: 200_000, inclusive: true, input, output }];

export const LONG_CONTEXT_PRICE_PER_MTOKEN: Record<string, readonly LongContextStep[]> = {
  // OpenAI GPT-6 and GPT-5.4+: 2x input / 1.5x output above 272K.
  "openai/gpt-6.3-astra": OPENAI_272K(16, 60),
  "openai/gpt-6.2-astra": OPENAI_272K(16, 60),
  "openai/gpt-6.2-sol": OPENAI_272K(4, 15),
  "openai/gpt-6-astra": OPENAI_272K(20, 75),
  "openai/gpt-6.1-sol": OPENAI_272K(4, 15),
  "openai/gpt-6-sol": OPENAI_272K(4, 15),
  "openai/gpt-6-luna": OPENAI_272K(0.2, 0.75),
  "openai/gpt-5.6-sol": OPENAI_272K(10, 45),
  "openai/gpt-5.6-terra": OPENAI_272K(4, 18),
  "openai/gpt-5.6-luna": OPENAI_272K(0.4, 1.8),
  "openai/gpt-5.6-sol-pro": OPENAI_272K(10, 45),
  "openai/gpt-5.6-terra-pro": OPENAI_272K(4, 18),
  "openai/gpt-5.6-luna-pro": OPENAI_272K(0.4, 1.8),
  // gpt-5-mini had no step, but since 2026-12-11 the gateways redirect it to
  // gpt-5.6-luna and quote luna's ladder ($0.4/$1.8 above 272K). The usual
  // 2x/1.5x on its own $0.25/$2 row gives $0.5/$3, which covers luna's step.
  "openai/gpt-5-mini": OPENAI_272K(0.5, 3),
  "openai/gpt-5.5": OPENAI_272K(10, 45),
  "openai/gpt-5.5-pro": OPENAI_272K(60, 270),
  "openai/gpt-5.4": OPENAI_272K(5, 22.5),
  "openai/gpt-5.4-pro": OPENAI_272K(60, 270),
  // Anthropic Claude Haiku 5.5: 5x both above 100K, exclusive (catalogue
  // long_context, 2026-12-06). The only Anthropic model with a step so far.
  "anthropic/claude-haiku-5.5": [{ threshold: 100_000, inclusive: false, input: 0.5, output: 2.5 }],
  // Google Gemini Pro: 2x input / 1.5x output above 200K.
  "google/gemini-3.1-pro": GOOGLE_200K(4, 18),
  "google/gemini-2.5-pro": GOOGLE_200K(2.5, 15),
  // xAI Grok: 2x both, from 200K inclusive.
  "xai/grok-4.7": XAI_200K(4, 12),
  "xai/grok-4.6": XAI_200K(4, 12),
  "xai/grok-4.5": XAI_200K(4, 12),
  "xai/grok-4.3": XAI_200K(2.5, 5),
  "xai/grok-build-0.1": XAI_200K(2, 4),
  // Qwen (Base): inclusive steps, flash steps twice.
  "qwen/qwen3.7-plus": [{ threshold: 256_000, inclusive: true, input: 0.96, output: 3.84 }],
  "qwen/qwen3.7-flash": [
    { threshold: 32_000, inclusive: true, input: 0.1, output: 0.4 },
    { threshold: 256_000, inclusive: true, input: 0.2, output: 0.8 },
  ],
};

/**
 * Characters per input token, as the GATEWAY counts them for a quote.
 *
 * Measured 2026-08-13: a 100,000-character prompt quotes ~48,000 input tokens
 * across every model probed (2.08 chars/token). The estimator assumed 4, so it
 * halved the input bill before the price error even applied.
 *
 * It is a CHARACTER count on the gateway too, not a real tokenizer: the same
 * 100k chars of CJK and of ASCII quote the identical amount ($0.098269 on
 * gpt-5.6-terra), so this ratio holds across alphabets. Rounded DOWN to 2 —
 * fewer chars per token means more tokens means a larger reserve, the safe
 * direction.
 */
export const GATEWAY_CHARS_PER_TOKEN = 2;

/**
 * The MEASURED ratio, for reconstructing what actually settled.
 *
 * Same split as TRANSACTION_FEE_USD vs OBSERVED_GATEWAY_TX_FEE_USD, for the same
 * reason: a reserve should round against us, a ledger entry should be accurate.
 * Fitted from live quotes at 10k and 100k characters (2.075 and 2.083); using
 * the conservative 2 here would over-book every large prompt by ~4%.
 */
export const GATEWAY_CHARS_PER_TOKEN_OBSERVED = 2.08;

// ---------------------------------------------------------------------------
// Images and per-message overhead, as the GATEWAY quotes them
// ---------------------------------------------------------------------------
//
// The gateway does not price an image by its bytes. Both chat routes count
// each image as a fixed 1,000 tokens:
//   - /v1/chat/completions puts a 2,500-character placeholder in the prompt
//     per image_url part, at its 2.5 chars/token (blockrun src/app/api/v1/chat/
//     completions/route.ts, messagesForTokenEstimate);
//   - /v1/messages adds IMAGE_QUOTE_TOKENS = 1,000 per image block (blockrun
//     src/lib/quote-input-coverage.ts, estimateAnthropicInputTokens);
// and both then apply estimateInputTokens' 1.2 buffer and its 10 tokens of
// overhead per message (blockrun src/lib/chat-quote.ts).
//
// This server used to size an image at JSON.stringify(part).length — about 80
// characters for a URL, so ~40 tokens against the gateway's 1,200 — and a
// base64 image at its full length (~150K tokens for 300 KB). Harmless while
// the reserve only gated; since the reserve also bounds what the SDK may sign
// (utils/budget.ts, maxCostPerCallFor), claude-opus-5 with four URL images
// was refused unsigned. These mirror the gateway's numbers; move them with it.

/** Tokens the gateway quotes per image, on both chat routes. */
export const GATEWAY_IMAGE_QUOTE_TOKENS = 1000;
/** estimateInputTokens' safety buffer, applied to text and images alike. */
export const GATEWAY_INPUT_TOKEN_BUFFER = 1.2;
/** estimateInputTokens' per-message overhead (role markers, separators), before the buffer. */
export const GATEWAY_MESSAGE_OVERHEAD_TOKENS = 10;

/**
 * One image in the RESERVE's units — characters at GATEWAY_CHARS_PER_TOKEN —
 * so the reserve counts it as the 1,200 tokens the gateway quotes: 2,400.
 */
export const IMAGE_QUOTE_RESERVE_CHARS =
  GATEWAY_IMAGE_QUOTE_TOKENS * GATEWAY_INPUT_TOKEN_BUFFER * GATEWAY_CHARS_PER_TOKEN;

/**
 * One message's overhead in the reserve's units: the 12 buffered tokens
 * (24 characters at 2 chars/token). The `role: ` prefix and the newline the
 * gateway joins messages with are counted per message on top (see
 * promptQuoteChars in tools/chat.ts).
 */
export const MESSAGE_OVERHEAD_RESERVE_CHARS =
  GATEWAY_MESSAGE_OVERHEAD_TOKENS * GATEWAY_INPUT_TOKEN_BUFFER * GATEWAY_CHARS_PER_TOKEN;

/**
 * The most expensive model each tier can settle at. Derived, not hand-written,
 * so adding a model to a tier cannot leave the gate reserving the old maximum.
 *
 * Worst-member (not first-member) is the right bound: the routing loop falls
 * through to a later model whenever an earlier one fails BEFORE taking payment,
 * so any member can be the one that settles.
 */
/**
 * Map a vendor-less model id onto its catalog key.
 *
 * The gateway serves BOTH spellings and charges the same: live unpaid 402s
 * (2026-08-13) quote `gpt-5.4-pro` and `openai/gpt-5.4-pro` at an identical
 * $1.460020, `o1` and `openai/o1` at $0.727420, and serve bare `gpt-oss-120b`
 * free just like `nvidia/gpt-oss-120b`. A genuinely unknown id 400s, so a bare
 * id that resolves is a real, chargeable model.
 *
 * Every table here keys on the prefixed spelling, so without this a bare id fell
 * through to DEFAULT_CHAT_PRICE and reserved a fraction of what settles —
 * gpt-5.4-pro 5.16x short, o1 2.57x — reopening, on a different spelling, the
 * exact defect the tables were added to close. The mirror case bit too: bare
 * `gpt-oss-120b` failed the `startsWith("nvidia/")` free check, so an exhausted
 * budget refused a $0 call and the free-tier truncation warning went silent.
 *
 * chat-anthropic.ts already normalised bare -> prefixed for the LEDGER; this is
 * the same normalisation for the GATE, which is where the money decision is.
 * Post-slash segments are unique across the catalog (pinned by a test), so the
 * mapping is unambiguous — with one deliberate exception class: a $0 NVIDIA
 * mirror whose bare name is also a PAID model's (nvidia/deepseek-v4-pro vs
 * deepseek/deepseek-v4-pro was the case, until the mirror was retired on
 * 2026-10-20; none remain). There the paid id must own the bare spelling:
 * mapping it to the free mirror would reserve $0 for a paid call, the gate
 * bypass this file exists to prevent. Free ids go in FIRST so any paid id
 * with the same bare name overwrites them.
 */
const BARE_TO_PREFIXED: Record<string, string> = Object.fromEntries(
  [
    ...FREE_CHAT_MODELS,
    ...Object.keys(CHAT_PRICE_PER_MTOKEN),
    ...Object.keys(LONG_CONTEXT_PRICE_PER_MTOKEN),
    ...Object.values(MODEL_TIERS).flat(),
  ]
    .filter((id: string) => id.includes("/"))
    .map((id: string) => [id.slice(id.indexOf("/") + 1), id]),
);

/** $0 ids whose bare spelling belongs to a paid model (see BARE_TO_PREFIXED). */
export const FREE_SHADOWED_BY_PAID: ReadonlySet<string> = new Set(
  [...FREE_CHAT_MODELS].filter((id) => BARE_TO_PREFIXED[id.slice(id.indexOf("/") + 1)] !== id),
);

export function canonicalChatModel(model: string): string {
  const id = model.trim();
  if (Object.hasOwn(CHAT_PRICE_PER_MTOKEN, id)) return id;
  // hasOwn, not `??` — BARE_TO_PREFIXED is an object literal and `model` is a
  // free-form z.string(); "constructor"/"toString" must not resolve here.
  return Object.hasOwn(BARE_TO_PREFIXED, id) ? BARE_TO_PREFIXED[id] : id;
}

export const TIER_WORST_PRICE: Record<RoutingMode, { input: number; output: number }> =
  Object.fromEntries(
    (Object.keys(MODEL_TIERS) as RoutingMode[]).map((mode) => {
      const rates = MODEL_TIERS[mode].map((id: string) =>
        Object.hasOwn(CHAT_PRICE_PER_MTOKEN, id)
          ? CHAT_PRICE_PER_MTOKEN[id]
          : (FREE_CHAT_MODELS.has(id) ? { input: 0, output: 0 } : DEFAULT_CHAT_PRICE),
      );
      return [mode, {
        input: Math.max(...rates.map((r) => r.input)),
        output: Math.max(...rates.map((r) => r.output)),
      }];
    }),
  ) as Record<RoutingMode, { input: number; output: number }>;

/**
 * The long-context step a prompt of `inputTokens` reaches on `model`, or null
 * when it reaches none (or the model has no steps). `model` must already be
 * canonical. hasOwn-guarded: `model` is caller-controlled, and an inherited
 * Object.prototype key must not resolve to a function here.
 */
export function longContextStep(model: string, inputTokens: number): LongContextStep | null {
  if (!Object.hasOwn(LONG_CONTEXT_PRICE_PER_MTOKEN, model)) return null;
  let reached: LongContextStep | null = null;
  for (const step of LONG_CONTEXT_PRICE_PER_MTOKEN[model]) {
    if (step.inclusive ? inputTokens >= step.threshold : inputTokens > step.threshold) reached = step;
  }
  return reached;
}

/**
 * `base` raised to the long-context step `inputTokens` reaches on `model`.
 * Component-wise max: a step can only raise what would be reserved or booked,
 * never lower it (see LONG_CONTEXT_PRICE_PER_MTOKEN). Pure in prompt size.
 */
export function chatRateAt(
  model: string,
  base: { input: number; output: number },
  inputTokens: number,
): { input: number; output: number } {
  const step = longContextStep(model, inputTokens);
  if (!step) return base;
  return { input: Math.max(base.input, step.input), output: Math.max(base.output, step.output) };
}

/**
 * The rate a QUOTE prices a call at, which is what a reserve has to cover:
 * chatRateAt (list rate, raised to the long-context step), with the input rate
 * raised once more to the cache-write rate for the models whose quote carries
 * the write premium (CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN), scaled to the step
 * the prompt reaches. Never lowers either component. `model` must already be
 * canonical. The platform fee is NOT in here; it multiplies the total.
 *
 * The ledgers keep chatRateAt: the account rail bills reported usage, and no
 * write-quoted model is served on the native /v1/messages path.
 */
export function chatQuoteRateAt(
  model: string,
  base: { input: number; output: number },
  inputTokens: number,
): { input: number; output: number } {
  const rate = chatRateAt(model, base, inputTokens);
  if (!Object.hasOwn(CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN, model)) return rate;
  const listInput = Object.hasOwn(CHAT_PRICE_PER_MTOKEN, model) ? CHAT_PRICE_PER_MTOKEN[model].input : 0;
  if (!(listInput > 0)) return rate;
  const step = longContextStep(model, inputTokens);
  const tierInput = step ? step.input : listInput;
  const write = CACHE_WRITE_QUOTED_PRICE_PER_MTOKEN[model] * (tierInput / listInput);
  return { input: Math.max(rate.input, write), output: rate.output };
}

/**
 * TIER_WORST_PRICE at a given prompt size: the most expensive rate any member
 * of the tier can settle at once long-context steps (and any quoted cache-write
 * premium, chatQuoteRateAt) apply. Equal to TIER_WORST_PRICE[mode] below every
 * member's threshold while no member is cache-write quoted.
 */
export function tierWorstPriceAt(mode: RoutingMode, inputTokens: number): { input: number; output: number } {
  const rates = MODEL_TIERS[mode].map((id: string) => {
    if (FREE_CHAT_MODELS.has(id) && !Object.hasOwn(CHAT_PRICE_PER_MTOKEN, id)) return { input: 0, output: 0 };
    const base = Object.hasOwn(CHAT_PRICE_PER_MTOKEN, id) ? CHAT_PRICE_PER_MTOKEN[id] : DEFAULT_CHAT_PRICE;
    return chatQuoteRateAt(id, base, inputTokens);
  });
  return {
    input: Math.max(...rates.map((r) => r.input)),
    output: Math.max(...rates.map((r) => r.output)),
  };
}

/**
 * Per-model and whole-loop deadlines for the mode:"free" routing fallback.
 *
 * Free NVIDIA models do not fail by erroring, they fail by CRAWLING — the
 * measurement that got mistral-large-3-675b excluded was 2s on a toy ping and
 * 123.2s on a real 1.5K-token prompt. The SDK's default request timeout is
 * 600s, so before these bounds existed a single degraded entry could hold an
 * MCP tool call for ten minutes before the loop fell through to the next model,
 * and a fully degraded tier for seven times that.
 *
 * Healthy free models answer a real prompt in 1.7-12s (measured 2026-07-21 on
 * both chains), so 60s is roughly a 5x margin over the slowest healthy case and
 * still leaves room for a long generation. A model that has not answered by
 * then is not worth waiting for when the next one is a second away.
 *
 * The cumulative deadline is what actually bounds what the caller feels: it
 * caps the whole loop regardless of how many models free[] holds, so adding a
 * ninth entry can never lengthen the worst case again.
 */
export const FREE_MODEL_TIMEOUT_MS = 60_000;
export const FREE_TIER_DEADLINE_MS = 150_000;

/**
 * The free NVIDIA path SILENTLY TRUNCATES the prompt at 131,072 CHARACTERS.
 *
 * CHARACTERS — not bytes, not tokens. 0.32.2 shipped this as a BYTE cap and was
 * wrong; 0.32.3 corrects it. The original sweep only ever probed ASCII, where
 * bytes and characters are the same number, so the two hypotheses were
 * indistinguishable. Re-probed 2026-07-21 with CJK, which separates them at 3
 * bytes per character:
 *
 *     ASCII  131,000 chars / 131,000 B -> prompt_tokens  16,440   intact
 *     ASCII  135,000 chars / 135,000 B -> prompt_tokens  16,443   capped
 *     ASCII  400,000 chars / 400,000 B -> prompt_tokens  16,443   capped, identical
 *     CJK     50,000 chars / 150,000 B -> prompt_tokens  50,065   INTACT
 *     CJK    131,000 chars / 393,000 B -> prompt_tokens 131,065   INTACT
 *     CJK    135,000 chars / 405,000 B -> prompt_tokens 131,043   capped
 *
 * A 393 KB CJK prompt passes through whole, so the limit cannot be on bytes.
 * 131,065 tokens is accepted while 16,443 is refused further input, so it is not
 * on tokens either. Both alphabets cap at the same ~131,072 characters.
 *
 * Why the direction of the error matters: UTF-8 byte length is always >= JS
 * string length, so a byte-based check can only ever OVER-fire. It never missed
 * a real truncation — it invented ones that never happened, bolting a
 * "⚠️ TRUNCATED" warning onto complete, correct answers for any non-ASCII prompt
 * (CJK, Cyrillic, Greek, Thai, emoji) and advising the caller to move to a PAID
 * model. That pushed agents off a working $0 path into real USDC spend on a
 * false premise, which is worse than the silence it was meant to fix.
 *
 * Still true and still the reason this exists: the truncation is invisible —
 * HTTP 200, confident well-formed answer, no error and no finish_reason signal,
 * with usage.prompt_tokens the only tell. And it is NOT a gateway-wide cap:
 * paid models scale linearly past it (the 402 quote for gpt-5.6-terra reads
 * ~12,016 input tokens at 25 KB and ~192,016 at 400 KB, no ceiling), so the
 * "1M context" noted against deepseek-v4-flash is unreachable on the free tier.
 *
 * Measure in JS string length (UTF-16 code units). Astral characters (emoji
 * beyond the BMP) count as 2, which errs toward warning slightly early — the
 * safe direction, and far smaller than the 3x error being corrected here.
 */
export const FREE_TIER_MAX_PROMPT_CHARS = 131_072;

export const BASE_TOKENS: Record<string, string> = {
  ETH: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
  WETH: "0x4200000000000000000000000000000000000006",
  USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  USDbC: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA",
  DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
  cbETH: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22",
};
