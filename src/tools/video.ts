// src/tools/video.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { assertQuoteNearEstimate, quoteCeilingAtomic, readableQuoteUsd, reserveBudget, recordActualSpend } from "../utils/budget.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import { formatError, hasLabelledServerStatus } from "../utils/errors.js";
import { launchTopUp } from "../utils/onramp.js";
import { fetchWithTimeout, isTimeoutError } from "../utils/http.js";
import { JobFailedError, pollTimeoutFor } from "../utils/poll.js";
import { sendPaid, settleGiveUp, trackPaidRequest } from "../utils/in-flight.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";
import { mediaMarkup } from "../utils/media-markup.js";
import { activeRail } from "../utils/rail.js";
import { apiBaseFor, getApiBase, getChain, getOrCreateWalletKey, resolveGatewayUrl, type PaymentChain } from "../utils/wallet.js";
import { isApiKeyMode } from "../utils/auth.js";
import { apiKeyAsyncPost, BilledJobError } from "../utils/api-key-call.js";
import { evmPaymentTerms, railNetwork } from "../utils/payment-terms.js";
import { isBlockedFetchHostResolved } from "../utils/ssrf.js";
import { CANCELLED_BEFORE_PAYMENT, defaultJobRegistry, jobHandler, type JobRail, type JobRegistry } from "../utils/jobs.js";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPaymentPayload,
  parsePaymentRequired,
  extractPaymentDetails,
} from "@blockrun/llm";

// Overall budget for the async flow (submit + client-side polling).
// Seedance 2.5 30s jobs can take 5-8 minutes in production.
//
// These four constants are one invariant, not four independent knobs. The
// signed EIP-3009 authorization dies at startedAt + VIDEO_PAYMENT_AUTH_SECONDS,
// and settlement happens server-side on the poll that answers "completed" — so
// a poll still IN FLIGHT past validBefore fails settlement for a video that
// actually generated (see the blockrun_music entry in CHANGELOG for the same
// bug). The loop below therefore clamps its last poll to the remaining budget,
// which keeps worst-case wall time at exactly VIDEO_TOTAL_BUDGET_MS:
//
//   VIDEO_TOTAL_BUDGET_MS + 60s margin <= VIDEO_PAYMENT_AUTH_SECONDS
//
// Without that clamp the true worst case is budget + interval + poll timeout,
// which at 540s/5s/90s lands 35s PAST a 600s authorization.
export const VIDEO_TOTAL_BUDGET_MS = 540_000;
export const POLL_INTERVAL_MS = 5_000;
// The gateway's poll route declares `export const maxDuration = 60` (blockrun
// src/app/api/v1/videos/generations/[id]/route.ts), so a poll that has not
// answered in 60s never will — waiting 90 was 30s of the signed authorization's
// window spent on a request the server had already abandoned. The Solana helper
// already capped its poll at the route's own limit; this matches it.
export const VIDEO_POLL_TIMEOUT_MS = 60_000;
// Lifetime of the signed payment authorization, in seconds. Exported so the
// margin above is asserted against the value the request actually sends,
// rather than a literal restated in the test.
export const VIDEO_PAYMENT_AUTH_SECONDS = 600;
// Solana has no EIP-3009 validBefore to stay inside: utils/solana-402.ts
// polls with the wallet's ownership proof (no payment) and signs the one SPL
// payment only when the gateway reports the video ready, so
// the budget is bounded by the tool's patience, not an authorization. Measured
// from the helper's entry (quote + submit + polling), so the description's
// "15 min Solana hard cap" is a true total, not a polling budget that starts
// after a submit of unbounded length.
export const SOLANA_VIDEO_TOTAL_BUDGET_MS = 900_000;
// The longest a caller may ask one blockrun_video call to wait (wait_seconds)
// before it answers with a job handle: the longest budget any rail has. The
// job itself runs on the deadlines above whatever the caller waits.
export const VIDEO_MAX_WAIT_SECONDS = SOLANA_VIDEO_TOTAL_BUDGET_MS / 1000;

// Video pricing mirrors the gateway's calculateVideoPrice() + addTransactionFee()
// (blockrun/src/lib/models.ts). Two regimes:
//
//   Seedance (token360)   duration x tokens/sec x resolutionFactor x $/1M-tokens
//   Grok                  duration x $/sec (by resolution; see GROK_PRICE_PER_SECOND)
//
// Seedance then x the 5% margin (Grok carries none since 2026-08-13), plus the
// flat x402 transaction fee, once.
//
// The margin and the fee are the part this table used to omit — the estimate was
// the BASE, so every video model under-reserved (verify:prices, 2026-08-07: 9/9
// short, up to $0.021 on a 30s clip). Do not store a display per-second rate
// here: /v1/models publishes those FLOORED to 3dp, which is exactly the wrong
// direction for a budget gate.
//
// 1.0 SINCE 2026-11-30: the gateway dropped the 5% media markup on token-priced
// video too (blockrun 87192b87, PF-11/PF-16 in
// specs/2026-11-30-remove-platform-fee.md). verify:prices then found every
// Seedance row reserving ~5% above the live quote. Kept as a factor so a
// reinstated markup is one number.
const VIDEO_MARGIN = 1.0;

// Rate card. Seedance per-1M-token rates were cut by token360 and repriced
// upstream on 2026-08-07 alongside the 2.5 launch (1.5-pro 4.32→3.108,
// 2.0-fast 11.2→7.252, 2.0 14→9.9715); the MCP table had never followed, so
// Seedance estimates were also 30-40% high on the base before the margin.
const SEEDANCE_TOKENS_PER_SECOND = 21_690; // 720p + audio baseline
const SEEDANCE_PRICE_PER_MTOKENS: Record<string, number> = {
  "bytedance/seedance-1.5-pro": 3.108,
  // 2.0-mini added 2026-08-12 (gateway registry, probed upstream 2026-08-11):
  // $3.5/M for BOTH text- and image-to-video — the ~40% v2v discount BytePlus
  // lists does not apply to any path we expose, so one rate is correct.
  "bytedance/seedance-2.0-mini": 3.5,
  "bytedance/seedance-2.0-fast": 7.252,
  "bytedance/seedance-2.0": 9.9715,
  "bytedance/seedance-2.5": 13.8565,
};
// Retired video models: ids a caller may still send (an agent's cached schema,
// a saved workflow) that no gateway serves any more. Both answer them with a
// 400 model_retired, so they are refused HERE, before the budget is reserved or
// a quote requested, with a message that names a replacement — rather than
// priced at a stale rate. They are NOT in the schema enum: nothing offers them.
//
// azure/sora-2 (Sora 2 via Azure) was retired on 2026-11-02 on Base and Solana.
// It was the only per-second, margin-carrying model; its pricing, duration and
// Solana-substitution rows went with it.
export const RETIRED_VIDEO_MODELS: Readonly<Record<string, string>> = {
  "azure/sora-2": "azure/sora-2 (Sora 2) was retired on 2026-11-02 and is no longer served by BlockRun. For text- or image-to-video with synced audio use xai/grok-imagine-video-1.5 (up to 1080p) or bytedance/seedance-2.0-fast; bytedance/seedance-2.0 for 4K. No payment was taken.",
};

// xai/grok-imagine-video, probed live 2026-08-13 (unpaid 402s):
//
//   480p (the default)  8s -> $0.401   15s -> $0.751
//   720p                8s -> $0.561   15s -> $1.051
//   1080p / 4K             -> rejected upstream, no quote
//
// Two things changed under us. Grok now HONOURS `resolution` and prices it
// (this client dropped the parameter for every per-second model, so a caller
// asking for 720p silently got 480p), and it no longer carries VIDEO_MARGIN:
// 0.05 x 15 + 0.001 = $0.751 to the micro, where the margin would make it
// $0.7885. Forwarding the parameter without splitting the rate would have
// under-reserved 720p by 1.33x — the parameter and the price had to move
// together, which is why this is one change and not two.
//
// xai/grok-imagine-video-1.5 (added 2026-10-20) follows the same official-
// parity rule — xAI's per-second rate, no margin, plus the flat $0.001
// per-call surcharge the transaction-fee reserve already covers — at
// $0.08 / $0.14 / $0.25 per second for 480p / 720p / 1080p (gateway registry
// pricePerSecondByResolution; GET /v1/models lists the 480p $0.08 default).
// Unlike 1.0 it has a real 1080p tier.
const GROK_PRICE_PER_SECOND: Record<string, Record<string, number>> = {
  "xai/grok-imagine-video": { "480p": 0.05, "720p": 0.07 },
  "xai/grok-imagine-video-1.5": { "480p": 0.08, "720p": 0.14, "1080p": 0.25 },
};

// Token cost scales with output resolution; 21,690 tok/sec is the 720p figure.
// ABOVE 720p the factors are area-proportional (1080p = 2.25x, 4K = 9x). BELOW
// it they are NOT — upstream's published multipliers sit above true area (360p
// is 0.3, not 0.25), and the live 402 agrees with the table, not the geometry.
// So a new tier must be read off a real quote (`npm run verify:prices`), never
// derived. Grok bills per second and ignores this entirely.
// 360p/540p/1K trimmed 2026-08-07: token360's schema lists them for no model,
// so they left the enum too; estimateVideoCost throws on anything missing here.
const RESOLUTION_TOKEN_FACTOR: Record<string, number> = {
  "480p": 0.5,
  "720p": 1,
  "1080p": 2.25,
  "4K": 9,
};

// Models that accept a BytePlus RealFace asset (real_face_asset_id).
// 2.5 is NOT on this list: RealFace is absent from its upstream parameter
// schema and it has not been probed, so we reject client-side rather than
// let the caller pay for a request token360 drops.
const REALFACE_MODELS = new Set([
  "bytedance/seedance-2.0",
  "bytedance/seedance-2.0-fast",
  "bytedance/seedance-2.0-mini", // supportsRealFace in the gateway registry (2026-08-11 probe)
]);

// Models that accept first-and-last-frame interpolation (last_frame_url).
// The upstream schema includes frame interpolation on Seedance 2.5.
const FIRST_LAST_FRAME_MODELS = new Set([
  "bytedance/seedance-1.5-pro",
  "bytedance/seedance-2.0-fast",
  "bytedance/seedance-2.0",
  "bytedance/seedance-2.0-mini",
  "bytedance/seedance-2.5",
]);

// Models that accept reference IMAGES (reference_image_urls), and the per-model
// count ceiling the gateway enforces. Mirrors supportsReferenceImages +
// `seedanceId === "seedance-2.5" ? 30 : 9` in the gateway's video-input.ts.
const REFERENCE_IMAGE_LIMIT: Record<string, number> = {
  "bytedance/seedance-2.0": 9,
  "bytedance/seedance-2.0-fast": 9,
  "bytedance/seedance-2.0-mini": 9,
  "bytedance/seedance-2.5": 30,
};

// Models that accept reference VIDEO/AUDIO clips (r2v): the gateway registry's
// supportsReferenceMedia. 2.5 joined the 2.0 family on 2026-09-26
// (enterprise#297) once its clip ceiling was probed and its per-second rate
// measured. Derived from the ceiling table below, so a model can never accept
// clips here without a ceiling to reserve them at — the gateway refuses a clip
// on a model with no probed ceiling for the same reason.

// Models that accept the 2.x output-bitrate control, and the 1.5-pro-only
// render controls. Named rather than pattern-matched so the guard and the
// message below can never drift from each other.
const BITRATE_MODE_MODELS = new Set([
  "bytedance/seedance-2.0",
  "bytedance/seedance-2.0-fast",
  "bytedance/seedance-2.0-mini",
  "bytedance/seedance-2.5",
]);
const SEEDANCE_15_PRO = "bytedance/seedance-1.5-pro";
const SEEDANCE_25 = "bytedance/seedance-2.5";

/**
 * Reference media is billed per reference SECOND, not per clip.
 *
 * Measured against token360 on 2026-09-23 (blockrun#730): identical 5s renders
 * differing only in the reference clip cost +108,000 tokens for a 5s reference
 * and +324,000 for a 15s one — exactly 3x for exactly 3x the length, so a
 * reference second costs ~21,600 tokens against 21,780 for an output second,
 * with no per-clip component at all. The count-based `1 + videos + 0.3*audios`
 * term this replaces was right only when the clip happened to be as long as the
 * render, and under-reserved 2-3.2x otherwise.
 *
 * Re-measured on seedance-2.5 on 2026-09-25 (enterprise#297): the same 21,600
 * tokens per reference second, so the rate follows the reference, not the tier.
 *
 * The caller sends URLs, never durations, so the gateway quotes every clip at
 * ITS MODEL's probed ceiling and the estimate has to assume the same. The
 * ceiling is per model, not global: the provider's own validation error says
 * "must be less than or equal to 15.2" on all three 2.0 SKUs and "… 30.2" on
 * 2.5 — twice as long, so a flat 15.2 would under-reserve a 2.5 clip by half.
 * Mirrors REFERENCE_CEILING_SECONDS in the gateway's lib/models.ts.
 * Over-reserving a short clip is the only direction the account rail can
 * recover from: it bills at submit with no 402 to correct against.
 */
const REFERENCE_TOKENS_PER_SECOND = 21_600;
const REFERENCE_AUDIO_SECOND_FACTOR = 0.3;
const REFERENCE_CEILING_SECONDS: Record<string, number> = {
  "bytedance/seedance-2.0": 15.2,
  "bytedance/seedance-2.0-fast": 15.2,
  "bytedance/seedance-2.0-mini": 15.2,
  "bytedance/seedance-2.5": 30.2,
};
const REFERENCE_MEDIA_MODELS = new Set(Object.keys(REFERENCE_CEILING_SECONDS));
const MAX_REFERENCE_CLIPS = 3;

/** One reference clip's billed ceiling on `model`, in seconds, or undefined if it takes no clips. */
export function referenceCeilingSeconds(model: string): number | undefined {
  return Object.hasOwn(REFERENCE_CEILING_SECONDS, model) ? REFERENCE_CEILING_SECONDS[model] : undefined;
}

const VIDEO_DEFAULT_DURATION: Record<string, number> = {
  "xai/grok-imagine-video": 8,
  "xai/grok-imagine-video-1.5": 8,
  "bytedance/seedance-1.5-pro": 5,
  "bytedance/seedance-2.0-fast": 5,
  "bytedance/seedance-2.0": 5,
  // mini does NOT inherit 2.5's -1 default: an explicit duration survives
  // upstream (probed 2026-08-11 — 15s requested resolved to 15).
  "bytedance/seedance-2.0-mini": 5,
  // token360 defaults 2.5's duration to -1 ("model picks"), which no prepay
  // gateway can quote — the 402 is signed BEFORE generation and binds billing to
  // a stated length. The GATEWAY is what pins it: its registry sets
  // defaultDurationSeconds 5 for 2.5, and a probe with no duration_seconds
  // quotes exactly the 5s price. This entry mirrors that so the local reserve
  // matches; the handler still omits duration_seconds when the caller does.
  "bytedance/seedance-2.5": 5,
};

// Per-model duration windows. The gateway rejects out-of-range durations with a
// 400 before quoting, so this costs nothing upstream — it just turns a round
// trip into an immediate, specific message. Source: models.ts min/max.
const VIDEO_DURATION_RANGE: Record<string, { min: number; max: number }> = {
  "xai/grok-imagine-video": { min: 1, max: 15 },
  "xai/grok-imagine-video-1.5": { min: 1, max: 15 },
  "bytedance/seedance-1.5-pro": { min: 4, max: 12 },
  "bytedance/seedance-2.0-mini": { min: 4, max: 15 },
  "bytedance/seedance-2.0-fast": { min: 4, max: 15 },
  "bytedance/seedance-2.0": { min: 4, max: 15 },
  "bytedance/seedance-2.5": { min: 4, max: 30 },
};

// Which resolutions each Seedance SKU actually accepts — token360's OWN
// published parameter schema (GET /v1/models/{id} -> parameter_schema), verified
// live 2026-08-07. The gateway's checkUnsupportedVideoInput will derive from
// the same source once blockrun PR #353 lands (machine-written snapshot);
// until it deploys, production still runs the OLD wide tables and this client
// is the only gate. THIS table is a hand-copy of that probe run — re-check it
// whenever the gateway resyncs its snapshot.
// The verify:prices matrix probes each model at its ceiling tier, so a gateway
// that starts quoting (or stops quoting) a tier this table disagrees with
// shows up in the free 402 sweep.
//
// No t2v/i2v split: the schema is per-model, and probing shows everything it
// lists passes in both modes, while 540p/1K hard-reject upstream even
// image-conditioned. We allow exactly the schema, nothing more — a few
// off-schema values PASS submit validation (2.0-fast 1080p, 1.5-pro 540p) but
// "passes validation" is not "renders": 1.5-pro historically echoed 2K/4K,
// billed the requested tier, and rendered 720p. Off-schema acceptance can
// silently downscale while billing the higher tier, so it stays out.
export const SEEDANCE_RESOLUTIONS: Record<string, { resolutions: Set<string>; note: string }> = {
  "bytedance/seedance-1.5-pro": {
    resolutions: new Set(["480p", "720p", "1080p"]),
    note: "1080p is the ceiling — only bytedance/seedance-2.0 renders true 4K",
  },
  "bytedance/seedance-2.0-fast": {
    resolutions: new Set(["480p", "720p"]),
    note: "720p is the ceiling on 2.0-fast — for 1080p use bytedance/seedance-1.5-pro (cheapest) or bytedance/seedance-2.0 (also 4K)",
  },
  "bytedance/seedance-2.0-mini": {
    resolutions: new Set(["480p", "720p"]),
    note: "720p is the ceiling on 2.0-mini — for 1080p use bytedance/seedance-1.5-pro (cheapest) or bytedance/seedance-2.0 (also 4K)",
  },
  "bytedance/seedance-2.0": {
    resolutions: new Set(["480p", "720p", "1080p", "4K"]),
    note: "the only model that renders true 4K (3840x2160)",
  },
  "bytedance/seedance-2.5": {
    resolutions: new Set(["480p", "720p"]),
    note: "2.5 caps at 720p — it trades resolution for length (up to 30s). Use bytedance/seedance-2.0 for 1080p or 4K",
  },
};

/**
 * Grok's own supported set, kept in the same shape as SEEDANCE_RESOLUTIONS so the
 * handler's ceiling check works for both. 1080p and 4K are refused here because
 * the gateway refuses them too (no 402 at all on a live probe) — better an
 * immediate, specific message than a round trip that returns nothing useful.
 */
const GROK_RESOLUTIONS: Record<string, { resolutions: Set<string>; note: string }> = {
  "xai/grok-imagine-video": {
    resolutions: new Set(["480p", "720p"]),
    note: "grok-imagine-video renders 480p (default, ~$0.05/sec) or 720p (~$0.07/sec) — for 1080p use grok-imagine-video-1.5 or a Seedance model; for 4K, seedance-2.0",
  },
  "xai/grok-imagine-video-1.5": {
    resolutions: new Set(["480p", "720p", "1080p"]),
    note: "grok-imagine-video-1.5 renders 480p (default, ~$0.08/sec), 720p (~$0.14/sec) or 1080p (~$0.25/sec) — for 4K use bytedance/seedance-2.0",
  },
};

/**
 * What the budget gate reserves for one video job — the CHARGE, not the base.
 *
 * Exported so `npm run verify:prices` can probe it against the live 402: video
 * is the priciest call this server can issue and was the last paid estimator the
 * script did not cover, which is how a 30-40% stale Seedance table and a missing
 * margin both survived. The handler still re-reserves from the 402 before
 * paying on the wallet rails — but reference media is served ONLY by the
 * account rail, which bills at submit with no quote, so for those calls the
 * number this function returns is the only budget control there is. It prices
 * reference clips the way the gateway does: per reference second, at the
 * model's own ceiling (15.2s on the 2.0 family, 30.2s on 2.5). See
 * REFERENCE_TOKENS_PER_SECOND.
 */
export function estimateVideoCost(model: string, durationSeconds?: number, resolution?: string, references: { videos?: number; audios?: number } = {}, rail?: string): number {
  // Validated BEFORE the model dispatch below, not inside the Seedance branch.
  // Sitting inside it made the check fail OPEN for every other model: grok
  // (and sora, before it was retired) fell through to its own table, so a
  // caller passing references there got them silently dropped — the same "priced as something it is not" shape
  // the throw-never-default rule above exists to prevent.
  const videos = references.videos ?? 0;
  const audios = references.audios ?? 0;
  if (![videos, audios].every(n => Number.isInteger(n) && n >= 0 && n <= MAX_REFERENCE_CLIPS)) {
    throw new Error(`Invalid reference counts (videos=${videos}, audios=${audios}) — each must be a whole number from 0 to ${MAX_REFERENCE_CLIPS}.`);
  }
  if ((videos > 0 || audios > 0) && !Object.hasOwn(SEEDANCE_PRICE_PER_MTOKENS, model)) {
    throw new Error(`Model "${model}" is not token-priced, so reference media cannot be reserved for it — refusing to price ${videos} video / ${audios} audio references at zero.`);
  }
  // A token-priced model with no probed ceiling (1.5-pro) takes no clips at
  // all; borrowing another model's number would price a clip it cannot have.
  const referenceCeiling = referenceCeilingSeconds(model);
  if ((videos > 0 || audios > 0) && referenceCeiling === undefined) {
    throw new Error(`Model "${model}" has no reference-clip ceiling, so reference media cannot be reserved for it — refusing to price ${videos} video / ${audios} audio references at another model's ceiling.`);
  }
  // THROW, never default. A model or resolution missing from the tables below
  // can only mean someone added it to the zod enum and forgot the rate — and a
  // `?? 0.05` there would price a $0.32/sec render as grok, a 6x under-reserve
  // delivered silently. Failing the call is strictly cheaper than that. Object
  // literals also resolve prototype keys ("constructor" yields a function that
  // survives `!== undefined` and makes the arithmetic NaN, which withTxFee turns
  // into a $0 reservation the budget gate always allows), so every lookup is
  // hasOwn-guarded — this is the same fail-open that once poisoned the ledger
  // via the modal GPU table (see utils/tx-fee.ts).
  const seconds = durationSeconds
    ?? (Object.hasOwn(VIDEO_DEFAULT_DURATION, model) ? VIDEO_DEFAULT_DURATION[model] : undefined)
    ?? 8;

  if (Object.hasOwn(SEEDANCE_PRICE_PER_MTOKENS, model)) {
    const res = resolution ?? "720p";
    if (!Object.hasOwn(RESOLUTION_TOKEN_FACTOR, res)) {
      throw new Error(`No token factor for resolution "${res}" — refusing to reserve at the 720p rate.`);
    }
    // Reference seconds, not clips: every clip is quoted at its model's ceiling
    // because the caller sends a URL and nothing here can read its duration.
    const referenceSeconds = (referenceCeiling ?? 0) * (videos + REFERENCE_AUDIO_SECOND_FACTOR * audios);
    // The reference term floors its resolution factor at 1, as the gateway's
    // does: 21,600 was measured at 720p and whether upstream scales reference
    // tokens by the OUTPUT resolution is unprobed, so 480p must not bill under
    // the one rate actually measured.
    const tokens = seconds * SEEDANCE_TOKENS_PER_SECOND * RESOLUTION_TOKEN_FACTOR[res]
      + referenceSeconds * REFERENCE_TOKENS_PER_SECOND * Math.max(RESOLUTION_TOKEN_FACTOR[res], 1);
    // Arc still adds the 5% media markup (utils/media-markup.ts).
    return withTxFee((tokens * SEEDANCE_PRICE_PER_MTOKENS[model] / 1_000_000) * VIDEO_MARGIN * mediaMarkup(rail));
  }

  if (Object.hasOwn(GROK_PRICE_PER_SECOND, model)) {
    // Defaults to 480p — the tier the gateway renders when no resolution is
    // sent, confirmed by the default quote matching the explicit 480p one
    // (both Grok models share defaultResolution "480p" in the registry).
    const res = resolution ?? "480p";
    const rates = GROK_PRICE_PER_SECOND[model];
    if (!Object.hasOwn(rates, res)) {
      throw new Error(`${model.slice(model.indexOf("/") + 1)} does not render "${res}" — refusing to reserve at the 480p rate.`);
    }
    return withTxFee(rates[res] * seconds); // no margin, see above
  }

  if (Object.hasOwn(RETIRED_VIDEO_MODELS, model)) throw new Error(RETIRED_VIDEO_MODELS[model]);
  throw new Error(`No price for video model "${model}" — refusing to reserve a guessed rate.`);
}

/**
 * Refuse a 402 whose price is far above what the estimator (and the description
 * the model read) said this call costs. See assertQuoteNearEstimate for the
 * rule; this adds the chain-switch hint. Found live 2026-09-08: sol.blockrun.ai
 * quoted azure/sora-2 (since retired) as "Seedance 2.0 Pro video generation
 * (5s)" at $1.135480 against Base's $0.421001.
 */
export function assertVideoQuoteSane(
  quotedUsd: number | null,
  estimatedCost: number,
  model: string,
  chain: PaymentChain,
  quotedFor?: string,
): void {
  const hint = chain === "solana"
    ? `Retry on Base (blockrun_wallet action:"chain" chain:"base") or pick another model.`
    : chain === "arc"
      ? `Retry on Base (blockrun_wallet action:"chain" chain:"base") or pick another model.`
      : `Retry on Solana (blockrun_wallet action:"chain" chain:"solana") or pick another model.`;
  assertQuoteNearEstimate(quotedUsd, estimatedCost, { what: `${model} video`, quotedFor, hint });
}

/**
 * The wallet refused to pay: a 402 that came back on a request CARRYING the
 * signature. The SDK's PaymentError (and the helpers' own) set `name` to
 * "PaymentError"; the Base rail below throws the same shape. Checked by name
 * rather than `instanceof` so the module does not need a static import of the
 * SDK class — every handler suite that mocks @blockrun/llm lists its exports
 * by hand (chat-stream.ts classifies the same way).
 *
 * This replaces isPaymentRejectionError's substring match on "insufficient" /
 * "balance" / "rejected": an upstream safety filter's "Your request was
 * rejected …" arrived through the same catch and was reported as an empty
 * wallet — with a Coinbase top-up page opened on Base — while the message
 * itself said no payment was taken (audit round 3, C36).
 */
function isPaymentRefusal(err: unknown): boolean {
  return err instanceof Error && err.name === "PaymentError";
}

/**
 * Everything blockrun_video does before its budget gate that needs no I/O
 * (see utils/preflight.ts): the retired-model answer, the rail-only reference
 * media, the RealFace / first-and-last-frame / reference combinations, the
 * per-model output controls, resolution sets and duration windows, and then
 * the reserve. The handler calls it first; blockrun_quote calls the same
 * function. The one pre-gate check left in the handler is the resolved-host
 * SSRF check on caller URLs, which needs DNS.
 */
export function videoPreflight(args: {
  model?: string;
  image_url?: string;
  real_face_asset_id?: string;
  duration_seconds?: number;
  resolution?: string;
  last_frame_url?: string;
  reference_image_urls?: string[];
  reference_videos?: Array<{ url: string }>;
  reference_audios?: Array<{ url: string }>;
  bitrate_mode?: string;
  output_format?: string;
  camera_fixed?: boolean;
  safety_identifier?: string;
  seed?: number;
  watermark?: boolean;
  return_last_frame?: boolean;
}, rail: string = activeRail()): Preflight<{ model: string; billedSeconds: number; hasResolutionTable: boolean }> {
  const {
    model, image_url, real_face_asset_id, duration_seconds, resolution, last_frame_url,
    reference_image_urls, reference_videos, reference_audios, bitrate_mode, output_format,
    camera_fixed, safety_identifier, seed, watermark, return_last_frame,
  } = args;
  const refuse = (reason: string) => ({ ok: false as const, reason });
  const selectedModel = model || "xai/grok-imagine-video";

  // A retired id is answered first: no budget reserved, no quote asked.
  // The schema enum no longer offers it, but a direct or stale-schema
  // invocation must still get a named replacement, not a guessed price.
  if (Object.hasOwn(RETIRED_VIDEO_MODELS, selectedModel)) return refuse(RETIRED_VIDEO_MODELS[selectedModel]);
  const refs = Boolean(reference_image_urls?.length || reference_videos?.length || reference_audios?.length);

  // Answered BEFORE every other guard, because the rail fact dominates
  // them. Reference media is an api.blockrun.ai capability: BOTH wallet
  // gateways answer any reference_* field with a 400 before quoting
  // (blockrun#728, blockrun-sol#374; live-probed 2026-09-26 on
  // blockrun.ai and sol.blockrun.ai). Ranked below the frame-seed guards
  // it cost three round trips to learn the one thing that mattered — a
  // 2.5 reference request with last_frame_url was told to add image_url,
  // then that frame seeds and references do not mix, and only then that
  // the rail cannot serve it at all.
  if (refs && rail !== "account") {
    return refuse(`Reference media (reference_image_urls / reference_videos / reference_audios) is served only by the BlockRun account rail (api.blockrun.ai). The Base and Solana gateways refuse it with a 400 before quoting. Set BLOCKRUN_API_KEY to use the account rail, or drop the reference fields — image_url / last_frame_url frame seeding works on the wallet rails. No payment was taken.`);
  }

  // Second for the same reason: with references present, every
  // frame-seed guard below answers the wrong question. A reference
  // request carrying last_frame_url and no image_url was told to add
  // image_url, and only on the resubmit that frame seeds and references
  // do not mix at all.
  if (refs && (image_url || last_frame_url || real_face_asset_id)) {
    return refuse(`Reference inputs cannot be combined with frame seeds — reference mode and first-frame seeding are mutually exclusive. Drop ${[image_url && "image_url", last_frame_url && "last_frame_url", real_face_asset_id && "real_face_asset_id"].filter(Boolean).join(" / ")}, and pass character or style images as reference_image_urls instead.`);
  }

  // RealFace guardrails — fail fast client-side instead of round-tripping a 400.
  if (real_face_asset_id) {
    if (!REALFACE_MODELS.has(selectedModel)) {
      return refuse(`Model ${selectedModel} does not support RealFace assets. Use ${[...REALFACE_MODELS].join(", ")}.`);
    }
    if (image_url) {
      return refuse("Pass exactly one of real_face_asset_id or image_url — both seed the first frame.");
    }
  }

  // first-and-last-frame interpolation needs a first frame (image_url) and
  // can't be combined with a RealFace seed.
  if (last_frame_url) {
    if (!FIRST_LAST_FRAME_MODELS.has(selectedModel)) {
      // Model list read off the SET, not retyped: 2.5 joined it in
      // 0.53.0 and the hand-maintained sentence did not follow.
      return refuse(`Model ${selectedModel} does not support first-and-last-frame interpolation (last_frame_url). Use ${[...FIRST_LAST_FRAME_MODELS].join(", ")}.`);
    }
    // sol.blockrun.ai is a separate deploy and has not taken 2.5 into
    // its first-and-last-frame list: it answers 400 "does not support
    // first-and-last-frame video" before quoting, where Base quotes the
    // same body (both probed unsigned 2026-09-29; 2.0 / 2.0-fast /
    // 2.0-mini / 1.5-pro quote on both). Refused here by name instead
    // of surfacing as "the endpoint did not return a quote".
    if (selectedModel === SEEDANCE_25 && rail === "solana") {
      return refuse(`${SEEDANCE_25} first-and-last-frame (last_frame_url) is not served by the Solana gateway yet — it refuses the request before quoting. Use it on Base (blockrun_wallet action:"chain" chain:"base") or the account rail (BLOCKRUN_API_KEY), or pick ${[...FIRST_LAST_FRAME_MODELS].filter((m) => m !== SEEDANCE_25).join(", ")}, which support it on Solana. No payment was taken.`);
    }
    if (!image_url) {
      return refuse("last_frame_url (first-and-last-frame interpolation) requires image_url as the first frame.");
    }
    if (real_face_asset_id) {
      return refuse("last_frame_url cannot be combined with real_face_asset_id.");
    }
  }

  // Reference media and the new output controls, checked BEFORE the
  // handler's SSRF loop: those are up to 36 sequential DNS resolutions, and
  // a combination this tool will refuse anyway must not pay for them. Same
  // shape as the RealFace / last_frame_url guards above — a returned
  // refusal, never a throw: a throw lands in the handler catch's money
  // classifier and comes back as "Video generation failed", which reads
  // like a render died when in fact nothing left the machine.
  const media = Boolean(reference_videos?.length || reference_audios?.length);
  const isSeedance = selectedModel.startsWith("bytedance/seedance-");
  // hasOwn, not `!== undefined`: a prototype key ("constructor") would
  // otherwise read as a function here, clear the support check below and
  // make `length > <function>` a NaN-false that bypasses the count cap.
  // Unreachable behind the zod enum today; the estimator's tables are
  // guarded the same way for the same reason.
  const referenceImageLimit = Object.hasOwn(REFERENCE_IMAGE_LIMIT, selectedModel) ? REFERENCE_IMAGE_LIMIT[selectedModel] : undefined;

  if (reference_image_urls?.length) {
    // Two remedies, two messages: "wrong model" and "too many for this
    // model" are not the same fix, and one shared string left the caller
    // unable to tell whether to drop an image or switch model.
    if (referenceImageLimit === undefined) {
      return refuse(`Model ${selectedModel} does not accept reference images (reference_image_urls). Supported: ${Object.keys(REFERENCE_IMAGE_LIMIT).join(", ")}.`);
    }
    if (reference_image_urls.length > referenceImageLimit) {
      return refuse(`${selectedModel} accepts at most ${referenceImageLimit} reference images — got ${reference_image_urls.length}.`);
    }
  }
  if (media && !REFERENCE_MEDIA_MODELS.has(selectedModel)) {
    return refuse(`Model ${selectedModel} does not accept reference video or audio clips. Supported: ${[...REFERENCE_MEDIA_MODELS].join(", ")}.`);
  }
  if (reference_audios?.length && !reference_image_urls?.length && !reference_videos?.length) {
    return refuse("Reference audio requires a reference image or video — combine reference_audios with reference_image_urls or reference_videos.");
  }
  if (bitrate_mode !== undefined && !BITRATE_MODE_MODELS.has(selectedModel)) {
    return refuse(`bitrate_mode requires a Seedance 2.x model — got ${selectedModel}. Supported: ${[...BITRATE_MODE_MODELS].join(", ")}.`);
  }
  if (output_format !== undefined && selectedModel !== SEEDANCE_25) {
    return refuse(`output_format requires ${SEEDANCE_25} — got ${selectedModel}. Every other model returns MP4.`);
  }
  for (const [field, value] of [["seed", seed], ["camera_fixed", camera_fixed]] as const) {
    if (value !== undefined && selectedModel !== SEEDANCE_15_PRO) {
      return refuse(`${field} requires ${SEEDANCE_15_PRO} on this tool — got ${selectedModel}.`);
    }
  }
  for (const [field, value] of [["safety_identifier", safety_identifier], ["watermark", watermark], ["return_last_frame", return_last_frame]] as const) {
    if (value !== undefined && !isSeedance) {
      return refuse(`${field} requires a Seedance model — got ${selectedModel}.`);
    }
  }

  // Resolution ceilings, per model. Seedance and Grok both honour the
  // parameter and are checked against their own supported sets. A model
  // with no resolution table (Sora was the last, retired 2026-11-02) has
  // it DROPPED from the body below rather than rejected — forwarding it
  // there earned a gateway 400, which is the opposite of "ignored".
  const seedanceRes = SEEDANCE_RESOLUTIONS[selectedModel] ?? GROK_RESOLUTIONS[selectedModel];
  if (resolution && seedanceRes && !seedanceRes.resolutions.has(resolution)) {
    return refuse(`${selectedModel} does not render ${resolution}. ${seedanceRes.note}. Supported: ${[...seedanceRes.resolutions].join(", ")}.`);
  }

  const billedSeconds = duration_seconds ?? VIDEO_DEFAULT_DURATION[selectedModel] ?? 8;

  // Duration window — the gateway 400s these before quoting, so failing
  // here just replaces a round trip with a specific message.
  const range = VIDEO_DURATION_RANGE[selectedModel];
  if (range) {
    if (billedSeconds < range.min || billedSeconds > range.max) {
      return refuse(`${selectedModel} supports ${range.min}-${range.max}s — got duration_seconds=${billedSeconds}.${range.max < 30 ? " For longer clips use bytedance/seedance-2.5 (up to 30s)." : ""}`);
    }
  }

  // Image input is NOT discounted upstream on Seedance (only video-to-video
  // is), so text-to-video and image-to-video share one per-second rate.
  let usd: number;
  try {
    usd = estimateVideoCost(selectedModel, billedSeconds, resolution, { videos: reference_videos?.length, audios: reference_audios?.length }, rail);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  return { ok: true, usd, model: selectedModel, billedSeconds, hasResolutionTable: Boolean(seedanceRes) };
}

export function registerVideoTool(server: McpServer, budget: BudgetState, jobs: JobRegistry = defaultJobRegistry): void {
  server.registerTool(
    "blockrun_video",
    {
      description: `Generate short AI videos via BlockRun x402 on the active Base, Solana or Arc chain (async, client-polled).

Turns a text prompt (and optional seed image) into a short video clip (MP4, or MOV on Seedance 2.5). The job is submitted and polled in the background (typical total wall-time 60-180s; 9 min Base / 15 min Solana hard cap). This call waits up to wait_seconds (default 50); if the clip is not ready it answers status "pending" with a job_id while the job keeps running — collect it with blockrun_jobs, never by calling blockrun_video again (that starts and charges a new job). On the wallet rails payment settles only when upstream returns a finished video — if the job fails you are not charged; if this client gives up while a paid poll is still in flight the gateway may still settle, and the error text says so. On the account rail the job is billed when the gateway accepts it, so a job that fails or outlives the poll budget is still charged — the error names it.

Models. Every rate below is what you are CHARGED (margin and transaction fee included), at the 720p baseline Seedance renders by default with synced audio (on for every input):
- xai/grok-imagine-video ($0.05/sec at 480p default, $0.07/sec at 720p; 8s default -> $0.401/clip, 1-15s) — stylized, fast. 480p/720p only.
- xai/grok-imagine-video-1.5 ($0.08/sec at 480p default, $0.14/sec at 720p, $0.25/sec at 1080p; 8s default -> ~$0.64/clip, 1-15s) — xAI's flagship video model with native synced audio; text- or image-to-video. No 4K.
- bytedance/seedance-1.5-pro (~$0.071/sec, 4-12s, 5s default -> ~$0.35/clip) — cheapest Seedance, token-priced upstream
- bytedance/seedance-2.0-mini (~$0.080/sec, 4-15s, 5s default) — 2.0-generation quality at roughly half the 2.0-fast rate; 720p ceiling; supports RealFace, first/last-frame and the full reference set. The CHEAPEST model that takes reference video/audio — prefer it over 2.0 for reference work unless you need 4K.
- bytedance/seedance-2.0-fast (~$0.165/sec, 4-15s, ~60-80s gen) — sweet-spot price/quality; supports RealFace, first/last-frame and the full reference set
- bytedance/seedance-2.0 (~$0.227/sec, 4-15s, up to 4K) — highest quality, and the ONLY model that renders true 4K; supports RealFace, first/last-frame and the full reference set. Also the priciest: 2.0-mini takes the same reference inputs at ~1/3 the rate.
- bytedance/seedance-2.5 (~$0.315/sec, 4-30s, 5s default) — long-form: double 2.0's length ceiling, multilingual. NOT a strict upgrade — it caps at 720p and takes no RealFace, though it does take first/last-frame, up to 30 reference IMAGES and reference clips. Use 2.0 for 1080p/4K or real-person video.

Image-to-video is NOT cheaper than text-to-video on Seedance — same per-second rate. Higher resolutions ARE more expensive (token-priced: 1080p ~2.25x, 4K ~9x the 720p rate); the 402 quote is authoritative and is what gets charged.

Reference media (reference_image_urls / reference_videos / reference_audios) is served ONLY on the BlockRun account rail (BLOCKRUN_API_KEY) — the Base and Solana gateways refuse it with a 400 before quoting, and this tool refuses it there first. Reference CLIPS are expensive: each one is billed at its model's ceiling (15.2s on the 2.0 family, 30.2s on 2.5) whatever its real length, and that price does NOT shrink with a shorter render or a lower resolution. On seedance-2.0-mini a 5s 720p render goes ~$0.40 -> ~$1.61 with one reference video (~4x), ~$5.10 with three videos plus three audios (~13x), and ~24x at 480p, where the discount reaches the render but not the clip. Reference IMAGES cost nothing extra. The account rail bills at submit with no quote to correct against, so check blockrun_wallet action:"report" before a large reference job.

RealFace: to generate video of a SPECIFIC real person, first enroll them with blockrun_realface (returns a ta_xxxx asset id), then pass real_face_asset_id here with seedance-2.0, seedance-2.0-fast, or seedance-2.0-mini. Mutually exclusive with image_url.

Returns a permanent blockrun-hosted video URL (the gateway mirrors the asset to GCS so URLs don't expire).`,
      annotations: TOOL_ANNOTATIONS.generative,
      inputSchema: {
        prompt: z.string().describe("Text description of the video to generate. E.g. 'a red apple slowly spinning on a wooden table', 'a hummingbird hovering near a red flower, ultra slow motion'"),
        image_url: z.string().url().optional().describe("Optional seed image URL for image-to-video generation"),
        real_face_asset_id: z.string().regex(/^ta_[A-Za-z0-9]+$/, "token360 asset id like 'ta_xxxx'").optional().describe("BytePlus RealFace asset id (from blockrun_realface enroll/list) to generate video of a specific real person. Seedance 2.0 / 2.0-fast / 2.0-mini only (NOT 2.5). Mutually exclusive with image_url."),
        duration_seconds: z.number().int().min(1).max(60).optional().describe("Duration to bill for. Defaults to the model's own default (8s xAI, 5s Seedance). Per-model range: seedance-1.5-pro 4-12s · seedance-2.0 / 2.0-fast / 2.0-mini 4-15s · seedance-2.5 4-30s · grok-imagine-video / grok-imagine-video-1.5 1-15s."),
        generate_audio: z.boolean().optional().describe("Seedance only: synced audio track. Default ON for every input; pass false for a silent clip. The auto-generated audio is occasionally rejected by upstream moderation ('output audio may contain sensitive information') even for benign prompts — pass false to skip audio and avoid that failure. Ignored by xAI."),
        resolution: z.enum(["480p", "720p", "1080p", "4K"]).optional().describe("Output resolution. Seedance defaults to 720p and is token-priced (~2.25x at 1080p, ~9x at 4K); per-model sets from token360's published schema: seedance-2.0 480p/720p/1080p/4K · 1.5-pro 480p/720p/1080p · 2.0-fast, 2.0-mini and 2.5 480p/720p only. grok-imagine-video honours 480p (default, $0.05/sec) and 720p ($0.07/sec) and rejects anything higher; grok-imagine-video-1.5 honours 480p ($0.08/sec, default), 720p ($0.14/sec) and 1080p ($0.25/sec), not 4K."),
        aspect_ratio: z.enum(["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).optional().describe("Output aspect ratio. Seedance honors the full set; Grok ignores it (the gateway never forwards it to xAI). Defaults to the model's own default. (9:21 removed 2026-08-07 — no Seedance model offers it; use 9:16 for vertical.)"),
        last_frame_url: z.string().url().optional().describe("Seedance 1.5-pro / 2.0 / 2.0-fast / 2.0-mini / 2.5 (2.5 not on the Solana wallet rail): first-and-last-frame interpolation. A second image URL that seeds the FINAL frame so the model tweens from image_url (first frame) → last_frame_url (last frame). Requires image_url; mutually exclusive with real_face_asset_id."),
        model: z.enum(["xai/grok-imagine-video", "xai/grok-imagine-video-1.5", "bytedance/seedance-1.5-pro", "bytedance/seedance-2.0-mini", "bytedance/seedance-2.0-fast", "bytedance/seedance-2.0", "bytedance/seedance-2.5"]).optional().default("xai/grok-imagine-video").describe("Video model to use"),
        reference_image_urls: z.array(z.string().url().max(2048)).min(1).max(30).optional().describe("ACCOUNT RAIL ONLY (BLOCKRUN_API_KEY) — the Base and Solana gateways refuse reference media with a 400. Character/style reference images, cited as 'image 1', 'image 2' in the prompt: up to 9 on seedance-2.0 / 2.0-fast / 2.0-mini, 30 on 2.5. Mutually exclusive with image_url / last_frame_url / real_face_asset_id."),
        reference_videos: z.array(z.object({ url: z.string().url().max(2048) })).min(1).max(3).optional().describe("ACCOUNT RAIL ONLY. Motion reference clips (1-3) on the seedance-2.0 family and 2.5. Each clip is BILLED AT ITS MODEL'S CEILING (15.2s on the 2.0 family, 30.2s on 2.5) whatever its real length, so one clip makes a 5s 720p render cost about 4x (seedance-2.0-mini ~$0.40 -> ~$1.61), ~7x on 2.5, more at 480p."),
        reference_audios: z.array(z.object({ url: z.string().url().max(2048) })).min(1).max(3).optional().describe("ACCOUNT RAIL ONLY. Audio reference clips (1-3), same models. Requires a reference image or video alongside. Billed at 0.3x the video-clip ceiling (15.2s on the 2.0 family, 30.2s on 2.5)."),
        bitrate_mode: z.enum(["standard", "high"]).optional().describe("Seedance 2.x only (2.0, 2.0-fast, 2.0-mini, 2.5): output bitrate. Defaults to standard."),
        output_format: z.enum(["mp4", "mov"]).optional().describe("Seedance 2.5 only: output container. Every other model returns MP4."),
        camera_fixed: z.boolean().optional().describe("Seedance 1.5-pro only: lock the camera so the shot does not drift."),
        safety_identifier: z.string().max(128).optional().describe("Seedance only: an opaque, stable end-user id forwarded upstream for abuse attribution. Not a content filter — do NOT put personal data in it."),
        seed: z.number().int().min(0).max(2_147_483_647).optional().describe("Seedance 1.5-pro only: reproducibility seed. Same seed + same prompt re-renders the same clip."),
        watermark: z.boolean().optional().describe("Seedance only: burn the provider watermark into the output. Defaults off."),
        return_last_frame: z.boolean().optional().describe("Seedance only: also return the final frame as an image URL, to seed the next clip in a chain."),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
        wait_seconds: z.number().int().min(0).max(VIDEO_MAX_WAIT_SECONDS).optional().describe("Seconds to wait for the result before answering \"pending\" with a job_id (default 50, under the ~60s timeout many MCP clients apply). The job runs on either way; collect it with blockrun_jobs."),
      },
    },
    jobHandler(jobs, "blockrun_video", VIDEO_MAX_WAIT_SECONDS, async ({ prompt, image_url, real_face_asset_id, duration_seconds, generate_audio, resolution, aspect_ratio, last_frame_url, reference_image_urls, reference_videos, reference_audios, bitrate_mode, output_format, camera_fixed, safety_identifier, seed, watermark, return_last_frame, model, agent_id }, job) => {
      // Reserve the estimate up front so concurrent calls can't each pass a
      // stale budget; release in finally once the call settles or fails.
      let gate: ReturnType<typeof reserveBudget> | undefined;
      // Visible to the catch, which has to book money that moved without a
      // result: the account rail bills at submit, and a Base poll aborted in
      // flight can still settle server-side. Every give-up also names the job.
      let estimatedCost = 0;
      let quotedUsd: number | null = null;
      let jobId: string | undefined;
      // Whether a request carrying the payment is outstanding, per call (the
      // MCP SDK dispatches tool calls concurrently). Armed the moment a signed
      // request is about to leave — never around the unpaid quote — and
      // settled on every answer; utils/in-flight.ts explains why the
      // hand-rolled boolean this replaces was wrong on every rail.
      const paid = trackPaidRequest();
      // Set once a request carrying the payment has left at all, answered or
      // not. formatError's afterPayment: a 5xx that came back on a signed
      // request is an answer (the tracker settles), but it is not a verdict
      // on the money — the gateway's catch-all 500 does not release the nonce.
      let paidRequestSent = false;
      // The amount booked as settled, once settlement was OBSERVED (a
      // completed poll, an inline 200, the helper returning). Read by the
      // catch: an error after this point — a payload with no URL — is a real
      // charge with an unusable result, and the message has to say the charge
      // stands and the job is claimable, not "failed" with model advice that
      // invites paying again (audit round 3, D13).
      let bookedUsd: number | null = null;
      const book = (paidUsd: number | null) => {
        job.booked(recordActualSpend(budget, paidUsd, estimatedCost, agent_id));
        bookedUsd = paidUsd ?? estimatedCost;
      };
      // The rail and gateway this job pays on, fixed when its paid phase
      // starts (below). Unset before that: the catch then reads them live, as
      // it always did, for the pre-payment refusals.
      let pin: { rail: JobRail; apiBase: string } | undefined;
      const accountRail = () => (pin ? pin.rail === "account" : isApiKeyMode());
      try {
        // Every pre-gate check that needs no I/O, and the reserve — shared with
        // blockrun_quote (videoPreflight above).
        // The rail, read ONCE for the whole call: the preflight prices against
        // it, the dialog shows that price, and the pin below pays and polls on
        // it. Re-reading it after the dialog let a concurrent chain switch
        // reserve one rail's price and sign another's.
        const callRail = activeRail();
        const pre = videoPreflight({ model, image_url, real_face_asset_id, duration_seconds, resolution, last_frame_url, reference_image_urls, reference_videos, reference_audios, bitrate_mode, output_format, camera_fixed, safety_identifier, seed, watermark, return_last_frame }, callRail);
        if (!pre.ok) return { content: [{ type: "text" as const, text: formatError(pre.reason) }], isError: true };
        const { model: selectedModel, billedSeconds } = pre;

        // SSRF guard on caller-supplied URLs, mirroring blockrun_image
        // (src/tools/image.ts). This process never fetches these URLs — the
        // GATEWAY's fetcher does — so this is defense-in-depth plus a saved
        // round trip: a URL pointing at localhost / the metadata endpoint /
        // the private network was previously forwarded, quoted, and PAID for
        // before failing (or worse, succeeding) server-side. Resolved, not
        // literal: wildcard-DNS names like 127.0.0.1.nip.io are public strings
        // that map to private addresses. zod's .url() accepts any scheme, so
        // file:// etc. are rejected here too.
        // Typed explicitly, not inferred: without the annotation a future
        // `.map` callback returning a 1-element array still compiles, yields
        // `value === undefined`, and is skipped by the falsy-continue below —
        // silently dropping the SSRF check for that entire field.
        const urlInputs: Array<readonly [string, string | undefined]> = [
          ["image_url", image_url],
          ["last_frame_url", last_frame_url],
          ...(reference_image_urls ?? []).map(url => ["reference_image_urls", url] as const),
          ...(reference_videos ?? []).map(clip => ["reference_videos", clip.url] as const),
          ...(reference_audios ?? []).map(clip => ["reference_audios", clip.url] as const),
        ];
        // One resolution per HOST, not per URL: 30 reference images on one CDN
        // used to be 30 identical getaddrinfo calls on libuv's 4-thread pool,
        // awaited one at a time, before this call had earned anything.
        const resolvedHosts = new Set<string>();
        for (const [name, value] of urlInputs) {
          if (!value) continue;
          const parsed = new URL(value);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return {
              content: [{ type: "text", text: formatError(`${name} must be an http(s) URL — got scheme "${parsed.protocol}"`) }],
              isError: true,
            };
          }
          if (resolvedHosts.has(parsed.hostname)) continue;
          resolvedHosts.add(parsed.hostname);
          if (await isBlockedFetchHostResolved(parsed.hostname)) {
            return {
              content: [{ type: "text", text: formatError(`${name} resolves to a private/loopback/link-local address (${parsed.hostname}) — refusing to forward it to the gateway.`) }],
              isError: true,
            };
          }
        }

        estimatedCost = pre.usd;
        gate = reserveBudget(budget, agent_id, estimatedCost);
        if (!gate.allowed) {
          return {
            content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }],
            isError: true,
          };
        }
        // Human-in-the-loop (BLOCKRUN_CONFIRM_SPEND=on): ask before signing. A
        // decline returns here — nothing is sent, and the finally releases the
        // reservation. No-ops when off, sub-threshold, or unsupported by the client.
        // Reference clips are billed at their model's ceiling each (15.2s on
        // the 2.0 family, 30.2s on 2.5) and can put a 5s render at 4-24x its
        // usual price; a human approving the charge
        // has to see why, not just a model and a duration.
        const referenceLabel = [
          reference_image_urls?.length && `${reference_image_urls.length} ref image${reference_image_urls.length > 1 ? "s" : ""}`,
          reference_videos?.length && `${reference_videos.length} ref video${reference_videos.length > 1 ? "s" : ""}`,
          reference_audios?.length && `${reference_audios.length} ref audio${reference_audios.length > 1 ? "s" : ""}`,
        ].filter(Boolean).map((x) => ` · ${x}`).join("");
        const confirm = await confirmSpend(server, { usd: estimatedCost, label: `video · ${selectedModel} · ${billedSeconds}s${referenceLabel}` });
        if (!confirm.ok) return { content: [{ type: "text", text: confirm.reason ?? "Charge cancelled." }] };
        // The paid phase starts here: the job is registered (utils/jobs.ts), so
        // a call whose wait window the dialog already used up still gets a handle.
        // Pin the rail and the gateway NOW, for the rest of the job: it can
        // outlive this call (utils/jobs.ts), and a chain switch meanwhile
        // (blockrun_wallet action:"chain") must not send its payment-signed
        // polls to the other chain's gateway, nor reword its outcome for a
        // rail it never paid on. Nothing about what is signed changes.
        // Pinned FULLY from the call's single rail read (callRail, above):
        // the gateway base for the quote, the submit and every poll comes
        // from apiBaseFor(callRail), never from the live chain, which another
        // process can change through the shared ~/.blockrun/.chain at any
        // moment. A later switch therefore does not touch this call: it
        // completes on the rail it was priced and confirmed on.
        const pinned = { rail: callRail as JobRail, apiBase: apiBaseFor(callRail) };
        pin = pinned;
        // A client that cancelled during validation or the dialog gets no paid
        // phase at all: nothing registered, signed or sent (finally releases).
        if (!job.begin({ model: selectedModel, rail: pinned.rail, estimateUsd: estimatedCost })) return CANCELLED_BEFORE_PAYMENT;

        const body: Record<string, unknown> = { model: selectedModel, prompt };
        if (image_url) body.image_url = image_url;
        if (real_face_asset_id) body.real_face_asset_id = real_face_asset_id;
        if (duration_seconds !== undefined) body.duration_seconds = duration_seconds;
        if (generate_audio !== undefined) body.generate_audio = generate_audio;
        // Sent for every model that has a resolution table (Seedance + Grok —
        // today, every offered model). A model without one is not sent it: the
        // gateway 400'd a resolution sent to Sora, so "ignored" means omitted.
        if (resolution !== undefined && pre.hasResolutionTable) body.resolution = resolution;
        if (aspect_ratio !== undefined) body.aspect_ratio = aspect_ratio;
        if (last_frame_url) body.last_frame_url = last_frame_url;
        // Pass-throughs, forwarded under their own names when the caller set
        // them. `!== undefined` and not truthiness: seed 0, camera_fixed false
        // and watermark false are all meaningful values a truthy test drops.
        // `input_type` is deliberately NOT sent — the gateway infers it from
        // the same fields, and asserting our own guess could only ever turn a
        // correct request into a mismatch error.
        for (const [key, value] of Object.entries({
          reference_image_urls, reference_videos, reference_audios,
          bitrate_mode, output_format, camera_fixed,
          safety_identifier, seed, watermark, return_last_frame,
        })) {
          if (value !== undefined) body[key] = value;
        }

        // ---- Rail 1: account API key. No quote, no signature, no expiry. ----
        if (pinned.rail === "account") {
          // Not wrapped in sendPaid: this rail bills at SUBMIT and the helper
          // already classifies every post-submit exit as a BilledJobError
          // (certain or unknown). Arming the tracker here would make a
          // not_charged terminal failure whose upstream text says "timeout"
          // read as "may have settled" — the C13 shape on a third rail.
          paidRequestSent = true;
          const { data, paidUsd, txHash } = await apiKeyAsyncPost("/v1/videos/generations", body, {
            pollBudgetMs: VIDEO_TOTAL_BUDGET_MS,
            pollIntervalMs: POLL_INTERVAL_MS,
            pollTimeoutMs: VIDEO_POLL_TIMEOUT_MS,
            onProgress: job.progress,
            apiBase: pinned.apiBase,
          });
          book(paidUsd);
          const clip = (data as { data?: Array<{ url?: string; source_url?: string; duration_seconds?: number; request_id?: string; backed_up?: boolean; last_frame_url?: string; last_frame_backed_up?: boolean }> }).data?.[0];
          if (!clip?.url) throw new Error("Completed video response missing video URL");
          const modelOut = (data as { model?: string }).model || selectedModel;
          const lines = [
            "🎬 Video ready!",
            `URL: ${clip.url}`,
            `Duration: ${clip.duration_seconds ?? billedSeconds}s`,
            `Model: ${modelOut}`,
            "Billing: BlockRun account (API key)",
            paidUsd === null
              ? `Cost: ~$${estimatedCost.toFixed(4)} (estimated — billed at exact usage; see https://user.blockrun.ai/dashboard/activity)`
              : `Cost: $${paidUsd.toFixed(6)}`,
            ...(clip.backed_up ? ["Backed up to BlockRun storage (URL is permanent)"] : clip.source_url ? [`Source URL: ${clip.source_url}`] : []),
            ...(clip.last_frame_url ? [`Last frame: ${clip.last_frame_url}${clip.last_frame_backed_up === false ? " (not mirrored — this URL expires)" : ""}`] : []),
            ...(clip.request_id ? [`Request ID: ${clip.request_id}`] : []),
            ...(txHash ? [`Receipt: ${txHash}`] : []),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              url: clip.url,
              ...(clip.source_url ? { source_url: clip.source_url } : {}),
              duration_seconds: clip.duration_seconds,
              model: modelOut,
              cost_usd: paidUsd ?? estimatedCost,
              cost_is_estimate: paidUsd === null,
              billing: "account",
              ...(clip.request_id ? { request_id: clip.request_id } : {}),
              ...(clip.backed_up !== undefined ? { backed_up: clip.backed_up } : {}),
              ...(clip.last_frame_url ? { last_frame_url: clip.last_frame_url } : {}),
              ...(clip.last_frame_backed_up !== undefined ? { last_frame_backed_up: clip.last_frame_backed_up } : {}),
              ...(txHash ? { txHash } : {}),
            },
          };
        }

        // ---- Rail 2: Solana wallet. ----
        if (pinned.rail === "solana") {
          // Loaded only on the Solana branch so Base-only test harnesses and
          // installations never need to initialize SVM payment dependencies.
          const { solanaPaidAsyncPost } = await import("../utils/solana-402.js");

          const { data, paidUsd, txHash, jobId: solJobId } = await solanaPaidAsyncPost(
            "/v1/videos/generations",
            body,
            {
              pollBudgetMs: SOLANA_VIDEO_TOTAL_BUDGET_MS,
              // Payment-on-completion: the submit verifies and enqueues, so
              // an edge 5xx on it cannot have moved money.
              submitMaySettle: false,
              what: "Video generation",
              tool: "blockrun_video",
              // The signer's own ceiling, under the quote check below.
              maxAmount: quoteCeilingAtomic(estimatedCost),
              onQuote: (solQuotedUsd, quoteDetails) => {
                // Capture for the give-up path below: on Solana the quote is
                // only ever seen inside the helper, and the catch needs it to
                // book conservatively.
                quotedUsd = solQuotedUsd;
                // WHAT was quoted, before how much: a substituted or repriced
                // model is refused here, unsigned (QuoteMismatchError).
                assertVideoQuoteSane(solQuotedUsd, estimatedCost, selectedModel, "solana", quoteDetails?.resource?.description);
                if (solQuotedUsd !== null && solQuotedUsd > estimatedCost) {
                  gate?.release();
                  gate = reserveBudget(budget, agent_id, solQuotedUsd);
                  // Phrased so formatError's uncharged guard suppresses its
                  // "fund your wallet" footer — the remedy is the budget, not USDC.
                  if (!gate.allowed) throw new Error(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
                }
                // Last: after the guard and the re-reserve, nothing can refuse
                // the quote any more and the helper signs next. Armed here
                // rather than at the paid request alone so a signing-time
                // failure still books conservatively (the narrow residual
                // window utils/in-flight.ts documents); the hooks below keep
                // the tracker exact from the first signed request onwards.
                paid.arm(solQuotedUsd);
              },
              // The edges of every request carrying PAYMENT-SIGNATURE — the
              // submit and the poll that settles the finished video (plus
              // every poll after a fallback to payment-signed polling; the
              // ownership-proof polls carry no payment and fire neither
              // hook). A poll that drops leaves the tracker
              // armed; a poll that answers "in_progress" settles it, so a
              // deadline reached with nothing outstanding books nothing, the
              // way Base's loop already behaved. Before these hooks the rail
              // booked the estimate on ANY timeout, including the unpaid
              // quote probe aborting (C32/C37).
              onPaidRequest: () => { paidRequestSent = true; paid.arm(quotedUsd); },
              onPaidResponse: () => paid.settle(),
              onProgress: job.progress,
            },
          );
          paid.settle();
          jobId = solJobId;
          // A terminal response means the gateway has already settled. Book it
          // before validating the payload so a malformed completed body cannot
          // make a real Solana charge disappear from the local ledger.
          book(paidUsd);
          const clip = (data as { data?: Array<{ url?: string; source_url?: string; duration_seconds?: number; request_id?: string; backed_up?: boolean; last_frame_url?: string; last_frame_backed_up?: boolean }>; model?: string }).data?.[0];
          if (!clip?.url) throw new Error("Completed Solana video response missing video URL");
          const billedUsd = paidUsd ?? estimatedCost;
          const lines = [
            "🎬 Video ready!",
            `URL: ${clip.url}`,
            `Duration: ${clip.duration_seconds ?? billedSeconds}s`,
            `Model: ${(data as { model?: string }).model || selectedModel}`,
            "Chain: Solana",
            `Cost: $${billedUsd.toFixed(4)}`,
            ...(clip.backed_up ? ["Backed up to BlockRun storage (URL is permanent)"] : clip.source_url ? [`Source URL: ${clip.source_url}`] : []),
            ...(clip.last_frame_url ? [`Last frame: ${clip.last_frame_url}${clip.last_frame_backed_up === false ? " (not mirrored — this URL expires)" : ""}`] : []),
            ...(clip.request_id ? [`Request ID: ${clip.request_id}`] : []),
            ...(txHash ? [`Tx: ${txHash}`] : []),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              url: clip.url,
              ...(clip.source_url ? { source_url: clip.source_url } : {}),
              duration_seconds: clip.duration_seconds,
              model: (data as { model?: string }).model || selectedModel,
              cost_usd: billedUsd,
              chain: "solana",
              ...(clip.request_id ? { request_id: clip.request_id } : {}),
              ...(clip.backed_up !== undefined ? { backed_up: clip.backed_up } : {}),
              ...(clip.last_frame_url ? { last_frame_url: clip.last_frame_url } : {}),
              ...(clip.last_frame_backed_up !== undefined ? { last_frame_backed_up: clip.last_frame_backed_up } : {}),
              ...(txHash ? { txHash } : {}),
            },
          };
        }

        const privateKey = getOrCreateWalletKey();
        const account = privateKeyToAccount(privateKey);
        // ---- Rail 3: Base wallet. ----
        const submitUrl = `${pinned.apiBase}/v1/videos/generations`;

        // Step 1: get 402 with price + requirements
        const resp402 = await fetchWithTimeout(submitUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }, 15_000);

        if (resp402.status !== 402) {
          const data = await resp402.json().catch(() => ({})) as Record<string, unknown>;
          throw new Error(`Unexpected status ${resp402.status} (the endpoint did not return a quote): ${JSON.stringify(data)}`);
        }

        const prHeader = resp402.headers.get("payment-required") || resp402.headers.get("PAYMENT-REQUIRED");
        if (!prHeader) throw new Error("No PAYMENT-REQUIRED header in 402 response");

        const paymentRequired = parsePaymentRequired(prHeader);
        const evmRail = pinned.rail === "arc" ? "arc" : "base";
        const details = extractPaymentDetails(paymentRequired, railNetwork(evmRail));
        // Network = the active rail, lifetime within the 1h ceiling — refused
        // unsigned otherwise (utils/payment-terms.ts). The catch formats it;
        // nothing has been signed.
        const terms = evmPaymentTerms(paymentRequired, details, evmRail, VIDEO_PAYMENT_AUTH_SECONDS);
        // Real on-chain price from the 402 challenge (token-priced upstream, so
        // 1080p/4K can far exceed the per-second table estimate). Book THIS, not
        // the estimate, so the budget cap reflects what was actually settled.
        // FAIL CLOSED on a quote we cannot price — an unreadable amount, or a
        // $0 quote for a paid call (utils/budget.ts, readableQuoteUsd). The old
        // path SKIPPED the re-reserve, signed a payment for the raw unvalidated
        // amount, and booked only the estimate. Never sign what we could not read.
        let settledUsd: number;
        try {
          settledUsd = readableQuoteUsd(details.amount, `${selectedModel} video`);
        } catch (err) {
          return { content: [{ type: "text", text: formatError(err instanceof Error ? err.message : String(err)) }], isError: true };
        }
        quotedUsd = settledUsd;

        // WHAT was quoted, before how much. The estimator tracks the live 402 to
        // within a cent (verify:prices), so a quote far above it is a reprice or
        // a substituted model — refuse it unsigned rather than re-reserve it.
        try {
          assertVideoQuoteSane(settledUsd, estimatedCost, selectedModel, evmRail, details.resource?.description);
        } catch (err) {
          return { content: [{ type: "text", text: formatError(err instanceof Error ? err.message : String(err)) }], isError: true };
        }

        // The 402 carries the REAL price; Seedance is token-priced, so a
        // 1080p/4K render can far exceed the per-second estimate reserved at
        // the gate. Re-reserve against the cap BEFORE paying so a single high-res
        // call can't settle past the budget (and concurrent jobs hold the true
        // amount, not the low estimate, for the whole polling window).
        if (settledUsd > estimatedCost) {
          gate?.release();
          gate = reserveBudget(budget, agent_id, settledUsd);
          if (!gate.allowed) {
            return { content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }], isError: true };
          }
        }

        // Start the total budget before creating the 600s authorization so the
        // polling loop cannot accidentally consume its intended 60s margin.
        const startedAt = Date.now();
        const paymentPayload = await createPaymentPayload(
          privateKey,
          account.address,
          details.recipient,
          details.amount,
          terms.network,
          {
            resourceUrl: details.resource?.url || submitUrl,
            resourceDescription: details.resource?.description || "BlockRun Video Generation",
            // At least 10 min so the signed authorization stays valid through the
            // async polling window (default ~5 min is tight when upstream is
            // slow); never above the 1h ceiling.
            maxTimeoutSeconds: terms.maxTimeoutSeconds,
            // The SDK refuses a 402 whose asset is not USDC on this network.
            asset: details.asset,
            extra: details.extra,
            // Second guard: the signer itself refuses past the tolerance.
            maxAmount: quoteCeilingAtomic(estimatedCost),
          }
        );

        // Step 2: submit job with payment — server verifies (does not settle)
        // and returns { id, poll_url, status: "queued" } in ~3-20s. Armed for
        // the round trip: the gateway does not settle on submit here, but it
        // burns the nonce and enqueues, and a submit that never answers is
        // still a signed request the gateway may have accepted.
        paidRequestSent = true;
        const submitResp = await sendPaid(paid, () => fetchWithTimeout(submitUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-SIGNATURE": paymentPayload,
          },
          body: JSON.stringify(body),
        }, 30_000), settledUsd);

        if (submitResp.status === 402) {
          // The one answer that IS a funding problem: the gateway refused the
          // signed request. Named like the SDK's class so the catch classifies
          // it by type, not by the words in it.
          await submitResp.json().catch(() => ({}));
          throw Object.assign(new Error("Payment rejected. Check your wallet balance."), { name: "PaymentError" });
        }
        if (!submitResp.ok && submitResp.status !== 202) {
          const errBody = await submitResp.json().catch(() => ({ error: "Submit failed" })) as Record<string, unknown>;
          throw new Error(`API error ${submitResp.status}: ${JSON.stringify(errBody)}`);
        }

        const submitData = await submitResp.json() as {
          id?: string;
          status?: string;
          poll_url?: string;
          duration_seconds?: number;
          model?: string;
        };

        if (!submitData.id || !submitData.poll_url) {
          throw new Error(`Submit response missing id/poll_url: ${JSON.stringify(submitData)}`);
        }

        // Step 3: poll with the SAME payment header. Settlement happens on the
        // first completed poll; failure or caller giving up = no charge.
        // resolveGatewayUrl, not concatenation: it keeps the poll on the origin
        // that took the payment. A paid job polled on the wrong host is money
        // spent for a result that can never be collected.
        const pollAbsoluteUrl = resolveGatewayUrl(submitData.poll_url, pinned.apiBase);
        jobId = submitData.id;

        let lastStatus = submitData.status || "queued";
        // Observation only: what a pending answer shows (utils/jobs.ts).
        job.progress({ jobId, status: lastStatus, chargedAtSubmit: false });
        let spendBooked = false;
        let completed: {
          url: string;
          source_url?: string;
          duration_seconds?: number;
          request_id?: string;
          backed_up?: boolean;
          last_frame_url?: string;
          last_frame_backed_up?: boolean;
          modelReturned?: string;
          txHash?: string;
        } | null = null;

        const deadline = startedAt + VIDEO_TOTAL_BUDGET_MS;

        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

          // Clamp to the budget that is actually left. Checking the deadline
          // only at the top of the loop bounds when a poll may START, not when
          // it finishes — an unclamped 90s poll entered just under the wire
          // stays in flight well past validBefore.
          const pollTimeoutMs = pollTimeoutFor(deadline, Date.now(), VIDEO_POLL_TIMEOUT_MS);
          if (pollTimeoutMs === 0) break;

          let pollResp: Response;
          try {
            pollResp = await sendPaid(paid, () => fetchWithTimeout(pollAbsoluteUrl, {
              method: "GET",
              headers: { "PAYMENT-SIGNATURE": paymentPayload },
            }, pollTimeoutMs), settledUsd);
          } catch (pollErr) {
            // A redirect refused with the payment attached (utils/http.ts) is
            // an answer, and every retry would get it again: surface it.
            if ((pollErr as { name?: unknown } | null)?.name === "PaidRedirectError") throw pollErr;
            // Polling is idempotent and settlement has not been observed. A
            // transient disconnect is safe to retry inside the existing
            // deadline (the EIP-3009 nonce is single-use, so re-sending the
            // same header after a lost-in-flight settlement cannot settle
            // twice), and one reset must not abandon a nine-minute render.
            // The tracker stays armed: the request that never answered may
            // still be settling server-side.
            continue;
          }

          const pollData = await pollResp.json().catch(() => ({})) as {
            status?: string;
            data?: Array<{
              url: string;
              source_url?: string;
              duration_seconds?: number;
              request_id?: string;
              backed_up?: boolean;
              last_frame_url?: string;
              last_frame_backed_up?: boolean;
            }>;
            error?: string;
            model?: string;
          };

          lastStatus = pollData.status || lastStatus;
          job.progress({ status: lastStatus });

          // Settlement happens SERVER-SIDE on the first poll the gateway
          // answers with status "completed" — the USDC is gone the moment we
          // observe it, regardless of what the rest of the payload looks like.
          // Book immediately: the old path validated the payload first, so a
          // malformed completed body threw, the catch returned an error, and
          // finally released the reservation — a real charge the ledger never
          // saw, silently raising the cap by the lost amount.
          if (lastStatus === "completed" && !spendBooked) {
            book(settledUsd);
            spendBooked = true;
          }

          if (pollResp.status === 202 && (lastStatus === "queued" || lastStatus === "in_progress")) {
            continue;
          }

          if (lastStatus === "failed") {
            // Typed: the upstream text rides along verbatim and can say
            // anything — "rejected", "timeout" — none of which is a verdict
            // on the money. The gateway's contract is that a failed job on
            // this route is not charged.
            throw new JobFailedError(`Upstream generation failed: ${pollData.error || "unknown"}. No payment taken.`, { jobId });
          }

          if (pollResp.ok && lastStatus === "completed") {
            const clip = pollData.data?.[0];
            if (!clip?.url) throw new Error("Completed poll missing video URL");
            completed = {
              url: clip.url,
              source_url: clip.source_url,
              duration_seconds: clip.duration_seconds,
              request_id: clip.request_id,
              backed_up: clip.backed_up,
              last_frame_url: clip.last_frame_url,
              last_frame_backed_up: clip.last_frame_backed_up,
              modelReturned: pollData.model,
              txHash: pollResp.headers.get("X-Payment-Receipt") ||
                pollResp.headers.get("x-payment-receipt") || undefined,
            };
            break;
          }

          if (!pollResp.ok && pollResp.status !== 202 && pollResp.status !== 504) {
            throw new Error(`Poll error ${pollResp.status}: ${JSON.stringify(pollData)}`);
          }
          // 504 on poll = upstream poll timeout, transient — retry.
        }

        if (!completed) {
          // Whether money moved depends on the tracker, which the catch reads;
          // the message here states only what was observed.
          throw new Error(`Video generation did not complete within ${Math.round(VIDEO_TOTAL_BUDGET_MS / 1000)}s (last status: ${lastStatus}).`);
        }

        // Real settled price from the 402 (token-priced upstream); fall back to
        // the per-second estimate only if the quote didn't parse. Surfaced in the
        // footer so the user always sees the charge without the plugin's skill.
        const billedUsd = settledUsd ?? estimatedCost;
        const lines = [
          `🎬 Video ready!`,
          `URL: ${completed.url}`,
          `Duration: ${completed.duration_seconds ?? billedSeconds}s`,
          `Model: ${completed.modelReturned || selectedModel}`,
          `Cost: $${billedUsd.toFixed(4)}`,
          ...(completed.backed_up ? [`Backed up to BlockRun storage (URL is permanent)`] : completed.source_url ? [`Source URL: ${completed.source_url}`] : []),
          ...(completed.last_frame_url ? [`Last frame: ${completed.last_frame_url}${completed.last_frame_backed_up === false ? " (not mirrored — this URL expires)" : ""}`] : []),
          ...(completed.request_id ? [`Request ID: ${completed.request_id}`] : []),
          ...(completed.txHash ? [`Tx: ${completed.txHash}`] : []),
        ];
        // Backstop only — every reachable path here has already booked at the
        // poll site the moment "completed" was observed.
        if (!spendBooked) book(settledUsd);

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            url: completed.url,
            ...(completed.source_url ? { source_url: completed.source_url } : {}),
            duration_seconds: completed.duration_seconds,
            model: completed.modelReturned || selectedModel,
            cost_usd: billedUsd,
            ...(completed.request_id ? { request_id: completed.request_id } : {}),
            ...(completed.backed_up !== undefined ? { backed_up: completed.backed_up } : {}),
            ...(completed.last_frame_url ? { last_frame_url: completed.last_frame_url } : {}),
            ...(completed.last_frame_backed_up !== undefined ? { last_frame_backed_up: completed.last_frame_backed_up } : {}),
            ...(completed.txHash ? { txHash: completed.txHash } : {}),
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const reclaim = jobId ? ` The finished job stays claimable on the gateway for ~48h (job ${jobId}); re-running blockrun_video would start and charge a new job.` : "";
        // The order below is the classification, and it is the same on all
        // three rails. Each step is a fact the code observed — a booking, a
        // typed error, the tracker — never a word in the message: the message
        // carries upstream text verbatim, and "rejected", "timeout" and
        // "balance" have all arrived in it for reasons that had nothing to do
        // with the money (audit round 3, C13/C32/C36/C37).
        //
        // 1. Settlement was observed and booked, then the result could not be
        //    used (no URL in a completed payload). The charge stands; the one
        //    thing not to do is run the tool again, which pays for a second
        //    render of a clip that is claimable for ~48h (D13).
        if (bookedUsd !== null) {
          return {
            content: [{ type: "text", text: `Video generation completed and the charge stands — $${bookedUsd.toFixed(4)} was settled${jobId ? ` for job ${jobId}` : ""} and is booked against your budget — but the result could not be used: ${errMsg}${reclaim || " Re-running blockrun_video would start and charge a new job."}\nCheck blockrun_wallet action:"report" before doing anything else.` }],
            isError: true,
          };
        }
        // 2. The gateway billed the job at SUBMIT — the account rail always,
        //    the Solana audio route (settled optimistically at POST) via the
        //    shared helper — and the failure came after: deadline, poll
        //    error, terminal failure, or a submit that never answered
        //    ("unknown"). Also the Solana wallet rail's payment for a finished
        //    clip whose settlement outcome the gateway reported as unknown
        //    ("unknown"): booked as a maybe, never "no charge". The ledger must carry it (finally releases the
        //    reservation, so without this booking the cap silently rises by
        //    the clip price), and the one thing the caller must not do is
        //    "try again": that submits and bills a second job.
        if (err instanceof BilledJobError) {
          job.booked(recordActualSpend(budget, err.paidUsd, estimatedCost, agent_id));
          const account = accountRail();
          const billedTo = account ? "the BlockRun account" : "the Solana wallet";
          const what = err.billing === "billed"
            ? `Video generation did not return a clip, but the job was billed to ${billedTo} when the gateway accepted it${err.jobId ? ` (job ${err.jobId})` : ""}.`
            // "unknown" is also the Solana rail's settling poll whose outcome
            // the gateway itself reported as unknown (utils/solana-402.ts
            // isSettleHeld), not only a submit that never answered.
            : `Video generation did not return a clip, and the job MAY have been billed to ${billedTo}: a request carrying the payment got no definitive answer.`;
          const where = account ? "https://user.blockrun.ai/dashboard/activity" : `blockrun_wallet action:"report" or the wallet's recent transactions`;
          return {
            content: [{ type: "text", text: `${what} Check ${where} before doing anything else — a new blockrun_video call starts and bills a second job.\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // 3. The wallet refused to pay: a 402 that came back on the signed
        //    request. The only branch that may say "out of funds" or open a
        //    top-up page — and it is reached by type, never by the words in
        //    an upstream failure (C36). The account rail's 402 is worded by
        //    apiKeyAsyncPost itself ("out of credit"), so nothing to add.
        if (isPaymentRefusal(err)) {
          return {
            content: [{ type: "text", text: `Video generation needs USDC — your wallet is out of funds. ${(await launchTopUp(pin?.rail)).note}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // 4. A request carrying the payment was outstanding and no answer was
        //    observed — the last signed poll dropped, or the submit did. The
        //    gateway's poll route settles a "completed" job whether or not we
        //    are still connected, so this is booked (the quote where one was
        //    seen, else the reserve) and said out loud. The tracker, not the
        //    chain, decides: 0.50.0 booked on the Solana rail for ANY timeout,
        //    including the unpaid quote probe aborting before anything was
        //    signed (C32/C37).
        const giveUp = settleGiveUp(paid, err, { budget, agentId: agent_id, estimateUsd: estimatedCost, what: "Video generation", note: reclaim.trim() || undefined, account: pin ? pin.rail === "account" : undefined });
        if (giveUp) {
          job.booked(giveUp.bookedUsd);
          return { content: [{ type: "text", text: giveUp.text }], isError: true };
        }
        // 5. The gateway answered a poll with "failed" on a route that charges
        //    on completion: nothing was charged, whatever the upstream text
        //    says (MiniMax's is "The operation was aborted due to timeout" —
        //    C13). No reclaim note: there is no finished job.
        if (err instanceof JobFailedError) {
          return {
            content: [{ type: "text", text: formatError(`Video generation failed: ${errMsg}`, { altModels: "bytedance/seedance-2.0, xai/grok-imagine-video-1.5", rail: pin?.rail }) }],
            isError: true,
          };
        }
        // 6. A labelled 5xx is an ANSWER, not a timeout, however its text
        //    reads ("504 Gateway Timeout"). formatError says what a 5xx after
        //    a signed request means for the money; a bare "timed out" here
        //    would promise "no payment was taken" on a settled-at-submit route.
        if (hasLabelledServerStatus(errMsg)) {
          return {
            content: [{ type: "text", text: formatError(`Video generation failed: ${errMsg}`, { altModels: "bytedance/seedance-2.0, xai/grok-imagine-video-1.5", afterPayment: paidRequestSent, rail: pin?.rail }) + reclaim }],
            isError: true,
          };
        }
        // 7. A timeout with nothing outstanding: the unpaid quote probe
        //    aborted, signing failed before anything was sent, or the deadline
        //    passed after the last poll was ANSWERED — on the wallet rails
        //    settlement needs a signed poll to observe "completed", so nothing
        //    settled. (On the account rail every post-submit exit is step 2.)
        if (isTimeoutError(err)) {
          const base = !accountRail();
          return {
            content: [{ type: "text", text: `Video generation timed out.${base ? ` No payment was taken.${reclaim}` : ""}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: formatError(`Video generation failed: ${errMsg}`, { altModels: "bytedance/seedance-2.0, xai/grok-imagine-video-1.5", afterPayment: paidRequestSent, rail: pin?.rail }) }],
          isError: true,
        };
      } finally {
        gate?.release();
      }
    }),
  );
}
