import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { hashKey, ResumeTexts } from "./texts.js";
import { containsTerm } from "./terms.js";
import { Library, engagementOf, slugOf, type BulletRevision, type ExperienceEntry, type ExperiencePosition, type ProfileRevision, type ProjectEntry, type TemplateRevision, type TemplateSection } from "./library.js";

type BulletSection = Extract<TemplateSection, { type: "bullets" }>;
import { bulletMeta, eligibility, templateTarget, withdrawnBullets, type BulletSource } from "./eligibility.js";
import { autoSkills, checkSkillSelection, eligibleSkills, evidenceBullets, isSkillsSection, rankSkills, skillLines, skillLineText, withdrawnSkills, type SkillLine, type SkillSelection } from "./skills.js";

/** Deterministic, explainable bullet selection. Model-driven tailoring is a later stage. */
export type SelectedBullet = { bulletId: string; revisionId: string; prose: string; tags: string[]; matched: string[]; score: number };

/**
 * One bullet line as shown: `lines[i]` of its section holds the bullet's full text (its
 * approved prose, or an accepted rewrite), and `items[i]` maps it to its revision and the
 * group it is shown under, with the source label the header already carries left out.
 */
export type ResumeItem = { revisionId: string; bulletId: string; sourceId: string | null; header: string | null; text: string;
  /** A project's one-line description, printed under its header: from a confirmed `project_summary:<project>` fact. */
  summary?: string | null };
/**
 * One engagement or project in a Professional Experience or Independent Engineering Projects
 * section: its heading (name, location, each position with its dates, verified context — kept
 * as `note` — or a project's summary, technologies, link and status) and the indexes into
 * `items` of the bullets printed under it. An engagement is listed even when no bullet was
 * picked for it; a project only when one was.
 */
export type ExperienceGroup = { kind?: "engagement" | "project"; sourceId: string | null; name: string; location: string | null;
  positions: { title: string; dates: string | null }[]; note: string | null; summary: string | null;
  link?: string | null; technologies?: string[]; status?: string | null; items: number[];
  /** A project's dates, only when you gave them ("Mar 2025–Present"). */
  dates?: string | null };
/** `skills`: the section prints chosen skills, one line per category (its `lines` are those lines as text). */
export type ResumeSection = { id: string; title: string; lines: string[]; items?: ResumeItem[]; groups?: ExperienceGroup[]; skills?: SkillLine[] };
export type StructuredResume = {
  jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string;
  /** The kind of résumé this is (pega, software, ai…); null for a legacy template without one. */
  target?: string | null;
  heading: { name: string; contact: string[] };
  sections: ResumeSection[];
  /** Required facts or bullet slots the profile could not fill: for the operator, never printed in the résumé. */
  missing: string[];
  /** The skills chosen from your library, when the résumé prints them (absent when it printed a skills fact instead). */
  skillSelection?: SkillSelection;
};
export type RenderedResume = { resumeVersionId: string; textHash: string; text: string; structured: StructuredResume; selectedBullets: SelectedBullet[]; created: boolean };

const jobTextOf = (job: { title: string; descriptionText: string }): string => `${job.title}\n${job.descriptionText}`.toLowerCase();

export function rankBullets(bullets: BulletRevision[], job: { title: string; descriptionText: string }): SelectedBullet[] {
  const jobText = jobTextOf(job);
  return bullets.map(bullet => {
    const matched = bullet.tags.filter(tag => containsTerm(jobText, tag));
    return { bulletId: bullet.bulletId, revisionId: bullet.id, prose: bullet.prose, tags: bullet.tags, matched, score: matched.length };
  });
}

/**
 * The automatic choice for one section: eligible bullets that match the posting, most
 * relevant first, never one already used elsewhere. A bullet that matches nothing is not
 * filler: the section is left shorter instead.
 */
export function autoPick(bullets: BulletRevision[], job: { title: string; descriptionText: string }, limit: number, target: string | null, used: Set<string>): BulletRevision[] {
  return rankBullets(bullets.filter(bullet => !used.has(bullet.bulletId) && (target === null || eligibility(bullet, target).eligible)), job)
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.bulletId.localeCompare(b.bulletId))
    .slice(0, limit)
    .map(entry => bullets.find(bullet => bullet.id === entry.revisionId)!);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const month = (value: string): string => `${MONTHS[Number(value.slice(5, 7)) - 1]} ${value.slice(0, 4)}`;
/** A group's header from its approved source data: name, role and known dates only. */
export function sourceHeader(source: BulletSource): string {
  const dates = source.startDate ? `${month(source.startDate)}–${source.endDate ? month(source.endDate) : "Present"}` : null;
  return [source.role ? `${source.name} — ${source.role}` : source.name, dates].filter(Boolean).join(" | ");
}
/** The bullet's text under its header: a leading "Source —" label is dropped, nothing else. */
export function withoutSourceLabel(text: string, source: BulletSource | null): string {
  if (!source) return text;
  const prefix = new RegExp(`^${source.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[—–-]\\s*`, "u");
  const stripped = text.replace(prefix, "");
  return stripped ? stripped.charAt(0).toUpperCase() + stripped.slice(1) : text;
}

/**
 * Orders one section's bullets for display: grouped by employer or project, employment in
 * reverse chronological order and projects by relevance, with whichever kind is more
 * relevant to the posting first; within a group, most relevant first.
 */
function arrange(chosen: BulletRevision[], job: { title: string; descriptionText: string }): BulletRevision[] {
  const score = new Map(rankBullets(chosen, job).map(entry => [entry.revisionId, entry.score]));
  const groups = new Map<string, { source: BulletSource | null; bullets: BulletRevision[]; score: number; position: number }>();
  chosen.forEach((bullet, position) => {
    const source = bulletMeta(bullet).source, key = source?.id ?? "";
    const group = groups.get(key) ?? { source, bullets: [], score: 0, position };
    group.bullets.push(bullet); group.score += score.get(bullet.id)!;
    groups.set(key, group);
  });
  for (const group of groups.values()) group.bullets.sort((a, b) => score.get(b.id)! - score.get(a.id)! || chosen.indexOf(a) - chosen.indexOf(b));
  const all = [...groups.values()];
  const employment = all.filter(group => group.source?.kind === "employment")
    .sort((a, b) => (b.source!.endDate ?? "9999").localeCompare(a.source!.endDate ?? "9999") || (b.source!.startDate ?? "").localeCompare(a.source!.startDate ?? ""));
  const projects = all.filter(group => group.source?.kind === "project").sort((a, b) => b.score - a.score || a.position - b.position);
  const loose = all.filter(group => !group.source);
  const total = (list: typeof all): number => list.reduce((sum, group) => sum + group.score, 0);
  const ordered = total(projects) > total(employment) ? [...projects, ...employment, ...loose] : [...employment, ...projects, ...loose];
  return ordered.flatMap(group => group.bullets);
}

export function selectBullets(bullets: BulletRevision[], job: { title: string; descriptionText: string }, limit: number, order: "most-relevant" | "as-listed" = "most-relevant"): SelectedBullet[] {
  const ranked = rankBullets(bullets, job);
  if (order === "as-listed") return ranked.slice(0, limit);
  return ranked.sort((a, b) => b.score - a.score || a.bulletId.localeCompare(b.bulletId)).slice(0, limit);
}

/**
 * Shared section builder for both the deterministic renderer and the model-facing tools.
 * `pick` decides which bullet revisions fill a section; everything else (facts, tags,
 * omission reporting, matched-tag explanation) is identical and validated.
 */
export function buildStructured(input: {
  jobSnapshotId: string; profile: ProfileRevision; template: TemplateRevision; bullets: BulletRevision[];
  title: string; descriptionText: string;
  /** The pinned target; null only for a legacy template that declares none (no eligibility to apply). */
  target?: string | null;
  pick: (section: Extract<TemplateRevision["data"]["sections"][number], { type: "bullets" }>, used: Set<string>) => BulletRevision[];
  /** Accepted rewrites by revision id; every other line is the bullet's approved prose. */
  overrides?: Map<string, string>;
  /** Chosen skill ids in order (by the agent, or a stored résumé's); absent: chosen automatically for the posting. */
  skills?: string[];
}): { structured: StructuredResume; selectedBullets: SelectedBullet[]; text: string } {
  const target = input.target === undefined ? templateTarget(input.template) : input.target;
  const job = { title: input.title, descriptionText: input.descriptionText };
  const contact: string[] = [];
  const { email, phone, location, links } = input.profile.data.contact;
  for (const value of [email, phone, location]) if (value) contact.push(value);
  for (const link of links ?? []) contact.push(link);

  const missing: string[] = [];
  const sections: ResumeSection[] = [];
  const selectedBullets: SelectedBullet[] = [];
  const used = new Set<string>();
  // One ceiling across all bullet sections when the template sets one.
  const budget = templateBudget(input.template), routed = routedTemplate(input.template);
  let spent = 0;
  // Only facts the operator confirmed are printed; suggestions never are.
  const facts = input.profile.data.facts.filter(fact => fact.verified === true);
  // `project_summary:<project>` facts describe a project once, under its header (the key's
  // suffix is the project's name or its slug, as in the source id `project:<slug>`).
  const projectSummaries = new Map<string, string>(facts.flatMap(fact => {
    const match = /^project_summary:(.+)$/.exec(fact.key);
    return match ? [[`project:${match[1]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`, fact.value] as const] : [];
  }));
  // Skills from your library, when the target has eligible ones; otherwise the skills facts print as before.
  const catalog = eligibleSkills(input.profile.data, target);
  let skillSelection: SkillSelection | undefined;
  const skillsFor = (): SkillLine[] => {
    if (!skillSelection) {
      const ids = input.skills ?? autoSkills(rankSkills(catalog, job, { bullets: evidenceBullets(input.bullets, target), projects: input.profile.data.projects }));
      checkSkillSelection(ids, input.profile.data, target);
      skillSelection = { profileRevisionId: input.profile.id, skillIds: ids };
    }
    return skillLines(skillSelection.skillIds.map(id => input.profile.data.skills!.find(skill => skill.skillId === id)!));
  };
  if (input.skills?.length && !catalog.length) throw new AppError("ineligible_skill", `No skill in your library is eligible for ${target ?? "this"} résumé`);
  for (const section of input.template.data.sections) {
    if (catalog.length && isSkillsSection(section)) {
      const lines = skillsFor();
      if (!lines.length) missing.push(`${section.title}: skills`);
      sections.push({ id: section.id, title: section.title, lines: lines.map(skillLineText), skills: lines });
    } else if (section.type === "facts") {
      const lines: string[] = [];
      for (const key of section.factKeys) {
        // `summary` is prose held on the profile; other keys are repeated facts (education, certification…).
        if (key === "summary" && input.profile.data.summary) { lines.push(input.profile.data.summary); continue; }
        const values = facts.filter(fact => fact.key === key).map(fact => fact.value);
        if (values.length) lines.push(...values);
        else if (!section.optional) missing.push(`${section.title}: ${key}`);
      }
      sections.push({ id: section.id, title: section.title, lines });
    } else if (section.type === "tags") {
      // Only confirmed skill facts are printed. Bullet tags are matching metadata, never resume content.
      const tags = new Set<string>();
      for (const fact of facts) if (/^skills?$/i.test(fact.key)) for (const value of fact.value.split(/[,;]/)) if (value.trim()) tags.add(value.trim());
      const sorted = [...tags].sort((a, b) => a.localeCompare(b));
      if (!sorted.length) missing.push(`${section.title}: skills`);
      sections.push({ id: section.id, title: section.title, lines: sorted });
    } else {
      const picked = input.pick(section, used);
      if (!routed && picked.length > section.limit) throw new AppError("slot_limit", `Section ${section.id} has more than its ${section.limit} bullet slots`);
      if (routed) checkGroupMax(picked);
      for (const bullet of picked) {
        // Every path into a résumé passes here, so the policy cannot be bypassed.
        if (bullet.profileRevisionId !== input.profile.id) throw new AppError("unsupported_fact", `Bullet revision ${bullet.id} is not part of this profile revision`);
        if (target !== null) {
          const verdict = eligibility(bullet, target);
          if (!verdict.eligible) throw new AppError("ineligible_bullet", `Bullet ${bullet.bulletId} cannot be used in a ${target} résumé: ${verdict.reason}`);
        }
        if (used.has(bullet.bulletId)) throw new AppError("duplicate_bullet", `Bullet ${bullet.bulletId} is used twice in this résumé`);
        const destination = destinationOf(input.template, bullet);
        if (section.layout && destination !== section.id)
          throw new AppError("wrong_section", `Bullet ${bullet.bulletId} belongs in ${destination ?? "no section of this template"}, not ${section.id}`);
        used.add(bullet.bulletId);
      }
      if ((spent += picked.length) > budget && !routed) throw new AppError("slot_limit", `The template's bullet sections share ${budget} bullets; this résumé has ${spent}`);
      // A layout section keeps the chosen order (the agent's, or relevance when chosen automatically).
      const layout = section.layout === "experience" ? engagementGroups(picked, input.profile.data.experience ?? [])
        : section.layout === "projects" ? projectGroups(picked, job, input.profile.data.projects ?? [], projectSummaries, missing) : null;
      const chosen = layout?.chosen ?? arrange(picked, job);
      const ranked = new Map(rankBullets(chosen, job).map(entry => [entry.revisionId, entry]));
      selectedBullets.push(...chosen.map(bullet => ranked.get(bullet.id)!));
      const lines = chosen.map(bullet => input.overrides?.get(bullet.id) ?? bullet.prose);
      const items = chosen.map((bullet, index): ResumeItem => {
        const source = bulletMeta(bullet).source;
        return { revisionId: bullet.id, bulletId: bullet.bulletId, sourceId: source?.id ?? null, header: source ? sourceHeader(source) : null, text: withoutSourceLabel(lines[index]!, source),
          ...(source && projectSummaries.has(source.id) ? { summary: projectSummaries.get(source.id)! } : {}) };
      });
      const experience = layout;
      sections.push({ id: section.id, title: section.title, lines, items, ...(experience ? { groups: experience.groups } : {}) });
    }
  }
  const structured: StructuredResume = {
    jobSnapshotId: input.jobSnapshotId, profileRevisionId: input.profile.id, templateRevisionId: input.template.id, target,
    heading: { name: input.profile.data.contact.name, contact }, sections, missing,
    ...(skillSelection ? { skillSelection } : {}),
  };
  return { structured, selectedBullets, text: renderText(structured) };
}

/** "Sep 2021–Apr 2024", "Sep 2021–Present", or null without dates. */
export function dateRange(start: string | null, end: string | null): string | null {
  if (start) return `${month(start)}–${end ? month(end) : "Present"}`;
  return end ? month(end) : null;
}

/** The ceiling shared by a template's bullet sections: its budget, else the sum of their limits. */
export function templateBudget(template: TemplateRevision): number {
  const sections = template.data.sections.filter((section): section is BulletSection => section.type === "bullets");
  return template.data.bulletBudget ?? sections.reduce((sum, section) => sum + section.limit, 0);
}

/**
 * Where a bullet goes in a template with layout sections: employment to its experience
 * section, a project to its projects section. Null when the template has no section for it;
 * for a template without layout sections, its first bullet section.
 */
export function destinationOf(template: TemplateRevision, bullet: Pick<BulletRevision, "filters" | "evidence">): string | null {
  const sections = template.data.sections.filter((section): section is BulletSection => section.type === "bullets");
  if (!sections.some(section => section.layout)) return sections[0]?.id ?? null;
  const kind = bulletMeta(bullet).source?.kind;
  const wanted = kind === "employment" ? "experience" : kind === "project" ? "projects" : null;
  return sections.find(section => section.layout === wanted)?.id ?? sections.find(section => !section.layout)?.id ?? null;
}

/**
 * In a template with Professional Experience and Independent Engineering Projects sections,
 * the budget is per item: each employer and each project with bullets eligible for the target
 * gets at least MIN_GROUP_BULLETS (or all it has, if fewer) and at most MAX_GROUP_BULLETS.
 * Section limits and the template's shared bulletBudget apply only to other templates.
 */
export const MIN_GROUP_BULLETS = 3;
export const MAX_GROUP_BULLETS = 5;
export const routedTemplate = (template: TemplateRevision): boolean => template.data.sections.some(section => section.type === "bullets" && Boolean(section.layout));

export type GroupCount = { group: string; name: string; kind: "employment" | "project"; chosen: number; required: number; eligible: number };
/** Every employer and project with eligible bullets: how many are chosen, required and eligible. */
export function groupCounts(pool: BulletRevision[], chosenRevisionIds: Iterable<string>): GroupCount[] {
  const chosen = new Set(chosenRevisionIds);
  const groups = new Map<string, GroupCount>();
  for (const bullet of pool) {
    const source = bulletMeta(bullet).source;
    if (!source) continue;
    const entry = groups.get(source.id) ?? { group: source.id, name: source.name, kind: source.kind, chosen: 0, required: 0, eligible: 0 };
    entry.eligible++;
    entry.required = Math.min(MIN_GROUP_BULLETS, entry.eligible);
    if (chosen.has(bullet.id)) entry.chosen++;
    groups.set(source.id, entry);
  }
  return [...groups.values()];
}
/** Employers and projects with fewer chosen bullets than they require. */
export const groupShortfall = (pool: BulletRevision[], chosenRevisionIds: Iterable<string>): GroupCount[] =>
  groupCounts(pool, chosenRevisionIds).filter(entry => entry.chosen < entry.required);

/** Refuses a group over MAX_GROUP_BULLETS; for routed templates only. */
function checkGroupMax(bullets: BulletRevision[]): void {
  const counts = new Map<string, number>();
  for (const bullet of bullets) {
    const source = bulletMeta(bullet).source;
    if (!source) continue;
    const count = (counts.get(source.id) ?? 0) + 1;
    if (count > MAX_GROUP_BULLETS) throw new AppError("slot_limit", `${source.name} has more than ${MAX_GROUP_BULLETS} bullets`);
    counts.set(source.id, count);
  }
}

/**
 * The automatic choice for a whole template. A template without layout sections fills its
 * sections one by one, each with its best-matching eligible bullets up to its limit. A template
 * with layout sections is planned per item: each employer and project gets its best
 * MIN_GROUP_BULLETS, then further bullets that match the posting, up to MAX_GROUP_BULLETS.
 */
export function autoPlan(bullets: BulletRevision[], job: { title: string; descriptionText: string }, template: TemplateRevision, target: string | null, used: Set<string> = new Set()): Map<string, BulletRevision[]> {
  const sections = template.data.sections.filter((section): section is BulletSection => section.type === "bullets");
  const plan = new Map<string, BulletRevision[]>(sections.map(section => [section.id, []]));
  if (!sections.some(section => section.layout)) {
    const taken = new Set(used);
    for (const section of sections) {
      const picked = autoPick(bullets, job, section.limit, target, taken);
      for (const bullet of picked) taken.add(bullet.bulletId);
      plan.set(section.id, picked);
    }
    return plan;
  }
  // Per item: each employer and project gets its best MIN_GROUP_BULLETS (from bullets that
  // match nothing too, if it must), then any further bullets that match the posting, up to
  // MAX_GROUP_BULLETS. "Best" is the posting's terms a bullet shows, a little more for a
  // concrete result or scale, less for repeating a bullet already chosen for the same item.
  const eligible = bullets.filter(bullet => !used.has(bullet.bulletId) && (target === null || eligibility(bullet, target).eligible));
  const matched = new Map(rankBullets(eligible, job).map(entry => [entry.revisionId, entry.score]));
  const byGroup = new Map<string, BulletRevision[]>();
  for (const bullet of eligible) {
    const source = bulletMeta(bullet).source, destination = destinationOf(template, bullet);
    if (!source || !destination || !plan.has(destination)) continue;
    byGroup.set(source.id, [...(byGroup.get(source.id) ?? []), bullet]);
  }
  for (const candidates of byGroup.values()) {
    const chosen: BulletRevision[] = [];
    // A bullet that repeats one already chosen keeps only the share of its value that is new.
    const value = (bullet: BulletRevision): number => ((matched.get(bullet.id) ?? 0) + (CONCRETE.test(bullet.prose) ? 0.5 : 0))
      * (1 - Math.max(0, ...chosen.map(other => overlap(bullet, other))));
    while (chosen.length < MAX_GROUP_BULLETS) {
      const best = candidates.filter(bullet => !chosen.includes(bullet))
        .map(bullet => ({ bullet, value: value(bullet) }))
        .sort((a, b) => b.value - a.value || candidates.indexOf(a.bullet) - candidates.indexOf(b.bullet))[0];
      if (!best) break;
      // Past the minimum only a bullet that matches the posting and is not mostly a repeat.
      if (chosen.length >= MIN_GROUP_BULLETS && ((matched.get(best.bullet.id) ?? 0) === 0 || best.value < 1)) break;
      chosen.push(best.bullet);
    }
    // Printed in the order chosen: the bullet that best shows the item's relevance first. (An
    // agent's selection keeps the order it chose.)
    for (const bullet of chosen) plan.get(destinationOf(template, bullet)!)!.push(bullet);
  }
  return plan;
}

/** A figure with a unit, a percentage or a multiplier: a concrete result or operating scale. */
const CONCRETE = /\d[\d,.]*\s*(%|x\b|×|ms\b|s\b|gb\b|tb\b|k\b|hours?\b|seconds?\b|minutes?\b|tokens?\b|requests?\b|users?\b|machines?\b|models?\b)|\b\d{2,}[\d,]*\b/i;
const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z][a-z-]{4,}/g) ?? []);
/** How much two bullets say the same thing: the larger of their shared tags and shared longer words (0 to 1). */
function overlap(a: BulletRevision, b: BulletRevision): number {
  const jaccard = (x: Set<string>, y: Set<string>): number => { const shared = [...x].filter(item => y.has(item)).length; return shared ? shared / new Set([...x, ...y]).size : 0; };
  return Math.max(jaccard(new Set(a.tags.map(tag => tag.toLowerCase())), new Set(b.tags.map(tag => tag.toLowerCase()))), jaccard(words(a.prose), words(b.prose)));
}

/** "Software Engineer" → "Software Engineer"; "Independent project (in development)" → status "in development". */
const statusOf = (role: string | null): string | null => role?.match(/\(([^)]+)\)\s*$/)?.[1]?.trim() ?? null;
const latest = (positions: ExperiencePosition[]): string => positions.reduce((best, position) => {
  const key = `${position.end ?? "9999-99"}|${position.start ?? ""}`;
  return key > best ? key : best;
}, "");

/**
 * Professional Experience: every engagement in the profile, newest first by its most recent
 * position, its positions newest first, its verified context, then the bullets picked for it
 * in the order chosen. A bullet joins its engagement by `filters.engagement`, else by employer
 * name; one that names no listed engagement gets a heading of its own from its source.
 */
function engagementGroups(picked: BulletRevision[], experience: ExperienceEntry[]): { chosen: BulletRevision[]; groups: ExperienceGroup[] } {
  type Group = { heading: Omit<ExperienceGroup, "items">; bullets: BulletRevision[]; order: string };
  const entries = experience.map(entry => engagementOf(entry));
  const groups: Group[] = entries.map(entry => {
    const positions = [...entry.positions].sort((a, b) => latest([b]).localeCompare(latest([a])));
    return { order: latest(entry.positions), bullets: [], heading: { kind: "engagement", sourceId: entry.id, name: entry.employer, location: entry.location,
      positions: positions.map(position => ({ title: position.title, dates: dateRange(position.start, position.end) })), note: entry.context, summary: null } };
  });
  const unlisted = new Map<string, Group>();
  for (const bullet of picked) {
    const index = engagementIndex(entries, bullet);
    if (index >= 0) { groups[index]!.bullets.push(bullet); continue; }
    const source = bulletMeta(bullet).source!;
    if (!unlisted.has(source.id)) unlisted.set(source.id, { order: `${source.endDate ?? "9999-99"}|${source.startDate ?? ""}`, bullets: [], heading: { kind: "engagement", sourceId: source.id,
      name: source.name, location: null, positions: source.role ? [{ title: source.role, dates: dateRange(source.startDate, source.endDate) }] : [], note: null, summary: null } });
    unlisted.get(source.id)!.bullets.push(bullet);
  }
  const ordered = [...groups, ...unlisted.values()].sort((a, b) => b.order.localeCompare(a.order));
  return flatten(ordered);
}

/** The engagement a bullet belongs to: named in `filters.engagement`, else the one its employer name matches; -1 when none. */
export function engagementIndex(entries: ExperienceEntry[], bullet: Pick<BulletRevision, "filters" | "evidence">): number {
  const named = bullet.filters?.["engagement"];
  if (typeof named === "string" && named) return entries.findIndex(entry => entry.id === named);
  const name = bulletMeta(bullet).source?.name;
  if (!name) return -1;
  const found = entries.flatMap((entry, index) => [entry.employer, ...entry.matches].some(candidate => slugOf(candidate) === slugOf(name)) ? [index] : []);
  return found.length === 1 ? found[0]! : -1;
}

/**
 * Independent Engineering Projects: each project with a bullet picked for it, most relevant to
 * the posting first (ties by first appearance), with its public details from the profile (or a
 * verified project summary), then its bullets in the order chosen.
 */
function projectGroups(picked: BulletRevision[], job: { title: string; descriptionText: string }, projects: ProjectEntry[], summaries: Map<string, string>, missing: string[] = []): { chosen: BulletRevision[]; groups: ExperienceGroup[] } {
  type Group = { heading: Omit<ExperienceGroup, "items">; bullets: BulletRevision[]; score: number; first: number };
  const score = new Map(rankBullets(picked, job).map(entry => [entry.revisionId, entry.score]));
  const groups = new Map<string, Group>();
  picked.forEach((bullet, position) => {
    const source = bulletMeta(bullet).source!;
    const entry = projects.find(project => project.id === slugOf(source.name) || slugOf(project.name) === slugOf(source.name));
    const key = entry?.id ?? source.id;
    const secret = privateIn(entry);
    if (!groups.has(key)) groups.set(key, { score: 0, first: position, bullets: [], heading: { kind: "project", sourceId: source.id, name: entry?.name ?? source.name, location: null,
      positions: [], note: null, summary: projectSummary(entry, summaries.get(source.id) ?? null, missing), link: entry?.link ?? null, technologies: entry?.technologies ?? [],
      status: entry?.status ?? statusOf(source.role), dates: entry?.start ? dateRange(entry.start, entry.end ?? null) : null } });
    const leaked = secret(bullet.prose);
    if (leaked) missing.push(`${entry!.name}: bullet ${bullet.bulletId} names ${leaked}, a private name; reword it in the library`);
    const group = groups.get(key)!;
    group.bullets.push(bullet); group.score += score.get(bullet.id) ?? 0;
  });
  return flatten([...groups.values()].sort((a, b) => b.score - a.score || a.first - b.first));
}

/** The private name a text contains, if any (case ignored, whole words). */
const privateIn = (entry: ProjectEntry | undefined) => (text: string): string | null =>
  entry?.privateNames?.find(name => containsTerm(text.toLowerCase(), name.toLowerCase())) ?? null;
/** At most this many sentences of a project summary are printed. */
export const SUMMARY_SENTENCES = 2;
/**
 * A project's one summary: its profile summary, else its verified project_summary fact; one
 * that names a private name is skipped (and reported). Cut to two sentences at most.
 */
function projectSummary(entry: ProjectEntry | undefined, fact: string | null, missing: string[]): string | null {
  const secret = privateIn(entry);
  for (const candidate of [entry?.summary ?? null, fact]) {
    if (!candidate) continue;
    const leaked = secret(candidate);
    if (leaked) { missing.push(`${entry!.name}: its summary names ${leaked}, a private name, so it is not printed`); continue; }
    return sentences(candidate, SUMMARY_SENTENCES);
  }
  return null;
}
/** The first `count` sentences (a full stop, ! or ? followed by a space and a capital ends one; "e.g." and "3.5" do not). */
export function sentences(text: string, count: number): string {
  const parts = text.trim().split(/(?<=[.!?])\s+(?=[A-Z])/);
  return parts.slice(0, count).join(" ");
}

function flatten(groups: { heading: Omit<ExperienceGroup, "items">; bullets: BulletRevision[] }[]): { chosen: BulletRevision[]; groups: ExperienceGroup[] } {
  const chosen: BulletRevision[] = [];
  return { chosen, groups: groups.map(group => ({ ...group.heading, items: group.bullets.map(bullet => chosen.push(bullet) - 1) })) };
}

/**
 * A group's heading as text lines. An engagement: "Name — Place", each "Title | Dates", its
 * context. A project: "Name (status) | link", its summary, "Technologies: …".
 */
export function groupHeading(group: ExperienceGroup): string[] {
  if (group.kind === "project") {
    const lines = [[group.status ? `${group.name} (${group.status})` : group.name, group.link ? linkText(group.link) : null, group.dates ?? null].filter(Boolean).join(" | ")];
    if (group.summary) lines.push(group.summary);
    if (group.technologies?.length) lines.push(`Technologies: ${group.technologies.join(", ")}`);
    return lines;
  }
  const lines = group.name ? [group.location ? `${group.name} — ${group.location}` : group.name] : [];
  for (const position of group.positions) lines.push(position.dates ? `${position.title} | ${position.dates}` : position.title);
  if (group.note) lines.push(group.note);
  if (group.summary) lines.push(group.summary);
  return lines;
}

/** A link as printed: without its scheme, "www." or a trailing slash. */
export const linkText = (value: string): string => value.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");

export function renderText(structured: StructuredResume): string {
  const lines: string[] = [structured.heading.name];
  if (structured.heading.contact.length) lines.push(structured.heading.contact.join(" · "));
  for (const section of structured.sections) {
    // An empty section is left out rather than printed as a bare heading.
    if (!section.lines.length && !section.groups?.length) continue;
    lines.push("", section.title.toUpperCase());
    if (section.groups) {
      section.groups.forEach((group, index) => {
        if (index > 0) lines.push("");
        lines.push(...groupHeading(group));
        for (const item of group.items) lines.push(`- ${section.items![item]!.text}`);
      });
      continue;
    }
    // A one-line facts section (a summary, a skills line) is a paragraph, not a list; skills lines are lines.
    if (section.skills || (!section.items && section.lines.length === 1)) { lines.push(...section.lines); continue; }
    if (!section.items) { for (const line of section.lines) lines.push(`- ${line}`); continue; }
    let header: string | null = null;
    section.items.forEach((item, index) => {
      if (item.header && item.header !== header) { if (index > 0) lines.push(""); lines.push(item.header); if (item.summary) lines.push(item.summary); }
      header = item.header;
      lines.push(`- ${item.text}`);
    });
  }
  lines.push("");
  // Omissions and warnings are for the operator; they are never part of the résumé text.
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/**
 * Bullets of a stored résumé the operator has since withdrawn (or made ineligible for its
 * target) in the profile's current library. Such a résumé stays in the history but cannot be
 * approved, selected or sent.
 */
export function withdrawnFromResume(db: DatabaseSync, resumeVersionId: string): string[] {
  const row = db.prepare("SELECT r.source_json,r.selected_bullets_json,p.profile_id FROM resume_versions r JOIN profile_revisions p ON p.id=r.profile_revision_id WHERE r.id=?")
    .get(resumeVersionId) as Record<string, unknown> | undefined;
  if (!row) return [];
  const structured = JSON.parse(String(row["source_json"])) as StructuredResume;
  const library = new Library(db);
  const profile = library.latestProfile(String(row["profile_id"]));
  return [...withdrawnBullets({ profile, bullets: profile ? library.bullets(profile.id) : [] }, structured.target ?? null,
    JSON.parse(String(row["selected_bullets_json"])) as SelectedBullet[]), ...withdrawnSkills(profile?.data ?? null, structured.target ?? null, structured.skillSelection)];
}

/** Renders validated library data into structured source plus a text artifact. PDF is deferred. */
export class ResumeRenderer {
  readonly texts: ResumeTexts;
  constructor(readonly db: DatabaseSync, readonly library: Library, readonly now: () => number = Date.now) { this.texts = new ResumeTexts(db, now); }

  /** Builds structured content for explicit bullet revisions (used by the assembly tools). */
  buildFor(input: { jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string;
    selection?: Map<string, BulletRevision[]>; skills?: string[] }): { structured: StructuredResume; selectedBullets: SelectedBullet[]; text: string } {
    const { profile, template, title, descriptionText, bullets } = this.load(input.jobSnapshotId, input.profileRevisionId, input.templateRevisionId);
    const target = templateTarget(template);
    return buildStructured({
      jobSnapshotId: input.jobSnapshotId, profile, template, bullets, title, descriptionText, target, ...(input.skills ? { skills: input.skills } : {}),
      pick: (() => {
        // An explicit selection is used as given; otherwise the whole template is planned at once.
        const plan = input.selection ?? autoPlan(bullets, { title, descriptionText }, template, target);
        return (section: BulletSection) => plan.get(section.id) ?? [];
      })(),
    });
  }

  private load(jobSnapshotId: string, profileRevisionId: string, templateRevisionId: string) {
    const snapshot = this.db.prepare(`SELECT s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?`)
      .get(jobSnapshotId) as Record<string, unknown> | undefined;
    if (!snapshot) throw new AppError("snapshot_missing", "Job snapshot not found", 404);
    const profile = this.library.profile(profileRevisionId);
    if (!profile) throw new AppError("profile_missing", "Profile revision not found", 404);
    const template = this.library.template(templateRevisionId);
    if (!template) throw new AppError("template_missing", "Template revision not found", 404);
    return { profile, template, title: String(snapshot["title"]), descriptionText: String(snapshot["description_text"]), bullets: this.library.bullets(profile.id) };
  }

  render(input: { jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string; selection?: Map<string, BulletRevision[]> }): RenderedResume {
    const built = this.buildFor(input);
    const { profile, template } = { profile: this.library.profile(input.profileRevisionId)!, template: this.library.template(input.templateRevisionId)! };
    return this.persist({ ...input, profileId: profile.id, templateId: template.id, ...built });
  }

  /**
   * Stores an explicit selection as an immutable resume version. `phase` distinguishes a
   * deterministic render from a model build/edit pass; `stageRunId` links it to the stage that produced it.
   */
  persist(input: { jobSnapshotId: string; profileId: string; templateId: string; structured: StructuredResume; selectedBullets: SelectedBullet[]; text: string;
    phase?: "build" | "edit" | "render"; stageRunId?: string | null; parentResumeId?: string | null; edits?: unknown }): RenderedResume {
    const { structured, selectedBullets, text } = input;
    const phase = input.phase ?? "render";
    return transaction(this.db, () => {
      const sourceJson = JSON.stringify(structured), selectedJson = JSON.stringify(selectedBullets);
      const existing = this.db.prepare(`SELECT id,lower(hex(text_hash)) AS text_hash FROM resume_versions
        WHERE job_snapshot_id=? AND profile_revision_id=? AND template_revision_id=? AND phase=? AND source_json=? AND selected_bullets_json=?`)
        .get(input.jobSnapshotId, input.profileId, input.templateId, phase, sourceJson, selectedJson) as Record<string, unknown> | undefined;
      if (existing) {
        const hash = String(existing["text_hash"]);
        return { resumeVersionId: String(existing["id"]), textHash: hash, text: this.texts.read(hash), structured, selectedBullets, created: false };
      }
      const textHash = this.texts.put(text);
      const id = randomUUID();
      this.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,
        phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.jobSnapshotId, input.profileId, input.templateId,
        input.parentResumeId ?? null, input.stageRunId ?? null, phase, sourceJson, selectedJson,
        JSON.stringify(input.edits ?? {}), hashKey(textHash), new Date(this.now()).toISOString());
      event(this.db, "resume.rendered", "resume", id, { jobSnapshotId: input.jobSnapshotId, profileRevisionId: input.profileId, templateRevisionId: input.templateId, phase, missing: structured.missing }, this.now());
      return { resumeVersionId: id, textHash, text, structured, selectedBullets, created: true };
    });
  }

  get(id: string): RenderedResume | null {
    const row = this.db.prepare("SELECT * FROM resume_versions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const hash = Buffer.from(row["text_hash"] as Uint8Array).toString("hex");
    return {
      resumeVersionId: id, textHash: hash, text: this.texts.read(hash),
      structured: JSON.parse(String(row["source_json"])) as StructuredResume,
      selectedBullets: JSON.parse(String(row["selected_bullets_json"])) as SelectedBullet[],
      created: false,
    };
  }
}
