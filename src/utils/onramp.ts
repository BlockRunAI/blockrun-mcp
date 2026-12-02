// src/utils/onramp.ts
//
// Card top-up via Coinbase Onramp — the MCP equivalent of Franklin's in-panel
// "Buy USDC with card", but without a local dashboard server.
//
// The gateway's POST /v1/onramp/token is FREE ($0): the x402 signature is used
// purely as wallet authentication (verified locally, funding address bound to
// the recovered signer, nothing settles). So a user with an EMPTY wallet can
// still mint a link — no chicken-and-egg charge. The gateway holds the Coinbase
// CDP key server-side and returns a one-time https://pay.coinbase.com/... URL;
// the purchased USDC settles straight into the user's self-custody Base wallet.
//
// Coinbase Onramp is Base-only (no SPL USDC), so this requires the active chain
// to be Base; on Solana we fall back to the address/QR/bridge flow in
// blockrun_wallet action:"setup".

import { fetchWithTimeout } from "./http.js";
import { openUrl } from "./qr.js";
import { existingWalletAddress, getChain, getOrCreateWalletKey, getWalletInfo } from "./wallet.js";
import { isApiKeyMode, PORTAL_CREDITS_URL } from "./auth.js";
import { privateKeyToAccount } from "viem/accounts";
import { BASE_NETWORK, evmPaymentTerms } from "./payment-terms.js";
import {
  createPaymentPayload,
  parsePaymentRequired,
  extractPaymentDetails,
} from "@blockrun/llm";

const ONRAMP_ENDPOINT = "https://blockrun.ai/api/v1/onramp/token";

/**
 * Mint a one-time Coinbase Onramp URL for the given Base address (which MUST be
 * the active wallet — the gateway binds the link to the signing wallet). Runs
 * the standard two-step x402 flow at a $0 price — and REFUSES to sign if the
 * 402 quotes anything but a literal zero. Throws on any gateway error or if
 * the returned URL isn't a Coinbase Onramp link.
 */
export async function mintOnrampUrl(address: string): Promise<string> {
  const privateKey = getOrCreateWalletKey();
  const account = privateKeyToAccount(privateKey);
  const body = { address, network: "base", asset: "USDC" };

  // Step 1: unauthenticated POST → 402 challenge carrying the x402 requirements.
  const resp402 = await fetchWithTimeout(ONRAMP_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, 15_000);
  if (resp402.status !== 402) {
    const d = await resp402.json().catch(() => ({})) as Record<string, unknown>;
    throw new Error(`expected a 402 challenge, got ${resp402.status}: ${JSON.stringify(d)}`);
  }

  const prHeader = resp402.headers.get("payment-required") || resp402.headers.get("PAYMENT-REQUIRED");
  if (!prHeader) throw new Error("no PAYMENT-REQUIRED header in 402 response");
  const paymentRequired = parsePaymentRequired(prHeader);
  const details = extractPaymentDetails(paymentRequired, BASE_NETWORK);
  // Coinbase Onramp is Base-only and this endpoint is the Base gateway's: the
  // authorization is signed for eip155:8453 or not at all, and never for more
  // than the 1h ceiling (utils/payment-terms.ts). Free or not, a signature for
  // another chain is a signature this wallet never meant to give.
  const terms = evmPaymentTerms(paymentRequired, details, "base");

  // The $0 is a contract, and this is where it is enforced. Every media tool's
  // out-of-funds catch lands here — including on wallets that DO hold USDC (a
  // replayed nonce after an upstream 5xx reads as "rejected" too, see
  // basePaymentReplayHedge) — and until audit round 3 the amount was signed
  // as quoted, with the "free" living only in the comment above and the test
  // fixture. A gateway regression or a hijacked route that quoted a real
  // amount would have been signed against a funded wallet by the very path
  // that runs when something has already gone wrong. Refuse anything that is
  // not a literal zero: an absent or malformed amount is not "free", it is
  // unknown (and `Number("")` is 0, so a numeric compare would wave an empty
  // field through — the same trap api-key-call's parseCostHeader documents).
  const amountStr = typeof details.amount === "string" ? details.amount.trim() : "";
  if (!/^0+$/.test(amountStr)) {
    throw new Error(
      `the onramp quote was not free (the gateway asked for ${JSON.stringify(details.amount)} atomic USDC; ` +
        `the link must cost $0) — refusing to sign it. Nothing was signed and no charge was made.`,
    );
  }

  // Sign the (free, $0) authorization — the gateway recovers the signer to prove
  // wallet ownership; nothing settles on-chain.
  const payload = await createPaymentPayload(
    privateKey,
    account.address,
    details.recipient,
    details.amount,
    terms.network,
    {
      resourceUrl: details.resource?.url || ONRAMP_ENDPOINT,
      resourceDescription: details.resource?.description || "Mint a Coinbase Onramp link to fund this wallet",
      maxTimeoutSeconds: terms.maxTimeoutSeconds,
      asset: details.asset,
      extra: details.extra,
      // The signer refuses anything above $0 too, independently of the check above.
      maxAmount: 0n,
    }
  );

  // Step 2: re-POST with the signature → { url }.
  const resp = await fetchWithTimeout(ONRAMP_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": payload },
    body: JSON.stringify(body),
  }, 20_000);
  const data = await resp.json().catch(() => ({})) as { url?: string; error?: string; message?: string };
  if (!resp.ok) throw new Error(data.message || data.error || `onramp request failed: ${resp.status}`);
  if (!data.url || !data.url.startsWith("https://pay.coinbase.com/")) {
    throw new Error("gateway returned no Coinbase Onramp URL");
  }
  return data.url;
}

export interface TopUpResult {
  opened: boolean;
  url?: string;
  note: string;
}

/**
 * Full funding UX. On Base: mint a Coinbase card-onramp link and open it in the
 * browser (best-effort). On Solana (Coinbase can't onramp SPL USDC): return
 * address/QR guidance. NEVER throws — a mint/open failure degrades to a
 * manual-funding note so it's safe to call from a tool's error path.
 */
/**
 * `rail`: the rail the failed payment went out on, when the caller pinned it
 * (a background media job can outlive a chain switch, utils/jobs.ts). The
 * funding steps, and whether a Base onramp opens at all, follow THAT rail.
 * Omitted: the live auth mode and chain, as before.
 */
export async function launchTopUp(rail?: "base" | "arc" | "solana" | "account"): Promise<TopUpResult> {
  // Account billing tops up with credit, not with USDC into an address. This is
  // reached from every paid tool's out-of-funds error path, so getting it wrong
  // would answer "your BlockRun account is out of credit" with a card-onramp
  // link for a wallet that does not exist — and provisioning one to mint the
  // link against would be worse still.
  if (rail ? rail === "account" : isApiKeyMode()) {
    return {
      opened: false,
      note: `Your BlockRun account is out of credit. Top up at ${PORTAL_CREDITS_URL} (the key itself stays the same).`,
    };
  }

  const chain = rail && rail !== "account" ? rail : getChain();
  // The address belongs to the SAME rail as the funding steps. With a pinned
  // rail (a paid call's error path) it is resolved for that rail explicitly —
  // the EVM wallet for Base/Arc, the Solana wallet for Solana — and never
  // minted: getWalletInfo() follows the LIVE chain, so after a Base-paid call
  // was refused and the chain had switched to Solana it fetched (or created)
  // the Solana wallet and handed its address to a Base onramp. Without a rail
  // (blockrun_wallet action:"deposit") the live wallet is the one meant.
  let address: string | null;
  if (rail) {
    try {
      address = await existingWalletAddress(chain);
    } catch (err) {
      return {
        opened: false,
        note: `Could not read your ${chain} wallet (${err instanceof Error ? err.message : String(err)}). ` +
          `It most likely still exists — unlock the keychain and run blockrun_wallet action:"setup" for its address; do not create a new one.`,
      };
    }
  } else {
    address = (await getWalletInfo()).address;
  }
  if (address === null) {
    return { opened: false, note: `No ${rail ? `${chain} ` : ""}wallet on this machine. Run blockrun_wallet action:"setup" to provision one.` };
  }

  if (chain === "arc") {
    return {
      opened: false,
      note: `Card top-up is Base-only. To fund on Arc, run blockrun_wallet action:"setup" for your address + QR and send USDC on Arc, or switch with action:"chain" chain:"base".`,
    };
  }
  if (chain !== "base") {
    return {
      opened: false,
      note: `Card top-up is Base-only. To fund on Solana, run blockrun_wallet action:"setup" for your address + QR (send USDC SPL), or switch with action:"chain" chain:"base".`,
    };
  }

  try {
    const url = await mintOnrampUrl(address);
    const opened = await openUrl(url);
    return {
      opened,
      url,
      note: `${opened ? "Opened a Coinbase card top-up page in your browser" : "Coinbase card top-up link"}: ${url}\n` +
        `Buy USDC with a card — it settles into your Base wallet ${address}. Single-use link, expires in a few minutes.`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      opened: false,
      note: `Couldn't create a card top-up link (${msg}). Fund manually: send USDC on Base to ${address}, or run blockrun_wallet action:"setup".`,
    };
  }
}
