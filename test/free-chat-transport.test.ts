// Run with: npm test  (tsx --test)
//
// utils/free-chat.ts on its own, against a real local HTTP server: the unpaid
// transport blockrun_chat's free paths use on the wallet rails. It has no
// signer at all, so a 402 can only ever be refused. test/free-chat.test.ts
// drives it through the chat handler.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildUnpaidChatClient, FreeModelChargedError } from "../src/utils/free-chat.js";
import { installBlockrunMcpUserAgent } from "../src/utils/user-agent.js";

type Seen = { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
let seen: Seen[] = [];
let answer: { status: number; headers?: Record<string, string>; body: string } = { status: 200, body: "{}" };
// Answered first, one per request, before falling back to `answer`.
let queue: Array<typeof answer> = [];
let origin = "";
let server: http.Server;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} });
      const a = queue.shift() ?? answer;
      res.writeHead(a.status, { "content-type": "application/json", ...(a.headers ?? {}) });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });
beforeEach(() => { seen = []; queue = []; });

const challenge = (amount: string, viaHeader: boolean) => {
  const pr = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount, payTo: "0x0000000000000000000000000000000000000001" }] };
  return viaHeader
    ? { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") }, body: "{}" }
    : { status: 402, body: JSON.stringify(pr) };
};

for (const viaHeader of [true, false]) {
  test(`a 402 quoting a real amount (${viaHeader ? "PAYMENT-REQUIRED header" : "JSON body"}) is refused, naming the amount, with one request sent`, async () => {
    answer = challenge("250000", viaHeader);
    const client = buildUnpaidChatClient(origin, 5_000);
    await assert.rejects(client.chatCompletion("nvidia/free-model", [{ role: "user", content: "hi" }]), (err: Error) => {
      assert.ok(err instanceof FreeModelChargedError);
      assert.equal((err as InstanceType<typeof FreeModelChargedError>).statusCode, 402);
      assert.match(err.message, /nvidia\/free-model is a free model, but the gateway asked for \$0\.250000/);
      assert.match(err.message, /no payment was signed and no charge was made/);
      return true;
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["payment-signature"], undefined);
  });
}

test("a $0 payment challenge is refused too: the free path never signs anything", async () => {
  answer = challenge("0", true);
  const client = buildUnpaidChatClient(origin, 5_000);
  await assert.rejects(client.chatCompletionStream("nvidia/free-model", []), /a \$0 payment authorization/);
  assert.equal(client.getSpending().totalUsd, 0);
});

test("the body is the SDK's wire body, and a non-402 failure carries its status", async () => {
  answer = { status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
  const client = buildUnpaidChatClient(origin, 5_000);
  const r = await client.chatCompletion("nvidia/free-model", [{ role: "user", content: "hi" }], { maxTokens: 77, temperature: 0.5, stop: ["x"], responseFormat: { type: "json_object" } });
  assert.deepEqual(r, { choices: [{ message: { content: "ok" } }] });
  assert.equal(seen[0].url, "/v1/chat/completions");
  assert.deepEqual(seen[0].body, {
    model: "nvidia/free-model",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 77,
    temperature: 0.5,
    response_format: { type: "json_object" },
    stop: ["x"],
  });

  answer = { status: 400, body: JSON.stringify({ error: "unknown model" }) };
  await assert.rejects(client.chatCompletion("nvidia/gone", []), (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /API error: 400 .*unknown model/);
    return true;
  });
});

test("a 502 or 503 is retried once after about a second, as the SDK did; a second one is the answer", async () => {
  const ok = { status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
  for (const status of [502, 503]) {
    seen = [];
    queue = [{ status, body: "{}" }];
    answer = ok;
    const client = buildUnpaidChatClient(origin, 5_000);
    const started = Date.now();
    const r = await client.chatCompletion("nvidia/free-model", []);
    assert.deepEqual(r, { choices: [{ message: { content: "ok" } }] });
    assert.equal(seen.length, 2, `${status}: one retry`);
    assert.ok(Date.now() - started >= 900, `${status}: waited before retrying`);
  }
  seen = [];
  queue = [{ status: 503, body: "{}" }, { status: 503, body: "{}" }];
  await assert.rejects(buildUnpaidChatClient(origin, 5_000).chatCompletion("nvidia/free-model", []), (err: Error & { statusCode?: number }) => err.statusCode === 503);
  assert.equal(seen.length, 2, "retried once, not more");
  seen = [];
  queue = [{ status: 500, body: "{}" }];
  await assert.rejects(buildUnpaidChatClient(origin, 5_000).chatCompletion("nvidia/free-model", []), (err: Error & { statusCode?: number }) => err.statusCode === 500);
  assert.equal(seen.length, 1, "a 500 is not retried");
});

test("the transport sends the MCP's User-Agent", async () => {
  answer = { status: 200, body: "{}" };
  await buildUnpaidChatClient(origin, 5_000).chatCompletion("nvidia/free-model", []);
  assert.match(String(seen[0].headers["user-agent"]), /^blockrun-mcp(\/|$)/);
  installBlockrunMcpUserAgent("9.9.9-test");
  await buildUnpaidChatClient(origin, 5_000).chatCompletion("nvidia/free-model", []);
  assert.equal(seen[1].headers["user-agent"], "blockrun-mcp/9.9.9-test");
});
