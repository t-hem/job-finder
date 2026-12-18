import assert from "node:assert/strict";
import test from "node:test";
import { employmentOf } from "../src/employment.js";
import { priorityOf } from "../src/priority.js";

const kind = (title: string, descriptionText = "", employmentType: string | null = null) => employmentOf({ title, descriptionText, employmentType })?.kind ?? null;

test("contract and temporary work is recognised from the board's type, the title or what the posting says", () => {
  assert.equal(kind("Pega Developer", "", "Contract"), "contract");
  assert.equal(kind("Pega Developer", "", "Temporary"), "temporary");
  assert.equal(kind("Pega Developer", "", "Contract to Hire"), "contract-to-hire");
  assert.equal(kind("Pega Developer (Contract)"), "contract");
  assert.equal(kind("Contract Staff Software Engineer"), "contract");
  assert.equal(kind("Java Developer - Temp"), "temporary");
  assert.equal(kind("Pega Developer", "This is a 12-month contract with possible extension."), "contract");
  assert.equal(kind("Pega Developer", "Duration: 6+ months"), "contract");
  assert.equal(kind("Pega Developer", "W2 only, no C2C."), "contract");
  assert.equal(kind("Pega Developer", "This is a contract-to-hire opportunity."), "contract-to-hire");
  assert.equal(kind("Java Developer C2H"), "contract-to-hire");
  assert.equal(kind("Software Engineer", "This is a temporary assignment covering a leave."), "temporary");
  // The posting's own words win over a board that calls everything full-time.
  assert.equal(kind("Pega Developer", "18 month contract, hybrid in Charlotte.", "Full-time"), "contract");
});

test("contract in its other senses is not read as contract work", () => {
  assert.equal(kind("Software Engineer", "You will build tools for contract management and review vendor contracts."), null);
  assert.equal(kind("Blockchain Engineer", "Write and audit smart contracts in Solidity."), null);
  assert.equal(kind("Software Engineer", "We were awarded a contract by the Department of Defense; government contracts experience a plus."), null);
  assert.equal(kind("Contracts Manager"), null);
  assert.equal(kind("Software Engineer", "5+ years of customer engagement and 3 years experience.", "Full-time"), null);
  assert.equal(kind("Pega Developer", "Full-time, permanent role with benefits."), null);
});

test("a priority carries the label without changing the score", () => {
  const permanent = priorityOf("Pega Developer", "Pega 8.x and Java.");
  const contract = priorityOf("Pega Developer", "Pega 8.x and Java. This is a 12-month contract.");
  assert.equal(permanent.employment, null);
  assert.deepEqual(contract.employment, { kind: "contract", reason: 'Says "This is a 12-month contract"' });
  assert.equal(contract.score, permanent.score);
});
