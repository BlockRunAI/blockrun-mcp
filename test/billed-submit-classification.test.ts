// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// Post-0.58.0 review, finding 1. On the ACCOUNT rail an async media job is
// billed the moment the gateway answers 202. apiKeyAsyncPost then resolved the
// poll_url — and resolveGatewayUrl THROWS for a poll_url on another origin or
// one that is not a URL — before anything classified the failure as billed. A
// plain Error reached video, music and image: the reservation was released,
// nothing was booked, blockrun_jobs said nothing was charged, and a retry
// billed a second job. Every failure after the acceptance must be a
// BilledJobError: booked (cost header, else the estimate), the job named, no
// invitation to submit again.
//
// The REAL utils/wallet.js runs here (only the wire is scripted), so the
// origin check under test is the production resolveGatewayUrl.
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { BudgetState } from "../src/types.js";

process.env.BLOCKRUN_API_KEY = "brk_live_testkeyfortestsonly0000";

function headers(map: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

let script: Array<() => unknown> = [];
let requests: Array<{ url: string; method: string }> = [];
mock.module("../src/utils/http.js", {
  namedExports: {
    fetchWithTimeout: async (url: string, init: { method?: string } = {}) => {
      requests.push({ url, method: init.method || "GET" });
      const next = script.shift();
      if (!next) throw new Error("UNEXPECTED_NETWORK_CALL");
      return next();
    },
    isTimeoutError: (err: unknown) => {
      const name = err instanceof Error ? err.name : "";
      return name === "AbortError" || name === "TimeoutError";
    },
  },
});
mock.module("../src/utils/ssrf.js", {
  namedExports: {
    isBlockedFetchHostResolved: async () => false,
    isBlockedFetchHost: () => false,
    fetchPublicUrl: async () => { throw new Error("UNEXPECTED_NETWORK_CALL (fetchPublicUrl)"); },
  },
});

const { apiKeyAsyncPost, BilledJobError } = await import("../src/utils/api-key-call.js");
const { registerVideoTool } = await import("../src/tools/video.js");
const { registerMusicTool, musicCost } = await import("../src/tools/music.js");
const { registerImageTool } = await import("../src/tools/image.js");

beforeEach(() => { script = []; requests = []; });
afterEach(() => { assert.equal(script.length, 0, "unconsumed scripted responses"); });

const OFF_ORIGIN = "https://evil.example/v1/videos/generations/job_9";
const UNREADABLE = "http://[not a url";
const accepted = (pollUrl: string, cost: string | null) => () => ({
  status: 202, ok: true,
  headers: headers(cost === null ? {} : { "x-blockrun-cost-usd": cost }),
  json: async () => ({ id: "job_9", poll_url: pollUrl, status: "queued" }),
});

for (const [label, pollUrl] of [["an off-origin", OFF_ORIGIN], ["an unreadable", UNREADABLE]] as const) {
  test(`apiKeyAsyncPost: an accepted 202 with ${label} poll_url is a BilledJobError carrying the cost and the job`, async () => {
    script = [accepted(pollUrl, "0.401000")];
    await assert.rejects(apiKeyAsyncPost("/v1/videos/generations", { prompt: "t" }, { pollBudgetMs: 10_000, pollIntervalMs: 1 }), (err: Error) => {
      assert.ok(err instanceof BilledJobError, `expected BilledJobError, got ${err.name}: ${err.message}`);
      const billed = err as InstanceType<typeof BilledJobError>;
      assert.equal(billed.billing, "billed");
      assert.equal(billed.paidUsd, 0.401);
      assert.equal(billed.jobId, "job_9");
      assert.match(err.message, /already been billed/);
      assert.match(err.message, /job_9/);
      return true;
    });
    assert.equal(requests.filter((r) => r.method === "GET").length, 0, "the refused poll_url is never fetched");
  });
}

function harness(register: (server: any, budget: BudgetState) => void) {
  let handler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
  const server = { registerTool: (_n: string, _c: unknown, h: any) => { handler = h; }, server: { getClientCapabilities: () => ({}) } } as any;
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  register(server, budget);
  return { call: (args: Record<string, unknown>) => handler!(args), budget };
}
const text = (res: any) => res.content.map((c: any) => c.text).join("\n");

const TOOLS: Array<{ name: string; register: (server: any, budget: BudgetState) => void; args: Record<string, unknown>; header: string | null; books: number }> = [
  // With the cost header: the settled figure is booked.
  { name: "video", register: registerVideoTool, args: { prompt: "a cube", wait_seconds: 600 }, header: "0.401000", books: 0.401 },
  // Without it: the estimate (the reserve) is booked — never $0.
  { name: "music", register: registerMusicTool, args: { prompt: "lofi", wait_seconds: 600 }, header: null, books: musicCost("account") },
  { name: "image", register: registerImageTool, args: { prompt: "a cube", model: "zai/cogview-4" }, header: "0.015750", books: 0.01575 },
];

for (const t of TOOLS) {
  for (const [label, pollUrl] of [["off-origin", OFF_ORIGIN], ["unreadable", UNREADABLE]] as const) {
    test(`${t.name} on the account rail: an accepted job with an ${label} poll_url is BOOKED and named, never "try again"`, async () => {
      script = [accepted(pollUrl, t.header)];
      const { call, budget } = harness(t.register);
      const res = await call(t.args);
      const out = text(res);
      assert.equal(res.isError, true, out);
      assert.match(out, /job_9/, `the job is named: ${out}`);
      assert.match(out, /dashboard\/activity/);
      assert.doesNotMatch(out, /try again/i, out);
      assert.doesNotMatch(out, /No payment was taken|no charge was made|nothing was charged/i, out);
      assert.ok(Math.abs(budget.spent - t.books) < 1e-9, `${t.name}: expected $${t.books} booked, got $${budget.spent}`);
    });
  }
}
