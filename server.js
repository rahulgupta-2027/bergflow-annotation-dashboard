const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'bergflow.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'available',
 agent TEXT, assigned_at TEXT, submitted_at TEXT, annotation TEXT
);
CREATE TABLE IF NOT EXISTS agents (name TEXT PRIMARY KEY, email TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, agent TEXT, action TEXT, detail TEXT, at TEXT
);
`);
const agentColumns = db.prepare('PRAGMA table_info(agents)').all().map(c => c.name);
if (!agentColumns.includes('email')) db.exec('ALTER TABLE agents ADD COLUMN email TEXT');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const now = () => new Date().toISOString();
const adminOK = (req, res, next) => {
  const supplied = req.headers['x-admin-key'] || req.body?.adminKey;
  if (!process.env.ADMIN_KEY || supplied !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Admin key is missing or incorrect.' });
  next();
};
const log = db.prepare('INSERT INTO events(task_id,agent,action,detail,at) VALUES(?,?,?,?,?)');
function pushSheetActivity(record) {
  if (!process.env.SHEETS_WEBHOOK_URL) return;
  fetch(process.env.SHEETS_WEBHOOK_URL, {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(record)
  }).then(response => {
    if (!response.ok) console.error('Activity sheet sync returned HTTP',response.status);
  }).catch(error => console.error('Activity sheet sync failed:',error.message));
}
const summary = () => ({
  total: db.prepare('SELECT count(*) n FROM tasks').get().n,
  available: db.prepare("SELECT count(*) n FROM tasks WHERE status='available'").get().n,
  assigned: db.prepare("SELECT count(*) n FROM tasks WHERE status='assigned'").get().n,
  completed: db.prepare("SELECT count(*) n FROM tasks WHERE status='completed'").get().n
});
app.get('/api/health', (req,res) => res.json({ ok:true, app:'HITL Data Annotation Dashboard' }));
app.get('/api/stats', (req,res) => res.json(summary()));
app.post('/api/login', (req,res) => {
  const name = String(req.body.name || '').trim().replace(/\s+/g,' ').slice(0,80);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0,160);
  if (!name) return res.status(400).json({error:'Enter your agent name.'});
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:'Enter a valid work email address.'});
  db.prepare('INSERT INTO agents(name,email,last_seen) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET email=excluded.email,last_seen=excluded.last_seen').run(name,email,now());
  res.json({ name, email });
});
const allocate = db.transaction((agent) => {
  const task = db.prepare("SELECT id,payload FROM tasks WHERE status='available' ORDER BY RANDOM() LIMIT 1").get();
  if (!task) return null;
  const changed = db.prepare("UPDATE tasks SET status='assigned',agent=?,assigned_at=? WHERE id=? AND status='available'").run(agent,now(),task.id);
  if (!changed.changes) return null;
  const email = db.prepare('SELECT email FROM agents WHERE name=?').get(agent)?.email || '';
  const assignedAt = now();
  log.run(task.id,agent,'assigned',JSON.stringify({email}),assignedAt);
  pushSheetActivity({action:'assigned',taskId:task.id,agent,email,at:assignedAt});
  return { id:task.id, ...JSON.parse(task.payload) };
});
app.post('/api/next', (req,res) => {
  const agent = String(req.body.agent || '').trim();
  if (!agent) return res.status(400).json({error:'Login first.'});
  const task = allocate.immediate(agent);
  if (!task) return res.status(404).json({error:'No unassigned tasks are available.'});
  res.json({task});
});
app.post('/api/submit', async (req,res) => {
  const { agent, taskId, annotation } = req.body || {};
  if (!agent || !taskId || !annotation || typeof annotation !== 'object') return res.status(400).json({error:'Missing agent, task or annotation.'});
  const started = db.prepare("SELECT assigned_at FROM tasks WHERE id=? AND agent=? AND status='assigned'").get(taskId,agent);
  if (!started) return res.status(409).json({error:'This task is not assigned to your login or was already submitted.'});
  const submittedAt = now();
  const durationSeconds = Math.max(0, Math.round((Date.parse(submittedAt)-Date.parse(started.assigned_at))/1000));
  const email = db.prepare('SELECT email FROM agents WHERE name=?').get(agent)?.email || '';
  const update = db.prepare("UPDATE tasks SET status='completed',annotation=?,submitted_at=? WHERE id=? AND agent=? AND status='assigned'").run(JSON.stringify(annotation),submittedAt,taskId,agent);
  if (!update.changes) return res.status(409).json({error:'This task is not assigned to your login or was already submitted.'});
  log.run(taskId,agent,'submitted',JSON.stringify({email,annotation,durationSeconds}),submittedAt);
  const record = { action:'submitted',taskId,agent,email,annotation,submittedAt,at:submittedAt,durationSeconds };
  pushSheetActivity(record);
  res.json({ok:true, stats:summary()});
});
app.post('/api/admin/import', adminOK, upload.single('file'), (req,res) => {
  if (!req.file) return res.status(400).json({error:'Choose a CSV file.'});
  let rows;
  try { rows = parse(req.file.buffer.toString('utf8').replace(/^\uFEFF/,''), { columns:true, skip_empty_lines:true, trim:true, relax_column_count:true }); }
  catch(e) { return res.status(400).json({error:'Could not read CSV: '+e.message}); }
  if (!rows.length) return res.status(400).json({error:'CSV has no data rows.'});
  const headers = Object.keys(rows[0] || {});
  const idHeader = headers.find(h => /^(id|task.?id|item.?id|record.?id)$/i.test(h));
  const insert = db.prepare('INSERT OR IGNORE INTO tasks(id,payload,status) VALUES(?,?,\'available\')');
  const add = db.transaction((items) => {
    let count=0;
    for (const row of items) {
      const id = String((idHeader && row[idHeader]) || row.ID || row.id || crypto.randomUUID()).trim();
      if (!id) continue;
      count += insert.run(id,JSON.stringify(row)).changes;
    }
    return count;
  });
  const imported = add(rows);
  res.json({ imported, skipped:rows.length-imported, headers, stats:summary() });
});



async function fetchSheetValues() {
  const url = process.env.SHEETS_WEBHOOK_URL;
  if (!url) throw new Error('SHEETS_WEBHOOK_URL is not configured in Render.');
  const response = await fetch(url, { method: 'GET' });
  if (!response.ok) throw new Error('Google Sheets request failed with HTTP ' + response.status);
  const result = await response.json();
  if (!result.ok) throw new Error(result.error || 'Google Sheet could not be read.');
  return result.values || [];
}

function importSheetValues(values) {
  if (!Array.isArray(values) || values.length < 2) {
    throw new Error('The selected Google Sheet tab has no data rows.');
  }
  const headers = values[0].map((h, i) => String(h || ('Column ' + (i + 1))).trim());
  const idIndex = headers.findIndex(h => /^(id|task.?id|item.?id|record.?id)$/i.test(h));
  const insert = db.prepare("INSERT OR IGNORE INTO tasks(id,payload,status) VALUES(?,?,'available')");
  const add = db.transaction(rows => {
    let count = 0;
    rows.forEach((cells, index) => {
      const row = {};
      headers.forEach((header, i) => { row[header] = cells[i] == null ? '' : cells[i]; });
      const rawId = idIndex >= 0 ? cells[idIndex] : '';
      const id = String(rawId || ('sheet-row-' + (index + 2))).trim();
      if (id) count += insert.run(id, JSON.stringify(row)).changes;
    });
    return count;
  });
  const imported = add(values.slice(1));
  return { imported, skipped: values.length - 1 - imported, stats: summary() };
}

app.post('/api/admin/sync-sheet', adminOK, async (req,res) => {
  try {
    const result = importSheetValues(await fetchSheetValues());
    res.json({ok:true,...result});
  } catch (e) {
    console.error('Google Sheet sync failed:',e.message);
    res.status(502).json({error:'Google Sheet sync failed: '+e.message});
  }
});

app.post('/api/skip', (req,res) => {
  const { agent, taskId } = req.body || {};
  if (!agent || !taskId) return res.status(400).json({error:'Missing agent or task ID.'});
  const started = db.prepare("SELECT assigned_at FROM tasks WHERE id=? AND agent=? AND status='assigned'").get(taskId,agent);
  if (!started) return res.status(409).json({error:'This task is no longer assigned to your login.'});
  const skippedAt = now();
  const durationSeconds = Math.max(0, Math.round((Date.parse(skippedAt)-Date.parse(started.assigned_at))/1000));
  const email = db.prepare('SELECT email FROM agents WHERE name=?').get(agent)?.email || '';
  const update = db.prepare("UPDATE tasks SET status='available',agent=NULL,assigned_at=NULL WHERE id=? AND agent=? AND status='assigned'").run(taskId,agent);
  if (!update.changes) return res.status(409).json({error:'This task is no longer assigned to your login.'});
  log.run(taskId,agent,'skipped',JSON.stringify({email,durationSeconds,reason:'Agent released task back to shared queue'}),skippedAt);
  pushSheetActivity({action:'skipped',taskId,agent,email,at:skippedAt,durationSeconds});
  res.json({ok:true,stats:summary()});
});


app.get('/api/admin/activity', adminOK, (req,res) => {
  const events = db.prepare("SELECT task_id AS taskId,agent,action,detail,at FROM events ORDER BY id DESC LIMIT 2000").all();
  const byAgent = new Map();
  for (const event of events) {
    let detail = {};
    try { detail = JSON.parse(event.detail || '{}'); } catch {}
    const key = event.agent || 'Unknown';
    if (!byAgent.has(key)) byAgent.set(key,{agent:key,email:detail.email || '',submitted:0,skipped:0,totalSubmittedSeconds:0,averageAptSeconds:0});
    const row = byAgent.get(key);
    if (detail.email) row.email = detail.email;
    if (event.action === 'submitted') { row.submitted++; row.totalSubmittedSeconds += Number(detail.durationSeconds || 0); }
    if (event.action === 'skipped') row.skipped++;
  }
  const agents = [...byAgent.values()].map(row => ({...row,averageAptSeconds:row.submitted ? Math.round(row.totalSubmittedSeconds/row.submitted) : 0}));
  res.json({events:events.map(event=>({...event,detail:(()=>{try{return JSON.parse(event.detail || '{}')}catch{return {raw:event.detail}}})()})),agents});
});

app.get('/api/admin/overview', adminOK, (req,res) => {
  const recent = db.prepare('SELECT id,agent,status,assigned_at,submitted_at FROM tasks ORDER BY COALESCE(submitted_at,assigned_at) DESC LIMIT 100').all();
  res.json({stats:summary(), recent, agents:db.prepare('SELECT name,last_seen FROM agents ORDER BY name').all()});
});
app.post('/api/admin/reset-assignments', adminOK, (req,res) => {
  const result = db.prepare("UPDATE tasks SET status='available',agent=NULL,assigned_at=NULL WHERE status='assigned'").run();
  res.json({released:result.changes,stats:summary()});
});
app.get('*', (req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
const port = process.env.PORT || 3000;
app.listen(port,'0.0.0.0',() => {
  console.log('HITL Data dashboard listening on '+port);
  fetchSheetValues()
    .then(values => {
      const result = importSheetValues(values);
      console.log('Startup Google Sheet sync:',result.imported,'new tasks,',result.skipped,'already present.');
    })
    .catch(error => console.error('Startup Google Sheet sync skipped:',error.message));
});
