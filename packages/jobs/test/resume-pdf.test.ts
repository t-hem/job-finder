import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { ResumeTexts, hashKey } from "../src/texts.js";
import { ResumeFiles, layoutKey, linkTarget, resumeFileName, resumeHtml } from "../src/resume-pdf.js";
import type { StructuredResume } from "../src/resume.js";

const NOW = 1_800_000_000_000;
const resume: StructuredResume = {
  jobSnapshotId: "s", profileRevisionId: "p", templateRevisionId: "t", target: "software",
  heading: { name: "Ada Lovelace", contact: ["ada@example.test", "https://www.github.com/ada-example/"] },
  sections: [
    { id: "summary", title: "Professional Summary", lines: ["Engineer who builds <reliable> systems."] },
    { id: "employment", title: "Employment History", lines: ["Analytical Engines — Software Engineer | London | Jan 2020–Present", "Babbage & Co — Engineer | Jan 2018–Dec 2019; contracted to Acme May 2018–Dec 2019"] },
    { id: "experience", title: "Experience & Accomplishments", lines: ["Analytical Engines — Cut latency 40%", "Analytical Engines — Wrote the scheduler", "Note project"],
      items: [
        { revisionId: "r1", bulletId: "b1", sourceId: "employer:ae", header: "Analytical Engines — Software Engineer | Jan 2020–Present", text: "Cut latency 40%" },
        { revisionId: "r2", bulletId: "b2", sourceId: "employer:ae", header: "Analytical Engines — Software Engineer | Jan 2020–Present", text: "Wrote the scheduler" },
        { revisionId: "r3", bulletId: "b3", sourceId: "project:notes", header: "Notes", summary: "A note-taking engine.", text: "Built it" },
      ] },
    { id: "empty", title: "Empty", lines: [] },
  ],
  missing: ["never printed"],
};

test("the résumé page: heading, ruled sections, entries with their dates, bullets grouped under each source", () => {
  const html = resumeHtml(resume);
  assert.match(html, /<h1>Ada Lovelace<\/h1>/);
  assert.match(html, /github\.com\/ada-example</, "links shown without scheme, www. or trailing slash");
  assert.match(html, /&lt;reliable&gt;/, "text is escaped");
  assert.ok(!html.includes("<reliable>"));
  assert.match(html, /<strong>Analytical Engines<\/strong> <span class="role">— Software Engineer<\/span> <span class="place">· London<\/span><\/div><div class="when">Jan 2020–Present<\/div>/);
  assert.match(html, /<span class="place">· contracted to Acme May 2018–Dec 2019<\/span><\/div><div class="when">Jan 2018–Dec 2019<\/div>/, "a note after the dates moves left");
  assert.equal(html.match(/<div class="when">Jan 2020–Present<\/div>/g)!.length, 2, "one header per employer in the bullet section, not one per bullet");
  // A section heading is kept with its first entry and first bullet, so it never ends a page alone.
  assert.match(html, /<section>\n<div class="keep">\n<h2>Experience &amp; Accomplishments<\/h2>\n<div class="entry">.*?\n<ul>\n<li>Cut latency 40%<\/li>\n<\/ul><\/div>\n<ul class="more">\n<li>Wrote the scheduler<\/li>/s);
  assert.ok(!/<ul>\n?<\/ul>/.test(html), "no empty list");
  assert.match(html, /<p class="summary">A note-taking engine\.<\/p><ul>|<p class="summary">A note-taking engine\.<\/p>\n<ul>/);
  assert.ok(!html.includes("Empty"), "an empty section is left out");
  assert.ok(!html.includes("never printed"), "omissions are for the operator only");
  assert.ok(!/<script/i.test(html));
});

test("the file name a site receives", () => {
  assert.equal(resumeFileName("Ada Lovelace"), "Ada-Lovelace-Resume.pdf");
  assert.equal(resumeFileName("José O'Neil"), "Jose-O-Neil-Resume.pdf");
  assert.equal(resumeFileName(""), "Resume.pdf");
});

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-pdf-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => NOW), library = new Library(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Engineer", originalUrl: "https://acme.example/1", descriptionText: "Body", provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Body",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada Lovelace" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  const hash = new ResumeTexts(store.db).put("resume text");
  for (const id of ["resume-1", "resume-2"]) store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES(?,?,?,?,NULL,NULL,'render',?,'[]','{}',?,?)`).run(id, snapshotId, profile.id, template.id, JSON.stringify(resume), hashKey(hash), new Date(NOW).toISOString());
  return store;
}

test("a PDF is made once per résumé text and layout, stored, and verified when read", async (t) => {
  const store = fixture(t);
  let printed = 0;
  const files = new ResumeFiles(store.db, async html => { printed++; return Buffer.from(`%PDF-1.7\n${html.length}`); }, () => NOW);
  const first = await files.forResume("resume-1");
  assert.equal(first.filename, "Ada-Lovelace-Resume.pdf");
  assert.equal(first.mimeType, "application/pdf");
  assert.equal((await files.forResume("resume-2")).hash, first.hash, "the same text reuses the stored file");
  assert.equal(printed, 1);
  assert.deepEqual(new ResumeFiles(store.db, null).get(first.hash)!.bytes, first.bytes, "readable without a browser");
  assert.throws(() => store.db.prepare("UPDATE resume_files SET filename='x'").run(), /immutable/);
  await assert.rejects(new ResumeFiles(store.db, async () => Buffer.from("not a pdf")).forResume("resume-1").then(() => { throw new Error("reused"); }), /reused/,
    "an existing file is used without printing again");
});

test("without a browser no PDF can be made, and a printer that returns something else is refused", async (t) => {
  const store = fixture(t);
  assert.equal(new ResumeFiles(store.db, null).available, false);
  await assert.rejects(new ResumeFiles(store.db, null).forResume("resume-1"), /No browser/);
  await assert.rejects(new ResumeFiles(store.db, async () => Buffer.from("<html>")).forResume("resume-1"), /did not print as a PDF/);
});

test("an experience section prints each employer's positions with dates on the right, its note, then its bullets", () => {
  const html = resumeHtml({ ...resume, sections: [{ id: "experience", title: "Professional Experience", lines: ["Built it", "Ran it"],
    items: [
      { revisionId: "r1", bulletId: "b1", sourceId: "employment:globex", header: null, text: "Built it" },
      { revisionId: "r2", bulletId: "b2", sourceId: "project:notes", header: null, text: "Ran it" },
    ],
    groups: [
      { sourceId: "employment:globex", name: "Globex", location: "Springfield", note: "Converted from contract to direct employment.", summary: null, items: [0],
        positions: [{ title: "Application Developer", dates: "Feb 2021–Sep 2021" }, { title: "Associate Engineer (Staffco contractor)", dates: "May 2018–Jan 2021" }] },
      { sourceId: null, name: "Initech", location: "Springfield", note: null, summary: null, items: [], positions: [{ title: "Engineer", dates: "Jan 2017–Jan 2018" }] },
      { sourceId: "project:notes", name: "Notes", location: null, note: null, summary: "A note-taking engine.", items: [1], positions: [{ title: "Independent project", dates: null }] },
    ] }] });
  assert.match(html, /<div class="org"><strong>Globex<\/strong> <span class="place">— Springfield<\/span><\/div><div class="entry position"><div class="what">Application Developer<\/div><div class="when">Feb 2021–Sep 2021<\/div><\/div><div class="entry position"><div class="what">Associate Engineer \(Staffco contractor\)<\/div><div class="when">May 2018–Jan 2021<\/div><\/div><p class="note">Converted from contract to direct employment\.<\/p><ul><li>Built it<\/li><\/ul>/);
  assert.match(html, /<strong>Initech<\/strong>.*Jan 2017–Jan 2018<\/div><\/div><\/div>/, "an employer with no bullets picked is still listed");
  assert.match(html, /<div class="org"><strong>Notes<\/strong> <span class="role">— Independent project<\/span><\/div><p class="summary">A note-taking engine\.<\/p><ul><li>Ran it<\/li><\/ul>/);
});

test("links show compactly and go to the full approved address; anything not a web link stays text", () => {
  assert.equal(linkTarget("https://www.github.com/Ada-Example/Engine"), "https://www.github.com/Ada-Example/Engine", "path, case and www. kept");
  assert.equal(linkTarget("github.com/Ada-Example"), "https://github.com/Ada-Example");
  for (const unsafe of ["javascript:alert(1)", "ftp://files.example.test/x", "ada@example.test", "555-0100", "London, UK", "https://user:pw@example.test", "https://exa mple.test", 'https://example.test/"><script>'])
    assert.equal(linkTarget(unsafe), null, unsafe);
  const projects: StructuredResume = { ...resume, heading: { name: "Ada", contact: ["ada@example.test", "https://www.github.com/Ada-Example/"] }, sections: [{ id: "projects", title: "Projects", lines: [],
    items: [{ revisionId: "r", bulletId: "b", sourceId: "project:engine", header: null, text: "Built it" }, { revisionId: "r2", bulletId: "b2", sourceId: "project:notes", header: null, text: "Ran it" }],
    groups: [{ kind: "project", sourceId: "project:engine", name: "Engine", location: null, note: null, summary: null, link: "https://engine.example.test/Docs?a=1&b=2", items: [0], positions: [] },
      { kind: "project", sourceId: "project:notes", name: "Notes", location: null, note: null, summary: null, link: "javascript:alert(1)", items: [1], positions: [] }] }] };
  const html = resumeHtml(projects);
  assert.match(html, /<a href="https:\/\/www\.github\.com\/Ada-Example\/">github\.com\/Ada-Example<\/a>/, "compact text, full destination");
  assert.match(html, /<a href="https:\/\/engine\.example\.test\/Docs\?a=1&amp;b=2">engine\.example\.test\/Docs\?a=1&amp;b=2<\/a>/, "escaped destination");
  assert.match(html, /<div class="when link">javascript:alert\(1\)<\/div>/, "an unsupported scheme is plain text");
  assert.ok(!html.includes('href="javascript'));
  assert.ok(!/<a [^>]*>ada@example\.test/.test(html), "an email address is not a web link");
  // Same visible text, different destination: a different stored file.
  const other: StructuredResume = { ...projects, heading: { ...projects.heading, contact: ["ada@example.test", "https://github.com/Ada-Example/"] } };
  assert.notEqual(layoutKey(other), layoutKey(projects));
  assert.equal(layoutKey({ ...resume, heading: { name: "Ada", contact: [] }, sections: [] }), "pdf-7");
});

test("a changed link target is a new PDF even when the text is the same", async (t) => {
  const store = fixture(t);
  let printed = 0;
  const files = new ResumeFiles(store.db, async html => { printed++; return Buffer.from(`%PDF-1.7\n${html}`); }, () => NOW);
  const first = await files.forResume("resume-1");
  const changed = { ...resume, heading: { ...resume.heading, contact: ["ada@example.test", "https://github.com/ada-example/"] } };
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    SELECT 'resume-3',job_snapshot_id,profile_revision_id,template_revision_id,NULL,NULL,phase,?,selected_bullets_json,edits_json,text_hash,created_at FROM resume_versions WHERE id='resume-1'`).run(JSON.stringify(changed));
  const second = await files.forResume("resume-3");
  assert.equal(printed, 2);
  assert.notEqual(second.hash, first.hash);
  assert.deepEqual(new ResumeFiles(store.db, null).get(first.hash)!.bytes, first.bytes, "the earlier file is kept byte for byte");
});
