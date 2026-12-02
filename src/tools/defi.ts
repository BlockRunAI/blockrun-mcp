// src/tools/defi.ts
//
// DefiLlama via BlockRun — DeFi protocol TVL, chain TVL, yield pools, and
// token prices. Path-based GET passthrough to /v1/defillama/{path}; the
// gateway proxies DefiLlama (Apache 2.0 / public commercial-use) and settles
// in USDC via x402. Endpoint catalog mirrors blockrun/src/lib/defillama.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { reserveBudget, recordSpending, recordActualSpend } from "../utils/budget.js";
import { signingCeiling } from "../utils/signing-ceiling.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import { baseOnlyMessage, buildClient } from "../utils/wallet.js";
import { ledgerFallback, rawGet, type RawClient } from "../utils/raw-call.js";
import { formatError } from "../utils/errors.js";
import { pathToolFailure } from "../utils/path-tool-catch.js";
import { hasPathTraversal } from "../utils/path-safety.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";


// prices/* is $0.001; protocols / protocol/{slug} / chains / yields are $0.005.
export function estimateDefiCost(path: string): number {
  // withTxFee: gateway charges base + $0.002 (src/utils/tx-fee.ts). Verified live:
  // defillama/protocols base $0.0050 -> charged $0.0070; prices/* $0.001 -> $0.003.
  // Reserving the base was 3x short on prices/*.
  return withTxFee(path.startsWith("prices") ? 0.001 : 0.005);
}

/** Everything blockrun_defi does before its budget gate (see utils/preflight.ts). */
export function defiPreflight(args: { path: string }): Preflight<{ cleanPath: string }> {
  // sol.blockrun.ai does not serve /v1/defillama/* at all — it 404s, which
  // reaches the agent as a bare "Not Found" with nothing to act on. Probed
  // 2026-08-07 by the dual-chain sweep in scripts/verify-prices.ts. Fail
  // fast and name the fix, the way music/video/image/speech already do.
  // baseOnlyMessage, not a raw getChain() check: it returns null on the
  // ACCOUNT rail, where there is no chain and api.blockrun.ai does serve
  // this family (GET /v1/defillama/protocols -> 200, probed 2026-09-05).
  // A bare chain test would have refused a call that works.
  const chainBlock = baseOnlyMessage("blockrun_defi (DefiLlama)");
  if (chainBlock) return { ok: false, reason: chainBlock };
  const cleanPath = args.path.replace(/^\/+/, "").replace(/^v1\/defillama\//, "").replace(/^api\/v1\/defillama\//, "");
  if (hasPathTraversal(cleanPath)) return { ok: false, reason: `Invalid path '${args.path}'.` };
  return { ok: true, usd: estimateDefiCost(cleanPath), cleanPath };
}

export function registerDefiTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_defi",
    {
      description: `DeFi fundamentals via DefiLlama — protocol TVL, chain TVL, yield pools (APY), token prices. Pays per call in USDC, no API key.

Paths (GET only; price = base + the gateway's flat tx fee, $0.001 today — we reserve $0.002; the 402 header carries the exact charge):
- protocols                      ($0.005 base) — all DeFi protocols ranked by TVL
- protocol/{slug}                ($0.005 base) — one protocol's TVL history + chain breakdown, e.g. protocol/aave-v3
- chains                         ($0.005 base) — TVL by chain
- yields                         ($0.005 base) — yield pools with APY + TVL (large; filter client-side)
- prices/{coins}                 ($0.001 base) — token prices, coins like 'base:0x833589...,coingecko:ethereum'

Examples:
  blockrun_defi({ path: "protocol/uniswap-v3" })
  blockrun_defi({ path: "prices/coingecko:bitcoin,coingecko:ethereum" })
  blockrun_defi({ path: "chains" })

Use blockrun_price (free) for plain spot quotes, blockrun_dex (free) for DEX pairs — this tool is for protocol/TVL/yield fundamentals.`,
      annotations: TOOL_ANNOTATIONS.readOnlyOpenWorld,
      inputSchema: {
        path: z.string().describe("Endpoint under /v1/defillama/, e.g. 'protocols', 'protocol/aave-v3', 'chains', 'yields', 'prices/coingecko:ethereum'"),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ path, agent_id }) => {
      // The reserve of the paid request in flight, for the catch: 0 until the
      // line before rawGet, so nothing thrown earlier can book a charge.
      let sentUsd = 0;
      try {
        const pre = defiPreflight({ path });
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        const { cleanPath, usd: estimatedCost } = pre;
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
          const confirm = await confirmSpend(server, { usd: estimatedCost, label: `defi · ${cleanPath}` });
          if (!confirm.ok) return { content: [{ type: "text", text: confirm.reason ?? "Charge cancelled." }] };
          // A FRESH client per call, never the shared singleton: rawGet/rawPost
          // read the SDK's cumulative spend counter around the call to tell a
          // settled-then-failed request from a free refusal, and the MCP SDK
          // dispatches tool calls concurrently — on a shared client a
          // concurrent call's settlement landed inside this call's window and
          // was booked to it as "the charge stands" (audit round 4b). Same
          // reason blockrun_chat builds its own.
          const client = buildClient(signingCeiling(gate)) as unknown as RawClient;
          sentUsd = estimatedCost;
          const { data: result, paidUsd } = await rawGet(client, `/v1/defillama/${cleanPath}`);
          recordActualSpend(budget, paidUsd, ledgerFallback(estimatedCost), agent_id);
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: (typeof result === "object" && result !== null && !Array.isArray(result)
              ? result
              : { result }) as Record<string, unknown>,
          };
        } finally {
          gate.release();
        }
      } catch (err) {
        // Books the reserve when the payment went out and no origin answer came
        // back (utils/path-tool-catch.ts). The gateway's defillama route, like
        // exa's, answers an upstream 5xx with "Payment was NOT charged" WITHOUT
        // releasing the payment nonce, so on Base the SDK's same-header retry is
        // refused as a replay and surfaces as "Payment was rejected. Check your
        // wallet balance." — replayUpstream adds the second reading on Base only.
        return pathToolFailure(err, { budget, agentId: agent_id, sentUsd, replayUpstream: "DefiLlama" });
      }
    }
  );
}
