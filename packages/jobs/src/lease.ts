import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { AppError } from "./errors.js";

/**
 * The one scheduler lease: whichever process holds it runs discovery and dispatches agent
 * sessions. Stage state itself needs no lease: every transition is a guarded update.
 */
export type SchedulerLease = { owner: string; generation: number; expiresAt: number };

function ttl(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300000) throw new AppError("invalid_lease", "Lease duration must be 1–300000 milliseconds");
}

export class SchedulerLock {
  constructor(readonly db: DatabaseSync) {}
  acquire(owner: string, duration = 30000, now = Date.now()): SchedulerLease | null {
    ttl(duration);
    if (!owner) throw new AppError("invalid_lease", "Scheduler owner is required");
    return transaction(this.db, () => {
      const old = this.db.prepare("SELECT * FROM scheduler_lock WHERE name='main'").get();
      if (old && Number(old["lease_expires_at"]) > now) return null;
      const generation = old ? Number(old["generation"]) + 1 : 1;
      const lease = { owner, generation, expiresAt: now + duration };
      this.db.prepare("INSERT INTO scheduler_lock VALUES('main',?,?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,generation=excluded.generation,lease_expires_at=excluded.lease_expires_at")
        .run(owner, generation, lease.expiresAt);
      return lease;
    });
  }
  assert(lease: { owner: string; generation: number }, now = Date.now()): void {
    if (!this.db.prepare("SELECT 1 FROM scheduler_lock WHERE name='main' AND owner=? AND generation=? AND lease_expires_at>?").get(lease.owner, lease.generation, now))
      throw new AppError("stale_scheduler", "Scheduler ownership expired or changed", 409);
  }
  renew(lease: SchedulerLease, duration = 30000, now = Date.now()): SchedulerLease {
    ttl(duration);
    return transaction(this.db, () => {
      this.assert(lease, now);
      this.db.prepare("UPDATE scheduler_lock SET lease_expires_at=? WHERE name='main'").run(now + duration);
      return { ...lease, expiresAt: now + duration };
    });
  }
  /** Keeps the generation counter, so an old lease can never become valid again. */
  release(lease: SchedulerLease, now = Date.now()): void {
    transaction(this.db, () => { this.db.prepare("UPDATE scheduler_lock SET lease_expires_at=? WHERE name='main' AND owner=? AND generation=?").run(now, lease.owner, lease.generation); });
  }
}
