/**
 * The jobs schema. Every historical input and output is retained, not overwritten.
 *
 * Agent work is modelled as stage runs, not processes. A stage run is one unit of work for
 * one application (assemble a resume, edit it, ...) whose state and progress live here. An
 * agent session is only whoever is working on it right now: sessions are disposable, each
 * has its own token, and starting a new one revokes the last, so a crashed or exhausted
 * agent is replaced without losing the stage's progress.
 */
export const pendingSubmissions = `CREATE TABLE stage_submissions(
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions(id), request_json TEXT CHECK(request_json IS NULL OR json_valid(request_json)), retry_at INTEGER NOT NULL
);`;
export const questionsTable = `CREATE TABLE questions (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 question TEXT NOT NULL CHECK(length(question)>0),
 answer_type TEXT NOT NULL,
 options_json TEXT NOT NULL CHECK(json_valid(options_json) AND json_type(options_json)='array'),
 match_key TEXT NOT NULL UNIQUE,
 answer_json TEXT CHECK(answer_json IS NULL OR json_valid(answer_json)),
 seen_in_json TEXT CHECK(seen_in_json IS NULL OR json_valid(seen_in_json)),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, answered_at TEXT,
 scope TEXT NOT NULL DEFAULT 'everywhere' CHECK(scope IN('everywhere','company','application')),
 answer_source_json TEXT CHECK(answer_source_json IS NULL OR json_valid(answer_source_json)),
 suggestion_json TEXT CHECK(suggestion_json IS NULL OR json_valid(suggestion_json)),
 suggest_checked_at TEXT
);`;
/**
 * The model's answer-bank suggestions, one row per request: what was asked and what came back
 * (the key travels only in the header). The suggestions themselves wait on each question
 * (`questions.suggestion_json`) until you save or clear them.
 */
export const suggestionRunsTable = `CREATE TABLE answer_suggestion_runs (
 id TEXT PRIMARY KEY NOT NULL, model TEXT NOT NULL, question_ids_json TEXT NOT NULL CHECK(json_valid(question_ids_json)),
 request_json TEXT NOT NULL CHECK(json_valid(request_json)), response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)),
 http_status INTEGER, outcome TEXT NOT NULL, detail TEXT NOT NULL, suggested INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);`;
/**
 * Answers that hold for one company or one application only (a question whose scope is not
 * `everywhere`). A row with no answer and a `declined` reason is one the answering agent
 * would not answer; it waits for you.
 */
export const scopedAnswersTable = `CREATE TABLE scoped_answers (
 question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
 scope TEXT NOT NULL CHECK(scope IN('company','application')), scope_key TEXT NOT NULL CHECK(length(scope_key)>0),
 label TEXT NOT NULL,
 answer_json TEXT CHECK(answer_json IS NULL OR json_valid(answer_json)),
 answered_by TEXT NOT NULL, declined TEXT, stage_run_id TEXT REFERENCES stage_runs(id),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(question_id,scope,scope_key)
);`;
/** Version 14: one job under several addresses (job_keys), and possible duplicates to decide (job_matches). */
export const jobMatchingTables = `CREATE TABLE job_keys (
 key TEXT PRIMARY KEY NOT NULL CHECK(length(key)>0), job_id TEXT NOT NULL REFERENCES jobs(id), created_at TEXT NOT NULL
);
CREATE INDEX job_keys_job ON job_keys(job_id);
CREATE TABLE job_matches (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), other_job_id TEXT NOT NULL REFERENCES jobs(id),
 similarity REAL NOT NULL, reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json)),
 state TEXT NOT NULL CHECK(state IN('open','same','different')), created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT,
 CHECK(job_id<>other_job_id), UNIQUE(job_id,other_job_id)
);
CREATE INDEX job_matches_open ON job_matches(state,job_id);`;
/** Each question put to a decision model (Jev) about an application, request and reply as sent and received. */
export const decisionsTable = `CREATE TABLE model_decisions (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id), question TEXT NOT NULL,
 model TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
 response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)), http_status INTEGER,
 choice TEXT, probability REAL, outcome TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX model_decisions_application ON model_decisions(application_id, created_at);`;
/** The pay each posting states, read from its text (null when none); a cache, read again when the reader changes. */
export const postingPayTable = `CREATE TABLE posting_pay (
 job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id), low REAL, high REAL, period TEXT,
 -- 1 when the posting states no period and it was read from the size of the figures.
 period_inferred INTEGER, raw TEXT,
 reader_version INTEGER NOT NULL, read_at TEXT NOT NULL
);`;
/** PDFs of résumés, made once per résumé text and layout; the file a site receives. */
export const resumeFilesTable = `CREATE TABLE resume_files (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text_hash BLOB NOT NULL REFERENCES resume_texts(hash), layout TEXT NOT NULL,
 filename TEXT NOT NULL, mime_type TEXT NOT NULL,
 file BLOB NOT NULL CHECK(typeof(file)='blob' AND substr(file,1,5)=X'255044462D'),
 created_at TEXT NOT NULL
);
CREATE INDEX resume_files_text ON resume_files(text_hash, layout);`;
/** Version 19: interview rounds on a submitted case. A round has a time and a type; notes are optional. */
export const INTERVIEW_TYPES = ["HR Screening", "Hiring Manager Interview", "Technical Interview", "Team Interview"] as const;
export const interviewsTable = `CREATE TABLE interviews (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
 scheduled_at TEXT NOT NULL CHECK(length(scheduled_at)>0), type TEXT NOT NULL CHECK(type IN(${INTERVIEW_TYPES.map(type => `'${type}'`).join(",")})),
 notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX interviews_application ON interviews(application_id);`;
/** Version 21: company boards the board finder found, checked and proposed as sources. */
export const boardFinderTables = `CREATE TABLE board_candidates (
 id TEXT PRIMARY KEY NOT NULL, board_key TEXT NOT NULL UNIQUE, adapter_id TEXT NOT NULL, board_id TEXT NOT NULL, region TEXT,
 company_name TEXT, example_url TEXT NOT NULL,
 found_via_json TEXT NOT NULL CHECK(json_valid(found_via_json)),
 state TEXT NOT NULL CHECK(state IN('found','checked','invalid','added','dismissed')),
 check_json TEXT CHECK(check_json IS NULL OR json_valid(check_json)), checked_at TEXT,
 source_id TEXT REFERENCES sources(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX board_candidates_state ON board_candidates(state,updated_at);
CREATE TABLE board_finder_runs (
 id TEXT PRIMARY KEY NOT NULL, via TEXT NOT NULL, options_json TEXT NOT NULL CHECK(json_valid(options_json)),
 state TEXT NOT NULL CHECK(state IN('running','completed','partial','failed')),
 counts_json TEXT CHECK(counts_json IS NULL OR json_valid(counts_json)),
 checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
 error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
 created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX board_finder_runs_via ON board_finder_runs(via,created_at);`;
export const schema = `
CREATE TABLE settings_revisions (
 revision INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
 actor TEXT NOT NULL, value_json TEXT NOT NULL CHECK(json_valid(value_json))
);
CREATE TABLE events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at TEXT NOT NULL,
 kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
);
CREATE INDEX events_subject ON events(subject_type,subject_id,id);
CREATE TABLE source_policies (
 id TEXT PRIMARY KEY NOT NULL, scope_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 adapter_id TEXT NOT NULL, site_url TEXT NOT NULL, terms_url TEXT, reviewed_at TEXT,
 capabilities_json TEXT NOT NULL CHECK(json_valid(capabilities_json)),
 restrictions_json TEXT NOT NULL CHECK(json_valid(restrictions_json)), created_at TEXT NOT NULL,
 UNIQUE(scope_key,revision)
);
CREATE TABLE sources (
 id TEXT PRIMARY KEY NOT NULL, adapter_id TEXT NOT NULL, source_key TEXT NOT NULL,
 config_json TEXT NOT NULL CHECK(json_valid(config_json)), enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
 policy_id TEXT REFERENCES source_policies(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(adapter_id,source_key)
);
CREATE TABLE search_runs (
 id TEXT PRIMARY KEY NOT NULL, source_id TEXT NOT NULL REFERENCES sources(id),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 state TEXT NOT NULL CHECK(state IN('queued','running','completed','failed','blocked')),
 checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
 created_at TEXT NOT NULL, finished_at TEXT, error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json))
);
CREATE TABLE jobs (
 id TEXT PRIMARY KEY NOT NULL, canonical_url TEXT NOT NULL, dedup_key TEXT NOT NULL UNIQUE,
 company TEXT NOT NULL, title TEXT NOT NULL, location TEXT,
 normalized_json TEXT NOT NULL CHECK(json_valid(normalized_json)),
 discovered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, match_key TEXT
);
CREATE INDEX jobs_company ON jobs(company);
CREATE INDEX jobs_match_key ON jobs(match_key);
CREATE TABLE job_aliases (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), source_id TEXT NOT NULL REFERENCES sources(id),
 external_id TEXT NOT NULL, original_url TEXT NOT NULL, discovered_at TEXT NOT NULL,
 UNIQUE(source_id,external_id)
);
CREATE INDEX job_aliases_job ON job_aliases(job_id, discovered_at);
CREATE TABLE screenshots (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 image BLOB NOT NULL CHECK(typeof(image)='blob' AND substr(image,1,4)=X'52494646' AND substr(image,9,4)=X'57454250'),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE resume_texts (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text TEXT NOT NULL CHECK(typeof(text)='text' AND length(text)>0),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE receipts (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text TEXT NOT NULL CHECK(typeof(text)='text' AND length(text)>0),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE job_snapshots (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id),
 purpose TEXT NOT NULL CHECK(purpose IN('discovery','tailoring','application_preflight')),
 captured_at TEXT NOT NULL, fetched_url TEXT NOT NULL, final_url TEXT NOT NULL,
 description_text TEXT NOT NULL, screenshot_hash BLOB REFERENCES screenshots(hash),
 content_hash TEXT NOT NULL, capture_version TEXT NOT NULL,
 capture_json TEXT NOT NULL CHECK(json_valid(capture_json)),
 completeness TEXT NOT NULL CHECK(completeness IN('complete','partial','failed')),
 failure_detail TEXT,
 CHECK(purpose!='application_preflight' OR completeness!='complete' OR
       (length(trim(description_text))>0 AND screenshot_hash IS NOT NULL))
);
CREATE TABLE profile_revisions (
 id TEXT PRIMARY KEY NOT NULL, profile_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 data_json TEXT NOT NULL CHECK(json_valid(data_json)), evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
 created_at TEXT NOT NULL, UNIQUE(profile_id,revision)
);
CREATE TABLE bullet_revisions (
 id TEXT PRIMARY KEY NOT NULL, bullet_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 profile_revision_id TEXT NOT NULL REFERENCES profile_revisions(id), prose TEXT NOT NULL,
 tags_json TEXT NOT NULL CHECK(json_valid(tags_json)), filters_json TEXT NOT NULL CHECK(json_valid(filters_json)),
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)), created_at TEXT NOT NULL, UNIQUE(bullet_id,revision)
);
CREATE TABLE template_revisions (
 id TEXT PRIMARY KEY NOT NULL, template_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 data_json TEXT NOT NULL CHECK(json_valid(data_json)), created_at TEXT NOT NULL, UNIQUE(template_id,revision)
);
CREATE TABLE scheduler_lock (
 name TEXT PRIMARY KEY NOT NULL CHECK(name='main'), owner TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation>0), lease_expires_at INTEGER NOT NULL
);
CREATE TABLE stage_runs (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
 stage TEXT NOT NULL, parent_stage_run_id TEXT REFERENCES stage_runs(id),
 state TEXT NOT NULL CHECK(state IN('pending','dispatched','done','failed','cancelled')),
 input_json TEXT NOT NULL CHECK(json_valid(input_json)),
 prompt_id TEXT NOT NULL, prompt_text TEXT NOT NULL, skills_json TEXT NOT NULL CHECK(json_valid(skills_json)),
 instructions TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL,
 tools_json TEXT NOT NULL CHECK(json_valid(tools_json)), permissions_json TEXT NOT NULL CHECK(json_valid(permissions_json)),
 revision_hashes_json TEXT NOT NULL CHECK(json_valid(revision_hashes_json)),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)), result_at TEXT,
 resume_version_id TEXT, outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)),
 available_at INTEGER NOT NULL, dispatch_failures INTEGER NOT NULL DEFAULT 0, auto_resumes INTEGER NOT NULL DEFAULT 0,
 last_activity_at INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX stage_runs_state ON stage_runs(state,available_at,created_at);
CREATE INDEX stage_runs_application ON stage_runs(application_id,created_at);
CREATE TABLE agent_sessions (
 id TEXT PRIMARY KEY NOT NULL, stage_run_id TEXT NOT NULL REFERENCES stage_runs(id), sequence INTEGER NOT NULL,
 provider TEXT NOT NULL, instance TEXT NOT NULL, external_id TEXT, token_hash TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL CHECK(state IN('requested','open','failed','replaced','closed')),
 reason TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, closed_at TEXT, last_activity_at INTEGER,
 UNIQUE(stage_run_id,sequence)
);
${pendingSubmissions}
CREATE TABLE resume_versions (
 id TEXT PRIMARY KEY NOT NULL, job_snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id),
 profile_revision_id TEXT NOT NULL REFERENCES profile_revisions(id), template_revision_id TEXT NOT NULL REFERENCES template_revisions(id),
 parent_resume_id TEXT REFERENCES resume_versions(id), stage_run_id TEXT REFERENCES stage_runs(id),
 phase TEXT NOT NULL CHECK(phase IN('build','edit','render')),
 source_json TEXT NOT NULL CHECK(json_valid(source_json)),
 selected_bullets_json TEXT NOT NULL CHECK(json_valid(selected_bullets_json)),
 edits_json TEXT NOT NULL CHECK(json_valid(edits_json)),
 text_hash BLOB NOT NULL REFERENCES resume_texts(hash), created_at TEXT NOT NULL
);
CREATE TABLE applications (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
 state TEXT NOT NULL, current_stage TEXT,
 selected_resume_id TEXT REFERENCES resume_versions(id), policy_id TEXT REFERENCES source_policies(id),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 block_reason TEXT,
 review_overrides_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(review_overrides_json)),
 priority INTEGER, priority_json TEXT CHECK(priority_json IS NULL OR json_valid(priority_json)),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 state_code TEXT, state_reason TEXT
);
CREATE TABLE application_attempts (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
 idempotency_key TEXT NOT NULL UNIQUE, adapter_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN('draft','approved','submitting','submitted','rejected','unknown','cancelled')),
 snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id), resume_id TEXT NOT NULL REFERENCES resume_versions(id),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision), policy_id TEXT NOT NULL REFERENCES source_policies(id),
 manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
 preflight_at TEXT NOT NULL, send_started_at TEXT, finished_at TEXT,
 outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)),
 receipt_hash BLOB REFERENCES receipts(hash), receipt_screenshot_hash BLOB REFERENCES screenshots(hash), created_at TEXT NOT NULL
);
${questionsTable}
${scopedAnswersTable}
${jobMatchingTables}
${resumeFilesTable}
${decisionsTable}
${postingPayTable}
${interviewsTable}
${boardFinderTables}
${suggestionRunsTable}
CREATE TABLE review_decisions (
 id TEXT PRIMARY KEY NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_version TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN('approve','deny','request_changes')), reason TEXT,
 before_json TEXT NOT NULL CHECK(json_valid(before_json)), after_json TEXT NOT NULL CHECK(json_valid(after_json)),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision), created_at TEXT NOT NULL
);
CREATE TABLE attention_items (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT REFERENCES applications(id), stage_run_id TEXT REFERENCES stage_runs(id),
 subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_version TEXT NOT NULL,
 title TEXT NOT NULL, detail TEXT NOT NULL, context_json TEXT NOT NULL CHECK(json_valid(context_json)),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 state TEXT NOT NULL DEFAULT 'open' CHECK(state IN('open','resolved','superseded')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 decision_id TEXT REFERENCES review_decisions(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX attention_open ON attention_items(state,subject_type,subject_id);
CREATE TABLE stage_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, application_id TEXT NOT NULL REFERENCES applications(id),
 stage TEXT NOT NULL, entered_at TEXT NOT NULL, entered_by TEXT NOT NULL, detail TEXT,
 stage_run_id TEXT REFERENCES stage_runs(id),
 finished_at TEXT, outcome TEXT, produced_by TEXT, result TEXT,
 result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
 artifacts_json TEXT CHECK(artifacts_json IS NULL OR json_valid(artifacts_json))
);
CREATE INDEX stage_history_application ON stage_history(application_id,id);
CREATE INDEX stage_history_stage ON stage_history(stage,entered_at);
CREATE TABLE screening_decisions (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id),
 source_id TEXT REFERENCES sources(id), settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 decision TEXT NOT NULL CHECK(decision IN('eligible','excluded','needs_review','skipped')),
 score REAL NOT NULL, reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json)),
 actor TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX screening_job ON screening_decisions(job_id,created_at);
CREATE TABLE tool_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),
 session_id TEXT NOT NULL REFERENCES agent_sessions(id), sequence INTEGER NOT NULL,
 tool_id TEXT NOT NULL, tool_version TEXT NOT NULL,
 request_json TEXT NOT NULL CHECK(json_valid(request_json)), result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
 state TEXT NOT NULL CHECK(state IN('succeeded','rejected')),
 occurred_at TEXT NOT NULL, UNIQUE(stage_run_id,sequence)
);
CREATE TABLE spawner_exchanges (
 id INTEGER PRIMARY KEY AUTOINCREMENT, stage_run_id TEXT REFERENCES stage_runs(id), session_id TEXT REFERENCES agent_sessions(id),
 provider TEXT NOT NULL, instance TEXT NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL,
 request_json TEXT CHECK(request_json IS NULL OR json_valid(request_json)),
 status INTEGER, response_text TEXT, error TEXT,
 started_at TEXT NOT NULL, duration_ms INTEGER NOT NULL CHECK(duration_ms>=0)
);
CREATE INDEX spawner_exchanges_run ON spawner_exchanges(stage_run_id,id);
CREATE TRIGGER stage_input_immutable BEFORE UPDATE OF id,application_id,stage,parent_stage_run_id,input_json,prompt_id,prompt_text,skills_json,instructions,harness,model,tools_json,permissions_json,revision_hashes_json,settings_revision,created_at ON stage_runs
 BEGIN SELECT RAISE(ABORT,'immutable stage input'); END;
CREATE TRIGGER stage_result_once BEFORE UPDATE OF result_json ON stage_runs
 WHEN OLD.result_json IS NOT NULL AND NEW.result_json IS NOT OLD.result_json
 BEGIN SELECT RAISE(ABORT,'stage result already submitted'); END;
CREATE TRIGGER stage_no_delete BEFORE DELETE ON stage_runs BEGIN SELECT RAISE(ABORT,'retain stage history'); END;
CREATE TRIGGER session_input_immutable BEFORE UPDATE OF id,stage_run_id,sequence,provider,instance,token_hash,reason,created_at ON agent_sessions
 BEGIN SELECT RAISE(ABORT,'immutable session input'); END;
CREATE TRIGGER session_external_once BEFORE UPDATE OF external_id ON agent_sessions
 WHEN OLD.external_id IS NOT NULL AND NEW.external_id IS NOT OLD.external_id
 BEGIN SELECT RAISE(ABORT,'session identity already assigned'); END;
CREATE TRIGGER session_no_delete BEFORE DELETE ON agent_sessions BEGIN SELECT RAISE(ABORT,'retain session history'); END;
CREATE TRIGGER stage_history_entry_immutable BEFORE UPDATE OF id,application_id,stage,entered_at,entered_by,detail,stage_run_id ON stage_history
 BEGIN SELECT RAISE(ABORT,'immutable stage entry'); END;
CREATE TRIGGER stage_history_finished_once BEFORE UPDATE ON stage_history WHEN OLD.finished_at IS NOT NULL
 BEGIN SELECT RAISE(ABORT,'stage already finished'); END;
CREATE TRIGGER stage_history_no_delete BEFORE DELETE ON stage_history BEGIN SELECT RAISE(ABORT,'retain stage history'); END;
CREATE TRIGGER attention_input_immutable BEFORE UPDATE OF id,application_id,stage_run_id,subject_type,subject_id,subject_version,title,detail,context_json,settings_revision,created_at ON attention_items
 BEGIN SELECT RAISE(ABORT,'immutable review input'); END;
CREATE TRIGGER attention_no_delete BEFORE DELETE ON attention_items BEGIN SELECT RAISE(ABORT,'retain review history'); END;
CREATE TRIGGER attempt_no_delete BEFORE DELETE ON application_attempts BEGIN SELECT RAISE(ABORT,'retain application history'); END;
CREATE TRIGGER attempt_input_immutable BEFORE UPDATE OF id,application_id,idempotency_key,adapter_id,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at ON application_attempts
 BEGIN SELECT RAISE(ABORT,'immutable attempt input'); END;
`;
/** Append-only tables: no row is ever updated or deleted. */
export const immutableTables = ["settings_revisions","resume_texts","resume_files","screenshots","receipts","events","source_policies","job_snapshots",
  "profile_revisions","bullet_revisions","template_revisions","resume_versions","review_decisions","screening_decisions",
  "tool_events","spawner_exchanges"];
