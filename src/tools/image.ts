// src/tools/image.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { PaymentError } from "@blockrun/llm";
import { BudgetExceededError, assertQuoteNearEstimate, quoteCeilingAtomic, reReserveIfHigher, recordActualSpend, reserveBudget } from "../utils/budget.js";
import { signingCeiling } from "../utils/signing-ceiling.js";
import { withTxFee } from "../utils/tx-fee.js";
import { formatError, isExplicitlyUncharged } from "../utils/errors.js";
import { classifySdkPaymentError, isSdkPaymentInDoubt, sdkPaymentErrorText } from "../utils/sdk-errors.js";
import { launchTopUp } from "../utils/onramp.js";
import { sendPaid, settleGiveUp, trackPaidRequest } from "../utils/in-flight.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";
import { mediaMarkup } from "../utils/media-markup.js";
import { activeRail, type Rail } from "../utils/rail.js";
import { getChain, getImageClient } from "../utils/wallet.js";
import { isApiKeyMode } from "../utils/auth.js";
import { apiKeyAsyncPost, BilledJobError } from "../utils/api-key-call.js";
import { ledgerFallback } from "../utils/raw-call.js";
import { solanaPaidAsyncPost } from "../utils/solana-402.js";
import { fetchPublicUrl } from "../utils/ssrf.js";
import { readCappedBody } from "../utils/read-capped.js";
import { shouldInline, buildInlineImageBlock } from "../utils/inline-image.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// The gateway's /v1/images/image2image only accepts base64 data URIs for the
// source image(s). Callers naturally have local file paths or http(s) URLs, so
// normalize those into data URIs here instead of forcing them to pre-encode.
// Mirrors Franklin's resolveReferenceImage (src/tools/imagegen.ts): same data
// URI / http / local-path handling, with a size cap, fetch timeout, and
// content-type / extension validation.
const REFERENCE_IMAGE_MAX_BYTES = 4_000_000;
const IMAGE_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** A source image or mask, normalized for the gateway. */
export interface ResolvedImageRef {
  /** What goes in the request body. */
  dataUri: string;
  /**
   * The REAL filesystem path this data URI was read from — after
   * fs.realpath, so a symlink is reported as its target — or undefined for a
   * data: URI or an http(s) URL. Callers surface it wherever a human looks
   * before the call leaves the machine (the confirmSpend label): the model
   * names the file, and "edit ~/Pictures/IMG_1234.jpg" must not look exactly
   * like any other $0.05 edit.
   */
  localPath?: string;
}

/** Data-URI form only; see resolveImageRef for the local path as well. */
export async function toImageDataUri(ref: string): Promise<string> {
  return (await resolveImageRef(ref)).dataUri;
}

export async function resolveImageRef(ref: string): Promise<ResolvedImageRef> {
  if (ref.startsWith("data:image/")) return { dataUri: ref };

  if (/^https?:\/\//i.test(ref)) {
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 30_000);
    try {
      // fetchPublicUrl re-checks every redirect hop, after DNS resolution,
      // against the SSRF deny-list: a supplied/prompt-injected URL must not
      // reach (or 30x into) localhost, the cloud metadata endpoint, or the
      // private network. Resolved, not literal: wildcard-DNS names like
      // 127.0.0.1.nip.io are public strings that map to private addresses.
      const res = await fetchPublicUrl(ref, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`fetch failed: ${res.status} ${res.statusText}`);
      const mime = (res.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
      if (!mime.startsWith("image/")) throw new Error(`URL returned non-image content-type: ${mime || "(none)"}`);
      // Counted as it streams, not checked after a full buffer: neither a
      // chunked body nor a gzip/br bomb (fetch decodes transparently, so
      // Content-Length is the compressed size) can balloon the stdio process.
      const buffer = await readCappedBody(res, REFERENCE_IMAGE_MAX_BYTES);
      if (!buffer) throw new Error(`image too large: over the ${REFERENCE_IMAGE_MAX_BYTES / 1e6}MB cap`);
      return { dataUri: `data:${mime};base64,${buffer.toString("base64")}` };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Treat as a local file path. Deliberately NOT restricted to cwd or tmpdir —
  // "edit ~/Downloads/photo.png" from a Desktop session whose cwd is `/` is the
  // documented use. What we do owe the user is the truth about which file is
  // about to leave: resolve through realpath so the label carries the target
  // of a symlink, not whatever innocent name it was given.
  const ext = ref.split(".").pop()?.toLowerCase() ?? "";
  const mime = IMAGE_EXT_MIME[ext];
  if (!mime) throw new Error(`unsupported image extension ".${ext}"; use png/jpg/jpeg/gif/webp`);
  const localPath = await realpath(ref);
  const buffer = await readFile(localPath);
  if (buffer.byteLength > REFERENCE_IMAGE_MAX_BYTES) {
    throw new Error(`image too large: ${(buffer.byteLength / 1e6).toFixed(1)}MB > ${REFERENCE_IMAGE_MAX_BYTES / 1e6}MB cap; resize or crop first`);
  }
  return { dataUri: `data:${mime};base64,${buffer.toString("base64")}`, localPath };
}

// Base (1024x1024) prices, mirroring the gateway registry's IMAGE_MODELS
// (blockrun src/lib/models.ts). GET /v1/models publishes these WITH the 5%
// margin (per_image = base x 1.05, e.g. gpt-image-2 $0.063), so divide by 1.05
// when checking a row against it. dall-e-3 and flux-schnell were delisted
// upstream — do not re-add them.
//
// 2026-10-20: grok-imagine-image-pro cut $0.07 -> $0.05 (the gateway's own
// size row was corrected on 2026-09-08; this table never followed, so it
// over-reserved 40%). Added gpt-image-2.5-flare / -sunburst ($0.28, flat
// across `quality`, which this tool does not send) and grok-imagine-image-2.0
// ($0.04 — the gateway pins xAI's `quality: "low"`, the tier that price covers).
//
// 2026-11-05: grok-imagine-image-pro $0.05 -> $0.06. xAI retired the model behind
// it on 2026-11-02, and the gateway now requests 2.0 at `quality: "medium"`.
//
// 2026-11-23: nano-banana-pro $0.10 -> $0.17 (1K and 2K) and $0.15 -> $0.30 (4K).
// The gateway repriced it on 2026-11-16 (4K) and 2026-11-19 (1K/2K, blockrun
// fc1eef0b) after Google's $120/M image-output rate put both tiers below cost;
// GET /v1/models now lists per_image $0.1785 (= $0.17 x 1.05). This table kept
// the old prices, so every Pro render reserved $0.107001 against a $0.1795
// charge (4K: $0.1595 against $0.316) — the Base ledger books the reserve, so
// the shortfall was written to budget.spent as well.
//
// 2026-11-24: added nano-banana-2-lite ($0.05) and nano-banana-2.1 ($0.07), the
// gateway's rows from 2026-11-16 (blockrun #1080, sol port). Both are
// 1024x1024 only: the gateway 400s every other size before a payment exists,
// so one base price is their whole surface. Unpaid 402 quotes the same day:
// Base $0.0535 / $0.0745, Solana $0.0525 / $0.0735, generate and edit alike.
export const GENERATE_MODEL_COST: Record<string, number> = {
  "zai/cogview-4": 0.015,
  "xai/grok-imagine-image": 0.02,
  "xai/grok-imagine-image-2.0": 0.04,
  "xai/grok-imagine-image-pro": 0.06,
  "openai/gpt-image-1": 0.02,
  "openai/gpt-image-2": 0.06,
  "openai/gpt-image-2.5-flare": 0.28,
  "openai/gpt-image-2.5-sunburst": 0.28,
  "google/nano-banana": 0.05,
  "google/nano-banana-2": 0.09,
  "google/nano-banana-2-lite": 0.05,
  "google/nano-banana-2.1": 0.07,
  "google/nano-banana-pro": 0.17,
  "bytedance/seedream-5-pro": 0.045,
};

// Non-square / oversized renders cost more on these models (live catalog).
// Both tables are exported for test/readme-image-price.test.ts, which derives
// the README's blockrun_image price range from them.
export const LARGE_SIZE_COST: Record<string, number> = {
  "openai/gpt-image-1": 0.04,
  "openai/gpt-image-2": 0.12,
  "openai/gpt-image-2.5-flare": 0.56, // 1536x1024 / 1024x1536
  "openai/gpt-image-2.5-sunburst": 0.56,
  "google/nano-banana-pro": 0.30, // 4096x4096 tier
  "bytedance/seedream-5-pro": 0.09, // min(w,h) > 1024 tier — see LARGE_SIZE_MIN_DIM_MODELS
};

// Mirrors the gateway's EDIT_SUPPORTED_MODELS (/v1/images/image2image,
// src/lib/image-editing.ts). Of the 2.5 pair only Sunburst edits.
const EDIT_MODELS = new Set([
  "openai/gpt-image-1",
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-sunburst",
  "google/nano-banana",
  "google/nano-banana-2",
  "google/nano-banana-2-lite",
  "google/nano-banana-2.1",
  "google/nano-banana-pro",
]);

// Mirrors the gateway's MAX_IMAGES_BY_PREFIX. Multi-image edit fuses several
// source images (e.g. a subject + a layout guide, or a reference + a brand logo)
// into one render. openai/* accepts up to 4 source images, google/* up to 3.
const MAX_EDIT_IMAGES_BY_PREFIX: Record<string, number> = {
  "openai/": 4,
  "google/": 3,
};

// Mirrors the gateway's MASK_SUPPORTED_MODELS — only OpenAI image models inpaint.
const MASK_MODELS = new Set(["openai/gpt-image-1", "openai/gpt-image-2", "openai/gpt-image-2.5-sunburst"]);

const IMAGE_MODELS = [
  "zai/cogview-4",
  "google/nano-banana",
  "google/nano-banana-2",
  "google/nano-banana-2-lite",
  "google/nano-banana-2.1",
  "google/nano-banana-pro",
  "openai/gpt-image-1",
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-flare",
  "openai/gpt-image-2.5-sunburst",
  "xai/grok-imagine-image",
  "xai/grok-imagine-image-2.0",
  "xai/grok-imagine-image-pro",
  "bytedance/seedream-5-pro",
] as const;

// Where each model's large tier actually starts, in max(width,height).
//
// This was a single >1024 rule for every model, which was wrong for
// nano-banana-pro: probed live, it charges the same at BOTH 1024x1024 and
// 2048x2048 and only steps up at 4096x4096 ($0.1795 / $0.1795 / $0.316 since
// 2026-11-19). A 2048 render therefore reserved AND booked the 4096 price —
// 49% over at the time — and on the Base path the
// estimate is written to the ledger verbatim as settled spend, so the
// overstatement was permanent, not just a tight gate.
//
// gpt-image-* does step above 1024 (its larger sizes are 1536x1024 etc.), so
// its threshold is unchanged.
const LARGE_SIZE_THRESHOLD: Record<string, number> = {
  "openai/gpt-image-1": 1024,
  "openai/gpt-image-2": 1024,
  "openai/gpt-image-2.5-flare": 1024,
  "openai/gpt-image-2.5-sunburst": 1024,
  "google/nano-banana-pro": 2048, // $0.1795 through 2048; $0.316 at 4096
};

// Seedream's large tier is keyed on the SMALLER dimension, not the larger one
// (probed live across all 8 catalog sizes): 2048x1024 and 1280x720 bill the
// $0.045 base while 2048x2048 / 2304x1728 / 2848x1600 bill $0.09. A max(w,h)
// rule cannot express that — threshold 1024 would over-bill 2048x1024 at 2x,
// threshold 2048 would UNDER-reserve 2048x2048. min(w,h) > 1024 matches every
// listed size, and unlisted sizes are rejected by the gateway before any
// payment exists, so the rule only ever has to be right on the catalog sizes.
const LARGE_SIZE_MIN_DIM_MODELS = new Set(["bytedance/seedream-5-pro"]);

// The large-size tier applies only when a dimension genuinely exceeds the
// model's threshold. A plain `size !== "1024x1024"` inequality billed SMALLER
// renders (512x512) and harmless typos ("1024X1024", trailing space) at the
// large-tier price.
function isLargerThanBase(model: string, size: string): boolean {
  const m = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(size);
  if (!m) return false; // unrecognized → treat as base, don't over-charge
  const threshold = LARGE_SIZE_THRESHOLD[model] ?? 1024;
  const pick = LARGE_SIZE_MIN_DIM_MODELS.has(model) ? Math.min : Math.max;
  return pick(Number(m[1]), Number(m[2])) > threshold;
}

// The gateway charges catalog_base x 1.05 + $0.002 — the catalog figure is NOT
// the price. Verified against live payment-required headers:
//   zai/cogview-4          base $0.015 -> charged $0.017751  (raw base was 15.5% short)
//   google/nano-banana-pro base $0.100 -> charged $0.107001  (its pre-2026-11-19 price)
//
// Mirror the server's arithmetic EXACTLY, float drift included. It computes the
// whole expression in floats and then ceils to micro-USDC, and the drift is
// load-bearing — it adds a micro-dollar the "clean" version misses:
//
//   0.015 * 1.05      = 0.015750000000000002   (not 0.01575)
//         + 0.002     = 0.017750000000000002
//         * 1e6       = 17750.000000000002
//         Math.ceil   = 17751                  -> $0.017751, the charged amount
//
// Rounding at any intermediate step yields $0.017750 and the reserve lands one
// micro SHORT. So: do NOT use withTxFee() here (it rounds), and do not
// pre-round the buffer. Same shape as the gateway's
// usdToMicroUsdc(addTransactionFee(price)).
//
// This is the RESERVE. The gateway's fee has since dropped to $0.001 (the
// same 402 probe quoted cogview-4 at $0.016750 on 2026-09-13) and has
// flip-flopped before, so the gate keeps reserving the higher figure on
// purpose (utils/tx-fee.ts) and the Base ledger books ledgerFallback() of it —
// the two are different numbers by design; see the Base branch below.
//
// 1.0 SINCE 2026-11-30: the gateway dropped the 5% media markup (blockrun
// 87192b87, PF-11 in specs/2026-11-30-remove-platform-fee.md), so a render now
// charges catalog + the transaction fee — the reserve keeps the $0.002 fee
// (the deliberate $0.001 cushion on Base) and nothing else. The buffer stays a
// named factor so a reinstated markup is one number; with it at 1.0 the float
// drift note above no longer adds a micro-dollar, and the ceil still matches.
const IMAGE_QUOTE_BUFFER = 1.0;
const IMAGE_TX_FEE_USD = 0.002;

export function estimateCost(model: string, size: string, rail?: string): number {
  const catalog =
    LARGE_SIZE_COST[model] && isLargerThanBase(model, size)
      ? LARGE_SIZE_COST[model]
      : (GENERATE_MODEL_COST[model] ?? 0.06);
  if (!(catalog > 0)) return 0;
  // Arc still adds the 5% media markup (utils/media-markup.ts); there the
  // product is the pre-2026-11-30 catalog x 1.05, float drift and all.
  const markup = IMAGE_QUOTE_BUFFER * mediaMarkup(rail);
  return Math.ceil((catalog * markup + IMAGE_TX_FEE_USD) * 1e6) / 1e6;
}

/** The model blockrun_image uses when the caller names none (generate and edit alike). */
export const DEFAULT_IMAGE_MODEL = "openai/gpt-image-2";

/**
 * Everything blockrun_image does before its budget gate that needs no I/O
 * (see utils/preflight.ts): the edit-mode refusals, then the reserve. The
 * source images and mask are loaded AFTER this — from a URL or a file — and
 * a load failure is a refusal too, but not one this can see.
 */
export function imagePreflight(args: {
  action?: "generate" | "edit";
  model?: string;
  image?: string | string[];
  mask?: string;
  size: string;
}, rail?: string): Preflight<{ model: string }> {
  const selectedModel = args.model || DEFAULT_IMAGE_MODEL;
  const { image, mask } = args;
  if (args.action === "edit") {
    if (!image) return { ok: false, reason: "image parameter required for edit action (base64 or URL)" };
    if (!EDIT_MODELS.has(selectedModel)) return { ok: false, reason: `Image edits support ${[...EDIT_MODELS].join(", ")}` };
    const sourceImages = Array.isArray(image) ? image : [image];
    const maxImages = MAX_EDIT_IMAGES_BY_PREFIX[`${selectedModel.split("/")[0]}/`] ?? 1;
    if (sourceImages.length > maxImages) {
      return { ok: false, reason: `${selectedModel} accepts at most ${maxImages} source image${maxImages > 1 ? "s" : ""} per edit (got ${sourceImages.length}).` };
    }
    if (mask) {
      if (!MASK_MODELS.has(selectedModel)) {
        return { ok: false, reason: "mask (inpaint) is supported only by openai/gpt-image-1 and openai/gpt-image-2" };
      }
      if (sourceImages.length > 1) {
        return { ok: false, reason: "mask cannot be combined with multiple source images; send a single image with a mask, or multiple images without a mask" };
      }
    }
  }
  return { ok: true, usd: estimateCost(selectedModel, args.size, rail), model: selectedModel };
}

// The Solana gateway routes render synchronously (generation runs 10-180s,
// then the result is mirrored to GCS before the response returns), so the
// paid request's timeout must cover the whole render — not just a round-trip.
const SOLANA_IMAGE_TIMEOUT_MS = 300_000;

// The paid submit, which is not the render: the Solana image route answers
// 200 inline when the render fits its ~30s window and 202 + poll_url at the
// window's end, and it has settled the transfer at POST either way. The
// async helper's 30s default is sized for video's 3-20s enqueue — here it
// fires at the very moment the 202 is due, so the job id never arrives and
// a paid render is lost. 95s is the account rail's submit timeout
// (apiKeyAsyncPost), which faces the same 30s window.
export const SOLANA_IMAGE_SUBMIT_TIMEOUT_MS = 95_000;

// The account rail answers inline when the render fits its 30s window and
// otherwise 202 + poll_url (the vendored gateway route; "the account is
// charged on completion"). gpt-image-2 — this tool's default — routinely takes
// longer, and every edit does. The same total as the Solana render timeout,
// in 5s polls that the account helper clamps to what is left of it.
const ACCOUNT_IMAGE_POLL_BUDGET_MS = SOLANA_IMAGE_TIMEOUT_MS;
const ACCOUNT_IMAGE_POLL_INTERVAL_MS = 5_000;
const ACCOUNT_IMAGE_POLL_TIMEOUT_MS = 60_000;

/**
 * The image2image routes (both gateways) ship the provider's output verbatim —
 * google/nano-banana returns a multi-megabyte base64 data URI, not a hosted
 * URL. Returning that inline would flood the MCP client's context, so persist
 * it to a temp file and hand back the path. Non-data URLs pass through.
 */
export async function materializeImageUrl(imageUrl: string): Promise<string> {
  if (!imageUrl.startsWith("data:image/")) return imageUrl;
  const m = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/is.exec(imageUrl);
  if (!m) return imageUrl; // undecodable — better to return the paid result verbatim than drop it
  // The subtype is upstream output, but the capture above admits no `/` or
  // `\`, so it can only ever be the last segment of a name INSIDE tmpdir —
  // see test/image-materialize.test.ts, which pins that property.
  const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
  const file = join(tmpdir(), `blockrun-image-${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`);
  await writeFile(file, Buffer.from(m[2], "base64"));
  return file;
}

/**
 * Endpoint + body for a gateway image call on the Solana and account rails.
 *
 * No `quality` key, ever. Since gateway commit 397e5d1c (live 2026-09-11)
 * /v1/images/generations refuses ANY quality value for every model this tool
 * lists — only the two gpt-image-2.5 ids accept one — and it refuses it
 * BEFORE the 402, so the old standard|hd knob could only ever turn a paid call
 * into a 400 (unpaid probes 2026-09-13: quality "standard", "hd" and "high"
 * all 400 on Base and the account rail; the same body without it quotes). The
 * parameter is gone from the schema for the same reason.
 */
export function buildSolanaImageRequest(
  action: "generate" | "edit",
  params: { model: string; prompt: string; size: string; image?: string | string[]; mask?: string },
): { endpoint: string; body: Record<string, unknown> } {
  if (action === "edit") {
    return {
      endpoint: "/v1/images/image2image",
      body: {
        model: params.model,
        prompt: params.prompt,
        image: params.image,
        size: params.size,
        n: 1,
        ...(params.mask ? { mask: params.mask } : {}),
      },
    };
  }
  return {
    endpoint: "/v1/images/generations",
    body: {
      model: params.model,
      prompt: params.prompt,
      size: params.size,
      n: 1,
    },
  };
}

export function registerImageTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_image",
    {
      description: `Generate or edit images via BlockRun. Pays with USDC on the ACTIVE chain — Base, Solana or Arc (see blockrun_wallet) — no separate API keys needed.

Actions:
- generate (default): Create image from text prompt
- edit: Transform an existing image using img2img

Generation models (1024x1024 base price; larger sizes cost more on gpt-image-*):
- openai/gpt-image-2 ($0.06–0.12) — flagship, reasoning-driven, multilingual on-image text + character consistency (default)
- openai/gpt-image-2.5-sunburst ($0.28–0.56) — OpenAI's most capable image model, high-precision editing
- openai/gpt-image-2.5-flare ($0.28–0.56) — GPT Image 2.5 fast tier, same price as Sunburst (generate only)
- openai/gpt-image-1 ($0.02–0.04) — GPT native image generation
- google/nano-banana ($0.05) — Gemini-family image model
- google/nano-banana-2 ($0.09) — Gemini 3.1 Flash, pro-level quality at Flash speed (1024x1024 only)
- google/nano-banana-2-lite ($0.05) — Gemini 3.1 Flash Lite, lowest-cost Nano Banana 2 (1024x1024 only)
- google/nano-banana-2.1 ($0.07) — newer Flash-tier Nano Banana with thinking (1024x1024 only)
- google/nano-banana-pro ($0.17; $0.30 at 4096px) — up to 4K, strongest photorealism
- xai/grok-imagine-image ($0.02) — stylized, fast
- xai/grok-imagine-image-2.0 ($0.04) — Grok Imagine 2.0, between Grok Imagine and Pro on price
- xai/grok-imagine-image-pro ($0.06) — Grok Imagine 2.0 at medium quality, finer detail
- zai/cogview-4 ($0.015) — cheapest, photorealistic detailed scenes
- bytedance/seedream-5-pro ($0.045; $0.09 when both dimensions exceed 1024) — Seedream 5.0 Pro; cheap widescreen at 1280x720 / 2048x1024, large formats up to 2848x1600

Edit (img2img) models: openai/gpt-image-2 (default), openai/gpt-image-2.5-sunburst, openai/gpt-image-1, google/nano-banana, google/nano-banana-2, google/nano-banana-2-lite, google/nano-banana-2.1, google/nano-banana-pro
Multi-image edit: pass an array of 2–4 source images to "image" to fuse them in one render (openai/* up to 4, google/* up to 3) — e.g. a subject plus a sprite layout guide, or a reference plus a brand logo.
Source images and masks accept a base64 data URI, an http(s) URL, or a local file path (auto-encoded). Inpaint mask (openai/gpt-image-* only) via "mask"; not combinable with multiple source images.`,
      annotations: TOOL_ANNOTATIONS.generative,
      inputSchema: {
        prompt: z.string().describe("Image description or edit instructions"),
        action: z.enum(["generate", "edit"]).optional().default("generate").describe("generate: create from text; edit: transform existing image"),
        model: z.enum(IMAGE_MODELS).optional().describe("Model to use (default: openai/gpt-image-2 for both generate and edit). gpt-image-2 renders on-image text best; nano-banana-pro for 4K photorealism; cogview-4 / grok-imagine-image for cheap drafts."),
        image: z
          .union([z.string(), z.array(z.string()).min(1).max(4)])
          .optional()
          .describe("Source image(s) for edit action: a base64 data URI, an http(s) URL, or a local file path (auto-encoded to a data URI) — or an array of 2–4 to fuse into one render (e.g. subject + layout guide, or reference + brand logo). openai/* accepts up to 4, google/* up to 3; a mask cannot be combined with multiple images."),
        mask: z.string().optional().describe("Inpaint mask for edit action (openai/gpt-image-* only): a base64 data URI, http(s) URL, or local file path. Transparent areas of the mask are regenerated. Cannot be combined with multiple source images."),
        size: z.string().optional().default("1024x1024").describe("Image size. Common values: 1024x1024 (all models), 1536x1024 / 1024x1536 (gpt-image-*), 2048x2048 / 4096x4096 (nano-banana-pro), 1280x720 / 2048x1024 / 2048x2048 / 2848x1600 (seedream-5-pro)"),
        // There is deliberately NO `quality` parameter. The gateway refuses
        // every quality value for every model listed here, before the 402
        // (see buildSolanaImageRequest), so the old standard|hd knob — and its
        // zod default of "standard", which the Base SDK path forwarded
        // verbatim — 400'd every Base generate. A caller that still sends one
        // has it stripped by the schema and nothing here reads it.
        inline: z.boolean().optional().describe("Return a small inline image preview (thumbnail) the client can render in-conversation, in addition to the full-resolution URL. Defaults to the BLOCKRUN_INLINE_IMAGES env setting (off unless set). Rich clients (e.g. the VS Code extension) render it; plain terminals ignore it. Off keeps responses lightweight."),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ prompt, action, model, image, mask, size, inline, agent_id }) => {
      // Hoisted for the outer catch: a timeout after the payment was sent has
      // to be booked, and the catch needs the reserve when no quote was seen.
      let estimatedCostForCatch = 0;
      // The call's rail, read once in the try (see there); hoisted so the
      // catch books on the rail the call paid on.
      let callRail: Rail | undefined;
      // Armed only while a request carrying the payment is outstanding, on
      // every rail — settled by a response, per call. 0.50.0's boolean was
      // cleared in a `.finally` the catch never observed on the account rail,
      // never set on Base, and set BEFORE the unpaid quote probe on Solana, so
      // a 15s probe timeout booked a whole render (audit round 3).
      const paid = trackPaidRequest();
      // The amount booked once settlement was OBSERVED, on any rail. Read by
      // the catch: a failure after this point — no URL in the body, a temp
      // file that would not write — is a real charge with an unusable result,
      // and the message has to say the charge stands rather than "failed"
      // with alt-model advice that runs a second paid render (round 4b: the
      // D13 step video, music and speech got; image had not).
      let bookedUsd: number | null = null;
      const book = (paidUsd: number | null, fallback: number) => {
        recordActualSpend(budget, paidUsd, fallback, agent_id);
        bookedUsd = paidUsd ?? fallback;
      };
      const chargeStands = (why: string) => {
        const booked = bookedUsd as number | null;
        const where = (callRail ? callRail === "account" : isApiKeyMode()) ? "https://user.blockrun.ai/dashboard/activity" : `blockrun_wallet action:"report"`;
        return {
          content: [{ type: "text" as const, text: `Image generation settled and the charge stands — $${(booked ?? 0).toFixed(4)} is booked against your budget — but the result could not be used: ${why}\nCheck ${where} before doing anything else; re-running blockrun_image would charge a second render.` }],
          isError: true as const,
        };
      };
      try {
        // The rail, read ONCE: the estimate, the confirm dialog, the payment
        // (gateway, network, client) and the booking all use this value. The
        // source images load and the dialog waits between here and the
        // payment, and a concurrent chain switch in that window used to make
        // the call reserve and confirm one rail's price and sign another's
        // (Arc's media quote is 5% above Base's).
        callRail = activeRail();
        // The edit-mode refusals and the reserve, shared with blockrun_quote.
        const pre = imagePreflight({ action, model, image, mask, size }, callRail);
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        const selectedModel = pre.model;

        // Edit-mode inputs, normalized to data URIs in the branch below and
        // consumed at the shared charge site after the spend confirmation.
        let normalizedImage: string | string[] | undefined;
        let normalizedMask: string | undefined;
        // Real paths of every local file read for this edit (sources, then the
        // mask), for the confirm label — see resolveImageRef.
        const localFiles: string[] = [];

        // Edit inputs were validated by the preflight; load them now.
        if (action === "edit") {
          const sourceImages = Array.isArray(image) ? image! : [image!];
          try {
            const resolved = await Promise.all(sourceImages.map(resolveImageRef));
            const dataUris = resolved.map((r) => r.dataUri);
            normalizedImage = dataUris.length === 1 ? dataUris[0] : dataUris;
            for (const r of resolved) if (r.localPath) localFiles.push(r.localPath);
            if (mask) {
              const m = await resolveImageRef(mask);
              normalizedMask = m.dataUri;
              if (m.localPath) localFiles.push(m.localPath);
            }
          } catch (e) {
            return {
              content: [{ type: "text", text: formatError(`Could not load source image: ${e instanceof Error ? e.message : String(e)}`) }],
              isError: true,
            };
          }
        }

        // Shared charge site: reserve the estimate, confirm the spend, call, and
        // record the real cost — releasing the reservation in finally on every
        // path (including a decline, which charges nothing).
        const estimatedCost = pre.usd;
        estimatedCostForCatch = estimatedCost;
        let gate = reserveBudget(budget, agent_id, estimatedCost);
        if (!gate.allowed) {
          return {
            content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }],
            isError: true,
          };
        }
        try {
          // Confirm the spend before charging (elicitation; user can approve
          // once, approve all for the session, or decline to abort). No-ops on
          // clients without elicitation or when disabled via env.
          // The label names every local file that is about to leave the
          // machine in the request body — the dialog is the one moment a human
          // sees the call before the bytes go, and a prompt-injected
          // "edit ~/Pictures/IMG_1234.jpg" must not read like any other edit.
          const confirm = await confirmSpend(server, {
            usd: estimatedCost,
            label: `${action === "edit" ? "image edit" : "image"} · ${selectedModel}${localFiles.length ? ` · reads ${localFiles.join(", ")}` : ""}`,
          });
          if (!confirm.ok) {
            return { content: [{ type: "text", text: confirm.reason || "Charge cancelled." }] };
          }

          let imageUrl: string | undefined;
          // Actual USDC charged, surfaced in the result footer so the user always
          // sees the price without relying on the plugin's announce-cost skill.
          // Base has no billed-amount in the SDK response, so the observed
          // charge (ledgerFallback of the reserve — see the Base branch) is the
          // best available figure; Solana returns the real 402-quoted amount
          // and the account rail its settled cost header.
          let billedUsd = estimatedCost;
          // Whether `billedUsd` is still our own guess rather than a figure the
          // rail settled. The Base SDK rail's observed charge is reconstructed
          // from a live-verified rate table, not read off a response, and has
          // always been labelled exact; the account rail flips this when its
          // cost header is present, Solana when its 402 amount parses.
          let costIsEstimate = callRail === "account";
          // isApiKeyMode() first: on the account rail getChain() can still say
          // "solana" (it is the default for a machine with no wallet), and this
          // branch would then look for a Solana key that a key-only user has
          // never had. getImageClient() below is already API-key aware.
          if (callRail === "account") {
            // ---- Account rail: one POST, exact cost from the response. ----
            //
            // This used to go through getImageClient(), which parses the body
            // and drops the Response — so `x-blockrun-cost-usd` was unreadable
            // and the tool reported its own estimate. That estimate is high by
            // construction: estimateCost adds the $0.001 transaction fee the
            // account rail does not charge. Verified against the gateway on
            // 2026-09-05 — a nano-banana image settles at $0.052500 and returns
            // both the header and `price.amount`, against a $0.0535 estimate.
            //
            // apiKeyAsyncPost, not apiKeyPost: the gateway answers 202 +
            // poll_url for any render past its 30s inline window, and the
            // single-POST helper handed that envelope back as if it were the
            // image — "No image URL in response", job id and poll_url dropped,
            // the render orphaned, and the agent's retry submitting another
            // (audit round 3; a regression of #140, which replaced the SDK's
            // polling ImageClient on this rail). The async helper handles the
            // inline 200 and the 202 alike, and its BilledJobError carries
            // the job id for the catch below.
            const { endpoint, body } = buildSolanaImageRequest(action, {
              model: selectedModel,
              prompt,
              size,
              image: normalizedImage,
              mask: normalizedMask,
            });
            //
            // Not wrapped in sendPaid, like video and music: this rail bills
            // at SUBMIT and the helper classifies every post-submit exit
            // itself — BilledJobError for a billed or unknown outcome,
            // JobFailedError for a not_charged one. Arming the tracker around
            // it made a not_charged failure whose upstream text said
            // "timeout" read as "MAY have settled" (audit round 4).
            const r = await apiKeyAsyncPost(endpoint, body, {
              pollBudgetMs: ACCOUNT_IMAGE_POLL_BUDGET_MS,
              pollIntervalMs: ACCOUNT_IMAGE_POLL_INTERVAL_MS,
              pollTimeoutMs: ACCOUNT_IMAGE_POLL_TIMEOUT_MS,
            });
            // paidUsd null is "the rail settled nothing at response time", NOT
            // "free" — fall back to the estimate and say so, never book $0.
            billedUsd = r.paidUsd ?? estimatedCost;
            costIsEstimate = r.paidUsd === null;
            book(r.paidUsd, estimatedCost);
            imageUrl = (r.data as { data?: Array<{ url?: string }> }).data?.[0]?.url;
          } else if (callRail === "solana") {
            // Solana: manual x402 against the sol.blockrun.ai gateway (the SDK's
            // ImageClient signs Base/EVM payments only). Record the ACTUAL cost
            // from the 402 quote — the Solana gateway prices carry a markup over
            // the Base table above.
            const { endpoint, body } = buildSolanaImageRequest(action, {
              model: selectedModel,
              prompt,
              size,
              image: normalizedImage,
              mask: normalizedMask,
            });
            // solanaPaidAsyncPost, not solanaPaidPost: past its 30s inline
            // window the Solana gateway answers 202 + poll_url, and the
            // single-POST helper handed that envelope back as if it were the
            // image — "No image URL in response" while the charge stood,
            // because Solana settles at SUBMIT and cannot settle later (a
            // signed transaction expires with its blockhash). So the user paid
            // and lost the render. Observed live on 2026-09-29:
            // nano-banana-pro at 4096x4096 booked $0.1575 and returned nothing.
            //
            // This is the same defect #140 fixed on the account rail; the
            // Solana wallet rail was never moved across. The async helper
            // handles the inline 200 and the 202 alike, and polls with the
            // wallet's ownership proof (utils/poll-ownership.ts), which signs
            // no payment. If the gateway refuses the proof, the helper polls
            // with fresh payment signatures — verified by the gateway and never
            // charged, since the image settled at submit — at most
            // SOLANA_ASYNC_MAX_DELIVERY_SIGNATURES per job, spaced across the
            // budget, retrying the proof in between.
            let solQuotedUsd: number | null = null;
            const { data, paidUsd } = await solanaPaidAsyncPost(endpoint, body, {
              // The signer's own ceiling, under the quote check below.
              maxAmount: quoteCeilingAtomic(estimatedCost),
              pollBudgetMs: SOLANA_IMAGE_TIMEOUT_MS,
              submitTimeoutMs: SOLANA_IMAGE_SUBMIT_TIMEOUT_MS,
              what: action === "edit" ? "Image edit" : "Image generation",
              tool: "blockrun_image",
              onPaidRequest: () => paid.arm(solQuotedUsd),
              onPaidResponse: () => paid.settle(),
              // The Solana gateway prices carry a markup over the Base estimate
              // table, so the real quote can exceed what we reserved. Re-reserve
              // the true amount against the cap BEFORE the transfer is signed
              // (mirrors blockrun_video); throwing here aborts before any payment.
              onQuote: (quotedUsd, quoteDetails) => {
                // WHAT was quoted before how much — a substituted or repriced
                // model is refused unsigned (see assertQuoteNearEstimate).
                assertQuoteNearEstimate(quotedUsd, estimatedCost, {
                  what: `${selectedModel} image`,
                  quotedFor: quoteDetails?.resource?.description,
                  hint: `Retry on Base (blockrun_wallet action:"chain" chain:"base") or pick another model.`,
                });
                gate = reReserveIfHigher(budget, gate, agent_id, estimatedCost, quotedUsd);
                if (!gate.allowed) {
                  // Says so, like the other four manual-402 tools: nothing
                  // has been signed at this point.
                  throw new BudgetExceededError(`${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget. No charge was made.`);
                }
                solQuotedUsd = quotedUsd;
              },
            });
            book(paidUsd, estimatedCost);
            billedUsd = paidUsd ?? estimatedCost;
            costIsEstimate = paidUsd === null;
            imageUrl = (data as { data?: Array<{ url?: string }> }).data?.[0]?.url;
          } else {
            // ---- Base rail: the SDK's ImageClient owns the 402. ----
            //
            // No quote is visible here, so the ledger gets what the gateway is
            // observed to charge rather than the reserve: the reserve carries
            // the $0.002 tx fee (rounded against us on purpose — see
            // estimateCost) where a live 402 probe of the Base route on
            // 2026-09-13 quoted cogview-4 at $0.016750, i.e. base x 1.05 +
            // $0.001. Booking the reserve verbatim tripped caps early on
            // every Base image (audit round 3); ledgerFallback is the same
            // reconstruction the path tools use.
            const observedUsd = ledgerFallback(estimatedCost, callRail);
            // The SDK signs and sends the payment inside this call, so the
            // whole call is the paid window. Its unpaid 402 probe is inside
            // it too — the SDK offers no seam between the two — so a probe
            // timeout here is booked as well; that is the conservative
            // direction, and the gateway answers the probe in well under a
            // second, so it is a far narrower window than the render.
            // A fresh client carrying this call's signing ceiling
            // (signingCeiling(gate), utils/signing-ceiling.ts): the SDK reads the 402
            // and signs it, so without one a quote far above estimateCost was
            // paid and booked at observedUsd. Now it is refused unsigned
            // (SpendLimitError), like the Solana branch's assertQuoteNearEstimate.
            const imageClient = getImageClient(signingCeiling(gate), callRail);
            const response = await sendPaid(paid, () => action === "edit"
              ? imageClient.edit(prompt, normalizedImage!, {
                  model: selectedModel,
                  size,
                  ...(normalizedMask ? { mask: normalizedMask } : {}),
                })
              // No quality option: the SDK forwards any truthy value and the
              // gateway 400s all of them for these models (see the schema).
              : imageClient.generate(prompt, { model: selectedModel, size }), observedUsd);
            book(null, observedUsd);
            billedUsd = observedUsd;
            imageUrl = response.data?.[0]?.url;
          }

          if (!imageUrl) {
            // A settled 2xx with no URL in it: the charge stands.
            return chargeStands("No image URL in response");
          }

          const delivered = await materializeImageUrl(imageUrl);
          const savedLocally = delivered !== imageUrl;
          // On Solana billedUsd is what was actually signed and settled (from
          // the 402 quote); on Base it is the observed charge the ledger books;
          // on the account rail it is the settled cost header when the gateway
          // sent one, else this server's own estimate — and that is estimated
          // HIGH, since estimateCost adds a transaction fee that account
          // billing does not charge. Printing that unlabelled invites someone
          // to reconcile an invoice against a number we invented.
          // Label what the number IS, not which rail produced it. Calling a
          // settled amount "estimated" is as misleading as the reverse, and it
          // invites someone to discount a figure that reconciles exactly.
          const costLine = costIsEstimate
            ? `Cost: ~$${billedUsd.toFixed(4)} (estimated${callRail === "account" ? " — billed to your BlockRun account at exact usage; see https://user.blockrun.ai/dashboard/activity" : ""})`
            : `Cost: $${billedUsd.toFixed(4)}`;
          const textBlock = {
            type: "text" as const,
            text: `Image: ${delivered}${savedLocally ? " (saved locally — the gateway returned inline image data)" : ""}\nPrompt: ${prompt}\nModel: ${selectedModel}\n${costLine}`,
          };
          // Optional inline preview (thumbnail) for rich clients. Best-effort:
          // on failure or if disabled, fall back to the URL-only text block.
          const previewBlock = shouldInline(inline) ? await buildInlineImageBlock(imageUrl) : null;

          return {
            content: previewBlock ? [previewBlock, textBlock] : [textBlock],
            structuredContent: { url: delivered, prompt, model: selectedModel, cost_usd: billedUsd, cost_is_estimate: costIsEstimate, inlined: Boolean(previewBlock) },
          };
        } finally {
          gate.release();
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (err instanceof BudgetExceededError) {
          return { content: [{ type: "text", text: errMsg }], isError: true };
        }
        // 1. Settlement was observed and booked, then the result could not be
        //    used (a temp file that would not write, a body that would not
        //    materialise). The charge stands; do not run the tool again.
        if ((bookedUsd as number | null) !== null) return chargeStands(errMsg);
        // The account rail's async path: the gateway accepted the job (or may
        // have — a submit that never answered), and it is charged when the
        // render completes whether or not this client is still polling. Book
        // it and name the job; the one thing not to do is submit again.
        // Checked before the in-flight tracker, whose sentence would say
        // "signature" for a rail that has none.
        if (err instanceof BilledJobError) {
          recordActualSpend(budget, err.paidUsd, estimatedCostForCatch, agent_id);
          // Both rails throw this since the Solana image path moved onto the
          // async helper (0.52.2): the account rail, and a Solana route that
          // settled at submit. A USDC transfer already on-chain is not "billed
          // to the account", and the account dashboard has no record of it.
          const account = (callRail ? callRail === "account" : isApiKeyMode());
          const what = err.billing === "billed"
            ? account
              ? `Image generation did not return an image, but the gateway accepted the render${err.jobId ? ` (job ${err.jobId})` : ""} and the account is charged when it completes.`
              : `Image generation did not return an image, but the Solana wallet was charged when the gateway accepted the render${err.jobId ? ` (job ${err.jobId})` : ""}.`
            : `Image generation got no answer to its submit, so the render MAY have been accepted and billed to ${account ? "the BlockRun account" : "the Solana wallet"}.`;
          const where = account ? "https://user.blockrun.ai/dashboard/activity" : `blockrun_wallet action:"report" or the wallet's recent transactions`;
          return {
            content: [{ type: "text", text: `${what} $${(err.paidUsd ?? estimatedCostForCatch).toFixed(4)} has been booked against your budget; check ${where} before doing anything else — a new blockrun_image call starts and bills a second render.\nError: ${errMsg}` }],
            isError: true,
          };
        }
        // @blockrun/llm's typed payment errors (Base's ImageClient), read by
        // TYPE and ahead of both branches below: SpendLimitError,
        // PaymentReplayError and RedirectRefusedError all subclass
        // PaymentError, which the last branch reads as "out of funds" and
        // answers by opening a card top-up — for a quote this call's ceiling
        // refused unsigned, or for a payment that may already have settled.
        // And the in-flight tracker reads the replay's 402 / the redirect's
        // 3xx as an answer, so it would not book the in-doubt ones either.
        const sdk = classifySdkPaymentError(err);
        if (sdk && (sdk.kind !== "rejected" || sdk.inDoubt)) {
          const text = sdkPaymentErrorText(err) ?? formatError(errMsg);
          if (!isSdkPaymentInDoubt(err)) return { content: [{ type: "text", text }], isError: true };
          // Booked at what the Base success path books (ledgerFallback of the
          // reserve), as a precaution: over-counting is recoverable,
          // under-counting a real charge invites a second render.
          const precautionUsd = ledgerFallback(estimatedCostForCatch, callRail);
          recordActualSpend(budget, null, precautionUsd, agent_id);
          return {
            content: [{ type: "text", text: `${text} $${precautionUsd.toFixed(4)} has been booked against your budget as a precaution.` }],
            isError: true,
          };
        }
        // A paid request that never answered on the wallet rails (or an SDK
        // call that dropped mid-payment on Base): the gateway settles on its
        // own clock, so this is booked and said out loud.
        const giveUp = settleGiveUp(paid, err, { budget, agentId: agent_id, estimateUsd: estimatedCostForCatch, what: "Image generation", ...(callRail ? { account: callRail === "account" } : {}) });
        if (giveUp) return { content: [{ type: "text", text: giveUp.text }], isError: true };
        // A refusal the SDK made BEFORE signing (4.6's authorization-lifetime
        // cap: "Refusing to sign: … Nothing was signed or sent.") is a
        // PaymentError too, and the wallet was never asked: no top-up for it.
        if (err instanceof PaymentError && !isExplicitlyUncharged(errMsg)) {
          return {
            content: [{ type: "text", text: `Image generation needs USDC — your wallet is out of funds. ${(await launchTopUp(callRail)).note}\nError: ${errMsg}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: formatError(`Image generation failed: ${errMsg}`, { altModels: "google/nano-banana, zai/cogview-4" }) }],
          isError: true,
        };
      }
    }
  );
}
