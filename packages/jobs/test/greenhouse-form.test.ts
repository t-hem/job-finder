import assert from "node:assert/strict";
import test from "node:test";
import { describeGreenhouse } from "../src/adapters/greenhouse.js";
import type { ApplicationContext, FormField } from "../src/adapters/application.js";

test("Greenhouse demographic questions get their choices from answer_options, keyed by the question id", async () => {
  const api = {
    questions: [{ label: "Sponsorship?", fields: [{ name: "question_1", type: "multi_value_single_select", values: [{ label: "Yes" }, { label: "No" }] }] }],
    demographic_questions: { questions: [
      { id: 436, label: "Please select up to 2 ethnicities", type: "multi_value_multi_select", answer_options: [{ id: 1, label: "East Asian" }, { id: 2, label: "White" }, { id: 3, label: "I don't wish to answer" }] },
      { id: 431, label: "Transgender experience?", type: "multi_value_single_select", answer_options: [{ id: 4, label: "Yes" }, { id: 5, label: "No" }] },
    ] },
  };
  const context = { allowPrivate: false, http: { get: async () => ({ status: 200, body: JSON.stringify(api), headers: {} }) } } as unknown as ApplicationContext;
  const fields: FormField[] = ["question_1", "436", "431", "first_name"].map(name => ({ name, label: name, type: "text", required: false }));
  const described = await describeGreenhouse(fields, "https://job-boards.greenhouse.io/reddit/jobs/6469397", context);
  assert.deepEqual(described.map(field => [field.name, field.type, field.options ?? null]), [
    ["question_1", "select", ["Yes", "No"]],
    ["436", "checkboxes", ["East Asian", "White", "I don't wish to answer"]],
    ["431", "select", ["Yes", "No"]],
    ["first_name", "text", null],
  ]);
});

test("a lone Greenhouse checkbox is asked with its question, not the box's own text", async () => {
  const api = { questions: [
    { label: "I acknowledge and agree to the processing of my personal data.", required: true,
      fields: [{ name: "question_2[]", type: "multi_value_multi_select", values: [{ label: "I acknowledge" }] }] },
    { label: "By checking this box, you consent to being considered for other roles.", required: false,
      fields: [{ name: "question_3[]", type: "multi_value_multi_select", values: [{ label: "Yes" }] }] },
    { label: "Website", fields: [{ name: "question_4", type: "input_text" }] },
  ] };
  const context = { allowPrivate: false, http: { get: async () => ({ status: 200, body: JSON.stringify(api), headers: {} }) } } as unknown as ApplicationContext;
  const fields: FormField[] = [
    { name: "question_2[]", label: "I acknowledge *", type: "checkbox", required: true },
    { name: "question_3[]", label: "Yes", type: "checkbox", required: false },
    { name: "question_4", label: "Your website", type: "text", required: false },
  ];
  const described = await describeGreenhouse(fields, "https://job-boards.greenhouse.io/okta/jobs/1", context);
  assert.deepEqual(described.map(field => [field.label, field.type, field.options ?? null]), [
    ["I acknowledge and agree to the processing of my personal data.", "checkboxes", ["I acknowledge"]],
    ["By checking this box, you consent to being considered for other roles.", "checkboxes", ["Yes"]],
    ["Your website", "text", null],
  ], "a label the page gives a real question keeps it");
});
