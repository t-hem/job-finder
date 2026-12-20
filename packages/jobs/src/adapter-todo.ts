import { ENDED_STATES, sqlList } from "./case-states.js";
import type { DatabaseSync } from "node:sqlite";

/**
 * Sites whose postings are discovered but have no form adapter yet, by their posting-key prefix
 * (see matching.ts). Their applications go through the manual handoff. Building one is
 * deferred until it is wanted: an application there with no listing anywhere else is the case
 * that would justify it, since the others can be applied to where they are also listed.
 */
export const ADAPTER_TODO: Record<string, string> = { smartrecruiters: "SmartRecruiters", teksystems: "TEKsystems", apex: "Apex Systems" };

export type AdapterTodo = { site: string; unique: boolean; note: string };

/** Whether this job is on a site without a form adapter, and whether it is listed anywhere else. */
export function adapterTodo(db: DatabaseSync, jobId: string): AdapterTodo | null {
  const keys = (db.prepare("SELECT key FROM job_keys WHERE job_id=?").all(jobId) as { key: string }[]).map(row => row.key);
  const prefix = keys.map(key => key.split(":")[0]!).find(prefix => prefix in ADAPTER_TODO);
  if (!prefix) return null;
  const site = ADAPTER_TODO[prefix]!;
  // Listed elsewhere: another key of a site that has an adapter, or a match not ruled different.
  const elsewhere = keys.some(key => !(key.split(":")[0]! in ADAPTER_TODO)) || Boolean(db.prepare(
    "SELECT 1 FROM job_matches WHERE (job_id=? OR other_job_id=?) AND state IN('open','same') LIMIT 1").get(jobId, jobId));
  return { site, unique: !elsewhere, note: elsewhere
    ? `The ${site} form adapter is todo; this job is also listed elsewhere, so apply there or by hand.`
    : `The ${site} form adapter is todo, and this job is not listed anywhere else: apply by hand, and it is a case for building the adapter.` };
}

/** Per site: how many open applications are waiting on its adapter, and how many only it lists. */
export function adapterTodoSummary(db: DatabaseSync): { site: string; applications: number; unique: number }[] {
  const out = new Map<string, { site: string; applications: number; unique: number }>();
  for (const prefix of Object.keys(ADAPTER_TODO)) {
    const jobs = db.prepare(`SELECT DISTINCT k.job_id FROM job_keys k JOIN applications a ON a.job_id=k.job_id
      WHERE k.key LIKE ? AND a.state NOT IN(${sqlList(ENDED_STATES)})`).all(`${prefix}:%`) as { job_id: string }[];
    for (const { job_id } of jobs) {
      const todo = adapterTodo(db, job_id);
      if (!todo) continue;
      const entry = out.get(todo.site) ?? { site: todo.site, applications: 0, unique: 0 };
      entry.applications++;
      if (todo.unique) entry.unique++;
      out.set(todo.site, entry);
    }
  }
  return [...out.values()];
}
