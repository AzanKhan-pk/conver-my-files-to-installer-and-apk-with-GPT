const $=id=>document.getElementById(id);
let token=sessionStorage.getItem("savevido_owner_token")||"";
let feedbackFilter="website";
let latestFeedbacks=[];
const api="/api/metrics";
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function time(s){return s?new Intl.DateTimeFormat("en-PK",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Karachi"}).format(new Date(s)):"—";}
function bytes(n){if(n===null||n===undefined||n==="")return "";n=Number(n);return Number.isFinite(n)&&n>=0?n.toLocaleString()+" bytes":"";}
function downloadFeedback(x){const blob=new Blob([JSON.stringify(x,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="savevido-feedback-"+x.id+".json";a.click();URL.revokeObjectURL(url);}
async function copyFeedbackUrl(value){try{await navigator.clipboard.writeText(value);$("status").textContent="URL copied to clipboard.";}catch(_){$("status").textContent="Could not copy URL. Open it and copy manually.";}}
async function deleteFeedback(id){if(!confirm("Delete this feedback permanently?"))return;const r=await fetch(api+"?feedback_id="+encodeURIComponent(id),{method:"DELETE",headers:{Authorization:"Bearer "+token}});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error||"Delete failed");load();}
function csvCell(v){return '"'+String(v??"").replace(/"/g,'""')+'"';}
function exportFeedbackCsv(items){
 const rows=[["Submitted","Name","Email","WhatsApp","Message","Type","Source page"],...items.map(x=>[time(x.created_at),x.nickname,x.email,x.whatsapp_number,x.message,x.error_details,x.source_url])];
 const blob=new Blob(["\\uFEFF"+rows.map(row=>row.map(csvCell).join(",")).join("\\r\\n")],{type:"text/csv;charset=utf-8"});
 const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="savevido-feedback.csv";a.click();URL.revokeObjectURL(url);
}
function renderFeedbacks(){
 const shown=feedbackFilter==="website"?latestFeedbacks.filter(x=>String(x.source_app||"").toLowerCase()==="website"):latestFeedbacks;
 $("feedback-count").textContent=shown.length+" submissions";
 $("feedbacks").innerHTML=shown.map(x=>{
  const contact=x.email?'<a class="map" href="mailto:'+esc(x.email)+'">'+esc(x.email)+'</a>':"No email";
  const phone=x.whatsapp_number?'<a class="map" target="_blank" rel="noopener noreferrer" href="https://wa.me/'+esc(x.whatsapp_number.replace(/[^0-9]/g,""))+'">'+esc(x.whatsapp_number)+'</a>':"No WhatsApp";
  const source=x.source_url?link(x.source_url,"Open submitted page"):"Not provided";
  return '<article class="record-card"><div class="record-meta"><span>'+esc(time(x.created_at))+'</span><span>'+esc(x.source_app||"SaveVido")+'</span></div><h3>'+esc(x.nickname||"Anonymous")+'</h3><p><strong>Email:</strong> '+contact+'</p><p><strong>WhatsApp:</strong> '+phone+'</p><p><strong>Type:</strong> '+esc(x.error_details||"General feedback")+'</p><div class="record-message">'+esc(x.message)+'</div><p><strong>Source:</strong> '+source+'</p><div class="record-actions"><button type="button" data-download-feedback="'+esc(x.id)+'">Download JSON</button><button type="button" data-delete-feedback="'+esc(x.id)+'">Delete</button></div></article>';
 }).join("")||'<p class="muted">No feedback in this view yet.</p>';
 $("feedbacks").querySelectorAll("[data-download-feedback]").forEach(b=>b.addEventListener("click",()=>{const item=shown.find(x=>String(x.id)===b.dataset.downloadFeedback);if(item)downloadFeedback(item);}));
 $("feedbacks").querySelectorAll("[data-delete-feedback]").forEach(b=>b.addEventListener("click",()=>deleteFeedback(b.dataset.deleteFeedback).catch(e=>alert(e.message))));
 document.querySelectorAll("[data-feedback-filter]").forEach(b=>b.classList.toggle("active",b.dataset.feedbackFilter===feedbackFilter));
}
function link(url,label){return url?'<a class="map" target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">'+esc(label)+'</a>':"—";}
function renderDownloadEvents(events){
 if(!events||!events.length)return '<span class="muted">No download activity shared.</span>';
 return '<details><summary>'+events.length+' recent events</summary><div style="min-width:240px;max-width:560px">'+events.map(function(e){
  const kind=esc(String(e.event_type||"").replaceAll("_"," ")),date=esc(time(e.download_occurred_at||e.created_at));
  const url=e.source_url?link(e.source_url,"Open source URL"):esc(e.source_host||"Source not shared");
  const err=e.error_message?'<div style="white-space:pre-wrap;color:#ffb4a9">'+esc(e.error_code||"Error")+': '+esc(e.error_message)+'</div>':"";
  const hasCoords=e.location_latitude!==null&&e.location_longitude!==null&&Number.isFinite(Number(e.location_latitude))&&Number.isFinite(Number(e.location_longitude));
  const map=hasCoords?'<div>'+link("https://www.google.com/maps?q="+encodeURIComponent(e.location_latitude+","+e.location_longitude),"Open location at download result")+'</div>':"";
  const captured=e.location_captured_at?'<small>Location captured: '+esc(time(e.location_captured_at))+'</small>':"";
  const accuracy=Number.isFinite(Number(e.location_accuracy_m))&&e.location_accuracy_m!==null?'<small>Accuracy ±'+Math.round(Number(e.location_accuracy_m))+' m</small>':"";
  const title=e.download_title?'<div><strong>'+esc(e.download_title)+'</strong></div>':"";
  const detail=[e.download_quality,e.file_type,e.download_file_name,bytes(e.download_file_size_bytes),e.download_job_id?"Job "+e.download_job_id:""].filter(Boolean).map(esc).join(" · ");
  return '<div style="padding:8px 0;border-bottom:1px solid var(--line)"><small>'+date+'</small><br><strong>'+kind+'</strong>'+title+(detail?'<small>'+detail+'</small><br>':"")+url+map+captured+accuracy+err+'</div>';
 }).join("")+'</div></details>';
}
function renderRegisteredUsers(users){
 $("registered-users").innerHTML=(users||[]).map(u=>{
  const email=u.email?'<a class="map" href="mailto:'+esc(u.email)+'">'+esc(u.email)+'</a>':"Not provided";
  const phone=u.whatsapp_number?'<a class="map" target="_blank" rel="noopener noreferrer" href="https://wa.me/'+esc(u.whatsapp_number.replace(/[^0-9]/g,""))+'">'+esc(u.whatsapp_number)+'</a>':"Not provided";
  const coords=u.location_latitude!==null&&u.location_longitude!==null&&Number.isFinite(Number(u.location_latitude))&&Number.isFinite(Number(u.location_longitude));
  const loc=coords?link("https://www.google.com/maps?q="+encodeURIComponent(u.location_latitude+","+u.location_longitude),"Open shared location"):"Not shared";
  return '<article class="record-card"><div class="record-meta"><span>'+esc(time(u.last_seen_at))+'</span><span>'+(u.active_now?"Active now":"Inactive")+'</span></div><h3>'+esc(u.nickname)+'</h3><p><strong>Email:</strong> '+email+'</p><p><strong>WhatsApp:</strong> '+phone+'</p><p><strong>Permissions:</strong> '+[u.allow_email?"Email allowed":"Email off",u.allow_whatsapp?"WhatsApp allowed":"WhatsApp off",u.share_activity?"Activity shared":"Activity off"].map(esc).join(" · ")+'</p><p><strong>Location:</strong> '+loc+'</p><p><strong>Successful downloads today:</strong> '+Number(u.today_success_downloads||0).toLocaleString()+'</p><details><summary>Download activity ('+(u.download_events||[]).length+')</summary>'+renderDownloadEvents(u.download_events)+'</details></article>';
 }).join("")||'<p class="muted">No registered submissions yet.</p>';
}
function renderUnregisteredUsers(users){
 $("unregistered-users").innerHTML=(users||[]).map(u=>{
  const location=[u.city,u.country_code].filter(Boolean).join(", ");
  const coords=u.exit_location_latitude!==null&&u.exit_location_longitude!==null&&Number.isFinite(Number(u.exit_location_latitude))&&Number.isFinite(Number(u.exit_location_longitude));
  const map=coords?link("https://www.google.com/maps?q="+encodeURIComponent(u.exit_location_latitude+","+u.exit_location_longitude),"Open shared exit location"):(location?link("https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(location),"Open approximate map"):"Not available");
  return '<article class="record-card"><div class="record-meta"><span>'+esc(time(u.last_seen_at))+'</span><span>'+(u.active_now?"Active now":"Inactive")+'</span></div><h3>Anonymous · '+esc(u.session_label)+'</h3><p><strong>Approximate location:</strong> '+map+'</p><p><strong>Successful downloads today:</strong> '+Number(u.today_success_downloads||0).toLocaleString()+'</p><details><summary>Download activity ('+(u.download_events||[]).length+')</summary>'+renderDownloadEvents(u.download_events)+'</details></article>';
 }).join("")||'<p class="muted">No anonymous sessions yet.</p>';
}
async function load(){
 $("status").textContent="Loading private analytics…";
 try{
  const r=await fetch(api,{headers:{Authorization:"Bearer "+token},cache:"no-store"});
  if(r.status===401)throw new Error("Your access token was not accepted.");
  if(!r.ok)throw new Error("Analytics service returned "+r.status);
  const d=await r.json(),t=d.totals||{},feedbacks=d.feedbacks||[];
  renderRegisteredUsers(d.registered_users||[]);
  renderUnregisteredUsers(d.unregistered_users||[]);
  $("downloads").textContent=Number(t.downloads||0).toLocaleString();
  $("views").textContent=Number(t.page_views||0).toLocaleString();
  $("visitors").textContent=Number(t.visitors||0).toLocaleString();
  $("active").textContent=Number(t.active_sessions||0).toLocaleString();
  $("updated").textContent="Updated "+new Date(d.generated_at).toLocaleTimeString();
  const days=d.daily||[],max=Math.max(1,...days.map(x=>Number(x.page_views||0)));
  $("chart").innerHTML=days.map(x=>'<div class="bar" title="'+esc(x.date)+': '+Number(x.page_views||0)+' views" style="height:'+Math.max(4,Number(x.page_views||0)/max*145)+'px"><span>'+esc(x.date.slice(5))+'</span></div>').join("");
  $("platforms").innerHTML=(d.platforms||[]).map(x=>'<article class="record-card"><h3>'+esc(x.platform)+'</h3><p><strong>Sessions:</strong> '+Number(x.visitors).toLocaleString()+'</p></article>').join("")||'<p class="muted">No platform data yet.</p>';
  $("countries").innerHTML=(d.countries||[]).map(x=>{const q=[x.city,x.country_code].filter(Boolean).join(", "),url="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(q);return '<article class="record-card"><h3>'+esc(x.country_code)+'</h3><p>'+esc(x.city||"City unavailable")+'</p><p><strong>Sessions:</strong> '+Number(x.visitors).toLocaleString()+'</p>'+(q?link(url,"Open approximate map"):"")+"</article>";}).join("")||'<p class="muted">No location data yet.</p>';
  $("events").innerHTML=(d.events||[]).map(x=>'<article class="record-card"><div class="record-meta"><span>'+esc(time(x.created_at))+'</span><span>'+esc(x.platform)+'</span></div><h3>'+esc(x.event_type)+'</h3><p>'+esc([x.city,x.country_code].filter(Boolean).join(", ")||"Location unavailable")+"</p><p>"+esc([x.source_host,x.referrer_host,x.page_path,x.app_version,x.file_type].filter(Boolean).join(" · "))+"</p></article>").join("")||'<p class="muted">No events yet.</p>';
  $("errors").innerHTML=(d.errors||[]).map(x=>'<article class="record-card"><div class="record-meta"><span>'+esc(time(x.created_at))+'</span><span>'+esc(x.platform)+'</span></div><h3>'+esc(x.error_code||"Download failed")+"</h3><p>"+esc([x.error_message,x.download_title,x.download_quality,x.download_file_name,bytes(x.download_file_size_bytes),x.source_host,x.app_version,x.file_type].filter(Boolean).join(" · ")||"No extra details")+"</p><p>"+esc([x.city,x.country_code].filter(Boolean).join(", ")||"Location unavailable")+"</p></article>").join("")||'<p class="muted">No reported failures yet.</p>';
  latestFeedbacks=feedbacks;
  renderFeedbacks();
  $("status").textContent="Connected. Dashboard refreshes every 30 seconds.";
  $("status").textContent="Connected. Dashboard refreshes every 30 seconds.";
  $("feedbacks").querySelectorAll("[data-copy-url]").forEach(b=>b.addEventListener("click",()=>copyFeedbackUrl(b.dataset.copyUrl)));
  $("feedbacks").querySelectorAll("[data-download-feedback]").forEach(b=>b.addEventListener("click",()=>{const item=feedbacks.find(x=>x.id===b.dataset.downloadFeedback);if(item)downloadFeedback(item);}));
  $("feedbacks").querySelectorAll("[data-delete-feedback]").forEach(b=>b.addEventListener("click",()=>deleteFeedback(b.dataset.deleteFeedback).catch(e=>alert(e.message))));
 }catch(e){
  $("status").textContent=e.message;
  if(String(e.message).includes("token")){sessionStorage.removeItem("savevido_owner_token");token="";$("dashboard").classList.add("hidden");$("login").classList.remove("hidden");}
 }
}
$("signin").addEventListener("click",()=>{token=$("token").value.trim();if(!token){$("login-status").textContent="Enter your access token.";return;}sessionStorage.setItem("savevido_owner_token",token);$("login").classList.add("hidden");$("dashboard").classList.remove("hidden");load();});
$("refresh").addEventListener("click",load);
$("logout").addEventListener("click",()=>{sessionStorage.removeItem("savevido_owner_token");token="";$("token").value="";$("dashboard").classList.add("hidden");$("login").classList.remove("hidden");});
document.querySelectorAll("[data-feedback-filter]").forEach(b=>b.addEventListener("click",()=>{feedbackFilter=b.dataset.feedbackFilter;renderFeedbacks();}));\n$("export-feedback").addEventListener("click",()=>exportFeedbackCsv(feedbackFilter==="website"?latestFeedbacks.filter(x=>String(x.source_app||"").toLowerCase()==="website"):latestFeedbacks));
if(token){$("login").classList.add("hidden");$("dashboard").classList.remove("hidden");load();}
setInterval(()=>{if(token&&!$("dashboard").classList.contains("hidden"))load();},30000);
