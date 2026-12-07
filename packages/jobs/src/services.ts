import type { ServiceConfig } from "./config.js";
import type { SettingsStore } from "./store.js";
import { ArtifactStore } from "./artifacts.js";
import { FetchHttpClient, type HttpClient } from "./net.js";
import type { SupervisedBrowser } from "./browser.js";
import type { FormSession } from "./adapters/application.js";
import { PuppeteerFormSession } from "./form.js";
import { BrowserPageCapture, CaptureService } from "./capture.js";
import { Postings } from "./postings.js";
import { Sources } from "./sources.js";
import { Discovery } from "./discovery.js";
import { TaskQueue } from "./queue.js";
import { Reviews } from "./reviews.js";
import { Library } from "./library.js";
import { ResumeRenderer } from "./resume.js";
import { Applications } from "./applications.js";
import { PreparationService } from "./preparation.js";
import { SubmissionService } from "./submission.js";
import { Records } from "./records.js";
import { Screening } from "./screening.js";
import { DiscoveryScheduler } from "./scheduler.js";
import { TailoringRunner, type TailoringDeps } from "./runner.js";
import { createSpawner, type SpawnerExchange } from "./adapters/spawner.js";
import { TOKENLESS_PROVIDERS } from "./adapters/manual.js";
import { RunBridge } from "./bridge.js";
import type { DatabaseSync } from "node:sqlite";
import "./adapters/greenhouse.js";
import "./adapters/fixture.js";

/** Test and wiring seams; anything absent is built from the service configuration. */
export type ServiceDeps = { http?: HttpClient; capture?: CaptureService | null; now?: () => number; browser?: SupervisedBrowser; createSession?: () => FormSession;
  /** Polling and deadline overrides for the tailoring runner. */
  tailoring?: Pick<TailoringDeps, "sleep" | "pollMs" | "timeoutMs">; };

/**
 * One instance of each service per jobs process, shared by the HTTP routes and the
 * background worker, so both see the same browser, clock, HTTP client and scheduler.
 */
export function createServices(config: ServiceConfig, store: SettingsStore, dir: string, deps: ServiceDeps = {}) {
  const db = store.db, now = deps.now, browser = deps.browser;
  const artifacts = new ArtifactStore(db, dir);
  const http = deps.http ?? new FetchHttpClient({ allowPrivate: config.allowPrivateImport === true });
  const createSession = deps.createSession ?? (browser ? () => new PuppeteerFormSession(browser) : undefined);
  const capture = deps.capture !== undefined ? deps.capture
    : config.browserExecutablePath ? new CaptureService(new BrowserPageCapture(config.browserExecutablePath, browser)) : null;
  const postings = new Postings(db, artifacts, now);
  const sources = new Sources(db, now);
  const discovery = new Discovery(db, sources, postings, artifacts, http, now);
  const queue = new TaskQueue(db);
  const library = new Library(db, now);
  const reviews = new Reviews(db);
  const renderer = new ResumeRenderer(db, artifacts, library, now);
  // One bridge per process: drafts in progress survive a settings change.
  const bridge = new RunBridge({ db, library, renderer, now });
  // Rebuilt whenever settings change, so a new spawner, adapter or persona directory takes
  // effect on the next run without a restart. A run already in flight keeps its own runner.
  let tailoringCache: { revision: number; runner: TailoringRunner } | null = null;
  const tailoring = (): TailoringRunner | null => {
    const { revision, value: settings } = store.current();
    if (!config.spawnerToken && !TOKENLESS_PROVIDERS.has(settings.spawner.provider)) return null;
    const manual = settings.spawner.provider === "manual";
    if (tailoringCache?.revision !== revision) {
      tailoringCache = { revision, runner: new TailoringRunner({
        db, artifacts, library, renderer, queue, reviews, personasDir: settings.personaDirectory, dataDir: dir, now,
        bridge, bridgeUrl: settings.spawner.bridgeUrl ?? `http://127.0.0.1:${config.port}/mcp`,
        ...(settings.spawner.agentCwd ? { spawnerAgentCwd: settings.spawner.agentCwd } : {}),
        timeoutMs: (settings.spawner.timeoutMinutes ?? (manual ? 24 * 60 : 20)) * 60_000,
        ...deps.tailoring,
        // The provider comes from settings; swapping it is a settings change.
        spawner: createSpawner(settings.spawner.provider, { baseUrl: settings.spawner.baseUrl, token: config.spawnerToken ?? "",
          onExchange: exchange => logExchange(db, settings.spawner.provider, settings.spawner.baseUrl, exchange) }),
        spawnerProvider: settings.spawner.provider, spawnerInstance: settings.spawner.baseUrl,
      }) };
    }
    return tailoringCache.runner;
  };
  return {
    tailoring, bridge,
    config, store, db, dir, now, browser, artifacts, http, createSession, capture, postings, sources, discovery, queue, library,
    reviews, renderer,
    applications: new Applications({ db, artifacts, now }),
    preparation: new PreparationService({ store, db, artifacts, http, now, createSession }),
    submission: new SubmissionService({ store, db, artifacts, http, now, createSession, allowPrivate: config.allowPrivateImport === true }),
    records: new Records({ db, artifacts, now }),
    screening: new Screening(db, now),
    scheduler: new DiscoveryScheduler({ store, sources, discovery, queue, owner: `jobs-${process.pid}`, now }),
  };
}
export type Services = ReturnType<typeof createServices>;

/**
 * Records one spawner request and its response. Repeated identical status polls are
 * collapsed (a poll is logged when its answer changes), so the log stays readable while
 * every create, stop and state change is kept. Run tokens in a request are redacted.
 */
const lastPoll = new Map<string, string>();
export function logExchange(db: DatabaseSync, provider: string, instance: string, exchange: SpawnerExchange): void {
  const route = new URL(exchange.url).pathname;
  const sessionId = /\/sessions\/([^/]+)$/.exec(route)?.[1];
  if (exchange.method === "GET") {
    const key = `${instance} ${route}`, answer = `${exchange.status} ${exchange.error ?? ""} ${exchange.responseText ?? ""}`;
    if (lastPoll.get(key) === answer) return;
    lastPoll.set(key, answer);
    if (lastPoll.size > 1000) lastPoll.delete(lastPoll.keys().next().value!);
  }
  const body = exchange.requestBody as { label?: unknown } | null;
  // Correlate with the run: by the label a create carries, or by the session a route names.
  const label = typeof body?.label === "string" ? /:([0-9a-f-]{36})$/.exec(body.label)?.[1] : undefined;
  const run = label ? db.prepare("SELECT id FROM agent_runs WHERE id=?").get(label)
    : sessionId ? db.prepare("SELECT id FROM agent_runs WHERE spawner_session_id=? ORDER BY created_at DESC LIMIT 1").get(decodeURIComponent(sessionId)) : undefined;
  const redacted = exchange.requestBody === null ? null : JSON.stringify(exchange.requestBody).replace(/jrt_[A-Za-z0-9_-]+/g, "jrt_[redacted]");
  db.prepare(`INSERT INTO spawner_exchanges(run_id,provider,instance,method,url,request_json,status,response_text,error,started_at,duration_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(run ? String(run["id"]) : null, provider, instance, exchange.method, exchange.url,
    redacted === null ? null : (isJson(redacted) ? redacted : JSON.stringify(redacted)), exchange.status, exchange.responseText,
    exchange.error, new Date(exchange.startedAt).toISOString(), Math.max(0, Math.round(exchange.durationMs)));
}
const isJson = (text: string): boolean => { try { JSON.parse(text); return true; } catch { return false; } };
