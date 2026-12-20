import type { FastifyInstance } from "fastify";
import { AppError } from "./errors.js";
import type { Services } from "./services.js";
import { lineDiff } from "./stages.js";
import { bulletMeta, eligibility, READINESS, templateTarget } from "./eligibility.js";
import { reviewSkill, SKILL_CATEGORIES } from "./library.js";
import { skillEligibility } from "./skills.js";
import { containsTerm } from "./terms.js";
import { buildStructured, renderText, type StructuredResume } from "./resume.js";
import type { AgentEdit } from "./agent-result.js";

/**
 * Career-library and resume-render surface. Facts, bullets and templates are versioned
 * revisions of operator material; rendering produces a structured source plus a text
 * artifact. PDF output is deliberately deferred (a later stage may add it).
 */
export function libraryRoutes(app: FastifyInstance, { library, libraryFile, renderer, reviews, db, store, resumeFiles }: Services): void {
  app.get("/api/library", async () => {
    const profiles = library.profiles(), templates = library.templates();
    const latest = profiles.length ? profiles[profiles.length - 1]! : null;
    const summary = library.summary();
    const targets = [...new Set(summary.targets.flatMap(entry => entry.target ? [entry.target] : []))];
    // Each bullet with its source and, per target, whether it may be used and why not.
    const bullets = (latest ? library.bullets(latest.id) : []).map(bullet => ({ ...bullet, source: bulletMeta(bullet).source,
      eligibility: Object.fromEntries(targets.map(target => { const verdict = eligibility(bullet, target); return [target, verdict.eligible ? null : verdict.reason]; })) }));
    // Each skill with, per target, whether it may be printed and why not.
    const skills = (latest?.data.skills ?? []).map(skill => ({ ...skill,
      eligibility: Object.fromEntries(targets.map(target => { const verdict = skillEligibility(skill, target); return [target, verdict.eligible ? null : verdict.reason]; })) }));
    // Hints: bullet tags and project technologies no skill names yet. Only suggestions for you to review; never printed as they are.
    const named = (term: string) => (latest?.data.skills ?? []).some(skill => [skill.name, ...skill.aliases].some(name => name.toLowerCase() === term.toLowerCase() || containsTerm(name.toLowerCase(), term.toLowerCase())));
    const hintCounts = new Map<string, { term: string; from: Set<string> }>();
    for (const bullet of bullets) for (const tag of bullet.tags) {
      const key = tag.toLowerCase(); if (named(tag)) continue;
      const entry = hintCounts.get(key) ?? { term: tag, from: new Set<string>() }; entry.from.add(bullet.bulletId); hintCounts.set(key, entry);
    }
    for (const project of latest?.data.projects ?? []) for (const tech of project.technologies) {
      const key = tech.toLowerCase(); if (named(tech)) continue;
      const entry = hintCounts.get(key) ?? { term: tech, from: new Set<string>() }; entry.from.add(`project ${project.name}`); hintCounts.set(key, entry);
    }
    const skillHints = [...hintCounts.values()].map(entry => ({ term: entry.term, from: [...entry.from].slice(0, 5), count: entry.from.size }))
      .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term)).slice(0, 40);
    return { profiles, templates: templates.map(template => ({ ...template, target: templateTarget(template) })), bullets, skills, skillHints, skillCategories: SKILL_CATEGORIES,
      summary, readiness: READINESS, pdfRendering: false, file: libraryFile.status() };
  });
  /** Re-reads the career library file now (it is also watched). */
  app.post("/api/library/file/sync", async () => libraryFile.sync({ force: true }));
  // Every edit made here is written back to the file, so the file stays the place to edit.
  const thenWrite = <T>(result: T): T => { libraryFile.write(); return result; };
  /** Your eligibility decision for one bullet, recorded as a new revision of it. */
  app.post<{ Body: { profileRevisionId: string; bulletId: string; interviewReadiness?: string; targets?: string[] } }>("/api/library/bullets/eligibility", {
    schema: { body: { type: "object", additionalProperties: false, required: ["profileRevisionId", "bulletId"], minProperties: 3, properties: {
      profileRevisionId: { type: "string", minLength: 1 }, bulletId: { type: "string", minLength: 1 }, interviewReadiness: { type: "string" },
      targets: { type: "array", minItems: 1, items: { type: "string", pattern: "^[a-z0-9-]+$" } } } } },
  }, async req => thenWrite(library.setEligibility(req.body)));
  /** Your review of one skill (approve, readiness, targets, category), or a new suggestion; each a new profile revision. */
  app.post<{ Body: { profileId: string; skillId?: string; status?: "approved" | "suggested"; interviewReadiness?: string; targets?: string[]; category?: string;
    suggest?: { name: string; category: string; evidence?: string } } }>("/api/library/skills/review", {
    schema: { body: { type: "object", additionalProperties: false, required: ["profileId"], minProperties: 2, properties: {
      profileId: { type: "string", minLength: 1 }, skillId: { type: "string", minLength: 1 }, status: { enum: ["approved", "suggested"] },
      interviewReadiness: { type: "string" }, targets: { type: "array", items: { type: "string", pattern: "^[a-z0-9-]+$" } }, category: { type: "string", minLength: 1, maxLength: 40 },
      suggest: { type: "object", additionalProperties: false, required: ["name", "category"], properties: { name: { type: "string", minLength: 1, maxLength: 80 },
        category: { type: "string", minLength: 1, maxLength: 40 }, evidence: { type: "string", maxLength: 500 } } } } } },
  }, async req => {
    const { profileId, suggest, skillId, ...change } = req.body;
    if (suggest) return thenWrite(reviewSkill(library, profileId, { suggest }));
    if (!skillId) throw new AppError("invalid_skill", "Name the skill to review, or suggest a new one");
    return thenWrite(reviewSkill(library, profileId, { skillId, ...change }));
  });
  app.put<{ Body: { profileId: string; data: unknown; evidence?: unknown; carryBullets?: boolean } }>("/api/library/profile", {
    schema: { body: { type: "object", additionalProperties: false, required: ["profileId", "data"],
      properties: { profileId: { type: "string", minLength: 1, maxLength: 100 }, data: { type: "object" }, evidence: {}, carryBullets: { type: "boolean" } } } },
  }, async req => thenWrite(library.addProfile(req.body)));
  app.put<{ Body: { profileRevisionId: string; bullets: unknown } }>("/api/library/bullets", {
    schema: { body: { type: "object", additionalProperties: false, required: ["profileRevisionId", "bullets"],
      properties: { profileRevisionId: { type: "string", minLength: 1 }, bullets: { type: "array", minItems: 1 } } } },
  }, async req => thenWrite(library.addBullets(req.body)));
  app.put<{ Body: { templateId: string; data: unknown } }>("/api/library/template", {
    schema: { body: { type: "object", additionalProperties: false, required: ["templateId", "data"],
      properties: { templateId: { type: "string", minLength: 1, maxLength: 100 }, data: { type: "object" } } } },
  }, async req => thenWrite(library.addTemplate(req.body)));
  app.get("/api/library/export", async () => library.exportAll());
  app.post<{ Body: { payload: unknown } }>("/api/library/import", {
    schema: { body: { type: "object", additionalProperties: false, required: ["payload"], properties: { payload: { type: "object" } } } },
  }, async req => thenWrite(library.importAll(req.body.payload)));

  app.post<{ Body: { jobSnapshotId: string; profileRevisionId?: string; templateRevisionId?: string } }>("/api/resumes/render", {
    schema: { body: { type: "object", additionalProperties: false, required: ["jobSnapshotId"],
      properties: { jobSnapshotId: { type: "string", minLength: 1 }, profileRevisionId: { type: "string", minLength: 1 }, templateRevisionId: { type: "string", minLength: 1 } } } },
  }, async req => {
    const profileRevisionId = req.body.profileRevisionId ?? library.latestProfile()?.id;
    const templateRevisionId = req.body.templateRevisionId ?? library.templates()[0]?.id;
    if (!profileRevisionId) throw new AppError("profile_missing", "Import a profile before rendering", 409);
    if (!templateRevisionId) throw new AppError("template_missing", "Import a template before rendering", 409);
    return renderer.render({ jobSnapshotId: req.body.jobSnapshotId, profileRevisionId, templateRevisionId });
  });
  /**
   * Puts rewritten bullets back to their approved prose. The result is a new résumé version
   * (the rewritten one is kept); if the rewritten one was waiting for your review, the new one
   * takes its place there.
   */
  app.post<{ Params: { id: string }; Body: { bulletIds: string[] } }>("/api/resumes/:id/revert", {
    schema: { body: { type: "object", additionalProperties: false, required: ["bulletIds"], properties: { bulletIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } } } },
  }, async req => {
    const row = db.prepare("SELECT * FROM resume_versions WHERE id=?").get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) throw new AppError("resume_missing", "Resume version not found", 404);
    if (row["phase"] !== "edit" || !row["parent_resume_id"]) throw new AppError("not_rewritten", "Only an edited résumé has rewrites to revert", 409);
    const current = renderer.get(req.params.id)!, parent = renderer.get(String(row["parent_resume_id"]))!;
    const edits = ((JSON.parse(String(row["edits_json"])) as { edits?: AgentEdit[] }).edits ?? []);
    const unknown = req.body.bulletIds.filter(id => !edits.some(edit => edit.bulletId === id));
    if (unknown.length) throw new AppError("not_rewritten", `Not rewritten in this résumé: ${unknown.join(", ")}`, 409);
    const kept = edits.filter(edit => !req.body.bulletIds.includes(edit.bulletId));
    const structured = current.structured as StructuredResume;
    const profile = library.profile(structured.profileRevisionId)!, template = library.template(structured.templateRevisionId)!;
    const job = db.prepare("SELECT s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?").get(structured.jobSnapshotId) as Record<string, unknown>;
    const placement = new Map(structured.sections.filter(section => section.items).map(section => [section.id, section.items!.map(item => library.bullet(item.revisionId)!)]));
    const overrides = new Map(kept.flatMap(edit => {
      const item = structured.sections.flatMap(section => section.items ?? []).find(entry => entry.bulletId === edit.bulletId);
      return item ? [[item.revisionId, edit.after] as const] : [];
    }));
    const built = buildStructured({ jobSnapshotId: structured.jobSnapshotId, profile, template, bullets: library.bullets(profile.id), target: structured.target ?? null,
      title: String(job["title"]), descriptionText: String(job["description_text"]), pick: section => placement.get(section.id) ?? [], overrides });
    built.structured.sections = structured.sections.map(section => built.structured.sections.find(entry => entry.id === section.id)!);
    const text = renderText(built.structured);
    const persisted = renderer.persist({ jobSnapshotId: structured.jobSnapshotId, profileId: profile.id, templateId: template.id, structured: built.structured,
      selectedBullets: built.selectedBullets, text, phase: "edit", stageRunId: row["stage_run_id"] ? String(row["stage_run_id"]) : null, parentResumeId: parent.resumeVersionId,
      edits: { edits: kept, diff: lineDiff(parent.text, text), revertedFrom: req.params.id, reverted: req.body.bulletIds } });
    const open = reviews.openItem("resume", req.params.id);
    let review: { id: string; version: number } | null = null;
    if (open) {
      const item = reviews.get(open.id)!;
      const context = JSON.parse(String(item["context_json"])) as Record<string, unknown>;
      reviews.resolve(open.id, `Replaced: rewrites of ${req.body.bulletIds.join(", ")} reverted`);
      const reviewId = reviews.open({ applicationId: item["application_id"] ? String(item["application_id"]) : null, stageRunId: item["stage_run_id"] ? String(item["stage_run_id"]) : null,
        subjectType: "resume", subjectId: persisted.resumeVersionId, subjectVersion: persisted.textHash, title: String(item["title"]),
        detail: `${kept.length} rewrite(s) kept, ${req.body.bulletIds.length} back to the original wording. Approving uses this résumé for the application.`,
        context: { ...context, text, edits: kept }, settingsRevision: store.current().revision });
      review = { id: reviewId, version: Number(reviews.get(reviewId)!["version"]) };
    }
    return { resumeVersionId: persisted.resumeVersionId, text, edits: kept, review };
  });

  app.get<{ Params: { id: string } }>("/api/resumes/:id", async req => {
    const rendered = renderer.get(req.params.id);
    if (!rendered) throw new AppError("resume_missing", "Resume version not found", 404);
    return rendered;
  });

  // The PDF a site receives for this résumé (made on first request, then the stored one).
  app.get<{ Params: { id: string } }>("/api/resumes/:id/pdf", async (req, reply) => {
    const file = await resumeFiles.forResume(req.params.id);
    return reply.type(file.mimeType).header("Content-Disposition", `inline; filename="${file.filename.replace(/"/g, "")}"`)
      .header("Cache-Control", "private, no-store").send(file.bytes);
  });
}
