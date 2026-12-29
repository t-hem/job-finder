import { logProblem } from "./journal.js";
import type { ServiceConfig } from "./config.js";
import type { SettingsStore } from "./store.js";
import { FetchHttpClient, type HttpClient } from "./net.js";
import type { SupervisedBrowser } from "./browser.js";
import type { FormSession } from "./adapters/application.js";
import { PuppeteerFormSession } from "./form.js";
import { BrowserPageCapture, CaptureService } from "./capture.js";
import { Postings } from "./postings.js";
import { Sources } from "./sources.js";
import { Discovery } from "./discovery.js";
import { BoardFinder } from "./board-finder.js";
import { readInboxConfig } from "./inbox.js";
import { SchedulerLock } from "./lease.js";
import { Reviews } from "./reviews.js";
import { Library } from "./library.js";
import { ResumeRenderer } from "./resume.js";
import { Applications } from "./applications.js";
import { PreparationService } from "./preparation.js";
import { SubmissionService, CHALLENGE_WAIT_MS } from "./submission.js";
import { Records } from "./records.js";
import { Screening } from "./screening.js";
import { DiscoveryScheduler } from "./scheduler.js";
import { StageEngine, type SpawnerHandle } from "./stages.js";
import { createSpawner, TOKENLESS_PROVIDERS, type SpawnerExchange } from "./adapters/spawner.js";
import { RunBridge, bridgeTools } from "./bridge.js";
import { STAGE_PROMPTS_DIRECTORY } from "./stage-prompts.js";
import { AppError } from "./errors.js";
import { ensureCapture, type StartDeps } from "./start.js";
import type { DatabaseSync } from "node:sqlite";
import "./adapters/greenhouse.js";
import "./adapters/lever.js";
import "./adapters/ashby.js";
import "./adapters/breezy.js";
import "./adapters/teamtailor.js";
import "./adapters/workable.js";
import "./adapters/personio.js";
import "./adapters/recruitee.js";
import "./adapters/rippling.js";
import "./adapters/smartrecruiters.js";
import "./adapters/fixture.js";
import "./adapters/staffing.js";
import { LibraryFile } from "./library-file.js";
import { isReadOnly } from "./health.js";
import { ResumeFiles, chromePrinter } from "./resume-pdf.js";

/** Test and wiring seams; anything absent is built from the service configuration. */
export type ServiceDeps = { http?: HttpClient; capture?: CaptureService | null; now?: () => number; browser?: SupervisedBrowser; createSession?: () => FormSession;
  /** How long a send waits for a person to solve a puzzle; by default 8 minutes with a visible browser, else 0. */
  challengeWaitMs?: number;
  /** Replaces the configured spawner (tests). */
  spawner?: (settings: { provider: string; baseUrl: string }) => SpawnerHandle | null;
  /** Replaces the PDF résumé maker (tests). */
  resumeFiles?: ResumeFiles;
  /** Replaces this app's stage-prompts folder (tests). */
  stagePromptsDir?: string };

/**
 * One instance of each service per jobs process, shared by the HTTP routes and the
 * background worker, so both see the same browser, clock, HTTP client and scheduler.
 */
export function createServices(config: ServiceConfig, store: SettingsStore, dir: string, deps: ServiceDeps = {}) {
  const db = store.db, now = deps.now, browser = deps.browser;
  const http = deps.http ?? new FetchHttpClient({ allowPrivate: config.allowPrivateImport === true });
  const createSession = deps.createSession ?? (browser ? () => new PuppeteerFormSession(browser) : undefined);
  const capture = deps.capture !== undefined ? deps.capture
    : config.browserExecutablePath ? new CaptureService(new BrowserPageCapture(config.browserExecutablePath, browser)) : null;
  const postings = new Postings(db, now);
  const sources = new Sources(db, now);
  const discovery = new Discovery(db, sources, postings, http, now);
  const boardFinder = new BoardFinder(db, sources, http, now);
  const lock = new SchedulerLock(db);
  const library = new Library(db, now);
  // The career library's editable file; the process that serves the app syncs and watches it.
  const libraryFile = new LibraryFile(library, dir, now, isReadOnly(dir));
  const reviews = new Reviews(db, now);
  const renderer = new ResumeRenderer(db, library, now);
  const resumeFiles = deps.resumeFiles ?? new ResumeFiles(db, config.browserExecutablePath ? chromePrinter(config.browserExecutablePath) : null, now);
  const applications = new Applications({ db, now });
  // The spawner is rebuilt when settings change, so a new provider or address takes effect
  // on the next dispatch without a restart.
  let spawnerCache: { revision: number; handle: SpawnerHandle | null } | null = null;
  const spawner = (): SpawnerHandle | null => {
    const { revision, value: settings } = store.current();
    if (spawnerCache?.revision === revision) return spawnerCache.handle;
    const { provider, baseUrl } = settings.spawner;
    let handle: SpawnerHandle | null = null;
    if (deps.spawner) handle = deps.spawner({ provider, baseUrl });
    else if (config.spawnerToken || TOKENLESS_PROVIDERS.has(provider)) {
      handle = { provider, instance: baseUrl, spawner: createSpawner(provider, { baseUrl, token: config.spawnerToken ?? "",
        onExchange: exchange => {
          // Receipt checks run every minute per quiet run, so only their failures are kept: in the journal, not the request log.
          const route = new URL(exchange.url).pathname;
          if (route.includes("/task-receipts/")) { journalExchange(provider, baseUrl, exchange, route, null); return; }
          logExchange(db, provider, baseUrl, exchange);
        } }) };
    }
    spawnerCache = { revision, handle };
    return handle;
  };
  const stagePromptsDir = deps.stagePromptsDir ?? STAGE_PROMPTS_DIRECTORY;
  const engine = new StageEngine({ db, store, library, renderer, reviews, applications, now, spawner, submissionSecret:config.token,
    bridgeUrl: () => store.current().value.spawner.bridgeUrl ?? `http://127.0.0.1:${config.port}/mcp`,
    toolNames: (stage, promptTools) => bridgeTools(stage, promptTools).map(tool => tool.name), stagePromptsDir });
  const bridge = new RunBridge({ db, library, renderer, engine: () => engine, now });
  // Preparing takes a stale capture again with the same rules as starting (set once built).
  let startDeps: StartDeps | undefined;
  const services = {
    engine, bridge, spawner, lock, stagePromptsDir,
    config, store, db, dir, now, browser, http, createSession, capture, postings, sources, discovery, boardFinder, library, libraryFile,
    reviews, renderer, applications, resumeFiles,
    // Only a spawner that starts sessions can answer by itself; otherwise the questions come
    // straight to you rather than waiting on a stage nobody starts.
    preparation: new PreparationService({ store, db, dir, http, now, createSession, resumeFiles,
      refreshCapture: async applicationId => {
        if (!startDeps) return null;
        const outcome = await ensureCapture(startDeps, applicationId, now);
        return "cancelled" in outcome ? outcome : null;
      },
      answerer: input => {
      if (!spawner()?.spawner.create) throw new AppError("spawner_unavailable", "no agent spawner is set up to start it");
      return engine.answer(input);
    } }),
    submission: new SubmissionService({ store, db, dir, http, now, createSession, allowPrivate: config.allowPrivateImport === true,
      // Only a window someone can see can be handed to them.
      challengeWaitMs: deps.challengeWaitMs ?? (config.browserVisible === true ? CHALLENGE_WAIT_MS : 0),
      // The code inbox (data/email-inbox.json), read at each send so setting it up needs no restart.
      codeInbox: () => { try { return readInboxConfig(dir); } catch (error) { logProblem("error", "code-inbox", "The code inbox settings (data/email-inbox.json) could not be read; codes will not be fetched from email", { kind: error instanceof Error ? error.name : "unknown" }); return null; } } }),
    records: new Records({ db, now }),
    screening: new Screening(db, now),
    scheduler: new DiscoveryScheduler({ store, sources, discovery, lock, owner: `jobs-${process.pid}`, now }),
  };
  startDeps = services;
  return services;
}
export type Services = ReturnType<typeof createServices>;

/**
 * Records one spawner request and its response, tied to the session (and stage) it was for:
 * by the session id a create's label ends with, or by the spawner session a route names.
 * Session tokens in a request are redacted.
 */
export function logExchange(db: DatabaseSync, provider: string, instance: string, exchange: SpawnerExchange): void {
  const route = new URL(exchange.url).pathname;
  const external = /\/sessions\/([^/]+)$/.exec(route)?.[1];
  const body = exchange.requestBody as { label?: unknown } | null;
  const own = typeof body?.label === "string" ? /:([0-9a-f-]{36})$/.exec(body.label)?.[1] : undefined;
  const session = (own ? db.prepare("SELECT id,stage_run_id FROM agent_sessions WHERE id=?").get(own)
    : external ? db.prepare("SELECT id,stage_run_id FROM agent_sessions WHERE external_id=? AND provider=? ORDER BY created_at DESC LIMIT 1").get(decodeURIComponent(external), provider)
    : undefined) as Record<string, unknown> | undefined;
  const redacted = exchange.requestBody === null ? null : JSON.stringify(exchange.requestBody).replace(/jrt_[A-Za-z0-9_-]+/g, "jrt_[redacted]");
  db.prepare(`INSERT INTO spawner_exchanges(stage_run_id,session_id,provider,instance,method,url,request_json,status,response_text,error,started_at,duration_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(session ? String(session["stage_run_id"]) : null, session ? String(session["id"]) : null, provider, instance,
    exchange.method, exchange.url, redacted === null ? null : (isJson(redacted) ? redacted : JSON.stringify(redacted)), exchange.status, exchange.responseText,
    exchange.error, new Date(exchange.startedAt).toISOString(), Math.max(0, Math.round(exchange.durationMs)));
  journalExchange(provider, instance, exchange, route, session ? String(session["stage_run_id"]) : null);
}

/**
 * Switchboard unreachable or answering 5xx is an error; a 4xx is a warning (a request it refused),
 * except a 404 for a session that is already gone, which is the normal end of a cleanup.
 */
export function journalExchange(provider: string, instance: string, exchange: SpawnerExchange, route: string, stageRunId: string | null): void {
  const status = exchange.status;
  if (!exchange.error && (status === null || status < 400)) return;
  if (status === 404 && (exchange.method === "DELETE" || /\/task-receipts\//.test(route))) return;
  const level = exchange.error || status === null || status >= 500 ? "error" : "warning";
  const what = exchange.error ? `could not be reached (${exchange.error})` : `answered ${status}`;
  logProblem(level, "switchboard", `${provider} ${exchange.method} ${route} ${what}`,
    { provider, instance, method: exchange.method, route, status, error: exchange.error, response: (exchange.responseText ?? "").slice(0, 1000), stageRunId, durationMs: Math.round(exchange.durationMs) },
    `switchboard:${exchange.method}:${route.replace(/[0-9a-f-]{20,}/g, ":id")}:${status ?? exchange.error}`);
}
const isJson = (text: string): boolean => { try { JSON.parse(text); return true; } catch { return false; } };
