import { AppError } from "./errors.js";
import { Library, type BulletRevision, type ProfileRevision, type TemplateRevision, type TemplateSection } from "./library.js";
import { autoPick, autoPlan, buildStructured, destinationOf, employerShortfall, MIN_EMPLOYER_BULLETS, rankBullets, renderText, templateBudget, type ResumeSection, type SelectedBullet, type StructuredResume } from "./resume.js";
import { bulletMeta, eligibility, eligibleFor, templateTarget } from "./eligibility.js";

type BulletSection = Extract<TemplateSection, { type: "bullets" }>;

/**
 * A run-scoped draft over validated library revisions, pinned to one target. The model can
 * only choose among the bullets eligible for that target and bounded layout options; it
 * cannot invent bullets, prose or markup, and naming an ineligible bullet by id is refused.
 */
export class DraftState {
  readonly profile: ProfileRevision;
  readonly template: TemplateRevision;
  readonly jobTitle: string;
  readonly descriptionText: string;
  readonly target: string | null;
  private readonly bullets: BulletRevision[];

  private readonly selection = new Map<string, string[]>();
  private sectionOrder: string[];

  constructor(readonly library: Library, readonly jobSnapshotId: string, profileRevisionId: string, templateRevisionId: string, target?: string | null) {
    const snapshot = library.db.prepare("SELECT s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?").get(jobSnapshotId) as Record<string, unknown> | undefined;
    if (!snapshot) throw new AppError("snapshot_missing", "Job snapshot not found", 404);
    this.jobTitle = String(snapshot["title"]);
    this.descriptionText = String(snapshot["description_text"]);
    const profile = library.profile(profileRevisionId);
    if (!profile) throw new AppError("profile_missing", "Profile revision not found", 404);
    const template = library.template(templateRevisionId);
    if (!template) throw new AppError("template_missing", "Template revision not found", 404);
    this.profile = profile;
    this.template = template;
    this.target = target === undefined ? templateTarget(template) : target;
    const declared = templateTarget(template);
    if (this.target !== null && declared !== null && declared !== this.target)
      throw new AppError("target_mismatch", `Template ${template.templateId} is for ${declared} résumés, not ${this.target}`);
    this.bullets = library.bullets(profile.id);
    this.sectionOrder = template.data.sections.map(section => section.id);
  }
  /** The bullets this draft may use: every current bullet for a legacy template, else the eligible ones. */
  pool(): BulletRevision[] { return this.target === null ? [...this.bullets] : eligibleFor(this.bullets, this.target); }
  /** Held-back bullets, counted but never shown, so the model can say what it could not use. */
  withheld(): number { return this.bullets.length - this.pool().length; }
  bulletSections(): BulletSection[] { return this.template.data.sections.filter((section): section is BulletSection => section.type === "bullets"); }
  section(id: string): TemplateSection {
    const found = this.template.data.sections.find(section => section.id === id);
    if (!found) throw new AppError("unknown_section", `No template section ${id}`);
    return found;
  }
  orderedSections(): TemplateSection[] {
    return this.sectionOrder.map(id => this.section(id));
  }
  selectionFor(sectionId: string): BulletRevision[] {
    const ids = this.selection.get(sectionId);
    if (!ids) return [];
    return ids.map(id => this.bullets.find(bullet => bullet.id === id)!);
  }
  /** Whether the template routes bullets by source (Professional Experience, Independent Engineering Projects). */
  routed(): boolean { return this.bulletSections().some(section => section.layout); }
  /** The section a bullet goes in. */
  destination(bullet: BulletRevision): string | null { return destinationOf(this.template, bullet); }
  /** Bullets still allowed under the template's shared budget. */
  remaining(): number { return templateBudget(this.template) - [...this.selection.values()].reduce((sum, ids) => sum + ids.length, 0); }
  select(sectionId: string | undefined, bulletId: string): BulletRevision[] {
    const found = this.bullets.find(entry => entry.bulletId === bulletId);
    // With routed sections the bullet's source decides its section; naming another is refused.
    if (sectionId === undefined) {
      if (!found) throw new AppError("unknown_bullet", `Bullet ${bulletId} is not part of this profile revision`);
      const destination = this.destination(found);
      if (!destination) throw new AppError("wrong_section", `Bullet ${bulletId} has no section in this template`);
      sectionId = destination;
    }
    const section = this.section(sectionId);
    if (section.type !== "bullets") throw new AppError("unknown_section", `Section ${sectionId} does not accept bullets`);
    const bullet = this.bullets.find(entry => entry.bulletId === bulletId);
    if (!bullet) throw new AppError("unknown_bullet", `Bullet ${bulletId} is not part of this profile revision`);
    if (this.target !== null) {
      const verdict = eligibility(bullet, this.target);
      if (!verdict.eligible) throw new AppError("ineligible_bullet", `Bullet ${bulletId} cannot be used in a ${this.target} résumé`);
    }
    const ids = this.selection.get(sectionId) ?? [];
    if (ids.includes(bullet.id)) throw new AppError("duplicate_bullet", `Bullet ${bulletId} is already selected in ${sectionId}`);
    const elsewhere = [...this.selection].find(([other, chosen]) => other !== sectionId && chosen.includes(bullet.id));
    if (elsewhere) throw new AppError("duplicate_bullet", `Bullet ${bulletId} is already selected in ${elsewhere[0]}; a bullet appears once per résumé`);
    if (section.layout && this.destination(bullet) !== sectionId)
      throw new AppError("wrong_section", `Bullet ${bulletId} belongs in ${this.destination(bullet) ?? "no section of this template"}, not ${sectionId}`);
    if (ids.length >= section.limit) throw new AppError("slot_limit", `Section ${sectionId} already has its ${section.limit} bullets`);
    if (this.remaining() <= 0) throw new AppError("slot_limit", `The résumé already has its ${templateBudget(this.template)} bullets`);
    if (this.routed()) {
      // Keep enough slots for every employer to reach its minimum: there is no way to take a bullet back out.
      const chosen = [...[...this.selection.values()].flat(), bullet.id];
      const shortfall = employerShortfall(this.pool(), chosen);
      const needed = shortfall.reduce((sum, entry) => sum + entry.required - entry.chosen, 0);
      if (needed > this.remaining() - 1)
        throw new AppError("employer_minimum", `Selecting ${bulletId} would leave too few slots: ${shortfall.map(entry => `${entry.employer} still needs ${entry.required - entry.chosen}`).join("; ")} (at least ${MIN_EMPLOYER_BULLETS} bullets per employer). Select those first.`);
    }
    this.selection.set(sectionId, [...ids, bullet.id]);
    return this.selectionFor(sectionId);
  }
  order(ids: string[]): string[] {
    const expected = this.template.data.sections.map(section => section.id).sort();
    const provided = [...ids].sort();
    if (expected.length !== provided.length || expected.some((id, index) => id !== provided[index])) {
      throw new AppError("invalid_order", "order_sections must list every template section exactly once");
    }
    this.sectionOrder = [...ids];
    return this.sectionOrder;
  }
  /** A section the model filled is used as chosen; one it never touched is filled by relevance, without filler. */
  private pick(section: BulletSection, used: Set<string>): BulletRevision[] {
    const chosen = this.selection.get(section.id);
    if (chosen) return chosen.map(id => this.bullets.find(bullet => bullet.id === id)!);
    // Routed sections: once anything is chosen the choice is the agent's, and an untouched
    // section stays empty; with nothing chosen, the whole template is planned automatically.
    if (this.routed()) return this.selection.size ? [] : autoPlan(this.bullets, { title: this.jobTitle, descriptionText: this.descriptionText }, this.template, this.target).get(section.id) ?? [];
    const explicit = new Set([...this.selection.values()].flat().map(id => this.bullets.find(bullet => bullet.id === id)!.bulletId));
    return autoPick(this.bullets, { title: this.jobTitle, descriptionText: this.descriptionText }, section.limit, this.target, new Set([...used, ...explicit]));
  }
  build(): { structured: StructuredResume; selectedBullets: SelectedBullet[]; text: string; sections: ResumeSection[] } {
    const { structured, selectedBullets } = buildStructured({
      jobSnapshotId: this.jobSnapshotId, profile: this.profile, template: this.template, bullets: this.bullets,
      title: this.jobTitle, descriptionText: this.descriptionText, target: this.target, pick: (section, used) => this.pick(section, used),
    });
    // Re-apply any explicit section ordering chosen through order_sections.
    const byId = new Map(structured.sections.map(section => [section.id, section]));
    structured.sections = this.sectionOrder.map(id => byId.get(id)!).filter(Boolean);
    return { structured, selectedBullets, text: renderText(structured), sections: structured.sections };
  }
}

/** Employers below the per-employer minimum, for render_preview and finalize_resume; nothing when every one is covered. */
function short(draft: DraftState, built: { selectedBullets: SelectedBullet[] }): { employersShort?: ReturnType<typeof employerShortfall> } {
  if (!draft.routed()) return {};
  const shortfall = employerShortfall(draft.pool(), built.selectedBullets.map(bullet => bullet.revisionId));
  return shortfall.length ? { employersShort: shortfall } : {};
}

export type ScopedTool = {
  id: string; version: string; description: string;
  run(draft: DraftState, args: Record<string, unknown>): unknown;
};
const list = (value: unknown, field: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) throw new AppError("invalid_tool_input", `${field} must be a list of strings`);
  return value as string[];
};

/** Jobs-owned tools. Each validates ids, associations, duplicates, lengths and renderability. */
export const TOOLS: Record<string, ScopedTool> = {
  list_templates: {
    id: "list_templates", version: "2", description: "Show this run's pinned template and target, and its sections. The template was chosen before the run and cannot be changed here.",
    run(draft) {
      return { pinned: { revisionId: draft.template.id, templateId: draft.template.templateId, name: draft.template.data.name, target: draft.target, sections: draft.template.data.sections },
        eligibleBullets: draft.pool().length, withheldBullets: draft.withheld() };
    },
  },
  find_bullets: {
    id: "find_bullets", version: "2", description: "Find the bullets eligible for this run's target, most relevant first, with each one's source, role, dates, evidence, whether its figures are approximate, the section it goes in and whether it is already selected; for a template with a shared budget, also how many bullets remain. Optionally filtered by tags.",
    run(draft, args) {
      const tags = list(args["tags"], "tags").map(tag => tag.toLowerCase());
      const limit = args["limit"] === undefined ? 20 : Number(args["limit"]);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new AppError("invalid_tool_input", "limit must be 1–50");
      const ranked = rankBullets(draft.pool(), { title: draft.jobTitle, descriptionText: draft.descriptionText })
        .filter(entry => tags.length === 0 || entry.tags.some(tag => tags.includes(tag.toLowerCase())))
        .sort((a, b) => b.score - a.score || a.bulletId.localeCompare(b.bulletId));
      const byId = new Map(draft.pool().map(bullet => [bullet.id, bullet]));
      const found = ranked.slice(0, limit).map(entry => {
        const meta = bulletMeta(byId.get(entry.revisionId)!);
        return { ...entry, source: meta.source, approximateFigures: meta.approximateMetrics, evidence: meta.evidence,
          section: draft.destination(byId.get(entry.revisionId)!), selected: draft.bulletSections().some(section => draft.selectionFor(section.id).some(bullet => bullet.id === entry.revisionId)) };
      });
      // Routed templates also say how many bullets are left to place.
      return draft.routed() ? { bullets: found, remaining: draft.remaining() } : found;
    },
  },
  select_bullet: {
    id: "select_bullet", version: "2", description: "Place one existing bullet into the résumé, after those already chosen for its group. Bullets print in the order you select them, so select each group's strongest first. sectionId may be left out: the bullet's source decides its section (employment in Professional Experience, projects in Independent Engineering Projects).",
    run(draft, args) {
      const sectionId = args["sectionId"], bulletId = args["bulletId"];
      if ((sectionId !== undefined && typeof sectionId !== "string") || typeof bulletId !== "string") throw new AppError("invalid_tool_input", "bulletId is required; sectionId, when given, is a section id");
      const bullets = draft.select(sectionId as string | undefined, bulletId);
      const placed = sectionId as string | undefined ?? draft.bulletSections().find(section => draft.selectionFor(section.id).some(bullet => bullet.bulletId === bulletId))!.id;
      return { sectionId: placed, bullets: bullets.map(bullet => ({ bulletId: bullet.bulletId, revisionId: bullet.id, prose: bullet.prose })),
        ...(draft.routed() ? { remaining: draft.remaining() } : {}) };
    },
  },
  order_sections: {
    id: "order_sections", version: "1", description: "Reorder the template's sections.",
    run(draft, args) { return { order: draft.order(list(args["order"], "order")) }; },
  },
  render_preview: {
    id: "render_preview", version: "1", description: "Render the current draft to structured text.",
    run(draft) { const built = draft.build(); return { text: built.text, missing: built.structured.missing, ...short(draft, built), selections: draft.bulletSections().map(section => ({ sectionId: section.id, bullets: draft.selectionFor(section.id).map(bullet => bullet.bulletId) })) }; },
  },
  finalize_resume: {
    id: "finalize_resume", version: "1", description: "Finalize the draft into a structured resume for persistence.",
    run(draft) {
      const built = draft.build();
      if (!built.structured.heading.name) throw new AppError("unrenderable", "Resume has no candidate name");
      if (built.structured.sections.every(section => section.lines.length === 0)) throw new AppError("unrenderable", "Resume has no content");
      const { employersShort } = short(draft, built);
      if (employersShort) throw new AppError("employer_minimum", `Every employer needs at least ${MIN_EMPLOYER_BULLETS} bullets (or all it has, if fewer): ${employersShort.map(entry => `${entry.employer} has ${entry.chosen} of ${entry.required}`).join("; ")}. Select more of their bullets with find_bullets and select_bullet.`);
      return { structured: built.structured, selectedBullets: built.selectedBullets, text: built.text };
    },
  },
};

export function runTool(draft: DraftState, id: string, args: Record<string, unknown> = {}): unknown {
  const tool = TOOLS[id];
  if (!tool) throw new AppError("unknown_tool", `No scoped tool ${id}`);
  return tool.run(draft, args);
}
export function toolIds(): string[] { return Object.keys(TOOLS).sort(); }
