import http from "node:http";
import net, { isIP } from "node:net";
import type { AddressInfo } from "node:net";
import { guardedLookup, isPrivateAddress } from "./net.js";

/** A running guarded proxy: Chrome is pointed at `url`, and `close` stops it. */
export type GuardedProxy = { url: string; port: number; close(): Promise<void> };

/** Headers that describe one hop, never forwarded. */
const HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade"];

/** host:port from a CONNECT target, IPv6 brackets removed. */
function hostPort(target: string, fallbackPort: number): { host: string; port: number } | null {
  const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(target) ?? /^([^:]+)(?::(\d+))?$/.exec(target);
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : fallbackPort;
  return port > 0 && port < 65536 ? { host: match[1]!, port } : null;
}

/**
 * The browser's private-network guard. Chrome sends every connection (pages, subresources,
 * WebSockets, redirects) through this proxy, and the proxy opens it with the checked DNS
 * answer the connection itself uses, so a hostile DNS server cannot answer public to a check
 * and private to Chrome (DNS rebinding), and nothing reaches a private address unchecked.
 * Listens on loopback only.
 */
export async function startGuardedProxy(options: { /** Test seam: let loopback targets through to exercise the tunnel. */ allowPrivate?: boolean } = {}): Promise<GuardedProxy> {
  const allowPrivate = options.allowPrivate === true;
  const lookup = guardedLookup(allowPrivate);
  // An IP address is connected to without a lookup, so it is checked here.
  const refusedLiteral = (host: string) => !allowPrivate && isIP(host) !== 0 && isPrivateAddress(host);
  const sockets = new Set<net.Socket>();

  const server = http.createServer((request, response) => {
    let target: URL;
    try { target = new URL(request.url ?? ""); } catch { response.writeHead(400).end(); return; }
    if (target.protocol !== "http:") { response.writeHead(400).end(); return; }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (refusedLiteral(host)) { response.writeHead(403).end(); return; }
    const headers = { ...request.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    const upstream = http.request({ host, port: Number(target.port || 80), path: `${target.pathname}${target.search}`, method: request.method, headers, lookup }, reply => {
      const replyHeaders = { ...reply.headers };
      for (const name of HOP_HEADERS) delete replyHeaders[name];
      response.writeHead(reply.statusCode ?? 502, replyHeaders);
      reply.pipe(response);
    });
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(403); response.end(); });
    request.pipe(upstream);
  });

  // HTTPS and WebSockets (ws and wss) arrive as CONNECT tunnels.
  server.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const target = hostPort(request.url ?? "", 443);
    const refuse = () => { if (!socket.destroyed) socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); };
    socket.on("error", () => undefined);
    if (!target || refusedLiteral(target.host)) { refuse(); return; }
    const upstream = net.connect({ host: target.host, port: target.port, lookup });
    let connected = false;
    upstream.once("connect", () => {
      connected = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    // Refused before connecting (a private answer, no answer): say so. Failed later: drop the tunnel.
    upstream.on("error", () => { if (!connected) refuse(); else socket.destroy(); });
    socket.on("close", () => upstream.destroy());
  });
  // A plain-HTTP upgrade sent to the proxy itself is never forwarded.
  server.on("upgrade", (_request: http.IncomingMessage, socket: net.Socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`, port,
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

/** Chrome's arguments for the guarded proxy: every connection, loopback included, goes through it. */
export function proxyArgs(proxy: GuardedProxy): string[] {
  return [`--proxy-server=${proxy.url}`, "--proxy-bypass-list=<-loopback>",
    // WebRTC would otherwise send UDP around the proxy.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];
}
