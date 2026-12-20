import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library, validateProfileData } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { ResumeRenderer, sentences } from "../src/resume.js";
import { resumeHtml } from "../src/resume-pdf.js";

/**
 * Project selection, summaries and dates against a synthetic library: one runtime-like project
 * with near-duplicate bullets and figures, one session-manager project, one with a private name.
 */
const NOW = 1_800_000_000_000;
const project = (name: string) => ({ kind: "project", employer: null, project: name, role: "Independent project", startDate: null, endDate: null, targets: ["ai"], interviewReadiness: "ready" });
const POSTING = "Autonomy Engineer, rapid prototyping. Build autonomous agents end to end: event-driven architecture, semantic memory, low latency inference, operating at scale. "
  + "Integrate APIs across distributed services and keep sessions continuous.";

function fixture(t: TestContext, projects: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-projects-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const library = new Library(store.db, () => NOW), postings = new Postings(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Autonomy Engineer", originalUrl: "https://acme.example/2", descriptionText: POSTING, provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: POSTING,
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Sam Example" }, suggestions: [], projects,
    facts: [{ key: "summary_ai", value: "Engineer.", verified: true }, { key: "project_summary:Atlas", value: "Fact summary of Atlas. Second. Third.", verified: true },
      { key: "project_summary:Ledger", value: "A ledger tool. It balances.", verified: true }] } });
  library.addBullets({ profileRevisionId: profile.id, bullets: [
    // Library order is the operator's order within a project.
    { bulletId: "atlas-arch", prose: "Atlas — Replaced a sequential pipeline with an event-driven architecture of reusable stages.", tags: ["architecture", "event-driven", "autonomous"], filters: project("Atlas") },
    { bulletId: "atlas-arch-again", prose: "Atlas — Rebuilt the sequential pipeline as reusable event-driven stages for the agent architecture.", tags: ["architecture", "event-driven", "autonomous"], filters: project("Atlas") },
    { bulletId: "atlas-memory", prose: "Atlas — Designed semantic memory combining vector retrieval and recency.", tags: ["semantic memory", "memory"], filters: project("Atlas") },
    { bulletId: "atlas-latency", prose: "Atlas — Reduced median time to first token by 74% with prefix caching.", tags: ["latency", "inference"], filters: project("Atlas") },
    { bulletId: "atlas-scale", prose: "Atlas — Operated the autonomous runtime across 1,470 hours of testing.", tags: ["scale", "autonomous"], filters: project("Atlas") },
    { bulletId: "atlas-power", prose: "Atlas — Tuned GPU power limits.", tags: ["gpu"], filters: project("Atlas") },
    { bulletId: "board-distributed", prose: "Board — Connected a browser interface to a daemon on each of three machines.", tags: ["distributed"], filters: project("Board") },
    { bulletId: "board-api", prose: "Board — Built an API that lets other applications launch sessions.", tags: ["api", "apis"], filters: project("Board") },
    { bulletId: "board-continuity", prose: "Board — Moved control between desktop and mobile without interrupting sessions.", tags: ["sessions", "continuous"], filters: project("Board") },
    { bulletId: "board-theme", prose: "Board — Added a dark theme.", tags: ["ui"], filters: project("Board") },
    { bulletId: "ledger-sync", prose: "Ledger — Synced balances for the Hush tool.", tags: ["sync"], filters: project("Ledger") },
  ] });
  const template = library.addTemplate({ templateId: "ai", data: { name: "AI", target: "ai", sections: [
    { id: "summary", title: "Summary", type: "facts", factKeys: ["summary_ai"] },
    { id: "projects", title: "Independent Engineering Projects", type: "bullets", layout: "projects", limit: 15 }], bulletBudget: 15 } });
  const renderer = new ResumeRenderer(store.db, library, () => NOW);
  return renderer.buildFor({ jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: template.id });
}

const PROJECTS = [
  { name: "Atlas", summary: "An autonomous agent runtime. It plays games and talks. It also archives.", start: "2025-03", ongoing: true },
  { name: "Board", summary: "A web interface for agent sessions.", link: "https://github.com/example/board", start: "2025-06", end: "2025-11" },
  { name: "Ledger", summary: "Ledger, also known as Hush, keeps accounts.", privateNames: ["Hush"] },
];

test("automatic project bullets: direct evidence and concrete results, no repeats, the strongest first", (t) => {
  const built = fixture(t, PROJECTS);
  const section = built.structured.sections.find(entry => entry.id === "projects")!;
  const ids = (name: string) => { const group = section.groups!.find(entry => entry.name === name)!; return group.items.map(index => built.selectedBullets[index]!.bulletId); };
  const atlas = ids("Atlas");
  for (const wanted of ["atlas-scale", "atlas-arch", "atlas-memory", "atlas-latency"]) assert.ok(atlas.includes(wanted), `${wanted} is chosen for an autonomy posting`);
  assert.ok(!(atlas.includes("atlas-arch") && atlas.includes("atlas-arch-again")), "two bullets making the same point are not both chosen");
  assert.ok(!atlas.includes("atlas-power"), "a bullet matching nothing is not added past the minimum");
  assert.equal(atlas[0], "atlas-arch", "the bullet showing most of the posting leads");
  assert.deepEqual(ids("Board").sort(), ["board-api", "board-continuity", "board-distributed"], "distributed architecture, API integration, session continuity");
});

test("project summaries: the profile's first, two sentences at most, never one with a private name", (t) => {
  const built = fixture(t, PROJECTS);
  const groups = built.structured.sections.find(entry => entry.id === "projects")!.groups!;
  assert.equal(groups.find(group => group.name === "Atlas")!.summary, "An autonomous agent runtime. It plays games and talks.");
  assert.equal(groups.find(group => group.name === "Ledger")!.summary, "A ledger tool. It balances.", "falls back to the verified fact");
  assert.ok(built.structured.missing.some(line => /Ledger: its summary names Hush/.test(line)));
  assert.ok(built.structured.missing.some(line => /ledger-sync names Hush/.test(line)), "a bullet naming a private name is flagged for rewording");
  assert.equal(sentences("Uses e.g. 3.5 models. Second one! Third?", 2), "Uses e.g. 3.5 models. Second one!");
});

test("project dates print only when given; ongoing reads Present; status is separate", (t) => {
  const built = fixture(t, PROJECTS);
  const groups = built.structured.sections.find(entry => entry.id === "projects")!.groups!;
  assert.equal(groups.find(group => group.name === "Atlas")!.dates, "Mar 2025–Present");
  assert.equal(groups.find(group => group.name === "Board")!.dates, "Jun 2025–Nov 2025");
  assert.equal(groups.find(group => group.name === "Ledger")!.dates, null);
  assert.match(built.text, /^Board \| github\.com\/example\/board \| Jun 2025–Nov 2025$/m);
  assert.match(resumeHtml(built.structured), /github\.com\/example\/board<\/a> \| Jun 2025–Nov 2025/);
  const base = { contact: { name: "Sam" }, facts: [], suggestions: [] };
  for (const [projects, error] of [[[{ name: "A", start: "2025-03" }], /end, or "ongoing"/], [[{ name: "A", end: "2025-03" }], /without a start/],
    [[{ name: "A", start: "2025-03", end: "2025-04", ongoing: true }], /cannot be ongoing/], [[{ name: "A", start: "2025-05", end: "2025-04" }], /ends before/],
    [[{ name: "A", start: "March 2025", ongoing: true }], /YYYY-MM/]] as const)
    assert.throws(() => validateProfileData({ ...base, projects }), error);
  assert.deepEqual(validateProfileData({ ...base, projects: [{ name: "A", status: "in development", start: "2025-03", ongoing: true }] }).projects![0],
    { id: "a", name: "A", summary: null, technologies: [], link: null, status: "in development", start: "2025-03", ongoing: true });
});
