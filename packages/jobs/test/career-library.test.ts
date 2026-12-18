import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { ResumeRenderer, withdrawnFromResume } from "../src/resume.js";
import { DraftState, runTool } from "../src/tools.js";
import { validateAgentResult } from "../src/agent-result.js";
import { checkRewrite } from "../src/claims.js";
import { adviseTarget } from "../src/targets.js";
import { Applications } from "../src/applications.js";
import { createServices } from "../src/services.js";
import { buildServer } from "../src/server.js";
import { AppError } from "../src/errors.js";
import type { HttpClient } from "../src/net.js";

/**
 * A synthetic library shaped like a real one: two employers (one a contract that became
 * employment), two independent projects (one in development), a held-back bullet and an
 * unclassified legacy bullet; facts with an unverified entry and a suggestion; and three
 * templates whose targets come from their summary and skills keys.
 */
const NOW = 1_800_000_000_000;
const offline: HttpClient = { async get() { throw new Error("no network in this test"); } };
const job = (employer: string, extra: Record<string, unknown> = {}) => ({ kind: "employment", employer, project: null, interviewReadiness: "ready", ...extra });
const project = (name: string, extra: Record<string, unknown> = {}) => ({ kind: "project", employer: null, project: name, role: "Independent project", startDate: null, endDate: null, interviewReadiness: "ready", ...extra });
const INITECH = { role: "Software Engineer", startDate: "2021-09", endDate: "2024-04", targets: ["pega", "software"] };
const GLOBEX = { role: "Application Developer (contract, then employee)", startDate: "2018-05", endDate: "2021-09", targets: ["pega", "software", "ai"] };
const bullet = (bulletId: string, prose: string, tags: string[], filters: Record<string, unknown> | undefined, approximate = false) =>
  ({ id: `src-${bulletId}`, bulletId, revision: 1, profileRevisionId: "src-profile", prose, tags, ...(filters ? { filters } : {}),
    evidence: { source: "interview", details: `context for ${bulletId}`, approximateMetrics: approximate }, createdAt: "2026-12-09T00:00:00Z" });
const facts = (target: string, summary: string, skills: string) => [
  { key: `summary_${target}`, value: summary, verified: true }, { key: `skills_${target}`, value: skills, verified: true }];
const template = (templateId: string, target: string, limit: number) => ({ id: `src-${templateId}`, templateId, revision: 1, data: { name: templateId, sections: [
  { id: "summary", title: "Professional Summary", type: "facts", factKeys: [`summary_${target}`] },
  { id: "skills", title: "Technical Skills", type: "facts", factKeys: [`skills_${target}`] },
  { id: "employment", title: "Employment History", type: "facts", factKeys: ["employment"] },
  { id: "achievements", title: "Selected Experience", type: "bullets", limit, order: "most-relevant" },
  { id: "education", title: "Education", type: "facts", factKeys: ["education"] },
] } });

export const LIBRARY = {
  schemaVersion: 1,
  profiles: [{ id: "src-profile", profileId: "primary", revision: 1, createdAt: "2026-12-09T00:00:00Z", evidence: { source: "interview" }, data: {
    contact: { name: "Sam Example", email: "sam@example.com", phone: null, location: "Springfield", links: [] }, summary: null,
    facts: [
      { key: "employment", value: "Initech — Software Engineer | Sep 2021–Apr 2024", verified: true },
      { key: "employment", value: "Globex — Application Developer | Feb 2021–Sep 2021", verified: true },
      { key: "employment", value: "Staffco — Associate Engineer | 2018–2021; contracted to Globex May 2018–Jan 2021", verified: true },
      { key: "education", value: "State University — B.S., Computer Science", verified: true },
      { key: "education", value: "Unconfirmed Master's degree", verified: false },
      { key: "project_summary:Orbit", value: "A real-time agent platform with local inference.", verified: true },
      { key: "project_summary:Relay", value: "Unconfirmed project description.", verified: false },
      ...facts("pega", "Pega developer with enterprise workflow experience.", "Pega, Java, SQL, business process automation"),
      ...facts("software", "Software engineer across enterprise and independent work.", "Python, Java, SQL, system design"),
      ...facts("ai", "Engineer building real-time LLM applications.", "Python, local LLM inference, prompt engineering, agent orchestration"),
    ],
    suggestions: [{ key: "skills_ai", value: "Kubernetes", verified: false }] } }],
  bullets: [
    bullet("ini-sanctions", "Initech — Built Pega workflows for sanctions screening and OFAC block processing.", ["pega", "sanctions", "ofac", "workflow"], job("Initech", INITECH)),
    bullet("ini-xml", "Initech — Designed scheduled XML reporting in Java, splitting large reports within upload limits.", ["java", "xml", "pega", "reporting"], job("Initech", INITECH)),
    bullet("ini-support", "Initech — Investigated production incidents using SQL and Splunk.", ["sql", "splunk", "production support"], job("Initech", INITECH)),
    bullet("glx-ownership", "Globex — Independently developed a medical coding application over approximately 6–8 months.", ["pega", "healthcare", "ownership"], job("Globex", GLOBEX), true),
    bullet("orbit-cache", "Orbit — Reduced typical time to first token from 10–20 seconds to 2–4 seconds with prefix-cache warming.", ["llm", "inference", "prefix caching", "latency"], project("Orbit", { targets: ["software", "ai"] }), true),
    bullet("orbit-memory", "Orbit — Designed a semantic memory system combining vector retrieval and consolidation.", ["llm", "semantic memory", "vector retrieval", "python"], project("Orbit", { targets: ["software", "ai"] })),
    bullet("relay-workflow", "Relay — Designing a multi-stage AI-assisted workflow with human review checkpoints.", ["workflow", "llm", "bpm", "python"], project("Relay", { role: "Independent project (in development)", targets: ["pega", "software", "ai"] })),
    bullet("glx-edi", "Globex — Contributed to X12 278 transaction processing.", ["edi", "pega", "java"], job("Globex", { ...GLOBEX, interviewReadiness: "needs-refresh" })),
    bullet("legacy-kafka", "Ran Kafka and Python pipelines.", ["kafka", "python", "llm"], undefined),
  ],
  templates: [template("01-pega", "pega", 4), template("02-software", "software", 5), template("03-ai", "ai", 5)],
};

const PEGA_POSTING = { title: "Pega Developer", text: "Pega 8 developer for sanctions and OFAC workflows. Java, SQL and XML reporting. Experience with LLM tools a plus." };
const AI_POSTING = { title: "AI Engineer", text: "Build LLM inference services in Python: latency, prefix caching, semantic memory and vector retrieval. Kubernetes required." };

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-career-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => { if (!closed) { closed = true; close(); } };
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const library = new Library(store.db, () => NOW);
  const summary = library.importAll(JSON.parse(JSON.stringify(LIBRARY)));
  const postings = new Postings(store.db, () => NOW);
  const posting = (input: { title: string; text: string }, n = 1) => {
    const { jobId, applicationId } = postings.ingest({ adapterId: "fixture", company: `Co ${n}`, title: input.title, originalUrl: `https://co.example/${n}`, descriptionText: input.text, provenance: "browser" });
    const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: input.text,
      screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
    return { jobId, applicationId, snapshotId };
  };
  const profile = library.profiles()[0]!;
  const templateFor = (target: string) => library.templates().find(entry => entry.templateId.endsWith(target === "pega" ? "pega" : target === "ai" ? "ai" : "software"))!;
  return { dir, store, library, summary, posting, profile, templateFor, renderer: new ResumeRenderer(store.db, library, () => NOW) };
}
const code = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;

test("the library imports whole, reports what each target may use, and round-trips its metadata", (t) => {
  const { library, summary, store } = fixture(t);
  assert.deepEqual([summary.profiles, summary.bullets, summary.templates], [1, 9, 3]);
  assert.deepEqual(summary.targets.map(entry => entry.target), ["pega", "software", "ai"], "targets read from each template's summary and skills keys");
  assert.deepEqual(summary.eligibility[0]!.byTarget.map(entry => [entry.target, entry.eligible]), [["pega", 5], ["software", 7], ["ai", 4]]);
  assert.deepEqual(summary.eligibility[0]!.unclassified, ["legacy-kafka"]);
  assert.ok(summary.warnings.some(warning => /legacy-kafka/.test(warning)));

  // Export and import again: filters and evidence survive, and the current set is not duplicated.
  const exported = library.exportAll();
  const again = library.importAll(exported);
  assert.equal(again.bullets, 9);
  const current = library.bullets(library.profiles()[0]!.id);
  assert.equal(current.length, 9);
  const cache = current.find(entry => entry.bulletId === "orbit-cache")!;
  assert.deepEqual(cache.filters["targets"], ["software", "ai"]);
  assert.deepEqual(cache.evidence, { source: "interview", details: "context for orbit-cache", approximateMetrics: true });

  // A malformed record anywhere leaves the library exactly as it was.
  const before = store.db.prepare("SELECT (SELECT count(*) FROM profile_revisions) AS p,(SELECT count(*) FROM bullet_revisions) AS b,(SELECT count(*) FROM template_revisions) AS t").get();
  const broken = JSON.parse(JSON.stringify(LIBRARY));
  broken.bullets.at(-2).filters.targets = "pega";
  assert.throws(() => library.importAll(broken), (error: unknown) => error instanceof AppError && error.code === "invalid_import" && /glx-edi/.test(error.message));
  assert.deepEqual(store.db.prepare("SELECT (SELECT count(*) FROM profile_revisions) AS p,(SELECT count(*) FROM bullet_revisions) AS b,(SELECT count(*) FROM template_revisions) AS t").get(), before);
});

test("a Pega résumé never uses project or held-back material, whatever the tags say, and crafted results are refused", (t) => {
  const { library, posting, profile, templateFor } = fixture(t);
  const { snapshotId } = posting(PEGA_POSTING);
  const draft = new DraftState(library, snapshotId, profile.id, templateFor("pega").id, "pega");
  const found = (runTool(draft, "find_bullets", { limit: 50 }) as { bulletId: string; source: { name: string }; evidence: string }[]);
  assert.deepEqual(found.map(entry => entry.bulletId).sort(), ["glx-ownership", "ini-sanctions", "ini-support", "ini-xml", "relay-workflow"]);
  for (const held of ["orbit-cache", "orbit-memory", "glx-edi", "legacy-kafka"]) {
    assert.ok(!found.some(entry => entry.bulletId === held), `${held} is not offered`);
    assert.throws(() => runTool(draft, "select_bullet", { sectionId: "achievements", bulletId: held }), code("ineligible_bullet"), held);
  }
  assert.equal(found.find(entry => entry.bulletId === "ini-sanctions")!.source.name, "Initech");
  // The in-development project is cleared for Pega résumés, and keeps its status.
  runTool(draft, "select_bullet", { sectionId: "achievements", bulletId: "relay-workflow" });
  assert.match((runTool(draft, "render_preview") as { text: string }).text, /Relay — Independent project \(in development\)/);
  assert.throws(() => new DraftState(library, snapshotId, profile.id, templateFor("pega").id, "ai"), code("target_mismatch"));

  // A result naming a held-back or another profile's revision is refused, whatever the tools did.
  const finalized = runTool(draft, "finalize_resume") as { structured: Record<string, unknown>; selectedBullets: { bulletId: string; revisionId: string }[] };
  const context = { stage: "assemble" as const, jobSnapshotId: snapshotId, job: { title: PEGA_POSTING.title, descriptionText: PEGA_POSTING.text },
    profile, template: templateFor("pega"), bullets: library.bullets(profile.id), target: "pega" };
  assert.ok(validateAgentResult(finalized, context));
  const held = library.bullets(profile.id).find(entry => entry.bulletId === "orbit-cache")!;
  const crafted = JSON.parse(JSON.stringify(finalized));
  crafted.selectedBullets.push({ bulletId: held.bulletId, revisionId: held.id });
  crafted.structured.sections.find((section: { id: string }) => section.id === "achievements").lines.push(held.prose);
  assert.throws(() => validateAgentResult(crafted, context), code("ineligible_bullet"));
  const foreign = JSON.parse(JSON.stringify(finalized));
  foreign.selectedBullets.push({ bulletId: "x", revisionId: "not-in-this-profile" });
  assert.throws(() => validateAgentResult(foreign, context), code("unsupported_fact"));
  assert.throws(() => validateAgentResult({ ...finalized, structured: { ...finalized.structured, target: "ai" } }, context), code("invalid_agent_output"));
});

test("only confirmed facts are printed, nothing is padded, and bullets are grouped under their source", (t) => {
  const { library, posting, profile, templateFor, renderer } = fixture(t);
  const ai = posting(AI_POSTING, 1);
  const rendered = renderer.render({ jobSnapshotId: ai.snapshotId, profileRevisionId: profile.id, templateRevisionId: templateFor("ai").id });
  const text = rendered.text;
  assert.doesNotMatch(text, /Unconfirmed Master|Unconfirmed project|Kubernetes/, "an unverified fact, a suggestion and a skill the posting wants but the library lacks are all absent");
  assert.match(text, /State University/);
  assert.match(text, /Python, local LLM inference, prompt engineering, agent orchestration/, "only the target's own skills");
  assert.doesNotMatch(text, /Pega developer|Software engineer across/, "other targets' summaries are not used");
  // Projects lead for an AI posting; each group has one header from source data, and the
  // labels the header carries are left out of its lines without touching the stored prose.
  const achievements = text.slice(text.indexOf("SELECTED EXPERIENCE"));
  assert.match(achievements, /^SELECTED EXPERIENCE\nOrbit — Independent project\nA real-time agent platform with local inference\.\n- Reduced typical time to first token from 10–20 seconds to 2–4 seconds/m);
  assert.equal((achievements.match(/^Orbit — /gm) ?? []).length, 1);
  assert.doesNotMatch(achievements, /^- Orbit —/m);
  assert.equal(library.bullets(profile.id).find(entry => entry.bulletId === "orbit-cache")!.prose.startsWith("Orbit — "), true);
  assert.doesNotMatch(text, /Omissions|interview|context for|approximateMetrics|\bai\b/, "no warnings, evidence or internal labels");
  // A sparse posting gets fewer bullets, not filler.
  const sparse = posting({ title: "Office Manager", text: "Manage the office calendar and supplies." }, 2);
  const thin = renderer.render({ jobSnapshotId: sparse.snapshotId, profileRevisionId: profile.id, templateRevisionId: templateFor("software").id });
  assert.equal(thin.selectedBullets.length, 0);
  assert.ok(!thin.structured.missing.some(entry => /bullet slots/.test(entry)), "a limit is a ceiling: unused capacity is not reported as missing");
  assert.doesNotMatch(thin.text, /SELECTED EXPERIENCE/);
  // Employment groups keep their real roles and dates, newest first.
  const pega = posting(PEGA_POSTING, 3);
  const enterprise = renderer.render({ jobSnapshotId: pega.snapshotId, profileRevisionId: profile.id, templateRevisionId: templateFor("pega").id }).text;
  assert.ok(enterprise.indexOf("Initech — Software Engineer | Sep 2021–Apr 2024") < enterprise.indexOf("Globex — Application Developer (contract, then employee) | May 2018–Sep 2021"));
  assert.match(enterprise, /Staffco — Associate Engineer \| 2018–2021; contracted to Globex May 2018–Jan 2021/, "the employer-of-record timeline is printed as stated");
});

test("a bullet appears once per résumé, across sections", (t) => {
  const { library, posting, profile } = fixture(t);
  const two = library.addTemplate({ templateId: "two-sections", data: { name: "Two", target: "software", sections: [
    { id: "top", title: "Highlights", type: "bullets", limit: 2 }, { id: "rest", title: "More", type: "bullets", limit: 5 }] } });
  const { snapshotId } = posting(AI_POSTING);
  const draft = new DraftState(library, snapshotId, profile.id, two.id, "software");
  runTool(draft, "select_bullet", { sectionId: "top", bulletId: "orbit-cache" });
  assert.throws(() => runTool(draft, "select_bullet", { sectionId: "rest", bulletId: "orbit-cache" }), code("duplicate_bullet"));
  const built = runTool(draft, "finalize_resume") as { selectedBullets: { bulletId: string }[] };
  const ids = built.selectedBullets.map(entry => entry.bulletId);
  assert.equal(new Set(ids).size, ids.length, "the untouched section never repeats a chosen bullet");
});

test("rewrite checks refuse changed figures, qualifiers and labels, and flag stretched claims", () => {
  const cache = "Orbit — Reduced typical time to first token from 10–20 seconds to 2–4 seconds with prefix-cache warming.";
  assert.deepEqual(checkRewrite(cache, "Orbit — Cut typical time to first token from 10–20 seconds to 2–4 seconds by warming the prefix cache.", "Orbit"), { refused: [], flagged: [] });
  assert.match(checkRewrite(cache, "Orbit — Reduced typical time to first token by 80% with prefix-cache warming.", "Orbit").refused.join(), /adds or changes figures: 80%/);
  assert.match(checkRewrite(cache, "Orbit — Reduced time to first token from 10–20 seconds to 2–4 seconds with prefix-cache warming.", "Orbit").refused.join(), /qualifier "typical"/);
  assert.match(checkRewrite(cache, "Reduced typical time to first token from 10–20 seconds to 2–4 seconds.", "Orbit").refused.join(), /source label/);
  const memory = "Orbit — Designed a semantic memory system combining vector retrieval and consolidation.";
  assert.match(checkRewrite(memory, "Orbit — Designed a semantic memory system on Pinecone combining vector retrieval and consolidation.", "Orbit").flagged.join(), /introduces terms.*Pinecone/);
  assert.match(checkRewrite("Globex — Contributed to transaction processing.", "Globex — Led transaction processing.", "Globex").flagged.join(), /ownership \("led"\).*drops the status "contributed"|drops the status "contributed".*ownership/);
  assert.match(checkRewrite("Relay — Designing a multi-stage workflow with review checkpoints.", "Relay — Built a production-ready multi-stage workflow with review checkpoints.", "Relay").flagged.join(),
    /drops the status "designing".*raises the status \("production"\)/);
  assert.match(checkRewrite("Initech — Built Pega workflows.", "Initech — Built Pega workflows as senior engineer.", "Initech").flagged.join(), /seniority word \("senior"\)/);
});

test("an edit pass keeps flagged rewrites for review and refuses fabricated ones", (t) => {
  const { library, posting, profile, templateFor, renderer } = fixture(t);
  const { snapshotId } = posting(AI_POSTING);
  const template = templateFor("ai");
  const assembled = renderer.render({ jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: template.id });
  const context = { stage: "edit" as const, jobSnapshotId: snapshotId, job: { title: AI_POSTING.title, descriptionText: AI_POSTING.text }, profile, template,
    bullets: library.bullets(profile.id), target: "ai", parent: { structured: assembled.structured, selectedBullets: assembled.selectedBullets } };
  const rewrite = (bulletId: string, after: string) => {
    const structured = JSON.parse(JSON.stringify(assembled.structured));
    const section = structured.sections.find((entry: { id: string }) => entry.id === "achievements");
    const index = section.items.findIndex((item: { bulletId: string }) => item.bulletId === bulletId);
    const before = section.lines[index];
    section.lines[index] = after;
    return { structured, selectedBullets: assembled.selectedBullets, edits: [{ bulletId, before, after }] };
  };
  assert.throws(() => validateAgentResult(rewrite("orbit-cache", "Orbit — Reduced time to first token by 90% with prefix-cache warming."), context),
    (error: unknown) => error instanceof AppError && error.code === "unsupported_fact" && /figures/.test(error.message));
  const flagged = validateAgentResult(rewrite("orbit-memory", "Orbit — Architected a semantic memory system on Pinecone combining vector retrieval and consolidation."), context);
  assert.ok(flagged.edits![0]!.flagged!.some(entry => /Pinecone/.test(entry)));
  assert.ok(flagged.edits![0]!.flagged!.some(entry => /architected/.test(entry)));
  const line = flagged.structured.sections.find(section => section.id === "achievements")!.items!.find(item => item.bulletId === "orbit-memory")!;
  assert.equal(line.text, "Architected a semantic memory system on Pinecone combining vector retrieval and consolidation.", "shown under its header without the label");
});

test("withdrawing a bullet blocks résumés built from it, and the recommendation follows the posting", (t) => {
  const { library, posting, profile, templateFor, renderer, store } = fixture(t);
  const ai = posting(AI_POSTING);
  const rendered = renderer.render({ jobSnapshotId: ai.snapshotId, profileRevisionId: profile.id, templateRevisionId: templateFor("ai").id });
  assert.ok(rendered.selectedBullets.some(entry => entry.bulletId === "orbit-cache"));
  assert.deepEqual(withdrawnFromResume(store.db, rendered.resumeVersionId), []);
  library.setEligibility({ profileRevisionId: profile.id, bulletId: "orbit-cache", interviewReadiness: "excluded" });
  assert.deepEqual(withdrawnFromResume(store.db, rendered.resumeVersionId), ["orbit-cache"]);
  assert.throws(() => new Applications({ db: store.db }).selectResume(ai.applicationId, rendered.resumeVersionId), code("resume_withdrawn"));
  assert.match(renderer.get(rendered.resumeVersionId)!.text, /2–4 seconds/, "the stored résumé itself is unchanged");
  assert.throws(() => library.setEligibility({ profileRevisionId: profile.id, bulletId: "orbit-cache", interviewReadiness: "probably" }), /interviewReadiness must be one of/);

  const job = (input: { title: string; text: string }) => ({ title: input.title, descriptionText: input.text });
  assert.equal(adviseTarget(library, profile, job(PEGA_POSTING)).recommended, "pega");
  assert.equal(adviseTarget(library, profile, job(AI_POSTING)).recommended, "ai");
  const none = adviseTarget(library, profile, job({ title: "Office Manager", text: "Calendars and supplies." }));
  assert.deepEqual([none.recommended, none.ambiguous], [null, true]);
});

test("tailoring needs a chosen target, and a résumé under review can have rewrites reverted", async (t) => {
  const { dir, store, library, posting, profile, templateFor, renderer } = fixture(t);
  const services = createServices({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { http: offline, now: () => NOW });
  const app = buildServer({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { services });
  const { applicationId, snapshotId } = posting(AI_POSTING);
  const call = (url: string, payload?: unknown) => app.inject({ method: payload === undefined ? "GET" : "POST", url, ...(payload === undefined ? {} : { payload }) });

  const advice = (await call(`/api/work/${applicationId}/targets`)).json();
  assert.equal(advice.recommended, "ai");
  const refused = await call(`/api/work/${applicationId}/tailor`, {});
  assert.deepEqual([refused.statusCode, refused.json().error.code], [409, "target_required"]);
  assert.match(refused.json().error.message, /recommended: ai/);
  const started = await call(`/api/work/${applicationId}/tailor`, { target: "ai" });
  assert.equal(started.statusCode, 200);
  const input = JSON.parse(String(store.db.prepare("SELECT input_json FROM stage_runs WHERE id=?").get(started.json().stageRunId)!.input_json));
  assert.deepEqual([input.target, input.templateRevisionId], ["ai", templateFor("ai").id]);
  assert.match(input.targetReason, /You picked the \w+ résumé, which was the recommended kind/);

  const library_ = (await call("/api/library")).json();
  assert.deepEqual(library_.templates.map((entry: { target: string }) => entry.target), ["pega", "software", "ai"]);
  assert.equal(library_.bullets.find((entry: { bulletId: string }) => entry.bulletId === "orbit-cache").eligibility.pega, "not cleared for pega résumés");

  // An edited résumé waiting for review: one rewrite reverted gives a new version in its place.
  const assembled = renderer.render({ jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: templateFor("ai").id });
  const memory = library.bullets(profile.id).find(entry => entry.bulletId === "orbit-memory")!;
  const after = "Orbit — Built a semantic memory system combining vector retrieval and consolidation.";
  const structured = JSON.parse(JSON.stringify(assembled.structured));
  const section = structured.sections.find((entry: { id: string }) => entry.id === "achievements");
  section.lines[section.items.findIndex((item: { bulletId: string }) => item.bulletId === "orbit-memory")] = after;
  const edited = renderer.persist({ jobSnapshotId: snapshotId, profileId: profile.id, templateId: templateFor("ai").id, structured, selectedBullets: assembled.selectedBullets,
    text: "edited", phase: "edit", parentResumeId: assembled.resumeVersionId, edits: { edits: [{ bulletId: "orbit-memory", before: memory.prose, after }] } });
  services.reviews.open({ applicationId, subjectType: "resume", subjectId: edited.resumeVersionId, subjectVersion: edited.textHash, title: "Review résumé", detail: "", context: { edits: [] }, settingsRevision: store.current().revision });
  const reverted = await call(`/api/resumes/${edited.resumeVersionId}/revert`, { bulletIds: ["orbit-memory"] });
  assert.equal(reverted.statusCode, 200, reverted.body);
  assert.match(reverted.json().text, /- Designed a semantic memory system/);
  assert.equal(services.reviews.openItem("resume", edited.resumeVersionId), null, "the old version no longer waits");
  const replacement = services.reviews.openItem("resume", reverted.json().resumeVersionId);
  assert.ok(replacement, "the reverted version waits in its place");
  assert.equal(reverted.json().review.id, replacement!.id, "the reply names the review to approve");
  // Tailoring again replaces the chain: the résumé waiting for review no longer does.
  store.db.prepare("UPDATE stage_runs SET state='cancelled' WHERE application_id=?").run(applicationId);
  assert.equal((await call(`/api/work/${applicationId}/tailor`, { target: "ai" })).json().created, true);
  assert.equal(services.reviews.openItem("resume", reverted.json().resumeVersionId), null, "tailoring again closes the old review");
  await app.close();
});

test("an experience section lists each employer once, with its positions and note, and the bullets picked for it underneath", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-experience-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const input = JSON.parse(JSON.stringify(LIBRARY));
  input.profiles[0].data.experience = [
    { employer: "Initech Corp.", location: "Springfield", matches: ["Initech"], positions: [{ title: "Software Engineer", start: "2021-09", end: "2024-04" }] },
    { employer: "Globex", location: "Springfield", matches: ["Staffco"], note: "Converted from contract to direct employment.",
      positions: [{ title: "Application Developer", start: "2021-02", end: "2021-09" }, { title: "Associate Engineer (Staffco contractor)", start: "2018-05", end: "2021-01" }] },
  ];
  for (const entry of input.templates) {
    entry.data.sections = entry.data.sections.filter((section: { id: string }) => section.id !== "employment")
      .map((section: { id: string }) => section.id === "achievements" ? { ...section, title: "Professional Experience", layout: "experience" } : section);
  }
  const library = new Library(store.db, () => NOW);
  library.importAll(input);
  const postings = new Postings(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Co", title: PEGA_POSTING.title, originalUrl: "https://co.example/x", descriptionText: PEGA_POSTING.text, provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: PEGA_POSTING.text,
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.profiles()[0]!;
  const pega = library.templates().find(entry => entry.templateId.endsWith("pega"))!;
  assert.equal(pega.data.sections.find(section => section.id === "achievements")!.type === "bullets" && (pega.data.sections.find(section => section.id === "achievements") as { layout?: string }).layout, "experience");
  const rendered = new ResumeRenderer(store.db, library, () => NOW).render({ jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: pega.id });
  const text = rendered.text;
  assert.doesNotMatch(text, /EMPLOYMENT HISTORY|Staffco — /, "no separate history, and the contractor is not its own employer");
  const experience = text.slice(text.indexOf("PROFESSIONAL EXPERIENCE"), text.indexOf("EDUCATION"));
  assert.match(experience, /^Initech Corp\. — Springfield\nSoftware Engineer \| Sep 2021–Apr 2024\n- /m);
  assert.match(experience, /^Globex — Springfield\nApplication Developer \| Feb 2021–Sep 2021\nAssociate Engineer \(Staffco contractor\) \| May 2018–Jan 2021\nConverted from contract to direct employment\.\n- Independently developed a medical coding application/m);
  assert.ok(experience.indexOf("Initech Corp.") < experience.indexOf("Globex"), "employers in the order the profile lists them");
  assert.equal((experience.match(/^Initech Corp\./gm) ?? []).length, 1, "one heading per employer");
  const section = rendered.structured.sections.find(entry => entry.id === "achievements")!;
  assert.deepEqual(section.groups!.map(group => group.name).slice(0, 2), ["Initech Corp.", "Globex"]);
  assert.deepEqual(section.groups!.flatMap(group => group.items), section.items!.map((_, index) => index), "groups cover every bullet once, in order");
  // A bad entry is refused before anything is stored.
  const broken = JSON.parse(JSON.stringify(input));
  broken.profiles[0].data.experience[1].positions[0].start = "Feb 2021";
  assert.throws(() => library.importAll(broken), /YYYY-MM/);
});
