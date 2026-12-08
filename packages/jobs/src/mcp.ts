import type { FastifyInstance, FastifyReply } from "fastify";
import { AppError } from "./errors.js";
import type { Caller, RunBridge } from "./bridge.js";

/**
 * MCP over Streamable HTTP, stateless and JSON-only: `POST /mcp` with a run token as its
 * bearer (one session of one stage). It implements the subset every tool-using client needs (initialize, ping,
 * tools/list, tools/call). No server-initiated stream is offered, so GET is 405.
 */
const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

export function mcpRoutes(app: FastifyInstance, bridge: () => RunBridge): void {
  app.get("/mcp", async (_req, reply) => reply.code(405).header("Allow", "POST").send());
  app.delete("/mcp", async (_req, reply) => reply.code(405).header("Allow", "POST").send());
  app.post("/mcp", async (req, reply) => {
    const auth = req.headers.authorization ?? "";
    let run;
    try { run = bridge().authenticate(auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined); }
    catch (error) {
      const failure = error instanceof AppError ? error : new AppError("bridge_unauthorized", "A valid session token is required", 401);
      return reply.code(failure.status).send({ jsonrpc: "2.0", id: null, error: { code: -32001, message: failure.message, data: { code: failure.code } } });
    }
    const body = req.body as Rpc | Rpc[] | undefined;
    const messages = Array.isArray(body) ? body : [body];
    const responses = messages.map(message => handle(bridge(), run, message)).filter((response): response is object => response !== null);
    if (!responses.length) return reply.code(202).send();
    return send(reply, Array.isArray(body) ? responses : responses[0]);
  });
}

function send(reply: FastifyReply, payload: unknown) {
  return reply.code(200).header("Content-Type", "application/json").send(payload);
}

function handle(bridge: RunBridge, run: Caller, message: Rpc | undefined): object | null {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return { jsonrpc: "2.0", id: message && "id" in message ? message.id ?? null : null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }
  // Notifications (no id) are acknowledged without a response.
  if (!("id" in message) || message.id === undefined) return null;
  const id = message.id;
  const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (message.method) {
    case "initialize": {
      const requested = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : SUPPORTED[0]!;
      return ok({ protocolVersion: SUPPORTED.includes(requested) ? requested : SUPPORTED[0], capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "job-finder-run", version: "1" },
        instructions: "Tools for one job-finder stage. Call get_task first; finish with the submit tool it names." });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: bridge.tools(run).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) });
    case "tools/call": {
      const name = params["name"];
      const args = params["arguments"] && typeof params["arguments"] === "object" && !Array.isArray(params["arguments"]) ? params["arguments"] as Record<string, unknown> : {};
      if (typeof name !== "string") return { jsonrpc: "2.0", id, error: { code: -32602, message: "tools/call needs a tool name" } };
      try {
        const result = bridge.call(run, name, args);
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: wrap(result), isError: false });
      } catch (error) {
        const failure = error instanceof AppError ? error : new AppError("tool_failed", error instanceof Error ? error.message : String(error));
        // A tool failure is a result the model can read and correct, not a protocol error.
        return ok({ content: [{ type: "text", text: `${failure.code}: ${failure.message}` }], isError: true });
      }
    }
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method ${message.method} is not supported` } };
  }
}

/** structuredContent must be an object. */
const wrap = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value : { result: value };
