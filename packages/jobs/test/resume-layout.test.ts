import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { ResumeRenderer, renderText, type StructuredResume } from "../src/resume.js";
import { DraftState, runTool } from "../src/tools.js";
import { validateAgentResult } from "../src/agent-result.js";
import { resumeHtml } from "../src/resume-pdf.js";

/**
 * The résumé layout requirements against a synthetic library shaped like a real one: two
 * engagements (one a contract via a staffing firm that became direct employment, with a
 * verified context line), three projects (one cleared for Pega résumés, one never matching),
 * and three templates whose section order and shared budget follow their target.
 */
const NOW = 1_800_000_000_000;
const job = (engagement: string, employer: string, targets: string[]) => ({ kind: "employment", employer, engagement, project: null, role: "Engineer", startDate: "2018-05", endDate: "2024-04", targets, interviewReadiness: "ready" });
const project = (name: string, targets: string[], role = "Independent project") => ({ kind: "project", employer: null, project: name, role, startDate: null, endDate: null, targets, interviewReadiness: "ready" });
const bullet = (bulletId: string, prose: string, tags: string[], filters: Record<string, unknown>) =>
  ({ id: `src-${bulletId}`, bulletId, revision: 1, profileRevisionId: "src-profile", prose, tags, filters, evidence: { source: "interview", details: bulletId }, createdAt: "2026-12-09T00:00:00Z" });
const EVERY = ["pega", "software", "ai"];
const facts = (target: string) => [{ key: `summary_${target}`, value: `${target} summary.`, verified: true }, { key: `skills_${target}`, value: "Java, SQL", verified: true }];
const section = {
  summary: (target: string) => ({ id: "summary", title: "Professional Summary", type: "facts", factKeys: [`summary_${target}`] }),
  skills: (target: string) => ({ id: "skills", title: "Technical Skills", type: "facts", factKeys: [`skills_${target}`] }),
  experience: { id: "experience", title: "Professional Experience", type: "bullets", layout: "experience" },
  projects: { id: "projects", title: "Independent Engineering Projects", type: "bullets", layout: "projects" },
  certifications: { id: "certifications", title: "Certifications", type: "facts", factKeys: ["certification"], optional: true },
  education: { id: "education", title: "Education", type: "facts", factKeys: ["education"] },
  coursework: { id: "coursework", title: "Continuing Education", type: "facts", factKeys: ["coursework"], optional: true },
};
const template = (templateId: string, target: string, bulletBudget: number, order: string[]) => ({ id: `src-${templateId}`, templateId, revision: 1,
  data: { name: templateId, bulletBudget, sections: order.map(id => id === "summary" || id === "skills" ? section[id](target) : section[id as keyof typeof section]) } });

const LIBRARY = {
  schemaVersion: 1,
  profiles: [{ id: "src-profile", profileId: "primary", revision: 1, createdAt: "2026-12-09T00:00:00Z", evidence: {}, data: {
    contact: { name: "Sam Example", email: "sam@example.com", links: [] },
    facts: [
      ...facts("pega"), ...facts("software"), ...facts("ai"),
      // The employer-of-record timeline stays a fact for forms and checks.
      { key: "employment", value: "Staffco — Associate Engineer | Feb 2018–Jan 2021; contracted to Globex May 2018–Jan 2021", verified: true },
      { key: "education", value: "State University — B.S., Computer Science | 2017", verified: true },
      { key: "certification", value: "Pega Certified System Architect | 2018", verified: true },
    ],
    suggestions: [],
    experience: [
      { id: "globex", employer: "Globex", location: "Springfield", matches: ["Staffco"], context: "Globex offered direct employment at the end of the contract.",
        positions: [{ title: "Associate Engineer (contract via Staffco)", start: "2018-05", end: "2021-01" }, { title: "Application Developer", start: "2021-02", end: "2021-09" }] },
      { id: "initech", employer: "Initech Corp.", location: "Springfield", matches: ["Initech"], positions: [{ title: "Software Engineer", start: "2021-09", end: "2024-04" }] },
    ],
    projects: [
      { id: "orbit", name: "Orbit", summary: "A real-time agent platform.", link: "https://github.com/example/orbit", technologies: ["Python", "llama.cpp"] },
      { id: "relay", name: "Relay", status: "in development" },
    ],
  } }],
  bullets: [
    bullet("ini-sanctions", "Initech — Built Pega workflows for sanctions screening.", ["pega", "sanctions"], job("initech", "Initech", ["pega", "software"])),
    bullet("ini-storage", "Initech — Replaced file storage with compressed database storage in Java and SQL.", ["java", "sql", "storage", "pega"], job("initech", "Initech", ["pega", "software"])),
    bullet("ini-xml", "Initech — Designed XML reporting in Java.", ["java", "xml"], job("initech", "Initech", ["pega", "software"])),
    bullet("ini-support", "Initech — Investigated production incidents with SQL.", ["sql", "production support"], job("initech", "Initech", ["pega", "software"])),
    bullet("ini-design", "Initech — Documented designs for principal review.", ["design", "pega"], job("initech", "Initech", ["pega", "software"])),
    bullet("ini-delivery", "Initech — Owned delivery from requirements to release.", ["delivery", "pega"], job("initech", "Initech", ["pega", "software"])),
    bullet("glx-um", "Globex — Contributed to Pega utilization management.", ["pega", "healthcare"], job("globex", "Globex", ["pega", "software"])),
    bullet("glx-coding", "Globex — Independently developed a medical coding application.", ["pega", "healthcare", "java"], job("globex", "Globex", ["pega", "software"])),
    bullet("glx-edi", "Globex — Worked on EDI transactions in Java.", ["pega", "java", "edi"], job("globex", "Globex", ["pega", "software"])),
    bullet("orbit-cache", "Orbit — Cut first-token latency with prefix caching in Python.", ["python", "llm", "latency"], project("Orbit", ["software", "ai"])),
    bullet("orbit-memory", "Orbit — Built semantic memory with vector retrieval.", ["python", "llm", "memory"], project("Orbit", ["software", "ai"])),
    bullet("relay-flow", "Relay — Designing a Pega-style workflow with review checkpoints.", ["pega", "workflow", "python"], project("Relay", EVERY, "Independent project (in development)")),
    bullet("nova-game", "Nova — Wrote a tile renderer.", ["graphics"], project("Nova", ["software", "ai"])),
  ],
  templates: [
    template("01-pega", "pega", 8, ["summary", "skills", "experience", "certifications", "projects", "education"]),
    template("02-software", "software", 9, ["summary", "skills", "experience", "projects", "education", "certifications"]),
    template("03-ai", "ai", 10, ["summary", "skills", "projects", "experience", "education", "coursework", "certifications"]),
  ],
};
const PEGA = { title: "Pega Developer", text: "Pega developer: sanctions workflows, Java, SQL, storage, XML, healthcare, EDI, design, delivery, production support." };
const MIXED = { title: "Software Engineer", text: "Python and Java engineer: LLM latency, semantic memory, SQL storage, Pega workflows, healthcare." };

function fixture(t: TestContext, library: unknown = LIBRARY) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-layout-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lib = new Library(store.db, () => NOW);
  lib.importAll(JSON.parse(JSON.stringify(library)));
  const postings = new Postings(store.db, () => NOW);
  let n = 0;
  const posting = (input: { title: string; text: string }) => {
    const { jobId } = postings.ingest({ adapterId: "fixture", company: "Co", title: input.title, originalUrl: `https://co.example/${++n}`, descriptionText: input.text, provenance: "browser" });
    return postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: input.text,
      screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  };
  const profile = lib.profiles()[0]!;
  const templateFor = (target: string) => lib.templates().find(entry => entry.templateId.endsWith(target))!;
  const renderer = new ResumeRenderer(store.db, lib, () => NOW);
  const render = (target: string, input = PEGA) => renderer.render({ jobSnapshotId: posting(input), profileRevisionId: profile.id, templateRevisionId: templateFor(target).id });
  const draft = (target: string, input = PEGA) => new DraftState(lib, posting(input), profile.id, templateFor(target).id, target);
  return { store, library: lib, profile, templateFor, renderer, render, draft, posting };
}
const between = (text: string, from: string, to?: string) => text.slice(text.indexOf(from), to && text.indexOf(to) > text.indexOf(from) ? text.indexOf(to) : undefined);
const htmlText = (html: string) => html.replace(/<head>[\s\S]*?<\/head>/, "").replace(/<\/(div|p|li|h1|h2)>/g, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").split("\n").map(line => line.trim()).filter(Boolean);

test("1. a Pega résumé of employment bullets: two engagements, three positions, one context line, the contractor visible, no history list or empty projects", (t) => {
  const { draft } = fixture(t);
  const run = draft("pega");
  for (const id of ["ini-sanctions", "glx-um"]) runTool(run, "select_bullet", { bulletId: id });
  const text = (runTool(run, "render_preview") as { text: string }).text;
  assert.doesNotMatch(text, /EMPLOYMENT HISTORY|INDEPENDENT ENGINEERING PROJECTS/);
  const experience = between(text, "PROFESSIONAL EXPERIENCE", "CERTIFICATIONS");
  assert.equal(experience, [
    "PROFESSIONAL EXPERIENCE",
    "Initech Corp. — Springfield", "Software Engineer | Sep 2021–Apr 2024", "- Built Pega workflows for sanctions screening.", "",
    "Globex — Springfield", "Application Developer | Feb 2021–Sep 2021", "Associate Engineer (contract via Staffco) | May 2018–Jan 2021",
    "Globex offered direct employment at the end of the contract.", "- Contributed to Pega utilization management.", "", ""].join("\n"));
  assert.equal((text.match(/offered direct employment/g) ?? []).length, 1);
});

test("2. the chosen order holds over tag scores, and the context line takes no slot", (t) => {
  const { draft } = fixture(t);
  const run = draft("pega");
  const order = ["ini-sanctions", "ini-storage", "ini-xml", "ini-support", "ini-design", "glx-um", "glx-coding", "glx-edi"];
  for (const id of order) runTool(run, "select_bullet", { bulletId: id });
  assert.throws(() => runTool(run, "select_bullet", { bulletId: "ini-delivery" }), /Initech already has its 5 bullets/);
  runTool(run, "select_bullet", { bulletId: "relay-flow" });
  const final = runTool(run, "finalize_resume") as { structured: StructuredResume; text: string };
  const experience = final.structured.sections.find(entry => entry.id === "experience")!;
  assert.deepEqual(experience.items!.map(item => item.bulletId), order, "sanctions stays first though storage matches more tags");
  assert.match(final.text, /Globex offered direct employment at the end of the contract\.\n- Contributed to Pega utilization management\./);
  assert.ok(!final.structured.missing.some(entry => /slot/.test(entry)));
});

test("3. AI leads with projects, software with employment; a Pega-eligible project bullet goes only under projects; an unselected project disappears", (t) => {
  const { render, draft } = fixture(t);
  const ai = render("ai", MIXED).text, software = render("software", MIXED).text;
  assert.ok(ai.indexOf("INDEPENDENT ENGINEERING PROJECTS") < ai.indexOf("PROFESSIONAL EXPERIENCE"));
  assert.ok(software.indexOf("PROFESSIONAL EXPERIENCE") < software.indexOf("INDEPENDENT ENGINEERING PROJECTS"));
  // The automatic plan gives every project eligible for the kind its minimum, even one that matches nothing...
  for (const text of [ai, software]) assert.match(text, /Nova/);
  // ...but in a draft, a project with no selected bullet is not listed.
  const chosen = draft("software", MIXED);
  runTool(chosen, "select_bullet", { bulletId: "orbit-cache" });
  assert.doesNotMatch((runTool(chosen, "render_preview") as { text: string }).text, /Nova/, "a project with no selected bullet is not listed");
  const pega = draft("pega");
  assert.throws(() => runTool(pega, "select_bullet", { sectionId: "experience", bulletId: "relay-flow" }), /belongs in projects/);
  runTool(pega, "select_bullet", { bulletId: "relay-flow" });
  const text = (runTool(pega, "render_preview") as { text: string }).text;
  assert.match(between(text, "INDEPENDENT ENGINEERING PROJECTS"), /^INDEPENDENT ENGINEERING PROJECTS\nRelay \(in development\)\n- Designing a Pega-style workflow/);
  assert.doesNotMatch(between(text, "PROFESSIONAL EXPERIENCE", "CERTIFICATIONS"), /Relay/);
  // Projects carry their verified public details; employers and projects never mix.
  const orbit = between(ai, "INDEPENDENT ENGINEERING PROJECTS", "PROFESSIONAL EXPERIENCE");
  assert.match(orbit, /^Orbit \| github\.com\/example\/orbit\nA real-time agent platform\.\nTechnologies: Python, llama\.cpp\n- /m);
  assert.doesNotMatch(between(ai, "PROFESSIONAL EXPERIENCE"), /Orbit/);
});

test("4. an engagement with no bullet keeps its positions, missing details leave no placeholder, and the employment facts are untouched", (t) => {
  const { draft, library, profile } = fixture(t);
  const run = draft("software", MIXED);
  runTool(run, "select_bullet", { bulletId: "orbit-cache" });
  const text = (runTool(run, "render_preview") as { text: string }).text;
  const experience = between(text, "PROFESSIONAL EXPERIENCE", "INDEPENDENT ENGINEERING PROJECTS");
  assert.match(experience, /Initech Corp\. — Springfield\nSoftware Engineer \| Sep 2021–Apr 2024\n\nGlobex/, "no bullets, positions kept, no empty list");
  assert.doesNotMatch(text, /undefined|null|\(\)|\| \n|Technologies: \n/);
  assert.match(String(profile.data.facts.find(fact => fact.key === "employment")!.value), /Staffco — Associate Engineer \| Feb 2018/);
  assert.equal(library.profiles()[0]!.data.experience!.length, 2);
});

test("5. preview, finalized text, edit pass and PDF agree on names, dates, wording, grouping and order", (t) => {
  const { draft, library, profile, templateFor } = fixture(t);
  const run = draft("software", MIXED);
  for (const id of ["glx-coding", "ini-storage", "orbit-memory", "orbit-cache", "relay-flow", "glx-um", "ini-xml", "ini-sanctions", "glx-edi", "nova-game"]) runTool(run, "select_bullet", { bulletId: id });
  const preview = (runTool(run, "render_preview") as { text: string }).text;
  const final = runTool(run, "finalize_resume") as { structured: StructuredResume; selectedBullets: { revisionId: string; bulletId: string }[]; text: string };
  assert.equal(final.text, preview);
  // An edit pass that tightens one bullet keeps every group and its order.
  const snapshotId = run.jobSnapshotId;
  const assembled = validateAgentResult({ structured: final.structured, selectedBullets: final.selectedBullets }, { stage: "assemble", jobSnapshotId: snapshotId,
    job: { title: MIXED.title, descriptionText: MIXED.text }, profile, template: templateFor("software"), bullets: library.bullets(profile.id), target: "software" });
  const editedSections = assembled.structured.sections.map(entry => entry.id !== "experience" ? entry
    : { ...entry, lines: entry.lines.map(line => line === "Globex — Independently developed a medical coding application." ? "Globex — Independently built a medical coding application." : line) });
  const edited = validateAgentResult({ structured: { ...assembled.structured, sections: editedSections }, selectedBullets: assembled.selectedBullets,
    edits: [{ bulletId: "glx-coding", before: "Globex — Independently developed a medical coding application.", after: "Globex — Independently built a medical coding application." }] },
    { stage: "edit", jobSnapshotId: snapshotId, job: { title: MIXED.title, descriptionText: MIXED.text }, profile, template: templateFor("software"), bullets: library.bullets(profile.id), target: "software", parent: assembled });
  const order = (structured: StructuredResume) => structured.sections.flatMap(entry => (entry.groups ?? []).map(group => `${group.name}: ${group.items.map(index => entry.items![index]!.bulletId).join(",")}`));
  assert.deepEqual(order(edited.structured), order(assembled.structured));
  assert.deepEqual(order(assembled.structured), ["Initech Corp.: ini-storage,ini-xml,ini-sanctions", "Globex: glx-coding,glx-um,glx-edi", "Orbit: orbit-memory,orbit-cache", "Relay: relay-flow", "Nova: nova-game"]);
  // The PDF says the same words in the same order as the plain text (separators and case aside).
  const words = (text: string) => text.toLowerCase().replace(/&amp;/g, "&").replace(/[|·—–\-:()]+/g, " ").split(/\s+/).filter(Boolean).join(" ");
  for (const structured of [assembled.structured, edited.structured]) {
    const pdf = htmlText(resumeHtml(structured)).join("\n");
    assert.equal(words(pdf), words(renderText(structured)));
  }
  assert.equal(renderText(assembled.structured), final.text);
  assert.match(renderText(edited.structured), /Independently built a medical coding application/);
});

test("5b. a résumé long enough for two pages keeps each heading with its positions and first bullet", () => {
  const items = Array.from({ length: 40 }, (_, index) => ({ revisionId: `r${index}`, bulletId: `b${index}`, sourceId: "engagement", header: null, text: `Accomplishment number ${index} with enough words to wrap across a full line of the page.` }));
  const html = resumeHtml({ jobSnapshotId: "s", profileRevisionId: "p", templateRevisionId: "t", heading: { name: "Sam Example", contact: [] }, missing: [],
    sections: [{ id: "experience", title: "Professional Experience", lines: items.map(item => item.text), items,
      groups: [0, 1, 2, 3].map(group => ({ kind: "engagement" as const, sourceId: `g${group}`, name: `Employer ${group}`, location: null, note: group === 1 ? "Context line." : null, summary: null,
        positions: [{ title: "Engineer", dates: "Jan 2020–Jan 2021" }], items: items.slice(group * 10, group * 10 + 10).map((_, index) => group * 10 + index) })) }] });
  // Each group: a block that may not break (heading, positions, context, first bullet), then the rest.
  assert.equal((html.match(/<div class="keep">/g) ?? []).length, 4);
  assert.match(html, /<div class="keep"><h2>Professional Experience<\/h2><div class="org"><strong>Employer 0<\/strong>/, "the section heading stays with the first engagement");
  assert.match(html, /<div class="keep"><div class="org"><strong>Employer 1<\/strong><\/div><div class="entry position">.*?<\/div><\/div><p class="note">Context line\.<\/p><ul><li>Accomplishment number 10 /);
  assert.match(html, /\.keep \{ break-inside: avoid; page-break-inside: avoid; \}/);
  assert.equal((html.match(/<li>/g) ?? []).length, 40);
});

test("6. reimporting keeps groups, links, details and the budget; a résumé built before keeps its content", (t) => {
  const { library, render } = fixture(t);
  const before = render("pega");
  const again = library.importAll(library.exportAll());
  assert.equal(again.bullets, 13);
  const profile = library.profiles()[0]!;
  assert.deepEqual(profile.data.experience!.map(entry => [entry.id, entry.positions.length, entry.context !== null]), [["globex", 2, true], ["initech", 1, false]]);
  assert.deepEqual(profile.data.projects!.map(entry => entry.id), ["orbit", "relay"]);
  assert.equal(library.bullets(profile.id).find(entry => entry.bulletId === "glx-um")!.filters["engagement"], "globex");
  assert.deepEqual(library.templates().map(entry => entry.data.bulletBudget), [8, 9, 10]);
  assert.equal(library.summary().warnings.length, 0, "every employment bullet names a listed engagement");
  const stored = new ResumeRenderer(library.db, library, () => NOW).get(before.resumeVersionId)!;
  assert.equal(stored.text, before.text, "the stored résumé is unchanged");
  // An older stored layout (groups with a note and no kind) still prints.
  const legacy = resumeHtml({ ...before.structured, sections: [{ id: "achievements", title: "Experience & Accomplishments", lines: ["Did it"],
    items: [{ revisionId: "r", bulletId: "b", sourceId: null, header: null, text: "Did it" }],
    groups: [{ sourceId: null, name: "Globex", location: "Springfield", positions: [{ title: "Developer", dates: "2021" }], note: "Converted.", summary: null, items: [0] }] }] });
  assert.match(legacy, /Globex.*Developer.*Converted\..*Did it/s);
});

test("grouping problems are flagged on the library, and a template may not have two experience sections", (t) => {
  const broken = JSON.parse(JSON.stringify(LIBRARY));
  broken.bullets[0].filters.engagement = "nowhere";
  delete broken.bullets[1].filters.engagement;
  const { library } = fixture(t, broken);
  const warnings = library.summary().warnings.join("\n");
  assert.match(warnings, /name no listed engagement.*ini-sanctions \(nowhere\)/);
  assert.match(warnings, /by employer name only.*ini-storage/);
  const bad = JSON.parse(JSON.stringify(LIBRARY));
  bad.templates[0].data.sections.push({ ...section.experience, id: "experience-2" });
  assert.throws(() => library.importAll(bad), /Only one experience section/);
});

test("5c. the budget is per employer and project: at least 3 (or all it has), at most 5, and the automatic plan covers each", (t) => {
  const { draft } = fixture(t);
  const run = draft("software", MIXED);
  const groups = () => Object.fromEntries((runTool(run, "find_bullets") as { groups: { name: string; chosen: number; min: number; max: number }[] }).groups.map(entry => [entry.name, `${entry.chosen}/${entry.min}-${entry.max}`]));
  assert.deepEqual(groups(), { Initech: "0/3-5", Globex: "0/3-5", Orbit: "0/2-5", Relay: "0/1-5", Nova: "0/1-5" });
  for (const id of ["ini-sanctions", "ini-storage", "ini-xml", "ini-support", "ini-design"]) runTool(run, "select_bullet", { bulletId: id });
  assert.throws(() => runTool(run, "select_bullet", { bulletId: "ini-delivery" }), /Initech already has its 5 bullets/);
  runTool(run, "select_bullet", { bulletId: "glx-um" });
  assert.deepEqual((runTool(run, "render_preview") as { short?: { name: string }[] }).short?.map(entry => entry.name).sort(), ["Globex", "Nova", "Orbit", "Relay"]);
  assert.throws(() => runTool(run, "finalize_resume"), (error: { code?: string; message: string }) => error.code === "group_minimum" && /Globex has 1 of 3/.test(error.message));
  for (const id of ["glx-coding", "glx-edi", "orbit-cache", "orbit-memory", "relay-flow", "nova-game"]) runTool(run, "select_bullet", { bulletId: id });
  assert.equal((runTool(run, "render_preview") as { short?: unknown }).short, undefined);
  const final = runTool(run, "finalize_resume") as { selectedBullets: unknown[] };
  assert.equal(final.selectedBullets.length, 12, "past any old shared budget");

  // With nothing chosen, the automatic plan gives every employer and project its minimum, and none more than 5.
  const auto = runTool(draft("software", MIXED), "finalize_resume") as { selectedBullets: { bulletId: string }[] };
  const count = (prefix: string) => auto.selectedBullets.filter(bullet => bullet.bulletId.startsWith(prefix)).length;
  assert.ok(count("ini-") >= 3 && count("ini-") <= 5);
  assert.equal(count("glx-"), 3);
  assert.equal(count("orbit-"), 2);
  assert.equal(count("nova-"), 1);
});
