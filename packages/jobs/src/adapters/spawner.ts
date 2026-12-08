import { AppError } from "../errors.js";

export type SpawnerSession = {id:string; label?:string};
/** An MCP server the agent must be connected to; the spawner turns it into harness config. */
export type McpServerConfig = {name:string; transport:"http"; url:string; headers?:Record<string,string>};
/**
 * A harness-agnostic request: which agent and model, what to tell it, and which MCP servers
 * and tools it gets. Turning that into a particular harness's flags or config files is the
 * spawner's job; this app never builds a command line.
 */
export type SpawnerCreateRequest = {
  /** Which agent harness to run (e.g. `claude`, `pi`); the spawner knows how to launch it. */
  harness:string; label:string; cols?:number; rows?:number;
  /** Model id for the agent, e.g. `openrouter/deepseek/deepseek-v4.1-flash`. */
  model?:string;
  /** The agent's complete instructions for this session. */
  prompt?:string;
  mcpServers?:McpServerConfig[];
  /** Allowlist of MCP tool names (unprefixed) the agent may call; anything else stays off. */
  tools?:string[];
  /** Generic creation key: a duplicate create must return the same session, not a second agent. */
  idempotencyKey?:string};
/**
 * What this app needs from a spawner: create a session from a request, and close one. It is
 * never polled. Whether an agent is still working is learned from its MCP calls, and a
 * session that went quiet is replaced, not inspected. A provider without `create` (manual)
 * spawns nothing: its stages are handed off by pasting.
 */
export interface AgentSpawner {
  readonly provider: string;
  create?(request:SpawnerCreateRequest, signal?:AbortSignal): Promise<SpawnerSession>;
  receipt?(key:string):Promise<{id:string;status:string}|null>;
  stop?(id:string, signal?:AbortSignal): Promise<void>;
}
/** One HTTP request to a spawner and what came back, for the exchange log. */
export type SpawnerExchange = {method:string; url:string; requestBody:unknown; status:number|null; responseText:string|null;
  error:string|null; startedAt:number; durationMs:number};
export type SpawnerOptions = {baseUrl:string; token:string;
  /** Called after every request, successful or not; the bearer token is never included. */
  onExchange?:(exchange:SpawnerExchange)=>void};
export type SpawnerConstructor = (options:SpawnerOptions) => AgentSpawner;

export class SwitchboardSpawner implements AgentSpawner {
  readonly provider = "switchboard";
  private readonly request: typeof fetch;
  constructor(private readonly options: SpawnerOptions, request: typeof fetch = fetch) {
    this.request = options.onExchange ? logged(request, options.onExchange) : request;
    const url = new URL(options.baseUrl);
    if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AppError("invalid_provider_config","Spawner URL must be an HTTP(S) base URL without credentials/query/fragment");
    if (!options.token) throw new AppError("missing_secret","Spawner credentials have not been configured");
  }
  async create(request:SpawnerCreateRequest, signal?:AbortSignal): Promise<SpawnerSession> {
    const value = await this.#send("/tasks", "POST", {
      harness:request.harness, label:request.label,
      ...(request.model?{model:request.model}:{}), ...(request.prompt?{prompt:request.prompt}:{}),
      ...(request.mcpServers?.length?{mcpServers:request.mcpServers}:{}), ...(request.tools?{tools:request.tools}:{}),
      ...(request.idempotencyKey?{idempotencyKey:request.idempotencyKey}:{}),
    }, signal);
    return normalizeSession(value);
  }
  async receipt(key:string):Promise<{id:string;status:string}|null>{
    const value=await this.#send("/task-receipts/"+encodeURIComponent(key),"GET",undefined,undefined,true);
    if(value===null)return null;
    const {id}=normalizeSession(value);
    const status=(value as Record<string,unknown>).status;
    if(typeof status!=="string")throw new AppError("spawner_protocol","Invalid task receipt",502);
    return {id,status};
  }
  async stop(id:string, signal?:AbortSignal): Promise<void> {
    await this.#send(`/sessions/${encodeURIComponent(id)}`, "DELETE", undefined, signal);
  }
  async #send(route:string, method:string, body:unknown, signal?:AbortSignal, missing=false): Promise<unknown> {
    const timeout = AbortSignal.timeout(15000);
    let response: Response;
    try {
      response = await this.request(this.options.baseUrl.replace(/\/$/, "")+route, {
        method, headers:{Authorization:`Bearer ${this.options.token}`,"Content-Type":"application/json"},
        body:body===undefined?undefined:JSON.stringify(body),
        signal:signal ? AbortSignal.any([signal,timeout]) : timeout, redirect:"error",
      });
    } catch { throw new AppError("spawner_unavailable","Spawner request failed or was cancelled",503); }
    if (missing && response.status===404)return null;
    if (!response.ok) throw new AppError(response.status===401?"spawner_auth":response.status>=500?"spawner_unavailable":"spawner_rejected",`Spawner rejected the request (${response.status})`,503);
    if (response.status === 204) return null;
    try { return await response.json(); } catch { throw new AppError("spawner_protocol","Invalid spawner response",502); }
  }
}
/** Wraps fetch so every request and its response (or failure) reaches the exchange log. */
function logged(request: typeof fetch, onExchange: (exchange: SpawnerExchange) => void): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const startedAt = Date.now(), url = String(input), method = init?.method ?? "GET";
    let requestBody: unknown = null;
    if (typeof init?.body === "string") { try { requestBody = JSON.parse(init.body); } catch { requestBody = init.body; } }
    const report = (status: number | null, responseText: string | null, error: string | null) => {
      try { onExchange({ method, url, requestBody, status, responseText, error, startedAt, durationMs: Date.now() - startedAt }); }
      catch { /* logging must never change the request's outcome */ }
    };
    let response: Response;
    try { response = await request(input, init); }
    catch (error) { report(null, null, error instanceof Error ? error.message : String(error)); throw error; }
    // Read a copy, so the caller still consumes the original body.
    const text = await response.clone().text().catch(() => null);
    report(response.status, text, null);
    return response;
  }) as typeof fetch;
}
/** A create response needs only the new session's id; anything else is the spawner's business. */
function normalizeSession(value:unknown): SpawnerSession {
  const row = value && typeof value==="object" ? value as Record<string,unknown> : null;
  if (!row || typeof row["id"]!=="string" || !row["id"]) throw new AppError("spawner_protocol","Spawner response has no session id",502);
  return {id:row["id"], ...(typeof row["label"]==="string"?{label:row["label"]}:{})};
}
/**
 * Provider registry: a different agent-spawning service is one adapter file plus one
 * `registerSpawnerProvider` call, selected by the `spawner.provider` setting — no changes
 * to workflow, runner or API code. The host daemon is a black box behind this contract.
 */
const providerFactories = new Map<string, SpawnerConstructor>();
export function registerSpawnerProvider(id:string, factory:SpawnerConstructor): void { providerFactories.set(id, factory); }
export function spawnerProviderIds(): string[] { return [...providerFactories.keys()].sort(); }
export function spawnerProviderRegistered(id:string): boolean { return providerFactories.has(id); }
/** The optional `providers` map is for tests that need an inline fixture implementation. */
export function createSpawner(provider:string, options:SpawnerOptions,
  providers?:Readonly<Record<string,SpawnerConstructor>>): AgentSpawner {
  const factory = providers
    ? (Object.hasOwn(providers,provider) ? providers[provider] : undefined)
    : providerFactories.get(provider);
  if (!factory) throw new AppError("unknown_provider",`Unknown spawner provider: ${provider}`);
  return factory(options);
}
registerSpawnerProvider("switchboard", opts => new SwitchboardSpawner(opts));
/** Spawns nothing: each stage is handed off by pasting its prompt and MCP config into any agent. */
registerSpawnerProvider("manual", () => ({ provider: "manual" }));
/** Providers that need no spawner token in service.json. */
export const TOKENLESS_PROVIDERS = new Set(["manual"]);
