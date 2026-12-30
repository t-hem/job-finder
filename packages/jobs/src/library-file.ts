import { logProblem } from "./journal.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { validateBullets, validateProfileData, validateTemplateData, type BulletRevision, type Library, type SkillEntry } from "./library.js";

/**
 * The career library as one editable JSON file beside the database: everything résumés are
 * built from (profile facts, bullets, templates), without ids, revisions or timestamps, so it
 * can be copied out, revised (by hand or with a model) and pasted back.
 *
 * The file is where you edit; the database keeps every revision. When the file changes, what
 * differs is recorded as new revisions (nothing is rewritten); a file that does not validate
 * changes nothing and is reported. Edits made in the app are written back to the file.
 */
export const LIBRARY_FILE = "career-library.json";

export type LibraryFileStatus = {
  path: string;
  state: "synced" | "error" | "not_loaded";
  error: string | null;
  /** When the file last validated and the library matched it. */
  syncedAt: string | null;
  /** What the last change to the file added to the library. */
  lastApplied: { profiles: number; bullets: number; templates: number; at: string } | null;
  /** Things in the library the file leaves out, which are kept as they are. */
  warnings: string[];
};

type EditableBullet = { profileId?: string; bulletId: string; prose: string; tags: string[]; filters: Record<string, unknown>; evidence: unknown };
/** A skill as the file lists it: like a bullet, top level, its profile named only when there are several. */
type EditableSkill = { profileId?: string } & SkillEntry;
export type EditableLibrary = {
  schemaVersion: 1;
  profiles: { profileId: string; data: unknown }[];
  bullets: EditableBullet[];
  skills: EditableSkill[];
  templates: { templateId: string; data: unknown }[];
};

/** Key order does not matter when comparing what the file says with what is stored. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}
const bulletBody = (bullet: { prose: string; tags: string[]; filters?: unknown; evidence?: unknown }): string =>
  canonical({ prose: bullet.prose, tags: bullet.tags, filters: bullet.filters ?? {}, evidence: bullet.evidence ?? {} });
const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("invalid_library_file", `${label} must be an object`);
  return value as Record<string, unknown>;
};
const list = (value: unknown, label: string): unknown[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AppError("invalid_library_file", `${label} must be a list`);
  return value;
};

export class LibraryFile {
  readonly path: string;
  #lastHash: string | null = null;
  #status: LibraryFileStatus;
  #watching = false;

  constructor(private readonly library: Library, dir: string, private readonly now: () => number = Date.now, private readonly readOnly = false) {
    this.path = path.join(dir, LIBRARY_FILE);
    this.#status = { path: this.path, state: "not_loaded", error: null, syncedAt: null, lastApplied: null, warnings: [] };
  }

  status(): LibraryFileStatus { return { ...this.#status }; }

  /** The current library in the file's form. */
  current(): EditableLibrary {
    const profiles = this.library.profiles();
    const latest = new Map<string, (typeof profiles)[number]>();
    for (const profile of profiles) latest.set(profile.profileId, profile);
    const several = latest.size > 1;
    return {
      schemaVersion: 1,
      // Skills are stored on the profile but listed at the top level, like bullets.
      profiles: [...latest.values()].map(profile => { const { skills: _skills, ...data } = profile.data; return { profileId: profile.profileId, data }; }),
      skills: [...latest.values()].flatMap(profile => (profile.data.skills ?? []).map(skill => ({ ...(several ? { profileId: profile.profileId } : {}), ...skill }))),
      bullets: [...latest.values()].flatMap(profile => this.library.bullets(profile.id).map(bullet => ({
        ...(several ? { profileId: profile.profileId } : {}),
        bulletId: bullet.bulletId, prose: bullet.prose, tags: bullet.tags, filters: bullet.filters ?? {}, evidence: bullet.evidence ?? {} }))),
      templates: this.library.templates().map(template => ({ templateId: template.templateId, data: template.data })),
    };
  }

  /** Writes the library out to the file (after an edit in the app, or when there is no file yet). */
  write(): void {
    if (this.readOnly) return;
    const text = `${JSON.stringify(this.current(), null, 2)}\n`;
    const temporary = `${this.path}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.renameSync(temporary, this.path);
    this.#lastHash = createHash("sha256").update(text).digest("hex");
    // The file now says exactly what the library holds, so nothing a sync warned about it stands.
    this.#status = { ...this.#status, state: "synced", error: null, syncedAt: new Date(this.now()).toISOString(), warnings: [] };
  }

  /**
   * Brings the library in line with the file. Without a file, one is written from the
   * library. An unchanged file is not read again.
   */
  sync(options: { force?: boolean } = {}): LibraryFileStatus {
    let text: string;
    try { text = fs.readFileSync(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return this.#fail(error);
      if (!this.readOnly && this.library.profiles().length) this.write();
      return this.status();
    }
    const hash = createHash("sha256").update(text).digest("hex");
    if (hash === this.#lastHash && !options.force) return this.status();
    try {
      const payload = JSON.parse(text) as unknown;
      const applied = this.readOnly ? { profiles: 0, bullets: 0, templates: 0, warnings: [] } : this.#apply(payload);
      this.#lastHash = hash;
      const at = new Date(this.now()).toISOString();
      this.#status = { path: this.path, state: "synced", error: null, syncedAt: at, warnings: applied.warnings,
        lastApplied: applied.profiles + applied.bullets + applied.templates ? { profiles: applied.profiles, bullets: applied.bullets, templates: applied.templates, at } : this.#status.lastApplied };
    } catch (error) { return this.#fail(error, hash); }
    return this.status();
  }

  /** Re-reads the file whenever it changes (polled, so editors that replace the file are seen too). */
  watch(intervalMs = 2000): () => void {
    if (this.#watching) return () => undefined;
    this.#watching = true;
    const listener = (): void => { this.sync(); };
    fs.watchFile(this.path, { interval: intervalMs }, listener);
    return () => { fs.unwatchFile(this.path, listener); this.#watching = false; };
  }

  #fail(error: unknown, hash?: string): LibraryFileStatus {
    // Remember the broken file so it is reported once, not re-read every poll.
    if (hash) this.#lastHash = hash;
    const message = error instanceof SyntaxError ? `Not valid JSON: ${error.message}` : error instanceof Error ? error.message : String(error);
    this.#status = { ...this.#status, state: "error", error: message };
    logProblem("error", "library", `Career library file not applied (${this.path}): ${message}`);
    return this.status();
  }

  /** Records what the file changes, all or nothing. */
  #apply(payload: unknown): { profiles: number; bullets: number; templates: number; warnings: string[] } {
    const value = record(payload, "The file");
    if (value["schemaVersion"] !== 1) throw new AppError("invalid_library_file", "schemaVersion must be 1");
    // Profiles, validated as they would be stored. An export (with ids) is read too: its
    // bullets name a profile revision id rather than a profileId.
    const revisionToProfile = new Map<string, string>();
    const rawProfiles = new Map<string, Record<string, unknown>>();
    list(value["profiles"], "profiles").forEach((entry, index) => {
      const item = record(entry, `profiles[${index}]`);
      const profileId = typeof item["profileId"] === "string" && item["profileId"].trim() ? item["profileId"].trim() : "";
      if (!profileId) throw new AppError("invalid_library_file", `profiles[${index}] needs a profileId`);
      if (rawProfiles.has(profileId)) throw new AppError("invalid_library_file", `Profile ${profileId} is listed twice`);
      rawProfiles.set(profileId, record(item["data"], `profiles[${index}].data`));
      if (typeof item["id"] === "string") revisionToProfile.set(item["id"], profileId);
    });
    if (!rawProfiles.size) throw new AppError("invalid_library_file", "The file needs at least one profile");
    const only = rawProfiles.size === 1 ? [...rawProfiles.keys()][0]! : null;
    // Top-level skills join their profile's data (a file without them keeps any the profile data lists itself, as an export does).
    const skillsByProfile = new Map<string, unknown[]>();
    if (value["skills"] !== undefined) {
      for (const profileId of rawProfiles.keys()) skillsByProfile.set(profileId, []);
      list(value["skills"], "skills").forEach((entry, index) => {
        const { profileId: named, ...skill } = record(entry, `skills[${index}]`);
        const profileId = typeof named === "string" ? named : only;
        if (!profileId || !rawProfiles.has(profileId)) throw new AppError("invalid_library_file", `skills[${index}] (${String(skill["name"] ?? "?")}) needs the profileId of a profile in the file`);
        skillsByProfile.get(profileId)!.push(skill);
      });
    }
    const profiles = new Map<string, ReturnType<typeof validateProfileData>>();
    for (const [profileId, data] of rawProfiles) {
      const skills = skillsByProfile.get(profileId);
      profiles.set(profileId, validateProfileData(skills === undefined ? data : { ...data, skills: skills.length ? skills : undefined }));
    }
    const bulletsByProfile = new Map<string, unknown[]>();
    list(value["bullets"], "bullets").forEach((entry, index) => {
      const item = record(entry, `bullets[${index}]`);
      const named = typeof item["profileId"] === "string" ? item["profileId"]
        : typeof item["profileRevisionId"] === "string" ? revisionToProfile.get(item["profileRevisionId"]) : undefined;
      const profileId = named ?? only;
      if (!profileId || !profiles.has(profileId))
        throw new AppError("invalid_library_file", `bullets[${index}] (${String(item["bulletId"] ?? "?")}) needs the profileId of a profile in the file`);
      bulletsByProfile.set(profileId, [...(bulletsByProfile.get(profileId) ?? []), item]);
    });
    const seenTemplates = new Set<string>();
    const oldOrders: string[] = [];
    const templates = list(value["templates"], "templates").map((entry, index) => {
      const item = record(entry, `templates[${index}]`);
      const templateId = typeof item["templateId"] === "string" ? item["templateId"].trim() : "";
      if (!templateId) throw new AppError("invalid_library_file", `templates[${index}] needs a templateId`);
      if (seenTemplates.has(templateId)) throw new AppError("invalid_library_file", `Duplicate templateId ${templateId}`);
      seenTemplates.add(templateId);
      return { templateId, data: validateTemplateData(item["data"], section => oldOrders.push(`${templateId} section ${section + 1}`)) };
    });
    const warnings: string[] = [];
    for (const where of oldOrders)
      warnings.push(`Template ${where} asks for order "as-listed", which is not carried out: its bullets are chosen by relevance (change it to "most-relevant" or remove it)`);
    for (const profileId of new Set(this.library.profiles().map(profile => profile.profileId))) if (!profiles.has(profileId))
      warnings.push(`The file leaves out profile ${profileId}; it is kept as it is`);
    for (const template of this.library.templates()) if (!templates.some(entry => entry.templateId === template.templateId))
      warnings.push(`The file leaves out template ${template.templateId}; it is kept as it is`);

    return transaction(this.library.db, () => {
      let profileCount = 0, bulletCount = 0, templateCount = 0;
      for (const [profileId, data] of profiles) {
        const bullets = bulletsByProfile.has(profileId) ? validateBullets(bulletsByProfile.get(profileId)) : [];
        const current = this.library.latestProfile(profileId);
        const stored: BulletRevision[] = current ? this.library.bullets(current.id) : [];
        const storedBodies = new Map(stored.map(bullet => [bullet.bulletId, bulletBody(bullet)]));
        const changed = bullets.filter(bullet => storedBodies.get(bullet.bulletId) !== bulletBody(bullet));
        const removed = stored.some(bullet => !bullets.some(entry => entry.bulletId === bullet.bulletId));
        if (!current || removed || canonical(current.data) !== canonical(data)) {
          // A new profile revision holds the file's whole bullet set; a bullet the file leaves out is retired.
          const added = this.library.addProfile({ profileId, data, evidence: { source: "career library file" }, carryBullets: false });
          if (bullets.length) this.library.addBullets({ profileRevisionId: added.id, bullets: bullets.map(bullet => ({ ...bullet, filters: bullet.filters ?? {} })) });
          profileCount++; bulletCount += changed.length;
        } else if (changed.length) {
          this.library.addBullets({ profileRevisionId: current.id, bullets: changed.map(bullet => ({ ...bullet, filters: bullet.filters ?? {} })) });
          bulletCount += changed.length;
        }
      }
      for (const template of templates) {
        const current = this.library.templates().find(entry => entry.templateId === template.templateId);
        if (current && canonical(current.data) === canonical(template.data)) continue;
        this.library.addTemplate(template); templateCount++;
      }
      if (profileCount + bulletCount + templateCount)
        event(this.library.db, "library.file", "library", "career-library", { profiles: profileCount, bullets: bulletCount, templates: templateCount }, this.now());
      return { profiles: profileCount, bullets: bulletCount, templates: templateCount, warnings };
    });
  }
}
