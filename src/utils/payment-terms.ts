// src/utils/payment-terms.ts
//
// What every hand-rolled x402 signature in this server checks in the 402
// before it signs. The SDK's createPaymentPayload signs whatever network,
// asset and lifetime it is handed, and every manual-402 tool used to hand it
// the gateway's terms verbatim:
//
//   - network: `details.network || "eip155:8453"`. A 402 naming Base Sepolia
//     (84532), or Arc while the wallet is on Base, was signed as asked — an
//     authorization for a chain the user never chose. The network must be the
//     ACTIVE rail's CAIP-2, exactly.
//   - asset: never passed, so the SDK's own USDC check (it refuses a 402 whose
//     `asset` is not USDC on that network) never ran.
//   - lifetime: `Math.max(q || 0, floor)` with no ceiling. A 402 asking for a
//     year-long maxTimeoutSeconds got a year-long EIP-3009 authorization.
//
// The payee is deliberately NOT pinned: BlockRun settles to more than one
// treasury, and an allowlist here would break the first time one rotates.
// The amount is checked by assertQuoteNearEstimate and the budget, per tool.
//
// No imports on purpose: the handler suites mock @blockrun/llm and
// utils/wallet.js by named exports, and a leaf module links under all of them.

export type PaymentRail = "base" | "arc" | "solana";

export const BASE_NETWORK = "eip155:8453";
export const ARC_NETWORK = "eip155:5042";
/** Solana mainnet, in the short CAIP-2 form the SDK and the gateway use. */
export const SOLANA_NETWORK_SHORT = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/** Solana mainnet, full genesis-hash form. Same chain, also accepted. */
export const SOLANA_NETWORK_GENESIS = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** USDC's SPL mint. createSolanaPaymentPayload always transfers this mint. */
export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const RAIL_NETWORKS: Record<PaymentRail, readonly string[]> = {
  base: [BASE_NETWORK],
  arc: [ARC_NETWORK],
  solana: [SOLANA_NETWORK_SHORT, SOLANA_NETWORK_GENESIS],
};
const RAIL_LABEL: Record<PaymentRail, string> = { base: "Base", arc: "Arc", solana: "Solana" };

/** The CAIP-2 network the rail signs on — the preferred network to pick from a multi-option 402. */
export function railNetwork(rail: PaymentRail): string {
  return RAIL_NETWORKS[rail][0];
}

/**
 * Refused terms. Thrown before anything is signed, so the message ends with
 * "No charge was made." — formatError and the in-flight tracker both read that
 * as uncharged, and neither may turn it into "fund your wallet".
 */
export class PaymentTermsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentTermsError";
  }
}

/**
 * The 402's network must be exactly the active rail's CAIP-2. Returns it.
 * Anything else — another mainnet, a testnet such as Base Sepolia, a missing
 * field — is refused unsigned.
 */
export function assertRailNetwork(network: unknown, rail: PaymentRail): string {
  const allowed = RAIL_NETWORKS[rail];
  if (typeof network === "string" && allowed.includes(network)) return network;
  throw new PaymentTermsError(
    `Expected ${rail === "arc" ? "an" : "a"} ${RAIL_LABEL[rail]} payment quote (${allowed.join(" or ")}), got network: ${JSON.stringify(network ?? null)}. ` +
      `Refusing to sign an authorization for a chain other than the active ${RAIL_LABEL[rail]} wallet. No charge was made.`,
  );
}

/**
 * On Solana the SDK transfers USDC whatever the 402 says, so a 402 that names
 * a different mint would be paid in USDC at that mint's atomic amount. Absent
 * is accepted (the SDK fills in USDC); anything else is refused.
 */
export function assertSolanaUsdc(asset: unknown): void {
  if (asset === undefined || asset === null || asset === "") return;
  if (asset === SOLANA_USDC_MINT) return;
  throw new PaymentTermsError(
    `The Solana quote asks for asset ${JSON.stringify(asset)}, but this client only pays USDC (${SOLANA_USDC_MINT}). No charge was made.`,
  );
}

// ---------------------------------------------------------------------------
// Authorization lifetime
// ---------------------------------------------------------------------------
//
// An EIP-3009 authorization is valid until `now + maxTimeoutSeconds`, and a
// signed one can be settled by whoever holds it for that whole window. The
// gateways send 300 (600 on the media routes); nothing legitimate needs more
// than an hour.
//
// REFUSE, DO NOT CLAMP. A quote outside (0, 3600] is a gateway fault or a
// tampered challenge, not a value to repair. Clamping it would sign terms the
// gateway did not ask for, and the gateway compares the signed
// `accepted.maxTimeoutSeconds` against its own requirements — so a clamped
// payment can be rejected as mismatched terms after the nonce is spent and the
// tool has already reported "signed". Refusing is simpler and sends nothing.
//
// The ceiling on the SIGNED value (Math.min with MAX_AUTHORIZATION_SECONDS) is
// still applied after each tool raises the quote to its own floor (music and
// video 600, realface 120): every floor is below the ceiling, so it never
// changes a valid result, and it keeps a future floor from exceeding it.
export const MAX_AUTHORIZATION_SECONDS = 3600;

/**
 * The maxTimeoutSeconds the gateway actually sent for the option `details`
 * was picked from. The SDK's extractPaymentDetails maps a falsy value to 300,
 * which would let an explicit 0 through as "300"; this reads the raw field
 * when the option can be found, and falls back to the SDK's value otherwise.
 */
export function quotedMaxTimeoutSeconds(
  paymentRequired: unknown,
  details: { network?: unknown; recipient?: unknown; amount?: unknown; maxTimeoutSeconds?: unknown },
): unknown {
  const accepts = (paymentRequired as { accepts?: unknown } | null | undefined)?.accepts;
  if (Array.isArray(accepts)) {
    const option = accepts.find((o) => {
      const opt = o as Record<string, unknown> | null;
      return !!opt &&
        opt.network === details.network &&
        opt.payTo === details.recipient &&
        (opt.amount ?? opt.maxAmountRequired) === details.amount;
    }) as Record<string, unknown> | undefined;
    if (option && option.maxTimeoutSeconds !== undefined) return option.maxTimeoutSeconds;
  }
  // Absent is not malformed: x402 defaults it to 300s, which is also what the
  // SDK reads for it. Only a value that IS there and is wrong is refused.
  return details.maxTimeoutSeconds === undefined ? DEFAULT_AUTHORIZATION_SECONDS : details.maxTimeoutSeconds;
}

/** x402's default authorization lifetime when a 402 does not state one. */
export const DEFAULT_AUTHORIZATION_SECONDS = 300;

/**
 * Validate the quoted lifetime and return the one to sign:
 * `Math.min(Math.max(quoted, floorSeconds), MAX_AUTHORIZATION_SECONDS)`.
 * Throws PaymentTermsError for a quote that is not a positive integer number
 * of seconds or is above MAX_AUTHORIZATION_SECONDS (see the block comment).
 */
export function authorizationSeconds(quoted: unknown, floorSeconds = 0): number {
  if (typeof quoted !== "number" || !Number.isInteger(quoted) || quoted <= 0 || quoted > MAX_AUTHORIZATION_SECONDS) {
    throw new PaymentTermsError(
      `The 402 asks for a payment authorization valid for ${JSON.stringify(quoted ?? null)} seconds; this client signs only ` +
        `1-${MAX_AUTHORIZATION_SECONDS}s authorizations. Refusing to sign it. No charge was made.`,
    );
  }
  return Math.min(Math.max(quoted, floorSeconds), MAX_AUTHORIZATION_SECONDS);
}

/**
 * The EVM rails' checks in one call: network against the active rail, the
 * lifetime against the ceiling. Returns what to pass to createPaymentPayload
 * (network, maxTimeoutSeconds) — and the caller passes `asset: details.asset`
 * so the SDK's USDC check runs too.
 */
export function evmPaymentTerms(
  paymentRequired: unknown,
  details: { network?: unknown; recipient?: unknown; amount?: unknown; maxTimeoutSeconds?: unknown },
  rail: "base" | "arc",
  floorSeconds = 0,
): { network: string; maxTimeoutSeconds: number } {
  const network = assertRailNetwork(details.network, rail);
  const maxTimeoutSeconds = authorizationSeconds(quotedMaxTimeoutSeconds(paymentRequired, details), floorSeconds);
  return { network, maxTimeoutSeconds };
}
