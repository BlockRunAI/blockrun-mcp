// src/utils/http.ts
// Shared fetch helpers for the x402 async tools (music, speech, video, realface).

// The request headers that carry a payment. x402 v2 sends PAYMENT-SIGNATURE;
// X-PAYMENT is the v1 spelling some gateways and SDKs still use.
const PAYMENT_HEADERS = ["payment-signature", "x-payment"];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_PAID_REDIRECTS = 5;

/** True when `headers` carries a payment header, in any of the shapes RequestInit accepts. */
export function carriesPayment(headers: RequestInit["headers"]): boolean {
  if (!headers) return false;
  const h = new Headers(headers);
  return PAYMENT_HEADERS.some((name) => h.has(name));
}

/**
 * A redirect this client refused to follow with a payment header attached.
 * Thrown before anything is sent to the redirect target. `statusCode` is the
 * 3xx the gateway answered with: an ANSWER, so the in-flight tracker
 * (utils/in-flight.ts) does not read it as a request that may have settled.
 */
export class PaidRedirectError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "PaidRedirectError";
    this.statusCode = statusCode;
  }
}

export function isPaidRedirectError(err: unknown): err is PaidRedirectError {
  return (err as { name?: unknown } | null | undefined)?.name === "PaidRedirectError";
}

// fetch() with a hard timeout. The abort timer is unref'd so a pending request
// never keeps the stdio process alive.
//
// We intentionally do NOT clearTimeout once fetch() resolves: fetch() resolves
// when the response HEADERS arrive, and every caller reads the body afterward
// (resp.json()/resp.text()). Leaving the unref'd timer armed means a body that
// stalls after headers is still aborted at timeoutMs — otherwise the read could
// hang with no abort coverage. A late abort() on an already-consumed response is
// a harmless no-op, and the unref'd timer never holds the event loop open.
//
// REDIRECTS ON A PAID REQUEST. fetch follows redirects by default, and Node's
// fetch (undici) strips only Authorization/Cookie on a cross-origin hop — it
// KEEPS PAYMENT-SIGNATURE and X-PAYMENT. So a gateway route (or anything in
// front of it) that answered a signed submit or a paid poll with a 3xx to
// another host handed that host a live, settleable payment authorization. A
// request carrying a payment header therefore follows redirects by hand:
// same-origin hops are followed (the gateway answers a trailing slash with a
// same-origin 308, and a blanket redirect:"error" would break that), and a
// cross-origin hop is refused before anything is sent there. For a POST only
// 307/308 are followed — they keep the method and body; a 301/302/303 would
// turn the paid POST into a GET this client did not sign for, so it is refused
// too. Every hop shares the one timeout. Requests without a payment header are
// unchanged.
export async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  id.unref?.();
  if (!carriesPayment(options.headers)) {
    return await fetch(url, { ...options, signal: controller.signal });
  }
  return await fetchPaidSameOrigin(url, options, controller.signal);
}

async function discard(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

async function fetchPaidSameOrigin(url: string, options: RequestInit, signal: AbortSignal): Promise<Response> {
  const origin = new URL(url).origin;
  const method = (options.method ?? "GET").toUpperCase();
  let current = url;
  for (let hop = 0; ; hop++) {
    const resp = await fetch(current, { ...options, redirect: "manual", signal });
    if (!REDIRECT_STATUSES.has(resp.status)) return resp;
    const location = resp.headers.get("location");
    // A 3xx with nowhere to go is the gateway's answer, like any other status.
    if (!location) return resp;
    const next = new URL(location, current);
    await discard(resp);
    if (next.origin !== origin) {
      throw new PaidRedirectError(
        `Refusing to follow a ${resp.status} redirect from ${origin} to ${next.origin} with a payment header attached; ` +
          `nothing was sent to ${next.origin}.`,
        resp.status,
      );
    }
    if (method !== "GET" && method !== "HEAD" && resp.status !== 307 && resp.status !== 308) {
      throw new PaidRedirectError(
        `Refusing to follow a ${resp.status} redirect on a paid ${method}: it would re-send the payment header on a GET this client did not sign for.`,
        resp.status,
      );
    }
    if (hop >= MAX_PAID_REDIRECTS) {
      throw new PaidRedirectError(`Refusing to follow more than ${MAX_PAID_REDIRECTS} redirects on a request carrying a payment header.`, resp.status);
    }
    current = next.href;
  }
}

// True when an error came from a request timing out / being aborted. Checks the
// DOMException name (AbortError from controller.abort(), TimeoutError from
// AbortSignal.timeout()) first, then falls back to message substrings for the
// custom "did not complete within" errors our polling loops throw.
export function isTimeoutError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("abort") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("did not complete within")
  );
}
