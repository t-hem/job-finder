import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { hashKey, ResumeTexts } from "./texts.js";
import { containsTerm } from "./terms.js";
import { Library, type BulletRevision, type ProfileRevision, type TemplateRevision, type ExperienceEntry } from "./library.js";
import { bulletMeta, eligibility, templateTarget, withdrawnBullets, type BulletSource } from "./eligibility.js";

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
 * One employer or project in an experience section: its heading (name, location, each
 * position with its dates, a note, a project's summary) and the indexes into `items` of the
 * bullets printed under it. An employer is listed even when no bullet was picked for it.
 */
export type ExperienceGroup = { sourceId: string | null; name: string; location: string | null;
  positions: { title: string; dates: string | null }[]; note: string | null; summary: string | null; items: number[] };
export type ResumeSection = { id: string; title: string; lines: string[]; items?: ResumeItem[]; groups?: ExperienceGroup[] };
export type StructuredResume = {
  jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string;
  /** The kind of résumé this is (pega, software, ai…); null for a legacy template without one. */
  target?: string | null;
  heading: { name: string; contact: string[] };
  sections: ResumeSection[];
  /** Required facts or bullet slots the profile could not fill: for the operator, never printed in the résumé. */
  missing: string[];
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
  // Only facts the operator confirmed are printed; suggestions never are.
  const facts = input.profile.data.facts.filter(fact => fact.verified === true);
  // `project_summary:<project>` facts describe a project once, under its header (the key's
  // suffix is the project's name or its slug, as in the source id `project:<slug>`).
  const projectSummaries = new Map<string, string>(facts.flatMap(fact => {
    const match = /^project_summary:(.+)$/.exec(fact.key);
    return match ? [[`project:${match[1]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`, fact.value] as const] : [];
  }));
  for (const section of input.template.data.sections) {
    if (section.type === "facts") {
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
      if (picked.length > section.limit) throw new AppError("slot_limit", `Section ${section.id} has more than its ${section.limit} bullet slots`);
      for (const bullet of picked) {
        // Every path into a résumé passes here, so the policy cannot be bypassed.
        if (bullet.profileRevisionId !== input.profile.id) throw new AppError("unsupported_fact", `Bullet revision ${bullet.id} is not part of this profile revision`);
        if (target !== null) {
          const verdict = eligibility(bullet, target);
          if (!verdict.eligible) throw new AppError("ineligible_bullet", `Bullet ${bullet.bulletId} cannot be used in a ${target} résumé: ${verdict.reason}`);
        }
        if (used.has(bullet.bulletId)) throw new AppError("duplicate_bullet", `Bullet ${bullet.bulletId} is used twice in this résumé`);
        used.add(bullet.bulletId);
      }
      const arranged = arrange(picked, job);
      const experience = section.layout === "experience" ? experienceGroups(arranged, input.profile.data.experience ?? [], projectSummaries) : null;
      const chosen = experience?.chosen ?? arranged;
      const ranked = new Map(rankBullets(chosen, job).map(entry => [entry.revisionId, entry]));
      selectedBullets.push(...chosen.map(bullet => ranked.get(bullet.id)!));
      if (chosen.length < section.limit) missing.push(`${section.title}: ${section.limit - chosen.length} of ${section.limit} bullet slots unfilled`);
      const lines = chosen.map(bullet => input.overrides?.get(bullet.id) ?? bullet.prose);
      const items = chosen.map((bullet, index): ResumeItem => {
        const source = bulletMeta(bullet).source;
        return { revisionId: bullet.id, bulletId: bullet.bulletId, sourceId: source?.id ?? null, header: source ? sourceHeader(source) : null, text: withoutSourceLabel(lines[index]!, source),
          ...(source && projectSummaries.has(source.id) ? { summary: projectSummaries.get(source.id)! } : {}) };
      });
      sections.push({ id: section.id, title: section.title, lines, items, ...(experience ? { groups: experience.groups } : {}) });
    }
  }
  const structured: StructuredResume = {
    jobSnapshotId: input.jobSnapshotId, profileRevisionId: input.profile.id, templateRevisionId: input.template.id, target,
    heading: { name: input.profile.data.contact.name, contact }, sections, missing,
  };
  return { structured, selectedBullets, text: renderText(structured) };
}

/** "Sep 2021–Apr 2024", "Sep 2021–Present", or null without dates. */
export function dateRange(start: string | null, end: string | null): string | null {
  if (start) return `${month(start)}–${end ? month(end) : "Present"}`;
  return end ? month(end) : null;
}

const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * The experience layout: every employer from the profile's experience (in the order listed
 * there), each with the bullets picked for it; employment bullets whose employer is not
 * listed get a group of their own; then projects by relevance. Projects come first when the
 * arrangement put them first (they were the more relevant). Returns the bullets reordered
 * to match the groups.
 */
function experienceGroups(arranged: BulletRevision[], experience: ExperienceEntry[], summaries: Map<string, string>): { chosen: BulletRevision[]; groups: ExperienceGroup[] } {
  type Group = { heading: Omit<ExperienceGroup, "items">; bullets: BulletRevision[] };
  const employers: Group[] = experience.map(entry => ({ bullets: [], heading: { sourceId: null, name: entry.employer, location: entry.location,
    positions: entry.positions.map(position => ({ title: position.title, dates: dateRange(position.start, position.end) })), note: entry.note, summary: null } }));
  const entryOf = (name: string) => experience.findIndex(entry => [entry.employer, ...entry.matches].some(candidate => slugOf(candidate) === slugOf(name)));
  const unlisted = new Map<string, Group>(), projects = new Map<string, Group>(), loose: Group = { bullets: [], heading: { sourceId: null, name: "", location: null, positions: [], note: null, summary: null } };
  let projectsFirst: boolean | null = null;
  for (const bullet of arranged) {
    const source = bulletMeta(bullet).source;
    if (!source) { loose.bullets.push(bullet); continue; }
    projectsFirst ??= source.kind === "project";
    const sourceHeading = (summary: string | null): Group => ({ bullets: [], heading: { sourceId: source.id, name: source.name, location: null,
      positions: source.role ? [{ title: source.role, dates: dateRange(source.startDate, source.endDate) }] : [], note: null, summary } });
    if (source.kind === "employment") {
      const index = entryOf(source.name);
      if (index >= 0) { employers[index]!.bullets.push(bullet); employers[index]!.heading.sourceId ??= source.id; continue; }
      if (!unlisted.has(source.id)) unlisted.set(source.id, sourceHeading(null));
      unlisted.get(source.id)!.bullets.push(bullet);
    } else {
      if (!projects.has(source.id)) projects.set(source.id, sourceHeading(summaries.get(source.id) ?? null));
      projects.get(source.id)!.bullets.push(bullet);
    }
  }
  const employment = [...employers, ...unlisted.values()], project = [...projects.values()];
  const ordered = [...(projectsFirst ? [...project, ...employment] : [...employment, ...project]), ...(loose.bullets.length ? [loose] : [])];
  const chosen: BulletRevision[] = [];
  const groups = ordered.map(group => {
    const items = group.bullets.map(bullet => chosen.push(bullet) - 1);
    return { ...group.heading, items };
  });
  return { chosen, groups };
}

/** An experience group's heading as text lines: "Name — Place", each "Title | Dates", the note and summary. */
export function groupHeading(group: ExperienceGroup): string[] {
  const lines = group.name ? [group.location ? `${group.name} — ${group.location}` : group.name] : [];
  for (const position of group.positions) lines.push(position.dates ? `${position.title} | ${position.dates}` : position.title);
  if (group.note) lines.push(group.note);
  if (group.summary) lines.push(group.summary);
  return lines;
}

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
    // A one-line facts section (a summary, a skills line) is a paragraph, not a list.
    if (!section.items && section.lines.length === 1) { lines.push(section.lines[0]!); continue; }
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
  return withdrawnBullets({ profile, bullets: profile ? library.bullets(profile.id) : [] }, structured.target ?? null,
    JSON.parse(String(row["selected_bullets_json"])) as SelectedBullet[]);
}

/** Renders validated library data into structured source plus a text artifact. PDF is deferred. */
export class ResumeRenderer {
  readonly texts: ResumeTexts;
  constructor(readonly db: DatabaseSync, readonly library: Library, readonly now: () => number = Date.now) { this.texts = new ResumeTexts(db, now); }

  /** Builds structured content for explicit bullet revisions (used by the assembly tools). */
  buildFor(input: { jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string;
    selection?: Map<string, BulletRevision[]> }): { structured: StructuredResume; selectedBullets: SelectedBullet[]; text: string } {
    const { profile, template, title, descriptionText, bullets } = this.load(input.jobSnapshotId, input.profileRevisionId, input.templateRevisionId);
    const target = templateTarget(template);
    return buildStructured({
      jobSnapshotId: input.jobSnapshotId, profile, template, bullets, title, descriptionText, target,
      pick: (section, used) => input.selection?.get(section.id) ?? autoPick(bullets, { title, descriptionText }, section.limit, target, used),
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
