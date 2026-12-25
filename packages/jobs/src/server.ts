import { logFailure } from "./journal.js";
import fs from "node:fs";
import { dashboardRoutes } from "./dashboard.js";
import { postingsRoutes } from "./postings-api.js";
import { boardFinderRoutes } from "./board-finder-api.js";
import { rebalanceNow } from "./priority.js";
import { createServices, type ServiceDeps, type Services } from "./services.js";
import { libraryRoutes } from "./library-api.js";
import { stagePromptsRoutes } from "./stage-prompts-api.js";
import { mcpRoutes } from "./mcp.js";
import { workRoutes } from "./work-api.js";
import { spawnerProviderRegistered } from "./adapters/spawner.js";
import Fastify, { type FastifyError } from "fastify";
import type { ServiceConfig } from "./config.js";
import { AppError, SourceError } from "./errors.js";
import { applicationsRoutes } from "./applications-api.js";
import type { SupervisedBrowser } from "./browser.js";
import { schedulerStatus } from "./scheduler.js";
import { submissionRoutes } from "./submission-api.js";
import { recordsRoutes } from "./records-api.js";
import { questionsRoutes } from "./questions-api.js";
import { isReadOnly } from "./health.js";
import { adapterTodoSummary } from "./adapter-todo.js";
import { schedulerRoutes } from "./scheduler-api.js";
import { screeningRoutes } from "./screening-api.js";
import { settingsUpdateSchema, type Settings } from "./settings.js";
import type { SettingsStore } from "./store.js";

const LOOPBACK = new Set(["localhost","127.0.0.1","[::1]"]);
/**
 * Who may use this service: there is no login. A request must be addressed to this machine by
 * a name it answers to: loopback (any port), or a host in `allowedHosts` (its `tailscale serve`
 * name). A web page cannot make the browser send either, so DNS rebinding cannot reach it. A
 * request through an allowed host must also carry the Tailscale login that `tailscale serve`
 * adds, and that login must be listed when `tailscaleLogins` is set.
 */
export function checkAccess(config: Pick<ServiceConfig,"allowedHosts"|"tailscaleLogins">, headers: Record<string, string | string[] | undefined>): void {
  const host = String(headers["host"] ?? "").toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
  if (LOOPBACK.has(name)) return;
  if (!(config.allowedHosts ?? []).includes(name)) throw new AppError("host_denied", "This service only answers on this machine and its configured host names", 403);
  const login = headers["tailscale-user-login"];
  if (typeof login !== "string" || !login) throw new AppError("tailscale_identity_missing", "Requests through this host must come through tailscale serve", 403);
  const allowed = config.tailscaleLogins;
  if (allowed?.length && !allowed.includes(login.toLowerCase())) throw new AppError("tailscale_identity_denied", "That Tailscale login may not use this service", 403);
}

export function buildServer(config:ServiceConfig, store:SettingsStore, dir:string,
  options:{uiDir?:URL; deps?:ServiceDeps; browser?:SupervisedBrowser; services?:Services} = {}) {
  const services = options.services ?? createServices(config, store, dir, {...options.deps, browser:options.deps?.browser ?? options.browser});
  const uiDir = options.uiDir ?? new URL("../../jobs-ui/dist/", import.meta.url);
  const app = Fastify({logger:false,bodyLimit:256*1024,ajv:{customOptions:{coerceTypes:false,removeAdditional:false,useDefaults:false}}});

  app.addHook("onRequest",async(req,reply)=>{
    reply.header("Cache-Control","no-store");
    reply.header("X-Content-Type-Options","nosniff");
    checkAccess(config, req.headers);
    const origin = req.headers.origin;
    if (origin) {
      // Same host, directly (http) or through an HTTPS proxy such as `tailscale serve`.
      const sameOrigin = origin===`http://${req.headers.host}` || origin===`https://${req.headers.host}`;
      if (!sameOrigin && !config.allowedOrigins.includes(origin)) throw new AppError("origin_denied","UI origin is not allowed",403);
      reply.header("Access-Control-Allow-Origin",origin).header("Vary","Origin");
      reply.header("Access-Control-Allow-Headers","Authorization, Content-Type").header("Access-Control-Allow-Methods","GET, PUT, POST, OPTIONS");
    }
    if(req.method==="OPTIONS")return reply.code(204).send();
    if (!req.url.startsWith("/api/")) return;
    // A restored archive is inspectable but never dispatches: every write is refused.
    if (isReadOnly(dir) && (req.method === "POST" || req.method === "PUT"))
      throw new AppError("read_only_archive", "This data directory is a read-only restore; no work is dispatched from it", 409);
  });
  app.setErrorHandler<FastifyError>((error, request, reply)=>{
    if (error instanceof AppError) return reply.code(error.status).send({error:{code:error.code,message:error.message,fields:error.fields}});
    // Adapter-boundary failures keep their code; retryability decides the status, never a 500.
    if (error instanceof SourceError) return reply.code(error.retryable ? 503 : 400).send({error:{code:error.code,message:error.message,fields:[]}});
    if (error.validation) return reply.code(400).send({error:{code:"invalid_request",message:"Request validation failed",fields:error.validation.map(v=>({path:v.instancePath,message:v.message??"Invalid value"}))}});
    const status=error.statusCode && error.statusCode<500 ? error.statusCode : 500;
    // The client is told nothing internal; the service's own log keeps what happened.
    if (status===500) logFailure("http", `Unexpected error answering ${request.method} ${request.url.split("?")[0]}`, error);
    return reply.code(status).send({error:{code:status===500?"internal_error":"invalid_request",message:status===500?"Operation failed; previous committed data is retained":"Invalid request",fields:[]}});
  });
  app.get("/health", async()=>({service:"switchboard-jobs",version:"0.1.0",apiVersion:1}));
  app.get("/api/status",async()=>({scheduler:schedulerStatus(store,store.db,services.now?.()),dataDirectory:dir,
    capabilities:{settings:true,import:true,discovery:true,screening:true,capture:Boolean(config.browserExecutablePath),resumes:true,pdf:Boolean(config.browserExecutablePath),agents:true,applications:true,submissions:Boolean(config.browserExecutablePath),records:true},
    readOnly:isReadOnly(dir), adapterTodo:adapterTodoSummary(store.db),
    bootstrap:{port:config.port,allowedOrigins:config.allowedOrigins,allowedHosts:config.allowedHosts??[],allowPrivateImport:config.allowPrivateImport===true}}));
  app.get("/api/settings",async()=>store.current());
  app.put<{Body:{expectedRevision:number;value:Settings}}>("/api/settings",{schema:{body:settingsUpdateSchema}},async(req)=>{
    const url = new URL(req.body.value.spawner.baseUrl);
    if (url.username || url.password || url.search || url.hash) throw new AppError("invalid_settings","Use a base URL without credentials/query/fragment",400,[{path:"/spawner/baseUrl",message:"Credentials and query parameters are not allowed"}]);
    // A provider is a registered adapter, not a free-form string: swapping it is a setting change.
    if (!spawnerProviderRegistered(req.body.value.spawner.provider))
      throw new AppError("unknown_provider","Spawner provider is not registered",400,[{path:"/spawner/provider",message:"No registered spawner provider by that id"}]);
    const saved = store.update(req.body.expectedRevision,req.body.value);
    // A new per-company limit takes effect at once.
    rebalanceNow(services);
    return saved;
  });
  // The run bridge also needs each agent session's own token.
  mcpRoutes(app, () => {
    if (isReadOnly(dir)) throw new AppError("read_only_archive", "This data directory is a read-only restore", 409);
    return services.bridge;
  });
  for (const routes of [dashboardRoutes,postingsRoutes,boardFinderRoutes,applicationsRoutes,submissionRoutes,recordsRoutes,libraryRoutes,stagePromptsRoutes,schedulerRoutes,screeningRoutes,workRoutes,questionsRoutes])
    routes(app,services);
  for (const [route,name,type] of [["/","index.html","text/html"],["/app.js","app.js","text/javascript"],["/style.css","style.css","text/css"],["/favicon.svg","favicon.svg","image/svg+xml"],["/favicon.ico","favicon.svg","image/svg+xml"]] as const) {
    app.get(route,async(_req,reply)=>{
      const file=new URL(name,uiDir);
      if (!fs.existsSync(file)) return reply.code(503).send({error:{code:"ui_not_built",message:"Build packages/jobs-ui first"}});
      reply.header("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      return reply.type(type).send(fs.readFileSync(file));
    });
  }
  app.addHook("onClose",async()=>{await services.capture?.close();store.close();});
  return app;
}
