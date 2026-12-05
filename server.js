const express = require('express');
const { Pool } = require('pg');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required. Add your Supabase PostgreSQL connection string.');
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  max: 5
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, payload JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'available',
      agent TEXT, assigned_at TIMESTAMPTZ, submitted_at TIMESTAMPTZ, annotation JSONB
    );
    CREATE TABLE IF NOT EXISTS agents (name TEXT PRIMARY KEY, last_seen TIMESTAMPTZ);
    CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY, task_id TEXT, agent TEXT, action TEXT, detail TEXT, at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status);
  `);
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const now = () => new Date().toISOString();
const adminOK = (req, res, next) => {
  const supplied = req.headers['x-admin-key'] || req.body?.adminKey;
  if (!process.env.ADMIN_KEY || supplied !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Admin key is missing or incorrect.' });
  next();
};
async function log(taskId, agent, action, detail) {
  await pool.query('INSERT INTO events(task_id,agent,action,detail,at) VALUES($1,$2,$3,$4,NOW())', [taskId,agent,action,detail]);
}
async function summary() {
  const r = await pool.query(`
    SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status='available')::int AS available,
      COUNT(*) FILTER (WHERE status='assigned')::int AS assigned,
      COUNT(*) FILTER (WHERE status='completed')::int AS completed
    FROM tasks
  `);
  return r.rows[0];
}
app.get('/api/health', (req,res) => res.json({ ok:true, app:'BergFlow Annotation Dashboard' }));
app.get('/api/stats', async (req,res) => {
  try { res.json(await summary()); } catch(e) { console.error(e); res.status(500).json({error:'Could not load stats.'}); }
});
app.post('/api/login', async (req,res) => {
  try {
    const name = String(req.body.name || '').trim().replace(/\s+/g,' ').slice(0,80);
    if (!name) return res.status(400).json({error:'Enter your agent name.'});
    await pool.query('INSERT INTO agents(name,last_seen) VALUES($1,NOW()) ON CONFLICT(name) DO UPDATE SET last_seen=EXCLUDED.last_seen', [name]);
    res.json({ name });
  } catch(e) { console.error(e); res.status(500).json({error:'Login failed.'}); }
});

// One atomic PostgreSQL statement prevents duplicate simultaneous task allocation.
app.post('/api/next', async (req,res) => {
  try {
    const agent = String(req.body.agent || '').trim();
    if (!agent) return res.status(400).json({error:'Login first.'});
    const result = await pool.query(`
      WITH picked AS (
        SELECT id FROM tasks WHERE status='available' ORDER BY RANDOM() LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE tasks t SET status='assigned', agent=$1, assigned_at=NOW()
      FROM picked WHERE t.id=picked.id
      RETURNING t.id, t.payload
    `, [agent]);
    if (!result.rowCount) return res.status(404).json({error:'No unassigned tasks are available.'});
    await log(result.rows[0].id, agent, 'assigned', 'Random task allocation');
    res.json({task:{id:result.rows[0].id, ...result.rows[0].payload}});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not allocate a task.'}); }
});

app.post('/api/submit', async (req,res) => {
  try {
    const { agent, taskId, annotation } = req.body || {};
    if (!agent || !taskId || !annotation || typeof annotation !== 'object') return res.status(400).json({error:'Missing agent, task or annotation.'});
    const update = await pool.query(
      "UPDATE tasks SET status='completed',annotation=$1::jsonb,submitted_at=NOW() WHERE id=$2 AND agent=$3 AND status='assigned'",
      [JSON.stringify(annotation),taskId,agent]
    );
    if (!update.rowCount) return res.status(409).json({error:'This task is not assigned to your login or was already submitted.'});
    await log(taskId,agent,'submitted',JSON.stringify(annotation));
    const record = { taskId, agent, annotation, submittedAt:now() };
    if (process.env.SHEETS_WEBHOOK_URL) {
      try {
        const response = await fetch(process.env.SHEETS_WEBHOOK_URL, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(record) });
        if (!response.ok) console.error('Sheets sync returned HTTP', response.status);
      } catch (e) { console.error('Sheets sync failed:',e.message); }
    }
    res.json({ok:true, stats:await summary()});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not submit annotation.'}); }
});

app.post('/api/admin/import', adminOK, upload.single('file'), async (req,res) => {
  try {
    if (!req.file) return res.status(400).json({error:'Choose a CSV file.'});
    let rows;
    try { rows = parse(req.file.buffer.toString('utf8').replace(/^\uFEFF/,''), { columns:true, skip_empty_lines:true, trim:true, relax_column_count:true }); }
    catch(e) { return res.status(400).json({error:'Could not read CSV: '+e.message}); }
    if (!rows.length) return res.status(400).json({error:'CSV has no data rows.'});
    const headers = Object.keys(rows[0] || {});
    const idHeader = headers.find(h => /^(id|task.?id|item.?id|record.?id)$/i.test(h));
    const client = await pool.connect();
    let imported=0;
    try {
      await client.query('BEGIN');
      for (const row of rows) {
        const id = String((idHeader && row[idHeader]) || row.ID || row.id || crypto.randomUUID()).trim();
        if (!id) continue;
        const r = await client.query("INSERT INTO tasks(id,payload,status) VALUES($1,$2::jsonb,'available') ON CONFLICT(id) DO NOTHING", [id,JSON.stringify(row)]);
        imported += r.rowCount;
      }
      await client.query('COMMIT');
    } catch(e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    res.json({ imported, skipped:rows.length-imported, headers, stats:await summary() });
  } catch(e) { console.error(e); res.status(500).json({error:'Import failed.'}); }
});
app.get('/api/admin/overview', adminOK, async (req,res) => {
  try {
    const [recent,agents] = await Promise.all([
      pool.query('SELECT id,agent,status,assigned_at,submitted_at FROM tasks ORDER BY COALESCE(submitted_at,assigned_at) DESC NULLS LAST LIMIT 100'),
      pool.query('SELECT name,last_seen FROM agents ORDER BY name')
    ]);
    res.json({stats:await summary(), recent:recent.rows, agents:agents.rows});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not load admin overview.'}); }
});
app.post('/api/admin/reset-assignments', adminOK, async (req,res) => {
  try {
    const result = await pool.query("UPDATE tasks SET status='available',agent=NULL,assigned_at=NULL WHERE status='assigned'");
    res.json({released:result.rowCount,stats:await summary()});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not reset assignments.'}); }
});
app.get('*', (req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
const port = process.env.PORT || 3000;
initDb().then(() => app.listen(port,'0.0.0.0',() => console.log('BergFlow dashboard listening on '+port)))
  .catch(e => { console.error('Database initialization failed:',e); process.exit(1); });
