// src/utils/media-markup.ts
//
// The markup a gateway adds to MEDIA prices (images, per-character speech and
// sound effects, token-priced Seedance video), as a factor, per rail.
//
// 2026-11-30: blockrun.ai (Base) and sol.blockrun.ai (Solana) dropped the 5%
// media markup and the 5% chat platform fee (blockrun 87192b87, "fix(pricing):
// remove the 5% chat platform fee and the 5% media markup"; PF-10/PF-11 in
// specs/2026-11-30-remove-platform-fee.md). Arc was explicitly OUT of that
// change's scope, and the unpaid 402 sweep of 2026-12-02 confirms it: Arc
// still quotes every image, Seedance clip and ElevenLabs render at the old
// catalog x 1.05 (nano-banana-pro $0.1795 against Base's $0.171), while its
// chat rows publish no platform fee. A reserve built at 1.0 on Arc was short
// on 33 routes, so the factor follows the rail the call would settle on.
//
// The ACCOUNT rail (api.blockrun.ai) is out of scope too: enterprise prices
// media with its own ENTERPRISE_MARGIN_PERCENT (spec §2), which the change did
// not touch, and its last reconciled media charges carried 5% (a nano-banana
// image settled $0.052500 on 2026-09-05). Its routes cannot be quoted without
// a key that would be charged, so verify:prices cannot re-probe it; until one
// is reconciled again the non-music media estimators keep the markup. The
// spec notes the next enterprise sync would carry the 0 across — re-check then.
//
// MUSIC is the exception and no longer reads this: api.blockrun.ai's
// /v1/audio/models publishes each music price from the same calculator its
// settle uses, and on 2026-12-03 lists the wallet list prices with no markup
// and transaction_fee 0 (MiniMax 0.199, Lyria 0.08 / 0.04, ElevenLabs 0.0025/s).
// The $0.157500 MiniMax charge once cited here dates from when its track was
// $0.15 x 1.05; tools/music.ts reserves the published figures.
//
// No imports on purpose: the estimators that read this are pure, and several
// test suites mock utils/wallet.js with a narrow export list.

/** Base and Solana since 2026-11-30. */
export const MEDIA_MARKUP = 1.0;
/** Arc and the account rail, which still charge the pre-2026-11-30 5% media markup. */
export const LEGACY_MEDIA_MARKUP = 1.05;

/** The media markup the gateway on `rail` charges ("base", "solana", "arc", "account"; default Base). */
export function mediaMarkup(rail?: string): number {
  return rail === "arc" || rail === "account" ? LEGACY_MEDIA_MARKUP : MEDIA_MARKUP;
}
