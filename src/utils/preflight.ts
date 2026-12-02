// src/utils/preflight.ts
//
// The part of a paid tool's handler that runs BEFORE its budget gate: the
// refusals it answers without spending anything, and the estimate it then
// reserves. Each paid tool exports its preflight as a pure function of its
// (schema-parsed) arguments and the active rail, and its handler calls it —
// so blockrun_quote, which calls the same function, reports exactly what the
// handler would reserve, or exactly why it would refuse.

/**
 * `ok: false` — the handler refuses these args before reserving anything;
 * `reason` is the message it hands to formatError. `ok: true` — it reserves
 * `usd`, plus whatever normalised values the handler goes on to send.
 */
export type Preflight<T extends object = object> =
  | { ok: false; reason: string }
  | ({ ok: true; usd: number } & T);
