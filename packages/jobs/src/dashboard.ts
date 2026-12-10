import { withdrawnFromResume } from "./resume.js";
import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { AppError } from "./errors.js";
import { SCHEMA_VERSION } from "./database.js";
import { finishStage } from "./history.js";
import { LAZY_REASON } from "./reviews.js";
import { inspectDatabase } from "./health.js";
import { hexKeys, Screenshots } from "./screenshots.js";
import { Receipts, ResumeTexts } from "./texts.js";

export function dashboardRoutes(app:FastifyInstance,{db,reviews,engine}:Services):void{
  app.get("/api/dashboard",async()=>({schemaVersion:SCHEMA_VERSION,limit:100,
    counts:Object.fromEntries(["jobs","applications","stage_runs","agent_sessions","resume_versions","screening_decisions"].map(table=>[table,Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!["n"])])),
    attention:db.prepare("SELECT id,application_id,stage_run_id,subject_type,subject_id,title,detail,state,version,settings_revision,created_at FROM attention_items WHERE state='open' ORDER BY created_at LIMIT 100").all(),
    decisions:db.prepare("SELECT a.id AS attention_id,d.id,d.subject_type,d.subject_id,d.decision,d.reason,d.created_at FROM review_decisions d LEFT JOIN attention_items a ON a.decision_id=d.id ORDER BY d.created_at DESC LIMIT 100").all(),
    stages:db.prepare("SELECT r.id,r.application_id,r.stage,r.state,r.harness,r.model,r.last_activity_at,r.created_at,r.finished_at,j.company,j.title FROM stage_runs r JOIN applications a ON a.id=r.application_id JOIN jobs j ON j.id=a.job_id ORDER BY r.updated_at DESC LIMIT 100").all(),
    jobs:db.prepare("SELECT id,company,title,location,canonical_url,last_seen_at FROM jobs ORDER BY last_seen_at DESC LIMIT 100").all(),
    searchRuns:db.prepare("SELECT r.id,r.source_id,s.source_key,s.adapter_id,r.state,r.created_at,r.finished_at,r.error_json FROM search_runs r JOIN sources s ON s.id=r.source_id ORDER BY r.created_at DESC LIMIT 100").all(),
    resumes:db.prepare("SELECT id,job_snapshot_id,profile_revision_id,template_revision_id,phase,lower(hex(text_hash)) AS text_hash,created_at FROM resume_versions ORDER BY created_at DESC LIMIT 100").all(),
    snapshots:db.prepare("SELECT s.id,s.job_id,s.purpose,s.completeness,s.captured_at,j.title,j.company FROM job_snapshots s JOIN jobs j ON j.id=s.job_id ORDER BY s.captured_at DESC LIMIT 100").all(),
    screening:db.prepare("SELECT d.id,d.job_id,d.decision,d.score,d.reasons_json,d.actor,d.created_at,j.title,j.company FROM screening_decisions d JOIN jobs j ON j.id=d.job_id ORDER BY d.created_at DESC, d.rowid DESC LIMIT 100").all(),
    applications:db.prepare("SELECT a.id,a.job_id,a.state,a.block_reason,j.company,j.title,a.updated_at FROM applications a JOIN jobs j ON j.id=a.job_id ORDER BY a.updated_at DESC LIMIT 100").all()
  }));
  // Full verification is expensive; repeated HTTP requests share one snapshot.
  // Explicit offline inspection remains uncached for repair/backup verification.
  let diagnostics: ReturnType<typeof inspectDatabase> | undefined;
  let checkedAt = 0;
  app.get("/api/diagnostics",async()=>{
    if (!diagnostics || Date.now() - checkedAt >= 60_000) {
      diagnostics = inspectDatabase(db);
      checkedAt = Date.now();
    }
    return {...diagnostics, checkedAt:new Date(checkedAt).toISOString(), cacheTtlMs:60_000};
  });
  app.get<{Params:{id:string}}>("/api/reviews/:id",async(req)=>{
    const row=db.prepare("SELECT * FROM attention_items WHERE id=?").get(req.params.id);
    if(!row)throw new AppError("review_missing","Review item not found",404);
    return {item:row,decision:row["decision_id"]?db.prepare("SELECT * FROM review_decisions WHERE id=?").get(String(row["decision_id"])):null};
  });
  app.get<{Params:{id:string}}>("/api/jobs/:id",async(req)=>{
    const job=db.prepare("SELECT * FROM jobs WHERE id=?").get(req.params.id);
    if(!job)throw new AppError("job_missing","Job not found",404);
    return {job,snapshots:db.prepare("SELECT * FROM job_snapshots WHERE job_id=? ORDER BY captured_at DESC LIMIT 100").all(req.params.id),
      aliases:db.prepare("SELECT a.source_id,a.external_id,a.original_url,s.adapter_id,s.source_key FROM job_aliases a JOIN sources s ON s.id=a.source_id WHERE a.job_id=?").all(req.params.id)};
  });
  app.get<{Params:{id:string}}>("/api/applications/:id",async(req)=>{
    const application=db.prepare("SELECT * FROM applications WHERE id=?").get(req.params.id);
    if(!application)throw new AppError("application_missing","Application not found",404);
    return {application,attempts:db.prepare("SELECT * FROM application_attempts WHERE application_id=? ORDER BY created_at DESC LIMIT 100").all(req.params.id).map(hexKeys),
      resume:application["selected_resume_id"]?hexKeys(db.prepare("SELECT * FROM resume_versions WHERE id=?").get(String(application["selected_resume_id"]))??{}):null};
  });
  app.post<{Params:{id:string};Body:{expectedVersion:number;expectedSettingsRevision:number;decision:"approve"|"deny"|"request_changes";reason:string}}>("/api/reviews/:id/decision",{schema:{body:{type:"object",additionalProperties:false,required:["expectedVersion","expectedSettingsRevision","decision","reason"],properties:{expectedVersion:{type:"integer",minimum:1},expectedSettingsRevision:{type:"integer",minimum:1},decision:{enum:["approve","deny","request_changes"]},reason:{type:"string",maxLength:10000}}}}},async(req)=>{
    const pending=reviews.get(req.params.id);
    if(pending&&pending["subject_type"]==="resume"&&req.body.decision==="approve"){
      // A résumé whose rewrites the checks flagged, or that uses withdrawn bullets, needs your own look.
      const context=JSON.parse(String(pending["context_json"])) as {edits?:{flagged?:string[]}[]};
      if(req.body.reason===LAZY_REASON&&(context.edits??[]).some(edit=>edit.flagged?.length))
        throw new AppError("review_individually","Some rewrites in this résumé were flagged by the checks; review it individually",409);
      const withdrawn=withdrawnFromResume(db,String(pending["subject_id"]));
      if(withdrawn.length)throw new AppError("resume_withdrawn",`This résumé uses bullets since withdrawn from your library (${withdrawn.join(", ")}); tailor again`,409);
    }
    const {decisionId,item}=reviews.decide(req.params.id,req.body);
    // Approving a résumé puts it to use for its application.
    const applicationId=item["application_id"]?String(item["application_id"]):null;
    const by=req.body.reason===LAZY_REASON?"lazy pass":"you";
    let used:boolean|null=null;
    if(applicationId&&item["subject_type"]==="resume"){
      finishStage(db,{applicationId,stage:"resume_review",producedBy:by,outcome:({approve:"approved",deny:"denied",request_changes:"changes requested"} as const)[req.body.decision],result:req.body.reason||req.body.decision,at:Date.now()});
      if(req.body.decision==="approve")used=engine.useResume(applicationId,String(item["subject_id"]),by);
    }
    return {decisionId,resumeSelected:used};
  });
  // Screenshots come from the database. They download like any artifact; the client shows them
  // through a blob URL, never by pointing an <img> at an authenticated route.
  app.get<{Params:{hash:string}}>("/api/screenshots/:hash",async(req,reply)=>{
    const image=new Screenshots(db).get(req.params.hash);
    if(!image)throw new AppError("screenshot_missing","Screenshot not found",404);
    return reply.type("image/webp").header("X-Content-Type-Options","nosniff").header("Content-Disposition",`attachment; filename="${req.params.hash}.webp"`).send(image);
  });
  app.get<{Params:{hash:string}}>("/api/receipts/:hash",async(req,reply)=>{
    const text=new Receipts(db).get(req.params.hash);
    if(!text)throw new AppError("receipt_missing","Receipt not found",404);
    return reply.type("text/plain; charset=utf-8").header("X-Content-Type-Options","nosniff").header("Content-Disposition",`attachment; filename="receipt-${req.params.hash}.txt"`).send(text);
  });
  app.get<{Params:{hash:string}}>("/api/resume-texts/:hash",async(req,reply)=>{
    const text=new ResumeTexts(db).get(req.params.hash);
    if(!text)throw new AppError("resume_text_missing","Résumé text not found",404);
    return reply.type("text/plain; charset=utf-8").header("X-Content-Type-Options","nosniff").header("Content-Disposition",`attachment; filename="resume-${req.params.hash}.txt"`).send(text);
  });
}
