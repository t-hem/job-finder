import type { DatabaseSync } from "node:sqlite";

/**
 * Stage history: one row per stage an application enters. It is the record of what happened
 * to an application, and the source for its page and for any stats (durations, drop-off).
 *
 * A stage is just a name. Nothing here validates transitions: a new stage is written by
 * writing its name. Entering a stage closes the open one. A row is finished once (with what
 * produced its result, the result and its artifacts) and is never changed after that.
 */
export type Artifact = { kind: string; hash: string; path: string };
export type StageEntry = { applicationId: string; stage: string;
  /** Who or what moved the application here: `you`, `auto`, `discovery`, `system`, a previous stage... */
  by: string; detail?: string; stageRunId?: string | null; at: number };
export type StageFinish = { applicationId: string;
  /** Only finish the open row if it is this stage (or belongs to this stage run). */
  stage?: string; stageRunId?: string;
  /** What produced the result: `agent claude/sonnet (session 2)`, `you`, `auto`, `lazy pass`... */
  producedBy: string; outcome: "done" | "approved" | "denied" | "changes requested" | "cancelled" | "failed" | "left";
  result: string; resultData?: unknown; artifacts?: Artifact[]; at: number };

/** A résumé text, which lives in the database's resume_texts table. */
export const resumeArtifact = (hash: string): Artifact => ({ kind: "resume", hash, path: `resume_texts/${hash}` });
/** A send receipt, which lives in the database's receipts table. */
export const receiptArtifact = (hash: string): Artifact => ({ kind: "receipt", hash, path: `receipts/${hash}` });
/** A screenshot, which lives in the database's screenshots table. */
export const screenshotArtifact = (hash: string): Artifact => ({ kind: "screenshot", hash, path: `screenshots/${hash}` });

/** The stage an application is in now, if any. */
export function currentStage(db: DatabaseSync, applicationId: string): Record<string, unknown> | null {
  return (db.prepare("SELECT * FROM stage_history WHERE application_id=? AND finished_at IS NULL ORDER BY id DESC LIMIT 1").get(applicationId) as Record<string, unknown> | undefined) ?? null;
}

/** Enters a stage. Whatever stage was open is closed as `left` unless it was finished first. */
export function enterStage(db: DatabaseSync, entry: StageEntry): number {
  const time = new Date(entry.at).toISOString();
  db.prepare(`UPDATE stage_history SET finished_at=?,outcome='left',produced_by=?,result=? WHERE application_id=? AND finished_at IS NULL`)
    .run(time, entry.by, `Moved on to ${entry.stage}`, entry.applicationId);
  const id = Number(db.prepare(`INSERT INTO stage_history(application_id,stage,entered_at,entered_by,detail,stage_run_id) VALUES(?,?,?,?,?,?)`)
    .run(entry.applicationId, entry.stage, time, entry.by, entry.detail ?? null, entry.stageRunId ?? null).lastInsertRowid);
  db.prepare("UPDATE applications SET current_stage=?,updated_at=? WHERE id=?").run(entry.stage, time, entry.applicationId);
  return id;
}

/** Finishes the open stage with its result. Returns false if the open stage is not the one named. */
export function finishStage(db: DatabaseSync, finish: StageFinish): boolean {
  const open = currentStage(db, finish.applicationId);
  const time = new Date(finish.at).toISOString();
  if (finish.stageRunId !== undefined && open?.["stage_run_id"] !== finish.stageRunId) {
    // An agent stage that finished after the application moved on still gets its row, without
    // changing where the application is now.
    const run = db.prepare("SELECT stage,created_at FROM stage_runs WHERE id=?").get(finish.stageRunId) as Record<string, unknown> | undefined;
    if (!run) return false;
    db.prepare(`INSERT INTO stage_history(application_id,stage,entered_at,entered_by,detail,stage_run_id,finished_at,outcome,produced_by,result,result_json,artifacts_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(finish.applicationId, String(run["stage"]), String(run["created_at"]), "previous stage", "Finished after the application had moved on",
      finish.stageRunId, time, finish.outcome, finish.producedBy, finish.result, finish.resultData === undefined ? null : JSON.stringify(finish.resultData), JSON.stringify(finish.artifacts ?? []));
    return true;
  }
  if (!open) return false;
  if (finish.stage !== undefined && open["stage"] !== finish.stage) return false;
  db.prepare(`UPDATE stage_history SET finished_at=?,outcome=?,produced_by=?,result=?,result_json=?,artifacts_json=? WHERE id=?`)
    .run(time, finish.outcome, finish.producedBy, finish.result, finish.resultData === undefined ? null : JSON.stringify(finish.resultData),
      JSON.stringify(finish.artifacts ?? []), Number(open["id"]));
  db.prepare("UPDATE applications SET updated_at=? WHERE id=?").run(time, finish.applicationId);
  return true;
}

/** A stage that is entered and finished in the same moment (an automatic approval, say). */
export function passStage(db: DatabaseSync, entry: StageEntry, finish: Omit<StageFinish, "applicationId" | "at" | "stage">): void {
  enterStage(db, entry);
  finishStage(db, { ...finish, applicationId: entry.applicationId, stage: entry.stage, at: entry.at });
}
