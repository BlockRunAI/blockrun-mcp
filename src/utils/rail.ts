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
