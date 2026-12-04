// src/tools/music.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { assertQuoteNearEstimate, quoteCeilingAtomic, readableQuoteUsd, reserveBudget, recordActualSpend } from "../utils/budget.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import type { Preflight } from "../utils/preflight.js";
import { formatError, hasLabelledServerStatus } from "../utils/errors.js";
import { launchTopUp } from "../utils/onramp.js";
import { fetchWithTimeout, isTimeoutError } from "../utils/http.js";
import { JobFailedError, pollDeadline, pollTimeoutFor } from "../utils/poll.js";
import { sendPaid, settleGiveUp, trackPaidRequest } from "../utils/in-flight.js";
import type { BudgetState } from "../types.js";
import { apiBaseFor, getApiBase, getChain, getOrCreateWalletKey, resolveGatewayUrl } from "../utils/wallet.js";
import { isApiKeyMode } from "../utils/auth.js";
import { activeRail } from "../utils/rail.js";
import { apiKeyAsyncPost, BilledJobError } from "../utils/api-key-call.js";
import { evmPaymentTerms, railNetwork } from "../utils/payment-terms.js";
import { CANCELLED_BEFORE_PAYMENT, defaultJobRegistry, jobHandler, type JobRail, type JobRegistry } from "../utils/jobs.js";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPaymentPayload,
  parsePaymentRequired,
  extractPaymentDetails,
} from "@blockrun/llm";
// One track's reserve, per model and per rail.
//
// MiniMax: the wallet gateways charge $0.20 a track on Base, Solana and Arc
// alike (unpaid 402s 2026-12-02: 200000 micro on all three): $0.199 + Base's
// $0.001 fee, the "fixed final price" blockrun 87192b87 kept through the
// 2026-11-30 markup removal (PF-12: pricePerTrack = 0.199 / (1 + MARGIN_PERCENT/100)).
// This reserved $0.1595 — the account rail's old $0.1575 plus the fee — so
// every wallet track was reserved $0.0405 short; verify:prices did not probe
// audio until this was found, and now does.
//
// THE ACCOUNT RAIL reserves what api.blockrun.ai publishes, for every music
// model. Its /v1/audio/models is built by enterprise-catalogue.ts
// mediaCatalogueEntry from calculateAudioPrice — the same calculator its
// quote and settle use ("not a second markup") — and on 2026-12-03 it lists
// MiniMax per_track 0.199, Lyria 3.5 0.08, Lyria 3 Clip 0.04, ElevenLabs
// per_second 0.0025, all with transaction_fee 0. The $0.1575 MiniMax figure
// (reconciled on 2026-09-05, when the track was $0.15 x 1.05) and the 5%
// legacy media markup on the Lyria rows were both stale: the MiniMax reserve
// sat $0.0395 under the published price.
//
// Google Lyria (added 2026-12-03, blockrun specs/2026-12-03-music-lyria-
// elevenlabs.md AUDIO-040, D1): vendor list price per song, no markup.
// Unpaid 402s 2026-12-03: Solana quotes 80000 / 40000 micro (no fee); Base
// adds its $0.001 fee ($0.081 / $0.041). withTxFee reserves the usual $0.002
// on top of the list price, which covers both. The account rail reserves the
// list price api.blockrun.ai publishes (above).
// Arc does not serve Lyria (400 "Unknown audio model" before quoting,
// 2026-12-03), so musicPreflight refuses it there before anything is reserved.
//
// ElevenLabs Music v2.5 (added 2026-12-03): the first PER-SECOND music model.
// The gateways bill $0.0025 x duration_seconds — the length REQUESTED, which is
// also exactly the length returned (int 5-240, default 30 when omitted).
// Unpaid 402s 2026-12-03 at duration_seconds 60: Base 151000 micro ($0.15 +
// its $0.001 fee), Solana 150000 (no fee). The wallet reserve is the per-second
// price + withTxFee's $0.002, like the Lyria rows. api.blockrun.ai publishes
// per_second 0.0025 with transaction_fee 0, and that is the account reserve.
// Served on Base, Solana and the account rail only — Arc (and any rail not in
// ELEVENLABS_MUSIC_RAILS) is refused in musicPreflight before anything is
// reserved. It does NOT take lyrics (the gateway 400s them before the 402), so
// musicPreflight refuses lyrics for it too, also before any reservation.
export const ELEVENLABS_MUSIC_MODEL = "elevenlabs/music-v2.5";
export const MUSIC_MODELS = ["minimax/music-2.5+", "google/lyria-3.5", "google/lyria-3-clip", ELEVENLABS_MUSIC_MODEL] as const;
export type MusicModel = (typeof MUSIC_MODELS)[number];
/** The default stays MiniMax (spec D5): switching it would silently change old callers' price and output. */
export const DEFAULT_MUSIC_MODEL: MusicModel = "minimax/music-2.5+";
const LYRIA_MODELS: ReadonlySet<string> = new Set(["google/lyria-3.5", "google/lyria-3-clip"]);
/** The rails whose gateway serves ElevenLabs Music: blockrun.ai, sol.blockrun.ai, api.blockrun.ai. */
const ELEVENLABS_MUSIC_RAILS: ReadonlySet<string> = new Set(["base", "solana", "account"]);
/** The gateway's duration_seconds bounds (schema below) and its default when the field is omitted. */
export const MUSIC_MIN_DURATION_SECONDS = 5;
export const MUSIC_MAX_DURATION_SECONDS = 240;
export const MUSIC_DEFAULT_DURATION_SECONDS = 30;

/**
 * Per-track list price by model: the wallet gateways' base price (Base adds
 * its $0.001 fee, Solana none) and exactly what api.blockrun.ai publishes,
 * with transaction_fee 0.
 */
const MUSIC_TRACK_PRICE_USD: Readonly<Record<string, number>> = {
  "minimax/music-2.5+": 0.199,
  "google/lyria-3.5": 0.08,
  "google/lyria-3-clip": 0.04,
};
export const MUSIC_WALLET_COST = withTxFee(MUSIC_TRACK_PRICE_USD["minimax/music-2.5+"]);
/** MiniMax on the account rail: the published $0.199, no fee. */
export const MUSIC_ACCOUNT_COST = MUSIC_TRACK_PRICE_USD["minimax/music-2.5+"];
/**
 * Per-second models: price = rate x the requested duration_seconds, in whole
 * micro-USDC per second so the product carries no float drift (2500 x 60 =
 * 150000 micro, exactly the Solana quote).
 */
const MUSIC_PER_SECOND_MICRO_USD: Readonly<Record<string, number>> = {
  [ELEVENLABS_MUSIC_MODEL]: 2500,
};

/** Whether `rail`'s gateway serves `model` (musicPreflight refuses the rest). No rail = Base. */
function musicServedOn(model: string, rail: string = "base"): boolean {
  if (LYRIA_MODELS.has(model)) return rail !== "arc";
  if (model === ELEVENLABS_MUSIC_MODEL) return ELEVENLABS_MUSIC_RAILS.has(rail);
  return true;
}

/** Whether `model` is billed per second of the requested duration_seconds. */
export function isPerSecondMusicModel(model: string): boolean {
  return Object.hasOwn(MUSIC_PER_SECOND_MICRO_USD, model);
}

/**
 * The seconds a per-second model bills: the requested duration_seconds, the
 * gateway's default 30 when omitted. Anything the schema would refuse (a
 * handler driven without it) is priced at the longest track rather than a
 * shorter one — fail closed, never under-reserve.
 */
export function musicBilledSeconds(durationSeconds?: number | null): number {
  if (durationSeconds === undefined || durationSeconds === null) return MUSIC_DEFAULT_DURATION_SECONDS;
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds)) return MUSIC_MAX_DURATION_SECONDS;
  return Math.min(MUSIC_MAX_DURATION_SECONDS, Math.max(MUSIC_MIN_DURATION_SECONDS, Math.ceil(durationSeconds)));
}

/**
 * What one track of `model` reserves on `rail` ("account" or a wallet chain),
 * for `durationSeconds` where the model is priced per second (flat-per-track
 * models ignore it). An id outside the tables (a handler driven without its
 * schema) reserves the dearest track any model SERVED ON THAT RAIL could cost
 * — ElevenLabs at 240 s where it is served, MiniMax's flat track on Arc —
 * never a cheaper one.
 */
export function musicCost(rail?: string, model: string = DEFAULT_MUSIC_MODEL, durationSeconds?: number | null): number {
  if (isPerSecondMusicModel(model)) {
    const baseUsd = (MUSIC_PER_SECOND_MICRO_USD[model] * musicBilledSeconds(durationSeconds)) / 1e6;
    // The account rail publishes no transaction fee on this model; the wallet
    // rails reserve withTxFee's headroom over Base's $0.001 (Solana adds none).
    return rail === "account" ? baseUsd : withTxFee(baseUsd);
  }
  if (Object.hasOwn(MUSIC_TRACK_PRICE_USD, model)) {
    const price = MUSIC_TRACK_PRICE_USD[model];
    return rail === "account" ? price : withTxFee(price);
  }
  return Math.max(
    ...MUSIC_MODELS.filter((m) => musicServedOn(m, rail)).map((m) => musicCost(rail, m, MUSIC_MAX_DURATION_SECONDS)),
  );
}
/** The default model's wallet-rail reserve (Base / Solana / Arc) at its flat per-track price. */
export const MUSIC_COST = MUSIC_WALLET_COST;

/**
 * Everything blockrun_music decides before its budget gate: the refusals it
 * answers without spending, and the reserve. blockrun_quote calls this too.
 */
export function musicPreflight(
  args: { model?: string; instrumental?: boolean; lyrics?: string; duration_seconds?: number },
  rail: string = activeRail(),
): Preflight<{ model: string }> {
  const model = args.model || DEFAULT_MUSIC_MODEL;
  if (args.instrumental && args.lyrics?.trim()) {
    return { ok: false, reason: "Cannot specify lyrics when instrumental is true" };
  }
  if (model === ELEVENLABS_MUSIC_MODEL && args.lyrics?.trim()) {
    return {
      ok: false,
      reason: `${model} does not take lyrics — describe the song (style, mood, vocals, what it is about) in the prompt, or use a model that takes lyrics (minimax/music-2.5+, google/lyria-3.5). No payment was taken.`,
    };
  }
  if (rail === "arc" && LYRIA_MODELS.has(model)) {
    return {
      ok: false,
      reason: `${model} is not served on Arc yet — arc.blockrun.ai refuses it before quoting. Use minimax/music-2.5+ on Arc, or switch to Base or Solana (blockrun_wallet action:"chain"). No payment was taken.`,
    };
  }
  if (model === ELEVENLABS_MUSIC_MODEL && !ELEVENLABS_MUSIC_RAILS.has(rail)) {
    return {
      ok: false,
      reason: `${model} is not served on ${rail === "arc" ? "Arc" : rail} — only blockrun.ai (Base), sol.blockrun.ai (Solana) and the account rail serve it. Use minimax/music-2.5+ here, or switch to Base or Solana (blockrun_wallet action:"chain"). No payment was taken.`,
    };
  }
  return { ok: true, usd: musicCost(rail, model, args.duration_seconds), model };
}

/** What the result says when the gateway reports no duration. */
function fallbackDuration(model: string, durationSeconds?: number): string {
  // ElevenLabs returns exactly the length requested (and billed).
  if (isPerSecondMusicModel(model)) return `${musicBilledSeconds(durationSeconds)}s`;
  if (model === "google/lyria-3-clip") return "~30s";
  if (model === "google/lyria-3.5") return "not reported";
  return "~3 min";
}
// Async slow-path polling. MiniMax music takes 1-3 min, Lyria ~15-60s,
// ElevenLabs ~3-7s: fast
// tracks complete inline (200), slower ones return 202 + poll_url and we poll
// like blockrun_video.
const MUSIC_POLL_INTERVAL_MS = 5_000;
export const MUSIC_POLL_BUDGET_MS = 240_000; // 4 min polling budget, measured from submit
export const MUSIC_POLL_TIMEOUT_MS = 90_000;
// The paid submit on EVERY rail. The audio route races generation against a
// 60s inline window (blockrun src/app/api/v1/audio/generations/route.ts,
// inlineGenTimeoutMs) and only then answers 202 + poll_url; fast tracks come
// back 200 inline, after the GCS backup. The Solana route does the same and
// settles the SPL transfer at POST regardless of what the client does next —
// so its 30s helper default (sized for the always-202 video route) aborted
// every track slower than 30s after the money had moved, with no job id to
// reclaim it by (audit round 3, C15). One constant, shared, so the rails
// cannot drift again; music-cost.test.ts pins it against the auth window.
export const MUSIC_SUBMIT_TIMEOUT_MS = 95_000;
// Lifetime of the signed payment authorization, in seconds, counted from the
// moment createPaymentPayload() signs. The polling budget above is measured
// from a LATER instant (after submit), so the two are not directly comparable —
// the loop below takes the earlier of the two deadlines rather than assuming
// the poll budget is the binding one.
export const MUSIC_PAYMENT_AUTH_SECONDS = 600;
// Settle-side slack: stop polling this far before validBefore so the gateway
// still has room to settle the poll we just accepted as completed.
export const MUSIC_AUTH_MARGIN_MS = 60_000;
// The longest a caller may ask one blockrun_music call to wait (wait_seconds)
// before it answers with a job handle: the unpaid quote (15s) + the paid
// submit + the polling budget, the longest any rail can run. The job itself
// keeps the deadlines above whatever the caller waits.
export const MUSIC_MAX_WAIT_SECONDS = (15_000 + MUSIC_SUBMIT_TIMEOUT_MS + MUSIC_POLL_BUDGET_MS) / 1000;

type Track = { url: string; duration_seconds?: number; lyrics?: string };

/**
 * One result shape for all three rails.
 *
 * `estimated` is not cosmetic. On the wallet rails the cost is the amount that
 * was actually signed and settled; on the account rail there is no per-call
 * figure to read back, so the number shown is this server's own pre-call
 * estimate. Printing the two identically would be the more comfortable choice
 * and the wrong one — it invites someone to reconcile an invoice against a
 * number we invented.
 */
function musicResult(
  track: Track,
  model: string,
  billedUsd: number,
  txHash: string | null | undefined,
  estimated: boolean,
  requestedSeconds?: number,
) {
  const cost = estimated
    ? `Cost: ~$${billedUsd.toFixed(4)} (estimated — billed to your BlockRun account at exact usage; see https://user.blockrun.ai/dashboard/activity)`
    : `Cost: $${billedUsd.toFixed(4)}`;
  const lines = [
    `🎵 Track ready!`,
    `URL: ${track.url}`,
    `Duration: ${track.duration_seconds ? `${track.duration_seconds}s` : fallbackDuration(model, requestedSeconds)}`,
    `Model: ${model}`,
    cost,
    ...(track.lyrics ? [`Lyrics: ${track.lyrics.slice(0, 200)}${track.lyrics.length > 200 ? "..." : ""}`] : []),
    ...(txHash ? [`Tx: ${txHash}`] : []),
    ``,
    `Note: The URL is a permanent BlockRun-hosted link.`,
  ];
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    structuredContent: {
      url: track.url,
      duration_seconds: track.duration_seconds,
      model,
      cost_usd: billedUsd,
      cost_is_estimate: estimated,
      ...(track.lyrics ? { lyrics: track.lyrics } : {}),
      ...(txHash ? { txHash } : {}),
    },
  };
}

export function registerMusicTool(server: McpServer, budget: BudgetState, jobs: JobRegistry = defaultJobRegistry): void {
  server.registerTool(
    "blockrun_music",
    {
      description: `Generate music tracks via BlockRun x402 (async, client-polled).

Generates an MP3 track. The job is submitted and, for slower tracks, polled
in the background. This call waits up to wait_seconds (default 50); if the track is not ready it answers
status "pending" with a job_id while the job keeps running — collect it with
blockrun_jobs, never by calling blockrun_music again (that starts and charges a
new job). On the
Base wallet payment settles only when a finished track is returned — if the
job fails you are not charged; if this client gives up while a paid request is
still in flight the gateway may still settle, and the error text says so. On
Solana and on the account rail the job is billed when the gateway ACCEPTS it,
so a job that later fails or outlives the poll budget is still charged — the
error text says so and names the job, which stays claimable for ~48h.

Models:
- minimax/music-2.5+ (default): $0.20 per track ($0.199 account rail). ~3 min song, 1-3 min to make.
- google/lyria-3.5: $0.081 per track Base, $0.08 Solana/account. Length follows duration_seconds roughly; ~15-60s to make; returns timestamped lyrics.
- google/lyria-3-clip: $0.041 per track Base, $0.04 Solana/account. Always 30s; ~15s to make.
- elevenlabs/music-v2.5: $0.0025 per second of duration_seconds (default 30s = $0.075; Base adds $0.001). Exactly the length asked for; ~3-7s to make. No lyrics — describe the song in the prompt.
Lyria and ElevenLabs are not on Arc. A prompt refused by content policy gets 400 content_policy_violation, not charged.

Returns a permanent BlockRun-hosted URL.`,
      annotations: TOOL_ANNOTATIONS.generative,
      inputSchema: {
        prompt: z.string().describe("Music style, mood, or description. E.g. 'upbeat synthwave with neon pads', 'chill lo-fi beats', 'epic orchestral film score'"),
        instrumental: z.boolean().optional().default(true).describe("Generate without vocals (default: true)"),
        lyrics: z.string().optional().describe("Custom lyrics. Cannot be used with instrumental: true"),
        // music-2.5 (no plus) removed 2026-08-12: the gateway dropped it from the
        // catalogue on purpose — same price as 2.5+, but upstream rejects
        // is_instrumental on it (MiniMax error 2013), and our schema defaults
        // instrumental:true, so every default call to it would 400. Old callers
        // pinned to "minimax/music-2.5" are remapped to 2.5+ server-side anyway.
        model: z.enum(MUSIC_MODELS).optional().default(DEFAULT_MUSIC_MODEL).describe("Music model"),
        duration_seconds: z.number().int().min(MUSIC_MIN_DURATION_SECONDS).max(MUSIC_MAX_DURATION_SECONDS).optional().describe("Target length in seconds. elevenlabs/music-v2.5 returns exactly this and is billed on it (default 30); Lyria 3.5 follows it roughly; the per-track models' price is unchanged."),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
        wait_seconds: z.number().int().min(0).max(MUSIC_MAX_WAIT_SECONDS).optional().describe("Seconds to wait for the result before answering \"pending\" with a job_id (default 50, under the ~60s timeout many MCP clients apply). The job runs on either way; collect it with blockrun_jobs."),
      },
    },
    jobHandler(jobs, "blockrun_music", MUSIC_MAX_WAIT_SECONDS, async ({ prompt, instrumental, lyrics, model, duration_seconds, agent_id }, job) => {
      // This call's reserve, for the model and the rail it would settle on
      // now — the same musicPreflight blockrun_quote reports. Every check and
      // fallback below uses this one figure.
      // Read ONCE: the reserve, the dialog, the pin below (payment, polls,
      // wording) and the booking all use this rail; re-reading it after the
      // dialog let a concurrent chain switch price one rail and pay another.
      const callRail = activeRail();
      const pre = musicPreflight({ model, instrumental, lyrics, duration_seconds }, callRail);
      const trackCost = pre.ok ? pre.usd : 0;
      // Reserve the estimate up front so concurrent calls can't each pass a
      // stale budget; release in finally once the call settles or fails.
      let gate: ReturnType<typeof reserveBudget> | undefined;
      // Visible to the catch, which has to book money that moved without a
      // result: the account rail bills at submit, and a Base request aborted in
      // flight can still settle server-side. Every give-up also names the job.
      let jobId: string | undefined;
      let quotedUsd: number | null = null;
      // Whether a request carrying the payment is outstanding, per call. Armed
      // the moment a signed request is about to leave — the submit, which can
      // settle inline, or a poll — never around the unpaid quote; settled on
      // every answer. utils/in-flight.ts explains why the hand-rolled boolean
      // this replaces was wrong on every rail.
      const paid = trackPaidRequest();
      // Set once a request carrying the payment has left at all (formatError's
      // afterPayment: a 5xx that came back is an answer, not a verdict).
      let paidRequestSent = false;
      // The amount booked once settlement was OBSERVED. Read by the catch: an
      // error after this point is a real charge with an unusable result, and
      // the message must say the charge stands rather than "failed" (D13).
      let bookedUsd: number | null = null;
      const book = (paidUsd: number | null) => {
        job.booked(recordActualSpend(budget, paidUsd, trackCost, agent_id));
        bookedUsd = paidUsd ?? trackCost;
      };
      // The rail and gateway this job pays on, fixed when its paid phase
      // starts (below). Unset before that: the catch then reads them live, as
      // it always did, for the pre-payment refusals.
      let pin: { rail: JobRail; apiBase: string } | undefined;
      const accountRail = () => (pin ? pin.rail === "account" : isApiKeyMode());
      try {
        // NO CHAIN GUARD. This tool refused every Solana call until 2026-09-05
        // ("settles on Base only"), which stopped being true well before that:
        // POST https://sol.blockrun.ai/api/v1/audio/generations answers 402 with
        // a quote of 157500, i.e. the Solana gateway prices and serves it. The
        // refusal was a stale client-side belief, and its cost was sending
        // funded Solana users to switch chains for nothing.

        if (!pre.ok) {
          return {
            content: [{ type: "text", text: formatError(pre.reason) }],
            isError: true,
          };
        }

        gate = reserveBudget(budget, agent_id, trackCost);
        if (!gate.allowed) {
          return {
            content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }],
            isError: true,
          };
        }
        // Human-in-the-loop (BLOCKRUN_CONFIRM_SPEND=on): ask before signing. A
        // decline returns here — nothing is sent, and the finally releases the
        // reservation. No-ops when off, sub-threshold, or unsupported by the client.
        const confirm = await confirmSpend(server, { usd: trackCost, label: `music · ${model}` });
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
        if (!job.begin({ model, rail: pinned.rail, estimateUsd: trackCost })) return CANCELLED_BEFORE_PAYMENT;

        const body: Record<string, unknown> = { model, prompt, instrumental };
        if (lyrics?.trim()) body.lyrics = lyrics.trim();
        if (duration_seconds !== undefined) body.duration_seconds = duration_seconds;
        // A per-second model is billed on the length it is asked for. Send the
        // length the reserve was priced on, so an omitted field cannot be
        // billed on a gateway default that moved after this reserve was built.
        const requestedSeconds = isPerSecondMusicModel(model) ? musicBilledSeconds(duration_seconds) : duration_seconds;
        if (isPerSecondMusicModel(model)) body.duration_seconds = requestedSeconds;

        // ---- Rail 1: account API key. No quote, no signature, no expiry. ----
        if (pinned.rail === "account") {
          // Not wrapped in sendPaid: this rail bills at SUBMIT and the helper
          // classifies every post-submit exit as a BilledJobError itself.
          // Arming here would make a not_charged terminal failure whose
          // upstream text says "timeout" read as "may have settled".
          paidRequestSent = true;
          const { data, paidUsd, txHash } = await apiKeyAsyncPost("/v1/audio/generations", body, {
            pollBudgetMs: MUSIC_POLL_BUDGET_MS,
            pollIntervalMs: MUSIC_POLL_INTERVAL_MS,
            submitTimeoutMs: MUSIC_SUBMIT_TIMEOUT_MS,
            pollTimeoutMs: MUSIC_POLL_TIMEOUT_MS,
            onProgress: job.progress,
            apiBase: pinned.apiBase,
          });
          book(paidUsd);
          const t = (data as { data?: Array<{ url: string; duration_seconds?: number; lyrics?: string }> }).data?.[0];
          if (!t?.url) throw new Error("Completed response missing track URL");
          // Estimated only when the rail gave us nothing to settle against.
          return musicResult(t, (data as { model?: string }).model || model, paidUsd ?? trackCost, txHash, paidUsd === null, requestedSeconds);
        }

        // ---- Rail 2: Solana wallet. Same reusable helper blockrun_video uses. ----
        // sol.blockrun.ai settles this route OPTIMISTICALLY at POST (the 202
        // says payment_status "settled_optimistic"); the helper reads that
        // from the wire and turns every later failure into a BilledJobError,
        // which the catch books as a certain charge.
        if (pinned.rail === "solana") {
          const { solanaPaidAsyncPost } = await import("../utils/solana-402.js");
          const { data, paidUsd, txHash, jobId: solJobId } = await solanaPaidAsyncPost("/v1/audio/generations", body, {
            pollBudgetMs: MUSIC_POLL_BUDGET_MS,
            submitTimeoutMs: MUSIC_SUBMIT_TIMEOUT_MS,
            // The helper's messages name their caller; without these a music
            // give-up said "Video generation did not complete" and told the
            // agent that re-running blockrun_video would charge a new job.
            what: "Music generation",
            tool: "blockrun_music",
            // The signer's own ceiling, under the quote check below.
            maxAmount: quoteCeilingAtomic(trackCost),
            // The helper offers this hook and music passed nothing, so the
            // guard fired against no one and the SPL transfer was signed for
            // whatever the quote said (audit round 2).
            onQuote: (solQuotedUsd, quoteDetails) => {
              // Captured for the give-up path: on Solana the quote is only ever
              // seen inside the helper.
              quotedUsd = solQuotedUsd;
              assertQuoteNearEstimate(solQuotedUsd, trackCost, {
                what: `${model} music`,
                quotedFor: quoteDetails?.resource?.description,
                hint: `Retry on Base (blockrun_wallet action:"chain" chain:"base"), or report the quote.`,
              });
              if (solQuotedUsd !== null && solQuotedUsd > trackCost) {
                gate?.release();
                gate = reserveBudget(budget, agent_id, solQuotedUsd);
                if (!gate.allowed) throw new Error(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
              }
              // Last: nothing can refuse the quote past this line and the
              // helper signs next (see video.ts for the residual window).
              paid.arm(solQuotedUsd);
            },
            // Exact edges of every payment-signed request — the submit, and a
            // poll only if the gateway refused the ownership proof and the
            // helper fell back to payment-signed polling (utils/solana-402.ts)
            // — so a deadline reached with the last poll answered books nothing
            // and one reached with a poll in flight books the quote (C32/C37).
            onPaidRequest: () => { paidRequestSent = true; paid.arm(quotedUsd); },
            onPaidResponse: () => paid.settle(),
            onProgress: job.progress,
          });
          paid.settle();
          jobId = solJobId;
          // Book before validating the payload: a malformed completed body must
          // not make a settled charge vanish from the local ledger.
          book(paidUsd);
          const t = (data as { data?: Array<{ url: string; duration_seconds?: number; lyrics?: string }> }).data?.[0];
          if (!t?.url) throw new Error("Completed Solana response missing track URL");
          return musicResult(t, (data as { model?: string }).model || model, paidUsd ?? trackCost, txHash, false, requestedSeconds);
        }

        // ---- Rail 3: Base wallet. The original EIP-3009 402 flow. ----
        const privateKey = getOrCreateWalletKey();
        const account = privateKeyToAccount(privateKey);
        const url = `${pinned.apiBase}/v1/audio/generations`;

        // Step 1: get 402
        const resp402 = await fetchWithTimeout(url, {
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
        const rail = pinned.rail === "arc" ? "arc" : "base";
        const details = extractPaymentDetails(paymentRequired, railNetwork(rail));
        // Network = the active rail, lifetime within the ceiling — refused
        // unsigned otherwise (utils/payment-terms.ts).
        const terms = evmPaymentTerms(paymentRequired, details, rail, MUSIC_PAYMENT_AUTH_SECONDS);
        // Read strictly, and refused unsigned when unreadable: a null used to
        // skip both checks below while the signer read the amount on its own.
        quotedUsd = readableQuoteUsd(details.amount, `${model} music`);

        // WHAT was quoted, before how much. 0.49.0 added this to video (both
        // rails) and image (Solana) and left the identical hand-rolled flows
        // here unguarded — so a gateway that quotes a different product, the
        // way sol.blockrun.ai quoted azure/sora-2 as Seedance at 2.7x, was
        // signed unseen. Refusing costs nothing: nothing is signed yet.
        assertQuoteNearEstimate(quotedUsd, trackCost, {
          what: `${model} music`,
          quotedFor: details.resource?.description,
          hint: `Retry on Solana (blockrun_wallet action:"chain" chain:"solana"), or report the quote.`,
        });
        // And the cap, against the REAL price rather than the estimate.
        if (quotedUsd !== null && quotedUsd > trackCost) {
          gate?.release();
          gate = reserveBudget(budget, agent_id, quotedUsd);
          if (!gate.allowed) throw new Error(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
        }

        // validBefore is counted from HERE, so the authorization deadline has to
        // be stamped here too — not after submit, which can burn up to 95s.
        const signedAt = Date.now();
        const paymentPayload = await createPaymentPayload(
          privateKey,
          account.address,
          details.recipient,
          details.amount,
          terms.network,
          {
            resourceUrl: details.resource?.url || url,
            resourceDescription: details.resource?.description || "BlockRun Music Generation",
            // At least 10 min so the signed authorization stays valid through the
            // whole submit (≤95s) + poll (≤240s, plus per-poll fetch) window.
            // The gateway's default (300s) expires before a slow MiniMax track
            // completes, so settlement fails for a track that actually generated
            // (mirrors blockrun_video's fix). Never above the 1h ceiling.
            maxTimeoutSeconds: terms.maxTimeoutSeconds,
            // The SDK refuses a 402 whose asset is not USDC on this network.
            asset: details.asset,
            extra: details.extra,
            // Second guard: the signer itself refuses past the tolerance.
            maxAmount: quoteCeilingAtomic(trackCost),
          }
        );

        // Step 2: submit with payment. Fast tracks complete inline (200); slower
        // ones (MiniMax music is 1-3 min) return 202 + poll_url — the server
        // verified the payment but does NOT settle until a completed poll.
        // Armed for the round trip: an inline 200 IS a settlement, so a submit
        // that leaves with the signature and never answers is not "no charge".
        paidRequestSent = true;
        const submitResp = await sendPaid(paid, () => fetchWithTimeout(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-SIGNATURE": paymentPayload,
          },
          body: JSON.stringify(body),
        }, MUSIC_SUBMIT_TIMEOUT_MS), quotedUsd);

        if (submitResp.status === 402) {
          // The one answer that IS a funding problem. Named like the SDK's
          // class so the catch classifies it by type, not by its words.
          await submitResp.json().catch(() => ({}));
          throw Object.assign(new Error("Payment rejected. Check your wallet balance."), { name: "PaymentError" });
        }
        if (!submitResp.ok && submitResp.status !== 202) {
          const errBody = await submitResp.json().catch(() => ({ error: "Request failed" })) as Record<string, unknown>;
          // statusCode so settleGiveUp books an edge status as a maybe, the
          // same verdict the Solana and account rails reach (see speech.ts).
          throw Object.assign(new Error(`API error ${submitResp.status}: ${JSON.stringify(errBody)}`), { statusCode: submitResp.status });
        }

        let track: { url: string; duration_seconds?: number; lyrics?: string } | undefined;
        let modelReturned: string | undefined;
        let txHash: string | null | undefined;
        let spendBooked = false;

        if (submitResp.status === 202) {
          // Async slow path: poll with the SAME payment header until completed.
          // Settlement happens on the first completed poll; failure or giving up
          // = no charge.
          const submitData = await submitResp.json() as { id?: string; poll_url?: string; status?: string };
          if (!submitData.poll_url) throw new Error(`Async submit missing poll_url: ${JSON.stringify(submitData)}`);
          // resolveGatewayUrl, not concatenation: it pins the poll URL to the
          // origin that took the payment, and refuses a poll_url that names a
          // different one. It does not see redirects — fetchWithTimeout
          // (utils/http.ts) is what refuses a cross-origin redirect on any
          // request carrying the payment header.
          const pollAbsoluteUrl = resolveGatewayUrl(submitData.poll_url, pinned.apiBase);
          jobId = submitData.id;
          // Observation only: what a pending answer shows (utils/jobs.ts).
          job.progress({ jobId, status: submitData.status || "queued", chargedAtSubmit: false });

          const startedAt = Date.now();
          // Two independent deadlines, and the loop must respect BOTH. The poll
          // budget is measured from here (after submit); the authorization is
          // measured from signing and dies regardless of how long submit took.
          // Take the earlier: a slow submit shortens the window rather than
          // silently pushing polls past validBefore, and a fast one leaves the
          // full MUSIC_POLL_BUDGET_MS intact for the 1-3 min MiniMax tracks.
          const deadline = pollDeadline(
            startedAt,
            MUSIC_POLL_BUDGET_MS,
            signedAt,
            MUSIC_PAYMENT_AUTH_SECONDS * 1000,
            MUSIC_AUTH_MARGIN_MS,
          );
          let lastStatus = submitData.status || "queued";
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, MUSIC_POLL_INTERVAL_MS));

            // Clamp the last poll to the budget that is left, so it can never
            // stay in flight past whichever deadline bound us.
            const pollTimeoutMs = pollTimeoutFor(deadline, Date.now(), MUSIC_POLL_TIMEOUT_MS);
            if (pollTimeoutMs === 0) break;

            let pollResp: Response;
            try {
              pollResp = await sendPaid(paid, () => fetchWithTimeout(pollAbsoluteUrl, {
                method: "GET",
                headers: { "PAYMENT-SIGNATURE": paymentPayload },
              }, pollTimeoutMs), quotedUsd);
            } catch (pollErr) {
              // A redirect refused with the payment attached (utils/http.ts) is
              // an answer, and every retry would get it again: surface it.
              if ((pollErr as { name?: unknown } | null)?.name === "PaidRedirectError") throw pollErr;
              // Polling is idempotent and settlement has not been observed. A
              // transient disconnect is safe to retry inside the existing
              // deadline (the EIP-3009 nonce is single-use, so re-sending the
              // same header after a lost-in-flight settlement cannot settle
              // twice), and one reset must not abandon a paid job. The tracker
              // stays armed: the request that never answered may still be
              // settling server-side.
              continue;
            }

            const pollData = await pollResp.json().catch(() => ({})) as {
              status?: string;
              data?: Array<{ url: string; duration_seconds?: number; lyrics?: string }>;
              error?: string;
              model?: string;
            };
            lastStatus = pollData.status || lastStatus;
            job.progress({ status: lastStatus });

            // Settlement happens SERVER-SIDE on the first poll the gateway
            // answers "completed" — the USDC is gone the moment we observe it,
            // whatever the rest of the payload looks like. Book immediately:
            // validating first meant a malformed completed body threw, the
            // catch returned an error, and finally released the reservation —
            // a real charge the ledger never saw (the fix video.ts got in
            // 0.39.1, which music did not).
            if (lastStatus === "completed" && !spendBooked) {
              book(quotedUsd);
              spendBooked = true;
            }

            if (pollResp.status === 202 && (lastStatus === "queued" || lastStatus === "in_progress")) continue;
            // Typed: the upstream text rides along verbatim and is not a
            // verdict on the money; the gateway's contract is that a failed
            // job on this route is not charged.
            if (lastStatus === "failed") throw new JobFailedError(`Upstream generation failed: ${pollData.error || "unknown"}. No payment taken.`, { jobId });
            if (pollResp.ok && lastStatus === "completed") {
              const t = pollData.data?.[0];
              if (!t?.url) throw new Error("Completed poll missing track URL");
              track = t;
              modelReturned = pollData.model;
              txHash = pollResp.headers.get("X-Payment-Receipt") || pollResp.headers.get("x-payment-receipt");
              break;
            }
            if (!pollResp.ok && pollResp.status !== 202 && pollResp.status !== 504) {
              throw new Error(`Poll error ${pollResp.status}: ${JSON.stringify(pollData)}`);
            }
            // 504 on poll = transient upstream poll timeout — retry.
          }
          if (!track) {
            // Whether money moved depends on the tracker, which the catch
            // reads; the message here states only what was observed.
            throw new Error(`Music generation did not complete within ${Math.round(MUSIC_POLL_BUDGET_MS / 1000)}s (last status: ${lastStatus}).`);
          }
        } else {
          // Inline fast path (200): a 200 on this route IS a settlement — the
          // gateway settles on-chain before it answers. Book the charge NOW,
          // before reading the body (speech.ts does the same): a truncated body
          // or a stripped receipt header must not un-record money that moved.
          txHash = submitResp.headers.get("X-Payment-Receipt") || submitResp.headers.get("x-payment-receipt");
          book(quotedUsd);
          spendBooked = true;
          const data = await submitResp.json().catch(() => null) as { data?: Array<{ url: string; duration_seconds?: number; lyrics?: string }>; model?: string } | null;
          track = data?.data?.[0];
          modelReturned = data?.model;
          if (!track?.url) throw new Error("No track URL in response");
        }

        // Real settled price from the 402 quote; fall back to the flat estimate
        // if it didn't parse. Surfaced in the footer so the user always sees the
        // charge without relying on the plugin's announce-cost skill.
        const billedUsd = quotedUsd ?? trackCost;
        // Backstop only — every reachable path here has already booked at the
        // moment settlement was observed.
        if (!spendBooked) book(quotedUsd);

        return musicResult(track, modelReturned || model, billedUsd, txHash, false, requestedSeconds);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const reclaim = jobId ? ` The finished job stays claimable on the gateway for ~48h (job ${jobId}); re-running blockrun_music would start and charge a new job.` : "";
        // Same classification, same order, on all three rails as video.ts —
        // every step is something the code observed, never a word in the
        // message (audit round 3, C13/C32/C36/C37).
        //
        // 1. Settlement was observed and booked, then the result could not be
        //    used. The charge stands; do not run the tool again (D13).
        if (bookedUsd !== null) {
          return {
            content: [{ type: "text", text: `Music generation completed and the charge stands — $${bookedUsd.toFixed(4)} was settled${jobId ? ` for job ${jobId}` : ""} and is booked against your budget — but the result could not be used: ${errMsg}${reclaim || " Re-running blockrun_music would start and charge a new job."}\nCheck blockrun_wallet action:"report" before doing anything else.` }],
            isError: true,
          };
        }
        // 2. Billed at SUBMIT — the account rail always, and the Solana audio
        //    route (settled optimistically at POST) via the shared helper — and
        //    the failure came after. The ledger must carry it, and the one
        //    thing the caller must not do is "try again".
        if (err instanceof BilledJobError) {
          job.booked(recordActualSpend(budget, err.paidUsd, trackCost, agent_id));
          const account = accountRail();
          const billedTo = account ? "the BlockRun account" : "the Solana wallet";
          const what = err.billing === "billed"
            ? `Music generation did not return a track, but the job was billed to ${billedTo} when the gateway accepted it${err.jobId ? ` (job ${err.jobId})` : ""}.`
            : `Music generation got no answer to its submit, so the job MAY have been accepted and billed to ${billedTo}.`;
          const where = account ? "https://user.blockrun.ai/dashboard/activity" : `blockrun_wallet action:"report" or the wallet's recent transactions`;
          return {
            content: [{ type: "text", text: `${what} Check ${where} before doing anything else — a new blockrun_music call starts and bills a second job.\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // 3. The wallet refused to pay: a 402 on the signed request, by type.
        //    "Fund your wallet" is the wrong remedy on the account rail — there
        //    is no wallet — and apiKeyAsyncPost words its own 402, so this is
        //    never reached there (the helper throws no PaymentError).
        if (err instanceof Error && err.name === "PaymentError") {
          return {
            content: [{ type: "text", text: `Music generation needs USDC — your wallet is out of funds. ${(await launchTopUp(pin?.rail)).note}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // 4. A request carrying the payment was outstanding and no answer was
        //    observed: an inline submit can settle (200) and the gateway
        //    settles a completed poll whether or not we are still connected.
        //    Booked and said out loud; the tracker decides, not the chain.
        const giveUp = settleGiveUp(paid, err, { budget, agentId: agent_id, estimateUsd: trackCost, what: "Music generation", note: reclaim.trim() || undefined, account: pin ? pin.rail === "account" : undefined });
        if (giveUp) {
          job.booked(giveUp.bookedUsd);
          return { content: [{ type: "text", text: giveUp.text }], isError: true };
        }
        // 5. The gateway said the job failed and nothing was charged — whatever
        //    the upstream text says (MiniMax's is "aborted due to timeout").
        if (err instanceof JobFailedError) {
          return { content: [{ type: "text", text: formatError(`Music generation failed: ${errMsg}`, { rail: pin?.rail }) }], isError: true };
        }
        // 6. A labelled 5xx is an answer, not a timeout, however it reads.
        if (hasLabelledServerStatus(errMsg)) {
          return { content: [{ type: "text", text: formatError(`Music generation failed: ${errMsg}`, { afterPayment: paidRequestSent, rail: pin?.rail }) + reclaim }], isError: true };
        }
        // 7. A timeout with nothing outstanding: the unpaid quote probe, a
        //    signing failure, or a deadline after the last poll was answered —
        //    settlement needs a signed request the gateway answers as settled,
        //    and the last one was not.
        if (isTimeoutError(err)) {
          const base = !accountRail();
          return {
            content: [{ type: "text", text: `Music generation timed out.${base ? ` No payment was taken.${reclaim}` : ""}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: formatError(`Music generation failed: ${errMsg}`, { afterPayment: paidRequestSent, rail: pin?.rail }) }],
          isError: true,
        };
      } finally {
        gate?.release();
      }
    }),
  );
}
