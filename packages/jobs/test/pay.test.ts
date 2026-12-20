import assert from "node:assert/strict";
import test from "node:test";
import { findPay, payPeriod, payText } from "../src/pay.js";
import { readPay } from "../src/salary.js";
import { screenJob } from "../src/filtering.js";

const read = (text: string) => { const result = findPay(payText(text)); return result.status === "found" ? result.pay : result; };
// The markup Greenhouse uses for a pay range: three sibling spans, an encoded em dash between.
const THREE_SPANS = `<ul><li>Willingness to travel</li></ul><p>&nbsp;</p><div class="content-pay-transparency"><div class="pay-input"><div class="title">US Salary Range</div>`
  + `<div class="pay-range"><span>$132,000</span><span class="divider">&mdash;</span><span>$198,000 USD</span></div></div></div><p>The salary range for this role is an estimate.</p>`;

test("a complete range is read whole, however its separator is written", () => {
  for (const text of [THREE_SPANS, "$132,000 — $198,000 USD", "$132,000 - $198,000 USD", "Base pay: $132K to $198K", "Salary: $132,000 &#8212; $198,000", "Pay range: $132,000&nbsp;&ndash;&nbsp;$198,000",
    "Base pay\n$132,000\n–\n$198,000", "Salary $132,000   —   $198,000", "USD 132,000 - 198,000", "132,000 - 198,000 USD", "Salary: $132-198K"]) {
    const pay = read(text);
    assert.ok("min" in pay, text);
    assert.deepEqual([pay.currency, pay.min, pay.max, pay.kind], ["USD", 132000, 198000, "range"], text);
  }
  assert.deepEqual(read(THREE_SPANS), { raw: "$132,000 — $198,000 USD", currency: "USD", min: 132000, max: 198000, period: null, kind: "range" }, "the posted text is kept, the period is not invented");
});

test("periods are stated or inferred, and said which", () => {
  const hourly = read("$65–$85/hr");
  assert.deepEqual(["min" in hourly && [hourly.min, hourly.max, hourly.period]], [[65, 85, "hour"]]);
  assert.equal((read("Hourly rate: $65 - $85") as { period: string }).period, "hour");
  assert.equal((read("$120,000 - $150,000 a year") as { period: string }).period, "year");
  const unstated = read("$132,000 - $198,000 USD") as Parameters<typeof payPeriod>[0];
  assert.deepEqual(payPeriod(unstated), { period: "year", inferred: true });
  assert.deepEqual(payPeriod(read("$65–$85/hr") as Parameters<typeof payPeriod>[0]), { period: "hour", inferred: false });
  assert.equal(payPeriod(read("Salary: $3,000 - $4,000") as Parameters<typeof payPeriod>[0]), null, "a figure that could be weekly or monthly is not guessed");
  assert.equal(payPeriod(read("$4,000 - $5,000 per month") as Parameters<typeof payPeriod>[0]), null, "a stated month is not turned into a year");
});

test("a single stated salary, missing pay, an incomplete range and mixed currencies", () => {
  assert.deepEqual(read("The salary for this role is $73,600 annually"), { raw: "$73,600 annually", currency: "USD", min: 73600, max: 73600, period: "year", kind: "single" });
  assert.deepEqual(read("No compensation details here. We have 2,000 employees."), { status: "none" });
  const truncated = read("US Salary Range\n$132,000 —\nThe salary range for this role is an estimate.");
  assert.deepEqual(truncated, { raw: "$132,000 —", currency: "USD", min: 132000, max: null, period: null, kind: "incomplete" }, "no upper end is invented");
  assert.equal((read("Salary range: $132,000 – $") as { kind: string }).kind, "incomplete");
  assert.deepEqual(read("Salary: $100,000 – €120,000"), { status: "conflict", raw: "$100,000 – €120,000", currencies: ["USD", "EUR"] });
  assert.deepEqual([(read("Salary: €60,000 per year") as { currency: string }).currency, (read("Salary £50k per annum") as { min: number }).min], ["EUR", 50000]);
  assert.deepEqual((read("Toronto: $140,000 — $192,500 CAD") as { currency: string }).currency, "CAD", "a dollar sign with a CAD code is Canadian dollars");
});

test("base pay is not mixed with bonuses, equity, company figures or another place's range", () => {
  assert.deepEqual(read("A $10,000 sign-on bonus. Base salary $120,000 - $150,000."), { raw: "$120,000 - $150,000", currency: "USD", min: 120000, max: 150000, period: null, kind: "range" });
  assert.deepEqual((read("Annual base salary range (excluding equity and bonus): $117,385 — $138,100 USD") as { min: number }).min, 117385, "words saying what pay excludes do not make it a bonus");
  assert.equal((read("For this role, the On-Target Earnings (OTE) range is $181,000-206,000. The total OTE includes a base salary range of $90,500-$103,000 and incentive pay.") as { min: number }).min, 90500, "base pay over on-target earnings");
  assert.equal((read("Sales roles. OTE range: $181,000-206,000.") as { min: number }).min, 181000, "a total is still read when it is all there is");
  assert.equal((read("benefits and equity (if eligible). Total Targeted Cash $84,500 — $84,500 USD") as { min: number }).min, 84500);
  assert.equal((read("Compensation CAD $196,800 - $270,600") as { currency: string }).currency, "CAD", "a bare $ takes the code of the other end");
  assert.equal((read("CAN base salary range per year: $ 101,000 - 151,000") as { status: string }).status, "none", "CAN is Canada");
  assert.equal((read("Mexico Monthly Pay Range $147,000 — $183,000 MXN") as { currency: string }).currency, "MXN");
  assert.equal((read("Total compensation package:\n- New York City: $90,000 - $105,000\nA Day in the Life:") as { period: unknown }).period, null, "a heading on the next line is not a period");
  assert.deepEqual((read("Manville, NJ\n$2000-$4000 Sign on Bonus!\nPay range: $25 - $37 hourly") as { min: number; period: string }), { raw: "$25 - $37 hourly", currency: "USD", min: 25, max: 37, period: "hour", kind: "range" });
  assert.deepEqual(read("Typical sales will be $5k to $20k, and involve proofs of concept."), { status: "none" }, "a bare range with no pay word, period or code is not claimed");
  assert.equal((read("Typical sales will be $5k to $20k. Annual OTE Salary\n$106,050 — $151,500 USD") as { min: number }).min, 106050, "deal sizes are not pay");
  assert.equal((read("Pay ranges are as follows: Based in Colorado, Hawaii, Illinois, Maryland, Massachusetts, Minnesota, or Vermont: 131,440 - $164,300.") as { min: number }).min, 131440, "one end's $ covers both");
  assert.equal((read("Pay Rate: $55.00 per hour + relocation stipend") as { min: number }).min, 55);
  assert.deepEqual(read("Equity grant of $50,000 - $80,000 over four years."), { status: "none" });
  assert.deepEqual(read("We raised a $100M Series C, valuing the company at $2B. We match up to $2000."), { status: "none" });
  assert.deepEqual(read("iCapital has $1.2 trillion of assets, including $327 billion"), { status: "none" });
  assert.deepEqual(read("Salary by level. Level 3 - $120,000 - $150,000"), { raw: "$120,000 - $150,000", currency: "USD", min: 120000, max: 150000, period: null, kind: "range" }, "a stray number before a range is not its lower end");
  assert.deepEqual(read("For candidates located in Canada: $140,000 — $192,500"), { status: "none" }, "a bare dollar range for Canada is not US dollars");
});

test("screening shows the posted range and the estimator gets the same figures", () => {
  const reasons = screenJob({ title: "Full Stack Software Engineer", descriptionText: payText(THREE_SPANS), location: "Costa Mesa, California, United States", filters: {} }).reasons;
  assert.deepEqual(reasons.find(reason => reason.code.startsWith("salary")),
    { code: "salary", detail: 'USD 132,000–198,000 (period unstated); posted as "$132,000 — $198,000 USD"' });
  const pay = readPay(THREE_SPANS)!;
  assert.deepEqual(pay, { low: 132000, high: 198000, period: "year", periodInferred: true, raw: "$132,000 — $198,000 USD" });
  assert.equal((pay.low + pay.high) / 2, 165000);
  const incomplete = screenJob({ title: "Software Engineer", descriptionText: "Salary\n$132,000 —\nBenefits", location: "Remote", filters: {} }).reasons;
  assert.equal(incomplete.find(reason => reason.code.startsWith("salary"))?.code, "salary_incomplete");
  assert.equal(readPay("United Kingdom Base Pay Range £94,500 — £130,000 GBP. US SF Bay Area $185,000 — $255,000 USD")?.low, 185000, "the estimator finds the US range after another country's");
  assert.equal(readPay("Salary\n$132,000 —\nBenefits"), null, "the estimator takes no incomplete range");
  const mixed = screenJob({ title: "Software Engineer", descriptionText: "Salary: $100,000 – €120,000", location: "Remote", filters: {} }).reasons;
  assert.equal(mixed.find(reason => reason.code.startsWith("salary"))?.code, "salary_unknown");
});
