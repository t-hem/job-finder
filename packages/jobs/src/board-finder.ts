import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError, SourceError } from "./errors.js";
import { BOARD_LISTING, retryAfterMs, withRetries, type HttpClient } from "./net.js";
import { htmlToText } from "./html.js";
import { boardFromUrl, boardKey, urlsIn, type BoardRef } from "./boards.js";
import { createSourceAdapter, type SourceConfig } from "./adapters/source.js";
import type { Sources, SourceRow } from "./sources.js";
import { Screening } from "./screening.js";
import type { Filters } from "./filtering.js";
import { ADAPTER_TODO } from "./adapter-todo.js";

/**
 * The board finder: reads public places where company job boards are linked, keeps every board
 * an existing source adapter can read as a candidate, checks each against that adapter, and adds
 * the ones you pick as sources. It never enables a source by itself and never applies anywhere;
 * a dismissed board is remembered so it is never proposed again.
 */

export type FoundUrl = { url: string; via: string; detail?: string; company?: string };
export type HarvestResult = { urls: FoundUrl[]; complete: boolean; checkpoint: unknown | null; note?: string; read?: number };
/**
 * A harvester that reads a lot hands over each batch as it goes, with the checkpoint after it:
 * the batch is stored and the checkpoint saved at once, so a restart loses at most one page and
 * nothing large is held in memory.
 */
export type HarvestProgress = (batch: { urls: FoundUrl[]; read: number; checkpoint: unknown | null }) => void;
export type HarvestOptions = Record<string, unknown>;
export interface BoardHarvester {
  readonly id: string;
  harvest(http: HttpClient, options: HarvestOptions, checkpoint: unknown | null, progress?: HarvestProgress): Promise<HarvestResult>;
}

export type CandidateState = "found" | "checked" | "invalid" | "added" | "dismissed";
export type CandidateCheck = {
  postings: number; wanted: number; complete: boolean; titles: string[];
  filtersFrom: string | null; error?: { code: string; message: string };
};
export type Candidate = {
  id: string; boardKey: string; adapterId: string; boardId: string; region: "eu" | null; companyName: string | null;
  exampleUrl: string; foundVia: { via: string; detail?: string; at: string }[]; state: CandidateState;
  check: CandidateCheck | null; checkedAt: string | null; sourceId: string | null;
  /** False on a site whose applications use the manual handoff (no form adapter yet). */
  formAdapter: boolean; createdAt: string; updatedAt: string;
};

const parse = (row: Record<string, unknown>): Candidate => ({
  id: String(row["id"]), boardKey: String(row["board_key"]), adapterId: String(row["adapter_id"]), boardId: String(row["board_id"]),
  region: row["region"] === "eu" ? "eu" : null, companyName: row["company_name"] === null ? null : String(row["company_name"]),
  exampleUrl: String(row["example_url"]), foundVia: JSON.parse(String(row["found_via_json"])) as Candidate["foundVia"],
  state: String(row["state"]) as CandidateState, check: row["check_json"] === null ? null : JSON.parse(String(row["check_json"])) as CandidateCheck,
  checkedAt: row["checked_at"] === null ? null : String(row["checked_at"]), sourceId: row["source_id"] === null ? null : String(row["source_id"]),
  formAdapter: !(String(row["adapter_id"]) in ADAPTER_TODO), createdAt: String(row["created_at"]), updatedAt: String(row["updated_at"]),
});

/** At most this many entries of `found_via_json` are kept per board; the first sighting stays. */
const MAX_SIGHTINGS = 10;
/** Postings read from one board when checking it: enough to judge it, never a whole scan. */
const CHECK_CAP = 200;

const harvesters = new Map<string, BoardHarvester>();
export function registerHarvester(harvester: BoardHarvester): void { harvesters.set(harvester.id, harvester); }
export function harvesterIds(): string[] { return [...harvesters.keys()].sort(); }

export class BoardFinder {
  readonly screening: Screening;
  /** Harvesters running in this process: a second start of the same one is refused, not run alongside. */
  private readonly active = new Set<string>();
  constructor(readonly db: DatabaseSync, readonly sources: Sources, readonly http: HttpClient, readonly now: () => number = Date.now) {
    this.screening = new Screening(db, now);
    // Nothing runs when the service starts: a run still marked running was cut off by a stop.
    db.prepare(`UPDATE board_finder_runs SET state='partial', finished_at=?, error_json=? WHERE state='running'`)
      .run(new Date(now()).toISOString(), JSON.stringify({ code: "interrupted", message: "The service stopped during this run; the next run carries on from its last checkpoint" }));
  }
  private time(): string { return new Date(this.now()).toISOString(); }

  list(options: { state?: CandidateState; limit?: number } = {}): Candidate[] {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    const rows = options.state
      ? this.db.prepare(`SELECT * FROM board_candidates WHERE state=? ORDER BY coalesce(json_extract(check_json,'$.wanted'),-1) DESC, updated_at DESC LIMIT ?`).all(options.state, limit)
      : this.db.prepare(`SELECT * FROM board_candidates ORDER BY updated_at DESC LIMIT ?`).all(limit);
    return (rows as Record<string, unknown>[]).map(parse);
  }
  get(id: string): Candidate | null {
    const row = this.db.prepare("SELECT * FROM board_candidates WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? parse(row) : null;
  }
  counts(): Record<CandidateState, number> {
    const out: Record<CandidateState, number> = { found: 0, checked: 0, invalid: 0, added: 0, dismissed: 0 };
    for (const row of this.db.prepare("SELECT state, count(*) AS n FROM board_candidates GROUP BY state").all() as { state: CandidateState; n: number }[]) out[row.state] = Number(row.n);
    return out;
  }
  runs(limit = 20): Record<string, unknown>[] {
    return (this.db.prepare("SELECT * FROM board_finder_runs ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as Record<string, unknown>[]).map(row => ({
      id: row["id"], via: row["via"], state: row["state"], options: JSON.parse(String(row["options_json"])),
      counts: row["counts_json"] === null ? null : JSON.parse(String(row["counts_json"])),
      error: row["error_json"] === null ? null : JSON.parse(String(row["error_json"])), createdAt: row["created_at"], finishedAt: row["finished_at"],
    }));
  }

  /** Board keys of every configured source, so a board you already have is never proposed. */
  private configuredBoards(): Map<string, SourceRow> {
    const out = new Map<string, SourceRow>();
    for (const source of this.sources.list()) {
      const { boardId, region } = source.config;
      if (typeof boardId !== "string" || !boardId) continue;
      out.set(boardKey({ adapterId: source.adapterId, boardId, ...(region === "eu" ? { region } : {}) }), source);
    }
    return out;
  }

  /** The resume point the last unfinished run of this harvester left. */
  private resumePoint(via: string): unknown | null {
    const row = this.db.prepare(`SELECT state, checkpoint_json FROM board_finder_runs WHERE via=? AND state IN('completed','partial','failed')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(via) as Record<string, unknown> | undefined;
    if (!row || row["state"] === "completed" || row["checkpoint_json"] === null) return null;
    try { return JSON.parse(String(row["checkpoint_json"])); } catch { return null; }
  }

  /** Reads one harvester and records every board it links that an adapter can read. */
  async harvest(via: string, options: HarvestOptions = {}): Promise<{ runId: string; urls: number; boards: number; created: number; alreadySources: number; complete: boolean; note?: string }> {
    const harvester = harvesters.get(via);
    if (!harvester) throw new AppError("unknown_harvester", `No board finder source is registered as ${via}`, 400);
    if (this.active.has(via)) throw new AppError("harvest_running", `A ${via} search is already running; its result appears when it finishes`, 409);
    this.active.add(via);
    try { return await this.#harvest(harvester, via, options); } finally { this.active.delete(via); }
  }
  /**
   * Starts a harvest in the background and returns at once (a search can take minutes, longer
   * than a web request should stay open); its run row records the outcome.
   */
  start(via: string, options: HarvestOptions = {}): { started: string } {
    if (!harvesters.has(via)) throw new AppError("unknown_harvester", `No board finder source is registered as ${via}`, 400);
    if (this.active.has(via)) throw new AppError("harvest_running", `A ${via} search is already running; its result appears when it finishes`, 409);
    // Its failure is already recorded on the run; nothing waits for it here.
    void this.harvest(via, options).catch(() => undefined);
    return { started: via };
  }
  /** Whether a harvester is running now in this process. */
  running(): string[] { return [...this.active]; }

  async #harvest(harvester: BoardHarvester, via: string, options: HarvestOptions) {
    const runId = randomUUID(), startedAt = this.time();
    // A run still marked running (and not running now) was cut off by a restart; close it so this one can resume.
    this.db.prepare(`UPDATE board_finder_runs SET state='partial', finished_at=?, error_json=? WHERE via=? AND state='running'`)
      .run(startedAt, JSON.stringify({ code: "interrupted", message: "The service stopped during this run" }), via);
    const checkpoint = this.resumePoint(via);
    this.db.prepare(`INSERT INTO board_finder_runs(id,via,options_json,state,checkpoint_json,created_at) VALUES(?,?,?,'running',?,?)`)
      .run(runId, via, JSON.stringify(options), checkpoint === null ? null : JSON.stringify(checkpoint), startedAt);
    // Totals over the whole run, however many batches it came in.
    const boardKeys = new Set<string>();
    let read = 0, created = 0;
    const take = (urls: FoundUrl[]) => {
      for (const found of urls) { const ref = boardFromUrl(found.url); if (ref) boardKeys.add(boardKey(ref)); }
      created += this.record(urls).created;
    };
    const totals = () => {
      const configured = this.configuredBoards();
      return { boards: boardKeys.size, created, alreadySources: [...boardKeys].filter(key => configured.has(key)).length };
    };
    const progress: HarvestProgress = batch => {
      read += batch.read;
      take(batch.urls);
      this.db.prepare(`UPDATE board_finder_runs SET checkpoint_json=?, counts_json=? WHERE id=?`)
        .run(batch.checkpoint === null ? null : JSON.stringify(batch.checkpoint), JSON.stringify({ urls: read, boards: boardKeys.size, created }), runId);
    };
    try {
      const result = await harvester.harvest(this.http, options, checkpoint, progress);
      read += result.read ?? result.urls.length;
      take(result.urls);
      const counts = totals();
      transaction(this.db, () => {
        this.db.prepare(`UPDATE board_finder_runs SET state=?, counts_json=?, checkpoint_json=?, finished_at=? WHERE id=?`)
          .run(result.complete ? "completed" : "partial", JSON.stringify({ urls: read, ...counts, note: result.note ?? null }),
            result.checkpoint === null ? null : JSON.stringify(result.checkpoint), this.time(), runId);
        event(this.db, "board_finder.harvested", "board_finder_run", runId, { via, urls: read, ...counts, complete: result.complete }, this.now());
      });
      return { runId, urls: read, ...counts, complete: result.complete, ...(result.note ? { note: result.note } : {}) };
    } catch (error) {
      const code = error instanceof SourceError || error instanceof AppError ? error.code : "harvest_failed";
      // The checkpoint and counts the last stored batch saved stay, so the next run carries on from there.
      this.db.prepare(`UPDATE board_finder_runs SET state='failed', finished_at=?, error_json=? WHERE id=?`)
        .run(this.time(), JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) }), runId);
      throw error;
    }
  }

  /** Stores the boards among `urls`: new ones as found, a known one gains the sighting. */
  record(urls: FoundUrl[]): { boards: number; created: number; alreadySources: number } {
    const configured = this.configuredBoards();
    const boards = new Map<string, { ref: BoardRef; first: FoundUrl; sightings: FoundUrl[] }>();
    for (const found of urls) {
      const ref = boardFromUrl(found.url);
      if (!ref) continue;
      const key = boardKey(ref);
      const entry = boards.get(key) ?? { ref, first: found, sightings: [] };
      if (!entry.sightings.some(s => s.via === found.via && s.detail === found.detail)) entry.sightings.push(found);
      boards.set(key, entry);
    }
    let created = 0, alreadySources = 0;
    const time = this.time();
    transaction(this.db, () => {
      for (const [key, { ref, first, sightings }] of boards) {
        if (configured.has(key)) { alreadySources++; continue; }
        const row = this.db.prepare("SELECT id, found_via_json, company_name FROM board_candidates WHERE board_key=?").get(key) as Record<string, unknown> | undefined;
        const seen = sightings.map(s => ({ via: s.via, ...(s.detail ? { detail: s.detail } : {}), at: time }));
        const company = sightings.find(s => s.company)?.company ?? null;
        if (!row) {
          this.db.prepare(`INSERT INTO board_candidates(id,board_key,adapter_id,board_id,region,company_name,example_url,found_via_json,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,'found',?,?)`).run(randomUUID(), key, ref.adapterId, ref.boardId, ref.region ?? null, company, first.url,
            JSON.stringify(seen.slice(0, MAX_SIGHTINGS)), time, time);
          created++;
          continue;
        }
        // A known board keeps its state (a dismissed one stays dismissed); only its sightings grow.
        const before = JSON.parse(String(row["found_via_json"])) as Candidate["foundVia"];
        const fresh = seen.filter(s => !before.some(b => b.via === s.via && b.detail === s.detail));
        if (!fresh.length && (row["company_name"] !== null || !company)) continue;
        const merged = [...before, ...fresh].slice(0, MAX_SIGHTINGS);
        this.db.prepare(`UPDATE board_candidates SET found_via_json=?, company_name=coalesce(company_name,?), updated_at=? WHERE id=?`)
          .run(JSON.stringify(merged), company, time, String(row["id"]));
      }
    });
    return { boards: boards.size, created, alreadySources };
  }

  /**
   * The filters a check judges postings by: the given ones, else those of your newest enabled
   * source that has any, so "wanted" means what your own sources would keep.
   */
  private checkFilters(filters?: Filters): { filters: Filters | null; from: string | null } {
    if (filters) return { filters, from: "request" };
    const hasAny = (f: Filters | undefined) => Boolean(f && ((f.keywords?.length ?? 0) || (f.titleKeywords?.length ?? 0) || (f.locations?.length ?? 0) || (f.countries?.length ?? 0) || f.remote === true));
    const source = this.sources.list().filter(s => s.enabled && hasAny(s.config.filters)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return source ? { filters: source.config.filters!, from: source.id } : { filters: null, from: null };
  }

  /**
   * Checks found boards one at a time with their own adapter (one page, at most 200 postings):
   * how many postings they list and how many your filters would keep. A board the adapter
   * says does not exist is marked invalid; a temporary failure leaves it found for next time.
   */
  async check(options: { limit?: number; ids?: string[]; filters?: Filters } = {}): Promise<{ checked: number; invalid: number; failed: number; candidates: Candidate[] }> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
    const rows = options.ids?.length
      ? options.ids.map(id => this.get(id)).filter((c): c is Candidate => c !== null && (c.state === "found" || c.state === "checked" || c.state === "invalid"))
      : (this.db.prepare(`SELECT * FROM board_candidates WHERE state='found' ORDER BY created_at, rowid LIMIT ?`).all(limit) as Record<string, unknown>[]).map(parse);
    const { filters, from } = this.checkFilters(options.filters);
    let checked = 0, invalid = 0, failed = 0;
    const out: Candidate[] = [];
    for (const candidate of rows.slice(0, limit)) {
      const adapter = createSourceAdapter(candidate.adapterId);
      const config: SourceConfig = { sourceKey: candidate.boardId, companyName: candidate.companyName ?? candidate.boardId, boardId: candidate.boardId,
        ...(candidate.region ? { region: candidate.region } : {}) };
      let check: CandidateCheck, state: CandidateState;
      try {
        const result = await withRetries(1, attempt => adapter.discover(config, { http: this.http, cap: CHECK_CAP, attempt }));
        const judged = result.postings.map(posting => ({ title: posting.title, company: posting.company, wanted: filters
          ? this.screening.evaluate({ title: posting.title, descriptionText: posting.descriptionText, location: posting.location ?? null, filters }).decision !== "excluded"
          : true }));
        const wanted = judged.filter(j => j.wanted);
        check = { postings: judged.length, wanted: wanted.length, complete: result.complete, filtersFrom: from,
          titles: [...wanted, ...judged.filter(j => !j.wanted)].slice(0, 5).map(j => j.title) };
        state = "checked";
        const company = judged.find(j => j.company && j.company !== candidate.boardId)?.company;
        if (company && !candidate.companyName) this.db.prepare("UPDATE board_candidates SET company_name=? WHERE id=?").run(company, candidate.id);
        checked++;
      } catch (error) {
        const code = error instanceof SourceError ? error.code : "check_failed";
        const message = error instanceof Error ? error.message : String(error);
        const gone = error instanceof SourceError && !error.retryable;
        // A temporary failure of a board already checked keeps its counts, with the error beside
        // them; only a board that is gone, or never checked, loses them.
        check = !gone && candidate.state === "checked" && candidate.check
          ? { ...candidate.check, error: { code, message } }
          : { postings: 0, wanted: 0, complete: false, titles: [], filtersFrom: from, error: { code, message } };
        state = gone ? "invalid" : candidate.state === "checked" ? "checked" : "found";
        if (gone) invalid++; else failed++;
      }
      this.db.prepare("UPDATE board_candidates SET state=?, check_json=?, checked_at=?, updated_at=? WHERE id=?")
        .run(state, JSON.stringify(check), this.time(), this.time(), candidate.id);
      out.push(this.get(candidate.id)!);
    }
    event(this.db, "board_finder.checked", "board_finder", "candidates", { checked, invalid, failed }, this.now());
    return { checked, invalid, failed, candidates: out };
  }

  /**
   * Adds checked boards as sources, switched off unless you ask otherwise. Filters, schedule,
   * request limits and countries come from a template source (yours to pick, else your newest
   * enabled source of the same adapter, else any enabled source), so a new board screens the
   * way your others do.
   */
  add(ids: string[], options: { enabled?: boolean; templateSourceId?: string } = {}): { added: SourceRow[]; skipped: { id: string; reason: string }[] } {
    const template = options.templateSourceId ? this.sources.get(options.templateSourceId) : null;
    if (options.templateSourceId && !template) throw new AppError("source_missing", "Template source not found", 404);
    const configured = this.configuredBoards();
    const added: SourceRow[] = [], skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      const candidate = this.get(id);
      if (!candidate) { skipped.push({ id, reason: "not found" }); continue; }
      if (candidate.state === "added" || candidate.state === "dismissed") { skipped.push({ id, reason: `already ${candidate.state}` }); continue; }
      if (candidate.state === "invalid") { skipped.push({ id, reason: "the board's adapter could not read it" }); continue; }
      const existing = configured.get(candidate.boardKey);
      if (existing) {
        this.db.prepare("UPDATE board_candidates SET state='added', source_id=?, updated_at=? WHERE id=?").run(existing.id, this.time(), id);
        skipped.push({ id, reason: `already a source (${existing.id})` });
        continue;
      }
      const base = template ?? this.defaultTemplate(candidate.adapterId);
      const { sourceKey: _k, companyName: _c, boardId: _b, region: _r, fixture: _f, ...inherited } = (base?.config ?? {}) as SourceConfig;
      const companyName = candidate.companyName ?? candidate.boardId;
      const config: SourceConfig = { ...inherited, sourceKey: candidate.boardId, companyName, boardId: candidate.boardId,
        ...(candidate.region ? { region: candidate.region } : {}) };
      const sourceId = this.freeSourceId(candidate);
      const source = this.sources.upsert({ id: sourceId, adapterId: candidate.adapterId, sourceKey: candidate.boardId, config, enabled: options.enabled === true });
      this.db.prepare("UPDATE board_candidates SET state='added', source_id=?, updated_at=? WHERE id=?").run(source.id, this.time(), id);
      event(this.db, "board_finder.added", "source", source.id, { candidateId: id, template: base?.id ?? null, enabled: source.enabled }, this.now());
      configured.set(candidate.boardKey, source);
      added.push(source);
    }
    return { added, skipped };
  }

  dismiss(ids: string[]): { dismissed: number } {
    let dismissed = 0;
    transaction(this.db, () => {
      for (const id of ids) dismissed += Number(this.db.prepare(`UPDATE board_candidates SET state='dismissed', updated_at=? WHERE id=? AND state<>'added'`).run(this.time(), id).changes);
    });
    return { dismissed };
  }

  private defaultTemplate(adapterId: string): SourceRow | null {
    const enabled = this.sources.list().filter(s => s.enabled && s.adapterId !== "fixture").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return enabled.find(s => s.adapterId === adapterId) ?? enabled[0] ?? null;
  }
  private freeSourceId(candidate: Candidate): string {
    const slug = candidate.boardId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 48) || "board";
    const base = `${slug}-${candidate.adapterId}`.slice(0, 60);
    for (let n = 1; n < 100; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!this.sources.get(id)) return id;
    }
    return `${base.slice(0, 50)}-${randomUUID().slice(0, 8)}`;
  }
}

// ---------- harvesters ----------

function json(body: string, what: string): unknown {
  try { return JSON.parse(body); } catch { throw new SourceError("malformed_response", `${what} did not return JSON`, false); }
}
async function getOk(http: HttpClient, url: string, what: string, options: { maxBytes?: number; timeoutMs?: number; emptyOn404?: boolean } = {}) {
  const { emptyOn404, ...request } = options;
  const response = await http.get(url, { accept: "application/json", ...request });
  // Common Crawl answers 404 when a pattern has no captures: nothing found, not a failure.
  if (response.status === 404 && emptyOn404) return { ...response, body: "" };
  if (response.status === 429) throw new SourceError("rate_limited", `${what} rate limited the request`, true, retryAfterMs(response.headers));
  if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `${what} returned HTTP ${response.status}`, response.status >= 500);
  return response;
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * HN Who's Hiring: the monthly "Ask HN: Who is hiring?" threads, read through HN's public
 * search API (hn.algolia.com, no key). Each top-level comment is one company's post; HN's
 * convention puts the company name before the first "|". Options: `threads` (newest N, default 1).
 */
export const HN_SEARCH = "https://hn.algolia.com/api/v1";
export const hnWhoIsHiring: BoardHarvester = {
  id: "hn",
  async harvest(http, options) {
    const threads = Math.min(Math.max(Number(options["threads"] ?? 1) || 1, 1), 6);
    const search = record(json((await withRetries(2, () => getOk(http, `${HN_SEARCH}/search_by_date?tags=story,author_whoishiring&hitsPerPage=20`, "HN search"))).body, "HN search"));
    const hits = (Array.isArray(search["hits"]) ? search["hits"] : []).map(record)
      .filter(hit => /^Ask HN: Who is hiring\?/i.test(String(hit["title"] ?? "")))
      .sort((a, b) => Number(b["created_at_i"] ?? 0) - Number(a["created_at_i"] ?? 0)).slice(0, threads);
    if (!hits.length) throw new SourceError("not_found", "HN search returned no Who is hiring thread", true);
    const urls: FoundUrl[] = [];
    for (const hit of hits) {
      const id = String(hit["objectID"]);
      const item = record(json((await withRetries(2, () => getOk(http, `${HN_SEARCH}/items/${encodeURIComponent(id)}`, "HN item", BOARD_LISTING))).body, "HN item"));
      const detail = String(item["title"] ?? hit["title"] ?? id).replace(/^Ask HN: Who is hiring\?\s*/i, "").replace(/[()]/g, "").trim() || id;
      for (const comment of (Array.isArray(item["children"]) ? item["children"] : []).map(record)) {
        const html = typeof comment["text"] === "string" ? comment["text"] : "";
        if (!html) continue;
        const company = htmlToText(html).split(/\||\n/)[0]!.trim().slice(0, 80) || undefined;
        for (const url of urlsIn(html)) urls.push({ url, via: "hn", detail: `Who is hiring ${detail}`, ...(company ? { company } : {}) });
      }
    }
    return { urls, complete: true, checkpoint: null };
  },
};

/**
 * Common Crawl's URL index (index.commoncrawl.org, public): the addresses its latest crawl saw
 * on each ATS's board hosts. Read gently, one request at a time, a page per host per run;
 * the checkpoint carries on from the next page, so repeated runs walk the whole index.
 * Options: `pagesPerHost` (default 1, at most 5), `hosts` (a subset of the patterns below).
 */
export const COMMON_CRAWL_INDEX = "https://index.commoncrawl.org";
export const COMMON_CRAWL_PATTERNS: Record<string, string> = {
  "greenhouse": "job-boards.greenhouse.io/*",
  "greenhouse-legacy": "boards.greenhouse.io/*",
  "lever": "jobs.lever.co/*",
  "ashby": "jobs.ashbyhq.com/*",
  "workable": "apply.workable.com/*",
  "rippling": "ats.rippling.com/*",
  "breezy": "*.breezy.hr",
  "teamtailor": "*.teamtailor.com",
  "recruitee": "*.recruitee.com",
  "personio": "*.jobs.personio.de",
};
type CrawlCheckpoint = { crawl: string; next: Record<string, number>; pages: Record<string, number> };
export const commonCrawl: BoardHarvester = {
  id: "commoncrawl",
  async harvest(http, options, checkpoint, progress) {
    const pagesPerHost = Math.min(Math.max(Number(options["pagesPerHost"] ?? 1) || 1, 1), 5);
    const wanted = Array.isArray(options["hosts"]) ? (options["hosts"] as unknown[]).map(String).filter(h => h in COMMON_CRAWL_PATTERNS) : Object.keys(COMMON_CRAWL_PATTERNS);
    const crawls = json((await withRetries(2, () => getOk(http, `${COMMON_CRAWL_INDEX}/collinfo.json`, "Common Crawl"))).body, "Common Crawl");
    const latest = record(Array.isArray(crawls) ? crawls[0] : null);
    const crawl = String(latest["id"] ?? "");
    const api = String(latest["cdx-api"] ?? `${COMMON_CRAWL_INDEX}/${crawl}-index`);
    if (!/^CC-MAIN-\d{4}-\d{2}$/.test(crawl) || !api.startsWith(`${COMMON_CRAWL_INDEX}/`)) throw new SourceError("malformed_response", "Common Crawl listed no crawl", false);
    // A new crawl starts every host from its first page again.
    const saved = record(checkpoint) as Partial<CrawlCheckpoint>;
    const state: CrawlCheckpoint = saved.crawl === crawl ? { crawl, next: { ...(saved.next ?? {}) }, pages: { ...(saved.pages ?? {}) } } : { crawl, next: {}, pages: {} };
    // Without a progress callback (tests, direct calls) batches collect here instead.
    const urls: FoundUrl[] = [];
    const failed: string[] = [];
    let finished = 0, read = 0;
    for (const host of wanted) {
     // The index is often slow: a host that fails is skipped this run and read again next time.
     try {
      const pattern = encodeURIComponent(COMMON_CRAWL_PATTERNS[host]!);
      if (state.pages[host] === undefined) {
        const info = await withRetries(2, () => getOk(http, `${api}?url=${pattern}&showNumPages=true&output=json`, "Common Crawl", { timeoutMs: 60_000, emptyOn404: true }));
        state.pages[host] = info.body ? Math.max(0, Number(record(json(info.body, "Common Crawl"))["pages"] ?? 0) || 0) : 0;
      }
      for (let n = 0; n < pagesPerHost && (state.next[host] ?? 0) < state.pages[host]!; n++) {
        const page = state.next[host] ?? 0;
        const response = await withRetries(2, () => getOk(http, `${api}?url=${pattern}&output=json&fl=url&page=${page}`, "Common Crawl", { maxBytes: 64 * 1024 * 1024, timeoutMs: 120_000, emptyOn404: true }));
        // One address per board is enough: a page can hold millions of capture lines for a few
        // thousand boards, so only those are kept, and they are stored before the next page.
        const boards = new Map<string, FoundUrl>();
        let lines = 0;
        const body = response.body;
        for (let start = 0; start < body.length;) {
          let end = body.indexOf("\n", start);
          if (end < 0) end = body.length;
          const line = body.slice(start, end).trim();
          start = end + 1;
          if (!line) continue;
          lines++;
          try {
            const url = record(JSON.parse(line))["url"];
            const ref = typeof url === "string" ? boardFromUrl(url) : null;
            if (ref && !boards.has(boardKey(ref))) boards.set(boardKey(ref), { url: url as string, via: "commoncrawl", detail: crawl });
          } catch { /* a broken line is skipped */ }
        }
        state.next[host] = page + 1;
        if (progress) progress({ urls: [...boards.values()], read: lines, checkpoint: JSON.parse(JSON.stringify(state)) });
        else { urls.push(...boards.values()); read += lines; }
      }
      if ((state.next[host] ?? 0) >= state.pages[host]!) finished++;
     } catch (error) {
      if (!(error instanceof SourceError) || !error.retryable) throw error;
      failed.push(`${host} (${error.message})`);
     }
    }
    if (failed.length === wanted.length) throw new SourceError("source_http", `Common Crawl did not answer for any site: ${failed.join("; ")}`, true);
    const complete = finished === wanted.length;
    return { urls, read, complete, checkpoint: complete ? null : state,
      note: `${crawl}: ${wanted.map(h => `${h} ${Math.min(state.next[h] ?? 0, state.pages[h] ?? 0)}/${state.pages[h] ?? "?"}`).join(", ")} pages read`
        + (failed.length ? `; not answering, tried again next run: ${failed.join("; ")}` : "") };
  },
};

registerHarvester(hnWhoIsHiring);
registerHarvester(commonCrawl);
