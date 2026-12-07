import { registerSpawnerProvider, type AgentSpawner, type SpawnerCreateRequest, type SpawnerSession } from "./spawner.js";

/**
 * The manual provider spawns nothing. A run "starts" by publishing its handoff — a short
 * prompt plus the run's MCP address and token — which the operator pastes into any agent
 * session. The run finishes when that agent submits its result through the bridge, or at
 * the run's deadline. Its sessions are therefore always reported as running.
 */
export class ManualSpawner implements AgentSpawner {
  readonly provider = "manual";
  async health() { return { available: true }; }
  async list(): Promise<SpawnerSession[]> { return []; }
  async inspect(id: string): Promise<SpawnerSession | null> {
    return id.startsWith("manual:") ? { id, label: id, state: "running", exitCode: null } : null;
  }
  async create(request: SpawnerCreateRequest): Promise<SpawnerSession> {
    return { id: `manual:${request.idempotencyKey ?? request.label}`, label: request.label, state: "running", exitCode: null, idempotencyKey: request.idempotencyKey ?? null };
  }
  /** Nothing to stop: the run's token stops working once the run is no longer running. */
  async stop(): Promise<void> {}
}
registerSpawnerProvider("manual", () => new ManualSpawner());
/** Providers that need no spawner token in service.json. */
export const TOKENLESS_PROVIDERS = new Set(["manual"]);
