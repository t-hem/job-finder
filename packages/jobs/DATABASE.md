# Jobs database design and schema reference

The generated reference below lists the current schema version, tables and constraints.
Update it in the same stage as every schema/column/constraint change.

## Ownership and files

Only the jobs app opens `JOBS_DIR/jobs.sqlite` (default:
`data/jobs.sqlite` at the repository root, gitignored). Switchboard and the future review loop
must not open it. SQLite WAL and shared-memory sidecars are normal. The private jobs
service secret, bind port, allowed hosts and origins, the Switchboard key and the OpenRouter key live in `service.json`, and the code inbox's login in `email-inbox.json`, not this DB.
Tokens, cookies and passwords do not belong in settings JSON or historical snapshots.

The driver is Node 22.23.2's built-in `node:sqlite` (`DatabaseSync`), verified with
SQLite 3.51.3. It uses prepared statements, synchronous short transactions, foreign
keys enabled, WAL journaling and `busy_timeout=5000`. Source: `src/database.ts`; settings access: `src/store.ts`.
No ORM. `PRAGMA user_version` is the schema version. The Node minor line is constrained
until tested against a new runtime; the built-in SQLite API is experimental there.

## Version 1: `settings_revisions`

Every successful settings update appends a row. The highest revision is current.
Old rows are audit history and must not be rewritten or deleted by application code.

| Column | SQLite type / constraints | Meaning |
|---|---|---|
| `revision` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Monotonic settings revision; also the optimistic-concurrency token exposed to clients. IDs need not be contiguous. |
| `created_at` | `TEXT NOT NULL` | UTC ISO-8601 timestamp from `new Date().toISOString()` when the revision was written. The API calls it `updatedAt`. |
| `actor` | `TEXT NOT NULL` | `bootstrap` for initial defaults, `operator` for authenticated API saves. Single-user app; this is an action origin, not a user/account model. |
| `value_json` | `TEXT NOT NULL CHECK(json_valid(value_json))` | Complete versioned settings snapshot. Validated by the API schema before storage; contains no credentials. |

Initial defaults are inserted transactionally with schema creation. Updating uses
`BEGIN IMMEDIATE`, reads the current revision inside the transaction, compares it to
`expectedRevision`, appends a new row, and commits. A stale client gets HTTP 409; an
invalid API payload gets HTTP 400 with field errors and no database mutation. A SQL
failure rolls the transaction back. No in-memory settings cache can hide another
connection's successful save.

### `value_json` schemaVersion 1

The TypeScript type and strict JSON Schema are in `src/settings.ts`. Keys are required unless
marked optional below; unknown keys, coercion and silent field removal are prohibited at the API.

| JSON field | Type / default | Purpose and current behavior |
|---|---|---|
| `schemaVersion` | integer, exactly `1` | Settings document contract, separate from SQLite schema version. |
| `enabled` | boolean, `false` | Master workflow preference. Disabled by default; enabling it lets discovery and gated submission run. |
| `paused` | boolean, `true` | Operator pause preference, read directly from committed settings. |
| `mode` | `draft`, `review`, or `automatic`; default `draft` | Automation policy. `draft` never sends; `review` requires a matching approval; `automatic` additionally needs an explicit per-site opt-in. |
| `reviews.resume` | `required` or `auto`; default `auto` | Whether a tailored résumé waits for your approval. An application can override it (`applications.review_overrides_json`). |
| `reviews.application` | `required` or `auto`; default `required` | Whether a filled application waits for your approval. Automatic sends still need the site's `autoSubmit`. |
| `spawner.provider` | string, default `switchboard` | A registered spawner provider (`switchboard`, or `manual` to hand every stage off by hand); unknown ids are refused at save. No arbitrary plugin loading. |
| `spawner.baseUrl` | HTTP(S) URI, default `http://127.0.0.1:7777` | Connection base URL. Credentials, query and fragment are rejected. No startup request is sent. |
| `spawner.bridgeUrl` | optional URI | MCP address agents use; default this service's `/mcp`. |
| `spawner.maxConcurrent` | integer 1–100, default `4` | Agent sessions running at once (idle ones do not count). |
| `spawner.idleMinutes` | integer 1–10080, default `30` | Minutes without a tool call before a stage counts as idle. |
| `spawner.autoResume` | boolean, default `false` | Replace an idle, stalled or closed agent with a new session, at most 3 times per stage. |
| `perCompany` | optional integer 1–100, default `3` | Applications per company queued or under way; the rest of a company's eligible jobs are `held`, best first, and move up as places free. |
| `perStaffingFirm` | optional integer 1–500, default `25` | The same limit for a staffing firm (TEKsystems, Apex), which posts for many clients. |
| `autoStart` | optional `{perRun 0–100, everyMinutes 5–1440}`; off when absent or `perRun` is 0 | Start the next `perRun` jobs at the top of the queue every `everyMinutes`. |
| `jevThresholdPercent` | optional integer 50–100, default `80` | Jev's answer on a close call about the résumé kind is taken at this probability or above. |
| `quickCopy` | optional list (up to 20) of `{label, value}` | Things pasted into forms often (profile links), shown on the Answers page with a copy button. |

All these fields can be edited/imported/exported through the standalone structured
settings editor. Runtime status truthfully returns `disabled`, `paused`, `idle`
or `running`, with `dispatchAvailable=false` whenever jobs are disabled or paused.
Decisions record their actor, and screening/review decisions store the settings revision
they were committed against.

## Migrations and recovery boundaries

Version 0 is accepted only for an empty database. Schema creation plus initial settings
are one transaction. An unversioned database with existing tables is refused; unknown
nonzero versions are refused before any journal/schema changes. Startup never drops
unrecognized tables or invents an upgrade path. Tests compare the entire DB file before
and after a refused future-version open.

Version 1 is the shipped settings-only schema. Version 2 adds the tables and triggers
listed below in one `BEGIN IMMEDIATE` transaction. Versions before 9 were pre-release layouts
and are refused; from 9 on, each version upgrades in place at startup, in order (the steps are
in `src/database.ts`). The migration rechecks the version
under the write lock; failure rolls back both DDL and `user_version`. Future migrations
must preserve historical values and add a tested upgrade from each shipped version.
Never modify a shipped migration to reinterpret existing rows.

## Relationships and data conventions

- `jobs` is a mutable deduplicated projection; `job_aliases` maps each source identity.
  `job_snapshots` preserves each observation. A resume references an exact snapshot,
  profile and template revision. Every edit/render is another `resume_versions` row.
- One `applications` row represents a canonical job. Multiple `application_attempts`
  may exist, each pinned to a resume, preflight snapshot, settings and site policy.
  Site delivery is not exactly-once simply because the local idempotency key is unique.
- `stage_runs` records each unit of agent work, with the full stage prompt text, skills,
  instructions, model, tool definitions and permissions used then; the prompt files in
  `stage-prompts/` may change without changing old stages. `agent_sessions` records each disposable session on a
  stage. `tool_events` is append-only and is what a new session resumes from.
- `stage_history` has one row per stage an application entered. Stage names are free strings;
  nothing validates transitions. A finished row never changes.
- UTC ISO strings describe observed/history times. Scheduling/deadline/lease values
  are integer UTC epoch milliseconds. Text IDs are non-null stable opaque identifiers.
  JSON columns require valid JSON; their richer domain shape belongs to each future
  adapter/workflow validator. Empty placeholder objects are not production evidence.
- SQL foreign keys enforce concrete references; generic event/review subject IDs are
  polymorphic and require caller validation. Snapshot hashes, selected bullet revision
  IDs/order and capture metadata need caller validation too. Do not claim arbitrary
  SQL inserts enforce the entire application state machine.
- All evidence/history tables reject updates/deletes. Mutable projection/state columns
  have narrowly pinned immutable inputs. Run session identity can be assigned once;
  replacement execution requires a new attempt/run. No retention deletion is implemented. Backups retain historical rows.
- No credentials in these columns. Redact tokens, cookies, headers and passwords at
  ingestion/tool boundaries before persisting otherwise detailed context. Audit is
  local single-user history, not a tamper-proof record against the machine owner.

## Stored files live in the database

Nothing is written as a loose file. Screenshots (WebP), résumé texts and send receipts each
have a table of their own (`screenshots`, `resume_texts`, `receipts`), keyed by the 32-byte
SHA-256 of their content, with no other columns besides the content and `created_at`. Résumé
PDFs (`resume_files`) are keyed the same way, with the résumé text and layout they were made from. The
large columns therefore never sit in a table that is scanned for other reasons. Rows are
immutable; storing the same content twice is a no-op; a read checks the content against
its key. Because the row and every reference to it are written in one SQLite transaction,
there is no window where a reference exists without its content.

The only files under the data directory besides the database are `service.json`, the optional
`email-inbox.json` (the code inbox's login), `career-library.json` (the editable career library,
read into revisions here; see the service README), the supervised browser's profile, and
`uploads/`, where a verified copy of a résumé text is
written under the application's own name because a browser can only upload a file; each copy
is deleted as soon as the browser session that used it closes.

Lease clocks use this machine's wall clock; a clock change can delay expiry or trigger
conservative reconciliation. Fences remain necessary even on one machine.

## Backup, restore and inspection

`src/backup.ts` uses SQLite's online backup API for a consistent snapshot. Everything lives
in the database, so the archive is that file plus a manifest recording the schema version
and the file's exact SHA-256. Both are flushed before publication into a new archive
directory.

Restore requires a **new directory**, verifies DB integrity/FKs and the database against
its manifest hash, then appends disabled/paused settings with actor `restore`, closes open
agent sessions, clears the scheduler lock and stage submissions, and appends an audit
event. Sends caught mid-flight stay `submitting` in the copy (health reports them as
`submission_in_flight`); the copy's first writable start marks each one unknown, records
the stage and opens a reconciliation, exactly as after a crash, so none is retried. A
`--read-only` copy changes nothing, so it keeps reporting them.

`data-cli backup` records an `archive.backup` event in the live database only after the
archive is complete; health's `lastBackupAt` comes from it. The archive does not hold
its own record. Completed history and run identities remain available
for reconciliation. It does not kill, recreate or assume the death of real child agents.
Never run original and restored copies against the same spawner as active schedulers.

`service.json` and credentials are intentionally excluded. Partial directories remain
for diagnosis after failures; only a completed, verified archive should be restored.
A failed archive does not modify the live source. Commands are in README.md. Inspection
and backup open an existing matching-schema DB read-only; they do not bootstrap tokens,
create a database, or migrate it. SQLite may manage its ordinary WAL read sidecars.

## Verified storage behavior

`test/storage.test.ts` covers fresh and shipped-v1 migrations, transactional migration
failure, FK/dedup/immutable/preflight constraints, stored texts checked against their
hashes,
three independent competing scheduler processes, pause checks, stale fencing, bounded
retry, unresolved children, cancellation, interrupted sends, audit rollback and backup/
restore. `test/scaffold.test.ts` covers unchanged refusal of future schema versions.
The subprocess fixture uses disposable data and starts no model or external service.

<!-- generated-schema -->

## Schema 22: generated column and constraint reference

Generated by `node packages/jobs/scripts/document-schema.mjs` after building jobs.
The source is `src/schema.ts`; versions 9 and later migrate on open.
Mutable JSON payloads are not a substitute for adapter/workflow validation in later stages.

### agent_sessions

One agent session working on a stage run. Disposable: starting a new one (resume, auto-resume, handoff) marks the previous one replaced, which revokes its token. Only the token hash is stored. external_id is the spawner session id, assignable once.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `stage_run_id` | TEXT | no | — | stage_runs.id |
| `sequence` | INTEGER | no | — | — |
| `provider` | TEXT | no | — | — |
| `instance` | TEXT | no | — | — |
| `external_id` | TEXT | yes | — | — |
| `token_hash` | TEXT | no | — | — |
| `state` | TEXT | no | — | — |
| `reason` | TEXT | no | — | — |
| `error` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `closed_at` | TEXT | yes | — | — |
| `last_activity_at` | INTEGER | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE agent_sessions (
 id TEXT PRIMARY KEY NOT NULL, stage_run_id TEXT NOT NULL REFERENCES stage_runs(id), sequence INTEGER NOT NULL,
 provider TEXT NOT NULL, instance TEXT NOT NULL, external_id TEXT, token_hash TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL CHECK(state IN('requested','open','failed','replaced','closed')),
 reason TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, closed_at TEXT, last_activity_at INTEGER,
 UNIQUE(stage_run_id,sequence)
);
```

</details>

### answer_suggestion_runs

One request to the model for answer-bank suggestions: the question ids asked about, the request and reply as sent and received (the key travels only in the header), the HTTP status, outcome (answered, unreadable, refused, unavailable) and how many suggestions were kept.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `model` | TEXT | no | — | — |
| `question_ids_json` | TEXT | no | — | — |
| `request_json` | TEXT | no | — | — |
| `response_json` | TEXT | yes | — | — |
| `http_status` | INTEGER | yes | — | — |
| `outcome` | TEXT | no | — | — |
| `detail` | TEXT | no | — | — |
| `suggested` | INTEGER | no | 0 | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE answer_suggestion_runs (
 id TEXT PRIMARY KEY NOT NULL, model TEXT NOT NULL, question_ids_json TEXT NOT NULL CHECK(json_valid(question_ids_json)),
 request_json TEXT NOT NULL CHECK(json_valid(request_json)), response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)),
 http_status INTEGER, outcome TEXT NOT NULL, detail TEXT NOT NULL, suggested INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
```

</details>

### application_attempts

Durable external send intent and outcome. idempotency_key protects local duplicate attempts; it does not guarantee exactly-once website delivery. Manifest, evidence, resume and policy/settings references cannot change after insertion. Receipt/outcome fields retain observed or operator-confirmed evidence.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `application_id` | TEXT | no | — | applications.id |
| `idempotency_key` | TEXT | no | — | — |
| `adapter_id` | TEXT | no | — | — |
| `state` | TEXT | no | — | — |
| `snapshot_id` | TEXT | no | — | job_snapshots.id |
| `resume_id` | TEXT | no | — | resume_versions.id |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `policy_id` | TEXT | no | — | source_policies.id |
| `manifest_json` | TEXT | no | — | — |
| `preflight_at` | TEXT | no | — | — |
| `send_started_at` | TEXT | yes | — | — |
| `finished_at` | TEXT | yes | — | — |
| `outcome_json` | TEXT | yes | — | — |
| `receipt_hash` | BLOB | yes | — | receipts.hash |
| `receipt_screenshot_hash` | BLOB | yes | — | screenshots.hash |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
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
```

</details>

### applications

Current per-job application projection; one application per canonical job, with multiple explicit attempts when appropriate. state gates sending; current_stage mirrors the open stage_history row; review_overrides_json holds this application's own review policies; priority and priority_json rank an eligible job for the per-company limit (state held when past it).

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `state` | TEXT | no | — | — |
| `current_stage` | TEXT | yes | — | — |
| `selected_resume_id` | TEXT | yes | — | resume_versions.id |
| `policy_id` | TEXT | yes | — | source_policies.id |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `block_reason` | TEXT | yes | — | — |
| `review_overrides_json` | TEXT | no | '{}' | — |
| `priority` | INTEGER | yes | — | — |
| `priority_json` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |
| `state_code` | TEXT | yes | — | — |
| `state_reason` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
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
```

</details>

### attention_items

Durable review inbox: something waiting on you, tied to its application and the stage that raised it. Immutable subject/version/context bind the decision to exact saved inputs. Mutable state/version records resolution or supersession; deleting history is forbidden.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `application_id` | TEXT | yes | — | applications.id |
| `stage_run_id` | TEXT | yes | — | stage_runs.id |
| `subject_type` | TEXT | no | — | — |
| `subject_id` | TEXT | no | — | — |
| `subject_version` | TEXT | no | — | — |
| `title` | TEXT | no | — | — |
| `detail` | TEXT | no | — | — |
| `context_json` | TEXT | no | — | — |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `state` | TEXT | no | 'open' | — |
| `version` | INTEGER | no | 1 | — |
| `decision_id` | TEXT | yes | — | review_decisions.id |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE attention_items (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT REFERENCES applications(id), stage_run_id TEXT REFERENCES stage_runs(id),
 subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_version TEXT NOT NULL,
 title TEXT NOT NULL, detail TEXT NOT NULL, context_json TEXT NOT NULL CHECK(json_valid(context_json)),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 state TEXT NOT NULL DEFAULT 'open' CHECK(state IN('open','resolved','superseded')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 decision_id TEXT REFERENCES review_decisions(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

</details>

### board_candidates

Company boards the board finder found (HN Who's Hiring, Common Crawl) on sites a source adapter reads. board_key is adapter:region:board, case-folded. state: found, checked (check_json: postings, how many your filters keep, sample titles), invalid (its adapter could not read it), added (source_id), dismissed (never proposed again). found_via_json keeps up to 10 sightings.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `board_key` | TEXT | no | — | — |
| `adapter_id` | TEXT | no | — | — |
| `board_id` | TEXT | no | — | — |
| `region` | TEXT | yes | — | — |
| `company_name` | TEXT | yes | — | — |
| `example_url` | TEXT | no | — | — |
| `found_via_json` | TEXT | no | — | — |
| `state` | TEXT | no | — | — |
| `check_json` | TEXT | yes | — | — |
| `checked_at` | TEXT | yes | — | — |
| `source_id` | TEXT | yes | — | sources.id |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE board_candidates (
 id TEXT PRIMARY KEY NOT NULL, board_key TEXT NOT NULL UNIQUE, adapter_id TEXT NOT NULL, board_id TEXT NOT NULL, region TEXT,
 company_name TEXT, example_url TEXT NOT NULL,
 found_via_json TEXT NOT NULL CHECK(json_valid(found_via_json)),
 state TEXT NOT NULL CHECK(state IN('found','checked','invalid','added','dismissed')),
 check_json TEXT CHECK(check_json IS NULL OR json_valid(check_json)), checked_at TEXT,
 source_id TEXT REFERENCES sources(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

</details>

### board_finder_runs

One board finder harvest: which harvester, its options, counts, and a checkpoint a partial run resumes from (Common Crawl pages per host).

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `via` | TEXT | no | — | — |
| `options_json` | TEXT | no | — | — |
| `state` | TEXT | no | — | — |
| `counts_json` | TEXT | yes | — | — |
| `checkpoint_json` | TEXT | yes | — | — |
| `error_json` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `finished_at` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE board_finder_runs (
 id TEXT PRIMARY KEY NOT NULL, via TEXT NOT NULL, options_json TEXT NOT NULL CHECK(json_valid(options_json)),
 state TEXT NOT NULL CHECK(state IN('running','completed','partial','failed')),
 counts_json TEXT CHECK(counts_json IS NULL OR json_valid(counts_json)),
 checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
 error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
 created_at TEXT NOT NULL, finished_at TEXT
);
```

</details>

### bullet_revisions

Immutable prose plus tags, selection filters and evidence, tied to a specific applicant profile revision. Rewording produces a new revision.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `bullet_id` | TEXT | no | — | — |
| `revision` | INTEGER | no | — | — |
| `profile_revision_id` | TEXT | no | — | profile_revisions.id |
| `prose` | TEXT | no | — | — |
| `tags_json` | TEXT | no | — | — |
| `filters_json` | TEXT | no | — | — |
| `evidence_json` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE bullet_revisions (
 id TEXT PRIMARY KEY NOT NULL, bullet_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 profile_revision_id TEXT NOT NULL REFERENCES profile_revisions(id), prose TEXT NOT NULL,
 tags_json TEXT NOT NULL CHECK(json_valid(tags_json)), filters_json TEXT NOT NULL CHECK(json_valid(filters_json)),
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)), created_at TEXT NOT NULL, UNIQUE(bullet_id,revision)
);
```

</details>

### events

Append-only ordered audit. Subject type/ID are a generic cross-entity reference; callers must supply sanitized payloads without credentials.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | INTEGER | no | — | primary key |
| `occurred_at` | TEXT | no | — | — |
| `kind` | TEXT | no | — | — |
| `subject_type` | TEXT | no | — | — |
| `subject_id` | TEXT | no | — | — |
| `payload_json` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at TEXT NOT NULL,
 kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
);
```

</details>

### interviews



| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `application_id` | TEXT | no | — | applications.id |
| `scheduled_at` | TEXT | no | — | — |
| `type` | TEXT | no | — | — |
| `notes` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE interviews (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id),
 scheduled_at TEXT NOT NULL CHECK(length(scheduled_at)>0), type TEXT NOT NULL CHECK(type IN('HR Screening','Hiring Manager Interview','Technical Interview','Team Interview')),
 notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

</details>

### job_aliases

Original source identity and URL mapped to a canonical job; source/external ID pairs cannot be duplicated.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `source_id` | TEXT | no | — | sources.id |
| `external_id` | TEXT | no | — | — |
| `original_url` | TEXT | no | — | — |
| `discovered_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE job_aliases (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), source_id TEXT NOT NULL REFERENCES sources(id),
 external_id TEXT NOT NULL, original_url TEXT NOT NULL, discovered_at TEXT NOT NULL,
 UNIQUE(source_id,external_id)
);
```

</details>

### job_keys

ATS posting keys (greenhouse:<id>, lever:<uuid>, breezy:<site>:<id>…) read from every address a job was seen at. A posting key names one posting, so a new address with a known key is the same job.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `key` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE job_keys (
 key TEXT PRIMARY KEY NOT NULL CHECK(length(key)>0), job_id TEXT NOT NULL REFERENCES jobs(id), created_at TEXT NOT NULL
);
```

</details>

### job_matches

Possible duplicates: a newer job (job_id) with the company and title of another, near-identical text and compatible locations. open holds its application's send until you decide same (that application is skipped) or different.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `other_job_id` | TEXT | no | — | jobs.id |
| `similarity` | REAL | no | — | — |
| `reasons_json` | TEXT | no | — | — |
| `state` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |
| `decided_at` | TEXT | yes | — | — |
| `decided_by` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE job_matches (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), other_job_id TEXT NOT NULL REFERENCES jobs(id),
 similarity REAL NOT NULL, reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json)),
 state TEXT NOT NULL CHECK(state IN('open','same','different')), created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT,
 CHECK(job_id<>other_job_id), UNIQUE(job_id,other_job_id)
);
```

</details>

### job_snapshots

Immutable observed description/capture metadata. Complete application-preflight evidence requires nonempty text and a screenshot reference. capture_json holds viewport, ordered additional images, capture diagnostics and other source-specific evidence; the capture adapter validates that structure.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `purpose` | TEXT | no | — | — |
| `captured_at` | TEXT | no | — | — |
| `fetched_url` | TEXT | no | — | — |
| `final_url` | TEXT | no | — | — |
| `description_text` | TEXT | no | — | — |
| `screenshot_hash` | BLOB | yes | — | screenshots.hash |
| `content_hash` | TEXT | no | — | — |
| `capture_version` | TEXT | no | — | — |
| `capture_json` | TEXT | no | — | — |
| `completeness` | TEXT | no | — | — |
| `failure_detail` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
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
```

</details>

### jobs

Current normalized opportunity projection. dedup_key is canonical identity; historical description/evidence lives in snapshots, not mutable columns here. match_key is the normalised company and title, used only to find possible duplicates.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `canonical_url` | TEXT | no | — | — |
| `dedup_key` | TEXT | no | — | — |
| `company` | TEXT | no | — | — |
| `title` | TEXT | no | — | — |
| `location` | TEXT | yes | — | — |
| `normalized_json` | TEXT | no | — | — |
| `discovered_at` | TEXT | no | — | — |
| `last_seen_at` | TEXT | no | — | — |
| `match_key` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE jobs (
 id TEXT PRIMARY KEY NOT NULL, canonical_url TEXT NOT NULL, dedup_key TEXT NOT NULL UNIQUE,
 company TEXT NOT NULL, title TEXT NOT NULL, location TEXT,
 normalized_json TEXT NOT NULL CHECK(json_valid(normalized_json)),
 discovered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, match_key TEXT
);
```

</details>

### model_decisions



| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `application_id` | TEXT | no | — | applications.id |
| `question` | TEXT | no | — | — |
| `model` | TEXT | no | — | — |
| `request_json` | TEXT | no | — | — |
| `response_json` | TEXT | yes | — | — |
| `http_status` | INTEGER | yes | — | — |
| `choice` | TEXT | yes | — | — |
| `probability` | REAL | yes | — | — |
| `outcome` | TEXT | no | — | — |
| `detail` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE model_decisions (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT NOT NULL REFERENCES applications(id), question TEXT NOT NULL,
 model TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
 response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)), http_status INTEGER,
 choice TEXT, probability REAL, outcome TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL
);
```

</details>

### posting_pay



| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `job_id` | TEXT | no | — | primary key |
| `low` | REAL | yes | — | — |
| `high` | REAL | yes | — | — |
| `period` | TEXT | yes | — | — |
| `period_inferred` | INTEGER | yes | — | — |
| `raw` | TEXT | yes | — | — |
| `reader_version` | INTEGER | no | — | — |
| `read_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE posting_pay (
 job_id TEXT PRIMARY KEY NOT NULL REFERENCES jobs(id), low REAL, high REAL, period TEXT,
 -- 1 when the posting states no period and it was read from the size of the figures.
 period_inferred INTEGER, raw TEXT,
 reader_version INTEGER NOT NULL, read_at TEXT NOT NULL
);
```

</details>

### profile_revisions

Immutable applicant facts and supporting provenance. profile_id identifies the logical profile; revision identifies an exact historical version.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `profile_id` | TEXT | no | — | — |
| `revision` | INTEGER | no | — | — |
| `data_json` | TEXT | no | — | — |
| `evidence_json` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE profile_revisions (
 id TEXT PRIMARY KEY NOT NULL, profile_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 data_json TEXT NOT NULL CHECK(json_valid(data_json)), evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
 created_at TEXT NOT NULL, UNIQUE(profile_id,revision)
);
```

</details>

### questions

The answer bank: every question an application form has asked, how it is answered (answer_type, a free string: text, textarea, select, radio, checkbox, checkboxes, ...) and its options, and your answer (NULL until given; a string, or a list for checkboxes). match_key is the identity: the normalized wording, the type and the set of options, so the same question shown differently is a separate row. seen_in_json records where it was first asked. scope says whether one answer holds everywhere (answer_json), or one per company or per application (in scoped_answers). Editable; changes are recorded as question.* events. answer_source_json says how the answer was given: by you, matched from the same question asked elsewhere (from: question ids), or the model's suggestion saved by you. suggestion_json is the model's suggestion waiting for you to save or clear it; suggest_checked_at when the model was last asked about the question.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | INTEGER | no | — | primary key |
| `question` | TEXT | no | — | — |
| `answer_type` | TEXT | no | — | — |
| `options_json` | TEXT | no | — | — |
| `match_key` | TEXT | no | — | — |
| `answer_json` | TEXT | yes | — | — |
| `seen_in_json` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |
| `answered_at` | TEXT | yes | — | — |
| `scope` | TEXT | no | 'everywhere' | — |
| `answer_source_json` | TEXT | yes | — | — |
| `suggestion_json` | TEXT | yes | — | — |
| `suggest_checked_at` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE questions (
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
);
```

</details>

### receipts

Every send receipt: the confirmation text a site showed after a send, or the evidence you entered when recording an outcome yourself. hash is the 32-byte SHA-256 of the UTF-8 text (the key), text is the receipt, created_at when first stored. application_attempts.receipt_hash points here. Rows are immutable; elsewhere a receipt is named by its hash as 64 hex characters.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `hash` | BLOB | no | — | primary key |
| `text` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE receipts (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text TEXT NOT NULL CHECK(typeof(text)='text' AND length(text)>0),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
```

</details>

### resume_files



| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `hash` | BLOB | no | — | primary key |
| `text_hash` | BLOB | no | — | resume_texts.hash |
| `layout` | TEXT | no | — | — |
| `filename` | TEXT | no | — | — |
| `mime_type` | TEXT | no | — | — |
| `file` | BLOB | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE resume_files (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text_hash BLOB NOT NULL REFERENCES resume_texts(hash), layout TEXT NOT NULL,
 filename TEXT NOT NULL, mime_type TEXT NOT NULL,
 file BLOB NOT NULL CHECK(typeof(file)='blob' AND substr(file,1,5)=X'255044462D'),
 created_at TEXT NOT NULL
);
```

</details>

### resume_texts

The exact text of every résumé built for an application, the text a site receives. hash is the 32-byte SHA-256 of the UTF-8 text (the key), text is the résumé, created_at when first stored. resume_versions.text_hash points here. Rows are immutable; elsewhere a résumé text is named by its hash as 64 hex characters.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `hash` | BLOB | no | — | primary key |
| `text` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE resume_texts (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 text TEXT NOT NULL CHECK(typeof(text)='text' AND length(text)>0),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
```

</details>

### resume_versions

Immutable build/edit/render outputs. Parent links preserve both model passes. Exact text is required; a later PDF render creates a new version instead of mutating earlier output. selected_bullets_json retains IDs, revisions and ordering; edits_json records prose changes.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_snapshot_id` | TEXT | no | — | job_snapshots.id |
| `profile_revision_id` | TEXT | no | — | profile_revisions.id |
| `template_revision_id` | TEXT | no | — | template_revisions.id |
| `parent_resume_id` | TEXT | yes | — | resume_versions.id |
| `stage_run_id` | TEXT | yes | — | stage_runs.id |
| `phase` | TEXT | no | — | — |
| `source_json` | TEXT | no | — | — |
| `selected_bullets_json` | TEXT | no | — | — |
| `edits_json` | TEXT | no | — | — |
| `text_hash` | BLOB | no | — | resume_texts.hash |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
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
```

</details>

### review_decisions

Immutable approve/deny/request-changes decision against an exact subject version, before/after data and settings policy. A polymorphic subject is validated by its workflow caller.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `subject_type` | TEXT | no | — | — |
| `subject_id` | TEXT | no | — | — |
| `subject_version` | TEXT | no | — | — |
| `decision` | TEXT | no | — | — |
| `reason` | TEXT | yes | — | — |
| `before_json` | TEXT | no | — | — |
| `after_json` | TEXT | no | — | — |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE review_decisions (
 id TEXT PRIMARY KEY NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_version TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN('approve','deny','request_changes')), reason TEXT,
 before_json TEXT NOT NULL CHECK(json_valid(before_json)), after_json TEXT NOT NULL CHECK(json_valid(after_json)),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision), created_at TEXT NOT NULL
);
```

</details>

### scheduler_lock

Single active scheduler lease. owner identifies an execution instance; generation increases on replacement. Expiration is not proof that a child or external action stopped.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `name` | TEXT | no | — | primary key |
| `owner` | TEXT | no | — | — |
| `generation` | INTEGER | no | — | — |
| `lease_expires_at` | INTEGER | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE scheduler_lock (
 name TEXT PRIMARY KEY NOT NULL CHECK(name='main'), owner TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation>0), lease_expires_at INTEGER NOT NULL
);
```

</details>

### scoped_answers

Answers to questions scoped to a company or one application. scope_key is the company name (lowercased, spaces collapsed) or the application id; label is how it is shown. answered_by is you, agent or form (a placeholder while it waits); stage_run_id is the answering stage that wrote it. A row with no answer and a declined reason waits for you: the answering agent declined it, or could not be started. Rows of a removed question are removed with it.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `question_id` | INTEGER | no | — | primary key |
| `scope` | TEXT | no | — | primary key |
| `scope_key` | TEXT | no | — | primary key |
| `label` | TEXT | no | — | — |
| `answer_json` | TEXT | yes | — | — |
| `answered_by` | TEXT | no | — | — |
| `declined` | TEXT | yes | — | — |
| `stage_run_id` | TEXT | yes | — | stage_runs.id |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE scoped_answers (
 question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
 scope TEXT NOT NULL CHECK(scope IN('company','application')), scope_key TEXT NOT NULL CHECK(length(scope_key)>0),
 label TEXT NOT NULL,
 answer_json TEXT CHECK(answer_json IS NULL OR json_valid(answer_json)),
 answered_by TEXT NOT NULL, declined TEXT, stage_run_id TEXT REFERENCES stage_runs(id),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(question_id,scope,scope_key)
);
```

</details>

### screening_decisions

Append-only screening history and operator skip/requeue audit. decision distinguishes eligible, excluded, needs_review and skipped; reasons_json records why (matched, mismatch, or unknown/unstated). Only a definite mismatch excludes; an unstated field is needs_review, never a mismatch. Salary is normalized in place and currency is never converted.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `job_id` | TEXT | no | — | jobs.id |
| `source_id` | TEXT | yes | — | sources.id |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `decision` | TEXT | no | — | — |
| `score` | REAL | no | — | — |
| `reasons_json` | TEXT | no | — | — |
| `actor` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE screening_decisions (
 id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id),
 source_id TEXT REFERENCES sources(id), settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 decision TEXT NOT NULL CHECK(decision IN('eligible','excluded','needs_review','skipped')),
 score REAL NOT NULL, reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json)),
 actor TEXT NOT NULL, created_at TEXT NOT NULL
);
```

</details>

### screenshots

Every screenshot, kept forever in the database instead of on disk: hash is the 32-byte SHA-256 of the image (the key), image is WebP bytes (checked by the table), created_at when first stored. Nothing else is in this table, so its large column never slows other tables. Rows are immutable; elsewhere a screenshot is named by its hash as 64 hex characters.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `hash` | BLOB | no | — | primary key |
| `image` | BLOB | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE screenshots (
 hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
 image BLOB NOT NULL CHECK(typeof(image)='blob' AND substr(image,1,4)=X'52494646' AND substr(image,9,4)=X'57454250'),
 created_at TEXT NOT NULL
) WITHOUT ROWID;
```

</details>

### search_runs

One discovery execution with pinned settings and a resumable pagination checkpoint; failed runs retain error details.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `source_id` | TEXT | no | — | sources.id |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `state` | TEXT | no | — | — |
| `checkpoint_json` | TEXT | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `finished_at` | TEXT | yes | — | — |
| `error_json` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE search_runs (
 id TEXT PRIMARY KEY NOT NULL, source_id TEXT NOT NULL REFERENCES sources(id),
 settings_revision INTEGER NOT NULL REFERENCES settings_revisions(revision),
 state TEXT NOT NULL CHECK(state IN('queued','running','completed','failed','blocked')),
 checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
 created_at TEXT NOT NULL, finished_at TEXT, error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json))
);
```

</details>

### settings_revisions

Immutable full settings snapshots and concurrency revisions. See the detailed version-1 description above.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `revision` | INTEGER | no | — | primary key |
| `created_at` | TEXT | no | — | — |
| `actor` | TEXT | no | — | — |
| `value_json` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE settings_revisions (
 revision INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
 actor TEXT NOT NULL, value_json TEXT NOT NULL CHECK(json_valid(value_json))
);
```

</details>

### source_policies

Immutable per-scope adapter/site restrictions and capabilities. A terms URL or accessible endpoint is not permission to automate. Effective policy must also be bounded by adapter support.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `scope_key` | TEXT | no | — | — |
| `revision` | INTEGER | no | — | — |
| `adapter_id` | TEXT | no | — | — |
| `site_url` | TEXT | no | — | — |
| `terms_url` | TEXT | yes | — | — |
| `reviewed_at` | TEXT | yes | — | — |
| `capabilities_json` | TEXT | no | — | — |
| `restrictions_json` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE source_policies (
 id TEXT PRIMARY KEY NOT NULL, scope_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 adapter_id TEXT NOT NULL, site_url TEXT NOT NULL, terms_url TEXT, reviewed_at TEXT,
 capabilities_json TEXT NOT NULL CHECK(json_valid(capabilities_json)),
 restrictions_json TEXT NOT NULL CHECK(json_valid(restrictions_json)), created_at TEXT NOT NULL,
 UNIQUE(scope_key,revision)
);
```

</details>

### sources

Editable source registry. Disabled by default. adapter_id plus source_key deduplicates a board/company configuration; policy_id selects the current reviewed policy.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `adapter_id` | TEXT | no | — | — |
| `source_key` | TEXT | no | — | — |
| `config_json` | TEXT | no | — | — |
| `enabled` | INTEGER | no | 0 | — |
| `policy_id` | TEXT | yes | — | source_policies.id |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE sources (
 id TEXT PRIMARY KEY NOT NULL, adapter_id TEXT NOT NULL, source_key TEXT NOT NULL,
 config_json TEXT NOT NULL CHECK(json_valid(config_json)), enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
 policy_id TEXT REFERENCES source_policies(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(adapter_id,source_key)
);
```

</details>

### spawner_exchanges

Every request sent to a spawner and what came back, tied to the session and stage it was for. Session tokens are redacted; the spawner credential is never logged.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | INTEGER | no | — | primary key |
| `stage_run_id` | TEXT | yes | — | stage_runs.id |
| `session_id` | TEXT | yes | — | agent_sessions.id |
| `provider` | TEXT | no | — | — |
| `instance` | TEXT | no | — | — |
| `method` | TEXT | no | — | — |
| `url` | TEXT | no | — | — |
| `request_json` | TEXT | yes | — | — |
| `status` | INTEGER | yes | — | — |
| `response_text` | TEXT | yes | — | — |
| `error` | TEXT | yes | — | — |
| `started_at` | TEXT | no | — | — |
| `duration_ms` | INTEGER | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE spawner_exchanges (
 id INTEGER PRIMARY KEY AUTOINCREMENT, stage_run_id TEXT REFERENCES stage_runs(id), session_id TEXT REFERENCES agent_sessions(id),
 provider TEXT NOT NULL, instance TEXT NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL,
 request_json TEXT CHECK(request_json IS NULL OR json_valid(request_json)),
 status INTEGER, response_text TEXT, error TEXT,
 started_at TEXT NOT NULL, duration_ms INTEGER NOT NULL CHECK(duration_ms>=0)
);
```

</details>

### stage_history

One row per stage an application entered: the stage name (a free string, never validated), when and by whom it was entered, and once finished, what produced its result, the result and its artifact paths. A finished row never changes. Durations and drop-off are queries over this table.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | INTEGER | no | — | primary key |
| `application_id` | TEXT | no | — | applications.id |
| `stage` | TEXT | no | — | — |
| `entered_at` | TEXT | no | — | — |
| `entered_by` | TEXT | no | — | — |
| `detail` | TEXT | yes | — | — |
| `stage_run_id` | TEXT | yes | — | stage_runs.id |
| `finished_at` | TEXT | yes | — | — |
| `outcome` | TEXT | yes | — | — |
| `produced_by` | TEXT | yes | — | — |
| `result` | TEXT | yes | — | — |
| `result_json` | TEXT | yes | — | — |
| `artifacts_json` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE stage_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, application_id TEXT NOT NULL REFERENCES applications(id),
 stage TEXT NOT NULL, entered_at TEXT NOT NULL, entered_by TEXT NOT NULL, detail TEXT,
 stage_run_id TEXT REFERENCES stage_runs(id),
 finished_at TEXT, outcome TEXT, produced_by TEXT, result TEXT,
 result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
 artifacts_json TEXT CHECK(artifacts_json IS NULL OR json_valid(artifacts_json))
);
```

</details>

### stage_runs

One unit of agent work for one application (assemble, edit, ...). stage is a free string. State is pending, dispatched, done, failed or cancelled; nothing waits on it: dispatch sends one create request, and the agent MCP call that submits the result completes it. The stage prompt, skills, instructions, harness, model and tools are snapshotted and immutable. result_json is written once. last_activity_at is the time of the last tool call, the only liveness signal.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `application_id` | TEXT | no | — | applications.id |
| `stage` | TEXT | no | — | — |
| `parent_stage_run_id` | TEXT | yes | — | stage_runs.id |
| `state` | TEXT | no | — | — |
| `input_json` | TEXT | no | — | — |
| `prompt_id` | TEXT | no | — | — |
| `prompt_text` | TEXT | no | — | — |
| `skills_json` | TEXT | no | — | — |
| `instructions` | TEXT | no | — | — |
| `harness` | TEXT | no | — | — |
| `model` | TEXT | no | — | — |
| `tools_json` | TEXT | no | — | — |
| `permissions_json` | TEXT | no | — | — |
| `revision_hashes_json` | TEXT | no | — | — |
| `settings_revision` | INTEGER | no | — | settings_revisions.revision |
| `result_json` | TEXT | yes | — | — |
| `result_at` | TEXT | yes | — | — |
| `resume_version_id` | TEXT | yes | — | — |
| `outcome_json` | TEXT | yes | — | — |
| `available_at` | INTEGER | no | — | — |
| `dispatch_failures` | INTEGER | no | 0 | — |
| `auto_resumes` | INTEGER | no | 0 | — |
| `last_activity_at` | INTEGER | yes | — | — |
| `created_at` | TEXT | no | — | — |
| `updated_at` | TEXT | no | — | — |
| `finished_at` | TEXT | yes | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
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
```

</details>

### stage_submissions

Pending Switchboard sends keyed by session, with the request snapshot and next retry time.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `session_id` | TEXT | no | — | primary key |
| `request_json` | TEXT | yes | — | — |
| `retry_at` | INTEGER | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE stage_submissions(
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions(id), request_json TEXT CHECK(request_json IS NULL OR json_valid(request_json)), retry_at INTEGER NOT NULL
);
```

</details>

### template_revisions

Immutable versioned resume layout/configuration. data_json retains exact source and rendering options; future rendering validates the structure.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | TEXT | no | — | primary key |
| `template_id` | TEXT | no | — | — |
| `revision` | INTEGER | no | — | — |
| `data_json` | TEXT | no | — | — |
| `created_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE template_revisions (
 id TEXT PRIMARY KEY NOT NULL, template_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 data_json TEXT NOT NULL CHECK(json_valid(data_json)), created_at TEXT NOT NULL, UNIQUE(template_id,revision)
);
```

</details>

### tool_events

Append-only record of every MCP tool call: which stage and session made it, the request and the result (or rejection). A stage draft is rebuilt by replaying these, so a new session continues from them.

| Column | Type | Nullable | Default | Key/reference |
|---|---|---|---|---|
| `id` | INTEGER | no | — | primary key |
| `stage_run_id` | TEXT | no | — | stage_runs.id |
| `session_id` | TEXT | no | — | agent_sessions.id |
| `sequence` | INTEGER | no | — | — |
| `tool_id` | TEXT | no | — | — |
| `tool_version` | TEXT | no | — | — |
| `request_json` | TEXT | no | — | — |
| `result_json` | TEXT | yes | — | — |
| `state` | TEXT | no | — | — |
| `occurred_at` | TEXT | no | — | — |

<details><summary>Exact SQL, including checks and unique constraints</summary>

```sql
CREATE TABLE tool_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, stage_run_id TEXT NOT NULL REFERENCES stage_runs(id),
 session_id TEXT NOT NULL REFERENCES agent_sessions(id), sequence INTEGER NOT NULL,
 tool_id TEXT NOT NULL, tool_version TEXT NOT NULL,
 request_json TEXT NOT NULL CHECK(json_valid(request_json)), result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
 state TEXT NOT NULL CHECK(state IN('succeeded','rejected')),
 occurred_at TEXT NOT NULL, UNIQUE(stage_run_id,sequence)
);
```

</details>

### Database-enforced immutable inputs

```sql
CREATE TRIGGER attempt_input_immutable BEFORE UPDATE OF id,application_id,idempotency_key,adapter_id,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at ON application_attempts
 BEGIN SELECT RAISE(ABORT,'immutable attempt input'); END;
CREATE TRIGGER attempt_no_delete BEFORE DELETE ON application_attempts BEGIN SELECT RAISE(ABORT,'retain application history'); END;
CREATE TRIGGER attention_input_immutable BEFORE UPDATE OF id,application_id,stage_run_id,subject_type,subject_id,subject_version,title,detail,context_json,settings_revision,created_at ON attention_items
 BEGIN SELECT RAISE(ABORT,'immutable review input'); END;
CREATE TRIGGER attention_no_delete BEFORE DELETE ON attention_items BEGIN SELECT RAISE(ABORT,'retain review history'); END;
CREATE TRIGGER bullet_revisions_immutable_delete BEFORE DELETE ON bullet_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER bullet_revisions_immutable_update BEFORE UPDATE ON bullet_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER events_immutable_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER events_immutable_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER job_snapshots_immutable_delete BEFORE DELETE ON job_snapshots BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER job_snapshots_immutable_update BEFORE UPDATE ON job_snapshots BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER profile_revisions_immutable_delete BEFORE DELETE ON profile_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER profile_revisions_immutable_update BEFORE UPDATE ON profile_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER receipts_immutable_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER receipts_immutable_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_files_immutable_delete BEFORE DELETE ON resume_files BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_files_immutable_update BEFORE UPDATE ON resume_files BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_texts_immutable_delete BEFORE DELETE ON resume_texts BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_texts_immutable_update BEFORE UPDATE ON resume_texts BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_versions_immutable_delete BEFORE DELETE ON resume_versions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER resume_versions_immutable_update BEFORE UPDATE ON resume_versions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER review_decisions_immutable_delete BEFORE DELETE ON review_decisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER review_decisions_immutable_update BEFORE UPDATE ON review_decisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER screening_decisions_immutable_delete BEFORE DELETE ON screening_decisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER screening_decisions_immutable_update BEFORE UPDATE ON screening_decisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER screenshots_immutable_delete BEFORE DELETE ON screenshots BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER screenshots_immutable_update BEFORE UPDATE ON screenshots BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER session_external_once BEFORE UPDATE OF external_id ON agent_sessions
 WHEN OLD.external_id IS NOT NULL AND NEW.external_id IS NOT OLD.external_id
 BEGIN SELECT RAISE(ABORT,'session identity already assigned'); END;
CREATE TRIGGER session_input_immutable BEFORE UPDATE OF id,stage_run_id,sequence,provider,instance,token_hash,reason,created_at ON agent_sessions
 BEGIN SELECT RAISE(ABORT,'immutable session input'); END;
CREATE TRIGGER session_no_delete BEFORE DELETE ON agent_sessions BEGIN SELECT RAISE(ABORT,'retain session history'); END;
CREATE TRIGGER settings_revisions_immutable_delete BEFORE DELETE ON settings_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER settings_revisions_immutable_update BEFORE UPDATE ON settings_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER source_policies_immutable_delete BEFORE DELETE ON source_policies BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER source_policies_immutable_update BEFORE UPDATE ON source_policies BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER spawner_exchanges_immutable_delete BEFORE DELETE ON spawner_exchanges BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER spawner_exchanges_immutable_update BEFORE UPDATE ON spawner_exchanges BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER stage_history_entry_immutable BEFORE UPDATE OF id,application_id,stage,entered_at,entered_by,detail,stage_run_id ON stage_history
 BEGIN SELECT RAISE(ABORT,'immutable stage entry'); END;
CREATE TRIGGER stage_history_finished_once BEFORE UPDATE ON stage_history WHEN OLD.finished_at IS NOT NULL
 BEGIN SELECT RAISE(ABORT,'stage already finished'); END;
CREATE TRIGGER stage_history_no_delete BEFORE DELETE ON stage_history BEGIN SELECT RAISE(ABORT,'retain stage history'); END;
CREATE TRIGGER stage_input_immutable BEFORE UPDATE OF id,application_id,stage,parent_stage_run_id,input_json,prompt_id,prompt_text,skills_json,instructions,harness,model,tools_json,permissions_json,revision_hashes_json,settings_revision,created_at ON stage_runs
 BEGIN SELECT RAISE(ABORT,'immutable stage input'); END;
CREATE TRIGGER stage_no_delete BEFORE DELETE ON stage_runs BEGIN SELECT RAISE(ABORT,'retain stage history'); END;
CREATE TRIGGER stage_result_once BEFORE UPDATE OF result_json ON stage_runs
 WHEN OLD.result_json IS NOT NULL AND NEW.result_json IS NOT OLD.result_json
 BEGIN SELECT RAISE(ABORT,'stage result already submitted'); END;
CREATE TRIGGER template_revisions_immutable_delete BEFORE DELETE ON template_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER template_revisions_immutable_update BEFORE UPDATE ON template_revisions BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER tool_events_immutable_delete BEFORE DELETE ON tool_events BEGIN SELECT RAISE(ABORT,'immutable record'); END;
CREATE TRIGGER tool_events_immutable_update BEFORE UPDATE ON tool_events BEGIN SELECT RAISE(ABORT,'immutable record'); END;
```
