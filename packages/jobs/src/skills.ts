import { AppError } from "./errors.js";
import { containsTerm } from "./terms.js";
import { eligibility } from "./eligibility.js";
import { SKILL_CATEGORIES, slugOf, type BulletRevision, type ProfileData, type SkillEntry, type TemplateSection } from "./library.js";

/**
 * A résumé's skills, chosen per posting from the skills you approved. Only an eligible skill
 * (approved, ready, cleared for the target) can be printed; posting terms, bullet tags and
 * project technologies only rank skills you already have, they never add one.
 *
 * The choice is printed as one compact line per category ("Languages: Python, Java, SQL"),
 * categories in the usual order, empty ones left out.
 */
export type SkillEligibility = { eligible: true } | { eligible: false; reason: string };
export type SkillLine = { category: string; names: string[] };
/** What a résumé records about its skills: which ones, in order, from which profile revision. */
export type SkillSelection = { profileRevisionId: string; skillIds: string[] };
export type RankedSkill = { skillId: string; name: string; category: string; matched: string[]; evidence: string[]; score: number };

/** At most this many skills in one category's line, and in all. */
export const MAX_SKILLS_PER_CATEGORY = 8;
export const MAX_SKILLS = 30;
/** Automatic choice: per category, up to this many; skills with no posting match or evidence only to reach the minimum. */
const AUTO_PER_CATEGORY = 6, AUTO_MIN_PER_CATEGORY = 3;

export function skillEligibility(skill: SkillEntry, target: string): SkillEligibility {
  if (skill.status !== "approved") return { eligible: false, reason: "a suggestion: approve it first" };
  if (skill.interviewReadiness === null) return { eligible: false, reason: "not classified: no interviewReadiness" };
  if (skill.interviewReadiness !== "ready") return { eligible: false, reason: `readiness is ${skill.interviewReadiness}` };
  if (!skill.targets.length) return { eligible: false, reason: "not classified: no targets" };
  if (!skill.targets.includes(target)) return { eligible: false, reason: `not cleared for ${target} résumés` };
  return { eligible: true };
}
export const eligibleSkills = (profile: Pick<ProfileData, "skills">, target: string | null): SkillEntry[] =>
  target === null ? [] : (profile.skills ?? []).filter(skill => skillEligibility(skill, target).eligible);

/**
 * Whether a template section prints skills: a `tags` section, or a facts section that only
 * names skill facts (`skills`, `skill`, `skills_<target>`). Such a section prints the chosen
 * skills when the target has eligible ones, else its facts as before.
 */
export function isSkillsSection(section: TemplateSection): boolean {
  if (section.type === "tags") return true;
  return section.type === "facts" && section.factKeys.length > 0 && section.factKeys.every(key => /^skills?(_[a-z0-9-]+)?$/i.test(key));
}

const categoryRank = (category: string): number => {
  const index = (SKILL_CATEGORIES as readonly string[]).findIndex(entry => entry.toLowerCase() === category.toLowerCase());
  return index < 0 ? SKILL_CATEGORIES.length : index;
};

/**
 * Eligible skills ranked for a posting: named in the posting (by name or alias) first, then
 * those your eligible bullets or projects show; ties keep your library's order.
 */
export function rankSkills(skills: SkillEntry[], job: { title: string; descriptionText: string }, evidence: { bullets: BulletRevision[]; projects: ProfileData["projects"] }): RankedSkill[] {
  const posting = `${job.title}\n${job.descriptionText}`.toLowerCase();
  const sources = [
    ...evidence.bullets.map(bullet => ({ label: bullet.bulletId, text: `${bullet.prose}\n${bullet.tags.join(", ")}`.toLowerCase() })),
    ...(evidence.projects ?? []).map(project => ({ label: `project ${project.name}`, text: `${project.summary ?? ""}\n${project.technologies.join(", ")}`.toLowerCase() })),
  ];
  return skills.map((skill, index) => {
    const terms = [skill.name, ...skill.aliases];
    const matched = terms.filter(term => containsTerm(posting, term));
    const shown = sources.filter(source => terms.some(term => containsTerm(source.text, term))).map(source => source.label);
    return { skill, index, ranked: { skillId: skill.skillId, name: skill.name, category: skill.category, matched, evidence: shown.slice(0, 5), score: (matched.length ? 3 : 0) + (shown.length ? 1 : 0) } };
  }).sort((a, b) => b.ranked.score - a.ranked.score || a.index - b.index).map(entry => entry.ranked);
}

/** The automatic choice: per category, matched skills first, then those with evidence, a few unmatched only to fill a short line. */
export function autoSkills(ranked: RankedSkill[]): string[] {
  const chosen: string[] = [];
  const byCategory = new Map<string, RankedSkill[]>();
  for (const skill of ranked) byCategory.set(skill.category.toLowerCase(), [...(byCategory.get(skill.category.toLowerCase()) ?? []), skill]);
  for (const list of byCategory.values()) {
    const strong = list.filter(skill => skill.score > 0).slice(0, AUTO_PER_CATEGORY);
    const filler = list.filter(skill => skill.score === 0).slice(0, Math.max(0, AUTO_MIN_PER_CATEGORY - strong.length));
    chosen.push(...strong.map(skill => skill.skillId), ...filler.map(skill => skill.skillId));
  }
  return chosen.slice(0, MAX_SKILLS);
}

/** Refuses an unknown, ineligible or repeated skill, or more than the line limits. */
export function checkSkillSelection(skillIds: string[], profile: Pick<ProfileData, "skills">, target: string | null): SkillEntry[] {
  if (target === null) throw new AppError("ineligible_skill", "A résumé without a target cannot choose skills");
  if (skillIds.length > MAX_SKILLS) throw new AppError("slot_limit", `At most ${MAX_SKILLS} skills`);
  const seen = new Set<string>(), counts = new Map<string, number>();
  return skillIds.map(id => {
    const skill = (profile.skills ?? []).find(entry => entry.skillId === id);
    if (!skill) throw new AppError("unknown_skill", `Skill ${id} is not in your library`);
    const verdict = skillEligibility(skill, target);
    if (!verdict.eligible) throw new AppError("ineligible_skill", `Skill ${skill.name} cannot be used in a ${target} résumé: ${verdict.reason}`);
    if (seen.has(id)) throw new AppError("duplicate_skill", `Skill ${skill.name} is chosen twice`);
    seen.add(id);
    const key = skill.category.toLowerCase(), count = (counts.get(key) ?? 0) + 1;
    if (count > MAX_SKILLS_PER_CATEGORY) throw new AppError("slot_limit", `At most ${MAX_SKILLS_PER_CATEGORY} skills in ${skill.category}`);
    counts.set(key, count);
    return skill;
  });
}

/** The chosen skills as lines: categories in the usual order (others after, as first chosen), skills in the order chosen, names deduplicated. */
export function skillLines(selected: SkillEntry[]): SkillLine[] {
  const lines = new Map<string, SkillLine & { first: number }>();
  selected.forEach((skill, index) => {
    const key = skill.category.toLowerCase();
    const line = lines.get(key) ?? { category: skill.category, names: [], first: index };
    if (!line.names.some(name => slugOf(name) === slugOf(skill.name))) line.names.push(skill.name);
    lines.set(key, line);
  });
  return [...lines.values()].filter(line => line.names.length)
    .sort((a, b) => categoryRank(a.category) - categoryRank(b.category) || a.first - b.first)
    .map(({ category, names }) => ({ category, names }));
}
export const skillLineText = (line: SkillLine): string => `${line.category}: ${line.names.join(", ")}`;

/** Skills a stored résumé used that you have since withdrawn or made ineligible for its target. */
export function withdrawnSkills(current: Pick<ProfileData, "skills"> | null, target: string | null, selection: SkillSelection | undefined): string[] {
  if (!selection || !target) return [];
  return selection.skillIds.filter(id => {
    const now = current?.skills?.find(skill => skill.skillId === id);
    return !now || !skillEligibility(now, target).eligible;
  }).map(id => `skill ${id}`);
}

/** Bullets that count as evidence for a skill: the eligible ones for the target. */
export const evidenceBullets = (bullets: BulletRevision[], target: string | null): BulletRevision[] =>
  target === null ? bullets : bullets.filter(bullet => eligibility(bullet, target).eligible);
