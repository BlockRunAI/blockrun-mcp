// src/utils/rail.ts
import { isApiKeyMode } from "./auth.js";
import { getChain, type PaymentChain } from "./wallet.js";

/** How this process pays right now: the account rail, or a wallet on one chain. */
export type Rail = "account" | PaymentChain;

/**
 * The rail a paid call made NOW would settle on. Read at call time — the chain
 * can be switched mid-session (blockrun_wallet action:"chain") — and shared by
 * the handlers whose estimate depends on it and by blockrun_quote, so both
 * price a call against the same rail.
 */
export function activeRail(): Rail {
  return isApiKeyMode() ? "account" : getChain();
}

/*
 * A paid media call (image, video, music, speech) reads its rail ONCE, with
 * activeRail(), and derives everything after that from the value: the
 * estimate, the confirm text, the gateway base (wallet.ts apiBaseFor), the
 * payment network (payment-terms.ts railNetwork), the signing key and the
 * booking. Nothing after the read consults the live chain, so a switch — from
 * blockrun_wallet action:"chain", or from another process rewriting the shared
 * ~/.blockrun/.chain — cannot make a call reserve one rail's price and sign
 * another's (Arc's media quote is 5% above Base's). The call simply completes
 * on the rail it was priced and confirmed on.
 */
