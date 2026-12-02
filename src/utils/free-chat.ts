// src/utils/free-chat.ts
//
// The transport for blockrun_chat's FREE paths on the wallet rails: an explicit
// free model, and mode:"free". It sends the request WITHOUT a payment and has
// no way to sign one.
//
// WHY. The free paths reserve $0 (estimateChatCost) and, until this module,
// ran through the SDK's LLMClient / SolanaLLMClient, which pay any 402 they
// get — silently, at whatever amount it names. So a gateway that started
// charging a "free" id (a repricing, a deploy that lags the other rail — the
// two gateways have never shared a free tier) was paid out of the wallet on a
// call the budget gate had waved through as free, and settlementOnThrow's
// "$0 estimate cannot have cost anything" was false. The gateway serves its
// free models with no payment at all, so a free call never needs one: a 402 on
// this path is refused, and the refusal names what the gateway asked for.
//
// The account rail keeps the SDK client: there is no x402 there, and the
// Bearer header is the account's own authorization.
//
// Shaped like the two LLMClient methods completeChat uses (chatCompletion and
// chatCompletionStream) plus getSpending, so the rest of the chat pipeline —
// the stream assembler, withSettledCost, settlementOnThrow — runs unchanged.
import { fetchWithTimeout } from "./http.js";
import { blockrunMcpUserAgent } from "./user-agent.js";
import type { StreamChatMessage, StreamChatOptions } from "./chat-stream.js";

/** Wait before the single retry of a 502/503. */
export const FREE_CHAT_RETRY_DELAY_MS = 1_000;

/** A 402 on the free path. Nothing was signed; the message says so. */
export class FreeModelChargedError extends Error {
  readonly statusCode = 402;
  constructor(message: string) {
    super(message);
    this.name = "FreeModelChargedError";
  }
}

/** The atomic USDC amount a 402 asks for, from its header or its JSON body. */
function quotedAmount(resp: Response, body: unknown): string | null {
  const read = (pr: unknown): string | null => {
    const accepts = (pr as { accepts?: unknown } | null)?.accepts;
    if (!Array.isArray(accepts) || accepts.length === 0) return null;
    const first = accepts[0] as { amount?: unknown; maxAmountRequired?: unknown };
    const amount = first.amount ?? first.maxAmountRequired;
    return typeof amount === "string" || typeof amount === "number" ? String(amount) : null;
  };
  const header = resp.headers.get("payment-required");
  if (header) {
    try {
      const fromHeader = read(JSON.parse(Buffer.from(header, "base64").toString("utf8")));
      if (fromHeader !== null) return fromHeader;
    } catch {
      // fall through to the body
    }
  }
  return read(body);
}

function refuse(model: string, resp: Response, body: unknown): never {
  const amount = quotedAmount(resp, body);
  const n = amount !== null && /^\d+$/.test(amount.trim()) ? Number(amount) : NaN;
  const asked = Number.isFinite(n)
    ? n > 0
      ? `$${(n / 1_000_000).toFixed(6)}`
      : "a $0 payment authorization"
    : "a payment";
  throw new FreeModelChargedError(
    `${model} is a free model, but the gateway asked for ${asked} to run it. Refusing to pay on the free path — ` +
      `no payment was signed and no charge was made. Pass a paid model (or a paid mode) to pay for this call.`,
  );
}

function chatBody(model: string, messages: StreamChatMessage[], options: StreamChatOptions | undefined, stream: boolean): Record<string, unknown> {
  // The same wire body LLMClient.chatCompletion / chatCompletionStream build.
  const body: Record<string, unknown> = { model, messages, max_tokens: options?.maxTokens || 1024 };
  if (options?.temperature !== undefined) body.temperature = options.temperature;
  if (options?.responseFormat !== undefined) body.response_format = options.responseFormat;
  if (options?.stop !== undefined) body.stop = options.stop;
  if (stream) body.stream = true;
  return body;
}

export interface UnpaidChatClient {
  chatCompletion(model: string, messages: unknown, options?: StreamChatOptions): Promise<Record<string, unknown>>;
  chatCompletionStream(model: string, messages: unknown, options?: StreamChatOptions): Promise<Response>;
  getSpending(): { totalUsd: number; calls: number };
}

/**
 * A chat client that never pays. `apiBase` is the active wallet gateway
 * (getApiBase(), e.g. https://sol.blockrun.ai/api); `timeoutMs` bounds each
 * request, body included (fetchWithTimeout keeps its timer armed).
 */
export function buildUnpaidChatClient(apiBase: string, timeoutMs: number): UnpaidChatClient {
  const url = `${apiBase}/v1/chat/completions`;
  const send = async (model: string, messages: unknown, options: StreamChatOptions | undefined, stream: boolean): Promise<Response> => {
    const post = () => fetchWithTimeout(url, {
      method: "POST",
      // The MCP's own identifier, the one the global fetch wrapper stamps on
      // every BlockRun request (utils/user-agent.ts) — set here as well so
      // the gateway can attribute free traffic even before that is installed.
      headers: { "Content-Type": "application/json", "User-Agent": blockrunMcpUserAgent() ?? "blockrun-mcp" },
      body: JSON.stringify(chatBody(model, messages as StreamChatMessage[], options, stream)),
    }, timeoutMs);
    let resp = await post();
    // One retry for a 502/503 after ~1s, as the SDK client did on this path.
    // The request is unpaid, so re-sending it can cost nothing.
    if (resp.status === 502 || resp.status === 503) {
      await resp.body?.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, FREE_CHAT_RETRY_DELAY_MS));
      resp = await post();
    }
    if (resp.status === 402) {
      const body = await resp.json().catch(() => null);
      refuse(model, resp, body);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      // The SDK's APIError shape: the status on `statusCode`, the text in the message.
      throw Object.assign(new Error(`API error: ${resp.status}${text ? ` ${text.slice(0, 500)}` : ""}`), { statusCode: resp.status });
    }
    return resp;
  };
  return {
    async chatCompletion(model, messages, options) {
      const resp = await send(model, messages, options, false);
      return await resp.json() as Record<string, unknown>;
    },
    chatCompletionStream(model, messages, options) {
      return send(model, messages, options, true);
    },
    // Nothing is ever paid here, so nothing is ever counted.
    getSpending: () => ({ totalUsd: 0, calls: 0 }),
  };
}
