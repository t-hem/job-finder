import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library, reviewSkill, validateProfileData } from "../src/library.js";
import { LibraryFile } from "../src/library-file.js";
import { ResumeRenderer, renderText } from "../src/resume.js";
import { Postings } from "../src/postings.js";
import { DraftState, runTool } from "../src/tools.js";
import { validateAgentResult } from "../src/agent-result.js";
import { resumeHtml } from "../src/resume-pdf.js";
import { autoSkills, rankSkills, skillLines } from "../src/skills.js";

const NOW = 1_800_000_000_000;
const ready = (name: string, category: string, extra: Record<string, unknown> = {}) => ({ name, category, targets: ["software", "ai"], interviewReadiness: "ready", ...extra });
// A synthetic library: skills like the ones a full-stack posting wants, and some it must never get.
const skills = [
  ready("Python", "Languages"), ready("Java", "Languages"), ready("SQL", "Languages"), ready("JavaScript", "Languages"), ready("HTML/CSS", "Languages"),
  ready("Flask", "Frameworks & APIs"), ready("Socket.IO", "Frameworks & APIs", { aliases: ["socketio"] }), ready("REST APIs", "Frameworks & APIs", { aliases: ["REST", "RESTful"] }),
  ready("vector retrieval", "AI & Infrastructure", { aliases: ["RAG"] }), ready("agent orchestration", "AI & Infrastructure", { aliases: ["agent tooling"] }),
  ready("SQLite", "Databases & Tools"), ready("Linux", "Databases & Tools"), ready("Git", "Databases & Tools"),
  ready("Kubernetes", "AI & Infrastructure", { interviewReadiness: "excluded" }),
  ready("Docker", "Databases & Tools", { status: "suggested" }),
  ready("Pega 8.x", "Frameworks & APIs", { targets: ["pega"] }),
];
const POSTING = "Full Stack Software Engineer. Python and Java services, SQL, REST APIs and real-time Socket.IO. Kubernetes, Docker, AWS, CI/CD. Linux. Build agent tooling with RAG.";

function fixture(t: TestContext, profileSkills: unknown[] = skills) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-skills-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const library = new Library(store.db, () => NOW), postings = new Postings(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Full Stack Software Engineer", originalUrl: "https://acme.example/1", descriptionText: POSTING, provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: POSTING,
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada Lovelace" }, summary: "Engineer.",
    facts: [{ key: "skills_software", value: "Fallback, Skills, Line", verified: true }, { key: "skills_pega", value: "Pega 8.x, Java", verified: true }], suggestions: [], skills: profileSkills } });
  const filters = { kind: "employment", employer: "Analytical Engines", targets: ["software", "ai", "pega"], interviewReadiness: "ready" };
  library.addBullets({ profileRevisionId: profile.id, bullets: [
    { bulletId: "b-flask", prose: "Built a Flask and SQLite service.", tags: ["flask", "sqlite"], filters },
    { bulletId: "b-git", prose: "Kept the team's Git history tidy.", tags: ["git"], filters }] });
  const template = (target: string) => library.addTemplate({ templateId: target, data: { name: target, target, sections: [
    { id: "summary", title: "Summary", type: "facts", factKeys: ["summary"] },
    { id: "skills", title: "Technical Skills", type: "facts", factKeys: [`skills_${target}`] },
    { id: "experience", title: "Experience", type: "bullets", limit: 2 }] } });
  return { store, library, snapshotId, profile, software: template("software"), pega: template("pega"), renderer: new ResumeRenderer(store.db, library, () => NOW) };
}

test("skills are validated like bullets: ids, names and readiness checked, a suggestion marked", () => {
  const data = validateProfileData({ contact: { name: "Ada" }, facts: [], suggestions: [], skills: [{ name: "Socket.IO", category: "Frameworks & APIs" }] });
  assert.deepEqual(data.skills, [{ skillId: "socket-io", name: "Socket.IO", category: "Frameworks & APIs", targets: [], interviewReadiness: null, aliases: [], status: "approved", evidence: null }]);
  assert.throws(() => validateProfileData({ contact: { name: "Ada" }, facts: [], suggestions: [], skills: [{ name: "Python", category: "Languages" }, { name: "python", category: "Languages", skillId: "py" }] }), /listed twice/);
  assert.throws(() => validateProfileData({ contact: { name: "Ada" }, facts: [], suggestions: [], skills: [{ name: "Go", category: "Languages", interviewReadiness: "expert" }] }), /interviewReadiness/);
  assert.throws(() => validateProfileData({ contact: { name: "Ada" }, facts: [], suggestions: [], skills: [{ name: "Go" }] }), /needs a category/);
});

test("automatic skills: eligible only, matched to the posting first, grouped in compact category lines", (t) => {
  const f = fixture(t);
  const built = f.renderer.buildFor({ jobSnapshotId: f.snapshotId, profileRevisionId: f.profile.id, templateRevisionId: f.software.id });
  const section = built.structured.sections.find(entry => entry.id === "skills")!;
  const names = section.skills!.flatMap(line => line.names);
  for (const never of ["Kubernetes", "Docker", "Pega 8.x", "AWS", "CI/CD"]) assert.ok(!names.includes(never), `${never} is never added: excluded, a suggestion, another target or not in the library`);
  assert.deepEqual(section.skills!.map(line => line.category), ["Languages", "Frameworks & APIs", "AI & Infrastructure", "Databases & Tools"], "the usual order");
  assert.deepEqual(section.skills![0]!.names.slice(0, 3), ["Python", "Java", "SQL"], "the posting's own languages first");
  assert.ok(section.skills![1]!.names.includes("Socket.IO") && section.skills![1]!.names.includes("Flask"), "named by the posting, or shown by a bullet");
  assert.ok(section.skills![2]!.names.includes("vector retrieval") && section.skills![2]!.names.includes("agent orchestration"), "matched by alias (RAG, agent tooling)");
  assert.deepEqual(built.structured.skillSelection, { profileRevisionId: f.profile.id, skillIds: built.structured.skillSelection!.skillIds }, "the choice is recorded with its profile revision");
  assert.match(built.text, /^Languages: Python, Java, SQL/m, "the text résumé has the same lines");
  const html = resumeHtml(built.structured);
  assert.match(html, /<div class="skills"><p><strong>Languages:<\/strong> Python, Java, SQL/);
  assert.ok(!/Fallback, Skills, Line/.test(built.text), "the fallback fact is not printed when skills are chosen");
});

test("a target with no eligible skill keeps its skills fact", (t) => {
  const f = fixture(t, skills.filter(skill => !skill.targets.includes("pega")));
  const built = f.renderer.buildFor({ jobSnapshotId: f.snapshotId, profileRevisionId: f.profile.id, templateRevisionId: f.pega.id });
  assert.deepEqual(built.structured.sections.find(entry => entry.id === "skills")!.lines, ["Pega 8.x, Java"]);
  assert.equal(built.structured.skillSelection, undefined);
});

test("the agent chooses only eligible skills; the choice survives a new session and the result check", (t) => {
  const f = fixture(t);
  const draft = new DraftState(f.library, f.snapshotId, f.profile.id, f.software.id);
  const found = runTool(draft, "find_skills") as { skills: { skillId: string; matched: string[] }[] };
  assert.ok(!found.skills.some(skill => ["kubernetes", "docker", "pega-8-x"].includes(skill.skillId)), "only eligible skills are offered");
  assert.deepEqual(found.skills.find(skill => skill.skillId === "vector-retrieval")!.matched, ["RAG"]);
  for (const [ids, error] of [[["docker"], /a suggestion/], [["kubernetes"], /readiness is excluded/], [["pega-8-x"], /not cleared for software/], [["aws"], /not in your library/], [["python", "python"], /twice/]] as const)
    assert.throws(() => runTool(draft, "select_skills", { skillIds: [...ids] }), error);
  runTool(draft, "select_skills", { skillIds: ["java", "python", "flask", "sqlite"] });
  const built = runTool(draft, "finalize_resume") as { structured: Record<string, unknown>; selectedBullets: unknown[] };
  assert.deepEqual((built.structured as { sections: { id: string; lines: string[] }[] }).sections.find(section => section.id === "skills")!.lines,
    ["Languages: Java, Python", "Frameworks & APIs: Flask", "Databases & Tools: SQLite"]);
  const context = { stage: "assemble" as const, jobSnapshotId: f.snapshotId, job: { title: "Full Stack Software Engineer", descriptionText: POSTING }, profile: f.profile,
    template: f.software, bullets: f.library.bullets(f.profile.id) };
  const checked = validateAgentResult(built, context);
  assert.deepEqual(checked.structured.skillSelection?.skillIds, ["java", "python", "flask", "sqlite"]);
  // A forged result naming a skill that is not eligible is refused.
  const forged = JSON.parse(JSON.stringify(built)) as { structured: { skillSelection: { skillIds: string[] } } };
  forged.structured.skillSelection.skillIds.push("kubernetes");
  assert.throws(() => validateAgentResult(forged, context), /Kubernetes cannot be used/);
  // An edit pass may not change the skills.
  const edited = JSON.parse(JSON.stringify(checked)) as { structured: { skillSelection: { skillIds: string[] } }; selectedBullets: unknown[] };
  edited.structured.skillSelection.skillIds = ["python"];
  assert.throws(() => validateAgentResult({ ...edited, edits: [] }, { ...context, stage: "edit", parent: { structured: checked.structured, selectedBullets: checked.selectedBullets } }), /keep the assembled skills/);
});

test("skills are reviewed as profile revisions, listed at the top of the library file, and round-trip", (t) => {
  const f = fixture(t);
  const file = new LibraryFile(f.library, fs.mkdtempSync(path.join(os.tmpdir(), "jobs-skills-file-")), () => NOW);
  t.after(() => fs.rmSync(path.dirname(file.path), { recursive: true, force: true }));
  file.write();
  const written = JSON.parse(fs.readFileSync(file.path, "utf8")) as { profiles: { data: Record<string, unknown> }[]; skills: { name: string }[] };
  assert.equal(written.profiles[0]!.data["skills"], undefined, "skills are not repeated inside the profile");
  assert.equal(written.skills.length, skills.length);
  // A suggestion waits for review; approving it is a new revision with the bullets carried.
  const suggested = reviewSkill(f.library, "primary", { suggest: { name: "WebSockets", category: "Frameworks & APIs", evidence: "Seen in b-flask" } });
  assert.equal(suggested.data.skills!.at(-1)!.status, "suggested");
  const approved = reviewSkill(f.library, "primary", { skillId: "websockets", status: "approved", interviewReadiness: "ready", targets: ["software"] });
  assert.equal(approved.revision, suggested.revision + 1);
  assert.equal(f.library.bullets(approved.id).length, 2, "bullets carried forward");
  file.write();
  // Pasted back unchanged: nothing new is recorded.
  const before = f.library.latestProfile("primary")!.revision;
  assert.equal(file.sync({ force: true }).state, "synced");
  assert.equal(f.library.latestProfile("primary")!.revision, before);
  // Edited in the file (as after an LLM pass): a new revision with the new list.
  const edited = JSON.parse(fs.readFileSync(file.path, "utf8")) as { skills: Record<string, unknown>[] };
  edited.skills.push({ name: "Node.js", category: "Frameworks & APIs", targets: ["software"], interviewReadiness: "ready" });
  fs.writeFileSync(file.path, JSON.stringify(edited));
  assert.equal(file.sync({ force: true }).state, "synced");
  assert.ok(f.library.latestProfile("primary")!.data.skills!.some(skill => skill.name === "Node.js"));
});

test("lines hide empty categories, keep names unique and the order chosen", () => {
  const entry = (skillId: string, name: string, category: string) => ({ skillId, name, category, targets: ["software"], interviewReadiness: "ready", aliases: [], status: "approved" as const, evidence: null });
  assert.deepEqual(skillLines([entry("git", "Git", "Databases & Tools"), entry("go", "Go", "Languages"), entry("rust", "Rust", "Languages"), entry("other", "Terraform", "Cloud")]),
    [{ category: "Languages", names: ["Go", "Rust"] }, { category: "Databases & Tools", names: ["Git"] }, { category: "Cloud", names: ["Terraform"] }]);
  const ranked = rankSkills([entry("go", "Go", "Languages"), entry("cobol", "COBOL", "Languages")], { title: "Go engineer", descriptionText: "" }, { bullets: [], projects: [] });
  assert.deepEqual(autoSkills(ranked), ["go", "cobol"], "an unmatched skill only fills a short line");
  assert.equal(renderText({ jobSnapshotId: "s", profileRevisionId: "p", templateRevisionId: "t", heading: { name: "Ada", contact: [] }, missing: [],
    sections: [{ id: "skills", title: "Skills", lines: ["Languages: Go"], skills: [{ category: "Languages", names: ["Go"] }] }] }), "Ada\n\nSKILLS\nLanguages: Go\n");
});
