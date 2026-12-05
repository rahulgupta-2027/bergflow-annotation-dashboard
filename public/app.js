let agent=null,currentTask=null;
const $=id=>document.getElementById(id);
const message=(id,text)=>$(id).textContent=text;
async function api(url,opts={}){const r=await fetch(url,opts);const data=await r.json();if(!r.ok)throw new Error(data.error||'Request failed');return data}
async function refresh(){try{const s=await api('/api/stats');for(const k of ['total','available','assigned','completed'])$(k).textContent=s[k]}catch(e){}}
function renderTask(task){
  currentTask=task;$('taskBox').hidden=false;$('emptyBox').hidden=true;
  $('taskId').textContent=task.id;
  $('taskTitle').textContent=task.title||task.product_name||task.name||task['ANALYTIC VERTICAL']||'Assigned task';
  const entries=Object.entries(task).filter(([k])=>k!=='id');
  const findValue=(patterns)=>{const item=entries.find(([k])=>patterns.some(p=>p.test(k.trim())));return item?String(item[1]??'').trim():''};
  const original=findValue([/^image\s*url$/i,/^original\s*image/i]);
  const enriched=findValue([/^enriched\s*image\s*url$/i,/^generated\s*image/i]);
  const imageUrl=(value)=>/^https?:\/\//i.test(value)?value:'';
  const previews=[['Original image',imageUrl(original)],['Enriched image',imageUrl(enriched)]].filter(x=>x[1]);
  const details=entries.filter(([k])=>!/^image\s*url$/i.test(k.trim())&&!/^enriched\s*image\s*url$/i.test(k.trim()));
  $('taskDetails').innerHTML=details.map(([k,v])=>'<div class="detail"><span>'+escapeHtml(k.replace(/_/g,' '))+'</span><b>'+escapeHtml(typeof v==='object'?JSON.stringify(v):String(v??''))+'</b></div>').join('');
  const previewHtml=previews.length?'<section class="image-previews"><h3>Image comparison</h3><div class="image-grid">'+previews.map(([label,url])=>'<article class="image-card"><div class="image-card-title">'+escapeHtml(label)+'</div><a href="'+escapeHtml(url)+'" target="_blank" rel="noopener noreferrer"><img src="'+escapeHtml(url)+'" alt="'+escapeHtml(label)+' preview" loading="eager" onerror="this.alt=\'Image could not be loaded\';this.parentElement.classList.add(\'image-error\')"></a><a class="image-open-link" href="'+escapeHtml(url)+'" target="_blank" rel="noopener noreferrer">Open full image ↗</a></article>').join('')+'</div></section>':'<p class="hint">No valid image URLs found in this task.</p>';
  $('imagePreview').innerHTML=previewHtml;
  $('annotationFields').innerHTML='<label for="annotationText">Annotation / decision</label><textarea id="annotationText" placeholder="Enter your annotation, label or QA decision..."></textarea><label for="annotationComment">Comment (optional)</label><input id="annotationComment" placeholder="Add a comment or reason">';
}
function escapeHtml(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
async function nextTask(){if(!agent)return;try{message('agentMessage','Finding a random available task...');const r=await api('/api/next',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent})});renderTask(r.task);message('agentMessage','Task assigned and locked to '+agent+'.');await refresh()}catch(e){$('taskBox').hidden=true;$('emptyBox').hidden=false;message('agentMessage',e.message);await refresh()}}
$('today').textContent=new Date().toLocaleDateString(undefined,{weekday:'short',day:'numeric',month:'short',year:'numeric'});
$('loginBtn').onclick=async()=>{try{const r=await api('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:$('agentName').value})});agent=r.name;$('loginBox').hidden=true;$('sessionStatus').textContent='Active session';$('sessionStatus').classList.add('active');$('avatar').textContent=agent.split(/\s+/).map(x=>x[0]).join('').slice(0,2).toUpperCase();message('agentMessage','Welcome, '+agent+'.');await nextTask()}catch(e){message('agentMessage',e.message)}};
$('skipBtn').onclick=async()=>{if(!currentTask)return;const taskId=currentTask.id;try{await api('/api/skip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent,taskId})});currentTask=null;$('taskBox').hidden=true;message('agentMessage','Task skipped and returned to the shared queue.');await refresh();await nextTask()}catch(e){message('agentMessage',e.message)}};
$('submitBtn').onclick=async()=>{if(!currentTask)return;const value=$('annotationText').value.trim();if(!value){message('agentMessage','Please enter an annotation before submitting.');return}try{await api('/api/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent,taskId:currentTask.id,annotation:{decision:value,comment:$('annotationComment').value.trim()}})});currentTask=null;$('taskBox').hidden=true;message('agentMessage','Annotation submitted successfully.');await refresh();await nextTask()}catch(e){message('agentMessage',e.message)}};
$('importBtn').onclick=async()=>{const key=$('adminKey').value;const file=$('csvFile').files[0];if(!key){message('importMessage','Enter the admin key first.');return}if(!file){message('importMessage','Choose a CSV file first.');return}const fd=new FormData();fd.append('file',file);try{const r=await api('/api/admin/import',{method:'POST',headers:{'x-admin-key':key},body:fd});message('importMessage','Imported '+r.imported+' tasks; skipped '+r.skipped+' duplicate IDs.');await refresh()}catch(e){message('importMessage',e.message)}};

$('syncSheetBtn').onclick=async()=>{const key=$('adminKey').value;if(!key){message('sheetSyncMessage','Enter the ADMIN_KEY from Render first.');return}try{const r=await api('/api/admin/sync-sheet',{method:'POST',headers:{'x-admin-key':key,'Content-Type':'application/json'},body:JSON.stringify({})});message('sheetSyncMessage','Imported '+r.imported+' rows from Google Sheet; skipped '+r.skipped+' existing task IDs.');await refresh()}catch(e){message('sheetSyncMessage',e.message)}};
$('refreshBtn').onclick=async()=>{try{const r=await api('/api/admin/overview',{headers:{'x-admin-key':$('adminKey').value}});message('adminMessage','Dashboard refreshed. Recent task records: '+r.recent.length);await refresh()}catch(e){message('adminMessage',e.message)}};
refresh();setInterval(refresh,15000);