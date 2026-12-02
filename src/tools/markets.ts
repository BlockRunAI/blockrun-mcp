// src/tools/markets.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { reserveBudget, recordActualSpend } from "../utils/budget.js";
import { signingCeiling } from "../utils/signing-ceiling.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { asStructuredContent, coerceBody } from "../utils/body.js";
import { buildClient } from "../utils/wallet.js";
import { ledgerFallback, rawGet, rawPost, type RawClient } from "../utils/raw-call.js";
import { formatError } from "../utils/errors.js";
import { pathToolFailure } from "../utils/path-tool-catch.js";
import { hasPathTraversal } from "../utils/path-safety.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { describeDegradedSportsFailure, isDegradedSportsPath, validateMarketRequest } from "../utils/markets-validation.js";

// What x402 CHARGES, which is not the 402's JSON `price` field. That field is the
// BASE ($0.0075); the charge is base + a $0.002 flat transaction fee, and it lives
// in `maxAmountRequired` inside the base64 `payment-required` header. Decoded live
// 2026-07-15: every /v1/pm/* route quotes maxAmountRequired=9500 → $0.0095, flat.
// The gateway states the same split in src/app/api/v1/pm/[...path]/route.ts:
//   "Tier 1 (GET) = $0.0095/call ($0.0075 base + $0.002 tx fee)"
//
// This used to return the old tiers (0.001/0.005). Predexon went flat on
// 2026-07-15 and the tool description was updated but this was not — so the gate
// reserved $0.001 against a $0.0095 charge (~9.5x short) and recordSpending()
// booked $0.001 of a $0.0095 spend, under-counting the ledger too.
export const MARKETS_PRICE_USD = 0.0095;

function estimateMarketCost(_path: string, _body: unknown): number {
  return MARKETS_PRICE_USD;
}

/** Everything blockrun_markets does before its budget gate (see utils/preflight.ts). */
export function marketsPreflight(args: {
  path: string;
  params?: Record<string, string>;
  body?: unknown;
}): Preflight<{ body: unknown }> {
  const body = coerceBody(args.body);
  // `path` is forwarded verbatim into /v1/pm/${path}; a `..` segment would
  // normalize past the namespace, so reject traversal before billing.
  if (hasPathTraversal(args.path)) return { ok: false, reason: `Invalid path '${args.path}'.` };
  const validationError = validateMarketRequest(args.path, args.params, body);
  if (validationError) return { ok: false, reason: validationError };
  return { ok: true, usd: estimateMarketCost(args.path, body), body };
}

export function registerMarketsTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_markets",
    {
      description: `Prediction market + derivatives data via Predexon aggregator. Flat $0.0075 base per call (every endpoint) plus the gateway's network fee — $0.001 on Base today, none quoted on Solana; the 402 header carries the exact charge (we reserve $0.0095).

POLYMARKET (Tier 1):
- polymarket/events, polymarket/markets — list events/markets (filter, sort, paginate)
- polymarket/markets/keyset, polymarket/events/keyset — same data, cursor-based keyset pagination (params: { pagination_key })
- polymarket/crypto-updown — crypto up/down markets
- polymarket/market-price/:token_id — current/historical price
- polymarket/candlesticks/:condition_id — OHLCV by market
- polymarket/candlesticks/token/:token_id — OHLCV by single outcome token
- polymarket/volume-chart/:condition_id — volume w/ YES/NO split
- polymarket/orderbooks, polymarket/trades, polymarket/activity
- polymarket/markets/:token_id/volume, polymarket/markets/:condition_id/open_interest
- polymarket/positions — user positions
- polymarket/leaderboard, polymarket/leaderboard/market/:condition_id
- polymarket/cohorts/stats, polymarket/market/:condition_id/top-holders
- polymarket/uma/markets, polymarket/uma/market/:condition_id — UMA oracle questions/timeline

POLYMARKET (Tier 2 — wallet/smart-money analytics):
- polymarket/wallet/:wallet — full smart-wallet profile
- polymarket/wallet/:wallet/markets, .../similar
- polymarket/wallet/pnl/:wallet, .../positions/:wallet, .../volume-chart/:wallet
- polymarket/wallets/profiles — batch profiles, GET with params: { addresses } (POST 404s); polymarket/wallets/filter — AND/OR filter
- polymarket/market/:condition_id/smart-money, polymarket/markets/smart-activity

WALLET IDENTITY & CLUSTERING (Tier 2) — cross-context labels + on-chain relationship graph:
- polymarket/wallet/identity/:wallet — fetch identity + profile metadata for one wallet
- polymarket/wallet/identities — POST { addresses: [...] } for bulk lookup (up to 200 wallets)
- polymarket/wallet/:address/cluster — discover wallets connected via on-chain transfers + identity proofs

SPORTS — sports/* (categories, markets, markets/:game_id, outcomes/:predexon_id) DEGRADED, do not call: Predexon 500 on every call since 2026-08-04; the gateway releases the payment on that upstream 500. Use markets/search { q: "NBA" } or polymarket/events { search: "NBA" } instead — no live route takes a "league" param.

KALSHI: kalshi/markets, kalshi/trades, kalshi/orderbooks
LIMITLESS / OPINION / PREDICT.FUN: {platform}/markets, {platform}/orderbooks
BINANCE FUTURES: binance/candles/:symbol, binance/ticks/:symbol

CROSS-PLATFORM:
- markets/search — search every venue in one call (search term is "q"). The only canonical-layer route left: markets, markets/listings, outcomes/:id and matching-markets(/pairs) were removed upstream 2026-08-04 and 404 before payment.

REQUEST CONTRACTS:
- Discover current markets with markets/search (its search term is "q"), then resolve the chosen Polymarket market with polymarket/markets/keyset and condition_id.
- On polymarket/markets{,/keyset} the free-text filter is "search" (NOT "q"), and status:"open"/"closed" replaces Gamma's active/closed. "sort", "end_after", and "end_before" are supported; "order"/"ascending" are not.
- Candlesticks interval is integer minutes ("1440", not "1h"); it is OPTIONAL (the server defaults). Which intervals a market serves varies — 1440 may work where 60 does not. start_time/end_time are Unix seconds.
- polymarket/orderbooks requires token_id plus start_time/end_time in Unix milliseconds.
- Smart-money needs a smart-wallet CRITERION (min_trades, min_volume, min_roi, min_*_pnl, min_win_rate, min_profit_factor). "window" only scopes time and is NOT sufficient on its own. Default: { window: "30d", min_trades: "100" }.

Pass query params via 'params' (GET) — a '?' in 'path' is refused before payment, because path-carried values bypass the pre-payment checks above. Use 'body' only for POST endpoints (e.g. polymarket/wallet/identities).`,
      annotations: TOOL_ANNOTATIONS.readOnlyOpenWorld,
      inputSchema: {
        // Bare route only. 'kalshi/markets/KXBTC-25MAR14' used to be the example
        // here; the registry has only the 2-segment 'kalshi/markets' and the
        // gateway 404s on a segment-count mismatch (probed unauthenticated
        // 2026-09-13), so copying it cost a wasted turn. Filters go in params.
        path: z.string().describe("Endpoint path, no query string, e.g. 'polymarket/events', 'kalshi/markets' (filter via params: { ticker: 'KXBTC-25MAR14' }), 'polymarket/wallet/0xabc...', 'markets/search'"),
        params: z.record(z.string(), z.string()).optional().describe("Query parameters for GET requests (e.g. markets/search uses { q: 'Bitcoin', status: 'open', venue: 'polymarket', limit: '20' })"),
        body: z.any().optional().describe("JSON body for POST queries (triggers pmQuery — most endpoints are GET)"),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ path, params, body, agent_id }) => {
      // The reserve of the paid request in flight, for the catch: 0 until the
      // line before rawGet/rawPost, so nothing thrown earlier can book a charge.
      let sentUsd = 0;
      try {
        const pre = marketsPreflight({ path, params, body });
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        const estimatedCost = pre.usd;
        body = pre.body;
        const gate = reserveBudget(budget, agent_id, estimatedCost);
        if (!gate.allowed) {
          return {
            content: [{ type: "text", text: `${gate.reason}. Use blockrun_wallet action:"report" to see usage or action:"delegate" to increase agent budget.` }],
            isError: true,
          };
        }
        try {
          // Human-in-the-loop (BLOCKRUN_CONFIRM_SPEND=on): ask before signing. A
          // decline returns here — nothing is sent, and the finally releases the
          // reservation. No-ops when off, sub-threshold, or unsupported by the client.
          // sports/* is reserved and confirmed like any other route: if Predexon
          // recovers, the call WILL settle $0.0095, and an un-reserved settle is the
          // worse failure. The label says why the prompt will probably be moot.
          const confirm = await confirmSpend(server, {
            usd: estimatedCost,
            label: isDegradedSportsPath(path) ? `markets · ${path} (degraded upstream — likely fails, usually uncharged)` : `markets · ${path}`,
          });
          if (!confirm.ok) return { content: [{ type: "text", text: confirm.reason ?? "Charge cancelled." }] };
          // rawGet/rawPost rather than the SDK's pm()/pmQuery(): those are one-line
          // wrappers over exactly `/v1/pm/${path}` on the same raw methods
          // (client.ts:1534, 1552), so the wallet rail is byte-identical — but the
          // account rail then goes through utils/api-key-call.ts, which reads the
          // settled `x-blockrun-cost-usd` instead of discarding the response.
          // A FRESH client per call, never the shared singleton: rawGet/rawPost
          // read the SDK's cumulative spend counter around the call to tell a
          // settled-then-failed request from a free refusal, and the MCP SDK
          // dispatches tool calls concurrently — on a shared client a
          // concurrent call's settlement landed inside this call's window and
          // was booked to it as "the charge stands" (audit round 4b). Same
          // reason blockrun_chat builds its own.
          const llm = buildClient(signingCeiling(gate)) as unknown as RawClient;
          const endpoint = `/v1/pm/${path}`;
          sentUsd = estimatedCost;
          const { data: result, paidUsd } = body !== undefined
            ? await rawPost(llm, endpoint, body)
            : await rawGet(llm, endpoint, params);
          recordActualSpend(budget, paidUsd, ledgerFallback(estimatedCost), agent_id);

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: asStructuredContent(result),
          };
        } finally {
          gate.release();
        }
      } catch (err) {
        // Books the reserve when the payment went out and no origin answer came
        // back (utils/path-tool-catch.ts). A sports/* 5xx is the known Predexon
        // outage, not a blip, and the gateway released the payment — say so
        // instead of "after payment … try again in a few minutes"
        // (blockrun-mcp#132); the bespoke text replaces formatError's only.
        return pathToolFailure(err, {
          budget,
          agentId: agent_id,
          sentUsd,
          describe: (message) => describeDegradedSportsFailure(path, message),
        });
      }
    }
  );
}
