// Run after jobs:build. Generated section is the actual SQLite schema, not a second definition.
import fs from 'node:fs';
import {openDatabase,SCHEMA_VERSION} from '../dist/database.js';
const file=new URL('../DATABASE.md',import.meta.url), marker='<!-- generated-schema -->';
const notes={
 settings_revisions:'Immutable full settings snapshots and concurrency revisions. See the detailed version-1 description above.',
 resume_texts:'The exact text of every résumé built for an application, the text a site receives. hash is the 32-byte SHA-256 of the UTF-8 text (the key), text is the résumé, created_at when first stored. resume_versions.text_hash points here. Rows are immutable; elsewhere a résumé text is named by its hash as 64 hex characters.',
 events:'Append-only ordered audit. Subject type/ID are a generic cross-entity reference; callers must supply sanitized payloads without credentials.',
 source_policies:'Immutable per-scope adapter/site restrictions and capabilities. A terms URL or accessible endpoint is not permission to automate. Effective policy must also be bounded by adapter support.',
 sources:'Editable source registry. Disabled by default. adapter_id plus source_key deduplicates a board/company configuration; policy_id selects the current reviewed policy.',
 board_candidates:'Company boards the board finder found (HN Who\'s Hiring, Common Crawl) on sites a source adapter reads. board_key is adapter:region:board, case-folded. state: found, checked (check_json: postings, how many your filters keep, sample titles), invalid (its adapter could not read it), added (source_id), dismissed (never proposed again). found_via_json keeps up to 10 sightings.',
 board_finder_runs:'One board finder harvest: which harvester, its options, counts, and a checkpoint a partial run resumes from (Common Crawl pages per host).',
 search_runs:'One discovery execution with pinned settings and a resumable pagination checkpoint; failed runs retain error details.',
 jobs:'Current normalized opportunity projection. dedup_key is canonical identity; historical description/evidence lives in snapshots, not mutable columns here. match_key is the normalised company and title, used only to find possible duplicates.',
 job_keys:'ATS posting keys (greenhouse:<id>, lever:<uuid>, breezy:<site>:<id>…) read from every address a job was seen at. A posting key names one posting, so a new address with a known key is the same job.',
 job_matches:'Possible duplicates: a newer job (job_id) with the company and title of another, near-identical text and compatible locations. open holds its application\'s send until you decide same (that application is skipped) or different.',
 job_aliases:'Original source identity and URL mapped to a canonical job; source/external ID pairs cannot be duplicated.',
 receipts:'Every send receipt: the confirmation text a site showed after a send, or the evidence you entered when recording an outcome yourself. hash is the 32-byte SHA-256 of the UTF-8 text (the key), text is the receipt, created_at when first stored. application_attempts.receipt_hash points here. Rows are immutable; elsewhere a receipt is named by its hash as 64 hex characters.',
 screenshots:'Every screenshot, kept forever in the database instead of on disk: hash is the 32-byte SHA-256 of the image (the key), image is WebP bytes (checked by the table), created_at when first stored. Nothing else is in this table, so its large column never slows other tables. Rows are immutable; elsewhere a screenshot is named by its hash as 64 hex characters.',
 job_snapshots:'Immutable observed description/capture metadata. Complete application-preflight evidence requires nonempty text and a screenshot reference. capture_json holds viewport, ordered additional images, capture diagnostics and other source-specific evidence; the capture adapter validates that structure.',
 profile_revisions:'Immutable applicant facts and supporting provenance. profile_id identifies the logical profile; revision identifies an exact historical version.',
 bullet_revisions:'Immutable prose plus tags, selection filters and evidence, tied to a specific applicant profile revision. Rewording produces a new revision.',
 template_revisions:'Immutable versioned resume layout/configuration. data_json retains exact source and rendering options; future rendering validates the structure.',
 scheduler_lock:'Single active scheduler lease. owner identifies an execution instance; generation increases on replacement. Expiration is not proof that a child or external action stopped.',
 stage_runs:'One unit of agent work for one application (assemble, edit, ...). stage is a free string. State is pending, dispatched, done, failed or cancelled; nothing waits on it: dispatch sends one create request, and the agent MCP call that submits the result completes it. The stage prompt, skills, instructions, harness, model and tools are snapshotted and immutable. result_json is written once. last_activity_at is the time of the last tool call, the only liveness signal.',
 agent_sessions:'One agent session working on a stage run. Disposable: starting a new one (resume, auto-resume, handoff) marks the previous one replaced, which revokes its token. Only the token hash is stored. external_id is the spawner session id, assignable once.',
 stage_submissions:'Pending Switchboard sends keyed by session, with the request snapshot and next retry time.',
 stage_history:'One row per stage an application entered: the stage name (a free string, never validated), when and by whom it was entered, and once finished, what produced its result, the result and its artifact paths. A finished row never changes. Durations and drop-off are queries over this table.',
 spawner_exchanges:'Every request sent to a spawner and what came back, tied to the session and stage it was for. Session tokens are redacted; the spawner credential is never logged.',
 resume_versions:'Immutable build/edit/render outputs. Parent links preserve both model passes. Exact text is required; a later PDF render creates a new version instead of mutating earlier output. selected_bullets_json retains IDs, revisions and ordering; edits_json records prose changes.',
 applications:'Current per-job application projection; one application per canonical job, with multiple explicit attempts when appropriate. state gates sending; current_stage mirrors the open stage_history row; review_overrides_json holds this application\'s own review policies; priority and priority_json rank an eligible job for the per-company limit (state held when past it).',
 application_attempts:'Durable external send intent and outcome. idempotency_key protects local duplicate attempts; it does not guarantee exactly-once website delivery. Manifest, evidence, resume and policy/settings references cannot change after insertion. Receipt/outcome fields retain observed or operator-confirmed evidence.',
 questions:'The answer bank: every question an application form has asked, how it is answered (answer_type, a free string: text, textarea, select, radio, checkbox, checkboxes, ...) and its options, and your answer (NULL until given; a string, or a list for checkboxes). match_key is the identity: the normalized wording, the type and the set of options, so the same question shown differently is a separate row. seen_in_json records where it was first asked. scope says whether one answer holds everywhere (answer_json), or one per company or per application (in scoped_answers). Editable; changes are recorded as question.* events.',
 scoped_answers:'Answers to questions scoped to a company or one application. scope_key is the company name (lowercased, spaces collapsed) or the application id; label is how it is shown. answered_by is you, agent or form (a placeholder while it waits); stage_run_id is the answering stage that wrote it. A row with no answer and a declined reason waits for you: the answering agent declined it, or could not be started. Rows of a removed question are removed with it.',
 review_decisions:'Immutable approve/deny/request-changes decision against an exact subject version, before/after data and settings policy. A polymorphic subject is validated by its workflow caller.',
 tool_events:'Append-only record of every MCP tool call: which stage and session made it, the request and the result (or rejection). A stage draft is rebuilt by replaying these, so a new session continues from them.'
};
notes.attention_items='Durable review inbox: something waiting on you, tied to its application and the stage that raised it. Immutable subject/version/context bind the decision to exact saved inputs. Mutable state/version records resolution or supersession; deleting history is forbidden.';
notes.screening_decisions='Append-only screening history and operator skip/requeue audit. decision distinguishes eligible, excluded, needs_review and skipped; reasons_json records why (matched, mismatch, or unknown/unstated). Only a definite mismatch excludes; an unstated field is needs_review, never a mismatch. Salary is normalized in place and currency is never converted.';
const db=openDatabase(':memory:');
let text=`${marker}\n\n## Schema ${SCHEMA_VERSION}: generated column and constraint reference\n\nGenerated by \`node packages/jobs/scripts/document-schema.mjs\` after building jobs.\nThe source is \`src/schema.ts\`; versions 9 and later migrate on open.\nMutable JSON payloads are not a substitute for adapter/workflow validation in later stages.\n\n`;
for(const row of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()){
 const table=row.name;
 text+=`### ${table}\n\n${notes[table]??''}\n\n| Column | Type | Nullable | Default | Key/reference |\n|---|---|---|---|---|\n`;
 const keys=db.prepare(`PRAGMA foreign_key_list(${table})`).all();
 for(const col of db.prepare(`PRAGMA table_info(${table})`).all()){
  const fk=keys.find(k=>k.from===col.name);
  text+=`| \`${col.name}\` | ${col.type} | ${col.notnull||col.pk?'no':'yes'} | ${col.dflt_value??'—'} | ${col.pk?'primary key':fk?`${fk.table}.${fk.to}`:'—'} |\n`;
 }
 text+=`\n<details><summary>Exact SQL, including checks and unique constraints</summary>\n\n\`\`\`sql\n${row.sql};\n\`\`\`\n\n</details>\n\n`;
}
text+='### Database-enforced immutable inputs\n\n```sql\n';
for(const r of db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all())text+=r.sql+';\n';
text+='```\n';db.close();
const existing=fs.readFileSync(file,'utf8').split(marker)[0];fs.writeFileSync(file,existing+text);
