import { AppError } from "./errors.js";
import { containsTerm } from "./terms.js";
import type { Library, ProfileRevision, TemplateRevision } from "./library.js";
import { eligibleFor, templateTarget } from "./eligibility.js";
import { rankBullets } from "./resume.js";

/**
 * Which kind of résumé fits a posting. This is a recommendation for the operator, never a
 * silent default: it says how much of each target's eligible material the posting touches
 * and which of that target's confirmed skills it names, and says so when the call is close.
 * Employer prestige and seniority play no part.
 */
export type TargetOption = {
  target: string; templateRevisionId: string; templateId: string; name: string;
  eligible: number; matching: number; skills: string[]; score: number;
};
export type TargetAdvice = { options: TargetOption[]; recommended: string | null; ambiguous: boolean; reason: string };

export function targetTemplates(library: Library): { target: string; template: TemplateRevision }[] {
  return library.templates().flatMap(template => { const target = templateTarget(template); return target ? [{ target, template }] : []; });
}

export function adviseTarget(library: Library, profile: ProfileRevision, job: { title: string; descriptionText: string }): TargetAdvice {
  const bullets = library.bullets(profile.id);
  const jobText = `${job.title}\n${job.descriptionText}`.toLowerCase();
  const templates = targetTemplates(library);
  const skillsOf = (target: string): string[] => profile.data.facts.filter(fact => fact.verified === true && fact.key === `skills_${target}`)
    .flatMap(fact => fact.value.split(/[,;]/)).map(term => term.trim()).filter(Boolean);
  // A skill only one target lists says more about the posting than one they all share.
  const shared = new Map<string, number>();
  for (const { target } of templates) for (const term of new Set(skillsOf(target).map(term => term.toLowerCase()))) shared.set(term, (shared.get(term) ?? 0) + 1);
  const options = templates.map(({ target, template }): TargetOption => {
    const pool = eligibleFor(bullets, target);
    const matching = rankBullets(pool, job).filter(entry => entry.score > 0).length;
    const skills = skillsOf(target).filter(term => containsTerm(jobText, term));
    const weight = skills.reduce((sum, term) => sum + 1 / (shared.get(term.toLowerCase()) ?? 1), 0);
    return { target, templateRevisionId: template.id, templateId: template.templateId, name: template.data.name, eligible: pool.length, matching, skills,
      score: Math.round(((pool.length ? matching / pool.length : 0) + 0.25 * weight) * 1000) / 1000 };
  }).sort((a, b) => b.score - a.score || a.target.localeCompare(b.target));
  // A title that says Pega means a Pega résumé, whatever else it names (Pega + AI included).
  const pega = options.find(option => option.target === "pega");
  if (pega && containsTerm(job.title.toLowerCase(), "pega"))
    return { options, recommended: "pega", ambiguous: false, reason: `The title names Pega; ${pega.matching} of your ${pega.eligible} usable pega bullets fit this posting` };
  const [best, next] = options;
  if (!best || best.matching === 0) return { options, recommended: null, ambiguous: true, reason: "The posting matches none of the eligible material; choose a target yourself" };
  const ambiguous = Boolean(next && best.score - next.score < 0.1);
  const why = `${best.matching} of your ${best.eligible} usable ${best.target} bullets fit this posting${best.skills.length ? `, which mentions ${best.skills.slice(0, 5).join(", ")}` : ""}`;
  return { options, recommended: best.target, ambiguous, reason: ambiguous ? `Close call between ${best.target} and ${next!.target}: ${why}` : why };
}

/** The template a chosen target or template revision stands for. */
export function resolveTarget(library: Library, choice: { target?: string; templateRevisionId?: string }): { target: string; template: TemplateRevision } {
  if (choice.templateRevisionId) {
    const template = library.template(choice.templateRevisionId);
    if (!template) throw new AppError("template_missing", "Template revision not found", 404);
    const target = templateTarget(template);
    if (!target) throw new AppError("target_missing", `Template ${template.templateId} declares no target; add one before tailoring with it`, 409);
    if (choice.target && choice.target !== target) throw new AppError("target_mismatch", `Template ${template.templateId} is for ${target} résumés`, 409);
    return { target, template };
  }
  const matches = targetTemplates(library).filter(entry => entry.target === choice.target);
  if (!matches.length) throw new AppError("target_missing", `No current template is for ${choice.target} résumés`, 409);
  if (matches.length > 1) throw new AppError("target_ambiguous", `Several templates are for ${choice.target} résumés; name one by templateRevisionId`, 409);
  return matches[0]!;
}
