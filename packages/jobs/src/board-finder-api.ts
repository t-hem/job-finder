import type { FastifyInstance } from "fastify";
import { COMMON_CRAWL_PATTERNS, harvesterIds, type CandidateState } from "./board-finder.js";
import type { Services } from "./services.js";
import { rebalanceNow } from "./priority.js";

const ids = { type: "array", minItems: 1, maxItems: 500, items: { type: "string", minLength: 1, maxLength: 64 } } as const;

/**
 * The board finder: harvest public places for board links, check what was found, then add the
 * boards you pick as sources (switched off unless asked) or dismiss them for good.
 */
export function boardFinderRoutes(app: FastifyInstance, services: Services): void {
  const { boardFinder } = services;
  app.get<{ Querystring: { state?: CandidateState; limit?: string } }>("/api/board-finder", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: {
      state: { enum: ["found", "checked", "invalid", "added", "dismissed"] }, limit: { type: "string", pattern: "^[1-9][0-9]{0,3}$" } } } },
  }, async req => ({
    harvesters: harvesterIds(), commonCrawlHosts: Object.keys(COMMON_CRAWL_PATTERNS),
    counts: boardFinder.counts(), runs: boardFinder.runs(), running: boardFinder.running(), candidates: boardFinder.list({ state: req.query.state, limit: req.query.limit === undefined ? undefined : Number(req.query.limit) }),
  }));

  app.post<{ Body: { via: string; threads?: number; pagesPerHost?: number; hosts?: string[] } }>("/api/board-finder/harvest", {
    schema: { body: { type: "object", additionalProperties: false, required: ["via"], properties: {
      via: { type: "string", minLength: 1, maxLength: 32 }, threads: { type: "integer", minimum: 1, maximum: 6 },
      pagesPerHost: { type: "integer", minimum: 1, maximum: 5 }, hosts: { type: "array", maxItems: 20, items: { type: "string", maxLength: 32 } } } } },
  }, async (req, reply) => {
    const { via, ...options } = req.body;
    reply.code(202);
    return boardFinder.start(via, options);
  });

  app.post<{ Body: { limit?: number; ids?: string[] } }>("/api/board-finder/check", {
    schema: { body: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 200 }, ids } } },
  }, async req => boardFinder.check({ limit: req.body?.limit, ids: req.body?.ids }));

  app.post<{ Body: { ids: string[]; enabled?: boolean; templateSourceId?: string } }>("/api/board-finder/add", {
    schema: { body: { type: "object", additionalProperties: false, required: ["ids"], properties: {
      ids, enabled: { type: "boolean" }, templateSourceId: { type: "string", minLength: 1, maxLength: 64 } } } },
  }, async req => {
    const result = boardFinder.add(req.body.ids, { enabled: req.body.enabled, templateSourceId: req.body.templateSourceId });
    return { ...result, ...(req.body.enabled ? { priority: rebalanceNow(services) } : {}) };
  });

  app.post<{ Body: { ids: string[] } }>("/api/board-finder/dismiss", {
    schema: { body: { type: "object", additionalProperties: false, required: ["ids"], properties: { ids } } },
  }, async req => boardFinder.dismiss(req.body.ids));
}
