// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_video / blockrun_music answer with a job handle when the job
// outlives the tool call's wait window, and blockrun_jobs collects it
// (utils/jobs.ts). Many MCP clients abandon a tool call after ~60s while the
// job keeps running here — on Base the completing poll SETTLES the payment —
// so before this the result of a paid job could be thrown away.
//
// What must hold, and is pinned here through the REAL handlers with the
// network scripted (no live calls, nothing signed for real):
//   - a job collected through blockrun_jobs returns exactly what the blocking
//     call returns today, with the same ledger effect, on every rail and on
//     the give-up / failed / billed-at-submit paths;
//   - the reservation is held while pending and released exactly once;
//   - reading a job never books (concurrent reads included);
//   - a pending answer never claims an unobserved charge and never says "no
//     charge" while one may be in flight;
//   - a confirm-dialog decline returns at once and registers nothing, and the
//     dialog's time is not on the wait clock;
//   - nothing the background task throws becomes an unhandled rejection.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";

// Read by utils/confirm-spend.ts at import time. With it on, every call asks —
// but only a server that advertises elicitation can be asked, and the default
// harness below does not, so only the decline/dialog tests ever see a dialog.
process.env.BLOCKRUN_CONFIRM_SPEND = "on";

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

function headers(map: Record<string, string> = {}) {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) lower[k.toLowerCase()] = v;
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Scriptable fetch: every call shifts one step; a step may return a promise the
// test resolves later, which holds a paid request "in flight" for as long as
// the test wants. Empty script = the test expected NO network call.
let script: Array<() => unknown> = [];
let fetchCalls = 0;
let fetchLog: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (url: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
      fetchCalls++;
      fetchLog.push({ url, method: init.method ?? "GET", headers: init.headers ?? {} });
      const next = script.shift();
      if (!next) throw new Error("UNEXPECTED_NETWORK_CALL");
      return next();
    },
    // The real predicate, restated (as in video-money-path.test.ts).
    isTimeoutError: (err: unknown) => {
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError" || name === "TimeoutError") return true;
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      return msg.includes("abort") || msg.includes("timeout") || msg.includes("timed out") || msg.includes("did not complete within");
    },
  },
});

const realNow = Date.now;
let clockOffset = 0;
mock.method(Date, "now", () => realNow() + clockOffset);

let chain: "base" | "solana" = "base";
const account = () => Boolean(process.env.BLOCKRUN_API_KEY);
const liveBase = () => (account() ? "https://api.blockrun.ai" : chain === "solana" ? "https://sol.blockrun.ai/api" : "https://blockrun.ai/api");
mock.module("../src/utils/wallet.js", {
  namedExports: {
    existingWalletAddress: async (c?: string) => (c === "solana" ? "So1anaPubkey1111111111111111111111111111111" : "0x34913A202138c83D0ed5FcA84E15da456d24402E"),
    apiBaseFor: (r: string) => (r === "account" ? "https://api.blockrun.ai" : r === "solana" ? "https://sol.blockrun.ai/api" : r === "arc" ? "https://arc.blockrun.ai/api" : "https://blockrun.ai/api"),
    // Live, like the real one: the chain and the auth mode decide the gateway.
    getApiBase: () => liveBase(),
    resolveGatewayUrl: (u: string, base: string = liveBase()) =>
      u.startsWith("http") ? u : `${base}${u.startsWith("/api/") ? u.slice(4) : u}`,
    getChain: () => chain,
    getOrCreateWalletKey: () => TEST_KEY,
    getWalletInfo: async () => ({ address: "0xTEST" }),
    resolveSolanaKey: () => undefined,
  },
});
mock.module("../src/utils/ssrf.js", {
  namedExports: {
    isBlockedFetchHostResolved: async () => false,
    isBlockedFetchHost: () => false,
    fetchPublicUrl: (url: string, init?: { signal?: AbortSignal }) => fetch(url, { signal: init?.signal }),
  },
});
let quotedAmount = "400000";
let paymentsSigned = 0;
mock.module("@blockrun/llm", {
  namedExports: {
    createPaymentPayload: async () => { paymentsSigned++; return "0xpaymentpayloadmock"; },
    parsePaymentRequired: () => ({}),
    extractPaymentDetails: () => ({
      amount: quotedAmount,
      recipient: "0x0000000000000000000000000000000000000001",
      network: "eip155:8453",
      resource: { url: "https://blockrun.ai/api/v1/x", description: "BlockRun Generation" },
      maxTimeoutSeconds: 600,
      extra: {},
    }),
  },
});
// The Solana helper, scripted per test. The real one is pinned by its own
// suites (solana-402-async, solana-delivery-polls); what is under test here is
// that the tool's hooks and booking behave the same behind a job handle.
type SolanaOpts = {
  onQuote?: (usd: number | null, details?: unknown) => void;
  onPaidRequest?: () => void;
  onPaidResponse?: () => void;
  onProgress?: (p: { jobId?: string; status?: string; chargedAtSubmit?: boolean }) => void;
};
let solanaImpl: (endpoint: string, body: unknown, opts: SolanaOpts) => Promise<unknown> = async () => {
  throw new Error("Solana helper not scripted");
};
mock.module("../src/utils/solana-402.js", {
  namedExports: {
    solanaPaidAsyncPost: (endpoint: string, body: unknown, opts: SolanaOpts) => solanaImpl(endpoint, body, opts),
  },
});
// launchTopUp opens a browser for real; here it is scripted, and one test
// makes it throw to force an escape out of the handler's own catch.
let topUpThrows = false;
let topUpRails: unknown[] = [];
mock.module("../src/utils/onramp.js", {
  namedExports: {
    launchTopUp: async (rail?: unknown) => {
      topUpRails.push(rail);
      if (topUpThrows) throw new Error("onramp exploded");
      return { note: "Top up your wallet." };
    },
  },
});

const { registerVideoTool, estimateVideoCost } = await import("../src/tools/video.js");
const { registerMusicTool } = await import("../src/tools/music.js");
const { registerJobsTool } = await import("../src/tools/jobs.js");
const { JobRegistry, pendingMoneyStatement } = await import("../src/utils/jobs.js");
const { BilledJobError } = await import("../src/utils/api-key-call.js");
const { JobFailedError } = await import("../src/utils/poll.js");
const { withTxFee } = await import("../src/utils/tx-fee.js");
// auth.js caches the key it read; the account-rail tests toggle the env.
const { resetAuthCache } = await import("../src/utils/auth.js");
function setAccountRail(on: boolean) {
  if (on) process.env.BLOCKRUN_API_KEY = "brk_live_testkeyfortestsonly0000";
  else delete process.env.BLOCKRUN_API_KEY;
  resetAuthCache();
}

// One track's reserve on the wallet rails: $0.199 + the reserved fee. The
// wallet gateways charge $0.20 a track (unpaid 402s 2026-12-02: 200000 micro
// on Base, Solana and Arc); the account rail publishes and reserves $0.199
// (tools/music.ts).
const MUSIC_COST = withTxFee(0.199);
const GROK = "xai/grok-imagine-video";
const GROK_ESTIMATE = estimateVideoCost(GROK);

type Extra = { signal?: AbortSignal };
type Handler = (args: Record<string, unknown>, extra?: Extra) => Promise<any>;
function makeHarness(opts: { caps?: unknown; elicit?: (req: unknown) => Promise<unknown> } = {}) {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: Handler) => { handlers.set(name, handler); },
    server: { getClientCapabilities: () => opts.caps ?? {}, elicitInput: opts.elicit },
  } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  const registry = new JobRegistry();
  registerVideoTool(server, budget, registry);
  registerMusicTool(server, budget, registry);
  registerJobsTool(server, registry);
  return {
    video: (a: Record<string, unknown>, extra?: Extra) => handlers.get("blockrun_video")!(a, extra),
    music: (a: Record<string, unknown>, extra?: Extra) => handlers.get("blockrun_music")!(a, extra),
    jobs: (a: Record<string, unknown> = {}, extra?: Extra) => handlers.get("blockrun_jobs")!(a, extra),
    budget,
    registry,
  };
}

const text = (res: any) => (res.content ?? []).map((c: any) => c.text).join("\n");

const resp402 = () => ({ status: 402, ok: false, headers: headers({ "payment-required": "x402 base ..." }), json: async () => ({}) });
const videoSubmit = () => ({ status: 202, ok: false, headers: headers(), json: async () => ({ id: "vid_1", poll_url: "/api/v1/videos/generations/vid_1", status: "queued" }) });
const musicSubmit = () => ({ status: 202, ok: false, headers: headers(), json: async () => ({ id: "mus_1", poll_url: "/api/v1/audio/generations/mus_1", status: "queued" }) });
const ok = (body: unknown, h: Record<string, string> = {}) => ({ status: 200, ok: true, headers: headers(h), json: async () => body });
const accepted = (status: string) => ({ status: 202, ok: true, headers: headers(), json: async () => ({ status }) });
const abortError = () => { const e = new Error("This operation was aborted"); e.name = "AbortError"; return e; };
const videoDone = () => ok({ status: "completed", data: [{ url: "https://blockrun.ai/media/vid_1.mp4", duration_seconds: 8 }] }, { "X-Payment-Receipt": "0xvidtx" });
const trackInline = () => ok({ model: "minimax/music-2.5+", data: [{ url: "https://blockrun.ai/media/track_1.mp3", duration_seconds: 183 }] }, { "X-Payment-Receipt": "0xmusictx" });

function reset() {
  script = [];
  fetchCalls = 0;
  fetchLog = [];
  clockOffset = 0;
  chain = "base";
  quotedAmount = "400000";
  paymentsSigned = 0;
  topUpThrows = false;
  topUpRails = [];
  setAccountRail(false);
}

/** A pending answer: well-formed, names the handle, warns off a re-run, and says nothing false about money. */
function assertPending(res: any, tool: "blockrun_video" | "blockrun_music") {
  const t = text(res);
  assert.notEqual(res.isError, true, t);
  assert.equal(res.structuredContent?.status, "pending", t);
  assert.match(res.structuredContent.job_id, /^job_[a-z0-9]{8}$/);
  assert.equal(res.structuredContent.tool, tool);
  assert.match(t, new RegExp(`Do NOT call ${tool} again`));
  assert.match(t, /starts and charges a new job/);
  assert.match(t, new RegExp(`blockrun_jobs with job_id "${res.structuredContent.job_id}"`));
  // Never "no charge" while a paid request may be in flight, never a refund.
  // ("if the job fails, it is not charged" is the route's contract, stated
  // as a condition — not a claim about this job.)
  assert.doesNotMatch(t, /no charge was made|no payment was taken|nothing was charged|was refunded/i);
  return t;
}

/**
 * Run one scenario twice: blocking (the default window, which every scenario
 * here finishes inside — today's behaviour) and backgrounded (wait_seconds 0,
 * then blockrun_jobs). The collected result and the ledger must be identical.
 */
async function sameBothWays(setup: () => void, invoke: (h: ReturnType<typeof makeHarness>, extra: Record<string, unknown>) => Promise<any>) {
  setup();
  const a = makeHarness();
  const direct = await invoke(a, {});
  assert.notEqual(direct.structuredContent?.status, "pending", "the blocking run must finish inside the default window");

  setup();
  const b = makeHarness();
  const pending = await invoke(b, { wait_seconds: 0 });
  assert.equal(pending.structuredContent?.status, "pending", text(pending));
  const collected = await b.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 120 });

  assert.deepEqual(collected, direct, "blockrun_jobs must return exactly what the blocking call returns");
  assert.equal(b.budget.spent, a.budget.spent, "same ledger effect");
  assert.equal(b.budget.calls, a.budget.calls, "same number of bookings");
  return { direct, pending, collected, a, b };
}

// ---------------------------------------------------------------------------
// Base rail
// ---------------------------------------------------------------------------

test("video on Base: a job that outlives the window answers pending, holds the reservation, and is collected once", async () => {
  reset();
  const poll = deferred<unknown>();
  script = [resp402, videoSubmit, () => poll.promise];
  const h = makeHarness();

  const pending = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 1 });
  const t = assertPending(pending, "blockrun_video");
  assert.equal(pending.structuredContent.gateway_job_id, "vid_1");
  assert.equal(pending.structuredContent.gateway_status, "queued");
  assert.equal(pending.structuredContent.rail, "base");
  assert.match(t, /No charge has been observed yet\. On Base the payment settles only when the gateway answers one of this background job's polls/);
  // The reservation is still held (nothing booked, nothing released).
  assert.ok(Math.abs(h.budget.spent - GROK_ESTIMATE) < 1e-9, `reserved while pending: spent=${h.budget.spent}`);
  assert.equal(h.budget.calls, 0);

  // Two readers at once: both get the result, the charge is booked once.
  poll.resolve(videoDone());
  const [r1, r2] = await Promise.all([
    h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 }),
    h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 }),
  ]);
  assert.notEqual(r1.isError, true, text(r1));
  assert.deepEqual(r1, r2);
  assert.equal(r1.structuredContent.url, "https://blockrun.ai/media/vid_1.mp4");
  assert.equal(r1.structuredContent.cost_usd, 0.4);
  assert.ok(Math.abs(h.budget.spent - 0.4) < 1e-9, `booked once, reservation released once: spent=${h.budget.spent}`);
  assert.equal(h.budget.calls, 1);
  assert.equal(paymentsSigned, 1);

  // Reading again is free and changes nothing.
  const again = await h.jobs({ job_id: pending.structuredContent.job_id });
  assert.deepEqual(again, r1);
  assert.ok(Math.abs(h.budget.spent - 0.4) < 1e-9);
  assert.equal(h.budget.calls, 1);

  // And it is exactly what the blocking call returns for the same job.
  reset();
  script = [resp402, videoSubmit, videoDone];
  const direct = await makeHarness().video({ prompt: "a cube", model: GROK });
  assert.deepEqual(r1, direct);

  // The listing shows it, with what was booked.
  const list = await h.jobs({});
  assert.equal(list.structuredContent.jobs.length, 1);
  assert.equal(list.structuredContent.jobs[0].status, "completed");
  assert.equal(list.structuredContent.jobs[0].booked_usd, 0.4);
  assert.equal(list.structuredContent.jobs[0].gateway_job_id, "vid_1");
});

test("a job that finishes inside the window is returned directly, unchanged", async () => {
  reset();
  script = [resp402, videoSubmit, videoDone];
  const h = makeHarness();
  const res = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 30 });
  assert.equal(res.structuredContent.status, undefined, "not a pending answer");
  assert.equal(res.structuredContent.url, "https://blockrun.ai/media/vid_1.mp4");
  assert.ok(Math.abs(h.budget.spent - 0.4) < 1e-9);
  // Still listed (a client that timed out early can find it), and collected.
  const list = await h.jobs({});
  assert.equal(list.structuredContent.jobs[0].result_collected, true);
});

test("music on Base: a paid submit still in flight at the window answers pending without claiming or denying a charge", async () => {
  reset();
  quotedAmount = "200000";
  const submit = deferred<unknown>();
  script = [resp402, () => submit.promise];
  const h = makeHarness();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 0 });
  const t = assertPending(pending, "blockrun_music");
  assert.match(t, /No charge has been observed yet/);
  assert.match(t, /or answers its paid submit with the finished track inline/);
  assert.match(t, /Gateway job: not yet assigned/);
  assert.ok(Math.abs(h.budget.spent - MUSIC_COST) < 1e-9, "reservation held");

  submit.resolve(trackInline());
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.notEqual(res.isError, true, text(res));
  assert.match(text(res), /Cost: \$0\.2000/);
  assert.ok(Math.abs(h.budget.spent - 0.2) < 1e-9, `booked once: spent=${h.budget.spent}`);
  assert.equal(h.budget.calls, 1);
});

test("video on Base: failed job, give-up with a poll in flight, and an answered deadline read the same through blockrun_jobs", async () => {
  const run = (h: ReturnType<typeof makeHarness>, extra: Record<string, unknown>) => h.video({ prompt: "a cube", model: GROK, ...extra });

  const failed = await sameBothWays(() => { reset(); script = [resp402, videoSubmit, () => ok({ status: "failed", error: "render exploded" })]; }, run);
  assert.equal(failed.collected.isError, true);
  assert.match(text(failed.collected), /render exploded/);
  assert.equal(failed.b.budget.spent, 0, "a failed job books nothing and releases the reservation");

  const giveUp = await sameBothWays(() => { reset(); script = [resp402, videoSubmit, () => { clockOffset += 3_600_000; throw abortError(); }]; }, run);
  assert.match(text(giveUp.collected), /MAY have gone through/);
  assert.ok(Math.abs(giveUp.b.budget.spent - 0.4) < 1e-9, "booked conservatively, once");
  const list = await giveUp.b.jobs({});
  assert.equal(list.structuredContent.jobs[0].booked_usd, 0.4, "the listing carries the conservative booking");

  const deadline = await sameBothWays(() => { reset(); script = [resp402, videoSubmit, () => { clockOffset += 3_600_000; return accepted("in_progress"); }]; }, run);
  assert.match(text(deadline.collected), /did not complete within 540s/);
  assert.equal(deadline.b.budget.spent, 0);
});

test("music on Base: failed job and give-up read the same through blockrun_jobs", async () => {
  const run = (h: ReturnType<typeof makeHarness>, extra: Record<string, unknown>) => h.music({ prompt: "lofi", ...extra });
  const failed = await sameBothWays(() => { reset(); quotedAmount = "200000"; script = [resp402, musicSubmit, () => ok({ status: "failed", error: "minimax down" })]; }, run);
  assert.match(text(failed.collected), /minimax down/);
  assert.equal(failed.b.budget.spent, 0);

  const giveUp = await sameBothWays(() => { reset(); quotedAmount = "200000"; script = [resp402, musicSubmit, () => { clockOffset += 3_600_000; throw abortError(); }]; }, run);
  assert.match(text(giveUp.collected), /MAY have gone through/);
  assert.ok(Math.abs(giveUp.b.budget.spent - 0.2) < 1e-9);
});

// ---------------------------------------------------------------------------
// Solana rail (helper scripted)
// ---------------------------------------------------------------------------

test("music on Solana: billed at submit — pending says the charge stands; the failure books it exactly as today", async () => {
  const hold = { gate: deferred<void>() };
  const impl = (wait: boolean) => async (_e: string, _b: unknown, opts: SolanaOpts) => {
    opts.onQuote?.(0.1575, { resource: { description: "music" } });
    opts.onPaidRequest?.();
    opts.onPaidResponse?.();
    opts.onProgress?.({ jobId: "mus_s", status: "queued", chargedAtSubmit: true });
    if (wait) await hold.gate.promise; else await sleep(20);
    throw new BilledJobError("Music generation failed upstream: boom. The gateway settled the payment at submit (payment_status settled_optimistic), so the charge stands (job mus_s).", { paidUsd: 0.1575, jobId: "mus_s", billing: "billed" });
  };

  reset();
  chain = "solana";
  solanaImpl = impl(true);
  const h = makeHarness();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 1 });
  const t = assertPending(pending, "blockrun_music");
  assert.equal(pending.structuredContent.rail, "solana");
  assert.equal(pending.structuredContent.charged_at_submit, true);
  assert.match(t, /settled the payment when it accepted the job \(gateway job mus_s\)/);
  assert.match(t, /the charge stands whether or not the track finishes/);
  assert.doesNotMatch(t, /No charge has been observed/);
  hold.gate.resolve();
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.equal(res.isError, true);
  assert.match(text(res), /billed to the Solana wallet when the gateway accepted it \(job mus_s\)/);
  assert.ok(Math.abs(h.budget.spent - 0.1575) < 1e-9);

  await sameBothWays(() => { reset(); chain = "solana"; solanaImpl = impl(false); }, (hh, extra) => hh.music({ prompt: "lofi", ...extra }));
});

test("music on Solana: before the submit is answered, pending says the job may already be charged", async () => {
  reset();
  chain = "solana";
  const gate = deferred<void>();
  solanaImpl = async (_e, _b, opts) => {
    opts.onQuote?.(0.1575, { resource: { description: "music" } });
    opts.onPaidRequest?.();
    await gate.promise;
    opts.onPaidResponse?.();
    return { data: { model: "minimax/music-2.5+", data: [{ url: "https://blockrun.ai/media/t.mp3", duration_seconds: 180 }] }, paidUsd: 0.1575, txHash: "soltx", jobId: "mus_s" };
  };
  const h = makeHarness();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 0 });
  const t = assertPending(pending, "blockrun_music");
  assert.match(t, /has not been observed yet — treat the job as possibly charged already/);
  assert.doesNotMatch(t, /No charge has been observed/);
  gate.resolve();
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.notEqual(res.isError, true, text(res));
  assert.ok(Math.abs(h.budget.spent - 0.1575) < 1e-9);
});

test("video on Solana: pending is payment-on-completion; success and an uncharged failure read the same through blockrun_jobs", async () => {
  reset();
  chain = "solana";
  const gate = deferred<void>();
  const completed = { data: { model: GROK, data: [{ url: "https://blockrun.ai/media/s.mp4", duration_seconds: 8 }] }, paidUsd: 0.4, txHash: "soltx", jobId: "vid_s" };
  solanaImpl = async (_e, _b, opts) => {
    opts.onQuote?.(0.4, { resource: { description: "video" } });
    opts.onPaidRequest?.();
    opts.onPaidResponse?.();
    opts.onProgress?.({ jobId: "vid_s", status: "queued", chargedAtSubmit: false });
    opts.onProgress?.({ status: "in_progress" });
    await gate.promise;
    return completed;
  };
  const h = makeHarness();
  const pending = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 1 });
  const t = assertPending(pending, "blockrun_video");
  assert.equal(pending.structuredContent.gateway_status, "in_progress");
  assert.match(t, /No charge has been observed yet\. On Solana the payment for this job settles only when the gateway reports the finished video/);
  gate.resolve();
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.equal(res.structuredContent.chain, "solana");
  assert.ok(Math.abs(h.budget.spent - 0.4) < 1e-9);

  const failed = await sameBothWays(() => {
    reset();
    chain = "solana";
    solanaImpl = async (_e, _b, opts) => {
      opts.onQuote?.(0.4, { resource: { description: "video" } });
      opts.onPaidRequest?.();
      opts.onPaidResponse?.();
      await sleep(20);
      throw new JobFailedError("Video generation failed upstream: nope. No payment was taken.", { jobId: "vid_s" });
    };
  }, (hh, extra) => hh.video({ prompt: "a cube", model: GROK, ...extra }));
  assert.equal(failed.b.budget.spent, 0);
});

// ---------------------------------------------------------------------------
// Account rail (real apiKeyAsyncPost over the scripted fetch)
// ---------------------------------------------------------------------------

test("music on the account rail: pending says billed at acceptance; a billed deadline reads the same through blockrun_jobs", async () => {
  const submit = () => ({ status: 202, ok: true, headers: headers({ "x-blockrun-cost-usd": "0.157500" }), json: async () => ({ id: "mus_a", poll_url: "/api/v1/audio/generations/mus_a", status: "queued" }) });

  reset();
  setAccountRail(true);
  const poll = deferred<unknown>();
  script = [submit, () => poll.promise];
  const h = makeHarness();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 1 });
  const t = assertPending(pending, "blockrun_music");
  assert.equal(pending.structuredContent.rail, "account");
  assert.match(t, /billed to your BlockRun account when the gateway accepted it \(gateway job mus_a\)/);
  poll.resolve(ok({ status: "completed", data: [{ url: "https://blockrun.ai/media/a.mp3", duration_seconds: 180 }] }));
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.notEqual(res.isError, true, text(res));
  assert.ok(Math.abs(h.budget.spent - 0.1575) < 1e-9);

  const billed = await sameBothWays(() => {
    reset();
    setAccountRail(true);
    script = [submit, () => { clockOffset += 3_600_000; return accepted("in_progress"); }];
  }, (hh, extra) => hh.music({ prompt: "lofi", ...extra }));
  assert.match(text(billed.collected), /billed to the BlockRun account when the gateway accepted it \(job mus_a\)/);
  assert.ok(Math.abs(billed.b.budget.spent - 0.1575) < 1e-9);
  setAccountRail(false);
});

// ---------------------------------------------------------------------------
// The confirm dialog, escapes, blockrun_jobs itself
// ---------------------------------------------------------------------------

test("a decline in the confirm dialog returns at once and registers nothing", async () => {
  reset();
  const h = makeHarness({ caps: { elicitation: {} }, elicit: async () => ({ action: "decline" }) });
  const res = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 0 });
  assert.match(text(res), /Charge declined/);
  assert.equal(res.structuredContent, undefined, "not a pending answer");
  assert.equal(fetchCalls, 0);
  assert.equal(h.budget.spent, 0);
  assert.equal(h.registry.list().length, 0, "nothing registered as running");
  const list = await h.jobs({});
  assert.match(text(list), /No media jobs/);
});

test("time spent in the confirm dialog counts against wait_seconds: a window it used up answers pending right after begin", async () => {
  reset();
  quotedAmount = "200000";
  const submit = deferred<unknown>();
  script = [resp402, () => submit.promise];
  const h = makeHarness({
    caps: { elicitation: {} },
    elicit: async () => { await sleep(1_500); return { action: "accept" }; },
  });
  // The client's own timeout counted the dialog, so the window does too: a
  // 1.5s dialog against a 1s window leaves nothing to wait, and the call
  // answers with the (already registered) handle the moment the paid phase starts.
  const started = performance.now();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 1 });
  const took = performance.now() - started;
  assertPending(pending, "blockrun_music");
  assert.ok(took < 1_900, `answered right after begin(), not a full window later: ${Math.round(took)}ms`);
  submit.resolve(trackInline());
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 30 });
  assert.match(text(res), /Track ready/);
  assert.ok(Math.abs(h.budget.spent - 0.2) < 1e-9);
});

test("a background task that throws out of its own catch is captured, never an unhandled rejection", async () => {
  reset();
  const unhandled: unknown[] = [];
  const trap = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", trap);
  try {
    // A 402 on the paid submit routes to the catch's top-up branch; the
    // scripted top-up throws, which escapes the handler entirely.
    topUpThrows = true;
    const submit = deferred<unknown>();
    script = [resp402, () => submit.promise];
    const h = makeHarness();
    const pending = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 0 });
    assert.equal(pending.structuredContent?.status, "pending");
    submit.resolve({ status: 402, ok: false, headers: headers(), json: async () => ({}) });
    const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 30 });
    assert.equal(res.isError, true);
    assert.match(text(res), /failed inside this server's background job/);
    assert.match(text(res), /onramp exploded/);
    assert.equal(h.budget.spent, 0, "the handler's finally still released the reservation");
    await sleep(50);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", trap);
  }
});

test("blockrun_jobs: an unknown job_id is a clear miss that points at the gateway's ~48h claim window", async () => {
  reset();
  const h = makeHarness();
  const res = await h.jobs({ job_id: "job_nothere" });
  assert.equal(res.isError, true);
  assert.match(text(res), /no record of it/);
  assert.match(text(res), /restarted server forgets them/);
  assert.match(text(res), /claimable on the gateway for ~48h/);
  assert.equal(h.budget.spent, 0);
});

// ---------------------------------------------------------------------------
// The registry on its own
// ---------------------------------------------------------------------------

test("registry: the wait clock starts at the call, not at begin()", async () => {
  const registry = new JobRegistry();
  // 1.2s of validation + dialog, then a 0.3s job: 1.5s from the call.
  const body = async (job: any) => {
    await sleep(1_200);
    job.begin({ model: "m", rail: "base", estimateUsd: 0.1 });
    await sleep(300);
    return { content: [{ type: "text" as const, text: "done" }] };
  };
  const tight = await registry.run("blockrun_video", 1, 900, body);
  assert.equal(tight.structuredContent?.status, "pending", "a 1s window was spent before begin()");
  const roomy = await registry.run("blockrun_video", 3, 900, body);
  assert.equal(text(roomy), "done");
});

test("registry: a body that never begins is answered directly and leaves no record", async () => {
  const registry = new JobRegistry();
  const res = await registry.run("blockrun_music", 0, 900, async () => ({ content: [{ type: "text", text: "refused" }], isError: true }));
  assert.equal(text(res), "refused");
  assert.equal(registry.list().length, 0);
});

test("registry: running jobs are never evicted; collected ones beyond the cap go oldest-finished first", async () => {
  const registry = new JobRegistry({ maxFinished: 2 });
  const hold = deferred<void>();
  const running = await registry.run("blockrun_video", 0, 900, async (job) => {
    job.begin({ model: "slow", rail: "base", estimateUsd: 1 });
    await hold.promise;
    return { content: [{ type: "text", text: "slow done" }] };
  });
  assert.equal(running.structuredContent?.status, "pending");
  for (const n of [1, 2, 3, 4]) {
    await registry.run("blockrun_music", 5, 900, async (job) => {
      job.begin({ model: `m${n}`, rail: "base", estimateUsd: 1 });
      return { content: [{ type: "text", text: `done ${n}` }] };
    });
  }
  const models = registry.list().map((j) => j.model);
  assert.deepEqual(models, ["slow", "m3", "m4"], "the running job survives; the two newest finished stay");
  hold.resolve();
  const res = await registry.read(String(running.structuredContent!.job_id), 10);
  assert.equal(text(res), "slow done");
});

test("registry: a body that throws after begin() is captured as an error result", async () => {
  const unhandled: unknown[] = [];
  const trap = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", trap);
  try {
    const registry = new JobRegistry();
    const pending = await registry.run("blockrun_video", 0, 900, async (job) => {
      job.begin({ model: "m", rail: "solana", estimateUsd: 1 });
      await sleep(20);
      throw new Error("kaboom");
    });
    assert.equal(pending.structuredContent?.status, "pending");
    const res = await registry.read(String(pending.structuredContent!.job_id), 10);
    assert.equal(res?.isError, true);
    assert.match(text(res), /kaboom/);
    await sleep(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", trap);
  }
});

// ---------------------------------------------------------------------------
// Review round 1
// ---------------------------------------------------------------------------

test("registry: eviction goes by finish order — a long job finishing after newer short ones keeps its result", async () => {
  const registry = new JobRegistry({ maxFinished: 2, hardMaxFinished: 4 });
  const hold = deferred<void>();
  const long = await registry.run("blockrun_video", 0, 900, async (job) => {
    job.begin({ model: "long", rail: "base", estimateUsd: 1 });
    await hold.promise;
    return { content: [{ type: "text", text: "long done" }] };
  });
  assert.equal(long.structuredContent?.status, "pending");
  for (const n of [1, 2, 3]) {
    await registry.run("blockrun_music", 5, 900, async (job) => {
      job.begin({ model: `m${n}`, rail: "base", estimateUsd: 1 });
      return { content: [{ type: "text", text: `done ${n}` }] };
    });
  }
  hold.resolve();
  await sleep(10);
  // The long job is the NEWEST finish, and nobody has collected it (it may
  // be paid for): the oldest collected results make room instead.
  assert.deepEqual(registry.list().map((j) => j.model), ["long", "m3"]);
  const res = await registry.read(String(long.structuredContent!.job_id), 1);
  assert.equal(text(res), "long done");
});

test("registry: uncollected finished jobs go only past the hard ceiling, oldest finish first", async () => {
  const registry = new JobRegistry({ maxFinished: 1, hardMaxFinished: 3 });
  for (const n of [1, 2, 3, 4, 5]) {
    // Each call is abandoned by its client after the paid phase began, so
    // nothing is collected.
    const gone = new AbortController();
    await registry.run("blockrun_music", 5, 900, async (job) => {
      job.begin({ model: `u${n}`, rail: "base", estimateUsd: 1 });
      gone.abort();
      return { content: [{ type: "text", text: `done ${n}` }] };
    }, gone.signal);
  }
  assert.deepEqual(registry.list().map((j) => j.model), ["u3", "u4", "u5"]);
  assert.ok(registry.list().every((j) => !j.delivered));
});

test("a result returned on a request the client already abandoned is not marked collected", async () => {
  reset();
  const gone = new AbortController();
  // The client gives up while the job runs (e.g. wait_seconds 900 against a
  // client that times out at 60s) — after the paid phase began.
  script = [resp402, videoSubmit, () => { gone.abort(); return videoDone(); }];
  const h = makeHarness();
  const res = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 30 }, { signal: gone.signal });
  assert.equal(res.structuredContent.url, "https://blockrun.ai/media/vid_1.mp4");
  let list = await h.jobs({});
  const id = list.structuredContent.jobs[0].job_id;
  assert.equal(list.structuredContent.jobs[0].result_collected, false);
  assert.match(text(list), /result not yet collected/);

  // A blockrun_jobs read on an abandoned request does not count either…
  await h.jobs({ job_id: id }, { signal: gone.signal });
  list = await h.jobs({});
  assert.equal(list.structuredContent.jobs[0].result_collected, false);

  // …a live one does.
  const again = await h.jobs({ job_id: id });
  assert.deepEqual(again, res);
  list = await h.jobs({});
  assert.equal(list.structuredContent.jobs[0].result_collected, true);
  assert.doesNotMatch(text(list), /result not yet collected/);
});

test("a chain switch while a Base job runs in the background does not move its requests to the other gateway", async () => {
  reset();
  const quote = deferred<unknown>();
  script = [() => quote.promise, videoSubmit, videoDone];
  const h = makeHarness();
  const pending = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 0 });
  assertPending(pending, "blockrun_video");
  assert.equal(pending.structuredContent.rail, "base");

  chain = "solana"; // blockrun_wallet action:"chain" chain:"solana", mid-job
  quote.resolve(resp402());
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.notEqual(res.isError, true, text(res));
  assert.equal(res.structuredContent.url, "https://blockrun.ai/media/vid_1.mp4");
  assert.equal(fetchLog.length, 3);
  for (const r of fetchLog) assert.ok(r.url.startsWith("https://blockrun.ai/api/"), `stayed on the Base gateway: ${r.url}`);
  assert.equal(paymentsSigned, 1);
  assert.ok(Math.abs(h.budget.spent - 0.4) < 1e-9);
});

test("an auth-mode change while an account job runs keeps its polls, credential and wording on the account rail", async () => {
  reset();
  setAccountRail(true);
  const submit = () => ({ status: 202, ok: true, headers: headers({ "x-blockrun-cost-usd": "0.157500" }), json: async () => ({ id: "mus_a", poll_url: "/api/v1/audio/generations/mus_a", status: "queued" }) });
  script = [submit, () => { clockOffset += 3_600_000; return accepted("in_progress"); }];
  const h = makeHarness();
  const pending = await h.music({ prompt: "lofi", wait_seconds: 0 });
  assertPending(pending, "blockrun_music");
  setAccountRail(false); // the key went away mid-job

  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 60 });
  assert.equal(res.isError, true);
  assert.match(text(res), /billed to the BlockRun account when the gateway accepted it \(job mus_a\)/);
  assert.doesNotMatch(text(res), /Solana wallet/);
  const poll = fetchLog.find((r) => r.method === "GET")!;
  assert.ok(poll.url.startsWith("https://api.blockrun.ai/"), poll.url);
  assert.ok(Object.values(poll.headers).some((v) => String(v).includes("brk_live_")), "the poll still carries the account credential");
  assert.ok(Math.abs(h.budget.spent - 0.1575) < 1e-9);
});

test("pending wording never promises a failed job is free while a paid request may be in flight", () => {
  const cases = [
    { tool: "blockrun_video", rail: "base" },
    { tool: "blockrun_music", rail: "base" },
    { tool: "blockrun_video", rail: "arc" },
    { tool: "blockrun_video", rail: "solana", chargedAtSubmit: false },
  ] as const;
  for (const c of cases) {
    const t = pendingMoneyStatement({ ...c, estimateUsd: 0.4, bookedUsd: null, gatewayJobId: "j" });
    assert.match(t, /A failed job is not charged unless a paid request was already in flight; the final result will say which\./, `${c.tool}/${c.rail}`);
    assert.doesNotMatch(t, /if the job fails, it is not charged/, `${c.tool}/${c.rail}`);
  }
});

// ---------------------------------------------------------------------------
// Review round 2
// ---------------------------------------------------------------------------

test("the out-of-funds branch hands the top-up the rail the job paid on, not the chain switched to since", async () => {
  reset();
  const quote = deferred<unknown>();
  script = [() => quote.promise, () => ({ status: 402, ok: false, headers: headers(), json: async () => ({}) })];
  const h = makeHarness();
  const pending = await h.video({ prompt: "a cube", model: GROK, wait_seconds: 0 });
  assertPending(pending, "blockrun_video");
  chain = "solana"; // switched mid-job
  quote.resolve(resp402());
  const res = await h.jobs({ job_id: pending.structuredContent.job_id, wait_seconds: 30 });
  assert.equal(res.isError, true);
  assert.match(text(res), /out of funds/);
  assert.deepEqual(topUpRails, ["base"]);
  assert.equal(h.budget.spent, 0);

  // Same for music.
  reset();
  quotedAmount = "200000";
  const mq = deferred<unknown>();
  script = [() => mq.promise, () => ({ status: 402, ok: false, headers: headers(), json: async () => ({}) })];
  const hm = makeHarness();
  const mp = await hm.music({ prompt: "lofi", wait_seconds: 0 });
  chain = "solana";
  mq.resolve(resp402());
  await hm.jobs({ job_id: mp.structuredContent.job_id, wait_seconds: 30 });
  assert.deepEqual(topUpRails, ["base"]);
});

test("a request cancelled before the paid phase starts registers nothing and signs or sends nothing", async () => {
  // Cancelled during the confirm dialog (the client gave up while the user read it).
  reset();
  const ac = new AbortController();
  const h = makeHarness({
    caps: { elicitation: {} },
    elicit: async () => { ac.abort(); return { action: "accept" }; },
  });
  const res = await h.video({ prompt: "a cube", model: GROK }, { signal: ac.signal });
  assert.match(text(res), /cancelled before payment started/);
  assert.equal(res.structuredContent, undefined, "not a pending answer");
  assert.equal(fetchCalls, 0);
  assert.equal(paymentsSigned, 0);
  assert.equal(h.registry.list().length, 0);
  assert.equal(h.budget.spent, 0, "the reservation was released");

  // Already cancelled before the call was dispatched (music, Base).
  reset();
  const gone = new AbortController();
  gone.abort();
  const hm = makeHarness();
  const mres = await hm.music({ prompt: "lofi" }, { signal: gone.signal });
  assert.match(text(mres), /cancelled before payment started/);
  assert.equal(fetchCalls, 0);
  assert.equal(paymentsSigned, 0);
  assert.equal(hm.registry.list().length, 0);
  assert.equal(hm.budget.spent, 0);
});
