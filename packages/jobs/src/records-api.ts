import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { healthOf, isReadOnly } from "./health.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";

/**
 * Records, exports and operating recovery. The export is a directory that can be verified and
 * read with no database and no service; health names every gap instead of hiding it.
 */
export function recordsRoutes(app: FastifyInstance, { db, dir, records, now }: Services): void {
  app.get("/api/health", async () => healthOf(db, dir, { now }));

  app.get<{ Params: { id: string } }>("/api/applications/:id/record", async req => records.recordOf(req.params.id));

  app.post<{ Params: { id: string }; Body: { directory?: string } }>("/api/applications/:id/export", {
    schema: { body: { type: "object", additionalProperties: false, properties: { directory: { type: "string", minLength: 1, maxLength: 1024 } } } },
  }, async req => {
    if (isReadOnly(dir)) throw new AppError("read_only_archive", "This data directory is a read-only restore; export it by copying it out instead", 409);
    const stamp = new Date(now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
    // Exports stay under data/exports with everything else personal: a name given is a folder
    // there, and anything that resolves outside it is refused. Copy an export out to move it.
    const exports = path.join(dir, "exports");
    const target = path.resolve(exports, req.body?.directory ?? `${req.params.id}-${stamp}`);
    const inside = path.relative(exports, target);
    // A folder named "..draft" is inside; only ".." as a whole path segment leaves.
    if (!inside || inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside))
      throw new AppError("export_outside_data", "An export is written to a folder under data/exports; give a folder name there, and copy the export out to move it", 400);
    const exported = records.exportApplication(req.params.id, target);
    event(db, "application.exported", "application", req.params.id, { directory: exported.directory, screenshots: exported.manifest.screenshots.length, recordHash: exported.manifest.recordHash }, now?.() ?? Date.now());
    return { directory: exported.directory, screenshots: exported.manifest.screenshots.length, recordHash: exported.manifest.recordHash, createdAt: exported.manifest.createdAt };
  });
}