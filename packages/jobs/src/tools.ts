import { AppError } from "./errors.js";
import { Library, type BulletRevision, type ProfileRevision, type TemplateRevision, type TemplateSection } from "./library.js";
import { autoPick, autoPlan, buildStructured, destinationOf, groupCounts, groupShortfall, MAX_GROUP_BULLETS, MIN_GROUP_BULLETS, routedTemplate, rankBullets, renderText, templateBudget, type ResumeSection, type SelectedBullet, type StructuredResume } from "./resume.js";
import { bulletMeta, eligibility, eligibleFor, templateTarget } from "./eligibility.js";
import { checkSkillSelection, eligibleSkills, evidenceBullets, isSkillsSection, MAX_SKILLS, MAX_SKILLS_PER_CATEGORY, rankSkills, skillLines } from "./skills.js";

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
  /** The skills chosen with select_skills, in order; undefined: chosen automatically for the posting. */
  private skillIds: string[] | undefined;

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
  routed(): boolean { return routedTemplate(this.template); }
  /** The section a bullet goes in. */
  destination(bullet: BulletRevision): string | null { return destinationOf(this.template, bullet); }
  /** Bullets still allowed under the template's shared budget. */
  remaining(): number { return templateBudget(this.template) - this.chosenIds().length; }
  chosenIds(): string[] { return [...this.selection.values()].flat(); }
  /** Per employer and project: chosen, required (the minimum) and eligible, with the shared maximum. */
  groups(): { name: string; kind: string; chosen: number; min: number; max: number; eligible: number }[] {
    return groupCounts(this.pool(), this.chosenIds()).map(entry => ({ name: entry.name, kind: entry.kind, chosen: entry.chosen, min: entry.required, max: MAX_GROUP_BULLETS, eligible: entry.eligible }));
  }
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
    if (this.routed()) {
      // Per item: an employer or project takes at most MAX_GROUP_BULLETS.
      const group = groupCounts(this.pool(), this.chosenIds()).find(entry => entry.group === bulletMeta(bullet).source?.id);
      if (group && group.chosen >= MAX_GROUP_BULLETS) throw new AppError("slot_limit", `${group.name} already has its ${MAX_GROUP_BULLETS} bullets`);
    } else {
      if (ids.length >= section.limit) throw new AppError("slot_limit", `Section ${sectionId} already has its ${section.limit} bullets`);
      if (this.remaining() <= 0) throw new AppError("slot_limit", `The résumé already has its ${templateBudget(this.template)} bullets`);
    }
    this.selection.set(sectionId, [...ids, bullet.id]);
    return this.selectionFor(sectionId);
  }
  /** Skills this draft may print: your approved, ready skills cleared for the target, most relevant to the posting first. */
  skillPool() {
    return rankSkills(eligibleSkills(this.profile.data, this.target), { title: this.jobTitle, descriptionText: this.descriptionText },
      { bullets: evidenceBullets(this.bullets, this.target), projects: this.profile.data.projects });
  }
  /** Whether the template prints skills from the library (it has a skills section and the target has eligible skills). */
  choosesSkills(): boolean { return eligibleSkills(this.profile.data, this.target).length > 0 && this.template.data.sections.some(isSkillsSection); }
  chosenSkills(): string[] | undefined { return this.skillIds ? [...this.skillIds] : undefined; }
  selectSkills(ids: string[]): string[] {
    if (!this.choosesSkills()) throw new AppError("no_skills_section", "This résumé prints no skills from your library (no skills section, or no eligible skill for its target)");
    if (!ids.length) throw new AppError("invalid_tool_input", "Choose at least one skill");
    checkSkillSelection(ids, this.profile.data, this.target);
    this.skillIds = [...ids];
    return this.chosenSkills()!;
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
      ...(this.skillIds ? { skills: this.skillIds } : {}),
    });
    // Re-apply any explicit section ordering chosen through order_sections.
    const byId = new Map(structured.sections.map(section => [section.id, section]));
    structured.sections = this.sectionOrder.map(id => byId.get(id)!).filter(Boolean);
    return { structured, selectedBullets, text: renderText(structured), sections: structured.sections };
  }
}

/** Employers and projects below the minimum, for render_preview and finalize_resume; nothing when every one is covered. */
function short(draft: DraftState, built: { selectedBullets: SelectedBullet[] }): { short?: { name: string; chosen: number; required: number }[] } {
  if (!draft.routed()) return {};
  const shortfall = groupShortfall(draft.pool(), built.selectedBullets.map(bullet => bullet.revisionId));
  return shortfall.length ? { short: shortfall.map(entry => ({ name: entry.name, chosen: entry.chosen, required: entry.required })) } : {};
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
      return draft.routed() ? { bullets: found, groups: draft.groups() } : found;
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
        ...(draft.routed() ? { groups: draft.groups() } : {}) };
    },
  },
  find_skills: {
    id: "find_skills", version: "1", description: "List the skills you may print for this run's target (approved by the operator, ready, cleared for the target), most relevant first: whether the posting names it (and how), which eligible bullets or projects show it, and its category. A skill not listed here cannot be printed, however the posting words it.",
    run(draft) {
      if (!draft.choosesSkills()) return { skills: [], note: "This résumé prints no skills from the library; its skills line (if any) is a fixed fact." };
      const chosen = draft.chosenSkills();
      return { skills: draft.skillPool().map(skill => ({ ...skill, selected: chosen ? chosen.includes(skill.skillId) : null })),
        limits: { perCategory: MAX_SKILLS_PER_CATEGORY, total: MAX_SKILLS }, chosen: chosen ?? "automatic (until select_skills is called)" };
    },
  },
  select_skills: {
    id: "select_skills", version: "1", description: "Choose the skills to print, in order, by skillId (from find_skills); this replaces any earlier choice. They print as one line per category in the usual category order, each line in the order you give. Only eligible skills are accepted.",
    run(draft, args) {
      const ids = list(args["skillIds"], "skillIds");
      const chosen = draft.selectSkills(ids);
      const byId = new Map((draft.profile.data.skills ?? []).map(skill => [skill.skillId, skill]));
      return { skillIds: chosen, lines: skillLines(chosen.map(id => byId.get(id)!)) };
    },
  },
  order_sections: {
    id: "order_sections", version: "1", description: "Reorder the template's sections.",
    run(draft, args) { return { order: draft.order(list(args["order"], "order")) }; },
  },
  render_preview: {
    id: "render_preview", version: "1", description: "Render the current draft to structured text.",
    run(draft) { const built = draft.build(); return { text: built.text, missing: built.structured.missing, ...short(draft, built), skills: built.structured.skillSelection?.skillIds ?? null, selections: draft.bulletSections().map(section => ({ sectionId: section.id, bullets: draft.selectionFor(section.id).map(bullet => bullet.bulletId) })) }; },
  },
  finalize_resume: {
    id: "finalize_resume", version: "1", description: "Finalize the draft into a structured resume for persistence.",
    run(draft) {
      const built = draft.build();
      if (!built.structured.heading.name) throw new AppError("unrenderable", "Resume has no candidate name");
      if (built.structured.sections.every(section => section.lines.length === 0)) throw new AppError("unrenderable", "Resume has no content");
      const { short: below } = short(draft, built);
      if (below) throw new AppError("group_minimum", `Every employer and project with eligible bullets needs at least ${MIN_GROUP_BULLETS} (or all it has, if fewer): ${below.map(entry => `${entry.name} has ${entry.chosen} of ${entry.required}`).join("; ")}. Select more of their bullets with find_bullets and select_bullet.`);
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
