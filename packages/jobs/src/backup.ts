import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { digest, flushDirectory } from "./digest.js";
import { SettingsStore } from "./store.js";
import { SCHEMA_VERSION, transaction } from "./database.js";
import { event } from "./events.js";

/** Everything lives in the database, so an archive is the database file and this manifest. */
type Manifest={formatVersion:2;schemaVersion:number;createdAt:string;databaseHash:string};
function writeFlushed(file:string,bytes:Uint8Array|string):void{
  const fd=fs.openSync(file,"wx",0o600);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function verifySqlite(db:DatabaseSync):void{
  const result=db.prepare("PRAGMA integrity_check").all();
  if(result.length!==1||result[0]!["integrity_check"]!=="ok"||db.prepare("PRAGMA foreign_key_check").all().length)throw new Error("Database integrity check failed");
}
/** The file steps that publish a finished staging directory (a test can make any of them fail). */
export type PublishSteps={mkdir:(dir:string)=>void;rename:(from:string,to:string)=>void;flush:(dir:string)=>void;rmdir:(dir:string)=>void};
const realSteps:PublishSteps={mkdir:dir=>fs.mkdirSync(dir,{mode:0o700}),rename:(from,to)=>fs.renameSync(from,to),flush:flushDirectory,rmdir:dir=>fs.rmdirSync(dir)};
/**
 * Moves a finished staging directory to its destination: the destination is reserved (an empty
 * directory, so nothing else takes the name), the staging directory renamed over it, and both it
 * and its parent flushed. A failure says where things really are: before the rename the staging
 * directory still holds the output and the reservation is released (so the same destination can be
 * tried again); after it, the output is at the destination and only flushing it to disk failed.
 */
export function publishDirectory(staging:string,target:string,what:string,steps:PublishSteps=realSteps):void{
  const stillStaged=(error:unknown)=>new Error(`${what} incomplete; it is still in ${staging}: ${error instanceof Error?error.message:"unknown error"}`);
  // The destination may have been taken since it was checked, or its parent be missing.
  try{steps.mkdir(target);}catch(error){throw stillStaged(error);}
  try{steps.rename(staging,target);}
  catch(error){
    try{steps.rmdir(target);}catch{/* not ours to remove if it is no longer empty */}
    throw stillStaged(error);
  }
  try{steps.flush(target);steps.flush(path.dirname(target));}
  catch(error){throw new Error(`${what} written to ${target}, but flushing it to disk failed (it may not survive a power loss; check the disk, then verify it): ${error instanceof Error?error.message:"unknown error"}`);}
}
/** SQLite's online backup captures a consistent copy of the database. */
export async function createBackup(db:DatabaseSync,root:string,destination:string):Promise<void>{
  const target=path.resolve(destination);
  if(target===path.resolve(root))throw new Error("Backup cannot be the data directory itself");
  if(fs.existsSync(target))throw new Error("Backup destination already exists; never overwrite an archive");
  const staging=`${target}.partial-${randomUUID()}`;
  fs.mkdirSync(staging,{mode:0o700});
  try{
    const database=path.join(staging,"jobs.sqlite");await backup(db,database);
    fs.chmodSync(database,0o600);
    const fd=fs.openSync(database,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const snapshot=new DatabaseSync(database,{readOnly:true});
    let schemaVersion:number;
    try{verifySqlite(snapshot);schemaVersion=Number(snapshot.prepare("PRAGMA user_version").get()!["user_version"]);}
    finally{snapshot.close();}
    const manifest:Manifest={formatVersion:2,schemaVersion,createdAt:new Date().toISOString(),databaseHash:digest(fs.readFileSync(database))};
    writeFlushed(path.join(staging,"manifest.json"),JSON.stringify(manifest,null,2)+"\n");
    flushDirectory(staging);
  }catch(error){
    // Keep partial output for diagnosis; absence/inconsistency of manifest rejects restore.
    throw new Error(`Backup incomplete; source data unchanged. Inspect ${staging}: ${error instanceof Error?error.message:"unknown error"}`);
  }
  publishDirectory(staging,target,"Backup");
}
export function restoreBackup(source:string,destination:string):void{
  const target=path.resolve(destination);if(fs.existsSync(target))throw new Error("Restore requires a new, nonexistent data directory");
  const archive=path.resolve(source),database=path.join(archive,"jobs.sqlite");
  const raw=JSON.parse(fs.readFileSync(path.join(archive,"manifest.json"),"utf8")) as Partial<Manifest>;
  if(raw.formatVersion!==2||(raw.schemaVersion!==SCHEMA_VERSION && raw.schemaVersion!==9 && raw.schemaVersion!==10)||
      typeof raw.databaseHash!=="string"||digest(fs.readFileSync(database))!==raw.databaseHash)throw new Error("Unsupported or corrupt backup manifest/database");
  const snapshot=new DatabaseSync(database,{readOnly:true});
  try{
    verifySqlite(snapshot);
    if(Number(snapshot.prepare("PRAGMA user_version").get()!["user_version"])!==raw.schemaVersion)throw new Error("Backup schema mismatch");
  }finally{snapshot.close();}
  const staging=`${target}.restore-${randomUUID()}`;fs.mkdirSync(staging,{mode:0o700});
  try{
    writeFlushed(path.join(staging,"jobs.sqlite"),fs.readFileSync(database));
    const store=new SettingsStore(path.join(staging,"jobs.sqlite"));
    try{
      const settings=store.current();store.update(settings.revision,{...settings.value,enabled:false,paused:true},"restore");
      transaction(store.db,()=>{
        // Session tokens belong to the original service: none of them works against the copy.
        // Stages keep their progress and can be resumed or handed off once jobs are re-enabled.
        const revoked=Number(store.db.prepare("UPDATE agent_sessions SET state='closed',closed_at=? WHERE state IN('requested','open')").run(new Date().toISOString()).changes);
        store.db.exec("DELETE FROM scheduler_lock; DELETE FROM stage_submissions");
        event(store.db,"archive.restored","database","main",{databaseHash:raw.databaseHash,dispatch:"disabled",sessionsRevoked:revoked});
      });
    }finally{store.close();}
    flushDirectory(staging);
  }catch(error){throw new Error(`Restore incomplete; do not start this directory. Inspect ${staging}: ${error instanceof Error?error.message:"unknown error"}`);}
  publishDirectory(staging,target,"Restore");
}
