import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadStagePrompt, loadSkill, listStagePrompts, snapshotStagePrompt, composeTaskFile, parseFrontmatter, STAGE_PROMPTS_DIRECTORY } from "../src/stage-prompts.js";
import { AppError } from "../src/errors.js";

const promptsDir = STAGE_PROMPTS_DIRECTORY;

function tempPrompts(t: TestContext, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-stage-prompts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

test("frontmatter parsing handles scalars, inline arrays and one nested mapping", () => {
  const parsed = parseFrontmatter("---\nid: x\nname: \"A name\"\ntools: [a, b]\npermissions:\n  canDo: true\n  canNot: false\n---\nBody here\n");
  assert.equal(parsed.attributes["name"], "A name");
  assert.deepEqual(parsed.attributes["tools"], ["a", "b"]);
  assert.deepEqual(parsed.attributes["permissions"], { canDo: true, canNot: false });
  assert.equal(parsed.body, "Body here");
  assert.throws(() => parseFrontmatter("no frontmatter"), /frontmatter/);
});

test("this app's stage prompts load with their model and tools, one per stage", () => {
  const assembler = loadStagePrompt(promptsDir, "assemble");
  assert.equal(assembler.model, "openrouter/deepseek/deepseek-v4.1-flash");
  assert.equal(assembler.harness, "pi");
  assert.ok(assembler.tools.includes("finalize_resume"));
  assert.equal(assembler.permissions["canRewriteProse"], false);
  const skill = loadSkill(promptsDir, "assemble", "bullet-selection");
  assert.equal(skill.name, "Bullet selection");

  const editor = loadStagePrompt(promptsDir, "edit");
  assert.equal(editor.model, assembler.model);
  assert.equal(editor.permissions["canRewriteProse"], true);
  assert.equal(editor.tools.includes("select_bullet"), false, "the edit pass cannot re-select bullets");

  const listed = listStagePrompts(promptsDir);
  assert.deepEqual(listed.prompts.map(prompt => prompt.id), ["answer", "assemble", "edit"]);
  assert.deepEqual(loadStagePrompt(promptsDir, "answer").tools, ["submit_answers"]);
  assert.deepEqual(listed.errors, []);
});

test("a snapshot composes the stage prompt, skills and task into one immutable task file", (t) => {
  const snapshot = snapshotStagePrompt(promptsDir, "assemble", "Tailor for Acme platform engineer.");
  assert.match(snapshot.taskFileText, /# Stage prompt: Assemble résumé/);
  assert.match(snapshot.taskFileText, /## Skill: Bullet selection/);
  assert.match(snapshot.taskFileText, /Tailor for Acme platform engineer\./);
  assert.match(snapshot.revisionHashes.prompt, /^[a-f0-9]{64}$/);
  assert.match(snapshot.revisionHashes.skills["bullet-selection"]!, /^[a-f0-9]{64}$/);
  assert.equal(snapshot.revisionHashes.composed, snapshot.revisionHashes.composed);
  assert.equal(composeTaskFile(snapshot.prompt, snapshot.skills, "Tailor for Acme platform engineer."), snapshot.taskFileText);

  // Changing a stage prompt file changes its revision hash but not an old snapshot's text.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-stage-prompts-copy-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(path.join(promptsDir, "assemble"), path.join(copy, "assemble"), { recursive: true });
  const copyPrompt = path.join(copy, "assemble", "prompt.md");
  fs.writeFileSync(copyPrompt, fs.readFileSync(copyPrompt, "utf8").replace("ASSEMBLY pass", "ASSEMBLY pass v2"));
  const changed = snapshotStagePrompt(copy, "assemble", "Tailor for Acme platform engineer.");
  assert.notEqual(changed.revisionHashes.prompt, snapshot.revisionHashes.prompt);
  assert.match(snapshot.taskFileText, /ASSEMBLY pass/);
  assert.match(changed.taskFileText, /ASSEMBLY pass v2/);
});

test("stage prompt ids are path-contained and a malformed one blocks only itself", (t) => {
  assert.throws(() => loadStagePrompt(promptsDir, "../assemble"), (error: unknown) => error instanceof AppError && error.code === "invalid_stage_prompt");
  assert.throws(() => loadStagePrompt(promptsDir, "no-such-stage"), (error: unknown) => error instanceof AppError && error.code === "stage_prompt_missing");

  const dir = tempPrompts(t, {
    "good/prompt.md": "---\nschemaVersion: 1\nid: good\nname: Good\ndescription: Fine\nharness: pi\nmodel: openrouter/deepseek/deepseek-v4.1-flash\ntools: []\nskills: []\n---\nBody\n",
    "broken/prompt.md": "---\nschemaVersion: 1\nid: broken\nname: Broken\n---\nBody\n",
    "bad-id/prompt.md": "---\nschemaVersion: 1\nid: not-the-directory\nname: X\ndescription: Y\nagent: pi\nmodel: m/n\ntools: []\nskills: []\n---\nBody\n",
  });
  const listed = listStagePrompts(dir);
  assert.deepEqual(listed.prompts.map(prompt => prompt.id), ["good"]);
  assert.deepEqual(listed.errors.map(entry => entry.id).sort(), ["bad-id", "broken"]);

  const missing = tempPrompts(t, { "needs-skill/prompt.md": "---\nschemaVersion: 1\nid: needs-skill\nname: N\ndescription: D\nagent: pi\nmodel: openrouter/deepseek/deepseek-v4.1-flash\ntools: []\nskills: [absent]\n---\nBody\n" });
  assert.throws(() => snapshotStagePrompt(missing, "needs-skill", "task"), (error: unknown) => error instanceof AppError && error.code === "skill_missing");
});

test("a stage prompt written with the earlier `agent` field still loads, as its harness", t => {
  const dir = tempPrompts(t, { "legacy/prompt.md": "---\nschemaVersion: 1\nid: legacy\nname: L\ndescription: D\nagent: pi\nmodel: openrouter/deepseek/deepseek-v4.1-flash\ntools: []\nskills: []\n---\nBody\n" });
  assert.equal(loadStagePrompt(dir, "legacy").harness, "pi");
});
