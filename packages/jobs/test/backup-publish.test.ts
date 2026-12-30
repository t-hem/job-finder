import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { publishDirectory, type PublishSteps } from "../src/backup.js";

function dirs(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-publish-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staging = path.join(root, "archive.partial-1"), target = path.join(root, "archive");
  fs.mkdirSync(staging); fs.writeFileSync(path.join(staging, "manifest.json"), "{}");
  return { staging, target };
}
const real: PublishSteps = { mkdir: dir => fs.mkdirSync(dir), rename: (a, b) => fs.renameSync(a, b), flush: () => undefined, rmdir: dir => fs.rmdirSync(dir) };

test("a failed rename releases the reserved destination and points at the staging directory, so the same destination can be tried again", (t) => {
  const { staging, target } = dirs(t);
  assert.throws(() => publishDirectory(staging, target, "Backup", { ...real, rename: () => { throw new Error("EIO"); } }),
    (error: Error) => error.message.includes(`still in ${staging}`) && error.message.includes("EIO"));
  assert.equal(fs.existsSync(target), false, "the reservation is released");
  assert.ok(fs.existsSync(path.join(staging, "manifest.json")), "the output is where the message says");
  publishDirectory(staging, target, "Backup", real);
  assert.ok(fs.existsSync(path.join(target, "manifest.json")), "a retry to the same destination works");
});

test("a failed flush after the rename points at the destination, where the output now is", (t) => {
  const { staging, target } = dirs(t);
  assert.throws(() => publishDirectory(staging, target, "Backup", { ...real, flush: () => { throw new Error("ENOSPC"); } }),
    (error: Error) => error.message.startsWith(`Backup written to ${target}`) && !error.message.includes(staging) && error.message.includes("ENOSPC"));
  assert.ok(fs.existsSync(path.join(target, "manifest.json")));
  assert.equal(fs.existsSync(staging), false);
});

test("a destination taken after it was checked points at the staging directory, which still holds the output", (t) => {
  const { staging, target } = dirs(t);
  const taken = (dir: string) => { const error = Object.assign(new Error(`EEXIST: file already exists, mkdir '${dir}'`), { code: "EEXIST" }); throw error; };
  assert.throws(() => publishDirectory(staging, target, "Restore", { ...real, mkdir: taken }),
    (error: Error) => error.message.startsWith(`Restore incomplete; it is still in ${staging}`) && error.message.includes("EEXIST"));
  assert.ok(fs.existsSync(path.join(staging, "manifest.json")));
});
