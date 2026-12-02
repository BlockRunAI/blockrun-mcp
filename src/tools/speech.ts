// src/tools/speech.ts
//
// AI voice via BlockRun x402 — text-to-speech (ElevenLabs + ByteDance Seed
// Audio), sound effects, and free voice discovery. Mirrors the music.ts
// three-rail pattern: account API key, Solana wallet, Base wallet.
//
// Pricing mirrors the server exactly. ElevenLabs: (chars / 1000) × rate × the
// rail's media markup (none on Base/Solana since 2026-11-30, 5% still on Arc —
// utils/media-markup.ts), minimum $0.001 per request; sound effects flat $0.05
// × the same markup. Seed Audio bills per estimated output second instead —
// see SEED_AUDIO. Price is deterministic from input length, so the budget
// pre-check records the same amount the server settles.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { assertQuoteNearEstimate, quoteCeilingAtomic, readableQuoteUsd, reserveBudget, recordActualSpend } from "../utils/budget.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import { formatError, isPaymentRejectionError } from "../utils/errors.js";
import { launchTopUp } from "../utils/onramp.js";
import { fetchWithTimeout } from "../utils/http.js";
import { sendPaid, settleGiveUp, trackPaidRequest } from "../utils/in-flight.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";
import { mediaMarkup } from "../utils/media-markup.js";
import { activeRail, type Rail } from "../utils/rail.js";
import { apiBaseFor, getApiBase, getChain, getOrCreateWalletKey } from "../utils/wallet.js";
import { apiAuthHeaders, isApiKeyMode } from "../utils/auth.js";
import { apiKeyPost } from "../utils/api-key-call.js";
import { evmPaymentTerms, railNetwork } from "../utils/payment-terms.js";
import { RawCallSettledError } from "../utils/settled-error.js";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPaymentPayload,
  parsePaymentRequired,
  extractPaymentDetails,
} from "@blockrun/llm";

// TTS is synchronous — the HTTP call stays open for the whole synthesis. Flash
// answers in <1s and the ElevenLabs models are comfortably inside a minute, but
// 0.40.0 added bytedance/seed-audio-1.0, which can emit up to 120 SECONDS of
// audio from a single 3k-character prompt. A 60s cap therefore aborted a call
// whose payment signature had already been sent: the clip is lost, and because
// booking only happens after resp.ok, a settlement that did go through is never
// recorded. 180s covers the 120s ceiling with margin.
const SPEECH_TIMEOUT = 180_000;
const VOICES_TIMEOUT = 15_000;
const MIN_PAYMENT_USD = 0.001;
const SOUND_EFFECT_BASE_USD = 0.05;
// withTxFee: the sweep that fixed speechCost() four lines below once skipped
// this. withTxFee ceils, matching the server — with the 5% markup a plain
// round landed one micro short (0.05 x 1.05 = 0.05250000000000001).
//
// The markup is per RAIL since 2026-11-30 (blockrun 87192b87, PF-11): Base and
// Solana quote $0.05 + their fee (unpaid 402s 2026-12-02: 51000 / 50000 micro),
// Arc still $0.0525 + $0.001 (53500). See utils/media-markup.ts.
export function soundEffectCost(rail?: string): number {
  return withTxFee(SOUND_EFFECT_BASE_USD * mediaMarkup(rail));
}
/** The Base / Solana sound-effect reserve. */
export const SOUND_EFFECT_COST = soundEffectCost();

// Per-model $/1k chars and max input — mirrors SPEECH_MODELS in the gateway.
const SPEECH_MODELS: Record<string, { pricePer1kChars: number; maxInputChars: number }> = {
  "elevenlabs/flash-v2.5": { pricePer1kChars: 0.05, maxInputChars: 40_000 },
  "elevenlabs/turbo-v2.5": { pricePer1kChars: 0.05, maxInputChars: 40_000 },
  "elevenlabs/multilingual-v2": { pricePer1kChars: 0.1, maxInputChars: 10_000 },
  "elevenlabs/v3": { pricePer1kChars: 0.1, maxInputChars: 5_000 },
  // Display-only $/1k for seed-audio: it actually bills by ESTIMATED OUTPUT
  // SECONDS — see SEED_AUDIO below. This entry exists so the maxInputChars
  // check and the `?? flash` fallback lookup treat it like any other model.
  // 0.315 since 2026-11-30 (PF-12): the gateway republished it so /v1/models'
  // per-1k figure still matches the unchanged $0.003/sec quote.
  "bytedance/seed-audio-1.0": { pricePer1kChars: 0.315, maxInputChars: 3_000 },
};

// bytedance/seed-audio-1.0 (added 2026-08-12) is priced per SECOND of output,
// estimated from input length before generation: seconds = latinChars x 0.105
// + cjkChars x 0.225, capped at 120s of output, x $0.003/sec. Mirrors
// estimateSpeechSeconds()/calculateSpeechPrice() in the gateway EXACTLY,
// including two deliberate asymmetries vs the ElevenLabs formula:
//   - the $0.003/sec rate is FINAL RETAIL — the gateway never applied a
//     media markup on top (it kept the price through the 2026-11-30 removal,
//     PF-12), so neither do we, on any rail;
//   - CJK codepoints speak slower per character (~4.7 vs ~10 chars/sec
//     measured on Seed Audio), so a CJK prompt quotes ~2x its Latin length.
// The 402's quoted amount still wins for billing; this only feeds the gate.
const SEED_AUDIO = {
  model: "bytedance/seed-audio-1.0",
  pricePerSecond: 0.003,
  secondsPerCharLatin: 0.105,
  secondsPerCharCJK: 0.225,
  maxOutputSeconds: 120,
};

// Gateway's CJK_RE verbatim (Han, Hiragana/Katakana, Hangul + width forms).
const CJK_RE = /[\u2E80-\u2FDF\u3000-\u303F\u3040-\u30FF\u31C0-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;

// Built-in voice aliases — duplicated from the gateway so action:"voices"
// stays useful even when the free /v1/audio/voices endpoint is down.
const VOICE_ALIASES: Array<{ alias: string; description: string }> = [
  { alias: "sarah", description: "Mature, reassuring, confident (default)" },
  { alias: "george", description: "Warm, captivating storyteller" },
  { alias: "laura", description: "Enthusiast, quirky" },
  { alias: "charlie", description: "Deep, confident, energetic" },
  { alias: "river", description: "Relaxed, neutral, informative" },
  { alias: "roger", description: "Laid-back, casual, resonant" },
  { alias: "callum", description: "Husky trickster" },
  { alias: "harry", description: "Fierce warrior" },
];

export function speechCost(model: string, input: string, rail?: string): number {
  if (model === SEED_AUDIO.model) {
    const cjkCount = (input.match(CJK_RE) || []).length;
    const estSeconds = Math.min(
      (input.length - cjkCount) * SEED_AUDIO.secondsPerCharLatin + cjkCount * SEED_AUDIO.secondsPerCharCJK,
      SEED_AUDIO.maxOutputSeconds,
    );
    return withTxFee(Math.max(estSeconds * SEED_AUDIO.pricePerSecond, MIN_PAYMENT_USD));
  }
  const m = SPEECH_MODELS[model];
  const raw = (input.length / 1000) * (m?.pricePer1kChars ?? 0.05) * mediaMarkup(rail);
  // MIN_PAYMENT_USD mirrors the server's BASE floor, not its charge: the gateway
  // adds a flat $0.002 tx fee on top, and its own route says so —
  // "Price = (characters / 1000) x model rate, minimum $0.003/request"
  // (api/v1/audio/speech/route.ts). Reserving the $0.001 floor was 3x short on
  // every short render; a 10k-char one was $0.002 short.
  return withTxFee(Math.max(raw, MIN_PAYMENT_USD));
}

/**
 * Everything blockrun_speech does before its budget gate for a PAID action
 * (speak, sound_effect; see utils/preflight.ts): the input checks it answers
 * unpaid, then the reserve. action:"voices" is free and never reaches it.
 */
export function speechPreflight(args: {
  action: "speak" | "sound_effect";
  input?: string;
  model: string;
}, rail?: string): Preflight<{ input: string }> {
  const { action, input, model } = args;
  if (!input?.trim()) {
    return { ok: false, reason: `'input' is required for action:"${action}" — the text to ${action === "speak" ? "synthesize" : "describe the sound effect"}.` };
  }
  if (action === "sound_effect") {
    if (input.length > 1000) {
      return { ok: false, reason: `Sound effect description too long: ${input.length} characters (max 1000).` };
    }
    return { ok: true, usd: soundEffectCost(rail), input };
  }
  // Defensive default — the MCP SDK applies the zod default, but a
  // direct caller may omit model.
  const modelInfo = SPEECH_MODELS[model] ?? SPEECH_MODELS["elevenlabs/flash-v2.5"];
  if (input.length > modelInfo.maxInputChars) {
    return { ok: false, reason: `Input too long: ${input.length.toLocaleString("en-US")} characters (max ${modelInfo.maxInputChars.toLocaleString("en-US")} for ${model}). Split the text or use elevenlabs/flash-v2.5 (40k max).` };
  }
  return { ok: true, usd: speechCost(model, input, rail), input };
}

export function registerSpeechTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_speech",
    {
      description: `AI voice via BlockRun x402 — speak text aloud (ElevenLabs or ByteDance Seed Audio), generate sound effects, list voices.

Actions:
- speak (default): text-to-speech. E.g. "speak this with the sarah voice". Price = chars/1000 × rate (min $0.001), quoted before payment.
- sound_effect: cinematic sound effects from a text prompt, up to 22s ($0.0525/clip)
- voices: list available voices (free)

Models (speak): elevenlabs/flash-v2.5 ($0.05/1k chars, ~75ms, default), elevenlabs/turbo-v2.5 ($0.05/1k), elevenlabs/multilingual-v2 ($0.10/1k, narration), elevenlabs/v3 ($0.10/1k, most expressive), bytedance/seed-audio-1.0 (~$0.003/sec of output, est. from input length; max 3k chars in / 120s out) — prompt-DIRECTED audio: describe the voice, emotion, and sound staging in the input text itself ("a tired detective mutters, rain in the background: ..."); the voice parameter is ignored.

Voice aliases (ElevenLabs models only): sarah (default), george, laura, charlie, river, roger, callum, harry — or any raw ElevenLabs voice_id.

Returns a hosted audio URL — download immediately if you need to keep the file.`,
      annotations: TOOL_ANNOTATIONS.generative,
      inputSchema: {
        action: z.enum(["speak", "sound_effect", "voices"]).optional().default("speak").describe("speak: text-to-speech (default). sound_effect: generate a sound effect. voices: list voices (free)."),
        input: z.string().optional().describe("speak: text to synthesize. sound_effect: description of the sound, e.g. 'rain on a tin roof, distant thunder' (max 1000 chars)."),
        voice: z.string().optional().describe("Voice alias (sarah, george, laura, charlie, river, roger, callum, harry) or raw ElevenLabs voice_id. Default: sarah."),
        model: z.enum(["elevenlabs/flash-v2.5", "elevenlabs/turbo-v2.5", "elevenlabs/multilingual-v2", "elevenlabs/v3", "bytedance/seed-audio-1.0"]).optional().default("elevenlabs/flash-v2.5").describe("Speech model (speak only). seed-audio-1.0 is prompt-directed: voice/emotion/staging go in the input text, the voice param is ignored, and billing is per estimated second of output."),
        response_format: z.enum(["mp3", "opus", "pcm", "wav"]).optional().default("mp3").describe("Audio format"),
        speed: z.number().min(0.7).max(1.2).optional().describe("Playback speed 0.7-1.2 (speak only)"),
        duration_seconds: z.number().min(0.5).max(22).optional().describe("Sound effect length in seconds (sound_effect only; default: auto)"),
        prompt_influence: z.number().min(0).max(1).optional().describe("How literally to follow the prompt, 0-1 (sound_effect only)"),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ action, input, voice, model, response_format, speed, duration_seconds, prompt_influence, agent_id }) => {
      // Reserve the estimate up front so concurrent calls can't each pass a
      // stale budget; release in finally once the call settles or fails.
      let gate: ReturnType<typeof reserveBudget> | undefined;
      // Hoisted for the catch: a timeout after the signature was sent has to be
      // booked, and the booking needs the reserve when no quote was captured.
      let reservedCost = 0;
      // Armed only while a request carrying the payment is outstanding, on
      // every rail. A timeout on the unpaid 402 probe charges nothing, and
      // booking it would invent spend; a timeout after the signature (or the
      // account Bearer) went out may well have settled. Per call, and settled
      // only by a response — 0.50.0's boolean was cleared in a `.finally` the
      // catch could never observe, and set on Base alone (audit round 3).
      const paid = trackPaidRequest();
      // The amount booked once settlement was OBSERVED, on any rail. Read by
      // the catch: an error after this point — a body that aborted mid-read,
      // a payload with no URL — is a real charge with an unusable result, and
      // the message has to say the charge stands rather than "failed" with
      // retry advice that pays again (the D13 shape video and music got in
      // round 3; speech did not — audit round 4).
      let bookedUsd: number | null = null;
      // Hoisted with it: the receipt, so the charge-stands sentence can name it.
      let txHash: string | null | undefined;
      // The call's rail, read once below; hoisted so the catch's top-up advice
      // names the rail this call paid on, not whatever is active by then.
      let callRail: Rail | undefined;
      const book = (paidUsd: number | null, reserve: number) => {
        recordActualSpend(budget, paidUsd, reserve, agent_id);
        bookedUsd = paidUsd ?? reserve;
      };
      try {
        if (action === "voices") {
          return await listVoices();
        }

        // NO CHAIN GUARD — see the note on baseOnlyMessage in utils/wallet.ts.
        // sol.blockrun.ai quotes both routes this tool uses (audio/speech at
        // amount 1000, audio/sound-effects at 52501, probed 2026-09-05), so the
        // "Base only" refusal this tool carried was stale, not protective.

        // The input checks and the reserve, shared with blockrun_quote.
        // The rail, read ONCE: the estimate, the dialog, the payment (gateway,
        // network, key) and the booking use this value, and nothing after this
        // line consults the live chain — a switch mid-call (even from another
        // process, via ~/.blockrun/.chain) does not move this call.
        callRail = activeRail();
        const pre = speechPreflight({ action, input, model }, callRail);
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        input = pre.input;

        // A ROOTED PATH, not a full URL. The three rails mount /v1 differently
        // (blockrun.ai/api, sol.blockrun.ai/api, api.blockrun.ai) and each helper
        // prefixes its own base, so anything built here must be base-relative.
        let path: string;
        let body: Record<string, unknown>;
        let cost: number;

        if (action === "sound_effect") {
          path = "/v1/audio/sound-effects";
          body = { model: "elevenlabs/sound-effects", text: input, response_format };
          if (duration_seconds !== undefined) body.duration_seconds = duration_seconds;
          if (prompt_influence !== undefined) body.prompt_influence = prompt_influence;
          cost = pre.usd;
        } else {
          path = "/v1/audio/speech";
          body = { model, input, voice: voice || "sarah", response_format };
          if (speed !== undefined) body.speed = speed;
          cost = pre.usd;
        }

        reservedCost = cost;
        gate = reserveBudget(budget, agent_id, cost);
        if (!gate.allowed) {
          return {
            content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }],
            isError: true,
          };
        }
        // Human-in-the-loop (BLOCKRUN_CONFIRM_SPEND=on): ask before signing. A
        // decline returns here — nothing is sent, and the finally releases the
        // reservation. No-ops when off, sub-threshold, or unsupported by the client.
        const confirm = await confirmSpend(server, { usd: cost, label: `speech · ${action === "sound_effect" ? "sound effect" : model}` });
        if (!confirm.ok) return { content: [{ type: "text", text: confirm.reason ?? "Charge cancelled." }] };

        let data: { data?: Array<{ url: string; format?: string; characters?: number; duration_seconds?: number }>; model?: string };
        let billedUsd: number;
        let estimated = false;

        // ---- Rail 1: account API key. One POST, no quote, no signature. ----
        if (callRail === "account") {
          // The Bearer IS the payment on this rail: a POST that never answers
          // may still be billed, so it is armed like a signed one.
          let r: Awaited<ReturnType<typeof apiKeyPost>>;
          try {
            r = await sendPaid(paid, () => apiKeyPost(path, body, { timeoutMs: SPEECH_TIMEOUT }));
          } catch (e) {
            // A 2xx whose body would not parse: the account was billed (the
            // cost header rides on the error), so book it before the catch
            // below decides — that turns "failed, try again" into "the charge
            // stands", the verdict the Base and Solana rails already give.
            if (e instanceof RawCallSettledError) book(e.settledUsd, cost);
            throw e;
          }
          data = r.data as typeof data;
          // The settled figure when the rail reports one, the local estimate
          // otherwise — and `estimated` says which, so the two are never mixed up.
          billedUsd = r.paidUsd ?? cost;
          estimated = r.paidUsd === null;
          txHash = r.txHash;
          book(r.paidUsd, cost);
        } else if (callRail === "solana") {
          // ---- Rail 2: Solana wallet, via the shared manual-x402 helper. ----
          const { solanaPaidPost } = await import("../utils/solana-402.js");
          // The quote, captured for the tracker: armed at the helper's
          // onPaidRequest (the line before the signed POST leaves) and settled
          // at onPaidResponse (any status), so the unpaid probe and the
          // signing step are outside the window and an answered 5xx is never
          // a maybe.
          let solQuotedUsd: number | null = null;
          const r = await solanaPaidPost(path, body, SPEECH_TIMEOUT, {
            // The signer's own ceiling, under the quote check below.
            maxAmount: quoteCeilingAtomic(cost),
            onPaidRequest: () => paid.arm(solQuotedUsd),
            onPaidResponse: () => paid.settle(),
            onQuote: (quotedUsd, quoteDetails) => {
              // WHAT was quoted, before how much. 350df27 put this guard on the
              // Base rail only, so a substituted or repriced product on
              // sol.blockrun.ai — the DEFAULT chain — was signed unseen while
              // Base refused it (audit round 3). Refusing costs nothing: the
              // helper has not signed yet.
              assertQuoteNearEstimate(quotedUsd, cost, {
                what: `${action === "sound_effect" ? "sound effect" : model} speech`,
                quotedFor: quoteDetails?.resource?.description,
                hint: `Retry on Base (blockrun_wallet action:"chain" chain:"base"), or report the quote.`,
              });
              // Then the cap, against the REAL price: the Solana gateway quotes
              // independently of our local estimate.
              if (quotedUsd !== null && quotedUsd > cost) {
                gate?.release();
                gate = reserveBudget(budget, agent_id, quotedUsd);
                if (!gate.allowed) throw new Error(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
              }
              solQuotedUsd = quotedUsd;
            },
          });
          data = r.data as typeof data;
          billedUsd = r.paidUsd ?? cost;
          txHash = r.txHash;
          book(r.paidUsd, cost);
        } else {
        // ---- Rail 3: Base wallet. The original EIP-3009 402 flow. ----
        // From the call's rail read, never the live chain (see callRail).
        const endpoint = `${apiBaseFor(callRail)}${path}`;
        const privateKey = getOrCreateWalletKey();
        const account = privateKeyToAccount(privateKey);

        // Step 1: get 402 with the exact quoted price
        const resp402 = await fetchWithTimeout(endpoint, {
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
        const rail = callRail === "arc" ? "arc" : "base";
        const details = extractPaymentDetails(paymentRequired, railNetwork(rail));
        // Network = the active rail, lifetime within the 1h ceiling — refused
        // unsigned otherwise (utils/payment-terms.ts).
        const terms = evmPaymentTerms(paymentRequired, details, rail);
        // Prefer the exact 402-quoted price (handles sound-effect duration and any
        // server-side price change) over the local estimate for billing + display.
        // Read strictly, and refused unsigned when unreadable: a null used to
        // pass for the estimate here and skip the cap below, while the signer
        // read the amount on its own (a ["5000000"] array signed $5.00).
        const quotedUsd = readableQuoteUsd(details.amount, `${model} speech`);
        billedUsd = quotedUsd;

        // WHAT was quoted, before how much. 0.49.0 added this to video (both
        // rails) and image (Solana) and left the identical hand-rolled flows
        // here unguarded — so a gateway that quotes a different product, the
        // way sol.blockrun.ai quoted azure/sora-2 as Seedance at 2.7x, was
        // signed unseen. Refusing costs nothing: nothing is signed yet.
        assertQuoteNearEstimate(billedUsd, cost, {
          what: `${model} speech`,
          quotedFor: details.resource?.description,
          hint: `Retry on Solana (blockrun_wallet action:"chain" chain:"solana"), or report the quote.`,
        });
        // And the cap, against the REAL price rather than the estimate.
        if (quotedUsd > cost) {
          gate?.release();
          gate = reserveBudget(budget, agent_id, quotedUsd);
          if (!gate.allowed) throw new Error(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
        }

        const paymentPayload = await createPaymentPayload(
          privateKey,
          account.address,
          details.recipient,
          details.amount,
          terms.network,
          {
            resourceUrl: details.resource?.url || endpoint,
            resourceDescription: details.resource?.description || "BlockRun Speech",
            maxTimeoutSeconds: terms.maxTimeoutSeconds,
            // The SDK refuses a 402 whose asset is not USDC on this network.
            asset: details.asset,
            extra: details.extra,
            // Second guard: the signer itself refuses past the tolerance.
            maxAmount: quoteCeilingAtomic(cost),
          }
        );

        // Step 2: synthesize with payment (settlement happens after generation).
        // Armed for exactly this fetch: the signature is on it, and a response
        // of any status settles the tracker before it is inspected.
        const resp = await sendPaid(paid, () => fetchWithTimeout(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-SIGNATURE": paymentPayload,
          },
          body: JSON.stringify(body),
        }, SPEECH_TIMEOUT), quotedUsd);

        if (resp.status === 402) {
          throw new Error("Payment rejected. Check your wallet balance.");
        }

        if (!resp.ok) {
          const errBody = await resp.json().catch(() => ({ error: "Request failed" })) as Record<string, unknown>;
          // statusCode, not just prose: settleGiveUp books an EDGE status on a
          // signed request as a maybe (the origin may have finished and
          // settled), exactly as the Solana and account rails do. Status-less,
          // a Base 504 read "temporary issue, try again" — pay twice.
          throw Object.assign(new Error(`API error ${resp.status}: ${JSON.stringify(errBody)}`), { statusCode: resp.status });
        }

        // A 200 means the call settled on-chain (X-Payment-Receipt is set). Book
        // the charge NOW, before reading the body — a truncated/unreadable body
        // below must not un-record a spend that already left the wallet.
        txHash = resp.headers.get("X-Payment-Receipt") || resp.headers.get("x-payment-receipt");
        book(billedUsd, cost);

        data = await resp.json() as {
          data: Array<{ url: string; format?: string; characters?: number; duration_seconds?: number }>;
          model?: string;
        };
        }

        const clip = data.data?.[0];
        if (!clip?.url) throw new Error("No audio URL in response");

        const lines = [
          action === "sound_effect" ? `🔊 Sound effect ready!` : `🗣️ Speech ready!`,
          `URL: ${clip.url}`,
          `Format: ${clip.format || response_format}`,
          ...(clip.characters !== undefined ? [`Characters: ${clip.characters}`] : []),
          ...(clip.duration_seconds !== undefined ? [`Duration: ${clip.duration_seconds}s`] : []),
          `Model: ${data.model || (action === "sound_effect" ? "elevenlabs/sound-effects" : model)}`,
          estimated
            ? `Cost: ~$${billedUsd.toFixed(4)} (estimated — billed to your BlockRun account at exact usage; see https://user.blockrun.ai/dashboard/activity)`
            : `Cost: $${billedUsd.toFixed(4)}`,
          ...(txHash ? [`Tx: ${txHash}`] : []),
          ``,
          `Note: This URL may expire — download it now if you need to keep the file.`,
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            url: clip.url,
            format: clip.format || response_format,
            ...(clip.characters !== undefined ? { characters: clip.characters } : {}),
            ...(clip.duration_seconds !== undefined ? { duration_seconds: clip.duration_seconds } : {}),
            model: data.model || (action === "sound_effect" ? "elevenlabs/sound-effects" : model),
            cost_usd: billedUsd,
            cost_is_estimate: estimated,
            ...(txHash ? { txHash } : {}),
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // 1. Settlement was observed and booked, then the result could not be
        //    used. The charge stands; the one thing not to do is run the
        //    tool again.
        // (Widened: TS narrows a closure-assigned `let` to never here.)
        const booked = bookedUsd as number | null;
        if (booked !== null) {
          const where = (callRail ? callRail === "account" : isApiKeyMode()) ? "https://user.blockrun.ai/dashboard/activity" : `blockrun_wallet action:"report"`;
          return {
            content: [{ type: "text", text: `Speech generation settled and the charge stands — $${booked.toFixed(4)} was charged${txHash ? ` (tx ${txHash})` : ""} and is booked against your budget — but the result could not be used: ${errMsg}
Check ${where} before doing anything else; re-running blockrun_speech would charge again.` }],
            isError: true,
          };
        }
        // Account mode has no wallet to fund — apiKeyPost already returns the
        // right remedy (top up credit at the portal), so don't overwrite it.
        if (isPaymentRejectionError(errMsg) && !(callRail ? callRail === "account" : isApiKeyMode())) {
          return {
            content: [{ type: "text", text: `Speech generation needs USDC — your wallet is out of funds. ${(await launchTopUp(callRail)).note}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // A paid request that never answered on ANY rail: the gateway settles
        // on its own clock, so this is booked (the quote where one was seen,
        // else the reserve) and said out loud — the finally below releases the
        // reservation, and a bare "failed" invites a retry that pays twice.
        const giveUp = settleGiveUp(paid, err, { budget, agentId: agent_id, estimateUsd: reservedCost, what: "Speech generation", ...(callRail ? { account: callRail === "account" } : {}) });
        if (giveUp) return { content: [{ type: "text", text: giveUp.text }], isError: true };
        return {
          content: [{ type: "text", text: formatError(`Speech generation failed: ${errMsg}`) }],
          isError: true,
        };
      } finally {
        gate?.release();
      }
    }
  );
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// Free voice discovery. Falls back to the built-in aliases when the gateway
// endpoint is unavailable, so agents can always pick a voice.
async function listVoices(): Promise<ToolResult> {
  try {
    // Free, but NOT unauthenticated on the account rail: api.blockrun.ai answers
    // 401 without a Bearer token (probed 2026-09-05), where both wallet gateways
    // serve it open. Without the header this silently degraded to the built-in
    // alias list for every API-key user — a fallback that looks like success.
    const resp = await fetchWithTimeout(
      `${getApiBase()}/v1/audio/voices`,
      { method: "GET", headers: { ...apiAuthHeaders() } },
      VOICES_TIMEOUT,
    );
    if (resp.ok) {
      const payload = await resp.json() as {
        data?: Array<{ voice_id: string; name?: string; alias?: string; category?: string; labels?: Record<string, string> }>;
      };
      const voices = payload.data || [];
      if (voices.length > 0) {
        const lines = voices.map((v) => {
          const tags = v.labels ? Object.values(v.labels).join(", ") : "";
          return `- ${v.alias ? `${v.alias} ` : ""}(${v.voice_id})${v.name ? ` — ${v.name}` : ""}${tags ? ` [${tags}]` : ""}`;
        });
        return {
          content: [{ type: "text", text: `Available voices (pass alias or voice_id as 'voice'):\n${lines.join("\n")}` }],
          structuredContent: { voices },
        };
      }
    }
  } catch {
    // fall through to built-in aliases
  }

  const lines = VOICE_ALIASES.map((v) => `- ${v.alias} — ${v.description}`);
  return {
    content: [{ type: "text", text: `Built-in voice aliases (pass as 'voice'; full catalog temporarily unavailable):\n${lines.join("\n")}\n\nAny raw ElevenLabs voice_id also works.` }],
    structuredContent: { voices: VOICE_ALIASES },
  };
}
