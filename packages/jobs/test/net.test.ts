import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import zlib from "node:zlib";
import test, { type TestContext } from "node:test";
import { FetchHttpClient, guardedLookup, isPrivateAddress } from "../src/net.js";

test("IPv4-mapped IPv6 cannot bypass private-address checks", () => {
  for (const ip of ["::ffff:7f00:1", "::ffff:a00:1", "::ffff:c0a8:1", "0:0:0:0:0:ffff:7f00:1", "ff02::1", "::127.0.0.1"])
    assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress("::ffff:808:808"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
});

/** A loopback server; requests reach it by name (`localhost`), so they go through the lookup. */
async function serve(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://localhost:${(server.address() as { port: number }).port}`;
}

test("the connection uses the checked DNS answer, so a rebinding name cannot reach a private address", async () => {
  // `localhost` stands in for a public name whose DNS answer turns private at connect time.
  const lookup = guardedLookup(false);
  const error = await new Promise<NodeJS.ErrnoException | null>(resolve => lookup("localhost", { all: true }, (e: NodeJS.ErrnoException | null) => resolve(e)));
  assert.equal(error?.code, "EPRIVATE");
  const allowed = await new Promise<unknown>(resolve => guardedLookup(true)("localhost", { all: true }, (_e: unknown, a: unknown) => resolve(a)));
  assert.ok(Array.isArray(allowed) && allowed.length > 0);
});

test("redirects are followed by hand and compressed bodies are decoded", async t => {
  const base = await serve(t, (req, res) => {
    if (req.url === "/old") { res.writeHead(302, { location: "/new" }); return res.end(); }
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(zlib.gzipSync(JSON.stringify({ ok: true, path: req.url })));
  });
  const response = await new FetchHttpClient({ allowPrivate: true }).get(`${base}/old`);
  assert.equal(response.status, 200);
  assert.equal(response.url, `${base}/new`);
  assert.deepEqual(JSON.parse(response.body), { ok: true, path: "/new" });
});

test("chunked response bodies are bounded even without Content-Length", async t => {
  let closed = false;
  const base = await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    const timer = setInterval(() => res.write(Buffer.alloc(8)), 5);
    res.on("close", () => { clearInterval(timer); closed = true; });
  });
  await assert.rejects(() => new FetchHttpClient({ allowPrivate: true }).get(`${base}/test`, { maxBytes: 10 }), { code: "response_too_large" });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(closed, true, "the connection is dropped, not drained");
});

test("the request timeout covers stalled bodies, not just response headers", async t => {
  const base = await serve(t, (_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.write("partial"); });
  await assert.rejects(() => new FetchHttpClient({ allowPrivate: true }).get(`${base}/test`, { timeoutMs: 50 }), /timed out/);
});

test("a private target is refused before any request leaves", async () => {
  await assert.rejects(() => new FetchHttpClient({ allowPrivate: false }).get("http://127.0.0.1:9/x"), { code: "url_not_permitted" });
});
