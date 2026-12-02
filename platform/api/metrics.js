const { timingSafeEqual } = require("node:crypto");
const { getSql, send } = require("./_db");
function authorized(req){const expected=process.env.ADMIN_DASHBOARD_TOKEN||"",supplied=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");if(!expected||!supplied)return false;const a=Buffer.from(expected),b=Buffer.from(supplied);return a.length===b.length&&timingSafeEqual(a,b);}
module.exports=async function handler(req,res){
 if(!["GET","DELETE"].includes(req.method))return send(res,405,{error:"Method not allowed"});if(!authorized(req))return send(res,401,{error:"Unauthorized"});
 try{
  const sql=getSql();
  await sql`CREATE TABLE IF NOT EXISTS savevido_registrations(session_hash TEXT PRIMARY KEY,nickname TEXT NOT NULL,email TEXT,whatsapp_number TEXT,allow_email BOOLEAN NOT NULL DEFAULT FALSE,allow_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,share_activity BOOLEAN NOT NULL DEFAULT FALSE,location_latitude DOUBLE PRECISION,location_longitude DOUBLE PRECISION,location_accuracy_m DOUBLE PRECISION,location_consent_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS source_url TEXT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS location_latitude DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS location_longitude DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS location_accuracy_m DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS location_captured_at TIMESTAMPTZ`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_job_id TEXT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_title TEXT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_quality TEXT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_file_name TEXT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_file_size_bytes BIGINT`;
  await sql`ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS download_occurred_at TIMESTAMPTZ`;
  await sql`ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS exit_location_latitude DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS exit_location_longitude DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS exit_location_accuracy_m DOUBLE PRECISION`;
  await sql`ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS exit_location_captured_at TIMESTAMPTZ`;
  await sql`ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS exit_location_at TIMESTAMPTZ`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_captured_at TIMESTAMPTZ`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_latitude DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_longitude DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_accuracy_m DOUBLE PRECISION`;
  await sql`ALTER TABLE savevido_registrations ADD COLUMN IF NOT EXISTS exit_location_at TIMESTAMPTZ`;
  if(req.method==="DELETE"){const id=String(req.query?.feedback_id||"").trim();if(!/^[1-9][0-9]{0,17}$/.test(id))return send(res,400,{error:"A valid feedback ID is required"});const deleted=await sql`DELETE FROM savevido_feedbacks WHERE id=${id} RETURNING id`;if(!deleted.length)return send(res,404,{error:"Feedback not found"});return send(res,200,{ok:true,deleted_id:id});}
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Karachi",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date()),part=k=>parts.find(x=>x.type===k).value,pkStart=new Date(part("year")+"-"+part("month")+"-"+part("day")+"T00:00:00+05:00").toISOString();
  const [totals,daily,countries,platforms,recentErrors,recentEvents,feedbacks,registeredRaw,unregisteredRaw,downloadEvents,todayCounts]=await Promise.all([
   sql`SELECT (SELECT COUNT(*)::int FROM platform_events WHERE event_type IN ('download_succeeded','download_served')) AS downloads,(SELECT COUNT(*)::int FROM platform_events WHERE event_type='page_view') AS page_views,(SELECT COUNT(*)::int FROM platform_sessions) AS visitors,(SELECT COUNT(*)::int FROM platform_sessions WHERE last_seen_at>NOW()-INTERVAL '5 minutes') AS active_sessions,(SELECT COUNT(*)::int FROM platform_events WHERE event_type='download_started' AND error_code IS NOT NULL) AS failed_downloads`,
   sql`SELECT day::date::text AS date,COUNT(e.id) FILTER(WHERE e.event_type='page_view')::int AS page_views,COUNT(e.id) FILTER(WHERE e.event_type IN ('download_succeeded','download_served'))::int AS downloads FROM generate_series(CURRENT_DATE-INTERVAL '13 days',CURRENT_DATE,INTERVAL '1 day') day LEFT JOIN platform_events e ON e.created_at>=day AND e.created_at<day+INTERVAL '1 day' GROUP BY day ORDER BY day`,
   sql`SELECT COALESCE(country_code,'Unknown') AS country_code,COALESCE(MAX(city),'') AS city,COUNT(DISTINCT session_hash)::int AS visitors FROM platform_sessions GROUP BY country_code ORDER BY visitors DESC LIMIT 20`,
   sql`SELECT platform,COUNT(*)::int AS visitors FROM platform_sessions GROUP BY platform ORDER BY visitors DESC`,
   sql`SELECT event_type,platform,COALESCE(country_code,'') AS country_code,COALESCE(city,'') AS city,COALESCE(source_host,'') AS source_host,COALESCE(app_version,'') AS app_version,COALESCE(file_type,'') AS file_type,COALESCE(error_code,'') AS error_code,COALESCE(error_message,'') AS error_message,download_title,download_quality,download_file_name,download_file_size_bytes,download_job_id,created_at FROM platform_events WHERE event_type='download_started' AND error_code IS NOT NULL ORDER BY created_at DESC LIMIT 60`,
   sql`SELECT event_type,platform,COALESCE(source_host,'') AS source_host,COALESCE(referrer_host,'') AS referrer_host,COALESCE(page_path,'') AS page_path,COALESCE(app_version,'') AS app_version,COALESCE(file_type,'') AS file_type,COALESCE(country_code,'') AS country_code,COALESCE(city,'') AS city,created_at FROM platform_events ORDER BY created_at DESC LIMIT 60`,
   sql`SELECT id,nickname,email,whatsapp_number,message,source_url,source_app,error_details,location_latitude,location_longitude,location_accuracy_m,location_consent_at,created_at FROM savevido_feedbacks ORDER BY created_at DESC LIMIT 200`,
   sql`SELECT r.session_hash,r.nickname,r.email,r.whatsapp_number,r.allow_email,r.allow_whatsapp,r.share_activity,r.location_latitude,r.location_longitude,r.location_accuracy_m,r.location_consent_at,r.exit_location_latitude,r.exit_location_longitude,r.exit_location_accuracy_m,r.exit_location_captured_at,r.exit_location_at,r.created_at,r.updated_at,COALESCE(s.last_seen_at,r.updated_at) AS last_seen_at FROM savevido_registrations r LEFT JOIN platform_sessions s ON s.session_hash=r.session_hash ORDER BY COALESCE(s.last_seen_at,r.updated_at) DESC LIMIT 250`,
   sql`SELECT s.session_hash,s.last_seen_at,COALESCE(s.country_code,'') AS country_code,COALESCE(s.city,'') AS city,s.exit_location_latitude,s.exit_location_longitude,s.exit_location_accuracy_m,s.exit_location_captured_at,s.exit_location_at FROM platform_sessions s LEFT JOIN savevido_registrations r ON r.session_hash=s.session_hash WHERE r.session_hash IS NULL AND s.platform='windows' ORDER BY s.last_seen_at DESC LIMIT 250`,
   sql`SELECT session_hash,event_type,source_url,source_host,file_type,error_code,error_message,location_latitude,location_longitude,location_accuracy_m,location_captured_at,download_title,download_quality,download_file_name,download_file_size_bytes,download_job_id,download_occurred_at,created_at FROM platform_events WHERE event_type IN ('download_served','download_started') AND (event_type='download_served' OR error_code IS NOT NULL) AND created_at>NOW()-INTERVAL '90 days' ORDER BY created_at DESC LIMIT 1500`,
   sql`SELECT session_hash,COUNT(*)::int AS count FROM platform_events WHERE event_type='download_served' AND created_at>=${pkStart} GROUP BY session_hash`
  ]);
  const eventMap=new Map();for(const e of downloadEvents){if(!eventMap.has(e.session_hash))eventMap.set(e.session_hash,[]);const a=eventMap.get(e.session_hash);if(a.length<30){const displayType=e.event_type==='download_served'?'download_succeeded':e.error_code==='download_incomplete'?'download_incomplete':e.error_code?'download_failed':'download_started';a.push({event_type:displayType,source_url:e.source_url,source_host:e.source_host,file_type:e.file_type,error_code:e.error_code,error_message:e.error_message,download_title:e.download_title,download_quality:e.download_quality,download_file_name:e.download_file_name,download_file_size_bytes:e.download_file_size_bytes,download_job_id:e.download_job_id,download_occurred_at:e.download_occurred_at,location_latitude:e.location_latitude,location_longitude:e.location_longitude,location_accuracy_m:e.location_accuracy_m,location_captured_at:e.location_captured_at,created_at:e.created_at});}}
  const countMap=new Map(todayCounts.map(x=>[x.session_hash,Number(x.count||0)]));
  const shape=r=>{const events=eventMap.get(r.session_hash)||[],last=r.last_seen_at||r.updated_at;return {...r,session_label:String(r.session_hash||"").slice(0,8),last_seen_at:last,active_now:!!last&&Date.now()-new Date(last).getTime()<10*60*1000,today_success_downloads:countMap.get(r.session_hash)||0,download_events:events};};
  const sortActive=(a,b)=>Number(b.active_now)-Number(a.active_now)||new Date(b.last_seen_at||0)-new Date(a.last_seen_at||0);
  const registered_users=registeredRaw.map(shape).sort(sortActive),unregistered_users=unregisteredRaw.map(shape).sort(sortActive);
  return send(res,200,{totals:totals[0]||{},daily,countries,platforms,errors:recentErrors,events:recentEvents,feedbacks,registered_users,unregistered_users,generated_at:new Date().toISOString()});
 }catch(error){console.error("Private analytics query failed:",error.message);return send(res,503,{error:"Analytics temporarily unavailable"});}
};
