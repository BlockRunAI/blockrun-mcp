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

/**
 * A paid call reads its rail ONCE (activeRail) and prices, confirms, signs and
 * books against that one value. The confirm dialog, an image download and the
 * unpaid 402 probe all await between the read and the payment, and a
 * concurrent blockrun_wallet action:"chain" in that window used to make the
 * call reserve and confirm one rail's price, then sign the other rail's quote
 * (Arc's media quote is 5% above Base's) and book the first one's estimate.
 *
 * Call this right before anything is signed: null when the live rail is still
 * `callRail`, else the refusal to return — nothing has been signed, and the
 * caller's finally releases the reservation. Re-running the call prices it
 * on the rail that is now active.
 */
export function railChangedRefusal(callRail: Rail): { content: Array<{ type: "text"; text: string }>; isError: true } | null {
  const live = activeRail();
  if (live === callRail) return null;
  return {
    content: [{
      type: "text",
      text: `The active payment rail changed from ${callRail} to ${live} while this call was waiting, and its price was reserved and shown for ${callRail}. ` +
        `Nothing was signed and no charge was made — run it again to be priced and paid on ${live}.`,
    }],
    isError: true,
  };
}
