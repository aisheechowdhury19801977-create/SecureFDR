const TRANSIENT=new Set(["40001","40P01","08000","08003","08006"]);
async function retry(fn){try{return{result:await fn(),attempts:1}}catch(e){if(!TRANSIENT.has(e.code))throw e;return{result:await fn(),attempts:2}}}
function registerAgentRoutes(app,{pool,authenticate,requireRole}){
app.post("/api/agent/runs",authenticate,async(req,res)=>{
 const id=req.body&&req.body.fdrId;if(!id)return res.status(400).json({error:"fdrId is required"});
 const steps=[];const add=(agent,summary,details,attempts=1)=>steps.push({agent,status:"COMPLETED",summary,details,attempts});
 try{
  const loaded=await retry(()=>req.user.role==="INSTITUTION"?pool.query("SELECT * FROM fdr_records WHERE id=$1 AND institution_id=$2",[id,req.user.sub]):pool.query("SELECT * FROM fdr_records WHERE id=$1",[id]));
  const f=loaded.result.rows[0];if(!f)return res.status(404).json({error:"FDR not found or not accessible"});
  const memory=await retry(()=>pool.query("SELECT id,recommendation,created_at FROM agent_runs WHERE fdr_id=$1 ORDER BY created_at DESC LIMIT 5",[id]));
  add("Context & Memory Agent","Loaded authorized FDR context and recent run memory.",{source:"PostgreSQL FDR register and run history",priorRuns:memory.result.rows.length},loaded.attempts);
  const doc=await retry(()=>pool.query("SELECT document_name,document_url FROM fdr_records WHERE id=$1",[id]));const attached=!!doc.result.rows[0].document_url;
  add("Document Intelligence Agent",attached?"Certificate attachment present; authenticity not inferred.":"Certificate missing; manual collection required.",{source:"PostgreSQL document metadata",documentName:doc.result.rows[0].document_name||null,bankVerification:"NOT_PERFORMED"},doc.attempts);
  const dup=await retry(()=>pool.query("SELECT COUNT(*)::int AS n FROM fdr_records WHERE LOWER(TRIM(fdr_number))=LOWER(TRIM($1))",[f.fdr_number]));
  const duplicate=dup.result.rows[0].n,validDates=new Date(f.expiry_date)>new Date(f.issue_date);
  add("Verification Agent",duplicate>1?"Duplicate FDR number detected.":validDates?"No duplicate or date-range issue detected.":"Invalid issue/maturity date range.",{source:"FDR register and deterministic rules",duplicateCount:duplicate,validDates},dup.attempts);
  const today=new Date();today.setHours(0,0,0,0);const days=Math.ceil((new Date(String(f.expiry_date).slice(0,10)+"T00:00:00")-today)/86400000);
  const issues=[];if(!attached)issues.push("MISSING_CERTIFICATE");if(duplicate>1)issues.push("DUPLICATE_FDR_NUMBER");if(!validDates)issues.push("INVALID_DATE_RANGE");if(f.status==="REJECTED")issues.push("PREVIOUSLY_REJECTED");
  const maturity=days<0?"EXPIRED":days<=7?"CRITICAL_7_DAYS":days<=30?"URGENT_30_DAYS":days<=90?"RENEWAL_90_DAYS":"NORMAL";
  const recommendation=issues.length?"OFFICER_REVIEW_REQUIRED":days<=30?"PRIORITIZE_RENEWAL_REVIEW":"ROUTINE_MONITORING";
  add("Compliance Agent","Applied missing-document, duplicate, date and 90/30/7-day rules.",{source:"SecureFDR compliance policy",issues,daysToExpiry:days,maturity,priorRuns:memory.result.rows.length});
  add("Lifecycle & Reporting Agent","Prepared a prioritized report; no FDR, renewal, release or refund action was executed.",{recommendation,humanApprovalRequired:true,irreversibleActionsExecuted:false});
  const report={fdr:{id:f.id,fdrNumber:f.fdr_number,bankName:f.bank_name,amount:f.amount,issueDate:f.issue_date,expiryDate:f.expiry_date,status:f.status},findings:{issues,duplicateCount:duplicate,daysToExpiry:days,maturity},recommendation,memory:memory.result.rows};
  const saved=await pool.query("INSERT INTO agent_runs(fdr_id,started_by,status,recommendation,report) VALUES($1,$2,'COMPLETED',$3,$4::jsonb) RETURNING *",[id,req.user.sub,recommendation,JSON.stringify(report)]);const run=saved.rows[0];
  for(let i=0;i<steps.length;i++){const s=steps[i];await pool.query("INSERT INTO agent_run_steps(run_id,step_order,agent_name,status,summary,details,attempts) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)",[run.id,i+1,s.agent,s.status,s.summary,JSON.stringify(s.details),s.attempts])}
  await pool.query("INSERT INTO audit_logs(user_id,action,entity_type,entity_id,details) VALUES($1,'AGENT_RUN_COMPLETED','FDR',$2,$3::jsonb)",[req.user.sub,id,JSON.stringify({runId:run.id,recommendation})]);
  res.status(201).json({run:{...run,report,steps},safety:{approvalRequired:true,noFdrStatusChanged:true,noBankVerificationClaimed:true,noFinancialActionExecuted:true}});
 }catch(e){console.error("Agent run failed:",e);res.status(500).json({error:"Agent run failed safely; no financial action was taken."})}
});
app.get("/api/agent/runs",authenticate,async(req,res)=>{try{const p=[];let w="";if(req.user.role==="INSTITUTION"){p.push(req.user.sub);w="WHERE f.institution_id=$1"}const r=await pool.query("SELECT r.id,r.fdr_id,r.status,r.recommendation,r.created_at,f.fdr_number FROM agent_runs r JOIN fdr_records f ON f.id=r.fdr_id "+w+" ORDER BY r.created_at DESC LIMIT 30",p);res.json({runs:r.rows})}catch(e){res.status(500).json({error:"Unable to load agent runs"})}});
app.post("/api/agent/runs/:id/approve",authenticate,requireRole("OFFICER","ADMIN"),async(req,res)=>{
 const {decision,note}=req.body||{};if(!["APPROVE_RECOMMENDATION","REJECT_RECOMMENDATION"].includes(decision)||!String(note||"").trim())return res.status(400).json({error:"Valid decision and officer note are required"});
 const c=await pool.connect();try{await c.query("BEGIN");const q=await c.query("SELECT * FROM agent_runs WHERE id=$1 FOR UPDATE",[req.params.id]);const run=q.rows[0];if(!run){await c.query("ROLLBACK");return res.status(404).json({error:"Run not found"})}if(run.approval_status){await c.query("ROLLBACK");return res.status(409).json({error:"Decision already recorded"})}
 const a=await c.query("INSERT INTO agent_approvals(run_id,approved_by,decision,note) VALUES($1,$2,$3,$4) RETURNING *",[run.id,req.user.sub,decision,String(note).trim().slice(0,1000)]);
 await c.query("UPDATE agent_runs SET approval_status=$1 WHERE id=$2",[decision,run.id]);await c.query("INSERT INTO audit_logs(user_id,action,entity_type,entity_id,details) VALUES($1,'AGENT_RECOMMENDATION_DECISION','AGENT_RUN',$2,$3::jsonb)",[req.user.sub,run.id,JSON.stringify({decision,note})]);await c.query("COMMIT");
 res.json({approval:a.rows[0],message:"Decision recorded only; no FDR, bank, release, refund or financial action was executed."})
 }catch(e){await c.query("ROLLBACK");res.status(500).json({error:"Unable to record decision"})}finally{c.release()}
});
}
module.exports={registerAgentRoutes};