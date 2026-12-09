import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digest as sha256 } from "./digest.js";
import { AppError } from "./errors.js";

/**
 * Stage prompts: how each agent stage is run. One folder per stage in this app's
 * `stage-prompts/` (`assemble/prompt.md`, ...), named after the stage: YAML frontmatter
 * (harness, model, allowed tools, skills) plus the prompt body. A run snapshots its stage's
 * prompt, so editing a file never changes an old run. One malformed prompt fails only its
 * own stage.
 */
export const STAGE_PROMPT_SCHEMA_VERSION = 1;
/** This app's own folder of stage prompts (`packages/jobs/stage-prompts`). */
export const STAGE_PROMPTS_DIRECTORY = fileURLToPath(new URL("../stage-prompts/", import.meta.url));
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type PromptPermissions = Record<string, boolean>;
export type StagePrompt = {
  id: string; schemaVersion: number; name: string; description: string;
  /** Which agent harness runs this stage (e.g. `pi`, `claude`). */
  harness: string; model: string; tools: string[]; skills: string[];
  permissions: PromptPermissions; body: string; directory: string;
};
export type Skill = { id: string; name: string; description: string; body: string };

export type Frontmatter = { attributes: Record<string, unknown>; body: string };

/** Deliberately small YAML subset: scalars, inline arrays and one level of nesting. */
export function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new AppError("invalid_stage_prompt", "A stage prompt must start with a --- frontmatter block");
  const attributes: Record<string, unknown> = {};
  let nestedKey: string | null = null;
  for (const rawLine of match[1]!.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const nested = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (nested && nestedKey) {
      (attributes[nestedKey] as Record<string, unknown>)[nested[1]!] = scalar(nested[2]!);
      continue;
    }
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (!top) throw new AppError("invalid_stage_prompt", `Unreadable frontmatter line: ${rawLine.trim()}`);
    const [, key, value] = top as unknown as [string, string, string];
    if (value.trim() === "") { attributes[key] = {}; nestedKey = key; }
    else { attributes[key] = scalar(value); nestedKey = null; }
  }
  return { attributes, body: match[2]!.trim() };
}

function scalar(value: string): unknown {
  const trimmed = value.trim().replace(/\s+#.*$/, "");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).split(",").map(entry => unquote(entry.trim())).filter(entry => entry.length > 0);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return unquote(trimmed);
}
const unquote = (value: string): string => value.replace(/^["']|["']$/g, "");

function readIfInside(root: string, ...parts: string[]): string | null {
  const file = path.resolve(root, ...parts);
  const prefix = path.resolve(root) + path.sep;
  if (!file.startsWith(prefix)) return null; // path containment: never escape the prompt root
  return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : null;
}

function validateStagePrompt(directory: string, id: string, frontmatter: Frontmatter): StagePrompt {
  const attributes = frontmatter.attributes;
  const stringList = (value: unknown, field: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || !entry.trim())) {
      throw new AppError("invalid_stage_prompt", `${id}: ${field} must be a list of names`);
    }
    return value.map(entry => String(entry).trim());
  };
  const required = (field: string): string => {
    const value = attributes[field];
    if (typeof value !== "string" || !value.trim()) throw new AppError("invalid_stage_prompt", `${id}: ${field} is required`);
    return value.trim();
  };
  if (attributes["schemaVersion"] !== STAGE_PROMPT_SCHEMA_VERSION) throw new AppError("invalid_stage_prompt", `${id}: unsupported schemaVersion`);
  const declaredId = required("id");
  if (declaredId !== id) throw new AppError("invalid_stage_prompt", `${id}: frontmatter id must match its directory`);
  const permissions: PromptPermissions = {};
  if (attributes["permissions"] !== undefined) {
    if (!attributes["permissions"] || typeof attributes["permissions"] !== "object" || Array.isArray(attributes["permissions"])) {
      throw new AppError("invalid_stage_prompt", `${id}: permissions must be a mapping of booleans`);
    }
    for (const [key, value] of Object.entries(attributes["permissions"] as Record<string, unknown>)) {
      if (typeof value !== "boolean") throw new AppError("invalid_stage_prompt", `${id}: permission ${key} must be true or false`);
      permissions[key] = value;
    }
  }
  const skills = stringList(attributes["skills"], "skills");
  for (const skill of skills) if (!ID_PATTERN.test(skill)) throw new AppError("invalid_stage_prompt", `${id}: skill name ${skill} is not a safe identifier`);
  if (!frontmatter.body) throw new AppError("invalid_stage_prompt", `${id}: a system-prompt body is required`);
  return {
    id, schemaVersion: STAGE_PROMPT_SCHEMA_VERSION, name: required("name"), description: required("description"),
    // `agent` is the field's earlier name; older prompt files keep working.
    harness: attributes["harness"] === undefined && attributes["agent"] !== undefined ? required("agent") : required("harness"), model: required("model"), tools: stringList(attributes["tools"], "tools"),
    skills, permissions, body: frontmatter.body, directory,
  };
}

export function loadStagePrompt(directory: string, id: string): StagePrompt {
  if (!ID_PATTERN.test(id)) throw new AppError("invalid_stage_prompt", `Unsafe stage prompt id ${id}`);
  const text = readIfInside(directory, id, "prompt.md");
  if (text === null) throw new AppError("stage_prompt_missing", `No stage prompt ${id} in ${directory}`, 404);
  return validateStagePrompt(directory, id, parseFrontmatter(text));
}

export function loadSkill(directory: string, promptId: string, name: string): Skill {
  const text = readIfInside(directory, promptId, "skills", name, "SKILL.md");
  if (text === null) throw new AppError("skill_missing", `Stage prompt ${promptId} references missing skill ${name}`, 404);
  const frontmatter = parseFrontmatter(text);
  const attributes = frontmatter.attributes;
  const id = typeof attributes["id"] === "string" ? attributes["id"] : name;
  if (id !== name) throw new AppError("invalid_skill", `${promptId}/${name}: skill id must match its directory`);
  if (typeof attributes["name"] !== "string" || !String(attributes["name"]).trim()) throw new AppError("invalid_skill", `${promptId}/${name}: name is required`);
  if (!frontmatter.body) throw new AppError("invalid_skill", `${promptId}/${name}: a procedure body is required`);
  return { id, name: String(attributes["name"]).trim(), description: typeof attributes["description"] === "string" ? String(attributes["description"]) : "", body: frontmatter.body };
}

/** Directory listing isolates failures: a bad stage prompt never takes the list down with it. */
export function listStagePrompts(directory: string): { prompts: StagePrompt[]; errors: { id: string; message: string }[] } {
  if (!fs.existsSync(directory)) return { prompts: [], errors: [] };
  const prompts: StagePrompt[] = [], errors: { id: string; message: string }[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    try { prompts.push(loadStagePrompt(directory, entry.name)); }
    catch (error) { errors.push({ id: entry.name, message: error instanceof Error ? error.message : String(error) }); }
  }
  return { prompts: prompts.sort((a, b) => a.id.localeCompare(b.id)), errors };
}

const digest = (value: string): string => sha256(Buffer.from(value, "utf8"));

export type StagePromptSnapshot = {
  prompt: StagePrompt; skills: Skill[];
  revisionHashes: { prompt: string; skills: Record<string, string>; composed: string };
  taskFileText: string;
};

/** Historical evidence: the DB snapshot, not the live files, reconstructs an old run. */
export function snapshotStagePrompt(directory: string, id: string, task: string): StagePromptSnapshot {
  const prompt = loadStagePrompt(directory, id);
  const skills = prompt.skills.map(name => loadSkill(directory, prompt.id, name));
  const promptText = readIfInside(directory, prompt.id, "prompt.md") ?? "";
  const skillHashes: Record<string, string> = {};
  for (const skill of skills) skillHashes[skill.id] = digest(readIfInside(directory, prompt.id, "skills", skill.id, "SKILL.md") ?? "");
  const taskFileText = composeTaskFile(prompt, skills, task);
  return {
    prompt, skills,
    revisionHashes: { prompt: digest(promptText), skills: skillHashes, composed: digest(taskFileText) },
    taskFileText,
  };
}

/** One immutable task file: prompt body + selected skill bodies + the stage's task. */
export function composeTaskFile(prompt: StagePrompt, skills: Skill[], task: string): string {
  const parts = [
    `# Stage prompt: ${prompt.name} (${prompt.id})`,
    prompt.body,
  ];
  for (const skill of skills) parts.push(`\n## Skill: ${skill.name} (${skill.id})\n\n${skill.body}`);
  parts.push(`\n## Task\n\n${task}`);
  return parts.join("\n").trim() + "\n";
}
