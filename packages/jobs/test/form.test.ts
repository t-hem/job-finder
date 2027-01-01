import assert from "node:assert/strict";
import test from "node:test";
import { createApplicationAdapter, type FormField, type FormInspection, type FormSession, type ObservedForm } from "../src/adapters/application.js";

const fields: FormField[] = [
  { name: "name", label: "Name", type: "text", required: true },
  { name: "resume", label: "Resume", type: "file", required: true },
  { name: "workAuth", label: "Work authorization", type: "select", required: true, options: ["yes", "no"] },
  { name: "remote", label: "Remote", type: "checkbox", required: false },
];

class FakeSession implements FormSession {
  opened: string | null = null;
  fills: [string, string][] = [];
  uploads: [string, string][] = [];
  previews = 0;
  closed = false;
  constructor(private readonly options: { captcha?: boolean; forbidden?: boolean; preview?: boolean } = {}) {}
  async open(url: string): Promise<FormInspection & { pageUrl: string }> {
    this.opened = url;
    return { formUrl: url, finalUrl: url, pageUrl: url, fields, captcha: this.options.captcha === true, automationForbidden: this.options.forbidden === true };
  }
  async fill(field: string, value: string): Promise<void> { this.fills.push([field, value]); }
  async uploadFile(field: string, filePath: string): Promise<void> { this.uploads.push([field, filePath]); }
  async observe(): Promise<ObservedForm> {
    return { finalUrl: "u", filled: this.fills.map(([field, value]) => ({ field, value })),
      uploads: this.uploads.map(([field]) => ({ field, fileName: "resume-1.txt", sizeBytes: 11 })) };
  }
  async clickPreview(): Promise<boolean> { this.previews++; return this.options.preview !== false; }
  async submitForm() { return { finalUrl: "u", confirmationText: "Submitted", externalId: "REF-1", result: "submitted" }; }
  async screenshot() { return new Uint8Array(Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPreceipt")); }
  async close(): Promise<void> { this.closed = true; }
}

const adapter = createApplicationAdapter("fixture-form");
const context = (session?: FormSession) => ({ http: { async get() { throw new Error("no network"); } }, allowPrivate: false, session });
const file = { field: "resume", hash: "b".repeat(64), filename: "resume-1.txt", mimeType: "text/plain", localPath: "/tmp/resume-1.txt" };

test("the browser-backed adapter requires a session and honours the site's own flags", async () => {
  await assert.rejects(() => adapter.inspect("https://forms.example/apply", context()), /supervised browser session/);
  const session = new FakeSession({ captcha: true });
  const inspection = await adapter.inspect("https://forms.example/apply", context(session));
  assert.equal(session.opened, "https://forms.example/apply");
  assert.equal(inspection.captcha, true);
  assert.equal(inspection.fields.length, 4);
  assert.equal((await adapter.inspect("https://forms.example/apply", context(new FakeSession({ forbidden: true })))).automationForbidden, true);
});

test("preparing fills the form, uploads the exact file, and only previews", async () => {
  const session = new FakeSession();
  const inspection = await adapter.inspect("https://forms.example/apply", context(session));
  const prepared = await adapter.prepare({ inspection, answers: { name: "Ada", workAuth: "yes", remote: "true" }, resume: file }, context(session));
  assert.deepEqual(prepared.missing, []);
  assert.deepEqual(session.uploads, [["resume", "/tmp/resume-1.txt"]], "the real artifact path is handed to the browser");
  assert.deepEqual(session.fills, [["name", "Ada"], ["workAuth", "yes"], ["remote", "true"]]);
  assert.equal(session.previews, 1);
  // Evidence is what the page shows after filling, and it keeps the exact artifact hash.
  assert.deepEqual(prepared.filled.map(f => f.field).sort(), ["name", "remote", "workAuth"]);
  assert.equal(prepared.uploads[0]!.hash, file.hash);
});

test("a checkbox is filled with the operator's answer, never ticked by default", async () => {
  const consent: FormField = { name: "consent", label: "I agree", type: "checkbox", required: true };
  const withConsent = [...fields, consent];
  const inspection = { formUrl: "u", finalUrl: "u", fields: withConsent, captcha: false, automationForbidden: false };
  const answers = { name: "Ada", workAuth: "yes", consent: "yes" };

  const declined = new FakeSession();
  const prepared = await adapter.prepare({ inspection, answers: { ...answers, remote: "no" }, resume: file }, context(declined));
  assert.deepEqual(declined.fills.find(([field]) => field === "remote"), ["remote", "false"], "an answer of no must leave the box unticked");
  assert.deepEqual(declined.fills.find(([field]) => field === "consent"), ["consent", "true"]);
  assert.deepEqual(prepared.missing, []);

  const unreadable = await adapter.prepare({ inspection, answers: { ...answers, remote: "sometimes" }, resume: file }, context(new FakeSession()));
  assert.deepEqual(unreadable.missing, ["remote"], "a value that is not a yes/no is not guessed");
  const refused = await adapter.prepare({ inspection, answers: { ...answers, consent: "no" }, resume: file }, context(new FakeSession()));
  assert.deepEqual(refused.missing, ["consent"], "a required box answered no cannot make a valid form");

  const fixture = createApplicationAdapter("fixture", { fields: withConsent });
  const offline = await fixture.prepare({ inspection, answers: { ...answers, remote: "No" }, resume: file }, context());
  assert.deepEqual(offline.filled.find(entry => entry.field === "remote"), { field: "remote", value: "false" });
});

test("a lone box answered with its one option as a list is ticked; an empty list or a broken one is not", async () => {
  // The page reads Greenhouse's "Acknowledge/Confirm" as one checkbox; the answer bank holds a list.
  const ack: FormField = { name: "question_1[]", label: "I acknowledge the privacy notice", type: "checkbox", required: true };
  const withAck = [...fields, ack];
  const inspection = { formUrl: "u", finalUrl: "u", fields: withAck, captcha: false, automationForbidden: false };
  const answers = { name: "Ada", workAuth: "yes", remote: "no" };

  const ticked = new FakeSession();
  const prepared = await adapter.prepare({ inspection, answers: { ...answers, "question_1[]": JSON.stringify(["Acknowledge/Confirm"]) }, resume: file }, context(ticked));
  assert.deepEqual(ticked.fills.find(([field]) => field === "question_1[]"), ["question_1[]", "true"], "the one option chosen ticks the box");
  assert.deepEqual(prepared.missing, []);

  const empty = await adapter.prepare({ inspection, answers: { ...answers, "question_1[]": "[]" }, resume: file }, context(new FakeSession()));
  assert.deepEqual(empty.missing, ["question_1[]"], "nothing chosen leaves a required box unfilled");
  const broken = await adapter.prepare({ inspection, answers: { ...answers, "question_1[]": "[not json" }, resume: file }, context(new FakeSession()));
  assert.deepEqual(broken.missing, ["question_1[]"], "a list that does not parse is refused, not guessed");
});

test("an unfillable required field never triggers a preview", async () => {
  const session = new FakeSession();
  const inspection = await adapter.inspect("https://forms.example/apply", context(session));
  const prepared = await adapter.prepare({ inspection, answers: { name: "Ada", workAuth: "maybe" }, resume: file }, context(session));
  assert.deepEqual(prepared.missing, ["workAuth"], "a value outside the select options is a mismatch, not a guess");
  assert.equal(session.previews, 0, "a partial form must never be sent to the site");
});

test("a form without a preview control is still prepared, not submitted", async () => {
  const session = new FakeSession({ preview: false });
  const inspection = await adapter.inspect("https://forms.example/apply", context(session));
  const prepared = await adapter.prepare({ inspection, answers: { name: "Ada", workAuth: "yes" }, resume: file }, context(session));
  assert.deepEqual(prepared.missing, []);
  assert.equal(session.previews, 1);
});

test("the résumé goes in a form's only general file field, and is missing, not left out, when several could take it", async () => {
  const name: FormField = { name: "name", label: "Name", type: "text", required: true };
  const inspect = (files: FormField[]) => ({ formUrl: "u", finalUrl: "u", fields: [name, ...files], captcha: false, automationForbidden: false });
  const attachments: FormField = { name: "attachments", label: "Attachments", type: "file", required: false };
  const cover: FormField = { name: "cover", label: "Cover letter", type: "file", required: false };

  const lone = new FakeSession();
  const one = await adapter.prepare({ inspection: inspect([attachments, cover]), answers: { name: "Ada" }, resume: file }, context(lone));
  assert.deepEqual(one.missing, []);
  assert.deepEqual(lone.uploads, [["attachments", "/tmp/resume-1.txt"]], "the only file field not for something else takes the résumé");

  const unsure = new FakeSession();
  const other: FormField = { name: "other", label: "Other documents", type: "file", required: false };
  const two = await adapter.prepare({ inspection: inspect([attachments, other]), answers: { name: "Ada" }, resume: file }, context(unsure));
  assert.deepEqual(two.missing, [], "nothing required is missing");
  assert.deepEqual(two.resumeUnplaced?.sort(), ["attachments", "other"], "two candidates: the résumé is unplaced, and nothing is sent without it");
  await assert.rejects(adapter.submit({ attemptId: "a", formUrl: "u", idempotencyKey: "k", answers: { name: "Ada" }, resume: file },
    context(new (class extends FakeSession { override async open(url: string) { return { ...inspect([attachments, other]), pageUrl: url }; } })())),
    (error: unknown) => (error as { code?: string }).code === "resume_unplaced", "a send stops before pressing submit");
  assert.deepEqual(unsure.uploads, []);
  assert.equal(unsure.previews, 0);

  const coverOnly = new FakeSession();
  const none = await adapter.prepare({ inspection: inspect([cover]), answers: { name: "Ada" }, resume: file }, context(coverOnly));
  assert.deepEqual([none.missing, coverOnly.uploads], [[], []], "a cover letter field never takes the résumé");
});

test("a file field whose accept list refuses the résumé's type never takes it", async () => {
  const { acceptsFile } = await import("../src/adapters/application.js");
  const pdf = { mimeType: "application/pdf", filename: "resume.pdf" };
  const field = (accept?: string[]): FormField => ({ name: "f", label: "Upload", type: "file", required: false, ...(accept ? { accept } : {}) });
  assert.equal(acceptsFile(field(), pdf), true, "no accept list takes anything");
  assert.equal(acceptsFile(field([".pdf", ".docx"]), pdf), true);
  assert.equal(acceptsFile(field(["application/*"]), pdf), true);
  assert.equal(acceptsFile(field(["application/pdf"]), pdf), true);
  assert.equal(acceptsFile(field(["image/*"]), pdf), false);
  assert.equal(acceptsFile(field([".jpg", ".png"]), pdf), false);

  const name: FormField = { name: "name", label: "Name", type: "text", required: true };
  const upload: FormField = { name: "upload", label: "Upload", type: "file", required: true, accept: ["image/*"] };
  const session = new FakeSession();
  const prepared = await adapter.prepare({ inspection: { formUrl: "u", finalUrl: "u", fields: [name, upload], captcha: false, automationForbidden: false }, answers: { name: "Ada" }, resume: file }, context(session));
  assert.deepEqual(session.uploads, [], "a text résumé is not put in an images-only field");
  assert.deepEqual([prepared.missing, prepared.resumeUnplaced], [[], ["upload"]], "the résumé is unplaced, said plainly");
  assert.equal(session.previews, 0);

  const prepare = async (files: FormField[]) => {
    const s2 = new FakeSession();
    const out = await adapter.prepare({ inspection: { formUrl: "u", finalUrl: "u", fields: [name, ...files], captcha: false, automationForbidden: false }, answers: { name: "Ada" }, resume: file }, context(s2));
    return { out, s2 };
  };
  // A lone optional slot that refuses the résumé's type: not ready, not silently sent without it.
  const pdfOnly = await prepare([{ name: "attachments", label: "Attachments", type: "file", required: false, accept: ["application/pdf"] }]);
  assert.deepEqual([pdfOnly.out.resumeUnplaced, pdfOnly.s2.uploads, pdfOnly.s2.previews], [["attachments"], [], 0]);
  // A required candidate among several: the plain reason, not "required fields could not be filled".
  const several = await prepare([{ name: "a", label: "Attachments", type: "file", required: true }, { name: "b", label: "Other", type: "file", required: false }]);
  assert.deepEqual([several.out.missing, several.out.resumeUnplaced], [[], ["a", "b"]]);
  // A field named for the résumé that refuses its type does not take it; a fitting general field does.
  const named = await prepare([{ name: "resume", label: "Resume", type: "file", required: true, accept: ["application/pdf"] }, { name: "extra", label: "Attachments", type: "file", required: false }]);
  assert.deepEqual([named.s2.uploads, named.out.resumeUnplaced], [[["extra", "/tmp/resume-1.txt"]], undefined]);
});

test("what the site answered after submit: only posts to the form's own site, bodies cut short and emails masked", async () => {
  const { SiteAnswers } = await import("../src/form.js");
  const { unconfirmedDetail } = await import("../src/adapters/application.js");
  const heard = new SiteAnswers(["https://jobs.ashbyhq.com/acme/123/application", "about:blank"]);
  const response = (method: string, url: string, status: number, body: string) =>
    ({ url: () => url, status: () => status, text: async () => body, request: () => ({ method: () => method }) });
  heard.listener(response("GET", "https://jobs.ashbyhq.com/api/x", 200, "page"));
  heard.listener(response("POST", "https://analytics.example.com/collect", 204, ""));
  heard.listener(response("POST", "https://api.ashbyhq.com/graphql?op=Submit", 200, `{"errors":[{"message":"Flagged as spam"}],\n "email":"ada@example.test"}`));
  heard.listener(response("POST", "https://jobs.ashbyhq.com/api/long", 200, "x".repeat(400)));
  const said = await heard.read();
  assert.deepEqual(said.map(line => line.split(" → ")[0]), ["POST api.ashbyhq.com/graphql?op=Submit", "POST jobs.ashbyhq.com/api/long"]);
  assert.equal(said[0], `POST api.ashbyhq.com/graphql?op=Submit → 200: {"errors":[{"message":"Flagged as spam"}], "email":"[email]"}`);
  assert.ok(said[1].endsWith("x…") && said[1].length < 360);
  assert.match(unconfirmedDetail({ finalUrl: "", confirmationText: null, externalId: null, result: null, answered: said }), /^\. Submit was pressed; the site answered: POST api/);
  assert.match(unconfirmedDetail({ finalUrl: "", confirmationText: null, externalId: null, result: null, answered: [] }), /no post to the form's own site was seen/);
  // The latest are kept, so the submit's answer is not crowded out by earlier chatter; a form's action host is watched too.
  const busy = new SiteAnswers(["https://careers.acme.com/jobs/1", "https://webto.salesforce.com/servlet/WebToLead"]);
  for (let beat = 0; beat < 8; beat++) busy.listener(response("POST", "https://careers.acme.com/api/heartbeat", 204, ""));
  busy.listener(response("POST", "https://webto.salesforce.com/servlet/WebToLead", 200, "Success"));
  const kept = await busy.read();
  assert.equal(kept[0], "(3 earlier left out)");
  assert.equal(kept.at(-1), "POST webto.salesforce.com/servlet/WebToLead → 200: Success");
  assert.equal(unconfirmedDetail({ finalUrl: "", confirmationText: null, externalId: null, result: null }), "");
});
