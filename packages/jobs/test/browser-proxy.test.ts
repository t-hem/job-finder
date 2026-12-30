import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { proxyArgs, startGuardedProxy } from "../src/browser-proxy.js";

/** A local site standing in for an intranet service. */
async function localSite(t: test.TestContext): Promise<number> {
  const server = http.createServer((_request, response) => response.end("intranet secret"));
  server.on("upgrade", (_request, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

/** Opens a CONNECT tunnel through the proxy and returns the proxy's status line. */
function connectStatus(proxyPort: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let reply = "";
    socket.on("data", chunk => { reply += chunk.toString("latin1"); if (reply.includes("\r\n")) { socket.destroy(); resolve(reply.split("\r\n")[0]!); } });
    socket.on("error", reject);
  });
}

/** A plain-HTTP request through the proxy, as Chrome sends one. */
function proxiedGet(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: proxyPort, path: url, method: "GET", headers: { host: new URL(url).host } }, response => {
      let body = ""; response.on("data", chunk => body += chunk); response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject); request.end();
  });
}

test("the guarded proxy refuses private targets: tunnels, plain requests, names and literals", async (t) => {
  const port = await localSite(t);
  const proxy = await startGuardedProxy();
  t.after(() => proxy.close());
  assert.equal(await connectStatus(proxy.port, `127.0.0.1:${port}`), "HTTP/1.1 403 Forbidden", "a WebSocket or HTTPS tunnel to loopback");
  assert.equal(await connectStatus(proxy.port, `[::1]:${port}`), "HTTP/1.1 403 Forbidden");
  assert.equal(await connectStatus(proxy.port, `localhost:${port}`), "HTTP/1.1 403 Forbidden", "a name resolving to loopback, checked on the answer used to connect");
  assert.equal(await connectStatus(proxy.port, `10.0.0.1:443`), "HTTP/1.1 403 Forbidden");
  assert.equal(await connectStatus(proxy.port, `169.254.169.254:80`), "HTTP/1.1 403 Forbidden", "cloud metadata");
  assert.match(await connectStatus(proxy.port, "not a target"), /^HTTP\/1.1 4\d\d /);
  const plain = await proxiedGet(proxy.port, `http://127.0.0.1:${port}/`);
  assert.equal(plain.status, 403);
  assert.doesNotMatch(plain.body, /secret/);
  assert.equal((await proxiedGet(proxy.port, `http://localhost:${port}/`)).status, 403);
});

test("the proxy's tunnel and forwarding carry traffic when the target is allowed", async (t) => {
  const port = await localSite(t);
  const proxy = await startGuardedProxy({ allowPrivate: true });
  t.after(() => proxy.close());
  assert.equal(await connectStatus(proxy.port, `127.0.0.1:${port}`), "HTTP/1.1 200 Connection Established");
  const plain = await proxiedGet(proxy.port, `http://127.0.0.1:${port}/page`);
  assert.deepEqual([plain.status, plain.body], [200, "intranet secret"]);
});

test("Chrome is sent through the proxy for every connection, loopback included", async (t) => {
  const proxy = await startGuardedProxy();
  t.after(() => proxy.close());
  const args = proxyArgs(proxy);
  assert.ok(args.includes(`--proxy-server=http://127.0.0.1:${proxy.port}`));
  assert.ok(args.includes("--proxy-bypass-list=<-loopback>"), "Chrome's built-in loopback bypass is removed");
});
