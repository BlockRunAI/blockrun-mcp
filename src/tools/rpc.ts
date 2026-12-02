// src/tools/rpc.ts
//
// Multi-chain JSON-RPC via BlockRun's Tatum-backed gateway. Path-based
// passthrough: POST /v1/rpc/{network} with a standard JSON-RPC 2.0 body.
// 40+ chains, flat $0.002 per call (a JSON-RPC batch charges per element).
// Unknown-but-wellformed network slugs pass through to the Tatum gateway,
// so newly added chains work without an MCP release. Full network catalog
// and per-chain method examples live in the `rpc` skill.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { reserveBudget, recordSpending, recordActualSpend } from "../utils/budget.js";
import { signingCeiling } from "../utils/signing-ceiling.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import { coerceBody } from "../utils/body.js";
import { buildClient } from "../utils/wallet.js";
import { ledgerFallback, rawPost, type RawClient } from "../utils/raw-call.js";
import { formatError } from "../utils/errors.js";
import { pathToolFailure } from "../utils/path-tool-catch.js";
import { isValidNetworkSlug } from "../utils/path-safety.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";


export const RPC_PRICE_USD = 0.002;

/** Everything blockrun_rpc does before its budget gate (see utils/preflight.ts). */
export function rpcPreflight(args: {
  network: string;
  method?: string;
  params?: unknown;
  body?: unknown;
}): Preflight<{ body: unknown; cleanNetwork: string }> {
  let body = coerceBody(args.body);
  if (body === undefined) {
    if (!args.method) {
      return { ok: false, reason: "Provide either 'method' (with optional 'params') or a full JSON-RPC 'body'." };
    }
    body = { jsonrpc: "2.0", id: 1, method: args.method, params: args.params ?? [] };
  }

  const batchCount = Array.isArray(body) ? Math.max(body.length, 1) : 1;
  // The gateway prices a batch per element, then adds ONE flat $0.002
  // transaction fee to the whole request — so the fee wraps the product, it
  // is not charged per element. Verified live: a single rpc call charged
  // $0.004 against a $0.002 base, i.e. 2x what the old reserve covered.
  const usd = withTxFee(RPC_PRICE_USD * batchCount);

  const cleanNetwork = args.network.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  // A chain slug never contains '/', '.', or '..'. Reject anything else so
  // a `network` like "../chat/completions" can't normalize past /v1/rpc/
  // and re-route a cheap RPC call onto an expensive paid endpoint.
  if (!isValidNetworkSlug(cleanNetwork)) {
    return { ok: false, reason: `Invalid network '${args.network}'. Use a chain slug like 'ethereum', 'base', or 'solana'.` };
  }
  return { ok: true, usd, body, cleanNetwork };
}

export function registerRpcTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_rpc",
    {
      description: `Raw JSON-RPC against 40+ blockchains — one endpoint, no node, no API key. $0.002 base per call plus the gateway's flat tx fee ($0.001 today; we reserve $0.002, so budget/confirm show $0.004 per single call). A JSON-RPC batch charges $0.002 per element plus ONE fee — batch when you can.

Use when you need data the higher-level tools don't cover: contract reads (eth_call), balances, blocks, txs, logs, gas, or any chain-native RPC method.

Networks (full catalog in the rpc skill): ethereum, base, arbitrum, optimism, polygon, bsc, avalanche, solana, bitcoin, sui, near, ripple, polkadot, dogecoin, litecoin, monad, berachain, unichain, hyperevm, sonic, and 20+ more.

Examples:
  blockrun_rpc({ network: "ethereum", method: "eth_blockNumber" })
  blockrun_rpc({ network: "base", method: "eth_getBalance", params: ["0xabc...", "latest"] })
  blockrun_rpc({ network: "solana", method: "getSlot" })
  blockrun_rpc({ network: "bitcoin", method: "getblockchaininfo" })
  blockrun_rpc({ network: "ethereum", body: [{jsonrpc:"2.0",id:1,method:"eth_blockNumber"},{...}] })  // batch

Prefer blockrun_price (free quotes) or blockrun_dex (free DEX data) when they cover the question — this tool is for raw chain access.`,
      annotations: TOOL_ANNOTATIONS.publicOrExternalWrite,
      inputSchema: {
        network: z.string().describe("Chain key, e.g. 'ethereum', 'base', 'solana', 'bitcoin', 'arbitrum', 'polygon'. Unknown slugs pass through to the Tatum gateway."),
        method: z.string().optional().describe("JSON-RPC method, e.g. 'eth_blockNumber', 'eth_call', 'getSlot' (Solana), 'getblockchaininfo' (Bitcoin). Required unless 'body' is set."),
        params: z.any().optional().describe("JSON-RPC params array for the method, e.g. ['0xabc...', 'latest']."),
        body: z.any().optional().describe("Full JSON-RPC 2.0 body or an array of them (batch). Overrides method/params when set."),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ network, method, params, body, agent_id }) => {
      // The reserve of the paid request in flight, for the catch: 0 until the
      // line before rawPost, so nothing thrown earlier can book a charge.
      let sentUsd = 0;
      try {
        const pre = rpcPreflight({ network, method, params, body });
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        const { cleanNetwork, usd: estimatedCost } = pre;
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
          const confirm = await confirmSpend(server, { usd: estimatedCost, label: `rpc · ${cleanNetwork}` });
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
          const { data: result, paidUsd } = await rawPost(client, `/v1/rpc/${cleanNetwork}`, body);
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
        // back (utils/path-tool-catch.ts).
        return pathToolFailure(err, { budget, agentId: agent_id, sentUsd });
      }
    }
  );
}
