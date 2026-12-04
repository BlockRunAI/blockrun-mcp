// src/tools/quote.ts
//
// blockrun_quote — "what would this call cost, and can I afford it?", answered
// without spending anything.
//
// PARITY IS THE WHOLE POINT. A quote that drifts from what the call actually
// reserves is worse than no quote, so nothing here prices anything itself:
//
//   - `args` are parsed with the target tool's OWN registered input shape
//     (utils/tool-schemas.ts), by the MCP SDK's own parser, so defaults and
//     refusals are the ones a real tools/call would get;
//   - the estimate comes from the same exported preflight / estimator the
//     tool's handler calls at its budget gate (utils/preflight.ts) — the
//     number the BLOCKRUN_CONFIRM_SPEND dialog would show;
//   - the budget answer is checkBudget (read-only) plus budgetHeadroom, never
//     reserveBudget; the ledger is not touched.
//
// It never signs, never calls confirmSpend, and never sends a request to a
// paid gateway route. Its one network read is the wallet's USDC balance —
// the same helper blockrun_wallet uses, bounded by a short timeout, and never
// allowed to hold the quote up. test/quote-parity.test.ts drives every paid
// tool's real handler and holds each quote to the reserve it actually takes.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { objectFromShape, safeParseAsync } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import type { BudgetState } from "../types.js";
import { budgetHeadroom, checkBudget, quoteToleranceCeiling } from "../utils/budget.js";
import { coerceBody } from "../utils/body.js";
import { activeRail, type Rail } from "../utils/rail.js";
import { baseOnlyMessage, existingWalletAddress, getChainBalance, type PaymentChain } from "../utils/wallet.js";
import { PORTAL_CREDITS_URL, requireWalletMode } from "../utils/auth.js";
import { registeredInputShape } from "../utils/tool-schemas.js";
import type { Preflight } from "../utils/preflight.js";
import { ALL_TOOLS, type ToolName } from "../profiles.js";
import { chatReserveUsd } from "./chat.js";
import { CHAT_PLATFORM_FEE_PERCENT } from "../utils/constants.js";
import { isAnthropicModel } from "./chat-anthropic.js";
import { imagePreflight } from "./image.js";
import { isPerSecondMusicModel, musicBilledSeconds, musicPreflight } from "./music.js";
import { speechPreflight } from "./speech.js";
import { videoPreflight } from "./video.js";
import { realfacePreflight } from "./realface.js";
import { searchPreflight } from "./search.js";
import { exaPreflight } from "./exa.js";
import { marketsPreflight } from "./markets.js";
import { pricePreflight } from "./price.js";
import { defiPreflight } from "./defi.js";
import { rpcPreflight } from "./rpc.js";
import { phonePreflight } from "./phone.js";
import { modalPreflight } from "./modal.js";
import { FUND_FEE_USD, fundPreflight } from "../utils/polymarket/fund.js";

/** How long the balance read may take before the quote answers without it. */
export const QUOTE_BALANCE_TIMEOUT_MS = 3_000;

/** What one tool would do with these args, before any money moves. */
export type ToolQuote =
  | { kind: "free"; why: string }
  | { kind: "refused"; reason: string }
  | {
      kind: "priced";
      usd: number;
      /** How and when this call is billed, read off its handler. */
      billing: string;
      notes?: string[];
      /** Set when the charge is paid from this wallet whatever rail is active (the Polymarket fund fee). */
      paidFromBaseWallet?: boolean;
    };

// Every args object below has already been parsed by the tool's own schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = Record<string, any>;
type Quoter = (args: Args, rail: Rail) => ToolQuote;

const ACCOUNT_BILLING = "On the account rail it is billed to your BlockRun credit at exact usage.";

function fromPreflight(pre: Preflight, billing: string, notes?: string[]): ToolQuote {
  if (!pre.ok) return { kind: "refused", reason: pre.reason };
  if (!(pre.usd > 0)) return { kind: "free", why: "This call reserves $0: the route is free." };
  return { kind: "priced", usd: pre.usd, billing, ...(notes?.length ? { notes } : {}) };
}

const SDK_SETTLES = "The wallet rails pay the gateway's 402 quote, which this server refuses unsigned above max_usd; the reserve is built as an upper bound, so the charge usually lands at or under it.";

const QUOTERS: Record<Exclude<ToolName, "quote">, Quoter> = {
  wallet: () => ({ kind: "free", why: "Wallet status, funding and budget controls are local or free reads: no BlockRun charge." }),
  models: () => ({ kind: "free", why: "The model catalogue is a free read: no BlockRun charge." }),
  dex: () => ({ kind: "free", why: "DEX data (DexScreener) is free: no BlockRun charge and no budget reserve." }),
  jobs: () => ({
    kind: "free",
    why: "Collecting or listing video/music jobs reads this server's local job state: it never polls, signs or books. (The job itself was priced when blockrun_video / blockrun_music started it.)",
  }),
  polymarket_read: () => ({
    kind: "free",
    why: "Positions, open orders and order previews read Polymarket's public APIs: no BlockRun charge, nothing signed.",
  }),
  polymarket: (a) => {
    const walletBlock = requireWalletMode("Polymarket trading");
    if (walletBlock) return { kind: "refused", reason: walletBlock };
    if (a.action === "fund") {
      // The amount checks fund runs before any RPC or signature, dry run or not.
      const pre = fundPreflight(a.amount_usd);
      if (!pre.ok) return { kind: "refused", reason: pre.reason };
      if (a.confirm !== true) {
        return { kind: "free", why: "Without confirm:true, fund is a dry run: nothing is reserved, signed or charged." };
      }
      return {
        kind: "priced",
        usd: FUND_FEE_USD,
        paidFromBaseWallet: true,
        billing:
          `BlockRun's only Polymarket charge: a flat $${FUND_FEE_USD} gateway fee (it also pays the Base gas), paid by x402 from your Base wallet whatever chain is active, and metered by this budget. ` +
          `The deposit itself ($${typeof a.amount_usd === "number" ? a.amount_usd.toFixed(2) : "amount_usd"}) is your own Base USDC moving into your own Polymarket vault: not a charge, not metered by the budget.`,
        notes: [
          "fund still checks, when called, that the vault is deployed, that the Base wallet holds the deposit plus the fee, and that no earlier funding is still pending — each refuses before anything is signed.",
        ],
      };
    }
    if (a.action === "buy" || a.action === "sell") {
      return {
        kind: "free",
        why:
          "No BlockRun charge: an order spends your own pUSD on Polygon (not this budget), capped per order by POLYMARKET_MAX_BET_USD. BlockRun adds no fee to orders; Polymarket's own taker fees apply on the markets that charge them. " +
          "Without confirm:true it is a dry-run preview.",
      };
    }
    return {
      kind: "free",
      why: "setup, orders, cancel, positions, redeem and withdraw carry no BlockRun charge (setup/redeem/withdraw are gasless relays of your own funds).",
    };
  },

  chat: (a, rail) => {
    const usd = chatReserveUsd(a as Parameters<typeof chatReserveUsd>[0]);
    if (a.model && isAnthropicModel(a.model) && a.thinking) {
      // The handler's one refusal past its gate: the native thinking channel
      // is Base/account-only, and the Solana compat path cannot carry it.
      const solanaBlock = baseOnlyMessage("Native Anthropic (claude-*) calls with `thinking`");
      if (solanaBlock) return { kind: "refused", reason: solanaBlock };
    }
    if (!(usd > 0)) return { kind: "free", why: "A free model: the call reserves $0 and, on the wallet rails, goes out through a client that cannot sign." };
    return {
      kind: "priced",
      usd,
      billing:
        "The reserve is the worst case this call can settle at: the named model's rate (or the priciest member of the mode's tier), input at 2 chars/token, output at the full max_tokens" +
        (a.thinking && a.model && isAnthropicModel(a.model) ? " plus the thinking budget" : "") +
        (CHAT_PLATFORM_FEE_PERCENT > 0 ? `, the ${CHAT_PLATFORM_FEE_PERCENT}% platform fee` : "") +
        " and a $0.002 transaction fee. " +
        (rail === "account"
          ? "The account rail bills exact token usage after the response, usually well under it."
          : "The wallet rails settle the gateway's quote for the model that answers, usually well under it; a mode's fallback loop never settles twice."),
    };
  },

  image: (a, rail) => {
    const notes = a.action === "edit"
      ? ["The source image(s) and mask are loaded when the call runs (URL fetch or local file); a load failure is refused before anything is charged."]
      : undefined;
    return fromPreflight(
      imagePreflight(a as Parameters<typeof imagePreflight>[0], rail),
      rail === "account"
        ? `${ACCOUNT_BILLING} The reserve carries a $0.002 transaction fee this rail does not charge.`
        : rail === "solana"
          ? "The Solana gateway quotes its own price (it can sit above Base's); the tool checks the quote against max_usd and the budget before signing."
          : SDK_SETTLES,
      notes,
    );
  },

  music: (a, rail) => {
    // The handler's own preflight (src/tools/music.ts): the schema defaults
    // instrumental to true, so lyrics alone are refused; Lyria and ElevenLabs
    // are refused on Arc, and lyrics on ElevenLabs; the reserve is per model,
    // per rail and, for ElevenLabs, per requested second.
    const pre = musicPreflight(a as Parameters<typeof musicPreflight>[0], rail);
    if (!pre.ok) return { kind: "refused", reason: pre.reason };
    const notes = isPerSecondMusicModel(pre.model)
      ? [`${pre.model} is priced per second of the requested length: ${musicBilledSeconds(a.duration_seconds)}s here${a.duration_seconds === undefined ? " (the default)" : ""}.`]
      : undefined;
    return {
      kind: "priced",
      usd: pre.usd,
      ...(notes ? { notes } : {}),
      billing:
        rail === "account"
          ? "Billed to your BlockRun credit when the gateway ACCEPTS the job: a job that later fails or outlives the poll budget is still charged (the error names it; claimable ~48h)."
          : rail === "solana"
            ? "Solana settles when the gateway ACCEPTS the job: a job that later fails or outlives the poll budget is still charged (the error names it; claimable ~48h)."
            : "The signed authorization settles only when a finished track is returned: a failed job is not charged.",
    };
  },

  speech: (a, rail) => {
    if (a.action === "voices") return { kind: "free", why: "Listing voices is free." };
    return fromPreflight(
      speechPreflight(a as Parameters<typeof speechPreflight>[0], rail),
      rail === "account"
        ? ACCOUNT_BILLING
        : "Priced from the input (characters, or estimated output seconds on seed-audio); the gateway's 402 quote is checked against max_usd and the budget before signing.",
    );
  },

  video: (a, rail) => {
    const pre = videoPreflight(a as Parameters<typeof videoPreflight>[0], rail);
    if (!pre.ok) return { kind: "refused", reason: pre.reason };
    return {
      kind: "priced",
      usd: pre.usd,
      billing:
        rail === "account"
          ? "Billed to your BlockRun credit when the gateway ACCEPTS the job: a job that fails or outlives the poll budget is still charged (the error names it)."
          : "The wallet rails settle only when the finished video is returned: a failed job is not charged. Seedance is token-priced, so the 402 is the real price — re-reserved against the budget and refused unsigned above max_usd.",
      notes: [
        "blockrun_video still checks, when called, that every caller-supplied URL resolves to a public host (a DNS lookup this quote does not make); a private address is refused before anything is reserved.",
      ],
    };
  },

  realface: (a, rail) => {
    if (a.action !== "portrait" && a.action !== "enroll") {
      return { kind: "free", why: `action:"${a.action}" is free.` };
    }
    return fromPreflight(
      realfacePreflight(a as Parameters<typeof realfacePreflight>[0]),
      rail === "account"
        ? `${ACCOUNT_BILLING} An image the gateway rejects (422) is not charged.`
        : "A flat enrolment fee; the 402 quote is checked against max_usd and the budget before signing. An image the gateway rejects (422) is not charged.",
    );
  },

  search: (a, rail) => fromPreflight(
    searchPreflight(a, rail),
    rail === "arc"
      ? "Arc still bills Grok Live Search per requested source ($0.025 x 1.05 each, max_results 1-50, default 10); Base and Solana bill a flat $0.08."
      : rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES,
  ),
  exa: (a, rail) => fromPreflight(exaPreflight(a as Parameters<typeof exaPreflight>[0]), rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES),
  markets: (a, rail) => fromPreflight(
    marketsPreflight(a as Parameters<typeof marketsPreflight>[0]),
    rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES,
  ),
  price: (a, rail) => {
    const pre = pricePreflight(a as Parameters<typeof pricePreflight>[0]);
    if (!pre.ok) return { kind: "refused", reason: pre.reason };
    if (!pre.onchain) return { kind: "free", why: "Crypto, FX and commodity prices and the ticker catalog are free." };
    return {
      kind: "priced",
      usd: pre.usd,
      billing: `The on-chain US stock price from your active chain's tokenized-stock pools. ${rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES}`,
    };
  },
  defi: (a, rail) => fromPreflight(defiPreflight(a as Parameters<typeof defiPreflight>[0]), rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES),
  rpc: (a, rail) => fromPreflight(
    rpcPreflight(a as Parameters<typeof rpcPreflight>[0]),
    `A JSON-RPC batch is billed per element plus one transaction fee. ${rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES}`,
  ),
  phone: (a, rail) => fromPreflight(
    phonePreflight(a as Parameters<typeof phonePreflight>[0]),
    rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES,
  ),
  modal: (a, rail) => {
    const pre = modalPreflight(a as Parameters<typeof modalPreflight>[0]);
    const create = pre.ok && /sandbox\/create/.test(pre.cleanPath);
    return fromPreflight(
      pre,
      (create
        ? "sandbox/create bills the REQUESTED timeout as its lifetime, upfront and in full — never refunded on an early terminate. "
        : "") + (rail === "account" ? ACCOUNT_BILLING : SDK_SETTLES),
    );
  },
};

/** "video", "blockrun_video" or "mcp__blockrun__blockrun_video" -> "video". */
export function quotableToolName(raw: string): ToolName | null {
  const name = raw.trim().toLowerCase().replace(/^mcp__[a-z0-9_-]+__/, "").replace(/^blockrun_/, "");
  return (ALL_TOOLS as readonly string[]).includes(name) ? (name as ToolName) : null;
}

/** The zod issues as "field: message" — the field is what the caller has to fix. */
function describeIssues(error: unknown): string {
  const issues = (error as { issues?: Array<{ path?: PropertyKey[]; message?: string }> } | undefined)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return String((error as { message?: unknown })?.message ?? error);
  return issues
    .map((i) => `${i.path && i.path.length ? i.path.map(String).join(".") : "(args)"}: ${i.message ?? "invalid"}`)
    .join("; ");
}

export interface QuoteDeps {
  /** The address `chain` pays from, without creating a wallet (default: existingWalletAddress). */
  walletAddress?: (chain: PaymentChain) => Promise<string | null>;
  /** USDC balance of `address` on `chain` (default: getChainBalance, as blockrun_wallet reads it). */
  balance?: (chain: PaymentChain, address: string) => Promise<number | null>;
  balanceTimeoutMs?: number;
}

async function readBalance(chain: PaymentChain, deps: QuoteDeps): Promise<{ usd: number | null; note?: string }> {
  const timeoutMs = deps.balanceTimeoutMs ?? QUOTE_BALANCE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const lookup = (async () => {
      let address: string | null;
      try {
        address = await (deps.walletAddress ?? existingWalletAddress)(chain);
      } catch (err) {
        // A store that could not be READ is not an absent wallet: the funded
        // one is most likely still there. Never send the user to create one.
        return {
          usd: null,
          note: `Could not read the ${chain} wallet (${err instanceof Error ? err.message : String(err)}). ` +
            `The wallet may well exist — unlock the keychain or check ~/.blockrun, and do not create a new one.`,
        };
      }
      if (!address) return { usd: null, note: `No ${chain} wallet exists yet — blockrun_wallet action:"setup" creates one.` };
      const usd = await (deps.balance ?? getChainBalance)(chain, address);
      return usd === null ? { usd: null, note: "Balance unavailable: the RPC did not answer." } : { usd };
    })();
    const result = await Promise.race([lookup, timeout]);
    if (result === "timeout") return { usd: null, note: `Balance not read: the RPC did not answer within ${timeoutMs / 1000}s (the quote does not wait for it).` };
    return result;
  } catch (err) {
    return { usd: null, note: `Balance unavailable: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

const usd4 = (n: number) => `$${n.toFixed(4)}`;

export function registerQuoteTool(server: McpServer, budget: BudgetState, deps: QuoteDeps = {}): void {
  server.registerTool(
    "blockrun_quote",
    {
      description: `Price a BlockRun call BEFORE making it. Free: reserves nothing, signs nothing, sends nothing to a paid route.

Pass tool (e.g. "video", "chat", "music", "image") and the exact args you would pass it. Returns the estimate that call would reserve (the spend-dialog figure), the most it could sign, whether it fits the session/agent budget now, the active rail and wallet balance.

Quote before expensive calls: video, music, long or frontier chat, modal sandboxes, phone numbers.`,
      annotations: TOOL_ANNOTATIONS.readOnlyOpenWorld,
      inputSchema: {
        tool: z.string().describe(`Tool to price: ${ALL_TOOLS.join(", ")} (the blockrun_ prefix is optional).`),
        args: z.any().optional().describe("The exact arguments you would pass that tool (an object)."),
        agent_id: z.string().optional().describe("The agent_id the call would use, to check its delegated budget."),
      },
    },
    async ({ tool, args, agent_id }) => {
      const name = quotableToolName(tool);
      if (!name) {
        return {
          content: [{ type: "text", text: `Unknown tool "${tool}". Quotable: ${ALL_TOOLS.join(", ")}.` }],
          isError: true,
        };
      }
      if (name === "quote") {
        return {
          content: [{ type: "text", text: "blockrun_quote is free." }],
          structuredContent: { tool: "blockrun_quote", would_run: true, free: true, estimate_usd: 0, max_usd: 0 },
        };
      }
      const fullName = `blockrun_${name}`;
      const shape = registeredInputShape(server, fullName);
      if (!shape) {
        return {
          content: [{ type: "text", text: `${fullName} is not enabled on this server (its --profile leaves it out), so it cannot be called here and there is nothing to quote.` }],
          isError: true,
        };
      }

      // Parsed exactly as the SDK parses that tool's tools/call arguments.
      const raw = coerceBody(args) ?? {};
      const parsed = await safeParseAsync(objectFromShape(shape as never), raw);
      if (!parsed.success) {
        return {
          content: [{ type: "text", text: `Invalid args for ${fullName} — ${describeIssues(parsed.error)}. No estimate: the call itself would be rejected with this error before anything is charged.` }],
          isError: true,
        };
      }
      const callArgs = parsed.data as Args;
      // The agent the call would charge: quote's own agent_id, else the one in args.
      const agentId = agent_id ?? (typeof callArgs.agent_id === "string" ? callArgs.agent_id : undefined);

      const rail = activeRail();
      let q: ToolQuote;
      try {
        q = QUOTERS[name](callArgs, rail);
      } catch (err) {
        // An estimator that throws makes the handler fail before its gate too.
        q = { kind: "refused", reason: err instanceof Error ? err.message : String(err) };
      }

      const railKind = rail === "account" ? "account" : "wallet";
      const chain = rail === "account" ? null : rail;
      const railLine = rail === "account" ? "account (BLOCKRUN_API_KEY)" : `wallet · ${rail}`;

      if (q.kind === "refused") {
        return {
          content: [{ type: "text", text: `${fullName} would refuse these args before charging anything:\n${q.reason}\n\nRail: ${railLine}. Quoting is free.` }],
          structuredContent: { tool: fullName, would_run: false, refused_reason: q.reason, free: false, estimate_usd: 0, max_usd: 0, rail: railKind, chain },
        };
      }

      const estimate = q.kind === "priced" ? q.usd : 0;
      // The SDK paths cap at min(tolerance, estimate + free budget); the
      // manual-402 paths refuse a quote above the tolerance, then re-reserve
      // it against the budget — the same bound either way.
      const signsX402 = q.kind === "priced" && (rail !== "account" || q.paidFromBaseWallet === true);
      const maxUsd = q.kind !== "priced" ? 0 : signsX402 ? quoteToleranceCeiling(estimate) : null;

      const check = checkBudget(budget, agentId, estimate);
      const head = budgetHeadroom(budget, agentId);
      const limits = [head.session.remaining, head.agent?.remaining].filter((n): n is number => typeof n === "number");
      // Only for a call that fits: one that does not is refused at its gate.
      const maxWithinBudget = check.allowed && maxUsd !== null && maxUsd > 0 && limits.length ? Math.min(maxUsd, ...limits) : null;

      const balance = q.kind === "priced" && signsX402
        ? await readBalance(q.paidFromBaseWallet ? "base" : (chain as PaymentChain), deps)
        : null;

      const notes = q.kind === "priced" ? [...(q.notes ?? [])] : [];
      const maxNote = q.kind !== "priced"
        ? null
        : maxUsd === null
          ? `No x402 on the account rail: nothing is signed, so there is no signing ceiling — the call is billed to your credit at exact usage (${PORTAL_CREDITS_URL}).`
          : `Max it can sign: ${usd4(maxUsd)} — a gateway quote above that is refused unsigned (1.5x the estimate, or +$0.02 on small calls).` +
            (maxWithinBudget !== null && maxWithinBudget < maxUsd ? ` Your remaining budget caps it at ${usd4(maxWithinBudget)} right now.` : "");

      const budgetLine = check.allowed
        ? `Budget: fits${head.session.remaining !== null ? ` — session ${usd4(head.session.remaining)} of ${usd4(head.session.limit!)} left` : " — no session cap set"}` +
          (head.agent ? `; agent "${head.agent.id}" ${usd4(head.agent.remaining!)} of ${usd4(head.agent.limit!)} left` : "")
        : `Budget: does NOT fit — ${check.reason}`;
      const balanceLine = balance
        ? `Balance: ${balance.usd !== null ? `${usd4(balance.usd)} USDC` : "unknown"}${balance.note ? ` (${balance.note})` : ""}` +
          (balance.usd !== null && maxUsd !== null && balance.usd < estimate ? " — below the estimate: fund the wallet first." : "")
        : null;

      const headline = q.kind === "free"
        ? `${fullName}: free — ${q.why}`
        : `${fullName}: ${usd4(estimate)} estimate — what the call reserves (the spend-dialog figure).`;
      const text = [
        headline,
        maxNote,
        `Rail: ${railLine}.`,
        balanceLine,
        q.kind === "priced" ? budgetLine : null,
        q.kind === "priced" ? `Billing: ${q.billing}` : null,
        ...notes.map((n) => `Note: ${n}`),
        "Quoting is free: nothing was reserved, signed or sent.",
      ].filter(Boolean).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          tool: fullName,
          would_run: true,
          free: q.kind === "free",
          estimate_usd: estimate,
          max_usd: maxUsd,
          ...(maxWithinBudget !== null && maxUsd !== null && maxWithinBudget < maxUsd ? { max_usd_within_budget: maxWithinBudget } : {}),
          rail: railKind,
          chain,
          ...(q.kind === "priced" && q.paidFromBaseWallet ? { paid_from: "base wallet" } : {}),
          balance_usd: balance?.usd ?? null,
          ...(balance?.note ? { balance_note: balance.note } : {}),
          budget: {
            fits: check.allowed,
            ...(check.reason ? { reason: check.reason } : {}),
            session_limit_usd: head.session.limit,
            session_remaining_usd: head.session.remaining,
            agent: head.agent ? { id: head.agent.id, limit_usd: head.agent.limit, remaining_usd: head.agent.remaining } : null,
          },
          ...(q.kind === "priced" ? { billing_note: q.billing } : { free_reason: q.why }),
          ...(notes.length ? { notes } : {}),
        },
      };
    },
  );
}
