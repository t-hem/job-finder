import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import puppeteer from "puppeteer-core";
import { AppError } from "./errors.js";
import { CHROME_ARGS } from "./browser.js";
import { hashKey } from "./texts.js";
import { linkText, type ExperienceGroup, type StructuredResume } from "./resume.js";

/**
 * The résumé as a document: the structured résumé laid out as a one-column page (name and
 * contact at the top, ruled section headings, entries with their dates on the right, bullets
 * grouped under each employer or project) and printed to PDF by headless Chrome.
 *
 * A PDF is made once per résumé text, layout version and link targets (see `layoutKey`) and
 * stored in `resume_files`, keyed by the SHA-256 of its bytes, so a send uploads exactly the file
 * the review was made with.
 */
export const RESUME_LAYOUT = "pdf-7";
export const PDF_MIME = "application/pdf";

const escape = (text: string): string => text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/**
 * Where a link goes: the approved address itself (a bare "github.com/…" gets https://), only for
 * http and https, with no spaces or control characters; null leaves it as plain text.
 */
export function linkTarget(value: string): string | null {
  const text = value.trim();
  if (!text || /[\s\u0000-\u001f\u007f<>"]/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : /^[a-z0-9-]+(\.[a-z0-9-]+)+(?::\d+)?(\/|$)/i.test(text) ? `https://${text}` : null;
  if (!withScheme) return null;
  try {
    const url = new URL(withScheme);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname.includes(".") || url.username || url.password) return null;
    // The address as approved (path and case kept), not the URL parser's rewrite of it.
    return withScheme;
  } catch { return null; }
}
/** The compact text shown, linked to the full address when that is a safe web link. */
function linked(value: string, cssClass = ""): string {
  const target = linkTarget(value);
  const shown = escape(linkText(value));
  return target ? `<a href="${escape(target)}"${cssClass ? ` class="${cssClass}"` : ""}>${shown}</a>` : cssClass ? `<span class="${cssClass}">${shown}</span>` : shown;
}

/**
 * What a stored PDF is keyed by besides the résumé's text: the layout version, and the link
 * targets, since the text shows links shortened and two targets can print the same.
 */
export function layoutKey(resume: StructuredResume): string {
  const targets = [...resume.heading.contact, ...resume.sections.flatMap(section => (section.groups ?? []).map(group => group.link ?? ""))]
    .map(value => linkTarget(value)).filter((target): target is string => target !== null);
  return targets.length ? `${RESUME_LAYOUT}:${createHash("sha256").update(JSON.stringify(targets)).digest("hex").slice(0, 16)}` : RESUME_LAYOUT;
}

/** A date, a date range or "Present": what goes on the right of an entry. */
const DATE = /\b(19|20)\d{2}\b|\bpresent\b/i;

/** "Org — Role | Place | Sep 2021–Apr 2024" as a row: bold organisation, role, place, dates on the right. */
function entry(line: string): string {
  const parts = line.split(/\s+\|\s+/).map(part => part.trim()).filter(Boolean);
  let dates = parts.length > 1 && DATE.test(parts[parts.length - 1]!) ? parts.pop()! : null;
  // "Feb 2018–Jan 2021; contracted to …": the dates stay on the right, the note joins the place.
  if (dates?.includes(";")) { const [range, ...note] = dates.split(/;\s*/); dates = range!; parts.push(note.join("; ")); }
  const [first = "", ...rest] = parts;
  const dash = first.split(/\s+[—–]\s+/);
  const title = dash.length > 1 ? `<strong>${escape(dash[0]!)}</strong> <span class="role">— ${escape(dash.slice(1).join(" — "))}</span>` : `<strong>${escape(first)}</strong>`;
  const place = rest.length ? ` <span class="place">· ${escape(rest.join(" · "))}</span>` : "";
  return `<div class="entry"><div class="what">${title}${place}</div>${dates ? `<div class="when">${escape(dates)}</div>` : ""}</div>`;
}

/**
 * An engagement or project. An engagement: the name and place, one row per position with its
 * dates on the right, then its context. A project: the name (with a status such as "in
 * development") and its public link on the right, then its summary and technologies. The
 * heading and the first bullet are kept together on a page; the rest may flow on.
 */
function group(entryGroup: ExperienceGroup, items: string[], lead = ""): string {
  const head: string[] = [];
  const [only] = entryGroup.positions;
  if (entryGroup.kind === "project") {
    const status = entryGroup.status ? ` <span class="role">(${escape(entryGroup.status)})</span>` : "";
    // On the right: the public link and, when you gave them, the dates.
    const right = [entryGroup.link ? linked(entryGroup.link) : null, entryGroup.dates ? escape(entryGroup.dates) : null].filter(Boolean).join(" | ");
    const link = right ? `<div class="when link">${right}</div>` : "";
    head.push(`<div class="entry org"><div class="what"><strong>${escape(entryGroup.name)}</strong>${status}</div>${link}</div>`);
  } else if (!entryGroup.location && entryGroup.positions.length === 1 && !only!.dates) {
    // A legacy project group: one undated role reads as one line.
    head.push(`<div class="org"><strong>${escape(entryGroup.name)}</strong> <span class="role">— ${escape(only!.title)}</span></div>`);
  } else {
    if (entryGroup.name) head.push(`<div class="org"><strong>${escape(entryGroup.name)}</strong>${entryGroup.location ? ` <span class="place">— ${escape(entryGroup.location)}</span>` : ""}</div>`);
    for (const position of entryGroup.positions)
      head.push(`<div class="entry position"><div class="what">${escape(position.title)}</div>${position.dates ? `<div class="when">${escape(position.dates)}</div>` : ""}</div>`);
  }
  if (entryGroup.note) head.push(`<p class="note">${escape(entryGroup.note)}</p>`);
  if (entryGroup.summary) head.push(`<p class="summary">${escape(entryGroup.summary)}</p>`);
  if (entryGroup.technologies?.length) head.push(`<p class="tech">Technologies: ${escape(entryGroup.technologies.join(", "))}</p>`);
  const [first, ...rest] = items;
  const kept = `<div class="keep">${lead}${head.join("")}${first !== undefined ? `<ul><li>${escape(first)}</li></ul>` : ""}</div>`;
  return `<div class="group">${kept}${rest.length ? `<ul class="more">${rest.map(text => `<li>${escape(text)}</li>`).join("")}</ul>` : ""}</div>`;
}


/** The résumé as a self-contained HTML page (no scripts, no external resources). */
export function resumeHtml(resume: StructuredResume): string {
  const body: string[] = [];
  body.push(`<header><h1>${escape(resume.heading.name)}</h1>`);
  if (resume.heading.contact.length) body.push(`<div class="contact">${resume.heading.contact.map(value => `<span>${linked(value)}</span>`).join('<span class="sep">|</span>')}</div>`);
  body.push("</header>");
  for (const section of resume.sections) {
    if (!section.lines.length && !section.groups?.length) continue;
    // A section heading never ends a page: it is kept with the section's first block.
    const title = `<h2>${escape(section.title)}</h2>`;
    const blocks: string[] = [];
    body.push("<section>");
    if (section.groups) {
      section.groups.forEach((entryGroup, index) => body.push(group(entryGroup, entryGroup.items.map(item => section.items![item]!.text), index === 0 ? title : "")));
    } else if (section.items?.length) {
      // The heading, the first entry's header and its first bullet are kept together.
      body.push('<div class="keep">', title);
      let header: string | null | undefined;
      let open = false, continuing = false;
      section.items.forEach((item, index) => {
        if (item.header !== header || !open) {
          if (open) body.push("</ul>");
          // After the kept block, the same entry's bullets carry on without its header again.
          if (!(continuing && item.header === header)) {
            if (item.header) body.push(entry(item.header));
            if (item.header && item.summary) body.push(`<p class="summary">${escape(item.summary)}</p>`);
          }
          // The same entry's bullets after the kept block carry on without a gap at the seam.
          body.push(continuing && item.header === header ? '<ul class="more">' : "<ul>");
          open = true;
          continuing = false;
          header = item.header;
        }
        body.push(`<li>${escape(item.text)}</li>`);
        if (index === 0) { body.push("</ul></div>"); open = false; continuing = true; }
      });
      if (open) body.push("</ul>");
    } else if (section.skills) {
      // Chosen skills: one compact line per category, the category in bold.
      blocks.push(`<div class="skills">${section.skills.map(line => `<p><strong>${escape(line.category)}:</strong> ${escape(line.names.join(", "))}</p>`).join("")}</div>`);
    } else if (section.lines.length === 1 && !section.lines[0]!.includes(" | ")) {
      blocks.push(`<p>${escape(section.lines[0]!)}</p>`);
    } else if (section.lines.every(line => line.includes(" | ") || DATE.test(line))) {
      // Employment, education, certifications: one entry per line.
      for (const line of section.lines) blocks.push(entry(line));
    } else if (section.lines.every(line => line.length <= 40)) {
      // Short values (skills listed one by one) read as one line, not a long list.
      blocks.push(`<p>${section.lines.map(escape).join(" · ")}</p>`);
    } else {
      blocks.push(`<ul>${section.lines.map(line => `<li>${escape(line)}</li>`).join("")}</ul>`);
    }
    if (blocks.length) body.push(`<div class="keep">${title}${blocks[0]}</div>`, ...blocks.slice(1));
    body.push("</section>");
  }
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escape(resume.heading.name)} — Résumé</title><style>
@page { size: Letter; margin: 0.55in 0.6in; }
* { box-sizing: border-box; }
body { margin: 0; font-family: "Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif; font-size: 10pt; line-height: 1.32; color: #1a1a1a; }
header { text-align: center; margin-bottom: 6pt; }
h1 { font-size: 20pt; font-weight: 700; letter-spacing: 0.5pt; margin: 0 0 3pt; }
.contact { font-size: 9pt; color: #333; }
.contact .sep { color: #999; margin: 0 6pt; }
section { margin-top: 9pt; }
h2 { font-size: 10.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 1pt; color: #1f3a5f; border-bottom: 0.75pt solid #1f3a5f; padding-bottom: 1.5pt; margin: 0 0 4pt; }
p { margin: 0 0 3pt; }
.entry { display: flex; justify-content: space-between; align-items: baseline; gap: 12pt; margin-top: 4pt; break-after: avoid; page-break-after: avoid; }
.entry .role { font-weight: 400; }
.entry .place { color: #444; }
.entry .when { white-space: nowrap; color: #333; font-size: 9.5pt; }
.summary { font-style: italic; color: #333; margin: 1pt 0 1pt; }
.group { margin-top: 6pt; }
.group:first-of-type { margin-top: 2pt; }
.org { font-size: 10.5pt; break-after: avoid; page-break-after: avoid; }
.org .place, .org .role { font-weight: 400; color: #333; }
.entry.position { margin-top: 1pt; }
.entry.position .what { font-style: italic; }
.note { color: #444; font-size: 9.5pt; margin: 1pt 0 1pt; }
.tech { color: #333; font-size: 9.5pt; margin: 1pt 0 1pt; }
.entry.org { margin-top: 0; }
.when.link { font-size: 9pt; color: #1f3a5f; }
a { color: inherit; text-decoration: none; }
.skills p { margin: 0 0 1.5pt; }
.keep { break-inside: avoid; page-break-inside: avoid; }
.keep ul { margin-bottom: 0; }
ul.more { margin-top: 0; }
ul { margin: 2pt 0 2pt; padding-left: 14pt; }
li { margin: 0 0 2pt; break-inside: avoid; page-break-inside: avoid; }
</style></head><body>${body.join("\n")}</body></html>`;
}

/** The file name a site receives: "First-Last-Resume.pdf". */
export function resumeFileName(name: string): string {
  const base = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${base || "Resume"}${base ? "-Resume" : ""}.pdf`;
}

/** HTML in, PDF bytes out. A real headless Chrome in the service; a fake in unit tests. */
export type PdfPrinter = (html: string) => Promise<Buffer>;

/** Prints with a short-lived headless Chrome (printing to PDF needs headless), offline and without scripts. */
export function chromePrinter(executablePath: string): PdfPrinter {
  return async html => {
    const browser = await puppeteer.launch({ executablePath, headless: true, args: [...CHROME_ARGS, "--disable-gpu"] });
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      // The page is self-contained: anything it would fetch is refused.
      page.on("request", request => { if (request.url().startsWith("data:") || request.url() === "about:blank") void request.continue(); else void request.abort(); });
      await page.setContent(html, { waitUntil: "load" });
      return Buffer.from(await page.pdf({ format: "letter", printBackground: true, preferCSSPageSize: true }));
    } finally { await browser.close(); }
  };
}

export type ResumeFile = { hash: string; bytes: Buffer; filename: string; mimeType: string };
const isPdf = (bytes: Uint8Array) => Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";

export class ResumeFiles {
  constructor(private readonly db: DatabaseSync, private readonly printer: PdfPrinter | null, private readonly now: () => number = Date.now) {}

  /** Whether PDFs can be made here (a browser is configured). */
  get available(): boolean { return this.printer !== null; }

  /** The stored file, verified against its hash, or null. */
  get(hash: string): ResumeFile | null {
    const row = this.db.prepare("SELECT file,filename,mime_type FROM resume_files WHERE hash=?").get(hashKey(hash)) as { file: Uint8Array; filename: string; mime_type: string } | undefined;
    if (!row) return null;
    const bytes = Buffer.from(row.file);
    if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new AppError("resume_file_corrupt", `Résumé file ${hash} does not match its hash`, 500);
    return { hash, bytes, filename: row.filename, mimeType: row.mime_type };
  }

  /** The PDF of a stored résumé version: the one already made for its text and layout, else a new one. */
  async forResume(resumeVersionId: string): Promise<ResumeFile> {
    const row = this.db.prepare("SELECT lower(hex(text_hash)) AS text_hash, source_json FROM resume_versions WHERE id=?").get(resumeVersionId) as { text_hash: string; source_json: string } | undefined;
    if (!row) throw new AppError("resume_missing", "Résumé version not found", 404);
    const structured = JSON.parse(row.source_json) as StructuredResume;
    const layout = layoutKey(structured);
    const existing = this.db.prepare("SELECT lower(hex(hash)) AS hash FROM resume_files WHERE text_hash=? AND layout=? ORDER BY created_at LIMIT 1")
      .get(hashKey(row.text_hash), layout) as { hash: string } | undefined;
    if (existing) return this.get(existing.hash)!;
    if (!this.printer) throw new AppError("browser_unavailable", "No browser is configured to make a PDF résumé", 409);
    const bytes = await this.printer(resumeHtml(structured));
    if (!isPdf(bytes)) throw new AppError("resume_render_failed", "The résumé did not print as a PDF", 500);
    const key = createHash("sha256").update(bytes).digest();
    const filename = resumeFileName(structured.heading.name);
    this.db.prepare("INSERT INTO resume_files(hash,text_hash,layout,filename,mime_type,file,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(hash) DO NOTHING")
      .run(key, hashKey(row.text_hash), layout, filename, PDF_MIME, bytes, new Date(this.now()).toISOString());
    // Two concurrent renders of the same text both store; the first one made is the one used.
    const first = this.db.prepare("SELECT lower(hex(hash)) AS hash FROM resume_files WHERE text_hash=? AND layout=? ORDER BY created_at, rowid LIMIT 1")
      .get(hashKey(row.text_hash), layout) as { hash: string };
    return this.get(first.hash)!;
  }
}
