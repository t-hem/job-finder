import { AppError } from "../errors.js";
import type { HttpClient } from "../net.js";

/**
 * Source adapter contract. The first callers are the Greenhouse adapter and a
 * deterministic local fixture. Business/workflow code depends on this interface and
 * the registry factory only, never on a provider module directly.
 */
export type SourceCapabilities = {
  discover: boolean; fetch: boolean; capture: boolean;
  fill: boolean; upload: boolean; submit: boolean; reconcile: boolean;
};

export type SourceConfig = {
  sourceKey: string;
  companyName: string;
  boardId: string;
  region?: "global" | "eu";
  filters?: import("../filtering.js").Filters;
  requests?: { concurrency?: number; maxRetries?: number; maxPostingsPerRun?: number };
  schedule?: { intervalMinutes?: number };
  /** Only the deterministic fixture adapter reads this; real adapters ignore it. */
  fixture?: {
    postings?: unknown[];
    partial?: boolean;
    /** Serve one page per call so checkpoint/resume can be exercised without a network. */
    pagination?: { pageSize: number };
    /** Fail the first N attempts with a retryable rate-limit error and a stated backoff. */
    rateLimit?: { firstAttempts?: number; retryAfterMs?: number };
  };
};

export type PostingInput = {
  externalId: string;
  originalUrl: string;
  canonicalUrl?: string | null;
  company: string;
  title: string;
  location?: string | null;
  descriptionText: string;
  descriptionHtml?: string | null;
  department?: string | null;
  employmentType?: string | null;
  postedAt?: string | null;
};

export type DiscoverResult = {
  postings: PostingInput[];
  /**
   * Opaque, adapter-defined resume point. Persisted in `search_runs.checkpoint_json`, so
   * a partial scan resumes where it stopped. `null`/absent means the source is exhausted.
   */
  checkpoint?: unknown;
  /** False when pagination stopped early (cap or rate limit); a partial scan closes nothing. */
  complete: boolean;
  /**
   * Every external id the board lists right now, for adapters that read the whole board on each
   * call. Known jobs among them count as seen even when this page (an offset window, or a title
   * filter) left them out, so the closed-posting check never mistakes them for taken down.
   */
  listed?: string[];
};

export type SourceContext = {
  http: HttpClient;
  maxRetries?: number;
  pageLimit?: number;
  /** At most this many postings are returned; a cap must be visible, never silent. */
  cap?: number;
  /** Resume point from a previous partial scan (adapter-defined shape). */
  checkpoint?: unknown;
  /** Attempt number within the current bounded retry loop, so a fixture can stage a 429. */
  attempt?: number;
  /**
   * The posting as already stored from this source, by its external id, or null: lets a source
   * whose postings each cost a request skip the ones it has read before.
   */
  known?: (externalId: string) => PostingInput | null;
};

export interface SourceAdapter {
  readonly id: string;
  readonly version: string;
  readonly capabilities: SourceCapabilities;
  /** The data regions this adapter can read (a config's `region`); absent means the global one only. */
  readonly regions?: readonly ("global" | "eu")[];
  discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult>;
  normalize(entry: unknown, config: SourceConfig): PostingInput;
}

const factories = new Map<string, () => SourceAdapter>();

/** Registering keeps prior adapters available; replacing one never edits workflow code. */
export function registerSourceAdapter(id: string, factory: () => SourceAdapter): void {
  factories.set(id, factory);
}
export function createSourceAdapter(id: string): SourceAdapter {
  const factory = factories.get(id);
  if (!factory) throw new AppError("unknown_adapter", `No source adapter is registered as ${id}`, 400);
  return factory();
}
export function sourceAdapterIds(): string[] {
  return [...factories.keys()].sort();
}
