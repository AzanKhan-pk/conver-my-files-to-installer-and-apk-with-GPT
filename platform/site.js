const $=id=>document.getElementById(id);
$("year").textContent=new Date().getFullYear();

function getSessionId(){
  const key="savevido_analytics_session";
  let value=localStorage.getItem(key);
  if(!value){
    value=(crypto.randomUUID?crypto.randomUUID():("sv-"+Date.now()+"-"+Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2)));
    localStorage.setItem(key,value);
  }
  return value;
}
const ANALYTICS_ENDPOINT="https://savevido-owner-dashboard.vercel.app/api/track";
function trackPageView(){
  try{
    if(localStorage.getItem("savevido_analytics_consent")!=="accepted")return;
    fetch(ANALYTICS_ENDPOINT,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({event_type:"page_view",platform:"web",session_id:getSessionId(),page_path:location.pathname}),keepalive:true}).catch(()=>{});
  }catch(_){}
}
function setupAnalyticsConsent(){
  const banner=$("analytics-consent"),choice=localStorage.getItem("savevido_analytics_consent");
  if(!choice&&banner)banner.style.display="block";
  $("analytics-accept")?.addEventListener("click",()=>{
    localStorage.setItem("savevido_analytics_consent","accepted");
    if(banner)banner.style.display="none";
    trackPageView();
  });
  $("analytics-decline")?.addEventListener("click",()=>{
    localStorage.setItem("savevido_analytics_consent","declined");
    if(banner)banner.style.display="none";
  });
}
const FALLBACK_WINDOWS_URL="https://github.com/AzanKhan-pk/conver-my-files-to-installer-and-apk-with-GPT/releases/latest/download/SaveVido-Setup.exe";
const FALLBACK_WINDOWS_VERSION="1.0.300";
function showWindowsDownloadFallback(){
  const link=$("windows-download"),version=$("windows-download-version");
  if(link){link.href=FALLBACK_WINDOWS_URL;link.textContent="Download latest Windows installer";link.removeAttribute("aria-disabled");}
  if(version)version.textContent="Latest Windows release · v"+FALLBACK_WINDOWS_VERSION;
  if($("windows-version"))$("windows-version").textContent=FALLBACK_WINDOWS_VERSION;
  if($("windows-status"))$("windows-status").textContent="Latest Windows installer available";
  if($("update-status"))$("update-status").textContent="Latest release link ready";
}
async function loadPlatformData(){
  let r=null;
  const endpoints=["/release-config.json?ts="+Date.now(),"/platform/release-config.json?ts="+Date.now()];
  for(const endpoint of endpoints){
    try{
      const response=await fetch(endpoint,{cache:"no-store"});
      if(!response.ok)continue;
      const data=await response.json();
      if(data&&data.channels){r=data;break;}
    }catch(_){}
  }
  if(!r){showWindowsDownloadFallback();return;}
  const channels=r.channels||{},win=channels.windows||{},android=channels.android||{},store=channels.microsoft_store||{};
  const version=win.version||FALLBACK_WINDOWS_VERSION;
  $("windows-version").textContent=version;
  $("android-version").textContent=android.version||android.status||"In development";
  $("store-version").textContent=store.version||store.status||"Not published";
  $("update-status").textContent=r.update_service?.status||"Connected";
  if($("windows-status"))$("windows-status").textContent=win.status||"Latest Windows installer available";
  const versionLabel=$("windows-download-version");
  if(versionLabel)versionLabel.textContent="Version "+version+" · latest";
  const androidVersionLabel=$("android-download-version");
  if(androidVersionLabel)androidVersionLabel.textContent=android.version?("Version "+android.version):"In development";
  const storeVersionLabel=$("store-download-version");
  if(storeVersionLabel)storeVersionLabel.textContent=store.version?("Version "+store.version):"Not published";
  if($("android-status"))$("android-status").textContent=android.status||"In development";
  const androidLink=$("android-download");
  if(androidLink&&android.download_url){
    androidLink.href=android.download_url;
    androidLink.textContent="Download Android test APK · v"+(android.version||"latest");
    androidLink.removeAttribute("aria-disabled");
  }

  if($("store-status"))$("store-status").textContent=store.status||"Not submitted";
  const winLink=$("windows-download");
  if(winLink){
    winLink.href=win.download_url||FALLBACK_WINDOWS_URL;
    winLink.textContent="Download latest Windows installer";
    winLink.removeAttribute("aria-disabled");
  }
}

setupAnalyticsConsent();
trackPageView();
setInterval(trackPageView,120000);
showWindowsDownloadFallback();
loadPlatformData();
setInterval(loadPlatformData,30000);
