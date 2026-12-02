// src/tools/phone.ts
//
// Phone intelligence + AI voice calls. Path-based passthrough that covers
// TWO namespaces — /v1/phone/* (lookup, number provisioning) and /v1/voice/*
// (outbound AI calls + status). The path argument is everything after /v1/.
// Full catalog lives in the phone skill.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_ANNOTATIONS } from "../tool-annotations.js";
import { z } from "zod";
import { reserveBudget, recordSpending, recordActualSpend } from "../utils/budget.js";
import { signingCeiling } from "../utils/signing-ceiling.js";
import { confirmSpend } from "../utils/confirm-spend.js";
import { withTxFee } from "../utils/tx-fee.js";
import { asStructuredContent, coerceBody } from "../utils/body.js";
import { buildClient } from "../utils/wallet.js";
import { ledgerFallback, rawGet, rawPost, type RawClient } from "../utils/raw-call.js";
import { formatError } from "../utils/errors.js";
import { pathToolFailure } from "../utils/path-tool-catch.js";
import { hasPathTraversal, normalizeClassifyPath } from "../utils/path-safety.js";
import type { BudgetState } from "../types.js";
import type { Preflight } from "../utils/preflight.js";


// Exported for unit tests. Normalizes the slug (drops query/trailing-slash/case)
// before the exact-match pricing so a perturbed path can't downgrade an
// expensive route to the $0.001 default while the gateway charges full price.
// Conservative reserve for a phone path we do not recognise. MUST NOT be $0.
//
// The old catch-all returned $0 for any unlisted route, and the gateway has
// routes this table never knew about: /v1/phone/numbers/search quoted $0.0120
// in its payment-required header while we reserved — and recorded — $0. (That
// quote came from the discovery GET, which never settles; a body-less phone
// call is now refused before it gets here, so only an unknown POST reaches
// this reserve.) A $0 reserve is a gate an exhausted budget walks through. The gateway's own
// PHONE_PRICES does not list numbers/search either, so this table cannot be
// trusted to stay complete: fail CLOSED on the unknown.
//
// $0.0120 is the charge for the priciest known cheap-ish route (lookup
// settles there; the numbers/search figure was read off the discovery GET's
// 402 header, which never settles), so it covers today's unknowns without
// blocking a reasonable budget. Genuinely free reads stay $0 via explicit match.
const PHONE_UNKNOWN_RESERVE_USD = 0.012;

export function estimatePhoneCost(rawPath: string, hasBody: boolean): number {
  const path = normalizeClassifyPath(rawPath);
  // Explicitly free — matched exactly, never by fallthrough.
  if (!hasBody && path.startsWith("voice/call/")) return 0;
  if (path === "phone/numbers/release") return 0;
  // Known paid routes: base + the gateway's $0.002 flat fee (src/utils/tx-fee.ts).
  // Verified live: lookup base $0.010 -> charged $0.0120; numbers/list $0.001 -> $0.0030.
  if (path === "phone/lookup") return withTxFee(0.01);
  if (path === "phone/lookup/fraud") return withTxFee(0.05);
  if (path === "phone/numbers/buy" || path === "phone/numbers/renew") return withTxFee(5);
  if (path === "phone/numbers/list") return withTxFee(0.001);
  if (path === "voice/call") return withTxFee(0.54);
  // Unknown: fail closed rather than reserve $0.
  return PHONE_UNKNOWN_RESERVE_USD;
}

/** Everything blockrun_phone does before its budget gate (see utils/preflight.ts). */
export function phonePreflight(args: { path: string; body?: unknown }): Preflight<{ cleanPath: string; body: unknown }> {
  const body = coerceBody(args.body);
  const path = args.path;
  const cleanPath = path.replace(/^\/+/, "").replace(/^v1\//, "");
  if (hasPathTraversal(cleanPath)) return { ok: false, reason: `Invalid path '${path}'.` };
  // Pin the namespace. Every sibling passthrough concatenates onto a fixed
  // prefix (/v1/surf/, /v1/modal/, ...); this tool's prefix is /v1/ itself,
  // so without this check no traversal was needed to reach another tool's
  // route: `modal/sandbox/create` (up to $192) ran at the $0.012 unknown
  // reserve above — past any budget cap, with a confirm dialog quoting the
  // wrong number. Classify the route the gateway will serve (decoded,
  // lowercased, query dropped), not the string the caller typed. Kept
  // AFTER hasPathTraversal so `phone/../modal/...` is still named for what
  // it is, and BEFORE reserveBudget so a refusal books nothing.
  if (!/^(phone|voice)\//.test(normalizeClassifyPath(cleanPath))) {
    return { ok: false, reason: `Invalid path '${path}': blockrun_phone only serves phone/* and voice/* routes.` };
  }
  // Only voice/call/{call_id} has a real GET (the free status poll).
  // Every other phone/* and voice/call GET is the gateway's x402scan
  // discovery handler: it always answers 402 and ignores the payment, so
  // a body-less call asked the user to approve up to $5, signed, got
  // refused, and said "check your wallet balance" to a funded wallet.
  // Refused here, before any reserve or confirm, naming the fix.
  if (body === undefined && !/^voice\/call\/[^/]+$/.test(normalizeClassifyPath(cleanPath))) {
    return { ok: false, reason: `'${cleanPath}' is a POST route: pass a JSON body (use body: {} when it takes no fields). Only voice/call/{call_id} is a GET. Nothing was charged.` };
  }
  return { ok: true, usd: estimatePhoneCost(cleanPath, body !== undefined), cleanPath, body };
}

export function registerPhoneTool(server: McpServer, budget: BudgetState): void {
  server.registerTool(
    "blockrun_phone",
    {
      description: `Phone-number intelligence, US/CA number provisioning, and outbound AI voice calls.

Common paths (path = everything after /v1/):
- phone/lookup               POST body: { phoneNumber }                                          ($0.01)
- phone/lookup/fraud         POST body: { phoneNumber } — SIM-swap + call-forwarding signals    ($0.05)
- phone/numbers/buy          POST body: { country?: "US"|"CA", areaCode? } — 30-day lease       ($5.00)
- phone/numbers/renew        POST body: { phoneNumber } — extend 30 days                        ($5.00)
- phone/numbers/list         POST body: {} — your wallet-owned numbers                          ($0.001)
- phone/numbers/release      POST body: { phoneNumber } — release back to pool                  (free)
- voice/call                 POST body: { to, task, from, voice?, max_duration?, ... }          ($0.54 flat)
- voice/call/{call_id}       GET (no body) — poll status + transcript                           (free)

REQUIRED for voice/call: \`from\` must be a number your wallet owns. Provision one with \`phone/numbers/buy\` first ($5, 30-day lease).

Voice presets: nat, josh, maya, june, paige, derek, florian. Phone numbers use E.164 format (e.g. +1 followed by 10 US digits, or +<country-code><number>).

Voice call flow + voice preset details + full body shapes in the \`phone\` skill.`,
      annotations: TOOL_ANNOTATIONS.publicOrExternalWrite,
      inputSchema: {
        path: z.string().describe("Endpoint after /v1/. Use 'phone/...' for lookup + number ops, 'voice/call' for outbound AI calls, 'voice/call/{id}' (no body) to poll status."),
        body: z.any().optional().describe("JSON body. Sent as POST. Omit for the free GET poll (voice/call/{call_id})."),
        agent_id: z.string().optional().describe("Agent identifier for budget tracking and enforcement."),
      },
    },
    async ({ path, body, agent_id }) => {
      // The reserve of the paid request in flight, for the catch: 0 until the
      // line before rawGet/rawPost, so nothing thrown earlier can book a charge.
      let sentUsd = 0;
      try {
        const pre = phonePreflight({ path, body });
        if (!pre.ok) {
          return { content: [{ type: "text", text: formatError(pre.reason) }], isError: true };
        }
        const { cleanPath, usd: estimatedCost } = pre;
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
          const confirm = await confirmSpend(server, { usd: estimatedCost, label: `phone · ${cleanPath}` });
          if (!confirm.ok) return { content: [{ type: "text", text: confirm.reason ?? "Charge cancelled." }] };
          // A FRESH client per call, never the shared singleton: rawGet/rawPost
          // read the SDK's cumulative spend counter around the call to tell a
          // settled-then-failed request from a free refusal, and the MCP SDK
          // dispatches tool calls concurrently — on a shared client a
          // concurrent call's settlement landed inside this call's window and
          // was booked to it as "the charge stands" (audit round 4b). Same
          // reason blockrun_chat builds its own.
          const client = buildClient(signingCeiling(gate)) as unknown as RawClient;
          const endpoint = `/v1/${cleanPath}`;
          sentUsd = estimatedCost;
          const { data: result, paidUsd } = body !== undefined
            ? await rawPost(client, endpoint, body)
            : await rawGet(client, endpoint);
          // Free phone reads estimate $0 and must stay free; a settled figure
          // from the account rail is authoritative for everything else.
          if (estimatedCost > 0 || (paidUsd ?? 0) > 0) {
            recordActualSpend(budget, paidUsd, ledgerFallback(estimatedCost), agent_id);
          }
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: asStructuredContent(result),
          };
        } finally {
          gate.release();
        }
      } catch (err) {
        // Books the reserve when the payment went out and no origin answer came
        // back (utils/path-tool-catch.ts). A free poll reserves $0 and books $0.
        return pathToolFailure(err, { budget, agentId: agent_id, sentUsd });
      }
    }
  );
}
