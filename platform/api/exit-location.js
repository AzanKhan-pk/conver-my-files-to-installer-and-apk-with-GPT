const { createHash } = require("node:crypto");
const { getSql, send } = require("./_db");
const ALLOWED_ORIGINS=new Set(["http://127.0.0.1:5000","http://localhost:5000","https://savevido-owner-dashboard.vercel.app","https://savevido-owner-dashboard-azankhan-pks-projects.vercel.app"]);
function clean(v,max=100){return String(v??"").replace(/[\\u0000-\\u001f\\u007f]/g,"").trim().slice(0,max);}
module.exports=async function handler(req,res){
 const origin=String(req.headers.origin||"");if(origin&&!ALLOWED_ORIGINS.has(origin))return send(res,403,{error:"Origin not allowed"});if(origin)res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");res.setHeader("Cache-Control","no-store");res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");res.setHeader("Access-Control-Allow-Headers","Content-Type");
 if(req.method==="OPTIONS")return res.status(204).end();
 if(req.method!=="POST")return send(res,405,{error:"Method not allowed"});
 try{
  const b=typeof req.body==="string"?JSON.parse(req.body):(req.body||{}),sid=clean(b.session_id,80);
  if(!/^[a-f0-9]{32}$/.test(sid))return send(res,400,{error:"Invalid local session"});
  const lat=Number(b.latitude),lon=Number(b.longitude),accuracy=Number(b.location_accuracy_m);
  if(!Number.isFinite(lat)||!Number.isFinite(lon)||lat< -90||lat>90||lon< -180||lon>180)return send(res,400,{error:"Invalid shared coordinates"});
  const hash=createHash("sha256").update(sid).digest("hex"),sql=getSql();
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_latitude DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_longitude DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_accuracy_m DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_at TIMESTAMPTZ`;
  const rows=await sql`UPDATE savevido_registrations SET exit_location_latitude=${lat},exit_location_longitude=${lon},exit_location_accuracy_m=${Number.isFinite(accuracy)?Math.min(100000,Math.max(0,accuracy)):null},exit_location_at=NOW(),updated_at=NOW() WHERE session_hash=${hash} AND location_consent_at IS NOT NULL RETURNING session_hash`;
  if(!rows.length)return send(res,403,{error:"Location sharing was not consented"});
  return send(res,200,{ok:true});
 }catch(e){console.error("Exit location record failed:",e.message);return send(res,503,{error:"Could not save exit location"});}
};