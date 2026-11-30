import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config, saveConfig } from './db.js';
import { refreshIndex } from './indexer.js';
import { ADAPTERS, APP_LABEL } from './sources.js';
import { runPlan, suggestTerms, naivePlan, normalizePlan, containerMap } from './search.js';
import { makePlan } from './planner.js';
import { buildDossier, estimate } from './dossier.js';
import { cancel } from './claude.js';
import { closeness, embedPending, meaningStatus } from './meaning.js';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const MODELS = ['haiku', 'sonnet', 'opus'];

function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 5e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

export function startServer(db, port = 6579) {
  const J = (s, d = null) => { try { return JSON.parse(s); } catch { return d; } };
  // Anything left "running" by a previous process can never finish.
  db.exec("UPDATE searches SET status = 'error', error = 'Interrupted when Argus restarted.' WHERE status IN ('queued','running')");
  db.exec("UPDATE dossiers SET status = 'error', error = 'Interrupted when Argus restarted.' WHERE status IN ('queued','running')");

  // Re-read any app whose data changed, then bring the meaning index up to date in the background.
  const reread = (force = false) => {
    const report = refreshIndex(db, { force });
    embedPending(db);
    return report;
  };
  reread();

  const searchRow = (id) => {
    const r = db.prepare('SELECT * FROM searches WHERE id = ?').get(id);
    if (!r) return null;
    const results = J(r.results);
    return { id: r.id, topic: r.topic, reading: !!r.reading, smart: !!r.smart, status: r.status, step: r.step, error: r.error,
      plan: J(r.plan), usage: J(r.usage), created_at: r.created_at, ...(results || {}) };
  };

  const store = async (id, plan, reading) => {
    const topic = db.prepare('SELECT topic FROM searches WHERE id = ?').get(id).topic;
    plan = normalizePlan(plan);
    const sem = await closeness(db, topic, plan.probes, reading ? ['mine', 'condensed', 'reading'] : ['mine', 'condensed']);
    const out = runPlan(db, plan, { reading, sem });
    const conts = new Map(containerMap(db).map((c) => [c.id, c]));
    const payload = {
      results: out.results, termStats: out.termStats, totals: out.totals,
      suggestions: suggestTerms(db, out.plan, out.results), meaning: !!sem,
      containers: out.plan.containers.map((cid) => conts.get(cid)).filter(Boolean),
    };
    db.prepare("UPDATE searches SET plan = ?, results = ?, reading = ?, status = 'done', step = NULL, error = NULL WHERE id = ?")
      .run(JSON.stringify(out.plan), JSON.stringify(payload), reading ? 1 : 0, id);
  };

  async function doSearch(id, topic, reading, smart) {
    const step = (s) => db.prepare("UPDATE searches SET status = 'running', step = ? WHERE id = ?").run(s, id);
    try {
      step('Checking your apps for anything new');
      reread();
      let plan = naivePlan(topic);
      let note = null;
      if (smart) {
        step('Claude is working out key terms');
        try {
          const made = await makePlan(db, topic, { reading, key: `search:${id}` });
          plan = made.plan;
          db.prepare('UPDATE searches SET usage = ? WHERE id = ?').run(JSON.stringify(made.usage), id);
        } catch (e) {
          if (e.message === 'Stopped.') throw e;
          note = `Claude couldn't make key terms (${e.message}) so this used the words of your topic only. You can add terms below.`;
        }
      }
      step('Searching');
      await store(id, plan, reading);
      if (note) db.prepare('UPDATE searches SET error = ? WHERE id = ?').run(note, id);
    } catch (e) {
      db.prepare("UPDATE searches SET status = 'error', error = ? WHERE id = ?").run(e.message, id);
    }
  }

  async function doDossier(id, s, passages, synthesize) {
    try {
      db.prepare("UPDATE dossiers SET status = 'running' WHERE id = ?").run(id);
      const d = await buildDossier({ topic: s.topic, plan: s.plan, passages, synthesize, key: `dossier:${id}` });
      db.prepare("UPDATE dossiers SET status = 'done', title = ?, file = ?, markdown = ?, usage = ? WHERE id = ?")
        .run(d.title, d.file, d.markdown, d.usage ? JSON.stringify(d.usage) : null, id);
    } catch (e) {
      db.prepare("UPDATE dossiers SET status = 'error', error = ? WHERE id = ?").run(e.message, id);
    }
  }

  // The passages they ticked, plus (optionally) every one of their own-words passages in the apps named in
  // config().wholeApps, since keyword and meaning search can miss a thought that never uses the topic's words.
  const pick = (s, ids, leaveOutPrivate, whole = false) => {
    const want = new Set(ids);
    const out = (s.results || []).filter((r) => want.has(r.id) && !(leaveOutPrivate && r.private));
    if (!whole) return out;
    const apps = config().wholeApps || [];
    if (!apps.length) return out;
    const have = new Set((s.results || []).filter((r) => want.has(r.id)).map((r) => r.id));
    const seenText = new Set(out.map((r) => r.text));
    const priv = config().privateTerms.map((t) => t.toLowerCase()).filter(Boolean);
    const rows = db.prepare(`SELECT id, app, kind, voice, title, text, short, place, date, author FROM items
                             WHERE voice = 'mine' AND app IN (${apps.map(() => '?').join(',')}) ORDER BY id`).all(...apps);
    for (const r of rows) {
      if (have.has(r.id) || seenText.has(r.text)) continue;
      const low = r.text.toLowerCase();
      const isPriv = priv.some((t) => low.includes(t));
      if (leaveOutPrivate && isPriv) continue;
      out.push({ ...r, appLabel: APP_LABEL[r.app] || r.app, score: 0, terms: [], reasons: [], alsoIn: [], private: isPriv, tier: 'unmatched' });
    }
    return out;
  };

  const routes = async (req, res, url) => {
    const p = url.pathname;
    const m = (re) => p.match(re);
    let x;

    if (req.method === 'GET' && p === '/api/status') {
      const states = new Map(db.prepare('SELECT * FROM app_state').all().map((r) => [r.app, r]));
      const counts = db.prepare('SELECT app, voice, COUNT(*) AS n FROM items GROUP BY 1, 2').all();
      const cfg = config();
      return send(res, 200, {
        apps: ADAPTERS.map((a) => ({ app: a.app, label: a.label, indexed_at: states.get(a.app)?.indexed_at || null, error: states.get(a.app)?.error || null,
          own: counts.filter((c) => c.app === a.app && c.voice !== 'reading').reduce((n, c) => n + c.n, 0),
          reading: counts.filter((c) => c.app === a.app && c.voice === 'reading').reduce((n, c) => n + c.n, 0) })),
        wholeApps: (cfg.wholeApps || []).map((id) => ADAPTERS.find((a) => a.app === id)?.label || id),
        models: MODELS, termsModel: cfg.termsModel, dossierModel: cfg.dossierModel, meaning: meaningStatus(db),
      });
    }
    if (req.method === 'POST' && p === '/api/reindex') return send(res, 200, { report: reread(true) });
    if (req.method === 'POST' && p === '/api/config') {
      const b = await readBody(req);
      const patch = {};
      if (MODELS.includes(b.termsModel)) patch.termsModel = b.termsModel;
      if (MODELS.includes(b.dossierModel)) patch.dossierModel = b.dossierModel;
      const cfg = saveConfig(patch);
      return send(res, 200, { termsModel: cfg.termsModel, dossierModel: cfg.dossierModel });
    }

    if (req.method === 'POST' && p === '/api/search') {
      const b = await readBody(req);
      const topic = String(b.topic || '').trim();
      if (!topic) return send(res, 400, { error: 'Type a topic first.' });
      const id = Number(db.prepare('INSERT INTO searches (topic, reading, smart) VALUES (?, ?, ?)').run(topic, b.reading ? 1 : 0, b.smart === false ? 0 : 1).lastInsertRowid);
      doSearch(id, topic, !!b.reading, b.smart !== false);
      return send(res, 200, { id });
    }
    if (req.method === 'GET' && p === '/api/searches') {
      return send(res, 200, db.prepare("SELECT id, topic, status, created_at FROM searches WHERE status = 'done' ORDER BY id DESC LIMIT 40").all());
    }
    if ((x = m(/^\/api\/search\/(\d+)$/)) && req.method === 'GET') {
      const s = searchRow(Number(x[1]));
      return s ? send(res, 200, s) : send(res, 404, { error: 'No such search.' });
    }
    if ((x = m(/^\/api\/search\/(\d+)$/)) && req.method === 'DELETE') {
      db.prepare('DELETE FROM searches WHERE id = ?').run(Number(x[1]));
      return send(res, 200, { ok: true });
    }
    if ((x = m(/^\/api\/search\/(\d+)\/stop$/)) && req.method === 'POST') return send(res, 200, { stopped: cancel(`search:${x[1]}`) });
    // Search again with edited terms. Local only: no model call.
    if ((x = m(/^\/api\/search\/(\d+)\/rerun$/)) && req.method === 'POST') {
      const id = Number(x[1]);
      const b = await readBody(req);
      if (!searchRow(id)) return send(res, 404, { error: 'No such search.' });
      reread();
      await store(id, normalizePlan(b.plan || {}), !!b.reading);
      return send(res, 200, searchRow(id));
    }
    if ((x = m(/^\/api\/search\/(\d+)\/estimate$/)) && req.method === 'POST') {
      const s = searchRow(Number(x[1]));
      const b = await readBody(req);
      if (!s) return send(res, 404, { error: 'No such search.' });
      return send(res, 200, estimate(pick(s, b.ids || [], b.leaveOutPrivate, !!b.whole)));
    }

    if (req.method === 'POST' && p === '/api/dossier') {
      const b = await readBody(req);
      const s = searchRow(Number(b.searchId));
      if (!s) return send(res, 404, { error: 'No such search.' });
      const passages = pick(s, b.ids || [], b.leaveOutPrivate, !!b.whole);
      if (!passages.length) return send(res, 400, { error: 'Choose at least one passage.' });
      const id = Number(db.prepare('INSERT INTO dossiers (search_id, title, passage_count) VALUES (?, ?, ?)').run(s.id, s.topic, passages.length).lastInsertRowid);
      doDossier(id, s, passages, b.synthesize !== false);
      return send(res, 200, { id });
    }
    if (req.method === 'GET' && p === '/api/dossiers') {
      return send(res, 200, db.prepare("SELECT id, title, passage_count, created_at FROM dossiers WHERE status = 'done' ORDER BY id DESC LIMIT 40").all());
    }
    if ((x = m(/^\/api\/dossier\/(\d+)$/)) && req.method === 'GET') {
      const d = db.prepare('SELECT * FROM dossiers WHERE id = ?').get(Number(x[1]));
      if (!d) return send(res, 404, { error: 'No such document.' });
      return send(res, 200, { ...d, usage: J(d.usage), file: d.file ? path.relative(ROOT, d.file) : null });
    }
    if ((x = m(/^\/api\/dossier\/(\d+)\/stop$/)) && req.method === 'POST') return send(res, 200, { stopped: cancel(`dossier:${x[1]}`) });
    if ((x = m(/^\/api\/dossier\/(\d+)\/download$/)) && req.method === 'GET') {
      const d = db.prepare('SELECT title, file, markdown FROM dossiers WHERE id = ?').get(Number(x[1]));
      if (!d?.markdown) return send(res, 404, { error: 'No such document.' });
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${path.basename(d.file || 'dossier.md')}"` });
      return res.end(d.markdown);
    }

    // Reading without searching: the named collections, and what is in each.
    if (req.method === 'GET' && p === '/api/browse') return send(res, 200, containerMap(db));
    if ((x = m(/^\/api\/container\/(\d+)$/)) && req.method === 'GET') {
      const c = db.prepare('SELECT * FROM containers WHERE id = ?').get(Number(x[1]));
      if (!c) return send(res, 404, { error: 'No such collection.' });
      const items = db.prepare(`SELECT i.id, i.app, i.kind, i.voice, i.title, i.text, i.place, i.date, i.author FROM item_container ic
                                JOIN items i ON i.id = ic.item_id WHERE ic.container_id = ? ORDER BY i.voice = 'reading', i.date, i.id LIMIT 600`).all(c.id)
        .map((i) => ({ ...i, appLabel: APP_LABEL[i.app] || i.app }));
      return send(res, 200, { ...c, appLabel: APP_LABEL[c.app] || c.app, items });
    }
    return send(res, 404, { error: 'Not found.' });
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) return await routes(req, res, url);
      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = path.join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
      send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(`Argus is at http://localhost:${port}`));
  return server;
}
