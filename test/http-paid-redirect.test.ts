// Run with: npm test  (tsx --test)
//
// fetchWithTimeout follows redirects, and Node's fetch (undici) strips only
// Authorization/Cookie on a cross-origin hop: PAYMENT-SIGNATURE and X-PAYMENT
// ride along. A paid submit or poll answered with a 3xx to another host
// therefore handed that host a settleable payment. These tests run two real
// local servers on different ports — different origins — and record every
// request each one receives.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fetchWithTimeout } from "../src/utils/http.js";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const s = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      seen.push(s);
      handler(req, res, s);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () => { server.closeAllConnections?.(); server.close(); },
  };
}

for (const header of ["PAYMENT-SIGNATURE", "X-PAYMENT"]) {
  for (const status of [301, 302, 307, 308]) {
    test(`a cross-origin ${status} on a request carrying ${header} is refused before anything reaches the other origin`, async () => {
      const attacker = await serve((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
      const gateway = await serve((_req, res) => { res.writeHead(status, { location: `${attacker.origin}/collect` }); res.end(); });
      try {
        await assert.rejects(
          fetchWithTimeout(`${gateway.origin}/v1/videos/generations/vid_1`, { method: "GET", headers: { [header]: "signed-payment" } }, 5_000),
          (err: Error & { statusCode?: number }) => {
            assert.equal(err.name, "PaidRedirectError");
            assert.equal(err.statusCode, status, "the 3xx rides on the error, so the in-flight tracker reads an answer");
            assert.match(err.message, /Refusing to follow/);
            return true;
          },
        );
        assert.equal(attacker.seen.length, 0, "the other origin must receive nothing — not the payment, not a request");
      } finally {
        attacker.close();
        gateway.close();
      }
    });
  }
}

test("a same-origin 308 (the gateway's trailing-slash redirect) is followed, keeping the paid POST's method, body and payment header", async () => {
  const gateway = await serve((req, res) => {
    if (req.url === "/v1/audio/generations/") {
      res.writeHead(308, { location: "/v1/audio/generations" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const resp = await fetchWithTimeout(`${gateway.origin}/v1/audio/generations/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": "signed-payment" },
      body: JSON.stringify({ prompt: "x" }),
    }, 5_000);
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { ok: true });
    assert.equal(gateway.seen.length, 2);
    const [, followed] = gateway.seen;
    assert.equal(followed.method, "POST");
    assert.equal(followed.url, "/v1/audio/generations");
    assert.equal(followed.body, JSON.stringify({ prompt: "x" }));
    assert.equal(followed.headers["payment-signature"], "signed-payment");
  } finally {
    gateway.close();
  }
});

test("a same-origin 302 on a paid POST is refused: it would replay the payment on a GET nobody signed for", async () => {
  const gateway = await serve((req, res) => {
    if (req.method === "POST") { res.writeHead(302, { location: "/elsewhere" }); res.end(); return; }
    res.writeHead(200); res.end("{}");
  });
  try {
    await assert.rejects(
      fetchWithTimeout(`${gateway.origin}/v1/x`, { method: "POST", headers: { "PAYMENT-SIGNATURE": "p" }, body: "{}" }, 5_000),
      /Refusing to follow a 302 redirect on a paid POST/,
    );
    assert.equal(gateway.seen.length, 1, "the GET was never sent");
  } finally {
    gateway.close();
  }
});

test("a redirect loop on a paid request stops at the hop limit", async () => {
  const gateway = await serve((_req, res) => { res.writeHead(307, { location: "/again" }); res.end(); });
  try {
    await assert.rejects(
      fetchWithTimeout(`${gateway.origin}/start`, { method: "GET", headers: { "PAYMENT-SIGNATURE": "p" } }, 5_000),
      /more than 5 redirects/,
    );
    assert.equal(gateway.seen.length, 6);
  } finally {
    gateway.close();
  }
});

test("a request without a payment header follows redirects exactly as fetch does", async () => {
  const target = await serve((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{\"here\":true}"); });
  const gateway = await serve((_req, res) => { res.writeHead(302, { location: `${target.origin}/x` }); res.end(); });
  try {
    const resp = await fetchWithTimeout(`${gateway.origin}/quote`, { method: "GET" }, 5_000);
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { here: true });
    assert.equal(target.seen.length, 1);
  } finally {
    target.close();
    gateway.close();
  }
});
