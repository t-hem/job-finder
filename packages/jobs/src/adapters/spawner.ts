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
  /** Model id for the agent, e.g. `openrouter/deepseek/deepseek-v4.1-flash`. Required by Switchboard. */
  model:string;
  /** The agent's complete instructions for this session. */
  prompt?:string;
  mcpServers?:McpServerConfig[];
  /** Allowlist of MCP tool names (unprefixed) the agent may call; anything else stays off. */
  tools?:string[];
  /** Generic creation key: a duplicate create must return the same session, not a second agent. */
  idempotencyKey?:string};
/**
 * Stage progress comes from the agent's MCP calls. Providers can expose a keyed
 * receipt to recover an uncertain submission and check whether idle work can be replaced.
 * A manual provider hands the stage off without spawning a session.
 */
export interface AgentSpawner {
  readonly provider: string;
  create?(request:SpawnerCreateRequest, signal?:AbortSignal): Promise<SpawnerSession>;
  receipt?(key:string):Promise<TaskReceipt|null>;
  stop?(id:string, signal?:AbortSignal): Promise<void>;
}
/** One HTTP request to a spawner and what came back, for the exchange log. */
export type SpawnerExchange = {method:string; url:string; requestBody:unknown; status:number|null; responseText:string|null;
  error:string|null; startedAt:number; durationMs:number};
export type SpawnerOptions = {baseUrl:string; token:string;
  /** Called after every request, successful or not; the bearer token is never included. */
  onExchange?:(exchange:SpawnerExchange)=>void};
/**
 * What became of a task's terminal at Switchboard (its execution view, v2), apart from any
 * result: `pending` not launched yet; `open` the terminal exists (a failed model turn or silence
 * does not close it); `complete` it closed (`reason` exited or requested_close); `error` it was
 * never launched; `unknown` unconfirmed until Switchboard reconciles it. Whether the work was
 * done is never read from here: that is this app's own finish tool.
 */
export type TaskExecution = { status:"pending"|"open"|"complete"|"error"|"unknown"; reason:string|null; exitCode:number|null;
  error:{ code:string; message:string|null }|null };
export const EXECUTION_STATES = new Set(["pending","open","complete","error","unknown"]);
/** A task at Switchboard: its terminal, and while a model turn has failed, why (the harness's error). */
export type TaskReceipt = { id:string; execution:TaskExecution; stall?:{ stopReason:string|null; message:string|null; at:number|null } };
export type SpawnerConstructor = (options:SpawnerOptions) => AgentSpawner;

/** How job-finder identifies itself to Switchboard: tasks, receipts and stops are scoped to it. */
export const SWITCHBOARD_SOURCE = "job-finder";

/**
 * Every request to Switchboard waits its turn here: one starts at most once per `SEND_GAP_MS`,
 * in the order they were made, whoever makes them (the dispatcher, a button, a background job).
 * Kept per Switchboard address, across spawner instances. A refused request (429) is not
 * retried here: the stage goes back in line for the wait Switchboard asks for.
 */
export const SEND_GAP_MS = 1000;
const lanes = new Map<string, Promise<void>>();
export function paced<T>(lane: string, send: () => Promise<T>, gapMs = SEND_GAP_MS): Promise<T> {
  const turn = (lanes.get(lane) ?? Promise.resolve()).then(() => undefined);
  const result = turn.then(send);
  // The next request may start a gap after this one started, whether it succeeded or not.
  lanes.set(lane, turn.then(() => new Promise<void>(resolve => setTimeout(resolve, gapMs))));
  return result;
}

/**
 * Switchboard's generic task intake. The bearer is Switchboard's shared intake key
 * (`taskIntakeKey` in its host.json), kept in service.json as `spawnerToken`.
 * - POST /tasks takes `source`, `harness` and `model` (all required) plus the launch envelope,
 *   and answers 201 with the task id (and its session id). A reused idempotency key answers 409 with the original
 *   task in `detail.taskId`: our key is the session id, so that is this session's own earlier
 *   submission (a replay after a lost acknowledgement) and it is adopted, never launched twice.
 * - GET /task-receipts/{key} gives the task's execution view (v2) and any stall; DELETE
 *   /sessions/{taskId} stops it. Both name the source in `X-Switchboard-Source`.
 */
export class SwitchboardSpawner implements AgentSpawner {
  readonly provider = "switchboard";
  private readonly request: typeof fetch;
  /** Tests set a shorter gap; the service uses SEND_GAP_MS. */
  gapMs = SEND_GAP_MS;
  constructor(private readonly options: SpawnerOptions, request: typeof fetch = fetch) {
    this.request = options.onExchange ? logged(request, options.onExchange) : request;
    const url = new URL(options.baseUrl);
    if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AppError("invalid_provider_config","Spawner URL must be an HTTP(S) base URL without credentials/query/fragment");
    if (!options.token) throw new AppError("missing_secret","Spawner credentials have not been configured");
  }
  async create(request:SpawnerCreateRequest, signal?:AbortSignal): Promise<SpawnerSession> {
    if (!request.model?.trim()) throw new AppError("spawner_rejected","Switchboard needs a model for every task; set one in the stage prompt",400);
    const value = await this.#send("/tasks", "POST", {
      source:SWITCHBOARD_SOURCE, harness:request.harness, model:request.model, label:request.label,
      ...(request.prompt?{prompt:request.prompt}:{}),
      ...(request.mcpServers?.length?{mcpServers:request.mcpServers}:{}), ...(request.tools?{tools:request.tools}:{}),
      ...(request.idempotencyKey?{idempotencyKey:request.idempotencyKey}:{}),
    }, signal);
    return normalizeSession(value);
  }
  async receipt(key:string):Promise<TaskReceipt|null>{
    const value=await this.#send("/task-receipts/"+encodeURIComponent(key),"GET",undefined,undefined,true);
    if(value===null)return null;
    const {id}=normalizeSession(value);
    const text=(field:unknown)=>typeof field==="string"?field.slice(0,2000):null;
    const view=(value as Record<string,unknown>).execution as Record<string,unknown>|null|undefined;
    if(!view || typeof view!=="object" || !EXECUTION_STATES.has(String(view.status)))throw new AppError("spawner_protocol","Task receipt has no execution view",502);
    const failure=view.error && typeof view.error==="object" ? view.error as Record<string,unknown> : null;
    const execution:TaskExecution={status:view.status as TaskExecution["status"], reason:text(view.reason),
      exitCode:typeof view.exitCode==="number"?view.exitCode:null, error:failure?{code:text(failure.code)??"error",message:text(failure.message)}:null};
    const stall=(value as Record<string,unknown>).stall;
    if(stall && typeof stall==="object"){
      const entry=stall as Record<string,unknown>;
      return {id,execution,stall:{stopReason:text(entry.stopReason),message:text(entry.message),at:typeof entry.at==="number"?entry.at:null}};
    }
    return {id,execution};
  }
  async stop(id:string, signal?:AbortSignal): Promise<void> {
    await this.#send(`/sessions/${encodeURIComponent(id)}`, "DELETE", undefined, signal);
  }
  async #send(route:string, method:string, body:unknown, signal?:AbortSignal, missing=false): Promise<unknown> {
    let response: Response;
    try {
      // The 15-second limit runs from when the request is sent, not while it waits its turn.
      response = await paced(this.options.baseUrl, () => {
        const timeout = AbortSignal.timeout(15000);
        return this.request(this.options.baseUrl.replace(/\/$/, "")+route, {
          method, headers:{Authorization:`Bearer ${this.options.token}`,"Content-Type":"application/json","X-Switchboard-Source":SWITCHBOARD_SOURCE},
          body:body===undefined?undefined:JSON.stringify(body),
          signal:signal ? AbortSignal.any([signal,timeout]) : timeout, redirect:"error",
        });
      }, this.gapMs);
    } catch { throw new AppError("spawner_unavailable","Spawner request failed or was cancelled",503); }
    if (missing && response.status===404)return null;
    if (response.status===409 && route==="/tasks" && method==="POST") {
      // Already accepted under this session's key: the same task, not a new one.
      const body = await response.json().catch(()=>null) as {detail?:{taskId?:unknown}}|null;
      if (typeof body?.detail?.taskId==="string" && body.detail.taskId) return {id:body.detail.taskId};
      throw new AppError("spawner_protocol","Switchboard reported a duplicate without the original task",502);
    }
    if (!response.ok) {
      const body = await response.json().catch(()=>null) as {error?:unknown;reason?:unknown;missing?:unknown;retryAfterMs?:unknown}|null;
      const why = [body?.error,body?.reason].filter((x):x is string=>typeof x==="string"&&!!x).map(x=>x.slice(0,300)).join(": ");
      const missingFields = Array.isArray(body?.missing) ? ` (missing ${body!.missing.join(", ")})` : "";
      throw new AppError(response.status===401?"spawner_auth":response.status>=500||response.status===429?"spawner_unavailable":"spawner_rejected",
        `Switchboard refused the request (${response.status})${why?": "+why:""}${missingFields}`,503,[],retryAfter(response,body?.retryAfterMs));
    }
    if (response.status === 204) return null;
    try { return await response.json(); } catch { throw new AppError("spawner_protocol","Invalid spawner response",502); }
  }
}
/** Switchboard's own retry delay: `Retry-After` (seconds or a date), else `retryAfterMs` in the body. */
export function retryAfter(response:Response, bodyMs:unknown):number|undefined {
  const header=response.headers.get("retry-after");
  if(header){
    const seconds=Number(header);
    const ms=Number.isFinite(seconds)?seconds*1000:Date.parse(header)-Date.now();
    if(Number.isFinite(ms)&&ms>=0)return ms;
  }
  return typeof bodyMs==="number"&&Number.isFinite(bodyMs)&&bodyMs>=0?bodyMs:undefined;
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
