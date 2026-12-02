// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Two things this file pins, both of which cost real money when wrong:
//
//  1. estimateVideoCost must reserve the CHARGE. Every expected value below was
//     read off a LIVE 402 on 2026-08-07 (`npm run verify:prices`, which probes
//     for free), not derived from the same constants the estimator uses — a test
//     that recomputes the formula would have passed happily while all nine video
//     models under-reserved by the missing 5% margin.
//
//  2. The client-side capability gates. Seedance 2.5 doubles the length ceiling
//     (30s) but drops to 720p and supports neither RealFace nor first/last-frame.
//     token360 bills the resolution tier it was ASKED for even when it silently
//     downscales, so a wrong "yes" here is a charge for output you didn't get.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";
import { pollTimeoutFor } from "../src/utils/poll.js";

// Model/parameter tests are offline; DNS policy is exercised in video-money-path.
mock.module("../src/utils/ssrf.js", { namedExports: { isBlockedFetchHostResolved: async () => false } });

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

// fetch is mocked to a SENTINEL throw rather than left unmocked. Every case here
// must be rejected before the network; a regressed gate then surfaces as the
// sentinel in the error text (asserted in errorText) instead of a real outbound
// POST to the paid endpoint. Leaving it unmocked had the same fail-loud property
// but made the suite network-bound — and made the "accepted" cases unwritable,
// which is exactly how the 30s window below went untested.
const sent: Array<Record<string, unknown>> = [];
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (_url: string, init?: { body?: string }) => {
      if (init?.body) sent.push(JSON.parse(init.body));
      throw new Error("NETWORK_ESCAPE");
    },
    isTimeoutError: () => false,
  },
});
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    apiBaseFor: (r: string) => (r === "account" ? "https://api.blockrun.ai" : r === "solana" ? "https://sol.blockrun.ai/api" : r === "arc" ? "https://arc.blockrun.ai/api" : "https://blockrun.ai/api"),
    getApiBase: () => "https://blockrun.ai/api",
    resolveGatewayUrl: (u: string) => (u.startsWith("http") ? u : `https://blockrun.ai/api${u.startsWith("/api/") ? u.slice(4) : u}`),

    getChain: () => "base",
    getOrCreateWalletKey: () => TEST_KEY,
    getWalletInfo: async () => ({ address: "0xTEST" }),
  },
});

const {
  registerVideoTool,
  estimateVideoCost,
  SEEDANCE_RESOLUTIONS,
  VIDEO_TOTAL_BUDGET_MS,
  VIDEO_POLL_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  VIDEO_PAYMENT_AUTH_SECONDS,
} = await import("../src/tools/video.js");

function makeHarness() {
  let handler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
  let config: any;
  const server = {
    registerTool: (_n: string, c: unknown, h: any) => { handler = h; config = c; },
    server: { getClientCapabilities: () => ({}) },
  } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  registerVideoTool(server, budget);
  return { call: (args: Record<string, unknown>) => handler!(args), config, budget };
}

async function errorText(args: Record<string, unknown>) {
  const res = await makeHarness().call(args);
  assert.equal(res.isError, true, `expected a rejection for ${JSON.stringify(args)}`);
  const text = res.content.map((c: any) => c.text).join("\n");
  assert.doesNotMatch(text, /NETWORK_ESCAPE/, `gate regressed — ${JSON.stringify(args)} reached the network`);
  return text;
}

/**
 * Let a call run all the way to the (mocked) network and return the JSON body it
 * would have POSTed. Asserting the estimate only proves what we RESERVE; this
 * proves what we SEND — the two diverge exactly where a parameter is supposed to
 * be dropped rather than forwarded.
 */
async function bodySentFor(args: Record<string, unknown>) {
  sent.length = 0;
  await makeHarness().call(args);
  assert.equal(sent.length, 1, `expected exactly one request for ${JSON.stringify(args)}`);
  return sent[0];
}

/**
 * Drive the handler for a case that must be ACCEPTED by the client-side gates,
 * and return the reserved estimate. A tiny budget makes the budget gate — which
 * sits after every guard and before any network call — report the number it was
 * asked to reserve, so "this combination is allowed, and for this much" is one
 * assertion. Without this, only rejections were testable.
 */
async function reservedFor(args: Record<string, unknown>) {
  const h = makeHarness();
  h.budget.limit = 0.0001;
  const res = await h.call(args);
  const text = res.content.map((c: any) => c.text).join("\n");
  assert.equal(res.isError, true, "expected the budget gate to stop this, not a guard");
  assert.doesNotMatch(text, /NETWORK_ESCAPE/, "must not reach the network");
  assert.match(text, /budget/i, `a guard rejected an allowed combination: ${text}`);
  // Return the ESTIMATE specifically. The message opens with the limit and the
  // remaining balance, so a bare /\$[\d.]+/ matches "$0.0001" on every call and
  // any price assertion built on it passes no matter what was reserved.
  const estimate = /next call estimated (\$[\d.]+)/.exec(text);
  assert.ok(estimate, `no estimate in budget message: ${text}`);
  return { text, estimate: estimate[1] };
}

// The residual is the repo-wide TRANSACTION_FEE_USD (0.002) still sitting above
// the gateway's current 0.001 fee — an over-reserve, the safe direction, and the
// subject of a separate sweep. Assert we never fall BELOW the live charge.
const LIVE_CHARGE: Array<[string, number | undefined, string | undefined, number]> = [
  // grok lost its 5% margin between 08-07 and 08-13: 0.05 x 8 + 0.001 = $0.401
  // exactly, where the margin would give $0.421001.
  ["xai/grok-imagine-video", undefined, undefined, 0.401],
  // Seedance rows re-probed on Base 2026-12-02, after the gateway removed the
  // 5% media markup (blockrun 87192b87, PF-11). Their 2026-08-07..12 values
  // carried it; Arc still charges exactly those (ARC_LIVE_CHARGE below).
  ["bytedance/seedance-1.5-pro", undefined, undefined, 0.338063],
  ["bytedance/seedance-1.5-pro", 12, undefined, 0.809951],
  ["bytedance/seedance-1.5-pro", undefined, "480p", 0.169532],
  ["bytedance/seedance-2.0-mini", undefined, undefined, 0.380575],
  ["bytedance/seedance-2.0-mini", 15, undefined, 1.139725],
  ["bytedance/seedance-2.0-mini", undefined, "480p", 0.190788],
  ["bytedance/seedance-2.0-fast", undefined, undefined, 0.78748],
  ["bytedance/seedance-2.0", undefined, undefined, 1.08241],
  ["bytedance/seedance-2.0", 15, undefined, 3.245228],
  ["bytedance/seedance-2.0", undefined, "1080p", 2.434171],
  ["bytedance/seedance-2.0", undefined, "4K", 9.733683],
  ["bytedance/seedance-2.5", undefined, undefined, 1.503738],
  ["bytedance/seedance-2.5", 30, undefined, 9.017425],
];

test("estimateVideoCost never reserves less than the gateway charged (live 402, Base, 2026-12-02)", () => {
  for (const [model, seconds, resolution, charged] of LIVE_CHARGE) {
    const reserved = estimateVideoCost(model, seconds, resolution);
    assert.ok(
      reserved >= charged,
      `${model} ${seconds ?? "default"}s ${resolution ?? "720p"}: reserved ${reserved} < charged ${charged}`,
    );
    // ...and never by more than the known fee gap, so a stale rate can't hide
    // behind a generous cushion.
    assert.ok(
      reserved - charged <= 0.0011,
      `${model} ${seconds ?? "default"}s ${resolution ?? "720p"}: over-reserves by ${reserved - charged}`,
    );
  }
});

// Arc was outside the 2026-11-30 markup removal (the owner named Base and
// Solana) and still quotes Seedance at token cost x 1.05 + $0.001: these are
// the pre-removal Base figures, and the unpaid Arc 402s of 2026-12-02 match
// them to the micro. The reserve takes the rail (utils/media-markup.ts).
const ARC_LIVE_CHARGE: Array<[string, number | undefined, string | undefined, number]> = [
  ["bytedance/seedance-1.5-pro", undefined, undefined, 0.354916],
  ["bytedance/seedance-1.5-pro", 12, undefined, 0.850398],
  ["bytedance/seedance-1.5-pro", undefined, "480p", 0.177958],
  ["bytedance/seedance-2.0-mini", undefined, undefined, 0.399554],
  ["bytedance/seedance-2.0-mini", 15, undefined, 1.196662],
  ["bytedance/seedance-2.0-mini", undefined, "480p", 0.200277],
  ["bytedance/seedance-2.0-fast", undefined, undefined, 0.826804],
  ["bytedance/seedance-2.0", undefined, undefined, 1.13648],
  ["bytedance/seedance-2.0", 15, undefined, 3.407439],
  ["bytedance/seedance-2.0", undefined, "1080p", 2.55583],
  ["bytedance/seedance-2.0", undefined, "4K", 10.220317],
  ["bytedance/seedance-2.5", undefined, undefined, 1.578875],
  ["bytedance/seedance-2.5", 30, undefined, 9.468246],
];

test("on Arc the Seedance reserve keeps the 5% media markup Arc still charges", () => {
  for (const [model, seconds, resolution, charged] of ARC_LIVE_CHARGE) {
    const reserved = estimateVideoCost(model, seconds, resolution, {}, "arc");
    assert.ok(reserved >= charged, `Arc ${model} ${seconds ?? "default"}s ${resolution ?? "720p"}: reserved ${reserved} < charged ${charged}`);
    assert.ok(reserved - charged <= 0.0011, `Arc ${model} ${seconds ?? "default"}s ${resolution ?? "720p"}: over-reserves by ${reserved - charged}`);
  }
  // Grok never carried the markup (since 2026-08-13), on any rail.
  assert.equal(estimateVideoCost("xai/grok-imagine-video", 8, undefined, {}, "arc"), estimateVideoCost("xai/grok-imagine-video", 8));
});

test("image input is not discounted — the HANDLER reserves the same either way", async () => {
  // The old table gave Seedance 2.0 image jobs a 0.183/s "image tier" that does
  // not exist upstream (only video-to-video is cheaper), so image calls passed a
  // gate 40% too low. Live-confirmed 2026-08-07: the gateway quoted $1.13648 for
  // seedance-2.0 5s with AND without image_url ($1.08241 since the 5% markup
  // came off on 2026-11-30). The bug lived in the handler, so
  // assert there — a unit call to estimateVideoCost cannot see image input at all.
  const { estimate: t2v } = await reservedFor({ prompt: "a cube", model: "bytedance/seedance-2.0", duration_seconds: 5 });
  assert.equal(t2v, "$1.08");
  for (const extra of [{ image_url: "https://example.com/a.png" }, { real_face_asset_id: "ta_abc123" }]) {
    const { estimate } = await reservedFor({ prompt: "a cube", model: "bytedance/seedance-2.0", duration_seconds: 5, ...extra });
    assert.equal(estimate, t2v, `image input changed the reserve (${JSON.stringify(extra)})`);
  }
  assert.equal(estimateVideoCost("bytedance/seedance-2.0", 5), 1.08341);
});

test("seedance-2.5 is offered as a model", () => {
  const { config } = makeHarness();
  // Ask the schema, not its internals: zod's private shape moves between majors.
  assert.equal(config.inputSchema.model.parse("bytedance/seedance-2.5"), "bytedance/seedance-2.5");
  assert.throws(() => config.inputSchema.model.parse("bytedance/seedance-9.9"));
});

test("seedance-2.5 rejects RealFace assets before paying", async () => {
  const text = await errorText({
    prompt: "a person waving",
    model: "bytedance/seedance-2.5",
    real_face_asset_id: "ta_abc123",
  });
  assert.match(text, /does not support RealFace/);
  assert.match(text, /seedance-2\.0/);
});

test("seedance-2.5 accepts first-and-last-frame interpolation", async () => {
  const body = await bodySentFor({ prompt: "a cube", model: "bytedance/seedance-2.5", image_url: "https://example.com/a.png", last_frame_url: "https://example.com/b.png", output_format: "mov" });
  assert.equal(body.last_frame_url, "https://example.com/b.png");
  assert.equal(body.output_format, "mov");
});

test("first-and-last-frame rejects its two invalid combinations", async () => {
  assert.match(
    await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0", last_frame_url: "https://example.com/b.png" }),
    /requires image_url as the first frame/,
  );
  // NOTE: video.ts's third last_frame_url guard ("cannot be combined with
  // real_face_asset_id") is unreachable. Reaching it needs last_frame_url +
  // real_face_asset_id + image_url, and the RealFace block above rejects
  // image_url + real_face_asset_id first. Left in place as defence in depth
  // against a future reorder; pinned here so the real message is the one tested.
  assert.match(
    await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0", image_url: "https://example.com/a.png", last_frame_url: "https://example.com/b.png", real_face_asset_id: "ta_abc123" }),
    /Pass exactly one of real_face_asset_id or image_url/,
  );
});

test("seedance-2.5 caps at 720p — 1080p is refused, not silently billed", async () => {
  const text = await errorText({ prompt: "a cube", model: "bytedance/seedance-2.5", resolution: "1080p" });
  assert.match(text, /caps at 720p/);
  assert.match(text, /seedance-2\.0/);
});

test("4K is refused on every model but seedance-2.0 — and 2.0 keeps it", async () => {
  for (const m of ["bytedance/seedance-2.0-fast", "bytedance/seedance-2.0-mini", "bytedance/seedance-1.5-pro", "bytedance/seedance-2.5"]) {
    assert.match(await errorText({ prompt: "a cube", model: m, resolution: "4K" }), /does not render 4K/, m);
  }
  // The other half, which had no coverage: narrowing the guard to reject 4K
  // everywhere would kill the flagship path and used to leave the suite green.
  const { text, estimate } = await reservedFor({ prompt: "a cube", model: "bytedance/seedance-2.0", resolution: "4K" });
  assert.equal(estimate, "$9.73", `4K must reserve the 9x factor: ${text}`);
});

test("off-schema resolutions are refused per model, in BOTH modes — with reachable inputs", async () => {
  // The load-bearing cases use ENUM-VALID values (1080p, 4K): a revert that
  // re-adds an image-conditioned wider set expressed in enum values is the
  // production-reachable "bill the tier, render 720p" trap, and mutation
  // testing showed the old 360p-only version missed it entirely.
  for (const args of [{}, { image_url: "https://example.com/a.png" }]) {
    assert.match(await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0-fast", resolution: "1080p", ...args }), /does not render 1080p/);
    assert.match(await errorText({ prompt: "a cube", model: "bytedance/seedance-2.5", resolution: "1080p", ...args }), /does not render 1080p/);
    assert.match(await errorText({ prompt: "a cube", model: "bytedance/seedance-1.5-pro", resolution: "4K", ...args }), /does not render 4K/);
  }
  // The 2.0-fast note must point somewhere REAL. Anchored on the note's own
  // phrasing — a bare /seedance-2\.0/ was self-matching ("seedance-2.0-fast"
  // contains it), the fourth vacuous assertion this file has grown.
  const fast = await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0-fast", resolution: "1080p" });
  assert.match(fast, /for 1080p use bytedance\/seedance-1\.5-pro/);
  // Defense-in-depth only: 360p left the zod enum in this release, so real MCP
  // callers get the enum error and never reach this guard message — the direct
  // handler call here pins the backstop for unvalidated invocation paths.
  assert.match(
    await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0", resolution: "360p" }),
    /does not render 360p/,
  );
});

test("every schema-listed (model, resolution) pair is ACCEPTED — the whole table, positively", async () => {
  // Mutation testing proved the acceptance side was silently revertible:
  // emptying 2.0-fast's set left the suite green. The expected pairs are
  // HARDCODED here — iterating the exported table would test the mutation
  // against itself (a first draft of this test did exactly that and the same
  // two mutations still passed). This literal map IS the spec: token360's
  // published parameter schema, verified live 2026-08-07; 2.0-mini added
  // 2026-08-12 from the gateway registry's 2026-08-11 probe (480p/720p only)
  // and pinned against the live 402 the same day.
  const EXPECTED: Record<string, string[]> = {
    "bytedance/seedance-1.5-pro": ["480p", "720p", "1080p"],
    "bytedance/seedance-2.0-mini": ["480p", "720p"],
    "bytedance/seedance-2.0-fast": ["480p", "720p"],
    "bytedance/seedance-2.0": ["480p", "720p", "1080p", "4K"],
    "bytedance/seedance-2.5": ["480p", "720p"],
  };
  // The shipped table must equal the spec exactly — both directions.
  assert.deepEqual(
    Object.fromEntries(Object.entries(SEEDANCE_RESOLUTIONS).map(([m, s]) => [m, [...s.resolutions].sort()])),
    Object.fromEntries(Object.entries(EXPECTED).map(([m, r]) => [m, [...r].sort()])),
  );
  for (const [model, resolutions] of Object.entries(EXPECTED)) {
    for (const resolution of resolutions) {
      const { text } = await reservedFor({ prompt: "a cube", model, resolution });
      assert.doesNotMatch(text, /does not render/, `${model} must accept ${resolution}`);
      // Every accepted resolution must also be expressible by real callers and
      // priced by a real factor (estimateVideoCost throws on a missing one).
      assert.equal(makeHarness().config.inputSchema.resolution.parse(resolution), resolution);
      estimateVideoCost(model, 5, resolution);
    }
  }
});

// azure/sora-2 was retired on 2026-11-02: both gateways answer it with a 400
// model_retired. It must not be OFFERED (the schema enum is what an agent
// picks from), and a caller still sending it — a cached schema, a saved
// workflow, a direct invocation that skips the enum — must be refused before
// any budget is reserved or quote requested, with a replacement named.
test("retired azure/sora-2 is not offered, and is refused before any network with a replacement", async () => {
  const { config } = makeHarness();
  assert.equal(config.inputSchema.model.safeParse("azure/sora-2").success, false, "the enum must not offer sora");
  assert.doesNotMatch(config.description, /sora/i, "the description must not offer sora");
  sent.length = 0;
  // errorText also asserts the mocked network was never reached.
  const text = await errorText({ prompt: "a cube", model: "azure/sora-2", duration_seconds: 4 });
  assert.match(text, /retired on 2026-11-02/);
  assert.match(text, /xai\/grok-imagine-video-1\.5/);
  assert.match(text, /No payment was taken/);
  assert.equal(sent.length, 0, "a retired model must not send a request");
  assert.throws(() => estimateVideoCost("azure/sora-2", 4), /retired on 2026-11-02/);
});

test("Seedance still gets resolution forwarded", async () => {
  const seedance = await bodySentFor({ prompt: "a cube", model: "bytedance/seedance-2.0", resolution: "1080p" });
  assert.equal(seedance.resolution, "1080p");
});

test("every resolution the schema accepts has a token factor — no silent 1x", () => {
  // `?? 1` used to price an unlisted tier at the 720p rate: a 9x under-reserve on
  // the most expensive call this server makes. It throws now; this pins that the
  // enum and the factor table cannot drift apart in the first place.
  const { config } = makeHarness();
  const base = estimateVideoCost("bytedance/seedance-2.0", 5, "720p");
  for (const r of ["480p", "720p", "1080p", "4K"]) {
    assert.equal(config.inputSchema.resolution.parse(r), r, `${r} must be in the enum`);
    if (r === "720p") continue;
    assert.notEqual(estimateVideoCost("bytedance/seedance-2.0", 5, r), base, `${r} prices at the 720p factor`);
  }
  assert.throws(() => estimateVideoCost("bytedance/seedance-2.0", 5, "8K"), /No token factor/);
  assert.throws(() => estimateVideoCost("bytedance/seedance-9.9", 5), /No price for video model/);
});

test("seedance-2.5 ACCEPTS 30s — the headline capability, asserted positively", async () => {
  // The previous version of this test called with 31 (out of range) and asserted
  // a regex that could not match under any implementation. Mutating the window
  // back to 4-15s left the whole suite green — the feature was silently
  // revertible. This asserts the accepted side, and pins the reserved price so a
  // 30s clip cannot quietly be reserved at the 5s default either.
  const { text, estimate } = await reservedFor({ prompt: "a cube", model: "bytedance/seedance-2.5", duration_seconds: 30 });
  assert.doesNotMatch(text, /supports 4-30s/, "30s must clear the duration window");
  // $9.02 on Base since the 5% markup came off (2026-11-30); it was $9.47.
  assert.equal(estimate, "$9.02", `reserved the 30s price, not the 5s default: ${text}`);
});

test("video polling allows slow 30s jobs while staying inside payment authorization", () => {
  // The capability this budget exists to buy: production Seedance 2.5 30s jobs
  // measured at 479s, 400s, and 275s. The slowest must fit with room to spare.
  const SLOWEST_OBSERVED_MS = 479_000;
  assert.ok(
    VIDEO_TOTAL_BUDGET_MS > SLOWEST_OBSERVED_MS,
    `budget ${VIDEO_TOTAL_BUDGET_MS}ms must clear the slowest observed job (${SLOWEST_OBSERVED_MS}ms)`,
  );

  // The invariant on the other side. Worst-case wall time is bounded by the
  // budget itself ONLY because the poll loop clamps its last request to the
  // remaining budget; a poll left in flight past validBefore fails settlement
  // for a video that actually generated. Derive the authorization window from
  // the constant the request sends rather than restating 600 as a literal.
  const authMs = VIDEO_PAYMENT_AUTH_SECONDS * 1000;
  const MARGIN_MS = 60_000;
  assert.ok(
    VIDEO_TOTAL_BUDGET_MS + MARGIN_MS <= authMs,
    `budget ${VIDEO_TOTAL_BUDGET_MS}ms + ${MARGIN_MS}ms margin must fit the ${authMs}ms authorization`,
  );

  // The clamp is load-bearing, not cosmetic: unclamped, the real worst case is
  // budget + interval + poll timeout, which overruns the authorization. Stated
  // with the interval included, because that is the actual worst case — a poll
  // is ENTERED after the sleep, so the sleep is part of the overrun. (Written
  // as > authMs against a 90s poll timeout, where the timeout alone cleared it;
  // at the gateway route's own 60s cap it is the interval that carries the
  // margin, which is exactly why the clamp cannot be dropped.)
  assert.ok(
    VIDEO_TOTAL_BUDGET_MS + POLL_INTERVAL_MS + VIDEO_POLL_TIMEOUT_MS > authMs,
    "unclamped worst case would overrun the authorization — do not remove pollTimeoutFor",
  );
});

test("the last poll is clamped to the remaining budget, never left in flight past the deadline", () => {
  const start = 1_000_000;
  const deadline = start + VIDEO_TOTAL_BUDGET_MS;

  // Early in the window there is plenty of budget: full poll timeout.
  assert.equal(pollTimeoutFor(deadline, start, VIDEO_POLL_TIMEOUT_MS), VIDEO_POLL_TIMEOUT_MS);
  assert.equal(pollTimeoutFor(deadline, deadline - VIDEO_POLL_TIMEOUT_MS, VIDEO_POLL_TIMEOUT_MS), VIDEO_POLL_TIMEOUT_MS);

  // The case that motivated this: a poll entered just under the wire. Before
  // the clamp it got the full 90s and stayed in flight ~90s past the deadline;
  // now it gets exactly what is left.
  assert.equal(pollTimeoutFor(deadline, deadline - 1_000, VIDEO_POLL_TIMEOUT_MS), 1_000);
  assert.equal(pollTimeoutFor(deadline, deadline - 1, VIDEO_POLL_TIMEOUT_MS), 1);

  // Budget spent -> 0, which the loop treats as "stop" rather than issuing a
  // request that cannot finish in time.
  assert.equal(pollTimeoutFor(deadline, deadline, VIDEO_POLL_TIMEOUT_MS), 0);
  assert.equal(pollTimeoutFor(deadline, deadline + 5_000, VIDEO_POLL_TIMEOUT_MS), 0);

  // The property that actually matters, swept across the whole window: a poll
  // started at any reachable instant finishes on or before the deadline.
  for (let elapsed = 0; elapsed <= VIDEO_TOTAL_BUDGET_MS; elapsed += 4_999) {
    const now = start + elapsed;
    const t = pollTimeoutFor(deadline, now, VIDEO_POLL_TIMEOUT_MS);
    assert.ok(now + t <= deadline, `poll started at +${elapsed}ms would finish past the deadline`);
  }
});

test("durations outside each model's window are refused, both ends", async () => {
  // Upper bound, and the pointer to the model that can go longer.
  const over = await errorText({ prompt: "a cube", model: "bytedance/seedance-2.0", duration_seconds: 30 });
  assert.match(over, /supports 4-15s/);
  assert.match(over, /seedance-2\.5/);
  assert.match(
    await errorText({ prompt: "a cube", model: "bytedance/seedance-2.5", duration_seconds: 31 }),
    /bytedance\/seedance-2\.5 supports 4-30s — got duration_seconds=31/,
  );
  // Lower bound — every Seedance floor is 4s, and this half had no coverage at
  // all: deleting `billedSeconds < range.min ||` used to leave the suite green.
  for (const m of ["bytedance/seedance-1.5-pro", "bytedance/seedance-2.0", "bytedance/seedance-2.5"]) {
    assert.match(await errorText({ prompt: "a cube", model: m, duration_seconds: 3 }), /supports 4-\d+s — got duration_seconds=3/, m);
  }
  assert.match(await errorText({ prompt: "a cube", model: "xai/grok-imagine-video", duration_seconds: 16 }), /supports 1-15s/);
});

// ── xai/grok-imagine-video honours `resolution`, and is NOT margin-priced ──
//
// The schema accepted resolution for every model but the handler forwarded it
// only for Seedance, so a caller asking grok for 720p silently got 480p and was
// billed for 480p, while both the enum and the returned text implied otherwise.
// Live unpaid 402 probes, 2026-08-13:
//
//   grok default (no resolution)  8s  -> 401000 micro   ($0.05/s)
//   grok 480p                     8s  -> 401000
//   grok 720p                     8s  -> 561000         ($0.07/s)
//   grok 480p                    15s  -> 751000
//   grok 720p                    15s  -> 1051000
//   grok 1080p / 4K                   -> no 402 (rejected upstream)
//
// Those numbers also show grok carries NO margin any more: 0.05 x 15 + 0.001 =
// $0.751 exactly, where VIDEO_MARGIN would make it $0.7885. Sora (retired
// 2026-11-02) still did, so the two per-second models stopped sharing a
// formula. Forwarding resolution WITHOUT
// this rate split would have under-reserved 720p by 1.33x.
const GROK_LIVE: Array<[number | undefined, string | undefined, number]> = [
  [undefined, undefined, 0.401],
  [undefined, "480p", 0.401],
  [undefined, "720p", 0.561],
  [15, "480p", 0.751],
  [15, "720p", 1.051],
  [1, "720p", 0.071001],
];

test("estimateVideoCost covers grok at both resolutions without over-reserving", () => {
  for (const [seconds, resolution, charged] of GROK_LIVE) {
    const reserved = estimateVideoCost("xai/grok-imagine-video", seconds, resolution);
    assert.ok(reserved >= charged, `grok ${seconds ?? "default"}s ${resolution ?? "default"}: ${reserved} < ${charged}`);
    assert.ok(reserved <= charged + 0.003, `grok ${seconds ?? "default"}s ${resolution ?? "default"}: ${reserved} too far above ${charged}`);
  }
});

// grok-imagine-video-1.5, live Base 402s 2026-10-20 (unpaid): per-second rate
// x duration + $0.001 surcharge + $0.001 fee, no margin — the estimator lands
// on the charge exactly.
const GROK15_LIVE: Array<[number | undefined, string | undefined, number]> = [
  [undefined, undefined, 0.642],
  [undefined, "720p", 1.122],
  [undefined, "1080p", 2.002],
  [15, "1080p", 3.752],
];

test("estimateVideoCost covers grok-imagine-video-1.5 at every tier it renders", () => {
  for (const [seconds, resolution, charged] of GROK15_LIVE) {
    const reserved = estimateVideoCost("xai/grok-imagine-video-1.5", seconds, resolution);
    assert.ok(reserved >= charged, `grok-1.5 ${seconds ?? "default"}s ${resolution ?? "default"}: ${reserved} < ${charged}`);
    assert.ok(reserved <= charged + 0.003, `grok-1.5 ${seconds ?? "default"}s ${resolution ?? "default"}: ${reserved} too far above ${charged}`);
  }
  assert.throws(() => estimateVideoCost("xai/grok-imagine-video-1.5", 8, "4K"), /does not render/);
});

test("grok-imagine-video-1.5 takes 1080p but refuses 4K before paying", async () => {
  assert.match(await errorText({ prompt: "a cube", model: "xai/grok-imagine-video-1.5", resolution: "4K" }), /does not render/);
  const body = await bodySentFor({ prompt: "a cube", model: "xai/grok-imagine-video-1.5", resolution: "1080p" });
  assert.equal(body.resolution, "1080p");
});

test("grok refuses the resolutions the gateway rejects, before paying", async () => {
  for (const resolution of ["1080p", "4K"]) {
    const text = await errorText({ prompt: "a cube", model: "xai/grok-imagine-video", resolution });
    assert.match(text, /does not render/, resolution);
  }
});

test("grok's resolution reaches the request body — the whole point of accepting it", async () => {
  const body = await bodySentFor({ prompt: "a cube", model: "xai/grok-imagine-video", resolution: "720p" });
  assert.equal(body.resolution, "720p");
});


// This suite runs on the WALLET rail, which is where reference media is refused
// — both gateways answer any reference_* field with a 400 before quoting, so
// the tool refuses it first and names the rail that serves it. The forwarding,
// pricing and per-guard behaviour all live on the account rail and are pinned
// in video-reference-media.test.ts.
test("reference media is refused on the wallet rail and points at the account rail", async () => {
  for (const args of [
    { reference_image_urls: ["https://example.com/person.png"] },
    { reference_videos: [{ url: "https://example.com/motion.mp4" }] },
    { reference_audios: [{ url: "https://example.com/music.mp3" }] },
  ]) {
    const text = await errorText({ prompt: "test", model: "bytedance/seedance-2.0", ...args });
    assert.match(text, /account rail/);
    assert.match(text, /api\.blockrun\.ai/);
  }
});

test("a reference clip on 2.0 is reserved at its 15.2s ceiling, not at the output duration", async () => {
  // The count-based term this replaced priced the clip as if it were as long as
  // the render, which under-reserved 2-3.2x. Assert the property, not a literal:
  // the surcharge does not move with the output length.
  // Priced on the account rail: reference media is served nowhere else, and
  // that rail still carries the 5% media markup (utils/media-markup.ts).
  const m = "bytedance/seedance-2.0";
  const plain = estimateVideoCost(m, 5, "720p", {}, "account");
  const withClip = estimateVideoCost(m, 5, "720p", { videos: 1 }, "account");
  assert.ok(withClip - plain > 3.4, `one 15.2s clip on 2.0 costs ~$3.44, got ${withClip - plain}`);
  assert.ok(
    Math.abs((estimateVideoCost(m, 15, "720p", { videos: 1 }, "account") - estimateVideoCost(m, 15, "720p", {}, "account")) - (withClip - plain)) < 1e-6,
    "the reference surcharge must not scale with the render duration",
  );
});


test("1.5 camera and seed controls preserve false and zero", async () => {
  const body = await bodySentFor({ prompt: "test", model: "bytedance/seedance-1.5-pro", seed: 0, camera_fixed: false, watermark: false, safety_identifier: "end-user-42" });
  assert.equal(body.seed, 0);
  assert.equal(body.camera_fixed, false);
  assert.equal(body.watermark, false);
  // Sent by the old test but never asserted, so a dropped passthrough was free.
  assert.equal(body.safety_identifier, "end-user-42");
});

test("first-and-last-frame names every model that supports it, 2.5 included", async () => {
  // The rejection text is what steers the retry, and it was hand-maintained
  // separately from FIRST_LAST_FRAME_MODELS — so when 2.5 joined the set, the
  // message kept sending callers to the four older models.
  for (const model of ["xai/grok-imagine-video"]) {
    const text = await errorText({ prompt: "a cube", model, image_url: "https://example.com/a.png", last_frame_url: "https://example.com/b.png" });
    assert.match(text, /does not support first-and-last-frame interpolation/);
    assert.match(text, /seedance-2\.5/, `${model}: the message must list 2.5 now that it is in the set`);
  }
});
