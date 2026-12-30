import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { LibraryFile, LIBRARY_FILE } from "../src/library-file.js";

const NOW = 1_800_000_000_000;
const project = { kind: "project", employer: null, project: "Orbit", role: "Independent project", targets: ["software", "ai"], interviewReadiness: "ready" };
const START = {
  schemaVersion: 1,
  profiles: [{ id: "p1", profileId: "primary", revision: 1, data: { contact: { name: "Sam Example", email: "sam@example.com", phone: null, location: "Springfield", links: [] },
    summary: null, facts: [{ key: "summary_ai", value: "Engineer building LLM systems.", verified: true }], suggestions: [] } }],
  bullets: [
    { id: "b1", bulletId: "orbit-cache", revision: 1, profileRevisionId: "p1", prose: "Orbit — Warmed the prefix cache.", tags: ["llm"], filters: project, evidence: { details: "x" } },
    { id: "b2", bulletId: "orbit-memory", revision: 1, profileRevisionId: "p1", prose: "Orbit — Built semantic memory.", tags: ["rag"], filters: project, evidence: {} },
  ],
  templates: [{ id: "t1", templateId: "ai", revision: 1, data: { name: "AI", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary_ai"] }] } }],
};

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-library-file-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const library = new Library(store.db, () => NOW);
  library.importAll(structuredClone(START));
  const file = new LibraryFile(library, dir, () => NOW);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, LIBRARY_FILE), "utf8"));
  const save = (value: unknown) => fs.writeFileSync(path.join(dir, LIBRARY_FILE), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  return { dir, library, file, read, save };
}

test("without a file one is written from the library, in an editable form without ids", (t) => {
  const { file, read, dir } = fixture(t);
  assert.equal(file.sync().state, "synced");
  const written = read();
  assert.deepEqual(Object.keys(written), ["schemaVersion", "profiles", "skills", "bullets", "templates"]);
  assert.equal(written.profiles[0].profileId, "primary");
  assert.equal(written.profiles[0].data.facts[0].value, "Engineer building LLM systems.");
  assert.equal(written.profiles[0].id, undefined);
  assert.deepEqual(written.bullets[0], { bulletId: "orbit-cache", prose: "Orbit — Warmed the prefix cache.", tags: ["llm"], filters: project, evidence: { details: "x" } });
  assert.equal(written.templates[0].templateId, "ai");
  assert.equal(fs.statSync(path.join(dir, LIBRARY_FILE)).mode & 0o777, 0o600, "personal data is private to its owner");
});

test("an edited file becomes new revisions of only what changed, and removed bullets are retired", (t) => {
  const { library, file, read, save } = fixture(t);
  file.sync();
  const before = library.latestProfile("primary")!;
  // An edited bullet keeps the profile revision; only that bullet gets a new revision.
  const edited = read();
  edited.bullets[0].prose = "Orbit — Warmed the prefix cache before each request.";
  save(edited);
  const status = file.sync();
  assert.equal(status.state, "synced");
  assert.deepEqual(status.lastApplied && { ...status.lastApplied, at: undefined }, { profiles: 0, bullets: 1, templates: 0, at: undefined });
  assert.equal(library.latestProfile("primary")!.id, before.id);
  const cache = library.bullets(before.id).find(bullet => bullet.bulletId === "orbit-cache")!;
  assert.equal(cache.revision, 2);
  assert.equal(library.bullets(before.id).find(bullet => bullet.bulletId === "orbit-memory")!.revision, 1, "an unchanged bullet is left alone");
  // The same file again changes nothing.
  assert.equal(file.sync({ force: true }).state, "synced");
  assert.equal(library.bullets(before.id).find(bullet => bullet.bulletId === "orbit-cache")!.revision, 2);
  // Dropping a bullet and changing a fact makes a new profile revision holding the file's set.
  const trimmed = read();
  trimmed.bullets = trimmed.bullets.filter((bullet: { bulletId: string }) => bullet.bulletId !== "orbit-memory");
  trimmed.profiles[0].data.facts.push({ key: "project_summary:Orbit", value: "A real-time agent platform.", verified: true });
  save(trimmed);
  assert.equal(file.sync().state, "synced");
  const after = library.latestProfile("primary")!;
  assert.notEqual(after.id, before.id);
  assert.deepEqual(library.bullets(after.id).map(bullet => bullet.bulletId), ["orbit-cache"]);
  assert.equal(library.bullets(after.id)[0]!.evidence && (library.bullets(after.id)[0]!.evidence as Record<string, unknown>)["details"], "x", "evidence is kept, not replaced");
  // A changed template becomes a new template revision.
  const retitled = read();
  retitled.templates[0].data.name = "AI Engineering";
  save(retitled);
  file.sync();
  assert.equal(library.templates()[0]!.data.name, "AI Engineering");
  assert.equal(library.templates()[0]!.revision, 2);
});

test("a broken file changes nothing and says why; an export with ids is read too", (t) => {
  const { library, file, save } = fixture(t);
  file.sync();
  const profile = library.latestProfile("primary")!.id;
  save("{ not json");
  const broken = file.sync();
  assert.equal(broken.state, "error");
  assert.match(broken.error!, /Not valid JSON/);
  save({ schemaVersion: 1, profiles: [{ profileId: "primary", data: START.profiles[0]!.data }], bullets: [{ bulletId: "orbit-cache", prose: "x", tags: [], filters: { kind: "project" } }], templates: START.templates });
  const invalid = file.sync();
  assert.equal(invalid.state, "error");
  assert.match(invalid.error!, /project bullet needs its project/);
  assert.equal(library.latestProfile("primary")!.id, profile, "nothing was recorded");
  for (const [label, value] of [["bullet", { ...START, bullets: [START.bullets[0], START.bullets[0]] }], ["template", { ...START, templates: [START.templates[0], START.templates[0]] }]] as const) {
    save(value);
    const duplicate = file.sync();
    assert.equal(duplicate.state, "error", `a repeated ${label} id is refused`);
    assert.match(duplicate.error!, /Duplicate (bulletId orbit-cache|templateId ai)/);
  }
  assert.equal(library.templates()[0]!.revision, 1);
  // The original export format (ids, revisions, profileRevisionId) is accepted as it is.
  const exported = structuredClone(START);
  exported.bullets[1]!.prose = "Orbit — Built semantic memory with consolidation.";
  save(exported);
  assert.equal(file.sync().state, "synced");
  assert.equal(library.bullets(profile).find(bullet => bullet.bulletId === "orbit-memory")!.prose, "Orbit — Built semantic memory with consolidation.");
});

test("an old export or library file with a template ordered 'as-listed' still loads: read as by relevance, with a warning in the file's status", (t) => {
  const { library, file, read, save } = fixture(t);
  const bullets = { id: "experience", title: "Experience", type: "bullets", limit: 3, order: "as-listed" };
  // A restore of an export from an earlier version: the whole import goes through.
  const restored = library.importAll({ ...structuredClone(START), templates: [{ id: "t2", templateId: "old", revision: 1, data: { name: "Old", sections: [bullets] } }] });
  assert.equal(restored.templates, 1);
  assert.ok(restored.warnings.some(warning => /Template old section 1 asked for order "as-listed".*restored as "most-relevant"/.test(warning)), JSON.stringify(restored.warnings));
  assert.equal((library.templates().find(entry => entry.templateId === "old")!.data.sections[0] as { order?: string }).order, "most-relevant");
  // The career library file: synced, and the status says what to change.
  file.sync();
  const edited = read();
  edited.templates.find((entry: { templateId: string }) => entry.templateId === "old").data.sections[0].order = "as-listed";
  save(edited);
  const status = file.sync();
  assert.equal(status.state, "synced");
  assert.ok(status.warnings.some(warning => /old section 1 asks for order "as-listed"/.test(warning)), JSON.stringify(status.warnings));
  assert.equal(library.templates().find(entry => entry.templateId === "old")!.revision, 1, "read as by relevance, it is the stored template unchanged");
  // An edit in the app rewrites the file from the library: the warning about the old file goes.
  file.write();
  assert.deepEqual(file.sync().warnings, []);
  // Typed in by hand through the template editor, it is refused.
  assert.throws(() => library.addTemplate({ templateId: "new", data: { name: "New", sections: [bullets] } }), /order can only be "most-relevant"/);
});
