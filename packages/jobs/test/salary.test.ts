import assert from "node:assert/strict";
import test from "node:test";
import { kindOf, levelOf, readPay } from "../src/salary.js";

test("stated pay is read from how postings word it, and company figures are not pay", () => {
  assert.deepEqual(readPay("US Salary Range $101,000 &mdash; $135,000 USD The salary range"), { low: 101000, high: 135000, period: "year", periodInferred: true, raw: "$101,000 — $135,000 USD" });
  assert.equal(readPay("<p>The pay range for this position is $85.00 - $90.00/hr.</p>")!.period, "hour");
  assert.deepEqual(readPay("Pay range: $80,000 - $102,000")?.high, 102000);
  assert.equal(readPay("Base pay $120k-$150k per year")!.low, 120000);
  assert.equal(readPay("iCapital has $1.2 trillion of assets serviced, including $327 billion"), null);
  assert.equal(readPay("We raised a $100M Series C, valuing the company at $2B. We match up to $2000."), null);
  assert.equal(readPay("candidates located in Canada is between: $140,000 &mdash; $192,500 CAD"), null);
  assert.equal(readPay("The salary for this role is $73,600 annually")!.low, 73600);
});

test("seniority and kind come from the title, so a senior figure is never used for a non-senior role", () => {
  assert.equal(levelOf("Pega Developer").level, "mid");
  assert.equal(levelOf("Sr. Pega Developer").level, "senior");
  // "Associate" alone is entry level; beside a senior or executive word it is only a prefix.
  assert.deepEqual(["Associate Software Engineer", "Associate Product Manager", "Associate Director, AI", "Associate Vice President, Engineering", "Senior Associate, Data", "Associate Principal Engineer"].map(t => levelOf(t).level),
    ["entry", "entry", "lead", "senior", "senior", "lead"]);
  // Every lead or senior word makes "associate" a prefix, except "manager": an Associate Product
  // Manager stays entry level.
  assert.deepEqual(["Associate SVP of Engineering", "Associate Chief Technology Officer", "Associate Lead Engineer", "Associate Architect"].map(t => levelOf(t).level),
    ["senior", "lead", "lead", "lead"]);
  assert.deepEqual(["Associate CTO", "Associate CFO, Finance", "Associate President", "President", "Business Associate III", "Administrative Associate IV", "CTO"].map(t => levelOf(t).level),
    ["lead", "lead", "lead", "lead", "senior", "lead", "lead"]);
  assert.equal(levelOf("Senior Software Engineer").level, "senior");
  assert.equal(levelOf("Pega Lead System Architect").level, "lead");
  assert.equal(levelOf("Staff Engineer, AI").level, "lead");
  assert.equal(levelOf("Associate Software Engineer-Hire-to-Train Program (Pega)").level, "entry");
  assert.equal(levelOf("Software Engineer I").level, "entry");
  assert.equal(levelOf("Pega Developer - Assistant Vice President").level, "senior");
  assert.equal(levelOf("Software Engineer II").level, "mid");
  assert.equal(levelOf("Software Engineer III").level, "senior");
  assert.equal(kindOf("Pega + LLM Engineer"), "pega");
  assert.equal(kindOf("Machine Learning Engineer"), "ai");
  assert.equal(kindOf("Backend Developer"), "software");
  assert.equal(kindOf("Account Executive"), null);
});
