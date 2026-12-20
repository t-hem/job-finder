import test from "node:test";
import assert from "node:assert/strict";
import { notThePosting } from "../src/start.js";

test("a capture of some other page is not taken for the posting", () => {
  const posting = "Acme Careers\nSenior Backend Engineer, Payments\nAbout the role\nYou will build payment systems in Java and Python.";
  assert.equal(notThePosting("Senior Backend Engineer, Payments", posting, "https://acme.com/jobs/1"), null);
  assert.match(notThePosting("Senior Backend Engineer, Payments", "Job not found\nThe job you requested was not found.", "https://jobs.example.com/x")!, /no longer open|not found/);
  assert.match(notThePosting("Data Engineer", "The job you are looking for is no longer open. Data Engineer roles: 12", "https://x.com")!, /no longer open/);
  assert.match(notThePosting("Senior Backend Engineer", posting, "https://job-boards.greenhouse.io/acme?error=true")!, /error page/);
  assert.match(notThePosting("Staff Infrastructure Engineer, Tigris Agent Cloud", "Open roles\nSearch\nFilter by team\nOffice location", "https://acme.com/careers/search")!, /does not show this job's title/);
});
