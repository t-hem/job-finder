import { DatabaseSync } from "node:sqlite";
import { defaultSettings } from "./settings.js";
import { schema, immutableTables, pendingSubmissions, questionsTable, scopedAnswersTable, jobMatchingTables, resumeFilesTable, decisionsTable, postingPayTable, interviewsTable, boardFinderTables, suggestionRunsTable } from "./schema.js";
import { matchKey, postingKeys } from "./matching.js";
import { committed, rolledBack } from "./journal.js";

/**
 * One schema, created whole on a new database. Pre-release databases (versions 1–5, built
 * from the old task/agent-run model) are refused rather than migrated: start a fresh data
 * directory and re-import the library.
 */
export const SCHEMA_VERSION = 23;
/**
 * Runs `action` atomically. Nested calls join the enclosing transaction, so composite
 * workflow steps (accept a result, open its review, queue the next stage) commit together.
 */
export function transaction<T>(db:DatabaseSync, action:()=>T): T {
  if(db.isTransaction)return action();
  db.exec("BEGIN IMMEDIATE");
  let result:T;
  try {result=action();db.exec("COMMIT");}
  catch(error){
    // The rolled-back events' journal lines go whatever happens; SQLite may already have rolled
    // back by itself (a full disk, an I/O error), and then the original error is the one to report.
    try{db.exec("ROLLBACK");}catch(rollbackError){if(db.isTransaction)throw rollbackError;}
    finally{rolledBack(db);}
    throw error;
  }
  // Journal lines for events in it are written only once it has committed.
  committed(db);
  return result;
}
export function openDatabase(file:string): DatabaseSync {
  const db=new DatabaseSync(file);
  try {
    const version=Number(db.prepare("PRAGMA user_version").get()!["user_version"]);
    if(version>SCHEMA_VERSION)throw new Error(`Jobs schema ${version} is newer than this app (${SCHEMA_VERSION}); refusing to open it`);
    if(version>0&&version<9)throw new Error(`Jobs schema ${version} is a pre-release layout that is no longer supported; move the data directory aside and start fresh (export the library first)`);
    if(version===0 && db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get())throw new Error("Unversioned nonempty jobs database; inspect before use");
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    transaction(db,()=>{
      // Re-read under the write lock: another process may have just created it.
      const lockedVersion=Number(db.prepare("PRAGMA user_version").get()!["user_version"]);
      if(lockedVersion===SCHEMA_VERSION)return;
      if(lockedVersion>=9 && lockedVersion<SCHEMA_VERSION){
        // Two releases used version 10, one with questions and one with pending submissions.
        const tableExists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
        if(!tableExists.get("questions"))db.exec(questionsTable);
        // Version 12: questions have a scope, and answers can hold for one company or application.
        else if(!db.prepare("SELECT 1 FROM pragma_table_info('questions') WHERE name='scope'").get())
          db.exec("ALTER TABLE questions ADD COLUMN scope TEXT NOT NULL DEFAULT 'everywhere' CHECK(scope IN('everywhere','company','application'))");
        if(!tableExists.get("scoped_answers"))db.exec(scopedAnswersTable);
        // Version 13: personas became stage prompts. Renaming also rewrites the triggers.
        if(db.prepare("SELECT 1 FROM pragma_table_info('stage_runs') WHERE name='persona_id'").get())
          db.exec("ALTER TABLE stage_runs RENAME COLUMN persona_id TO prompt_id; ALTER TABLE stage_runs RENAME COLUMN persona_text TO prompt_text;");
        if(!tableExists.get("stage_submissions")){
          db.exec(pendingSubmissions);
          db.exec("INSERT INTO stage_submissions SELECT id,NULL,0 FROM agent_sessions WHERE provider='switchboard' AND state='requested' AND external_id IS NULL");
        }
        // Version 14: posting keys and match keys, filled in for the jobs already here.
        if(!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='match_key'").get())
          db.exec("ALTER TABLE jobs ADD COLUMN match_key TEXT; CREATE INDEX jobs_match_key ON jobs(match_key);");
        if(!tableExists.get("job_keys")){
          db.exec(jobMatchingTables);
          const time=new Date().toISOString(), setKey=db.prepare("UPDATE jobs SET match_key=? WHERE id=?");
          const addKey=db.prepare("INSERT INTO job_keys(key,job_id,created_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING");
          for(const job of db.prepare("SELECT id,company,title,canonical_url FROM jobs ORDER BY discovered_at,rowid").all()){
            setKey.run(matchKey(String(job["company"]),String(job["title"])),String(job["id"]));
            const urls=[String(job["canonical_url"]),...db.prepare("SELECT original_url FROM job_aliases WHERE job_id=?").all(String(job["id"])).map(row=>String(row["original_url"]))];
            for(const key of new Set(urls.flatMap(postingKeys)))addKey.run(key,String(job["id"]),time);
          }
        }
        // Version 15: each eligible job's priority, for the per-company limit.
        if(!db.prepare("SELECT 1 FROM pragma_table_info('applications') WHERE name='priority'").get())
          db.exec("ALTER TABLE applications ADD COLUMN priority INTEGER; ALTER TABLE applications ADD COLUMN priority_json TEXT CHECK(priority_json IS NULL OR json_valid(priority_json));");
        // Version 16: PDF résumés, stored like every other evidence file.
        if(!tableExists.get("resume_files")){
          db.exec(resumeFilesTable);
          db.exec(`CREATE TRIGGER resume_files_immutable_update BEFORE UPDATE ON resume_files BEGIN SELECT RAISE(ABORT,'immutable record'); END;
            CREATE TRIGGER resume_files_immutable_delete BEFORE DELETE ON resume_files BEGIN SELECT RAISE(ABORT,'immutable record'); END;`);
        }
        // Version 17: questions put to a decision model (Jev), kept with the application.
        if(!tableExists.get("model_decisions"))db.exec(decisionsTable);
        // Version 18: the pay each posting states, for salary estimates.
        if(!tableExists.get("posting_pay"))db.exec(postingPayTable);
        // Version 19: a case ends as submitted, cancelled (with a reason) or excluded; an error waits on you.
        if(!db.prepare("SELECT 1 FROM pragma_table_info('applications') WHERE name='state_code'").get()){
          db.exec("ALTER TABLE applications ADD COLUMN state_code TEXT; ALTER TABLE applications ADD COLUMN state_reason TEXT;");
          db.exec(`UPDATE applications SET state='excluded', state_code='screening', state_reason=coalesce(block_reason,'Excluded by screening'), block_reason=NULL
            WHERE state='skipped' AND coalesce(current_stage,'')<>'skipped'`);
          db.exec(`UPDATE applications SET state='cancelled', state_code='by_you', state_reason='Cancelled by you: '||coalesce((SELECT json_extract(d.reasons_json,'$[0].detail') FROM screening_decisions d
              WHERE d.job_id=applications.job_id AND d.decision='skipped' ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1),'Skipped'), block_reason=NULL WHERE state='skipped'`);
          db.exec(`UPDATE applications SET state_code='duplicate', state_reason=substr(state_reason,length('Cancelled by you: ')+1) WHERE state='cancelled' AND state_reason LIKE 'Cancelled by you: Same job as %'`);
          db.exec(`UPDATE applications SET state='error', state_code='send_refused', state_reason='The site refused the send' WHERE state='rejected';
            UPDATE applications SET state='error', state_code='outcome_unknown', state_reason='Outcome unknown: the send began but was never confirmed' WHERE state='submission_unknown';
            UPDATE applications SET state='error', state_code='terminal_failure', state_reason=coalesce(block_reason,'It failed and could not carry on') WHERE state='terminal_failure';`);
        }
        if(!tableExists.get("interviews"))db.exec(interviewsTable);
        // Version 20: whether a posting's pay period was stated or inferred (read again by the next pay reader).
        if(!db.prepare("SELECT 1 FROM pragma_table_info('posting_pay') WHERE name='period_inferred'").get())db.exec("ALTER TABLE posting_pay ADD COLUMN period_inferred INTEGER");
        // Version 21: the board finder's candidates and runs.
        if(!tableExists.get("board_candidates"))db.exec(boardFinderTables);
        // Version 22: where an answer came from, the model's pending suggestion, and its requests.
        for(const column of ["answer_source_json TEXT CHECK(answer_source_json IS NULL OR json_valid(answer_source_json))",
          "suggestion_json TEXT CHECK(suggestion_json IS NULL OR json_valid(suggestion_json))", "suggest_checked_at TEXT"]){
          const name=column.split(" ")[0]!;
          if(!db.prepare("SELECT 1 FROM pragma_table_info('questions') WHERE name=?").get(name))db.exec(`ALTER TABLE questions ADD COLUMN ${column}`);
        }
        if(!tableExists.get("answer_suggestion_runs"))db.exec(suggestionRunsTable);
        // Version 23: a job's listings by job (which source listed it first is asked on every poll).
        db.exec("CREATE INDEX IF NOT EXISTS job_aliases_job ON job_aliases(job_id, discovered_at)");
        db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
        return;
      }
      db.exec(schema);
      for(const table of immutableTables){
        // Identifiers are a compile-time allowlist, never request input.
        db.exec(`CREATE TRIGGER ${table}_immutable_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable record'); END;
          CREATE TRIGGER ${table}_immutable_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable record'); END;`);
      }
      db.prepare("INSERT INTO settings_revisions(created_at,actor,value_json) VALUES(?,?,?)")
        .run(new Date().toISOString(),"bootstrap",JSON.stringify(defaultSettings()));
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION};`);
    });
    db.exec("PRAGMA journal_mode=WAL;");
    return db;
  } catch(error){db.close();throw error;}
}
