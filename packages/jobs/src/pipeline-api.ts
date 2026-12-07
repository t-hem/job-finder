import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";

/**
 * The pipeline view: every application with the one stage it is in and the ids a client
 * needs to move it on. The stage is derived from stored records, never stored itself, so it
 * cannot drift from what actually happened.
 */
export const STAGES = ["new", "ready_to_tailor", "tailoring", "pick_resume", "ready_to_prepare", "approve_application",
  "ready_to_send", "needs_you", "submitted", "closed"] as const;
export type Stage = typeof STAGES[number];

type Row = Record<string, unknown>;

export function pipelineRoutes(app: FastifyInstance, { db, library }: Services): void {
  app.get("/api/pipeline", async () => {
    const applications = db.prepare(`SELECT a.id,a.job_id,a.state,a.block_reason,a.selected_resume_id,a.updated_at,a.created_at,j.company,j.title,j.location,j.canonical_url
      FROM applications a JOIN jobs j ON j.id=a.job_id ORDER BY a.updated_at DESC LIMIT 1000`).all() as Row[];
    const byJob = <T>(rows: Row[], key = "job_id") => rows.reduce((map, row) => map.set(String(row[key]), [...(map.get(String(row[key])) ?? []), row as T]), new Map<string, T[]>());
    // Newest first in every lookup.
    const snapshots = byJob<Row>(db.prepare("SELECT id,job_id,completeness,captured_at FROM job_snapshots ORDER BY captured_at DESC,rowid DESC").all() as Row[]);
    const screening = byJob<Row>(db.prepare("SELECT job_id,decision,score,reasons_json,actor,created_at FROM screening_decisions ORDER BY created_at DESC,rowid DESC").all() as Row[]);
    const resumes = byJob<Row>(db.prepare(`SELECT r.id,r.phase,r.parent_resume_id,r.agent_run_id,r.created_at,s.job_id FROM resume_versions r
      JOIN job_snapshots s ON s.id=r.job_snapshot_id WHERE r.phase IN('build','edit') ORDER BY r.created_at DESC,r.rowid DESC`).all() as Row[]);
    const attempts = byJob<Row>(db.prepare("SELECT id,application_id,state,manifest_json,created_at FROM application_attempts ORDER BY created_at DESC,rowid DESC").all() as Row[], "application_id");
    const tasks = new Map<string, Row[]>();
    for (const task of db.prepare("SELECT id,kind,state,input_json,updated_at FROM tasks WHERE kind IN('resume:assemble','resume:edit') ORDER BY created_at DESC,rowid DESC").all() as Row[]) {
      const applicationId = String((JSON.parse(String(task["input_json"])) as { applicationId?: string }).applicationId ?? "");
      tasks.set(applicationId, [...(tasks.get(applicationId) ?? []), task]);
    }
    const openReviews = new Map((db.prepare("SELECT id,subject_id,version,title FROM attention_items WHERE state='open'").all() as Row[]).map(row => [String(row["subject_id"]), row]));

    const items = applications.map(application => {
      const id = String(application["id"]), jobId = String(application["job_id"]);
      const snapshot = snapshots.get(jobId)?.find(row => row["completeness"] === "complete") ?? snapshots.get(jobId)?.[0] ?? null;
      const screen = screening.get(jobId)?.[0] ?? null;
      const jobResumes = resumes.get(jobId) ?? [];
      const latestResume = jobResumes[0] ?? null;
      const attempt = attempts.get(id)?.[0] ?? null;
      const tailoringTasks = tasks.get(id) ?? [];
      const activeTailoring = tailoringTasks.find(task => ["queued", "running", "blocked"].includes(String(task["state"]))) ?? null;
      const manifest = attempt ? JSON.parse(String(attempt["manifest_json"])) as { manifestHash?: string } : null;
      const resumeReviews = jobResumes.map(resume => openReviews.get(String(resume["id"]))).filter(Boolean) as Row[];
      const attemptReview = attempt?.["state"] === "draft" ? { attemptId: attempt["id"], manifestHash: manifest?.manifestHash ?? null } : null;
      return {
        id, jobId, company: application["company"], title: application["title"], location: application["location"], url: application["canonical_url"],
        state: application["state"], blockReason: application["block_reason"], updatedAt: application["updated_at"], createdAt: application["created_at"],
        stage: stageOf(application, { snapshot, screen, latestResume, attempt, activeTailoring }),
        snapshotId: snapshot?.["id"] ?? null, snapshotCompleteness: snapshot?.["completeness"] ?? null,
        screening: screen ? { decision: screen["decision"], score: screen["score"], reasons: JSON.parse(String(screen["reasons_json"])), actor: screen["actor"] } : null,
        selectedResumeId: application["selected_resume_id"] ?? null,
        latestResume: latestResume ? { id: latestResume["id"], phase: latestResume["phase"], runId: latestResume["agent_run_id"] } : null,
        tailoring: activeTailoring ? { taskId: activeTailoring["id"], kind: activeTailoring["kind"], state: activeTailoring["state"] }
          : tailoringTasks[0] ? { taskId: tailoringTasks[0]["id"], kind: tailoringTasks[0]["kind"], state: tailoringTasks[0]["state"] } : null,
        attempt: attempt ? { id: attempt["id"], state: attempt["state"], manifestHash: manifest?.manifestHash ?? null } : null,
        reviews: [
          ...resumeReviews.map(review => ({ kind: "resume", id: review["id"], version: review["version"], title: review["title"], resumeId: review["subject_id"] })),
          ...(attemptReview ? [{ kind: "application", ...attemptReview, title: "Approve prepared application" }] : []),
        ],
      };
    });
    const library_ = { profile: library.profiles().at(-1)?.id ?? null, template: library.templates().at(-1)?.id ?? null };
    return { stages: STAGES, counts: Object.fromEntries(STAGES.map(stage => [stage, items.filter(item => item.stage === stage).length])),
      defaults: library_, items };
  });
}

function stageOf(application: Row, x: { snapshot: Row | null; screen: Row | null; latestResume: Row | null; attempt: Row | null; activeTailoring: Row | null }): Stage {
  const state = String(application["state"]);
  if (["skipped", "rejected", "cancelled", "terminal_failure"].includes(state)) return "closed";
  if (state === "submitted") return "submitted";
  if (["submission_unknown", "needs_input", "retryable_failure"].includes(state)) return "needs_you";
  if (["approved", "submitting"].includes(state)) return "ready_to_send";
  if (x.attempt?.["state"] === "draft") return "approve_application";
  if (application["selected_resume_id"]) return "ready_to_prepare";
  if (x.activeTailoring) return "tailoring";
  if (x.latestResume) return "pick_resume";
  if (x.screen?.["decision"] === "excluded") return "closed";
  // Tailoring needs only the posting text; submission separately requires complete evidence.
  if (x.snapshot && x.snapshot["completeness"] !== "failed") return "ready_to_tailor";
  return "new";
}
