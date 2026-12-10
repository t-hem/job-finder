import type { BulletRevision, ProfileRevision, TemplateRevision } from "./library.js";

/**
 * Which approved bullets a résumé may use. One policy, applied by the deterministic renderer,
 * the assembly tools, result validation, résumé approval and the send gate alike, so nothing
 * (a model, a crafted tool call, a stale draft) can put a bullet in front of an employer that
 * the operator has not cleared for that kind of résumé.
 *
 * A bullet is eligible for a target only when its metadata says so: readiness `ready`, the
 * target listed in `targets`, and a valid source (an employer for employment, a project for a
 * project). Missing or unknown metadata is never read as permission.
 */

export type BulletSource = {
  /** Stable within a profile: derived from kind and name. */
  id: string; kind: "employment" | "project"; name: string; role: string | null;
  startDate: string | null; endDate: string | null;
};
export type BulletMeta = { source: BulletSource | null; targets: string[]; readiness: string | null; approximateMetrics: boolean; evidence: string | null };
export type Eligibility = { eligible: true } | { eligible: false; reason: string };

/** Readiness values the operator can set. Only `ready` is selectable; anything else is held back. */
export const READINESS = ["ready", "needs-refresh", "background-only", "excluded"] as const;
const DATE = /^\d{4}-(0[1-9]|1[0-2])$/;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function bulletMeta(bullet: Pick<BulletRevision, "filters" | "evidence">): BulletMeta {
  const filters = bullet.filters ?? {};
  const kind = filters["kind"] === "employment" || filters["kind"] === "project" ? filters["kind"] : null;
  const name = kind === "employment" ? text(filters["employer"]) : kind === "project" ? text(filters["project"]) : null;
  const date = (value: unknown): string | null => (typeof value === "string" && DATE.test(value) ? value : null);
  const source: BulletSource | null = kind && name
    ? { id: `${kind}:${slug(name)}`, kind, name, role: text(filters["role"]), startDate: date(filters["startDate"]), endDate: date(filters["endDate"]) }
    : null;
  const targets = Array.isArray(filters["targets"]) ? filters["targets"].filter((target): target is string => typeof target === "string" && Boolean(target.trim())) : [];
  const evidence = bullet.evidence && typeof bullet.evidence === "object" ? bullet.evidence as Record<string, unknown> : {};
  return { source, targets, readiness: text(filters["interviewReadiness"]), approximateMetrics: evidence["approximateMetrics"] === true,
    evidence: text(evidence["details"]) };
}

export function eligibility(bullet: Pick<BulletRevision, "filters" | "evidence">, target: string): Eligibility {
  const meta = bulletMeta(bullet);
  if (meta.readiness === null) return { eligible: false, reason: "not classified: no interviewReadiness" };
  if (meta.readiness !== "ready") return { eligible: false, reason: `readiness is ${meta.readiness}` };
  if (!meta.targets.length) return { eligible: false, reason: "not classified: no targets" };
  if (!meta.targets.includes(target)) return { eligible: false, reason: `not cleared for ${target} résumés` };
  if (!meta.source) return { eligible: false, reason: "no valid source: employment needs an employer, a project needs a project name" };
  return { eligible: true };
}
export const eligibleFor = (bullets: BulletRevision[], target: string): BulletRevision[] => bullets.filter(bullet => eligibility(bullet, target).eligible);

/**
 * A template's target: declared, else read from its facts sections when they all name one
 * (`summary_ai`, `skills_ai` → `ai`). A template with neither cannot drive target-aware
 * assembly until a revision declares one.
 */
export function templateTarget(template: TemplateRevision): string | null {
  if (template.data.target) return template.data.target;
  const suffixes = new Set<string>();
  for (const section of template.data.sections) if (section.type === "facts")
    for (const key of section.factKeys) { const match = /^(?:summary|skills?)_([a-z0-9-]+)$/.exec(key); if (match) suffixes.add(match[1]!); }
  return suffixes.size === 1 ? [...suffixes][0]! : null;
}

/** Per target: how many of the profile's current bullets may be used, and why the rest may not. */
export function eligibilitySummary(bullets: BulletRevision[], targets: string[]): { target: string; eligible: number; withheld: number }[] {
  return targets.map(target => {
    const eligible = eligibleFor(bullets, target).length;
    return { target, eligible, withheld: bullets.length - eligible };
  });
}

/**
 * Bullets of a stored résumé that may no longer be used: the bullet was withdrawn from the
 * profile's current library, or its current revision is no longer eligible for the résumé's
 * target. A résumé built from them keeps its history but cannot be approved or sent.
 */
export function withdrawnBullets(current: { profile: ProfileRevision | null; bullets: BulletRevision[] }, target: string | null, used: { bulletId: string }[]): string[] {
  if (!target) return [];
  return used.filter(entry => {
    const now = current.bullets.find(bullet => bullet.bulletId === entry.bulletId);
    return !now || !eligibility(now, target).eligible;
  }).map(entry => entry.bulletId);
}
