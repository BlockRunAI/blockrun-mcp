// src/utils/signing-ceiling.ts
//
// The `maxCostPerCall` to build an SDK client with, for the rail in use.
//
// On the wallet rails it is the reservation's ceiling (utils/budget.ts,
// maxCostPerCallFor) — and asking for it HOLDS the budget headroom above the
// estimate until the call releases, so concurrent calls cannot both spend it.
// On the account rail there is no x402: nothing is signed, the SDK ignores the
// option, and the path tools do not even use the client (utils/raw-call.ts
// routes them through api-key-call.ts). Holding headroom there would only
// shrink what concurrent calls may reserve, for no protection at all, so the
// account rail gets the never-pays value and holds nothing.
import { isApiKeyMode } from "./auth.js";
import { MIN_MAX_COST_PER_CALL_USD, type Reservation } from "./budget.js";

export function signingCeiling(gate: Pick<Reservation, "maxCostPerCall">): number {
  return isApiKeyMode() ? MIN_MAX_COST_PER_CALL_USD : gate.maxCostPerCall();
}
