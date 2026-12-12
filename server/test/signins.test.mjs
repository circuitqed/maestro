/**
 * Sign-in requests (services/signins.js) over HTTP, against a throwaway database:
 * the agent-facing routes (identity from the session header, validation, re-ask
 * updates the open card, an agent can only see/close its own) and the admin routes
 * (list, done, dismiss, activity log), plus the 2 h reminder sweep.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'signins-'));
process.env.MAESTRO_DB_PATH = path.join(tmp, 'maestro.db');

const dbMod = await import('../services/db.js');
await dbMod.initDb();
const db = dbMod.getDb();
db.exec(`
  INSERT INTO agents (id,name,screen_session) VALUES (1,'lead','lead'),(2,'other','other');
  INSERT INTO users (id,username,password_hash,role) VALUES (1,'dave','x','admin'),(2,'guest','x','user');
`);
dbMod.setSetting('agent_api_token', 'test-token');

const S = await import('../services/signins.js');
S.initSigninTables();
const agentApi = (await import('../routes/agentApi.js')).default;
const signinRoutes = (await import('../routes/signins.js')).default;

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.session = { user_id: Number(req.get('X-Test-User') || 1) }; next(); });
app.use('/api/agent', agentApi);
app.use('/api/signins', signinRoutes);
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;

let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ok    ${label}`); }
  else { fail++; console.log(`  FAIL  ${label} ${extra}`); }
};
async function call(method, url, { session = 'lead', body, user } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Maestro-Agent-Token': 'test-token' };
  if (session) headers['X-Maestro-Session'] = session;
  if (user) headers['X-Test-User'] = String(user);
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ---- validation --------------------------------------------------------------
let r = await call('POST', '/api/agent/signins', { body: { what: 'x', url: 'http://example.com' } });
ok(r.status === 400 && /https/.test(r.body.error), 'http url refused');
r = await call('POST', '/api/agent/signins', { body: { what: 'x', url: 'javascript:alert(1)' } });
ok(r.status === 400, 'javascript: url refused');
r = await call('POST', '/api/agent/signins', { body: { what: 'x', url: 'https://u:p@example.com/' } });
ok(r.status === 400, 'url with credentials refused');
r = await call('POST', '/api/agent/signins', { body: { what: 'x', code: 'sk-ant-' + 'a'.repeat(80) } });
ok(r.status === 400 && /maestro-secret/.test(r.body.error), 'long token-like code refused');
r = await call('POST', '/api/agent/signins', { body: { what: '', url: 'https://example.com' } });
ok(r.status === 400, 'empty what refused');
r = await call('POST', '/api/agent/signins', { body: { what: 'nothing to go on' } });
ok(r.status === 400, 'no url, code or note refused');

// ---- request -----------------------------------------------------------------
r = await call('POST', '/api/agent/signins', { body: { what: 'GitHub device login', url: 'https://github.com/login/device', code: 'ABCD-1234' } });
ok(r.status === 200 && r.body.status === 'pending' && r.body.id, 'request accepted', JSON.stringify(r.body));
const id = r.body.id;
let row = db.prepare('SELECT * FROM signin_requests WHERE id = ?').get(id);
ok(row.agent_id === 1 && row.code === 'ABCD-1234' && row.url === 'https://github.com/login/device', 'row stored with caller identity');
ok(db.prepare("SELECT COUNT(*) n FROM activity_log WHERE event_type = 'signin_requested'").get().n === 1, 'request logged');

r = await call('POST', '/api/agent/signins', { body: { what: 'GitHub device login', url: 'https://github.com/login/device', code: 'WXYZ-9999' } });
ok(r.status === 200 && r.body.id === id && r.body.existing, 're-ask with same WHAT updates the open card');
ok(db.prepare('SELECT code FROM signin_requests WHERE id = ?').get(id).code === 'WXYZ-9999', 'new code replaced the old');

r = await call('GET', `/api/agent/signins/${id}`);
ok(r.status === 200 && r.body.status === 'pending', 'status for own request');
r = await call('GET', `/api/agent/signins/${id}`, { session: 'other' });
ok(r.status === 404, "another agent cannot read it");
r = await call('POST', `/api/agent/signins/${id}/done`, { session: 'other' });
ok(r.status === 404, "another agent cannot close it");

// ---- admin -------------------------------------------------------------------
r = await call('GET', '/api/signins', { user: 2 });
ok(r.status === 403, 'non-admin refused');
r = await call('GET', '/api/signins');
ok(r.status === 200 && r.body.requests.length === 1 && r.body.requests[0].agent_name === 'lead', 'admin lists it with agent name');

const id2 = (await call('POST', '/api/agent/signins', { body: { what: 'Antigravity Google login', note: 'paste the code from the browser into my pane' } })).body.id;
r = await call('GET', '/api/signins');
ok(r.body.requests.map((x) => x.id).join() === `${id},${id2}`, 'pending listed oldest first');

r = await call('POST', `/api/signins/${id}/done`, { body: {} });
ok(r.status === 200 && r.body.status === 'done', 'admin marks done');
row = db.prepare('SELECT * FROM signin_requests WHERE id = ?').get(id);
ok(row.status === 'done' && row.done_by === 'dave' && row.done_at, 'row closed by dave');
ok(db.prepare("SELECT COUNT(*) n FROM activity_log WHERE event_type = 'signin_done' AND user_id = 1").get().n === 1, 'done logged with user');
r = await call('POST', `/api/signins/${id}/done`, { body: {} });
ok(r.status === 409, 'closing twice is a conflict');

// ---- agent closes its own ------------------------------------------------------
r = await call('POST', `/api/agent/signins/${id2}/cancel`);
ok(r.status === 200 && r.body.status === 'cancelled', 'agent cancels its own');
ok(db.prepare("SELECT COUNT(*) n FROM activity_log WHERE event_type = 'signin_cancelled'").get().n === 1, 'cancel logged');
r = await call('GET', '/api/signins');
ok(r.body.requests.every((x) => x.status !== 'pending'), 'nothing pending now');

// ---- reminder sweep --------------------------------------------------------------
const id3 = (await call('POST', '/api/agent/signins', { body: { what: 'Access login', url: 'https://app.example.com/' } })).body.id;
ok(S.sweepReminders() === 0, 'fresh request: no reminder');
db.prepare("UPDATE signin_requests SET created_at = datetime('now', '-3 hours') WHERE id = ?").run(id3);
ok(S.sweepReminders() === 1, 'after 2 h: one reminder');
ok(S.sweepReminders() === 0, 'and only once');
r = await call('POST', `/api/signins/${id3}/dismiss`, { body: {} });
ok(r.status === 200 && db.prepare('SELECT status FROM signin_requests WHERE id = ?').get(id3).status === 'cancelled', 'admin dismiss => cancelled');

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
